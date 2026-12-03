import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  cleanup, killLive, makeSandbox, readSessions, runCli, sseBody, startServer,
} from '../test-support/e2e/helpers.js';

const withSandbox = (t) => {
  const box = makeSandbox();
  t.after(() => {
    killLive();
    cleanup(box.root);
  });
  return box;
};

test('OpenAI SSE：增量拼成最终回答，请求体与落盘会话一致', { timeout: 30_000 }, async (t) => {
  const box = withSandbox(t);
  const srv = await startServer(() => ({
    body: sseBody([
      { choices: [{ delta: { content: '流' } }] },
      { choices: [{ delta: { content: '式输出' } }] },
      { choices: [{ finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2 } },
      '[DONE]',
    ]),
  }));
  t.after(() => srv.close());

  const result = await runCli([
    '--provider', 'openai', '--base-url', `${srv.url}/v1`, '--model', 'e2e-model',
    '--cwd', box.work, '-p', '讲个短句',
  ], box);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.timedOut, false);
  assert.match(result.stdout, /流式输出/);
  assert.ok(!result.stderr.includes('[error]'), result.stderr);

  assert.equal(srv.requests.length, 1);
  const req = srv.requests[0];
  assert.equal(req.url, '/v1/chat/completions');
  assert.equal(req.headers.authorization, undefined, '未配置密钥时不应凭空带上 Authorization');
  const sent = JSON.parse(req.body);
  assert.equal(sent.stream, true);
  assert.equal(sent.model, 'e2e-model');
  assert.equal(sent.messages.at(-1).content, '讲个短句');
  assert.ok(sent.tools.some((tool) => tool.function.name === 'read_file'), '工具定义应随请求发出');

  const session = readSessions(box.home)[0];
  const assistant = session.messages.filter((m) => m.role === 'assistant').at(-1);
  assert.equal(assistant.content, '流式输出');
  assert.equal(assistant.status, 'done');
  assert.ok(session.usage.input >= 3);
});

test('Anthropic SSE：流式文本 + 协议请求头与消息形状', { timeout: 30_000 }, async (t) => {
  const box = withSandbox(t);
  const srv = await startServer(() => ({
    body: sseBody([
      { type: 'message_start', message: { usage: { input_tokens: 5, output_tokens: 0 } } },
      { type: 'content_block_start', content_block: { type: 'text' } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Anthropic ' } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: '流式' } },
      { type: 'content_block_stop' },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
      { type: 'message_stop' },
    ]),
  }));
  t.after(() => srv.close());

  const result = await runCli([
    '--provider', 'anthropic', '--base-url', srv.url, '--model', 'claude-e2e',
    '--cwd', box.work, '-p', 'hi',
  ], box);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Anthropic 流式/);
  assert.ok(!result.stderr.includes('[error]'), result.stderr);

  const req = srv.requests[0];
  assert.equal(req.url, '/messages');
  assert.equal(req.headers['anthropic-version'], '2023-06-01');
  const sent = JSON.parse(req.body);
  assert.equal(sent.model, 'claude-e2e');
  assert.equal(sent.stream, true);
  assert.equal(sent.messages.at(-1).content.at(-1).text, 'hi');
  assert.deepEqual(sent.messages.at(-1).content.at(-1).cache_control, { type: 'ephemeral' });
});

test('Gemini SSE：模型路径编码 + 流式文本', { timeout: 30_000 }, async (t) => {
  const box = withSandbox(t);
  const srv = await startServer(() => ({
    body: sseBody([
      { candidates: [{ content: { parts: [{ text: 'Gemini ' }] } }] },
      { candidates: [{ content: { parts: [{ text: '流式' }] }, finishReason: 'STOP' }] },
      { usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2 } },
    ]),
  }));
  t.after(() => srv.close());

  const result = await runCli([
    '--provider', 'gemini', '--base-url', srv.url, '--model', 'gemini-e2e',
    '--cwd', box.work, '-p', 'hi',
  ], box);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Gemini 流式/);
  assert.ok(!result.stderr.includes('[error]'), result.stderr);

  const req = srv.requests[0];
  assert.equal(req.url, '/models/gemini-e2e:streamGenerateContent?alt=sse');
  const sent = JSON.parse(req.body);
  assert.equal(sent.contents.at(-1).parts.at(-1).text, 'hi');
  assert.ok(sent.systemInstruction.parts[0].text.length > 0);
});

test('OpenAI 工具调用回合：--yes 下真实执行 write_file，再请求一次拿到收尾文本', { timeout: 45_000 }, async (t) => {
  const box = withSandbox(t);
  const srv = await startServer((_req, count) => {
    if (count === 1) {
      return {
        body: sseBody([
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'write_file', arguments: '{"path":"e2e-http.txt","content":"from http"}' } }] } }] },
          { choices: [{ finish_reason: 'tool_calls' }] },
          '[DONE]',
        ]),
      };
    }
    return {
      body: sseBody([
        { choices: [{ delta: { content: '已写入' } }] },
        { choices: [{ finish_reason: 'stop' }] },
        '[DONE]',
      ]),
    };
  });
  t.after(() => srv.close());

  const result = await runCli([
    '--provider', 'openai', '--base-url', `${srv.url}/v1`, '--model', 'e2e-model',
    '--cwd', box.work, '--yes', '-p', '写一个文件',
  ], box);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.timedOut, false);
  assert.match(result.stderr, /\[tool\] write_file e2e-http\.txt/);
  assert.match(result.stdout, /已写入/);
  assert.equal(fs.readFileSync(path.join(box.work, 'e2e-http.txt'), 'utf8'), 'from http');

  assert.equal(srv.requests.length, 2, '工具结果应回填给模型再请求一次');
  assert.match(srv.requests[1].body, /"role":"tool"/);
  const tool = readSessions(box.home)[0].messages.find((m) => m.role === 'tool');
  assert.equal(tool.status, 'done');
});

test('API 鉴权失败：错误写 stderr，进程以 1 退出', { timeout: 30_000 }, async (t) => {
  const box = withSandbox(t);
  const srv = await startServer(() => ({
    status: 401,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ error: { message: 'invalid api key' } }),
  }));
  t.after(() => srv.close());

  const result = await runCli([
    '--provider', 'openai', '--base-url', `${srv.url}/v1`, '--model', 'e2e-model',
    '--cwd', box.work, '-p', 'hi',
  ], box);
  assert.equal(result.code, 1, result.stderr);
  assert.match(result.stderr, /\[error\] LLM 请求失败 \(HTTP 401\)/);
  assert.equal(result.stdout.trim(), '');
  const session = readSessions(box.home)[0];
  assert.ok(session.messages.some((m) => m.role === 'info' && m.content.includes('HTTP 401')));
});

test('非交互 spawn_agent + --yes：子 agent 写文件会创建共享快照', { timeout: 45_000 }, async (t) => {
  const box = withSandbox(t);
  let callCount = 0;
  const srv = await startServer((req) => {
    callCount++;
    const body = JSON.parse(req.body);
    const lastUser = [...body.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
    if (callCount === 1) {
      return {
        body: sseBody([
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'sub_1', function: { name: 'spawn_agent', arguments: '{"task":"创建 sub.txt 文件"}' } }] } }] },
          { choices: [{ finish_reason: 'tool_calls' }] },
          '[DONE]',
        ]),
      };
    }
    if (lastUser === '创建 sub.txt 文件') {
      return {
        body: sseBody([
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'w_1', function: { name: 'write_file', arguments: '{"path":"sub.txt","content":"from subagent"}' } }] } }] },
          { choices: [{ finish_reason: 'tool_calls' }] },
          '[DONE]',
        ]),
      };
    }
    if (body.messages.some((m) => m.role === 'tool' && m.tool_call_id === 'w_1')) {
      return {
        body: sseBody([
          { choices: [{ delta: { content: '子任务完成' } }] },
          { choices: [{ finish_reason: 'stop' }] },
          '[DONE]',
        ]),
      };
    }
    return {
      body: sseBody([
        { choices: [{ delta: { content: '主会话收尾' } }] },
        { choices: [{ finish_reason: 'stop' }] },
        '[DONE]',
      ]),
    };
  });
  t.after(() => srv.close());

  const result = await runCli([
    '--provider', 'openai', '--base-url', `${srv.url}/v1`, '--model', 'e2e-model',
    '--cwd', box.work, '--yes', '-p', '派发子任务',
  ], box);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(fs.readFileSync(path.join(box.work, 'sub.txt'), 'utf8'), 'from subagent');
  const session = readSessions(box.home)[0];
  const cpDir = path.join(box.home, 'checkpoints', session.id);
  assert.ok(fs.existsSync(cpDir) && fs.readdirSync(cpDir).length > 0, '子 agent 写操作应创建快照');
});
