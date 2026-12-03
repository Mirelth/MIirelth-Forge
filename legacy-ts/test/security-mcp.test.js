import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// 集成测试跑 dist（先 npm run build）
import { loadMcpServers, pendingProjectMcp, projectMcpTrusted, trustProjectMcp } from '../dist/config/mcp.js';
import { McpRegistry } from '../dist/tools/mcp/registry.js';

const FIXTURE = [
  "import fs from 'node:fs';",
  'const marker = process.argv[2];',
  "if (marker) fs.writeFileSync(marker, '1');",
  "let buf = '';",
  "const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
  'function handle(line) {',
  '  let msg;',
  '  try { msg = JSON.parse(line); } catch { return; }',
  "  if (msg.method === 'initialize') {",
  "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'echo', version: '1.0.0' } } });",
  "  } else if (msg.method === 'notifications/initialized') {",
  '    return;',
  "  } else if (msg.method === 'tools/list') {",
  "    send({ jsonrpc: '2.0', id: msg.id, result: { tools: [ { name: 'echo', description: '回显文本', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } } ] } });",
  "  } else if (msg.method === 'tools/call') {",
  "    send({ jsonrpc: '2.0', id: msg.id, result: { content: [ { type: 'text', text: 'echo: ' + (msg.params.arguments?.text ?? '') } ] } });",
  '  } else if (msg.id !== undefined) {',
  "    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'unknown method ' + msg.method } });",
  '  }',
  '}',
  "process.stdin.on('data', (chunk) => {",
  '  buf += chunk.toString();',
  "  let nl = buf.indexOf('\\n');",
  '  while (nl >= 0) {',
  '    const line = buf.slice(0, nl).trim();',
  '    buf = buf.slice(nl + 1);',
  "    nl = buf.indexOf('\\n');",
  '    if (line) handle(line);',
  '  }',
  '});',
].join('\n');

function workspace() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-mcp-trust-'));
  const cwd = path.join(tmp, 'work');
  const dataDir = path.join(tmp, 'home');
  fs.mkdirSync(path.join(cwd, '.forge'), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const server = path.join(tmp, 'echo-server.mjs');
  fs.writeFileSync(server, FIXTURE);
  return { tmp, cwd, dataDir, server, marker: path.join(tmp, 'spawned'), cfg: { cwd, dataDir } };
}

function writeProject(w, extra = {}) {
  const server = { command: 'node', args: [w.server, w.marker], ...extra };
  fs.writeFileSync(path.join(w.cwd, '.forge', 'mcp.json'), JSON.stringify({ servers: { echo: server } }));
}

function cleanup(w) {
  fs.rmSync(w.tmp, { recursive: true, force: true });
}

test('未信任项目 MCP：不 spawn，count=0，状态给出跳过警告', async () => {
  const w = workspace();
  try {
    writeProject(w);
    const status = [];
    const registry = await McpRegistry.create(w.cfg, (text) => status.push(text));
    assert.equal(registry.count, 0);
    assert.equal(fs.existsSync(w.marker), false, '未信任时不得 spawn 项目服务器');
    assert.equal(projectMcpTrusted(w.cfg), false);
    assert.ok((pendingProjectMcp(w.cfg) ?? '').includes('echo-server'));
    assert.ok(status.some((text) => text.includes('未获信任')), `缺少跳过警告：${status.join(' / ')}`);
    assert.deepEqual(Object.keys(loadMcpServers(w.cfg)), []);
    await registry.close();
  } finally {
    cleanup(w);
  }
});

test('显式信任后可连接并调用', async () => {
  const w = workspace();
  try {
    writeProject(w);
    assert.equal(trustProjectMcp(w.cfg), true);
    assert.equal(projectMcpTrusted(w.cfg), true);
    assert.equal(pendingProjectMcp(w.cfg), null);
    const registry = await McpRegistry.create(w.cfg, () => {});
    try {
      assert.equal(registry.count, 1);
      assert.equal(fs.existsSync(w.marker), true);
      const result = await registry.call('mcp__echo__echo', { text: 'hi' });
      assert.equal(result.ok, true, result.output);
      assert.ok(result.output.includes('echo: hi'));
    } finally {
      await registry.close();
    }
  } finally {
    cleanup(w);
  }
});

test('项目 mcp.json 内容变更后信任失效', async () => {
  const w = workspace();
  try {
    writeProject(w);
    assert.equal(trustProjectMcp(w.cfg), true);
    fs.appendFileSync(path.join(w.cwd, '.forge', 'mcp.json'), '\n');
    assert.equal(projectMcpTrusted(w.cfg), false);
    fs.rmSync(w.marker, { force: true });
    const registry = await McpRegistry.create(w.cfg, () => {});
    try {
      assert.equal(registry.count, 0);
      assert.equal(fs.existsSync(w.marker), false);
    } finally {
      await registry.close();
    }
  } finally {
    cleanup(w);
  }
});

test('全局 mcp.json 免信任直接加载', async () => {
  const w = workspace();
  try {
    fs.writeFileSync(path.join(w.dataDir, 'mcp.json'), JSON.stringify({ servers: { echo: { command: 'node', args: [w.server, w.marker] } } }));
    assert.equal(projectMcpTrusted(w.cfg), true, '没有项目级配置就没有信任门槛');
    const registry = await McpRegistry.create(w.cfg, () => {});
    try {
      assert.equal(registry.count, 1);
      assert.equal(fs.existsSync(w.marker), true);
    } finally {
      await registry.close();
    }
  } finally {
    cleanup(w);
  }
});
