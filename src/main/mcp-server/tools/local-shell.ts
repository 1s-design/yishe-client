/**
 * MCP Tools: local_exec, local_job_start, local_job_list, local_job_log, local_job_stop
 * 为外部 MCP Agent 提供受控的本地命令执行与后台任务管理能力
 * 同时兼容长驻 SSE（yishe-client）与按次拉起的无状态 stdio（Gemini/Claude 本地 MCP）
 */

import { spawn, type ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types';
import { resolveWorkspaceTmpDir } from '../../workspacePaths';

export type LocalJobStatus = 'running' | 'exited' | 'stopped' | 'failed';

export interface LocalJobRecord {
  jobId: string;
  name?: string;
  command: string;
  cwd: string;
  pid: number;
  status: LocalJobStatus;
  exitCode: number | null;
  signal: string | null;
  logPath: string;
  startedAt: string;
  startedAtMs: number;
  endedAt?: string;
  endedAtMs?: number;
  error?: string;
}

const MAX_OUTPUT_CHARS = 32_000;
const MAX_STORED_JOBS = 200;
const MAX_LOG_READ_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_SEC = 60;
const MAX_TIMEOUT_SEC = 600;
const JOB_ID_PATTERN = /^job_[a-z0-9_]+$/;

const DEFAULT_WORKSPACE_DIR =
  process.env.YISHE_LOCAL_SHELL_WORKSPACE || '/Users/jackie/workspace';

export function getJobsLogDir(): string {
  if (process.env.YISHE_LOCAL_SHELL_LOG_DIR) {
    return path.resolve(process.env.YISHE_LOCAL_SHELL_LOG_DIR);
  }
  return resolveWorkspaceTmpDir('shell-jobs', 'yishe_jobs');
}

function getJobsRegistryPath(): string {
  return path.join(getJobsLogDir(), 'jobs.json');
}

/**
 * 获取允许的工作目录白名单（同时保留原始路径与 realpath，兼容 macOS /tmp -> /private/tmp）
 */
export function getAllowedRoots(): string[] {
  const candidates: string[] = [DEFAULT_WORKSPACE_DIR, os.tmpdir()];
  if (process.platform !== 'win32') {
    candidates.push('/tmp');
  }
  const extra = String(process.env.YISHE_LOCAL_SHELL_ALLOWED_DIRS || '').trim();
  if (extra) {
    for (const part of extra.split(process.platform === 'win32' ? /[;,]/ : /[:,]/)) {
      const trimmed = part.trim();
      if (trimmed) candidates.push(trimmed);
    }
  }

  const unique = new Set<string>();
  for (const item of candidates) {
    const resolved = path.resolve(item);
    unique.add(resolved);
    try {
      if (fs.existsSync(resolved)) {
        unique.add(fs.realpathSync(resolved));
      }
    } catch {
      // 忽略无法 realpath 的目录
    }
  }
  return Array.from(unique);
}

function isPathInsideRoot(target: string, root: string): boolean {
  const normalizedTarget = path.resolve(target);
  const normalizedRoot = path.resolve(root);
  if (normalizedTarget === normalizedRoot) return true;
  const prefix = normalizedRoot.endsWith(path.sep)
    ? normalizedRoot
    : `${normalizedRoot}${path.sep}`;
  return normalizedTarget.startsWith(prefix);
}

export function resolveAndValidateCwd(inputCwd?: string): string {
  const roots = getAllowedRoots();
  let target = inputCwd ? String(inputCwd).trim() : '';
  if (!target) {
    target = fs.existsSync(DEFAULT_WORKSPACE_DIR)
      ? DEFAULT_WORKSPACE_DIR
      : process.platform === 'win32'
        ? os.tmpdir()
        : '/tmp';
  }
  const resolved = path.resolve(target);
  if (!fs.existsSync(resolved)) {
    throw new Error(`工作目录不存在: ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  if (!stat.isDirectory()) {
    throw new Error(`工作目录不是文件夹: ${resolved}`);
  }
  let realTarget = resolved;
  try {
    realTarget = fs.realpathSync(resolved);
  } catch {
    // 保持 resolved
  }

  const allowed = roots.some(
    (root) => isPathInsideRoot(resolved, root) || isPathInsideRoot(realTarget, root),
  );
  if (!allowed) {
    throw new Error(
      `工作目录不在白名单内: ${resolved}。允许的根目录: ${[
        DEFAULT_WORKSPACE_DIR,
        process.platform === 'win32' ? os.tmpdir() : '/tmp',
      ].join(', ')}`,
    );
  }
  return resolved;
}

const DANGEROUS_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /(?:^|[;&|(\s])sudo(?:\s|$)/, reason: '禁止执行提权命令 sudo' },
  {
    pattern:
      /\brm\s+(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--recursive\s+--force|--force\s+--recursive)\s+(?:\/(?:\*|\s|$)|~(?:\s|\/\*|$)|\$HOME(?:\s|\/\*|$))/,
    reason: '禁止强制递归删除根目录或用户主目录',
  },
  {
    pattern: /(?:^|[;&|(\s])(?:mkfs(?:\.[a-z0-9]+)?|shutdown|reboot|halt|poweroff)(?:\s|$)/,
    reason: '禁止执行磁盘格式化或关机重启命令',
  },
  {
    pattern: /\bdd\s+if=/,
    reason: '禁止执行底层块设备写入命令 dd',
  },
  {
    pattern: /\bdiskutil\s+erase/i,
    reason: '禁止执行磁盘擦除命令 diskutil erase',
  },
  {
    pattern: /(?:^|[\s'"=/:])(?:\/System(?:\/|\s|$)|\/Library\/Keychains|~\/\.ssh|\/\.ssh(?:\/|\s|$)|id_rsa\b|id_ed25519\b)/,
    reason: '禁止访问系统核心目录或 SSH 私钥路径',
  },
];

export function validateCommand(command: string): { ok: boolean; reason?: string } {
  const trimmed = String(command || '').trim();
  if (!trimmed) {
    return { ok: false, reason: 'command 不能为空' };
  }
  for (const rule of DANGEROUS_PATTERNS) {
    if (rule.pattern.test(trimmed)) {
      return { ok: false, reason: rule.reason };
    }
  }
  return { ok: true };
}

function truncateOutput(text: string, maxChars = MAX_OUTPUT_CHARS): string {
  if (text.length <= maxChars) return text;
  const headLen = Math.floor(maxChars * 0.35);
  const tailLen = maxChars - headLen;
  const omitted = text.length - maxChars;
  return `${text.slice(0, headLen)}\n... [truncated ${omitted} chars] ...\n${text.slice(text.length - tailLen)}`;
}

async function safeWriteAuditLog(
  level: 'INFO' | 'WARN' | 'ERROR',
  message: string,
  context?: Record<string, any>,
): Promise<void> {
  try {
    if (process.versions?.electron) {
      const { writeClientLog } = await import('../../clientLogger');
      writeClientLog({
        level,
        module: 'mcp-local-shell',
        message,
        context,
      });
    }
  } catch {
    // 审计日志失败不影响主流程
  }
}

function buildChildEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...process.env, ...(extra || {}) };
  if (process.platform !== 'win32') {
    const fallbackPaths = [
      '/opt/homebrew/bin',
      '/opt/homebrew/sbin',
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
      '/usr/sbin',
      '/sbin',
      path.join(os.homedir(), '.local', 'bin'),
    ];
    const existing = String(merged.PATH || '')
      .split(':')
      .filter(Boolean);
    const seen = new Set(existing);
    for (const dir of fallbackPaths) {
      if (!seen.has(dir)) {
        existing.push(dir);
        seen.add(dir);
      }
    }
    merged.PATH = existing.join(':');
  }
  return merged;
}

function getShellInvocation(command: string): { file: string; args: string[] } {
  if (process.platform === 'win32') {
    return {
      file: process.env.COMSPEC || 'cmd.exe',
      args: ['/d', '/s', '/c', command],
    };
  }
  return {
    file: '/bin/bash',
    args: ['-c', command],
  };
}

function isPidAlive(pid: number): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    // EPERM 说明进程存在但无权发信号（极少见），ESRCH 说明已退出
    return err?.code === 'EPERM';
  }
}

function killProcessTree(pid: number, signal: NodeJS.Signals): void {
  if (!pid || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      // ignore
    }
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // 进程可能已退出
    }
  }
}

function toJsonResult(payload: Record<string, any>, isError = false): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    isError,
  };
}

// 持久化任务表（支持跨进程 / 无状态 stdio MCP）
function loadPersistedJobs(): Map<string, LocalJobRecord> {
  const map = new Map<string, LocalJobRecord>();
  const file = getJobsRegistryPath();
  if (!fs.existsSync(file)) return map;
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const arr = JSON.parse(raw);
    if (Array.isArray(arr)) {
      for (const item of arr) {
        if (item && typeof item.jobId === 'string') {
          map.set(item.jobId, item as LocalJobRecord);
        }
      }
    }
  } catch {
    // 注册表损坏时回退为空
  }
  return map;
}

function savePersistedJobs(map: Map<string, LocalJobRecord>): void {
  const dir = getJobsLogDir();
  fs.mkdirSync(dir, { recursive: true });
  let list = Array.from(map.values()).sort((a, b) => b.startedAtMs - a.startedAtMs);
  if (list.length > MAX_STORED_JOBS) {
    const running = list.filter((j) => j.status === 'running');
    const finished = list.filter((j) => j.status !== 'running').slice(0, Math.max(0, MAX_STORED_JOBS - running.length));
    list = [...running, ...finished].sort((a, b) => b.startedAtMs - a.startedAtMs);
  }
  const file = getJobsRegistryPath();
  const tmpFile = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(list, null, 2), 'utf8');
  fs.renameSync(tmpFile, file);
}

function parseCompletionMarker(logPath: string): { endedAt?: string; exitCode?: number } {
  if (!fs.existsSync(logPath)) return {};
  try {
    const tail = readTailLines(logPath, 20).content;
    const m = tail.match(/\[yishe-local-job\]\s+endedAt=(\S+)\s+(?:status=\S+\s+)?exitCode=(-?\d+)/);
    if (m) {
      return { endedAt: m[1], exitCode: Number(m[2]) };
    }
  } catch {
    // ignore
  }
  return {};
}

function reconcileJobState(job: LocalJobRecord): boolean {
  if (job.status !== 'running') return false;
  if (isPidAlive(job.pid)) return false;

  const marker = parseCompletionMarker(job.logPath);
  const exitCode = marker.exitCode ?? 0;
  const endedAt = marker.endedAt || new Date().toISOString();
  job.exitCode = exitCode;
  job.endedAt = endedAt;
  job.endedAtMs = Date.parse(endedAt) || Date.now();
  job.status = exitCode === 0 ? 'exited' : 'failed';
  return true;
}

function serializeJob(job: LocalJobRecord) {
  const endMs = job.endedAtMs ?? Date.now();
  return {
    jobId: job.jobId,
    name: job.name,
    pid: job.pid,
    status: job.status,
    exitCode: job.exitCode,
    signal: job.signal,
    cwd: job.cwd,
    command: job.command,
    logPath: job.logPath,
    startedAt: job.startedAt,
    endedAt: job.endedAt,
    durationMs: Math.max(0, endMs - job.startedAtMs),
    ...(job.error ? { error: job.error } : {}),
  };
}

/**
 * 同步执行命令或脚本
 */
export async function executeLocalExec(args: {
  command: string;
  cwd?: string;
  timeoutSec?: number;
  env?: Record<string, string>;
}): Promise<CallToolResult> {
  const check = validateCommand(args.command);
  if (!check.ok) {
    void safeWriteAuditLog('WARN', 'local_exec 被安全策略拦截', {
      command: args.command,
      reason: check.reason,
    });
    return toJsonResult({ success: false, blocked: true, error: check.reason }, true);
  }

  let cwd: string;
  try {
    cwd = resolveAndValidateCwd(args.cwd);
  } catch (err: any) {
    return toJsonResult({ success: false, error: err?.message || String(err) }, true);
  }

  const timeoutSec = Math.min(
    MAX_TIMEOUT_SEC,
    Math.max(1, Number(args.timeoutSec) || DEFAULT_TIMEOUT_SEC),
  );
  const startedAtMs = Date.now();
  const { file, args: shellArgs } = getShellInvocation(args.command);

  void safeWriteAuditLog('INFO', 'local_exec 开始执行', {
    cwd,
    timeoutSec,
    command: args.command,
  });

  return new Promise<CallToolResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const child = spawn(file, shellArgs, {
      cwd,
      env: buildChildEnv(args.env),
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const killTimer = setTimeout(() => {
      timedOut = true;
      if (child.pid) {
        killProcessTree(child.pid, 'SIGTERM');
        setTimeout(() => {
          if (!settled && child.pid) {
            killProcessTree(child.pid, 'SIGKILL');
          }
        }, 2000);
      }
    }, timeoutSec * 1000);

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (stdout.length < MAX_OUTPUT_CHARS * 4) {
        stdout += chunk.toString();
      }
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length < MAX_OUTPUT_CHARS * 4) {
        stderr += chunk.toString();
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      const durationMs = Date.now() - startedAtMs;
      void safeWriteAuditLog('ERROR', 'local_exec 启动失败', {
        cwd,
        command: args.command,
        error: err.message,
      });
      resolve(
        toJsonResult(
          {
            success: false,
            exitCode: null,
            signal: null,
            timedOut: false,
            durationMs,
            cwd,
            stdout: truncateOutput(stdout),
            stderr: truncateOutput(stderr),
            error: err.message,
          },
          true,
        ),
      );
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      const durationMs = Date.now() - startedAtMs;
      const success = !timedOut && code === 0;
      void safeWriteAuditLog(success ? 'INFO' : 'WARN', 'local_exec 执行完成', {
        cwd,
        command: args.command,
        exitCode: code,
        signal,
        timedOut,
        durationMs,
      });
      resolve(
        toJsonResult(
          {
            success,
            exitCode: code,
            signal,
            timedOut,
            durationMs,
            cwd,
            stdout: truncateOutput(stdout),
            stderr: truncateOutput(stderr),
          },
          false,
        ),
      );
    });
  });
}

/**
 * 后台启动长耗时脚本/任务
 */
export async function executeLocalJobStart(args: {
  command: string;
  cwd?: string;
  name?: string;
  env?: Record<string, string>;
}): Promise<CallToolResult> {
  const check = validateCommand(args.command);
  if (!check.ok) {
    void safeWriteAuditLog('WARN', 'local_job_start 被安全策略拦截', {
      command: args.command,
      reason: check.reason,
    });
    return toJsonResult({ success: false, blocked: true, error: check.reason }, true);
  }

  let cwd: string;
  try {
    cwd = resolveAndValidateCwd(args.cwd);
  } catch (err: any) {
    return toJsonResult({ success: false, error: err?.message || String(err) }, true);
  }

  const logDir = getJobsLogDir();
  fs.mkdirSync(logDir, { recursive: true });

  const jobId = `job_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const logPath = path.join(logDir, `${jobId}.log`);
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();

  const header = [
    `[yishe-local-job] jobId=${jobId}${args.name ? ` name=${args.name}` : ''}`,
    `[yishe-local-job] startedAt=${startedAt} cwd=${cwd}`,
    `[yishe-local-job] command=${args.command}`,
    '',
  ].join('\n');
  fs.writeFileSync(logPath, header, 'utf8');

  const logFd = fs.openSync(logPath, 'a');
  // 包装命令，确保即使父 MCP 进程提前退出，子进程结束后依然写入 endedAt 与 exitCode 标记
  const wrappedCommand =
    process.platform === 'win32'
      ? args.command
      : `(\n${args.command}\n)\n__yishe_ec=$?\nprintf '\\n[yishe-local-job] endedAt=%s exitCode=%s\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$__yishe_ec"\nexit $__yishe_ec`;
  const { file, args: shellArgs } = getShellInvocation(wrappedCommand);

  let child: ChildProcess;
  try {
    child = spawn(file, shellArgs, {
      cwd,
      env: buildChildEnv(args.env),
      detached: process.platform !== 'win32',
      stdio: ['ignore', logFd, logFd],
    });
    // 允许无状态 stdio MCP 进程在返回响应后正常退出，同时后台任务继续独立运行
    child.unref();
  } catch (err: any) {
    fs.closeSync(logFd);
    return toJsonResult({ success: false, error: err?.message || String(err) }, true);
  }

  fs.closeSync(logFd);

  const record: LocalJobRecord = {
    jobId,
    name: args.name?.trim() || undefined,
    command: args.command,
    cwd,
    pid: child.pid || 0,
    status: 'running',
    exitCode: null,
    signal: null,
    logPath,
    startedAt,
    startedAtMs,
  };

  const jobs = loadPersistedJobs();
  jobs.set(jobId, record);
  savePersistedJobs(jobs);

  void safeWriteAuditLog('INFO', 'local_job 已启动', {
    jobId,
    name: record.name,
    pid: record.pid,
    cwd,
    command: args.command,
    logPath,
  });

  return toJsonResult({
    success: true,
    ...serializeJob(record),
  });
}

/**
 * 列出所有后台任务
 */
export async function executeLocalJobList(args: {
  status?: 'all' | LocalJobStatus;
  limit?: number;
} = {}): Promise<CallToolResult> {
  const filterStatus = args.status || 'all';
  const limit = Math.min(200, Math.max(1, Number(args.limit) || 50));

  const jobs = loadPersistedJobs();
  let dirty = false;
  for (const job of jobs.values()) {
    if (reconcileJobState(job)) dirty = true;
  }
  if (dirty) savePersistedJobs(jobs);

  const all = Array.from(jobs.values()).sort((a, b) => b.startedAtMs - a.startedAtMs);
  const summary = {
    total: all.length,
    running: all.filter((j) => j.status === 'running').length,
    exited: all.filter((j) => j.status === 'exited').length,
    stopped: all.filter((j) => j.status === 'stopped').length,
    failed: all.filter((j) => j.status === 'failed').length,
  };

  const filtered =
    filterStatus === 'all' ? all : all.filter((j) => j.status === filterStatus);

  return toJsonResult({
    success: true,
    summary,
    jobs: filtered.slice(0, limit).map(serializeJob),
  });
}

function readTailLines(filePath: string, lineCount: number): {
  totalBytes: number;
  linesReturned: number;
  content: string;
} {
  const stat = fs.statSync(filePath);
  const totalBytes = stat.size;
  const readBytes = Math.min(totalBytes, MAX_LOG_READ_BYTES);
  const startPos = Math.max(0, totalBytes - readBytes);

  const buffer = Buffer.alloc(readBytes);
  const fd = fs.openSync(filePath, 'r');
  try {
    fs.readSync(fd, buffer, 0, readBytes, startPos);
  } finally {
    fs.closeSync(fd);
  }

  const text = buffer.toString('utf8');
  const allLines = text.split(/\r?\n/);
  if (allLines.length > 0 && allLines[allLines.length - 1] === '') {
    allLines.pop();
  }
  const sliced = allLines.slice(-lineCount);
  return {
    totalBytes,
    linesReturned: sliced.length,
    content: truncateOutput(sliced.join('\n'), MAX_OUTPUT_CHARS),
  };
}

/**
 * 查看指定后台任务的最新日志
 */
export async function executeLocalJobLog(args: {
  jobId: string;
  lines?: number;
}): Promise<CallToolResult> {
  const jobId = String(args.jobId || '').trim();
  if (!JOB_ID_PATTERN.test(jobId)) {
    return toJsonResult({ success: false, error: `非法 jobId: ${jobId}` }, true);
  }

  const lineCount = Math.min(2000, Math.max(1, Number(args.lines) || 100));
  const jobs = loadPersistedJobs();
  const record = jobs.get(jobId);
  if (record && reconcileJobState(record)) {
    savePersistedJobs(jobs);
  }
  const logPath = record?.logPath || path.join(getJobsLogDir(), `${jobId}.log`);

  if (!fs.existsSync(logPath)) {
    return toJsonResult({ success: false, error: `找不到任务或日志文件: ${jobId}` }, true);
  }

  try {
    const tail = readTailLines(logPath, lineCount);
    return toJsonResult({
      success: true,
      jobId,
      status: record?.status ?? 'unknown',
      exitCode: record?.exitCode ?? null,
      logPath,
      ...tail,
    });
  } catch (err: any) {
    return toJsonResult({ success: false, error: err?.message || String(err) }, true);
  }
}

/**
 * 停止指定的后台任务及其子进程树
 */
export async function executeLocalJobStop(args: {
  jobId: string;
  force?: boolean;
}): Promise<CallToolResult> {
  const jobId = String(args.jobId || '').trim();
  const jobs = loadPersistedJobs();
  const record = jobs.get(jobId);
  if (!record) {
    return toJsonResult({ success: false, error: `任务不存在: ${jobId}` }, true);
  }

  if (reconcileJobState(record)) {
    savePersistedJobs(jobs);
  }

  if (record.status !== 'running') {
    return toJsonResult({
      success: true,
      alreadyStopped: true,
      ...serializeJob(record),
    });
  }

  const initialSignal: NodeJS.Signals = args.force ? 'SIGKILL' : 'SIGTERM';
  killProcessTree(record.pid, initialSignal);

  // 等待进程退出（最多 3 秒，若未退出则补发 SIGKILL）
  const deadline = Date.now() + 3000;
  let escalated = false;
  while (isPidAlive(record.pid) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    if (!escalated && !args.force && Date.now() > deadline - 1000 && isPidAlive(record.pid)) {
      escalated = true;
      killProcessTree(record.pid, 'SIGKILL');
    }
  }

  record.status = 'stopped';
  record.signal = escalated || args.force ? 'SIGKILL' : 'SIGTERM';
  record.endedAtMs = Date.now();
  record.endedAt = new Date(record.endedAtMs).toISOString();
  jobs.set(jobId, record);
  savePersistedJobs(jobs);

  try {
    fs.appendFileSync(
      record.logPath,
      `\n[yishe-local-job] endedAt=${record.endedAt} status=stopped signal=${record.signal}\n`,
      'utf8',
    );
  } catch {
    // ignore
  }

  void safeWriteAuditLog('INFO', 'local_job 已手动停止', {
    jobId,
    pid: record.pid,
    force: Boolean(args.force),
    escalated,
  });

  return toJsonResult({
    success: true,
    alreadyStopped: false,
    escalated,
    ...serializeJob(record),
  });
}

/**
 * 供测试或清理使用：停止全部运行中后台任务
 */
export async function stopAllLocalJobs(): Promise<void> {
  const jobs = loadPersistedJobs();
  const running = Array.from(jobs.values()).filter((j) => j.status === 'running');
  await Promise.all(
    running.map((job) => executeLocalJobStop({ jobId: job.jobId, force: true })),
  );
}

export const localShellToolDefinitions = {
  localExec: {
    name: 'local_exec',
    description:
      '在客户端本机白名单目录内同步执行 Shell 命令或脚本（默认超时 60 秒），返回 exitCode、stdout 和 stderr。适合短耗时命令、查询、脚本验证。',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    zodShape: {
      command: z.string().min(1).describe('要执行的 Shell 命令或脚本调用'),
      cwd: z
        .string()
        .optional()
        .describe('工作目录（须在允许白名单内，默认 /Users/jackie/workspace）'),
      timeoutSec: z
        .number()
        .min(1)
        .max(MAX_TIMEOUT_SEC)
        .optional()
        .describe('超时秒数，默认 60，最大 600'),
      env: z
        .record(z.string(), z.string())
        .optional()
        .describe('附加环境变量键值对'),
    },
  },
  localJobStart: {
    name: 'local_job_start',
    description:
      '在客户端本机后台启动长耗时命令或脚本（如 Python 采集、批量处理），自动记录日志到 /tmp/yishe_jobs/<jobId>.log，返回 jobId、pid 和日志路径。',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    zodShape: {
      command: z.string().min(1).describe('要在后台执行的 Shell 命令或脚本'),
      cwd: z
        .string()
        .optional()
        .describe('工作目录（须在允许白名单内，默认 /Users/jackie/workspace）'),
      name: z.string().optional().describe('可选的任务名称标签，便于区分'),
      env: z
        .record(z.string(), z.string())
        .optional()
        .describe('附加环境变量键值对'),
    },
  },
  localJobList: {
    name: 'local_job_list',
    description: '列出客户端后台启动的本地任务状态（running/exited/stopped/failed）、PID、运行时长与退出码。',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    zodShape: {
      status: z
        .enum(['all', 'running', 'exited', 'stopped', 'failed'])
        .optional()
        .describe('按状态筛选，默认 all'),
      limit: z
        .number()
        .min(1)
        .max(200)
        .optional()
        .describe('返回条数上限，默认 50'),
    },
  },
  localJobLog: {
    name: 'local_job_log',
    description: '读取指定后台任务（jobId）最近 N 行日志内容，支持查看任务实时输出和结束状态。',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    zodShape: {
      jobId: z.string().min(1).describe('由 local_job_start 返回的 jobId'),
      lines: z
        .number()
        .min(1)
        .max(2000)
        .optional()
        .describe('返回末尾行数，默认 100，最大 2000'),
    },
  },
  localJobStop: {
    name: 'local_job_stop',
    description: '终止指定后台任务（jobId）及其整个子进程树。默认先发 SIGTERM，超时自动升级 SIGKILL。',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    zodShape: {
      jobId: z.string().min(1).describe('要停止的后台任务 jobId'),
      force: z.boolean().optional().describe('是否直接发送 SIGKILL 强制终止，默认 false'),
    },
  },
};
