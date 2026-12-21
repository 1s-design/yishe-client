/**
 * Android ADB 底层设备连接与操控驱动（零 Electron 强依赖）
 * 支持 USB 与 Android 11+ 无线调试（adb pair / adb connect）、
 * 截屏、UI 控件树解析（uiautomator dump）、点击/按文本点击/滑动/输入/按键/启动 App。
 */

import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { resolveWorkspaceTmpDir } from '../workspacePaths';

const DEFAULT_ADB_TIMEOUT_MS = 15_000;
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;

export interface MobileDeviceInfo {
  serial: string;
  state: string;
  isWifi: boolean;
  model?: string;
  device?: string;
  product?: string;
  transportId?: string;
}

export interface UiNodeBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
  cx: number;
  cy: number;
}

export interface UiNode {
  index: number;
  text: string;
  contentDesc: string;
  resourceId: string;
  className: string;
  packageName: string;
  clickable: boolean;
  scrollable: boolean;
  enabled: boolean;
  checked: boolean;
  bounds: UiNodeBounds;
}

export interface ScreenInfo {
  serial: string;
  width: number;
  height: number;
  awake: boolean;
  currentApp: string;
  currentActivity: string;
}

export const COMMON_APP_PACKAGES: Record<string, string> = {
  douyin: 'com.ss.android.ugc.aweme',
  douyin_mall: 'com.ss.android.ugc.aweme.mall',
  douyin_lite: 'com.ss.android.ugc.aweme.lite',
  xiaohongshu: 'com.xingin.xhs',
  xhs: 'com.xingin.xhs',
  taobao: 'com.taobao.taobao',
  pdd: 'com.xunmeng.pinduoduo',
  pinduoduo: 'com.xunmeng.pinduoduo',
  jd: 'com.jingdong.app.mall',
  wechat: 'com.tencent.mm',
  settings: 'com.android.settings',
};

export const KEYCODE_MAP: Record<string, number> = {
  home: 3,
  back: 4,
  call: 5,
  endcall: 6,
  volume_up: 24,
  volume_down: 25,
  power: 26,
  camera: 27,
  clear: 28,
  tab: 61,
  space: 62,
  enter: 66,
  delete: 67,
  backspace: 67,
  menu: 82,
  search: 84,
  recent: 187,
  app_switch: 187,
  wakeup: 224,
  sleep: 223,
  paste: 279,
};

export function resolveAdbBinary(): string | null {
  let repoLocalAdb: string | undefined;
  try {
    repoLocalAdb = path.resolve(
      path.dirname(new URL(import.meta.url).pathname),
      '..',
      '..',
      '..',
      '.local-tools',
      'platform-tools',
      'adb',
    );
  } catch {
    // ignore in CJS builds
  }
  const candidates = [
    process.env.ADB_PATH,
    repoLocalAdb,
    path.resolve(process.cwd(), '.local-tools', 'platform-tools', 'adb'),
    '/opt/homebrew/bin/adb',
    '/usr/local/bin/adb',
    path.join(os.homedir(), 'Library', 'Android', 'sdk', 'platform-tools', 'adb'),
    path.join(os.homedir(), 'Android', 'Sdk', 'platform-tools', 'adb'),
  ].filter(Boolean) as string[];

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

function getAdbBinaryOrThrow(): string {
  const bin = resolveAdbBinary();
  if (!bin) {
    throw new Error(
      '本机未找到 adb 命令。请先安装 Android Platform Tools：brew install --cask android-platform-tools（或设置环境变量 ADB_PATH）。',
    );
  }
  return bin;
}

export function execAdb(
  args: string[],
  opts?: { serial?: string; timeoutMs?: number; encoding?: 'utf8' | 'buffer' },
): Promise<{ stdout: string | Buffer; stderr: string }> {
  const adbBin = getAdbBinaryOrThrow();
  const fullArgs = opts?.serial ? ['-s', opts.serial, ...args] : args;
  const timeout = Math.min(60_000, Math.max(2000, opts?.timeoutMs ?? DEFAULT_ADB_TIMEOUT_MS));

  return new Promise((resolve, reject) => {
    execFile(
      adbBin,
      fullArgs,
      {
        timeout,
        maxBuffer: MAX_BUFFER_BYTES,
        encoding: opts?.encoding === 'buffer' ? 'buffer' : 'utf8',
      },
      (err, stdout, stderr) => {
        const stderrStr = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr || '');
        if (err) {
          const stdoutStr = Buffer.isBuffer(stdout) ? stdout.toString('utf8') : String(stdout || '');
          const detail = (stderrStr || stdoutStr || err.message || String(err)).trim();
          reject(new Error(`adb ${fullArgs.join(' ')} 执行失败: ${detail}`));
          return;
        }
        resolve({
          stdout: opts?.encoding === 'buffer' ? (stdout as Buffer) : String(stdout || ''),
          stderr: stderrStr,
        });
      },
    );
  });
}

export async function getAdbStatus(): Promise<{
  installed: boolean;
  adbPath: string | null;
  version?: string;
  installHint?: string;
}> {
  const adbPath = resolveAdbBinary();
  if (!adbPath) {
    return {
      installed: false,
      adbPath: null,
      installHint: 'brew install --cask android-platform-tools',
    };
  }
  try {
    const { stdout } = await execAdb(['version'], { timeoutMs: 5000 });
    const firstLine = String(stdout).split(/\r?\n/)[0]?.trim() || '';
    return { installed: true, adbPath, version: firstLine };
  } catch (err: any) {
    return {
      installed: false,
      adbPath,
      installHint: err?.message || 'adb 执行异常',
    };
  }
}

export async function listDevices(): Promise<MobileDeviceInfo[]> {
  const { stdout } = await execAdb(['devices', '-l'], { timeoutMs: 8000 });
  const lines = String(stdout)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('List of devices') && !l.startsWith('* '));

  const devices: MobileDeviceInfo[] = [];
  for (const line of lines) {
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    const serial = parts[0];
    const state = parts[1];
    const meta: Record<string, string> = {};
    for (const token of parts.slice(2)) {
      const idx = token.indexOf(':');
      if (idx > 0) {
        meta[token.slice(0, idx)] = token.slice(idx + 1);
      }
    }
    devices.push({
      serial,
      state,
      isWifi: serial.includes(':'),
      model: meta.model,
      device: meta.device,
      product: meta.product,
      transportId: meta.transport_id,
    });
  }
  return devices;
}

export async function resolveOnlineSerial(explicitSerial?: string): Promise<string> {
  const devices = await listDevices();
  const online = devices.filter((d) => d.state === 'device');

  if (explicitSerial) {
    const matched = devices.find((d) => d.serial === explicitSerial);
    if (!matched) {
      throw new Error(
        `未找到指定设备 ${explicitSerial}。当前已连接设备：${
          devices.map((d) => `${d.serial}(${d.state})`).join(', ') || '无'
        }`,
      );
    }
    if (matched.state !== 'device') {
      throw new Error(
        `设备 ${explicitSerial} 当前状态为 ${matched.state}（请在手机上确认「允许 USB/无线调试」授权弹窗）`,
      );
    }
    return matched.serial;
  }

  if (online.length === 0) {
    const detail =
      devices.length > 0
        ? `检测到设备但未就绪：${devices.map((d) => `${d.serial}(${d.state})`).join(', ')}`
        : '当前无已连接安卓设备（请先开启手机「无线调试」并调用 mobile_pair 配对连接，或插入 USB 线）';
    throw new Error(detail);
  }

  if (online.length > 1) {
    throw new Error(
      `检测到多台在线安卓设备，请通过 serial 参数指定目标设备：${online
        .map((d) => `${d.serial}(${d.model || 'unknown'})`)
        .join(', ')}`,
    );
  }

  return online[0].serial;
}

export async function pairWireless(address: string, pairingCode: string): Promise<{
  ok: boolean;
  output: string;
}> {
  const cleanAddr = address.trim();
  const cleanCode = pairingCode.trim();
  if (!cleanAddr || !cleanCode) {
    throw new Error('无线配对必须提供 address (IP:端口) 与 pairingCode (6位配对码)');
  }
  const { stdout, stderr } = await execAdb(['pair', cleanAddr, cleanCode], { timeoutMs: 15_000 });
  const output = `${String(stdout).trim()} ${stderr.trim()}`.trim();
  const ok = /successfully paired/i.test(output);
  return { ok, output };
}

export async function connectWireless(address: string): Promise<{
  ok: boolean;
  output: string;
}> {
  const cleanAddr = address.trim();
  if (!cleanAddr) {
    throw new Error('无线连接必须提供 address (IP:端口)');
  }
  const { stdout, stderr } = await execAdb(['connect', cleanAddr], { timeoutMs: 12_000 });
  const output = `${String(stdout).trim()} ${stderr.trim()}`.trim();
  const ok = /connected to|already connected/i.test(output) && !/cannot connect|failed|refused/i.test(output);
  return { ok, output };
}

export async function disconnectWireless(address?: string): Promise<{
  ok: boolean;
  output: string;
}> {
  const args = address ? ['disconnect', address.trim()] : ['disconnect'];
  const { stdout, stderr } = await execAdb(args, { timeoutMs: 8000 });
  const output = `${String(stdout).trim()} ${stderr.trim()}`.trim();
  return { ok: true, output };
}

export async function getScreenInfo(explicitSerial?: string): Promise<ScreenInfo> {
  const serial = await resolveOnlineSerial(explicitSerial);

  let width = 1080;
  let height = 2400;
  try {
    const { stdout } = await execAdb(['shell', 'wm', 'size'], { serial, timeoutMs: 5000 });
    const text = String(stdout);
    const overrideMatch = text.match(/Override size:\s*(\d+)x(\d+)/i);
    const physicalMatch = text.match(/Physical size:\s*(\d+)x(\d+)/i);
    const m = overrideMatch || physicalMatch;
    if (m) {
      width = Number(m[1]);
      height = Number(m[2]);
    }
  } catch {
    // fallback default
  }

  let awake = true;
  try {
    const { stdout } = await execAdb(['shell', 'dumpsys', 'power'], { serial, timeoutMs: 5000 });
    const text = String(stdout);
    const mWake = text.match(/mWakefulness=(\w+)/);
    if (mWake) {
      awake = mWake[1].toLowerCase() === 'awake';
    } else if (/Display Power:\s*state=OFF/i.test(text)) {
      awake = false;
    }
  } catch {
    // ignore
  }

  let currentApp = '';
  let currentActivity = '';
  try {
    const { stdout } = await execAdb(
      ['shell', 'dumpsys', 'activity', 'activities'],
      { serial, timeoutMs: 6000 },
    );
    const text = String(stdout);
    const m =
      text.match(/mResumedActivity:.*?\s([a-zA-Z0-9_.]+)\/([a-zA-Z0-9_.$]+)/) ||
      text.match(/topResumedActivity=.*?\s([a-zA-Z0-9_.]+)\/([a-zA-Z0-9_.$]+)/);
    if (m) {
      currentApp = m[1];
      currentActivity = m[2];
    }
  } catch {
    // ignore
  }

  return { serial, width, height, awake, currentApp, currentActivity };
}

export async function captureScreenshot(opts?: {
  serial?: string;
  savePath?: string;
}): Promise<{
  serial: string;
  savePath: string;
  bytes: number;
  base64: string;
}> {
  const serial = await resolveOnlineSerial(opts?.serial);
  const { stdout } = await execAdb(['exec-out', 'screencap', '-p'], {
    serial,
    encoding: 'buffer',
    timeoutMs: 15_000,
  });
  const buf = stdout as Buffer;
  if (!buf || buf.length < 100) {
    throw new Error('真机截屏返回数据为空或异常（请确认屏幕未处于安全防截屏界面）');
  }

  const defaultDir = resolveWorkspaceTmpDir('mobile-screenshots', 'yishe_mobile_screenshots');
  fs.mkdirSync(defaultDir, { recursive: true });
  const safeSerial = serial.replace(/[^a-zA-Z0-9_-]/g, '_');
  const targetPath = opts?.savePath
    ? path.resolve(opts.savePath)
    : path.join(defaultDir, `mobile_${safeSerial}_${Date.now()}.png`);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, buf);

  return {
    serial,
    savePath: targetPath,
    bytes: buf.length,
    base64: buf.toString('base64'),
  };
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, (_, num) => String.fromCharCode(Number(num)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function parseBounds(raw: string): UiNodeBounds | null {
  const m = raw.match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
  if (!m) return null;
  const left = Number(m[1]);
  const top = Number(m[2]);
  const right = Number(m[3]);
  const bottom = Number(m[4]);
  const width = Math.max(0, right - left);
  const height = Math.max(0, bottom - top);
  return {
    left,
    top,
    right,
    bottom,
    width,
    height,
    cx: Math.round((left + right) / 2),
    cy: Math.round((top + bottom) / 2),
  };
}

export function parseUiHierarchyXml(
  xml: string,
  opts?: {
    clickableOnly?: boolean;
    textContains?: string;
    maxNodes?: number;
  },
): UiNode[] {
  const nodes: UiNode[] = [];
  const nodeRegex = /<node\s+([^>]+?)\/?>/g;
  const attrRegex = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
  const needle = opts?.textContains ? opts.textContains.toLowerCase() : '';
  const maxNodes = Math.min(500, Math.max(10, opts?.maxNodes ?? 150));

  let match: RegExpExecArray | null;
  let idx = 0;
  while ((match = nodeRegex.exec(xml)) !== null) {
    const attrText = match[1];
    const attrs: Record<string, string> = {};
    let am: RegExpExecArray | null;
    attrRegex.lastIndex = 0;
    while ((am = attrRegex.exec(attrText)) !== null) {
      attrs[am[1]] = decodeXmlEntities(am[2]);
    }

    const bounds = parseBounds(attrs.bounds || '');
    if (!bounds || bounds.width === 0 || bounds.height === 0) continue;

    const text = (attrs.text || '').trim();
    const contentDesc = (attrs['content-desc'] || '').trim();
    const clickable = attrs.clickable === 'true';
    const scrollable = attrs.scrollable === 'true';
    const enabled = attrs.enabled !== 'false';
    const checked = attrs.checked === 'true';

    // 过滤无文本且不可点击的纯布局容器，减少噪声
    if (!text && !contentDesc && !clickable) continue;
    if (opts?.clickableOnly && !clickable) continue;
    if (needle) {
      const hay = `${text} ${contentDesc} ${attrs['resource-id'] || ''}`.toLowerCase();
      if (!hay.includes(needle)) continue;
    }

    nodes.push({
      index: idx++,
      text,
      contentDesc,
      resourceId: attrs['resource-id'] || '',
      className: attrs.class || '',
      packageName: attrs.package || '',
      clickable,
      scrollable,
      enabled,
      checked,
      bounds,
    });
    if (nodes.length >= maxNodes) break;
  }

  return nodes;
}

export async function dumpUiHierarchy(opts?: {
  serial?: string;
  clickableOnly?: boolean;
  textContains?: string;
  maxNodes?: number;
}): Promise<{
  serial: string;
  nodeCount: number;
  nodes: UiNode[];
  texts: string[];
}> {
  const serial = await resolveOnlineSerial(opts?.serial);
  const remoteDumpPath = '/sdcard/yishe_window_dump.xml';

  await execAdb(['shell', 'uiautomator', 'dump', remoteDumpPath], {
    serial,
    timeoutMs: 18_000,
  });

  const { stdout } = await execAdb(['exec-out', 'cat', remoteDumpPath], {
    serial,
    timeoutMs: 12_000,
  });

  const xml = String(stdout || '');
  if (!xml.includes('<hierarchy')) {
    throw new Error('uiautomator dump 返回内容异常（部分动画频繁页面可能短暂阻塞，可稍后重试或改用截图）');
  }

  const nodes = parseUiHierarchyXml(xml, {
    clickableOnly: opts?.clickableOnly,
    textContains: opts?.textContains,
    maxNodes: opts?.maxNodes,
  });

  const texts = Array.from(
    new Set(
      nodes
        .map((n) => n.text || n.contentDesc)
        .filter(Boolean),
    ),
  ).slice(0, 120);

  return {
    serial,
    nodeCount: nodes.length,
    nodes,
    texts,
  };
}

export async function tapPoint(serial: string, x: number, y: number): Promise<{ x: number; y: number }> {
  const rx = Math.round(x);
  const ry = Math.round(y);
  await execAdb(['shell', 'input', 'tap', String(rx), String(ry)], { serial, timeoutMs: 8000 });
  return { x: rx, y: ry };
}

export async function tapByText(
  serial: string,
  text: string,
  opts?: { exact?: boolean; index?: number },
): Promise<{ matched: UiNode; x: number; y: number; matchedCount: number }> {
  const dump = await dumpUiHierarchy({ serial, maxNodes: 300 });
  const targetText = text.trim();
  const exact = Boolean(opts?.exact);
  const candidates = dump.nodes.filter((n) => {
    const label = n.text || n.contentDesc;
    if (!label) return false;
    return exact
      ? n.text === targetText || n.contentDesc === targetText
      : n.text.includes(targetText) || n.contentDesc.includes(targetText);
  });

  // 优先选可点击且面积更小（更精确）的节点
  candidates.sort((a, b) => {
    if (a.clickable !== b.clickable) return a.clickable ? -1 : 1;
    return a.bounds.width * a.bounds.height - b.bounds.width * b.bounds.height;
  });

  const picked = candidates[opts?.index ?? 0];
  if (!picked) {
    throw new Error(`当前屏幕未找到匹配文本 "${targetText}" 的控件`);
  }

  await tapPoint(serial, picked.bounds.cx, picked.bounds.cy);
  return {
    matched: picked,
    x: picked.bounds.cx,
    y: picked.bounds.cy,
    matchedCount: candidates.length,
  };
}

export async function swipeScreen(
  serial: string,
  opts: {
    direction?: 'up' | 'down' | 'left' | 'right';
    x1?: number;
    y1?: number;
    x2?: number;
    y2?: number;
    durationMs?: number;
  },
): Promise<{ x1: number; y1: number; x2: number; y2: number; durationMs: number }> {
  let { x1, y1, x2, y2 } = opts;
  const durationMs = Math.min(3000, Math.max(80, opts.durationMs ?? 350));

  if (opts.direction) {
    const info = await getScreenInfo(serial);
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
  await execAdb(
    ['shell', 'input', 'swipe', String(rx1), String(ry1), String(rx2), String(ry2), String(durationMs)],
    { serial, timeoutMs: 10_000 },
  );
  return { x1: rx1, y1: ry1, x2: rx2, y2: ry2, durationMs };
}

export async function pressKey(serial: string, key: string | number): Promise<{ key: string; keycode: number }> {
  let keycode: number;
  if (typeof key === 'number') {
    keycode = key;
  } else {
    const trimmed = key.trim().toLowerCase();
    if (/^\d+$/.test(trimmed)) {
      keycode = Number(trimmed);
    } else if (KEYCODE_MAP[trimmed] !== undefined) {
      keycode = KEYCODE_MAP[trimmed];
    } else {
      throw new Error(
        `不支持的按键名称 "${key}"，可选：${Object.keys(KEYCODE_MAP).join(', ')} 或直接传数字 keycode`,
      );
    }
  }
  await execAdb(['shell', 'input', 'keyevent', String(keycode)], { serial, timeoutMs: 8000 });
  return { key: String(key), keycode };
}

export async function inputText(
  serial: string,
  text: string,
): Promise<{ text: string; method: 'adb_input' | 'adb_keyboard_b64' | 'adb_keyboard' }> {
  const isAscii = /^[\x20-\x7E]+$/.test(text);
  if (isAscii) {
    const escaped = text.replace(/([\\'"`$&|;()<>*?[\]{}#!~])/g, '\\$1').replace(/ /g, '%s');
    await execAdb(['shell', 'input', 'text', escaped], { serial, timeoutMs: 8000 });
    return { text, method: 'adb_input' };
  }

  // 非 ASCII（如中文）：优先走 ADBKeyboard 广播（Base64 最稳，避免 shell 转义问题）
  const b64 = Buffer.from(text, 'utf8').toString('base64');
  const { stdout } = await execAdb(
    ['shell', 'am', 'broadcast', '-a', 'ADB_INPUT_B64', '--es', 'msg', b64],
    { serial, timeoutMs: 8000 },
  );
  if (/result=0|Broadcast completed/i.test(String(stdout))) {
    // 校验当前输入法是否为 ADBKeyboard；即使广播返回 completed，未启用输入法时也给提示
    const imeCheck = await execAdb(['shell', 'settings', 'get', 'secure', 'default_input_method'], {
      serial,
      timeoutMs: 5000,
    }).catch(() => ({ stdout: '' }));
    const ime = String(imeCheck.stdout || '').trim();
    if (/adbkeyboard/i.test(ime)) {
      return { text, method: 'adb_keyboard_b64' };
    }
    throw new Error(
      `输入中文需要启用 ADBKeyboard 输入法（当前输入法：${ime || '未知'}）。请在安卓机安装并切换 ADBKeyboard，或在手机端先粘贴后继续自动化。`,
    );
  }

  throw new Error('中文输入广播失败，请确认安卓机已安装并启用 ADBKeyboard 输入法');
}

export function resolveAppPackage(packageOrAlias: string): string {
  const key = packageOrAlias.trim().toLowerCase();
  return COMMON_APP_PACKAGES[key] || packageOrAlias.trim();
}

export async function launchApp(
  serial: string,
  packageOrAlias: string,
): Promise<{ packageName: string; output: string }> {
  const packageName = resolveAppPackage(packageOrAlias);
  const { stdout } = await execAdb(
    ['shell', 'monkey', '-p', packageName, '-c', 'android.intent.category.LAUNCHER', '1'],
    { serial, timeoutMs: 12_000 },
  );
  const output = String(stdout || '').trim();
  if (/No activities found/i.test(output)) {
    throw new Error(`未在设备上找到可启动的应用包名: ${packageName}`);
  }
  return { packageName, output };
}

export async function stopApp(
  serial: string,
  packageOrAlias: string,
): Promise<{ packageName: string }> {
  const packageName = resolveAppPackage(packageOrAlias);
  await execAdb(['shell', 'am', 'force-stop', packageName], { serial, timeoutMs: 8000 });
  return { packageName };
}
