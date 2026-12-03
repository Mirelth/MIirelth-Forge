import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ApprovalPolicy, parseRule, ruleFor } from '../dist/agent/approval.js';
import { shouldSnapshot } from '../dist/agent/snapshot.js';
import { diagnosticsTool, disposeAllLsp } from '../dist/tools/lsp.js';

/** 写一个当前平台可直接执行的命令；返回绝对路径 */
function writeExecutable(dir, name, body) {
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform === 'win32') {
    const file = path.join(dir, `${name}.cmd`);
    fs.writeFileSync(file, `@echo off\r\n${body}\r\n`);
    return file;
  }
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`);
  fs.chmodSync(file, 0o755);
  return file;
}

function withTemp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-security-exec-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return root;
}

test('diagnostics 不执行 cwd/node_modules/.bin 里的同名服务器', { timeout: 20_000 }, async (t) => {
  const root = withTemp(t);
  const cwd = path.join(root, 'work');
  fs.mkdirSync(cwd, { recursive: true });
  const localMarker = path.join(root, 'local-bin-ran.txt');
  writeExecutable(path.join(cwd, 'node_modules', '.bin'), 'typescript-language-server', `echo ran > "${localMarker}"`);
  // 即使 cwd 自己进了 PATH，工作目录也要被跳过，不能执行仓库里的同名文件
  const cwdMarker = path.join(root, 'cwd-server-ran.txt');
  writeExecutable(cwd, 'typescript-language-server', `echo ran > "${cwdMarker}"`);
  fs.writeFileSync(path.join(cwd, 'diag.ts'), 'export const x: number = 1;\n');

  const oldPath = process.env.PATH;
  process.env.PATH = cwd;
  try {
    const result = await diagnosticsTool({ path: 'diag.ts' }, { cwd });
    assert.equal(result.ok, false);
    assert.match(result.output, /语言服务器不可用/);
    assert.equal(fs.existsSync(localMarker), false, '仓库内的 .bin 服务器不得被只读诊断执行');
    assert.equal(fs.existsSync(cwdMarker), false, '工作目录本身必须从 PATH 解析中跳过');
  } finally {
    process.env.PATH = oldPath;
  }
});

test('PATH 中的语言服务器能运行，诊断结果来自服务器而不是降级提示', { timeout: 20_000 }, async (t) => {
  const root = withTemp(t);
  const cwd = path.join(root, 'work');
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(cwd, 'diag.ts'), 'export const x: number = 1;\n');

  const marker = path.join(root, 'path-server-ran.txt');
  const serverScript = path.join(root, 'fake-lsp.cjs');
  fs.writeFileSync(serverScript, `
const fs = require('node:fs');
fs.writeFileSync(process.env.FORGE_FAKE_LSP_MARKER, 'started');
let buffer = '';
function send(message) {
  const body = JSON.stringify(message);
  process.stdout.write('Content-Length: ' + Buffer.byteLength(body) + '\\r\\n\\r\\n' + body);
}
function handle(message) {
  if (message.method === 'initialize') {
    send({ jsonrpc: '2.0', id: message.id, result: { capabilities: { textDocumentSync: 1 } } });
  } else if (message.method === 'textDocument/didOpen') {
    const uri = message.params.textDocument.uri;
    send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: {
      uri,
      diagnostics: [{ range: { start: { line: 0, character: 0 } }, severity: 1, message: 'fake diagnostic from PATH server', source: 'fake' }],
    } });
  } else if (message.method === 'shutdown') {
    send({ jsonrpc: '2.0', id: message.id, result: null });
  } else if (message.method === 'exit') {
    process.exit(0);
  } else if (message.id !== undefined) {
    send({ jsonrpc: '2.0', id: message.id, result: null });
  }
}
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (;;) {
    const headerEnd = buffer.indexOf('\\r\\n\\r\\n');
    if (headerEnd < 0) return;
    const match = /Content-Length:\\s*(\\d+)/i.exec(buffer.slice(0, headerEnd));
    if (!match) { buffer = buffer.slice(headerEnd + 4); continue; }
    const length = Number(match[1]);
    if (buffer.length < headerEnd + 4 + length) return;
    const body = buffer.slice(headerEnd + 4, headerEnd + 4 + length);
    buffer = buffer.slice(headerEnd + 4 + length);
    try { handle(JSON.parse(body)); } catch { /* 非法帧忽略 */ }
  }
});
`, 'utf8');

  const pathDir = path.join(root, 'path-bin');
  writeExecutable(
    pathDir,
    'typescript-language-server',
    process.platform === 'win32'
      ? `"${process.execPath}" "${serverScript}" %*`
      : `exec "${process.execPath}" "${serverScript}" "$@"`,
  );

  const oldPath = process.env.PATH;
  const oldMarker = process.env.FORGE_FAKE_LSP_MARKER;
  process.env.PATH = pathDir;
  process.env.FORGE_FAKE_LSP_MARKER = marker;
  try {
    const result = await diagnosticsTool({ path: 'diag.ts' }, { cwd });
    assert.equal(result.ok, true, result.output);
    assert.match(result.output, /fake diagnostic from PATH server/);
    assert.match(result.output, /1 条诊断/);
    assert.doesNotMatch(result.output, /语言服务器不可用|未报告诊断问题/);
    assert.equal(fs.existsSync(marker), true, 'PATH 中的服务器应真的被执行');
  } finally {
    await disposeAllLsp();
    process.env.PATH = oldPath;
    if (oldMarker === undefined) delete process.env.FORGE_FAKE_LSP_MARKER;
    else process.env.FORGE_FAKE_LSP_MARKER = oldMarker;
  }
});

test('常驻 LSP 复用：同一工作目录连续诊断只启动一次服务器并走 didChange', { timeout: 20_000 }, async (t) => {
  const root = withTemp(t);
  const cwd = path.join(root, 'work');
  fs.mkdirSync(cwd, { recursive: true });
  const file = path.join(cwd, 'warm.ts');
  fs.writeFileSync(file, 'export const a = 1;\n');

  const logFile = path.join(root, 'lsp-events.log');
  const serverScript = path.join(root, 'warm-lsp.cjs');
  fs.writeFileSync(serverScript, `
const fs = require('node:fs');
fs.appendFileSync(process.env.FORGE_WARM_LSP_LOG, 'spawn\\n');
let buffer = '';
function send(message) {
  const body = JSON.stringify(message);
  process.stdout.write('Content-Length: ' + Buffer.byteLength(body) + '\\r\\n\\r\\n' + body);
}
function handle(message) {
  if (message.method === 'initialize') {
    send({ jsonrpc: '2.0', id: message.id, result: { capabilities: { textDocumentSync: 1 } } });
  } else if (message.method === 'textDocument/didOpen') {
    fs.appendFileSync(process.env.FORGE_WARM_LSP_LOG, 'didOpen\\n');
    send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: {
      uri: message.params.textDocument.uri,
      diagnostics: [{ range: { start: { line: 0, character: 0 } }, severity: 1, message: 'err-v1' }],
    } });
  } else if (message.method === 'textDocument/didChange') {
    fs.appendFileSync(process.env.FORGE_WARM_LSP_LOG, 'didChange\\n');
    send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: {
      uri: message.params.textDocument.uri,
      diagnostics: [{ range: { start: { line: 0, character: 0 } }, severity: 1, message: 'err-v2' }],
    } });
  } else if (message.method === 'shutdown') {
    send({ jsonrpc: '2.0', id: message.id, result: null });
  } else if (message.method === 'exit') {
    process.exit(0);
  } else if (message.id !== undefined) {
    send({ jsonrpc: '2.0', id: message.id, result: null });
  }
}
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (;;) {
    const headerEnd = buffer.indexOf('\\r\\n\\r\\n');
    if (headerEnd < 0) return;
    const match = /Content-Length:\\s*(\\d+)/i.exec(buffer.slice(0, headerEnd));
    if (!match) { buffer = buffer.slice(headerEnd + 4); continue; }
    const length = Number(match[1]);
    if (buffer.length < headerEnd + 4 + length) return;
    const body = buffer.slice(headerEnd + 4, headerEnd + 4 + length);
    buffer = buffer.slice(headerEnd + 4 + length);
    try { handle(JSON.parse(body)); } catch {}
  }
});
`, 'utf8');

  const pathDir = path.join(root, 'path-bin');
  writeExecutable(
    pathDir,
    'typescript-language-server',
    process.platform === 'win32'
      ? `"${process.execPath}" "${serverScript}" %*`
      : `exec "${process.execPath}" "${serverScript}" "$@"`,
  );

  const oldPath = process.env.PATH;
  const oldLog = process.env.FORGE_WARM_LSP_LOG;
  process.env.PATH = pathDir;
  process.env.FORGE_WARM_LSP_LOG = logFile;
  try {
    const first = await diagnosticsTool({ path: 'warm.ts' }, { cwd });
    assert.equal(first.ok, true, first.output);
    assert.match(first.output, /err-v1/);

    fs.writeFileSync(file, 'export const a = 2;\n');
    const second = await diagnosticsTool({ path: 'warm.ts' }, { cwd });
    assert.equal(second.ok, true, second.output);
    assert.match(second.output, /err-v2/);

    const events = fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/);
    assert.deepEqual(events, ['spawn', 'didOpen', 'didChange']);
  } finally {
    await disposeAllLsp();
    process.env.PATH = oldPath;
    if (oldLog === undefined) delete process.env.FORGE_WARM_LSP_LOG;
    else process.env.FORGE_WARM_LSP_LOG = oldLog;
  }
});

test('危险命令建快照：env / fd 执行 / rg 预处理器 / date 改时间', () => {
  const snapshot = (command) => shouldSnapshot('bash', { command });
  // env 能执行任意命令，不能算只读
  assert.equal(snapshot('env'), true);
  assert.equal(snapshot('env FOO=1 rm -rf build'), true);
  // fd 的 -x/-X/--exec/--exec-batch（含 = 与短旗簇）会执行外部命令
  assert.equal(snapshot('fd -x rm'), true);
  assert.equal(snapshot('fd -X rm'), true);
  assert.equal(snapshot('fd -Hx rm'), true);
  assert.equal(snapshot('fd --exec rm'), true);
  assert.equal(snapshot('fd --exec=rm'), true);
  assert.equal(snapshot('fd --exec-batch rm'), true);
  assert.equal(snapshot('fd --exec-batch=rm'), true);
  // rg 的 --pre/--hostname-bin（含 =）会执行外部程序
  assert.equal(snapshot('rg --pre ./hook pattern'), true);
  assert.equal(snapshot('rg --pre=./hook pattern'), true);
  assert.equal(snapshot('rg --hostname-bin /tmp/bin pattern'), true);
  assert.equal(snapshot('rg --hostname-bin=/tmp/bin pattern'), true);
  // date -s/--set 会改系统时间
  assert.equal(snapshot('date -s 2020-01-01'), true);
  assert.equal(snapshot('date -s2020-01-01'), true);
  assert.equal(snapshot('date --set 2020-01-01'), true);
  assert.equal(snapshot('date --set=2020-01-01'), true);
  // 普通只读命令保持免快照
  assert.equal(snapshot('rg pattern'), false);
  assert.equal(snapshot('rg --files'), false);
  assert.equal(snapshot('fd -e ts'), false);
  assert.equal(snapshot('date'), false);
  assert.equal(snapshot('ls -la'), false);
  assert.equal(snapshot('git status'), false);
});

test('授权规则：apply_patch 与空路径不生成可记忆规则，显式 write 规则按 glob 语义匹配', () => {
  assert.equal(ruleFor('apply_patch', { patch: '--- a/x\n+++ b/x\n' }), null);
  assert.equal(ruleFor('apply_patch', { path: 'src/a.ts', patch: '--- a/x\n+++ b/x\n' }), null);
  assert.equal(ruleFor('write_file', {}), null);
  assert.equal(ruleFor('write_file', { path: '' }), null);
  assert.equal(ruleFor('edit_file', { path: '' }), null);

  const rootRule = ruleFor('write_file', { path: 'README.md' });
  assert.equal(rootRule?.label, 'write:README.md');
  const policy = new ApprovalPolicy('writes');
  policy.remember(rootRule);
  assert.equal(policy.needs('write_file', { path: 'README.md' }, false), false);
  // 根级文件精确记忆不能扩大成整棵树
  assert.equal(policy.needs('write_file', { path: 'other.md' }, false), true);
  assert.equal(policy.needs('write_file', { path: 'src/a.ts' }, false), true);

  // 显式 /allow write:*：* 不跨 /，只放行根级文件；apply_patch 主体为空，仍匹配现状
  const explicit = parseRule('write:*');
  assert.equal(explicit?.tool, 'write');
  assert.equal(explicit?.pattern, '*');
  const broad = new ApprovalPolicy('writes');
  broad.remember(explicit);
  assert.equal(broad.needs('write_file', { path: 'other.md' }, false), false);
  assert.equal(broad.needs('write_file', { path: 'src/a/b.ts' }, false), true);
  assert.equal(broad.needs('apply_patch', { patch: '--- a/x\n+++ b/x\n' }, false), false);

  // 用户显式输入 write:** 时，** 才跨目录放行嵌套路径
  const recursive = parseRule('write:**');
  assert.equal(recursive?.tool, 'write');
  assert.equal(recursive?.pattern, '**');
  const deep = new ApprovalPolicy('writes');
  deep.remember(recursive);
  assert.equal(deep.needs('write_file', { path: 'other.md' }, false), false);
  assert.equal(deep.needs('write_file', { path: 'src/a/b.ts' }, false), false);
});
