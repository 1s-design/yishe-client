/**
 * 抖店商机关联 — 海量商品可持续运行与审核观测引擎（运行在 yishe-client 主进程）
 *
 * 支持两种持续运行模式：
 * 1. clue-batch（推荐，POD 卖点词驱动高效模式）：支持直接传 POD 卖点词 categoryKeywords（如 中国龙/国风/浮世绘/表情包）
 *    或 autoFromStore=true 自动从本店商品提炼高频卖点词 → 动态发现主题商机池 → 按 maxItemsPerClue 轮换，
 *    每次开弹窗直接搜该卖点词一次性多选 5~10 件同主题印花商品提交；周期巡检审核进度，遇驳回自动拉黑切下一个。
 * 2. product-scan（逐品模式）：按本店在售商品分页逐品搜商机并关联。
 */

import { app } from "electron";
import fs from "fs";
import path from "path";
import {
  discoverSafeCluePool,
  executeDoudianClueBatchAssociate,
} from "./clue-batch-associate";
import {
  executeDoudianAssociateItems,
  fetchDoudianAuditRecords,
  fetchDoudianStoreProducts,
  generateDoudianAssociatePlan,
  isBrowserHangOrDisconnectError,
  recoverDoudianBrowser,
} from "./opportunity-associate";
import {
  addDoudianClueBlacklist,
  isClueBlacklisted,
  readDoudianClueBlacklist,
  readDoudianLedger,
  updateDoudianLedgerAudit,
  type DoudianAiMode,
} from "./title-rules";

export type DoudianRunnerMode = "clue-batch" | "product-scan";

export interface DoudianClueQueueItem {
  clueName: string;
  clueId?: number;
  productSearchKeyword?: string;
  requiredWords?: string[];
  maxPages?: number;
}

export interface DoudianAutoRunnerConfig {
  mode: DoudianRunnerMode;
  profileId?: string;
  keyword?: string;
  startPage: number;
  pageSize: number;
  batchSize: number;
  categoryKeywords: string[];
  autoFromStore?: boolean;
  maxCluesPerCategory: number;
  maxItemsPerClue: number;
  clueQueue: DoudianClueQueueItem[];
  aiMode: DoudianAiMode;
  dryRun: boolean;
  includeBrand: boolean;
  maxItemsPerRun: number;
  delayMs: number;
  auditEveryN: number;
  maxConsecutiveFailures: number;
  skipAlreadyAssociated: boolean;
  /** 商机池跑完后最多重新发现几轮（0=不限，靠 idleWaitMs 等待后重试） */
  maxRediscoverPerRun?: number;
  /** 宽松模式：商机池只挡必驳硬坑，其余全收（默认开） */
  relaxed?: boolean;
  /** 同一商品最多挂几个不同商机（0=不限，默认 0） */
  maxCluesPerProduct?: number;
  /** 所有商机都耗尽且发现不到新商机时的等待时长（毫秒），等待后再试 */
  idleWaitMs?: number;
}

export interface DoudianClueAuditStat {
  clueId: number;
  clueName: string;
  submitted: number;
  passed: number;
  rejected: number;
  pending: number;
  undecided: number;
  passRate: string;
}

export interface DoudianAuditSummary {
  checkedAt: string;
  /** api=接口拉全量；api-partial=接口只拉到部分；dom=仅页面可见行 */
  dataMode: "api" | "api-partial" | "dom";
  /** 平台侧报名记录总数（接口 total） */
  apiTotal: number;
  apiPages: number;
  apiError?: string;
  /** 本次抓到的记录行数 */
  totalRows: number;
  /** 能按「商品+商机」对上台账的行数 */
  matchedRows: number;
  unmatchedRows: number;
  /** 台账里已提交的总件数（真实分母） */
  submittedTotal: number;
  /** 已出结果（通过+驳回） */
  audited: number;
  passed: number;
  pending: number;
  rejected: number;
  /** 已提交但平台还没有任何审核结果 */
  unknown: number;
  passRate: string;
  byClue: DoudianClueAuditStat[];
  /** audit_status 码值 → 含义 的当前映射（含样本数，便于人工核对） */
  statusLegend: Array<{ code: number; meaning: "passed" | "rejected" | "pending" | "unknown"; count: number }>;
  /** 本轮（本次启动之后提交的）已出结果与通过率，用于放量前的真实盘面 */
  runSubmitted?: number;
  runDecided?: number;
  runPassed?: number;
  runRejected?: number;
  runPassRate?: string;
  /** 本轮通过率过低触发自动暂停 */
  brakeTriggered?: boolean;
  recentRejects: Array<{ clueName: string; reason: string; rawText: string; productId?: string }>;
  newlyBlacklisted: number;
}

export interface DoudianRunnerLogEntry {
  at: string;
  level: "info" | "warn" | "error";
  message: string;
}

export interface DoudianAutoRunnerState {
  running: boolean;
  stopRequested: boolean;
  startedAt?: string;
  stoppedAt?: string;
  pauseReason?: string;
  config: DoudianAutoRunnerConfig;
  cursor: {
    currentPage: number;
    totalProducts: number;
    clueIndex: number;
    drawerPage: number;
    submittedForCurrentClue: number;
    processedInCurrentRun: number;
  };
  stats: {
    totalScanned: number;
    totalSkipped: number;
    totalNoMatch: number;
    totalSubmitted: number;
    totalFailed: number;
    ruleDecisions: number;
    aiDecisions: number;
    aiCallsUsed: number;
    aiCallsSaved: number;
    cacheHits: number;
    consecutiveFailures: number;
    /** 最近一次审核巡检的累计结果（便于前端直接展示真实过审率） */
    totalAudited?: number;
    totalPassed?: number;
    totalRejected?: number;
  };
  auditSummary?: DoudianAuditSummary;
  /** 期望态：true 表示「应该一直跑」，客户端重启后据此自动续跑；用户主动停止置 false */
  desiredRunning?: boolean;
  /** audit_status 码值 → 审核含义（由页面可见行校准并持久化） */
  auditStatusByCode?: Record<string, "passed" | "rejected" | "pending" | "unknown">;
  blacklistCount: number;
  recentLogs: DoudianRunnerLogEntry[];
}

const DEFAULT_CONFIG: DoudianAutoRunnerConfig = {
  mode: "product-scan",
  profileId: undefined,
  keyword: "",
  startPage: 1,
  pageSize: 20,
  batchSize: 10,
  categoryKeywords: [],
  autoFromStore: false,
  maxCluesPerCategory: 20,
  maxItemsPerClue: 200,
  clueQueue: [],
  aiMode: "smart",
  dryRun: false,
  includeBrand: false,
  maxItemsPerRun: 0,
  delayMs: 1200,
  auditEveryN: 30,
  maxConsecutiveFailures: 5,
  skipAlreadyAssociated: true,
  maxRediscoverPerRun: 0,
  relaxed: true,
  maxCluesPerProduct: 5,
  idleWaitMs: 60_000,
};

function normalizeProfileKey(profileId?: string): string {
  const raw = String(profileId || "").trim();
  return raw || "default";
}

function sanitizeProfileFileKey(profileKey: string): string {
  return profileKey.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function getLegacyStateFilePath(): string {
  const dir = app?.getPath ? app.getPath("userData") : "/tmp";
  return path.join(dir, "doudian-associate-runner-state.json");
}

function getStateFilePath(profileKey: string): string {
  if (!profileKey || profileKey === "default") {
    return getLegacyStateFilePath();
  }
  const dir = app?.getPath ? app.getPath("userData") : "/tmp";
  return path.join(dir, `doudian-associate-runner-state.${sanitizeProfileFileKey(profileKey)}.json`);
}

function createInitialState(profileKey: string): DoudianAutoRunnerState {
  const effectiveProfileId = profileKey === "default" ? undefined : profileKey;
  return {
    running: false,
    stopRequested: false,
    config: { ...DEFAULT_CONFIG, ...(effectiveProfileId ? { profileId: effectiveProfileId } : {}) },
    cursor: {
      currentPage: 1,
      totalProducts: 0,
      clueIndex: 0,
      drawerPage: 1,
      submittedForCurrentClue: 0,
      processedInCurrentRun: 0,
    },
    stats: {
      totalScanned: 0,
      totalSkipped: 0,
      totalNoMatch: 0,
      totalSubmitted: 0,
      totalFailed: 0,
      ruleDecisions: 0,
      aiDecisions: 0,
      aiCallsUsed: 0,
      aiCallsSaved: 0,
      cacheHits: 0,
      consecutiveFailures: 0,
    },
    desiredRunning: false,
    blacklistCount: readDoudianClueBlacklist(effectiveProfileId).length,
    recentLogs: [],
  };
}

function loadPersistedState(profileKey: string): DoudianAutoRunnerState {
  const effectiveProfileId = profileKey === "default" ? undefined : profileKey;
  try {
    let file = getStateFilePath(profileKey);
    // 兼容旧版单实例状态文件：若按 profileId 的独立文件还不存在，且旧文件记录的正是这个 profileId，则无缝继承断点与统计
    if (!fs.existsSync(file) && effectiveProfileId) {
      const legacyFile = getLegacyStateFilePath();
      if (fs.existsSync(legacyFile)) {
        try {
          const legacyParsed = JSON.parse(fs.readFileSync(legacyFile, "utf-8"));
          if (String(legacyParsed?.config?.profileId || "").trim() === effectiveProfileId) {
            file = legacyFile;
          }
        } catch {
          // 忽略损坏的旧文件
        }
      }
    }
    if (!fs.existsSync(file)) return createInitialState(profileKey);
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
    const init = createInitialState(profileKey);
    const config = {
      ...DEFAULT_CONFIG,
      ...(parsed?.config || {}),
      ...(effectiveProfileId ? { profileId: effectiveProfileId } : {}),
    } as DoudianAutoRunnerConfig;
    // 旧版本配置一次性升级到「只求量」口径：老 state 里没有 relaxed 字段，
    // 说明是严格模式时代存下的参数（每词 6~8 个商机、单词 10~40 件、单轮 50 件），续跑会自动拉满。
    const needsUpgrade = !!parsed?.config && parsed.config.relaxed === undefined;
    if (needsUpgrade) {
      config.relaxed = true;
      config.maxCluesPerCategory = Math.max(Number(config.maxCluesPerCategory) || 0, 20);
      config.maxItemsPerClue = Math.max(Number(config.maxItemsPerClue) || 0, 40);
      config.maxItemsPerRun = 0;
      config.maxRediscoverPerRun = 0;
      config.maxCluesPerProduct = Number(config.maxCluesPerProduct) || 0;
      // 旧队列是严格模式挑出来的小池子，清空后由新逻辑重新发现铺满
      config.clueQueue = [];
    }
    return {
      ...init,
      ...parsed,
      running: false,
      stopRequested: false,
      config,
      cursor: {
        ...init.cursor,
        ...(parsed?.cursor || {}),
        processedInCurrentRun: 0,
        ...(needsUpgrade ? { clueIndex: 0, drawerPage: 1, submittedForCurrentClue: 0 } : {}),
      },
      stats: { ...init.stats, ...(parsed?.stats || {}), consecutiveFailures: 0 },
      blacklistCount: readDoudianClueBlacklist(effectiveProfileId).length,
      recentLogs: Array.isArray(parsed?.recentLogs) ? parsed.recentLogs.slice(0, 80) : [],
    };
  } catch {
    return createInitialState(profileKey);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}（超过 ${Math.round(ms / 1000)}s 未响应）`)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

type DoudianRowStatus = "passed" | "rejected" | "pending" | "unknown";

function parseDoudianStatusText(text: string): DoudianRowStatus {
  const raw = String(text || "");
  if (!raw.trim()) return "unknown";
  if (/不通过|驳回|未通过|拒绝|失败/.test(raw)) return "rejected";
  if (/审核通过|已通过|生效中|关联成功|报名成功|已关联/.test(raw)) return "passed";
  if (/审核中|待审核|处理中|校验中/.test(raw)) return "pending";
  return "unknown";
}

/**
 * 为每个浏览器环境（profileId）创建完全独立的自动关联运行实例：
 * 独立状态文件、独立断点游标、独立循环与日志、独立防重台账与黑名单，支持单机多店同时并行。
 */
function createRunnerInstance(profileKey: string) {
  const effectiveProfileId = profileKey === "default" ? undefined : profileKey;
  const state: DoudianAutoRunnerState = loadPersistedState(profileKey);
  let loopPromise: Promise<void> | null = null;

  function saveState(): void {
    try {
      state.blacklistCount = readDoudianClueBlacklist(effectiveProfileId).length;
      const file = getStateFilePath(profileKey);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(state, null, 2), "utf-8");
    } catch (err) {
      console.warn(`[doudian-runner:${profileKey}] 保存状态失败:`, err);
    }
  }

  function pushLog(level: "info" | "warn" | "error", message: string): void {
    state.recentLogs.unshift({
      at: new Date().toISOString(),
      level,
      message,
    });
    if (state.recentLogs.length > 80) {
      state.recentLogs.length = 80;
    }
  }

  async function syncAuditObservation(
    profileId?: string,
    limit = 30,
  ): Promise<DoudianAuditSummary> {
    const activeProfileId = profileId || effectiveProfileId || state.config.profileId;
    const res = await fetchDoudianAuditRecords({
      profileId: activeProfileId,
      limit: Math.max(50, limit),
      maxPages: 25,
      apiPageSize: 50,
    });

  // 1) 固定已实证的抖店 audit_status 码值（0=审核中、2=驳回、3=通过、6=驳回），禁止被跨商机 DOM 覆写；
  //    仅对未知码值按「商品+商机」联合键做 DOM 校准，避免同商品挂多商机时互相污染。
  const FIXED_STATUS_BY_CODE: Record<string, DoudianRowStatus> = {
    "0": "pending",
    "2": "rejected",
    "3": "passed",
    "6": "rejected",
  };
  const learned: Record<string, DoudianRowStatus> = {
    ...(state.auditStatusByCode || {}),
    ...FIXED_STATUS_BY_CODE,
  };
  const domStatusByPair = new Map<string, DoudianRowStatus>();
  for (const row of res.domRows) {
    const pid = row.productId ? String(row.productId) : "";
    const cname = String(row.clueName || "").trim();
    if (!pid || !cname) continue;
    const st = parseDoudianStatusText(`${row.statusText || ""} ${row.rawText || ""}`);
    if (st !== "unknown") domStatusByPair.set(`${pid}#${cname}`, st);
  }
  for (const row of res.rows) {
    if (row.auditStatusCode == null || !row.productId) continue;
    const codeKey = String(row.auditStatusCode);
    if (FIXED_STATUS_BY_CODE[codeKey]) continue;
    const cname = String(row.clueName || "").trim();
    if (!cname) continue;
    const domStatus = domStatusByPair.get(`${String(row.productId)}#${cname}`);
    if (domStatus && domStatus !== "unknown") learned[codeKey] = domStatus;
  }
  state.auditStatusByCode = learned;

  const resolveStatus = (row: { auditMsg?: string; auditStatusCode?: number; statusText?: string }): DoudianRowStatus => {
    const msg = String(row.auditMsg || "").trim();
    if (msg && !/^\[\s*\]$/.test(msg)) return "rejected";
    const code = row.auditStatusCode;
    if (code != null && learned[String(code)]) return learned[String(code)];
    if (row.statusText) {
      const byText = parseDoudianStatusText(row.statusText);
      if (byText !== "unknown") return byText;
    }
    return "unknown";
  };

  // 2) 同一商品同一商机可能重复提交，只取最新一条
  const latestByKey = new Map<string, { row: typeof res.rows[number]; status: DoudianRowStatus }>();
  for (const row of res.rows) {
    const pid = row.productId ? String(row.productId) : "";
    if (!pid) continue;
    const status = resolveStatus(row);
    if (status === "unknown") continue;
    const key = `${pid}#${Number(row.clueId) || 0}`;
    const prev = latestByKey.get(key);
    const prevTime = prev?.row.submitTime || "";
    const curTime = row.submitTime || "";
    if (!prev || curTime >= prevTime) latestByKey.set(key, { row, status });
  }

  // 3) 只认「台账里确实提交过」的记录：这才是本流程的真实过审率
  const ledgerBefore = readDoudianLedger(activeProfileId).filter((e) => e.status === "submitted");
  const ledgerKeySet = new Set(
    ledgerBefore.filter((e) => e.clueId).map((e) => `${String(e.productId)}#${Number(e.clueId)}`),
  );
  const ledgerProductSet = new Set(ledgerBefore.map((e) => String(e.productId)));
  const isMatched = (row: { productId?: string; clueId?: number }): boolean => {
    const pid = String(row.productId || "");
    if (!pid || !ledgerProductSet.has(pid)) return false;
    if (!row.clueId) return true; // DOM 行没有商机 ID，只能按商品算命中
    return ledgerKeySet.has(`${pid}#${Number(row.clueId)}`);
  };

  const matchedEntries = Array.from(latestByKey.values()).filter((v) => isMatched(v.row));
  const auditRecords = matchedEntries.map((v) => ({
    productId: String(v.row.productId),
    clueId: Number(v.row.clueId) || undefined,
    auditStatus: v.status as "passed" | "rejected" | "pending",
    auditReason: v.row.auditMsg || undefined,
    auditedAt: new Date().toISOString(),
  }));
  const hit = updateDoudianLedgerAudit(auditRecords, activeProfileId);

  const ledger = readDoudianLedger(activeProfileId).filter((e) => e.status === "submitted");
  const statByClue = new Map<number, DoudianClueAuditStat>();
  const recentRejects: Array<{ clueName: string; reason: string; rawText: string; productId?: string }> = [];

  for (const v of matchedEntries) {
    if (v.status !== "rejected" || recentRejects.length >= 10) continue;
    recentRejects.push({
      clueName: v.row.clueName || "未知商机",
      reason: (v.row.auditMsg || "商品与商机相关性低").slice(0, 120),
      rawText: String(v.row.rawText || "").slice(0, 200),
      productId: v.row.productId ? String(v.row.productId) : undefined,
    });
  }

  let passed = 0;
  let rejected = 0;
  let pending = 0;
  let unknown = 0;

  for (const entry of ledger) {
    const key = Number(entry.clueId) || 0;
    const stat =
      statByClue.get(key) ||
      ({
        clueId: key,
        clueName: entry.clueName,
        submitted: 0,
        passed: 0,
        rejected: 0,
        pending: 0,
        undecided: 0,
        passRate: "",
      } as DoudianClueAuditStat);
    stat.submitted++;
    if (entry.auditStatus === "passed") {
      stat.passed++;
      passed++;
    } else if (entry.auditStatus === "rejected") {
      stat.rejected++;
      rejected++;
    } else if (entry.auditStatus === "pending") {
      stat.pending++;
      pending++;
    } else {
      stat.undecided++;
      unknown++;
    }
    statByClue.set(key, stat);
  }

  for (const stat of statByClue.values()) {
    const decided = stat.passed + stat.rejected;
    stat.passRate =
      decided > 0 ? `${Math.round((stat.passed / decided) * 100)}% (${stat.passed}/${decided})` : "待出结果";
  }

  // 4) 精准实时止损拉黑：
  //    - 0 通过且已驳回 ≥5 条；或
  //    - 已出结果 ≥8 条且通过率 ≤25%（防止像「大黄蜂蓝牙耳机 2/30」「电竞键盘 10/59」这类低效商机持续空耗配额与污染标题）
  const autoBlacklistMinRejects = 5;
  const toBlacklist: Array<{ clueId?: number; clueName: string; reason: string; addedAt: string }> = [];
  for (const stat of statByClue.values()) {
    const statDecided = stat.passed + stat.rejected;
    const zeroPassBad = stat.rejected >= autoBlacklistMinRejects && stat.passed === 0;
    const lowRateBad = statDecided >= 8 && stat.passed / statDecided <= 0.25;
    if (zeroPassBad || lowRateBad) {
      const latestReject = ledger.find((e) => Number(e.clueId) === stat.clueId && e.auditStatus === "rejected");
      const ratePct = statDecided > 0 ? Math.round((stat.passed / statDecided) * 100) : 0;
      toBlacklist.push({
        clueId: stat.clueId,
        clueName: stat.clueName,
        reason: `该商机过审率过低 ${ratePct}% (${stat.passed}/${statDecided})：${latestReject?.auditReason || "类目不匹配或相关性低"}`,
        addedAt: new Date().toISOString(),
      });
    }
  }
  const newlyBlacklisted = addDoudianClueBlacklist(toBlacklist, activeProfileId);

  const codeCount = new Map<number, number>();
  for (const row of res.rows) {
    const code = row.auditStatusCode;
    if (code == null || Number.isNaN(code)) continue;
    codeCount.set(code, (codeCount.get(code) || 0) + 1);
  }
  const statusLegend = Array.from(codeCount.entries())
    .map(([code, count]) => ({ code, meaning: (learned[String(code)] || "unknown") as DoudianRowStatus, count }))
    .sort((a, b) => b.count - a.count);

  const decided = passed + rejected;
  const passRate = decided > 0 ? `${Math.round((passed / decided) * 100)}% (${passed}/${decided})` : "待出结果";
  const matchedRows = matchedEntries.length;

  const summary: DoudianAuditSummary = {
    checkedAt: new Date().toISOString(),
    dataMode: res.dataMode,
    apiTotal: res.apiTotal,
    apiPages: res.apiPages,
    apiError: res.apiError,
    totalRows: res.rows.length,
    matchedRows,
    unmatchedRows: Math.max(0, res.rows.length - matchedRows),
    submittedTotal: ledger.length,
    audited: decided,
    passed,
    pending,
    rejected,
    unknown,
    passRate,
    byClue: Array.from(statByClue.values()).sort((a, b) => b.submitted - a.submitted).slice(0, 20),
    statusLegend,
    recentRejects,
    newlyBlacklisted,
  };

  // 本轮口径：只看本次启动之后提交的件，避免历史驳回拖累判断。
  const runStartMs = state.startedAt ? new Date(state.startedAt).getTime() : 0;
  const runRows =
    runStartMs > 0 ? ledger.filter((e) => new Date(e.at || 0).getTime() >= runStartMs) : [];
  const runPassed = runRows.filter((e) => e.auditStatus === "passed").length;
  const runRejected = runRows.filter((e) => e.auditStatus === "rejected").length;
  const runDecided = runPassed + runRejected;
  summary.runSubmitted = runRows.length;
  summary.runDecided = runDecided;
  summary.runPassed = runPassed;
  summary.runRejected = runRejected;
  summary.runPassRate =
    runDecided > 0 ? `${Math.round((runPassed / runDecided) * 100)}% (${runPassed}/${runDecided})` : "待出结果";

  // 通过率只做告警，不再熔断：用户口径是「先把量持续跑起来」，能否通过由平台审核决定，
  // 停下来什么也不做才是真的浪费（商机被驳回不影响该商品再挂其他商机）。
  if (state.running && runDecided >= 8 && runPassed / runDecided < 0.3) {
    summary.brakeTriggered = true;
    pushLog(
      "warn",
      `本轮通过率偏低（${summary.runPassRate}，已出结果 ${runDecided} 条）——已记录但不暂停，继续换商机跑；如连续偏低可手动关掉低效卖点词`,
    );
  }

  state.auditSummary = summary;
  state.stats.totalAudited = decided;
  state.stats.totalPassed = passed;
  state.stats.totalRejected = rejected;
  pushLog(
    rejected > 0 ? "warn" : "info",
    `审核巡检(${res.dataMode}${res.apiTotal ? ` 平台共 ${res.apiTotal} 条` : ""})：台账已提交 ${ledger.length} 件，已出结果 ${decided}（通过 ${passed} / 驳回 ${rejected} / 审核中 ${pending} / 待审 ${unknown}），通过率 ${passRate}；抓取 ${res.rows.length} 行、对上账 ${matchedRows} 行、回填 ${hit} 条，新增拉黑 ${newlyBlacklisted} 条${res.apiError ? `；接口提示：${res.apiError}` : ""}；本轮 ${summary.runSubmitted} 件、已出结果 ${runDecided}（通过 ${runPassed} / 驳回 ${runRejected}）`,
  );
  saveState();
  return summary;
}

async function runClueBatchLoop(): Promise<void> {
  let submittedSinceLastAudit = 0;
  let consecutiveEmptyPages = 0;
  let perClueFailures = 0;
  let consecutiveTransientErrors = 0;
  // 连续低产出（每批 ≤1 件）说明该商机在本店的可改标题商品已见底，别继续空转
  let lowYieldStreak = 0;
  let lowYieldClueIndex = -1;
  // 「一直跑」支持：记录本轮已跑过的商机，池子跑完时重新发现并排除它们
  const usedClueIds = new Set<number>();
  const usedClueNames = new Set<string>();
  // 本轮已耗尽的商机（配额跑满 / 抽屉已无未关联商品），不再重复开抽屉
  const exhaustedClues = new Set<string>();
  let rediscoverCount = 0;
  let roundNo = 1;
  let idleRounds = 0;
  const clueKey = (c: DoudianClueQueueItem): string =>
    c.clueId ? `id:${Number(c.clueId)}` : `nm:${String(c.clueName || "").trim().toLowerCase()}`;

  if (
    (!Array.isArray(state.config.clueQueue) || state.config.clueQueue.length === 0) &&
    ((Array.isArray(state.config.categoryKeywords) && state.config.categoryKeywords.length > 0) ||
      state.config.autoFromStore)
  ) {
    pushLog(
      "info",
      state.config.categoryKeywords?.length
        ? `正在按 POD 卖点词 [${state.config.categoryKeywords.join("、")}] 动态发现主题商机池...`
        : "正在从本店在售商品自动提炼高频 POD 卖点词并发现主题商机池...",
    );
    const discovered = await withTimeout(
      discoverSafeCluePool({
        profileId: state.config.profileId,
        categoryKeywords: state.config.categoryKeywords,
        autoFromStore: state.config.autoFromStore !== false,
        maxCluesPerCategory: state.config.maxCluesPerCategory || 20,
        includeBrand: state.config.includeBrand,
        aiMode: state.config.aiMode,
        relaxed: state.config.relaxed !== false,
      }),
      120_000,
      "动态发现商机池超时",
    );
    if (discovered.usedKeywords.length > 0) {
      state.config.categoryKeywords = discovered.usedKeywords;
    }
    if (discovered.aiUsed) state.stats.aiCallsUsed += 1;
    state.config.clueQueue = discovered.clues.map((c) => ({
      clueId: c.clueId,
      clueName: c.clueName,
      productSearchKeyword: c.productSearchKeyword,
      requiredWords: c.requiredWords,
      maxPages: 50,
    }));
    state.cursor.clueIndex = 0;
    state.cursor.drawerPage = 1;
    state.cursor.submittedForCurrentClue = 0;
    pushLog(
      "info",
      `动态发现完成（卖点词: ${discovered.usedKeywords.join("、")}）：原始 ${discovered.totalRawFetched} 条 → 严选入池 ${state.config.clueQueue.length} 个主题商机（${state.config.clueQueue.slice(0, 8).map((x) => x.clueName).join("、")}${state.config.clueQueue.length > 8 ? "..." : ""}）`,
    );
    saveState();
  }

  while (!state.stopRequested) {
    const cfg = state.config;
    if (cfg.maxItemsPerRun > 0 && state.cursor.processedInCurrentRun >= cfg.maxItemsPerRun) {
      state.pauseReason = `已达到本轮上限 (${cfg.maxItemsPerRun} 件)`;
      pushLog("info", state.pauseReason);
      break;
    }

    const queue = Array.isArray(cfg.clueQueue) ? cfg.clueQueue : [];
    if (queue.length === 0) {
      state.pauseReason = "未发现可用商机，请调整 POD 卖点词或检查登录态";
      pushLog("warn", state.pauseReason);
      break;
    }
    if (state.cursor.clueIndex >= queue.length) {
      // 1) 队列里还有没耗尽的商机 → 回到开头继续（商机可以持续吃新商品，商品也能挂多个商机）
      const aliveCount = queue.filter((q) => !exhaustedClues.has(clueKey(q))).length;
      if (aliveCount > 0) {
        pushLog("info", `第 ${roundNo} 轮跑到队列末尾，仍有 ${aliveCount} 个商机可继续，回到队列开头继续跑`);
        roundNo += 1;
        state.cursor.clueIndex = 0;
        state.cursor.drawerPage = 1;
        state.cursor.submittedForCurrentClue = 0;
        consecutiveEmptyPages = 0;
        perClueFailures = 0;
        saveState();
        continue;
      }

      // 2) 全部耗尽 → 重新发现新商机（0=不限制次数）
      const maxRediscover = Number(cfg.maxRediscoverPerRun ?? 0);
      const canRediscover =
        !state.stopRequested &&
        (maxRediscover <= 0 || rediscoverCount < maxRediscover) &&
        (cfg.autoFromStore === true || (Array.isArray(cfg.categoryKeywords) && cfg.categoryKeywords.length > 0));

      if (canRediscover) {
        rediscoverCount += 1;
        pushLog(
          "info",
          `商机池第 ${roundNo} 轮全部耗尽（${queue.length} 个），开始第 ${rediscoverCount} 次重新发现（排除已跑过的 ${usedClueIds.size} 个商机）...`,
        );
        try {
          const again = await withTimeout(
            discoverSafeCluePool({
              profileId: cfg.profileId,
              categoryKeywords: cfg.categoryKeywords,
              autoFromStore: cfg.autoFromStore !== false,
              maxCluesPerCategory: cfg.maxCluesPerCategory || 20,
              includeBrand: cfg.includeBrand,
              aiMode: cfg.aiMode,
              relaxed: cfg.relaxed !== false,
            }),
            120_000,
            "重新发现商机池超时",
          );
          if (again.aiUsed) state.stats.aiCallsUsed += 1;
          const fresh = again.clues
            .filter((c) => {
              const cid = Number(c.clueId);
              if (cid && usedClueIds.has(cid)) return false;
              const nm = String(c.clueName || "").trim().toLowerCase();
              if (nm && usedClueNames.has(nm)) return false;
              return true;
            })
            .map((c) => ({
              clueId: c.clueId,
              clueName: c.clueName,
              productSearchKeyword: c.productSearchKeyword,
              requiredWords: c.requiredWords,
              maxPages: 50,
            }));

          if (fresh.length > 0) {
            cfg.clueQueue = fresh;
            exhaustedClues.clear();
            state.cursor.clueIndex = 0;
            state.cursor.drawerPage = 1;
            state.cursor.submittedForCurrentClue = 0;
            consecutiveEmptyPages = 0;
            perClueFailures = 0;
            roundNo += 1;
            pushLog(
              "info",
              `重新发现到 ${fresh.length} 个新商机：${fresh.slice(0, 8).map((x) => x.clueName).join("、")}${fresh.length > 8 ? "..." : ""}`,
            );
            saveState();
            continue;
          }
          pushLog("warn", "重新发现未获得新的可用商机（可能已被跑过或全部命中黑名单）");
        } catch (err: any) {
          pushLog("warn", `重新发现失败：${err?.message || err}`);
        }
      }

      // 3) 拿不到新商机 → 等待后重试，不停止（要的是持续跑，平台随时可能上新商机/新商品）
      const waitMs = Math.max(30_000, Number(cfg.idleWaitMs ?? 300_000));
      idleRounds += 1;
      state.pauseReason = `商机池暂时耗尽，${Math.round(waitMs / 60_000)} 分钟后自动重试（第 ${idleRounds} 次等待，等待期间可手动关闭）`;
      pushLog("info", state.pauseReason);
      // 重置耗尽标记：等待后重新扫一遍全池，能捡到平台上新的商品
      exhaustedClues.clear();
      state.cursor.clueIndex = 0;
      state.cursor.drawerPage = 1;
      state.cursor.submittedForCurrentClue = 0;
      consecutiveEmptyPages = 0;
      perClueFailures = 0;
      saveState();
      for (let waited = 0; waited < waitMs && !state.stopRequested; waited += 10_000) {
        await sleep(Math.min(10_000, waitMs - waited));
      }
      if (!state.stopRequested) {
        roundNo += 1;
        state.pauseReason = undefined;
      }
      continue;
    }

    const currentClue = queue[state.cursor.clueIndex];
    if (state.cursor.clueIndex !== lowYieldClueIndex) {
      lowYieldStreak = 0;
      lowYieldClueIndex = state.cursor.clueIndex;
    }
    const currentKey = clueKey(currentClue);
    if (exhaustedClues.has(currentKey)) {
      state.cursor.clueIndex++;
      state.cursor.drawerPage = 1;
      state.cursor.submittedForCurrentClue = 0;
      continue;
    }
    if (currentClue.clueId) usedClueIds.add(Number(currentClue.clueId));
    if (currentClue.clueName) usedClueNames.add(String(currentClue.clueName).trim().toLowerCase());
    const blacklist = readDoudianClueBlacklist(effectiveProfileId);
    if (isClueBlacklisted({ clueId: currentClue.clueId, name: currentClue.clueName }, blacklist)) {
      pushLog("warn", `商机「${currentClue.clueName}」在驳回黑名单中，自动切到下一个商机`);
      exhaustedClues.add(currentKey);
      state.cursor.clueIndex++;
      state.cursor.drawerPage = 1;
      state.cursor.submittedForCurrentClue = 0;
      consecutiveEmptyPages = 0;
      saveState();
      continue;
    }

    const perClueLimit = cfg.maxItemsPerClue > 0 ? cfg.maxItemsPerClue : 0;
    const remainingForClue =
      perClueLimit > 0 ? Math.max(1, perClueLimit - state.cursor.submittedForCurrentClue) : cfg.batchSize;
    const remainingQuota =
      cfg.maxItemsPerRun > 0
        ? Math.max(1, cfg.maxItemsPerRun - state.cursor.processedInCurrentRun)
        : cfg.batchSize;
    const effectiveBatchSize = Math.min(cfg.batchSize || 10, remainingForClue, remainingQuota, 20);

    try {
      const batchRes = await withTimeout(
        executeDoudianClueBatchAssociate({
          profileId: cfg.profileId,
          clueId: currentClue.clueId,
          clueName: currentClue.clueName,
          requiredWords: currentClue.requiredWords,
          productSearchKeyword: currentClue.productSearchKeyword || "",
          batchSize: effectiveBatchSize,
          drawerPage: state.cursor.drawerPage,
          aiMode: cfg.aiMode,
          dryRun: cfg.dryRun,
          skipAlreadyAssociated: cfg.skipAlreadyAssociated,
          maxCluesPerProduct: Number(cfg.maxCluesPerProduct) || 0,
          relaxed: cfg.relaxed !== false,
        }),
        150_000,
        `商机「${currentClue.clueName}」单批执行超时`,
      );

      state.stats.aiCallsUsed += batchRes.aiCallsUsed;
      state.stats.aiCallsSaved += batchRes.aiCallsSaved;

      if (batchRes.success && batchRes.submittedCount > 0) {
        const includedItems = batchRes.items.filter((i) => i.included);
        const ruleCnt = includedItems.filter((i) => i.decisionSource !== "ai").length;
        const aiCnt = includedItems.filter((i) => i.decisionSource === "ai").length;

        state.stats.totalScanned += batchRes.selectedCount;
        state.stats.totalSubmitted += batchRes.submittedCount;
        state.stats.ruleDecisions += ruleCnt;
        state.stats.aiDecisions += aiCnt;
        state.stats.consecutiveFailures = 0;
        perClueFailures = 0;
        consecutiveTransientErrors = 0;
        state.cursor.processedInCurrentRun += batchRes.submittedCount;
        state.cursor.submittedForCurrentClue += batchRes.submittedCount;
        submittedSinceLastAudit += batchRes.submittedCount;
        consecutiveEmptyPages = 0;

        pushLog(
          "info",
          `[批量${cfg.dryRun ? "DryRun" : "已提交"}] 商机「${currentClue.clueName}」(搜词:${currentClue.productSearchKeyword || "全店"}, ${state.cursor.clueIndex + 1}/${queue.length})：成功 ${batchRes.submittedCount}/${batchRes.selectedCount} 件（规则 ${ruleCnt} / AI ${aiCnt}，AI 调用 ${batchRes.aiCallsUsed} 次${batchRes.skippedCount ? `，另跳过 ${batchRes.skippedCount} 件缺必填词` : ""}）`,
        );

        // 连续两批只出 ≤1 件 → 该商机在本店的商品余量已见底，提前轮换，别把时间耗在空转上
        lowYieldStreak = batchRes.submittedCount <= 1 ? lowYieldStreak + 1 : 0;
        if (!cfg.dryRun && lowYieldStreak >= 2) {
          pushLog("info", `商机「${currentClue.clueName}」连续 ${lowYieldStreak} 批低产出（≤1 件），提前轮换到下一个商机`);
          state.cursor.clueIndex++;
          state.cursor.drawerPage = 1;
          state.cursor.submittedForCurrentClue = 0;
          consecutiveEmptyPages = 0;
          perClueFailures = 0;
          lowYieldStreak = 0;
        } else if (perClueLimit > 0 && state.cursor.submittedForCurrentClue >= perClueLimit) {
          pushLog(
            "info",
            `商机「${currentClue.clueName}」已达单词配额 (${state.cursor.submittedForCurrentClue}/${perClueLimit} 件)，自动轮换下一个商机`,
          );
          exhaustedClues.add(currentKey);
          state.cursor.clueIndex++;
          state.cursor.drawerPage = 1;
          state.cursor.submittedForCurrentClue = 0;
          consecutiveEmptyPages = 0;
          perClueFailures = 0;
        } else if (cfg.dryRun) {
          state.cursor.drawerPage++;
        }
      } else if (/无可勾选的未关联商品|未能勾选任何商品|未找到商机卡片|未找到「关联商品」按钮|商机不可用已跳过|所有勾选行均未通过页面实时校验|按钮不可用/.test(batchRes.message || "")) {
        consecutiveEmptyPages++;
        const maxPages = Math.max(50, currentClue.maxPages || 0);
        // 页面校验不过 / 提交按钮禁用 / 无可勾选商品 / 找不到卡片 = 该商机本店商品满足不了，
        // 属于「商机不可用」而非执行故障：不重试、不计熔断，否则一整池坏商机就能让「一直跑」停摆。
        const noCardOrUnselectable = /未找到商机卡片|未找到「关联商品」按钮|未能勾选任何商品|商机不可用已跳过|所有勾选行均未通过页面实时校验|按钮不可用/.test(batchRes.message || "");
        if (/未找到商机卡片|未找到「关联商品」按钮|未找到商品搜索框/.test(batchRes.message || "")) {
          consecutiveTransientErrors++;
        } else {
          consecutiveTransientErrors = 0;
        }
        if (noCardOrUnselectable || batchRes.totalVisibleRows === 0 || consecutiveEmptyPages >= 2 || state.cursor.drawerPage >= maxPages) {
          pushLog(
            "info",
            `商机「${currentClue.clueName}」(搜词:${currentClue.productSearchKeyword || "全店"}) 跳过（${batchRes.message}），切到下一个商机`,
          );
          // 抽屉已无未关联商品 / 商机不可用 → 本轮判定耗尽，等重新发现或下一轮再试
          if (batchRes.totalVisibleRows === 0 || /无可勾选|未找到商机卡片|商机不可用|按钮不可用|所有勾选行均未通过页面实时校验/.test(batchRes.message || "")) {
            exhaustedClues.add(currentKey);
          }
          state.cursor.clueIndex++;
          state.cursor.drawerPage = 1;
          state.cursor.submittedForCurrentClue = 0;
          consecutiveEmptyPages = 0;
          perClueFailures = 0;
        } else {
          state.cursor.drawerPage++;
          pushLog("info", `商机「${currentClue.clueName}」当前页均已关联，自动翻至第 ${state.cursor.drawerPage} 页`);
        }
      } else {
        // 兜底：任何「商机不可用」类消息都不计入熔断，只有真正的执行异常才会累加，
        // 保证放量口径下引擎不会因为连续遇到坏商机而自己停下。
        const unusable = /按钮不可用|所有勾选行均未通过页面实时校验|无可勾选|未找到商机卡片|未找到「关联商品」按钮|未能勾选任何商品|商机不可用/.test(batchRes.message || "");
        state.stats.totalFailed++;
        if (!unusable) state.stats.consecutiveFailures++;
        if (/未找到商机卡片|未找到「关联商品」按钮|未找到商品搜索框/.test(batchRes.message || "")) {
          consecutiveTransientErrors++;
        }
        perClueFailures++;
        pushLog("warn", `商机「${currentClue.clueName}」批量执行失败：${batchRes.message}`);
        if (perClueFailures >= 2) {
          pushLog("warn", `商机「${currentClue.clueName}」连续失败 ${perClueFailures} 次，自动跳过并切到下一个商机`);
          state.cursor.clueIndex++;
          state.cursor.drawerPage = 1;
          state.cursor.submittedForCurrentClue = 0;
          consecutiveEmptyPages = 0;
          perClueFailures = 0;
        }
      }
    } catch (err: any) {
      state.stats.totalFailed++;
      state.stats.consecutiveFailures++;
      consecutiveTransientErrors++;
      perClueFailures++;
      pushLog("error", `商机「${currentClue.clueName}」批量执行异常：${err?.message || err}`);
      if (isBrowserHangOrDisconnectError(err) && !state.stopRequested) {
        pushLog("warn", "检测到浏览器假死或连接断开，正在自动关闭并重新拉起抖店窗口...");
        saveState();
        try {
          await recoverDoudianBrowser(cfg.profileId);
          pushLog("info", "抖店浏览器窗口已自动重启并恢复，继续执行");
          consecutiveTransientErrors = 0;
          perClueFailures = Math.max(0, perClueFailures - 1);
        } catch (recErr: any) {
          pushLog("warn", `浏览器自动重启失败：${recErr?.message || recErr}`);
        }
      }
      if (perClueFailures >= 2) {
        pushLog("warn", `商机「${currentClue.clueName}」连续异常 ${perClueFailures} 次，自动跳过并切到下一个商机`);
        state.cursor.clueIndex++;
        state.cursor.drawerPage = 1;
        state.cursor.submittedForCurrentClue = 0;
        consecutiveEmptyPages = 0;
        perClueFailures = 0;
      }
    }

    if (!state.stopRequested && consecutiveTransientErrors >= 3) {
      consecutiveTransientErrors = 0;
      pushLog("warn", "连续 3 次未找到商机卡片或页面异常，冷却 60 秒等页面恢复后继续...");
      saveState();
      for (let w = 0; w < 60_000 && !state.stopRequested; w += 5_000) {
        await sleep(5_000);
      }
    }

    saveState();

    if (state.stats.consecutiveFailures >= cfg.maxConsecutiveFailures) {
      const failCount = state.stats.consecutiveFailures;
      state.stats.consecutiveFailures = 0;
      state.pauseReason = `连续失败 ${failCount} 次，静默休眠 15 分钟后自动恢复`;
      pushLog("warn", state.pauseReason);
      saveState();
      for (let w = 0; w < 15 * 60_000 && !state.stopRequested; w += 5_000) {
        await sleep(5_000);
      }
      if (!state.stopRequested) state.pauseReason = undefined;
    }

    if (!cfg.dryRun && cfg.auditEveryN > 0 && submittedSinceLastAudit >= cfg.auditEveryN) {
      submittedSinceLastAudit = 0;
      try {
        await sleep(500);
        await withTimeout(syncAuditObservation(cfg.profileId, 30), 210_000, "周期审核巡检超时");
      } catch (auditErr: any) {
        pushLog("warn", `周期审核巡检异常：${auditErr?.message || auditErr}`);
      }
    }

    if (!state.stopRequested && cfg.delayMs > 0) {
      const jitter = Math.floor(Math.random() * Math.min(1500, cfg.delayMs * 0.4));
      await sleep(cfg.delayMs + jitter);
    }
  }
}

async function runProductScanLoop(): Promise<void> {
  let submittedSinceLastAudit = 0;
  let consecutiveTransientErrors = 0;
  let consecutiveRiskHits = 0;
  let consecutiveOldProducts = 0;
  let pagesSinceTopProbe = 0;
  // 默认优先处理最新上架商品：启动时若断点 > 第 1 页，先回探第 1 页新品，之后每推进 5 页再自动回探第 1 页
  let probeTopPageNext = state.cursor.currentPage > 1;
  const ineligibleOldProductIds = new Set<string>();

  while (!state.stopRequested) {
    const cfg = state.config;
    if (cfg.maxItemsPerRun > 0 && state.cursor.processedInCurrentRun >= cfg.maxItemsPerRun) {
      state.pauseReason = `已达到本轮上限 (${cfg.maxItemsPerRun} 件)`;
      pushLog("info", state.pauseReason);
      break;
    }

    const isTopProbe = probeTopPageNext && state.cursor.currentPage > 1;
    const page = isTopProbe ? 1 : state.cursor.currentPage;
    pushLog(
      "info",
      isTopProbe
        ? `【新品优先】回探第 1 页最新上架商品（pageSize=${cfg.pageSize}，当前断点第 ${state.cursor.currentPage} 页）`
        : `拉取第 ${page} 页在售商品（pageSize=${cfg.pageSize}, keyword=${cfg.keyword || "全店"}）`,
    );

    let pageRes: Awaited<ReturnType<typeof fetchDoudianStoreProducts>>;
    try {
      pageRes = await withTimeout(
        fetchDoudianStoreProducts({
          profileId: cfg.profileId,
          keyword: cfg.keyword || undefined,
          page,
          pageSize: cfg.pageSize,
        }),
        45_000,
        `拉取第 ${page} 页在售商品超时`,
      );
    } catch (fetchErr: any) {
      const errText = String(fetchErr?.message || fetchErr || "");
      const isRisk = /10001010|风控|风险|频繁|验证/.test(errText);
      const waitMin = isRisk ? 20 : 5;
      state.pauseReason = `拉取第 ${page} 页商品异常，静默休眠 ${waitMin} 分钟后自动重试`;
      pushLog("warn", `${state.pauseReason}：${errText}`);
      saveState();
      for (let w = 0; w < waitMin * 60_000 && !state.stopRequested; w += 5_000) {
        await sleep(5_000);
      }
      if (!state.stopRequested) state.pauseReason = undefined;
      continue;
    }

    // 页内按最新上架优先排序（上架时间降序，兜底按雪花商品 ID 降序）
    pageRes.products.sort((a, b) => {
      const ta = a.createTime || 0;
      const tb = b.createTime || 0;
      if (ta !== tb) return tb - ta;
      return b.productId.localeCompare(a.productId);
    });

    state.cursor.totalProducts = pageRes.total;
    if (!pageRes.products.length) {
      const roundWaitMs = Math.max(30 * 60_000, Number(cfg.idleWaitMs) || 30 * 60_000);
      const roundWaitMin = Math.round(roundWaitMs / 60_000);
      state.cursor.currentPage = 1;
      state.pauseReason = `全店扫描一轮完成，静默休眠 ${roundWaitMin} 分钟后自动从第 1 页开启新一轮（自动捡漏新品与新商机）`;
      pushLog("info", state.pauseReason);
      saveState();
      for (let w = 0; w < roundWaitMs && !state.stopRequested; w += 5_000) {
        await sleep(5_000);
      }
      if (!state.stopRequested) state.pauseReason = undefined;
      continue;
    }

    const ledger = readDoudianLedger(effectiveProfileId);
    // 一商品可挂多个强相关商机（默认 5 个，按「商品ID → 商机词对应表」逐个匹配并关联）
    const scanMaxCluesPerProduct = Math.max(1, Number(cfg.maxCluesPerProduct) || 5);
    const cluesByProd = new Map<string, Set<number>>();
    for (const e of ledger) {
      if (e.status !== "submitted") continue;
      const pid = String(e.productId || "");
      const cid = Number(e.clueId) || 0;
      if (!pid || !cid) continue;
      const set = cluesByProd.get(pid) || new Set<number>();
      set.add(cid);
      cluesByProd.set(pid, set);
    }
    const submittedProductIds = new Set(
      Array.from(cluesByProd.entries())
        .filter(([, set]) => set.size >= scanMaxCluesPerProduct)
        .map(([pid]) => pid),
    );

    // 若整页商品上架均超过 30 天（老品区间），直接跳过后续老品页，休眠后回到第 1 页继续扫新品
    const over30Count = pageRes.products.filter((p) => p.isOver30Days || ineligibleOldProductIds.has(p.productId)).length;
    if (over30Count === pageRes.products.length && page > 1) {
      const roundWaitMs = Math.max(30 * 60_000, Number(cfg.idleWaitMs) || 30 * 60_000);
      const roundWaitMin = Math.round(roundWaitMs / 60_000);
      state.cursor.currentPage = 1;
      consecutiveOldProducts = 0;
      state.pauseReason = `第 ${page} 页起已全部为超 30 天老品，跳过后续老品页，静默休眠 ${roundWaitMin} 分钟后自动回到第 1 页扫新品`;
      pushLog("info", state.pauseReason);
      saveState();
      for (let w = 0; w < roundWaitMs && !state.stopRequested; w += 5_000) {
        await sleep(5_000);
      }
      if (!state.stopRequested) state.pauseReason = undefined;
      continue;
    }

    // Step 1 → Step 2: 整页一次性批量提词 + 去重搜商机 + 整页批量裁判（全页最多 1~2 次极简 AI 调用，高频缓存复用）
    const pendingPageProducts = pageRes.products.filter(
      (p) =>
        !p.isOver30Days &&
        !ineligibleOldProductIds.has(p.productId) &&
        !(cfg.skipAlreadyAssociated && submittedProductIds.has(p.productId)),
    );
    const planByProductId = new Map<string, Awaited<ReturnType<typeof generateDoudianAssociatePlan>>["plans"][number]>();
    if (pendingPageProducts.length > 0) {
      try {
        const pagePlanRes = await withTimeout(
          generateDoudianAssociatePlan({
            profileId: cfg.profileId,
            products: pendingPageProducts,
            maxCluesPerProduct: Math.min(10, scanMaxCluesPerProduct),
            includeBrand: cfg.includeBrand,
            cluesPerKeyword: 20,
            aiMode: cfg.aiMode,
          }),
          150_000,
          `第 ${page} 页整页批量匹配商机超时`,
        );
        consecutiveRiskHits = 0;
        state.stats.consecutiveFailures = 0;
        state.stats.aiCallsUsed += pagePlanRes.aiCallsUsed;
        state.stats.aiCallsSaved += pagePlanRes.aiCallsSaved;
        state.stats.cacheHits += pagePlanRes.cacheHits;
        for (const plan of pagePlanRes.plans) {
          planByProductId.set(plan.productId, plan);
        }
        pushLog(
          "info",
          `第 ${page} 页整页匹配完成（${pendingPageProducts.length} 件待处理，搜词 ${pagePlanRes.totalKeywordsSearched} 个，商机 ${pagePlanRes.totalCluesFetched} 个，AI 调用 ${pagePlanRes.aiCallsUsed} 次 / 节省 ${pagePlanRes.aiCallsSaved} 次 / 缓存命中 ${pagePlanRes.cacheHits} 次）`,
        );
      } catch (planErr: any) {
        const errText = String(planErr?.message || planErr || "");
        const isRisk = /10001010|风控|风险|频繁|验证/.test(errText);
        if (isRisk) {
          // 命中抖店静默频控时不计入熔断失败，也不高频重撞；直接静默休眠（20→30→60分钟），到期自动再试一次
          consecutiveTransientErrors = 0;
          consecutiveRiskHits++;
          const cooldownMin = consecutiveRiskHits === 1 ? 20 : consecutiveRiskHits === 2 ? 30 : 60;
          const cooldownMs = cooldownMin * 60_000;
          pushLog("warn", `检测到抖店风控频控 (10001010A)，当前店先暂停请求，静默休眠 ${cooldownMin} 分钟后自动再试（第 ${consecutiveRiskHits} 次退避）...`);
          saveState();
          for (let w = 0; w < cooldownMs && !state.stopRequested; w += 5_000) {
            await sleep(5_000);
          }
          continue;
        }
        state.stats.totalFailed++;
        state.stats.consecutiveFailures++;
        consecutiveTransientErrors++;
        pushLog("error", `第 ${page} 页整页批量匹配异常：${errText}`);
        saveState();
        if (state.stats.consecutiveFailures >= cfg.maxConsecutiveFailures) {
          const failCount = state.stats.consecutiveFailures;
          state.stats.consecutiveFailures = 0;
          consecutiveTransientErrors = 0;
          state.pauseReason = `连续异常 ${failCount} 次，静默休眠 15 分钟后自动恢复`;
          pushLog("warn", state.pauseReason);
          saveState();
          for (let w = 0; w < 15 * 60_000 && !state.stopRequested; w += 5_000) {
            await sleep(5_000);
          }
          if (!state.stopRequested) state.pauseReason = undefined;
          continue;
        }
        if (consecutiveTransientErrors >= 3) {
          consecutiveTransientErrors = 0;
          pushLog("warn", "逐品模式连续 3 次页面或超时异常，冷却 60 秒后继续...");
          for (let w = 0; w < 60_000 && !state.stopRequested; w += 5_000) {
            await sleep(5_000);
          }
        }
        continue;
      }
    }

    // Step 3: 逐件执行本页已匹配好的商机关联提交
    let wrappedToPage1 = false;
    for (const prod of pageRes.products) {
      if (state.stopRequested) break;
      if (cfg.maxItemsPerRun > 0 && state.cursor.processedInCurrentRun >= cfg.maxItemsPerRun) {
        break;
      }

      state.stats.totalScanned++;
      if (prod.isOver30Days || ineligibleOldProductIds.has(prod.productId)) {
        state.stats.totalSkipped++;
        continue;
      }
      if (cfg.skipAlreadyAssociated && submittedProductIds.has(prod.productId)) {
        state.stats.totalSkipped++;
        continue;
      }

      state.cursor.processedInCurrentRun++;
      const existingClues = cluesByProd.get(prod.productId) || new Set<number>();
      const remainingSlots = Math.max(1, scanMaxCluesPerProduct - existingClues.size);
      const prodPlan = planByProductId.get(prod.productId);
      const extractedKws = prodPlan?.extractedKeywords || [];
      const validPicks = (prodPlan?.picks || []).filter(
        (p) => p.validation.ok && !p.alreadyAssociated && !existingClues.has(p.clueId),
      );
      if (validPicks.length === 0) {
        state.stats.totalNoMatch++;
        pushLog("info", `跳过商品 ${prod.productId}（对应词:${extractedKws.join("/") || "无"}）：无高相关同品类商机`);
        saveState();
        continue;
      }

      try {
        let submitted = false;
        let submittedForThisProduct = 0;
        let lastErrMsg = "未知原因";
        for (const pick of validPicks) {
          if (state.stopRequested || submittedForThisProduct >= remainingSlots) break;
          const execRes = await withTimeout(
            executeDoudianAssociateItems({
              profileId: cfg.profileId,
              dryRun: cfg.dryRun,
              items: [
                {
                  productId: prod.productId,
                  productTitle: prod.productTitle,
                  clueId: pick.clueId,
                  clueName: pick.clueName,
                  newTitle: pick.newTitle,
                  requiredWords: pick.requiredWords,
                  decisionSource: pick.decisionSource,
                },
              ],
            }),
            90_000,
            `商品 ${prod.productId} 提交商机超时`,
          );

          const first = execRes.results[0];
          if (first?.success) {
            if (pick.decisionSource === "ai") state.stats.aiDecisions++;
            else state.stats.ruleDecisions++;
            state.stats.totalSubmitted++;
            state.stats.consecutiveFailures = 0;
            consecutiveTransientErrors = 0;
            consecutiveOldProducts = 0;
            submittedSinceLastAudit++;
            submittedForThisProduct++;
            existingClues.add(pick.clueId);
            cluesByProd.set(prod.productId, existingClues);
            if (existingClues.size >= scanMaxCluesPerProduct) {
              submittedProductIds.add(prod.productId);
            }
            submitted = true;
            pushLog(
              "info",
              `[${cfg.dryRun ? "DryRun" : "已提交"}][${pick.decisionSource === "ai" ? "AI" : "规则"}] ${prod.productId}（对应词:${extractedKws.slice(0, 2).join("/")}）→ ${pick.clueName}（本品第 ${existingClues.size}/${scanMaxCluesPerProduct} 个）| ${pick.newTitle.slice(0, 32)} (${first.liveCounter || pick.validation.weight + "/60"})`,
            );
            continue;
          }
          lastErrMsg = first?.message || "未知原因";
          if (/近30天内首次上架新品|老品不支持/.test(lastErrMsg)) {
            ineligibleOldProductIds.add(prod.productId);
            break;
          }
          if (!/未搜到该商品|未找到商机卡片|按钮不可用|缺少商机词/.test(lastErrMsg)) break;
        }

        if (!submitted) {
          if (/近30天内首次上架新品|老品不支持/.test(lastErrMsg)) {
            state.stats.totalSkipped++;
            consecutiveOldProducts++;
            pushLog("info", `跳过老品 ${prod.productId}：${lastErrMsg}（连续老品 ${consecutiveOldProducts}/5）`);
            if (consecutiveOldProducts >= 5 && page > 1) {
              const roundWaitMs = Math.max(30 * 60_000, Number(cfg.idleWaitMs) || 30 * 60_000);
              const roundWaitMin = Math.round(roundWaitMs / 60_000);
              state.cursor.currentPage = 1;
              consecutiveOldProducts = 0;
              wrappedToPage1 = true;
              state.pauseReason = `已触达超 30 天老品区间，自动跳过后续老品页，静默休眠 ${roundWaitMin} 分钟后回到第 1 页扫新品`;
              pushLog("info", state.pauseReason);
              saveState();
              for (let w = 0; w < roundWaitMs && !state.stopRequested; w += 5_000) {
                await sleep(5_000);
              }
              if (!state.stopRequested) state.pauseReason = undefined;
              break;
            }
          } else {
            state.stats.totalFailed++;
            const benign = /未搜到该商品|未找到商机卡片|无可勾选|按钮不可用/.test(lastErrMsg);
            if (!benign) state.stats.consecutiveFailures++;
            if (/未找到商机卡片|未找到「关联商品」按钮|未找到商品搜索框/.test(lastErrMsg)) {
              consecutiveTransientErrors++;
            }
            pushLog("warn", `商品 ${prod.productId} 执行失败（已试 ${validPicks.length} 个候选）：${lastErrMsg}`);
          }
        }
      } catch (err: any) {
        state.stats.totalFailed++;
        state.stats.consecutiveFailures++;
        consecutiveTransientErrors++;
        pushLog("error", `商品 ${prod.productId} 异常：${err?.message || err}`);
      }

      if (!state.stopRequested && consecutiveTransientErrors >= 3) {
        consecutiveTransientErrors = 0;
        pushLog("warn", "逐品模式连续 3 次页面或超时异常，冷却 60 秒后继续...");
        saveState();
        for (let w = 0; w < 60_000 && !state.stopRequested; w += 5_000) {
          await sleep(5_000);
        }
      }

      saveState();

      if (state.stats.consecutiveFailures >= cfg.maxConsecutiveFailures) {
        const failCount = state.stats.consecutiveFailures;
        state.stats.consecutiveFailures = 0;
        state.pauseReason = `连续失败 ${failCount} 次，静默休眠 15 分钟后自动恢复`;
        pushLog("warn", state.pauseReason);
        saveState();
        for (let w = 0; w < 15 * 60_000 && !state.stopRequested; w += 5_000) {
          await sleep(5_000);
        }
        if (!state.stopRequested) state.pauseReason = undefined;
      }

      if (!cfg.dryRun && cfg.auditEveryN > 0 && submittedSinceLastAudit >= cfg.auditEveryN) {
        submittedSinceLastAudit = 0;
        try {
          await withTimeout(syncAuditObservation(cfg.profileId, 30), 210_000, "周期审核巡检超时");
        } catch (auditErr: any) {
          pushLog("warn", `周期审核巡检异常：${auditErr?.message || auditErr}`);
        }
      }

      if (!state.stopRequested && cfg.delayMs > 0) {
        const jitter = Math.floor(Math.random() * Math.min(1500, cfg.delayMs * 0.4));
        await sleep(cfg.delayMs + jitter);
      }
    }

    if (!state.stopRequested && !wrappedToPage1) {
      if (isTopProbe) {
        probeTopPageNext = false;
        pagesSinceTopProbe = 0;
      } else {
        state.cursor.currentPage++;
        pagesSinceTopProbe++;
        if (pagesSinceTopProbe >= 5 && state.cursor.currentPage > 1) {
          probeTopPageNext = true;
        }
      }
      saveState();
    }
  }
}

async function runLoop(): Promise<void> {
  let consecutiveBrowserRecoveries = 0;
  try {
    while (!state.stopRequested) {
      try {
        if (state.config.mode === "clue-batch") {
          await runClueBatchLoop();
        } else {
          await runProductScanLoop();
        }
        // 若是正常达到本轮上限或用户手动停止，直接退出循环
        break;
      } catch (fatal: any) {
        if (state.stopRequested) break;
        if (isBrowserHangOrDisconnectError(fatal) && consecutiveBrowserRecoveries < 3) {
          consecutiveBrowserRecoveries += 1;
          state.pauseReason = `检测到浏览器假死/超时，正在自动重启窗口（第 ${consecutiveBrowserRecoveries}/3 次自愈）`;
          pushLog("warn", `${state.pauseReason}：${fatal?.message || fatal}`);
          saveState();
          try {
            await recoverDoudianBrowser(state.config.profileId);
            pushLog("info", "抖店浏览器窗口已自动重新拉起并聚焦，3 秒后立即续跑");
            state.pauseReason = undefined;
            saveState();
            await sleep(3_000);
            continue;
          } catch (recErr: any) {
            pushLog("warn", `浏览器自动重启失败，转入静默休眠重试：${recErr?.message || recErr}`);
          }
        }
        consecutiveBrowserRecoveries = 0;
        state.pauseReason = `运行异常，静默休眠 5 分钟后自动自愈续跑：${fatal?.message || fatal}`;
        pushLog("warn", state.pauseReason);
        saveState();
        for (let w = 0; w < 5 * 60_000 && !state.stopRequested; w += 5_000) {
          await sleep(5_000);
        }
        if (!state.stopRequested) state.pauseReason = undefined;
      }
    }
  } finally {
    state.running = false;
    if (state.stopRequested) {
      state.desiredRunning = false;
    }
    state.stoppedAt = new Date().toISOString();
    saveState();
    loopPromise = null;
  }
}

  function start(
    options: Partial<DoudianAutoRunnerConfig> & { resetCursor?: boolean } = {},
  ): DoudianAutoRunnerState & { clueQueueTotal?: number } {
    if (state.running) {
      return getStatus();
    }

    const hasDynamicCat =
      (Array.isArray(options.categoryKeywords) && options.categoryKeywords.length > 0) ||
      options.autoFromStore === true;
    const hasQueue = Array.isArray(options.clueQueue) && options.clueQueue.length > 0;
    const nextMode: DoudianRunnerMode =
      options.mode || (hasQueue || hasDynamicCat ? "clue-batch" : state.config.mode);

    state.config = {
      ...state.config,
      ...Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined)),
      ...(effectiveProfileId ? { profileId: effectiveProfileId } : {}),
      ...(hasDynamicCat && !hasQueue ? { clueQueue: [] } : {}),
      mode: nextMode,
    };

    if (options.resetCursor || (hasDynamicCat && !hasQueue)) {
      state.cursor.currentPage = options.startPage || 1;
      state.cursor.clueIndex = 0;
      state.cursor.drawerPage = 1;
      state.cursor.submittedForCurrentClue = 0;
    } else if (typeof options.startPage === "number" && options.startPage >= 1) {
      state.cursor.currentPage = options.startPage;
    }

    state.cursor.processedInCurrentRun = 0;
    state.stats.consecutiveFailures = 0;
    state.running = true;
    state.stopRequested = false;
    state.desiredRunning = true;
    state.startedAt = new Date().toISOString();
    state.pauseReason = undefined;
    pushLog(
      "info",
      nextMode === "clue-batch"
        ? `启动 POD 卖点词主题批量运行：卖点词 [${state.config.categoryKeywords.join("、") || (state.config.autoFromStore ? "自动从本店商品提炼" : "自定义队列")}]，每词取 ${state.config.maxCluesPerCategory} 个商机，单词配额 ${state.config.maxItemsPerClue} 件，每次多选 ${state.config.batchSize} 件，单商品最多挂 ${state.config.maxCluesPerProduct || "不限"} 个商机，宽松模式=${state.config.relaxed !== false}，aiMode=${state.config.aiMode}，dryRun=${state.config.dryRun}，maxItemsPerRun=${state.config.maxItemsPerRun}`
        : `启动逐品持续运行：第 ${state.cursor.currentPage} 页起，aiMode=${state.config.aiMode}，dryRun=${state.config.dryRun}，maxItemsPerRun=${state.config.maxItemsPerRun}`,
    );
    saveState();

    loopPromise = runLoop();
    return getStatus();
  }

  function stop(): DoudianAutoRunnerState & { clueQueueTotal?: number } {
    state.desiredRunning = false;
    if (state.running) {
      state.stopRequested = true;
      state.pauseReason = "用户手动请求停止（等待当前批次收尾）";
      pushLog("info", state.pauseReason);
      saveState();
    }
    return getStatus();
  }

  function getStatus(logLimit = 20): DoudianAutoRunnerState & { clueQueueTotal?: number } {
    const summary = state.auditSummary
      ? { ...state.auditSummary, recentRejects: state.auditSummary.recentRejects.slice(0, 5) }
      : undefined;
    const queue = Array.isArray(state.config.clueQueue) ? state.config.clueQueue : [];
    return {
      ...state,
      config: { ...state.config, clueQueue: queue.slice(0, 20) },
      clueQueueTotal: queue.length,
      auditSummary: summary,
      recentLogs: state.recentLogs.slice(0, Math.max(0, Math.min(80, logLimit))),
      blacklistCount: readDoudianClueBlacklist(effectiveProfileId).length,
    };
  }

  function scheduleStartupResume(delayMs: number): void {
    if (!state.desiredRunning || state.running) return;
    pushLog(
      "info",
      `检测到上次未正常结束的自动运行，${Math.round(delayMs / 1000)} 秒后自动续跑（断点：第 ${state.cursor.currentPage} 页 / 商机 ${state.cursor.clueIndex + 1}）`,
    );
    saveState();
    setTimeout(() => {
      if (state.running || !state.desiredRunning) return;
      try {
        start({});
      } catch (err: any) {
        pushLog("error", `自动续跑失败：${err?.message || err}`);
        saveState();
      }
    }, delayMs);
  }

  return {
    profileKey,
    getState: () => state,
    start,
    stop,
    getStatus,
    syncAuditObservation,
    scheduleStartupResume,
  };
}

type RunnerInstance = ReturnType<typeof createRunnerInstance>;
const runnerInstances = new Map<string, RunnerInstance>();

function resolveDefaultProfileKey(): string {
  for (const [key, inst] of runnerInstances.entries()) {
    if (inst.getState().running) return key;
  }
  try {
    const legacyFile = getLegacyStateFilePath();
    if (fs.existsSync(legacyFile)) {
      const parsed = JSON.parse(fs.readFileSync(legacyFile, "utf-8"));
      const pid = String(parsed?.config?.profileId || "").trim();
      if (pid) return pid;
    }
  } catch {
    // ignore
  }
  return "default";
}

function getRunnerInstance(profileId?: string): RunnerInstance {
  const key = profileId ? normalizeProfileKey(profileId) : resolveDefaultProfileKey();
  let inst = runnerInstances.get(key);
  if (!inst) {
    inst = createRunnerInstance(key);
    runnerInstances.set(key, inst);
  }
  return inst;
}

function buildActiveRunnersSummary() {
  return Array.from(runnerInstances.values()).map((inst) => {
    const s = inst.getState();
    return {
      profileId: s.config.profileId || inst.profileKey,
      running: s.running,
      desiredRunning: s.desiredRunning,
      mode: s.config.mode,
      currentPage: s.cursor.currentPage,
      totalProducts: s.cursor.totalProducts,
      totalSubmitted: s.stats.totalSubmitted,
      processedInCurrentRun: s.cursor.processedInCurrentRun,
      passRate: s.auditSummary?.runPassRate || s.auditSummary?.passRate,
    };
  });
}

export async function syncDoudianAuditObservation(
  profileId?: string,
  limit = 30,
): Promise<DoudianAuditSummary> {
  return getRunnerInstance(profileId).syncAuditObservation(profileId, limit);
}

export function startDoudianAutoRunner(
  options: Partial<DoudianAutoRunnerConfig> & { resetCursor?: boolean } = {},
): DoudianAutoRunnerState & { clueQueueTotal?: number; activeRunners?: ReturnType<typeof buildActiveRunnersSummary> } {
  const inst = getRunnerInstance(options.profileId);
  const status = inst.start(options);
  return { ...status, activeRunners: buildActiveRunnersSummary() };
}

export function stopDoudianAutoRunner(
  profileId?: string,
): DoudianAutoRunnerState & { clueQueueTotal?: number; activeRunners?: ReturnType<typeof buildActiveRunnersSummary> } {
  if (profileId) {
    const status = getRunnerInstance(profileId).stop();
    return { ...status, activeRunners: buildActiveRunnersSummary() };
  }
  let lastStatus: (DoudianAutoRunnerState & { clueQueueTotal?: number }) | null = null;
  for (const inst of runnerInstances.values()) {
    if (inst.getState().running || inst.getState().desiredRunning) {
      lastStatus = inst.stop();
    }
  }
  const fallback = lastStatus || getRunnerInstance().stop();
  return { ...fallback, activeRunners: buildActiveRunnersSummary() };
}

/**
 * 客户端启动时调用：扫描所有浏览器环境状态文件，自动续跑上次未正常结束的实例（错峰 3 秒拉起）。
 */
export function resumeDoudianAutoRunnerOnStartup(delayMs = 20_000): void {
  const dir = app?.getPath ? app.getPath("userData") : "/tmp";
  const profileKeys = new Set<string>();
  try {
    if (fs.existsSync(dir)) {
      for (const name of fs.readdirSync(dir)) {
        if (name === "doudian-associate-runner-state.json") {
          try {
            const parsed = JSON.parse(fs.readFileSync(path.join(dir, name), "utf-8"));
            const pid = String(parsed?.config?.profileId || "").trim();
            profileKeys.add(pid || "default");
          } catch {
            // ignore
          }
        } else if (
          name.startsWith("doudian-associate-runner-state.") &&
          name.endsWith(".json")
        ) {
          const key = name.slice("doudian-associate-runner-state.".length, -".json".length);
          if (key) profileKeys.add(key);
        }
      }
    }
  } catch {
    // ignore
  }
  if (profileKeys.size === 0) profileKeys.add(resolveDefaultProfileKey());
  let index = 0;
  for (const key of profileKeys) {
    const inst = getRunnerInstance(key);
    if (inst.getState().desiredRunning && !inst.getState().running) {
      inst.scheduleStartupResume(delayMs + index * 3_000);
      index++;
    }
  }
}

export function getDoudianAutoRunnerStatus(
  logLimit = 20,
  profileId?: string,
): DoudianAutoRunnerState & { clueQueueTotal?: number; activeRunners?: ReturnType<typeof buildActiveRunnersSummary> } {
  const status = getRunnerInstance(profileId).getStatus(logLimit);
  return { ...status, activeRunners: buildActiveRunnersSummary() };
}
