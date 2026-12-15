/**
 * 抖店「以商机批量多选关联商品」与「POD 卖点词动态主题商机池发现」模块（运行在 yishe-client 主进程）
 */

import {
  ensureDoudianPageIndex,
  fetchDoudianStoreProducts,
  runBrowserScript,
} from "./opportunity-associate";
import {
  appendDoudianLedger,
  calcOpportunityMetricsScore,
  callClientAiJson,
  COMMON_CATEGORY_NOUNS,
  hasSpecConflict,
  inferHardRequiredWords,
  parseChineseRangeValue,
  sanitizeClueRequiredWords,
  isClueBlacklisted,
  readDoudianClueBlacklist,
  readDoudianLedger,
  rewriteTitlesBatchForClue,
  SAFE_GENERIC_MODIFIERS,
  type DoudianAiMode,
} from "./title-rules";

const DOUDIAN_SEARCH_URL = "https://fxg.jinritemai.com/ffa/bu/NewBusinessCenter/search";

/** 明显依赖主图实物配件/结构的高驳回风险词（如无盖杯关联带盖会被判相关性低） */
const RISKY_PHYSICAL_PART_REGEX = /(带盖|礼盒|吸管|保温|玻璃|不锈钢|护腕|无线|充电|发光|rgb|定制照片|来图定制|电表箱|电箱|配电箱|遮挡箱|弱电箱|表箱|开关贴|中堂)/i;

/** 强实物结构冲突词（如普通挂画关联电表箱/电箱遮挡画、布垫关联玻璃垫，实测 90%+ 必驳，宽松模式也拦截） */
const STRUCTURAL_MISMATCH_REGEX = /(电表箱|电箱|配电箱|遮挡箱|弱电箱|表箱|开关贴|中堂|玻璃|保温|带盖|吸管|充电|无线|发光|rgb)/i;

/** 强具体图案/IP题材词：若商机含这类具体主体，只有本店真实在售该题材且抽屉精准按该题材搜商品时才放行，严禁用通用大词把海贼王/宝可梦硬挂到蜡笔小新/世界地图 */
const SPECIFIC_MOTIF_OR_IP_REGEX = /(世界地图|地图|最后[的]?晚餐|葫芦|福禄|招财树|摇钱树|九鱼图|百福图|八骏图|聚宝盆|发财树|关公|财神|观音|佛像|蜡笔小新|库洛米|玉桂狗|美乐蒂|帕恰狗|三丽鸥|哆啦A梦|史努比|海绵宝宝|派大星|吉伊卡哇|卡皮巴拉|黄油小熊|线条小狗|迪士尼|米奇|草莓熊|玲娜贝儿|奥特曼|喜羊羊|熊出没|哪吒|黑神话|悟空|原神|崩坏|星穹铁道|明日方舟|碧蓝航线|火影|海贼王|龙珠|鬼灭|咒术回战|进击的巨人|柯南|宝可梦|皮卡丘|初音|间谍过家家|电锯人|排球少年|灌篮高手|死神)/i;

/** 无关外设型号/品牌噪点词（未标 brand_id 的电竞外设型号或达人定制品牌，普通印花商品关联必被判相关性低） */
const HARDWARE_MODEL_NOISE_REGEX = /(灼岩|相位|赴极|游刃葵|剑匠零|剑匠|艾斯卡诺|白泽|炽鼠|承影|皓风琦|流星|我不是垫神|垫神|^零(?=鼠标垫)|雷蛇|罗技|赛睿|卓威|冰豹|樱桃|美商海盗船|cvj|薇薇安|大黄蜂|长安深蓝|植物大战僵尸|无畏契约|瓦罗兰特|守望先锋|三角洲|暗区突围|蛋仔派对|第五人格|王者荣耀|和平精英|英雄联盟|金铲铲)/i;

/** 强冲突异类物理大类词：抖店机审对跨物理大类（如鼠标垫→蓝牙耳机/磁轴键盘/显卡支架/汽车头枕/充电器/狗衣服/头套/上衣/唇釉/拖鞋/睡衣/牛仔裤/太阳镜/猫砂/工学椅/音响/唱片机/滑雪面罩/发饰/抱枕/公仔）95%+ 必驳「类目不匹配」；仅当本店实际在售对应品类时放行 */
const HARD_CONFLICT_PHYSICAL_PRODUCT_REGEX = /(耳机|蓝牙|显卡|支架|磁轴|机械键盘|电竞键盘|游戏键盘|键盘(?!垫)|充电器|数据线|头枕|尾标|车贴|汽车|狗衣服|猫衣服|宠物|升降桌|电竞桌|电竞椅|人体工学椅|工学椅|显示器|音箱|音响|麦克风|唱片机|鼠标(?!垫)|手机壳|u型枕|魔法棒|卡牌|珍藏卡|t恤|卫衣|鞋子|袜子|购物袋|帆布袋|头套|上衣|唇釉|唇彩|口红|帽子|棉拖鞋|拖鞋|护腕|挂件|钥匙扣|包包|背包|斜挎包|睡衣|牛仔裤|半身裙|夹克|眼镜|太阳镜|猫砂|猫粮|狗粮|猫玩具|滑雪面罩|发簪|发饰|抱枕|公仔|玻璃杯|玻璃马克杯)/i;

/** 强冲突一级大类：只要本店本身不在售该一级类目，直接拦截，杜绝泛主题词（如搞怪/复古/猫咪）抓出睡衣、牛仔裤、猫砂、眼镜、电竞椅、音响、滑雪面罩、发饰等 100% 驳回异类商机 */
const CONFLICT_FIRST_CATEGORIES = new Set([
  "服装", "服饰内衣", "女装", "男装", "内衣裤袜", "鞋靴", "箱包皮具",
  "美妆", "个护家清", "宠物生活", "食品饮料", "生鲜", "母婴",
  "医药健康", "滋补保健", "汽车用品", "钟表眼镜", "珠宝文玩",
  "家电", "电器", "手机通讯", "大家电", "家具", "鲜花绿植", "农资园艺",
  "酒类", "图书教育", "运动户外", "户外装备", "时尚饰品", "乐器",
]);

/** 强单一颜色限定词（按主题搜出的 POD 商品颜色各异，容易被判相关性低） */
const COLOR_LOCK_REGEX = /(土黄|金色|银色|红色|绿色|蓝色|黄色|粉色|紫色|黑色|白色|灰色|棕色|米色|咖色|橘色|橙色|青色|酒红|藏青|墨绿|浅蓝|深蓝|奶白|杏色|卡其)/;

/** 默认勾选的扶持权益：1=搜索扶持，3=上新扶持 */
const DEFAULT_PROFIT_IDS = [1, 3];

/** 强风格/主题修饰词（用于抽屉精准搜词 + 勾选前强对齐，避免英伦/法式商品误关联日系商机） */
const SPECIFIC_STYLE_GROUPS: Array<{ tag: string; searchWord: string; matchAny: string[]; conflictAny?: string[] }> = [
  { tag: "日系", searchWord: "日系", matchAny: ["日系", "日式", "和风", "浮世绘", "富士山", "樱花"], conflictAny: ["美式", "法式", "欧式", "英伦", "北欧"] },
  { tag: "日式", searchWord: "日式", matchAny: ["日系", "日式", "和风", "浮世绘", "富士山", "樱花"], conflictAny: ["美式", "法式", "欧式", "英伦", "北欧"] },
  { tag: "美式", searchWord: "美式", matchAny: ["美式", "欧美", "西部", "波普", "复古"], conflictAny: ["日系", "日式", "新中式", "国风", "中式"] },
  { tag: "法式", searchWord: "法式", matchAny: ["法式", "油画", "田园", "莫奈", "浪漫"], conflictAny: ["日系", "日式", "新中式", "国风", "中式"] },
  { tag: "欧式", searchWord: "欧式", matchAny: ["欧式", "法式", "英伦", "油画", "古典"], conflictAny: ["日系", "日式", "新中式", "国风", "中式"] },
  { tag: "北欧", searchWord: "北欧", matchAny: ["北欧", "极简", "几何", "抽象"], conflictAny: ["新中式", "国风", "古风"] },
  { tag: "新中式", searchWord: "新中式", matchAny: ["新中式", "中式", "国风", "国潮", "水墨", "山水", "禅意"] },
  { tag: "国风", searchWord: "国风", matchAny: ["国风", "国潮", "新中式", "古风", "水墨", "山水", "中国龙"] },
  { tag: "国潮", searchWord: "国潮", matchAny: ["国潮", "国风", "新中式", "中国龙", "醒狮", "水墨"] },
  { tag: "山水", searchWord: "山水", matchAny: ["山水", "水墨", "山景", "国画"] },
  { tag: "水墨", searchWord: "水墨", matchAny: ["水墨", "山水", "国画", "书法"] },
  { tag: "浮世绘", searchWord: "浮世绘", matchAny: ["浮世绘", "冲浪", "富士山", "海浪", "葛饰北斋"] },
  { tag: "中国龙", searchWord: "中国龙", matchAny: ["中国龙", "神龙", "金龙", "青龙", "龙纹"] },
];

/** 安全属性/形态词：出现在商机名里不代表品牌，但也不能盲目往标题里加 */
const SAFE_ATTR_WORDS = new Set([
  "防滑", "吸水", "速干", "加厚", "加长", "加长款", "大号", "中号", "小号", "超大号", "加大", "方形", "圆形", "长条",
  "满印", "高清", "印花", "大尺寸", "加绒", "耐磨", "易清洗", "隔水", "防油", "可机洗", "免洗", "通用款", "新款",
]);

/**
 * 判定商机名是否含「品牌/型号前缀」。
 *
 * 抖店分词会把商机名的品牌前缀（灼岩/风垫/白泽…）拆成必填词，改写时被硬塞进标题，
 * 普通印花商品挂这类商机必被判「商品与商机相关性低」。实测：灼岩/风垫 商机 10/10 全驳，
 * 纯通用词商机（国潮水墨鼠标垫）10/10 秒过。所以在选商机阶段就整条排除，而不是提交后再拉黑。
 */
/**
 * 查该商机在本地台账里的实测审核结果。
 * 用途：用真实过审率给「名字可疑」的商机翻案——「风垫电竞鼠标垫」因以未标注词开头被拦，
 * 但实测 9/10 通过（90%）；而「灼岩电竞鼠标垫」0/10。猜词表会误伤，实测数据不会。
 */
function getClueAuditRatio(clueId?: number): { passed: number; rejected: number; decided: number; ratio: number } {
  if (!clueId) return { passed: 0, rejected: 0, decided: 0, ratio: -1 };
  try {
    const rows = readDoudianLedger().filter(
      (e) => Number(e.clueId) === Number(clueId) && e.status === "submitted",
    );
    const passed = rows.filter((e) => e.auditStatus === "passed").length;
    const rejected = rows.filter((e) => e.auditStatus === "rejected").length;
    const decided = passed + rejected;
    return { passed, rejected, decided, ratio: decided > 0 ? passed / decided : -1 };
  } catch {
    return { passed: 0, rejected: 0, decided: 0, ratio: -1 };
  }
}

export function assessClueNameRisk(
  clueName: string,
  requiredWords: string[] = [],
  clueId?: number,
): { safe: boolean; reason?: string } {
  const name = String(clueName || "").trim();
  if (!name) return { safe: false, reason: "商机名为空" };

  const noise = name.match(HARDWARE_MODEL_NOISE_REGEX);
  if (noise) return { safe: false, reason: `商机含外设型号/品牌噪点词「${noise[1]}」` };

  const known = (w: string): boolean => {
    const t = String(w || "").trim();
    if (!t) return true;
    if (SAFE_GENERIC_MODIFIERS.has(t) || SAFE_ATTR_WORDS.has(t)) return true;
    if (COMMON_CATEGORY_NOUNS.some((n) => n === t || (t.length >= 2 && n.includes(t)))) return true;
    if (POD_THEME_DICT.some((d) => d === t || (t.length >= 2 && d.includes(t)))) return true;
    if (SPECIFIC_STYLE_GROUPS.some((g) => g.tag === t || g.matchAny.includes(t))) return true;
    if (/^\d/.test(t)) return true;
    return false;
  };

  const headWord = (requiredWords || [])
    .map((w) => String(w || "").trim())
    .filter((w) => w.length >= 2 && w.length <= 4 && !/^\d/.test(w))
    .find((w) => name.startsWith(w) && !known(w));

  if (headWord) {
    // 实测豁免：已有 ≥3 条审核结果且通过率 ≥50%，说明这个名字前缀并没导致驳回，放行。
    const stat = getClueAuditRatio(clueId);
    if (stat.decided >= 3 && stat.ratio >= 0.5) {
      return { safe: true };
    }
    return { safe: false, reason: `商机名以未标注品牌/型号词「${headWord}」开头` };
  }
  return { safe: true };
}

/** 高精准具体题材词（动漫/IP/强具象印花题材，优先级高于泛风格词） */
const CONCRETE_SUBJECT_THEMES = [
  "猫和老鼠", "汤姆杰瑞", "进击的巨人", "海贼王", "灌篮高手", "咒术回战", "五条悟", "死亡笔记", "库洛米",
  "火影忍者", "鬼灭之刃", "七龙珠", "龙珠", "死神", "蜡笔小新", "哆啦A梦", "宝可梦", "皮卡丘", "名侦探柯南", "柯南",
  "初音未来", "原神", "三丽鸥", "美乐蒂", "玉桂狗", "帕恰狗", "史努比", "蜘蛛侠", "蝙蝠侠", "宫崎骏", "龙猫", "千与千寻",
  "间谍过家家", "排球少年", "电锯人", "吉伊卡哇", "线条小狗", "卡皮巴拉", "水豚", "黄油小熊", "海绵宝宝", "派大星",
  "中国龙", "醒狮", "青花瓷", "敦煌", "浮世绘", "富士山", "梵高", "莫奈", "水墨", "山水",
];

const CONCRETE_SUBJECT_SET = new Set(CONCRETE_SUBJECT_THEMES);

/** 常见的 POD 印花主题/风格/图案卖点词典（零 AI 快速识别店铺高频卖点词） */
const POD_THEME_DICT = [
  ...CONCRETE_SUBJECT_THEMES,
  "国风", "新中式", "古风", "水墨画", "书法", "马到功成", "祥云", "金鱼", "锦鲤", "招财", "发财", "平安", "喜乐", "禅意", "禅坐", "打坐", "竹子", "梅花", "牡丹", "鹤",
  "海浪", "和风", "日式", "樱花", "茶园", "山景",
  "民族风", "图腾", "曼陀罗", "波西米亚", "复古", "文艺", "法式", "油画", "名画", "克莱因蓝", "抽象", "极简", "小众艺术", "插画", "版画",
  "表情包", "搞怪", "搞笑", "整蛊", "沙雕", "打工人", "摸鱼", "发疯", "暴富", "猫", "猫咪", "小猫", "柴犬", "柯基", "狗", "恐龙", "熊猫", "兔子", "蝴蝶", "爱心",
  "程序员", "码农", "极客", "速查表", "代码", "电竞", "二次元", "动漫", "赛博朋克", "星空", "宇宙", "宇航员", "露营", "咖啡", "音乐", "摇滚",
];

export interface DoudianClueBatchItemResult {
  rowIndex: number;
  productId: string;
  originalTitle: string;
  newTitle: string;
  decisionSource: "rule" | "ai";
  included: boolean;
  liveCounter?: string;
  remainingClueWords?: string[];
  note?: string;
}

export interface DoudianClueBatchResult {
  clueId: number;
  clueName: string;
  productSearchKeyword: string;
  drawerPage: number;
  dryRun: boolean;
  success: boolean;
  status: "verified" | "submitted" | "failed";
  message: string;
  totalVisibleRows: number;
  selectedCount: number;
  submittedCount: number;
  /** 因「原标题缺必填词且不能改标题」被主动跳过的件数 */
  skippedCount: number;
  aiUsed: boolean;
  aiCallsUsed: number;
  aiCallsSaved: number;
  /** 该商机的完整必填词表 */
  requiredWords?: string[];
  /** 去掉可省略风格词后的真必填词 */
  hardRequiredWords?: string[];
  /** 可省略的风格/修饰词 */
  optionalRequiredWords?: string[];
  /** 因「缺必填词且不能改标题」被跳过的明细 */
  skippedDetails?: Array<{ productId: string; originalTitle: string; reason: string }>;
  /** 商机卡片命中路径：空=默认带 profitIds 即命中；noProfitIds/clueIdOnly=降级后命中 */
  cardFallback?: string;
  items: DoudianClueBatchItemResult[];
}

export interface DiscoveredSafeClue {
  clueId: number;
  clueName: string;
  productSearchKeyword: string;
  requiredWords: string[];
  profitNames: string[];
  categoryPath: string;
  searchCount?: number;
  searchHeatRange?: string;
  gmvGrowthRange?: string;
  reason: string;
}

/**
 * 从本店在售商品中自动统计：
 * 1. 高频 POD 卖点/主题词（如 新中式/国风/浮世绘/山水/表情包）
 * 2. 本店真实主力品类词（如 鼠标垫/马克杯/地垫）与真实类目白名单（防搜到女装/袜子/沙发垫等非本店类目商机）
 */
export async function extractStorePodProfile(params: {
  profileId?: string;
  samplePages?: number;
  pageSize?: number;
  maxThemes?: number;
}): Promise<{
  themes: Array<{ keyword: string; count: number }>;
  storeCategories: Array<{ leafName: string; searchNoun: string; categoryId: number; firstCat: string; count: number }>;
  allowedCategoryIds: number[];
  allowedSecondCats: string[];
  allowedLeafWords: string[];
}> {
  const samplePages = Math.min(5, Math.max(1, Number(params.samplePages) || 2));
  const pageSize = Math.min(50, Math.max(10, Number(params.pageSize) || 30));
  const maxThemes = Math.min(15, Math.max(3, Number(params.maxThemes) || 8));

  const themeFreq = new Map<string, number>();
  const catFreq = new Map<number, { leafName: string; searchNoun: string; categoryId: number; firstCat: string; count: number }>();
  const secondCats = new Set<string>();
  const leafWords = new Set<string>();

  const mapLeafToSearchNoun = (leaf: string): string => {
    if (/鼠标垫|腕垫/.test(leaf)) return "鼠标垫";
    if (/马克杯|陶瓷杯|咖啡杯/.test(leaf)) return "马克杯";
    if (/防滑垫|地垫|门垫|脚垫/.test(leaf)) return "地垫";
    return leaf.split(/[\/、]/).find((s) => s.length >= 2 && s.length <= 6) || leaf;
  };

  const firstRes = await fetchDoudianStoreProducts({
    profileId: params.profileId,
    page: 1,
    pageSize,
  });
  const totalPages = Math.max(1, Math.ceil((firstRes.total || firstRes.products.length) / pageSize));
  const targetPages = [1];
  for (const cp of [5, 15, 30]) {
    if (cp <= totalPages && !targetPages.includes(cp) && targetPages.length < Math.max(samplePages, 4)) {
      targetPages.push(cp);
    }
  }
  if (targetPages.length === 1 && totalPages >= 2) {
    targetPages.push(2);
  }

  for (let idx = 0; idx < targetPages.length; idx++) {
    const p = targetPages[idx];
    let res = firstRes;
    if (idx > 0) {
      try {
        res = await fetchDoudianStoreProducts({
          profileId: params.profileId,
          page: p,
          pageSize,
        });
      } catch {
        continue;
      }
    }
    for (const prod of res.products) {
      const title = String(prod.productTitle || "");
      if (title) {
        const hitInTitle = new Set<string>();
        for (const theme of POD_THEME_DICT) {
          if (title.includes(theme) && !hitInTitle.has(theme)) {
            hitInTitle.add(theme);
            themeFreq.set(theme, (themeFreq.get(theme) || 0) + 1);
          }
        }
      }
      const parts = String(prod.categoryPath || "").split(">").map((s) => s.trim()).filter(Boolean);
      const firstCat = parts[0] || "";
      const secondCat = parts[1] || "";
      const leafName = parts[parts.length - 1] || "";
      if (secondCat) secondCats.add(secondCat);
      if (leafName) {
        leafName.split(/[\/、]/).forEach((w) => { if (w.length >= 2) leafWords.add(w); });
        const searchNoun = mapLeafToSearchNoun(leafName);
        if (searchNoun) leafWords.add(searchNoun);
        if (prod.categoryId) {
          const prev = catFreq.get(prod.categoryId);
          if (prev) prev.count++;
          else catFreq.set(prod.categoryId, { leafName, searchNoun, categoryId: prod.categoryId, firstCat, count: 1 });
        }
      }
    }
    if (res.products.length < pageSize) break;
  }

  // 具体题材词（如猫和老鼠/进击的巨人/海贼王/中国龙/水墨）优先于泛风格词（插画/电竞/小众艺术）
  const themes = Array.from(themeFreq.entries())
    .map(([keyword, count]) => ({ keyword, count }))
    .sort((a, b) => {
      const scoreA = a.count * (CONCRETE_SUBJECT_SET.has(a.keyword) ? 3 : 1);
      const scoreB = b.count * (CONCRETE_SUBJECT_SET.has(b.keyword) ? 3 : 1);
      return scoreB - scoreA;
    })
    .slice(0, maxThemes);

  const storeCategories = Array.from(catFreq.values()).sort((a, b) => b.count - a.count);
  return {
    themes,
    storeCategories,
    allowedCategoryIds: storeCategories.map((c) => c.categoryId),
    allowedSecondCats: Array.from(secondCats),
    allowedLeafWords: Array.from(leafWords),
  };
}

export async function executeDoudianClueBatchAssociate(params: {
  profileId?: string;
  clueId?: number;
  clueName: string;
  requiredWords?: string[];
  productSearchKeyword?: string;
  batchSize?: number;
  drawerPage?: number;
  aiMode?: DoudianAiMode;
  dryRun?: boolean;
  skipAlreadyAssociated?: boolean;
  /** 同一商品最多挂几个不同商机（0=不限） */
  maxCluesPerProduct?: number;
  /** 宽松模式：不再因「疑似品牌前缀」整条跳过商机（只挡硬件型号噪点） */
  relaxed?: boolean;
}): Promise<DoudianClueBatchResult> {
  const clueName = String(params.clueName || "").trim();
  if (!clueName) throw new Error("请提供商机名称 clueName");

  const productSearchKeyword = String(params.productSearchKeyword || "").trim();
  const batchSize = Math.min(20, Math.max(1, Number(params.batchSize) || 10));
  const drawerPage = Math.max(1, Number(params.drawerPage) || 1);
  const requiredStyleRules = SPECIFIC_STYLE_GROUPS.filter((g) => clueName.includes(g.tag)).map((g) => ({
    matchAny: g.matchAny,
    conflictAny: g.conflictAny || [],
  }));
  const dryRun = params.dryRun !== false;
  const skipAlreadyAssociated = params.skipAlreadyAssociated !== false;
  const aiMode: DoudianAiMode = params.aiMode || "smart";

  const { pageIndex, profileId } = await ensureDoudianPageIndex(params.profileId);

  let clueId = Number(params.clueId || 0);
  let requiredWords = Array.isArray(params.requiredWords)
    ? params.requiredWords.map((w) => String(w || "").trim()).filter(Boolean)
    : [];

  if (!clueId || requiredWords.length === 0) {
    const meta = await runBrowserScript<{ clueId: number; requiredWords: string[] }>(
      profileId,
      pageIndex,
      `return await page.evaluate(async ({ clueName, initClueId }) => {
        let cid = initClueId || 0;
        if (!cid) {
          const r = await fetch('/api/commop/business_chance_center/clue/common/real_time_list', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              condition: {
                clue_info: clueName,
                recently_created: false,
                sort: { sort_direction: 1, sort_field: 'CLUE_INDICATOR_SCORE' },
                category_qualification: false,
                category_clue_auto_submit: false,
                tag_id_list: [],
                profit_id_list: [],
                hit_clue_label_ext: true
              },
              clue_type: '',
              clue_type_new: 10,
              page: { page_size: 5, current: 1 },
              terminal_type: 0,
              source: 'business_center'
            })
          });
          const j = await r.json().catch(() => null);
          const list = Array.isArray(j?.data) ? j.data : [];
          const matched = list.find((x) => String(x?.clue_detail?.name || x?.name || '') === clueName) || list[0];
          cid = Number(matched?.clue_detail?.clue_id || matched?.clue_id || 0);
        }
        let words = [];
        if (cid) {
          const pr = await fetch('/api/commop/business_chance_center/clue/query_participle', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ clue_id: cid })
          });
          const pj = await pr.json().catch(() => null);
          if (Array.isArray(pj?.data)) words = pj.data.map(String).filter(Boolean);
        }
        return { clueId: cid, requiredWords: words };
      }, { clueName: ${JSON.stringify(clueName)}, initClueId: ${clueId} });`,
      25_000,
    );
    if (meta?.clueId) clueId = meta.clueId;
    if (Array.isArray(meta?.requiredWords) && meta.requiredWords.length > 0) {
      requiredWords = sanitizeClueRequiredWords(meta.requiredWords);
    }
  }

  // 品牌/型号前缀商机在源头排除：这类商机的必填词会被硬塞进标题，实质是"蹭品牌"，机审必驳。
  // 宽松模式只挡硬件型号噪点词，其余商机先跑起来（通过率靠审核巡检事后回收）。
  const relaxedMode = params.relaxed !== false;
  const clueRisk = assessClueNameRisk(clueName, requiredWords, clueId);
  const clueBlocked = relaxedMode
    ? HARDWARE_MODEL_NOISE_REGEX.test(clueName)
    : !clueRisk.safe;
  if (clueBlocked) {
    return {
      clueId,
      clueName,
      productSearchKeyword,
      drawerPage,
      dryRun,
      success: false,
      status: "failed",
      message: `商机不可用已跳过：${clueRisk.reason || "商机含外设硬件型号/品牌噪点词"}`,
      totalVisibleRows: 0,
      selectedCount: 0,
      submittedCount: 0,
      skippedCount: 0,
      aiUsed: false,
      aiCallsUsed: 0,
      aiCallsSaved: 0,
      items: [],
    };
  }

  // 平台分词全集里混有可省略的风格词（国潮/国风…），直接「全部命中」会过度拦截。
  // 这里收敛出「真必填词」用于「不能改标题」时的跳过判定；改写标题仍用完整词表。
  const hardWordsInfo = inferHardRequiredWords(clueId, requiredWords, clueName);

  const ledger = readDoudianLedger(profileId);
  const sameClue = (e: { clueId?: number; clueName?: string }): boolean =>
    clueId > 0 ? Number(e.clueId) === clueId : String(e.clueName || "") === clueName;
  // 去重口径 = 「该商品 × 该商机」而不是「该商品」：
  // 同一件商品可以同时挂多个不同商机（多报多中），只有同一商机下不重复报名。
  const submittedProdIds = skipAlreadyAssociated
    ? Array.from(new Set(ledger.filter((e) => e.status === "submitted" && sameClue(e)).map((e) => e.productId)))
    : [];
  // 商品侧软上限：同一商品最多挂 N 个不同商机（0=不限），防止单商品被反复报名触发平台风控。
  const maxCluesPerProduct = Math.max(0, Number(params.maxCluesPerProduct) || 0);
  if (maxCluesPerProduct > 0) {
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
    for (const [pid, set] of cluesByProd) {
      if (set.size >= maxCluesPerProduct && !set.has(clueId)) submittedProdIds.push(pid);
    }
  }

  // 提取商机对应的目标产品族（仅当商机明确指向具体物理品类时约束抽屉选品，泛周边/桌搭/礼物商机允许跨产品关联）
  const detectProductFamily = (text: string): string => {
    if (/(鼠标垫|桌垫|键盘垫|电脑垫)/.test(text)) return "mousepad";
    if (/(挂画|装饰画|墙画|晶瓷画|油画框)/.test(text)) return "poster";
    if (/(马克杯|陶瓷杯|咖啡杯|水杯|保温杯)/.test(text)) return "mug";
    if (/(地垫|门垫|脚垫|防滑垫|地毯)/.test(text)) return "mat";
    if (/(毛毯|盖毯|沙发毯|午睡毯|法兰绒毯)/.test(text)) return "blanket";
    return "";
  };
  const targetClueFamily = detectProductFamily(clueName);

  const openAndSelectScript = `
    const target = ${JSON.stringify({
      clueName,
      productSearchKeyword,
      batchSize,
      drawerPage,
      submittedProdIds,
      requiredStyleRules,
      requiredWords,
      hardRequiredWords: hardWordsInfo.hard,
      targetClueFamily,
    })};

    const searchBase = ${JSON.stringify(DOUDIAN_SEARCH_URL)};
    // 默认带扶持权益筛选 profitIds=[1,3]；找不到卡片时逐级降级为「不带 profitIds」的商机页
    const searchUrl = searchBase + '?clueChannel=bu_all&clueId=' + encodeURIComponent(target.clueName) + '&profitIds=' + encodeURIComponent(${JSON.stringify(DEFAULT_PROFIT_IDS.join(','))});
    const findCardRect = async (strict, timeoutMs) => {
      await page.waitForSelector('[class*="cardContainer"]', { timeout: timeoutMs }).catch(() => null);
      await page.waitForTimeout(200);
      return await page.evaluate(({ clueName, strict }) => {
        const cards = Array.from(document.querySelectorAll('[class*="cardContainer"]'));
        let matched = cards.find((el) => el.innerText.includes(clueName));
        // 全量商机页必须严格按名称命中，绝不退化成点第一张卡片（会关联到错误商机）
        if (!matched && !strict && cards.length > 0) matched = cards[0];
        if (!matched) return null;
        const r = matched.getBoundingClientRect();
        return { x: r.x, y: r.y, w: r.width, h: r.height };
      }, { clueName: target.clueName, strict: !!strict });
    };
    const gotoQuiet = async (url, timeoutMs) => {
      try {
        await page.goto(url, { waitUntil: 'commit', timeout: timeoutMs });
      } catch (e) {
        if (!String(e?.message || e).includes('ERR_ABORTED') || !page.url().includes('NewBusinessCenter/search')) throw e;
      }
    };

    await gotoQuiet(searchUrl, 25000);
    let cardRect = await findCardRect(false, 8000);
    let cardFallback = '';
    if (!cardRect) {
      // 不带 profitIds 的商机页：平台返回的商机卡片更多，更容易命中目标商机
      await gotoQuiet(searchBase + '?clueChannel=bu_all', 20000);
      cardRect = await findCardRect(true, 6000);
      if (cardRect) cardFallback = 'noProfitIds';
    }
    if (!cardRect) {
      // 末级兜底：不带 profitIds、按 clueId 定向
      await gotoQuiet(searchBase + '?clueChannel=bu_all&clueId=' + encodeURIComponent(target.clueName), 20000);
      cardRect = await findCardRect(false, 6000);
      if (cardRect) cardFallback = 'clueIdOnly';
    }
    if (!cardRect) {
      return { ok: false, message: '商机搜索页未找到商机卡片：' + target.clueName };
    }

    // 防止客户端注入的环境浮标（#__yishe_browser_automation_profile_badge）遮挡抽屉右下角按钮拦截点击
    await page.evaluate(() => {
      const badge = document.getElementById('__yishe_browser_automation_profile_badge');
      if (badge) badge.style.pointerEvents = 'none';
    }).catch(() => {});
    await page.mouse.click(cardRect.x + cardRect.w / 2, cardRect.y + Math.min(80, cardRect.h / 3));
    const assocBtn = page.locator('.aurora-drawer-content-wrapper button').filter({ hasText: '关联商品' }).first();
    const assocVisible = await assocBtn.waitFor({ state: 'visible', timeout: 8000 }).then(() => true).catch(() => false);
    if (!assocVisible) {
      return { ok: false, message: '商机详情抽屉中未找到「关联商品」按钮' };
    }
    await assocBtn.click({ force: true });

    const drawer = page.locator('.aurora-drawer-content-wrapper').last();
    const searchInput = drawer.locator('input[placeholder*="商品名称"]').first();
    const searchVisible = await searchInput.waitFor({ state: 'visible', timeout: 8000 }).then(() => true).catch(() => false);
    if (!searchVisible) {
      return { ok: false, message: '关联商品抽屉未找到商品搜索框' };
    }

    if (target.productSearchKeyword) {
      await searchInput.fill(target.productSearchKeyword);
      await drawer.locator('button').filter({ hasText: '查询' }).first().click();
      await page.waitForTimeout(1000);
    } else {
      await page.waitForTimeout(700);
    }

    if (target.drawerPage > 1) {
      for (let p = 1; p < target.drawerPage; p++) {
        const nextBtn = drawer.locator('li[title*="下一页"], button[aria-label*="next"], [class*="pagination-next"]').first();
        if (await nextBtn.count() === 0) break;
        const disabled = await nextBtn
          .evaluate((el) => el.getAttribute('aria-disabled') === 'true' || String(el.className || '').includes('disabled') || !!el.disabled)
          .catch(() => true);
        if (disabled) break;
        await nextBtn.click();
        await page.waitForTimeout(900);
      }
    }

    const scanRes = await page.evaluate(({ submittedList, styleRules, searchKw, clueFamily }) => {
      const skipSet = new Set(submittedList || []);
      const rules = Array.isArray(styleRules) ? styleRules : [];
      const kw = String(searchKw || '').trim();
      const isGenericCatKw = /^(鼠标垫|地垫|门垫|脚垫|马克杯|咖啡杯|杯子|防滑垫)$/.test(kw);
      const familyReMap = {
        mousepad: /(鼠标垫|桌垫|键盘垫|电脑垫)/,
        poster: /(挂画|装饰画|墙画|晶瓷画|油画)/,
        mug: /(马克杯|陶瓷杯|咖啡杯|水杯|茶杯)/,
        mat: /(地垫|门垫|脚垫|防滑垫|地毯)/,
        blanket: /(毛毯|盖毯|沙发毯|午睡毯|法兰绒)/,
      };
      const familyRe = clueFamily ? familyReMap[clueFamily] : null;
      const d = Array.from(document.querySelectorAll('.aurora-drawer-content-wrapper')).pop();
      if (!d) return { totalVisibleRows: 0, candidates: [] };
      const trs = Array.from(d.querySelectorAll('tbody tr')).filter((tr) => tr.querySelector('input[type="checkbox"]'));
      const candidates = [];
      trs.forEach((tr, idx) => {
        const cb = tr.querySelector('input[type="checkbox"]');
        if (!cb || cb.disabled || cb.getAttribute('aria-disabled') === 'true') return;
        const wrapper = cb.closest('[class*="checkbox"]');
        if (wrapper && String(wrapper.className || '').includes('disabled')) return;
        const txt = (tr.innerText || '').trim();
        if (/已关联|已报名|已提报|暂不支持|不可关联/.test(txt)) return;
        // 商机明确指定了具体物理品类时（如鼠标垫/装饰画/马克杯），抽屉里只选同族商品，杜绝跨大类被判「类目不匹配」；
        // 泛周边/桌搭/礼物类商机（clueFamily 为空）允许跨产品关联
        if (familyRe && !familyRe.test(txt)) return;
        if (kw.length >= 2 && !isGenericCatKw && !txt.includes(kw)) return;
        for (const rule of rules) {
          if (Array.isArray(rule.conflictAny) && rule.conflictAny.some((w) => txt.includes(w))) return;
          if (Array.isArray(rule.matchAny) && rule.matchAny.length > 0 && !rule.matchAny.some((w) => txt.includes(w))) return;
        }
        const idMatch = txt.match(/ID[：:\\s]*(\\d{10,25})/) || txt.match(/\\b(3\\d{17,19})\\b/);
        const productId = idMatch ? idMatch[1] : ('row-' + idx);
        if (skipSet.has(productId)) return;
        candidates.push({ rowIndex: idx, productId });
      });
      return { totalVisibleRows: trs.length, candidates };
    }, { submittedList: target.submittedProdIds, styleRules: target.requiredStyleRules, searchKw: target.productSearchKeyword, clueFamily: target.targetClueFamily });

    if (!scanRes.candidates || scanRes.candidates.length === 0) {
      const cancelBtn = drawer.locator('button').filter({ hasText: '取消' }).first();
      if (await cancelBtn.count() > 0) await cancelBtn.click().catch(() => {});
      return { ok: false, message: '抽屉当前页无可勾选的未关联商品', totalVisibleRows: scanRes.totalVisibleRows };
    }

    const chosen = scanRes.candidates.slice(0, target.batchSize);
    const selectedItems = [];
    const skippedItems = [];
    const reqWords = (Array.isArray(target.hardRequiredWords) && target.hardRequiredWords.length > 0
      ? target.hardRequiredWords
      : (Array.isArray(target.requiredWords) ? target.requiredWords : [])).filter(Boolean);
    const rowsLocator = drawer.locator('tbody tr').filter({ has: page.locator('input[type="checkbox"]') });

    for (const c of chosen) {
      const rowLoc = rowsLocator.nth(c.rowIndex);
      // 先只读判断这一行能不能提交，绝不「先全部勾上再逐个反勾选」。
      // 旧写法 10 件全勾 → 10 件全取消，界面上就是「都选中了又被取消」，还白点 20 次、白等 6 秒。
      const pre = await rowLoc.evaluate((tr) => {
        const input = tr.querySelector('textarea, input[type="text"]');
        let title = input ? String(input.value || '').trim() : '';
        if (!title) {
          const lines = (tr.innerText || '').split(/\\n+/).map((s) => s.trim()).filter(Boolean);
          const titleLine = lines.find((l) => !/^ID[：:]/i.test(l) && !/^[¥￥]?\\d+(\\.\\d+)?$/.test(l) && l.length >= 6);
          title = titleLine || lines[0] || '';
        }
        return { hasInput: !!input, title };
      }).catch(() => ({ hasInput: false, title: '' }));

      // 没有标题输入框 + 原标题缺商机必填词 = 页面实时校验必不过，直接不勾选（也不产生驳回）。
      if (!pre.hasInput && reqWords.length > 0) {
        const lower = String(pre.title).toLowerCase();
        const missing = reqWords.filter((w) => !lower.includes(String(w).toLowerCase()));
        if (missing.length > 0) {
          skippedItems.push({
            rowIndex: c.rowIndex,
            productId: c.productId,
            originalTitle: pre.title,
            reason: '原标题缺「' + missing.join('、') + '」且不能改标题',
          });
          continue;
        }
      }

      const cb = rowLoc.locator('input[type="checkbox"]').first();
      await cb.click({ force: true });
      await page.waitForTimeout(120);
      const isChecked = await cb.isChecked().catch(() => false);
      if (!isChecked) {
        continue;
      }
      // 与 fill 阶段统一口径：DOM 里有输入框就算可改标题。
      // 旧写法用 waitFor visible + 800ms，输入框异步渲染时会把整批行误判成「不能改标题」。
      const hasInput = (await rowLoc.locator('textarea, input[type="text"]').first().count()) > 0;
      selectedItems.push({
        rowIndex: c.rowIndex,
        productId: c.productId,
        originalTitle: pre.title,
        needsTitleEdit: hasInput
      });
    }

    if (selectedItems.length === 0) {
      const cancelBtn = drawer.locator('button').filter({ hasText: '取消' }).first();
      if (await cancelBtn.count() > 0) await cancelBtn.click().catch(() => {});
      return {
        ok: false,
        message: skippedItems.length > 0
          ? '抽屉当前页无可勾选的未关联商品（' + skippedItems.length + ' 件因原标题缺必填词且不能改标题被跳过）'
          : '抽屉当前页无可勾选的未关联商品',
        totalVisibleRows: scanRes.totalVisibleRows,
        selectedItems: [],
        skippedItems
      };
    }

    return { ok: true, totalVisibleRows: scanRes.totalVisibleRows, selectedItems, skippedItems, cardFallback };
  `;

  let activePageIndex = pageIndex;
  let activeProfileId = profileId;
  let stepA: {
    ok: boolean;
    message?: string;
    totalVisibleRows?: number;
    selectedItems?: Array<{ rowIndex: number; productId: string; originalTitle: string; needsTitleEdit: boolean }>;
    skippedItems?: Array<{ rowIndex: number; productId: string; originalTitle: string; reason: string }>;
    cardFallback?: string;
  };
  try {
    stepA = await runBrowserScript(activeProfileId, activePageIndex, openAndSelectScript, 50_000);
  } catch (err: any) {
    if (/Target page, context or browser has been closed|Target crashed|Page crashed/i.test(String(err?.message || err))) {
      const fresh = await ensureDoudianPageIndex(params.profileId, true);
      activePageIndex = fresh.pageIndex;
      activeProfileId = fresh.profileId;
      stepA = await runBrowserScript(activeProfileId, activePageIndex, openAndSelectScript, 50_000);
    } else {
      throw err;
    }
  }

  const skippedDiagnostics = (stepA?.skippedItems || []).slice(0, 20).map((sk) => ({
    productId: sk.productId,
    originalTitle: (sk.originalTitle || "").slice(0, 80),
    reason: sk.reason,
  }));

  if (!stepA?.ok || !stepA.selectedItems || stepA.selectedItems.length === 0) {
    return {
      clueId,
      clueName,
      productSearchKeyword,
      drawerPage,
      dryRun,
      success: false,
      status: "failed",
      message: stepA?.message || "未能勾选任何商品",
      totalVisibleRows: Number(stepA?.totalVisibleRows || 0),
      selectedCount: 0,
      submittedCount: 0,
      skippedCount: skippedDiagnostics.length,
      aiUsed: false,
      aiCallsUsed: 0,
      aiCallsSaved: 0,
      requiredWords,
      hardRequiredWords: hardWordsInfo.hard,
      optionalRequiredWords: hardWordsInfo.optional,
      skippedDetails: skippedDiagnostics,
      cardFallback: stepA?.cardFallback || "",
      items: [],
    };
  }

  const itemsNeedingEdit = stepA.selectedItems.filter((s) => s.needsTitleEdit);
  const directSelectCount = stepA.selectedItems.length - itemsNeedingEdit.length;

  const rewriteRes =
    itemsNeedingEdit.length > 0
      ? await rewriteTitlesBatchForClue({
          clueName,
          requiredWords,
          items: itemsNeedingEdit.map((s) => ({
            productId: s.productId,
            originalTitle: s.originalTitle,
          })),
          aiMode,
        })
      : { results: [], aiUsed: false, aiCallsUsed: 0, aiCallsSaved: directSelectCount };

  // 页面实时校验只认「商机词是否全部出现在标题里」，不区分内部主/次必填词。
  // 放量口径下不再用安全词白名单卡死（上一版白名单几乎必然拦住页面商机词 → 校验不过 → 提交按钮禁用 → 0 提交）。
  // 改为：页面显示的商机词全部补进标题；页面词解析不到时退回商机池原始必填词兜底。
  const clueWordsFallback = Array.from(
    new Set((requiredWords || []).map((w) => String(w).trim()).filter(Boolean)),
  );

  const fillPayload = stepA.selectedItems.map((s) => {
    if (!s.needsTitleEdit) {
      return {
        rowIndex: s.rowIndex,
        productId: s.productId,
        originalTitle: s.originalTitle,
        newTitle: s.originalTitle,
        needsTitleEdit: false,
        clueWords: clueWordsFallback,
        decisionSource: "rule" as const,
      };
    }
    const rw = rewriteRes.results.find((r) => r.productId === s.productId);
    return {
      rowIndex: s.rowIndex,
      productId: s.productId,
      originalTitle: s.originalTitle,
      newTitle: rw ? rw.newTitle : s.originalTitle,
      needsTitleEdit: true,
      clueWords: clueWordsFallback,
      decisionSource: rw ? rw.decisionSource : ("rule" as const),
    };
  });

  const fillAndSubmitScript = `
    const fillItems = ${JSON.stringify(fillPayload)};
    const dryRun = ${JSON.stringify(dryRun)};
    const drawer = page.locator('.aurora-drawer-content-wrapper').last();
    const rowsLocator = drawer.locator('tbody tr').filter({ has: page.locator('input[type="checkbox"]') });

    // 抖店标题上限按「权重」算：中文/全角计 2，ASCII 计 1，上限 60。
    // 旧写法用 JS 字符串 .length（字符数）判断，中文标题 30 多字就能漏过 → 页面 62/60 → 整批被取消。
    const W = (s) => { let w = 0; for (const c of String(s || '')) w += c.charCodeAt(0) <= 127 ? 1 : 2; return w; };
    const LIMIT = 58; // 留 2 权重余量，抵消页面计数口径差异
    // 把一组页面商机词压成「最短必含串」：互相包含的词只留最长的，避免重复拼接撑爆上限
    const minCover = (words) => {
      const ws = Array.from(new Set((words || []).map((w) => String(w || '').trim()).filter(Boolean)))
        .sort((a, b) => b.length - a.length);
      const out = [];
      for (const w of ws) if (!out.some((m) => m.toLowerCase().includes(w.toLowerCase()))) out.push(w);
      return out;
    };

    let filledAny = false;
    // 读页面每行：当前标题 + 仍未被标题覆盖的「商机词」。
    // 抖店的实时校验只认「商机词是否全部出现在标题里」，与我们内部的硬/软必填词划分无关。
    const rowClueInfo = await page.evaluate(() => {
      const d = Array.from(document.querySelectorAll('.aurora-drawer-content-wrapper')).pop();
      const trs = d ? Array.from(d.querySelectorAll('tbody tr')).filter((tr) => tr.querySelector('input[type="checkbox"]')) : [];
      return trs.map((tr) => {
        const labels = Array.from(tr.querySelectorAll('[class*="hotWordName"]'));
        const labelEl = labels.find((el) => el.textContent.trim() === '商机词');
        const words = [];
        if (labelEl && labelEl.parentElement) {
          Array.from(labelEl.parentElement.querySelectorAll('[class*="singleHotWordBtn"], [class*="HotWordListBtn"]')).forEach((b) => {
            const t = b.textContent.trim();
            if (t) words.push(t);
          });
        }
        const input = tr.querySelector('textarea, input[type="text"]');
        return { words, title: input ? String(input.value || '') : '' };
      });
    });

    for (const item of fillItems) {
      const rowLoc = rowsLocator.nth(item.rowIndex);
      const titleInput = rowLoc.locator('textarea, input[type="text"]').first();
      const hasInput = (await titleInput.count()) > 0;
      const info = rowClueInfo[item.rowIndex] || { words: [], title: '' };
      const currentTitle = hasInput ? ((await titleInput.inputValue().catch(() => '')) || info.title) : info.title;
      // needsTitleEdit=true 的行最终会用 newTitle 覆盖，所以缺词判断要基于 newTitle
      const baseTitle = item.needsTitleEdit ? String(item.newTitle || currentTitle) : currentTitle;
      // 以页面显示的商机词为准；页面词标签解析不到时，退回商机池原始必填词兜底，保证实时校验能过
      const wanted = (Array.isArray(info.words) && info.words.length > 0)
        ? info.words
        : (Array.isArray(item.clueWords) ? item.clueWords : []);
      const must = minCover(wanted);

      // 1) 先补齐所有页面商机词
      let finalTitle = String(baseTitle);
      const lower = finalTitle.toLowerCase();
      const missing = must.filter((w) => !lower.includes(w.toLowerCase()));
      if (missing.length > 0) finalTitle = finalTitle + missing.join('');

      // 2) 超权重不再直接取消勾选（旧行为 = 整批 0 提交），而是就地压缩：
      //    优先保留原标题前半段核心关键词，把商机词追加在标题末尾，把 62/60 这类行救成可提交行。
      if (W(finalTitle) > LIMIT) {
        const src = String(currentTitle || item.originalTitle || '');
        let suffixWords = must.filter((w) => !src.toLowerCase().includes(w.toLowerCase()));
        if (suffixWords.length === 0) suffixWords = must;
        for (let pass = 0; pass < 2; pass++) {
          const suffixStr = suffixWords.join('');
          const budget = LIMIT - W(suffixStr);
          if (budget <= 0) break;
          let kept = '';
          for (const c of src) {
            if (W(kept + c) > budget) break;
            kept += c;
          }
          const cand = (kept + suffixStr).trim();
          const missAfter = must.filter((w) => !cand.toLowerCase().includes(w.toLowerCase()));
          if (missAfter.length === 0) {
            finalTitle = cand;
            break;
          }
          suffixWords = minCover(suffixWords.concat(missAfter));
        }
      }

      // 3) 最终仍不合规、或压根没有输入框，才放弃这一行（其余行保持勾选）
      const stillMissing = must.filter((w) => !finalTitle.toLowerCase().includes(w.toLowerCase()));
      if (!hasInput || W(finalTitle) > 60 || stillMissing.length > 0) {
        const cb = rowLoc.locator('input[type="checkbox"]').first();
        if (await cb.isChecked().catch(() => false)) await cb.click({ force: true }).catch(() => {});
        item.needsTitleEdit = false;
        continue;
      }

      item.newTitle = finalTitle;
      if (hasInput && finalTitle !== currentTitle) {
        await titleInput.fill(finalTitle);
        item.needsTitleEdit = true;
        filledAny = true;
      } else if (!hasInput) {
        item.needsTitleEdit = false;
      }
    }
    if (filledAny) {
      await page.waitForTimeout(450);
    } else {
      await page.waitForTimeout(120);
    }

    const rowStates = await page.evaluate((items) => {
      const d = Array.from(document.querySelectorAll('.aurora-drawer-content-wrapper')).pop();
      const trs = d ? Array.from(d.querySelectorAll('tbody tr')).filter((tr) => tr.querySelector('input[type="checkbox"]')) : [];
      return items.map((item) => {
        const tr = trs[item.rowIndex];
        if (!tr) return { rowIndex: item.rowIndex, ok: false, liveCounter: '', remainingClueWords: ['行丢失'] };
        const cb = tr.querySelector('input[type="checkbox"]');
        const stillChecked = !!(cb && cb.checked);
        if (!item.needsTitleEdit) {
          // 原标题也可能超页面字数上限，统一读 counter 判定，别把「仍勾着」当成「校验通过」
          const cEl = tr.querySelector('[class*="TextCount"], [class*="Count"]');
          const lc = cEl ? cEl.textContent.trim() : '';
          const over = /^(\\d+)\\/(\\d+)$/.test(lc)
            ? (Number(lc.split('/')[0]) > Number(lc.split('/')[1]))
            : false;
          return { rowIndex: item.rowIndex, ok: stillChecked && !over, liveCounter: lc, remainingClueWords: [] };
        }
        const counterEl = tr.querySelector('[class*="TextCount"], [class*="Count"]');
        const liveCounter = counterEl ? counterEl.textContent.trim() : '';
        const hotWordLabels = Array.from(tr.querySelectorAll('[class*="hotWordName"]')).map((el) => el.textContent.trim());
        const remainingClueWords = [];
        if (hotWordLabels.includes('商机词')) {
          const labelEl = Array.from(tr.querySelectorAll('[class*="hotWordName"]')).find((el) => el.textContent.trim() === '商机词');
          const container = labelEl?.parentElement;
          if (container) {
            Array.from(container.querySelectorAll('[class*="singleHotWordBtn"], [class*="HotWordListBtn"]')).forEach((b) => {
              const t = b.textContent.trim();
              if (t) remainingClueWords.push(t);
            });
          }
        }
        const overLimit = /^(\\d+)\\/(\\d+)$/.test(liveCounter)
          ? (Number(liveCounter.split('/')[0]) > Number(liveCounter.split('/')[1]))
          : false;
        return { rowIndex: item.rowIndex, ok: stillChecked && !overLimit && remainingClueWords.length === 0, liveCounter, remainingClueWords };
      });
    }, fillItems);

    let includedCount = 0;
    for (const rs of rowStates) {
      if (!rs.ok) {
        const rowLoc = rowsLocator.nth(rs.rowIndex);
        const cb = rowLoc.locator('input[type="checkbox"]').first();
        if (await cb.isChecked().catch(() => false)) {
          await cb.click({ force: true }).catch(() => {});
          await page.waitForTimeout(80);
        }
      } else {
        includedCount++;
      }
    }
    await page.waitForTimeout(150);

    // 按钮文案常带件数/空格（如「保存并提交 (3)」），精确锚点会漏匹配 → 误报「按钮不可用」
    let submitBtn = drawer.locator('button').filter({ hasText: /保存并提交|提交|确认提交|确认关联/ }).first();
    if (await submitBtn.count() === 0) {
      submitBtn = drawer.locator('button').filter({ hasText: /确定|确认|保存/ }).last();
    }
    const submitEnabled = (await submitBtn.count() > 0) && !(await submitBtn.isDisabled().catch(() => true));

    if (includedCount === 0 || !submitEnabled) {
      const failedRows = rowStates
        .filter((rs) => !rs.ok)
        .slice(0, 3)
        .map((rs) =>
          '行' + rs.rowIndex +
          (rs.remainingClueWords && rs.remainingClueWords.length ? '缺商机词[' + rs.remainingClueWords.join('/') + ']' : '') +
          (rs.liveCounter ? ' 字数' + rs.liveCounter : '')
        )
        .join('；');
      const cancelBtn = drawer.locator('button').filter({ hasText: '取消' }).first();
      if (await cancelBtn.count() > 0) await cancelBtn.click().catch(() => {});
      return {
        ok: false,
        status: 'failed',
        message: includedCount === 0
          ? '所有勾选行均未通过页面实时校验' + (failedRows ? '（' + failedRows + '）' : '')
          : '前端「保存并提交/提交」按钮不可用',
        rowStates,
        includedCount
      };
    }

    if (dryRun) {
      const cancelBtn = drawer.locator('button').filter({ hasText: '取消' }).first();
      if (await cancelBtn.count() > 0) await cancelBtn.click().catch(() => {});
      await page.waitForTimeout(150);
      return {
        ok: true,
        status: 'verified',
        message: '批量模拟校验通过（已取消，未提交）',
        rowStates,
        includedCount
      };
    }

    await page.evaluate(() => {
      const badge = document.getElementById('__yishe_browser_automation_profile_badge');
      if (badge) badge.style.pointerEvents = 'none';
    }).catch(() => {});
    await submitBtn.click({ force: true });
    await page.waitForTimeout(1500);

    const toasts = await page.evaluate(() => {
      const list = Array.from(document.querySelectorAll('[class*="aurora-message"], [class*="ant-message"], [class*="toast"], [role="alert"]'))
        .map((el) => el.textContent?.trim())
        .filter((t) => t && t.length <= 100 && !/^(通知中心|通知|商机提报流程)/.test(t));
      return Array.from(new Set(list)).slice(-3);
    });

    return {
      ok: true,
      status: 'submitted',
      message: toasts.length > 0 ? toasts.join(' | ') : '已批量保存并提交 ' + includedCount + ' 件商品',
      rowStates,
      includedCount
    };
  `;

  const stepB = await runBrowserScript<{
    ok: boolean;
    status: "verified" | "submitted" | "failed";
    message: string;
    rowStates?: Array<{ rowIndex: number; ok: boolean; liveCounter: string; remainingClueWords: string[] }>;
    includedCount?: number;
  }>(activeProfileId, activePageIndex, fillAndSubmitScript, 55_000);

  const stateByRow = new Map((stepB?.rowStates || []).map((r) => [r.rowIndex, r]));
  const itemsOut: DoudianClueBatchItemResult[] = fillPayload.map((f) => {
    const rs = stateByRow.get(f.rowIndex);
    const included = !!rs?.ok;
    return {
      rowIndex: f.rowIndex,
      productId: f.productId,
      originalTitle: f.originalTitle,
      newTitle: f.newTitle,
      decisionSource: f.decisionSource,
      included,
      liveCounter: rs?.liveCounter,
      remainingClueWords: rs?.remainingClueWords,
      note: included ? undefined : `已自动跳过(${rs?.remainingClueWords?.join("、") || "超长"})`,
    };
  });

  for (const sk of stepA.skippedItems || []) {
    itemsOut.push({
      rowIndex: sk.rowIndex,
      productId: sk.productId,
      originalTitle: sk.originalTitle,
      newTitle: sk.originalTitle,
      decisionSource: "rule",
      included: false,
      note: `已跳过：${sk.reason}`,
    });
  }

  if (!dryRun && stepB?.ok) {
    const nowIso = new Date().toISOString();
    for (const it of itemsOut) {
      if (!it.included) continue;
      appendDoudianLedger({
        productId: it.productId,
        productTitle: it.originalTitle,
        clueId,
        clueName,
        oldTitle: it.originalTitle,
        newTitle: it.newTitle,
        status: "submitted",
        message: stepB.message || "批量提交成功",
        at: nowIso,
        decisionSource: it.decisionSource,
      }, profileId);
    }
  }

  return {
    clueId,
    clueName,
    productSearchKeyword,
    drawerPage,
    dryRun,
    success: !!stepB?.ok,
    status: stepB?.status || "failed",
    message: stepB?.message || "批量执行失败",
    totalVisibleRows: Number(stepA.totalVisibleRows || 0),
    selectedCount: fillPayload.length,
    submittedCount: stepB?.ok ? Number(stepB.includedCount || 0) : 0,
    skippedCount: (stepA.skippedItems || []).length,
    cardFallback: stepA.cardFallback || "",
    aiUsed: rewriteRes.aiUsed,
    aiCallsUsed: rewriteRes.aiCallsUsed,
    aiCallsSaved: rewriteRes.aiCallsSaved,
    requiredWords,
    hardRequiredWords: hardWordsInfo.hard,
    optionalRequiredWords: hardWordsInfo.optional,
    skippedDetails: skippedDiagnostics,
    items: itemsOut,
  };
}

/**
 * 能力 6：按 POD 卖点/主题词（或自动从本店商品提炼的高频卖点词）动态发现高过审率主题商机池
 */
export async function discoverSafeCluePool(params: {
  profileId?: string;
  categoryKeywords?: string[];
  autoFromStore?: boolean;
  maxCluesPerCategory?: number;
  includeBrand?: boolean;
  aiMode?: DoudianAiMode;
  /** 宽松模式（默认开启）：只挡「必驳」的硬坑，其余商机尽量全收，先把量跑起来 */
  relaxed?: boolean;
  /** 追加一次不带 profit_id_list 的全量商机查询（默认开启）：平台在不限定扶持权益时返回的商机更多 */
  includeAllProfits?: boolean;
}): Promise<{
  usedKeywords: string[];
  clues: DiscoveredSafeClue[];
  totalRawFetched: number;
  totalAfterRuleFilter: number;
  aiUsed: boolean;
  aiModel?: string;
}> {
  const storeProfile = await extractStorePodProfile({
    profileId: params.profileId,
    samplePages: 2,
    pageSize: 30,
    maxThemes: 6,
  });

  let keywords = Array.from(
    new Set(
      (params.categoryKeywords || [])
        .map((k) => String(k || "").trim())
        .filter((k) => k.length >= 2),
    ),
  ).slice(0, 8);

  if (keywords.length === 0 && params.autoFromStore !== false) {
    keywords = storeProfile.themes.map((t) => t.keyword);
  }

  if (keywords.length === 0) {
    throw new Error("未能提取到卖点/主题词，请传入 categoryKeywords（如 中国龙、国风、浮世绘、表情包）");
  }

  const storeNouns = Array.from(
    new Set(storeProfile.storeCategories.slice(0, 5).map((c) => c.searchNoun).filter(Boolean)),
  );
  // 常见同类目同义检索词（如鼠标垫↔桌垫、装饰画↔挂画），仅限同物理类目
  const SAME_CAT_SYNONYMS: Record<string, string[]> = {
    鼠标垫: ["桌垫"],
    装饰画: ["挂画"],
    挂画: ["装饰画"],
    地垫: ["门垫"],
    毛毯: ["盖毯"],
  };
  const queryTasks: Array<{ query: string; productSearchKeyword: string }> = [];
  const seenQ = new Set<string>();
  const pushQuery = (q: string, psk: string) => {
    const clean = q.trim();
    if (!clean || seenQ.has(clean)) return;
    seenQ.add(clean);
    queryTasks.push({ query: clean, productSearchKeyword: psk });
  };

  // 严格同类目搜索策略：抖店机审严格限制类目匹配，因此所有搜索词均必须锚定本店真实品类词！
  // 1. 先搜本店主力品类词及同义词（如「装饰画」「挂画」「鼠标垫」「桌垫」「马克杯」），直接抓取同类目搜索量最高的大词；
  // 2. 再搜「主题卖点词 + 本店主力品类词」（如「电竞鼠标垫」「动漫装饰画」），不再裸搜无品类的泛词。
  for (const noun of storeNouns) {
    pushQuery(noun, noun);
    for (const syn of SAME_CAT_SYNONYMS[noun] || []) {
      pushQuery(syn, noun);
    }
  }
  if (storeNouns.length > 0) {
    for (const theme of keywords) {
      if (storeNouns.some((n) => theme.includes(n))) {
        pushQuery(theme, theme);
      } else {
        for (const noun of storeNouns.slice(0, 3)) {
          pushQuery(`${theme}${noun}`, noun);
        }
      }
    }
  } else {
    for (const theme of keywords) {
      pushQuery(theme, theme);
    }
  }

  const relaxed = params.relaxed !== false;
  const maxPerCat = Math.min(50, Math.max(2, Number(params.maxCluesPerCategory) || 20));
  const includeBrand = params.includeBrand === true;
  const aiMode: DoudianAiMode = params.aiMode || "smart";

  const { pageIndex, profileId } = await ensureDoudianPageIndex(params.profileId);
  const activeQueries = queryTasks.slice(0, 24);

  const fetchWithProfits = async (profitList: number[]) =>
    await runBrowserScript<Record<string, any[]>>(
      profileId,
      pageIndex,
      `const queries = ${JSON.stringify(activeQueries.map((q) => q.query))};
       const profitIds = ${JSON.stringify(profitList)};
       if (!page.url().includes('fxg.jinritemai.com')) {
         await page.goto(${JSON.stringify(DOUDIAN_SEARCH_URL + "?clueChannel=bu_all")}, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
         await page.waitForTimeout(1200);
       }
       return await page.evaluate(async ({ queries, profitIds }) => {
         const out = {};
         for (let i = 0; i < queries.length; i += 4) {
           const batch = queries.slice(i, i + 4);
           await Promise.all(batch.map(async (kw) => {
             const ctrl = new AbortController();
             const timer = setTimeout(() => ctrl.abort(), 12000);
             try {
               const r = await fetch('/api/commop/business_chance_center/clue/common/real_time_list', {
                 method: 'POST',
                 headers: { 'content-type': 'application/json' },
                 body: JSON.stringify({
                   condition: {
                     clue_info: kw,
                     recently_created: false,
                     sort: { sort_direction: 1, sort_field: 'CLUE_INDICATOR_SCORE' },
                     category_qualification: false,
                     category_clue_auto_submit: false,
                     tag_id_list: [],
                     profit_id_list: profitIds,
                     hit_clue_label_ext: true
                   },
                   clue_type: '',
                   clue_type_new: 10,
                   page: { page_size: 50, current: 1 },
                   terminal_type: 0,
                   source: 'business_center'
                 }),
                 signal: ctrl.signal
               });
               const j = await r.json().catch(() => null);
               const list = Array.isArray(j?.data) ? j.data : [];
               out[kw] = list.map((x) => {
                 const d = x?.clue_detail || x || {};
                 const ind = Object.assign({}, x?.clue_indicator || {}, x?.clue_indicator_info || {}, x?.word_clue_indicator_info || {}, x?.indicator_info || {}, d?.indicator_info || {});
                 const pickStr = (keys) => {
                   for (const k of keys) {
                     const v = ind[k] ?? d[k] ?? x?.[k];
                     if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim();
                   }
                   return '';
                 };
                 const pickNum = (keys) => {
                   for (const k of keys) {
                     const v = ind[k] ?? d[k] ?? x?.[k];
                     if (typeof v === 'number' && Number.isFinite(v) && v !== 0) return v;
                     if (typeof v === 'string' && /^[+-]?\d+(\.\d+)?$/.test(v.trim())) return Number(v.trim());
                   }
                   return 0;
                 };
                 let searchPvCntRange = pickStr(['search_pv_cnt_range', 'search_cnt_range', 'search_count_range']);
                 let searchCount = pickNum(['search_pv_cnt', 'search_cnt', 'search_count', 'search_pv']);
                 let searchHeatRange = pickStr(['demand_heat_range', 'search_heat_range']) || searchPvCntRange;
                 let gmvGrowthRate = pickNum(['pay_amount_ind_30d_rate', 'pay_amount_growth_rate', 'gmv_growth_rate', 'pay_gmv_growth_rate', 'growth_rate']);
                 let gmvGrowthRange = gmvGrowthRate !== 0
                   ? ((gmvGrowthRate > 0 ? '+' : '') + (Math.round(gmvGrowthRate * 1000) / 10) + '%')
                   : pickStr(['pay_amount_growth_rate_range', 'gmv_growth_rate_range', 'pay_amount_growth_range', 'gmv_growth_range']);
                 const payAmountRange = pickStr(['pay_amount_ind_range', 'pay_amount_range', 'gmv_range']);
                 const lists = [ind.indicator_list, x?.indicator_list, d?.indicator_list, ind.metrics, x?.metrics].filter(Array.isArray);
                 for (const arr of lists) {
                   for (const item of arr) {
                     const label = String(item?.name || item?.label || item?.indicator_name || item?.title || '');
                     const val = String(item?.value ?? item?.val ?? item?.range ?? item?.display_value ?? item?.text ?? '').trim();
                     if (!label || !val) continue;
                     if (!searchPvCntRange && /搜索次数|搜索量/.test(label)) searchPvCntRange = val;
                     if (!searchHeatRange && /搜索热度|需求热度/.test(label)) searchHeatRange = val;
                     if (!gmvGrowthRange && /成交增速|交易增速|GMV增速|销量增速|销售额增速|增速/.test(label)) gmvGrowthRange = val;
                   }
                 }
                 for (const [k, v] of Object.entries(ind)) {
                   if (v === null || v === undefined || typeof v === 'object') continue;
                   const sv = String(v).trim();
                   if (!sv) continue;
                   const lk = k.toLowerCase();
                   if (!searchPvCntRange && /(search|query)/.test(lk) && /(pv|cnt|count|num)/.test(lk) && !/heat/.test(lk)) searchPvCntRange = sv;
                   if (!searchHeatRange && /(search|query|demand)/.test(lk) && /(heat|range)/.test(lk)) searchHeatRange = sv;
                   if (!gmvGrowthRange && /(pay|gmv|deal|trade|sale|order)/.test(lk) && /(growth|rate|ratio|yoy|mom|incr)/.test(lk)) gmvGrowthRange = sv;
                 }
                 return {
                   clueId: Number(d.clue_id || 0),
                   name: String(d.name || '').trim(),
                   brandId: Number(d.brand_id || 0),
                   brandName: String(d.brand_name || '').trim(),
                   brandNameEn: String(d.brand_name_en || '').trim(),
                   thirdCid: Number(d.third_cid || 0),
                   categoryPathArr: Array.isArray(d.category_path) ? d.category_path.map(String) : [],
                   categoryPath: Array.isArray(d.category_path) ? d.category_path.map(String).join('>') : '',
                   searchPvCntRange,
                   searchHeatRange,
                   searchCount,
                   gmvGrowthRange,
                   gmvGrowthRate,
                   payAmountRange,
                   profitNames: Array.isArray(d.profit_info_list) ? d.profit_info_list.map((p) => String(p?.profit_name || '')).filter(Boolean) : []
                 };
               }).filter((c) => c.clueId > 0 && c.name);
             } catch {
               out[kw] = [];
             } finally {
               clearTimeout(timer);
             }
           }));
         }
         return out;
       }, { queries, profitIds });`,
      45_000,
    );

  // 扶持权益阶梯：优先双扶持 [1,3]，结果偏少补单选 [1]/[3]；
  // 最后追加一次「不带 profit_id_list」的全量查询——平台在不限定扶持权益时返回的商机更多。
  const rawByQuery: Record<string, any[]> = (await fetchWithProfits([1, 3])) || {};
  const countRaw = (m: Record<string, any[]>) => Object.values(m).reduce((s, arr) => s + (Array.isArray(arr) ? arr.length : 0), 0);
  const mergeExtra = (extra: Record<string, any[]>) => {
    for (const [k, arr] of Object.entries(extra || {})) {
      if (!Array.isArray(arr) || arr.length === 0) continue;
      const prev = Array.isArray(rawByQuery[k]) ? rawByQuery[k] : [];
      const prevIds = new Set(prev.map((x) => x.clueId));
      for (const item of arr) {
        if (!prevIds.has(item.clueId)) {
          prev.push(item);
          prevIds.add(item.clueId);
        }
      }
      rawByQuery[k] = prev;
    }
  };
  if (countRaw(rawByQuery) < 30) {
    for (const fallbackProfits of [[1], [3]]) {
      mergeExtra((await fetchWithProfits(fallbackProfits)) || {});
      if (countRaw(rawByQuery) >= 20) break;
    }
  }
  // 不带 profitIds 过滤：把无扶持权益但主题匹配的商机也纳入池子，重扫时不容易「无新商机」
  if (params.includeAllProfits !== false) {
    mergeExtra((await fetchWithProfits([])) || {});
  }

  const allowedFirstCats = new Set(storeProfile.storeCategories.map((c) => c.firstCat).filter(Boolean));
  const allowedCidSet = new Set(storeProfile.allowedCategoryIds);
  const allowedLeafWords = storeProfile.allowedLeafWords;

  // 严格同类目匹配：只认本店真实叶子类目 ID（thirdCid）或叶子品类词，
  // 不再放宽到二级类目（避免「电脑外设及配件」下的键盘/耳机混入鼠标垫店铺）。
  const isStrictSameCategory = (raw: any): boolean => {
    if (allowedCidSet.size === 0 && allowedLeafWords.length === 0) return true;
    if (raw.thirdCid && allowedCidSet.has(Number(raw.thirdCid))) return true;
    const arr: string[] = Array.isArray(raw.categoryPathArr) ? raw.categoryPathArr : [];
    const leafPart = String(arr[arr.length - 1] || raw.categoryPath || "");
    if (allowedLeafWords.some((w) => w && leafPart.includes(w))) return true;
    return false;
  };

  const blacklist = readDoudianClueBlacklist(profileId);
  let totalRawFetched = 0;
  const seenClue = new Set<number>();
  let filtered: Array<{
    clueId: number;
    clueName: string;
    productSearchKeyword: string;
    profitNames: string[];
    categoryPath: string;
    searchHeatRange?: string;
    searchCount?: number;
    gmvGrowthRange?: string;
    gmvGrowthRate?: number;
    payAmountRange?: string;
  }> = [];

  for (const task of activeQueries) {
    const list = Array.isArray(rawByQuery?.[task.query]) ? rawByQuery[task.query] : [];
    totalRawFetched += list.length;
    for (const raw of list) {
      if (seenClue.has(raw.clueId)) continue;
      // 严格同类目风控：抖店机审不允许类目不匹配，必须命中本店真实叶子类目，且无异类物理词/冲突一级类目
      const firstCat = String(
        (Array.isArray(raw.categoryPathArr) ? raw.categoryPathArr[0] : "") ||
          String(raw.categoryPath || "").split(">")[0] ||
          "",
      ).trim();
      if (firstCat && CONFLICT_FIRST_CATEGORIES.has(firstCat) && !allowedFirstCats.has(firstCat)) continue;
      if (!isStrictSameCategory(raw)) continue;
      if (HARD_CONFLICT_PHYSICAL_PRODUCT_REGEX.test(String(raw.name || ""))) continue;
      const rawBrand = String(raw.brandName || raw.brandNameEn || "").trim();
      const isNoBrand = Number(raw.brandId) === 596120136 || rawBrand === "无品牌";
      const isBrand = !isNoBrand && (Number(raw.brandId) > 0 || rawBrand.length > 0);
      if (!includeBrand && isBrand) continue;
      if (isClueBlacklisted({ clueId: raw.clueId, name: raw.name }, blacklist)) continue;
      // 必驳硬坑：规格词冲突、强结构冲突（如电表箱/玻璃/保温）、外设型号/冷门品牌噪点词 —— 任何时候都挡。
      if (hasSpecConflict("", [raw.name])) continue;
      if (STRUCTURAL_MISMATCH_REGEX.test(raw.name) && !STRUCTURAL_MISMATCH_REGEX.test(task.productSearchKeyword)) continue;
      if (HARDWARE_MODEL_NOISE_REGEX.test(raw.name) && !HARDWARE_MODEL_NOISE_REGEX.test(task.productSearchKeyword)) continue;
      // 具体题材/IP 门禁：若商机含特定IP或具象图案（如蜡笔小新/世界地图/葫芦/最后晚餐），
      // 本店未命中该题材时直接跳过；命中时强制用该题材词在抽屉搜商品，杜绝跨题材错配（如海贼王挂蜡笔小新）。
      const motifMatch = String(raw.name || "").match(SPECIFIC_MOTIF_OR_IP_REGEX);
      let forcedMotifSearchKw = "";
      if (motifMatch) {
        const motif = motifMatch[1];
        const storeHasMotif = storeProfile.themes.some((t) => t.keyword.includes(motif) || motif.includes(t.keyword)) ||
          keywords.some((k) => k.includes(motif) || motif.includes(k));
        if (!storeHasMotif) continue;
        forcedMotifSearchKw = motif;
      }
      // 以下三条只是「通过率优化」，宽松模式下不再拦截，商机全收先把量跑起来。
      if (!relaxed) {
        if (RISKY_PHYSICAL_PART_REGEX.test(raw.name)) continue;
        if (COLOR_LOCK_REGEX.test(raw.name) && !COLOR_LOCK_REGEX.test(task.productSearchKeyword)) continue;
        if (!includeBrand && /[a-zA-Z]{2,}/.test(raw.name)) continue;
      }

      const matchedStyle = SPECIFIC_STYLE_GROUPS.find((g) => raw.name.includes(g.tag));
      const refinedSearchKw = forcedMotifSearchKw || (matchedStyle ? matchedStyle.searchWord : task.productSearchKeyword);
      const exactSearchCnt = Number(raw.searchCount || 0) || parseChineseRangeValue(raw.searchPvCntRange || "");

      seenClue.add(raw.clueId);
      filtered.push({
        clueId: raw.clueId,
        clueName: raw.name,
        productSearchKeyword: refinedSearchKw,
        profitNames: raw.profitNames || [],
        categoryPath: raw.categoryPath || "",
        searchHeatRange: raw.searchPvCntRange || raw.searchHeatRange || "",
        searchCount: exactSearchCnt,
        gmvGrowthRange: raw.gmvGrowthRange || "",
        gmvGrowthRate: raw.gmvGrowthRate || 0,
        payAmountRange: raw.payAmountRange || "",
      });
    }
  }

  // 同名商机去重（抖店偶发不同 clueId 同名商机，保留搜索次数更高的那个）
  {
    const bestByName = new Map<string, (typeof filtered)[number]>();
    for (const item of filtered) {
      const prev = bestByName.get(item.clueName);
      if (!prev || (item.searchCount || 0) > (prev.searchCount || 0)) {
        bestByName.set(item.clueName, item);
      }
    }
    filtered = Array.from(bestByName.values());
  }

  if (filtered.length === 0) {
    return {
      usedKeywords: keywords,
      clues: [],
      totalRawFetched,
      totalAfterRuleFilter: 0,
      aiUsed: false,
    };
  }

  // 高搜索次数分层门槛：优先只保留搜索次数特别高的商机（>=1000 -> >=500 -> >=300 -> >0），淘汰冷门长尾词
  const tier1000 = filtered.filter((c) => (c.searchCount || 0) >= 1000);
  const tier500 = filtered.filter((c) => (c.searchCount || 0) >= 500);
  const tier300 = filtered.filter((c) => (c.searchCount || 0) >= 300);
  const tierPos = filtered.filter((c) => (c.searchCount || 0) > 0);
  if (tier1000.length >= 15) {
    filtered = tier1000;
  } else if (tier500.length >= 10) {
    filtered = tier500;
  } else if (tier300.length >= 8) {
    filtered = tier300;
  } else if (tierPos.length > 0) {
    filtered = tierPos;
  }

  // 优先按真实搜索次数（searchCount）降序，再按综合分与扶持权益数降序，把高搜索量商机排到最前面
  filtered.sort((a, b) => {
    const scDiff = (b.searchCount || 0) - (a.searchCount || 0);
    if (scDiff !== 0) return scDiff;
    const diff = calcOpportunityMetricsScore(b) - calcOpportunityMetricsScore(a);
    if (diff !== 0) return diff;
    return (b.profitNames?.length || 0) - (a.profitNames?.length || 0);
  });

  const targetList = filtered.slice(0, 120);
  const partMap = await runBrowserScript<Record<string, string[]>>(
    profileId,
    pageIndex,
    `const ids = ${JSON.stringify(targetList.map((x) => x.clueId))};
     return await page.evaluate(async (ids) => {
       const out = {};
       for (let i = 0; i < ids.length; i += 8) {
         const batch = ids.slice(i, i + 8);
         await Promise.all(batch.map(async (cid) => {
           const ctrl = new AbortController();
           const timer = setTimeout(() => ctrl.abort(), 8000);
           try {
             const r = await fetch('/api/commop/business_chance_center/clue/query_participle', {
               method: 'POST',
               headers: { 'content-type': 'application/json' },
               body: JSON.stringify({ clue_id: cid }),
               signal: ctrl.signal
             });
             const j = await r.json().catch(() => null);
             if (Array.isArray(j?.data)) out[String(cid)] = j.data.map(String).filter(Boolean);
           } catch {} finally {
             clearTimeout(timer);
           }
         }));
       }
       return out;
     }, ids);`,
    35_000,
  );

  // 按台账实测审核结果给每个商机打一次分（避免排序 comparator 里反复读文件）
  const clueAudit = new Map<number, ReturnType<typeof getClueAuditRatio>>();
  for (const c of targetList) {
    if (!clueAudit.has(c.clueId)) clueAudit.set(c.clueId, getClueAuditRatio(c.clueId));
  }

  const withWords = targetList
    .map((c) => ({
      ...c,
      // 净化必填词：把「风垫/灼岩/白泽」这类品牌型号词剔掉，否则会被硬塞进标题
      requiredWords: Array.isArray(partMap?.[String(c.clueId)])
        ? sanitizeClueRequiredWords(partMap[String(c.clueId)])
        : [],
    }))
    .filter((c) => c.requiredWords.length > 0 && c.requiredWords.length <= 8)
    // 源头上排除「品牌/型号前缀」商机：这类商机的必填词必须写进标题，而普通印花商品蹭品牌必被机审判相关性低。
    // 宽松模式只挡明确的外设品牌/型号噪点词，不再靠猜「未标注前缀」——猜词表已误杀过实测 90% 通过的风垫商机。
    .filter((c) => {
      if (relaxed) {
        if (HARDWARE_MODEL_NOISE_REGEX.test(c.clueName)) return false;
        return true;
      }
      const risk = assessClueNameRisk(c.clueName, c.requiredWords, c.clueId);
      if (!risk.safe) {
        console.info(`[doudian-clue] 排除商机「${c.clueName}」：${risk.reason}`);
      }
      return risk.safe;
    })
    // 实测过审率兜底：已有 ≥3 条审核结果且通过率 ≤25% 的是「金色新中式地垫 / 灼岩电竞鼠标垫」
    // 这类必被判「商品与商机相关性低」的垃圾商机，继续跑只会空转并拉低整体成功率。
    .filter((c) => {
      const st = clueAudit.get(c.clueId);
      if (st && st.decided >= 3 && st.ratio <= 0.25) {
        console.info(`[doudian-clue] 排除低通过率商机「${c.clueName}」：实测 ${st.passed}/${st.decided}`);
        return false;
      }
      return true;
    });

  let selected: DiscoveredSafeClue[] = [];
  let aiUsed = false;
  let aiModel: string | undefined;
  /** AI 只用来「排噪点 + 给优先级」，不负责砍量：候选全收，AI 选中的排在前面 */
  const aiPicked = new Map<number, string>();

  if (aiMode !== "off" && withWords.length > 0) {
    const systemPrompt = `你是抖店 POD（按需印花定制）商机运营与风控专家。请从候选商机列表中，标出**严格同类目且搜索次数高**的优质商机词，并按优劣排序。
筛选规则：
1. **严格同类目匹配**：抖店机审会直接驳回类目不匹配的关联，必须坚决淘汰任何与本店在售品类（如鼠标垫/桌垫、装饰画/挂画、马克杯、地垫、毛毯）不符的异类商机。
2. 淘汰**与卖点词无关的外设硬件品牌/冷门型号名**（如「灼岩」「相位」「赴极」「游刃葵」「剑匠零」「剑匠」「艾斯卡诺」「白泽」「罗技」「雷蛇」等）以及强冲突材质/功能词（如「充电」「真皮」「保温」「玻璃杯」「带勺子」等）。
3. 带**强单一颜色限定**的商机词优先级降低（除非 productSearchKeyword 本身是颜色词），但不必全部剔除。
4. 每个 productSearchKeyword 尽量多保留（上限 ${maxPerCat} 个），**必须优先选择搜索次数（searchPvCnt）特别高、扶持权益多、成交增速（gmvGrowthRange）高的同类目高流量商机**。
5. 只返回严格 JSON：{"picks":[{"clueId":123,"reason":"15字内说明匹配度与优势"}]}`;

    const aiRes = await callClientAiJson(
      systemPrompt,
      JSON.stringify(
        withWords.slice(0, 60).map((c) => ({
          clueId: c.clueId,
          clueName: c.clueName,
          productSearchKeyword: c.productSearchKeyword,
          requiredWords: c.requiredWords,
          profitNames: c.profitNames,
          categoryPath: c.categoryPath,
          searchPvCnt: c.searchCount || 0,
          searchHeatRange: c.searchHeatRange || "",
          gmvGrowthRange: c.gmvGrowthRange || "",
        })),
      ),
      25_000,
    );
    aiModel = aiRes.model;
    if (aiRes.ok && Array.isArray(aiRes.data?.picks)) {
      aiUsed = true;
      const validIds = new Set(withWords.map((c) => c.clueId));
      for (const p of aiRes.data.picks) {
        const cid = Number(p?.clueId);
        if (!validIds.has(cid) || aiPicked.has(cid)) continue;
        aiPicked.set(cid, String(p?.reason || "AI严选POD主题词").slice(0, 30));
      }
    }
  }

  {
    // AI 优选在前、规则候选兜底补齐；同档内优先按搜索次数（searchCount）降序，再按实测通过率降序
    const auditScore = (clueId: number): number => {
      const st = clueAudit.get(clueId);
      return st && st.decided >= 3 ? st.ratio : 0.5;
    };
    const ordered = [...withWords].sort((a, b) => {
      const pa = aiPicked.has(a.clueId) ? 0 : 1;
      const pb = aiPicked.has(b.clueId) ? 0 : 1;
      if (pa !== pb) return pa - pb;
      const scDiff = (b.searchCount || 0) - (a.searchCount || 0);
      if (scDiff !== 0) return scDiff;
      return auditScore(b.clueId) - auditScore(a.clueId);
    });
    const countByKw = new Map<string, number>();
    for (const c of ordered) {
      const cnt = countByKw.get(c.productSearchKeyword) || 0;
      if (cnt >= maxPerCat) continue;
      countByKw.set(c.productSearchKeyword, cnt + 1);
      selected.push({
        ...c,
        reason: aiPicked.get(c.clueId) || "规则筛选主题词",
      });
    }
  }

  // 按卖点词交错排列，均衡轮换不同 POD 主题与商机。
  // 注意：桶的 key 可能是风格词改写后的词（如「水墨」），不一定在 keywords 里，
  // 所以必须遍历 buckets 自己的 key，否则这些商机会被整桶丢掉。
  const buckets = new Map<string, DiscoveredSafeClue[]>();
  for (const s of selected) {
    const arr = buckets.get(s.productSearchKeyword) || [];
    arr.push(s);
    buckets.set(s.productSearchKeyword, arr);
  }
  const kwOrder = Array.from(buckets.keys());
  const interleaved: DiscoveredSafeClue[] = [];
  let hasMore = true;
  while (hasMore) {
    hasMore = false;
    for (const kw of kwOrder) {
      const arr = buckets.get(kw);
      if (arr && arr.length > 0) {
        interleaved.push(arr.shift()!);
        hasMore = true;
      }
    }
  }

  return {
    usedKeywords: keywords,
    clues: interleaved,
    totalRawFetched,
    totalAfterRuleFilter: withWords.length,
    aiUsed,
    aiModel,
  };
}
