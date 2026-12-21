/**
 * MCP Tools: cdp_tabs, cdp_inspect, cdp_screenshot, cdp_act
 * 通用、读写分离的多环境 Chrome CDP 浏览器自动化底层工具集。
 * 零 Electron 强依赖，同时兼容 stdio MCP（local-shell-mcp-stdio.mjs）与客户端内置 SSE MCP。
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types';
import { resolveWorkspaceTmpDir } from '../../workspacePaths';

const DEFAULT_CDP_PORT = 9333;
const DEFAULT_SCAN_PORTS = [9333, 9334, 9335, 9336, 9337, 9338, 9339, 9222];
const DEFAULT_CDP_TIMEOUT_MS = 12_000;
const MAX_CDP_TIMEOUT_MS = 45_000;
const MAX_TEXT_CHARS = 16_000;

export interface CdpPageTarget {
  port: number;
  id: string;
  title: string;
  url: string;
  type: string;
  webSocketDebuggerUrl?: string;
}

export interface ToolAnnotationsMeta {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

function toJsonResult(payload: Record<string, any>, isError = false): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    isError,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function discoverCandidatePorts(explicitPorts?: number[]): number[] {
  if (explicitPorts && explicitPorts.length > 0) {
    return Array.from(new Set(explicitPorts.filter((p) => Number.isInteger(p) && p > 0 && p <= 65535)));
  }
  const ports = new Set<number>(DEFAULT_SCAN_PORTS);
  try {
    const activePortFile = path.join(
      os.homedir(),
      'Library',
      'Application Support',
      'yishe-client',
      'DevToolsActivePort',
    );
    if (fs.existsSync(activePortFile)) {
      const firstLine = fs.readFileSync(activePortFile, 'utf8').split(/\r?\n/)[0]?.trim();
      const parsed = Number(firstLine);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
        ports.add(parsed);
      }
    }
  } catch {
    // 忽略读取失败
  }
  return Array.from(ports);
}

async function fetchJsonTargets(port: number, timeoutMs = 1500): Promise<CdpPageTarget[]> {
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) return [];
    const list = (await resp.json()) as any[];
    if (!Array.isArray(list)) return [];
    return list
      .filter((item) => item && item.type === 'page')
      .map((item) => ({
        port,
        id: String(item.id || ''),
        title: String(item.title || ''),
        url: String(item.url || ''),
        type: String(item.type || 'page'),
        webSocketDebuggerUrl: item.webSocketDebuggerUrl
          ? String(item.webSocketDebuggerUrl)
          : undefined,
      }));
  } catch {
    return [];
  }
}

async function resolveTargetPage(opts: {
  port?: number;
  tabId?: string;
  urlIncludes?: string;
  createNewTab?: boolean;
}): Promise<CdpPageTarget> {
  const port = Number(opts.port) || DEFAULT_CDP_PORT;

  if (opts.createNewTab) {
    const resp = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, {
      method: 'PUT',
      signal: AbortSignal.timeout(3000),
    }).catch(() =>
      fetch(`http://127.0.0.1:${port}/json/new?about:blank`, {
        signal: AbortSignal.timeout(3000),
      }),
    );
    if (resp && resp.ok) {
      const created = (await resp.json()) as any;
      if (created?.webSocketDebuggerUrl) {
        return {
          port,
          id: String(created.id || ''),
          title: String(created.title || ''),
          url: String(created.url || 'about:blank'),
          type: 'page',
          webSocketDebuggerUrl: String(created.webSocketDebuggerUrl),
        };
      }
    }
  }

  const pages = await fetchJsonTargets(port, 2500);
  if (pages.length === 0) {
    throw new Error(`CDP 端口 ${port} 未找到可用标签页，请确认浏览器环境已启动`);
  }

  if (opts.tabId) {
    const byId = pages.find((p) => p.id === opts.tabId);
    if (!byId) {
      throw new Error(`端口 ${port} 未找到 tabId=${opts.tabId} 的标签页`);
    }
    return byId;
  }

  if (opts.urlIncludes) {
    const needle = opts.urlIncludes.toLowerCase();
    const byUrl = pages.find((p) => p.url.toLowerCase().includes(needle));
    if (!byUrl) {
      throw new Error(
        `端口 ${port} 未找到 URL 包含 "${opts.urlIncludes}" 的标签页（当前标签页：${pages
          .map((p) => p.url)
          .join(', ')}）`,
      );
    }
    return byUrl;
  }

  // 默认优先返回非 chrome:// 的业务页面
  return pages.find((p) => !p.url.startsWith('chrome://') && !p.url.startsWith('about:')) || pages[0];
}

class LightweightCdpSession {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<
    number,
    {
      resolve: (val: any) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private wsUrl: string;
  private defaultTimeoutMs: number;

  constructor(wsUrl: string, defaultTimeoutMs = DEFAULT_CDP_TIMEOUT_MS) {
    this.wsUrl = wsUrl;
    this.defaultTimeoutMs = defaultTimeoutMs;
  }

  async connect(): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new Error(`CDP WebSocket 连接超时: ${this.wsUrl}`));
      }, 6000);

      ws.addEventListener('open', () => {
        clearTimeout(timer);
        this.ws = ws;
        resolve();
      });

      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error(`CDP WebSocket 连接失败: ${this.wsUrl}`));
      });

      ws.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(String(ev.data));
          if (typeof msg.id === 'number') {
            const waiter = this.pending.get(msg.id);
            if (waiter) {
              clearTimeout(waiter.timer);
              this.pending.delete(msg.id);
              if (msg.error) {
                waiter.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
              } else {
                waiter.resolve(msg.result);
              }
            }
          }
        } catch {
          // ignore non-JSON frames
        }
      });

      ws.addEventListener('close', () => {
        for (const [, waiter] of this.pending) {
          clearTimeout(waiter.timer);
          waiter.reject(new Error('CDP WebSocket 连接已关闭'));
        }
        this.pending.clear();
        if (this.ws === ws) {
          this.ws = null;
        }
      });
    });
  }

  async send(method: string, params: Record<string, any> = {}, timeoutMs?: number): Promise<any> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      await this.connect();
    }
    const id = this.nextId++;
    const effectiveTimeout = Math.min(
      MAX_CDP_TIMEOUT_MS,
      Math.max(1000, timeoutMs ?? this.defaultTimeoutMs),
    );
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 调用超时 (${effectiveTimeout}ms): ${method}`));
      }, effectiveTimeout);

      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws!.send(JSON.stringify({ id, method, params }));
      } catch (err: any) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async evalValue<T = any>(
    expression: string,
    opts?: { awaitPromise?: boolean; timeoutMs?: number },
  ): Promise<T> {
    const res = await this.send(
      'Runtime.evaluate',
      {
        expression,
        returnByValue: true,
        awaitPromise: Boolean(opts?.awaitPromise),
      },
      opts?.timeoutMs,
    );
    if (res?.exceptionDetails) {
      const detail =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        '页面脚本执行异常';
      throw new Error(detail);
    }
    return res?.result?.value as T;
  }

  close(): void {
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }
}

function buildSnapshotExpression(textLimit = 1800, within?: string): string {
  const safeLimit = Math.min(MAX_TEXT_CHARS, Math.max(200, textLimit));
  const withinLiteral = within ? JSON.stringify(within) : 'null';
  return `(() => {
    const isVisible = (el) => {
      if (!el) return false;
      const st = window.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const rootSelector = ${withinLiteral};
    const root = rootSelector ? document.querySelector(rootSelector) : document;
    if (!root) return { error: '未找到容器元素: ' + rootSelector, url: location.href, title: document.title };

    const tabs = [...root.querySelectorAll('[role=tab], .auxo-tabs-tab, .ant-tabs-tab')]
      .filter(isVisible)
      .map((el) => ({
        text: (el.innerText || '').trim().replace(/\\s+/g, ' '),
        active:
          el.getAttribute('aria-selected') === 'true' ||
          el.className.includes('active'),
      }))
      .filter((t) => t.text)
      .slice(0, 20);

    const buttons = [...root.querySelectorAll('button, [role=button]')]
      .filter(isVisible)
      .map((el) => ({
        text: (el.innerText || '').trim().replace(/\\s+/g, ' '),
        disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
      }))
      .filter((b) => b.text && b.text.length <= 40)
      .slice(0, 40);

    const modals = [...document.querySelectorAll('.auxo-modal-content, .ant-modal-content, [role=dialog]')]
      .filter(isVisible)
      .map((m) => ({
        text: (m.innerText || '').trim().slice(0, 500),
        buttons: [...m.querySelectorAll('button')]
          .filter(isVisible)
          .map((b) => (b.innerText || '').trim())
          .filter(Boolean)
          .slice(0, 10),
      }))
      .filter((m) => m.text);

    const drawers = [...document.querySelectorAll('.auxo-drawer-content, .ant-drawer-content')]
      .filter(isVisible)
      .map((d) => ({
        text: (d.innerText || '').trim().slice(0, 600),
        buttons: [...d.querySelectorAll('button')]
          .filter(isVisible)
          .map((b) => (b.innerText || '').trim())
          .filter(Boolean)
          .slice(0, 15),
        fileInputs: d.querySelectorAll('input[type=file]').length,
      }))
      .filter((d) => d.text);

    const inputs = [...root.querySelectorAll('input, textarea')]
      .filter((el) => el.type === 'file' || isVisible(el))
      .map((el) => ({
        type: el.type || el.tagName.toLowerCase(),
        placeholder: el.placeholder || '',
        value: el.type === 'password' ? '***' : String(el.value || '').slice(0, 60),
        disabled: Boolean(el.disabled),
        checked: el.type === 'checkbox' || el.type === 'radio' ? Boolean(el.checked) : undefined,
      }))
      .slice(0, 35);

    const pagination = [...root.querySelectorAll('.auxo-pagination, .ant-pagination, [class*=pagination]')]
      .filter(isVisible)
      .map((p) => (p.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 120))
      .filter(Boolean)
      .slice(0, 5);

    const toasts = [...document.querySelectorAll('.auxo-message, .auxo-notification, .ant-message, .ant-notification')]
      .filter(isVisible)
      .map((t) => (t.innerText || '').trim())
      .filter(Boolean)
      .slice(0, 5);

    const bodyText = (root === document ? document.body?.innerText : root.innerText) || '';
    const hasCaptchaOrSecurity = /安全验证|滑块|拖动滑块|图形验证码|人机验证|请完成验证|登录已过期|扫码登录/.test(
      modals.map((m) => m.text).join(' ') + ' ' + bodyText.slice(0, 600),
    );

    return {
      url: location.href,
      title: document.title,
      activeTab: tabs.find((t) => t.active)?.text || '',
      tabs,
      buttons,
      modals,
      drawers,
      inputs,
      checkboxes: {
        total: root.querySelectorAll('input[type=checkbox]').length,
        enabled: [...root.querySelectorAll('tbody input[type=checkbox]')].filter((c) => !c.disabled).length,
        checked: [...root.querySelectorAll('tbody input[type=checkbox]')].filter((c) => c.checked).length,
      },
      tableRowCount: root.querySelectorAll('tbody tr').length,
      pagination,
      toasts,
      hasCaptchaOrSecurity,
      textPreview: bodyText.trim().slice(0, ${safeLimit}),
    };
  })()`;
}

/**
 * 1. 只读：列出活跃的 CDP 浏览器标签页
 */
export async function executeCdpTabs(args: {
  port?: number;
  ports?: number[];
} = {}): Promise<CallToolResult> {
  const ports = args.port
    ? [Number(args.port)]
    : discoverCandidatePorts(args.ports);

  const results = await Promise.all(
    ports.map(async (port) => {
      const pages = await fetchJsonTargets(port, 1200);
      return { port, pages };
    }),
  );

  const activePorts = results.filter((r) => r.pages.length > 0);
  const tabs = activePorts.flatMap((r) =>
    r.pages.map((p) => ({
      port: p.port,
      tabId: p.id,
      title: p.title,
      url: p.url,
    })),
  );

  return toJsonResult({
    success: true,
    scannedPorts: ports,
    activePorts: activePorts.map((r) => r.port),
    totalTabs: tabs.length,
    tabs,
  });
}

/**
 * 2. 只读：探测页面结构化状态，或执行只读 JS 表达式
 */
export async function executeCdpInspect(args: {
  port?: number;
  tabId?: string;
  urlIncludes?: string;
  expression?: string;
  includeSnapshot?: boolean;
  within?: string;
  textLimit?: number;
  timeoutMs?: number;
} = {}): Promise<CallToolResult> {
  let session: LightweightCdpSession | null = null;
  try {
    const page = await resolveTargetPage({
      port: args.port,
      tabId: args.tabId,
      urlIncludes: args.urlIncludes,
    });
    if (!page.webSocketDebuggerUrl) {
      return toJsonResult({ success: false, error: '目标标签页缺少 webSocketDebuggerUrl' }, true);
    }

    session = new LightweightCdpSession(page.webSocketDebuggerUrl, args.timeoutMs || DEFAULT_CDP_TIMEOUT_MS);
    await session.connect();

    const payload: Record<string, any> = {
      success: true,
      port: page.port,
      tabId: page.id,
      url: page.url,
      title: page.title,
    };

    const needSnapshot = args.includeSnapshot ?? !args.expression;
    if (needSnapshot) {
      payload.snapshot = await session.evalValue(
        buildSnapshotExpression(args.textLimit ?? 1800, args.within),
        { timeoutMs: args.timeoutMs },
      );
    }

    if (args.expression) {
      payload.evalResult = await session.evalValue(args.expression, {
        awaitPromise: true,
        timeoutMs: args.timeoutMs,
      });
    }

    return toJsonResult(payload);
  } catch (err: any) {
    return toJsonResult({ success: false, error: err?.message || String(err) }, true);
  } finally {
    session?.close();
  }
}

/**
 * 3. 只读：对目标标签页截图并保存（可选直接返回图片块）
 */
export async function executeCdpScreenshot(args: {
  port?: number;
  tabId?: string;
  urlIncludes?: string;
  fullPage?: boolean;
  format?: 'png' | 'jpeg';
  quality?: number;
  savePath?: string;
  returnImage?: boolean;
} = {}): Promise<CallToolResult> {
  let session: LightweightCdpSession | null = null;
  try {
    const page = await resolveTargetPage({
      port: args.port,
      tabId: args.tabId,
      urlIncludes: args.urlIncludes,
    });
    if (!page.webSocketDebuggerUrl) {
      return toJsonResult({ success: false, error: '目标标签页缺少 webSocketDebuggerUrl' }, true);
    }

    session = new LightweightCdpSession(page.webSocketDebuggerUrl, 15_000);
    await session.connect();

    const format = args.format || 'jpeg';
    const captureParams: Record<string, any> = {
      format,
      captureBeyondViewport: Boolean(args.fullPage),
    };
    if (format === 'jpeg') {
      captureParams.quality = Math.min(100, Math.max(20, Number(args.quality) || 75));
    }

    const res = await session.send('Page.captureScreenshot', captureParams, 15_000);
    const base64Data = String(res?.data || '');
    if (!base64Data) {
      return toJsonResult({ success: false, error: '截图返回为空' }, true);
    }

    const defaultDir = resolveWorkspaceTmpDir('browser-screenshots', 'yishe_screenshots');
    fs.mkdirSync(defaultDir, { recursive: true });
    const ext = format === 'png' ? 'png' : 'jpg';
    const targetPath = args.savePath
      ? path.resolve(args.savePath)
      : path.join(defaultDir, `cdp_${page.port}_${Date.now()}.${ext}`);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const buf = Buffer.from(base64Data, 'base64');
    fs.writeFileSync(targetPath, buf);

    const content: CallToolResult['content'] = [
      {
        type: 'text',
        text: JSON.stringify(
          {
            success: true,
            port: page.port,
            tabId: page.id,
            url: page.url,
            title: page.title,
            savePath: targetPath,
            bytes: buf.length,
            format,
          },
          null,
          2,
        ),
      },
    ];

    if (args.returnImage) {
      content.push({
        type: 'image',
        data: base64Data,
        mimeType: format === 'png' ? 'image/png' : 'image/jpeg',
      } as any);
    }

    return { content, isError: false };
  } catch (err: any) {
    return toJsonResult({ success: false, error: err?.message || String(err) }, true);
  } finally {
    session?.close();
  }
}

const cdpActionSchema = z.object({
  type: z
    .enum([
      'navigate',
      'reload',
      'click',
      'fill',
      'press_key',
      'wait',
      'wait_for',
      'upload_file',
      'wait_download',
      'eval',
      'inspect',
    ])
    .describe('动作类型'),
  url: z.string().optional().describe('navigate 时的目标 URL'),
  selector: z.string().optional().describe('CSS 选择器'),
  text: z.string().optional().describe('按可见文本匹配目标（click / wait_for）'),
  exact: z.boolean().optional().describe('文本是否精确匹配，默认 false（包含匹配）'),
  within: z
    .string()
    .optional()
    .describe('限定查找范围的容器选择器，如 .auxo-drawer-content 或 .auxo-modal-content'),
  index: z.number().int().min(0).optional().describe('多个匹配项时取第几个，默认 0'),
  placeholder: z.string().optional().describe('fill 时按 placeholder 匹配输入框'),
  value: z.string().optional().describe('fill 时填入的值'),
  key: z.string().optional().describe('press_key 时的按键名，如 Enter / Escape / Tab'),
  ms: z.number().int().min(0).max(30_000).optional().describe('wait 时等待毫秒数'),
  waitMs: z.number().int().min(0).max(30_000).optional().describe('动作完成后的额外等待毫秒数'),
  state: z.enum(['present', 'absent']).optional().describe('wait_for 目标状态，默认 present'),
  timeoutMs: z.number().int().min(500).max(45_000).optional().describe('单步超时毫秒数'),
  files: z.array(z.string()).optional().describe('upload_file 时的本地文件绝对路径列表'),
  downloadDir: z.string().optional().describe('wait_download 监听的下载目录'),
  filenameIncludes: z.string().optional().describe('wait_download 过滤文件名包含的关键词'),
  expression: z.string().optional().describe('eval 时要执行的 JS 表达式（支持 Promise）'),
  textLimit: z.number().int().min(200).max(MAX_TEXT_CHARS).optional().describe('inspect 时正文预览字数'),
});

type CdpAction = z.infer<typeof cdpActionSchema>;

function snapshotDirFiles(dir: string): Set<string> {
  if (!dir || !fs.existsSync(dir)) return new Set();
  return new Set(fs.readdirSync(dir));
}

/**
 * 4. 通用执行引擎：在一次调用中顺序执行多个浏览器原子动作
 */
export async function executeCdpAct(args: {
  port?: number;
  tabId?: string;
  urlIncludes?: string;
  createNewTab?: boolean;
  downloadDir?: string;
  stopOnError?: boolean;
  abortOnCaptcha?: boolean;
  actions: CdpAction[];
}): Promise<CallToolResult> {
  const stopOnError = args.stopOnError ?? true;
  const stepResults: Array<Record<string, any>> = [];
  let session: LightweightCdpSession | null = null;
  let currentPage: CdpPageTarget | null = null;

  try {
    currentPage = await resolveTargetPage({
      port: args.port,
      tabId: args.tabId,
      urlIncludes: args.urlIncludes,
      createNewTab: args.createNewTab,
    });
    if (!currentPage.webSocketDebuggerUrl) {
      return toJsonResult({ success: false, error: '目标标签页缺少 webSocketDebuggerUrl' }, true);
    }

    session = new LightweightCdpSession(currentPage.webSocketDebuggerUrl, DEFAULT_CDP_TIMEOUT_MS);
    await session.connect();

    let baselineDownloadFiles = new Set<string>();
    if (args.downloadDir) {
      const resolvedDir = path.resolve(args.downloadDir);
      fs.mkdirSync(resolvedDir, { recursive: true });
      baselineDownloadFiles = snapshotDirFiles(resolvedDir);
      await session.send('Browser.setDownloadBehavior', {
        behavior: 'allow',
        downloadPath: resolvedDir,
      });
    }

    for (let i = 0; i < args.actions.length; i++) {
      const act = args.actions[i];
      const stepStart = Date.now();
      try {
        let output: any = null;

        if (act.type === 'navigate') {
          if (!act.url) throw new Error('navigate 缺少 url');
          await session.send('Page.enable').catch(() => undefined);
          try {
            await session.send('Page.navigate', { url: act.url }, act.timeoutMs || 15_000);
          } catch (navErr: any) {
            // 从 chrome://newtab 跳转到 https 时可能触发进程切换导致旧 WS 超时/断开，自动重连同 tabId
            await sleep(2500);
            const refreshed = await resolveTargetPage({
              port: currentPage.port,
              tabId: currentPage.id,
            }).catch(() =>
              resolveTargetPage({
                port: currentPage!.port,
                urlIncludes: act.url!.split('?')[0].slice(0, 40),
              }),
            );
            currentPage = refreshed;
            session.close();
            session = new LightweightCdpSession(refreshed.webSocketDebuggerUrl!, DEFAULT_CDP_TIMEOUT_MS);
            await session.connect();
            output = { navigated: true, reconnected: true, note: navErr?.message };
          }
          if (act.waitMs) await sleep(act.waitMs);
          if (!output) {
            output = { navigated: true, url: await session.evalValue('location.href').catch(() => act.url) };
          }
        } else if (act.type === 'reload') {
          await session.send('Page.reload', { ignoreCache: false }, act.timeoutMs || 15_000);
          if (act.waitMs) await sleep(act.waitMs);
          output = { reloaded: true };
        } else if (act.type === 'wait') {
          const ms = Number(act.ms ?? act.waitMs ?? 1000);
          await sleep(ms);
          output = { waitedMs: ms };
        } else if (act.type === 'click') {
          const expr = `(() => {
            const isVisible = (el) => {
              if (!el) return false;
              const st = window.getComputedStyle(el);
              if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            };
            const withinSel = ${act.within ? JSON.stringify(act.within) : 'null'};
            const roots = withinSel ? [...document.querySelectorAll(withinSel)].filter(isVisible) : [document];
            const root = roots[roots.length - 1];
            if (!root) return { ok: false, error: '未找到可见容器: ' + withinSel };

            const selector = ${act.selector ? JSON.stringify(act.selector) : 'null'};
            const text = ${act.text ? JSON.stringify(act.text) : 'null'};
            const exact = ${Boolean(act.exact)};
            const idx = ${Number(act.index || 0)};

            let candidates = [];
            if (selector) {
              candidates = [...root.querySelectorAll(selector)];
            } else if (text) {
              candidates = [...root.querySelectorAll('button, a, [role=button], [role=tab], li, label, span, div')];
            } else {
              return { ok: false, error: 'click 必须提供 selector 或 text' };
            }

            if (text) {
              candidates = candidates.filter((el) => {
                if (!isVisible(el)) return false;
                const t = (el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' ');
                if (!t) return false;
                return exact ? t === text : t.includes(text);
              });
              // 优先选最内层（文本最短）的元素，避免点到外层大容器
              candidates.sort((a, b) => (a.innerText || '').length - (b.innerText || '').length);
            } else {
              const vis = candidates.filter((el) => el.type === 'checkbox' || isVisible(el));
              if (vis.length) candidates = vis;
            }

            const target = candidates[idx];
            if (!target) return { ok: false, error: '未找到匹配元素' };
            target.scrollIntoView({ block: 'center', inline: 'center' });
            target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
            target.click();
            return {
              ok: true,
              tag: target.tagName,
              text: (target.innerText || '').trim().slice(0, 80),
              matchedCount: candidates.length,
            };
          })()`;
          output = await session.evalValue(expr, { timeoutMs: act.timeoutMs });
          if (!output?.ok) throw new Error(output?.error || 'click 失败');
          if (act.waitMs) await sleep(act.waitMs);
        } else if (act.type === 'fill') {
          if (act.value === undefined) throw new Error('fill 缺少 value');
          const expr = `(() => {
            const withinSel = ${act.within ? JSON.stringify(act.within) : 'null'};
            const roots = withinSel ? [...document.querySelectorAll(withinSel)] : [document];
            const root = roots[roots.length - 1];
            if (!root) return { ok: false, error: '未找到容器: ' + withinSel };

            const selector = ${act.selector ? JSON.stringify(act.selector) : 'null'};
            const placeholder = ${act.placeholder ? JSON.stringify(act.placeholder) : 'null'};
            const idx = ${Number(act.index || 0)};
            const val = ${JSON.stringify(act.value)};

            let inputs = selector
              ? [...root.querySelectorAll(selector)]
              : [...root.querySelectorAll('input, textarea')];
            if (placeholder) {
              inputs = inputs.filter((el) => (el.placeholder || '').includes(placeholder));
            }
            const target = inputs[idx];
            if (!target) return { ok: false, error: '未找到目标输入框' };

            const isTextarea = target.tagName === 'TEXTAREA';
            const proto = isTextarea ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            target.focus();
            if (setter) setter.call(target, String(val));
            else target.value = String(val);
            target.dispatchEvent(new Event('input', { bubbles: true }));
            target.dispatchEvent(new Event('change', { bubbles: true }));
            target.dispatchEvent(new Event('blur', { bubbles: true }));
            return { ok: true, value: target.value, placeholder: target.placeholder || '' };
          })()`;
          output = await session.evalValue(expr, { timeoutMs: act.timeoutMs });
          if (!output?.ok) throw new Error(output?.error || 'fill 失败');
          if (act.waitMs) await sleep(act.waitMs);
        } else if (act.type === 'press_key') {
          if (!act.key) throw new Error('press_key 缺少 key');
          await session.send('Input.dispatchKeyEvent', { type: 'keyDown', key: act.key });
          await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: act.key });
          if (act.waitMs) await sleep(act.waitMs);
          output = { pressed: act.key };
        } else if (act.type === 'wait_for') {
          const timeoutMs = act.timeoutMs || 15_000;
          const desired = act.state || 'present';
          const deadline = Date.now() + timeoutMs;
          let matched = false;
          while (Date.now() < deadline) {
            const exists = await session.evalValue<boolean>(`(() => {
              const withinSel = ${act.within ? JSON.stringify(act.within) : 'null'};
              const root = withinSel ? document.querySelector(withinSel) : document;
              if (!root) return false;
              const sel = ${act.selector ? JSON.stringify(act.selector) : 'null'};
              const txt = ${act.text ? JSON.stringify(act.text) : 'null'};
              if (sel) {
                const els = [...root.querySelectorAll(sel)];
                if (!txt) return els.length > 0;
                return els.some((e) => (e.innerText || '').includes(txt));
              }
              if (txt) {
                return ((root === document ? document.body?.innerText : root.innerText) || '').includes(txt);
              }
              return false;
            })()`);
            if ((desired === 'present' && exists) || (desired === 'absent' && !exists)) {
              matched = true;
              break;
            }
            await sleep(400);
          }
          if (!matched) {
            throw new Error(`wait_for 超时 (${timeoutMs}ms): state=${desired}, selector=${act.selector || ''}, text=${act.text || ''}`);
          }
          output = { matched: true, state: desired };
        } else if (act.type === 'upload_file') {
          if (!act.files || act.files.length === 0) throw new Error('upload_file 缺少 files');
          for (const f of act.files) {
            if (!fs.existsSync(f)) throw new Error(`待上传文件不存在: ${f}`);
          }
          await session.send('DOM.enable');
          await session.send('DOM.getDocument', { depth: 1 });
          const sel = act.selector || 'input[type=file]';
          const evalObj = await session.send('Runtime.evaluate', {
            expression: `(() => {
              const withinSel = ${act.within ? JSON.stringify(act.within) : 'null'};
              const roots = withinSel ? [...document.querySelectorAll(withinSel)] : [document];
              const list = [];
              for (let i = roots.length - 1; i >= 0; i--) {
                const found = [...roots[i].querySelectorAll(${JSON.stringify(sel)})];
                if (found.length) { list.push(...found); break; }
              }
              return list[${Number(act.index || 0)}] || list[list.length - 1] || null;
            })()`,
            returnByValue: false,
          });
          const objId = evalObj?.result?.objectId;
          if (!objId) throw new Error(`未找到文件上传控件: ${sel}`);
          const { nodeId } = await session.send('DOM.requestNode', { objectId: objId });
          if (!nodeId) throw new Error('DOM.requestNode 未返回有效 nodeId');
          await session.send('DOM.setFileInputFiles', { nodeId, files: act.files });
          if (act.waitMs) await sleep(act.waitMs);
          output = { uploaded: true, files: act.files };
        } else if (act.type === 'wait_download') {
          const dir = path.resolve(act.downloadDir || args.downloadDir || resolveWorkspaceTmpDir('browser-downloads', 'yishe_downloads'));
          fs.mkdirSync(dir, { recursive: true });
          const timeoutMs = act.timeoutMs || 25_000;
          const deadline = Date.now() + timeoutMs;
          let foundFile: string | null = null;
          while (Date.now() < deadline) {
            const entries = fs.readdirSync(dir);
            const candidates = entries.filter((name) => {
              if (name.endsWith('.crdownload') || name.endsWith('.tmp') || name.startsWith('.')) return false;
              if (baselineDownloadFiles.has(name)) return false;
              if (act.filenameIncludes && !name.includes(act.filenameIncludes)) return false;
              return true;
            });
            if (candidates.length > 0) {
              candidates.sort((a, b) => {
                const sa = fs.statSync(path.join(dir, a)).mtimeMs;
                const sb = fs.statSync(path.join(dir, b)).mtimeMs;
                return sb - sa;
              });
              foundFile = path.join(dir, candidates[0]);
              baselineDownloadFiles.add(candidates[0]);
              break;
            }
            await sleep(400);
          }
          if (!foundFile) {
            throw new Error(`等待下载文件超时 (${timeoutMs}ms): ${dir}`);
          }
          const stat = fs.statSync(foundFile);
          output = { downloaded: true, filePath: foundFile, bytes: stat.size };
        } else if (act.type === 'eval') {
          if (!act.expression) throw new Error('eval 缺少 expression');
          output = await session.evalValue(act.expression, {
            awaitPromise: true,
            timeoutMs: act.timeoutMs,
          });
          if (act.waitMs) await sleep(act.waitMs);
        } else if (act.type === 'inspect') {
          output = await session.evalValue(
            buildSnapshotExpression(act.textLimit ?? 1500, act.within),
            { timeoutMs: act.timeoutMs },
          );
        }

        stepResults.push({
          step: i,
          type: act.type,
          ok: true,
          durationMs: Date.now() - stepStart,
          output,
        });

        if (args.abortOnCaptcha && act.type !== 'wait') {
          const hasCaptcha = await session
            .evalValue<boolean>(
              `/安全验证|滑块|拖动滑块|图形验证码|人机验证|请完成验证/.test((document.querySelector('.auxo-modal-content, [role=dialog]')?.innerText || ''))`,
              { timeoutMs: 3000 },
            )
            .catch(() => false);
          if (hasCaptcha) {
            return toJsonResult({
              success: false,
              pausedForCaptcha: true,
              stoppedAtStep: i,
              port: currentPage.port,
              tabId: currentPage.id,
              steps: stepResults,
            });
          }
        }
      } catch (stepErr: any) {
        stepResults.push({
          step: i,
          type: act.type,
          ok: false,
          durationMs: Date.now() - stepStart,
          error: stepErr?.message || String(stepErr),
        });
        if (stopOnError) {
          return toJsonResult(
            {
              success: false,
              stoppedAtStep: i,
              port: currentPage.port,
              tabId: currentPage.id,
              steps: stepResults,
            },
            true,
          );
        }
      }
    }

    return toJsonResult({
      success: true,
      port: currentPage.port,
      tabId: currentPage.id,
      totalSteps: stepResults.length,
      steps: stepResults,
    });
  } catch (err: any) {
    return toJsonResult(
      {
        success: false,
        error: err?.message || String(err),
        steps: stepResults,
      },
      true,
    );
  } finally {
    session?.close();
  }
}

export const localBrowserToolDefinitions = {
  cdpTabs: {
    name: 'cdp_tabs',
    description:
      '【只读】列出本机一个或多个 Chrome CDP 端口（默认自动扫描 9333-9339、9222 及 yishe-client 活跃端口）的所有已打开页面标签（port、tabId、title、url）。',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    } satisfies ToolAnnotationsMeta,
    zodShape: {
      port: z.number().int().optional().describe('指定单个 CDP 端口（如 9333）；留空则自动扫描全部活跃环境'),
      ports: z.array(z.number().int()).optional().describe('指定要扫描的端口数组'),
    },
  },
  cdpInspect: {
    name: 'cdp_inspect',
    description:
      '【只读】探测指定 CDP 标签页的结构化 DOM 状态（当前页签、按钮、弹窗/抽屉、输入框、复选框统计、分页、提示消息、验证码检测与正文预览），也支持执行自定义只读 JS 表达式。',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    } satisfies ToolAnnotationsMeta,
    zodShape: {
      port: z.number().int().optional().describe('CDP 端口，默认 9333'),
      tabId: z.string().optional().describe('目标标签页 tabId（由 cdp_tabs 返回）'),
      urlIncludes: z.string().optional().describe('按 URL 关键词匹配目标标签页'),
      expression: z.string().optional().describe('可选：在页面执行的只读 JS 表达式（返回可 JSON 序列化的值）'),
      includeSnapshot: z.boolean().optional().describe('是否同时返回结构化页面快照；未传 expression 时默认 true'),
      within: z.string().optional().describe('限定快照范围的容器 CSS 选择器'),
      textLimit: z.number().int().min(200).max(MAX_TEXT_CHARS).optional().describe('正文预览最大字符数，默认 1800'),
      timeoutMs: z.number().int().min(1000).max(MAX_CDP_TIMEOUT_MS).optional().describe('单次探测超时毫秒数，默认 12000'),
    },
  },
  cdpScreenshot: {
    name: 'cdp_screenshot',
    description:
      '【只读】对指定 CDP 标签页截图并保存到本地临时目录（/tmp/yishe_screenshots），可选直接返回图片内容供视觉检查。',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    } satisfies ToolAnnotationsMeta,
    zodShape: {
      port: z.number().int().optional().describe('CDP 端口，默认 9333'),
      tabId: z.string().optional().describe('目标标签页 tabId'),
      urlIncludes: z.string().optional().describe('按 URL 关键词匹配目标标签页'),
      fullPage: z.boolean().optional().describe('是否截取整页，默认 false'),
      format: z.enum(['png', 'jpeg']).optional().describe('图片格式，默认 jpeg'),
      quality: z.number().int().min(20).max(100).optional().describe('JPEG 质量（20-100），默认 75'),
      savePath: z.string().optional().describe('可选自定义保存路径'),
      returnImage: z.boolean().optional().describe('是否在结果中直接附带图片内容块，默认 false'),
    },
  },
  cdpAct: {
    name: 'cdp_act',
    description:
      '通用多步浏览器执行器：在一次调用中顺序执行多个页面动作（navigate/reload/click/fill/press_key/wait/wait_for/upload_file/wait_download/eval/inspect），兼容 React/Vue 受控输入框、抽屉/弹窗局部定位、文件上传与下载等待，并支持验证码自动熔断。',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    } satisfies ToolAnnotationsMeta,
    zodShape: {
      port: z.number().int().optional().describe('CDP 端口，默认 9333'),
      tabId: z.string().optional().describe('目标标签页 tabId'),
      urlIncludes: z.string().optional().describe('按 URL 关键词匹配目标标签页'),
      createNewTab: z.boolean().optional().describe('是否新建标签页执行，默认 false'),
      downloadDir: z.string().optional().describe('若包含下载操作，提前指定浏览器下载目录'),
      stopOnError: z.boolean().optional().describe('某一步失败时是否立即中止，默认 true'),
      abortOnCaptcha: z.boolean().optional().describe('每步后若检测到验证码/安全弹窗是否自动暂停，默认 false'),
      actions: z.array(cdpActionSchema).min(1).describe('按顺序执行的动作数组'),
    },
  },
};
