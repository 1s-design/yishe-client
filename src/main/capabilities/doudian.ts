/**
 * 抖店商机关联能力注册（CapabilityRegistry: doudian.*）
 *
 * 所有计算、浏览器交互、持久化批跑与按需 AI 调用均在客户端本地完成，服务端仅做通信透传。
 */

import { z } from "zod";
import { CapabilityRegistry } from "./registry";
import {
  executeDoudianAssociateItems,
  fetchDoudianAuditRecords,
  fetchDoudianStoreProducts,
  generateDoudianAssociatePlan,
} from "../doudian/opportunity-associate";
import {
  getDoudianAutoRunnerStatus,
  resumeDoudianAutoRunnerOnStartup,
  startDoudianAutoRunner,
  stopDoudianAutoRunner,
  syncDoudianAuditObservation,
} from "../doudian/auto-runner";
import {
  discoverSafeCluePool,
  executeDoudianClueBatchAssociate,
} from "../doudian/clue-batch-associate";
import {
  readDoudianClueBlacklist,
  readDoudianLedger,
  removeDoudianClueBlacklist,
} from "../doudian/title-rules";
import {
  enrollDoudianCampaigns,
  scanDoudianCampaignSquare,
} from "../doudian/campaign-enroll";

export function registerDoudianCapabilities(): void {
  CapabilityRegistry.register({
    namespace: "doudian",
    name: "listProducts",
    description: "拉取抖店本店在售商品列表（含热搜词 suggest_seo_title_words 与本地关联台账标记）",
    argsSchema: z.object({
      profileId: z.string().optional(),
      keyword: z.string().optional(),
      page: z.number().int().min(1).optional(),
      pageSize: z.number().int().min(1).max(50).optional(),
    }),
    riskLevel: "read",
    handler: async (args) => {
      try {
        const data = await fetchDoudianStoreProducts({
          profileId: args.profileId,
          keyword: args.keyword,
          page: args.page,
          pageSize: args.pageSize,
        });
        return { success: true, data };
      } catch (err: any) {
        return { success: false, error: err?.message || "拉取本店商品失败" };
      }
    },
  });

  CapabilityRegistry.register({
    namespace: "doudian",
    name: "planAssociate",
    description:
      "以品找商机：确定性规则优先 + 关键时刻 AI 介入 → 浏览器直调（带缓存）搜商机与分词 → 优选并生成 ≤60 权重合规标题预览方案",
    argsSchema: z.object({
      profileId: z.string().optional(),
      products: z.array(z.any()).min(1).max(10),
      maxCluesPerProduct: z.number().int().min(0).max(50).optional(),
      includeBrand: z.boolean().optional(),
      cluesPerKeyword: z.number().int().min(5).max(20).optional(),
      aiMode: z.enum(["smart", "off", "always"]).optional(),
    }),
    riskLevel: "read",
    handler: async (args) => {
      try {
        const data = await generateDoudianAssociatePlan({
          profileId: args.profileId,
          products: args.products,
          maxCluesPerProduct: args.maxCluesPerProduct,
          includeBrand: args.includeBrand,
          cluesPerKeyword: args.cluesPerKeyword,
          aiMode: args.aiMode,
        });
        return { success: true, data };
      } catch (err: any) {
        return { success: false, error: err?.message || "生成商机关联方案失败" };
      }
    },
  });

  CapabilityRegistry.register({
    namespace: "doudian",
    name: "executeAssociate",
    description: "在抖店浏览器抽屉中执行商机关联（默认 dryRun=true 仅模拟校验，传 false 才点保存并提交）",
    argsSchema: z.object({
      profileId: z.string().optional(),
      items: z
        .array(
          z.object({
            productId: z.string().min(1),
            productTitle: z.string().optional(),
            clueId: z.number(),
            clueName: z.string().min(1),
            newTitle: z.string().min(1),
            requiredWords: z.array(z.string()).optional(),
            decisionSource: z.enum(["rule", "ai"]).optional(),
          }),
        )
        .min(1),
      dryRun: z.boolean().optional(),
    }),
    riskLevel: "write",
    handler: async (args) => {
      try {
        const data = await executeDoudianAssociateItems({
          profileId: args.profileId,
          items: args.items,
          dryRun: args.dryRun,
        });
        return { success: true, data };
      } catch (err: any) {
        return { success: false, error: err?.message || "执行商机关联失败" };
      }
    },
  });

  CapabilityRegistry.register({
    namespace: "doudian",
    name: "ledger",
    description: "查询客户端本地抖店商机关联防重台账记录与驳回黑名单",
    argsSchema: z.object({
      profileId: z.string().optional(),
      limit: z.number().int().min(1).max(200).optional(),
    }),
    riskLevel: "read",
    handler: async (args) => {
      const limit = Number(args.limit) || 50;
      const items = readDoudianLedger(args.profileId).slice(0, limit);
      const blacklist = readDoudianClueBlacklist(args.profileId);
      return {
        success: true,
        data: { items, total: items.length, blacklistCount: blacklist.length, blacklist: blacklist.slice(0, 30) },
      };
    },
  });

  CapabilityRegistry.register({
    namespace: "doudian",
    name: "records",
    description: "查询抖店商机报名/审核进度列表（Records?activeTab=sign_up），返回表格记录与接口原始审核状态/驳回原因",
    argsSchema: z.object({
      profileId: z.string().optional(),
      limit: z.number().int().min(1).max(200).optional(),
      maxPages: z.number().int().min(1).max(60).optional(),
    }),
    riskLevel: "read",
    handler: async (args) => {
      try {
        const data = await fetchDoudianAuditRecords({
          profileId: args.profileId,
          limit: args.limit,
          maxPages: args.maxPages,
        });
        // 工具输出保持精简：只回结构化行与状态码分布，不回整包接口原文
        return {
          success: true,
          data: {
            dataMode: data.dataMode,
            apiTotal: data.apiTotal,
            apiPages: data.apiPages,
            apiError: data.apiError,
            headers: data.headers,
            total: data.rows.length,
            rows: data.rows.slice(0, 120),
            domRows: data.domRows.slice(0, 10),
          },
        };
      } catch (err: any) {
        return { success: false, error: err?.message || "查询抖店审核进度失败" };
      }
    },
  });

  CapabilityRegistry.register({
    namespace: "doudian",
    name: "blacklist",
    description: "查看/移除抖店商机驳回黑名单（误拉黑的好商机可释放，避免池子越跑越小）",
    argsSchema: z.object({
      profileId: z.string().optional(),
      action: z.enum(["list", "remove"]).optional(),
      names: z.array(z.string().min(1)).max(50).optional(),
    }),
    riskLevel: "write",
    handler: async (args) => {
      const action = args.action || "list";
      if (action === "remove") {
        const removed = removeDoudianClueBlacklist(args.names || [], args.profileId);
        const remaining = readDoudianClueBlacklist(args.profileId);
        return {
          success: true,
          data: { removed, total: remaining.length, items: remaining },
        };
      }
      const blacklist = readDoudianClueBlacklist(args.profileId);
      return { success: true, data: { removed: 0, total: blacklist.length, items: blacklist } };
    },
  });

  CapabilityRegistry.register({
    namespace: "doudian",
    name: "runnerStart",
    description:
      "启动/断点续跑抖店海量商品商机自动关联引擎（支持 clue-batch 商机弹窗多选高效模式与 product-scan 逐品模式，规则优先、AI仅关键时刻介入、带限速/熔断/周期审核巡检）",
    argsSchema: z.object({
      mode: z.enum(["clue-batch", "product-scan"]).optional(),
      profileId: z.string().optional(),
      keyword: z.string().optional(),
      startPage: z.number().int().min(1).optional(),
      pageSize: z.number().int().min(5).max(50).optional(),
      batchSize: z.number().int().min(1).max(10).optional(),
      categoryKeywords: z.array(z.string().min(2)).max(10).optional(),
      autoFromStore: z.boolean().optional(),
      maxCluesPerCategory: z.number().int().min(1).max(50).optional(),
      maxItemsPerClue: z.number().int().min(0).max(500).optional(),
      clueQueue: z
        .array(
          z.object({
            clueName: z.string().min(1),
            clueId: z.number().optional(),
            productSearchKeyword: z.string().optional(),
            requiredWords: z.array(z.string()).optional(),
            maxPages: z.number().int().min(1).max(200).optional(),
          }),
        )
        .optional(),
      aiMode: z.enum(["smart", "off", "always"]).optional(),
      dryRun: z.boolean().optional(),
      includeBrand: z.boolean().optional(),
      maxItemsPerRun: z.number().int().min(0).max(5000).optional(),
      delayMs: z.number().int().min(1000).max(60000).optional(),
      auditEveryN: z.number().int().min(0).max(200).optional(),
      maxConsecutiveFailures: z.number().int().min(1).max(20).optional(),
      skipAlreadyAssociated: z.boolean().optional(),
      resetCursor: z.boolean().optional(),
      relaxed: z.boolean().optional(),
      maxCluesPerProduct: z.number().int().min(0).max(50).optional(),
      maxRediscoverPerRun: z.number().int().min(0).max(100).optional(),
      idleWaitMs: z.number().int().min(30000).max(3600000).optional(),
    }),
    riskLevel: "write",
    handler: async (args) => {
      try {
        const data = startDoudianAutoRunner(args);
        return { success: true, data };
      } catch (err: any) {
        return { success: false, error: err?.message || "启动自动关联引擎失败" };
      }
    },
  });

  CapabilityRegistry.register({
    namespace: "doudian",
    name: "runnerStop",
    description: "安全停止抖店商机自动关联引擎（可指定 profileId 仅停单个环境，不传则停全部）",
    argsSchema: z.object({
      profileId: z.string().optional(),
    }),
    riskLevel: "write",
    handler: async (args) => {
      const data = stopDoudianAutoRunner(args?.profileId);
      return { success: true, data };
    },
  });

  CapabilityRegistry.register({
    namespace: "doudian",
    name: "runnerStatus",
    description: "查看抖店商机自动关联引擎实时状态、断点页码、AI节省率、提交统计、审核通过率与最近日志（支持按 profileId 分别查询）",
    argsSchema: z.object({
      profileId: z.string().optional(),
      logLimit: z.number().int().min(0).max(80).optional(),
    }),
    riskLevel: "read",
    handler: async (args) => {
      const { logLimit, profileId } = args || {};
      const data = getDoudianAutoRunnerStatus(logLimit, profileId);
      return { success: true, data };
    },
  });

  CapabilityRegistry.register({
    namespace: "doudian",
    name: "runnerAuditSync",
    description: "立即巡检抖店审核进度页（Records?activeTab=sign_up），更新过审率并自动拉黑被驳回商机",
    argsSchema: z.object({
      profileId: z.string().optional(),
      limit: z.number().int().min(5).max(50).optional(),
    }),
    riskLevel: "read",
    handler: async (args) => {
      try {
        const data = await syncDoudianAuditObservation(args.profileId, args.limit || 30);
        return { success: true, data };
      } catch (err: any) {
        return { success: false, error: err?.message || "审核进度巡检失败" };
      }
    },
  });

  CapabilityRegistry.register({
    namespace: "doudian",
    name: "clueBatchAssociate",
    description:
      "高效批量模式：打开指定商机的关联商品弹窗 → 按商品名称关键词（或留空）搜索 → 一次性多选最多 10 件未关联商品 → 规则优先/按需合并 1 次 AI 改标题 → 一次保存并提交",
    argsSchema: z.object({
      profileId: z.string().optional(),
      clueId: z.number().optional(),
      clueName: z.string().min(1),
      requiredWords: z.array(z.string()).optional(),
      productSearchKeyword: z.string().optional(),
      batchSize: z.number().int().min(1).max(10).optional(),
      drawerPage: z.number().int().min(1).optional(),
      aiMode: z.enum(["smart", "off", "always"]).optional(),
      dryRun: z.boolean().optional(),
      skipAlreadyAssociated: z.boolean().optional(),
    }),
    riskLevel: "write",
    handler: async (args) => {
      try {
        const data = await executeDoudianClueBatchAssociate(args);
        return { success: true, data };
      } catch (err: any) {
        return { success: false, error: err?.message || "商机批量关联失败" };
      }
    },
  });

  CapabilityRegistry.register({
    namespace: "doudian",
    name: "discoverClues",
    description:
      "按 POD 卖点/主题词（或 autoFromStore=true 自动从本店商品提炼高频卖点词）动态搜索并严选高过审率主题商机池",
    argsSchema: z.object({
      profileId: z.string().optional(),
      categoryKeywords: z.array(z.string().min(2)).max(10).optional(),
      autoFromStore: z.boolean().optional(),
      maxCluesPerCategory: z.number().int().min(1).max(50).optional(),
      includeBrand: z.boolean().optional(),
      aiMode: z.enum(["smart", "off", "always"]).optional(),
      includeAllProfits: z.boolean().optional(),
    }),
    riskLevel: "read",
    handler: async (args) => {
      try {
        const data = await discoverSafeCluePool(args);
        return { success: true, data };
      } catch (err: any) {
        return { success: false, error: err?.message || "发现商机池失败" };
      }
    },
  });
  CapabilityRegistry.register({
    namespace: "doudian",
    name: "campaignScan",
    description: "扫描抖店「活动广场」所有可报活动，按不降价/不破价防线自动分类并输出待办预警",
    argsSchema: z.object({
      profileId: z.string().optional(),
    }),
    riskLevel: "read",
    handler: async (args) => {
      try {
        const data = await scanDoudianCampaignSquare({ profileId: args?.profileId });
        return { success: true, data };
      } catch (err: any) {
        return { success: false, error: err?.message || "扫描活动广场失败" };
      }
    },
  });

  CapabilityRegistry.register({
    namespace: "doudian",
    name: "campaignEnroll",
    description: "抖店「活动广场」零让利活动自动批量报名（默认 noDiscountOnly=true 严防降价破价，支持 dryRun 预演）",
    argsSchema: z.object({
      profileId: z.string().optional(),
      noDiscountOnly: z.boolean().optional(),
      dryRun: z.boolean().optional(),
      maxActivities: z.number().int().min(1).max(20).optional(),
    }),
    riskLevel: "write",
    handler: async (args) => {
      try {
        const data = await enrollDoudianCampaigns({
          profileId: args?.profileId,
          noDiscountOnly: args?.noDiscountOnly,
          dryRun: args?.dryRun,
          maxActivities: args?.maxActivities,
        });
        return { success: true, data };
      } catch (err: any) {
        return { success: false, error: err?.message || "执行活动自动报名失败" };
      }
    },
  });

  // 客户端启动后延时检查是否需要断点续跑（只在上次是「应跑」状态时触发）
  try {
    resumeDoudianAutoRunnerOnStartup(20_000);
  } catch {
    // 忽略：续跑检查失败不影响能力注册
  }
}
