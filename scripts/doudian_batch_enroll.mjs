#!/usr/bin/env node
/**
 * 抖店「待报名」一键批量勾选提交脚本（通用多端口版 v2）
 * 适用于商城惊喜补贴、推荐卡混资等「全选 -> 勾选协议 -> 确定提交报名 -> 等待价格校验 -> 确认报名信息」类活动
 *
 * 用法：
 *   /opt/homebrew/bin/node --no-warnings scripts/doudian_batch_enroll.mjs <targetUrl> [cdpPort] [maxBatches]
 */

import {
  executeCdpTabs,
  executeCdpInspect,
  executeCdpAct,
} from '../src/main/mcp-server/tools/local-browser.ts';

const TARGET_URL = String(process.argv[2] || '').trim();
const CDP_PORT = Number(process.argv[3] || 9334);
const MAX_BATCHES = Number(process.argv[4] || 400);

if (!TARGET_URL) {
  console.error('用法: node scripts/doudian_batch_enroll.mjs <targetUrl> [cdpPort] [maxBatches]');
  process.exit(1);
}

const idMatch = TARGET_URL.match(/[?&]id=(\d+)/);
const CAMPAIGN_ID = idMatch ? idMatch[1] : 'unknown';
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

async function handleOpenModal(tabId, maxWaitMs = 12000) {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    const res = await evalOnTab(
      tabId,
      `(() => {
        const modals = [...document.querySelectorAll('.auxo-modal-content, [role=dialog]')].filter(m => m.offsetParent !== null);
        if (!modals.length) return { hadModal: false };
        const txt = modals.map(m => m.innerText || '').join(' ');
        if (/安全验证|滑块|拖动滑块|图形验证码|人机验证|请完成验证|扫码登录/.test(txt)) {
          return { hadModal: true, captcha: true };
        }
        for (const m of modals) {
          const okBtn = [...m.querySelectorAll('button')].find(b => /^(确定|确认|确认提交|确定提交|继续提交|仍要提交|我知道了)$/.test((b.innerText || '').trim()) && !b.disabled);
          if (okBtn) {
            okBtn.click();
            return { hadModal: true, clicked: okBtn.innerText.trim(), snippet: txt.slice(0, 80) };
          }
        }
        const checking = /校验中|提交中|处理中|加载中/.test(txt);
        return { hadModal: true, clicked: null, checking, snippet: txt.slice(0, 80) };
      })()`,
    );
    if (res?.captcha) return res;
    if (res?.clicked) return res;
    if (!res?.hadModal) {
      if (Date.now() - start > 2500) return res;
    }
    await sleep(800);
  }
  return { hadModal: false, timeout: true };
}

async function waitListReady(tabId, maxWaitMs = 25000) {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    const st = await evalOnTab(
      tabId,
      `(() => {
        const txt = document.body.innerText || '';
        const loading = txt.includes('努力加载中') || txt.includes('列表加载中') || Boolean(document.querySelector('.auxo-spin-spinning'));
        const cbs = [...document.querySelectorAll('input[type=checkbox]')];
        const enabled = cbs.filter(c => !c.disabled).length;
        const captcha = /安全验证|滑块|拖动滑块|图形验证码|人机验证|请完成验证|扫码登录/.test(
          [...document.querySelectorAll('.auxo-modal-content, [role=dialog]')].map(m => m.innerText || '').join(' ')
        );
        const ineligible = txt.includes('不符合报名准入规则') || txt.includes('0元入驻期间无法参加活动');
        const empty = txt.includes('暂无数据') || txt.includes('暂无可报商品') || txt.includes('暂无可报名商品') || txt.includes('没有找到相关商品');
        const hasTitle = txt.includes('全部在架') || txt.includes('待报名');
        const ids = (txt.match(/ID:\\s*\\d+/g) || []).slice(0, 3).join(',');
        return { loading, totalCb: cbs.length, enabled, captcha, ineligible, empty, hasTitle, ids };
      })()`,
    );
    if (st.captcha || st.ineligible) return { ...st, ready: true };
    if (st.hasTitle && !st.loading && (st.enabled > 0 || st.empty || Date.now() - start > 8000)) {
      return { ...st, ready: true };
    }
    await sleep(800);
  }
  return { ready: false };
}

(async () => {
  try {
    const tabId = await resolveTabId();
    console.log(`[START] 活动=${CAMPAIGN_ID} | port=${CDP_PORT} | tabId=${tabId}`);

    await executeCdpAct({
      port: CDP_PORT,
      tabId,
      actions: [
        { type: 'navigate', url: TARGET_URL },
        { type: 'wait', ms: 4000 },
      ],
    });

    let batch = 0;
    let totalSelected = 0;
    let consecutiveZero = 0;
    let lastIds = '';
    let sameIdsCount = 0;

    while (batch < MAX_BATCHES) {
      // 先处理可能残留的弹窗
      const preModal = await handleOpenModal(tabId, 2000);
      if (preModal?.captcha) {
        console.log('[PAUSED] 检测到安全验证/验证码弹窗，已暂停！');
        process.exit(0);
      }
      if (preModal?.clicked) {
        console.log(`[PRE-MODAL] 已自动点击弹窗按钮: ${preModal.clicked}`);
        await sleep(3000);
        continue;
      }

      const st = await waitListReady(tabId);
      if (st.captcha) {
        console.log('[PAUSED] 检测到安全验证/验证码弹窗，已暂停！');
        process.exit(0);
      }
      if (st.ineligible) {
        console.log('[BLOCKED] 当前店铺不符合活动报名准入规则，已停止。');
        process.exit(0);
      }

      // 切到「待报名」标签（如果当前不在）
      await evalOnTab(
        tabId,
        `(() => {
          const tabs = [...document.querySelectorAll('[role=tab], .auxo-tabs-tab')];
          const allowTab = tabs.find(t => (t.innerText || '').trim().startsWith('待报名'));
          if (allowTab && !allowTab.classList.contains('auxo-tabs-tab-active') && allowTab.getAttribute('aria-selected') !== 'true') {
            allowTab.click();
            return true;
          }
          return false;
        })()`,
      );

      // 全选 + 勾选协议
      const stepRes = await evalOnTab(
        tabId,
        `(() => {
          const findFullSelectCb = () => {
            const labels = [...document.querySelectorAll('label')];
            for (const l of labels) {
              if ((l.innerText || '').trim() === '全选') {
                const cb = l.querySelector('input[type=checkbox]');
                if (cb && !cb.disabled) return cb;
              }
            }
            const theadCb = document.querySelector('thead input[type=checkbox]');
            if (theadCb && !theadCb.disabled) return theadCb;
            return null;
          };

          const selectAllCb = findFullSelectCb();
          if (selectAllCb && !selectAllCb.checked) {
            selectAllCb.click();
          }

          const protoLabels = [...document.querySelectorAll('label')].filter(l => /我已阅读并同意|活动协议/.test(l.innerText || ''));
          for (const pl of protoLabels) {
            const cb = pl.querySelector('input[type=checkbox]');
            if (cb && !cb.disabled && !cb.checked) cb.click();
          }

          const allEnabled = [...document.querySelectorAll('input[type=checkbox]')].filter(c => !c.disabled);
          const checkedCount = allEnabled.filter(c => c.checked).length;
          const txt = document.body.innerText || '';
          const m = txt.match(/已选商品[：:]\\s*(\\d+)/);
          const selectedCount = m ? Number(m[1]) : Math.max(0, checkedCount - 1);
          const ids = (txt.match(/ID:\\s*\\d+/g) || []).slice(0, 3).join(',');

          return {
            hasSelectAll: Boolean(selectAllCb),
            selectedCount,
            enabledCbCount: allEnabled.length,
            ids,
          };
        })()`,
      );

      if (!stepRes || stepRes.selectedCount === 0) {
        consecutiveZero++;
        console.log(`[CHECK] 本轮可选商品为 0 (连续 ${consecutiveZero}/3 次)`);
        if (consecutiveZero >= 3) {
          console.log(`[DONE] 活动 ${CAMPAIGN_ID} 待报名商品已清空！共完成 ${batch} 批，累计勾选提交约 ${totalSelected} 个商品。`);
          process.exit(0);
        }
        await sleep(2500);
        if (consecutiveZero === 2) {
          await executeCdpAct({
            port: CDP_PORT,
            tabId,
            actions: [{ type: 'reload' }, { type: 'wait', ms: 4000 }],
          });
        }
        continue;
      }

      if (stepRes.ids && stepRes.ids === lastIds) {
        sameIdsCount++;
        if (sameIdsCount >= 3) {
          console.log(`[STOP] 连续 3 次出现相同商品 (${stepRes.ids})，疑似无法继续提交，自动停止！共完成 ${batch} 批。`);
          process.exit(0);
        }
      } else {
        lastIds = stepRes.ids || '';
        sameIdsCount = 0;
      }

      consecutiveZero = 0;
      await sleep(600);

      // 点击「确定提交报名」
      const clicked = await evalOnTab(
        tabId,
        `(() => {
          const btn = [...document.querySelectorAll('button')].find(b => /确定提交报名|提交报名/.test((b.innerText || '').trim()) && !b.disabled);
          if (!btn) return { clicked: false };
          btn.click();
          return { clicked: true, text: btn.innerText.trim() };
        })()`,
      );

      if (!clicked?.clicked) {
        console.log('[WARN] 未找到可点击的「确定提交报名」按钮，检查弹窗后重试...');
        await sleep(1500);
        continue;
      }

      // 最多等待 12 秒，自动跳过「价格风险校验中」并点击「确认报名信息」的「确定」按钮
      const modalRes = await handleOpenModal(tabId, 12000);
      if (modalRes?.captcha) {
        console.log('[PAUSED] 提交后触发安全验证弹窗，已暂停！');
        process.exit(0);
      }

      batch++;
      totalSelected += stepRes.selectedCount;
      console.log(`[BATCH #${batch}] 本批提交 ${stepRes.selectedCount} 个 | 累计约 ${totalSelected} 个 | modal=${JSON.stringify(modalRes)}`);

      // 等待接口提交和列表刷新
      await sleep(3500);
    }

    console.log(`[DONE] 达到最大批次 ${MAX_BATCHES}，累计提交约 ${totalSelected} 个商品。`);
  } catch (err) {
    console.error(`[FATAL] ${err?.message || err}`);
    process.exit(1);
  }
})();
