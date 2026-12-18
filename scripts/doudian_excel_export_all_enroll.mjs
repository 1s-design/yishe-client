#!/usr/bin/env node
/**
 * 抖店活动「导出全部商品 -> 自动回填 -> 按 3000 SPU 拆包 -> 批量上传」全自动脚本
 * 突破 200 页手工勾选上限，一键导出全店可报商品并分批提交！
 *
 * 用法：
 *   /opt/homebrew/bin/node --no-warnings scripts/doudian_excel_export_all_enroll.mjs [campaignId] [cdpPort] [limitPerUser] [excelStock] [spusPerUpload]
 */

import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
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
const SPUS_PER_UPLOAD = Number(process.argv[6] || 3000); // 官方上限 4000 SPU/文件
const WORK_DIR = `/tmp/doudian_export_all_${CAMPAIGN_ID}_${Date.now()}`;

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
  return parseToolResult(
    await executeCdpAct({
      port: CDP_PORT,
      tabId,
      actions,
      ...extra,
    }),
  );
}

async function waitForExportReadyAndDownload(tabId) {
  fs.mkdirSync(WORK_DIR, { recursive: true });
  console.log(`[EXPORT] 等待「导出记录」生成完成 (workDir=${WORK_DIR})...`);

  const deadline = Date.now() + 10 * 60 * 1000; // 最多等 10 分钟
  let lastProgress = '';

  while (Date.now() < deadline) {
    const st = await evalOnTab(
      tabId,
      `(() => {
        const d = [...document.querySelectorAll('.auxo-drawer-content')].find(x => x.offsetParent !== null && x.innerText.includes('导出记录'));
        if (!d) return { open: false };
        const firstRow = d.querySelector('tbody tr');
        const rowText = firstRow ? firstRow.innerText.replace(/\\s+/g, ' ').trim() : d.innerText.slice(0, 200);
        const dlBtn = firstRow
          ? [...firstRow.querySelectorAll('button, a')].find(b => /下载/.test((b.innerText || '').trim()) && !b.disabled)
          : [...d.querySelectorAll('button, a')].find(b => /下载/.test((b.innerText || '').trim()) && !b.disabled);
        return { open: true, rowText, hasDownload: Boolean(dlBtn) };
      })()`,
    );

    if (!st?.open) {
      throw new Error('「导出记录」抽屉未打开，请先点击导出全部商品');
    }
    if (st.rowText !== lastProgress) {
      console.log(`[EXPORT] 当前进度: ${st.rowText}`);
      lastProgress = st.rowText;
    }
    if (st.hasDownload) {
      console.log('[EXPORT] 生成完成！开始点击下载...');
      const dlRes = await runActions(
        tabId,
        [
          {
            type: 'eval',
            expression: `(() => {
              const d = [...document.querySelectorAll('.auxo-drawer-content')].find(x => x.offsetParent !== null && x.innerText.includes('导出记录'));
              const firstRow = d?.querySelector('tbody tr') || d;
              const dlBtn = firstRow && [...firstRow.querySelectorAll('button, a')].find(b => /下载/.test((b.innerText || '').trim()) && !b.disabled);
              if (!dlBtn) return false;
              dlBtn.click();
              return true;
            })()`,
            waitMs: 500,
          },
          { type: 'wait_download', downloadDir: WORK_DIR, timeoutMs: 120000 },
        ],
        { downloadDir: WORK_DIR },
      );
      const filePath = dlRes.steps?.[dlRes.steps.length - 1]?.output?.filePath;
      if (!dlRes.success || !filePath) {
        throw new Error(`下载导出文件失败: ${JSON.stringify(dlRes)}`);
      }
      console.log(`[EXPORT] 下载成功: ${filePath}`);
      return filePath;
    }
    await sleep(3000);
  }
  throw new Error('等待全部商品导出超时（>10分钟）');
}

function collectXlsxFiles(downloadedPath) {
  if (downloadedPath.toLowerCase().endsWith('.xlsx')) {
    return [downloadedPath];
  }
  if (downloadedPath.toLowerCase().endsWith('.zip')) {
    const unzipDir = path.join(WORK_DIR, 'unzipped');
    fs.mkdirSync(unzipDir, { recursive: true });
    execSync(`unzip -o ${JSON.stringify(downloadedPath)} -d ${JSON.stringify(unzipDir)}`, {
      stdio: 'ignore',
    });
    const found = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.toLowerCase().endsWith('.xlsx') && !entry.name.startsWith('~$')) {
          found.push(full);
        }
      }
    };
    walk(unzipDir);
    return found.sort();
  }
  throw new Error(`未知导出文件格式: ${downloadedPath}`);
}

async function splitAndFillXlsx(xlsxFiles) {
  console.log(`[PROCESS] 共发现 ${xlsxFiles.length} 个原始 Excel 文件，开始解析回填并按 ${SPUS_PER_UPLOAD} SPU/文件 拆分...`);
  const chunks = [];
  let headerValues = null;
  let sheetName = '报名模版';
  let currentRows = [];
  let currentSpus = new Set();
  let totalSpus = new Set();
  let totalSkus = 0;

  const flushChunk = async () => {
    if (currentRows.length === 0) return;
    const chunkNo = chunks.length + 1;
    const outPath = path.join(WORK_DIR, `upload_chunk_${chunkNo}.xlsx`);
    const outWb = new ExcelJS.Workbook();
    const outWs = outWb.addWorksheet(sheetName);
    outWs.addRow(headerValues);
    for (const vals of currentRows) {
      outWs.addRow(vals);
    }
    await outWb.xlsx.writeFile(outPath);
    chunks.push({
      chunkNo,
      outPath,
      spuCount: currentSpus.size,
      skuCount: currentRows.length,
    });
    console.log(`[CHUNK #${chunkNo}] 已生成 ${outPath}（${currentSpus.size} SPU / ${currentRows.length} SKU）`);
    currentRows = [];
    currentSpus = new Set();
  };

  for (const file of xlsxFiles) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(file);
    const ws = wb.worksheets[0];
    if (!headerValues) {
      sheetName = ws.name || '报名模版';
      const hRow = ws.getRow(1);
      headerValues = [];
      for (let c = 1; c <= Math.max(9, ws.columnCount); c++) {
        headerValues.push(hRow.getCell(c).value);
      }
    }

    for (let r = 2; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      const spu = row.getCell(1).value;
      const sku = row.getCell(3).value;
      if (!spu || !sku) continue;

      const spuStr = String(spu).trim();
      if (!currentSpus.has(spuStr) && currentSpus.size >= SPUS_PER_UPLOAD) {
        await flushChunk();
      }

      const checkPrice = parseFloat(row.getCell(5).value);
      const origPrice = parseFloat(row.getCell(6).value);
      let submitPrice = origPrice;
      if (!isNaN(checkPrice) && checkPrice > 0 && checkPrice < origPrice) {
        submitPrice = checkPrice;
      }

      const vals = [
        spuStr,
        row.getCell(2).value ?? '',
        String(sku).trim(),
        row.getCell(4).value ?? '',
        row.getCell(5).value ?? '',
        row.getCell(6).value ?? '',
        isNaN(submitPrice) ? '' : String(submitPrice),
        EXCEL_STOCK,
        LIMIT_PER_USER,
      ];
      currentRows.push(vals);
      currentSpus.add(spuStr);
      totalSpus.add(spuStr);
      totalSkus++;
    }
  }
  await flushChunk();
  console.log(`[PROCESS] 解析完成：总计 ${totalSpus.size} 个商品 (${totalSkus} 个 SKU)，拆分为 ${chunks.length} 个上传包。`);
  return { chunks, totalSpus: totalSpus.size, totalSkus };
}

async function uploadChunks(tabId, chunks) {
  // 关闭「导出记录」和「下载模板」抽屉，保留「Excel批量导入商品」抽屉
  await runActions(tabId, [
    {
      type: 'eval',
      expression: `(() => {
        for (const d of [...document.querySelectorAll('.auxo-drawer-content')]) {
          if (d.innerText.includes('导出记录') || d.innerText.includes('下载模板')) {
            const btn = [...d.querySelectorAll('button')].find(b => ['关闭', '取消'].includes(b.innerText.trim()));
            if (btn) btn.click();
          }
        }
        return true;
      })()`,
      waitMs: 1200,
    },
  ]);

  for (const chunk of chunks) {
    // 确认「Excel批量导入商品」抽屉处于打开状态
    const hasUploadDrawer = await evalOnTab(
      tabId,
      `Boolean([...document.querySelectorAll('.auxo-drawer-content')].find(d => d.offsetParent !== null && d.innerText.includes('Excel批量导入商品')))`,
    );
    if (!hasUploadDrawer) {
      await runActions(tabId, [
        { type: 'click', selector: '.auxo-select-selection-item', text: '批量操作', waitMs: 600 },
        { type: 'click', selector: '.auxo-select-item-option', text: 'Excel批量导入商品', waitMs: 1500 },
      ]);
    }

    console.log(`[UPLOAD #${chunk.chunkNo}/${chunks.length}] 开始上传 ${chunk.spuCount} SPU / ${chunk.skuCount} SKU...`);
    const upRes = await runActions(tabId, [
      { type: 'upload_file', selector: 'input[type=file]', files: [chunk.outPath], waitMs: 6000 },
    ]);
    if (!upRes.success) {
      throw new Error(`上传第 ${chunk.chunkNo} 批失败: ${JSON.stringify(upRes)}`);
    }

    // 等待后台处理完成（大文件可能需 1~3 分钟）
    const deadline = Date.now() + 5 * 60 * 1000;
    while (Date.now() < deadline) {
      const st = await evalOnTab(
        tabId,
        `(() => {
          const d = [...document.querySelectorAll('.auxo-drawer-content')].find(x => x.offsetParent !== null && x.innerText.includes('Excel批量导入商品'));
          const dTxt = d ? d.innerText : '';
          const bodyTxt = document.body.innerText || '';
          const processing = /处理中|上传中|导入中|校验中/.test(dTxt) || /正在导入|导入处理中/.test(bodyTxt);
          const banner = (bodyTxt.match(/批量报名[^\\n]+/g) || [])[0] || '';
          const toasts = [...document.querySelectorAll('.auxo-message, .auxo-notification')].map(e => e.innerText.trim()).filter(Boolean);
          return { processing, banner, toasts };
        })()`,
      ).catch(() => ({ processing: false, banner: '', toasts: [] }));

      if (!st.processing) {
        console.log(`[UPLOAD #${chunk.chunkNo}/${chunks.length}] 处理完成！banner="${st.banner}" | toasts=${JSON.stringify(st.toasts)}`);
        break;
      }
      await sleep(3000);
    }

    await sleep(4000);
  }
}

(async () => {
  try {
    const tabId = await resolveTabId();
    console.log(`[START] 活动=${CAMPAIGN_ID} | port=${CDP_PORT} | tabId=${tabId}`);
    const downloadedPath = await waitForExportReadyAndDownload(tabId);
    const xlsxFiles = collectXlsxFiles(downloadedPath);
    const { chunks, totalSpus, totalSkus } = await splitAndFillXlsx(xlsxFiles);
    if (chunks.length === 0) {
      console.log('[DONE] 导出文件中无有效可报 SKU，任务结束。');
      process.exit(0);
    }
    await uploadChunks(tabId, chunks);
    console.log(`[DONE] 全部导出包上传完毕！总计处理 ${totalSpus} 个商品 (${totalSkus} 个 SKU)，共 ${chunks.length} 批。`);
    process.exit(0);
  } catch (err) {
    console.error(`[FATAL] ${err?.message || err}`);
    process.exit(1);
  }
})();
