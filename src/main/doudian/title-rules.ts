/**
 * 抖店商机关联 — 标题规则门禁、本地防重台账、商机黑名单、确定性优先选词与按需 AI 改写
 *
 * 核心原则：确定性规则优先（零 AI 快速过审），AI 仅在关键时刻介入（语义压缩 / 复杂隐性品牌甄别）。
 */

import { app } from "electron";
import fs from "fs";
import path from "path";
import { getActiveAgentConfig } from "../agent/agent-config";

export type DoudianAiMode = "smart" | "off" | "always";

export interface DoudianStoreProduct {
  productId: string;
  productTitle: string;
  price: number;
  picUrl: string;
  categoryPath: string;
  categoryId: number;
  stockNum: number;
  sellNum: number;
  suggestSeoTitleWords: string[];
  createTime?: number;
  isOver30Days?: boolean;
  associatedRecords?: DoudianLedgerEntry[];
}

export interface DoudianCandidateClue {
  clueId: number;
  name: string;
  brandId: number;
  brandName: string;
  brandNameEn: string;
  isBrandClue: boolean;
  brandLabel: string;
  firstCid: number;
  secondCid: number;
  thirdCid: number;
  categoryPath: string[];
  searchHeatRange: string;
  searchCount?: number;
  gmvGrowthRange?: string;
  gmvGrowthRate?: number;
  payAmountRange: string;
  profitNames: string[];
  labelNames: string[];
  requiredWords: string[];
  matchedKeyword: string;
}

export interface DoudianTitleValidation {
  ok: boolean;
  weight: number;
  maxWeight: number;
  missingWords: string[];
  errors: string[];
}

export interface DoudianAssociateCandidate {
  clueId: number;
  clueName: string;
  isBrandClue: boolean;
  brandLabel: string;
  categoryPath: string;
  searchHeatRange: string;
  searchCount?: number;
  gmvGrowthRange?: string;
  gmvGrowthRate?: number;
  profitNames: string[];
  requiredWords: string[];
  missingBeforeWords: string[];
  newTitle: string;
  usedHotWords: string[];
  reason: string;
  validation: DoudianTitleValidation;
  alreadyAssociated: boolean;
  decisionSource?: "rule" | "ai";
}

export interface DoudianProductAssociatePlan {
  productId: string;
  productTitle: string;
  picUrl: string;
  categoryPath: string;
  categoryId: number;
  suggestSeoTitleWords: string[];
  extractedKeywords: string[];
  totalCandidatesScanned: number;
  picks: DoudianAssociateCandidate[];
}

export interface DoudianLedgerEntry {
  productId: string;
  productTitle?: string;
  clueId: number;
  clueName: string;
  oldTitle?: string;
  newTitle: string;
  status: "submitted" | "failed";
  message: string;
  at: string;
  decisionSource?: "rule" | "ai";
  /** 平台审核结果（由审核进度页按商品 ID 回填，是"真实过审率"的唯一依据） */
  auditStatus?: "passed" | "rejected" | "pending";
  auditReason?: string;
  auditedAt?: string;
}

export interface DoudianClueBlacklistEntry {
  clueId?: number;
  clueName: string;
  reason: string;
  addedAt: string;
}

export const DOUDIAN_TITLE_MAX_WEIGHT = 60;

/**
 * 抖店标题权重计算：ASCII 字符计 1，非 ASCII（中文/全角等）计 2，上限 60。
 */
export function calcDoudianTitleWeight(title: string): number {
  let weight = 0;
  for (const ch of String(title || "")) {
    weight += ch.charCodeAt(0) <= 127 ? 1 : 2;
  }
  return weight;
}

export function validateDoudianTitle(
  title: string,
  requiredWords: string[] = [],
): DoudianTitleValidation {
  const cleaned = String(title || "").trim();
  const weight = calcDoudianTitleWeight(cleaned);
  const lower = cleaned.toLowerCase();
  const missingWords = requiredWords
    .map((w) => String(w || "").trim())
    .filter((w) => w && !lower.includes(w.toLowerCase()));

  const errors: string[] = [];
  if (!cleaned) {
    errors.push("标题不能为空");
  }
  if (weight > DOUDIAN_TITLE_MAX_WEIGHT) {
    errors.push(`标题超长（当前 ${weight}/${DOUDIAN_TITLE_MAX_WEIGHT}）`);
  }
  if (missingWords.length > 0) {
    errors.push(`缺少商机词：${missingWords.join("、")}`);
  }

  return {
    ok: errors.length === 0,
    weight,
    maxWeight: DOUDIAN_TITLE_MAX_WEIGHT,
    missingWords,
    errors,
  };
}

/**
 * 清洗早期批次遗留在标题头部的跨类目/错配污染前缀（如「线条少女人物显卡支架修仙」「键盘人物显卡支架」），
 * 还原干净的商品原标题，避免因历史残留词（如鼠标垫标题含「显卡支架」）被抖店机审判定相关性低。
 */
const HISTORICAL_POLLUTION_PREFIX_RE =
  /^(?:线条少女动漫款|线条少女|线条|动漫人物显卡支架|人物显卡支架|显卡支架|修仙动漫周边|修仙周边|修仙|二次元键盘垫|二次元键盘|键盘)+/;

const HISTORICAL_POLLUTION_SUFFIX_RE =
  /(?:CVJ薇薇安带麦(?:专业|耳机)?|CVJ薇(?:人物显卡耳机|薇安键盘磁轴|薇安)?|人物显卡耳机|蓝牙耳机大黄蜂|大黄蜂蓝牙耳机|蓝牙耳机|蓝牙耳|FP磁轴|键盘磁轴|磁轴|键盘专用|桌键盘|显卡支架|带麦专业|带麦耳机|我不是垫神|不是垫神|垫神|炽鼠|承影|剑匠|雨伞|小玩意|墙纸|电箱)+$/i;

export function sanitizeHistoricalPollutedTitle(rawTitle: string): string {
  const raw = String(rawTitle || "").trim();
  if (!raw) return "";
  // 仅当商品主品类是鼠标垫/桌垫/地垫/马克杯/挂画/毛毯（非真显卡支架/真耳机/真键盘）时剥离头尾污染词
  if (/(鼠标垫|电脑垫|桌垫|键盘垫|地垫|门垫|脚垫|马克杯|水杯|咖啡杯|挂画|装饰画|毛毯|盖毯)/.test(raw)) {
    const cleaned = raw
      .replace(HISTORICAL_POLLUTION_PREFIX_RE, "")
      .replace(HISTORICAL_POLLUTION_SUFFIX_RE, "")
      .trim();
    if (cleaned.length >= 6) return cleaned;
  }
  return raw;
}

export function buildFallbackTitle(
  originalTitle: string,
  requiredWords: string[],
): string {
  const base = sanitizeHistoricalPollutedTitle(originalTitle);
  // 硬保护：绝不把外设硬件品牌/型号词追加进标题；其余已通过上游类目+规格门禁的商机词均允许追加到末尾
  const appendable = requiredWords
    .map((w) => String(w || "").trim())
    .filter((w) => w && !isHardwareBrandNoiseClue(w));
  if (!appendable.length) return base;
  requiredWords = appendable;

  const lowerBase = base.toLowerCase();
  let suffixWords = requiredWords
    .map((w) => String(w || "").trim())
    .filter((w) => w && !lowerBase.includes(w.toLowerCase()));

  // 优先保留原标题前半段核心关键词，把商机词追加在标题末尾
  let candidate = base;
  for (let pass = 0; pass < 2; pass++) {
    const suffix = suffixWords.join("");
    const suffixWeight = calcDoudianTitleWeight(suffix);
    if (suffixWeight >= DOUDIAN_TITLE_MAX_WEIGHT) {
      let acc = "";
      for (const ch of suffix) {
        if (calcDoudianTitleWeight(acc + ch) > DOUDIAN_TITLE_MAX_WEIGHT) break;
        acc += ch;
      }
      return acc;
    }
    const budget = DOUDIAN_TITLE_MAX_WEIGHT - suffixWeight;
    let kept = "";
    for (const ch of base) {
      if (calcDoudianTitleWeight(kept + ch) > budget) break;
      kept += ch;
    }
    candidate = `${kept}${suffix}`.trim();
    const check = validateDoudianTitle(candidate, requiredWords);
    if (check.ok || check.missingWords.length === 0) return candidate;
    suffixWords = Array.from(new Set([...suffixWords, ...check.missingWords]));
  }

  const must = Array.from(new Set(requiredWords.map((w) => w.trim()).filter(Boolean))).join("");
  const remBudget = Math.max(0, DOUDIAN_TITLE_MAX_WEIGHT - calcDoudianTitleWeight(must));
  let head = "";
  for (const ch of base) {
    if (calcDoudianTitleWeight(head + ch) > remBudget) break;
    head += ch;
  }
  return `${head}${must}`.trim();
}

// ============ 本地 JSON 防重台账 & 商机黑名单（按 profileId 分环境隔离，兼容老文件自动迁移） ============

function getUserDataDir(): string {
  return app?.getPath ? app.getPath("userData") : "/tmp";
}

function sanitizeProfileSuffix(profileId?: string): string {
  const raw = String(profileId || "").trim();
  if (!raw || raw === "default") return "";
  return raw.replace(/[^a-zA-Z0-9._-]/g, "_");
}

let cachedLegacyProfileId: string | null | undefined;
function getLegacyStateProfileId(): string | null {
  if (cachedLegacyProfileId !== undefined) return cachedLegacyProfileId;
  try {
    const legacyStateFile = path.join(getUserDataDir(), "doudian-associate-runner-state.json");
    if (!fs.existsSync(legacyStateFile)) {
      cachedLegacyProfileId = null;
      return null;
    }
    const parsed = JSON.parse(fs.readFileSync(legacyStateFile, "utf-8"));
    const pid = String(parsed?.config?.profileId || "").trim();
    cachedLegacyProfileId = pid || null;
    return cachedLegacyProfileId;
  } catch {
    cachedLegacyProfileId = null;
    return null;
  }
}

function resolveProfileFile(baseName: string, profileId?: string): string {
  const dir = getUserDataDir();
  const legacyFile = path.join(dir, `${baseName}.json`);
  const suffix = sanitizeProfileSuffix(profileId);
  if (!suffix) return legacyFile;

  const profileFile = path.join(dir, `${baseName}.${suffix}.json`);
  // 首次按 profileId 读取时：若新文件尚不存在、且该 profileId 正是旧版单实例跑过的环境，则自动迁移老数据
  if (!fs.existsSync(profileFile) && fs.existsSync(legacyFile)) {
    const legacyPid = getLegacyStateProfileId();
    if (legacyPid && sanitizeProfileSuffix(legacyPid) === suffix) {
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.copyFileSync(legacyFile, profileFile);
      } catch {
        return legacyFile;
      }
    }
  }
  return profileFile;
}

function getLedgerFilePath(profileId?: string): string {
  return resolveProfileFile("doudian-opportunity-ledger", profileId);
}

function getBlacklistFilePath(profileId?: string): string {
  return resolveProfileFile("doudian-clue-blacklist", profileId);
}

export function readDoudianLedger(profileId?: string): DoudianLedgerEntry[] {
  try {
    const file = getLedgerFilePath(profileId);
    if (!fs.existsSync(file)) return [];
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function appendDoudianLedger(entry: DoudianLedgerEntry, profileId?: string): void {
  try {
    const list = readDoudianLedger(profileId);
    list.unshift(entry);
    const trimmed = list.slice(0, 10000);
    const file = getLedgerFilePath(profileId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(trimmed, null, 2), "utf-8");
  } catch (err) {
    console.warn("[doudian-associate] 写入本地台账失败:", err);
  }
}

/**
 * 按「商品 ID + 商机 ID」回填审核结果（只更新 status=submitted 的台账条目）。
 * 同一个商品可能投过多个商机，所以优先用联合键匹配，只有在商机 ID 缺失时才退回商品 ID 匹配。
 * 返回实际命中的条数，便于上层判断数据可信度。
 */
export function updateDoudianLedgerAudit(
  records: Array<{
    productId: string;
    clueId?: number;
    auditStatus: "passed" | "rejected" | "pending";
    auditReason?: string;
    auditedAt?: string;
  }>,
  profileId?: string,
): number {
  if (!records.length) return 0;
  try {
    const list = readDoudianLedger(profileId);
    type Rec = { auditStatus: "passed" | "rejected" | "pending"; auditReason?: string; auditedAt?: string };
    const byKey = new Map<string, Rec>();
    const byProduct = new Map<string, Rec[]>();
    for (const r of records) {
      if (!r?.productId) continue;
      const rec: Rec = {
        auditStatus: r.auditStatus,
        auditReason: r.auditReason,
        auditedAt: r.auditedAt,
      };
      if (r.clueId) byKey.set(`${r.productId}#${r.clueId}`, rec);
      const pid = String(r.productId);
      byProduct.set(pid, [...(byProduct.get(pid) || []), rec]);
    }
    let hit = 0;
    for (const entry of list) {
      const pid = String(entry.productId);
      let rec: Rec | undefined;
      if (entry.clueId) {
        rec = byKey.get(`${pid}#${entry.clueId}`);
        // 商机 ID 对不上时，只有该商品仅有一条审核记录才允许退回单品匹配，避免张冠李戴
        if (!rec && (byProduct.get(pid) || []).length === 1) rec = byProduct.get(pid)![0];
      } else {
        const listForProduct = byProduct.get(pid) || [];
        rec = listForProduct.length === 1 ? listForProduct[0] : undefined;
      }
      if (!rec || entry.status !== "submitted") continue;
      entry.auditStatus = rec.auditStatus;
      entry.auditReason = rec.auditReason ? rec.auditReason.slice(0, 160) : undefined;
      entry.auditedAt = rec.auditedAt || new Date().toISOString();
      hit++;
    }
    if (hit > 0) {
      const file = getLedgerFilePath(profileId);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(list.slice(0, 10000), null, 2), "utf-8");
    }
    return hit;
  } catch (err) {
    console.warn("[doudian-associate] 回填审核结果失败:", err);
    return 0;
  }
}

export function removeDoudianClueBlacklist(names: string[], profileId?: string): number {
  const targets = new Set(
    names.map((n) => String(n || "").trim().toLowerCase()).filter(Boolean),
  );
  if (targets.size === 0) return 0;
  try {
    const existing = readDoudianClueBlacklist(profileId);
    const kept = existing.filter((e) => !targets.has(String(e.clueName || "").trim().toLowerCase()));
    const removed = existing.length - kept.length;
    if (removed > 0) {
      const file = getBlacklistFilePath(profileId);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(kept, null, 2), "utf-8");
    }
    return removed;
  } catch (err) {
    console.warn("[doudian-associate] 移除商机黑名单失败:", err);
    return 0;
  }
}

export function readDoudianClueBlacklist(profileId?: string): DoudianClueBlacklistEntry[] {
  try {
    const file = getBlacklistFilePath(profileId);
    if (!fs.existsSync(file)) return [];
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function addDoudianClueBlacklist(
  entries: DoudianClueBlacklistEntry[],
  profileId?: string,
): number {
  if (!entries.length) return 0;
  try {
    const existing = readDoudianClueBlacklist(profileId);
    const seen = new Set(existing.map((e) => `${e.clueId || ""}:${e.clueName.toLowerCase()}`));
    let added = 0;
    for (const item of entries) {
      const name = String(item.clueName || "").trim();
      if (!name) continue;
      const key = `${item.clueId || ""}:${name.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      existing.unshift({
        clueId: item.clueId,
        clueName: name,
        reason: String(item.reason || "审核驳回自动拉黑").slice(0, 120),
        addedAt: item.addedAt || new Date().toISOString(),
      });
      added++;
    }
    if (added > 0) {
      const file = getBlacklistFilePath(profileId);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(existing.slice(0, 2000), null, 2), "utf-8");
    }
    return added;
  } catch (err) {
    console.warn("[doudian-associate] 写入商机黑名单失败:", err);
    return 0;
  }
}

export function isClueBlacklisted(
  clue: { clueId?: number; name: string },
  blacklist: DoudianClueBlacklistEntry[],
): boolean {
  if (!blacklist.length) return false;
  const lower = String(clue.name || "").trim().toLowerCase();
  return blacklist.some(
    (b) =>
      (b.clueId && clue.clueId && Number(b.clueId) === Number(clue.clueId)) ||
      (b.clueName && lower === b.clueName.trim().toLowerCase()),
  );
}

// ============ 确定性规则引擎（零 AI 提词 + 安全通用词判定） ============

/** 常见纯场景/人群/风格通用安全词（不含带盖/礼盒/护腕等主图实物配件词，避免货描不符被判相关性低） */
export const SAFE_GENERIC_MODIFIERS = new Set([
  "家用", "入户", "玄关", "门垫", "地垫", "脚垫", "乔迁", "新居", "浴室", "卫生间", "厨房", "门口",
  "游戏", "电竞", "办公", "桌垫", "键盘垫", "简约", "创意", "个性", "卡通", "动漫", "国风", "古风", "新中式", "ins",
  "可爱", "潮流", "学生", "情侣", "情侣杯", "喝水杯", "水杯", "咖啡杯", "茶杯", "办公室", "送礼", "礼物", "生日", "生日礼物", "送朋友", "送女生", "送男生", "女生", "男生", "搞怪", "搞笑", "整蛊", "高颜值",
  "男士", "女士", "男女", "儿童", "通用", "新款", "网红", "爆款", "高清", "印花", "定制", "便携", "实用", "宿舍", "卧室", "客厅", "桌面",
]);

/** 常见通用核心品类词库，用于从标题中精准识别真实品类 */
export const COMMON_CATEGORY_NOUNS = [
  "硅藻泥地垫", "浴室防滑垫", "入户门垫", "玄关脚垫", "玄关地垫", "防滑地垫", "床边垫", "地垫", "门垫", "脚垫", "地毯",
  "鼠标垫", "键盘垫", "桌垫", "腕垫",
  "马克杯", "陶瓷杯", "咖啡杯", "保温杯", "玻璃杯", "水杯", "吸管杯", "随行杯",
  "挂毯", "挂布", "背景布", "毛毯", "盖毯", "法兰绒毯",
  "手机壳", "平板保护套", "耳机壳",
  "抱枕", "靠垫", "坐垫", "挂画", "装饰画", "墙贴", "贴纸", "冰箱贴", "钥匙扣", "挂件", "帆布包", "托特包", "T恤", "卫衣", "浴巾", "毛巾", "餐垫", "杯垫",
];

/** 含数字+计量单位/尺寸/型号的规格词（如 350ml / 500ml / 80x30 / 15Pro），若原标题不含则高概率货描不符 */
const SPEC_VALUE_REGEX = /\d+\s*(ml|l|cm|mm|m|g|kg|寸|斤|件|支|个|片|张|套|色|代|pro|max|plus|ultra|mini|k|w|v|mah|hz)/i;

/** 明显外设硬件型号/品牌噪点词（普通印花商品挂这类商机必被判相关性低） */
const HARDWARE_NOISE_CLUE_REGEX =
  /(灼岩|相位|赴极|游刃|剑匠|艾斯卡诺|白泽|雷蛇|罗技|赛睿|卓威|冰豹|樱桃|美商海盗船|seventimes|炽鼠|琦垫|游魂|北野星)/i;

export function isHardwareBrandNoiseClue(clueName: string): boolean {
  return HARDWARE_NOISE_CLUE_REGEX.test(String(clueName || ""));
}

/** 强单一颜色限定词：商机名含具体颜色而原标题未提该颜色时，主图大概率不符（如非红色鼠标垫挂「红色复古鼠标垫」），直接拦截 */
const COLOR_CONFLICT_GROUPS: Array<{ clueRe: RegExp; titleRe: RegExp }> = [
  { clueRe: /红色|酒红|大红|正红|暗红|朱红/, titleRe: /红|朱砂|酒红/ },
  { clueRe: /金色|金黄/, titleRe: /金|鎏金/ },
  { clueRe: /银色/, titleRe: /银/ },
  { clueRe: /粉色|粉红|嫩粉|樱花粉/, titleRe: /粉|桃|樱花/ },
  { clueRe: /蓝色|藏青|天蓝|浅蓝|深蓝|克莱因蓝/, titleRe: /蓝|藏青|青/ },
  { clueRe: /绿色|墨绿|军绿|浅绿|抹茶绿/, titleRe: /绿|翠|森林|竹/ },
  { clueRe: /黄色|土黄|鹅黄|明黄/, titleRe: /黄|金|向日葵/ },
  { clueRe: /紫色|香芋紫|浅紫|深紫/, titleRe: /紫|薰衣草/ },
  { clueRe: /黑色|纯黑|暗黑/, titleRe: /黑|暗黑|深色/ },
  { clueRe: /白色|纯白|奶白|米白/, titleRe: /白|奶白|米白/ },
  { clueRe: /灰色|高级灰|深灰|浅灰/, titleRe: /灰/ },
  { clueRe: /棕色|咖色|咖啡色|卡其|米色|杏色/, titleRe: /棕|咖|卡其|米色|杏|复古/ },
  { clueRe: /橘色|橙色/, titleRe: /橘|橙/ },
];

export function hasColorConflict(productTitle: string, clueName: string): boolean {
  const title = String(productTitle || "");
  const cname = String(clueName || "");
  if (!cname) return false;
  for (const g of COLOR_CONFLICT_GROUPS) {
    if (g.clueRe.test(cname) && !g.titleRe.test(title)) {
      return true;
    }
  }
  return false;
}

/**
 * 尺寸/形态互斥检测：防止「加长/超大号/大号」鼠标垫被挂到「小尺寸/小号/迷你」商机，或反向错配。
 */
export function hasSizeConflict(productTitle: string, clueName: string): boolean {
  const title = sanitizeHistoricalPollutedTitle(productTitle);
  const cname = String(clueName || "");
  // 1) 加长/大号 vs 小号/小尺寸/方形 尺寸形态互斥
  if (/(加长|超大号|超大|大号|加大|大尺寸)/.test(title) && /(小号|小尺寸|迷你|mini|方形)/i.test(cname) && !/(小号|小尺寸|迷你|mini|方形)/i.test(title)) {
    return true;
  }
  if (/(小号|小尺寸|迷你|mini|方形|圆形|护腕|腕垫)/i.test(title) && /(加长|超大号|超大|大号|加大|大尺寸|键盘垫|桌垫|电竞|fps|比赛)/i.test(cname) && !/(加长|超大号|超大|大号|加大|大尺寸)/.test(title)) {
    return true;
  }
  // 2) 非电竞题材（如程序员速查表、古典油画、田园风景、花卉玫瑰等办公/文艺垫）禁止硬挂 FPS/电竞比赛商机
  if (/(fps|电竞|比赛)/i.test(cname) && !/(电竞|游戏|fps|二次元|动漫|漫画|机甲|赛博|暗黑|巨龙)/i.test(title)) {
    return true;
  }
  return false;
}

/**
 * 纯通用、不含任何具体图案/IP/人物/性别/画风的「零视觉冲突安全词」：
 * 只有这些词允许在原标题不含时追加到标题末尾；
 * 任何不在本表中的词（如「万兽之王」「美少女」「儿童」「防摔」「树莓」「莫兰迪」「小尺寸」等）都视为具体主体/属性词，
 * 原标题本身没有就绝不能硬塞，直接淘汰该商机。
 */
export const PURE_GENERIC_SAFE_WORDS = new Set([
  "家用", "入户", "玄关", "门垫", "地垫", "脚垫", "床边垫", "浴室", "卫生间", "厨房", "门口",
  "办公", "办公用", "办公室", "桌垫", "桌面垫", "键盘垫", "鼠标垫", "电脑", "台式", "台式电脑", "桌面", "桌搭",
  "高级", "专用", "柔软", "顺滑", "精细", "包边", "橡胶", "天然橡胶",
  "加长", "加长款", "大号", "超大号", "超大", "加大", "加大号", "大尺寸", "加宽", "加厚", "防滑", "吸水", "速干", "耐磨", "防水", "锁边",
  "女生", "男生", "男女", "学生", "上班族", "打工人", "情侣", "情侣杯",
  "创意", "个性", "简约", "实用", "高颜值", "ins", "潮流", "网红", "爆款",
  "礼物", "送礼", "生日", "生日礼物", "送朋友", "送女生", "送男生", "送闺蜜", "送同事", "早餐",
  "通用", "通用款", "新款", "高清", "印花", "定制", "宿舍", "卧室", "客厅",
  "杯子", "水杯", "咖啡杯", "喝水杯", "茶杯", "马克杯", "陶瓷杯",
  "挂毯", "挂布", "背景布", "毛毯", "盖毯", "法兰绒毯", "地毯", "抱枕", "杯垫", "餐垫",
]);

const PURE_GENERIC_SAFE_LIST_DESC = Array.from(PURE_GENERIC_SAFE_WORDS).sort((a, b) => b.length - a.length);

/** 同题材近义词组：只要原标题含组内任一词，组内其他近义词也视作题材一致（不串到无关题材商品） */
const THEME_SYNONYM_GROUPS: string[][] = [
  ["二次元", "动漫", "漫画", "漫迷", "电竞", "游戏"],
  ["国风", "国潮", "新中式", "古风", "中式"],
  ["水墨", "山水", "国画"],
  ["电竞", "游戏", "网游", "fps", "比赛"],
  ["搞怪", "搞笑", "整蛊", "沙雕", "表情包"],
  ["治愈", "治愈系", "温暖"],
];

/**
 * 判断单个商机词（含平台返回的整句复合词，如「加厚二次元鼠标垫」「FPS电竞鼠标垫」「生日礼物送女生」）
 * 是否 100% 由「原标题已有词（含同题材近义词）+ 通用零冲突安全词」构成。
 * 只要剥离安全词与原标题片段后仍有剩余未匹配主体词（如「万兽之王」「美少女」「防摔儿童」「小尺寸」），就返回 false。
 */
export function isWordSafeForTitle(productTitle: string, word: string): boolean {
  const w = String(word || "").trim();
  if (!w) return true;
  const lowerTitle = String(productTitle || "").toLowerCase();
  const lowerW = w.toLowerCase();
  if (lowerTitle.includes(lowerW)) return true;
  if (PURE_GENERIC_SAFE_WORDS.has(w) || PURE_GENERIC_SAFE_WORDS.has(lowerW)) return true;

  // 根据原标题实际命中的题材，动态扩展允许的同题材近义词
  let expandedTitle = lowerTitle;
  for (const grp of THEME_SYNONYM_GROUPS) {
    if (grp.some((t) => lowerTitle.includes(t))) {
      expandedTitle += " " + grp.join(" ");
    }
  }

  // 复合词拆解校验：先剥离通用安全词，再贪心剥离原标题（含同题材近义词）中真实出现的 >=2 字片段
  let rem = lowerW.replace(/[\s\-_/|·,，、。!！?？【】\[\]()（）]+/g, "");
  for (const safe of PURE_GENERIC_SAFE_LIST_DESC) {
    const ls = safe.toLowerCase();
    if (rem.includes(ls)) {
      rem = rem.split(ls).join(" ");
    }
  }
  const pieces = rem.split(/\s+/).filter(Boolean);
  for (const piece of pieces) {
    let cur = piece;
    while (cur.length >= 2) {
      let matched = false;
      for (let len = cur.length; len >= 2; len--) {
        const sub = cur.slice(0, len);
        if (expandedTitle.includes(sub)) {
          cur = cur.slice(len);
          matched = true;
          break;
        }
      }
      if (!matched) return false;
    }
    if (cur.length > 0) return false;
  }
  return true;
}

/**
 * 判断商机是否要求了「原标题根本没有的具体主题/人物/IP/人群词」：
 * 只要商机必填词里存在任意一个无法由「原标题已有词 + 纯通用安全词」完整覆盖的词，就判定视觉主体不符。
 */
/** 从抖店 categoryPath（如「服饰内衣>女装>连衣裙」「电脑办公>鼠标垫」）动态提取真实叶子类目词（全品类通用） */
export function getLeafCategoryName(categoryPath?: string | string[]): string {
  const parts = Array.isArray(categoryPath)
    ? categoryPath.map((s) => String(s || "").trim()).filter(Boolean)
    : String(categoryPath || "").split(">").map((s) => s.trim()).filter(Boolean);
  const leaf = parts[parts.length - 1] || "";
  if (!leaf) return "";
  const clean = leaf
    .split(/[\/、]/)
    .map((s) => s.trim())
    .find((w) => w.length >= 2 && !w.startsWith("其他"));
  return clean || leaf;
}

/**
 * 全品类通用类目兼容硬门禁（完全基于抖店原生类目 ID 与叶子类目路径，零品类硬编码）：
 * 只要商品与商机均带类目信息，叶子类目 ID 或叶子类目名必须一致/互相包含，天然杜绝跨类目错配。
 */
export function isCategoryCompatible(
  product: { categoryPath?: string; categoryId?: number },
  clue: { categoryPath?: string[]; thirdCid?: number },
): boolean {
  if (product.categoryId && clue.thirdCid) {
    if (Number(product.categoryId) === Number(clue.thirdCid)) return true;
  }
  const prodLeaf = getLeafCategoryName(product.categoryPath).toLowerCase();
  const clueLeaf = getLeafCategoryName(clue.categoryPath).toLowerCase();
  if (prodLeaf && clueLeaf) {
    if (prodLeaf === clueLeaf || prodLeaf.includes(clueLeaf) || clueLeaf.includes(prodLeaf)) {
      return true;
    }
    return false;
  }
  return true;
}

/** 全行业通用纯尺寸/基础属性/泛形容词（不含任何具体卖点、图案、风格、材质工艺或细分人群） */
const GENERIC_FILLER_TOKENS_DESC = [
  ...COMMON_CATEGORY_NOUNS,
  "超大号", "大尺寸", "小尺寸", "加大号", "加长款", "通用款", "升级款", "热卖款", "爆款", "网红款",
  "台式电脑", "办公用", "天然橡胶", "均码", "大码", "小码", "宽松", "修身",
  "超大", "加长", "大号", "中号", "加大", "小号", "迷你", "mini", "加宽", "加厚", "加绒", "锁边", "包边",
  "防水", "防滑", "耐磨", "耐用", "吸水", "速干", "透气", "便携", "家用", "商用", "办公", "电脑", "台式", "桌面", "桌搭",
  "通用", "新款", "热卖", "创意", "个性", "简约", "百搭", "实用", "高清", "印花", "定制", "高颜值", "品质", "优选",
  "柔软", "顺滑", "精细", "橡胶", "网红", "长条", "方形", "圆形", "入户", "玄关", "男女通用",
].sort((a, b) => b.length - a.length);

/** 提取商机名剥离叶子类目词与纯尺寸/基础泛修饰词后的真实卖点核心（全品类通用） */
export function extractClueDistinctiveCore(clueName: string, leafCategoryName?: string): string {
  let rem = String(clueName || "").toLowerCase().replace(/[\s\-_/|·,，、。!！?？【】\[\]()（）]+/g, "");
  const leaf = String(leafCategoryName || "").toLowerCase().trim();
  if (leaf.length >= 2 && rem.includes(leaf)) {
    rem = rem.split(leaf).join("");
  }
  for (const tok of GENERIC_FILLER_TOKENS_DESC) {
    const lt = tok.toLowerCase();
    if (rem.includes(lt)) {
      rem = rem.split(lt).join("");
    }
  }
  return rem.trim();
}

/**
 * 拦截「过于通用的纯品类/纯尺寸/纯基础属性」商机（全行业通用，如「超大号鼠标垫」「新款连衣裙」「创意马克杯」）：
 * 剥离商品叶子类目词和通用泛修饰词后不足 2 字，说明没有具体卖点/款式/风格/场景，直接过滤。
 */
export function isOverlyGenericClue(clueName: string, leafCategoryName?: string): boolean {
  return extractClueDistinctiveCore(clueName, leafCategoryName).length < 2;
}

/** 动态计算商机卖点核心与商品原标题（含同题材近义词）的重叠度，精准主题商机大幅加权 */
export function calcThemeOverlapScore(productTitle: string, clueName: string): number {
  const core = extractClueDistinctiveCore(clueName);
  if (core.length < 2) return 0;
  let expandedTitle = String(productTitle || "").toLowerCase();
  for (const grp of THEME_SYNONYM_GROUPS) {
    if (grp.some((t) => expandedTitle.includes(t))) {
      expandedTitle += " " + grp.join(" ");
    }
  }
  if (expandedTitle.includes(core)) return 180;
  let matchedChars = 0;
  let i = 0;
  while (i < core.length) {
    let hit = 0;
    for (let len = Math.min(4, core.length - i); len >= 2; len--) {
      if (expandedTitle.includes(core.slice(i, i + len))) {
        hit = len;
        break;
      }
    }
    if (hit > 0) {
      matchedChars += hit;
      i += hit;
    } else {
      i += 1;
    }
  }
  return matchedChars >= 2 ? 90 + matchedChars * 20 : 0;
}

export function hasUnmatchedSubjectWord(productTitle: string, requiredWords: string[]): boolean {
  for (const raw of requiredWords || []) {
    if (!isWordSafeForTitle(productTitle, raw)) {
      return true;
    }
  }
  return false;
}

/**
 * 跨品类硬拦截：防止鼠标垫被挂到「电竞键盘 / 显卡支架 / 键帽 / 手机壳」等完全不同的物理类目商机。
 */
export function isCrossCategoryClue(
  product: { productTitle: string; categoryPath: string; categoryId?: number },
  clue: { name: string; categoryPath?: string[]; thirdCid?: number },
): boolean {
  const prodText = `${product.productTitle || ""} ${product.categoryPath || ""}`;
  const clueName = String(clue.name || "");
  const clueCat = Array.isArray(clue.categoryPath) ? clue.categoryPath.join(">") : "";
  const isMousepad = /鼠标垫|键盘垫|桌垫/.test(prodText);
  if (isMousepad) {
    if (/(显卡支架|键帽|磁轴|机械键盘|手机壳|马克杯|保温杯|地垫|门垫)/.test(clueName)) return true;
    if (/键盘/.test(clueName) && !/键盘垫|鼠标垫|桌垫/.test(clueName)) return true;
    if (clueCat && !/鼠标垫|垫|电脑|外设|办公/.test(clueCat)) return true;
  }
  const isMat = /(地垫|门垫|脚垫|防滑垫)/.test(prodText) && !isMousepad;
  if (isMat) {
    if (/(鼠标垫|键盘|马克杯|水杯|手机壳|支架)/.test(clueName)) return true;
  }
  const isMug = /(马克杯|陶瓷杯|咖啡杯|水杯)/.test(prodText);
  if (isMug) {
    if (/(鼠标垫|地垫|门垫|键盘|手机壳|支架)/.test(clueName)) return true;
  }
  return false;
}

/** POD 具体印花主题词库（按具体度从高到低排列：IP/具象图案 > 画风/题材） */
export const POD_PRINT_THEMES = [
  "猫和老鼠", "汤姆杰瑞", "进击的巨人", "海贼王", "灌篮高手", "咒术回战", "五条悟", "死亡笔记", "库洛米",
  "火影忍者", "鬼灭之刃", "七龙珠", "蜡笔小新", "哆啦A梦", "宝可梦", "皮卡丘", "柯南", "初音未来", "原神",
  "三丽鸥", "美乐蒂", "玉桂狗", "帕恰狗", "史努比", "蜘蛛侠", "蝙蝠侠", "宫崎骏", "龙猫", "千与千寻",
  "间谍过家家", "排球少年", "电锯人", "吉伊卡哇", "线条小狗", "卡皮巴拉", "水豚", "黄油小熊", "海绵宝宝",
  "使命召唤", "赛博朋克", "暗黑巨龙", "中国龙", "巨龙", "醒狮", "青花瓷", "敦煌", "浮世绘", "富士山",
  "梵高", "莫奈", "水墨", "山水", "国潮", "国风", "新中式", "古风", "书法", "锦鲤", "招财", "禅意",
  "樱花", "星空", "宇宙", "行星", "宇航员", "机甲", "特种兵", "迷彩", "像素", "蒸汽波", "涂鸦",
  "波西米亚", "曼陀罗", "复古", "油画", "法式", "日系", "日式", "北欧", "极简", "抽象",
  "表情包", "搞怪", "打工人", "摸鱼", "暴富", "猫咪", "柴犬", "柯基", "熊猫", "恐龙", "兔子", "蝴蝶",
  "程序员", "速查表", "二次元少女", "动漫少女", "二次元", "动漫",
];

export function hasSpecConflict(productTitle: string, requiredWords: string[]): boolean {
  const lowerTitle = String(productTitle || "").toLowerCase();
  for (const w of requiredWords) {
    const clean = String(w || "").trim();
    if (!clean) continue;
    if (lowerTitle.includes(clean.toLowerCase())) continue;
    if (SPEC_VALUE_REGEX.test(clean)) return true;
  }
  return false;
}

/**
 * 确定性提取商品核心商机搜索词（POD 印花主题优先，避免只搜大众词）
 */
export function extractDeterministicKeywords(product: {
  productTitle: string;
  categoryPath: string;
  suggestSeoTitleWords?: string[];
}): string[] {
  const title = sanitizeHistoricalPollutedTitle(product.productTitle);
  const out: string[] = [];
  const push = (w: string) => {
    const c = w.trim();
    if (c.length >= 2 && c.length <= 12 && !out.includes(c)) out.push(c);
  };

  // 1. 识别核心品类词（先查叶子类目，再查常见品类词表，全品类通用）
  const leafCat = getLeafCategoryName(product.categoryPath);
  const matchedNouns: string[] = [];
  for (const noun of COMMON_CATEGORY_NOUNS) {
    if (title.includes(noun)) matchedNouns.push(noun);
  }
  let coreNoun = matchedNouns.find((n) => n.length <= 4) || matchedNouns[0] || "";
  if (!coreNoun && leafCat && leafCat.length >= 2 && leafCat.length <= 6) {
    coreNoun = leafCat;
  }

  // 2. 从标题中剥离叶子类目词、常见品类词与泛修饰词，切出真实核心卖点片段（支持任意品类连续中文标题）
  let stripped = title
    .replace(/(高清满印|高清印花|高清|满印|印花|方形|圆形|长条|加长款|加长|超大号|加大|大号|中号|小号|加厚|锁边|防滑|耐磨|防水|速干|易清洗|可机洗|免洗|电脑垫|键盘垫|桌搭|办公|工位|送漫迷礼物|送漫迷|送朋友|送男生|送女生|送礼|礼物|生日礼物|定制|通用款|通用|新款|网红|爆款|周边|插画|图案|款式|咖啡杯|喝水杯|陶瓷杯|水杯|茶杯|情侣杯|硅藻泥|入户|玄关|浴室|卫生间|厨房|门口)/g, " ")
    .replace(new RegExp(COMMON_CATEGORY_NOUNS.join("|"), "g"), " ");
  if (coreNoun) {
    stripped = stripped.split(coreNoun).join(" ");
  }
  stripped = stripped.replace(/[\s\-_/|·,，、。!！?？【】\[\]()（）]+/g, " ").trim();

  // 3. 优先提取标题命中的真实具体题材词 + 品类词（高命中、绝不乱截断）
  const matchedThemes: string[] = [];
  for (const theme of POD_PRINT_THEMES) {
    if (title.includes(theme) && !matchedThemes.some((t) => t.includes(theme))) {
      matchedThemes.push(theme);
    }
    if (matchedThemes.length >= 2) break;
  }
  for (const theme of matchedThemes) {
    if (out.length >= 2) break;
    if (coreNoun && !theme.includes(coreNoun)) push(`${theme}${coreNoun}`);
    else push(theme);
  }

  // 4. 提取标题里真实出现的成熟场景/风格/人群词 + 品类词（抖店商机库命中率最高）
  const SCENE_STYLE_WORDS = [
    "二次元", "动漫", "卡通", "可爱", "治愈系", "治愈", "电竞", "游戏",
    "国潮", "国风", "新中式", "水墨", "复古", "油画", "文艺", "ins风", "简约", "极简",
    "搞笑", "搞怪", "创意", "高颜值", "个性", "小众", "暗黑", "赛博",
    "女生", "男生", "情侣", "生日礼物", "伴手礼", "送女生", "送男生", "送朋友", "礼物",
    "程序员", "快捷键", "办公", "桌搭", "大容量", "加长", "超大号", "大号", "加厚",
    "入户", "玄关", "浴室", "防滑", "吸水",
  ];
  if (coreNoun) {
    for (const sw of SCENE_STYLE_WORDS) {
      if (out.length >= 3) break;
      if (title.includes(sw) && !coreNoun.includes(sw) && !sw.includes(coreNoun)) {
        push(`${sw}${coreNoun}`);
      }
    }
  }

  // 5. 兜底使用平台热搜词（必须带品类词，避免搜「大容量」「芝麻街」这类裸词导致类目跑偏或品牌全滤）
  if (out.length < 3 && Array.isArray(product.suggestSeoTitleWords)) {
    for (const sw of product.suggestSeoTitleWords) {
      if (out.length >= 3) break;
      const clean = String(sw || "").trim();
      if (clean.length < 2 || clean.length > 8) continue;
      if (clean.toLowerCase() === coreNoun.toLowerCase()) continue;
      // 跳过无品类词且标题本身并不包含的无关 IP/噪点词（如「芝麻街」）
      if (!title.includes(clean) && (!coreNoun || !clean.includes(coreNoun))) continue;
      const candidate = coreNoun && !clean.includes(coreNoun) ? `${clean}${coreNoun}` : clean;
      if (!isOverlyGenericClue(candidate, coreNoun)) {
        push(candidate);
      }
    }
  }

  // 6. 仅当以上都不足 2 个词时，才取长度合适的完整卖点词段（禁止硬截断生造「治愈系水马克杯」类废词）
  if (out.length < 2) {
    const cleanSegs = stripped
      .split(/\s+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 2 && s.length <= 4);
    for (const seg of cleanSegs) {
      if (out.length >= 2) break;
      if (coreNoun && !seg.includes(coreNoun)) push(`${seg}${coreNoun}`);
      else push(seg);
    }
  }

  return out.slice(0, 3);
}

/**
 * 解析中文数量/区间字符串（如 "1万-5万"、"5000-1万"、"100万+"、"3.2w"、"8500"）为可比较的数值（区间取中值）。
 */
export function parseChineseRangeValue(raw: string | number | undefined | null): number {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : 0;
  const text = String(raw || "").replace(/,/g, "").trim();
  if (!text) return 0;
  const matches = Array.from(text.matchAll(/(\d+(?:\.\d+)?)\s*(亿|万|千|w|W|k|K)?/g));
  if (matches.length === 0) return 0;
  const toNum = (m: RegExpMatchArray): number => {
    const base = parseFloat(m[1]);
    if (!Number.isFinite(base)) return 0;
    const unit = (m[2] || "").toLowerCase();
    if (unit === "亿") return base * 100_000_000;
    if (unit === "万" || unit === "w") return base * 10_000;
    if (unit === "千" || unit === "k") return base * 1_000;
    return base;
  };
  if (matches.length >= 2) {
    return (toNum(matches[0]) + toNum(matches[1])) / 2;
  }
  return toNum(matches[0]);
}

/**
 * 解析成交增速（如 "+120%"、"80%-150%"、">500%"、"-15%"、"飙升" 或小数比例 1.25）为百分比数值（如 120 表示 120%）。
 */
export function parseGrowthRatePercent(raw: string | number | undefined | null): number {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return 0;
    // 抖店部分接口返回小数比例（如 1.25 表示 +125%，0.35 表示 +35%），仅当非整数且绝对值 <= 10 时按比例换算
    if (raw !== 0 && !Number.isInteger(raw) && Math.abs(raw) <= 10) {
      return Math.round(raw * 1000) / 10;
    }
    return raw;
  }
  const text = String(raw || "").replace(/,/g, "").trim();
  if (!text) return 0;
  if (/飙升|暴涨|高增/.test(text) && !/\d/.test(text)) return 200;
  const matches = Array.from(text.matchAll(/([+-]?\d+(?:\.\d+)?)\s*(%|倍)?/g));
  if (matches.length === 0) return 0;
  const toPct = (m: RegExpMatchArray): number => {
    const base = parseFloat(m[1]);
    if (!Number.isFinite(base)) return 0;
    if (m[2] === "倍") return base * 100;
    return base;
  };
  if (matches.length >= 2) {
    return (toPct(matches[0]) + toPct(matches[1])) / 2;
  }
  return toPct(matches[0]);
}

/**
 * 商机流量与增长指标综合加分（搜索次数 + 成交增速）：
 * - 在类目兼容、无硬冲突的前提下，优先选中「高搜索次数 + 高成交增速」的优质商机
 * - 最高加分约 +105（搜索次数最高 +45、成交增速最高 +45、双高协同 +15）
 */
export function calcOpportunityMetricsScore(clue: {
  searchCount?: number;
  searchHeatRange?: string;
  gmvGrowthRate?: number;
  gmvGrowthRange?: string;
  payAmountRange?: string;
}): number {
  const searchVal = Math.max(
    typeof clue.searchCount === "number" && Number.isFinite(clue.searchCount) ? clue.searchCount : 0,
    parseChineseRangeValue(clue.searchHeatRange),
  );
  const growthPct =
    typeof clue.gmvGrowthRate === "number" && Number.isFinite(clue.gmvGrowthRate) && clue.gmvGrowthRate !== 0
      ? parseGrowthRatePercent(clue.gmvGrowthRate)
      : parseGrowthRatePercent(clue.gmvGrowthRange);

  let score = 0;
  if (searchVal >= 100_000) score += 45;
  else if (searchVal >= 50_000) score += 38;
  else if (searchVal >= 10_000) score += 30;
  else if (searchVal >= 5_000) score += 22;
  else if (searchVal >= 1_000) score += 14;
  else if (searchVal >= 300) score += 7;

  if (growthPct >= 200) score += 45;
  else if (growthPct >= 100) score += 36;
  else if (growthPct >= 50) score += 26;
  else if (growthPct >= 20) score += 16;
  else if (growthPct > 0) score += 8;
  else if (growthPct < 0) score -= 10;

  // 双高协同加分：搜索量和成交增速都高，直接拉到最前排
  if (searchVal >= 5_000 && growthPct >= 50) {
    score += 15;
  }

  // 兜底：若接口未返回搜索/增速，但有成交额区间，则给少量参考分
  if (score === 0 && clue.payAmountRange) {
    const payVal = parseChineseRangeValue(clue.payAmountRange);
    if (payVal >= 10_000) score += 8;
    else if (payVal >= 1_000) score += 4;
  }

  return score;
}

export function formatOpportunityMetricsSummary(clue: {
  searchCount?: number;
  searchHeatRange?: string;
  gmvGrowthRate?: number;
  gmvGrowthRange?: string;
}): string {
  const parts: string[] = [];
  const searchText = String(clue.searchHeatRange || "").trim() || (clue.searchCount ? String(clue.searchCount) : "");
  const growthText =
    String(clue.gmvGrowthRange || "").trim() ||
    (typeof clue.gmvGrowthRate === "number" && clue.gmvGrowthRate !== 0
      ? `${clue.gmvGrowthRate > 0 ? "+" : ""}${parseGrowthRatePercent(clue.gmvGrowthRate)}%`
      : "");
  if (searchText) parts.push(`搜索:${searchText}`);
  if (growthText) parts.push(`增速:${growthText}`);
  return parts.join(" ");
}

/**
 * 判断某个候选商机是否属于「确定性高过审率」安全候选（无需调 AI）：
 * - Tier 1：原标题已完整包含全部 requiredWords（零改标，过审率最高）
 * - Tier 2：仅缺 1 个词，且该词在安全通用词表或商品官方热搜词中，且直接插入后权重 ≤ 60
 */
function evaluateDeterministicPick(
  product: DoudianStoreProduct,
  clue: DoudianCandidateClue,
  ledgerSet: Set<string>,
): {
  tier: 1 | 2 | 0;
  score: number;
  candidate?: DoudianAssociateCandidate;
} {
  if (clue.isBrandClue) return { tier: 0, score: -100 };
  if (isOverlyGenericClue(clue.name)) return { tier: 0, score: -100 };
  if (isHardwareBrandNoiseClue(clue.name)) return { tier: 0, score: -100 };
  if (isCrossCategoryClue(product, clue)) return { tier: 0, score: -100 };
  if (hasColorConflict(product.productTitle, clue.name)) return { tier: 0, score: -100 };
  if (hasSizeConflict(product.productTitle, clue.name)) return { tier: 0, score: -100 };
  if (hasSpecConflict(product.productTitle, [clue.name, ...clue.requiredWords])) {
    return { tier: 0, score: -80 };
  }
  if (hasUnmatchedSubjectWord(product.productTitle, clue.requiredWords)) {
    return { tier: 0, score: -100 };
  }

  const orig = sanitizeHistoricalPollutedTitle(product.productTitle);
  const origLower = orig.toLowerCase();
  const missing = clue.requiredWords.filter(
    (w) => w && !origLower.includes(w.toLowerCase()),
  );

  const prodCatParts = product.categoryPath.split(">").map((s) => s.trim()).filter(Boolean);
  const prodLeaf = prodCatParts[prodCatParts.length - 1] || "";
  const prodFirst = prodCatParts[0] || "";
  const exactLeafMatch =
    (product.categoryId && clue.thirdCid === product.categoryId) ||
    (prodLeaf && clue.categoryPath.includes(prodLeaf));
  const sameTopCat = prodFirst && clue.categoryPath[0] === prodFirst;
  // 动态印花主题/风格重合度加权：精准主题商机（如油画/复古/国风山水/二次元/女生）永远排在前面
  const themeScore = calcThemeOverlapScore(orig, clue.name);

  const metricsScore = calcOpportunityMetricsScore(clue);
  const metricsTag = formatOpportunityMetricsSummary(clue);
  const baseScore =
    (exactLeafMatch ? 100 : sameTopCat ? 40 : -60) +
    themeScore +
    metricsScore +
    clue.profitNames.length * 15 +
    (ledgerSet.has(`${product.productId}:${clue.clueId}`) ? -200 : 0);

  // Tier 1: 零缺失，原标题直接合规
  if (missing.length === 0) {
    const validation = validateDoudianTitle(orig, clue.requiredWords);
    if (validation.ok) {
      return {
        tier: 1,
        score: baseScore + 200,
        candidate: {
          clueId: clue.clueId,
          clueName: clue.name,
          isBrandClue: false,
          brandLabel: "",
          categoryPath: clue.categoryPath.join(">"),
          searchHeatRange: clue.searchHeatRange,
          searchCount: clue.searchCount,
          gmvGrowthRange: clue.gmvGrowthRange,
          gmvGrowthRate: clue.gmvGrowthRate,
          profitNames: clue.profitNames,
          requiredWords: clue.requiredWords,
          missingBeforeWords: [],
          newTitle: orig,
          usedHotWords: [],
          reason: (exactLeafMatch ? "规则优选：叶子类目一致且原标题全含必填词（极高过审率）" : "规则优选：原标题已全含必填词，零改标高过审率") + (metricsTag ? ` [${metricsTag}]` : ""),
          validation,
          alreadyAssociated: ledgerSet.has(`${product.productId}:${clue.clueId}`),
          decisionSource: "rule",
        },
      };
    }
  }

  // Tier 2: 仅缺 1~3 个「可由原标题已有词 + 通用安全词完整覆盖」的词（绝不追加任何主体/IP/人物/尺寸冲突词），追加在原标题末尾且 ≤60 权重
  if (missing.length >= 1 && missing.length <= 3 && exactLeafMatch) {
    const seoSet = new Set((product.suggestSeoTitleWords || []).map((w) => w.toLowerCase()));
    const allSafe = missing.every(
      (w) =>
        isWordSafeForTitle(orig, w) &&
        !hasSpecConflict(orig, [w]) &&
        !hasColorConflict(orig, w) &&
        !hasSizeConflict(orig, w),
    );
    if (allSafe) {
      const directTitle = `${orig}${missing.join("")}`;
      let candidateTitle = directTitle;
      let validation = validateDoudianTitle(candidateTitle, clue.requiredWords);
      if (!validation.ok) {
        candidateTitle = buildFallbackTitle(orig, clue.requiredWords);
        validation = validateDoudianTitle(candidateTitle, clue.requiredWords);
      }
      if (validation.ok) {
        return {
          tier: 2,
          score: baseScore + (missing.length === 1 ? 120 : missing.length === 2 ? 80 : 40),
          candidate: {
            clueId: clue.clueId,
            clueName: clue.name,
            isBrandClue: false,
            brandLabel: "",
            categoryPath: clue.categoryPath.join(">"),
            searchHeatRange: clue.searchHeatRange,
            searchCount: clue.searchCount,
            gmvGrowthRange: clue.gmvGrowthRange,
            gmvGrowthRate: clue.gmvGrowthRate,
            profitNames: clue.profitNames,
            requiredWords: clue.requiredWords,
            missingBeforeWords: missing,
            newTitle: candidateTitle,
            usedHotWords: missing.filter((w) => seoSet.has(w.toLowerCase())),
            reason: `规则优选：原标题前置，末尾补充「${missing.join("、")}」${metricsTag ? ` [${metricsTag}]` : ""}`,
            validation,
            alreadyAssociated: ledgerSet.has(`${product.productId}:${clue.clueId}`),
            decisionSource: "rule",
          },
        };
      }
    }
  }

  return { tier: 0, score: baseScore };
}

// ============ 客户端本地 AI 调用（仅关键时刻介入） ============

function resolveClientAiConfig(): {
  apiKey: string;
  baseUrl: string;
  model: string;
} | null {
  const active = getActiveAgentConfig();
  const fallbackGlobal = (global as any).__agentConfig || {};
  const apiKey = String(active?.apiKey || fallbackGlobal?.apiKey || "").trim();
  const baseUrl = String(active?.baseUrl || fallbackGlobal?.baseUrl || "").trim();
  const model = String(active?.model || fallbackGlobal?.model || "").trim();
  if (!apiKey || !baseUrl || !model) {
    return null;
  }
  return { apiKey, baseUrl, model };
}

function buildChatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (/\/chat\/completions$/i.test(trimmed)) return trimmed;
  return `${trimmed}/chat/completions`;
}

function parseJsonFromAiText(raw: string): any {
  const text = String(raw || "").trim();
  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenceMatch ? fenceMatch[1].trim() : text;
  try {
    return JSON.parse(candidate);
  } catch {
    const firstBrace = candidate.indexOf("{");
    const lastBrace = candidate.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
    }
    throw new Error("AI 返回内容不是有效 JSON");
  }
}

export async function callClientAiJson(
  systemPrompt: string,
  userPrompt: string,
  timeoutMs = 18_000,
): Promise<{ ok: boolean; data?: any; error?: string; model?: string }> {
  const cfg = resolveClientAiConfig();
  if (!cfg) {
    return {
      ok: false,
      error: "客户端 AI 未配置（请在客户端 AI 设置中绑定模型）",
    };
  }

  const url = buildChatCompletionsUrl(cfg.baseUrl);
  const isMimo = /xiaomimimo\.com/i.test(cfg.baseUrl) || /mimo/i.test(cfg.model);

  const sendOnce = async (disableThinking: boolean) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const body: Record<string, any> = {
        model: cfg.model,
        temperature: 0.25,
        max_tokens: 1200,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      };
      if (disableThinking) {
        body.thinking = { type: "disabled" };
      }
      const resp = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${cfg.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await resp.text();
      return { ok: resp.ok, status: resp.status, text };
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    let res = await sendOnce(isMimo);
    if (!res.ok && isMimo && (res.status === 400 || res.status === 422)) {
      res = await sendOnce(false);
    }
    if (!res.ok) {
      return {
        ok: false,
        error: `AI 请求失败 HTTP ${res.status}: ${res.text.slice(0, 200)}`,
        model: cfg.model,
      };
    }
    const json = JSON.parse(res.text);
    const content = String(json?.choices?.[0]?.message?.content || "").trim();
    if (!content) {
      return { ok: false, error: "AI 返回空内容", model: cfg.model };
    }
    return { ok: true, data: parseJsonFromAiText(content), model: cfg.model };
  } catch (err: any) {
    return {
      ok: false,
      error: err?.name === "AbortError" ? `AI 请求超时（>${Math.round(timeoutMs / 1000)}s）` : String(err?.message || err),
      model: cfg.model,
    };
  }
}

const BARE_GENERIC_CAT_SET = new Set(COMMON_CATEGORY_NOUNS.map((n) => n.toLowerCase()));

/**
 * 为每个商品补充 1~2 个高命中同品类大场景检索词（全程命中内存缓存，不增加额外接口耗时）：
 * 避免 AI 提的 3 个细长尾印花词在平台全部搜空，让鼠标垫/马克杯/地垫都能稳定触达高过审商机池。
 */
function buildCategoryBroadKeywords(product: { productTitle: string; categoryPath: string }): string[] {
  const text = `${product.productTitle || ""} ${product.categoryPath || ""}`;
  const title = String(product.productTitle || "");
  const broad: string[] = [];
  // 不再硬塞「超大号鼠标垫 / 办公鼠标垫 / 创意马克杯」这类纯泛词，只按商品真实画风/题材/人群/场景补精准中粒度词
  if (/鼠标垫|键盘垫|桌垫/.test(text)) {
    if (/二次元|动漫|漫画/.test(title)) broad.push("二次元鼠标垫", "二次元键盘垫");
    if (/国风|国潮|水墨|新中式|古风|书法|山水/.test(title)) broad.push("国风鼠标垫", "国潮鼠标垫");
    if (/油画|风景|田园|水彩|古典|莫奈|梵高/.test(title)) broad.push("油画鼠标垫", "复古鼠标垫");
    if (/文艺|复古|ins|法式|北欧|极简|简约/.test(title)) broad.push("复古鼠标垫", "ins风鼠标垫");
    if (/可爱|治愈|卡通|萌宠|猫咪|柴犬|水豚|狐狸|小熊|女生|闺蜜/.test(title)) broad.push("可爱鼠标垫", "女生鼠标垫");
    if (/程序员|速查表|代码|快捷键|极客|码农/.test(title)) broad.push("程序员鼠标垫", "快捷键鼠标垫");
    if (/电竞|游戏|机甲|赛博|暗黑|巨龙|男生/.test(title)) broad.push("电竞鼠标垫", "游戏鼠标垫", "男生鼠标垫");
    if (/桌搭|办公|加长|超大号/.test(title)) broad.push("桌搭鼠标垫");
  } else if (/马克杯|陶瓷杯|咖啡杯|水杯/.test(text)) {
    if (/二次元|动漫|漫画/.test(title)) broad.push("动漫马克杯", "二次元马克杯");
    if (/搞笑|搞怪|整蛊|表情包|打工人|摸鱼/.test(title)) broad.push("搞笑马克杯", "搞怪马克杯");
    if (/可爱|治愈|卡通|猫咪|萌宠|小熊|鲸鱼/.test(title)) broad.push("可爱马克杯", "治愈系马克杯");
    if (/女生|闺蜜|生日|礼物|伴手礼|情侣|高颜值/.test(title)) broad.push("女生马克杯", "生日礼物马克杯", "高颜值马克杯");
    if (/男生|男友|酷黑|暗黑|机车|极客|程序员/.test(title)) broad.push("男生马克杯", "创意马克杯");
    if (/复古|国风|新中式|油画|水墨|玫瑰|花卉/.test(title)) broad.push("复古马克杯", "国风马克杯");
    if (/简约|极简|ins|小众|文艺|办公|咖啡/.test(title)) broad.push("ins风马克杯", "简约马克杯", "办公马克杯");
  } else if (/硅藻泥地垫|地垫|门垫|脚垫|床边垫/.test(text)) {
    if (/新中式|国风|国潮|水墨|山水|青花|牡丹|龙/.test(title)) broad.push("新中式地垫", "国风地垫");
    if (/复古|法式|波西米亚|油画|花/.test(title)) broad.push("复古地垫", "法式地垫");
    if (/卡通|可爱|猫咪|恐龙|动漫/.test(title)) broad.push("卡通地垫", "可爱地垫");
  }
  return Array.from(new Set(broad));
}

function enrichProductKeywords(product: DoudianStoreProduct, baseKws: string[]): string[] {
  const out: string[] = [];
  const push = (w: string) => {
    const c = String(w || "").trim();
    if (c.length >= 2 && c.length <= 12 && !BARE_GENERIC_CAT_SET.has(c.toLowerCase()) && !out.includes(c)) {
      out.push(c);
    }
  };
  // 保留前 2 个精准印花主题词 + 补齐高命中同品类场景词（总计最多 4 个）
  for (const w of baseKws.slice(0, 2)) push(w);
  for (const w of buildCategoryBroadKeywords(product)) {
    if (out.length >= 4) break;
    push(w);
  }
  for (const w of baseKws.slice(2)) {
    if (out.length >= 4) break;
    push(w);
  }
  return out.slice(0, 4);
}

// 跨页/跨店复用缓存：6 小时提词缓存 + 4 小时坏商机直拦 + 6 小时已验证安全商机白名单（极省 Token）
const KEYWORD_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const BAD_CLUE_CACHE_TTL_MS = 4 * 60 * 60 * 1000;
const GOOD_CLUE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const keywordExtractCache = new Map<string, { at: number; keywords: string[] }>();
const badClueVerdictCache = new Map<number, { at: number; reason: string }>();
const goodClueVerdictCache = new Map<string, number>();

export function isClueCachedBad(clueId: number): boolean {
  const hit = badClueVerdictCache.get(Number(clueId));
  if (!hit) return false;
  if (Date.now() - hit.at > BAD_CLUE_CACHE_TTL_MS) {
    badClueVerdictCache.delete(Number(clueId));
    return false;
  }
  return true;
}

export function markClueCachedBad(clueId: number, reason = "AI判定泛词或隐性品牌"): void {
  const cid = Number(clueId);
  if (cid > 0) badClueVerdictCache.set(cid, { at: Date.now(), reason });
}

function buildKeywordCacheKey(product: { productTitle: string; categoryPath: string }): string {
  const leaf = getLeafCategoryName(product.categoryPath).toLowerCase();
  const cleanTitle = sanitizeHistoricalPollutedTitle(product.productTitle)
    .toLowerCase()
    .replace(/[\s\-_/|·,，、。!！?？【】\[\]()（）]+/g, "")
    .slice(0, 24);
  return `${leaf}::${cleanTitle}`;
}

/**
 * 全品类通用整页批量提词（极省 Token）：
 * 1. 先查 2 小时标题骨架缓存，同款/相似商品 0 Token 直接复用；
 * 2. 未命中缓存的整页打包为 1 次极简 JSON 请求，适用于任意抖店任意品类；
 * 3. 严禁输出裸品类词与纯尺寸泛词。
 */
export async function extractKeywordsForProducts(
  products: DoudianStoreProduct[],
  aiMode: DoudianAiMode = "smart",
): Promise<{
  map: Record<string, string[]>;
  aiUsed: boolean;
  aiSaved: boolean;
  aiModel?: string;
  aiNote?: string;
}> {
  const merged: Record<string, string[]> = {};
  const uncached: DoudianStoreProduct[] = [];
  const now = Date.now();

  for (const p of products) {
    const leaf = getLeafCategoryName(p.categoryPath).toLowerCase();
    const key = buildKeywordCacheKey(p);
    const cached = keywordExtractCache.get(key);
    if (cached && now - cached.at < KEYWORD_CACHE_TTL_MS && cached.keywords.length > 0) {
      merged[p.productId] = cached.keywords;
    } else {
      const fallback = extractDeterministicKeywords(p).filter(
        (w) => w.toLowerCase() !== leaf && !isOverlyGenericClue(w, leaf),
      );
      merged[p.productId] = fallback;
      // 极省策略：smart 模式下若本地规则已提取出 >=2 个有效短词，直接 0 Token 复用并缓存，只有冷门/复杂标题才调 AI 提词
      if (aiMode === "smart" && fallback.length >= 2) {
        keywordExtractCache.set(key, { at: now, keywords: fallback.slice(0, 3) });
      } else {
        uncached.push(p);
      }
    }
  }

  if (aiMode === "off" || uncached.length === 0) {
    return {
      map: merged,
      aiUsed: false,
      aiSaved: true,
    };
  }

  const systemPrompt = `你是全品类抖店选词助手。根据商品标题(t)和叶子类目(c)，为每件商品提取2个最易命中抖店商机库的短搜索词。
规则：
1. 必须短词优先（4~6字最佳，最多不超过7字）：格式为「1个最核心的风格/主题/材质/功能/人群词 + 品类词」（如「二次元鼠标垫」「国风鼠标垫」「猫咪鼠标垫」「法式连衣裙」「降噪蓝牙耳机」「鸡肉猫零食」），同页同类题材商品尽量复用相同的短词！
2. 严禁7字以上的超长生造细节词（如「粉发少女虎斑猫鼠标垫」平台搜不出结果且浪费请求），严禁裸品类词（如单独「鼠标垫」）和纯尺寸/泛词（如「超大号鼠标垫」「新款女装」）。
3. 仅返回紧凑JSON：{"items":{"id":["短词1","短词2"]}}`;

  const userPrompt = JSON.stringify(
    uncached.map((p) => ({
      id: p.productId,
      t: sanitizeHistoricalPollutedTitle(p.productTitle).slice(0, 36),
      c: getLeafCategoryName(p.categoryPath),
    })),
  );

  const aiRes = await callClientAiJson(systemPrompt, userPrompt, 24_000);
  if (!aiRes.ok || !aiRes.data?.items) {
    return {
      map: merged,
      aiUsed: false,
      aiSaved: false,
      aiModel: aiRes.model,
      aiNote: aiRes.error || "已回退本地拆词",
    };
  }

  for (const p of uncached) {
    const leaf = getLeafCategoryName(p.categoryPath).toLowerCase();
    const raw = aiRes.data.items?.[p.productId];
    if (Array.isArray(raw)) {
      const cleaned = Array.from(
        new Set(
          raw
            .map((w: any) => String(w || "").trim())
            .filter(
              (w: string) =>
                w.length >= 2 &&
                w.length <= 8 &&
                w.toLowerCase() !== leaf &&
                !BARE_GENERIC_CAT_SET.has(w.toLowerCase()) &&
                !isOverlyGenericClue(w, leaf),
            ),
        ),
      ).slice(0, 2);
      if (cleaned.length > 0) {
        merged[p.productId] = enrichProductKeywords(p, cleaned);
        keywordExtractCache.set(buildKeywordCacheKey(p), { at: Date.now(), keywords: merged[p.productId] });
      }
    }
  }

  return { map: merged, aiUsed: true, aiSaved: false, aiModel: aiRes.model };
}

/**
 * 全品类通用「整页批量商机合理性裁判 + 零 Token 本地改标」引擎（核心省 Token）：
 * 1. 先走全品类客观硬门禁（叶子类目一致 + 非品牌 + 非泛词 + 无颜色/规格冲突 + 未命中全局 badClue 缓存）；
 * 2. 原标题已 100% 包含商机全部必填词的 → 零改标零 AI 直接通过；
 * 3. 整页所有需要补词的候选合并成「1 次极简 AI 批量裁判请求」，AI 仅返回通过的 clueId 列表与全店拉黑的泛词/隐性品牌 clueId，
 *    不生成长标题（本地 buildFallbackTitle 100% 确定性生成合规标题），节省 85%+ Token！
 */
export async function judgeCandidatesBatchForPage(params: {
  items: Array<{ product: DoudianStoreProduct; candidates: DoudianCandidateClue[] }>;
  maxPicks: number;
  ledgerSet: Set<string>;
  aiMode: DoudianAiMode;
}): Promise<{
  picksByProduct: Record<string, DoudianAssociateCandidate[]>;
  aiCallsUsed: number;
  aiCallsSaved: number;
  aiModel?: string;
}> {
  const { items, maxPicks, ledgerSet, aiMode } = params;
  const picksByProduct: Record<string, DoudianAssociateCandidate[]> = {};
  let aiCallsUsed = 0;
  let aiCallsSaved = 0;
  let aiModel: string | undefined;

  const pendingJudgeRows: Array<{
    product: DoudianStoreProduct;
    cleanTitle: string;
    leafCat: string;
    directPicks: DoudianAssociateCandidate[];
    needJudge: Array<{ clue: DoudianCandidateClue; missing: string[] }>;
  }> = [];

  for (const { product, candidates } of items) {
    const cleanTitle = sanitizeHistoricalPollutedTitle(product.productTitle);
    const cleanLower = cleanTitle.toLowerCase();
    const leafCat = getLeafCategoryName(product.categoryPath);

    const eligible = candidates.filter(
      (c) =>
        !c.isBrandClue &&
        !isClueCachedBad(c.clueId) &&
        isCategoryCompatible(product, c) &&
        !isOverlyGenericClue(c.name, leafCat) &&
        !isHardwareBrandNoiseClue(c.name) &&
        !hasColorConflict(cleanTitle, c.name) &&
        !hasSizeConflict(cleanTitle, c.name) &&
        !hasSpecConflict(cleanTitle, [c.name, ...c.requiredWords]) &&
        !ledgerSet.has(`${product.productId}:${c.clueId}`),
    );

    const directPicks: DoudianAssociateCandidate[] = [];
    const needJudge: Array<{ clue: DoudianCandidateClue; missing: string[] }> = [];

    for (const c of eligible) {
      const missing = (c.requiredWords || []).filter(
        (w) => w && !cleanLower.includes(w.toLowerCase()),
      );
      if (missing.length === 0) {
        const v = validateDoudianTitle(cleanTitle, c.requiredWords);
        if (v.ok) {
          const mTag = formatOpportunityMetricsSummary(c);
          directPicks.push({
            clueId: c.clueId,
            clueName: c.name,
            isBrandClue: false,
            brandLabel: "",
            categoryPath: c.categoryPath.join(">"),
            searchHeatRange: c.searchHeatRange,
            searchCount: c.searchCount,
            gmvGrowthRange: c.gmvGrowthRange,
            gmvGrowthRate: c.gmvGrowthRate,
            profitNames: c.profitNames,
            requiredWords: c.requiredWords,
            missingBeforeWords: [],
            newTitle: cleanTitle,
            usedHotWords: [],
            reason: `规则直通：叶子类目一致且原标题全含商机词${mTag ? ` [${mTag}]` : ""}`,
            validation: v,
            alreadyAssociated: false,
            decisionSource: "rule",
          });
          continue;
        }
      }
      // 极省策略 Tier 2：仅缺 1~2 个安全词（原标题语义已含或属于通用安全修饰词）且无主体冲突，直接 0 Token 规则直通
      const goodKey = `${leafCat}::${c.clueId}`;
      const cachedGoodAt = goodClueVerdictCache.get(goodKey) || 0;
      const isCachedGood = cachedGoodAt > 0 && Date.now() - cachedGoodAt < GOOD_CLUE_CACHE_TTL_MS;
      const themeScore = calcThemeOverlapScore(cleanTitle, c.name);
      const safeByRule =
        !hasUnmatchedSubjectWord(cleanTitle, c.requiredWords) &&
        ((missing.length >= 1 && missing.length <= 2 && missing.every((w) => isWordSafeForTitle(cleanTitle, w))) ||
          (isCachedGood && themeScore >= 20));
      if (safeByRule) {
        const title = buildFallbackTitle(cleanTitle, c.requiredWords);
        const v = validateDoudianTitle(title, c.requiredWords);
        if (v.ok) {
          const mTag = formatOpportunityMetricsSummary(c);
          directPicks.push({
            clueId: c.clueId,
            clueName: c.name,
            isBrandClue: false,
            brandLabel: "",
            categoryPath: c.categoryPath.join(">"),
            searchHeatRange: c.searchHeatRange,
            searchCount: c.searchCount,
            gmvGrowthRange: c.gmvGrowthRange,
            gmvGrowthRate: c.gmvGrowthRate,
            profitNames: c.profitNames,
            requiredWords: c.requiredWords,
            missingBeforeWords: missing,
            newTitle: title,
            usedHotWords: [],
            reason: `${isCachedGood ? "规则复审直通" : "规则安全补词"}：末尾补充「${missing.join("、")}」${mTag ? ` [${mTag}]` : ""}`,
            validation: v,
            alreadyAssociated: false,
            decisionSource: "rule",
          });
          continue;
        }
      }
      // 候选池已按类目+题材+搜索次数+成交增速排序，只送前 5 个拿不准的给 AI 复核，大幅压缩 Token
      if (needJudge.length < 5) {
        needJudge.push({ clue: c, missing });
      }
    }

    if (directPicks.length >= maxPicks || needJudge.length === 0 || aiMode === "off") {
      if (aiMode === "off" && directPicks.length < maxPicks) {
        for (const nj of needJudge) {
          if (directPicks.length >= maxPicks) break;
          if (hasUnmatchedSubjectWord(cleanTitle, nj.clue.requiredWords)) continue;
          const title = buildFallbackTitle(cleanTitle, nj.clue.requiredWords);
          const v = validateDoudianTitle(title, nj.clue.requiredWords);
          if (!v.ok) continue;
          const mTag = formatOpportunityMetricsSummary(nj.clue);
          directPicks.push({
            clueId: nj.clue.clueId,
            clueName: nj.clue.name,
            isBrandClue: false,
            brandLabel: "",
            categoryPath: nj.clue.categoryPath.join(">"),
            searchHeatRange: nj.clue.searchHeatRange,
            searchCount: nj.clue.searchCount,
            gmvGrowthRange: nj.clue.gmvGrowthRange,
            gmvGrowthRate: nj.clue.gmvGrowthRate,
            profitNames: nj.clue.profitNames,
            requiredWords: nj.clue.requiredWords,
            missingBeforeWords: nj.missing,
            newTitle: title,
            usedHotWords: [],
            reason: `规则补词：末尾补充「${nj.missing.join("、")}」${mTag ? ` [${mTag}]` : ""}`,
            validation: v,
            alreadyAssociated: false,
            decisionSource: "rule",
          });
        }
      }
      directPicks.sort((a, b) => calcOpportunityMetricsScore(b) - calcOpportunityMetricsScore(a));
      picksByProduct[product.productId] = directPicks.slice(0, maxPicks);
      aiCallsSaved++;
      continue;
    }

    directPicks.sort((a, b) => calcOpportunityMetricsScore(b) - calcOpportunityMetricsScore(a));
    pendingJudgeRows.push({ product, cleanTitle, leafCat, directPicks, needJudge });
  }

  if (pendingJudgeRows.length > 0) {
    const systemPrompt = `你是全品类抖店商机审核裁判。逐个商品判断候选商机[cid,商机名,需补词,指标]是否与商品标题(t)和类目(c)高度匹配且易过审。
严格标准：
1. 只通过商品本身真实具备对应风格/卖点/材质/人群/形态的商机（禁止硬凑无关风格、跨形态尺寸、未标注品牌/型号、或纯泛词）。
2. 在同等匹配度与过审把握下，优先把「搜索次数高、成交增速高」的商机排在 ok 数组前面。
3. 若某商机明显是隐性品牌/型号或过于宽泛无特色，把其cid放进bad数组以便全店复用过滤。
4. 仅返回紧凑JSON：{"ok":{"pid":[cid1,cid2]},"bad":[cid]}`;

    const compactPayload = pendingJudgeRows.map((row) => ({
      id: row.product.productId,
      t: row.cleanTitle.slice(0, 36),
      c: row.leafCat,
      cs: row.needJudge.map((nj) => [
        nj.clue.clueId,
        nj.clue.name,
        nj.missing.join("/"),
        formatOpportunityMetricsSummary(nj.clue),
      ]),
    }));

    const aiRes = await callClientAiJson(systemPrompt, JSON.stringify(compactPayload), 25_000);
    aiModel = aiRes.model;
    if (aiRes.ok && aiRes.data) {
      aiCallsUsed += 1;
      if (pendingJudgeRows.length > 1) {
        aiCallsSaved += pendingJudgeRows.length - 1;
      }
      const badList = Array.isArray(aiRes.data.bad) ? aiRes.data.bad : [];
      for (const badId of badList) {
        markClueCachedBad(Number(badId), "批量AI裁判判定为泛词或隐性品牌");
      }
      const okMap = aiRes.data.ok && typeof aiRes.data.ok === "object" ? aiRes.data.ok : {};
      for (const row of pendingJudgeRows) {
        const picked = [...row.directPicks];
        const approvedIds = new Set<number>(
          (Array.isArray(okMap[row.product.productId]) ? okMap[row.product.productId] : []).map(Number),
        );
        for (const nj of row.needJudge) {
          if (picked.length >= maxPicks) break;
          if (!approvedIds.has(nj.clue.clueId) || isClueCachedBad(nj.clue.clueId)) continue;
          // 记住 AI 已复核通过的商机，6 小时内同叶子类目 + 同题材商品 0 Token 直通
          goodClueVerdictCache.set(`${row.leafCat}::${nj.clue.clueId}`, Date.now());
          const title = buildFallbackTitle(row.cleanTitle, nj.clue.requiredWords);
          const v = validateDoudianTitle(title, nj.clue.requiredWords);
          if (!v.ok) continue;
          const mTag = formatOpportunityMetricsSummary(nj.clue);
          picked.push({
            clueId: nj.clue.clueId,
            clueName: nj.clue.name,
            isBrandClue: false,
            brandLabel: "",
            categoryPath: nj.clue.categoryPath.join(">"),
            searchHeatRange: nj.clue.searchHeatRange,
            searchCount: nj.clue.searchCount,
            gmvGrowthRange: nj.clue.gmvGrowthRange,
            gmvGrowthRate: nj.clue.gmvGrowthRate,
            profitNames: nj.clue.profitNames,
            requiredWords: nj.clue.requiredWords,
            missingBeforeWords: nj.missing,
            newTitle: title,
            usedHotWords: [],
            reason: `AI批量复核通过：原标题前置，末尾补「${nj.missing.join("、")}」${mTag ? ` [${mTag}]` : ""}`,
            validation: v,
            alreadyAssociated: false,
            decisionSource: "ai",
          });
        }
        picksByProduct[row.product.productId] = picked.slice(0, maxPicks);
      }
    } else {
      for (const row of pendingJudgeRows) {
        const picked = [...row.directPicks];
        for (const nj of row.needJudge) {
          if (picked.length >= maxPicks) break;
          if (hasUnmatchedSubjectWord(row.cleanTitle, nj.clue.requiredWords)) continue;
          const title = buildFallbackTitle(row.cleanTitle, nj.clue.requiredWords);
          const v = validateDoudianTitle(title, nj.clue.requiredWords);
          if (!v.ok) continue;
          const mTag = formatOpportunityMetricsSummary(nj.clue);
          picked.push({
            clueId: nj.clue.clueId,
            clueName: nj.clue.name,
            isBrandClue: false,
            brandLabel: "",
            categoryPath: nj.clue.categoryPath.join(">"),
            searchHeatRange: nj.clue.searchHeatRange,
            searchCount: nj.clue.searchCount,
            gmvGrowthRange: nj.clue.gmvGrowthRange,
            gmvGrowthRate: nj.clue.gmvGrowthRate,
            profitNames: nj.clue.profitNames,
            requiredWords: nj.clue.requiredWords,
            missingBeforeWords: nj.missing,
            newTitle: title,
            usedHotWords: [],
            reason: `规则兜底：末尾补充「${nj.missing.join("、")}」${mTag ? ` [${mTag}]` : ""}`,
            validation: v,
            alreadyAssociated: false,
            decisionSource: "rule",
          });
        }
        picksByProduct[row.product.productId] = picked.slice(0, maxPicks);
      }
    }
  }

  return { picksByProduct, aiCallsUsed, aiCallsSaved, aiModel };
}

export async function selectAndRewriteForProduct(
  product: DoudianStoreProduct,
  candidates: DoudianCandidateClue[],
  maxPicks: number,
  ledgerSet: Set<string>,
  aiMode: DoudianAiMode = "smart",
): Promise<{ picks: DoudianAssociateCandidate[]; aiUsed: boolean; aiSaved: boolean; aiModel?: string }> {
  if (candidates.length === 0) {
    return { picks: [], aiUsed: false, aiSaved: true };
  }

  // 严格过滤纯泛词商机、外设品牌噪点、跨类目、强颜色错配、尺寸互斥、规格冲突及「原标题不含的具体主体/IP/人群词」
  const cleanCandidates = candidates.filter(
    (c) =>
      !isOverlyGenericClue(c.name) &&
      !isHardwareBrandNoiseClue(c.name) &&
      !isCrossCategoryClue(product, c) &&
      !hasColorConflict(product.productTitle, c.name) &&
      !hasSizeConflict(product.productTitle, c.name) &&
      !hasSpecConflict(product.productTitle, [c.name, ...c.requiredWords]) &&
      !hasUnmatchedSubjectWord(product.productTitle, c.requiredWords),
  );
  if (cleanCandidates.length === 0) {
    return { picks: [], aiUsed: false, aiSaved: true };
  }
  const topPool = cleanCandidates.slice(0, 20);
  const clueMap = new Map(topPool.map((c) => [c.clueId, c]));

  // 先走确定性高过审率评估（Tier 1 零改标 / Tier 2 单通用词无损补充）
  const deterministicHits = topPool
    .map((c) => evaluateDeterministicPick(product, c, ledgerSet))
    .filter((r) => r.tier > 0 && r.candidate && !r.candidate.alreadyAssociated)
    .sort((a, b) => b.score - a.score)
    .map((r) => r.candidate!);

  // smart 模式下：若已拿到足够的高过审率规则候选（或只需 1 个最优解且命中 Tier 1/2），直接跳过 AI！
  if (
    aiMode === "off" ||
    (aiMode === "smart" && (deterministicHits.length >= maxPicks || (maxPicks === 1 && deterministicHits.length >= 1)))
  ) {
    if (deterministicHits.length > 0) {
      return {
        picks: deterministicHits.slice(0, maxPicks),
        aiUsed: false,
        aiSaved: true,
      };
    }
    if (aiMode === "off") {
      // 纯规则模式兜底（跳过显式品牌词）
      const nonBrand = topPool.filter((c) => !c.isBrandClue);
      const fallbackPool = (nonBrand.length > 0 ? nonBrand : topPool).slice(0, maxPicks);
      const picks = fallbackPool.map((c) => {
        const title = buildFallbackTitle(product.productTitle, c.requiredWords);
        const origLower = product.productTitle.toLowerCase();
        return {
          clueId: c.clueId,
          clueName: c.name,
          isBrandClue: c.isBrandClue,
          brandLabel: c.brandLabel,
          categoryPath: c.categoryPath.join(">"),
          searchHeatRange: c.searchHeatRange,
          profitNames: c.profitNames,
          requiredWords: c.requiredWords,
          missingBeforeWords: c.requiredWords.filter((w) => w && !origLower.includes(w.toLowerCase())),
          newTitle: title,
          usedHotWords: [],
          reason: c.isBrandClue ? `规则兜底（品牌风险：${c.brandLabel}）` : "规则兜底匹配",
          validation: validateDoudianTitle(title, c.requiredWords),
          alreadyAssociated: ledgerSet.has(`${product.productId}:${c.clueId}`),
          decisionSource: "rule" as const,
        };
      });
      return { picks, aiUsed: false, aiSaved: true };
    }
  }

  // 关键时刻：规则无法零损搞定（需语义压缩或甄别隐性品牌词）→ 唤起客户端 AI 介入
  const systemPrompt = `你是抖店商机关联与标题优化专家，核心目标是**最大化抖店商机审核通过率**。你需要从候选商机中，为指定商品挑选最容易过审且有扶持权益的最多 ${maxPicks} 个商机，并为每个商机改写商品标题。
硬性规则（必须 100% 遵守）：
1. 标题权重上限为 60：每个中文/全角字符计 2，每个英文/数字/半角字符计 1。请严格控制在 50~60 权重之间，绝对不能超过 60！
2. 改写后的标题必须完整包含该商机的所有 requiredWords（必填商机词），一字不差。
3. **审核通过率最高优先级准则（防驳回）**：
   - 严禁货描不符：绝对不要选包含商品明显不具备的材质、容量、尺寸、型号、IP 联名或专有系列名的商机（例如商品未写「350ml」「纯棉」「不锈钢」就不要选含此类具体规格词的商机）。
   - 识别隐性品牌/型号词：即使候选的 isBrandClue=false（平台未打标），若商机词中含有明显的小众品牌、专有型号或特定系列名（如「游刃葵」「剑匠零」「欢愉假日」等非通用描述词），也极易被审核判定为虚假关联/滥用品牌而驳回，必须避开或排在最后。
   - 首选「纯通用词 + 类目完全一致」：优先挑选商品原标题已包含大部分词、仅需微调即可融入的通用类目词/通用场景词/通用人群词（如「硅藻泥地垫」「入户硅藻泥地垫」「生日礼物送女生 马克杯」），且叶子类目与商品类目一致的排在最前。
   - 若候选中有显式品牌词（isBrandClue=true）且用户允许，最多只留 1 个放在末位作为「高风险品牌备选」，并在 reason 中明确提示审核风险。
4. 尽量保留原标题前半段的核心关键词和卖点不变，将需要补充的商机词自然追加在标题后半段或末尾（不要把商机词堆在标题最前面），最小改动、自然通顺；在权重允许时可顺带融入 1~2 个与商品真实属性相符的热搜词（suggestSeoTitleWords）。
5. 只输出严格 JSON，格式：
{"picks":[{"clueId":12345,"newTitle":"改写后标题","usedHotWords":["词1"],"reason":"简短推荐理由(25字内，说明过审优势或风险)"}]}`;

  const payload = {
    product: {
      productId: product.productId,
      originalTitle: product.productTitle,
      originalWeight: calcDoudianTitleWeight(product.productTitle),
      categoryPath: product.categoryPath,
      suggestSeoTitleWords: product.suggestSeoTitleWords.slice(0, 15),
    },
    candidates: topPool.map((c) => ({
      clueId: c.clueId,
      name: c.name,
      requiredWords: c.requiredWords,
      isBrandClue: c.isBrandClue,
      brandLabel: c.brandLabel,
      searchHeatRange: c.searchHeatRange,
      profitNames: c.profitNames,
      categoryPath: c.categoryPath.join(">"),
    })),
  };

  let aiPicks: Array<{
    clueId: number;
    newTitle: string;
    usedHotWords?: string[];
    reason?: string;
  }> = [];
  let aiUsed = false;
  let aiModel: string | undefined;

  const firstTry = await callClientAiJson(systemPrompt, JSON.stringify(payload));
  aiModel = firstTry.model;
  if (firstTry.ok && Array.isArray(firstTry.data?.picks)) {
    aiUsed = true;
    aiPicks = firstTry.data.picks;
  }

  if (aiUsed && aiPicks.length > 0) {
    const failedItems: Array<{
      clueId: number;
      badTitle: string;
      errors: string[];
      requiredWords: string[];
    }> = [];
    for (const pick of aiPicks) {
      const clue = clueMap.get(Number(pick.clueId));
      if (!clue) continue;
      const v = validateDoudianTitle(pick.newTitle, clue.requiredWords);
      if (!v.ok) {
        failedItems.push({
          clueId: clue.clueId,
          badTitle: pick.newTitle,
          errors: v.errors,
          requiredWords: clue.requiredWords,
        });
      }
    }

    if (failedItems.length > 0) {
      const retryPrompt = `以下标题未通过平台硬规则校验，请仅修复这些条目的 newTitle（必须权重 ≤60 且包含全部 requiredWords，中文计2、英文数字计1），返回同样 JSON 格式 {"picks":[{"clueId":...,"newTitle":"..."}]}：
原标题：${product.productTitle}
待修复：${JSON.stringify(failedItems)}`;
      const retryRes = await callClientAiJson(systemPrompt, retryPrompt, 18_000);
      if (retryRes.ok && Array.isArray(retryRes.data?.picks)) {
        const fixedMap = new Map<number, string>();
        for (const fp of retryRes.data.picks) {
          if (fp?.clueId && fp?.newTitle) {
            fixedMap.set(Number(fp.clueId), String(fp.newTitle).trim());
          }
        }
        aiPicks = aiPicks.map((p) => {
          const fixed = fixedMap.get(Number(p.clueId));
          return fixed ? { ...p, newTitle: fixed } : p;
        });
      }
    }
  }

  // 把确定性已命中的 Tier 1/2 优先排前面，再用 AI 补齐剩余位次
  const finalPicks: DoudianAssociateCandidate[] = [];
  const seenClue = new Set<number>();

  if (aiMode === "smart") {
    for (const dh of deterministicHits) {
      if (finalPicks.length >= maxPicks) break;
      if (seenClue.has(dh.clueId)) continue;
      seenClue.add(dh.clueId);
      finalPicks.push(dh);
    }
  }

  const resolvedRawPicks =
    aiPicks.length > 0
      ? aiPicks
      : topPool.slice(0, maxPicks).map((c) => ({
          clueId: c.clueId,
          newTitle: buildFallbackTitle(product.productTitle, c.requiredWords),
          usedHotWords: [],
          reason: c.isBrandClue ? `品牌词热度备选（${c.brandLabel}）` : "类目匹配推荐",
        }));

  for (const item of resolvedRawPicks) {
    if (finalPicks.length >= maxPicks) break;
    const clue = clueMap.get(Number(item.clueId));
    if (!clue || seenClue.has(clue.clueId)) continue;
    seenClue.add(clue.clueId);

    let title = String(item.newTitle || "").trim();
    let validation = validateDoudianTitle(title, clue.requiredWords);
    if (!validation.ok) {
      title = buildFallbackTitle(product.productTitle, clue.requiredWords);
      validation = validateDoudianTitle(title, clue.requiredWords);
    }

    const origLower = product.productTitle.toLowerCase();
    const missingBeforeWords = clue.requiredWords.filter(
      (w) => w && !origLower.includes(w.toLowerCase()),
    );

    finalPicks.push({
      clueId: clue.clueId,
      clueName: clue.name,
      isBrandClue: clue.isBrandClue,
      brandLabel: clue.brandLabel,
      categoryPath: clue.categoryPath.join(">"),
      searchHeatRange: clue.searchHeatRange,
      profitNames: clue.profitNames,
      requiredWords: clue.requiredWords,
      missingBeforeWords,
      newTitle: title,
      usedHotWords: Array.isArray(item.usedHotWords)
        ? item.usedHotWords.map((w) => String(w))
        : [],
      reason:
        String(item.reason || "").trim() ||
        (clue.isBrandClue ? `品牌蹭热度（${clue.brandLabel}）` : "高匹配商机"),
      validation,
      alreadyAssociated: ledgerSet.has(`${product.productId}:${clue.clueId}`),
      decisionSource: aiUsed ? "ai" : "rule",
    });
  }

  return { picks: finalPicks, aiUsed, aiSaved: !aiUsed, aiModel };
}

/**
 * 面向「以商机批量多选商品」的高效标题改写：
 * 1. 先逐条跑确定性规则（原标题全含必填词 → 零改动；直接补充缺失词后 ≤60 权重 → 零 AI）。
 * 2. 仅将「直接补充会超 60 权重」的条目合并成 1 次 AI 批量压缩改写请求，极大节省 AI 调用。
 * 3. 每条均经过本地 60 权重 + 全含必填词硬门禁兜底。
 */
export async function rewriteTitlesBatchForClue(params: {
  clueName: string;
  requiredWords: string[];
  items: Array<{ productId: string; originalTitle: string }>;
  aiMode?: DoudianAiMode;
}): Promise<{
  results: Array<{
    productId: string;
    originalTitle: string;
    newTitle: string;
    decisionSource: "rule" | "ai";
    validation: DoudianTitleValidation;
  }>;
  aiUsed: boolean;
  aiCallsUsed: number;
  aiCallsSaved: number;
  aiModel?: string;
}> {
  const aiMode: DoudianAiMode = params.aiMode || "smart";
  const reqWords = (params.requiredWords || []).map((w) => String(w || "").trim()).filter(Boolean);

  const outMap = new Map<
    string,
    {
      productId: string;
      originalTitle: string;
      newTitle: string;
      decisionSource: "rule" | "ai";
      validation: DoudianTitleValidation;
    }
  >();
  const needAi: Array<{ productId: string; originalTitle: string; missingWords: string[] }> = [];
  let aiCallsSaved = 0;

  for (const item of params.items) {
    const orig = String(item.originalTitle || "").trim();
    const origLower = orig.toLowerCase();
    const missing = reqWords.filter((w) => !origLower.includes(w.toLowerCase()));

    // 1. 原标题已完整包含全部商机词且不超长 → 零改动、零 AI
    if (missing.length === 0) {
      const v = validateDoudianTitle(orig, reqWords);
      if (v.ok) {
        outMap.set(item.productId, {
          productId: item.productId,
          originalTitle: orig,
          newTitle: orig,
          decisionSource: "rule",
          validation: v,
        });
        aiCallsSaved++;
        continue;
      }
    }

    // 2. 直接补充缺失词后 ≤60 权重（在 smart/off 模式下零 AI 直接搞定）
    if (aiMode !== "always") {
      const directCandidate = `${orig}${missing.join("")}`.trim();
      const v = validateDoudianTitle(directCandidate, reqWords);
      if (v.ok) {
        outMap.set(item.productId, {
          productId: item.productId,
          originalTitle: orig,
          newTitle: directCandidate,
          decisionSource: "rule",
          validation: v,
        });
        aiCallsSaved++;
        continue;
      }
    }

    needAi.push({ productId: item.productId, originalTitle: orig, missingWords: missing });
  }

  let aiUsed = false;
  let aiCallsUsed = 0;
  let aiModel: string | undefined;

  if (needAi.length > 0 && aiMode !== "off") {
    const systemPrompt = `你是抖店标题压缩改写专家。请把多个商品标题分别改写为符合抖店商机「${params.clueName}」要求的合规标题。
硬性规则（必须 100% 遵守）：
1. 每个新标题权重必须 ≤60（中文/全角计 2，英文/数字/半角计 1），建议 52~60。
2. 每个新标题必须完整包含全部 requiredWords：${JSON.stringify(reqWords)}，一字不差。
3. 尽量保留原标题前半段的核心关键词和真实属性不变，需要补充的商机词一律放在标题后半段或末尾（不要把商机词堆在标题最前面），超长时优先精简原标题后半段多余修饰词，绝不编造新材质/容量/品牌。
4. 只输出严格 JSON：{"items":[{"productId":"...","newTitle":"..."}]}`;

    const aiRes = await callClientAiJson(systemPrompt, JSON.stringify(needAi), 22_000);
    aiModel = aiRes.model;
    if (aiRes.ok && Array.isArray(aiRes.data?.items)) {
      aiUsed = true;
      aiCallsUsed = 1;
      for (const row of aiRes.data.items) {
        const pid = String(row?.productId || "");
        const candidate = String(row?.newTitle || "").trim();
        const src = needAi.find((x) => x.productId === pid);
        if (!src) continue;
        const v = validateDoudianTitle(candidate, reqWords);
        if (v.ok) {
          outMap.set(pid, {
            productId: pid,
            originalTitle: src.originalTitle,
            newTitle: candidate,
            decisionSource: "ai",
            validation: v,
          });
        }
      }
    }
  }

  // 未被 AI 成功覆盖或 aiMode=off 的条目，使用确定性兜底截断保证 100% 合规
  for (const item of params.items) {
    if (outMap.has(item.productId)) continue;
    const fb = buildFallbackTitle(item.originalTitle, reqWords);
    outMap.set(item.productId, {
      productId: item.productId,
      originalTitle: item.originalTitle,
      newTitle: fb,
      decisionSource: "rule",
      validation: validateDoudianTitle(fb, reqWords),
    });
  }

  return {
    results: params.items.map((i) => outMap.get(i.productId)!),
    aiUsed,
    aiCallsUsed,
    aiCallsSaved,
    aiModel,
  };
}

// ============ 必填词校准：剥离可省略风格词 + 用已通过样本反推 ============

/**
 * 可省略的风格/描述词。
 * 实测依据：「国潮水墨鼠标垫」已通过 10/10，而这 10 条标题全都不含「国潮」，
 * 说明平台机审并不要求标题逐词命中商机分词，这类风格前缀可以省略。
 */
const OPTIONAL_STYLE_WORDS = [
  "小众艺术", "新中式", "国潮", "国风", "中式", "复古", "美式", "法式", "日系", "日式",
  "ins", "文艺", "简约", "创意", "个性", "卡通", "动漫", "潮流", "网红", "爆款", "新款",
  "高清", "印花", "定制", "艺术",
];

function stripOptionalStylePrefix(word: string): string {
  let s = String(word || "").trim();
  if (!s) return "";
  const lower = s.toLowerCase();
  if (OPTIONAL_STYLE_WORDS.some((w) => lower === w.toLowerCase())) return "";
  let changed = true;
  while (changed) {
    changed = false;
    for (const soft of OPTIONAL_STYLE_WORDS) {
      if (s.length > soft.length && s.toLowerCase().startsWith(soft.toLowerCase())) {
        s = s.slice(soft.length);
        changed = true;
        break;
      }
    }
  }
  return s;
}

/**
 * 推断「真必填词」。
 *
 * 平台 query_participle 返回的是商机分词全集，直接用「全部命中」做跳过判定会过度拦截
 * （实测「国潮水墨鼠标垫」抽屉里 10 件全被跳过，而那批原本是 10/10 全过审的）。
 * 这里用两条确定性规则收敛，不用 AI：
 *  1) 剥掉可省略的风格词（国潮/国风/复古…）；
 *  2) 用同商机「已通过」的真实标题反推：某词在通过样本中出现 0 次且样本 ≥3 条，降级为非必须。
 * 任何一步无法判定时保守回退原词表——宁可跳过，也不白送一条驳回。
 */
export function inferHardRequiredWords(
  clueId: number,
  requiredWords: string[],
  _clueName?: string,
): { hard: string[]; optional: string[] } {
  const raw = (requiredWords || []).map((w) => String(w || "").trim()).filter(Boolean);
  if (!raw.length) return { hard: [], optional: [] };

  let words = raw;
  // 平台有时把整条商机名当成单个分词（如「防滑灌篮高手地垫」），拆成「品类词 + 前缀主题」
  if (raw.length === 1 && raw[0].length >= 6) {
    const whole = raw[0];
    const cat = [...COMMON_CATEGORY_NOUNS]
      .filter((c) => whole.includes(c))
      .sort((a, b) => b.length - a.length)[0];
    if (cat && whole.length > cat.length) {
      const idx = whole.lastIndexOf(cat);
      const prefix = (idx > 0 ? whole.slice(0, idx) : whole.replace(cat, "")).trim();
      words = [cat, prefix].filter(Boolean);
    }
  }

  const optional = new Set<string>();
  const stripped: string[] = [];
  for (const w of words) {
    const s = stripOptionalStylePrefix(w);
    if (!s) {
      optional.add(w);
      continue;
    }
    if (s !== w) optional.add(w);
    stripped.push(s);
  }
  if (!stripped.length) return { hard: raw, optional: [] };

  const deduped = Array.from(new Set(stripped));
  let passedTitles: string[] = [];
  try {
    if (clueId) {
      passedTitles = readDoudianLedger()
        .filter((e) => Number(e.clueId) === Number(clueId) && e.auditStatus === "passed")
        .map((e) => String(e.newTitle || e.oldTitle || "").toLowerCase())
        .filter(Boolean);
    }
  } catch {
    passedTitles = [];
  }

  const hard = deduped.filter((w) => {
    if (passedTitles.length < 3) return true;
    const hit = passedTitles.filter((t) => t.includes(w.toLowerCase())).length;
    if (hit === 0) {
      optional.add(w);
      return false;
    }
    return true;
  });

  if (!hard.length) return { hard: raw, optional: [] };
  return { hard, optional: Array.from(optional) };
}

// ============ 必填词净化：品牌/型号词既不进标题也不作必填 ============

/**
 * POD 主题 / 画风词：属于「内容层面」的词，可以作为必填词、也允许写进标题。
 * 之所以要单独维护：平台的官方分词里混着品牌/型号（风垫、灼岩、白泽…），
 * 一旦被当成必填词硬塞进标题，就是「印花杯蹭电竞外设品牌」，机审必判相关性低
 * （灼岩 10/10 全驳的直接原因就是标题尾部被追加了「灼岩」）。
 */
export const POD_THEME_WORDS = new Set([
  "水墨", "国潮", "国画", "山水", "油画", "插画", "版画", "浮世绘", "民族风", "曼陀罗", "禅意",
  "涂鸦", "抽象", "几何", "赛博", "工业风", "铁锈", "霓虹", "星空", "樱花", "锦鲤", "中国龙",
  "猫咪", "植物", "花卉", "动物", "二次元", "书法", "文字", "励志", "手绘", "水彩", "素描",
  "摄影", "胶片", "日出", "日落", "森林", "山海", "云海", "北欧", "田园", "宫廷", "蒸汽波",
  "像素", "复古", "美式", "法式", "日系", "日式", "新中式", "国风", "古风",
]);

/** 该词能否作为「必填词」并允许追加进标题 */
export function isAppendableClueWord(word: string): boolean {
  const w = String(word || "").trim();
  if (!w) return false;
  const lower = w.toLowerCase();
  if (SAFE_GENERIC_MODIFIERS.has(lower)) return true;
  if (POD_THEME_WORDS.has(lower)) return true;
  if (OPTIONAL_STYLE_WORDS.some((s) => s.toLowerCase() === lower)) return true;
  if (COMMON_CATEGORY_NOUNS.some((n) => lower.includes(n.toLowerCase()))) return true;
  return false;
}

/**
 * 净化商机必填词：只保留通用词/品类词/主题词，剔除品牌与型号。
 * 全部被剔除时保守回退原词表（交给 assessClueNameRisk 决定这个商机要不要用）。
 */
export function sanitizeClueRequiredWords(words: string[]): string[] {
  const list = (words || []).map((w) => String(w || "").trim()).filter(Boolean);
  if (!list.length) return [];
  const kept = list.filter(isAppendableClueWord);
  if (!kept.length) return Array.from(new Set(list));
  return Array.from(new Set(kept));
}
