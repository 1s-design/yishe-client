/**
 * 抖店「以品找商机 → 预览确认 → 抽屉关联提交」浏览器执行与编排层（运行在 yishe-client 主进程）
 */

import {
  appendDoudianLedger,
  calcThemeOverlapScore,
  extractKeywordsForProducts,
  hasColorConflict,
  hasSizeConflict,
  isClueBlacklisted,
  isCrossCategoryClue,
  isHardwareBrandNoiseClue,
  isOverlyGenericClue,
  readDoudianClueBlacklist,
  readDoudianLedger,
  selectAndRewriteForProduct,
  validateDoudianTitle,
  type DoudianAiMode,
  type DoudianCandidateClue,
  type DoudianLedgerEntry,
  type DoudianProductAssociatePlan,
  type DoudianStoreProduct,
  sanitizeClueRequiredWords,
} from "./title-rules";

export interface DoudianAssociateExecuteItem {
  productId: string;
  productTitle?: string;
  clueId: number;
  clueName: string;
  newTitle: string;
  requiredWords?: string[];
  decisionSource?: "rule" | "ai";
}

// 品类级商机与分词内存缓存（海量同品类商品批跑时免重复打接口）
const CLUE_SEARCH_TTL_MS = 30 * 60 * 1000;
const PARTICIPLE_TTL_MS = 60 * 60 * 1000;
const clueSearchCache = new Map<string, { at: number; list: any[] }>();
const participleCache = new Map<number, { at: number; words: string[] }>();

export interface DoudianAssociateExecuteResult {
  productId: string;
  clueId: number;
  clueName: string;
  newTitle: string;
  dryRun: boolean;
  success: boolean;
  status: "verified" | "submitted" | "failed";
  message: string;
  liveCounter?: string;
  remainingClueWords?: string[];
  submitButtonEnabled?: boolean;
}

const DOUDIAN_SEARCH_URL = "https://fxg.jinritemai.com/ffa/bu/NewBusinessCenter/search";
const DOUDIAN_RECORDS_URL = "https://fxg.jinritemai.com/ffa/bu/NewBusinessCenter/Records?activeTab=sign_up";
const DEBUG_ACTION_SCRIPT = "playwright";

let autoBrowserModPromise: Promise<typeof import("../auto-browser")> | null = null;
async function getAutoBrowser() {
  if (!autoBrowserModPromise) {
    autoBrowserModPromise = import("../auto-browser");
  }
  return autoBrowserModPromise;
}

function withHardTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}（超过 ${Math.round(ms / 1000)}s 未响应，可能浏览器页面被切换或锁死）`)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export async function runBrowserScript<T = any>(
  profileId: string | undefined,
  pageIndex: number,
  expression: string,
  timeout = 45_000,
): Promise<T> {
  const mod = await getAutoBrowser();
  const hardMs = Math.max(20_000, timeout + 15_000);
  const resp = await withHardTimeout(
    mod.invokeAutoBrowserRoute({
      method: "POST",
      path: "/api/browser/debug",
      body: {
        action: DEBUG_ACTION_SCRIPT,
        ...(profileId ? { profileId } : {}),
        pageIndex,
        expression,
        timeout,
      },
    }),
    hardMs,
    "浏览器脚本执行硬超时",
  );

  if (!resp.ok || resp.body?.success === false) {
    throw new Error(
      resp.body?.message || resp.body?.error || `浏览器执行失败 (status=${resp.status})`,
    );
  }
  return resp.body?.data?.result?.value as T;
}

export async function ensureDoudianPageIndex(
  profileId?: string,
  forceReconnect = false,
): Promise<{
  pageIndex: number;
  profileId?: string;
}> {
  const mod = await getAutoBrowser();
  const query = profileId ? { profileId } : undefined;
  let pagesResp = forceReconnect
    ? { ok: false, body: { data: [] } }
    : await withHardTimeout(
        mod.invokeAutoBrowserRoute({
          method: "GET",
          path: "/api/browser/pages",
          query,
        }),
        20_000,
        "获取浏览器页面列表超时",
      );

  if (!pagesResp.ok || !Array.isArray(pagesResp.body?.data) || pagesResp.body.data.length === 0) {
    await withHardTimeout(
      mod.invokeAutoBrowserRoute({
        method: "POST",
        path: "/api/browser/connect",
        body: profileId ? { profileId } : {},
      }),
      25_000,
      "重连浏览器环境超时",
    );
    await new Promise((r) => setTimeout(r, 2500));
    pagesResp = await withHardTimeout(
      mod.invokeAutoBrowserRoute({
        method: "GET",
        path: "/api/browser/pages",
        query,
      }),
      20_000,
      "重连后获取浏览器页面列表超时",
    );
  }

  const pages: any[] = Array.isArray(pagesResp.body?.data) ? pagesResp.body.data : [];
  if (pages.length === 0) {
    throw new Error("未检测到已打开的浏览器页面，请先启动抖店对应的浏览器环境");
  }

  const preferred =
    pages.find((p) => String(p.url || "").includes("NewBusinessCenter/search")) ||
    pages.find((p) => String(p.url || "").includes("NewBusinessCenter")) ||
    pages.find((p) => String(p.url || "").includes("fxg.jinritemai.com")) ||
    pages[0];

  const pageIndex = Number(preferred.pageIndex ?? preferred.index ?? 0);
  const resolvedProfileId = profileId || String(preferred.profileId || "").trim() || undefined;

  if (!String(preferred.url || "").includes("fxg.jinritemai.com")) {
    await runBrowserScript(
      resolvedProfileId,
      pageIndex,
      `try {
         await page.goto(${JSON.stringify(DOUDIAN_SEARCH_URL + "?clueChannel=bu_all")}, { waitUntil: 'commit', timeout: 20000 });
       } catch (e) {
         if (!String(e?.message || e).includes('ERR_ABORTED') || !page.url().includes('fxg.jinritemai.com')) throw e;
       }
       await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => null);
       await page.waitForTimeout(1000);
       return { url: page.url() };`,
      25_000,
    );
  }

  return { pageIndex, profileId: resolvedProfileId };
}

/**
 * 能力 1：拉取本店在售商品列表（全品类通用，自带热搜词 suggest_seo_title_words）
 */
export async function fetchDoudianStoreProducts(params: {
  profileId?: string;
  keyword?: string;
  page?: number;
  pageSize?: number;
}): Promise<{
  products: DoudianStoreProduct[];
  total: number;
  page: number;
  pageSize: number;
}> {
  const page = Math.max(1, Number(params.page) || 1);
  const pageSize = Math.min(50, Math.max(1, Number(params.pageSize) || 10));
  const keyword = String(params.keyword || "").trim();

  const { pageIndex, profileId } = await ensureDoudianPageIndex(params.profileId);

  const script = `
    const body = {
      condition: ${JSON.stringify(keyword ? { product_name: keyword } : {})},
      page: { current: ${page}, page_size: ${pageSize} },
      with_suggest_seo_title_words: true
    };
    return await page.evaluate(async (reqBody) => {
      const r = await fetch('/api/commop/business_chance_center/product/list', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(reqBody)
      });
      const text = await r.text();
      let json = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, json, raw: json ? null : text.slice(0, 300) };
    }, body);
  `;

  const res = await runBrowserScript<{ status: number; json: any; raw?: string }>(
    profileId,
    pageIndex,
    script,
    25_000,
  );

  if (!res || res.status !== 200 || !Array.isArray(res.json?.data)) {
    throw new Error(
      res?.json?.message ||
        res?.json?.base_resp?.status_message ||
        res?.raw ||
        "拉取本店商品失败（请确认抖店登录态有效）",
    );
  }

  const ledger = readDoudianLedger();
  const ledgerByProduct = new Map<string, DoudianLedgerEntry[]>();
  for (const item of ledger) {
    if (item.status !== "submitted") continue;
    const arr = ledgerByProduct.get(item.productId) || [];
    arr.push(item);
    ledgerByProduct.set(item.productId, arr);
  }

  const products: DoudianStoreProduct[] = res.json.data.map((item: any) => {
    const productId = String(item.product_id || "");
    return {
      productId,
      productTitle: String(item.product_title || ""),
      price: Number(item.price || item.product_price_min || 0),
      picUrl: String(item.pic_url || ""),
      categoryPath: String(item.category_path || ""),
      categoryId: Number(item.category_id || 0),
      stockNum: Number(item.stock_num || 0),
      sellNum: Number(item.sell_num || 0),
      suggestSeoTitleWords: Array.isArray(item?.extra_info?.suggest_seo_title_words)
        ? item.extra_info.suggest_seo_title_words.map((w: any) => String(w))
        : [],
      associatedRecords: ledgerByProduct.get(productId) || [],
    };
  });

  const total = Number(res.json?.page?.total ?? res.json?.total ?? products.length);
  return { products, total, page, pageSize };
}

/**
 * 能力 2：以品找商机 — 生成关联预览方案
 */
export async function generateDoudianAssociatePlan(params: {
  profileId?: string;
  products: DoudianStoreProduct[];
  maxCluesPerProduct?: number;
  includeBrand?: boolean;
  cluesPerKeyword?: number;
  aiMode?: DoudianAiMode;
  /** 可选：上游已整页批量提取好的商品搜索词映射，传入时直接复用免重复调 AI */
  preExtractedKeywords?: Record<string, string[]>;
}): Promise<{
  plans: DoudianProductAssociatePlan[];
  aiUsed: boolean;
  aiModel?: string;
  aiNote?: string;
  aiCallsUsed: number;
  aiCallsSaved: number;
  cacheHits: number;
  totalKeywordsSearched: number;
  totalCluesFetched: number;
}> {
  const products = Array.isArray(params.products) ? params.products.slice(0, 10) : [];
  if (products.length === 0) {
    throw new Error("请至少选择 1 个本店商品");
  }

  const maxCluesPerProduct = Math.min(10, Math.max(1, Number(params.maxCluesPerProduct) || 5));
  const includeBrand = params.includeBrand !== false;
  const cluesPerKeyword = Math.min(25, Math.max(5, Number(params.cluesPerKeyword) || 20));
  const aiMode: DoudianAiMode = params.aiMode || "smart";

  let aiCallsUsed = 0;
  let aiCallsSaved = 0;
  let cacheHits = 0;

  // Step 1: 基于商品已发布标题生成搜索词（支持复用整页批量提词结果）
  const kwResult =
    params.preExtractedKeywords && products.every((p) => Array.isArray(params.preExtractedKeywords?.[p.productId]))
      ? {
          map: params.preExtractedKeywords,
          aiUsed: false,
          aiSaved: true,
          aiModel: undefined,
          aiNote: undefined,
        }
      : await extractKeywordsForProducts(products, aiMode);
  if (kwResult.aiUsed) aiCallsUsed += 1;
  if (kwResult.aiSaved) aiCallsSaved += 1;

  const uniqueKeywords = Array.from(
    new Set(
      Object.values(kwResult.map)
        .flat()
        .map((k) => k.trim())
        .filter(Boolean),
    ),
  );

  // Step 2: 优先复用 30 分钟内同类关键词缓存，未命中的才走浏览器直调 clue/common/real_time_list
  const now = Date.now();
  const rawByKeyword: Record<string, any[]> = {};
  const uncachedKeywords: string[] = [];
  for (const kw of uniqueKeywords) {
    const cached = clueSearchCache.get(`${kw}::${cluesPerKeyword}`);
    if (cached && now - cached.at < CLUE_SEARCH_TTL_MS) {
      rawByKeyword[kw] = cached.list;
      cacheHits++;
    } else {
      uncachedKeywords.push(kw);
    }
  }

  const { pageIndex, profileId } = await ensureDoudianPageIndex(params.profileId);

  if (uncachedKeywords.length > 0) {
  const searchScript = `
    const keywords = ${JSON.stringify(uncachedKeywords)};
    const pageSize = ${cluesPerKeyword};
    return await page.evaluate(async ({ keywords, pageSize }) => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const postJson = async (url, body) => {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 12000);
        try {
          const r = await fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
            signal: ctrl.signal
          });
          const t = await r.text();
          try { return { status: r.status, json: JSON.parse(t), raw: t.slice(0, 180) }; }
          catch { return { status: r.status, json: null, raw: t.slice(0, 180) }; }
        } catch (e) {
          return { status: 0, json: null, raw: String(e && e.message || e) };
        } finally {
          clearTimeout(timer);
        }
      };

      const byKeyword = {};
      const errors = [];
      for (let i = 0; i < keywords.length; i += 1) {
        const kw = keywords[i];
        if (i > 0) await sleep(350);
        const res = await postJson('/api/commop/business_chance_center/clue/common/real_time_list', {
          condition: {
            clue_info: kw,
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
          page: { page_size: pageSize, current: 1 },
          terminal_type: 0,
          source: 'business_center'
        });
        const j = res && res.json;
        const errCode = j ? (j.code ?? j.errno ?? j.st ?? (j.base_resp && j.base_resp.status_code) ?? 0) : -1;
        const errMsg = j ? String(j.msg || j.message || (j.base_resp && j.base_resp.status_message) || '') : (res && res.raw || '空响应');
        const hasValidData = res && res.status === 200 && j && Array.isArray(j.data) && (!errCode || Number(errCode) === 0);
        if (!hasValidData) {
          errors.push({ kw, status: res ? res.status : 0, code: errCode, msg: errMsg });
          byKeyword[kw] = null;
          // 触发风控/未登录时立刻中止后续请求，避免继续撞风控
          if (res && (res.status === 401 || res.status === 403 || res.status === 429) || /风控|风险|验证|登录|频繁|10001010/.test(String(errCode) + ' ' + errMsg)) {
            break;
          }
          continue;
        }
        const list = j.data;
        byKeyword[kw] = list.map((x) => {
          const d = x?.clue_detail || x || {};
          const ind = x?.indicator_info || x?.word_clue_indicator_info || {};
          return {
            clueId: Number(d.clue_id || 0),
            name: String(d.name || ''),
            brandId: Number(d.brand_id || 0),
            brandName: String(d.brand_name || ''),
            brandNameEn: String(d.brand_name_en || ''),
            firstCid: Number(d.first_cid || 0),
            secondCid: Number(d.second_cid || 0),
            thirdCid: Number(d.third_cid || 0),
            categoryPath: Array.isArray(d.category_path) ? d.category_path.map(String) : [],
            searchHeatRange: String(ind.demand_heat_range || ind.search_heat_range || ''),
            payAmountRange: String(ind.pay_amount_range || ind.pay_amount_ind_range || ''),
            profitNames: Array.isArray(d.profit_info_list) ? d.profit_info_list.map((p) => String(p?.profit_name || '')).filter(Boolean) : [],
            labelNames: Array.isArray(d.clue_label_list) ? d.clue_label_list.map((l) => String(l?.label_name || '')).filter(Boolean) : []
          };
        }).filter((c) => c.clueId > 0 && c.name);
      }
      return { byKeyword, errors, pageUrl: location.href };
    }, { keywords, pageSize });
  `;

  const searchOut = await runBrowserScript<{
    byKeyword: Record<string, any[] | null>;
    errors: Array<{ kw: string; status: number; code: any; msg: string }>;
    pageUrl?: string;
  }>(
    profileId,
    pageIndex,
    searchScript,
    60_000,
  );
  const fetchedByKw = searchOut?.byKeyword || {};
  const searchErrors = Array.isArray(searchOut?.errors) ? searchOut.errors : [];
  const hasAnyValid = Object.values(fetchedByKw).some((v) => Array.isArray(v));
  const riskErr = searchErrors.find(
    (e) =>
      e.status === 401 ||
      e.status === 403 ||
      e.status === 429 ||
      /风控|风险|验证|登录|频繁|10001010/.test(`${e.code} ${e.msg}`),
  );
  if (riskErr || (searchErrors.length > 0 && !hasAnyValid)) {
    const firstErr = riskErr || searchErrors[0];
    throw new Error(
      `抖店商机搜索接口异常（HTTP ${firstErr.status}, code=${firstErr.code}, msg=${firstErr.msg || "无返回"}, url=${searchOut?.pageUrl || ""}），未写入空缓存，请检查抖店浏览器是否触发风控/滑块验证或登录态失效`,
    );
  }
  for (const kw of uncachedKeywords) {
    const list = fetchedByKw?.[kw];
    if (!Array.isArray(list)) {
      rawByKeyword[kw] = [];
      continue; // 失败请求绝不写进缓存，避免污染后续 30 分钟
    }
    rawByKeyword[kw] = list;
    // 真实空结果只短缓存 3 分钟，有结果缓存 30 分钟
    const cacheAt = list.length > 0 ? Date.now() : Date.now() - (CLUE_SEARCH_TTL_MS - 3 * 60 * 1000);
    clueSearchCache.set(`${kw}::${cluesPerKeyword}`, { at: cacheAt, list });
  }
  }

  // Step 3: 聚合候选商机 + 剔除驳回黑名单 + 类目亲和度排序
  const blacklist = readDoudianClueBlacklist();
  const candidatesPerProduct = new Map<string, DoudianCandidateClue[]>();
  const clueIdsToParticiple = new Set<number>();

  for (const product of products) {
    const kws = kwResult.map[product.productId] || [];
    const prodCatParts = product.categoryPath
      .split(">")
      .map((s) => s.trim())
      .filter(Boolean);
    const prodFirstName = prodCatParts[0] || "";
    const prodLeafName = prodCatParts[prodCatParts.length - 1] || "";

    const seen = new Map<number, DoudianCandidateClue>();
    for (const kw of kws) {
      const list = Array.isArray(rawByKeyword?.[kw]) ? rawByKeyword[kw] : [];
      for (const raw of list) {
        if (seen.has(raw.clueId)) continue;
        const rawBrandLabel = String(raw.brandName || raw.brandNameEn || "").trim();
        // 抖店用 brand_id=596120136 / brand_name="无品牌" 表示通用无品牌
        const isNoBrandSentinel =
          Number(raw.brandId) === 596120136 || rawBrandLabel === "无品牌";
        const brandLabel = isNoBrandSentinel ? "" : rawBrandLabel;
        const isBrandClue =
          !isNoBrandSentinel && (Number(raw.brandId) > 0 || brandLabel.length > 0);
        if (!includeBrand && isBrandClue) continue;
        if (isOverlyGenericClue(raw.name)) continue;
        if (isHardwareBrandNoiseClue(raw.name)) continue;
        if (isCrossCategoryClue(product, raw)) continue;
        if (hasColorConflict(product.productTitle, raw.name)) continue;
        if (hasSizeConflict(product.productTitle, raw.name)) continue;
        if (isClueBlacklisted({ clueId: raw.clueId, name: raw.name }, blacklist)) continue;

        seen.set(raw.clueId, {
          ...raw,
          isBrandClue,
          brandLabel,
          requiredWords: [],
          matchedKeyword: kw,
        });
      }
    }

    const scored = Array.from(seen.values()).sort((a, b) => {
      const scoreOf = (c: DoudianCandidateClue) => {
        let s = 0;
        if (product.categoryId && c.thirdCid === product.categoryId) s += 100;
        else if (prodLeafName && c.categoryPath.includes(prodLeafName)) s += 80;
        else if (prodFirstName && c.categoryPath[0] === prodFirstName) s += 30;
        s += calcThemeOverlapScore(product.productTitle, c.name);
        if (!c.isBrandClue) s += 10;
        if (c.profitNames.length > 0) s += 5;
        return s;
      };
      return scoreOf(b) - scoreOf(a);
    });

    const sameLeafCat = scored.filter(
      (c) =>
        (product.categoryId && c.thirdCid === product.categoryId) ||
        (prodLeafName && c.categoryPath.includes(prodLeafName)),
    );
    const sameTopCat = scored.filter(
      (c) =>
        (product.categoryId && c.thirdCid === product.categoryId) ||
        (prodFirstName && c.categoryPath[0] === prodFirstName),
    );
    const pool = (sameLeafCat.length > 0 ? sameLeafCat : sameTopCat).slice(0, 20);
    candidatesPerProduct.set(product.productId, pool);
    for (const c of pool) clueIdsToParticiple.add(c.clueId);
  }

  // Step 4: 批量查平台官方分词 clue/query_participle（复用 60 分钟内存缓存）
  const clueIdList = Array.from(clueIdsToParticiple);
  const participleMap: Record<string, string[]> = {};
  const uncachedClueIds: number[] = [];
  const nowPart = Date.now();
  for (const cid of clueIdList) {
    const cached = participleCache.get(cid);
    if (cached && nowPart - cached.at < PARTICIPLE_TTL_MS) {
      participleMap[String(cid)] = cached.words;
      cacheHits++;
    } else {
      uncachedClueIds.push(cid);
    }
  }
  if (uncachedClueIds.length > 0) {
    const partScript = `
      const ids = ${JSON.stringify(uncachedClueIds)};
      return await page.evaluate(async (ids) => {
        const out = {};
        for (let i = 0; i < ids.length; i += 8) {
          const batch = ids.slice(i, i + 8);
          await Promise.all(batch.map(async (clueId) => {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 8000);
            try {
              const r = await fetch('/api/commop/business_chance_center/clue/query_participle', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ clue_id: clueId }),
                signal: ctrl.signal
              });
              const j = await r.json();
              if (Array.isArray(j?.data)) out[String(clueId)] = j.data.map(String);
            } catch {} finally {
              clearTimeout(timer);
            }
          }));
        }
        return out;
      }, ids);
    `;
    const fetchedPart =
      (await runBrowserScript<Record<string, string[]>>(
        profileId,
        pageIndex,
        partScript,
        35_000,
      )) || {};
    for (const cid of uncachedClueIds) {
      const words = Array.isArray(fetchedPart[String(cid)]) ? fetchedPart[String(cid)] : [];
      participleMap[String(cid)] = words;
      participleCache.set(cid, { at: Date.now(), words });
    }
  }

  const ledger = readDoudianLedger();
  const ledgerSet = new Set(
    ledger
      .filter((e) => e.status === "submitted")
      .map((e) => `${e.productId}:${e.clueId}`),
  );

  // Step 5: 确定性优先 + 关键时刻 AI 介入逐品优选 Top K + 60 权重硬门禁（并发 3 路）
  const plans: DoudianProductAssociatePlan[] = new Array(products.length);
  let anyAiRewriteUsed = false;
  let resolvedModel = kwResult.aiModel;

  const CONCURRENCY = 3;
  for (let i = 0; i < products.length; i += CONCURRENCY) {
    const batch = products.slice(i, i + CONCURRENCY);
    await Promise.all(
      batch.map(async (product, offset) => {
        const pool = (candidatesPerProduct.get(product.productId) || [])
          .map((c) => {
            const words = participleMap[String(c.clueId)];
            // 逐品模式必须保留平台官方完整分词，与页面实时校验口径一致（否则删掉非通用词会误判为「原标题已满足」导致提交时报缺商机词）
            const fullWords = Array.isArray(words)
              ? Array.from(new Set(words.map((w) => String(w || "").trim()).filter(Boolean)))
              : [];
            return {
              ...c,
              requiredWords: fullWords,
            };
          })
          .filter((c) => c.requiredWords.length > 0);

        const { picks, aiUsed, aiSaved, aiModel } = await selectAndRewriteForProduct(
          product,
          pool,
          maxCluesPerProduct,
          ledgerSet,
          aiMode,
        );
        if (aiUsed) {
          anyAiRewriteUsed = true;
          aiCallsUsed += 1;
        }
        if (aiSaved) aiCallsSaved += 1;
        if (aiModel && !resolvedModel) resolvedModel = aiModel;

        plans[i + offset] = {
          productId: product.productId,
          productTitle: product.productTitle,
          picUrl: product.picUrl,
          categoryPath: product.categoryPath,
          categoryId: product.categoryId,
          suggestSeoTitleWords: product.suggestSeoTitleWords,
          extractedKeywords: kwResult.map[product.productId] || [],
          totalCandidatesScanned: pool.length,
          picks,
        };
      }),
    );
  }

  return {
    plans,
    aiUsed: kwResult.aiUsed || anyAiRewriteUsed,
    aiModel: resolvedModel,
    aiNote: kwResult.aiNote,
    aiCallsUsed,
    aiCallsSaved,
    cacheHits,
    totalKeywordsSearched: uniqueKeywords.length,
    totalCluesFetched: clueIdList.length,
  };
}

/**
 * 能力 3：执行抽屉关联提交（默认 dryRun=true 安全模拟校验，不点最终保存）
 */
export async function executeDoudianAssociateItems(params: {
  profileId?: string;
  items: DoudianAssociateExecuteItem[];
  dryRun?: boolean;
}): Promise<{
  dryRun: boolean;
  total: number;
  successCount: number;
  failedCount: number;
  results: DoudianAssociateExecuteResult[];
}> {
  const items = Array.isArray(params.items) ? params.items : [];
  if (items.length === 0) {
    throw new Error("没有可执行的关联条目");
  }
  const dryRun = params.dryRun !== false;

  const { pageIndex, profileId } = await ensureDoudianPageIndex(params.profileId);
  const results: DoudianAssociateExecuteResult[] = [];

  for (const item of items) {
    const validation = validateDoudianTitle(item.newTitle, item.requiredWords || []);
    if (!validation.ok) {
      results.push({
        productId: item.productId,
        clueId: item.clueId,
        clueName: item.clueName,
        newTitle: item.newTitle,
        dryRun,
        success: false,
        status: "failed",
        message: `前置门禁未通过：${validation.errors.join("；")}`,
      });
      continue;
    }

    try {
      const execScript = `
        const target = ${JSON.stringify({
          productId: item.productId,
          clueName: item.clueName,
          newTitle: item.newTitle,
          dryRun,
        })};

        const searchUrl = ${JSON.stringify(DOUDIAN_SEARCH_URL)} + '?clueChannel=bu_all&clueId=' + encodeURIComponent(target.clueName);
        const findCardRect = async () => {
          await page.waitForSelector('[class*="cardContainer"]', { timeout: 12000 }).catch(() => null);
          await page.waitForTimeout(500);
          return await page.evaluate((clueName) => {
            const cards = Array.from(document.querySelectorAll('[class*="cardContainer"]'));
            let matched = cards.find((el) => el.innerText.includes(clueName));
            if (!matched && cards.length > 0) matched = cards[0];
            if (!matched) return null;
            const r = matched.getBoundingClientRect();
            return { x: r.x, y: r.y, w: r.width, h: r.height };
          }, target.clueName);
        };

        try {
          await page.goto(searchUrl, { waitUntil: 'commit', timeout: 25000 });
        } catch (e) {
          if (!String(e?.message || e).includes('ERR_ABORTED') || !page.url().includes('NewBusinessCenter/search')) throw e;
        }
        let cardRect = await findCardRect();
        if (!cardRect) {
          await page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => null);
          cardRect = await findCardRect();
        }

        if (!cardRect) {
          return { success: false, message: '商机搜索页未找到商机卡片：' + target.clueName };
        }

        await page.mouse.click(cardRect.x + cardRect.w / 2, cardRect.y + Math.min(80, cardRect.h / 3));
        const assocBtn = page.locator('.aurora-drawer-content-wrapper button').filter({ hasText: '关联商品' }).first();
        const assocVisible = await assocBtn.waitFor({ state: 'visible', timeout: 8000 }).then(() => true).catch(() => false);
        if (!assocVisible) {
          return { success: false, message: '商机详情抽屉中未找到「关联商品」按钮' };
        }
        await assocBtn.click();

        const drawer = page.locator('.aurora-drawer-content-wrapper').last();
        const searchInput = drawer.locator('input[placeholder*="商品名称"]').first();
        const searchVisible = await searchInput.waitFor({ state: 'visible', timeout: 8000 }).then(() => true).catch(() => false);
        if (!searchVisible) {
          return { success: false, message: '关联商品抽屉未找到商品搜索框' };
        }
        await searchInput.fill(target.productId);
        await drawer.locator('button').filter({ hasText: '查询' }).first().click();
        await page.waitForTimeout(1800);

        const rowCheckboxes = drawer.locator('tbody input[type="checkbox"]');
        if (await rowCheckboxes.count() === 0) {
          return { success: false, message: '关联抽屉中未搜到该商品 ID（可能类目不符或非售卖中）：' + target.productId };
        }
        await rowCheckboxes.first().click({ force: true });

        const titleInput = drawer.locator('tbody textarea, tbody input[type="text"]').first();
        const titleVisible = await titleInput.waitFor({ state: 'visible', timeout: 2500 }).then(() => true).catch(() => false);
        if (titleVisible) {
          await titleInput.fill(target.newTitle);
          await page.waitForTimeout(600);
        } else {
          // 勾选后无标题输入框（原标题已达标或不可改标），直接走页面提交按钮校验
          await page.waitForTimeout(300);
        }

        const readCheckState = async () => await page.evaluate(() => {
          const d = Array.from(document.querySelectorAll('.aurora-drawer-content-wrapper')).pop();
          if (!d) return null;
          const firstRow = d.querySelector('tbody tr');
          const counterEl = firstRow?.querySelector('[class*="TextCount"], [class*="Count"]');
          const liveCounter = counterEl ? counterEl.textContent.trim() : '';
          const hotWordLabels = Array.from(firstRow?.querySelectorAll('[class*="hotWordName"]') || []).map((el) => el.textContent.trim());
          const hasUnhitClueSection = hotWordLabels.includes('商机词');
          const remainingClueWords = [];
          if (hasUnhitClueSection && firstRow) {
            const labelEl = Array.from(firstRow.querySelectorAll('[class*="hotWordName"]')).find((el) => el.textContent.trim() === '商机词');
            const container = labelEl?.parentElement;
            if (container) {
              Array.from(container.querySelectorAll('[class*="singleHotWordBtn"], [class*="HotWordListBtn"]')).forEach((b) => {
                const t = b.textContent.trim();
                if (t) remainingClueWords.push(t);
              });
            }
          }
          const btns = Array.from(d.querySelectorAll('button'));
          const submitBtn =
            btns.find((b) => /保存并提交|确认提交|确认关联|提交/.test(b.innerText || '')) ||
            btns.filter((b) => /确定|确认|保存/.test(b.innerText || '')).pop();
          const inputEl = firstRow?.querySelector('textarea, input[type="text"]');
          return {
            liveCounter,
            hasUnhitClueSection,
            remainingClueWords,
            currentInputVal: inputEl ? String(inputEl.value || '') : '',
            submitBtnText: submitBtn ? String(submitBtn.innerText || '').trim() : '',
            submitButtonEnabled: submitBtn ? !submitBtn.disabled : false
          };
        });

        let checkState = await readCheckState();

        // 若有标题输入框且页面实时校验仍缺商机词或超 60 权重，原地把缺失词追加到末尾并微裁，救回可提交行
        if (titleVisible && checkState) {
          const overLimit = /^(\\d+)\\/(\\d+)$/.test(checkState.liveCounter || '')
            ? Number(checkState.liveCounter.split('/')[0]) > Number(checkState.liveCounter.split('/')[1])
            : false;
          if ((checkState.remainingClueWords && checkState.remainingClueWords.length > 0) || overLimit) {
            const W = (s) => { let w = 0; for (const c of String(s || '')) w += c.charCodeAt(0) <= 127 ? 1 : 2; return w; };
            const baseVal = String(checkState.currentInputVal || target.newTitle || '');
            const missingLive = Array.from(new Set((checkState.remainingClueWords || []).map((w) => String(w || '').trim()).filter(Boolean)));
            const suffixStr = missingLive.join('');
            const budget = 58 - W(suffixStr);
            if (budget > 0) {
              let kept = '';
              for (const c of baseVal) {
                if (W(kept + c) > budget) break;
                kept += c;
              }
              const rescued = (kept + suffixStr).trim();
              if (rescued && rescued !== baseVal) {
                await titleInput.fill(rescued);
                await page.waitForTimeout(500);
                checkState = await readCheckState();
              }
            }
          }
        }

        if (checkState && checkState.remainingClueWords && checkState.remainingClueWords.length > 0) {
          const cancelBtn = drawer.locator('button').filter({ hasText: '取消' }).first();
          if (await cancelBtn.count() > 0) await cancelBtn.click().catch(() => {});
          return {
            success: false,
            message: '页面校验提示仍缺少商机词：' + checkState.remainingClueWords.join('、') + (checkState.liveCounter ? '（字数 ' + checkState.liveCounter + '）' : ''),
            ...checkState
          };
        }

        if (!checkState || !checkState.submitButtonEnabled) {
          const cancelBtn = drawer.locator('button').filter({ hasText: '取消' }).first();
          if (await cancelBtn.count() > 0) await cancelBtn.click().catch(() => {});
          return {
            success: false,
            message: '前端「' + (checkState?.submitBtnText || '保存并提交') + '」按钮不可用' + (!titleVisible ? '（无改标输入框）' : '') + (checkState?.liveCounter ? ' 字数' + checkState.liveCounter : ''),
            ...(checkState || {})
          };
        }

        if (target.dryRun) {
          const cancelBtn = drawer.locator('button').filter({ hasText: '取消' }).first();
          if (await cancelBtn.count() > 0) await cancelBtn.click().catch(() => {});
          await page.waitForTimeout(400);
          return {
            success: true,
            status: 'verified',
            message: '模拟校验通过（已取消，未提交）',
            ...checkState
          };
        }

        let submitBtn = drawer.locator('button').filter({ hasText: /保存并提交|确认提交|确认关联|提交/ }).first();
        if (await submitBtn.count() === 0) {
          submitBtn = drawer.locator('button').filter({ hasText: /确定|确认|保存/ }).last();
        }
        await submitBtn.click();
        await page.waitForTimeout(2500);

        const afterSubmit = await page.evaluate(() => {
          const toasts = Array.from(document.querySelectorAll('[class*="aurora-message"], [class*="ant-message"], [class*="toast"], [role="alert"]'))
            .map((el) => el.textContent?.trim())
            .filter((t) => t && t.length <= 100 && !/^(通知中心|通知)/.test(t));
          return { toasts: Array.from(new Set(toasts)).slice(-3) };
        });

        return {
          success: true,
          status: 'submitted',
          message: afterSubmit.toasts.length > 0 ? afterSubmit.toasts.join(' | ') : '已点击保存并提交',
          ...checkState
        };
      `;

      const execRes = await runBrowserScript<any>(
        profileId,
        pageIndex,
        execScript,
        55_000,
      );

      const ok = !!execRes?.success;
      const status: "verified" | "submitted" | "failed" = !ok
        ? "failed"
        : dryRun
          ? "verified"
          : "submitted";

      const resultItem: DoudianAssociateExecuteResult = {
        productId: item.productId,
        clueId: item.clueId,
        clueName: item.clueName,
        newTitle: item.newTitle,
        dryRun,
        success: ok,
        status,
        message: String(execRes?.message || (ok ? "执行成功" : "执行失败")),
        liveCounter: execRes?.liveCounter,
        remainingClueWords: execRes?.remainingClueWords,
        submitButtonEnabled: execRes?.submitButtonEnabled,
      };
      results.push(resultItem);

      if (!dryRun) {
        appendDoudianLedger({
          productId: item.productId,
          productTitle: item.productTitle,
          clueId: item.clueId,
          clueName: item.clueName,
          oldTitle: item.productTitle,
          newTitle: item.newTitle,
          status: ok ? "submitted" : "failed",
          message: resultItem.message,
          at: new Date().toISOString(),
          decisionSource: item.decisionSource,
        });
      }
    } catch (err: any) {
      const msg = String(err?.message || err || "执行异常");
      results.push({
        productId: item.productId,
        clueId: item.clueId,
        clueName: item.clueName,
        newTitle: item.newTitle,
        dryRun,
        success: false,
        status: "failed",
        message: msg,
      });
      if (!dryRun) {
        appendDoudianLedger({
          productId: item.productId,
          productTitle: item.productTitle,
          clueId: item.clueId,
          clueName: item.clueName,
          oldTitle: item.productTitle,
          newTitle: item.newTitle,
          status: "failed",
          message: msg,
          at: new Date().toISOString(),
        });
      }
    }
  }

  const successCount = results.filter((r) => r.success).length;
  return {
    dryRun,
    total: results.length,
    successCount,
    failedCount: results.length - successCount,
    results,
  };
}

export interface DoudianAuditRecordRow {
  rowIndex: number;
  cells: string[];
  rawText: string;
  /** api = 平台接口 JSON（结构化，含 clueId / audit_status）；dom = 页面可见行（用于校准状态码） */
  source?: "api" | "dom";
  productId?: string;
  productTitle?: string;
  clueId?: number;
  clueName?: string;
  /** 接口 audit_status 原始码值 */
  auditStatusCode?: number;
  /** 接口 audit_msg 解析后的驳回原因 */
  auditMsg?: string;
  submitTime?: string;
  auditChangeTime?: string;
  hasProfit?: boolean;
  /** DOM 行里的审核状态文本（审核通过/审核驳回/审核中…），用于校准状态码含义 */
  statusText?: string;
}

export interface DoudianAuditFetchResult {
  url: string;
  tabs: string[];
  headers: string[];
  rows: DoudianAuditRecordRow[];
  /** 页面当前可见行，始终返回，供上层校准 audit_status 码值 */
  domRows: DoudianAuditRecordRow[];
  capturedApis: Array<{ url: string; status: number; data: any }>;
  dataMode: "api" | "api-partial" | "dom";
  apiTotal: number;
  apiPages: number;
  apiError?: string;
}

/**
 * 能力 4：查询抖店商机报名/审核进度列表（Records?activeTab=sign_up）
 *
 * 关键点：页面窗口只有 10 行，用它统计过审率必然失真。
 * 这里改成两条路拿全量结构化记录：
 * 1) 捕获页面加载/翻页时自己发出的 item_submit/common/list 响应（签名有效，最稳）；
 * 2) 重放该请求并按 page 分页（快，但签名可能过期）。
 * 两者都失败才退回 DOM 可见行。
 */
export async function fetchDoudianAuditRecords(params: {
  profileId?: string;
  limit?: number;
  /** 接口最多翻多少页（每页默认 50） */
  maxPages?: number;
  /** 接口分页大小 */
  apiPageSize?: number;
}): Promise<DoudianAuditFetchResult> {
  const limit = Math.min(200, Math.max(1, Number(params.limit) || 20));
  const maxPages = Math.min(60, Math.max(1, Number(params.maxPages) || 25));
  const apiPageSize = Math.min(200, Math.max(10, Number(params.apiPageSize) || 100));
  const { pageIndex, profileId } = await ensureDoudianPageIndex(params.profileId);

  const script = `
    const targetUrl = ${JSON.stringify(DOUDIAN_RECORDS_URL)};
    const maxPages = ${maxPages};
    const apiPageSize = ${apiPageSize};
    const domMaxRows = ${limit};
    const captured = [];
    let apiReq = null;

    const onRequest = (req) => {
      try {
        if (apiReq || !req.url().includes('item_submit/common/list')) return;
        apiReq = { url: req.url(), method: req.method(), postData: req.postData() || '', headers: req.headers() };
      } catch (e) {}
    };
    const onResponse = async (resp) => {
      try {
        const u = resp.url();
        if (!u.includes('business_chance_center')) return;
        const ct = resp.headers()['content-type'] || '';
        if (!ct.includes('json')) return;
        const json = await resp.json().catch(() => null);
        if (json) captured.push({ url: u, status: resp.status(), data: json });
      } catch (e) {}
    };

    page.on('request', onRequest);
    page.on('response', onResponse);
    try {
      try {
        await page.goto(targetUrl, { waitUntil: 'commit', timeout: 25000 });
      } catch (e) {
        if (!String((e && e.message) || e).includes('ERR_ABORTED') || !page.url().includes('NewBusinessCenter/Records')) throw e;
      }
      await page.waitForSelector('table tbody tr, [class*="empty"], [class*="Empty"]', { timeout: 12000 }).catch(() => null);
      await page.waitForTimeout(2500);
    } finally {
      page.off('response', onResponse);
      page.off('request', onRequest);
    }

    const readDom = async (maxRows) => page.evaluate((limit) => {
      const tabs = Array.from(document.querySelectorAll('[role="tab"], [class*="tab-item"], [class*="tabs-tab"]'))
        .map((el) => (el.textContent || '').replace(/\\s+/g, ' ').trim())
        .filter((t) => t && t.length <= 40);
      const headers = Array.from(document.querySelectorAll('table thead th'))
        .map((el) => (el.textContent || '').replace(/\\s+/g, ' ').trim())
        .filter(Boolean);
      const trList = Array.from(document.querySelectorAll('table tbody tr')).slice(0, limit);
      const rows = trList.map((tr, idx) => {
        const cells = Array.from(tr.querySelectorAll('td')).map((td) =>
          (td.innerText || td.textContent || '').replace(/\\s+/g, ' ').trim()
        );
        const rawText = (tr.innerText || '').replace(/\\s+/g, ' ').trim();
        const idMatch = rawText.match(/(?:ID|编号)[：:]\\s*(\\d{10,25})/) || rawText.match(/\\b(\\d{15,20})\\b/);
        return {
          rowIndex: idx,
          cells,
          rawText,
          productId: idMatch ? idMatch[1] : undefined,
          clueName: (cells[1] || '').split(/\\s+/)[0] || undefined,
          statusText: cells[2] || '',
        };
      });
      return { url: location.href, tabs: Array.from(new Set(tabs)), headers, rows };
    }, maxRows);

    const first = await readDom(domMaxRows);
    const domRows = first.rows.map((r, i) => Object.assign({}, r, { rowIndex: i, source: 'dom' }));

    const normApi = (it, idx) => {
      const pi = (it && it.product_info) || {};
      const rawMsg = (it && (it.audit_msg || it.audit_message)) || '';
      let msg = '';
      if (rawMsg) {
        try {
          const parsed = JSON.parse(rawMsg);
          msg = Array.isArray(parsed) ? parsed.filter(Boolean).join('；') : String(parsed || '');
        } catch (e) {
          msg = String(rawMsg);
        }
      }
      const toIso = (ts) => {
        const n = Number(ts);
        return n > 0 ? new Date(n).toISOString() : '';
      };
      return {
        rowIndex: idx,
        cells: [],
        rawText: [pi.product_title, it && it.clue_name, msg].filter(Boolean).join(' | '),
        source: 'api',
        productId: String(pi.product_id || ''),
        productTitle: pi.product_title || '',
        clueId: Number((it && it.clue_id) || 0),
        clueName: (it && it.clue_name) || '',
        auditStatusCode: Number(it && it.audit_status),
        auditMsg: msg,
        submitTime: toIso(it && it.submit_time),
        auditChangeTime: toIso(it && it.audit_change_time),
        hasProfit: !!(it && it.has_profit),
      };
    };

    const apiRows = [];
    const seenKeys = new Set();
    let apiTotal = 0;
    let apiPages = 0;
    let apiError = '';

    const absorbJson = (json) => {
      const node = json && json.data;
      const list = Array.isArray(node && node.data)
        ? node.data
        : Array.isArray(node && node.list)
          ? node.list
          : Array.isArray(node)
            ? node
            : null;
      if (!list) return -1;
      const totalCandidate = Number(
        (node && (node.total || node.total_count)) ||
          (node && node.pagination && (node.pagination.total || node.pagination.total_count)) ||
          (json && json.total) ||
          0,
      );
      if (totalCandidate > 0) apiTotal = totalCandidate;
      let fresh = 0;
      list.forEach((it) => {
        const row = normApi(it, apiRows.length);
        const key = row.productId + '#' + row.clueId;
        if (seenKeys.has(key)) return;
        seenKeys.add(key);
        apiRows.push(row);
        fresh += 1;
      });
      return fresh;
    };

    // A. 页面加载时自己发出的响应（签名有效）
    captured.forEach((c) => {
      if (String(c.url).includes('item_submit/common/list')) absorbJson(c.data);
    });

    // B. 重放接口分页（快，签名可能过期）
    if (apiReq) {
      const skipHeaders = new Set(['host', 'connection', 'content-length', 'accept-encoding', 'cookie']);
      const headers = {};
      Object.keys(apiReq.headers || {}).forEach((k) => {
        if (skipHeaders.has(String(k).toLowerCase())) return;
        headers[k] = apiReq.headers[k];
      });
      const isJsonBody = /^[\\[{]/.test(String(apiReq.postData || '').trim());
      let emptyStreak = 0;
      try {
        // 只重放第 1 页（换成 50 条/页一次拿 50 条）。翻第 2 页会被平台风控拦截
        // （10001010A 当前环境存在风险），而且会把整个会话标记成风险环境，
        // 所以后续翻页一律交给页面自己的控件，这里绝不连续重放。
        for (let p = 1; p <= 1; p += 1) {
          const u = new URL(apiReq.url);
          let body = apiReq.postData;
          let bodyHasPageField = false;
          if (isJsonBody) {
            try {
              const obj = JSON.parse(body || '{}');
              Object.keys(obj).forEach((k) => {
                if (/^(page|page_no|pageNo|page_index|pageIndex|pn|offset)$/i.test(k)) {
                  bodyHasPageField = true;
                  if (p > 1) obj[k] = typeof obj[k] === 'number' ? p : String(p);
                } else if (/^(size|page_size|pageSize|page_limit|limit)$/i.test(k)) {
                  obj[k] = typeof obj[k] === 'number' ? apiPageSize : String(apiPageSize);
                }
              });
              body = JSON.stringify(obj);
            } catch (e) {}
          }
          if (!bodyHasPageField) {
            if (!u.searchParams.has('page') && !u.searchParams.has('page_no') && !u.searchParams.has('pageNo')) {
              u.searchParams.set('page', String(p));
            }
            if (!u.searchParams.has('size') && !u.searchParams.has('page_size') && !u.searchParams.has('pageSize')) {
              u.searchParams.set('page_size', String(apiPageSize));
            }
          }
          const resp = await page.request.fetch(u.toString(), {
            method: apiReq.method || 'GET',
            headers: isJsonBody ? Object.assign({}, headers, { 'content-type': 'application/json' }) : headers,
            data: (apiReq.method || 'GET') === 'GET' ? undefined : body,
            failOnStatusCode: false,
            timeout: 20000,
          });
          const text = await resp.text();
          let json = null;
          try { json = JSON.parse(text); } catch (e) {}
          const fresh = absorbJson(json);
          if (fresh < 0) {
            apiError = '重放第 ' + p + ' 页返回非列表(HTTP ' + resp.status() + ')：' + String(text).slice(0, 120);
            break;
          }
          if (!fresh) {
            emptyStreak += 1;
            if (emptyStreak >= 2) {
              apiError = '自第 ' + (p - 1) + ' 页起连续无新增（接口可能忽略翻页参数）';
              break;
            }
            continue;
          }
          emptyStreak = 0;
          apiPages = p;
          if (apiTotal && apiRows.length >= apiTotal) break;
        }
      } catch (e) {
        apiError = String((e && e.message) || e);
      }
    } else {
      apiError = '未捕获到 item_submit/common/list 请求';
    }

    // C. 页面翻页兜底：接口重放到第 2 页会被风控拦（10001010A），
    //    只能驱动页面自己的翻页控件，把每一页的接口响应吸收回来。
    const needMore = apiRows.length < Math.max(15, Math.floor(apiTotal * 0.6));
    if (needMore) {
      await page.waitForTimeout(1200);
      const absorbOnResponse = async (resp) => {
        try {
          if (!resp.url().includes('item_submit/common/list')) return;
          const json = await resp.json().catch(() => null);
          if (json) absorbJson(json);
        } catch (e) {}
      };
      page.on('response', absorbOnResponse);

      const firstRowKey = async () => {
        const probe = await readDom(1).catch(() => null);
        const row = probe && probe.rows && probe.rows[0];
        return row ? row.rawText : '';
      };

      const clickNextPage = async (targetPage) => {
        const candidates = [
          '.semi-page-next:not(.semi-page-disabled)',
          '.arco-pagination-item-next:not(.arco-pagination-item-disabled)',
          '.ant-pagination-next:not(.ant-pagination-disabled)',
          'li[title="下一页"]',
          'button[title="下一页"]',
          '[aria-label="下一页"]',
          '[aria-label="Next Page"]',
          '[class*="pagination"] [class*="next"]:not([class*="disabled"])',
          '[class*="page"] [class*="next"]:not([class*="disabled"])',
          '[class*="pager"] [class*="next"]:not([class*="disabled"])',
          '[class*="pagination"] button:last-of-type',
          '[class*="pager"] button:last-of-type',
          '[class*="pagination"] li:last-child',
          '[class*="page-item"]:last-child',
        ];
        for (const sel of candidates) {
          const el = page.locator(sel).first();
          const cnt = await el.count().catch(() => 0);
          if (!cnt) continue;
          const disabled = await el.isDisabled().catch(() => false);
          const aria = await el.getAttribute('aria-disabled').catch(() => null);
          const cls = (await el.getAttribute('class').catch(() => '')) || '';
          if (disabled || aria === 'true' || /disabled/i.test(cls)) continue;
          const ok = await el
            .click({ timeout: 4000 })
            .then(() => true)
            .catch(() => false);
          if (ok) return true;
        }
        // 再兜底：直接点页码（限定在分页容器内，避免误点商品行里的数字）
        const num = page
          .locator(
            '[class*="pagination"] li, [class*="pagination"] button, [class*="pager"] li, [class*="pager"] button, [class*="page-item"]',
          )
          .filter({ hasText: new RegExp('^\\s*' + targetPage + '\\s*$') })
          .first();
        if (await num.count().catch(() => 0)) {
          const ok = await num
            .click({ timeout: 4000 })
            .then(() => true)
            .catch(() => false);
          if (ok) return true;
        }
        // 最后兜底：分页跳转输入框（「跳至 X 页」）
        const jump = page
          .locator(
            '[class*="pagination"] input[type="text"], [class*="pagination"] input[type="number"], [class*="pager"] input, [class*="jump"] input',
          )
          .first();
        if (await jump.count().catch(() => 0)) {
          const ok = await jump
            .fill(String(targetPage), { timeout: 3000 })
            .then(() => jump.press('Enter', { timeout: 3000 }))
            .then(() => true)
            .catch(() => false);
          if (ok) return true;
        }
        return false;
      };

      try {
        let currentPage = 1;
        let stalled = 0;
        const maxUiPages = Math.min(maxPages, 20);
        while (currentPage < maxUiPages) {
          if (apiTotal && apiRows.length >= apiTotal) break;
          const before = await firstRowKey();
          const clicked = await clickNextPage(currentPage + 1);
          if (!clicked) {
            if (!apiError) apiError = '未找到可用的翻页控件（已停在 ' + currentPage + ' 页）';
            break;
          }
          let changed = false;
          for (let i = 0; i < 8; i += 1) {
            await page.waitForTimeout(700);
            const now = await firstRowKey();
            if (now && now !== before) {
              changed = true;
              break;
            }
          }
          if (!changed) {
            stalled += 1;
            if (stalled >= 2) {
              if (!apiError) apiError = '点击翻页后数据未变化（停在 ' + currentPage + ' 页）';
              break;
            }
            continue;
          }
          stalled = 0;
          currentPage += 1;
          const next_ = await readDom(domMaxRows);
          next_.rows.forEach((r) =>
            domRows.push(Object.assign({}, r, { rowIndex: domRows.length, source: 'dom' })),
          );
        }
      } finally {
        page.off('response', absorbOnResponse);
      }
    }

    const dataMode = apiRows.length === 0 ? 'dom' : apiTotal && apiRows.length < apiTotal ? 'api-partial' : 'api';

    return {
      url: first.url,
      tabs: first.tabs,
      headers: first.headers,
      rows: apiRows.length ? apiRows : domRows.slice(0, 200),
      domRows: domRows.slice(0, 300),
      capturedApis: captured.slice(0, 6),
      dataMode,
      apiTotal,
      apiPages,
      apiError,
    };
  `;

  const res = await runBrowserScript<DoudianAuditFetchResult>(profileId, pageIndex, script, 180_000);

  return {
    url: String(res?.url || DOUDIAN_RECORDS_URL),
    tabs: Array.isArray(res?.tabs) ? res.tabs : [],
    headers: Array.isArray(res?.headers) ? res.headers : [],
    rows: Array.isArray(res?.rows) ? res.rows : [],
    domRows: Array.isArray(res?.domRows) ? res.domRows : [],
    capturedApis: Array.isArray(res?.capturedApis) ? res.capturedApis : [],
    dataMode: res?.dataMode === "api" || res?.dataMode === "api-partial" ? res.dataMode : "dom",
    apiTotal: Number(res?.apiTotal || 0),
    apiPages: Number(res?.apiPages || 0),
    apiError: res?.apiError ? String(res.apiError) : undefined,
  };
}
