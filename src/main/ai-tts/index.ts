import { createHash } from "crypto";
import { execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { promisify } from "util";
import { generateCosKey, uploadFileToCos } from "../cos";

const execFileAsync = promisify(execFile);

export interface AiTtsSubtitleSentence {
  index: number;
  text: string;
  startTime: number;
  endTime: number;
  duration: number;
}

export interface AiTtsSubtitleResult {
  fullText: string;
  totalDuration: number;
  sentences: AiTtsSubtitleSentence[];
  srt: string;
  hash: string;
  generatedAt: string;
  source: "client-rule";
}

export interface AiTtsProcessRequest {
  recordId: string;
  text: string;
  audioBase64?: string | null;
  sourceUrl?: string | null;
  format?: string | null;
  options?: {
    normalizeLoudness?: boolean;
    trimSilence?: boolean;
    outputFormat?: "mp3" | "wav";
    uploadToCos?: boolean;
    generateSubtitle?: boolean;
    cosCategory?: string;
    userId?: string | number | null;
    account?: string | null;
  };
}

export interface AiTtsProcessResult {
  recordId: string;
  status: "success" | "failed";
  url: string | null;
  resultUrl: string | null;
  localPath: string | null;
  format: string;
  duration: number | null;
  subtitle: AiTtsSubtitleResult | null;
  elapsedMs: number;
  engine: "yishe-client-ai-tts";
  errorMessage?: string | null;
}

export interface AiTtsServiceStatus {
  service: "ai-tts";
  running: boolean;
  available: boolean;
  state: "idle" | "busy";
  busy: boolean;
  ffmpegAvailable: boolean;
  ffprobeAvailable: boolean;
  ffmpegPath: string | null;
  ffprobePath: string | null;
  workspaceDir: string;
  activeJobs: number;
  completedCount: number;
  failedCount: number;
  lastError: string | null;
  message: string;
}

let workspaceDirectoryProvider: (() => string) | null = null;
let activeJobs = 0;
let completedCount = 0;
let failedCount = 0;
let lastError: string | null = null;
let cachedFfmpegPath: string | null | undefined = undefined;
let cachedFfprobePath: string | null | undefined = undefined;

export function configureAiTts(options: { getWorkspaceDirectory?: () => string }) {
  workspaceDirectoryProvider = options?.getWorkspaceDirectory || null;
}

function getAiTtsWorkspaceDir(): string {
  const configured = String(workspaceDirectoryProvider?.() || "").trim();
  const baseDir = configured || path.join(os.homedir(), "yisheworkspace");
  return path.join(baseDir, "ai-tts");
}

function ensureDir(dirPath: string) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function findExecutable(binaryName: string, envKeys: string[]): string | null {
  for (const key of envKeys) {
    const fromEnv = String(process.env[key] || "").trim();
    if (fromEnv && fs.existsSync(fromEnv)) {
      return fromEnv;
    }
  }

  const ext = process.platform === "win32" ? ".exe" : "";
  const candidates: string[] = [];

  if (process.platform === "darwin") {
    candidates.push(
      `/opt/homebrew/bin/${binaryName}`,
      `/usr/local/bin/${binaryName}`,
      `/usr/bin/${binaryName}`,
    );
  } else if (process.platform === "linux") {
    candidates.push(
      `/usr/bin/${binaryName}`,
      `/usr/local/bin/${binaryName}`,
      `/snap/bin/${binaryName}`,
    );
  } else if (process.platform === "win32") {
    candidates.push(
      path.join(process.cwd(), "resources", `${binaryName}${ext}`),
      `C:\\ffmpeg\\bin\\${binaryName}${ext}`,
    );
  }

  const pathEntries = String(process.env.PATH || "")
    .split(path.delimiter)
    .map((p) => p.trim())
    .filter(Boolean);
  for (const dir of pathEntries) {
    candidates.push(path.join(dir, `${binaryName}${ext}`));
  }

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore invalid paths
    }
  }
  return null;
}

export function resolveFfmpegBinary(): string | null {
  if (cachedFfmpegPath !== undefined) return cachedFfmpegPath;
  cachedFfmpegPath = findExecutable("ffmpeg", ["YISHE_FFMPEG_PATH", "FFMPEG_PATH"]);
  return cachedFfmpegPath;
}

export function resolveFfprobeBinary(): string | null {
  if (cachedFfprobePath !== undefined) return cachedFfprobePath;
  cachedFfprobePath = findExecutable("ffprobe", ["YISHE_FFPROBE_PATH", "FFPROBE_PATH"]);
  return cachedFfprobePath;
}

export function getAiTtsStatus(): AiTtsServiceStatus {
  const ffmpegPath = resolveFfmpegBinary();
  const ffprobePath = resolveFfprobeBinary();
  const workspaceDir = getAiTtsWorkspaceDir();
  const busy = activeJobs > 0;
  return {
    service: "ai-tts",
    running: true,
    available: true,
    state: busy ? "busy" : "idle",
    busy,
    ffmpegAvailable: Boolean(ffmpegPath),
    ffprobeAvailable: Boolean(ffprobePath),
    ffmpegPath,
    ffprobePath,
    workspaceDir,
    activeJobs,
    completedCount,
    failedCount,
    lastError,
    message: ffmpegPath
      ? `AI 语音客户端引擎就绪（FFmpeg 可用，已完成 ${completedCount} 次）`
      : "AI 语音客户端引擎就绪（未检测到 FFmpeg，使用基础解析模式）",
  };
}

function normalizeAudioFormat(rawFormat?: string | null, sourceUrl?: string | null): string {
  const f = String(rawFormat || "")
    .trim()
    .toLowerCase()
    .replace(/^\./, "");
  if (f === "mpeg") return "mp3";
  if (["mp3", "wav", "ogg", "m4a", "flac", "pcm"].includes(f)) return f;
  if (sourceUrl) {
    const cleanUrl = sourceUrl.split("?")[0].toLowerCase();
    for (const ext of ["mp3", "wav", "ogg", "m4a", "flac"]) {
      if (cleanUrl.endsWith(`.${ext}`)) return ext;
    }
  }
  return "wav";
}

function parseWavDurationFromBuffer(buffer: Buffer): number | null {
  if (buffer.length < 44) return null;
  if (buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE") {
    return null;
  }
  let offset = 12;
  let byteRate = 0;
  let dataSize = 0;
  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.toString("ascii", offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    if (chunkId === "fmt " && offset + 8 + 16 <= buffer.length) {
      byteRate = buffer.readUInt32LE(offset + 8 + 8);
    } else if (chunkId === "data") {
      dataSize = chunkSize;
      break;
    }
    offset += 8 + chunkSize + (chunkSize % 2);
  }
  if (byteRate > 0 && dataSize > 0) {
    return Number((dataSize / byteRate).toFixed(3));
  }
  return null;
}

export async function probeAudioDuration(filePath: string): Promise<number | null> {
  const ffprobePath = resolveFfprobeBinary();
  if (ffprobePath) {
    try {
      const { stdout } = await execFileAsync(
        ffprobePath,
        [
          "-v",
          "error",
          "-show_entries",
          "format=duration",
          "-of",
          "default=noprint_wrappers=1:nokey=1",
          filePath,
        ],
        { timeout: 15_000 },
      );
      const parsed = Number.parseFloat(String(stdout || "").trim());
      if (Number.isFinite(parsed) && parsed > 0) {
        return Number(parsed.toFixed(3));
      }
    } catch (error: any) {
      console.warn("[ai-tts] ffprobe 时长检测失败，尝试回退解析:", error?.message || error);
    }
  }

  try {
    const buf = fs.readFileSync(filePath);
    return parseWavDurationFromBuffer(buf);
  } catch {
    return null;
  }
}

// ==================== 本地字幕生成（与 design-server SubtitleResult 完全同构） ====================

const MAX_CHARS = 35;
const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const SENTENCE_PAUSE_RE = /[。！？!?…]/;
const CLAUSE_PAUSE_RE = /[，,、：:；;]/;

function splitByRules(text: string, maxChars = MAX_CHARS): string[] {
  const parts: string[] = [];
  const pushLong = (piece: string) => {
    if (piece.length <= maxChars) {
      if (piece) parts.push(piece);
      return;
    }
    const subPieces = piece.split(/(?<=[，,、：:])/);
    let buf = "";
    for (const sub of subPieces) {
      if (!sub) continue;
      if (sub.length > maxChars) {
        if (buf) {
          parts.push(buf);
          buf = "";
        }
        for (let i = 0; i < sub.length; i += maxChars) {
          parts.push(sub.slice(i, i + maxChars));
        }
      } else if ((buf + sub).length <= maxChars) {
        buf += sub;
      } else {
        parts.push(buf);
        buf = sub;
      }
    }
    if (buf) parts.push(buf);
  };

  for (const piece of String(text || "").split(/(?<=[。！？!?；;…\n])/)) {
    pushLong(piece);
  }
  return parts.filter((p) => p.length > 0);
}

function speechWeight(piece: string): number {
  let weight = 0;
  for (const ch of piece || "") {
    if (CJK_RE.test(ch)) weight += 1;
    else if (/[0-9]/.test(ch)) weight += 1;
    else if (/[A-Za-z]/.test(ch)) weight += 0.45;
    else if (SENTENCE_PAUSE_RE.test(ch)) weight += 1.4;
    else if (CLAUSE_PAUSE_RE.test(ch)) weight += 0.7;
    else if (/\s/.test(ch)) weight += 0.15;
    else weight += 0.3;
  }
  return Math.max(weight, 0.5);
}

function formatSrtTime(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const totalMs = Math.round(safe * 1000);
  const ms = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const s = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const m = totalMin % 60;
  const h = Math.floor(totalMin / 60);
  const pad2 = (n: number) => String(n).padStart(2, "0");
  const pad3 = (n: number) => String(n).padStart(3, "0");
  return `${pad2(h)}:${pad2(m)}:${pad2(s)},${pad3(ms)}`;
}

export function generateSubtitleLocal(text: string, duration: number): AiTtsSubtitleResult {
  const normalizedText = String(text || "").trim();
  const safeDuration = Number.isFinite(duration) && duration > 0 ? Number(duration.toFixed(3)) : 0;
  const segments = splitByRules(normalizedText);
  const weights = segments.map((seg) => speechWeight(seg));
  const totalWeight = weights.reduce((acc, w) => acc + w, 0) || 1;

  let cursor = 0;
  const sentences: AiTtsSubtitleSentence[] = segments.map((seg, idx) => {
    const startTime = Number(cursor.toFixed(3));
    const segDuration =
      idx === segments.length - 1
        ? Math.max(0, Number((safeDuration - startTime).toFixed(3)))
        : Number(((safeDuration * weights[idx]) / totalWeight).toFixed(3));
    const endTime =
      idx === segments.length - 1
        ? safeDuration
        : Number(Math.min(safeDuration, startTime + segDuration).toFixed(3));
    cursor = endTime;
    return {
      index: idx + 1,
      text: seg,
      startTime,
      endTime,
      duration: Number(Math.max(0, endTime - startTime).toFixed(3)),
    };
  });

  const srt = sentences
    .map(
      (item) =>
        `${item.index}\n${formatSrtTime(item.startTime)} --> ${formatSrtTime(item.endTime)}\n${item.text}`,
    )
    .join("\n\n");

  const hash = createHash("sha256")
    .update(`${normalizedText}|${safeDuration}`)
    .digest("hex")
    .slice(0, 16);

  return {
    fullText: normalizedText,
    totalDuration: safeDuration,
    sentences,
    srt,
    hash,
    generatedAt: new Date().toISOString(),
    source: "client-rule",
  };
}

async function downloadAudioToFile(url: string, destPath: string): Promise<void> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`下载音频失败 (${response.status}): ${url}`);
  }
  const arrayBuffer = await response.arrayBuffer();
  fs.writeFileSync(destPath, Buffer.from(arrayBuffer));
}

async function runFfmpegPostProcess(
  inputPath: string,
  outputPath: string,
  options: {
    normalizeLoudness?: boolean;
    trimSilence?: boolean;
    outputFormat: string;
  },
): Promise<boolean> {
  const ffmpegPath = resolveFfmpegBinary();
  if (!ffmpegPath) return false;

  const filters: string[] = [];
  if (options.trimSilence) {
    filters.push(
      "silenceremove=start_periods=1:start_duration=0.05:start_threshold=-45dB:detection=peak",
    );
  }
  if (options.normalizeLoudness) {
    filters.push("loudnorm=I=-16:TP=-1.5:LRA=11");
  }

  const args = ["-y", "-i", inputPath];
  if (filters.length > 0) {
    args.push("-af", filters.join(","));
  }
  if (options.outputFormat === "mp3") {
    args.push("-codec:a", "libmp3lame", "-b:a", "192k");
  } else if (options.outputFormat === "wav") {
    args.push("-codec:a", "pcm_s16le");
  }
  args.push(outputPath);

  await execFileAsync(ffmpegPath, args, { timeout: 60_000 });
  return fs.existsSync(outputPath) && fs.statSync(outputPath).size > 0;
}

/**
 * 在客户端本地执行 AI 语音重负载处理：
 * 1. 音频落盘（Base64 解码或从临时 URL 下载）
 * 2. 可选 FFmpeg 响度标准化 / 去静音 / 转码
 * 3. ffprobe 精确检测音频时长
 * 4. 本地生成字幕时间轴
 * 5. 本地工作区缓存（供本地视频渲染直接复用）+ 直传 COS
 */
export async function processTtsAudio(request: AiTtsProcessRequest): Promise<AiTtsProcessResult> {
  const startedAt = Date.now();
  const recordId = String(request?.recordId || `tts_${Date.now()}`).trim();
  const text = String(request?.text || "").trim();
  const opts = request?.options || {};

  const inputFormat = normalizeAudioFormat(request?.format, request?.sourceUrl);
  const outputFormat = opts.outputFormat || inputFormat;
  const needFfmpeg =
    Boolean(opts.normalizeLoudness) ||
    Boolean(opts.trimSilence) ||
    outputFormat !== inputFormat;

  activeJobs += 1;
  let rawPath: string | null = null;

  try {
    const workspaceDir = getAiTtsWorkspaceDir();
    const tmpDir = path.join(workspaceDir, "tmp");
    ensureDir(workspaceDir);
    ensureDir(tmpDir);

    rawPath = path.join(tmpDir, `${recordId}_raw_${Date.now()}.${inputFormat}`);

    if (request.audioBase64) {
      const cleanBase64 = request.audioBase64.replace(/^data:[^;]+;base64,/, "");
      fs.writeFileSync(rawPath, Buffer.from(cleanBase64, "base64"));
    } else if (request.sourceUrl) {
      await downloadAudioToFile(request.sourceUrl, rawPath);
    } else {
      throw new Error("缺少音频输入数据（audioBase64 或 sourceUrl）");
    }

    const finalLocalPath = path.join(workspaceDir, `tts_${recordId}.${outputFormat}`);

    if (needFfmpeg && resolveFfmpegBinary()) {
      const ok = await runFfmpegPostProcess(rawPath, finalLocalPath, {
        normalizeLoudness: opts.normalizeLoudness,
        trimSilence: opts.trimSilence,
        outputFormat,
      });
      if (!ok) {
        fs.copyFileSync(rawPath, finalLocalPath);
      }
    } else {
      fs.copyFileSync(rawPath, finalLocalPath);
    }

    // 清理临时原始文件，保留 finalLocalPath 供本地视频流水线复用
    try {
      if (rawPath && fs.existsSync(rawPath)) fs.unlinkSync(rawPath);
    } catch {
      // ignore
    }
    rawPath = null;

    // 精确检测时长
    const duration = await probeAudioDuration(finalLocalPath);

    // 生成字幕（可选，默认开启）
    const shouldGenerateSubtitle = opts.generateSubtitle !== false;
    const subtitle =
      shouldGenerateSubtitle && text && duration && duration > 0
        ? generateSubtitleLocal(text, duration)
        : null;

    // 直传 COS（可选，默认开启）
    let cosUrl: string | null = null;
    if (opts.uploadToCos !== false) {
      const cosKey = await generateCosKey({
        category: opts.cosCategory || "ai-tts",
        filename: `tts_${recordId}.${outputFormat}`,
        entityId: recordId,
      });
      const uploadRes = await uploadFileToCos(finalLocalPath, cosKey);
      if (uploadRes.ok && uploadRes.url) {
        cosUrl = uploadRes.url;
      } else {
        const failMsg = (uploadRes as any)?.msg || "未返回 COS URL";
        console.warn(`[ai-tts] 客户端直传 COS 失败 (${recordId}):`, failMsg);
      }
    }

    completedCount += 1;
    lastError = null;

    return {
      recordId,
      status: "success",
      url: cosUrl,
      resultUrl: cosUrl || request.sourceUrl || null,
      localPath: finalLocalPath,
      format: outputFormat,
      duration,
      subtitle,
      elapsedMs: Date.now() - startedAt,
      engine: "yishe-client-ai-tts",
    };
  } catch (error: any) {
    failedCount += 1;
    const message = String(error?.message || error || "客户端 AI 语音处理失败");
    lastError = message;
    if (rawPath && fs.existsSync(rawPath)) {
      try {
        fs.unlinkSync(rawPath);
      } catch {
        // ignore
      }
    }
    return {
      recordId,
      status: "failed",
      url: null,
      resultUrl: request?.sourceUrl || null,
      localPath: null,
      format: outputFormat,
      duration: null,
      subtitle: null,
      elapsedMs: Date.now() - startedAt,
      engine: "yishe-client-ai-tts",
      errorMessage: message,
    };
  } finally {
    activeJobs = Math.max(0, activeJobs - 1);
  }
}
