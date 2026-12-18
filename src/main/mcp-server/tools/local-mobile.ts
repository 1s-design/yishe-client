/**
 * MCP Tools: mobile_devices, mobile_pair, mobile_inspect, mobile_screenshot, mobile_act
 * 通用、读写分离的双平台（Android ADB + iOS WDA）真机连接与操控底层工具集。
 * 零 Electron 强依赖，同时兼容 stdio MCP（local-shell-mcp-stdio.mjs）与客户端内置 SSE MCP。
 */

import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types';
import {
  getAdbStatus,
  listDevices,
  resolveOnlineSerial,
  pairWireless,
  connectWireless,
  disconnectWireless,
  getScreenInfo,
  captureScreenshot,
  dumpUiHierarchy,
  tapPoint,
  tapByText,
  swipeScreen,
  pressKey,
  inputText,
  launchApp,
  stopApp,
  COMMON_APP_PACKAGES,
} from '../../mobile-agent/adb-driver.ts';
import {
  getWdaStatus,
  getWdaScreenInfo,
  captureWdaScreenshot,
  dumpWdaHierarchy,
  wdaTap,
  wdaTapByText,
  wdaSwipe,
  wdaInputText,
  wdaPressButton,
  wdaLaunchApp,
  wdaTerminateApp,
  IOS_APP_BUNDLES,
} from '../../mobile-agent/ios-wda-driver.ts';

export interface MobileToolAnnotationsMeta {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

function toJsonResult(payload: Record<string, any>, isError = false): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    isError,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function resolvePlatform(
  platform: 'auto' | 'android' | 'ios' | undefined,
  wdaEndpoint?: string,
): Promise<'android' | 'ios'> {
  if (platform === 'android' || platform === 'ios') return platform;
  if (wdaEndpoint) return 'ios';

  const wda = await getWdaStatus(wdaEndpoint).catch(() => ({ connected: false }));
  const adb = await getAdbStatus().catch(() => ({ installed: false }));
  const androidDevices = adb.installed ? await listDevices().catch(() => []) : [];
  const hasAndroid = androidDevices.some((d) => d.state === 'device');

  if (wda.connected && !hasAndroid) return 'ios';
  if (hasAndroid) return 'android';
  if (wda.connected) return 'ios';
  return 'android';
}

/**
 * 1. 只读：同时检测本机 Android ADB 与 iOS WDA 真机连接状态
 */
export async function executeMobileDevices(args: {
  includeScreenInfo?: boolean;
  wdaEndpoint?: string;
} = {}): Promise<CallToolResult> {
  try {
    const [adb, iosWda] = await Promise.all([
      getAdbStatus(),
      getWdaStatus(args.wdaEndpoint),
    ]);

    let androidDevices: any[] = [];
    if (adb.installed) {
      const raw = await listDevices().catch(() => []);
      androidDevices = await Promise.all(
        raw.map(async (dev) => {
          if (args.includeScreenInfo && dev.state === 'device') {
            const info = await getScreenInfo(dev.serial).catch(() => null);
            return { ...dev, screenInfo: info };
          }
          return dev;
        }),
      );
    }

    let iosScreenInfo: any = null;
    if (iosWda.connected && args.includeScreenInfo) {
      iosScreenInfo = await getWdaScreenInfo(args.wdaEndpoint).catch(() => null);
    }

    const androidOnline = androidDevices.filter((d) => d.state === 'device').length;
    const iosOnline = iosWda.connected ? 1 : 0;

    return toJsonResult({
      success: true,
      totalOnline: androidOnline + iosOnline,
      android: {
        adb,
        onlineCount: androidOnline,
        devices: androidDevices,
      },
      ios: {
        ...iosWda,
        screenInfo: iosScreenInfo || undefined,
      },
    });
  } catch (err: any) {
    return toJsonResult({ success: false, error: err?.message || String(err) }, true);
  }
}

/**
 * 2. Android 11+ 无线调试配对 / 连接 / 断开
 */
export async function executeMobilePair(args: {
  action?: 'pair' | 'connect' | 'pair_and_connect' | 'disconnect';
  pairAddress?: string;
  pairingCode?: string;
  connectAddress?: string;
}): Promise<CallToolResult> {
  try {
    const action =
      args.action ||
      (args.pairAddress && args.pairingCode && args.connectAddress
        ? 'pair_and_connect'
        : args.pairAddress && args.pairingCode
          ? 'pair'
          : args.connectAddress
            ? 'connect'
            : 'connect');

    const result: Record<string, any> = { success: true, action };

    if (action === 'disconnect') {
      const disc = await disconnectWireless(args.connectAddress || args.pairAddress);
      result.disconnect = disc;
      result.devices = await listDevices();
      return toJsonResult(result);
    }

    if (action === 'pair' || action === 'pair_and_connect') {
      if (!args.pairAddress || !args.pairingCode) {
        return toJsonResult(
          { success: false, error: '配对需要提供 pairAddress (如 192.168.1.20:37123) 与 pairingCode (6位配对码)' },
          true,
        );
      }
      const pairRes = await pairWireless(args.pairAddress, args.pairingCode);
      result.pair = pairRes;
      if (!pairRes.ok) {
        result.success = false;
        return toJsonResult(result, true);
      }
    }

    if (action === 'connect' || action === 'pair_and_connect') {
      const targetAddr = args.connectAddress || args.pairAddress;
      if (!targetAddr) {
        return toJsonResult(
          { success: false, error: '连接需要提供 connectAddress (IP:端口)' },
          true,
        );
      }
      const connRes = await connectWireless(targetAddr);
      result.connect = connRes;
      if (!connRes.ok) {
        result.success = false;
        return toJsonResult(result, true);
      }
    }

    result.devices = await listDevices();
    return toJsonResult(result);
  } catch (err: any) {
    return toJsonResult({ success: false, error: err?.message || String(err) }, true);
  }
}

/**
 * 3. 只读：探测真机当前屏幕状态与 UI 控件树（自动支持 Android 与 iOS）
 */
export async function executeMobileInspect(args: {
  platform?: 'auto' | 'android' | 'ios';
  serial?: string;
  wdaEndpoint?: string;
  clickableOnly?: boolean;
  textContains?: string;
  maxNodes?: number;
  includeScreenInfo?: boolean;
} = {}): Promise<CallToolResult> {
  try {
    const resolvedPlatform = await resolvePlatform(args.platform, args.wdaEndpoint);
    const includeScreenInfo = args.includeScreenInfo ?? true;

    if (resolvedPlatform === 'ios') {
      const [screenInfo, dump] = await Promise.all([
        includeScreenInfo ? getWdaScreenInfo(args.wdaEndpoint).catch(() => null) : Promise.resolve(null),
        dumpWdaHierarchy({
          endpoint: args.wdaEndpoint,
          textContains: args.textContains,
          maxNodes: args.maxNodes,
        }),
      ]);
      return toJsonResult({
        success: true,
        platform: 'ios',
        endpoint: dump.endpoint,
        screenInfo,
        nodeCount: dump.nodeCount,
        texts: dump.texts,
        nodes: dump.nodes.map((n) => ({
          index: n.index,
          type: n.type,
          text: n.label || n.name || n.value || undefined,
          cx: n.cx,
          cy: n.cy,
          bounds: [n.x, n.y, n.x + n.width, n.y + n.height],
        })),
      });
    }

    const serial = await resolveOnlineSerial(args.serial);
    const [screenInfo, dump] = await Promise.all([
      includeScreenInfo ? getScreenInfo(serial).catch(() => null) : Promise.resolve(null),
      dumpUiHierarchy({
        serial,
        clickableOnly: args.clickableOnly,
        textContains: args.textContains,
        maxNodes: args.maxNodes,
      }),
    ]);

    return toJsonResult({
      success: true,
      platform: 'android',
      serial,
      screenInfo,
      nodeCount: dump.nodeCount,
      texts: dump.texts,
      nodes: dump.nodes.map((n) => ({
        index: n.index,
        text: n.text || undefined,
        contentDesc: n.contentDesc || undefined,
        resourceId: n.resourceId || undefined,
        clickable: n.clickable,
        scrollable: n.scrollable,
        cx: n.bounds.cx,
        cy: n.bounds.cy,
        bounds: [n.bounds.left, n.bounds.top, n.bounds.right, n.bounds.bottom],
      })),
    });
  } catch (err: any) {
    return toJsonResult({ success: false, error: err?.message || String(err) }, true);
  }
}

/**
 * 4. 只读：对真机当前屏幕截屏并保存为 PNG（自动支持 Android 与 iOS）
 */
export async function executeMobileScreenshot(args: {
  platform?: 'auto' | 'android' | 'ios';
  serial?: string;
  wdaEndpoint?: string;
  savePath?: string;
  returnImage?: boolean;
} = {}): Promise<CallToolResult> {
  try {
    const resolvedPlatform = await resolvePlatform(args.platform, args.wdaEndpoint);
    const shot =
      resolvedPlatform === 'ios'
        ? await captureWdaScreenshot({ endpoint: args.wdaEndpoint, savePath: args.savePath })
        : await captureScreenshot({ serial: args.serial, savePath: args.savePath });

    const content: CallToolResult['content'] = [
      {
        type: 'text',
        text: JSON.stringify(
          {
            success: true,
            platform: resolvedPlatform,
            device: resolvedPlatform === 'ios' ? (shot as any).endpoint : (shot as any).serial,
            savePath: shot.savePath,
            bytes: shot.bytes,
            format: 'png',
          },
          null,
          2,
        ),
      },
    ];

    if (args.returnImage) {
      content.push({
        type: 'image',
        data: shot.base64,
        mimeType: 'image/png',
      } as any);
    }

    return { content, isError: false };
  } catch (err: any) {
    return toJsonResult({ success: false, error: err?.message || String(err) }, true);
  }
}

const mobileActionSchema = z.object({
  type: z
    .enum([
      'launch_app',
      'stop_app',
      'tap',
      'tap_text',
      'swipe',
      'input_text',
      'press_key',
      'wait',
      'inspect',
      'screenshot',
    ])
    .describe('真机原子动作类型'),
  app: z
    .string()
    .optional()
    .describe(
      `launch_app / stop_app 目标包名/BundleID 或别名（Android: ${Object.keys(COMMON_APP_PACKAGES).join(', ')}；iOS: ${Object.keys(IOS_APP_BUNDLES).join(', ')}）`,
    ),
  x: z.number().optional().describe('tap 点击横坐标'),
  y: z.number().optional().describe('tap 点击纵坐标'),
  text: z.string().optional().describe('tap_text 匹配文案 或 input_text 要输入的文本（iOS WDA 原生支持中文）'),
  exact: z.boolean().optional().describe('tap_text 是否精确匹配，默认 false（包含匹配）'),
  index: z.number().int().min(0).optional().describe('tap_text 多个匹配时选第几个，默认 0'),
  direction: z.enum(['up', 'down', 'left', 'right']).optional().describe('swipe 语义方向滑动'),
  x1: z.number().optional().describe('swipe 起点 x'),
  y1: z.number().optional().describe('swipe 起点 y'),
  x2: z.number().optional().describe('swipe 终点 x'),
  y2: z.number().optional().describe('swipe 终点 y'),
  durationMs: z.number().int().min(80).max(3000).optional().describe('swipe 持续毫秒数，默认 350'),
  key: z.union([z.string(), z.number()]).optional().describe('press_key 按键名（back/home/enter/search/wakeup 等）或 keycode'),
  ms: z.number().int().min(0).max(30_000).optional().describe('wait 等待毫秒数'),
  waitMs: z.number().int().min(0).max(30_000).optional().describe('单步执行完成后的额外等待毫秒数'),
  clickableOnly: z.boolean().optional().describe('inspect 是否仅返回可点击节点（仅 Android）'),
  textContains: z.string().optional().describe('inspect 按文本过滤节点'),
  maxNodes: z.number().int().min(10).max(500).optional().describe('inspect 最大返回节点数'),
  savePath: z.string().optional().describe('screenshot 保存路径'),
});

type MobileAction = z.infer<typeof mobileActionSchema>;

/**
 * 5. 通用多步真机执行引擎（自动支持 Android ADB 与 iOS WDA）
 */
export async function executeMobileAct(args: {
  platform?: 'auto' | 'android' | 'ios';
  serial?: string;
  wdaEndpoint?: string;
  stopOnError?: boolean;
  actions: MobileAction[];
}): Promise<CallToolResult> {
  const stopOnError = args.stopOnError ?? true;
  const stepResults: Array<Record<string, any>> = [];

  try {
    const resolvedPlatform = await resolvePlatform(args.platform, args.wdaEndpoint);
    const serial = resolvedPlatform === 'android' ? await resolveOnlineSerial(args.serial) : undefined;

    for (let i = 0; i < args.actions.length; i += 1) {
      const act = args.actions[i];
      const stepStart = Date.now();
      try {
        let output: any = null;

        if (resolvedPlatform === 'ios') {
          if (act.type === 'launch_app') {
            if (!act.app) throw new Error('launch_app 缺少 app 参数');
            output = await wdaLaunchApp(args.wdaEndpoint, act.app);
          } else if (act.type === 'stop_app') {
            if (!act.app) throw new Error('stop_app 缺少 app 参数');
            output = await wdaTerminateApp(args.wdaEndpoint, act.app);
          } else if (act.type === 'tap') {
            if (act.x === undefined || act.y === undefined) throw new Error('tap 缺少 x 或 y 坐标');
            output = await wdaTap(args.wdaEndpoint, act.x, act.y);
          } else if (act.type === 'tap_text') {
            if (!act.text) throw new Error('tap_text 缺少 text 参数');
            const res = await wdaTapByText(args.wdaEndpoint, act.text, { exact: act.exact, index: act.index });
            output = {
              x: res.x,
              y: res.y,
              matchedCount: res.matchedCount,
              matchedText: res.matched.label || res.matched.name || res.matched.value,
            };
          } else if (act.type === 'swipe') {
            output = await wdaSwipe(args.wdaEndpoint, {
              direction: act.direction,
              x1: act.x1,
              y1: act.y1,
              x2: act.x2,
              y2: act.y2,
              durationMs: act.durationMs,
            });
          } else if (act.type === 'input_text') {
            if (act.text === undefined) throw new Error('input_text 缺少 text 参数');
            output = await wdaInputText(args.wdaEndpoint, act.text);
          } else if (act.type === 'press_key') {
            if (act.key === undefined) throw new Error('press_key 缺少 key 参数');
            output = await wdaPressButton(args.wdaEndpoint, String(act.key));
          } else if (act.type === 'wait') {
            const ms = Number(act.ms ?? act.waitMs ?? 1000);
            await sleep(ms);
            output = { waitedMs: ms };
          } else if (act.type === 'inspect') {
            const dump = await dumpWdaHierarchy({
              endpoint: args.wdaEndpoint,
              textContains: act.textContains,
              maxNodes: act.maxNodes ?? 80,
            });
            output = { nodeCount: dump.nodeCount, texts: dump.texts.slice(0, 80) };
          } else if (act.type === 'screenshot') {
            const shot = await captureWdaScreenshot({ endpoint: args.wdaEndpoint, savePath: act.savePath });
            output = { savePath: shot.savePath, bytes: shot.bytes };
          }
        } else {
          if (act.type === 'launch_app') {
            if (!act.app) throw new Error('launch_app 缺少 app 参数');
            output = await launchApp(serial!, act.app);
          } else if (act.type === 'stop_app') {
            if (!act.app) throw new Error('stop_app 缺少 app 参数');
            output = await stopApp(serial!, act.app);
          } else if (act.type === 'tap') {
            if (act.x === undefined || act.y === undefined) throw new Error('tap 缺少 x 或 y 坐标');
            output = await tapPoint(serial!, act.x, act.y);
          } else if (act.type === 'tap_text') {
            if (!act.text) throw new Error('tap_text 缺少 text 参数');
            const res = await tapByText(serial!, act.text, { exact: act.exact, index: act.index });
            output = {
              x: res.x,
              y: res.y,
              matchedCount: res.matchedCount,
              matchedText: res.matched.text || res.matched.contentDesc,
            };
          } else if (act.type === 'swipe') {
            output = await swipeScreen(serial!, {
              direction: act.direction,
              x1: act.x1,
              y1: act.y1,
              x2: act.x2,
              y2: act.y2,
              durationMs: act.durationMs,
            });
          } else if (act.type === 'input_text') {
            if (act.text === undefined) throw new Error('input_text 缺少 text 参数');
            output = await inputText(serial!, act.text);
          } else if (act.type === 'press_key') {
            if (act.key === undefined) throw new Error('press_key 缺少 key 参数');
            output = await pressKey(serial!, act.key);
          } else if (act.type === 'wait') {
            const ms = Number(act.ms ?? act.waitMs ?? 1000);
            await sleep(ms);
            output = { waitedMs: ms };
          } else if (act.type === 'inspect') {
            const dump = await dumpUiHierarchy({
              serial: serial!,
              clickableOnly: act.clickableOnly,
              textContains: act.textContains,
              maxNodes: act.maxNodes ?? 80,
            });
            output = { nodeCount: dump.nodeCount, texts: dump.texts.slice(0, 80) };
          } else if (act.type === 'screenshot') {
            const shot = await captureScreenshot({ serial: serial!, savePath: act.savePath });
            output = { savePath: shot.savePath, bytes: shot.bytes };
          }
        }

        if (act.type !== 'wait' && act.waitMs) {
          await sleep(act.waitMs);
        }

        stepResults.push({
          step: i,
          type: act.type,
          ok: true,
          durationMs: Date.now() - stepStart,
          output,
        });
      } catch (stepErr: any) {
        stepResults.push({
          step: i,
          type: act.type,
          ok: false,
          durationMs: Date.now() - stepStart,
          error: stepErr?.message || String(stepErr),
        });
        if (stopOnError) {
          return toJsonResult(
            {
              success: false,
              platform: resolvedPlatform,
              device: resolvedPlatform === 'ios' ? (args.wdaEndpoint || '127.0.0.1:8100') : serial,
              stoppedAtStep: i,
              steps: stepResults,
            },
            true,
          );
        }
      }
    }

    return toJsonResult({
      success: true,
      platform: resolvedPlatform,
      device: resolvedPlatform === 'ios' ? (args.wdaEndpoint || '127.0.0.1:8100') : serial,
      totalSteps: stepResults.length,
      steps: stepResults,
    });
  } catch (err: any) {
    return toJsonResult({ success: false, error: err?.message || String(err), steps: stepResults }, true);
  }
}

export const localMobileToolDefinitions = {
  mobileDevices: {
    name: 'mobile_devices',
    description:
      '【只读】同时检测本机 Android（ADB USB/Wi-Fi）与 iOS（WDA 127.0.0.1:8100 或指定局域网端口）真机连接状态，可选附带分辨率与当前前台 App。',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    } satisfies MobileToolAnnotationsMeta,
    zodShape: {
      includeScreenInfo: z.boolean().optional().describe('是否附带在线设备的分辨率与当前前台 App，默认 false'),
      wdaEndpoint: z.string().optional().describe('iOS WDA 地址，默认 127.0.0.1:8100（也可传局域网 <iPhone_IP>:8100）'),
    },
  },
  mobilePair: {
    name: 'mobile_pair',
    description:
      'Android 11+ 无线调试免数据线配对与连接工具：支持 pair / connect / pair_and_connect / disconnect。',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    } satisfies MobileToolAnnotationsMeta,
    zodShape: {
      action: z
        .enum(['pair', 'connect', 'pair_and_connect', 'disconnect'])
        .optional()
        .describe('操作类型；未传时根据传入参数自动推断'),
      pairAddress: z.string().optional().describe('「使用配对码配对设备」弹窗显示的 IP:端口'),
      pairingCode: z.string().optional().describe('6 位无线调试配对码'),
      connectAddress: z.string().optional().describe('「无线调试」主界面显示的连接 IP:端口'),
    },
  },
  mobileInspect: {
    name: 'mobile_inspect',
    description:
      '【只读】读取 Android 或 iOS 真机当前屏幕的分辨率、前台 App 与 UI 控件树（返回文本列表与中心坐标 cx/cy）。',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    } satisfies MobileToolAnnotationsMeta,
    zodShape: {
      platform: z.enum(['auto', 'android', 'ios']).optional().describe('目标平台，默认 auto 自动选择在线设备'),
      serial: z.string().optional().describe('Android 设备 serial'),
      wdaEndpoint: z.string().optional().describe('iOS WDA 地址，默认 127.0.0.1:8100'),
      clickableOnly: z.boolean().optional().describe('是否仅返回可点击控件（Android），默认 false'),
      textContains: z.string().optional().describe('按文本关键词过滤'),
      maxNodes: z.number().int().min(10).max(500).optional().describe('最大返回控件数量，默认 150'),
      includeScreenInfo: z.boolean().optional().describe('是否同时返回分辨率与前台 App，默认 true'),
    },
  },
  mobileScreenshot: {
    name: 'mobile_screenshot',
    description:
      '【只读】对 Android 或 iOS 真机当前屏幕截屏并保存为 PNG（默认 /tmp/yishe_mobile_screenshots），可选附带图片块。',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    } satisfies MobileToolAnnotationsMeta,
    zodShape: {
      platform: z.enum(['auto', 'android', 'ios']).optional().describe('目标平台，默认 auto'),
      serial: z.string().optional().describe('Android 设备 serial'),
      wdaEndpoint: z.string().optional().describe('iOS WDA 地址，默认 127.0.0.1:8100'),
      savePath: z.string().optional().describe('可选自定义 PNG 保存路径'),
      returnImage: z.boolean().optional().describe('是否在结果中附带图片块，默认 false'),
    },
  },
  mobileAct: {
    name: 'mobile_act',
    description:
      '通用多步真机执行器（同时支持 Android ADB 与 iOS WDA）：在一次调用中顺序执行 launch_app / stop_app / tap / tap_text / swipe / input_text / press_key / wait / inspect / screenshot 等原子动作。',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    } satisfies MobileToolAnnotationsMeta,
    zodShape: {
      platform: z.enum(['auto', 'android', 'ios']).optional().describe('目标平台，默认 auto'),
      serial: z.string().optional().describe('Android 设备 serial'),
      wdaEndpoint: z.string().optional().describe('iOS WDA 地址，默认 127.0.0.1:8100'),
      stopOnError: z.boolean().optional().describe('某步失败时是否立即中止，默认 true'),
      actions: z.array(mobileActionSchema).min(1).describe('按顺序执行的真机动作数组'),
    },
  },
};
