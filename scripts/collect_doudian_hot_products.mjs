#!/usr/bin/env node
/**
 * 抖音商城热门商品真机自动采集脚本（基于 yishe-client 移动端 WDA/ADB 驱动）
 *
 * 功能：
 *   1. 打开抖音 -> 商城 -> 输入关键词 -> 采集移动端真实搜索下拉热词
 *   2. 提交搜索 -> 可选切换「销量」排序 -> 模拟真人节奏滚动多屏
 *   3. 每屏同步抓 UI 树 + 截屏，结构化提取标题、移动端截断特征、价格、已售数、促销标签
 *   4. 输出标准 JSON，供热门标题库 (#/publish-center/hot-title) 与商品生成提示词优化复用
 *
 * 用法：
 *   node scripts/collect_doudian_hot_products.mjs --keyword "鼠标垫" --pages 4 --sort sales
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  executeMobileDevices,
  executeMobileInspect,
  executeMobileScreenshot,
  executeMobileAct,
} from '../src/main/mcp-server/tools/local-mobile.ts';

function parseArgs(argv) {
  const args = {
    keyword: '鼠标垫',
    pages: 4,
    sort: 'sales', // sales | default
    out: '',
    skipLaunch: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === '--keyword' && v) {
      args.keyword = v;
      i++;
    } else if (k === '--pages' && v) {
      args.pages = Math.max(1, Math.min(10, Number(v) || 4));
      i++;
    } else if (k === '--sort' && v) {
      args.sort = v;
      i++;
    } else if (k === '--out' && v) {
      args.out = v;
      i++;
    } else if (k === '--skip-launch') {
      args.skipLaunch = true;
    }
  }
  return args;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const humanPause = (minMs = 1400, maxMs = 2600) =>
  sleep(Math.floor(minMs + Math.random() * (maxMs - minMs)));

function parseToolJson(res) {
  const text = res?.content?.[0]?.text || '{}';
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

function extractElements(inspectJson) {
  if (Array.isArray(inspectJson?.elements)) return inspectJson.elements;
  if (Array.isArray(inspectJson?.nodes)) return inspectJson.nodes;
  if (Array.isArray(inspectJson?.uiElements)) return inspectJson.uiElements;
  return [];
}

function getElText(el) {
  return String(el?.text || el?.label || el?.name || el?.value || '').trim();
}

function extractSuggestions(elements, keyword) {
  const kw = keyword.trim();
  const seen = new Set();
  const list = [];
  for (const el of elements) {
    const t = getElText(el);
    if (!t || t === kw || t.length < 2 || t.length > 32) continue;
    if (/^(搜索|取消|清空|历史|猜你想搜|商城|全部|综合|销量|价格|筛选|返回)$/.test(t)) continue;
    if (t.includes(kw) && !seen.has(t)) {
      seen.add(t);
      list.push(t);
    }
  }
  return list.slice(0, 20);
}

function parseProductsFromElements(elements) {
  // 按垂直坐标分组解析商品卡片文本（兼容双列瀑布流）
  const texts = elements
    .map((el) => ({
      text: getElText(el),
      x: Number(el?.bounds?.x ?? el?.x ?? el?.rect?.x ?? 0),
      y: Number(el?.bounds?.y ?? el?.y ?? el?.rect?.y ?? 0),
      w: Number(el?.bounds?.width ?? el?.width ?? el?.rect?.width ?? 0),
      h: Number(el?.bounds?.height ?? el?.height ?? el?.rect?.height ?? 0),
    }))
    .filter((item) => item.text.length >= 2);

  const products = [];
  const priceRegex = /(?:¥|￥)\s*(\d+(?:\.\d{1,2})?)/;
  const soldRegex = /(已售[\d.万+]+|[\d.万+]+人(?:付款|已买|购))/;
  const promoRegex = /(百亿补贴|官方立减|包邮|旗舰店|退货包运费|超值购|好价|爆款|热卖|销量第\d+)/g;

  // 策略1：单节点已包含完整商品卡片摘要（iOS accessibility label 常见形式）
  for (const item of texts) {
    const t = item.text;
    if (t.length >= 10 && (priceRegex.test(t) || soldRegex.test(t))) {
      const priceMatch = t.match(priceRegex);
      const soldMatch = t.match(soldRegex);
      const promos = Array.from(new Set(t.match(promoRegex) || []));
      const titleCandidate = t
        .split(/[\n,，]/)
        .map((s) => s.trim())
        .find((s) => s.length >= 6 && !priceRegex.test(s) && !soldRegex.test(s));
      if (titleCandidate) {
        products.push({
          title: titleCandidate,
          truncatedOnMobile: titleCandidate.endsWith('...') || titleCandidate.endsWith('…'),
          price: priceMatch ? Number(priceMatch[1]) : null,
          soldText: soldMatch ? soldMatch[1] : null,
          promoTags: promos,
          rawText: t.slice(0, 200),
        });
      }
    }
  }

  // 策略2：若卡片拆分在多个兄弟节点，按同列临近 y 坐标聚合
  if (products.length < 2) {
    const priceNodes = texts.filter((t) => priceRegex.test(t.text) && t.y > 120);
    for (const pNode of priceNodes) {
      const nearby = texts.filter(
        (n) => Math.abs(n.x - pNode.x) < 160 && n.y >= pNode.y - 160 && n.y <= pNode.y + 80,
      );
      const titleNode = nearby.find(
        (n) =>
          n.text.length >= 6 &&
          !priceRegex.test(n.text) &&
          !soldRegex.test(n.text) &&
          !/^(综合|销量|价格|筛选|商城|推荐|关注)$/.test(n.text),
      );
      if (!titleNode) continue;
      const soldNode = nearby.find((n) => soldRegex.test(n.text));
      const allText = nearby.map((n) => n.text).join(' ');
      const priceMatch = pNode.text.match(priceRegex);
      products.push({
        title: titleNode.text,
        truncatedOnMobile: titleNode.text.endsWith('...') || titleNode.text.endsWith('…'),
        price: priceMatch ? Number(priceMatch[1]) : null,
        soldText: soldNode ? soldNode.text.match(soldRegex)?.[1] || soldNode.text : null,
        promoTags: Array.from(new Set(allText.match(promoRegex) || [])),
        rawText: allText.slice(0, 200),
      });
    }
  }

  return products;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const rootDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const tmpDir = path.join(rootDir, 'tmp');
  const screenDir = path.join(tmpDir, 'doudian_screens');
  fs.mkdirSync(screenDir, { recursive: true });

  const outPath =
    args.out ||
    path.join(
      tmpDir,
      `doudian_hot_${args.keyword.replace(/[^\u4e00-\u9fa5a-zA-Z0-9_-]/g, '_')}.json`,
    );

  // 1. 检查已连接设备
  const devicesRes = parseToolJson(await executeMobileDevices({ includeScreenInfo: true }));
  const iosConnected = Boolean(devicesRes?.ios?.connected);
  const androidDevice = devicesRes?.android?.devices?.[0] || null;
  if (!iosConnected && !androidDevice) {
    console.error(
      JSON.stringify(
        {
          success: false,
          error: '未检测到可用移动设备。请先在 Mac 终端运行: bash scripts/ios_wda_daemon.sh deploy',
          devicesRes,
        },
        null,
        2,
      ),
    );
    process.exit(1);
  }

  const device = iosConnected
    ? {
        id: devicesRes.ios.endpoint || '127.0.0.1:8100',
        name: `iPhone (iOS ${devicesRes.ios.os?.version || 'unknown'})`,
        platform: 'ios',
      }
    : {
        id: androidDevice.serial || androidDevice.id,
        name: androidDevice.model || androidDevice.serial,
        platform: 'android',
      };
  console.error(`[1/5] 已连接设备: ${device.name} (${device.platform})`);

  // 2. 启动抖音并进入商城
  if (!args.skipLaunch) {
    await executeMobileAct({ actions: [{ type: 'launch_app', app: 'douyin' }] });
    await humanPause(2200, 3200);
    await executeMobileAct({ actions: [{ type: 'tap_text', text: '商城' }] }).catch(() => {});
    await humanPause(1500, 2200);
  }

  // 3. 触发搜索并采集下拉热词
  console.error(`[2/5] 搜索关键词: ${args.keyword}`);
  await executeMobileAct({
    actions: [
      { type: 'tap_text', text: '搜索' },
      { type: 'wait', ms: 800 },
      { type: 'input_text', text: args.keyword },
    ],
  }).catch(() => {});
  await humanPause(1200, 1800);

  const suggestInspect = parseToolJson(await executeMobileInspect({ includeScreenInfo: true }));
  const hotSuggestions = extractSuggestions(extractElements(suggestInspect), args.keyword);
  console.error(`[3/5] 捕获搜索下拉热词 ${hotSuggestions.length} 条`);

  // 提交搜索
  await executeMobileAct({ actions: [{ type: 'tap_text', text: '搜索' }] }).catch(async () => {
    await executeMobileAct({ actions: [{ type: 'press_key', key: 'enter' }] });
  });
  await humanPause(2000, 2800);

  // 4. 切换销量排序
  if (args.sort === 'sales') {
    console.error('[4/5] 切换「销量」排序...');
    await executeMobileAct({ actions: [{ type: 'tap_text', text: '销量' }] }).catch(() => {});
    await humanPause(1800, 2600);
  }

  // 5. 多屏滚动采集 UI 树 + 截屏
  const productMap = new Map();
  const screenshots = [];
  for (let p = 1; p <= args.pages; p++) {
    console.error(`[5/5] 采集第 ${p}/${args.pages} 屏...`);
    const shotPath = path.join(screenDir, `${args.keyword}_p${p}.png`);
    await executeMobileScreenshot({ savePath: shotPath }).catch(() => {});
    screenshots.push(shotPath);

    const inspectJson = parseToolJson(await executeMobileInspect({ includeScreenInfo: true }));
    const parsed = parseProductsFromElements(extractElements(inspectJson));
    for (const prod of parsed) {
      const key = prod.title.replace(/\s+/g, '').slice(0, 24);
      if (!productMap.has(key)) {
        productMap.set(key, { ...prod, page: p });
      }
    }

    if (p < args.pages) {
      await executeMobileAct({ actions: [{ type: 'swipe', direction: 'up' }] });
      await humanPause(1600, 2800);
    }
  }

  const products = Array.from(productMap.values());
  const prices = products.map((p) => p.price).filter((v) => typeof v === 'number' && v > 0);
  const result = {
    success: true,
    keyword: args.keyword,
    sort: args.sort,
    pages: args.pages,
    collectedAt: new Date().toISOString(),
    device: { id: device.id, name: device.name, platform: device.platform },
    hotSuggestions,
    productsCount: products.length,
    priceRange: prices.length
      ? { min: Math.min(...prices), max: Math.max(...prices) }
      : null,
    products,
    screenshots,
  };

  fs.writeFileSync(outPath, JSON.stringify(result, null, 2), 'utf8');
  console.log(JSON.stringify({ ...result, savedTo: outPath }, null, 2));
}

main().catch((err) => {
  console.error(JSON.stringify({ success: false, error: err?.message || String(err) }, null, 2));
  process.exit(1);
});
