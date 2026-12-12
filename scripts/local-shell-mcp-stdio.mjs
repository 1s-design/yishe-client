#!/usr/bin/env node
/**
 * yishe-client 本地命令执行 MCP Server（stdio 传输入口）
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

const server = new McpServer(
  { name: 'yishe-local-shell', version: '1.0.0' },
  { capabilities: { tools: {} } },
);

const handlers = {
  local_exec: executeLocalExec,
  local_job_start: executeLocalJobStart,
  local_job_list: executeLocalJobList,
  local_job_log: executeLocalJobLog,
  local_job_stop: executeLocalJobStop,
};

for (const def of Object.values(localShellToolDefinitions)) {
  server.tool(def.name, def.description, def.zodShape, async (args) => {
    const fn = handlers[def.name];
    return fn(args);
  });
}

const transport = new StdioServerTransport();
await server.connect(transport);
