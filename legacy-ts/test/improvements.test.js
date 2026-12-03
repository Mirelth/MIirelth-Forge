import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { escapeCmdArg, spawnCrossPlatform } from '../dist/util/winspawn.js';
import { executeTool } from '../dist/tools/index.js';
import { GLOBAL_LOCK, withPathLocks } from '../dist/tools/locks.js';
import { findAllFuzzy } from '../dist/tools/patch.js';
import { editFileTool } from '../dist/tools/fs.js';
import { estimateToolsTokens } from '../dist/agent/tokens.js';
import { compactSession, truncateOversizedToolOutputs } from '../dist/agent/compact.js';
import { ApprovalPolicy } from '../dist/agent/approval.js';
import { loadConfig } from '../dist/config/config.js';
import { createSession, deleteSession, isValidSessionId, loadSession, makeMessage, SessionSaver } from '../dist/session/session.js';
import { buildAnthropicBody, streamAnthropic, toAnthropicMessages } from '../dist/llm/anthropic.js';
import { buildGeminiBody, streamGemini, toGeminiContents } from '../dist/llm/gemini.js';
import { streamOpenAI } from '../dist/llm/openai.js';
import { serveSse } from '../dist/cli/selftest/harness.js';
import { TOOL_DEFINITIONS } from '../dist/tools/index.js';

function withTemp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-improve-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return root;
}

test('winspawn：Windows .cmd 元字符参数完整透传且不执行注入命令', async (t) => {
  if (process.platform !== 'win32') {
    assert.equal(escapeCmdArg('a&b'), '"a&b"');
    return;
  }
  const root = withTemp(t);
  const js = path.join(root, 'echo.cjs');
  const cmd = path.join(root, 'run.cmd');
  const pwned = path.join(root, 'pwned.txt');
  fs.writeFileSync(js, 'console.log(JSON.stringify(process.argv.slice(2)));');
  fs.writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`);

  const args = ['--flag', 'hello world', `a&echo x>${pwned}`, 'x|y', 'foo=bar'];
  const child = spawnCrossPlatform(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const stdout = await new Promise((resolve, reject) => {
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(`exit ${code}: ${err}`));
      else resolve(out.trim());
    });
  });

  assert.deepEqual(JSON.parse(stdout), args);
  assert.equal(fs.existsSync(pwned), false, '不得触发 cmd 元字符命令注入');
});

test('快照与写锁顺序：beforeRun 快照必须在持有锁之后拍摄', async (t) => {
  const root = withTemp(t);
  const cfg = loadConfig({ provider: 'mock', cwd: root, dataDir: path.join(root, 'home') });
  const events = [];

  const globalTask = withPathLocks([GLOBAL_LOCK], async () => {
    events.push('global-start');
    await new Promise((r) => setTimeout(r, 30));
    events.push('global-end');
  });
  await new Promise((r) => setTimeout(r, 5));

  const writeTask = executeTool('write_file', { path: 'a.txt', content: 'ok' }, cfg, undefined, {
    beforeRun: () => events.push('snapshot-taken'),
  });
  await Promise.all([globalTask, writeTask]);

  assert.deepEqual(events, ['global-start', 'global-end', 'snapshot-taken']);
});

test('模糊匹配歧义检测：多处命中拒绝静默替换，replace_all=true 全部替换', (t) => {
  const root = withTemp(t);
  const cfg = loadConfig({ provider: 'mock', cwd: root, dataDir: path.join(root, 'home') });
  const file = path.join(root, 'dup-fuzzy.ts');
  const original = 'if (ok) {\n    return 1;\n}\nif (ok) {\n      return 1;\n}\n';
  fs.writeFileSync(file, original);

  const needle = 'if (ok) {\n  return 1;\n}';
  const hits = findAllFuzzy(original, needle);
  assert.equal(hits.length, 2);

  const rejected = editFileTool({ path: 'dup-fuzzy.ts', old_str: needle, new_str: 'if (ok) {\n  return 2;\n}' }, cfg);
  assert.equal(rejected.ok, false);
  assert.match(rejected.output, /模糊匹配.*出现 2 次/);
  assert.equal(fs.readFileSync(file, 'utf8'), original);

  const replaced = editFileTool({
    path: 'dup-fuzzy.ts',
    old_str: needle,
    new_str: 'if (ok) {\n  return 2;\n}',
    replace_all: true,
  }, cfg);
  assert.equal(replaced.ok, true, replaced.output);
  assert.equal(fs.readFileSync(file, 'utf8'), 'if (ok) {\n  return 2;\n}\nif (ok) {\n  return 2;\n}\n');
});

test('上下文预算与压缩兜底：计入工具定义，消息少但输出超长时 force 压缩可裁剪', async (t) => {
  const root = withTemp(t);
  const cfg = loadConfig({ provider: 'mock', cwd: root, dataDir: path.join(root, 'home') });
  assert.ok(estimateToolsTokens(TOOL_DEFINITIONS) > 100);

  const session = createSession(root);
  session.messages.push(
    makeMessage('user', '查看日志'),
    makeMessage('assistant', '', { toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'log.txt' } }] }),
    makeMessage('tool', 'X'.repeat(12_000), { toolCallId: 'c1', toolName: 'read_file' }),
  );
  const ctx = {
    cfg,
    session,
    emit: () => {},
    confirm: async () => 'yes',
    approval: new ApprovalPolicy('never'),
  };

  // 非 force（手工 /compact 默认窗口 keep=10）保持原样不误压短对话
  const normal = await compactSession(ctx);
  assert.match(normal, /不需要压缩/);

  // force=true 且没有可用远端摘要或消息过短时，会裁剪超大工具输出
  const trimmed = truncateOversizedToolOutputs([makeMessage('tool', 'Y'.repeat(8000), { toolName: 'bash' })]);
  assert.equal(trimmed, 1);

  const forced = await compactSession(ctx, { force: true });
  assert.match(forced, /压缩|裁剪/);
  const afterChars = session.messages.reduce((n, m) => n + m.content.length, 0);
  assert.ok(afterChars < 12_000, `期望总字符显著缩小，实际 ${afterChars}`);
});

test('LLM 协议：reasoning 透出、Anthropic thinking 回传、Gemini thoughtSignature 与 maxTokens', async (t) => {
  const root = withTemp(t);

  // OpenAI reasoning_content
  const oaiSrv = await serveSse([
    JSON.stringify({ choices: [{ delta: { reasoning_content: '思考中' } }] }),
    JSON.stringify({ choices: [{ delta: { content: '答案' } }] }),
    JSON.stringify({ choices: [{ finish_reason: 'stop' }] }),
    '[DONE]',
  ]);
  t.after(() => oaiSrv.close());
  const oaiEvents = [];
  for await (const ev of streamOpenAI({
    cfg: loadConfig({ provider: 'openai', baseURL: oaiSrv.url, apiKey: 'k', maxTokens: 4096, cwd: root, dataDir: path.join(root, 'h1') }),
    systemPrompt: 'sys',
    messages: [makeMessage('user', 'hi')],
    tools: [],
  })) oaiEvents.push(ev);
  assert.equal(oaiEvents.find((e) => e.type === 'reasoning')?.delta, '思考中');
  assert.equal(JSON.parse(oaiSrv.body()).max_tokens, 4096);

  // Anthropic thinking_delta + signature_delta + round-trip + maxTokens
  const antSrv = await serveSse([
    JSON.stringify({ type: 'content_block_start', content_block: { type: 'thinking' } }),
    JSON.stringify({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '想一想' } }),
    JSON.stringify({ type: 'content_block_delta', delta: { type: 'signature_delta', signature: 'sig_abc' } }),
    JSON.stringify({ type: 'content_block_stop' }),
    JSON.stringify({ type: 'content_block_start', content_block: { type: 'text' } }),
    JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: '结论' } }),
    JSON.stringify({ type: 'content_block_stop' }),
    JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }),
  ]);
  t.after(() => antSrv.close());
  const antEvents = [];
  for await (const ev of streamAnthropic({
    cfg: loadConfig({ provider: 'anthropic', baseURL: antSrv.url, apiKey: 'k', maxTokens: 16384, cwd: root, dataDir: path.join(root, 'h2') }),
    systemPrompt: 'sys',
    messages: [makeMessage('user', 'hi')],
    tools: [],
  })) antEvents.push(ev);
  assert.equal(antEvents.find((e) => e.type === 'reasoning' && e.delta)?.delta, '想一想');
  assert.equal(antEvents.find((e) => e.type === 'reasoning' && e.signature)?.signature, 'sig_abc');
  assert.equal(JSON.parse(buildAnthropicBody({
    cfg: loadConfig({ provider: 'anthropic', baseURL: antSrv.url, apiKey: 'k', maxTokens: 16384, cwd: root, dataDir: path.join(root, 'h2') }),
    systemPrompt: 'sys',
    messages: [makeMessage('user', 'hi')],
    tools: [],
  })).max_tokens, 16384);
  const antRoundTrip = toAnthropicMessages([
    makeMessage('user', 'q'),
    makeMessage('assistant', 'a', { reasoning: '想一想', thinkingSignature: 'sig_abc' }),
  ]);
  assert.equal(antRoundTrip[1].content[0].type, 'thinking');
  assert.equal(antRoundTrip[1].content[0].signature, 'sig_abc');

  // Gemini thought:true + thoughtSignature + maxOutputTokens
  const gemSrv = await serveSse([
    JSON.stringify({ candidates: [{ content: { parts: [{ thought: true, text: '推理过程' }] } }] }),
    JSON.stringify({
      candidates: [{
        content: {
          parts: [{
            functionCall: { name: 'read_file', args: { path: 'a.ts' } },
            thoughtSignature: 'gsig_123',
          }],
        },
        finishReason: 'STOP',
      }],
    }),
  ]);
  t.after(() => gemSrv.close());
  const gemEvents = [];
  for await (const ev of streamGemini({
    cfg: loadConfig({ provider: 'gemini', baseURL: gemSrv.url, apiKey: 'k', maxTokens: 2048, cwd: root, dataDir: path.join(root, 'h3') }),
    systemPrompt: 'sys',
    messages: [makeMessage('user', 'hi')],
    tools: [],
  })) gemEvents.push(ev);
  assert.equal(gemEvents.find((e) => e.type === 'reasoning')?.delta, '推理过程');
  assert.equal(gemEvents.filter((e) => e.type === 'text').length, 0, 'thought=true 不得混入普通 text');
  const gemCall = gemEvents.find((e) => e.type === 'tool_call')?.call;
  assert.equal(gemCall?.thoughtSignature, 'gsig_123');
  const gemRoundTrip = toGeminiContents([
    makeMessage('user', 'q'),
    makeMessage('assistant', '', { toolCalls: [gemCall] }),
  ]);
  assert.equal(gemRoundTrip[1].parts[0].thoughtSignature, 'gsig_123');
  assert.equal(JSON.parse(buildGeminiBody({
    cfg: loadConfig({ provider: 'gemini', baseURL: gemSrv.url, apiKey: 'k', maxTokens: 2048, cwd: root, dataDir: path.join(root, 'h3') }),
    systemPrompt: 'sys',
    messages: [makeMessage('user', 'hi')],
    tools: [],
  })).generationConfig.maxOutputTokens, 2048);
});

test('SessionSaver 防抖合并写盘 + 会话 ID 路径穿越拦截', async (t) => {
  const root = withTemp(t);
  const dataDir = path.join(root, 'home');
  const session = createSession(root);
  const saver = new SessionSaver(dataDir, () => session, 30);

  saver.schedule();
  saver.schedule();
  saver.schedule();
  const target = path.join(dataDir, 'sessions', `${session.id}.json`);
  assert.equal(fs.existsSync(target), false, '防抖期内不应立即多次写盘');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(fs.existsSync(target), true, '防抖结束后应落盘');

  session.messages.push(makeMessage('user', 'flush now'));
  saver.schedule();
  saver.flush();
  const loaded = loadSession(dataDir, session.id);
  assert.equal(loaded?.messages.length, 1);

  assert.equal(isValidSessionId('../evil'), false);
  assert.equal(isValidSessionId('a/b'), false);
  assert.equal(loadSession(dataDir, '../evil'), null);
  assert.equal(deleteSession(dataDir, '../evil'), false);
});
