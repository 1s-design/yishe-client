/**
 * 抖店「活动广场」营销活动自动扫描与零让利批量报名（运行在 yishe-client 主进程）
 *
 * 复用 opportunity-associate.ts 的浏览器自愈与 Playwright 脚本执行通道，
 * 默认严格遵守「不降价 / 不破价」防线：自动跳过强制让利、全资发券、记录 30 天低价及跨品牌定向活动。
 */

import * as fs from "fs";
import * as path from "path";
import { resolveWorkspaceTmpDir } from "../workspacePaths";
import {
  ensureDoudianPageIndex,
  focusDoudianBrowserWindow,
  runBrowserScript,
} from "./opportunity-associate";

const CAMPAIGN_SQUARE_URL = "https://fxg.jinritemai.com/ffa/merchant/campaign-square";

export type CampaignRiskCategory = "zero_discount" | "discount_required" | "targeted_other";

export interface DoudianCampaignItem {
  index: number;
  buttonText: string;
  title: string;
  description: string;
  category: CampaignRiskCategory;
  skipReason?: string;
}

export interface DoudianCampaignScanResult {
  profileId?: string;
  shopName: string;
  url: string;
  todoStats: Record<string, number>;
  campaigns: DoudianCampaignItem[];
  eligibleCount: number;
  skippedCount: number;
}

export interface DoudianCampaignEnrollItemResult {
  title: string;
  buttonText: string;
  category: CampaignRiskCategory;
  status: "enrolled" | "already_enrolled" | "skipped" | "needs_manual" | "failed";
  message: string;
}

export interface DoudianCampaignEnrollResult {
  profileId?: string;
  shopName: string;
  dryRun: boolean;
  noDiscountOnly: boolean;
  totalScanned: number;
  enrolledCount: number;
  skippedCount: number;
  failedCount: number;
  results: DoudianCampaignEnrollItemResult[];
}

const DISCOUNT_RISK_RE =
  /全资让利|商家全资|商家固定出资|商家出资|全额承担|100%出资|单品直降|混资券|混资活动|记录30天|订单低价|一元购|立减\d|直降\d|满\d+减\d+|支付券|月付券|分期免息/;

const TARGETED_OTHER_RE = /OPPO|VIVO|华为|小米|苹果|耐消上新|跨年时髦派对|秋冬服饰|配饰|自助千川|千川消耗/;

const ZERO_DISCOUNT_POSITIVE_RE =
  /无需让利|原价\/标价报名|自动报名|长周期大促|年终狂欢季|年货节|现货日|有娃有宠全家焕新|店铺招商|短信任务激励/;

function classifyCampaign(buttonText: string, contextText: string): {
  category: CampaignRiskCategory;
  skipReason?: string;
} {
  const combined = `${buttonText} ${contextText}`;
  if (TARGETED_OTHER_RE.test(combined)) {
    return { category: "targeted_other", skipReason: "定向品牌/跨类目或千川消耗赛，非通用零让利活动" };
  }
  if (/无需让利|原价\/标价报名|自动报名|继续报名长周期大促/.test(combined)) {
    return { category: "zero_discount" };
  }
  if (DISCOUNT_RISK_RE.test(combined)) {
    return { category: "discount_required", skipReason: "涉及商家让利/出资/直降或记录30天低价（触发不降价防线）" };
  }
  if (ZERO_DISCOUNT_POSITIVE_RE.test(combined)) {
    return { category: "zero_discount" };
  }
  return { category: "targeted_other", skipReason: "规则未明确免让利，默认保守跳过以防破价" };
}

function appendCampaignLedger(entry: Record<string, any>, profileId?: string): void {
  try {
    const dir = resolveWorkspaceTmpDir("doudian");
    const safeProfile = String(profileId || "default").replace(/[^a-zA-Z0-9_-]/g, "_");
    const filePath = path.join(dir, `campaign-enroll-ledger-${safeProfile}.json`);
    let list: any[] = [];
    if (fs.existsSync(filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf-8"));
        if (Array.isArray(parsed)) list = parsed;
      } catch {
        list = [];
      }
    }
    list.unshift({ at: new Date().toISOString(), ...entry });
    fs.writeFileSync(filePath, JSON.stringify(list.slice(0, 300), null, 2), "utf-8");
  } catch {
    // 忽略日志写入异常
  }
}

async function openCampaignSquarePage(profileId?: string): Promise<{
  pageIndex: number;
  profileId?: string;
}> {
  const { pageIndex, profileId: resolvedProfileId } = await ensureDoudianPageIndex(profileId);
  await focusDoudianBrowserWindow(resolvedProfileId, false);
  await runBrowserScript(
    resolvedProfileId,
    pageIndex,
    `
      if (!page.url().includes('/ffa/merchant/campaign-square')) {
        try {
          await page.goto(${JSON.stringify(CAMPAIGN_SQUARE_URL)}, { waitUntil: 'commit', timeout: 25000 });
        } catch (e) {
          if (!String(e?.message || e).includes('ERR_ABORTED')) throw e;
        }
        await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => null);
        await page.waitForTimeout(2500);
      }
      return { url: page.url() };
    `,
    35_000,
  );
  return { pageIndex, profileId: resolvedProfileId };
}

/**
 * 能力：扫描当前店铺「活动广场」所有可报活动并按不降价防线分类
 */
export async function scanDoudianCampaignSquare(params: {
  profileId?: string;
}): Promise<DoudianCampaignScanResult> {
  const { pageIndex, profileId } = await openCampaignSquarePage(params.profileId);

  const raw = await runBrowserScript<{
    shopName: string;
    url: string;
    todoStats: Record<string, number>;
    items: Array<{ buttonText: string; title: string; description: string }>;
  }>(
    profileId,
    pageIndex,
    `
      await page.waitForTimeout(1200);
      return await page.evaluate(() => {
        const bodyText = document.body.innerText || '';
        const shopMatch = bodyText.match(/快速发布\\s*\\n\\s*([^\\n]{1,40})/);
        const shopName = shopMatch ? shopMatch[1].trim() : '';

        const todoStats = {};
        for (const label of ['待改价', '报名异常', '审核驳回', '活动邀约', '风险商品预警']) {
          const m = bodyText.match(new RegExp(label + '\\\\s+(\\\\d+)'));
          if (m) todoStats[label] = Number(m[1]);
        }

        const seen = new Set();
        const items = [];
        const btns = Array.from(document.querySelectorAll('button, a'));
        for (const el of btns) {
          const txt = (el.innerText || '').trim().replace(/\\s+/g, ' ');
          if (!txt || txt.length > 24) continue;
          if (!/^(立即报名|继续报名|继续报名长周期大促|自动报名)$/.test(txt)) continue;
          let p = el.parentElement;
          for (let i = 0; i < 5 && p; i += 1) {
            const pt = (p.innerText || '').trim();
            if (pt.length > 45 && pt.length < 400) break;
            p = p.parentElement;
          }
          const ctx = p ? (p.innerText || '').trim().replace(/\\s+/g, ' ') : '';
          if (!ctx || ctx.includes('同行在榜商家')) continue;
          const title = ctx.split(' ').slice(0, 6).join(' ').slice(0, 80);
          const key = txt + '::' + title.slice(0, 40);
          if (seen.has(key)) continue;
          seen.add(key);
          items.push({ buttonText: txt, title, description: ctx.slice(0, 220) });
        }
        return { shopName, url: location.href, todoStats, items };
      });
    `,
    30_000,
  );

  const campaigns: DoudianCampaignItem[] = (raw?.items || []).map((it, idx) => {
    const cls = classifyCampaign(it.buttonText, it.description);
    return {
      index: idx,
      buttonText: it.buttonText,
      title: it.title,
      description: it.description,
      category: cls.category,
      skipReason: cls.skipReason,
    };
  });

  const eligibleCount = campaigns.filter((c) => c.category === "zero_discount").length;
  return {
    profileId,
    shopName: raw?.shopName || "",
    url: raw?.url || CAMPAIGN_SQUARE_URL,
    todoStats: raw?.todoStats || {},
    campaigns,
    eligibleCount,
    skippedCount: campaigns.length - eligibleCount,
  };
}

/**
 * 能力：批量自动报名符合「不降价/不破价」条件的活动广场活动
 */
export async function enrollDoudianCampaigns(params: {
  profileId?: string;
  noDiscountOnly?: boolean;
  dryRun?: boolean;
  maxActivities?: number;
}): Promise<DoudianCampaignEnrollResult> {
  const noDiscountOnly = params.noDiscountOnly !== false;
  const dryRun = params.dryRun === true;
  const maxActivities = Math.min(20, Math.max(1, Number(params.maxActivities) || 10));

  const scan = await scanDoudianCampaignSquare({ profileId: params.profileId });
  const { pageIndex, profileId } = await openCampaignSquarePage(params.profileId);

  const results: DoudianCampaignEnrollItemResult[] = [];
  let enrolledCount = 0;
  let skippedCount = 0;
  let failedCount = 0;

  let attempted = 0;
  for (const item of scan.campaigns) {
    if (noDiscountOnly && item.category !== "zero_discount") {
      skippedCount += 1;
      results.push({
        title: item.title,
        buttonText: item.buttonText,
        category: item.category,
        status: "skipped",
        message: item.skipReason || "跳过非零让利活动",
      });
      continue;
    }

    if (attempted >= maxActivities) {
      skippedCount += 1;
      results.push({
        title: item.title,
        buttonText: item.buttonText,
        category: item.category,
        status: "skipped",
        message: `达到单次上限 (${maxActivities})`,
      });
      continue;
    }
    attempted += 1;

    if (dryRun) {
      results.push({
        title: item.title,
        buttonText: item.buttonText,
        category: item.category,
        status: "skipped",
        message: "dryRun=true 预演模式，未点击提交",
      });
      skippedCount += 1;
      continue;
    }

    try {
      const execOut = await runBrowserScript<{
        status: "enrolled" | "already_enrolled" | "skipped" | "needs_manual" | "failed";
        message: string;
      }>(
        profileId,
        pageIndex,
        `
          const targetBtnText = ${JSON.stringify(item.buttonText)};
          const targetHint = ${JSON.stringify(item.title.slice(0, 24))};
          const noDiscountOnly = ${JSON.stringify(noDiscountOnly)};

          // 确保回到活动广场
          if (!page.url().includes('/ffa/merchant/campaign-square')) {
            await page.goto(${JSON.stringify(CAMPAIGN_SQUARE_URL)}, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => null);
            await page.waitForTimeout(2000);
          }

          const ctx = page.context();
          const pagesBefore = ctx.pages().length;

          const clicked = await page.evaluate(({ btnText, hint }) => {
            const btns = Array.from(document.querySelectorAll('button, a')).filter(
              (el) => (el.innerText || '').trim().replace(/\\s+/g, ' ') === btnText
            );
            for (const b of btns) {
              let p = b.parentElement;
              for (let i = 0; i < 5 && p; i += 1) {
                if ((p.innerText || '').replace(/\\s+/g, ' ').includes(hint)) {
                  b.scrollIntoView({ block: 'center' });
                  b.click();
                  return true;
                }
                p = p.parentElement;
              }
            }
            return false;
          }, { btnText: targetBtnText, hint: targetHint });

          if (!clicked) {
            return { status: 'failed', message: '活动广场未定位到对应报名按钮' };
          }

          await page.waitForTimeout(2500);
          const allPages = ctx.pages();
          const targetPage = allPages.length > pagesBefore ? allPages[allPages.length - 1] : page;
          const openedNewTab = targetPage !== page;
          if (openedNewTab) {
            await targetPage.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => null);
            await targetPage.waitForTimeout(2000);
          }

          // 二次防破价安全门禁：若进入报名页后发现强制降价/折扣/让利要求，立刻退出不提交
          const pageAudit = await targetPage.evaluate(() => {
            const txt = (document.body.innerText || '').slice(0, 4000);
            const hasForcedDiscount = /需让利|必须降价|最低折扣|商家出资比例|全资承担|低于近30天/.test(txt);
            const alreadyDone = /已开通自动报名|已报名成功|无需重复报名/.test(txt);
            return { hasForcedDiscount, alreadyDone, url: location.href };
          });

          if (pageAudit.alreadyDone) {
            if (openedNewTab) await targetPage.close().catch(() => {});
            return { status: 'already_enrolled', message: '该活动已开通或已完成报名' };
          }
          if (noDiscountOnly && pageAudit.hasForcedDiscount) {
            if (openedNewTab) await targetPage.close().catch(() => {});
            return { status: 'skipped', message: '报名页检测到强制让利/降价条款，已按不破价底线中止' };
          }

          // 勾选协议（如有）
          const agreeCheckboxes = targetPage.locator('input[type="checkbox"]');
          const cbCount = await agreeCheckboxes.count().catch(() => 0);
          for (let i = 0; i < Math.min(cbCount, 5); i += 1) {
            const cb = agreeCheckboxes.nth(i);
            const checked = await cb.isChecked().catch(() => true);
            const labelTxt = await cb.evaluate((el) => (el.closest('label, div')?.innerText || '').slice(0, 60)).catch(() => '');
            if (!checked && /协议|同意|全选|原价|标价/.test(labelTxt)) {
              await cb.click({ force: true }).catch(() => {});
            }
          }
          await targetPage.waitForTimeout(600);

          // 查找确认报名 / 一键报名 / 开通自动报名按钮
          const confirmBtn = targetPage
            .locator('button')
            .filter({ hasText: /^(立即开通|确认开通|确认报名|一键报名|提交报名|确定报名|全店报名|立即参与)$/ })
            .first();
          const hasConfirm = await confirmBtn.isVisible({ timeout: 4000 }).catch(() => false);
          if (!hasConfirm) {
            if (openedNewTab) await targetPage.close().catch(() => {});
            return {
              status: 'needs_manual',
              message: '进入报名页后需人工核对商品或规则，未找到标准一键提交按钮（' + pageAudit.url.slice(0, 70) + '）',
            };
          }

          await confirmBtn.click({ force: true });
          await targetPage.waitForTimeout(2500);

          const toastMsg = await targetPage.evaluate(() => {
            const msgs = Array.from(document.querySelectorAll('[class*="message"], [class*="toast"], [role="alert"]'))
              .map((el) => (el.textContent || '').trim())
              .filter((t) => t && t.length <= 80);
            return Array.from(new Set(msgs)).slice(-2).join(' | ');
          });

          if (openedNewTab) await targetPage.close().catch(() => {});
          return {
            status: 'enrolled',
            message: toastMsg || '已点击确认报名并提交',
          };
        `,
        60_000,
      );

      const st = execOut?.status || "failed";
      if (st === "enrolled" || st === "already_enrolled") enrolledCount += 1;
      else if (st === "skipped" || st === "needs_manual") skippedCount += 1;
      else failedCount += 1;

      results.push({
        title: item.title,
        buttonText: item.buttonText,
        category: item.category,
        status: st,
        message: execOut?.message || "执行完成",
      });

      appendCampaignLedger(
        {
          shopName: scan.shopName,
          title: item.title,
          buttonText: item.buttonText,
          status: st,
          message: execOut?.message || "",
        },
        profileId,
      );
    } catch (err: any) {
      failedCount += 1;
      results.push({
        title: item.title,
        buttonText: item.buttonText,
        category: item.category,
        status: "failed",
        message: String(err?.message || err || "报名执行异常"),
      });
    }
  }

  return {
    profileId,
    shopName: scan.shopName,
    dryRun,
    noDiscountOnly,
    totalScanned: scan.campaigns.length,
    enrolledCount,
    skippedCount,
    failedCount,
    results,
  };
}
