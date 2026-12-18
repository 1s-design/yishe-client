#!/usr/bin/env node
/**
 * 移动端真机连接与操控 CLI 工具（直接复用 src/main/mcp-server/tools/local-mobile.ts）
 *
 * Usage:
 *   node scripts/mobile_cli.mjs devices
 *   node scripts/mobile_cli.mjs pair <pairIp:port> <6位配对码> [connectIp:port]
 *   node scripts/mobile_cli.mjs connect <connectIp:port>
 *   node scripts/mobile_cli.mjs inspect [textFilter]
 *   node scripts/mobile_cli.mjs screenshot [savePath]
 *   node scripts/mobile_cli.mjs launch <douyin|douyin_mall|packageName>
 *   node scripts/mobile_cli.mjs tap <x> <y>
 *   node scripts/mobile_cli.mjs tap-text <text>
 *   node scripts/mobile_cli.mjs swipe <up|down|left|right>
 *   node scripts/mobile_cli.mjs key <back|home|enter|wakeup>
 */

import {
  executeMobileDevices,
  executeMobilePair,
  executeMobileInspect,
  executeMobileScreenshot,
  executeMobileAct,
} from '../src/main/mcp-server/tools/local-mobile.ts';

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  let res;

  if (!cmd || cmd === 'devices') {
    res = await executeMobileDevices({ includeScreenInfo: true });
  } else if (cmd === 'pair') {
    const [pairAddress, pairingCode, connectAddress] = rest;
    res = await executeMobilePair({
      action: connectAddress ? 'pair_and_connect' : 'pair',
      pairAddress,
      pairingCode,
      connectAddress,
    });
  } else if (cmd === 'connect') {
    res = await executeMobilePair({ action: 'connect', connectAddress: rest[0] });
  } else if (cmd === 'disconnect') {
    res = await executeMobilePair({ action: 'disconnect', connectAddress: rest[0] });
  } else if (cmd === 'inspect') {
    res = await executeMobileInspect({ textContains: rest[0], includeScreenInfo: true });
  } else if (cmd === 'screenshot') {
    res = await executeMobileScreenshot({ savePath: rest[0] });
  } else if (cmd === 'launch') {
    res = await executeMobileAct({ actions: [{ type: 'launch_app', app: rest[0] }] });
  } else if (cmd === 'tap') {
    res = await executeMobileAct({ actions: [{ type: 'tap', x: Number(rest[0]), y: Number(rest[1]) }] });
  } else if (cmd === 'tap-text') {
    res = await executeMobileAct({ actions: [{ type: 'tap_text', text: rest[0] }] });
  } else if (cmd === 'swipe') {
    res = await executeMobileAct({ actions: [{ type: 'swipe', direction: rest[0] || 'up' }] });
  } else if (cmd === 'key') {
    res = await executeMobileAct({ actions: [{ type: 'press_key', key: rest[0] || 'back' }] });
  } else {
    console.error(`Unknown command: ${cmd}`);
    process.exit(1);
  }

  const text = res?.content?.[0]?.text || JSON.stringify(res, null, 2);
  console.log(text);
  if (res?.isError) process.exit(1);
}

main().catch((err) => {
  console.error(JSON.stringify({ success: false, error: err?.message || String(err) }, null, 2));
  process.exit(1);
});
