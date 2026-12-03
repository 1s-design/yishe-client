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

function getStateFilePath(): string {
  const dir = app?.getPath ? app.getPath("userData") : "/tmp";
  return path.join(dir, "doudian-associate-runner-state.json");
}

function createInitialState(): DoudianAutoRunnerState {
  return {
    running: false,
    stopRequested: false,
    config: { ...DEFAULT_CONFIG },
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
    blacklistCount: readDoudianClueBlacklist().length,
    recentLogs: [],
  };
}

let state: DoudianAutoRunnerState = loadPersistedState();
let loopPromise: Promise<void> | null = null;

function loadPersistedState(): DoudianAutoRunnerState {
  try {
    const file = getStateFilePath();
    if (!fs.existsSync(file)) return createInitialState();
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
    const init = createInitialState();
    const config = { ...DEFAULT_CONFIG, ...(parsed?.config || {}) } as DoudianAutoRunnerConfig;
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
      blacklistCount: readDoudianClueBlacklist().length,
      recentLogs: Array.isArray(parsed?.recentLogs) ? parsed.recentLogs.slice(0, 80) : [],
    };
  } catch {
    return createInitialState();
  }
}

function saveState(): void {
  try {
    state.blacklistCount = readDoudianClueBlacklist().length;
    const file = getStateFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(state, null, 2), "utf-8");
  } catch (err) {
    console.warn("[doudian-runner] 保存状态失败:", err);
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

export async function syncDoudianAuditObservation(
  profileId?: string,
  limit = 30,
): Promise<DoudianAuditSummary> {
  const res = await fetchDoudianAuditRecords({
    profileId: profileId || state.config.profileId,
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
  const ledgerBefore = readDoudianLedger().filter((e) => e.status === "submitted");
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
  const hit = updateDoudianLedgerAudit(auditRecords);

  const ledger = readDoudianLedger().filter((e) => e.status === "submitted");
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

  // 4) 精准拉黑：该商机自身提交里 ≥6 条驳回且 0 条通过才拉黑。
  //    阈值放高是因为「一商品可挂多商机」后单商机样本变多，2 条就拉黑会把池子自己耗干。
  const autoBlacklistMinRejects = 6;
  const toBlacklist: Array<{ clueId?: number; clueName: string; reason: string; addedAt: string }> = [];
  for (const stat of statByClue.values()) {
    if (stat.rejected >= autoBlacklistMinRejects && stat.passed === 0) {
      const latestReject = ledger.find((e) => Number(e.clueId) === stat.clueId && e.auditStatus === "rejected");
      toBlacklist.push({
        clueId: stat.clueId,
        clueName: stat.clueName,
        reason: `该商机 ${stat.rejected} 条驳回 0 条通过：${latestReject?.auditReason || "商品与商机相关性低"}`,
        addedAt: new Date().toISOString(),
      });
    }
  }
  const newlyBlacklisted = addDoudianClueBlacklist(toBlacklist);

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
    const blacklist = readDoudianClueBlacklist();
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
      state.pauseReason = `触发熔断：连续失败 ${state.stats.consecutiveFailures} 次，已自动暂停`;
      pushLog("error", state.pauseReason);
      state.stopRequested = true;
      break;
    }

    if (!cfg.dryRun && cfg.auditEveryN > 0 && submittedSinceLastAudit >= cfg.auditEveryN) {
      submittedSinceLastAudit = 0;
      try {
        await sleep(500);
        await withTimeout(syncDoudianAuditObservation(cfg.profileId, 30), 210_000, "周期审核巡检超时");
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

  while (!state.stopRequested) {
    const cfg = state.config;
    if (cfg.maxItemsPerRun > 0 && state.cursor.processedInCurrentRun >= cfg.maxItemsPerRun) {
      state.pauseReason = `已达到本轮上限 (${cfg.maxItemsPerRun} 件)`;
      pushLog("info", state.pauseReason);
      break;
    }

    const page = state.cursor.currentPage;
    pushLog("info", `拉取第 ${page} 页在售商品（pageSize=${cfg.pageSize}, keyword=${cfg.keyword || "全店"}）`);

    const pageRes = await withTimeout(
      fetchDoudianStoreProducts({
        profileId: cfg.profileId,
        keyword: cfg.keyword || undefined,
        page,
        pageSize: cfg.pageSize,
      }),
      45_000,
      `拉取第 ${page} 页在售商品超时`,
    );

    state.cursor.totalProducts = pageRes.total;
    if (!pageRes.products.length) {
      state.pauseReason = `第 ${page} 页无更多商品，扫描完成`;
      pushLog("info", state.pauseReason);
      break;
    }

    const ledger = readDoudianLedger();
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

    // Step 1 → Step 2: 整页一次性批量提词 + 去重搜商机 + 整页批量裁判（全页最多 1~2 次极简 AI 调用，高频缓存复用）
    const pendingPageProducts = pageRes.products.filter(
      (p) => !(cfg.skipAlreadyAssociated && submittedProductIds.has(p.productId)),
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
        state.stats.totalFailed++;
        state.stats.consecutiveFailures++;
        consecutiveTransientErrors++;
        pushLog("error", `第 ${page} 页整页批量匹配异常：${errText}`);
        saveState();
        if (state.stats.consecutiveFailures >= cfg.maxConsecutiveFailures) {
          state.pauseReason = `触发熔断：连续失败 ${state.stats.consecutiveFailures} 次，已自动暂停`;
          pushLog("error", state.pauseReason);
          state.stopRequested = true;
          break;
        }
        if (isRisk) {
          consecutiveTransientErrors = 0;
          pushLog("warn", "检测到抖店接口频控 (10001010A)，自动冷却 180 秒等待风控解除后再试...");
          saveState();
          for (let w = 0; w < 180_000 && !state.stopRequested; w += 5_000) {
            await sleep(5_000);
          }
        } else if (consecutiveTransientErrors >= 3) {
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
    for (const prod of pageRes.products) {
      if (state.stopRequested) break;
      if (cfg.maxItemsPerRun > 0 && state.cursor.processedInCurrentRun >= cfg.maxItemsPerRun) {
        break;
      }

      state.stats.totalScanned++;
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
          if (!/未搜到该商品|未找到商机卡片|按钮不可用|缺少商机词/.test(lastErrMsg)) break;
        }

        if (!submitted) {
          state.stats.totalFailed++;
          const benign = /未搜到该商品|未找到商机卡片|无可勾选|按钮不可用/.test(lastErrMsg);
          if (!benign) state.stats.consecutiveFailures++;
          if (/未找到商机卡片|未找到「关联商品」按钮|未找到商品搜索框/.test(lastErrMsg)) {
            consecutiveTransientErrors++;
          }
          pushLog("warn", `商品 ${prod.productId} 执行失败（已试 ${validPicks.length} 个候选）：${lastErrMsg}`);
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
        state.pauseReason = `触发熔断：连续失败 ${state.stats.consecutiveFailures} 次，已自动暂停`;
        pushLog("error", state.pauseReason);
        state.stopRequested = true;
        break;
      }

      if (!cfg.dryRun && cfg.auditEveryN > 0 && submittedSinceLastAudit >= cfg.auditEveryN) {
        submittedSinceLastAudit = 0;
        try {
          await withTimeout(syncDoudianAuditObservation(cfg.profileId, 30), 210_000, "周期审核巡检超时");
        } catch (auditErr: any) {
          pushLog("warn", `周期审核巡检异常：${auditErr?.message || auditErr}`);
        }
      }

      if (!state.stopRequested && cfg.delayMs > 0) {
        const jitter = Math.floor(Math.random() * Math.min(1500, cfg.delayMs * 0.4));
        await sleep(cfg.delayMs + jitter);
      }
    }

    if (!state.stopRequested) {
      state.cursor.currentPage++;
      saveState();
    }
  }
}

async function runLoop(): Promise<void> {
  try {
    if (state.config.mode === "clue-batch") {
      await runClueBatchLoop();
    } else {
      await runProductScanLoop();
    }
  } catch (fatal: any) {
    state.pauseReason = `运行异常暂停：${fatal?.message || fatal}`;
    pushLog("error", state.pauseReason);
  } finally {
    state.running = false;
    state.desiredRunning = false;
    state.stoppedAt = new Date().toISOString();
    saveState();
    loopPromise = null;
  }
}

export function startDoudianAutoRunner(
  options: Partial<DoudianAutoRunnerConfig> & { resetCursor?: boolean } = {},
): DoudianAutoRunnerState {
  if (state.running) {
    return getDoudianAutoRunnerStatus();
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
  return getDoudianAutoRunnerStatus();
}

export function stopDoudianAutoRunner(): DoudianAutoRunnerState {
  state.desiredRunning = false;
  if (state.running) {
    state.stopRequested = true;
    state.pauseReason = "用户手动请求停止（等待当前批次收尾）";
    pushLog("info", state.pauseReason);
    saveState();
  }
  return getDoudianAutoRunnerStatus();
}

/**
 * 客户端启动时调用：上次是在跑的状态（非正常退出/重启）就自动续跑，
 * 用户主动停止过的不会被拉起。
 */
export function resumeDoudianAutoRunnerOnStartup(delayMs = 20_000): void {
  if (!state.desiredRunning || state.running) return;
  pushLog(
    "info",
    `检测到上次未正常结束的自动运行，${Math.round(delayMs / 1000)} 秒后自动续跑（断点：第 ${state.cursor.currentPage} 页 / 商机 ${state.cursor.clueIndex + 1}）`,
  );
  saveState();
  setTimeout(() => {
    if (state.running || !state.desiredRunning) return;
    try {
      startDoudianAutoRunner({});
    } catch (err: any) {
      pushLog("error", `自动续跑失败：${err?.message || err}`);
      saveState();
    }
  }, delayMs);
}

export function getDoudianAutoRunnerStatus(logLimit = 20): DoudianAutoRunnerState & { clueQueueTotal?: number } {
  // 只回最近 N 条日志：admin 每 5 秒轮询一次，80 条日志会让响应变成几十 KB。
  const summary = state.auditSummary
    ? { ...state.auditSummary, recentRejects: state.auditSummary.recentRejects.slice(0, 5) }
    : undefined;
  // 商机池放宽后可能有上百个商机，每个还带必填词表；status 只回前 20 个 + 总数，避免轮询响应过大。
  const queue = Array.isArray(state.config.clueQueue) ? state.config.clueQueue : [];
  return {
    ...state,
    config: { ...state.config, clueQueue: queue.slice(0, 20) },
    clueQueueTotal: queue.length,
    auditSummary: summary,
    recentLogs: state.recentLogs.slice(0, Math.max(0, Math.min(80, logLimit))),
    blacklistCount: readDoudianClueBlacklist().length,
  };
}
