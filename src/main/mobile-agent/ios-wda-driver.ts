/**
 * iOS WebDriverAgent (WDA) HTTP 底层驱动（零 Electron 强依赖）
 * 通过 WDA 标准 HTTP 接口（USB 端口转发 127.0.0.1:8100 或同局域网 Wi-Fi <iPhone_IP>:8100）
 * 控制已安装 WDA 的 iPhone 真机：状态探测、截屏、控件树解析、点击/按文本点击、滑动、中文输入、启动 App。
 */

import fs from 'fs';
import http from 'http';
import path from 'path';
import { resolveWorkspaceTmpDir } from '../workspacePaths';

const DEFAULT_WDA_HOST = '127.0.0.1';
const DEFAULT_WDA_PORT = 8100;
const DEFAULT_TIMEOUT_MS = 15_000;

export interface WdaEndpoint {
  host: string;
  port: number;
  baseLabel: string;
}

export interface WdaUiNode {
  index: number;
  type: string;
  name: string;
  label: string;
  value: string;
  enabled: boolean;
  visible: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  cx: number;
  cy: number;
}

export const IOS_APP_BUNDLES: Record<string, string> = {
  douyin: 'com.ss.iphone.ugc.Aweme',
  douyin_mall: 'com.ss.iphone.ugc.AwemeMall',
  xiaohongshu: 'com.xingin.discover',
  xhs: 'com.xingin.discover',
  taobao: 'com.taobao.taobao4iphone',
  pdd: 'com.xunmeng.pinduoduo',
  pinduoduo: 'com.xunmeng.pinduoduo',
  jd: 'com.360buy.jdmobile',
  wechat: 'com.tencent.xin',
  settings: 'com.apple.Preferences',
  safari: 'com.apple.mobilesafari',
};

export function parseWdaEndpoint(endpoint?: string): WdaEndpoint {
  const raw = (endpoint || process.env.WDA_ENDPOINT || `${DEFAULT_WDA_HOST}:${DEFAULT_WDA_PORT}`)
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  const [hostPart, portPart] = raw.split(':');
  const host = hostPart || DEFAULT_WDA_HOST;
  const port = Number(portPart) || DEFAULT_WDA_PORT;
  return { host, port, baseLabel: `${host}:${port}` };
}

function wdaRequest(
  ep: WdaEndpoint,
  method: 'GET' | 'POST' | 'DELETE',
  reqPath: string,
  body?: Record<string, any>,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<{ status: number; data: any }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const headers: Record<string, string | number> = {
      Accept: 'application/json',
    };
    if (payload !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = http.request(
      {
        hostname: ep.host,
        port: ep.port,
        path: reqPath,
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        let chunks = '';
        res.on('data', (c) => {
          chunks += c;
        });
        res.on('end', () => {
          let parsed: any = chunks;
          try {
            parsed = JSON.parse(chunks);
          } catch {
            // keep raw string
          }
          const status = res.statusCode || 0;
          if (status >= 200 && status < 300) {
            resolve({ status, data: parsed });
          } else {
            const msg =
              parsed?.value?.message ||
              parsed?.message ||
              (typeof parsed === 'string' ? parsed.slice(0, 300) : JSON.stringify(parsed));
            reject(new Error(`WDA ${method} ${reqPath} 失败 (HTTP ${status}): ${msg}`));
          }
        });
      },
    );

    req.on('error', (err) => reject(new Error(`无法连接 WDA (${ep.baseLabel}): ${err.message}`)));
    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`WDA 请求超时 (${timeoutMs}ms): ${method} ${reqPath}`));
    });

    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

export async function getWdaStatus(endpoint?: string): Promise<{
  connected: boolean;
  endpoint: string;
  sessionId?: string;
  os?: Record<string, any>;
  ios?: Record<string, any>;
  error?: string;
}> {
  const ep = parseWdaEndpoint(endpoint);
  try {
    const { data } = await wdaRequest(ep, 'GET', '/status', undefined, 3000);
    return {
      connected: true,
      endpoint: ep.baseLabel,
      sessionId: data?.sessionId || data?.value?.sessionId || undefined,
      os: data?.value?.os,
      ios: data?.value?.ios,
    };
  } catch (err: any) {
    return {
      connected: false,
      endpoint: ep.baseLabel,
      error: err?.message || String(err),
    };
  }
}

const configuredSessions = new Set<string>();

export async function ensureWdaSession(endpoint?: string): Promise<{
  ep: WdaEndpoint;
  sessionId: string;
}> {
  const ep = parseWdaEndpoint(endpoint);
  const status = await getWdaStatus(ep.baseLabel);
  if (!status.connected) {
    throw new Error(
      `未检测到运行中的 iOS WDA 服务 (${ep.baseLabel})。请先在 Mac 终端或 Xcode 启动 WebDriverAgent 并确认端口已转发/可达。`,
    );
  }
  let sessionId = status.sessionId;
  if (!sessionId) {
    const { data } = await wdaRequest(ep, 'POST', '/session', { capabilities: {} }, 15_000);
    sessionId = data?.sessionId || data?.value?.sessionId;
    if (!sessionId) {
      throw new Error('WDA 创建 session 失败，未返回 sessionId');
    }
  }
  if (!configuredSessions.has(sessionId)) {
    configuredSessions.add(sessionId);
    // 关闭 XCTest 等待页面静止并限制 UI 树快照深度/超时，防止抖音等 60fps 视频 App 触发 50s 快照卡死
    await wdaRequest(
      ep,
      'POST',
      `/session/${sessionId}/appium/settings`,
      {
        settings: {
          waitForIdleTimeout: 0,
          animationCoolOffTimeout: 0,
          snapshotMaxDepth: 30,
          customSnapshotTimeout: 8,
          shouldUseCompactResponses: true,
        },
      },
      5000,
    ).catch(() => undefined);
  }
  return { ep, sessionId };
}

export async function getWdaScreenInfo(endpoint?: string): Promise<{
  endpoint: string;
  sessionId: string;
  width: number;
  height: number;
  activeApp?: { bundleId?: string; name?: string; pid?: number };
}> {
  const { ep, sessionId } = await ensureWdaSession(endpoint);
  const [sizeRes, appRes] = await Promise.all([
    wdaRequest(ep, 'GET', `/session/${sessionId}/window/size`, undefined, 6000).catch(() => null),
    wdaRequest(ep, 'GET', '/wda/activeAppInfo', undefined, 6000).catch(() => null),
  ]);

  return {
    endpoint: ep.baseLabel,
    sessionId,
    width: Number(sizeRes?.data?.value?.width) || 390,
    height: Number(sizeRes?.data?.value?.height) || 844,
    activeApp: appRes?.data?.value
      ? {
          bundleId: appRes.data.value.bundleId,
          name: appRes.data.value.name,
          pid: appRes.data.value.pid,
        }
      : undefined,
  };
}

export async function captureWdaScreenshot(opts?: {
  endpoint?: string;
  savePath?: string;
}): Promise<{
  endpoint: string;
  savePath: string;
  bytes: number;
  base64: string;
}> {
  const ep = parseWdaEndpoint(opts?.endpoint);
  const { data } = await wdaRequest(ep, 'GET', '/screenshot', undefined, 15_000);
  const base64 = String(data?.value || '');
  if (!base64 || base64.length < 100) {
    throw new Error('iOS WDA 截屏返回数据为空');
  }
  const buf = Buffer.from(base64, 'base64');
  const defaultDir = resolveWorkspaceTmpDir('mobile-screenshots', 'yishe_mobile_screenshots');
  fs.mkdirSync(defaultDir, { recursive: true });
  const safeEp = ep.baseLabel.replace(/[^a-zA-Z0-9_-]/g, '_');
  const targetPath = opts?.savePath
    ? path.resolve(opts.savePath)
    : path.join(defaultDir, `ios_${safeEp}_${Date.now()}.png`);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, buf);

  return {
    endpoint: ep.baseLabel,
    savePath: targetPath,
    bytes: buf.length,
    base64,
  };
}

function decodeXml(raw: string): string {
  return raw
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

export function parseWdaSourceXml(
  xml: string,
  opts?: { textContains?: string; maxNodes?: number; visibleOnly?: boolean },
): WdaUiNode[] {
  const nodes: WdaUiNode[] = [];
  const tagRegex = /<(XCUIElementType[A-Za-z0-9_]+)\s+([^>]+?)\/?>/g;
  const attrRegex = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
  const needle = opts?.textContains ? opts.textContains.toLowerCase() : '';
  const visibleOnly = opts?.visibleOnly ?? true;
  const maxNodes = Math.min(500, Math.max(10, opts?.maxNodes ?? 150));

  let m: RegExpExecArray | null;
  let idx = 0;
  while ((m = tagRegex.exec(xml)) !== null) {
    const type = m[1];
    const attrText = m[2];
    const attrs: Record<string, string> = {};
    let am: RegExpExecArray | null;
    attrRegex.lastIndex = 0;
    while ((am = attrRegex.exec(attrText)) !== null) {
      attrs[am[1]] = decodeXml(am[2]);
    }

    const visible = attrs.visible === 'true';
    if (visibleOnly && !visible) continue;

    const x = Number(attrs.x || 0);
    const y = Number(attrs.y || 0);
    const width = Number(attrs.width || 0);
    const height = Number(attrs.height || 0);
    if (width <= 0 || height <= 0) continue;

    const name = (attrs.name || '').trim();
    const label = (attrs.label || '').trim();
    const value = (attrs.value || '').trim();
    if (!name && !label && !value) continue;

    if (needle) {
      const hay = `${name} ${label} ${value} ${type}`.toLowerCase();
      if (!hay.includes(needle)) continue;
    }

    nodes.push({
      index: idx++,
      type,
      name,
      label,
      value,
      enabled: attrs.enabled !== 'false',
      visible,
      x,
      y,
      width,
      height,
      cx: Math.round(x + width / 2),
      cy: Math.round(y + height / 2),
    });
    if (nodes.length >= maxNodes) break;
  }

  return nodes;
}

export async function dumpWdaHierarchy(opts?: {
  endpoint?: string;
  textContains?: string;
  maxNodes?: number;
}): Promise<{
  endpoint: string;
  nodeCount: number;
  nodes: WdaUiNode[];
  texts: string[];
}> {
  const { ep } = await ensureWdaSession(opts?.endpoint);
  const { data } = await wdaRequest(ep, 'GET', '/source?format=xml', undefined, 25_000);
  const xml = String(data?.value || '');
  if (!xml.includes('XCUIElementType')) {
    throw new Error('WDA /source 返回页面树异常');
  }
  const nodes = parseWdaSourceXml(xml, {
    textContains: opts?.textContains,
    maxNodes: opts?.maxNodes,
    visibleOnly: true,
  });
  const texts = Array.from(
    new Set(
      nodes
        .map((n) => n.label || n.name || n.value)
        .filter(Boolean),
    ),
  ).slice(0, 120);

  return { endpoint: ep.baseLabel, nodeCount: nodes.length, nodes, texts };
}

export async function wdaTap(endpoint: string | undefined, x: number, y: number): Promise<{ x: number; y: number }> {
  const { ep, sessionId } = await ensureWdaSession(endpoint);
  const rx = Math.round(x);
  const ry = Math.round(y);
  await wdaRequest(
    ep,
    'POST',
    `/session/${sessionId}/actions`,
    {
      actions: [
        {
          type: 'pointer',
          id: 'finger1',
          parameters: { pointerType: 'touch' },
          actions: [
            { type: 'pointerMove', duration: 0, x: rx, y: ry },
            { type: 'pointerDown', button: 0 },
            { type: 'pause', duration: 60 },
            { type: 'pointerUp', button: 0 },
          ],
        },
      ],
    },
    10_000,
  );
  return { x: rx, y: ry };
}

export async function wdaTapByText(
  endpoint: string | undefined,
  text: string,
  opts?: { exact?: boolean; index?: number },
): Promise<{ matched: WdaUiNode; x: number; y: number; matchedCount: number }> {
  const dump = await dumpWdaHierarchy({ endpoint, maxNodes: 300 });
  const target = text.trim();
  const exact = Boolean(opts?.exact);
  const candidates = dump.nodes.filter((n) => {
    const vals = [n.label, n.name, n.value].filter(Boolean);
    return vals.some((v) => (exact ? v === target : v.includes(target)));
  });

  candidates.sort((a, b) => a.width * a.height - b.width * b.height);
  const picked = candidates[opts?.index ?? 0];
  if (!picked) {
    throw new Error(`iPhone 当前屏幕未找到匹配文本 "${target}" 的控件`);
  }
  await wdaTap(endpoint, picked.cx, picked.cy);
  return { matched: picked, x: picked.cx, y: picked.cy, matchedCount: candidates.length };
}

export async function wdaSwipe(
  endpoint: string | undefined,
  opts: {
    direction?: 'up' | 'down' | 'left' | 'right';
    x1?: number;
    y1?: number;
    x2?: number;
    y2?: number;
    durationMs?: number;
  },
): Promise<{ x1: number; y1: number; x2: number; y2: number; durationMs: number }> {
  const { ep, sessionId } = await ensureWdaSession(endpoint);
  let { x1, y1, x2, y2 } = opts;
  const durationMs = Math.min(3000, Math.max(100, opts.durationMs ?? 350));

  if (opts.direction) {
    const info = await getWdaScreenInfo(ep.baseLabel);
    const w = info.width;
    const h = info.height;
    if (opts.direction === 'up') {
      x1 = Math.round(w * 0.5);
      y1 = Math.round(h * 0.78);
      x2 = Math.round(w * 0.5);
      y2 = Math.round(h * 0.25);
    } else if (opts.direction === 'down') {
      x1 = Math.round(w * 0.5);
      y1 = Math.round(h * 0.25);
      x2 = Math.round(w * 0.5);
      y2 = Math.round(h * 0.78);
    } else if (opts.direction === 'left') {
      x1 = Math.round(w * 0.82);
      y1 = Math.round(h * 0.5);
      x2 = Math.round(w * 0.18);
      y2 = Math.round(h * 0.5);
    } else if (opts.direction === 'right') {
      x1 = Math.round(w * 0.18);
      y1 = Math.round(h * 0.5);
      x2 = Math.round(w * 0.82);
      y2 = Math.round(h * 0.5);
    }
  }

  if (x1 === undefined || y1 === undefined || x2 === undefined || y2 === undefined) {
    throw new Error('swipe 必须提供 direction (up/down/left/right) 或完整坐标 (x1, y1, x2, y2)');
  }

  const rx1 = Math.round(x1);
  const ry1 = Math.round(y1);
  const rx2 = Math.round(x2);
  const ry2 = Math.round(y2);
  await wdaRequest(
    ep,
    'POST',
    `/session/${sessionId}/actions`,
    {
      actions: [
        {
          type: 'pointer',
          id: 'finger1',
          parameters: { pointerType: 'touch' },
          actions: [
            { type: 'pointerMove', duration: 0, x: rx1, y: ry1 },
            { type: 'pointerDown', button: 0 },
            { type: 'pause', duration: 60 },
            { type: 'pointerMove', duration: durationMs, x: rx2, y: ry2 },
            { type: 'pointerUp', button: 0 },
          ],
        },
      ],
    },
    10_000,
  );
  return { x1: rx1, y1: ry1, x2: rx2, y2: ry2, durationMs };
}

export async function wdaInputText(endpoint: string | undefined, text: string): Promise<{ text: string }> {
  const { ep, sessionId } = await ensureWdaSession(endpoint);
  await wdaRequest(
    ep,
    'POST',
    `/session/${sessionId}/wda/keys`,
    { value: Array.from(text) },
    12_000,
  );
  return { text };
}

export async function wdaPressButton(endpoint: string | undefined, key: string): Promise<{ button: string }> {
  const { ep, sessionId } = await ensureWdaSession(endpoint);
  const normalized = key.trim().toLowerCase();
  if (normalized === 'enter' || normalized === 'search') {
    await wdaRequest(ep, 'POST', `/session/${sessionId}/wda/keys`, { value: ['\n'] }, 8000);
    return { button: normalized };
  }
  const buttonMap: Record<string, string> = {
    home: 'home',
    volume_up: 'volumeUp',
    volume_down: 'volumeDown',
  };
  const wdaBtn = buttonMap[normalized] || normalized;
  await wdaRequest(ep, 'POST', `/session/${sessionId}/wda/pressButton`, { name: wdaBtn }, 8000);
  return { button: wdaBtn };
}

export function resolveIosBundleId(appOrBundle: string): string {
  const key = appOrBundle.trim().toLowerCase();
  return IOS_APP_BUNDLES[key] || appOrBundle.trim();
}

export async function wdaLaunchApp(endpoint: string | undefined, appOrBundle: string): Promise<{ bundleId: string }> {
  const { ep, sessionId } = await ensureWdaSession(endpoint);
  const bundleId = resolveIosBundleId(appOrBundle);
  await wdaRequest(ep, 'POST', `/session/${sessionId}/wda/apps/launch`, { bundleId }, 15_000);
  return { bundleId };
}

export async function wdaTerminateApp(endpoint: string | undefined, appOrBundle: string): Promise<{ bundleId: string }> {
  const { ep, sessionId } = await ensureWdaSession(endpoint);
  const bundleId = resolveIosBundleId(appOrBundle);
  await wdaRequest(ep, 'POST', `/session/${sessionId}/wda/apps/terminate`, { bundleId }, 10_000);
  return { bundleId };
}
