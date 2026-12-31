import fs from "fs";
import path from "path";
import { getOrCreateBrowser } from "../services/BrowserService.js";
import { ImageManager } from "../services/ImageManager.js";
import { PageOperator } from "../services/PageOperator.js";
import { isShopPlatformLoggedIn, checkShopPlatformLoginState } from "./shopLoginFeatures.js";
import { logger } from "../utils/logger.js";
import { resolveStock, resolvePrice } from "../utils/skuRandom.js";
// 暂不开启主图视频智能成片，保留模块便于后续恢复
// import { generateDoudianMainVideo } from "./doudianMainVideo.js";

const PLATFORM_KEY = "doudian";
const DEFAULT_CREATE_URL = "https://fxg.jinritemai.com/ffa/g/create";
const PREVIEW_IMAGE_SELECTORS = [
  '[class*="upload"] img',
  '[class*="Upload"] img',
  '[class*="image"] img',
  '[class*="Image"] img',
  '[class*="picture"] img',
  '[class*="Picture"] img',
  ".arco-upload-list img",
  ".semi-upload-list img",
  ".ant-upload-list img",
  'img[src^="blob:"]',
  'img[src^="data:image/"]',
];
const MAIN_IMAGE_FIELD_SELECTOR = '[attr-field-id="主图"]';
const MAIN_IMAGE_DELETE_STANDARD_SELECTOR =
  '[class*="hoverBottomWrapper"] > div:nth-child(2)';
const MAIN_IMAGE_DELETE_HOVER_DELAY_MS = 320;
const DETAIL_IMAGE_FIELD_SELECTOR = '[attr-field-id="商品详情"]';
const DETAIL_IMAGE_HOVER_SELECTOR = `${DETAIL_IMAGE_FIELD_SELECTOR} [class*="styles_imgWrapper__"]`;
const DETAIL_IMAGE_DELETE_STANDARD_SELECTOR = `${DETAIL_IMAGE_FIELD_SELECTOR} [class*="styles_iconDelete__"]`;
const DETAIL_IMAGE_DELETE_HOVER_DELAY_MS = 320;
const DETAIL_IMAGE_FILL_FROM_MAIN_TEXT = "从主图填入";
const DETAIL_ADVANCED_EDIT_TEXT = "高级编辑";
// 注意：这是“创建文本详情”的入口元素，不是弹窗容器。
// 点击它之后才会出现文本编辑框（textarea）。
const DETAIL_CREATE_TEXT_SELECTOR = '[class^="style_component__"]';
const DETAIL_TEXTAREA_PLACEHOLDER = "请输入文本内容";
const DETAIL_TEXTAREA_SELECTOR = `textarea[placeholder="${DETAIL_TEXTAREA_PLACEHOLDER}"]`;
const DETAIL_SAVE_TEXT = "保存";
const DOUDIAN_PUBLISH_SUCCESS_TEXT_PATTERNS = [
  "商品提交成功",
  "商品创建成功",
  "发布成功",
  "提交成功",
  "创建成功",
  "继续发布商品视频",
  "分享到抖音",
];
const DOUDIAN_PUBLISH_FAILURE_TEXT_PATTERNS = [
  "发布失败",
  "提交失败",
  "创建失败",
  "保存失败",
];
const DOUDIAN_PUBLISH_BUTTON_TEXTS = [
  "发布商品",
  "提交商品",
  "立即发布",
  "确认发布",
  "保存并发布",
  "提交审核",
];

function toUserFriendlyPath(filePath) {
  return String(filePath || "").replace(/\\/g, "/");
}

function getPathFileName(filePath) {
  return path.posix.basename(toUserFriendlyPath(filePath));
}

function normalizeTitle(title) {
  return String(title || "")
    .trim()
    .slice(0, 30);
}

function normalizeHoverMode(value) {
  return String(value || "")
    .trim()
    .toLowerCase() === "js"
    ? "js"
    : "native";
}

async function fillInputsBySelectorList(page, selectors, value, logPrefix) {
  const normalizedValue = String(value ?? "").trim();
  if (!normalizedValue) {
    logger.info(`抖店${logPrefix}：值为空，跳过填写`);
    return 0;
  }

  for (const selector of selectors) {
    try {
      const inputs = page.locator(selector);
      const inputCount = await inputs.count();
      logger.info(
        `抖店${logPrefix}：准备填写，selector=${selector}, inputCount=${inputCount}, value=${normalizedValue}`,
      );

      if (inputCount <= 0) {
        continue;
      }

      let filledCount = 0;
      for (let index = 0; index < inputCount; index += 1) {
        const input = inputs.nth(index);
        await input.waitFor({ timeout: 5000, state: "visible" });
        await input.scrollIntoViewIfNeeded().catch(() => undefined);
        await input.click({ clickCount: 3 }).catch(() => undefined);
        await input.fill("").catch(() => undefined);
        await input.fill(normalizedValue);
        filledCount += 1;
        logger.info(`抖店${logPrefix}：已填写 input[${index}]`);
      }

      if (filledCount > 0) {
        return filledCount;
      }
    } catch (error) {
      logger.warn(
        `抖店${logPrefix}：selector=${selector} 填写失败: ${error?.message || error}`,
      );
    }
  }

  return 0;
}

/**
 * 按语义优先级逐个尝试选择器，返回第一个命中的 locator。
 *
 * 与“把多个选择器用逗号合并成一个大集合”不同：合并时只要有一个宽松选择器
 * （例如 td[class*="attr-column-field_num"] input，会命中商品编码列），
 * 命中的元素就会混入其它列，后续按 nth(i) 序号填写时就会串列
 * —— 库存值被写进编码框、编码又覆盖回去，表现就是「编码填进库存里」。
 * 改成逐个尝试后，同一字段只可能来自同一个语义定位，不会再跨列。
 */
async function resolveFieldInputs(page, selectors) {
  for (const selector of selectors) {
    try {
      const locator = page.locator(selector);
      const count = await locator.count();
      if (count > 0) {
        return { locator, count, selector };
      }
    } catch (error) {
      logger.warn(
        `抖店字段定位失败: selector=${selector} ${error?.message || error}`,
      );
    }
  }
  return { locator: null, count: 0, selector: "" };
}

/**
 * 统计 SKU 表格里真正的数据行数。
 *
 * 用来区分两种完全不同的故障：
 *  - 表格 8 行、只匹配到 7 个输入框 → 某行的 input 没被选择器命中（会整体错位一格）
 *  - 表格 7 行、配置 8 条 → 配置多配了一条（与定位无关）
 */
async function countSkuTableRows(page) {
  try {
    return await page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll("tr")).filter((tr) =>
        tr.querySelector('td[class*="attr-column-field"]'),
      );
      return rows.length;
    });
  } catch (error) {
    logger.warn(`抖店SKU表格行数统计失败: ${error?.message || error}`);
    return 0;
  }
}

/**
 * 抖店 SKU 表格是虚拟滚动列表（容器 class 为 ecom-g-table-tbody-virtual-holder-inner），
 * DOM 里同时只保留视口附近的 6~7 行，滚出视口的行会被销毁、滚入时才新建。
 *
 * 因此绝对不能用 page.locator(...).nth(i) 按顺序填写：
 * 那样只能碰到“当前恰好渲染出来”的那几行，表现为「只填了前 6 个 / 第一行空着 /
 * 后面的配置被静默丢弃」。必须滚动让目标行渲染出来，再按 data-row-key 精确定位。
 */
const DOUDIAN_VIRTUAL_BODY = ".ecom-g-table-tbody-virtual";

/** 每个 page 的行 key 缓存，避免库存/编码/价格三段各滚动一遍 */
const skuRowKeyCache = new WeakMap();

async function isVirtualSkuTable(page) {
  try {
    return await page.evaluate((sel) => {
      const body = document.querySelector(sel);
      if (!body) return false;
      return document.querySelectorAll("tr[data-row-key]").length > 0;
    }, DOUDIAN_VIRTUAL_BODY);
  } catch (error) {
    return false;
  }
}

/** 把 SKU 表格滚进视口并返回其中心坐标（鼠标落在屏幕外时 wheel 完全无效） */
async function focusVirtualTableCenter(page) {
  await page
    .evaluate((sel) => {
      document.querySelector(sel)?.scrollIntoView({ block: "center" });
    }, DOUDIAN_VIRTUAL_BODY)
    .catch(() => undefined);
  await page.waitForTimeout(400);
  const box = await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    return {
      x: Math.round(rect.x + rect.width / 2),
      y: Math.round(rect.y + rect.height / 2),
      height: Math.round(rect.height),
    };
  }, DOUDIAN_VIRTUAL_BODY);
  if (box) {
    await page.mouse.move(box.x, box.y).catch(() => undefined);
  }
  return box;
}

/** 向上滚到虚拟列表顶部 */
async function scrollVirtualTableToTop(page, box) {
  if (!box) return;
  await page.mouse.move(box.x, box.y).catch(() => undefined);
  for (let i = 0; i < 12; i += 1) {
    await page.mouse.wheel(0, -600).catch(() => undefined);
    await page.waitForTimeout(90);
  }
}

async function readVirtualRows(page) {
  try {
    return await page.evaluate(() =>
      Array.from(document.querySelectorAll("tr[data-row-key]")).map((tr) => ({
        key: String(tr.dataset.rowKey || "").trim(),
        spec: String(tr.querySelector("td")?.innerText || "")
          .trim()
          .replace(/\s+/g, " ")
          .slice(0, 40),
      })),
    );
  } catch (error) {
    return [];
  }
}

/**
 * 滚动一遍整张虚拟表格，收集所有出现过的行（按 data-row-key 排序 = 真实的 SKU 顺序）。
 */
async function collectAllSkuRowKeys(page, box) {
  await scrollVirtualTableToTop(page, box);
  const keys = new Map();
  const collect = async () => {
    const rows = await readVirtualRows(page);
    rows.forEach((row) => {
      if (row.key) keys.set(row.key, row.spec);
    });
  };
  await collect();
  await page.mouse.move(box.x, box.y).catch(() => undefined);
  for (let i = 0; i < 25; i += 1) {
    await page.mouse.wheel(0, 220).catch(() => undefined);
    await page.waitForTimeout(150);
    await collect();
  }
  const rows = Array.from(keys.entries())
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .map(([key, spec]) => ({ key, spec }));
  logger.info(
    `抖店虚拟表格：滚动采集到 ${rows.length} 行 SKU` +
      (rows.length > 0
        ? `，key 范围 ${rows[0].key}~${rows[rows.length - 1].key}`
        : ""),
  );
  return rows;
}

/** 取得当前页面的 SKU 行列表（含滚动采集与缓存） */
async function getSkuRows(page) {
  const cached = skuRowKeyCache.get(page);
  if (cached) return cached;
  const box = await focusVirtualTableCenter(page);
  const rows = box ? await collectAllSkuRowKeys(page, box) : [];
  const result = { rows, box };
  skuRowKeyCache.set(page, result);
  return result;
}

/** 向下滚动直到目标行被渲染出来（填写顺序自上而下，目标行总在当前位置下方） */
async function ensureRowRendered(page, box, rowKey, maxTries = 25) {
  for (let i = 0; i < maxTries; i += 1) {
    try {
      const count = await page.locator(`tr[data-row-key="${rowKey}"]`).count();
      if (count > 0) return true;
    } catch (error) {
      // 忽略单次查询异常，继续滚动重试
    }
    if (!box) return false;
    await page.mouse.move(box.x, box.y).catch(() => undefined);
    await page.mouse.wheel(0, 160).catch(() => undefined);
    await page.waitForTimeout(140);
  }
  return false;
}

/**
 * 列出 SKU 表格里每一行的规格名。
 *
 * 页面能填多少条 SKU 完全由模板（copyId）的规格组合决定，与配置写多少条无关。
 * 配置条数与页面行数不一致时，把页面实际规格名打出来，用户就能逐条对照，
 * 立刻看出是多配了一条、还是模板里缺了这个规格。
 */
async function describeSkuTableSpecs(page) {
  try {
    return await page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll("tr")).filter((tr) =>
        tr.querySelector('td[class*="attr-column-field"]'),
      );
      return rows.map((tr, index) => {
        const cells = Array.from(tr.querySelectorAll("td"));
        return {
          index,
          spec: cells
            .slice(0, 3)
            .map((cell) => String(cell.innerText || cell.textContent || "").trim())
            .filter(Boolean)
            .join(" | ")
            .slice(0, 90),
        };
      });
    });
  } catch (error) {
    logger.warn(`抖店SKU规格清单采集失败: ${error?.message || error}`);
    return [];
  }
}

/**
 * 打印“页面实际 SKU 规格清单”，并在配置条数与页面行数不一致时给出可操作的提示。
 */
async function logSkuSpecMismatch(page, label, inputCount, configCount) {
  if (inputCount === configCount) return;
  const specs = await describeSkuTableSpecs(page);
  if (specs.length > 0) {
    logger.warn(`抖店${label}：页面 SKU 规格清单（共 ${specs.length} 行）→`);
    specs.forEach((item) => {
      logger.warn(`抖店${label}：  第 ${item.index + 1} 行 规格="${item.spec}"`);
    });
  }
  if (configCount > inputCount) {
    logger.warn(
      `抖店${label}：配置有 ${configCount} 条，但页面只有 ${inputCount} 行 SKU，` +
        `多出的 ${configCount - inputCount} 条配置无处可填（通常是模板里没有对应规格，或配置多复制了一条）`,
    );
  } else {
    logger.warn(
      `抖店${label}：配置只有 ${configCount} 条，但页面有 ${inputCount} 行 SKU，` +
        `后面的 ${inputCount - configCount} 行会保持模板原值`,
    );
  }
}

/**
 * 采集某个字段定位到的每个输入框的“行锚点”，用于核对 nth(i) 与页面视觉行的对应关系。
 *
 * 一旦中间某一行的 input 没被选择器命中，后面所有行都会整体错位一格：
 * 表现就是「第一行价格空着、配置里最后一条无处可填」。打印 rowIndex 后，
 * 只要发现编号从 1 开始（缺 0）或出现跳号，就能一眼定位是第几行漏了。
 */
async function describeSkuInputAnchors(page, selector) {
  try {
    return await page.evaluate((sel) => {
      const nodes = Array.from(document.querySelectorAll(sel));
      return nodes.map((el, index) => {
        const td = el.closest("td");
        const tr = el.closest("tr");
        const cells = tr ? Array.from(tr.querySelectorAll("td")) : [];
        const rowText = cells
          .slice(0, 2)
          .map((cell) => String(cell.innerText || cell.textContent || "").trim())
          .filter(Boolean)
          .join(" | ");
        return {
          index,
          placeholder: String(el.getAttribute("placeholder") || "").trim(),
          value: el.value === undefined ? "" : String(el.value),
          colClass: td ? String(td.className || "").trim() : "",
          rowIndex:
            tr && tr.parentElement
              ? Array.from(tr.parentElement.children).indexOf(tr)
              : -1,
          rowText: rowText.slice(0, 80),
        };
      });
    }, selector);
  } catch (error) {
    logger.warn(`抖店字段锚点采集失败: ${error?.message || error}`);
    return [];
  }
}

/**
 * 按“行”归并输入框：每个 tr 只取该行内第一个命中的 input，返回它在全局集合里的序号。
 *
 * 用于兜底「同一行存在多个同列语义输入框」（例如销售价 + 市场价都在
 * attr-column-field_price 前缀下），这时按全局序号填写会整体错位。
 */
async function resolveRowAnchoredIndexes(page, selector) {
  try {
    return await page.evaluate((sel) => {
      const all = Array.from(document.querySelectorAll(sel));
      const byRow = new Map();
      all.forEach((el, index) => {
        const tr = el.closest("tr");
        const key = tr || el;
        if (!byRow.has(key)) byRow.set(key, index);
      });
      return Array.from(byRow.values());
    }, selector);
  } catch (error) {
    logger.warn(`抖店逐行定位失败: ${error?.message || error}`);
    return [];
  }
}

function readInputValue(input) {
  return input.inputValue().catch(() => "");
}

function normalizeFilledValue(value) {
  return String(value === undefined || value === null ? "" : value)
    .replace(/[,\s￥¥元]/g, "")
    .trim();
}

/**
 * 判断回读到的值是否与写入值一致（容忍 "24.88" / "24.880" / "24.88 元" 这类差异）
 */
function isFilledValueMatched(actual, expected) {
  const normalizedActual = normalizeFilledValue(actual);
  const normalizedExpected = normalizeFilledValue(expected);
  if (!normalizedActual) return false;
  if (normalizedActual === normalizedExpected) return true;
  const actualNumber = Number(normalizedActual);
  const expectedNumber = Number(normalizedExpected);
  if (Number.isFinite(actualNumber) && Number.isFinite(expectedNumber)) {
    return Math.abs(actualNumber - expectedNumber) < 0.005;
  }
  return false;
}

/**
 * 写入一个 SKU 输入框，并在写完后回读校验。
 *
 * 只 fill 不回读时，抖店前端（受控组件 / 校验拦截 / 失焦重置）可能悄悄把值吃掉，
 * 日志上却显示“已填写”。回读不一致时改用逐字输入重试一次，仍不一致就明确告警。
 */
async function fillSkuInput(input, value, logLabel) {
  await input.waitFor({ timeout: 5000, state: "visible" });
  await input.scrollIntoViewIfNeeded().catch(() => undefined);
  await input.click({ clickCount: 3 }).catch(() => undefined);
  await input.fill("").catch(() => undefined);
  await input.fill(String(value));

  let actual = await readInputValue(input);
  if (isFilledValueMatched(actual, value)) {
    return { ok: true, actual, retried: false };
  }

  // 受控组件常常要求真实的键盘事件，fill 只设置 value 不触发 input 事件
  await input.click({ clickCount: 3 }).catch(() => undefined);
  await input.press("Control+a").catch(() => undefined);
  await input
    .type(String(value), { delay: 20 })
    .catch(() => undefined);
  await input.evaluate((el) => {
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    el.blur?.();
  }).catch(() => undefined);

  actual = await readInputValue(input);
  const ok = isFilledValueMatched(actual, value);
  if (!ok) {
    logger.warn(
      `抖店${logLabel}：回读校验失败，期望=${value}，实际=${actual || "(空)"}`,
    );
  }
  return { ok, actual, retried: true };
}

function isLikelyPreviewImageMeta(src, width, height) {
  const normalizedSrc = String(src || "").trim();
  const normalizedWidth = Number(width || 0);
  const normalizedHeight = Number(height || 0);
  if (!normalizedSrc) return false;
  return normalizedWidth > 32 || normalizedHeight > 32;
}

function resolveCreateUrl(copyId) {
  const normalizedCopyId = String(copyId || "").trim();
  return normalizedCopyId
    ? `${DEFAULT_CREATE_URL}?copyid=${encodeURIComponent(normalizedCopyId)}`
    : DEFAULT_CREATE_URL;
}

async function countUploadedPreviewImages(page) {
  try {
    return await page.evaluate((selectors) => {
      const nodes = selectors.flatMap((selector) =>
        Array.from(document.querySelectorAll(selector)),
      );
      const uniqueKeys = new Set();

      nodes.forEach((node) => {
        if (!(node instanceof HTMLImageElement)) return;
        const src = node.currentSrc || node.src || "";
        const width = node.naturalWidth || node.width || 0;
        const height = node.naturalHeight || node.height || 0;
        if (!src) return;
        if (width > 32 || height > 32) {
          uniqueKeys.add(`${src}|${width}|${height}`);
        }
      });

      return uniqueKeys.size;
    }, PREVIEW_IMAGE_SELECTORS);
  } catch (error) {
    logger.warn(`抖店统计已上传图片候选失败: ${error?.message || error}`);
    return 0;
  }
}

async function collectUploadedPreviewKeys(page) {
  try {
    return await page.evaluate((selectors) => {
      const nodes = selectors.flatMap((selector) =>
        Array.from(document.querySelectorAll(selector)),
      );
      const uniqueKeys = new Set();

      nodes.forEach((node) => {
        if (!(node instanceof HTMLImageElement)) return;
        const src = node.currentSrc || node.src || "";
        const width = node.naturalWidth || node.width || 0;
        const height = node.naturalHeight || node.height || 0;
        if (!src) return;
        if (width > 32 || height > 32) {
          uniqueKeys.add(`${src}|${width}|${height}`);
        }
      });

      return Array.from(uniqueKeys);
    }, PREVIEW_IMAGE_SELECTORS);
  } catch (error) {
    logger.warn(`抖店采集已上传图片候选失败: ${error?.message || error}`);
    return [];
  }
}

async function collectMainImagePreviewKeys(page) {
  try {
    return await page.evaluate(
      ({ fieldSelector, selectors }) => {
        const field = document.querySelector(fieldSelector);
        if (!(field instanceof HTMLElement)) {
          return [];
        }

        const nodes = selectors.flatMap((selector) =>
          Array.from(field.querySelectorAll(selector)),
        );
        const uniqueKeys = new Set();

        nodes.forEach((node) => {
          if (!(node instanceof HTMLImageElement)) return;
          const src = node.currentSrc || node.src || "";
          const width = node.naturalWidth || node.width || 0;
          const height = node.naturalHeight || node.height || 0;
          if (!src) return;
          if (width > 32 || height > 32 || /^blob:|^data:image\//.test(src)) {
            uniqueKeys.add(`${src}|${width}|${height}`);
          }
        });

        return Array.from(uniqueKeys);
      },
      {
        fieldSelector: MAIN_IMAGE_FIELD_SELECTOR,
        selectors: PREVIEW_IMAGE_SELECTORS,
      },
    );
  } catch (error) {
    logger.warn(`抖店采集主图预览失败: ${error?.message || error}`);
    return [];
  }
}

async function collectDetailImagePreviewKeys(page) {
  try {
    return await page.evaluate(
      ({ fieldSelector, selectors }) => {
        const field = document.querySelector(fieldSelector);
        if (!(field instanceof HTMLElement)) {
          return [];
        }

        const nodes = selectors.flatMap((selector) =>
          Array.from(field.querySelectorAll(selector)),
        );
        const uniqueKeys = new Set();

        nodes.forEach((node) => {
          if (!(node instanceof HTMLImageElement)) return;
          const src = node.currentSrc || node.src || "";
          const width = node.naturalWidth || node.width || 0;
          const height = node.naturalHeight || node.height || 0;
          if (!src) return;
          if (width > 32 || height > 32) {
            uniqueKeys.add(`${src}|${width}|${height}`);
          }
        });

        return Array.from(uniqueKeys);
      },
      {
        fieldSelector: DETAIL_IMAGE_FIELD_SELECTOR,
        selectors: PREVIEW_IMAGE_SELECTORS,
      },
    );
  } catch (error) {
    logger.warn(`抖店采集详情图预览失败: ${error?.message || error}`);
    return [];
  }
}

async function collectDetailImageWrapperKeys(page) {
  try {
    return await page.evaluate((fieldSelector) => {
      const field = document.querySelector(fieldSelector);
      if (!(field instanceof HTMLElement)) {
        return [];
      }

      const wrappers = Array.from(
        field.querySelectorAll('[class*="styles_imgWrapper__"]'),
      );
      return wrappers.flatMap((node, index) => {
        if (!(node instanceof HTMLElement)) {
          return [];
        }

        const image = node.querySelector("img");
        const src =
          image instanceof HTMLImageElement
            ? image.currentSrc || image.src || ""
            : "";

        return [[index, String(node.className || ""), src].join("|")];
      });
    }, DETAIL_IMAGE_FIELD_SELECTOR);
  } catch (error) {
    logger.warn(`抖店采集详情图 wrapper 失败: ${error?.message || error}`);
    return [];
  }
}

async function clickMainImageDeleteButtonByPreviewIndex(
  page,
  previewIndex,
  { hoverMode = "native" } = {},
) {
  try {
    return await page.evaluate(
      ({
        fieldSelector,
        previewSelectors,
        deleteSelector,
        previewIndex,
        hoverMode,
      }) => {
        const field = document.querySelector(fieldSelector);
        const normalize = (value) =>
          String(value || "")
            .replace(/\s+/g, " ")
            .trim();

        const describe = (node) => {
          if (!(node instanceof HTMLElement)) {
            return "";
          }

          return [
            node.tagName.toLowerCase(),
            normalize(node.getAttribute("attr-field-id")),
            normalize(node.getAttribute("aria-label")),
            normalize(node.getAttribute("title")),
            normalize(node.className),
            normalize(node.textContent).slice(0, 80),
          ]
            .filter(Boolean)
            .join(" | ");
        };

        const isVisible = (element) => {
          if (!(element instanceof HTMLElement)) return false;
          const style = window.getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          return (
            style.display !== "none" &&
            style.visibility !== "hidden" &&
            style.opacity !== "0" &&
            rect.width > 0 &&
            rect.height > 0
          );
        };

        const isPreviewImage = (node) => {
          if (!(node instanceof HTMLImageElement)) return false;
          const src = node.currentSrc || node.src || "";
          const width = node.naturalWidth || node.width || 0;
          const height = node.naturalHeight || node.height || 0;
          return !!src && (width > 32 || height > 32);
        };

        const getImageKey = (node) => {
          if (!(node instanceof HTMLImageElement)) return "";
          const src = node.currentSrc || node.src || "";
          const width = node.naturalWidth || node.width || 0;
          const height = node.naturalHeight || node.height || 0;
          return src ? `${src}|${width}|${height}` : "";
        };

        const dispatchHover = (target) => {
          if (!(target instanceof HTMLElement)) return;
          const rect = target.getBoundingClientRect();
          const eventInit = {
            bubbles: true,
            cancelable: true,
            view: window,
            clientX: rect.left + rect.width / 2,
            clientY: rect.top + rect.height / 2,
          };

          target.dispatchEvent(new MouseEvent("pointerover", eventInit));
          target.dispatchEvent(new MouseEvent("mouseover", eventInit));
          target.dispatchEvent(new MouseEvent("mouseenter", eventInit));
          target.dispatchEvent(new MouseEvent("pointerenter", eventInit));
          target.dispatchEvent(new MouseEvent("mousemove", eventInit));
        };

        const toUniqueElements = (nodes) =>
          Array.from(
            new Set(nodes.filter((node) => node instanceof HTMLElement)),
          );

        const collectStandardDeleteButtons = (scope) => {
          if (!(scope instanceof HTMLElement)) return [];
          return toUniqueElements(
            Array.from(scope.querySelectorAll(deleteSelector)).filter((node) =>
              isVisible(node),
            ),
          );
        };

        const findPreferredScope = (image) => {
          let current = image.parentElement;
          while (current && current instanceof HTMLElement) {
            if (collectStandardDeleteButtons(current).length > 0) {
              return current;
            }
            if (current === field) {
              break;
            }
            current = current.parentElement;
          }
          return null;
        };

        if (!(field instanceof HTMLElement)) {
          return {
            clicked: false,
            hoverMode,
            imageIndex: previewIndex,
            previewCount: 0,
            visibleDeleteCount: 0,
            scopedDeleteCount: 0,
            deleteDescriptor: "",
            candidateDeleteDescriptors: [],
            reason: "main-image-field-not-found",
          };
        }

        const previewImages = toUniqueElements(
          previewSelectors.flatMap((selector) =>
            Array.from(field.querySelectorAll(selector)),
          ),
        ).filter((node) => isPreviewImage(node));
        const targetImage = previewImages[previewIndex];

        if (!(targetImage instanceof HTMLImageElement)) {
          const fieldDeleteButtons = collectStandardDeleteButtons(field);
          return {
            clicked: false,
            hoverMode,
            imageIndex: previewIndex,
            previewCount: previewImages.length,
            visibleDeleteCount: fieldDeleteButtons.length,
            scopedDeleteCount: 0,
            deleteDescriptor: "",
            candidateDeleteDescriptors: fieldDeleteButtons
              .slice(0, 5)
              .map((node) => describe(node)),
            reason: "target-image-not-found",
          };
        }

        if (!isPreviewImage(targetImage)) {
          const fieldDeleteButtons = collectStandardDeleteButtons(field);
          return {
            clicked: false,
            hoverMode,
            imageIndex: previewIndex,
            previewCount: previewImages.length,
            visibleDeleteCount: fieldDeleteButtons.length,
            scopedDeleteCount: 0,
            deleteDescriptor: "",
            candidateDeleteDescriptors: fieldDeleteButtons
              .slice(0, 5)
              .map((node) => describe(node)),
            imageKey: getImageKey(targetImage),
            imageDescriptor: describe(targetImage),
            reason: "target-image-not-preview",
          };
        }

        const preferredScope = findPreferredScope(targetImage);
        dispatchHover(preferredScope);
        dispatchHover(targetImage);
        const fieldDeleteButtons = collectStandardDeleteButtons(field);
        const scopedDeleteButtons =
          collectStandardDeleteButtons(preferredScope);
        const target = scopedDeleteButtons[0] || null;

        if (!(target instanceof HTMLElement)) {
          return {
            clicked: false,
            hoverMode,
            imageIndex: previewIndex,
            previewCount: previewImages.length,
            visibleDeleteCount: fieldDeleteButtons.length,
            scopedDeleteCount: scopedDeleteButtons.length,
            deleteDescriptor: "",
            candidateDeleteDescriptors: fieldDeleteButtons
              .slice(0, 5)
              .map((node) => describe(node)),
            scopeDescriptor: describe(preferredScope),
            matchedScopeDescriptor: describe(preferredScope),
            imageKey: getImageKey(targetImage),
            imageDescriptor: describe(targetImage),
            reason: "standard-delete-button-not-found",
          };
        }

        const rect = target.getBoundingClientRect();
        const eventInit = {
          bubbles: true,
          cancelable: true,
          view: window,
          clientX: rect.left + rect.width / 2,
          clientY: rect.top + rect.height / 2,
        };

        target.dispatchEvent(new MouseEvent("pointerdown", eventInit));
        target.dispatchEvent(new MouseEvent("mousedown", eventInit));
        target.dispatchEvent(new MouseEvent("pointerup", eventInit));
        target.dispatchEvent(new MouseEvent("mouseup", eventInit));
        target.dispatchEvent(new MouseEvent("click", eventInit));

        return {
          clicked: true,
          hoverMode,
          imageIndex: previewIndex,
          previewCount: previewImages.length,
          visibleDeleteCount: fieldDeleteButtons.length,
          scopedDeleteCount: scopedDeleteButtons.length,
          deleteDescriptor: describe(target),
          candidateDeleteDescriptors: fieldDeleteButtons
            .slice(0, 5)
            .map((node) => describe(node)),
          scopeDescriptor: describe(preferredScope),
          matchedScopeDescriptor: describe(preferredScope),
          imageKey: getImageKey(targetImage),
          imageDescriptor: describe(targetImage),
          reason: "clicked",
          searchStrategy: "ancestor-standard-selector",
        };
      },
      {
        fieldSelector: MAIN_IMAGE_FIELD_SELECTOR,
        previewSelectors: PREVIEW_IMAGE_SELECTORS,
        deleteSelector: MAIN_IMAGE_DELETE_STANDARD_SELECTOR,
        previewIndex,
        hoverMode,
      },
    );
  } catch (error) {
    logger.warn(
      `抖店主图删除点击失败: previewIndex=${previewIndex}, error=${error?.message || error}`,
    );
    return {
      clicked: false,
      hoverMode,
      imageIndex: previewIndex,
      previewCount: 0,
      visibleDeleteCount: 0,
      scopedDeleteCount: 0,
      deleteDescriptor: "",
      candidateDeleteDescriptors: [],
      reason: error?.message || String(error || ""),
    };
  }
}

async function clickDetailImageDeleteButtonByPreviewIndex(
  page,
  previewIndex,
  { hoverMode = "native" } = {},
) {
  try {
    return await page.evaluate(
      ({ fieldSelector, deleteSelector, previewIndex, hoverMode }) => {
        const field = document.querySelector(fieldSelector);
        const normalize = (value) =>
          String(value || "")
            .replace(/\s+/g, " ")
            .trim();

        const describe = (node) => {
          if (!(node instanceof HTMLElement)) {
            return "";
          }

          return [
            node.tagName.toLowerCase(),
            normalize(node.getAttribute("attr-field-id")),
            normalize(node.getAttribute("aria-label")),
            normalize(node.getAttribute("title")),
            normalize(node.className),
            normalize(node.textContent).slice(0, 80),
          ]
            .filter(Boolean)
            .join(" | ");
        };

        const isVisible = (element) => {
          if (!(element instanceof HTMLElement)) return false;
          const style = window.getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          return (
            style.display !== "none" &&
            style.visibility !== "hidden" &&
            style.opacity !== "0" &&
            rect.width > 0 &&
            rect.height > 0
          );
        };

        const getWrapperKey = (node, index) => {
          if (!(node instanceof HTMLElement)) return `wrapper-${index}`;
          const image = node.querySelector("img");
          const src =
            image instanceof HTMLImageElement
              ? image.currentSrc || image.src || ""
              : "";
          return [index, String(node.className || ""), src].join("|");
        };

        const dispatchHover = (target) => {
          if (!(target instanceof HTMLElement)) return;
          const rect = target.getBoundingClientRect();
          const eventInit = {
            bubbles: true,
            cancelable: true,
            view: window,
            clientX: rect.left + rect.width / 2,
            clientY: rect.top + rect.height / 2,
          };

          target.dispatchEvent(new MouseEvent("pointerover", eventInit));
          target.dispatchEvent(new MouseEvent("mouseover", eventInit));
          target.dispatchEvent(new MouseEvent("mouseenter", eventInit));
          target.dispatchEvent(new MouseEvent("pointerenter", eventInit));
          target.dispatchEvent(new MouseEvent("mousemove", eventInit));
        };

        const toUniqueElements = (nodes) =>
          Array.from(
            new Set(nodes.filter((node) => node instanceof HTMLElement)),
          );

        const collectStandardDeleteButtons = (scope) => {
          if (!(scope instanceof HTMLElement)) return [];
          return toUniqueElements(
            Array.from(scope.querySelectorAll(deleteSelector)).filter((node) =>
              isVisible(node),
            ),
          );
        };

        const findPreferredScope = (wrapper) => {
          let current = wrapper;
          while (current && current instanceof HTMLElement) {
            if (collectStandardDeleteButtons(current).length > 0) {
              return current;
            }
            if (current === field) {
              break;
            }
            current = current.parentElement;
          }
          return null;
        };

        if (!(field instanceof HTMLElement)) {
          return {
            clicked: false,
            hoverMode,
            imageIndex: previewIndex,
            previewCount: 0,
            visibleDeleteCount: 0,
            scopedDeleteCount: 0,
            deleteDescriptor: "",
            candidateDeleteDescriptors: [],
            reason: "detail-image-field-not-found",
          };
        }

        const previewWrappers = toUniqueElements(
          Array.from(field.querySelectorAll('[class*="styles_imgWrapper__"]')),
        );
        const targetWrapper = previewWrappers[previewIndex];

        if (!(targetWrapper instanceof HTMLElement)) {
          const fieldDeleteButtons = collectStandardDeleteButtons(field);
          return {
            clicked: false,
            hoverMode,
            imageIndex: previewIndex,
            previewCount: previewWrappers.length,
            visibleDeleteCount: fieldDeleteButtons.length,
            scopedDeleteCount: 0,
            deleteDescriptor: "",
            candidateDeleteDescriptors: fieldDeleteButtons
              .slice(0, 5)
              .map((node) => describe(node)),
            reason: "target-wrapper-not-found",
          };
        }

        const preferredScope = findPreferredScope(targetWrapper);
        dispatchHover(preferredScope);
        dispatchHover(targetWrapper);
        const fieldDeleteButtons = collectStandardDeleteButtons(field);
        const scopedDeleteButtons =
          collectStandardDeleteButtons(preferredScope);
        const target = scopedDeleteButtons[0] || null;

        if (!(target instanceof HTMLElement)) {
          return {
            clicked: false,
            hoverMode,
            imageIndex: previewIndex,
            previewCount: previewWrappers.length,
            visibleDeleteCount: fieldDeleteButtons.length,
            scopedDeleteCount: scopedDeleteButtons.length,
            deleteDescriptor: "",
            candidateDeleteDescriptors: fieldDeleteButtons
              .slice(0, 5)
              .map((node) => describe(node)),
            scopeDescriptor: describe(preferredScope),
            matchedScopeDescriptor: describe(preferredScope),
            imageKey: getWrapperKey(targetWrapper, previewIndex),
            imageDescriptor: describe(targetWrapper),
            reason: "standard-delete-button-not-found",
          };
        }

        const rect = target.getBoundingClientRect();
        const eventInit = {
          bubbles: true,
          cancelable: true,
          view: window,
          clientX: rect.left + rect.width / 2,
          clientY: rect.top + rect.height / 2,
        };

        target.dispatchEvent(new MouseEvent("pointerdown", eventInit));
        target.dispatchEvent(new MouseEvent("mousedown", eventInit));
        target.dispatchEvent(new MouseEvent("pointerup", eventInit));
        target.dispatchEvent(new MouseEvent("mouseup", eventInit));
        target.dispatchEvent(new MouseEvent("click", eventInit));

        return {
          clicked: true,
          hoverMode,
          imageIndex: previewIndex,
          previewCount: previewWrappers.length,
          visibleDeleteCount: fieldDeleteButtons.length,
          scopedDeleteCount: scopedDeleteButtons.length,
          deleteDescriptor: describe(target),
          candidateDeleteDescriptors: fieldDeleteButtons
            .slice(0, 5)
            .map((node) => describe(node)),
          scopeDescriptor: describe(preferredScope),
          matchedScopeDescriptor: describe(preferredScope),
          imageKey: getWrapperKey(targetWrapper, previewIndex),
          imageDescriptor: describe(targetWrapper),
          reason: "clicked",
          searchStrategy: "ancestor-standard-selector",
        };
      },
      {
        fieldSelector: DETAIL_IMAGE_FIELD_SELECTOR,
        deleteSelector: DETAIL_IMAGE_DELETE_STANDARD_SELECTOR,
        previewIndex,
        hoverMode,
      },
    );
  } catch (error) {
    logger.warn(
      `抖店详情图删除点击失败: previewIndex=${previewIndex}, error=${error?.message || error}`,
    );
    return {
      clicked: false,
      hoverMode,
      imageIndex: previewIndex,
      previewCount: 0,
      visibleDeleteCount: 0,
      scopedDeleteCount: 0,
      deleteDescriptor: "",
      candidateDeleteDescriptors: [],
      reason: error?.message || String(error || ""),
    };
  }
}

async function clickOneMainImageDeleteButton(page) {
  try {
    return await page.evaluate(
      ({ fieldSelector, previewSelectors, deleteSelector }) => {
        const field = document.querySelector(fieldSelector);
        const normalize = (value) =>
          String(value || "")
            .replace(/\s+/g, " ")
            .trim();

        const describe = (node) => {
          if (!(node instanceof HTMLElement)) {
            return "";
          }

          return [
            node.tagName.toLowerCase(),
            normalize(node.getAttribute("attr-field-id")),
            normalize(node.getAttribute("aria-label")),
            normalize(node.getAttribute("title")),
            normalize(node.className),
            normalize(node.textContent).slice(0, 80),
          ]
            .filter(Boolean)
            .join(" | ");
        };

        if (!(field instanceof HTMLElement)) {
          return {
            clicked: false,
            hoverMode: "js",
            imageIndex: -1,
            previewCount: 0,
            visibleDeleteCount: 0,
            scopedDeleteCount: 0,
            deleteDescriptor: "",
            candidateDeleteDescriptors: [],
            reason: "main-image-field-not-found",
          };
        }

        const isVisible = (element) => {
          if (!(element instanceof HTMLElement)) return false;
          const style = window.getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          return (
            style.display !== "none" &&
            style.visibility !== "hidden" &&
            style.opacity !== "0" &&
            rect.width > 0 &&
            rect.height > 0
          );
        };

        const isPreviewImage = (node) => {
          if (!(node instanceof HTMLImageElement)) return false;
          const src = node.currentSrc || node.src || "";
          const width = node.naturalWidth || node.width || 0;
          const height = node.naturalHeight || node.height || 0;
          return !!src && (width > 32 || height > 32);
        };

        const getImageKey = (node) => {
          if (!(node instanceof HTMLImageElement)) return "";
          const src = node.currentSrc || node.src || "";
          const width = node.naturalWidth || node.width || 0;
          const height = node.naturalHeight || node.height || 0;
          return src ? `${src}|${width}|${height}` : "";
        };

        const dispatchHover = (target) => {
          if (!(target instanceof HTMLElement)) return;
          const rect = target.getBoundingClientRect();
          const eventInit = {
            bubbles: true,
            cancelable: true,
            view: window,
            clientX: rect.left + rect.width / 2,
            clientY: rect.top + rect.height / 2,
          };
          target.dispatchEvent(new MouseEvent("pointerover", eventInit));
          target.dispatchEvent(new MouseEvent("mouseover", eventInit));
          target.dispatchEvent(new MouseEvent("mouseenter", eventInit));
          target.dispatchEvent(new MouseEvent("pointerenter", eventInit));
          target.dispatchEvent(new MouseEvent("mousemove", eventInit));
        };

        const toUniqueElements = (nodes) =>
          Array.from(
            new Set(nodes.filter((node) => node instanceof HTMLElement)),
          );

        const collectStandardDeleteButtons = (scope) => {
          if (!(scope instanceof HTMLElement)) return [];
          return toUniqueElements(
            Array.from(scope.querySelectorAll(deleteSelector)).filter((node) =>
              isVisible(node),
            ),
          );
        };

        const findPreferredScope = (image) => {
          let current = image.parentElement;
          while (current && current instanceof HTMLElement) {
            if (collectStandardDeleteButtons(current).length > 0) {
              return current;
            }
            if (current === field) {
              break;
            }
            current = current.parentElement;
          }
          return null;
        };

        const previewImages = toUniqueElements(
          previewSelectors.flatMap((selector) =>
            Array.from(field.querySelectorAll(selector)),
          ),
        ).filter((node) => isPreviewImage(node));
        const fieldDeleteButtons = collectStandardDeleteButtons(field);

        for (const [previewIndex, image] of previewImages.entries()) {
          const preferredScope = findPreferredScope(image);
          dispatchHover(preferredScope);
          dispatchHover(image);
          const scopedDeleteButtons =
            collectStandardDeleteButtons(preferredScope);
          const target = scopedDeleteButtons[0] || null;
          if (!(target instanceof HTMLElement)) {
            continue;
          }

          const rect = target.getBoundingClientRect();
          const eventInit = {
            bubbles: true,
            cancelable: true,
            view: window,
            clientX: rect.left + rect.width / 2,
            clientY: rect.top + rect.height / 2,
          };

          target.dispatchEvent(new MouseEvent("pointerdown", eventInit));
          target.dispatchEvent(new MouseEvent("mousedown", eventInit));
          target.dispatchEvent(new MouseEvent("pointerup", eventInit));
          target.dispatchEvent(new MouseEvent("mouseup", eventInit));
          target.dispatchEvent(new MouseEvent("click", eventInit));

          return {
            clicked: true,
            hoverMode: "js",
            imageIndex: previewIndex,
            previewCount: previewImages.length,
            visibleDeleteCount: fieldDeleteButtons.length,
            scopedDeleteCount: scopedDeleteButtons.length,
            deleteDescriptor: describe(target),
            candidateDeleteDescriptors: fieldDeleteButtons
              .slice(0, 5)
              .map((node) => describe(node)),
            scopeDescriptor: describe(preferredScope),
            matchedScopeDescriptor: describe(preferredScope),
            imageKey: getImageKey(image),
            imageDescriptor: describe(image),
            reason: "clicked",
            searchStrategy: "ancestor-standard-selector",
          };
        }

        return {
          clicked: false,
          hoverMode: "js",
          imageIndex: -1,
          previewCount: previewImages.length,
          visibleDeleteCount: fieldDeleteButtons.length,
          scopedDeleteCount: 0,
          deleteDescriptor: "",
          candidateDeleteDescriptors: fieldDeleteButtons
            .slice(0, 5)
            .map((node) => describe(node)),
          reason:
            previewImages.length > 0
              ? "standard-delete-button-not-found"
              : "preview-image-not-found",
        };
      },
      {
        fieldSelector: MAIN_IMAGE_FIELD_SELECTOR,
        previewSelectors: PREVIEW_IMAGE_SELECTORS,
        deleteSelector: MAIN_IMAGE_DELETE_STANDARD_SELECTOR,
      },
    );
  } catch (error) {
    logger.warn(`抖店主图删除点击失败: ${error?.message || error}`);
    return {
      clicked: false,
      hoverMode: "js",
      imageIndex: -1,
      previewCount: 0,
      visibleDeleteCount: 0,
      scopedDeleteCount: 0,
      deleteDescriptor: "",
      candidateDeleteDescriptors: [],
      reason: error?.message || String(error || ""),
    };
  }
}

async function hoverAndClickOneMainImageDeleteButton(
  page,
  hoverMode = "native",
) {
  if (hoverMode === "js") {
    return clickOneMainImageDeleteButton(page);
  }

  try {
    const imageLocator = page.locator(`${MAIN_IMAGE_FIELD_SELECTOR} img`);
    const imageCount = await imageLocator.count();
    let previewIndex = 0;

    for (let index = 0; index < imageCount; index += 1) {
      const image = imageLocator.nth(index);
      try {
        const meta = await image.evaluate((node) => {
          if (!(node instanceof HTMLImageElement)) {
            return {
              src: "",
              width: 0,
              height: 0,
            };
          }

          return {
            src: node.currentSrc || node.src || "",
            width: node.naturalWidth || node.width || 0,
            height: node.naturalHeight || node.height || 0,
            className: String(node.className || ""),
            alt: String(node.alt || ""),
          };
        });

        const isPreviewImage =
          !!meta?.src &&
          (Number(meta?.width || 0) > 32 || Number(meta?.height || 0) > 32);

        if (!isPreviewImage) {
          continue;
        }

        const currentPreviewIndex = previewIndex;
        previewIndex += 1;

        logger.info("抖店商品主图清理：准备悬停当前图片", {
          hoverMode,
          imageIndex: currentPreviewIndex,
          domIndex: index,
          hoverDelayMs: MAIN_IMAGE_DELETE_HOVER_DELAY_MS,
          width: meta?.width || 0,
          height: meta?.height || 0,
          alt: meta?.alt || "",
          className: meta?.className || "",
          src: String(meta?.src || "").slice(0, 180),
        });
        await image.scrollIntoViewIfNeeded().catch(() => undefined);
        await image.hover({ force: true });
        await page.waitForTimeout(MAIN_IMAGE_DELETE_HOVER_DELAY_MS);

        const clickResult = await clickMainImageDeleteButtonByPreviewIndex(
          page,
          currentPreviewIndex,
          { hoverMode },
        );
        logger.info("抖店商品主图清理：当前图片标准删除结果", clickResult);
        if (clickResult?.clicked) {
          return {
            ...clickResult,
            nativeHoverIndex: currentPreviewIndex,
            nativeHoverDomIndex: index,
          };
        }
      } catch (error) {
        logger.warn(
          `抖店主图原生 hover 删除尝试失败: image[${index}], error=${error?.message || error}`,
        );
      }
    }
  } catch (error) {
    logger.warn(`抖店主图扫描可 hover 图片失败: ${error?.message || error}`);
  }

  const fallbackResult = await clickOneMainImageDeleteButton(page);
  logger.info(
    "抖店商品主图清理：原生 hover 路径未成功，执行JS标准删除结果",
    fallbackResult,
  );
  return fallbackResult;
}

async function hoverAndClickOneDetailImageDeleteButton(
  page,
  hoverMode = "native",
) {
  if (hoverMode === "js") {
    return await clickDetailImageDeleteButtonByPreviewIndex(page, 0, {
      hoverMode,
    });
  }

  try {
    const wrapperLocator = page.locator(DETAIL_IMAGE_HOVER_SELECTOR);
    const wrapperCount = await wrapperLocator.count();
    let previewIndex = 0;

    for (let index = 0; index < wrapperCount; index += 1) {
      const wrapper = wrapperLocator.nth(index);
      try {
        const meta = await wrapper.evaluate((node) => {
          if (!(node instanceof HTMLElement)) {
            return {
              src: "",
              width: 0,
              height: 0,
              wrapperClassName: "",
            };
          }

          const image = node.querySelector("img");
          if (!(image instanceof HTMLImageElement)) {
            return {
              src: "",
              width: 0,
              height: 0,
              wrapperClassName: String(node.className || ""),
            };
          }

          return {
            src: image.currentSrc || image.src || "",
            width: image.naturalWidth || image.width || 0,
            height: image.naturalHeight || image.height || 0,
            className: String(image.className || ""),
            alt: String(image.alt || ""),
            wrapperClassName: String(node.className || ""),
          };
        });

        const currentPreviewIndex = previewIndex;
        previewIndex += 1;

        logger.info("抖店商品详情清理：准备悬停当前图片", {
          hoverMode,
          imageIndex: currentPreviewIndex,
          domIndex: index,
          hoverDelayMs: DETAIL_IMAGE_DELETE_HOVER_DELAY_MS,
          width: meta?.width || 0,
          height: meta?.height || 0,
          alt: meta?.alt || "",
          className: meta?.className || "",
          wrapperClassName: meta?.wrapperClassName || "",
          src: String(meta?.src || "").slice(0, 180),
        });
        await wrapper.scrollIntoViewIfNeeded().catch(() => undefined);
        await wrapper.hover({ force: true });
        await page.waitForTimeout(DETAIL_IMAGE_DELETE_HOVER_DELAY_MS);

        const clickResult = await clickDetailImageDeleteButtonByPreviewIndex(
          page,
          currentPreviewIndex,
          { hoverMode },
        );
        logger.info("抖店商品详情清理：当前图片标准删除结果", clickResult);
        if (clickResult?.clicked) {
          return {
            ...clickResult,
            nativeHoverIndex: currentPreviewIndex,
            nativeHoverDomIndex: index,
          };
        }
      } catch (error) {
        logger.warn(
          `抖店详情图原生 hover 删除尝试失败: wrapper[${index}], error=${error?.message || error}`,
        );
      }
    }
  } catch (error) {
    logger.warn(`抖店详情图扫描可 hover 容器失败: ${error?.message || error}`);
  }

  const fallbackResult = await clickDetailImageDeleteButtonByPreviewIndex(
    page,
    0,
    { hoverMode: "js" },
  );
  logger.info(
    "抖店商品详情清理：原生 hover 路径未成功，执行JS标准删除结果",
    fallbackResult,
  );
  return fallbackResult;
}

async function waitForMainImagePreviewDecrease(page, beforeKeys) {
  try {
    await page.waitForFunction(
      ({ fieldSelector, selectors, previousKeys, previousCount }) => {
        const field = document.querySelector(fieldSelector);
        if (!(field instanceof HTMLElement)) {
          return true;
        }

        const nodes = selectors.flatMap((selector) =>
          Array.from(field.querySelectorAll(selector)),
        );
        const uniqueKeys = new Set();

        nodes.forEach((node) => {
          if (!(node instanceof HTMLImageElement)) return;
          const src = node.currentSrc || node.src || "";
          const width = node.naturalWidth || node.width || 0;
          const height = node.naturalHeight || node.height || 0;
          if (!src) return;
          if (width > 32 || height > 32 || /^blob:|^data:image\//.test(src)) {
            uniqueKeys.add(`${src}|${width}|${height}`);
          }
        });

        const currentKeys = Array.from(uniqueKeys);
        return (
          currentKeys.length < previousCount ||
          previousKeys.some((key) => !currentKeys.includes(key))
        );
      },
      {
        fieldSelector: MAIN_IMAGE_FIELD_SELECTOR,
        selectors: PREVIEW_IMAGE_SELECTORS,
        previousKeys: beforeKeys,
        previousCount: beforeKeys.length,
      },
      {
        timeout: 6000,
      },
    );
    return true;
  } catch (error) {
    logger.warn(`抖店主图删除后未检测到预览减少: ${error?.message || error}`);
    return false;
  }
}

async function waitForDetailImagePreviewDecrease(page, beforeKeys) {
  try {
    await page.waitForFunction(
      ({ fieldSelector, selectors, previousKeys, previousCount }) => {
        const field = document.querySelector(fieldSelector);
        if (!(field instanceof HTMLElement)) {
          return true;
        }

        const nodes = selectors.flatMap((selector) =>
          Array.from(field.querySelectorAll(selector)),
        );
        const uniqueKeys = new Set();

        nodes.forEach((node) => {
          if (!(node instanceof HTMLImageElement)) return;
          const src = node.currentSrc || node.src || "";
          const width = node.naturalWidth || node.width || 0;
          const height = node.naturalHeight || node.height || 0;
          if (!src) return;
          if (width > 32 || height > 32) {
            uniqueKeys.add(`${src}|${width}|${height}`);
          }
        });

        const currentKeys = Array.from(uniqueKeys);
        return (
          currentKeys.length < previousCount ||
          previousKeys.some((key) => !currentKeys.includes(key))
        );
      },
      {
        fieldSelector: DETAIL_IMAGE_FIELD_SELECTOR,
        selectors: PREVIEW_IMAGE_SELECTORS,
        previousKeys: beforeKeys,
        previousCount: beforeKeys.length,
      },
      {
        timeout: 6000,
      },
    );
    return true;
  } catch (error) {
    logger.warn(`抖店详情图删除后未检测到预览减少: ${error?.message || error}`);
    return false;
  }
}

async function waitForDetailImageWrapperDecrease(page, beforeKeys) {
  try {
    await page.waitForFunction(
      ({ fieldSelector, previousKeys, previousCount }) => {
        const field = document.querySelector(fieldSelector);
        if (!(field instanceof HTMLElement)) {
          return true;
        }

        const wrappers = Array.from(
          field.querySelectorAll('[class*="styles_imgWrapper__"]'),
        );
        const currentKeys = wrappers.flatMap((node, index) => {
          if (!(node instanceof HTMLElement)) {
            return [];
          }

          const image = node.querySelector("img");
          const src =
            image instanceof HTMLImageElement
              ? image.currentSrc || image.src || ""
              : "";

          return [[index, String(node.className || ""), src].join("|")];
        });

        return (
          currentKeys.length < previousCount ||
          previousKeys.some((key) => !currentKeys.includes(key))
        );
      },
      {
        fieldSelector: DETAIL_IMAGE_FIELD_SELECTOR,
        previousKeys: beforeKeys,
        previousCount: beforeKeys.length,
      },
      {
        timeout: 6000,
      },
    );
    return true;
  } catch (error) {
    logger.warn(
      `抖店详情图删除后未检测到 wrapper 减少: ${error?.message || error}`,
    );
    return false;
  }
}

async function clearMainImages(page, hoverMode = "native") {
  let deletedCount = 0;

  for (let round = 1; round <= 8; round += 1) {
    const beforeKeys = await collectMainImagePreviewKeys(page);
    if (beforeKeys.length <= 0) {
      logger.info(`抖店商品主图清理完成: deleted=${deletedCount}, remaining=0`);
      return {
        deletedCount,
        remainingCount: 0,
      };
    }

    const clickResult = await hoverAndClickOneMainImageDeleteButton(
      page,
      hoverMode,
    );
    logger.info(`抖店商品主图清理：第 ${round} 轮删除尝试`, clickResult);

    if (!clickResult?.clicked) {
      logger.warn(
        `抖店商品主图清理：未找到可点击删除按钮，remaining=${beforeKeys.length}, reason=${clickResult?.reason || "unknown"}`,
      );
      return {
        deletedCount,
        remainingCount: beforeKeys.length,
      };
    }

    await page.waitForTimeout(400);
    await waitForMainImagePreviewDecrease(page, beforeKeys);
    const afterKeys = await collectMainImagePreviewKeys(page);
    const removedByCount = Math.max(0, beforeKeys.length - afterKeys.length);
    const hasRemovedKey = beforeKeys.some((key) => !afterKeys.includes(key));
    const removedCount =
      removedByCount > 0 ? removedByCount : hasRemovedKey ? 1 : 0;

    if (removedCount <= 0) {
      logger.warn(
        `抖店商品主图清理：点击删除后预览未减少，before=${beforeKeys.length}, after=${afterKeys.length}`,
      );
      await page.waitForTimeout(200);
      continue;
    }

    deletedCount += removedCount;
    logger.info(
      `抖店商品主图清理：删除成功，round=${round}, removed=${removedCount}, remaining=${afterKeys.length}`,
    );

    if (afterKeys.length <= 0) {
      logger.info(`抖店商品主图清理完成: deleted=${deletedCount}, remaining=0`);
      return {
        deletedCount,
        remainingCount: 0,
      };
    }
  }

  const remainingKeys = await collectMainImagePreviewKeys(page);
  logger.info(
    `抖店商品主图清理结束: deleted=${deletedCount}, remaining=${remainingKeys.length}`,
  );
  return {
    deletedCount,
    remainingCount: remainingKeys.length,
  };
}

async function clearDetailImages(page, hoverMode = "native") {
  let deletedCount = 0;

  for (let round = 1; round <= 8; round += 1) {
    const beforeKeys = await collectDetailImageWrapperKeys(page);
    if (beforeKeys.length <= 0) {
      logger.info(`抖店商品详情清理完成: deleted=${deletedCount}, remaining=0`);
      return {
        deletedCount,
        remainingCount: 0,
      };
    }

    const clickResult = await hoverAndClickOneDetailImageDeleteButton(
      page,
      hoverMode,
    );
    logger.info(`抖店商品详情清理：第 ${round} 轮删除尝试`, clickResult);

    if (!clickResult?.clicked) {
      logger.warn(
        `抖店商品详情清理：未找到可点击删除按钮，remaining=${beforeKeys.length}, reason=${clickResult?.reason || "unknown"}`,
      );
      return {
        deletedCount,
        remainingCount: beforeKeys.length,
      };
    }

    await page.waitForTimeout(400);
    await waitForDetailImageWrapperDecrease(page, beforeKeys);
    const afterKeys = await collectDetailImageWrapperKeys(page);
    const removedByCount = Math.max(0, beforeKeys.length - afterKeys.length);
    const hasRemovedKey = beforeKeys.some((key) => !afterKeys.includes(key));
    const removedCount =
      removedByCount > 0 ? removedByCount : hasRemovedKey ? 1 : 0;

    if (removedCount <= 0) {
      logger.warn(
        `抖店商品详情清理：点击删除后预览未减少，before=${beforeKeys.length}, after=${afterKeys.length}`,
      );
      await page.waitForTimeout(200);
      continue;
    }

    deletedCount += removedCount;
    logger.info(
      `抖店商品详情清理：删除成功，round=${round}, removed=${removedCount}, remaining=${afterKeys.length}`,
    );

    if (afterKeys.length <= 0) {
      logger.info(`抖店商品详情清理完成: deleted=${deletedCount}, remaining=0`);
      return {
        deletedCount,
        remainingCount: 0,
      };
    }
  }

  const remainingKeys = await collectDetailImageWrapperKeys(page);
  logger.info(
    `抖店商品详情清理结束: deleted=${deletedCount}, remaining=${remainingKeys.length}`,
  );
  return {
    deletedCount,
    remainingCount: remainingKeys.length,
  };
}

async function triggerHover(page, selector, mode, logPrefix) {
  if (mode === "js") {
    const result = await page.evaluate((targetSelector) => {
      const element = document.querySelector(targetSelector);
      if (!(element instanceof HTMLElement)) {
        throw new Error(`未找到元素: ${targetSelector}`);
      }

      element.scrollIntoView({
        block: "center",
        inline: "center",
        behavior: "instant",
      });
      const rect = element.getBoundingClientRect();
      const inViewport =
        rect.width > 0 &&
        rect.height > 0 &&
        rect.bottom > 0 &&
        rect.right > 0 &&
        rect.top < window.innerHeight &&
        rect.left < window.innerWidth;

      if (!inViewport) {
        throw new Error(`元素未进入可视区域: ${targetSelector}`);
      }

      const eventInit = {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2,
      };

      element.dispatchEvent(new MouseEvent("pointerover", eventInit));
      element.dispatchEvent(new MouseEvent("mouseover", eventInit));
      element.dispatchEvent(new MouseEvent("mouseenter", eventInit));
      element.dispatchEvent(new MouseEvent("pointerenter", eventInit));
      element.dispatchEvent(new MouseEvent("mousemove", eventInit));
      return {
        top: rect.top,
        left: rect.left,
        width: rect.width,
        height: rect.height,
      };
    }, selector);
    logger.info(`${logPrefix}：已使用JS方式滚动并悬停: ${selector}`, result);
    return;
  }

  const locator = page.locator(selector).first();
  await locator.waitFor({ timeout: 10000, state: "visible" });
  await locator.scrollIntoViewIfNeeded();
  logger.info(`${logPrefix}：已使用原生方式滚动到可视区域: ${selector}`);
  await page.waitForTimeout(200);
  await locator.hover();
  logger.info(`${logPrefix}：已使用原生方式执行悬停: ${selector}`);
}

async function clickWithFallback(
  locator,
  fallback,
  successMessage,
  fallbackMessage,
) {
  try {
    await locator.click({ timeout: 3000 });
    logger.info(successMessage);
  } catch (error) {
    logger.warn(
      `${successMessage}失败，尝试JS点击: ${error?.message || error}`,
    );
    const clicked = await fallback();
    if (!clicked) {
      throw error;
    }
    logger.info(fallbackMessage);
  }
}

async function inspectDetailFillFromMainButton(page) {
  return await page.evaluate(
    ({ fieldSelector, text }) => {
      const normalize = (value) =>
        String(value || "")
          .replace(/\s+/g, " ")
          .trim();
      const normalizedText = normalize(text).replace(/\s+/g, "");
      const field = document.querySelector(fieldSelector);
      const candidateSelector = [
        "button",
        '[role="button"]',
        ".arco-btn",
        ".semi-button",
        '[class*="button"]',
        '[class*="Button"]',
        '[class*="btn"]',
        '[class*="Btn"]',
      ].join(", ");

      const isVisible = (node) => {
        if (!(node instanceof HTMLElement)) return false;
        const style = window.getComputedStyle(node);
        const rect = node.getBoundingClientRect();
        return (
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          style.opacity !== "0" &&
          rect.width > 0 &&
          rect.height > 0
        );
      };

      const describeButton = (node, scope) => {
        if (!(node instanceof HTMLElement)) return null;
        const rect = node.getBoundingClientRect();
        return {
          scope,
          text: normalize(node.textContent),
          className: normalize(node.className),
          disabled:
            !!node.disabled || node.getAttribute("aria-disabled") === "true",
          visible: isVisible(node),
          rect: {
            top: rect.top,
            left: rect.left,
            width: rect.width,
            height: rect.height,
          },
        };
      };

      const matchButtons = (scopeRoot, scope) => {
        if (!scopeRoot || typeof scopeRoot.querySelectorAll !== "function") {
          return [];
        }
        return Array.from(scopeRoot.querySelectorAll(candidateSelector))
          .filter((node) =>
            normalize(node.textContent)
              .replace(/\s+/g, "")
              .includes(normalizedText),
          )
          .map((node) => describeButton(node, scope))
          .filter(Boolean);
      };

      const fieldMatches = matchButtons(field, "field");
      const documentMatches = matchButtons(document, "document");
      return {
        fieldFound: field instanceof HTMLElement,
        fieldButtonCount:
          field instanceof HTMLElement
            ? field.querySelectorAll("button").length
            : 0,
        matchedFieldButtons: fieldMatches.slice(0, 5),
        matchedDocumentButtons: documentMatches.slice(0, 8),
      };
    },
    {
      fieldSelector: DETAIL_IMAGE_FIELD_SELECTOR,
      text: DETAIL_IMAGE_FILL_FROM_MAIN_TEXT,
    },
  );
}

async function clickDetailFillFromMainButton(page) {
  return await page.evaluate(
    ({ fieldSelector, text }) => {
      const normalize = (value) =>
        String(value || "")
          .replace(/\s+/g, " ")
          .trim();
      const normalizedText = normalize(text).replace(/\s+/g, "");
      const field = document.querySelector(fieldSelector);
      const candidateSelector = [
        "button",
        '[role="button"]',
        ".arco-btn",
        ".semi-button",
        '[class*="button"]',
        '[class*="Button"]',
        '[class*="btn"]',
        '[class*="Btn"]',
      ].join(", ");

      const isVisible = (node) => {
        if (!(node instanceof HTMLElement)) return false;
        const style = window.getComputedStyle(node);
        const rect = node.getBoundingClientRect();
        return (
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          style.opacity !== "0" &&
          rect.width > 0 &&
          rect.height > 0
        );
      };

      const isEnabled = (node) => {
        if (!(node instanceof HTMLElement)) return false;
        return !node.disabled && node.getAttribute("aria-disabled") !== "true";
      };

      const collectMatches = (scopeRoot, scope) => {
        if (!scopeRoot || typeof scopeRoot.querySelectorAll !== "function") {
          return [];
        }

        return Array.from(scopeRoot.querySelectorAll(candidateSelector))
          .filter((node) =>
            normalize(node.textContent)
              .replace(/\s+/g, "")
              .includes(normalizedText),
          )
          .map((node) => ({
            node,
            scope,
            visible: isVisible(node),
            enabled: isEnabled(node),
            text: normalize(node.textContent),
            className: normalize(node.className),
          }));
      };

      const fieldMatches = collectMatches(field, "field");
      const documentMatches = collectMatches(document, "document").filter(
        (item) =>
          !fieldMatches.some((fieldItem) => fieldItem.node === item.node),
      );
      const allMatches = [...fieldMatches, ...documentMatches];
      const targetMeta =
        allMatches.find((item) => item.visible && item.enabled) ||
        allMatches.find((item) => item.visible) ||
        allMatches[0] ||
        null;

      if (!(targetMeta?.node instanceof HTMLElement)) {
        return {
          clicked: false,
          reason: "button-not-found",
          fieldFound: field instanceof HTMLElement,
          fieldButtonCount:
            field instanceof HTMLElement
              ? field.querySelectorAll(candidateSelector).length
              : 0,
          matchedFieldButtonCount: fieldMatches.length,
          matchedDocumentButtonCount: documentMatches.length,
        };
      }

      const target = targetMeta.node;
      target.scrollIntoView({
        block: "center",
        inline: "center",
        behavior: "instant",
      });
      const rect = target.getBoundingClientRect();
      const eventInit = {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2,
      };

      [
        "pointerover",
        "mouseover",
        "mouseenter",
        "pointerdown",
        "mousedown",
        "pointerup",
        "mouseup",
        "click",
      ].forEach((type) =>
        target.dispatchEvent(new MouseEvent(type, eventInit)),
      );

      return {
        clicked: true,
        reason: "event-dispatched",
        scope: targetMeta.scope,
        visible: targetMeta.visible,
        enabled: targetMeta.enabled,
        text: normalize(target.textContent),
        className: normalize(target.className),
        rect: {
          top: rect.top,
          left: rect.left,
          width: rect.width,
          height: rect.height,
        },
      };
    },
    {
      fieldSelector: DETAIL_IMAGE_FIELD_SELECTOR,
      text: DETAIL_IMAGE_FILL_FROM_MAIN_TEXT,
    },
  );
}

async function resolveDetailFillFromMainButtonLocator(page) {
  const candidates = [
    page
      .locator(`${DETAIL_IMAGE_FIELD_SELECTOR} button`)
      .filter({ hasText: DETAIL_IMAGE_FILL_FROM_MAIN_TEXT }),
    page
      .locator(`${DETAIL_IMAGE_FIELD_SELECTOR} [role="button"]`)
      .filter({ hasText: DETAIL_IMAGE_FILL_FROM_MAIN_TEXT }),
    page
      .locator(`${DETAIL_IMAGE_FIELD_SELECTOR} .arco-btn`)
      .filter({ hasText: DETAIL_IMAGE_FILL_FROM_MAIN_TEXT }),
    page
      .locator(`${DETAIL_IMAGE_FIELD_SELECTOR} .semi-button`)
      .filter({ hasText: DETAIL_IMAGE_FILL_FROM_MAIN_TEXT }),
    page
      .locator(DETAIL_IMAGE_FIELD_SELECTOR)
      .getByText(DETAIL_IMAGE_FILL_FROM_MAIN_TEXT, { exact: false }),
    page
      .locator("button")
      .filter({ hasText: DETAIL_IMAGE_FILL_FROM_MAIN_TEXT }),
    page
      .locator('[role="button"]')
      .filter({ hasText: DETAIL_IMAGE_FILL_FROM_MAIN_TEXT }),
  ];

  for (const candidate of candidates) {
    try {
      if (await candidate.count()) {
        return candidate.first();
      }
    } catch (error) {
      logger.warn(
        `抖店商品详情逻辑：解析“从主图填入”按钮 locator 失败: ${error?.message || error}`,
      );
    }
  }

  return page
    .locator("button")
    .filter({ hasText: DETAIL_IMAGE_FILL_FROM_MAIN_TEXT })
    .first();
}

async function waitForDetailFillFromMainReady(page) {
  await page.waitForFunction(
    ({ fieldSelector, selectors, text }) => {
      const normalize = (value) =>
        String(value || "")
          .replace(/\s+/g, " ")
          .trim();
      const normalizedText = normalize(text);
      const field = document.querySelector(fieldSelector);
      const candidateSelector = [
        "button",
        '[role="button"]',
        ".arco-btn",
        ".semi-button",
        '[class*="button"]',
        '[class*="Button"]',
        '[class*="btn"]',
        '[class*="Btn"]',
      ].join(", ");

      const isVisible = (node) => {
        if (!(node instanceof HTMLElement)) return false;
        const style = window.getComputedStyle(node);
        const rect = node.getBoundingClientRect();
        return (
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          style.opacity !== "0" &&
          rect.width > 0 &&
          rect.height > 0
        );
      };

      const isEnabled = (node) => {
        if (!(node instanceof HTMLElement)) return false;
        return !node.disabled && node.getAttribute("aria-disabled") !== "true";
      };

      const fieldButtons =
        field instanceof HTMLElement
          ? Array.from(field.querySelectorAll(candidateSelector))
          : [];
      const documentButtons = Array.from(
        document.querySelectorAll(candidateSelector),
      );
      const button = [...fieldButtons, ...documentButtons].find((node) => {
        const content = normalize(node.textContent);
        return (
          content.includes(normalizedText) && isVisible(node) && isEnabled(node)
        );
      });

      if (!(button instanceof HTMLElement)) {
        window.__doudianDetailFillReadySince = 0;
        return false;
      }

      const now = Date.now();
      if (!window.__doudianDetailFillReadySince) {
        window.__doudianDetailFillReadySince = now;
        return false;
      }

      return now - window.__doudianDetailFillReadySince >= 500;
    },
    {
      fieldSelector: DETAIL_IMAGE_FIELD_SELECTOR,
      selectors: PREVIEW_IMAGE_SELECTORS,
      text: DETAIL_IMAGE_FILL_FROM_MAIN_TEXT,
    },
    { timeout: 8000 },
  );
}

async function resolveVisibleElementBySelector(page, selector) {
  const locators = page.locator(selector);
  const count = await locators.count().catch(() => 0);
  for (let index = 0; index < count; index += 1) {
    const candidate = locators.nth(index);
    if (await candidate.isVisible().catch(() => false)) {
      return candidate;
    }
  }
  return null;
}

async function clickTextButtonByJs(page, text, scopeSelector = "body") {
  return await page.evaluate(
    ({ buttonText, selector }) => {
      const normalize = (value) => String(value || "").replace(/\s+/g, "");
      const targetText = normalize(buttonText);
      const roots = selector
        ? Array.from(document.querySelectorAll(selector))
        : [document];
      const candidates = [];
      roots.forEach((root) => {
        if (!root || typeof root.querySelectorAll !== "function") return;
        candidates.push(
          ...Array.from(
            root.querySelectorAll(
              'button, [role="button"], [class*="button"], [class*="Button"], [class*="btn"], [class*="Btn"]',
            ),
          ),
        );
      });
      const isVisible = (node) => {
        if (!(node instanceof HTMLElement)) return false;
        const style = window.getComputedStyle(node);
        const rect = node.getBoundingClientRect();
        return (
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          rect.width > 0 &&
          rect.height > 0
        );
      };
      const target = candidates.find(
        (node) =>
          normalize(node.textContent).includes(targetText) &&
          isVisible(node) &&
          !node.disabled &&
          node.getAttribute("aria-disabled") !== "true",
      );
      if (!(target instanceof HTMLElement)) return false;
      target.scrollIntoView({
        block: "center",
        inline: "center",
        behavior: "instant",
      });
      const rect = target.getBoundingClientRect();
      const eventInit = {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2,
      };
      [
        "pointerover",
        "mouseover",
        "mouseenter",
        "pointerdown",
        "mousedown",
        "pointerup",
        "mouseup",
        "click",
      ].forEach((type) => target.dispatchEvent(new MouseEvent(type, eventInit)));
      return true;
    },
    { buttonText: text, selector: scopeSelector },
  );
}

async function clickAdvancedEditDetailButton(page, hoverMode) {
  const buildCandidates = () => [
    page
      .locator(DETAIL_IMAGE_FIELD_SELECTOR)
      .locator("button")
      .filter({ hasText: DETAIL_ADVANCED_EDIT_TEXT })
      .first(),
    page
      .locator(DETAIL_IMAGE_FIELD_SELECTOR)
      .getByText(DETAIL_ADVANCED_EDIT_TEXT, { exact: false })
      .first(),
    page.locator("button").filter({ hasText: DETAIL_ADVANCED_EDIT_TEXT }).first(),
    page.getByText(DETAIL_ADVANCED_EDIT_TEXT, { exact: false }).first(),
  ];

  for (let attempt = 0; attempt < 2; attempt += 1) {
    for (const candidate of buildCandidates()) {
      const count = await candidate.count().catch(() => 0);
      if (!count) continue;
      const visible = await candidate.isVisible().catch(() => false);
      if (!visible) continue;
      await clickWithFallback(
        candidate,
        () =>
          clickTextButtonByJs(
            page,
            DETAIL_ADVANCED_EDIT_TEXT,
            DETAIL_IMAGE_FIELD_SELECTOR,
          ),
        `抖店商品描述逻辑：已点击“${DETAIL_ADVANCED_EDIT_TEXT}”按钮`,
        `抖店商品描述逻辑：已使用JS点击“${DETAIL_ADVANCED_EDIT_TEXT}”按钮`,
      );
      return { clicked: true, attempt: attempt + 1 };
    }
    if (attempt === 0) {
      await triggerHover(
        page,
        DETAIL_IMAGE_FIELD_SELECTOR,
        hoverMode,
        "抖店商品描述逻辑",
      ).catch(() => undefined);
      await page.waitForTimeout(300);
    }
  }

  return { clicked: false, attempt: 2 };
}

async function waitForDetailTextareaClosed(page) {
  await page.waitForFunction(
    (selector) => {
      const nodes = Array.from(document.querySelectorAll(selector));
      return !nodes.some((node) => {
        if (!(node instanceof HTMLTextAreaElement)) return false;
        const style = window.getComputedStyle(node);
        const rect = node.getBoundingClientRect();
        return (
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          rect.width > 0 &&
          rect.height > 0
        );
      });
    },
    DETAIL_TEXTAREA_SELECTOR,
    { timeout: 10000 },
  );
  return true;
}

// 高级编辑弹窗的兜底补救：已填内容尝试保存，保存不了就关掉弹窗。
// 目的是绝不让弹窗残留在页面上遮挡后续步骤（否则每一步都会 30s 超时，
// 最终任务 480s 执行超时，表现为“卡在详情页”）。
async function recoverOrCloseAdvancedEditModal(page, filledCount) {
  const outcome = { recovered: false, saved: false, closed: false };
  if (filledCount > 0) {
    try {
      const saveMarked = await page.evaluate(
        ({ placeholder, saveText }) => {
          const normalize = (value) => String(value || "").replace(/\s+/g, "");
          const isVisible = (node) => {
            if (!(node instanceof HTMLElement)) return false;
            const style = window.getComputedStyle(node);
            const rect = node.getBoundingClientRect();
            return (
              style.display !== "none" &&
              style.visibility !== "hidden" &&
              rect.width > 0 &&
              rect.height > 0
            );
          };
          const btnSelector =
            'button, [role="button"], [class*="button"], [class*="Button"], [class*="btn"], [class*="Btn"]';
          const textareas = Array.from(
            document.querySelectorAll(`textarea[placeholder="${placeholder}"]`),
          ).filter(isVisible);
          for (const textarea of textareas) {
            let node = textarea;
            let depth = 0;
            while (node && depth < 20) {
              const target = Array.from(node.querySelectorAll(btnSelector)).find(
                (btn) =>
                  normalize(btn.textContent) === saveText &&
                  isVisible(btn) &&
                  !btn.disabled &&
                  btn.getAttribute("aria-disabled") !== "true",
              );
              if (target) {
                document
                  .querySelectorAll("[data-yishe-detail-save]")
                  .forEach((n) => n.removeAttribute("data-yishe-detail-save"));
                target.setAttribute("data-yishe-detail-save", "1");
                return true;
              }
              node = node.parentElement;
              depth += 1;
            }
          }
          return false;
        },
        { placeholder: DETAIL_TEXTAREA_PLACEHOLDER, saveText: DETAIL_SAVE_TEXT },
      );
      if (saveMarked) {
        const saveButton = page.locator('[data-yishe-detail-save="1"]').first();
        await clickWithFallback(
          saveButton,
          () =>
            page.evaluate(() => {
              const node = document.querySelector(
                '[data-yishe-detail-save="1"]',
              );
              if (!(node instanceof HTMLElement)) return false;
              const rect = node.getBoundingClientRect();
              const eventInit = {
                bubbles: true,
                cancelable: true,
                view: window,
                clientX: rect.left + rect.width / 2,
                clientY: rect.top + rect.height / 2,
              };
              ["pointerdown", "mousedown", "pointerup", "mouseup", "click"].forEach(
                (type) => node.dispatchEvent(new MouseEvent(type, eventInit)),
              );
              return true;
            }),
          "抖店商品描述逻辑：补救时已点击“保存”",
          "抖店商品描述逻辑：补救时已使用JS点击“保存”",
        );
        await page.waitForTimeout(1500);
        outcome.saved = await waitForDetailTextareaClosed(page).catch(
          () => false,
        );
        outcome.recovered = outcome.saved;
        outcome.closed = outcome.saved;
        if (outcome.saved) return outcome;
      }
    } catch (error) {
      logger.warn(
        `抖店商品描述逻辑：弹窗补救保存失败: ${error?.message || error}`,
      );
    }
  }
  // 保存不了（或没填任何内容）：尝试关闭弹窗，避免遮挡后续步骤
  try {
    const closed = await page.evaluate(() => {
      const normalize = (value) => String(value || "").replace(/\s+/g, "");
      const isVisible = (node) => {
        if (!(node instanceof HTMLElement)) return false;
        const style = window.getComputedStyle(node);
        const rect = node.getBoundingClientRect();
        return (
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          rect.width > 0 &&
          rect.height > 0
        );
      };
      const btnSelector =
        'button, [role="button"], [class*="button"], [class*="Button"], [class*="btn"], [class*="Btn"]';
      const candidates = Array.from(document.querySelectorAll(btnSelector)).filter(
        (btn) => isVisible(btn) && !btn.disabled,
      );
      // 优先“取消”，其次弹窗关闭按钮（aria-label=Close / class 含 close）
      const cancelBtn =
        candidates.find((btn) => normalize(btn.textContent) === "取消") ||
        candidates.find((btn) => normalize(btn.textContent) === "关闭") ||
        candidates.find(
          (btn) =>
            String(btn.getAttribute("aria-label") || "").toLowerCase() ===
            "close",
        ) ||
        candidates.find((btn) =>
          /close/i.test(String(btn.className || "")),
        );
      if (cancelBtn) {
        cancelBtn.click();
        return true;
      }
      return false;
    });
    if (closed) {
      await page.waitForTimeout(800);
      outcome.closed = await waitForDetailTextareaClosed(page).catch(
        () => false,
      );
    }
  } catch (error) {
    logger.warn(
      `抖店商品描述逻辑：弹窗关闭兜底失败: ${error?.message || error}`,
    );
  }
  // 最后兜底：按 Esc
  if (!outcome.closed) {
    try {
      await page.keyboard.press("Escape").catch(() => undefined);
      await page.waitForTimeout(600);
      outcome.closed = await waitForDetailTextareaClosed(page).catch(
        () => false,
      );
    } catch {
      // ignore
    }
  }
  return outcome;
}

async function clickCreateTextDetailButton(page) {
  // 高级编辑之后，需要点击“创建文本详情”入口，textarea 才会出现。
  // 用户实测该入口为 document.querySelector('[class^="style_component__"]')。
  // 页面上同前缀元素可能不止一个：优先取文字含“文本详情/创建/添加/新建”的，否则取第一个可见的。
  const picked = await page.evaluate((selector) => {
    const normalize = (value) => String(value || "").replace(/\s+/g, "");
    const isVisible = (node) => {
      if (!(node instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      return (
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        rect.width > 0 &&
        rect.height > 0
      );
    };
    document
      .querySelectorAll("[data-yishe-create-text-detail]")
      .forEach((node) => node.removeAttribute("data-yishe-create-text-detail"));
    const nodes = Array.from(document.querySelectorAll(selector)).filter(isVisible);
    const describe = (node) => ({
      tag: node.tagName,
      cls: String(node.className || "").slice(0, 120),
      text: normalize(node.textContent).slice(0, 80),
    });
    const info = nodes.slice(0, 12).map(describe);
    const target =
      nodes.find((node) => /创建|添加|新建/.test(normalize(node.textContent))) ||
      nodes.find((node) => /文本详情/.test(normalize(node.textContent))) ||
      nodes[0];
    if (target) target.setAttribute("data-yishe-create-text-detail", "1");
    return { count: nodes.length, info, picked: target ? describe(target) : null };
  }, DETAIL_CREATE_TEXT_SELECTOR);
  logger.info(
    `抖店商品描述逻辑：创建文本详情候选 ${JSON.stringify(picked)}`,
  );

  const target = page.locator('[data-yishe-create-text-detail="1"]').first();
  if (!(await target.count().catch(() => 0))) {
    return { clicked: false, ...picked };
  }
  await clickWithFallback(
    target,
    () =>
      page.evaluate(() => {
        const node = document.querySelector(
          '[data-yishe-create-text-detail="1"]',
        );
        if (!(node instanceof HTMLElement)) return false;
        node.scrollIntoView({
          block: "center",
          inline: "center",
          behavior: "instant",
        });
        const rect = node.getBoundingClientRect();
        const eventInit = {
          bubbles: true,
          cancelable: true,
          view: window,
          clientX: rect.left + rect.width / 2,
          clientY: rect.top + rect.height / 2,
        };
        [
          "pointerover",
          "mouseover",
          "mouseenter",
          "pointerdown",
          "mousedown",
          "pointerup",
          "mouseup",
          "click",
        ].forEach((type) => node.dispatchEvent(new MouseEvent(type, eventInit)));
        return true;
      }),
    "抖店商品描述逻辑：已点击“创建文本详情”入口",
    "抖店商品描述逻辑：已使用JS点击“创建文本详情”入口",
  );
  return { clicked: true, ...picked };
}

async function fillAdvancedDetailDescription(page, descriptions, hoverMode) {
  const result = {
    requested: true,
    descriptionCount: Array.isArray(descriptions) ? descriptions.length : 0,
    advancedEditClicked: false,
    createTextDetailClicked: false,
    createdCount: 0,
    filledCount: 0,
    saved: false,
    modalClosed: false,
  };

  logger.info(
    `抖店商品描述逻辑：准备打开高级编辑，待填描述 ${result.descriptionCount} 条`,
  );
  const advancedEdit = await clickAdvancedEditDetailButton(page, hoverMode);
  result.advancedEditClicked = advancedEdit.clicked;
  if (!advancedEdit.clicked) {
    throw new Error(`未找到“${DETAIL_ADVANCED_EDIT_TEXT}”按钮`);
  }

  await page.waitForTimeout(400);

  // 循环：点“创建文本详情” -> 填一条，重复 N 次；最后统一保存。
  // 任一轮失败都不能让弹窗残留在页面上：先补救（保存已填内容或关闭弹窗）再抛错。
  try {
    for (const [index, text] of descriptions.entries()) {
    // 每轮都给已存在的 textarea 打标记，这样能精确定位本轮新增的那个
    await page.evaluate((selector) => {
      document.querySelectorAll(selector).forEach((node) => {
        node.setAttribute("data-yishe-detail-filled", "1");
      });
    }, DETAIL_TEXTAREA_SELECTOR);

    const createResult = await clickCreateTextDetailButton(page);
    if (!createResult.clicked) {
      throw new Error(`第 ${index + 1} 条：未找到可点击的“创建文本详情”入口`);
    }
    result.createTextDetailClicked = true;
    result.createdCount += 1;

    // 等待一个“未标记”的新 textarea 出现
    const newTextareaReady = await page
      .waitForFunction(
        (selector) => {
          const nodes = Array.from(document.querySelectorAll(selector));
          return nodes.some((node) => {
            if (node.getAttribute("data-yishe-detail-filled") === "1") {
              return false;
            }
            const style = window.getComputedStyle(node);
            const rect = node.getBoundingClientRect();
            return (
              style.display !== "none" &&
              style.visibility !== "hidden" &&
              rect.width > 0 &&
              rect.height > 0
            );
          });
        },
        DETAIL_TEXTAREA_SELECTOR,
        { timeout: 10000 },
      )
      .then(() => true)
      .catch(() => false);
    if (!newTextareaReady) {
      throw new Error(`第 ${index + 1} 条：点击“创建文本详情”后未出现新输入框`);
    }

    // 给本轮新增的 textarea 打标记并填入
    await page.evaluate((selector) => {
      document
        .querySelectorAll('[data-yishe-detail-current]')
        .forEach((node) => node.removeAttribute("data-yishe-detail-current"));
      const nodes = Array.from(document.querySelectorAll(selector));
      const target = nodes.find((node) => {
        if (node.getAttribute("data-yishe-detail-filled") === "1") return false;
        const style = window.getComputedStyle(node);
        const rect = node.getBoundingClientRect();
        return (
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          rect.width > 0 &&
          rect.height > 0
        );
      });
      if (target) target.setAttribute("data-yishe-detail-current", "1");
    }, DETAIL_TEXTAREA_SELECTOR);

    const textarea = page.locator('[data-yishe-detail-current="1"]').first();
    if (!(await textarea.count().catch(() => 0))) {
      throw new Error(`第 ${index + 1} 条：无法定位新建的输入框`);
    }
    await textarea.fill("").catch(() => undefined);
    await textarea.fill(text);

    const readback = await textarea.inputValue().catch(() => "");
    if (String(readback || "").trim() !== text.trim()) {
      logger.warn(`抖店商品描述逻辑：第 ${index + 1} 条描述回读校验未通过`);
    } else {
      logger.info(`抖店商品描述逻辑：第 ${index + 1} 条描述已填入并回读通过`);
    }
    result.filledCount += 1;
    await page.waitForTimeout(150);
    }
  } catch (error) {
    logger.warn(
      `抖店商品描述逻辑：填入循环中断，尝试补救弹窗: ${error?.message || error}`,
    );
    const recovered = await recoverOrCloseAdvancedEditModal(
      page,
      result.filledCount,
    ).catch(() => ({ recovered: false, saved: false, closed: false }));
    result.saved = recovered.saved;
    result.modalClosed = recovered.closed;
    throw error;
  }
  result.filled = result.filledCount === descriptions.length;

  // 全部填完后统一点一次“保存”：从任一可见 textarea 往上找同弹窗内的保存按钮
  const saveMarked = await page.evaluate(
    ({ placeholder, saveText }) => {
      document
        .querySelectorAll("[data-yishe-detail-save]")
        .forEach((node) => node.removeAttribute("data-yishe-detail-save"));
      const normalize = (value) => String(value || "").replace(/\s+/g, "");
      const isVisible = (node) => {
        if (!(node instanceof HTMLElement)) return false;
        const style = window.getComputedStyle(node);
        const rect = node.getBoundingClientRect();
        return (
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          rect.width > 0 &&
          rect.height > 0
        );
      };
      const btnSelector =
        'button, [role="button"], [class*="button"], [class*="Button"], [class*="btn"], [class*="Btn"]';
      const textareas = Array.from(
        document.querySelectorAll(`textarea[placeholder="${placeholder}"]`),
      ).filter(isVisible);
      const findSave = (scope) =>
        Array.from(scope.querySelectorAll(btnSelector)).find(
          (node) =>
            normalize(node.textContent) === saveText &&
            isVisible(node) &&
            !node.disabled &&
            node.getAttribute("aria-disabled") !== "true",
        ) ||
        Array.from(scope.querySelectorAll(btnSelector)).find(
          (node) =>
            normalize(node.textContent).includes(saveText) &&
            isVisible(node) &&
            !node.disabled &&
            node.getAttribute("aria-disabled") !== "true",
        );
      for (const textarea of textareas) {
        let node = textarea;
        let depth = 0;
        while (node && depth < 20) {
          const target = findSave(node);
          if (target) {
            target.setAttribute("data-yishe-detail-save", "1");
            return true;
          }
          node = node.parentElement;
          depth += 1;
        }
      }
      const fallbacks = Array.from(document.querySelectorAll(btnSelector)).filter(
        (btn) =>
          normalize(btn.textContent) === saveText &&
          isVisible(btn) &&
          !btn.disabled,
      );
      if (fallbacks.length) {
        fallbacks[fallbacks.length - 1].setAttribute(
          "data-yishe-detail-save",
          "1",
        );
        return true;
      }
      return false;
    },
    { placeholder: DETAIL_TEXTAREA_PLACEHOLDER, saveText: DETAIL_SAVE_TEXT },
  );
  if (!saveMarked) {
    throw new Error("高级编辑弹窗内未找到可点击的“保存”按钮");
  }

  const saveButton = page.locator('[data-yishe-detail-save="1"]').first();
  await clickWithFallback(
    saveButton,
    () =>
      page.evaluate(() => {
        const node = document.querySelector('[data-yishe-detail-save="1"]');
        if (!(node instanceof HTMLElement)) return false;
        node.scrollIntoView({
          block: "center",
          inline: "center",
          behavior: "instant",
        });
        const rect = node.getBoundingClientRect();
        const eventInit = {
          bubbles: true,
          cancelable: true,
          view: window,
          clientX: rect.left + rect.width / 2,
          clientY: rect.top + rect.height / 2,
        };
        [
          "pointerover",
          "mouseover",
          "mouseenter",
          "pointerdown",
          "mousedown",
          "pointerup",
          "mouseup",
          "click",
        ].forEach((type) => node.dispatchEvent(new MouseEvent(type, eventInit)));
        return true;
      }),
    "抖店商品描述逻辑：已点击弹窗内“保存”按钮",
    "抖店商品描述逻辑：已使用JS点击弹窗内“保存”按钮",
  );
  result.saved = true;

  // 保存后必须确认弹窗真的关闭；没关就重试一次保存，仍失败则抛错
  // （触发补救逻辑），避免弹窗残留遮挡后续步骤。
  let firstCloseCheck = await waitForDetailTextareaClosed(page).catch(
    () => false,
  );
  if (!firstCloseCheck) {
    logger.warn("抖店商品描述逻辑：首次保存后弹窗未关闭，重试一次保存");
    await page.waitForTimeout(1200);
    const retrySaveMarked = await page.evaluate(
      ({ placeholder, saveText }) => {
        const normalize = (value) => String(value || "").replace(/\s+/g, "");
        const isVisible = (node) => {
          if (!(node instanceof HTMLElement)) return false;
          const style = window.getComputedStyle(node);
          const rect = node.getBoundingClientRect();
          return (
            style.display !== "none" &&
            style.visibility !== "hidden" &&
            rect.width > 0 &&
            rect.height > 0
          );
        };
        const btnSelector =
          'button, [role="button"], [class*="button"], [class*="Button"], [class*="btn"], [class*="Btn"]';
        const textareas = Array.from(
          document.querySelectorAll(`textarea[placeholder="${placeholder}"]`),
        ).filter(isVisible);
        for (const textarea of textareas) {
          let node = textarea;
          let depth = 0;
          while (node && depth < 20) {
            const target = Array.from(node.querySelectorAll(btnSelector)).find(
              (btn) =>
                normalize(btn.textContent) === saveText &&
                isVisible(btn) &&
                !btn.disabled &&
                btn.getAttribute("aria-disabled") !== "true",
            );
            if (target) {
              document
                .querySelectorAll("[data-yishe-detail-save]")
                .forEach((n) => n.removeAttribute("data-yishe-detail-save"));
              target.setAttribute("data-yishe-detail-save", "1");
              return true;
            }
            node = node.parentElement;
            depth += 1;
          }
        }
        return false;
      },
      { placeholder: DETAIL_TEXTAREA_PLACEHOLDER, saveText: DETAIL_SAVE_TEXT },
    );
    if (retrySaveMarked) {
      const retrySaveButton = page
        .locator('[data-yishe-detail-save="1"]')
        .first();
      await clickWithFallback(
        retrySaveButton,
        () =>
          page.evaluate(() => {
            const node = document.querySelector(
              '[data-yishe-detail-save="1"]',
            );
            if (!(node instanceof HTMLElement)) return false;
            const rect = node.getBoundingClientRect();
            const eventInit = {
              bubbles: true,
              cancelable: true,
              view: window,
              clientX: rect.left + rect.width / 2,
              clientY: rect.top + rect.height / 2,
            };
            [
              "pointerdown",
              "mousedown",
              "pointerup",
              "mouseup",
              "click",
            ].forEach((type) =>
              node.dispatchEvent(new MouseEvent(type, eventInit)),
            );
            return true;
          }),
        "抖店商品描述逻辑：重试已点击弹窗内“保存”按钮",
        "抖店商品描述逻辑：重试已使用JS点击弹窗内“保存”按钮",
      );
      await page.waitForTimeout(1500);
    }
    const retryCloseCheck = await waitForDetailTextareaClosed(page).catch(
      () => false,
    );
    if (!retryCloseCheck) {
      throw new Error("高级编辑弹窗点击保存后未关闭");
    }
  }
  result.modalClosed = true;
  logger.info("抖店商品描述逻辑：高级编辑弹窗已保存并关闭");
  return result;
}

async function prepareImages(images, imageManager) {
  const filePaths = [];
  const tempFiles = [];

  for (const [index, rawSource] of images.entries()) {
    const source = String(rawSource || "").trim();
    if (!source) continue;

    if (/^https?:\/\//i.test(source)) {
      const tempPath = await imageManager.downloadImage(
        source,
        `${PLATFORM_KEY}_${Date.now()}_${index}`,
      );
      filePaths.push(tempPath);
      tempFiles.push(tempPath);
      continue;
    }

    if (fs.existsSync(source)) {
      filePaths.push(source);
    }
  }

  return { filePaths, tempFiles };
}

async function checkLogin(page) {
  return await isShopPlatformLoggedIn(page, "doudian");
}

async function findAndMarkDoudianPublishButton(page, options = {}) {
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 8000;
  const deadline = Date.now() + timeoutMs;
  let scrolledToBottom = false;
  let lastDiagnostic = { visibleButtons: [], validationErrors: [] };

  while (Date.now() <= deadline) {
    const scan = await page
      .evaluate((buttonTexts) => {
        document
          .querySelectorAll("[data-yishe-publish-submit]")
          .forEach((node) => node.removeAttribute("data-yishe-publish-submit"));

        const normalize = (value) => String(value || "").replace(/\s+/g, "");
        const isVisible = (node) => {
          if (!(node instanceof HTMLElement)) return false;
          const style = window.getComputedStyle(node);
          if (
            style.display === "none" ||
            style.visibility === "hidden" ||
            style.opacity === "0"
          ) {
            return false;
          }
          const rect = node.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };
        const isDisabled = (node) =>
          !!node.disabled ||
          node.getAttribute("aria-disabled") === "true" ||
          /disabled/i.test(String(node.className || ""));

        const allNodes = Array.from(
          document.querySelectorAll('button, [role="button"]'),
        );
        const visibleButtons = [];
        const candidates = [];

        for (const node of allNodes) {
          if (!isVisible(node)) continue;
          const text = normalize(node.textContent || "");
          if (!text) continue;
          const disabled = isDisabled(node);
          const rect = node.getBoundingClientRect();
          const cls = String(node.className || "");
          visibleButtons.push({
            text: text.slice(0, 30),
            disabled,
            y: Math.round(rect.top),
            tag: node.tagName,
          });
          if (disabled) continue;
          if (/草稿|取消|视频|预览/.test(text)) continue;

          const exactIdx = buttonTexts.findIndex((t) => text === t);
          const partialIdx =
            exactIdx >= 0
              ? exactIdx
              : buttonTexts.findIndex((t) => text.includes(t));
          if (partialIdx < 0) continue;

          const isPrimary = /primary/i.test(cls) ? 1 : 0;
          // 优先精确匹配，其次按文案优先级，再次主按钮样式与靠下位置（底栏提交按钮）
          const score =
            (exactIdx >= 0 ? 10000 : 5000) -
            partialIdx * 200 +
            isPrimary * 100 +
            Math.min(Math.max(Math.round(rect.bottom), 0), 2000) / 20;
          candidates.push({ node, text, cls, rect, score });
        }

        if (candidates.length > 0) {
          candidates.sort((a, b) => b.score - a.score);
          const winner = candidates[0];
          winner.node.setAttribute("data-yishe-publish-submit", "1");
          return {
            found: true,
            text: winner.text,
            tag: winner.node.tagName,
            y: Math.round(winner.rect.top),
            candidateCount: candidates.length,
          };
        }

        const errorNodes = Array.from(
          document.querySelectorAll(
            '[class*="error"], [class*="Error"], .arco-form-message, .semi-form-field-error-message, .ant-form-item-explain-error',
          ),
        );
        const validationErrors = Array.from(
          new Set(
            errorNodes
              .filter(isVisible)
              .map((n) => normalize(n.textContent || "").slice(0, 80))
              .filter(Boolean),
          ),
        ).slice(0, 8);

        return {
          found: false,
          visibleButtons: visibleButtons.slice(-20),
          validationErrors,
        };
      }, DOUDIAN_PUBLISH_BUTTON_TEXTS)
      .catch(() => ({ found: false, visibleButtons: [], validationErrors: [] }));

    if (scan?.found) {
      return scan;
    }
    lastDiagnostic = scan || lastDiagnostic;

    if (!scrolledToBottom) {
      scrolledToBottom = true;
      await page
        .evaluate(() => {
          window.scrollTo(0, document.body?.scrollHeight || 99999);
        })
        .catch(() => undefined);
    }
    await page.waitForTimeout(300);
  }

  return { found: false, ...lastDiagnostic };
}

async function collectDoudianPublishSignals(page) {
  try {
    return await page.evaluate(
      ({ successPatterns, failurePatterns, buttonTexts }) => {
        const normalize = (value) => String(value || "").replace(/\s+/g, "");
        const bodyText = normalize(document.body?.innerText || "");
        const isVisible = (node) => {
          if (!(node instanceof HTMLElement)) return false;
          const style = window.getComputedStyle(node);
          if (
            style.display === "none" ||
            style.visibility === "hidden" ||
            style.opacity === "0"
          ) {
            return false;
          }
          const rect = node.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };
        const buttons = Array.from(
          document.querySelectorAll('button, [role="button"]'),
        ).map((button) => ({
          text: normalize(button.textContent || ""),
          visible: isVisible(button),
          disabled:
            !!button.disabled ||
            button.getAttribute("aria-disabled") === "true",
        }));
        const publishButton =
          buttons.find(
            (item) =>
              item.visible &&
              !/草稿|取消|视频|预览/.test(item.text) &&
              buttonTexts.some((t) => item.text.includes(t)),
          ) ||
          buttons.find(
            (item) =>
              !/草稿|取消|视频|预览/.test(item.text) &&
              buttonTexts.some((t) => item.text.includes(t)),
          );

        return {
          matchedSuccessPatterns: successPatterns.filter((pattern) =>
            bodyText.includes(pattern),
          ),
          matchedFailurePatterns: failurePatterns.filter((pattern) =>
            bodyText.includes(pattern),
          ),
          hasVisiblePublishButton: !!publishButton?.visible,
          publishButtonDisabled: !!publishButton?.disabled,
          bodyPreview: bodyText.slice(0, 400),
        };
      },
      {
        successPatterns: DOUDIAN_PUBLISH_SUCCESS_TEXT_PATTERNS,
        failurePatterns: DOUDIAN_PUBLISH_FAILURE_TEXT_PATTERNS,
        buttonTexts: DOUDIAN_PUBLISH_BUTTON_TEXTS,
      },
    );
  } catch (error) {
    logger.warn(`抖店采集发布结果信号失败: ${error?.message || error}`);
    return {
      matchedSuccessPatterns: [],
      matchedFailurePatterns: [],
      hasVisiblePublishButton: true,
      publishButtonDisabled: false,
      bodyPreview: "",
    };
  }
}

async function waitForDoudianPublishConfirmation(page, baselineSignals = null) {
  const startUrl = page.url();
  const baselineSuccessPatterns = new Set(
    baselineSignals?.matchedSuccessPatterns || [],
  );
  const baselineFailurePatterns = new Set(
    baselineSignals?.matchedFailurePatterns || [],
  );

  try {
    const result = await Promise.race([
      page
        .waitForFunction(
          ({ successPatterns, baselinePatterns }) => {
            const bodyText = String(document.body?.innerText || "").replace(
              /\s+/g,
              "",
            );
            const matched = successPatterns.find(
              (pattern) =>
                bodyText.includes(pattern) &&
                !baselinePatterns.includes(pattern),
            );
            return matched ? { matched } : false;
          },
          {
            successPatterns: DOUDIAN_PUBLISH_SUCCESS_TEXT_PATTERNS,
            baselinePatterns: Array.from(baselineSuccessPatterns),
          },
          { timeout: 20000 },
        )
        .then(async (handle) => ({
          confirmed: true,
          signal: "success_text",
          detail: (await handle.jsonValue())?.matched || "",
        })),

      page
        .waitForFunction(
          ({ failurePatterns, baselinePatterns }) => {
            const bodyText = String(document.body?.innerText || "").replace(
              /\s+/g,
              "",
            );
            const matched = failurePatterns.find(
              (pattern) =>
                bodyText.includes(pattern) &&
                !baselinePatterns.includes(pattern),
            );
            return matched ? { matched } : false;
          },
          {
            failurePatterns: DOUDIAN_PUBLISH_FAILURE_TEXT_PATTERNS,
            baselinePatterns: Array.from(baselineFailurePatterns),
          },
          { timeout: 20000 },
        )
        .then(async (handle) => ({
          confirmed: false,
          signal: "failure_text",
          detail: (await handle.jsonValue())?.matched || "",
        })),

      page
        .waitForURL(
          (url) => {
            const href = String(url?.href || "");
            return href !== startUrl && !href.includes("/ffa/g/create");
          },
          { timeout: 20000 },
        )
        .then(() => ({
          confirmed: true,
          signal: "url_changed",
          detail: page.url(),
        })),
    ]);

    if (!result.confirmed) {
      throw new Error(`检测到失败提示: ${result.detail || "未知失败提示"}`);
    }

    return {
      ...result,
      finalUrl: page.url(),
    };
  } catch (error) {
    const finalSignals = await collectDoudianPublishSignals(page);
    const matchedFailure = finalSignals.matchedFailurePatterns.find(
      (pattern) => !baselineFailurePatterns.has(pattern),
    );
    if (matchedFailure) {
      throw new Error(`检测到失败提示: ${matchedFailure}`);
    }

    const matchedSuccess = finalSignals.matchedSuccessPatterns.find(
      (pattern) => !baselineSuccessPatterns.has(pattern),
    );
    if (matchedSuccess) {
      return {
        confirmed: true,
        signal: "success_text_fallback",
        detail: matchedSuccess,
        finalUrl: page.url(),
      };
    }

    const currentUrl = page.url();
    if (currentUrl !== startUrl && !currentUrl.includes("/ffa/g/create")) {
      return {
        confirmed: true,
        signal: "url_changed_fallback",
        detail: currentUrl,
        finalUrl: currentUrl,
      };
    }

    throw new Error(`未确认商品提交成功: ${error?.message || error}`);
  }
}

export async function publishToDoudian(publishInfo = {}) {
  const imageManager = new ImageManager();
  const pageOperator = new PageOperator();
  const tempFiles = [];
  let page = null;

  try {
    const settings =
      publishInfo.platformOptions ||
      publishInfo.publishOptions ||
      publishInfo.platformSettings?.[PLATFORM_KEY] ||
      {};
    const title = normalizeTitle(publishInfo.title || publishInfo.name || "");
    const shortTitle = typeof publishInfo.shortTitle === "string"
      ? publishInfo.shortTitle.trim()
      : "";
    // 多条文本详情：优先 publishInfo.descriptions（数组），
    // 没有则把单条 description / aiDescription 当作一条，保持向后兼容。
    const normalizeDescriptions = (value) => {
      if (Array.isArray(value)) {
        return value
          .map((item) => String(item || "").trim())
          .filter(Boolean)
          .slice(0, 10);
      }
      const single = String(value || "").trim();
      return single ? [single] : [];
    };
    const descriptions = normalizeDescriptions(
      publishInfo.descriptions ||
        (publishInfo.description
          ? [publishInfo.description]
          : undefined) ||
        settings.descriptions ||
        settings.description ||
        settings.aiDescription ||
        "",
    );
    // 兼容后续日志与上报：description 为第一条
    const description = descriptions[0] || "";
    const sourceImages =
      Array.isArray(publishInfo.images) && publishInfo.images.length
        ? publishInfo.images
        : Array.isArray(publishInfo.imageSources)
          ? publishInfo.imageSources
          : [];
    const targetImages = sourceImages.filter(Boolean).slice(0, 5);
    const copyId = String(settings.copyId || publishInfo.copyId || "").trim();
    const targetCreateUrl = resolveCreateUrl(copyId);
    const productCode = String(
      settings.productCode ??
        publishInfo.productCode ??
        publishInfo.data?.productCode ??
        "",
    ).trim();
    let stickerCode = String(
      settings.stickerCode ?? publishInfo.stickerCode ?? "",
    ).trim();
    if (!stickerCode && productCode) {
      stickerCode = productCode.split('-')[0];
    }
    const vendorProductMappings = Array.isArray(settings.vendorProductMappings)
      ? settings.vendorProductMappings
      : [];
    const skuCodes = vendorProductMappings.map((mapping) => {
      const vendorProductCode = String(mapping?.code || '').trim();
      if (vendorProductCode && stickerCode) {
        return `${stickerCode}-${vendorProductCode}`;
      }
      return stickerCode || productCode || '';
    });
    const stockValue = String(
      settings.stock ?? publishInfo.stock ?? publishInfo.data?.stock ?? "",
    ).trim();
    const skuConfig = Array.isArray(settings.skuConfig)
      ? settings.skuConfig
      : Array.isArray(publishInfo.skuConfig)
        ? publishInfo.skuConfig
        : [];
    const hoverMode = normalizeHoverMode(
      settings.materialHoverMode ??
        settings.hoverMode ??
        publishInfo.materialHoverMode ??
        publishInfo.hoverMode,
    );
    const fileInputStartIndex = Number(
      settings.fileInputStartIndex ?? publishInfo.fileInputStartIndex ?? 2,
    );
    // 暂不开启主图视频智能成片
    const enableMainVideo = false;
    const requireMainVideo =
      settings.requireMainVideo === true ||
      publishInfo.requireMainVideo === true;

    logger.info("开始执行抖店商品发布流程");
    logger.info("抖店发布入参摘要:", {
      copyId,
      targetCreateUrl,
      imageCount: targetImages.length,
      title,
      descriptionCount: descriptions.length,
      descriptionLengths: descriptions.map((item) => [...item].length),
      productCode,
      stockValue,
      fileInputStartIndex,
      materialHoverMode: hoverMode,
      enableMainVideo,
      requireMainVideo,
    });

    const browser = await getOrCreateBrowser({
      profileId: publishInfo?.profileId,
    });
    logger.info("抖店已获取浏览器实例，准备创建新页面");
    page = await browser.newPage({ foreground: true });
    logger.info("抖店新页面创建成功");
    await pageOperator.setupAntiDetection(page);
    logger.info("抖店页面反检测设置完成");

    logger.info(`抖店准备打开商品发布页: ${targetCreateUrl}`);
    await page.goto(targetCreateUrl, {
      waitUntil: "domcontentloaded",
      timeout: 60000,
    });
    await page.waitForTimeout(5000);
    logger.info(`抖店当前页面: ${page.url()}`);
    logger.info(`抖店当前标题: ${await page.title().catch(() => "")}`);

    const loginState = await checkShopPlatformLoginState(page, "doudian");
    if (loginState.state !== "logged_in") {
      return {
        success: false,
        errorCode: loginState.errorCode || undefined,
        message:
          loginState.state === "unknown"
            ? `抖店登录状态暂无法确认(${loginState.reason || "页面加载异常"})`
            : loginState.errorCode === "RISK_CHECK"
              ? "抖店触发安全验证，请先完成验证"
              : "请先登录抖店商家后台",
        data: {
          uploaded: 0,
          requested: targetImages.length,
          loginState: loginState.state,
          errorCode: loginState.errorCode || null,
        },
      };
    }

    logger.info("抖店登录状态校验通过");

    let titleFilled = false;
    if (!title) {
      logger.info("抖店标题为空，跳过填写");
    } else {
      logger.info(`抖店准备填写标题: ${title}`);
      const titleInput = page.locator("#pg-title-input").first();

      try {
        await titleInput.waitFor({ timeout: 10000, state: "visible" });
        await titleInput.scrollIntoViewIfNeeded().catch(() => undefined);
        await titleInput.click({ clickCount: 3 }).catch(() => undefined);
        await titleInput.fill("").catch(() => undefined);
        await titleInput.fill(title);
        titleFilled = true;
      } catch {
        try {
          await titleInput.click({ clickCount: 3 }).catch(() => undefined);
          await page.keyboard.press("Control+A").catch(() => undefined);
          await page.keyboard.press("Meta+A").catch(() => undefined);
          await page.keyboard.press("Backspace").catch(() => undefined);
          await page.keyboard.type(title, { delay: 20 });
          titleFilled = true;
        } catch {
          titleFilled = false;
        }
      }

      if (!titleFilled) {
        logger.warn("抖店未找到标题输入框: #pg-title-input");
      } else {
        try {
          await page.waitForFunction(
            (expectedValue) => {
              const input = document.querySelector("#pg-title-input");
              return (
                (input instanceof HTMLInputElement ||
                  input instanceof HTMLTextAreaElement) &&
                String(input.value || "").trim() === expectedValue
              );
            },
            title,
            { timeout: 5000 },
          );
        } catch (error) {
          logger.warn(`抖店标题回读校验未通过: ${error?.message || error}`);
        }
        logger.info(`抖店标题填写完成: ${title}`);
      }
    }

    // 填写短标题（导购短标题）：抖店要求最多 12 个字，1-12 字均可填写。
    const DOUDIAN_SHORT_TITLE_MAX_LEN = 12;
    const shortTitleLength = [...shortTitle].length;
    if (shortTitle && shortTitleLength <= DOUDIAN_SHORT_TITLE_MAX_LEN) {
      logger.info(`抖店准备填写短标题: ${shortTitle}，长度 ${shortTitleLength}`);
      try {
        const shortTitleInput = page.locator('[dropdownclassname="auto-dropdown-id-导购短标题"]').first();
        await shortTitleInput.waitFor({ timeout: 10000, state: "visible" });
        await shortTitleInput.scrollIntoViewIfNeeded().catch(() => undefined);
        await shortTitleInput.click({ clickCount: 3 }).catch(() => undefined);
        await shortTitleInput.fill("").catch(() => undefined);
        await shortTitleInput.fill(shortTitle);
        logger.info(`抖店短标题填写完成: ${shortTitle}`);
      } catch (error) {
        logger.warn(`抖店短标题填写失败: ${error?.message || error}`);
      }
    } else if (shortTitle) {
      logger.warn(
        `抖店短标题超过 ${DOUDIAN_SHORT_TITLE_MAX_LEN} 个字，跳过填写: ${shortTitle}，长度 ${shortTitleLength}`,
      );
    }

    let mainImageActionReady = false;
    if (titleFilled) {
      try {
        const mainImageField = page.locator(MAIN_IMAGE_FIELD_SELECTOR);
        await mainImageField
          .first()
          .waitFor({ timeout: 10000, state: "attached" })
          .catch(() => undefined);
        await mainImageField
          .first()
          .scrollIntoViewIfNeeded()
          .catch(() => undefined);

        // 尝试触发引导或展开操作（如页面存在该按钮则尝试交互，非致命）
        const guiderSelector = "#material-button-guider";
        const actionSelector =
          '[attr-field-id="主图"] [class*="hoverBottomWrapper"] [class*=index-module_actionAfter]';

        const guiderCount = await page.locator(guiderSelector).count().catch(() => 0);
        if (guiderCount > 0) {
          logger.info(
            `抖店商品主图逻辑：发现引导元素 ${guiderSelector}，准备触发 hover，模式=${hoverMode}`,
          );
          await triggerHover(page, guiderSelector, hoverMode, "抖店商品主图逻辑").catch(
            () => undefined,
          );
        }

        const actionLocator = page.locator(actionSelector);
        const actionCount = await actionLocator.count().catch(() => 0);
        if (actionCount > 1) {
          logger.info(
            `抖店商品主图逻辑：检测到 ${actionCount} 个主图操作项，尝试点击第 2 项`,
          );
          const targetAction = actionLocator.nth(1);
          const isVisible = await targetAction.isVisible().catch(() => false);
          if (isVisible) {
            await clickWithFallback(
              targetAction,
              () =>
                page.evaluate(
                  ({ selector, index }) => {
                    const target = document.querySelectorAll(selector)?.[index];
                    if (!(target instanceof HTMLElement)) return false;
                    target.click();
                    return true;
                  },
                  { selector: actionSelector, index: 1 },
                ),
              `抖店商品主图逻辑：已点击主图操作按钮 locator(${actionSelector}).nth(1)`,
              `抖店商品主图逻辑：已使用JS点击主图操作按钮 document.querySelectorAll('${actionSelector}')[1]`,
            ).catch(() => undefined);
          }
        }

        // 只要主图区域容器或主图文件输入框存在，主图区域即视为准备就绪
        const hasField =
          (await page.locator(MAIN_IMAGE_FIELD_SELECTOR).count().catch(() => 0)) > 0;
        const hasInput =
          (await page
            .locator(`${MAIN_IMAGE_FIELD_SELECTOR} input[type="file"]`)
            .count()
            .catch(() => 0)) > 0;

        if (hasField || hasInput) {
          mainImageActionReady = true;
          logger.info("抖店商品主图逻辑：主图区域已准备就绪");
        } else {
          logger.warn("抖店商品主图逻辑：未检测到主图区域容器或文件输入框");
        }
        await page.waitForTimeout(500);
      } catch (error) {
        logger.warn(
          `抖店商品主图逻辑：检查主图操作区发生异常（降级处理）: ${error?.message || error}`,
        );
        const hasField =
          (await page.locator(MAIN_IMAGE_FIELD_SELECTOR).count().catch(() => 0)) > 0;
        if (hasField) {
          mainImageActionReady = true;
        }
      }
    }

    let uploadResult = {
      requested: targetImages.length,
      availableInputs: 0,
      startIndex: 0,
      uploadedPaths: [],
    };
    let mainImageClearResult = {
      deletedCount: 0,
      remainingCount: 0,
    };

    if (mainImageActionReady && targetImages.length > 0) {
      try {
        mainImageClearResult = await clearMainImages(page, hoverMode);
        await page.waitForTimeout(500);
      } catch (error) {
        logger.warn(`抖店商品主图清理失败: ${error?.message || error}`);
      }
    }

    if (targetImages.length > 0) {
      const preparedImages = await prepareImages(targetImages, imageManager);
      tempFiles.push(...preparedImages.tempFiles);
      logger.info(`抖店准备上传的图片数量: ${preparedImages.filePaths.length}`);
      logger.info(
        "抖店准备上传的图片路径:",
        preparedImages.filePaths.map(toUserFriendlyPath),
      );
      logger.info("抖店图片预处理结果:", {
        tempFileCount: preparedImages.tempFiles.length,
        fileNames: preparedImages.filePaths.map(getPathFileName),
      });

      if (preparedImages.filePaths.length > 0) {
        const inputSelector = '[attr-field-id="主图"] input[type="file"]';
        logger.info(
          `抖店上传参数: requested=${preparedImages.filePaths.length}, preferredStartIndex=${fileInputStartIndex}`,
        );
        await page.waitForLoadState("domcontentloaded").catch(() => undefined);
        await page.waitForTimeout(2000);
        logger.info("抖店页面已完成基础加载，准备扫描主图区域文件输入框");

        try {
          await page.waitForSelector(inputSelector, {
            timeout: 15000,
            state: "attached",
          });
          logger.info(`抖店已检测到主图文件输入框选择器: ${inputSelector}`);
        } catch {
          logger.warn(`抖店页面在等待主图文件输入框时超时: ${inputSelector}`);
        }

        const inputLocator = page.locator(inputSelector);
        const inputCount = await inputLocator.count();
        const startIndex =
          inputCount > fileInputStartIndex ? fileInputStartIndex : 0;
        const uploadFiles = preparedImages.filePaths.slice(0, 5);
        uploadResult.availableInputs = inputCount;
        uploadResult.startIndex = startIndex;
        uploadResult.requested = uploadFiles.length;

        logger.info(`抖店检测到主图区域文件输入框数量: ${inputCount}`);
        logger.info(
          `抖店上传索引策略: startIndex=${startIndex}, usableInputCount=${Math.max(0, inputCount - startIndex)}, maxUploadCount=${Math.min(uploadFiles.length, 5)}`,
        );

        if (inputCount <= 0) {
          logger.warn("抖店未找到主图区域文件输入框");
        } else {
          const firstInput = inputLocator.first();
          const snapshot = await firstInput
            .evaluate((el) => ({
              className: el.className || "",
              id: el.id || "",
              name: el.getAttribute("name") || "",
              accept: el.getAttribute("accept") || "",
              multiple: !!el.multiple,
              disabled: !!el.disabled,
              existingFiles: Array.from(el.files || []).map(
                (file) => file.name,
              ),
            }))
            .catch((error) => {
              logger.warn(
                `抖店读取首个文件输入框快照失败: input[0], error=${error?.message || error}`,
              );
              throw error;
            });

          logger.info("抖店首个文件输入框快照: input[0]", snapshot);

          if (snapshot?.disabled) {
            throw new Error("抖店首个文件输入框不可用（disabled）");
          }

          const beforeKeys = await collectUploadedPreviewKeys(page);
          const beforeCount = beforeKeys.length;
          const expectedNames = uploadFiles
            .map(getPathFileName)
            .filter(Boolean);
          logger.info(
            `抖店准备使用首个文件输入框批量上传: input[0], beforePreviewCount=${beforeCount}, files=${uploadFiles.map(toUserFriendlyPath)}`,
          );
          await firstInput.setInputFiles(uploadFiles);
          logger.info(
            `抖店首个文件输入框批量 setInputFiles 完成: input[0], count=${uploadFiles.length}`,
          );

          let inputAccepted = false;
          let inputAcceptErrorMessage = "";
          try {
            logger.info(
              `抖店等待单输入框接收多文件: input[0], expectedCount=${expectedNames.length}, files=${expectedNames}`,
            );
            await firstInput.waitFor({ state: "attached", timeout: 5000 });
            await firstInput.evaluate((el, expected) => {
              return new Promise((resolve, reject) => {
                const startedAt = Date.now();
                const check = () => {
                  const names = Array.from(el.files || []).map(
                    (file) => file.name,
                  );
                  const matched =
                    expected.length > 0 &&
                    names.length >= expected.length &&
                    expected.every((name) => names.includes(name));
                  if (matched) return resolve(true);
                  if (Date.now() - startedAt > 8000) {
                    return reject(
                      new Error(
                        `文件未完整进入 input, current=${names.join(", ")}`,
                      ),
                    );
                  }
                  setTimeout(check, 150);
                };
                check();
              });
            }, expectedNames);
            inputAccepted = true;
            logger.info(
              `抖店单输入框已接收多文件: input[0], files=${expectedNames}`,
            );
          } catch (error) {
            inputAcceptErrorMessage = error?.message || String(error || "");
          }

          let uploadConfirmed = false;
          try {
            logger.info(
              `抖店等待单输入框批量上传确认: input[0], beforePreviewCount=${beforeCount}, files=${expectedNames}`,
            );
            await page.waitForFunction(
              (payload) => {
                const nodes = payload.selectors.flatMap((selector) =>
                  Array.from(document.querySelectorAll(selector)),
                );
                const uniqueKeys = new Set();

                nodes.forEach((node) => {
                  if (!(node instanceof HTMLImageElement)) return;
                  const src = node.currentSrc || node.src || "";
                  const width = node.naturalWidth || node.width || 0;
                  const height = node.naturalHeight || node.height || 0;
                  if (!src) return;
                  if (
                    width > 32 ||
                    height > 32 ||
                    /^blob:|^data:image\//.test(src)
                  ) {
                    uniqueKeys.add(`${src}|${width}|${height}`);
                  }
                });

                const keys = Array.from(uniqueKeys);
                const hasNewPreview = keys.some(
                  (key) => !payload.beforeKeys.includes(key),
                );
                return keys.length > payload.beforeCount || hasNewPreview;
              },
              { beforeCount, beforeKeys, selectors: PREVIEW_IMAGE_SELECTORS },
              { timeout: 15000 },
            );
            uploadConfirmed = true;
            const afterCount = await countUploadedPreviewImages(page);
            logger.info(
              `抖店单输入框批量上传预览确认成功: input[0], before=${beforeCount}, after=${afterCount}, files=${expectedNames}`,
            );
          } catch (error) {
            logger.warn(
              `抖店单输入框批量上传预览确认超时: input[0], before=${beforeCount}, expectedIncrease=${uploadFiles.length}, error=${error?.message || error}`,
            );
            await page.waitForTimeout(3000);
            const afterKeys = await collectUploadedPreviewKeys(page);
            const afterCount = afterKeys.length;
            const hasNewPreview = afterKeys.some(
              (key) => !beforeKeys.includes(key),
            );
            if (afterCount > beforeCount || hasNewPreview) {
              uploadConfirmed = true;
              logger.info(
                `抖店单输入框批量上传超时后补充确认成功: input[0], before=${beforeCount}, after=${afterCount}, hasNewPreview=${hasNewPreview}`,
              );
            }
          }

          if (!inputAccepted && uploadConfirmed) {
            logger.info(
              `抖店单输入框文件确认已跳过: input[0], 原因=${inputAcceptErrorMessage || "input.files 已被页面清空，但预览已确认上传成功"}`,
            );
          }

          if (!inputAccepted && !uploadConfirmed) {
            if (inputAcceptErrorMessage) {
              logger.warn(
                `抖店单输入框接收多文件未确认: input[0], error=${inputAcceptErrorMessage}`,
              );
            }
            throw new Error("抖店首个文件输入框批量上传未确认成功: input[0]");
          }

          await page.waitForTimeout(3000);
          uploadResult.uploadedPaths = [...uploadFiles];
          logger.info(
            `抖店上传流程结束: uploaded=${uploadResult.uploadedPaths.length}/${uploadResult.requested}`,
          );
        }
      } else {
        logger.warn("抖店图片路径预处理后为空，跳过文件输入步骤");
      }
    } else {
      logger.info("当前未提供图片，先跳过文件输入步骤");
    }

    let mainVideoResult = {
      requested: false,
      fieldFound: false,
      hadExistingVideo: false,
      deletedExistingVideo: false,
      drawerOpened: false,
      generateClicked: false,
      applied: false,
      verified: false,
      elapsedMs: 0,
      error: "",
    };
    // 暂不开启主图视频智能成片逻辑，保留代码便于后续恢复
    // if (enableMainVideo && uploadResult.uploadedPaths.length > 0) {
    //   mainVideoResult.requested = true;
    //   logger.info("抖店主图视频逻辑：新主图已上传，开始执行智能成片流程");
    //   mainVideoResult = {
    //     requested: true,
    //     ...(await generateDoudianMainVideo(page, { hoverMode })),
    //   };
    //   await page.waitForTimeout(400);
    // } else if (!enableMainVideo) {
    //   logger.info("抖店主图视频逻辑：配置已关闭主图视频生成，跳过");
    // }

    let detailSectionReady = false;
    try {
      logger.info("抖店商品详情逻辑：准备处理商品详情区域");
      const clearResult = await clearDetailImages(page, hoverMode);
      logger.info("抖店商品详情逻辑：旧详情图清理结果", clearResult);

      if ((clearResult?.remainingCount || 0) > 0) {
        throw new Error(
          `旧详情图未清理干净，remaining=${clearResult.remainingCount}`,
        );
      }

      logger.info("抖店商品详情逻辑：准备点击“从主图填入”按钮");
      await triggerHover(
        page,
        DETAIL_IMAGE_FIELD_SELECTOR,
        hoverMode,
        "抖店商品详情逻辑",
      );
      logger.info(
        "抖店商品详情逻辑：“从主图填入”按钮等待前快照",
        await inspectDetailFillFromMainButton(page),
      );
      try {
        await waitForDetailFillFromMainReady(page);
      } catch (error) {
        logger.warn(
          `抖店商品详情逻辑：“从主图填入”按钮等待就绪超时，继续尝试点击: ${error?.message || error}`,
        );
        logger.info(
          "抖店商品详情逻辑：“从主图填入”按钮等待失败快照",
          await inspectDetailFillFromMainButton(page),
        );
      }
      await page.waitForTimeout(200);
      let fillButtonClickResult = null;
      const fillButton = await resolveDetailFillFromMainButtonLocator(page);
      await fillButton.scrollIntoViewIfNeeded().catch(() => undefined);
      await clickWithFallback(
        fillButton,
        async () => {
          fillButtonClickResult = await clickDetailFillFromMainButton(page);
          logger.info(
            "抖店商品详情逻辑：“从主图填入”按钮JS点击结果",
            fillButtonClickResult,
          );
          return !!fillButtonClickResult?.clicked;
        },
        "抖店商品详情逻辑：已点击“从主图填入”按钮",
        "抖店商品详情逻辑：已使用JS点击“从主图填入”按钮",
      );
      detailSectionReady = true;
      await page.waitForTimeout(300);
    } catch (error) {
      logger.warn(`抖店商品详情逻辑执行失败: ${error?.message || error}`);
    }

    let detailDescriptionResult = {
      requested: descriptions.length > 0,
      descriptionCount: descriptions.length,
      advancedEditClicked: false,
      createTextDetailClicked: false,
      createdCount: 0,
      filledCount: 0,
      filled: false,
      saved: false,
      modalClosed: false,
    };
    if (descriptions.length === 0) {
      logger.info("抖店商品描述逻辑：本次没有描述文案，跳过高级编辑填入");
    } else if (!detailSectionReady) {
      logger.warn("抖店商品描述逻辑：详情区域未就绪，跳过高级编辑填入");
    } else {
      try {
        detailDescriptionResult = await fillAdvancedDetailDescription(
          page,
          descriptions,
          hoverMode,
        );
      } catch (error) {
        logger.warn(`抖店商品描述逻辑执行失败: ${error?.message || error}`);
        // 弹窗可能已残留（补救也可能失败），再兜底关一次，避免遮挡后续步骤
        await recoverOrCloseAdvancedEditModal(
          page,
          detailDescriptionResult.filledCount || 0,
        ).catch(() => undefined);
      }
    }

    let productCodeFilledCount = 0;
    // 根据 skuConfig 自动生成商家编码：stickerCode-vendorProductCode 或 stickerCode
    const skuProductCodes = skuConfig.length > 0
      ? skuConfig.map((sku) => {
          const vendorProductCode = String(sku?.vendorProductCode || "").trim();
          if (vendorProductCode && stickerCode) {
            return `${stickerCode}-${vendorProductCode}`;
          }
          return stickerCode || productCode || '';
        })
      : [];
    const hasAnyCode = skuProductCodes.some(Boolean) || skuCodes.length > 0 || productCode;
    if (!hasAnyCode) {
      logger.info("抖店商家编码逻辑：无商家编码，跳过填写");
    } else {
      try {
        // 优先用 placeholder 定位编码框（抖店实际文案为“请输入erp编码”），
        // 原来的 td.attr-column-field_code input[type="text"] 作为兜底：
        // class 一旦改名或 input 不是 text 类型，count 就是 0，整段会被跳过不填。
        const codeField = await resolveFieldInputs(page, [
          'input[placeholder="请输入erp编码"]',
          // 带 i 标志忽略大小写，兼容“请输入ERP编码”这类大小写差异
          'input[placeholder*="erp编码" i]',
          'input[placeholder="请输入商品编码"]',
          'td.attr-column-field_code input',
          'td[class*="attr-column-field_code"] input',
        ]);
        const productCodeInputs = codeField.locator;
        const inputCount = codeField.count;
        if (!productCodeInputs || inputCount <= 0) {
          logger.warn("抖店商家编码逻辑：未定位到任何编码输入框，跳过填写");
        } else {
          logger.info(
            `抖店商家编码逻辑：准备填写商家编码，selector=${codeField.selector}, inputCount=${inputCount}`,
          );
        }

        const codeTableRowCount = await countSkuTableRows(page);
        if (codeTableRowCount > 0 && inputCount !== codeTableRowCount) {
          logger.warn(
            `抖店商家编码逻辑：编码输入框数量(${inputCount}) 与 SKU 表格行数(${codeTableRowCount}) 不一致，存在漏行或同列多框，填写会整体错位`,
          );
        }
        const codeAnchors = await describeSkuInputAnchors(
          page,
          codeField.selector,
        );
        codeAnchors.forEach((anchor) => {
          logger.info(
            `抖店商家编码逻辑：input[${anchor.index}] 行号=${anchor.rowIndex} 规格="${anchor.rowText}" 列=${anchor.colClass || "-"} placeholder="${anchor.placeholder}"`,
          );
        });

        if (await isVirtualSkuTable(page)) {
          // ===== 虚拟滚动表格：滚动让目标行渲染出来，再按 data-row-key 定位 =====
          const { rows, box } = await getSkuRows(page);
          await scrollVirtualTableToTop(page, box);
          for (let i = 0; i < rows.length; i += 1) {
            const rowInfo = rows[i];
            const code = skuConfig.length > 0
              ? skuProductCodes[i]
              : skuCodes[i] || productCode;
            if (!code) continue;
            if (!(await ensureRowRendered(page, box, rowInfo.key))) {
              logger.warn(
                `抖店商家编码逻辑：第 ${i + 1} 行(key=${rowInfo.key}) 滚动后仍未渲染，跳过`,
              );
              continue;
            }
            try {
              const input = page
                .locator(`tr[data-row-key="${rowInfo.key}"]`)
                .locator(codeField.selector)
                .first();
              const result = await fillSkuInput(
                input,
                code,
                `商家编码逻辑：第 ${i + 1} 行`,
              );
              productCodeFilledCount += 1;
              logger.info(
                `抖店商家编码逻辑：第 ${i + 1} 行 已填写编码 = ${code}（${rowInfo.spec}）${result.retried ? "（已重试并回读校验）" : ""}`,
              );
            } catch (error) {
              logger.warn(
                `抖店商家编码逻辑：第 ${i + 1} 行 填写失败: ${error?.message || error}`,
              );
            }
          }
        } else {
          for (let index = 0; index < inputCount; index += 1) {
            const code = skuConfig.length > 0
              ? skuProductCodes[index]
              : skuCodes[index] || productCode;
            if (!code) continue;
            try {
              const input = productCodeInputs.nth(index);
              const result = await fillSkuInput(
                input,
                code,
                `商家编码逻辑：input[${index}]`,
              );
              productCodeFilledCount += 1;
              logger.info(
                `抖店商家编码逻辑：已填写 input[${index}] = ${code}${result.retried ? "（已重试并回读校验）" : ""}`,
              );
            } catch (error) {
              logger.warn(
                `抖店商家编码逻辑：input[${index}] 填写失败: ${error?.message || error}`,
              );
            }
          }
        }
      } catch (error) {
        logger.warn(`抖店商家编码逻辑执行失败: ${error?.message || error}`);
      }
    }

    const productCodeFilled = productCodeFilledCount > 0;

    let stockFilledCount = 0;
    if (skuConfig.length > 0) {
      // 按 SKU 逐个填写库存
      logger.info(`抖店库存逻辑：使用 SKU 配置，共 ${skuConfig.length} 项`);
      // 只允许“库存语义”的定位：placeholder 优先，其次 stock 列 class。
      // 已移除 attr-column-field_num / attr-column-field_inventory 这两个宽松匹配，
      // 它们会连带命中商品编码列，按序号填写时就会把库存写进编码框。
      const stockField = await resolveFieldInputs(page, [
        'input[placeholder="请输入库存"]',
        'td.attr-column-field_stock input',
        'td[class*="attr-column-field_stock"] input',
        // 仅作为末位兜底：上面三个全都没命中时才会用到，不会与它们混用
        'td[class*="attr-column-field_inventory"] input',
      ]);
      const stockInputs = stockField.locator;
      const inputCount = stockField.count;
      const stockTableRowCount = await countSkuTableRows(page);
      if (!stockInputs || inputCount <= 0) {
        logger.warn("抖店库存逻辑：未定位到任何库存输入框，跳过填写");
      } else {
        logger.info(
          `抖店库存逻辑：命中库存输入框，selector=${stockField.selector}, inputCount=${inputCount}, 配置数=${skuConfig.length}, SKU表格行数=${stockTableRowCount}`,
        );
        if (inputCount !== skuConfig.length) {
          logger.warn(
            `抖店库存逻辑：页面库存框数量(${inputCount}) 与 SKU 配置条数(${skuConfig.length}) 不一致，超出部分会被跳过`,
          );
          await logSkuSpecMismatch(page, "库存逻辑", inputCount, skuConfig.length);
        }
        if (stockTableRowCount > 0 && inputCount !== stockTableRowCount) {
          logger.warn(
            `抖店库存逻辑：库存输入框数量(${inputCount}) 与 SKU 表格行数(${stockTableRowCount}) 不一致，存在漏行或同列多框，填写会整体错位`,
          );
        }
        const anchors = await describeSkuInputAnchors(page, stockField.selector);
        anchors.forEach((anchor) => {
          logger.info(
            `抖店库存逻辑：input[${anchor.index}] 行号=${anchor.rowIndex} 规格="${anchor.rowText}" 列=${anchor.colClass || "-"} placeholder="${anchor.placeholder}"`,
          );
        });
      }
      if (await isVirtualSkuTable(page)) {
        // ===== 虚拟滚动表格：滚动让目标行渲染出来，再按 data-row-key 定位 =====
        const { rows, box } = await getSkuRows(page);
        if (rows.length !== skuConfig.length) {
          logger.warn(
            `抖店库存逻辑：页面 SKU 行数(${rows.length}) 与配置条数(${skuConfig.length}) 不一致`,
          );
          rows.forEach((row, idx) => {
            logger.warn(`抖店库存逻辑：  第 ${idx + 1} 行 规格="${row.spec}"`);
          });
        }
        await scrollVirtualTableToTop(page, box);
        const expected = Math.min(rows.length, skuConfig.length);
        for (let i = 0; i < expected; i += 1) {
          const rowInfo = rows[i];
          const stockToFill = resolveStock(skuConfig[i]);
          if (stockToFill === undefined) {
            logger.info(
              `抖店库存逻辑：SKU ${i + 1}(${rowInfo.spec}) 未设置库存，跳过`,
            );
            continue;
          }
          if (!(await ensureRowRendered(page, box, rowInfo.key))) {
            logger.warn(
              `抖店库存逻辑：SKU ${i + 1}(key=${rowInfo.key}) 滚动后仍未渲染，跳过`,
            );
            continue;
          }
          try {
            const input = page
              .locator(`tr[data-row-key="${rowInfo.key}"]`)
              .locator(stockField.selector)
              .first();
            const result = await fillSkuInput(
              input,
              stockToFill,
              `库存逻辑：SKU ${i + 1}`,
            );
            stockFilledCount += 1;
            logger.info(
              `抖店库存逻辑：SKU ${i + 1} 库存已填写 = ${stockToFill}（${rowInfo.spec}）${result.retried ? "（已重试并回读校验）" : ""}`,
            );
          } catch (error) {
            logger.warn(`抖店库存逻辑：SKU ${i + 1} 填写失败: ${error?.message || error}`);
          }
        }
      } else {
        for (let i = 0; i < inputCount; i += 1) {
          const sku = skuConfig[i];
          const stockToFill = resolveStock(sku);
          if (stockToFill === undefined) {
            logger.info(`抖店库存逻辑：SKU ${i + 1} 未设置库存，跳过`);
            continue;
          }
          try {
            const input = stockInputs.nth(i);
            const result = await fillSkuInput(
              input,
              stockToFill,
              `库存逻辑：SKU ${i + 1}`,
            );
            stockFilledCount += 1;
            logger.info(
              `抖店库存逻辑：SKU ${i + 1} 库存已填写 = ${stockToFill}${result.retried ? "（已重试并回读校验）" : ""}`,
            );
          } catch (error) {
            logger.warn(`抖店库存逻辑：SKU ${i + 1} 填写失败: ${error?.message || error}`);
          }
        }
      }
    } else if (stockValue) {
      stockFilledCount = await fillInputsBySelectorList(
        page,
        [
          'input[placeholder="请输入库存"]',
          'td.attr-column-field_stock input',
          'td[class*="attr-column-field_stock"] input',
          'td[class*="attr-column-field_inventory"] input',
        ],
        stockValue,
        "库存逻辑",
      );
      if (stockFilledCount <= 0) {
        logger.warn("抖店库存逻辑：未成功填写任何库存输入框");
      }
    } else {
      logger.info("抖店库存逻辑：无 SKU 配置且 stock 为空，跳过填写");
    }

    const stockFilled = stockFilledCount > 0;

    // SKU 价格填写
    let priceFilledCount = 0;
    if (skuConfig.length > 0) {
      logger.info(`抖店价格逻辑：使用 SKU 配置，共 ${skuConfig.length} 项`);
      const priceSelectorList = [
        'td[class*="attr-column-field_price"] input[type="text"]',
        'td[class*="attr-column-field_price"] input[type="number"]',
        'td[class*="attr-column-field_price"] input:not([type])',
        'td.attr-column-field_price input',
      ];
      const priceSelector = priceSelectorList.join(", ");
      const priceInputs = page.locator(priceSelector);
      const priceInputCount = await priceInputs.count();
      let priceTableRowCount = await countSkuTableRows(page);
      // 虚拟滚动表格下 countSkuTableRows 只能数到已渲染的行，用滚动采集的真实行数覆盖
      if (await isVirtualSkuTable(page)) {
        const { rows } = await getSkuRows(page);
        if (rows.length > 0) priceTableRowCount = rows.length;
      }

      logger.info(
        `抖店价格逻辑：价格输入框=${priceInputCount}, SKU表格行数=${priceTableRowCount}, 配置数=${skuConfig.length}`,
      );
      if (priceInputCount <= 0) {
        logger.warn("抖店价格逻辑：未定位到任何价格输入框，跳过填写");
      } else {
        if (priceInputCount !== skuConfig.length) {
          logger.warn(
            `抖店价格逻辑：价格输入框数量(${priceInputCount}) 与 SKU 配置条数(${skuConfig.length}) 不一致` +
              (priceTableRowCount > 0
                ? `，SKU表格行数=${priceTableRowCount}`
                : "") +
              "，多出的配置会被跳过、多出的行保持原值",
          );
          await logSkuSpecMismatch(
            page,
            "价格逻辑",
            priceInputCount,
            skuConfig.length,
          );
        }
        if (priceTableRowCount > 0 && priceInputCount !== priceTableRowCount) {
          logger.warn(
            `抖店价格逻辑：价格输入框数量(${priceInputCount}) 与 SKU 表格行数(${priceTableRowCount}) 不一致，存在漏行或同列多框，后续按行归并后再填写`,
          );
        }
        const anchors = await describeSkuInputAnchors(page, priceSelector);
        anchors.forEach((anchor) => {
          logger.info(
            `抖店价格逻辑：input[${anchor.index}] 行号=${anchor.rowIndex} 规格="${anchor.rowText}" 列=${anchor.colClass || "-"} placeholder="${anchor.placeholder}" 原值=${anchor.value || "(空)"}`,
          );
        });
      }

      // 注意：不要用 placeholder 给价格做兜底。
      // 抖店 SKU 行内价格框的 placeholder 是无语义的“请输入”，而“价格”“现货库存”
      // “商家编码”这类文案属于表外的批量设置区输入框，用它们兜底只会填错地方。
      if (await isVirtualSkuTable(page)) {
        // ===== 虚拟滚动表格：滚动让目标行渲染出来，再按 data-row-key 定位 =====
        const { rows, box } = await getSkuRows(page);
        if (rows.length !== skuConfig.length) {
          logger.warn(
            `抖店价格逻辑：页面 SKU 行数(${rows.length}) 与配置条数(${skuConfig.length}) 不一致`,
          );
          rows.forEach((row, idx) => {
            logger.warn(`抖店价格逻辑：  第 ${idx + 1} 行 规格="${row.spec}"`);
          });
        }
        await scrollVirtualTableToTop(page, box);
        const expected = Math.min(rows.length, skuConfig.length);
        for (let i = 0; i < expected; i += 1) {
          const rowInfo = rows[i];
          const priceToFill = resolvePrice(skuConfig[i]);
          if (priceToFill === undefined) {
            logger.info(
              `抖店价格逻辑：SKU ${i + 1}(${rowInfo.spec}) 未设置价格，跳过`,
            );
            continue;
          }
          if (!(await ensureRowRendered(page, box, rowInfo.key))) {
            logger.warn(
              `抖店价格逻辑：SKU ${i + 1}(key=${rowInfo.key}) 滚动后仍未渲染，跳过`,
            );
            continue;
          }
          try {
            const input = page
              .locator(`tr[data-row-key="${rowInfo.key}"]`)
              .locator(priceSelector)
              .first();
            const result = await fillSkuInput(
              input,
              priceToFill,
              `价格逻辑：SKU ${i + 1}`,
            );
            priceFilledCount += 1;
            logger.info(
              `抖店价格逻辑：SKU ${i + 1} 价格已填写 = ${priceToFill}（${rowInfo.spec}）${result.retried ? "（已重试并回读校验）" : ""}`,
            );
          } catch (error) {
            logger.warn(`抖店价格逻辑：SKU ${i + 1} 填写失败: ${error?.message || error}`);
          }
        }
      } else {
        // ===== 普通表格：沿用原有的按序号填写 =====
        const priceLocator = priceInputs;
        const priceLocatorCount = priceInputCount;
        const priceLocatorSelector = priceSelector;

        // 同一行存在多个价格框（如销售价 + 市场价）时按行归并，避免整体错位
        let priceIndexes = null;
        if (priceTableRowCount > 0 && priceLocatorCount > priceTableRowCount) {
          const rowAnchored = await resolveRowAnchoredIndexes(
            page,
            priceLocatorSelector,
          );
          if (rowAnchored.length === priceTableRowCount) {
            priceIndexes = rowAnchored;
            logger.info(
              `抖店价格逻辑：已按行归并价格输入框，行索引=[${rowAnchored.join(",")}]`,
            );
          }
        }

        const priceLoopLength = priceIndexes
          ? priceIndexes.length
          : priceLocatorCount;
        for (let i = 0; i < priceLoopLength; i += 1) {
          const sku = skuConfig[i];
          const priceToFill = resolvePrice(sku);
          if (priceToFill === undefined) {
            logger.info(`抖店价格逻辑：SKU ${i + 1} 未设置价格，跳过`);
            continue;
          }
          try {
            const input = priceIndexes
              ? priceLocator.nth(priceIndexes[i])
              : priceLocator.nth(i);
            const result = await fillSkuInput(
              input,
              priceToFill,
              `价格逻辑：SKU ${i + 1}`,
            );
            priceFilledCount += 1;
            logger.info(
              `抖店价格逻辑：SKU ${i + 1} 价格已填写 = ${priceToFill}${result.retried ? "（已重试并回读校验）" : ""}`,
            );
          } catch (error) {
            logger.warn(`抖店价格逻辑：SKU ${i + 1} 填写失败: ${error?.message || error}`);
          }
        }
      }
    }

    const priceFilled = priceFilledCount > 0;

    const uploaded = uploadResult.uploadedPaths.length;
    const descriptionRequired = descriptions.length > 0;
    const descriptionOk =
      !descriptionRequired ||
      (!!detailDescriptionResult.saved &&
        detailDescriptionResult.filledCount === descriptions.length &&
        !!detailDescriptionResult.modalClosed);

    let publishSubmitted = false;
    let publishSuccessConfirmed = false;
    let publishSuccessSignal = "";
    let publishSuccessDetail = "";
    let publishFinalUrl = page.url();
    if (descriptionRequired && !descriptionOk) {
      // 按约定：配置了描述但填写/保存未完成时，阻断发布，绝不提交半成品
      logger.warn(
        "抖店发布提交流程：商品描述未填写完成，按要求阻断发布，跳过提交",
      );
    } else {
      try {
        logger.info("抖店发布提交流程：准备定位可见的发布提交按钮");
        const markedPublishBtn = await findAndMarkDoudianPublishButton(page, {
          timeoutMs: 8000,
        });
        if (!markedPublishBtn.found) {
          logger.warn(
            `抖店发布提交流程：未找到可见的发布提交按钮，可见按钮=${JSON.stringify(markedPublishBtn.visibleButtons || [])}，校验错误=${JSON.stringify(markedPublishBtn.validationErrors || [])}`,
          );
          throw new Error("未找到可见的发布提交按钮");
        }
        logger.info(
          `抖店发布提交流程：已定位提交按钮 text="${markedPublishBtn.text}" tag=${markedPublishBtn.tag} y=${markedPublishBtn.y} candidates=${markedPublishBtn.candidateCount}`,
        );
        const publishButton = page
          .locator('[data-yishe-publish-submit="1"]')
          .first();
        await publishButton.scrollIntoViewIfNeeded().catch(() => undefined);
        await page.waitForTimeout(200);
        const publishBaselineSignals = await collectDoudianPublishSignals(page);
        await clickWithFallback(
          publishButton,
          () =>
            page.evaluate(() => {
              const target = document.querySelector(
                '[data-yishe-publish-submit="1"]',
              );
              if (!(target instanceof HTMLElement)) return false;
              target.scrollIntoView({
                block: "center",
                inline: "center",
                behavior: "instant",
              });
              const rect = target.getBoundingClientRect();
              const eventInit = {
                bubbles: true,
                cancelable: true,
                view: window,
                clientX: rect.left + rect.width / 2,
                clientY: rect.top + rect.height / 2,
              };
              [
                "pointerdown",
                "mousedown",
                "pointerup",
                "mouseup",
                "click",
              ].forEach((type) =>
                target.dispatchEvent(new MouseEvent(type, eventInit)),
              );
              return true;
            }),
          `抖店发布提交流程：已点击“${markedPublishBtn.text}”按钮`,
          `抖店发布提交流程：已使用JS点击“${markedPublishBtn.text}”按钮`,
        );
        publishSubmitted = true;
      logger.info("抖店发布提交流程：已提交发布，开始多信号确认发布结果");
      const publishConfirmation = await waitForDoudianPublishConfirmation(
        page,
        publishBaselineSignals,
      );
      publishSuccessConfirmed = true;
      publishSuccessSignal = String(publishConfirmation?.signal || "").trim();
      publishSuccessDetail = String(publishConfirmation?.detail || "").trim();
      publishFinalUrl = String(
        publishConfirmation?.finalUrl || page.url() || "",
      ).trim();
      logger.info(
        `抖店发布提交流程：已确认发布成功，signal=${publishSuccessSignal || "unknown"}, detail=${publishSuccessDetail || "n/a"}, finalUrl=${publishFinalUrl || "n/a"}`,
      );
    } catch (error) {
      logger.warn(`抖店发布提交流程执行失败: ${error?.message || error}`);
      publishFinalUrl = page.url();
    }
    }

    const mainVideoOk =
      !requireMainVideo || !mainVideoResult.requested || !!mainVideoResult.verified;
    const success =
      !!titleFilled &&
      !!mainImageActionReady &&
      uploaded > 0 &&
      mainVideoOk &&
      !!detailSectionReady &&
      descriptionOk &&
      !!productCodeFilled &&
      !!stockFilled &&
      !!publishSubmitted &&
      !!publishSuccessConfirmed;
    if (page && success) {
      await page.close().catch(() => undefined);
      page = null;
      logger.info("抖店页面已关闭");
    }

    const failureReasons = [];
    if (!titleFilled) failureReasons.push("标题未填写成功");
    if (!mainImageActionReady) failureReasons.push("商品主图区域未准备完成");
    if (uploaded <= 0) failureReasons.push("主图未上传成功");
    if (requireMainVideo && mainVideoResult.requested && !mainVideoResult.verified) {
      failureReasons.push("主图视频智能成片未完成");
    }
    if (!detailSectionReady) failureReasons.push("商品详情未处理成功");
    if (descriptionRequired && !descriptionOk) {
      failureReasons.push("商品描述未填写成功");
    }
    if (!productCodeFilled) failureReasons.push("商家编码未填写成功");
    if (!stockFilled) failureReasons.push("库存未填写成功");
    if (!publishSubmitted) failureReasons.push("未点击发布商品");
    if (!publishSuccessConfirmed) failureReasons.push("未确认商品提交成功");

    return {
      success,
      message: success
        ? "抖店发布流程已提交"
        : `抖店发布失败：${failureReasons.join("，") || "关键步骤未完成"}`,
      data: {
        uploaded,
        requested: uploadResult.requested,
        availableInputs: uploadResult.availableInputs,
        startIndex: uploadResult.startIndex,
        uploadedPaths: uploadResult.uploadedPaths.map(toUserFriendlyPath),
        uploadedNames: uploadResult.uploadedPaths.map(getPathFileName),
        mainImageDeletedCount: mainImageClearResult.deletedCount,
        mainImageRemainingCount: mainImageClearResult.remainingCount,
        mainVideoRequested: mainVideoResult.requested,
        mainVideoHadExisting: mainVideoResult.hadExistingVideo,
        mainVideoDeletedExisting: mainVideoResult.deletedExistingVideo,
        mainVideoGenerated: mainVideoResult.generateClicked,
        mainVideoApplied: mainVideoResult.applied,
        mainVideoVerified: mainVideoResult.verified,
        mainVideoElapsedMs: mainVideoResult.elapsedMs,
        mainVideoError: mainVideoResult.error,
        titleFilled,
        titleValue: titleFilled ? title : "",
        mainImageActionReady,
        detailSectionReady,
        detailDescription: description,
        detailDescriptions: descriptions,
        detailDescriptionRequested: descriptionRequired,
        detailDescriptionCount: descriptions.length,
        detailDescriptionAdvancedEditClicked:
          detailDescriptionResult.advancedEditClicked,
        detailDescriptionCreateTextDetailClicked:
          detailDescriptionResult.createTextDetailClicked,
        detailDescriptionCreatedCount: detailDescriptionResult.createdCount,
        detailDescriptionFilledCount: detailDescriptionResult.filledCount,
        detailDescriptionFilled: detailDescriptionResult.filled,
        detailDescriptionSaved: detailDescriptionResult.saved,
        detailDescriptionModalClosed: detailDescriptionResult.modalClosed,
        productCode,
        productCodeFilledCount,
        productCodeFilled,
        stockValue,
        stockFilledCount,
        stockFilled,
        priceFilledCount,
        priceFilled,
        publishSubmitted,
        publishSuccessConfirmed,
        publishSuccessSignal,
        publishSuccessDetail,
        publishFinalUrl,
        pageKeptOpen: !success,
      },
    };
  } catch (error) {
    logger.error("抖店发布失败:", error);
    return {
      success: false,
      message: error?.message || "抖店发布失败",
    };
  } finally {
    tempFiles.forEach((file) => imageManager.deleteTempFile(file));
    if (page) {
      try {
        await page.close();
        logger.info("抖店页面已关闭");
      } catch (closeError) {
        logger.warn("抖店关闭页面失败:", closeError);
      }
    }
  }
}

export const doudianPublisher = { publish: publishToDoudian };

export default doudianPublisher;
