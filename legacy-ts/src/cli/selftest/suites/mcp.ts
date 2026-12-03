// 自检 suite：MCP 生命周期

import fs from 'node:fs';
import path from 'node:path';
import { McpRegistry } from '../../../tools/mcp/registry.ts';
import type { Harness } from '../harness.ts';

export async function mcpChecks(h: Harness): Promise<void> {
  const { tmp, cfg, check } = h;
  // ---- MCP ----
  const fixture = [
    "import fs from 'node:fs';",
    "let buf = '';",
    "const argv = process.argv.slice(2);",
    "const failFlag = argv.indexOf('--fail-first');",
    "const marker = failFlag >= 0 ? argv[failFlag + 1] : null;",
    "let calls = 0;",
    "const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
    "function handle(line) {",
    "  let msg;",
    "  try { msg = JSON.parse(line); } catch { return; }",
    "  if (msg.method === 'initialize') {",
    "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'echo', version: '1.0.0' } } });",
    "  } else if (msg.method === 'notifications/initialized') {",
    "    return;",
    "  } else if (msg.method === 'tools/list') {",
    "    send({ jsonrpc: '2.0', id: msg.id, result: { tools: [ { name: 'echo', description: '回显文本', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } } ] } });",
    "  } else if (msg.method === 'tools/call') {",
    "    calls++;",
    "    if (marker && !fs.existsSync(marker)) { fs.writeFileSync(marker, '1'); process.exit(1); }",
    "    send({ jsonrpc: '2.0', id: msg.id, result: { content: [ { type: 'text', text: 'echo: ' + (msg.params.arguments?.text ?? '') } ] } });",
    "  } else if (msg.id !== undefined) {",
    "    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'unknown method ' + msg.method } });",
    "  }",
    "}",
    "process.stdin.on('data', (chunk) => {",
    "  buf += chunk.toString();",
    "  let nl = buf.indexOf('\\n');",
    "  while (nl >= 0) {",
    "    const line = buf.slice(0, nl).trim();",
    "    buf = buf.slice(nl + 1);",
    "    nl = buf.indexOf('\\n');",
    "    if (line) handle(line);",
    "  }",
    "});",
  ].join('\n');
  const mcpDir = path.join(tmp, 'mcp');
  fs.mkdirSync(mcpDir, { recursive: true });
  const serverPath = path.join(mcpDir, 'echo-server.mjs');
  fs.writeFileSync(serverPath, fixture);
  // 项目级 MCP 需显式信任；生命周期用例走全局配置，避开信任门槛
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const mcpFile = path.join(cfg.dataDir, 'mcp.json');
  fs.writeFileSync(mcpFile, JSON.stringify({ servers: { echo: { command: 'node', args: [serverPath] } } }));

  const registry = await McpRegistry.create(cfg, () => {});
  const mcpDefs = registry.toolDefinitions();
  check('MCP：握手并列出外部工具',
    registry.count === 1 && mcpDefs.some((t) => t.name === 'mcp__echo__echo'), JSON.stringify(mcpDefs.map((t) => t.name)));
  check('MCP：外部工具默认需要授权', mcpDefs.every((t) => t.readOnly === false));
  const mcpCall = await registry.call('mcp__echo__echo', { text: 'hi' });
  check('MCP：调用外部工具并取回文本', mcpCall.ok && mcpCall.output.includes('echo: hi'), mcpCall.output);
  check('MCP：未知工具名有明确报错', !(await registry.call('mcp__echo__nope', {})).ok);
  await registry.close();

  fs.writeFileSync(mcpFile, JSON.stringify({
    servers: { echo: { command: 'node', args: [serverPath, '--fail-first', path.join(mcpDir, 'crashed')] } },
  }));
  const flakyRegistry = await McpRegistry.create(cfg, () => {});
  const revived = await flakyRegistry.call('mcp__echo__echo', { text: 'after' });
  check('MCP：服务器崩溃后按退避重启并重试成功', revived.ok && revived.output.includes('echo: after'), revived.output);
  await flakyRegistry.close();
  fs.rmSync(mcpFile, { force: true });
}
