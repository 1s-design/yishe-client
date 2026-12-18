#!/usr/bin/env node
/**
 * Launch or wake a managed yishe-client browser profile (e.g. "默认环境1", "2", "YC-...", or port "9334")
 * with its configured user-data-dir and remote-debugging-port.
 *
 * Usage:
 *   node scripts/launch_browser_env.mjs <query> [initialUrl]
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { spawn, execSync } from 'node:child_process';

const PROFILES_ROOT = path.join(os.homedir(), 'yisheworkspace', 'auto-browser', 'browser-profiles');
const REGISTRY_PATH = path.join(PROFILES_ROOT, 'profiles.json');
const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  path.join(os.homedir(), 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
];

function cdpHttp(port, reqPath, method = 'GET') {
  return new Promise((resolve) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, path: reqPath, method, timeout: 2000 },
      (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          try {
            resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, data: JSON.parse(data) });
          } catch {
            resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, raw: data });
          }
        });
      },
    );
    req.on('error', (err) => resolve({ ok: false, error: err.message }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
    req.end();
  });
}

async function listPageTabs(port) {
  const res = await cdpHttp(port, '/json/list');
  if (!res.ok || !Array.isArray(res.data)) return null;
  return res.data.filter((t) => t.type === 'page');
}

function loadProfiles() {
  if (!fs.existsSync(REGISTRY_PATH)) {
    throw new Error(`Registry not found: ${REGISTRY_PATH}`);
  }
  const registry = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));
  const items = Array.isArray(registry.items) ? registry.items : [];
  return items.map((item) => {
    const metaPath = path.join(PROFILES_ROOT, item.id, 'profile.json');
    const meta = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, 'utf8')) : {};
    return {
      id: item.id,
      name: meta.name || item.name || item.id,
      debugPort: Number(meta.debugPort) || null,
      headless: Boolean(meta.headless),
      userDataDir: path.join(PROFILES_ROOT, item.id, 'user-data'),
    };
  });
}

function getListeningPids(port) {
  try {
    const out = execSync(`lsof -nP -iTCP:${port} -sTCP:LISTEN -t`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return out.split(/\s+/).map((s) => s.trim()).filter((s) => /^\d+$/.test(s));
  } catch {
    return [];
  }
}

async function main() {
  const query = String(process.argv[2] || '').trim();
  const initialUrl = String(process.argv[3] || '').trim();
  const profiles = loadProfiles();

  if (!query || query === '--list') {
    console.log(JSON.stringify({ ok: true, profiles }, null, 2));
    return;
  }

  const matched = profiles.find(
    (p) =>
      p.id === query ||
      p.name === query ||
      String(p.debugPort) === query ||
      p.name.includes(query),
  );
  if (!matched) {
    console.error(JSON.stringify({ ok: false, error: `Profile not found: ${query}`, profiles }));
    process.exit(1);
  }

  const port = matched.debugPort;
  const chromeExe = CHROME_CANDIDATES.find((c) => fs.existsSync(c));
  if (!chromeExe) {
    console.error(JSON.stringify({ ok: false, error: 'Google Chrome not found' }));
    process.exit(1);
  }

  // 1. Check if CDP HTTP is already responding
  let tabs = await listPageTabs(port);
  if (tabs && tabs.length > 0) {
    if (initialUrl) {
      const targetPath = `/json/new?${encodeURIComponent(initialUrl)}`;
      await cdpHttp(port, targetPath, 'PUT');
      tabs = (await listPageTabs(port)) || tabs;
    }
    console.log(JSON.stringify({ ok: true, alreadyRunning: true, port, profile: matched, tabCount: tabs.length, tabs: tabs.map((t) => ({ id: t.id, title: t.title, url: t.url })) }));
    return;
  }

  // 2. If CDP HTTP responds with 0 page tabs (macOS Chrome alive with no windows), open a new tab or relaunch window
  if (tabs && tabs.length === 0) {
    const openUrl = initialUrl || 'about:blank';
    await cdpHttp(port, `/json/new?${encodeURIComponent(openUrl)}`, 'PUT');
    await new Promise((r) => setTimeout(r, 1000));
    tabs = (await listPageTabs(port)) || [];
    if (tabs.length > 0) {
      console.log(JSON.stringify({ ok: true, wokenFromZeroTabs: true, port, profile: matched, tabCount: tabs.length, tabs: tabs.map((t) => ({ id: t.id, title: t.title, url: t.url })) }));
      return;
    }
  }

  // 3. Check if port is stuck by an unresponsive process
  const existingPids = getListeningPids(port);
  if (existingPids.length > 0) {
    for (const pid of existingPids) {
      try {
        process.kill(Number(pid), 'SIGKILL');
      } catch {
        // ignore
      }
    }
    await new Promise((r) => setTimeout(r, 1000));
  }

  // 4. Spawn fresh Chrome for this profile
  fs.mkdirSync(matched.userDataDir, { recursive: true });
  const args = [
    '--remote-debugging-address=127.0.0.1',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${matched.userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--window-size=1440,900',
  ];
  if (initialUrl) {
    args.push(initialUrl);
  }

  const child = spawn(chromeExe, args, {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();

  for (let i = 0; i < 30; i += 1) {
    await new Promise((r) => setTimeout(r, 500));
    tabs = await listPageTabs(port);
    if (tabs && tabs.length > 0) {
      console.log(
        JSON.stringify({
          ok: true,
          launched: true,
          pid: child.pid,
          port,
          profile: matched,
          tabCount: tabs.length,
          tabs: tabs.map((t) => ({ id: t.id, title: t.title, url: t.url })),
        }),
      );
      process.exit(0);
    }
  }

  console.error(
    JSON.stringify({
      ok: false,
      error: `Timed out waiting for Chrome CDP port ${port} tabs`,
      pid: child.pid,
      port,
      existingPids,
    }),
  );
  process.exit(1);
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err?.message || String(err) }));
  process.exit(1);
});
