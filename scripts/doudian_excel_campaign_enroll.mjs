#!/usr/bin/env node
/**
 * 抖店「Excel批量导入 + 待完善自动补全」全自动报名脚本
 * 直接复用通用底层模块 src/main/mcp-server/tools/local-browser.ts
 *
 * 用法：
 *   /opt/homebrew/bin/node --no-warnings scripts/doudian_excel_campaign_enroll.mjs [campaignId] [cdpPort] [limitPerUser] [excelStock] [startPage]
 */

import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import {
  executeCdpTabs,
  executeCdpInspect,
  executeCdpAct,
} from '../src/main/mcp-server/tools/local-browser.ts';

const require = createRequire(import.meta.url);
const ExcelJS = require('/Users/jackie/workspace/design-server/node_modules/exceljs');

const CAMPAIGN_ID = process.argv[2] || '7613766598235226395';
const CDP_PORT = Number(process.argv[3] || 9333);
const LIMIT_PER_USER = String(process.argv[4] || '10');
const EXCEL_STOCK = String(process.argv[5] || '100');
const INITIAL_START_PAGE = Number(process.argv[6] || 1);
const BATCH_PRODUCT_LIMIT = 900; // 官方单次模板上限 1000，留安全余量
const DOWNLOAD_DIR = `/tmp/doudian_excel_${CAMPAIGN_ID}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseToolResult(res) {
  const txt = res?.content?.[0]?.text || '{}';
  try {
    return JSON.parse(txt);
  } catch {
    return { success: false, raw: txt };
  }
}

async function resolveTabId() {
  const res = parseToolResult(await executeCdpTabs({ port: CDP_PORT }));
  const tabs = res.tabs || [];
  const target =
    tabs.find((t) => t.url.includes(CAMPAIGN_ID)) ||
    tabs.find((t) => t.url.includes('jinritemai.com')) ||
    tabs[0];
  if (!target) throw new Error(`端口 ${CDP_PORT} 未找到可用标签页`);
  return target.tabId;
}

async function evalOnTab(tabId, expression, timeoutMs = 15000) {
  const res = parseToolResult(
    await executeCdpInspect({
      port: CDP_PORT,
      tabId,
      expression,
      includeSnapshot: false,
      timeoutMs,
    }),
  );
  if (!res.success) throw new Error(res.error || 'cdp_inspect failed');
  return res.evalResult;
}

async function runActions(tabId, actions, extra = {}) {
  const res = parseToolResult(
    await executeCdpAct({
      port: CDP_PORT,
      tabId,
      actions,
      ...extra,
    }),
  );
  return res;
}

async function checkCaptcha(tabId) {
  return await evalOnTab(
    tabId,
    `(() => {
      const txt = [...document.querySelectorAll('.auxo-modal-content, [role=dialog]')].map(m => m.innerText || '').join(' ');
      return /安全验证|滑块|拖动滑块|图形验证码|人机验证|请完成验证|扫码登录/.test(txt);
    })()`,
  ).catch(() => false);
}

async function fillExcelFile(srcPath, dstPath) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(srcPath);
  const ws = wb.worksheets[0];
  let skuCount = 0;
  const spuSet = new Set();
  for (let r = 2; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const spu = row.getCell(1).value;
    if (!spu) continue;
    spuSet.add(String(spu));
    const checkPrice = parseFloat(row.getCell(5).value);
    const origPrice = parseFloat(row.getCell(6).value);
    let submitPrice = origPrice;
    if (!isNaN(checkPrice) && checkPrice > 0 && checkPrice < origPrice) {
      submitPrice = checkPrice;
    }
    row.getCell(7).value = String(submitPrice);
    row.getCell(8).value = EXCEL_STOCK;
    row.getCell(9).value = LIMIT_PER_USER;
    skuCount++;
  }
  await wb.xlsx.writeFile(dstPath);
  return { spuCount: spuSet.size, skuCount };
}

async function openTemplateDrawer(tabId) {
  const res = await runActions(
    tabId,
    [
      {
        type: 'eval',
        expression: `(() => {
          for (const d of [...document.querySelectorAll('.auxo-drawer-content')]) {
            const btn = [...d.querySelectorAll('button')].find(b => ['取消', '关闭'].includes(b.innerText.trim()));
            if (btn) btn.click();
          }
          return true;
        })()`,
        waitMs: 600,
      },
      { type: 'click', selector: '.auxo-select-selection-item', text: '批量操作', waitMs: 600 },
      { type: 'click', selector: '.auxo-select-item-option', text: 'Excel批量导入商品', waitMs: 1200 },
      { type: 'click', within: '.auxo-drawer-content', text: '生成模板', exact: true, waitMs: 2200 },
    ],
    { downloadDir: DOWNLOAD_DIR },
  );
  if (!res.success) {
    throw new Error(`打开模板抽屉失败: ${JSON.stringify(res.steps?.slice(-1)[0] || res.error)}`);
  }
}

async function jumpToDrawerPage(tabId, targetPage) {
  if (targetPage <= 1) return true;
  let stuckCount = 0;
  let lastCur = -1;
  for (let guard = 0; guard < 260; guard++) {
    const step = await evalOnTab(
      tabId,
      `(() => {
        const d = [...document.querySelectorAll('.auxo-drawer-content')].find(x => x.innerText.includes('下载模板'));
        if (!d) return { done: false, err: 'no_drawer' };
        const cur = Number(d.querySelector('.auxo-pagination-item-active')?.innerText?.trim() || 1);
        if (cur >= ${targetPage}) return { done: true, cur };
        const item = [...d.querySelectorAll('.auxo-pagination-item')].find(li => Number(li.innerText.trim()) === ${targetPage});
        if (item) { item.click(); return { done: false, clicked: 'item', cur }; }
        if (${targetPage} - cur >= 5) {
          const jumpNext = d.querySelector('.auxo-pagination-jump-next');
          if (jumpNext) { jumpNext.click(); return { done: false, clicked: 'jump5', cur }; }
        }
        const nextBtn = d.querySelector('.auxo-pagination-next');
        if (nextBtn && !nextBtn.classList.contains('auxo-pagination-disabled')) {
          nextBtn.click();
          return { done: false, clicked: 'next', cur };
        }
        return { done: true, eof: true, cur };
      })()`,
    );
    if (step?.err) return false;
    if (step?.done) return !step.eof;
    if (step.cur === lastCur) {
      stuckCount++;
      if (stuckCount > 8) return false;
    } else {
      stuckCount = 0;
      lastCur = step.cur;
    }
    await sleep(step.clicked === 'jump5' ? 650 : 500);
  }
  return false;
}

async function runPhase1ExcelImport(tabId) {
  console.log(`[PHASE 1] 开始全量 Excel 批量导入 (campaign=${CAMPAIGN_ID}, stock=${EXCEL_STOCK}, limit=${LIMIT_PER_USER}, startPage=${INITIAL_START_PAGE})`);
  fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });

  // 刷新页面清理任何残留抽屉（先等旧页面卸载，再等「批量操作」渲染完成）
  await runActions(tabId, [
    { type: 'reload' },
    { type: 'wait', ms: 4000 },
    { type: 'wait_for', selector: '.auxo-select-selection-item', text: '批量操作', timeoutMs: 25000 },
    { type: 'wait', ms: 1200 },
  ]);

  let startPage = INITIAL_START_PAGE;
  let maxPage = 200;
  let batchNo = 0;
  let totalExcelSpus = 0;
  let totalExcelSkus = 0;

  while (startPage <= maxPage) {
    if (await checkCaptcha(tabId)) {
      console.log('[PAUSED] 检测到安全验证/验证码弹窗，已暂停！');
      return { paused: true, totalExcelSpus, totalExcelSkus, batchNo };
    }

    await openTemplateDrawer(tabId);

    const meta = await evalOnTab(
      tabId,
      `(() => {
        const d = [...document.querySelectorAll('.auxo-drawer-content')].find(x => x.innerText.includes('下载模板'));
        if (!d) return null;
        const nums = [...d.querySelectorAll('.auxo-pagination-item')].map(e => Number(e.innerText.trim())).filter(n => !isNaN(n));
        return { maxPage: nums.length ? Math.max(...nums) : 1 };
      })()`,
    );
    if (!meta) throw new Error('下载模板抽屉未正确打开');
    maxPage = meta.maxPage;
    if (startPage > maxPage) {
      console.log(`[PHASE 1] startPage=${startPage} > maxPage=${maxPage}，扫描结束。`);
      break;
    }

    if (startPage > 1) {
      const jumped = await jumpToDrawerPage(tabId, startPage);
      if (!jumped) {
        console.log(`[PHASE 1] 无法跳转到第 ${startPage} 页，结束扫描`);
        break;
      }
    }

    let selectedInBatch = 0;
    let curPage = startPage;
    let pagesScanned = 0;

    while (curPage <= maxPage && selectedInBatch < BATCH_PRODUCT_LIMIT) {
      for (let w = 0; w < 15; w++) {
        const spinning = await evalOnTab(
          tabId,
          `(() => {
            const d = [...document.querySelectorAll('.auxo-drawer-content')].find(x => x.innerText.includes('下载模板'));
            return Boolean(d && d.querySelector('.auxo-spin-spinning'));
          })()`,
        ).catch(() => false);
        if (!spinning) break;
        await sleep(400);
      }
      await sleep(250);

      const pageRes = await evalOnTab(
        tabId,
        `(() => {
          const d = [...document.querySelectorAll('.auxo-drawer-content')].find(x => x.innerText.includes('下载模板'));
          if (!d) return { err: 'no_drawer' };
          const enabled = [...d.querySelectorAll('tbody input[type=checkbox]')].filter(c => !c.disabled);
          const unchecked = enabled.filter(c => !c.checked);
          let newlyChecked = 0;
          if (unchecked.length > 0) {
            const headCb = d.querySelector('thead input[type=checkbox]');
            if (headCb && !headCb.disabled && !headCb.checked) {
              headCb.click();
              newlyChecked = unchecked.length;
            } else {
              for (const cb of unchecked) { cb.click(); newlyChecked++; }
            }
          }
          return { enabled: enabled.length, newlyChecked };
        })()`,
      );
      if (pageRes?.err) throw new Error(`扫描第 ${curPage} 页异常: ${pageRes.err}`);
      selectedInBatch += pageRes.newlyChecked || 0;
      pagesScanned++;

      if (pagesScanned % 10 === 0 || pageRes.newlyChecked > 0) {
        console.log(`[SCAN] 第 ${curPage}/${maxPage} 页：本页勾选 ${pageRes.newlyChecked} 个，本批累计约 ${selectedInBatch} 个`);
      }

      if (selectedInBatch >= BATCH_PRODUCT_LIMIT || curPage >= maxPage) {
        curPage++;
        break;
      }

      let moved = false;
      for (let retry = 0; retry < 5; retry++) {
        moved = await evalOnTab(
          tabId,
          `(() => {
            const d = [...document.querySelectorAll('.auxo-drawer-content')].find(x => x.innerText.includes('下载模板'));
            const nextBtn = d?.querySelector('.auxo-pagination-next');
            if (!nextBtn || nextBtn.classList.contains('auxo-pagination-disabled')) return false;
            nextBtn.click();
            return true;
          })()`,
        );
        if (moved) break;
        await sleep(600);
      }
      if (!moved) {
        console.log(`[SCAN] 第 ${curPage} 页后无可用下一页按钮，结束本轮扫描`);
        curPage = maxPage + 1;
        break;
      }
      curPage++;
      await sleep(450);
    }

    startPage = curPage;

    if (selectedInBatch === 0) {
      console.log('[PHASE 1] 剩余页面已无任何可报名商品，结束 Excel 导入阶段。');
      break;
    }

    batchNo++;
    console.log(`[EXCEL BATCH #${batchNo}] 正在生成并下载模板（约 ${selectedInBatch} 个商品）...`);

    const dlRes = await runActions(
      tabId,
      [
        { type: 'click', within: '.auxo-drawer-content', text: '生成模版', exact: true, waitMs: 1800 },
        { type: 'click', within: '.auxo-modal-content', text: '下载', exact: true, waitMs: 500 },
        { type: 'wait_download', downloadDir: DOWNLOAD_DIR, filenameIncludes: '.xlsx', timeoutMs: 45000 },
      ],
      { downloadDir: DOWNLOAD_DIR },
    );
    if (!dlRes.success) {
      throw new Error(`模板下载失败: ${JSON.stringify(dlRes.steps?.slice(-1)[0] || dlRes.error)}`);
    }
    const downloadedPath = dlRes.steps[dlRes.steps.length - 1]?.output?.filePath;
    if (!downloadedPath) throw new Error('未获取到下载模板路径');

    const filledPath = path.join(DOWNLOAD_DIR, `filled_batch_${batchNo}_${Date.now()}.xlsx`);
    const { spuCount, skuCount } = await fillExcelFile(downloadedPath, filledPath);
    console.log(`[EXCEL BATCH #${batchNo}] 模板回填完成：${spuCount} 个商品 / ${skuCount} 个 SKU -> 开始上传...`);

    const upRes = await runActions(tabId, [
      {
        type: 'eval',
        expression: `(() => {
          const d = [...document.querySelectorAll('.auxo-drawer-content')].find(x => x.innerText.includes('下载模板'));
          const btn = d && [...d.querySelectorAll('button')].find(b => b.innerText.trim() === '取消');
          if (btn) btn.click();
          return true;
        })()`,
        waitMs: 1000,
      },
      { type: 'upload_file', selector: 'input[type=file]', files: [filledPath], waitMs: 5000 },
    ]);
    if (!upRes.success) {
      throw new Error(`Excel 上传失败: ${JSON.stringify(upRes.steps?.slice(-1)[0] || upRes.error)}`);
    }

    const deadline = Date.now() + 90_000;
    let lastToasts = [];
    while (Date.now() < deadline) {
      const st = await evalOnTab(
        tabId,
        `(() => {
          const d = [...document.querySelectorAll('.auxo-drawer-content')].find(x => x.innerText.includes('Excel批量导入商品'));
          const txt = d ? d.innerText : '';
          const processing = /处理中|上传中|导入中|校验中/.test(txt);
          const toasts = [...document.querySelectorAll('.auxo-message, .auxo-notification')].map(e => e.innerText.trim()).filter(Boolean);
          return { processing, toasts };
        })()`,
      ).catch(() => ({ processing: false, toasts: [] }));
      lastToasts = st.toasts || [];
      if (!st.processing) break;
      await sleep(2000);
    }

    totalExcelSpus += spuCount;
    totalExcelSkus += skuCount;
    console.log(`[EXCEL BATCH #${batchNo}] 上传完成！累计已通过 Excel 提交 ${totalExcelSpus} 个商品 (${totalExcelSkus} SKU) | toasts=${JSON.stringify(lastToasts)}`);
    await sleep(4000);
  }

  return { paused: false, totalExcelSpus, totalExcelSkus, batchNo };
}

async function runPhase2CompletePending(tabId) {
  console.log(`[PHASE 2] 开始清空「待完善」商品（按各 SKU 可报名库存全量填写，每人限购 ${LIMIT_PER_USER}）...`);

  // 刷新页面确保无残留抽屉（先等旧页面卸载，再等「待完善」渲染完成）
  await runActions(tabId, [
    { type: 'reload' },
    { type: 'wait', ms: 4000 },
    { type: 'wait_for', text: '待完善', timeoutMs: 25000 },
    { type: 'wait', ms: 1200 },
    { type: 'click', text: '待完善', exact: true, waitMs: 2500 },
  ]);

  let completed = 0;
  let skipped = 0;
  const failedIds = new Set();

  for (let loop = 0; loop < 500; loop++) {
    if (await checkCaptcha(tabId)) {
      console.log('[PAUSED] 检测到安全验证/验证码弹窗，已暂停！');
      return { paused: true, completed, skipped };
    }

    const picked = await evalOnTab(
      tabId,
      `(() => {
        const failed = new Set(${JSON.stringify([...failedIds])});
        for (const tr of [...document.querySelectorAll('tbody tr')]) {
          const btn = [...tr.querySelectorAll('button')].find(b => b.innerText.trim() === '完善信息');
          if (!btn) continue;
          const m = (tr.innerText || '').match(/ID:\\s*(\\d+)/);
          const pid = m ? m[1] : '';
          if (pid && failed.has(pid)) continue;
          btn.scrollIntoView({ block: 'center' });
          btn.click();
          return { found: true, pid };
        }
        return { found: false };
      })()`,
    );

    if (!picked?.found) {
      const hasNext = await evalOnTab(
        tabId,
        `(() => {
          const next = document.querySelector('.auxo-pagination-next');
          if (next && !next.classList.contains('auxo-pagination-disabled')) { next.click(); return true; }
          return false;
        })()`,
      );
      if (hasNext) {
        await sleep(2000);
        continue;
      }
      break;
    }

    await sleep(1800);

    await evalOnTab(
      tabId,
      `(() => {
        const d = [...document.querySelectorAll('.auxo-drawer-content')].find(x => x.offsetParent !== null && x.innerText.includes('完善价格库存信息'));
        if (!d) return { ok: false, err: 'no_drawer' };
        const setVal = (input, val) => {
          const proto = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
          input.focus();
          if (proto) proto.call(input, String(val));
          else input.value = String(val);
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
          input.dispatchEvent(new Event('blur', { bubbles: true }));
        };
        for (const inp of [...d.querySelectorAll('input')]) {
          if (inp.disabled) continue;
          const ph = (inp.placeholder || '').trim();
          if (ph.startsWith('≤')) {
            const num = ph.replace(/[^0-9]/g, '');
            if (num) setVal(inp, num);
          } else if (ph === '请输入') {
            setVal(inp, ${JSON.stringify(LIMIT_PER_USER)});
          }
        }
        const btn = [...d.querySelectorAll('button')].find(b => b.innerText.trim() === '提交商品');
        if (btn) btn.click();
        return { ok: Boolean(btn) };
      })()`,
    );

    await sleep(2000);

    // 若弹出二次确认弹窗，自动点击确认
    await evalOnTab(
      tabId,
      `(() => {
        const modals = [...document.querySelectorAll('.auxo-modal-content, [role=dialog]')].filter(m => m.offsetParent !== null);
        for (const m of modals) {
          const okBtn = [...m.querySelectorAll('button')].find(b => /^(确定|确认|确认提交|继续提交|仍要提交)$/.test((b.innerText || '').trim()) && !b.disabled);
          if (okBtn) { okBtn.click(); return true; }
        }
        return false;
      })()`,
    ).catch(() => false);
    await sleep(1000);

    const stillOpen = await evalOnTab(
      tabId,
      `(() => {
        const d = [...document.querySelectorAll('.auxo-drawer-content')].find(x => x.offsetParent !== null && x.innerText.includes('完善价格库存信息'));
        if (!d) return { open: false };
        const errTxt = [...d.querySelectorAll('[class*=error], [class*=explain-error]')].map(e => e.innerText.trim()).filter(Boolean).slice(0, 5);
        const toasts = [...document.querySelectorAll('.auxo-message, .auxo-notification')].map(e => e.innerText.trim()).filter(Boolean).slice(0, 3);
        const closeBtn = [...d.querySelectorAll('button')].find(b => ['关闭', '取消'].includes(b.innerText.trim()));
        if (closeBtn) closeBtn.click();
        return { open: true, errTxt, toasts };
      })()`,
    );

    if (stillOpen?.open) {
      skipped++;
      if (picked.pid) failedIds.add(picked.pid);
      console.log(`[PENDING SKIP] 商品 ${picked.pid || '?'} 提交未关闭抽屉，已跳过 (原因: ${JSON.stringify(stillOpen.errTxt || [])} | toasts=${JSON.stringify(stillOpen.toasts || [])})`);
      await sleep(700);
    } else {
      completed++;
      if (completed % 5 === 0 || completed <= 3) {
        console.log(`[PENDING OK] 已完善提交 ${completed} 个「待完善」商品 (跳过 ${skipped} 个)`);
      }
    }
  }

  return { paused: false, completed, skipped };
}

(async () => {
  try {
    const tabId = await resolveTabId();
    console.log(`[START] 目标活动=${CAMPAIGN_ID} | port=${CDP_PORT} | tabId=${tabId}`);
    const p1 = await runPhase1ExcelImport(tabId);
    if (p1.paused) process.exit(0);
    const p2 = await runPhase2CompletePending(tabId);
    console.log(
      `[DONE] 活动 ${CAMPAIGN_ID} 全部处理完成！Excel 批量提交=${p1.totalExcelSpus} 个商品 (${p1.totalExcelSkus} SKU，共 ${p1.batchNo} 批)，待完善补全=${p2.completed} 个 (跳过 ${p2.skipped} 个)`,
    );
    process.exit(0);
  } catch (err) {
    console.error(`[FATAL] ${err?.message || err}`);
    process.exit(1);
  }
})();
