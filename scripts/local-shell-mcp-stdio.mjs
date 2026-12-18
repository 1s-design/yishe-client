#!/usr/bin/env node
/**
 * yishe-client 本地命令执行 + 通用 CDP 浏览器自动化 MCP Server（stdio 传输入口）
 * 供 Gemini / Claude / Cursor 等通过「本地 MCP（stdio 命令）」直接挂载：
 *   /opt/homebrew/bin/node --no-warnings /Users/jackie/workspace/yishe-client/scripts/local-shell-mcp-stdio.mjs
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  localShellToolDefinitions,
  executeLocalExec,
  executeLocalJobStart,
  executeLocalJobList,
  executeLocalJobLog,
  executeLocalJobStop,
} from '../src/main/mcp-server/tools/local-shell.ts';
import {
  localBrowserToolDefinitions,
  executeCdpTabs,
  executeCdpInspect,
  executeCdpScreenshot,
  executeCdpAct,
} from '../src/main/mcp-server/tools/local-browser.ts';
import {
  localMobileToolDefinitions,
  executeMobileDevices,
  executeMobilePair,
  executeMobileInspect,
  executeMobileScreenshot,
  executeMobileAct,
} from '../src/main/mcp-server/tools/local-mobile.ts';

const server = new McpServer(
  { name: 'yishe-local-shell', version: '1.2.0' },
  { capabilities: { tools: {} } },
);

const handlers = {
  local_exec: executeLocalExec,
  local_job_start: executeLocalJobStart,
  local_job_list: executeLocalJobList,
  local_job_log: executeLocalJobLog,
  local_job_stop: executeLocalJobStop,
  cdp_tabs: executeCdpTabs,
  cdp_inspect: executeCdpInspect,
  cdp_screenshot: executeCdpScreenshot,
  cdp_act: executeCdpAct,
  mobile_devices: executeMobileDevices,
  mobile_pair: executeMobilePair,
  mobile_inspect: executeMobileInspect,
  mobile_screenshot: executeMobileScreenshot,
  mobile_act: executeMobileAct,
};

const allDefinitions = [
  ...Object.values(localShellToolDefinitions),
  ...Object.values(localBrowserToolDefinitions),
  ...Object.values(localMobileToolDefinitions),
];

for (const def of allDefinitions) {
  server.registerTool(
    def.name,
    {
      description: def.description,
      inputSchema: def.zodShape,
      annotations: def.annotations,
    },
    async (args) => {
      const fn = handlers[def.name];
      return fn(args);
    },
  );
}

const transport = new StdioServerTransport();
await server.connect(transport);
