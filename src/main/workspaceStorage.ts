import fs from "fs";
import os from "os";
import path from "path";
import { getWorkspaceDirectory } from "./workspacePaths";

export type WorkspaceBucketTier = "protected" | "cache" | "retention" | "legacy";

export interface WorkspaceBucketDefinition {
  id: string;
  name: string;
  relativePath: string;
  tier: WorkspaceBucketTier;
  cleanable: boolean;
  defaultSelected: boolean;
  defaultRetentionDays: number;
  description: string;
  /** 删除后若目录变空，是否连同目录本身一起移除（仅用于历史残留目录） */
  removeRootWhenEmpty?: boolean;
  /** 若为 true，则该目录包含 .download-manifest.json，清理时需保留并同步修剪 */
  syncDownloadManifest?: boolean;
  /** 若为 true，则扫描系统 os.tmpdir() 下的历史 yishe_* 残留文件 */
  isLegacyOsTmp?: boolean;
}

export interface WorkspaceBucketStats {
  id: string;
  name: string;
  relativePath: string;
  absolutePath: string;
  tier: WorkspaceBucketTier;
  cleanable: boolean;
  defaultSelected: boolean;
  defaultRetentionDays: number;
  description: string;
  exists: boolean;
  sizeBytes: number;
  fileCount: number;
  dirCount: number;
  lastModifiedAt: string | null;
}

export interface WorkspaceOtherEntry {
  name: string;
  relativePath: string;
  absolutePath: string;
  isDirectory: boolean;
  sizeBytes: number;
  fileCount: number;
  lastModifiedAt: string | null;
}

export interface WorkspaceStorageInspectResult {
  workspaceDir: string;
  workspaceExists: boolean;
  totalSizeBytes: number;
  cleanableSizeBytes: number;
  protectedSizeBytes: number;
  legacyOsTmpSizeBytes: number;
  totalFileCount: number;
  buckets: WorkspaceBucketStats[];
  otherEntries: WorkspaceOtherEntry[];
  scannedAt: string;
}

export interface WorkspaceStorageCleanupOptions {
  categoryIds: string[];
  olderThanDays?: number;
}

export interface WorkspaceCategoryCleanupResult {
  id: string;
  name: string;
  relativePath: string;
  skipped: boolean;
  reason?: string;
  freedBytes: number;
  deletedFiles: number;
  keptFiles: number;
  manifestPruned?: number;
  errors: string[];
}

export interface WorkspaceStorageCleanupResult {
  workspaceDir: string;
  olderThanDays: number;
  freedBytes: number;
  deletedFiles: number;
  keptFiles: number;
  results: WorkspaceCategoryCleanupResult[];
  summaryAfter: WorkspaceStorageInspectResult;
  cleanedAt: string;
}

const LEGACY_OS_TMP_NAMES = [
  "yishe_screenshots",
  "yishe_downloads",
  "yishe_mobile_screenshots",
  "yishe_jobs",
  "yishe-crawler",
  "doudian-clue-sample.json",
];

/**
 * 硬编码保护路径（相对 workspaceDir），任何清理逻辑都禁止触碰
 */
const PROTECTED_RELATIVE_PREFIXES = [
  ".yishe",
  "auto-browser/browser-profiles",
  "video-template/bundler-root",
  "rawpixel-browser-profile",
  "svgrepo-cookies.json",
];

export const WORKSPACE_BUCKETS: WorkspaceBucketDefinition[] = [
  // ── 保护区（不可清理） ──────────────────────────────────────────
  {
    id: "protected-db",
    name: "本地数据库",
    relativePath: ".yishe/database",
    tier: "protected",
    cleanable: false,
    defaultSelected: false,
    defaultRetentionDays: -1,
    description: "SQLite 本地运行数据库与任务台账，系统核心数据",
  },
  {
    id: "protected-browser-profiles",
    name: "浏览器登录环境",
    relativePath: "auto-browser/browser-profiles",
    tier: "protected",
    cleanable: false,
    defaultSelected: false,
    defaultRetentionDays: -1,
    description: "各店铺/平台的 Chrome 登录态、Cookie 与插件配置",
  },
  {
    id: "protected-video-bundler",
    name: "视频渲染运行时依赖",
    relativePath: "video-template/bundler-root",
    tier: "protected",
    cleanable: false,
    defaultSelected: false,
    defaultRetentionDays: -1,
    description: "视频模板引擎打包依赖（删除后需重新安装）",
  },
  {
    id: "protected-rawpixel-profile",
    name: "Rawpixel 登录环境",
    relativePath: "rawpixel-browser-profile",
    tier: "protected",
    cleanable: false,
    defaultSelected: false,
    defaultRetentionDays: -1,
    description: "Rawpixel 采集专用浏览器配置与登录态",
  },
  {
    id: "protected-svgrepo-cookies",
    name: "SVGRepo 登录凭证",
    relativePath: "svgrepo-cookies.json",
    tier: "protected",
    cleanable: false,
    defaultSelected: false,
    defaultRetentionDays: -1,
    description: "SVGRepo 采集 Cookie 文件",
  },

  // ── 一键清理区（临时文件与缓存） ──────────────────────────────────
  {
    id: "cache-tmp",
    name: "统一临时目录",
    relativePath: "tmp",
    tier: "cache",
    cleanable: true,
    defaultSelected: true,
    defaultRetentionDays: 0,
    description: "客户端统一收口的临时文件（截图、爬虫中转、脚本日志、抖店调试等）",
  },
  {
    id: "cache-video-temp",
    name: "视频渲染临时文件",
    relativePath: "video-template/temp",
    tier: "cache",
    cleanable: true,
    defaultSelected: true,
    defaultRetentionDays: 0,
    description: "视频合成过程中的帧缓存与中间产物，可随时清理",
  },
  {
    id: "cache-video-bundles",
    name: "视频打包缓存",
    relativePath: "video-template/bundles",
    tier: "cache",
    cleanable: true,
    defaultSelected: true,
    defaultRetentionDays: 0,
    description: "Remotion 模板打包缓存，清理后下次渲染会自动重建",
  },
  {
    id: "cache-image-temp",
    name: "图片工具临时文件",
    relativePath: "image-tool/temp",
    tier: "cache",
    cleanable: true,
    defaultSelected: true,
    defaultRetentionDays: 0,
    description: "图片处理中间产物与临时缓存",
  },
  {
    id: "cache-publish-assets",
    name: "发布图片压缩缓存",
    relativePath: "cache/publish-assets",
    tier: "cache",
    cleanable: true,
    defaultSelected: true,
    defaultRetentionDays: 0,
    description: "发布前按平台尺寸压缩生成的缓存图，可随时重建",
  },
  {
    id: "cache-browser-temp",
    name: "浏览器自动化临时目录",
    relativePath: "auto-browser/temp",
    tier: "cache",
    cleanable: true,
    defaultSelected: true,
    defaultRetentionDays: 0,
    description: "浏览器自动化执行过程中的临时文件",
  },
  {
    id: "cache-browser-screenshots",
    name: "浏览器自动化截图",
    relativePath: "auto-browser/screenshots",
    tier: "cache",
    cleanable: true,
    defaultSelected: true,
    defaultRetentionDays: 0,
    description: "自动化任务执行与调试时保存的页面截图",
  },
  {
    id: "cache-legacy-temp",
    name: "旧版根目录临时文件夹",
    relativePath: "temp",
    tier: "cache",
    cleanable: true,
    defaultSelected: true,
    defaultRetentionDays: 0,
    description: "早期版本遗留的根目录 temp 临时文件",
  },
  {
    id: "cache-legacy-os-tmp",
    name: "系统 /tmp 历史残留",
    relativePath: "(系统临时目录)/yishe_*",
    tier: "cache",
    cleanable: true,
    defaultSelected: true,
    defaultRetentionDays: 0,
    description: "规范化之前写入系统 /tmp 的 yishe 截图、下载、作业日志残留",
    isLegacyOsTmp: true,
  },

  // ── 历史残留备份区 ───────────────────────────────────────────────
  {
    id: "legacy-files-bak",
    name: "历史下载缓存备份 (files.root_bak)",
    relativePath: "files.root_bak",
    tier: "legacy",
    cleanable: true,
    defaultSelected: true,
    defaultRetentionDays: 0,
    description: "早期权限修复产生的旧版下载缓存备份，通常可直接清理释放大量空间",
    removeRootWhenEmpty: true,
  },
  {
    id: "legacy-cache-bak",
    name: "历史缓存备份 (cache.root_bak)",
    relativePath: "cache.root_bak",
    tier: "legacy",
    cleanable: true,
    defaultSelected: true,
    defaultRetentionDays: 0,
    description: "早期权限修复产生的旧版 cache 备份目录",
    removeRootWhenEmpty: true,
  },
  {
    id: "legacy-browser-automation",
    name: "旧版浏览器采集目录 (browser-automation)",
    relativePath: "browser-automation",
    tier: "legacy",
    cleanable: true,
    defaultSelected: true,
    defaultRetentionDays: 0,
    description: "旧命名遗留的 browser-automation/ecom-collect 目录（现已统一至 auto-browser）",
    removeRootWhenEmpty: true,
  },

  // ── 按天数保留区（业务缓存与产出） ─────────────────────────────────
  {
    id: "retention-files",
    name: "素材与 PSD 下载缓存",
    relativePath: "files",
    tier: "retention",
    cleanable: true,
    defaultSelected: false,
    defaultRetentionDays: 7,
    description: "从云端下载的 PSD 模板与素材缓存；清理时会自动同步修剪 .download-manifest.json 索引",
    syncDownloadManifest: true,
  },
  {
    id: "retention-publish-local",
    name: "本地发布成图目录 (publish-local)",
    relativePath: "publish-local",
    tier: "retention",
    cleanable: true,
    defaultSelected: false,
    defaultRetentionDays: 7,
    description: "本地图片模式正式生成的待发布套图，建议仅清理 7 天前已完成发布的文件",
  },
  {
    id: "retention-psd-test",
    name: "PSD 导出目录 (psd-test)",
    relativePath: "psd-test",
    tier: "retention",
    cleanable: true,
    defaultSelected: false,
    defaultRetentionDays: 7,
    description: "PSD 测试导出图及历史本地发布成图，建议按天数（如 7 天前）清理",
  },
  {
    id: "retention-image-output",
    name: "图片工具输出目录",
    relativePath: "image-tool/output",
    tier: "retention",
    cleanable: true,
    defaultSelected: false,
    defaultRetentionDays: 7,
    description: "图片处理工具生成的输出图",
  },
  {
    id: "retention-video-renders",
    name: "视频模板渲染成品",
    relativePath: "video-template/renders",
    tier: "retention",
    cleanable: true,
    defaultSelected: false,
    defaultRetentionDays: 7,
    description: "视频模板引擎渲染完成的成片",
  },
  {
    id: "retention-root-renders",
    name: "根目录视频渲染成品",
    relativePath: "renders",
    tier: "retention",
    cleanable: true,
    defaultSelected: false,
    defaultRetentionDays: 7,
    description: "保存在工作目录根路径下的视频渲染成品",
  },
  {
    id: "retention-pinterest",
    name: "Pinterest 采集缓存",
    relativePath: "pinterest",
    tier: "retention",
    cleanable: true,
    defaultSelected: false,
    defaultRetentionDays: 7,
    description: "Pinterest 素材采集本地缓存图片",
  },
  {
    id: "retention-ai-tts",
    name: "AI 语音合成输出",
    relativePath: "ai-tts",
    tier: "retention",
    cleanable: true,
    defaultSelected: false,
    defaultRetentionDays: 7,
    description: "AI TTS 本地生成的语音音频文件",
  },
  {
    id: "retention-ecom-collect",
    name: "电商采集截图",
    relativePath: "auto-browser/ecom-collect",
    tier: "retention",
    cleanable: true,
    defaultSelected: false,
    defaultRetentionDays: 7,
    description: "电商页面采集过程保存的截图与数据",
  },
];

function normalizeRelPosix(rel: string): string {
  return rel.split(path.sep).join("/").replace(/^\/+|\/+$/g, "");
}

function isProtectedTarget(workspaceDir: string, targetPath: string): boolean {
  const resolvedRoot = path.resolve(workspaceDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return true;
  }
  const posixRel = normalizeRelPosix(rel);
  return PROTECTED_RELATIVE_PREFIXES.some(
    (prefix) => posixRel === prefix || posixRel.startsWith(`${prefix}/`),
  );
}

interface DirScanSummary {
  exists: boolean;
  sizeBytes: number;
  fileCount: number;
  dirCount: number;
  lastModifiedMs: number;
}

function scanPathStats(targetPath: string, excludeManifest = false): DirScanSummary {
  const result: DirScanSummary = {
    exists: false,
    sizeBytes: 0,
    fileCount: 0,
    dirCount: 0,
    lastModifiedMs: 0,
  };

  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(targetPath);
  } catch {
    return result;
  }

  result.exists = true;
  if (rootStat.mtimeMs > result.lastModifiedMs) {
    result.lastModifiedMs = rootStat.mtimeMs;
  }

  if (rootStat.isFile() || rootStat.isSymbolicLink()) {
    result.sizeBytes = rootStat.isFile() ? rootStat.size : 0;
    result.fileCount = 1;
    return result;
  }

  if (!rootStat.isDirectory()) {
    return result;
  }

  const stack: string[] = [targetPath];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const ent of entries) {
      if (excludeManifest && current === targetPath && ent.name === ".download-manifest.json") {
        continue;
      }
      const childPath = path.join(current, ent.name);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(childPath);
      } catch {
        continue;
      }

      if (st.mtimeMs > result.lastModifiedMs) {
        result.lastModifiedMs = st.mtimeMs;
      }

      if (st.isSymbolicLink()) {
        result.fileCount += 1;
      } else if (st.isDirectory()) {
        result.dirCount += 1;
        stack.push(childPath);
      } else if (st.isFile()) {
        result.fileCount += 1;
        result.sizeBytes += st.size;
      }
    }
  }

  return result;
}

function getLegacyOsTmpTargets(): string[] {
  const tmpRoot = os.tmpdir();
  const candidates = new Set<string>();
  for (const name of LEGACY_OS_TMP_NAMES) {
    candidates.add(path.join(tmpRoot, name));
    if (process.platform !== "win32") {
      candidates.add(path.join("/tmp", name));
    }
  }
  // 去重 realpath（避免 macOS /tmp 与 /private/tmp 重复计数）
  const uniqueByReal = new Map<string, string>();
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        const real = fs.realpathSync(p);
        if (!uniqueByReal.has(real)) {
          uniqueByReal.set(real, p);
        }
      }
    } catch {
      // ignore
    }
  }
  return Array.from(uniqueByReal.values());
}

function scanLegacyOsTmp(): DirScanSummary {
  const targets = getLegacyOsTmpTargets();
  const total: DirScanSummary = {
    exists: targets.length > 0,
    sizeBytes: 0,
    fileCount: 0,
    dirCount: 0,
    lastModifiedMs: 0,
  };
  for (const t of targets) {
    const sub = scanPathStats(t);
    total.sizeBytes += sub.sizeBytes;
    total.fileCount += sub.fileCount;
    total.dirCount += sub.dirCount;
    if (sub.lastModifiedMs > total.lastModifiedMs) {
      total.lastModifiedMs = sub.lastModifiedMs;
    }
  }
  return total;
}

/**
 * 扫描工作目录及各分级存储桶占用情况（只读，不删除任何文件）
 */
export function inspectWorkspaceStorage(
  workspaceDirInput?: string,
): WorkspaceStorageInspectResult {
  const workspaceDir = path.resolve(
    String(workspaceDirInput || "").trim() || getWorkspaceDirectory(),
  );
  const workspaceExists = fs.existsSync(workspaceDir);

  const buckets: WorkspaceBucketStats[] = [];
  const coveredTopLevels = new Set<string>();

  for (const def of WORKSPACE_BUCKETS) {
    if (def.isLegacyOsTmp) {
      const stats = scanLegacyOsTmp();
      buckets.push({
        id: def.id,
        name: def.name,
        relativePath: def.relativePath,
        absolutePath: os.tmpdir(),
        tier: def.tier,
        cleanable: def.cleanable,
        defaultSelected: def.defaultSelected,
        defaultRetentionDays: def.defaultRetentionDays,
        description: def.description,
        exists: stats.exists,
        sizeBytes: stats.sizeBytes,
        fileCount: stats.fileCount,
        dirCount: stats.dirCount,
        lastModifiedAt:
          stats.lastModifiedMs > 0 ? new Date(stats.lastModifiedMs).toISOString() : null,
      });
      continue;
    }

    const topLevel = def.relativePath.split("/")[0];
    if (topLevel) coveredTopLevels.add(topLevel);

    const absPath = path.resolve(workspaceDir, def.relativePath);
    const stats = workspaceExists
      ? scanPathStats(absPath, Boolean(def.syncDownloadManifest))
      : { exists: false, sizeBytes: 0, fileCount: 0, dirCount: 0, lastModifiedMs: 0 };

    buckets.push({
      id: def.id,
      name: def.name,
      relativePath: def.relativePath,
      absolutePath: absPath,
      tier: def.tier,
      cleanable: def.cleanable,
      defaultSelected: def.defaultSelected,
      defaultRetentionDays: def.defaultRetentionDays,
      description: def.description,
      exists: stats.exists,
      sizeBytes: stats.sizeBytes,
      fileCount: stats.fileCount,
      dirCount: stats.dirCount,
      lastModifiedAt:
        stats.lastModifiedMs > 0 ? new Date(stats.lastModifiedMs).toISOString() : null,
    });
  }

  // 扫描工作目录顶层中未被已知桶覆盖的其他文件/目录（只读展示，不遗漏空间占用）
  const otherEntries: WorkspaceOtherEntry[] = [];
  if (workspaceExists) {
    try {
      const topEntries = fs.readdirSync(workspaceDir, { withFileTypes: true });
      for (const ent of topEntries) {
        if (ent.name === ".DS_Store" || ent.name === "Thumbs.db") continue;
        if (coveredTopLevels.has(ent.name)) continue;
        const absPath = path.join(workspaceDir, ent.name);
        const stats = scanPathStats(absPath);
        otherEntries.push({
          name: ent.name,
          relativePath: ent.name,
          absolutePath: absPath,
          isDirectory: ent.isDirectory(),
          sizeBytes: stats.sizeBytes,
          fileCount: stats.fileCount,
          lastModifiedAt:
            stats.lastModifiedMs > 0 ? new Date(stats.lastModifiedMs).toISOString() : null,
        });
      }
      otherEntries.sort((a, b) => b.sizeBytes - a.sizeBytes);
    } catch {
      // ignore
    }
  }

  let totalSizeBytes = 0;
  let cleanableSizeBytes = 0;
  let protectedSizeBytes = 0;
  let legacyOsTmpSizeBytes = 0;
  let totalFileCount = 0;

  for (const b of buckets) {
    if (b.id === "cache-legacy-os-tmp") {
      legacyOsTmpSizeBytes += b.sizeBytes;
      cleanableSizeBytes += b.sizeBytes;
      continue;
    }
    totalSizeBytes += b.sizeBytes;
    totalFileCount += b.fileCount;
    if (b.cleanable) {
      cleanableSizeBytes += b.sizeBytes;
    } else {
      protectedSizeBytes += b.sizeBytes;
    }
  }
  for (const o of otherEntries) {
    totalSizeBytes += o.sizeBytes;
    totalFileCount += o.fileCount;
  }

  return {
    workspaceDir,
    workspaceExists,
    totalSizeBytes,
    cleanableSizeBytes,
    protectedSizeBytes,
    legacyOsTmpSizeBytes,
    totalFileCount,
    buckets,
    otherEntries,
    scannedAt: new Date().toISOString(),
  };
}

function pruneDownloadManifest(filesDir: string): number {
  const manifestPath = path.join(filesDir, ".download-manifest.json");
  if (!fs.existsSync(manifestPath)) return 0;
  try {
    const raw = fs.readFileSync(manifestPath, "utf-8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return 0;

    let pruned = 0;
    const nextManifest: Record<string, any> = {};
    for (const [key, entry] of Object.entries<any>(parsed)) {
      const fp = String(entry?.filePath || "").trim();
      if (fp && fs.existsSync(fp)) {
        nextManifest[key] = entry;
      } else {
        pruned += 1;
      }
    }
    if (pruned > 0) {
      fs.writeFileSync(manifestPath, JSON.stringify(nextManifest, null, 2), "utf-8");
    }
    return pruned;
  } catch {
    return 0;
  }
}

function cleanTargetRecursively(
  targetPath: string,
  options: {
    cutoffMs: number | null;
    preserveRoot: boolean;
    preserveManifestInRoot: boolean;
    guardWorkspaceDir?: string;
  },
): { freedBytes: number; deletedFiles: number; keptFiles: number; errors: string[] } {
  const out = {
    freedBytes: 0,
    deletedFiles: 0,
    keptFiles: 0,
    errors: [] as string[],
  };

  if (options.guardWorkspaceDir && isProtectedTarget(options.guardWorkspaceDir, targetPath)) {
    out.errors.push(`已拦截受保护路径: ${targetPath}`);
    return out;
  }

  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(targetPath);
  } catch {
    return out;
  }

  if (rootStat.isFile() || rootStat.isSymbolicLink()) {
    if (options.cutoffMs !== null && rootStat.mtimeMs >= options.cutoffMs) {
      out.keptFiles += 1;
      return out;
    }
    try {
      const size = rootStat.isFile() ? rootStat.size : 0;
      fs.unlinkSync(targetPath);
      out.freedBytes += size;
      out.deletedFiles += 1;
    } catch (err: any) {
      out.errors.push(`${path.basename(targetPath)}: ${err?.message || String(err)}`);
    }
    return out;
  }

  if (!rootStat.isDirectory()) {
    return out;
  }

  const walkAndDelete = (dirPath: string, isRoot: boolean): boolean => {
    if (options.guardWorkspaceDir && isProtectedTarget(options.guardWorkspaceDir, dirPath)) {
      out.errors.push(`已拦截受保护目录: ${dirPath}`);
      return false;
    }

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch (err: any) {
      out.errors.push(`${dirPath}: ${err?.message || String(err)}`);
      return false;
    }

    let hasRemainingChild = false;
    for (const ent of entries) {
      if (isRoot && options.preserveManifestInRoot && ent.name === ".download-manifest.json") {
        hasRemainingChild = true;
        continue;
      }

      const childPath = path.join(dirPath, ent.name);
      if (options.guardWorkspaceDir && isProtectedTarget(options.guardWorkspaceDir, childPath)) {
        hasRemainingChild = true;
        continue;
      }

      let st: fs.Stats;
      try {
        st = fs.lstatSync(childPath);
      } catch {
        continue;
      }

      if (st.isDirectory() && !st.isSymbolicLink()) {
        const subEmpty = walkAndDelete(childPath, false);
        if (subEmpty) {
          try {
            fs.rmdirSync(childPath);
          } catch {
            hasRemainingChild = true;
          }
        } else {
          hasRemainingChild = true;
        }
      } else {
        if (options.cutoffMs !== null && st.mtimeMs >= options.cutoffMs) {
          out.keptFiles += 1;
          hasRemainingChild = true;
          continue;
        }
        try {
          const size = st.isFile() ? st.size : 0;
          fs.unlinkSync(childPath);
          out.freedBytes += size;
          out.deletedFiles += 1;
        } catch (err: any) {
          out.errors.push(`${ent.name}: ${err?.message || String(err)}`);
          hasRemainingChild = true;
        }
      }
    }

    return !hasRemainingChild;
  };

  const rootIsEmpty = walkAndDelete(targetPath, true);
  if (rootIsEmpty && !options.preserveRoot) {
    try {
      fs.rmdirSync(targetPath);
    } catch {
      // ignore if busy
    }
  }

  return out;
}

/**
 * 按勾选分类与保留天数安全清理工作目录
 */
export function cleanupWorkspaceStorage(
  options: WorkspaceStorageCleanupOptions,
  workspaceDirInput?: string,
): WorkspaceStorageCleanupResult {
  const workspaceDir = path.resolve(
    String(workspaceDirInput || "").trim() || getWorkspaceDirectory(),
  );
  const olderThanDays = Math.max(0, Number(options?.olderThanDays) || 0);
  const cutoffMs =
    olderThanDays > 0 ? Date.now() - olderThanDays * 24 * 60 * 60 * 1000 : null;

  const requestedIds = Array.isArray(options?.categoryIds)
    ? Array.from(new Set(options.categoryIds.map((id) => String(id || "").trim()).filter(Boolean)))
    : [];

  const bucketMap = new Map(WORKSPACE_BUCKETS.map((b) => [b.id, b]));
  const results: WorkspaceCategoryCleanupResult[] = [];
  let totalFreedBytes = 0;
  let totalDeletedFiles = 0;
  let totalKeptFiles = 0;

  for (const id of requestedIds) {
    const def = bucketMap.get(id);
    if (!def) {
      results.push({
        id,
        name: id,
        relativePath: "",
        skipped: true,
        reason: "未知的目录分类",
        freedBytes: 0,
        deletedFiles: 0,
        keptFiles: 0,
        errors: [],
      });
      continue;
    }

    if (!def.cleanable || def.tier === "protected") {
      results.push({
        id: def.id,
        name: def.name,
        relativePath: def.relativePath,
        skipped: true,
        reason: "受保护目录，禁止通过清理功能删除",
        freedBytes: 0,
        deletedFiles: 0,
        keptFiles: 0,
        errors: [],
      });
      continue;
    }

    if (def.isLegacyOsTmp) {
      const targets = getLegacyOsTmpTargets();
      let freedBytes = 0;
      let deletedFiles = 0;
      let keptFiles = 0;
      const errors: string[] = [];
      for (const target of targets) {
        const res = cleanTargetRecursively(target, {
          cutoffMs,
          preserveRoot: false,
          preserveManifestInRoot: false,
        });
        freedBytes += res.freedBytes;
        deletedFiles += res.deletedFiles;
        keptFiles += res.keptFiles;
        errors.push(...res.errors);
      }
      totalFreedBytes += freedBytes;
      totalDeletedFiles += deletedFiles;
      totalKeptFiles += keptFiles;
      results.push({
        id: def.id,
        name: def.name,
        relativePath: def.relativePath,
        skipped: false,
        freedBytes,
        deletedFiles,
        keptFiles,
        errors,
      });
      continue;
    }

    const absTarget = path.resolve(workspaceDir, def.relativePath);
    if (isProtectedTarget(workspaceDir, absTarget)) {
      results.push({
        id: def.id,
        name: def.name,
        relativePath: def.relativePath,
        skipped: true,
        reason: "路径命中安全保护白名单，已拒绝删除",
        freedBytes: 0,
        deletedFiles: 0,
        keptFiles: 0,
        errors: [],
      });
      continue;
    }

    if (!fs.existsSync(absTarget)) {
      results.push({
        id: def.id,
        name: def.name,
        relativePath: def.relativePath,
        skipped: false,
        reason: "目录不存在，无需清理",
        freedBytes: 0,
        deletedFiles: 0,
        keptFiles: 0,
        errors: [],
      });
      continue;
    }

    const res = cleanTargetRecursively(absTarget, {
      cutoffMs,
      preserveRoot: !def.removeRootWhenEmpty,
      preserveManifestInRoot: Boolean(def.syncDownloadManifest),
      guardWorkspaceDir: workspaceDir,
    });

    let manifestPruned = 0;
    if (def.syncDownloadManifest) {
      manifestPruned = pruneDownloadManifest(absTarget);
    }

    totalFreedBytes += res.freedBytes;
    totalDeletedFiles += res.deletedFiles;
    totalKeptFiles += res.keptFiles;

    results.push({
      id: def.id,
      name: def.name,
      relativePath: def.relativePath,
      skipped: false,
      freedBytes: res.freedBytes,
      deletedFiles: res.deletedFiles,
      keptFiles: res.keptFiles,
      ...(def.syncDownloadManifest ? { manifestPruned } : {}),
      errors: res.errors,
    });
  }

  return {
    workspaceDir,
    olderThanDays,
    freedBytes: totalFreedBytes,
    deletedFiles: totalDeletedFiles,
    keptFiles: totalKeptFiles,
    results,
    summaryAfter: inspectWorkspaceStorage(workspaceDir),
    cleanedAt: new Date().toISOString(),
  };
}

/**
 * 校验并返回可安全打开的工作目录或其子路径
 */
export function resolveSafeWorkspaceOpenPath(
  relativePath?: string,
  workspaceDirInput?: string,
): string {
  const workspaceDir = path.resolve(
    String(workspaceDirInput || "").trim() || getWorkspaceDirectory(),
  );
  const rel = String(relativePath || "").trim();
  if (!rel || rel === "." || rel === "/") {
    return workspaceDir;
  }
  if (rel === "(系统临时目录)/yishe_*") {
    return os.tmpdir();
  }
  const resolved = path.resolve(workspaceDir, rel);
  const check = path.relative(workspaceDir, resolved);
  if (check.startsWith("..") || path.isAbsolute(check)) {
    throw new Error("路径超出工作目录范围，拒绝打开");
  }
  return resolved;
}
