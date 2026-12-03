// 自检 suite：流式协议适配与重试

import http from 'node:http';
import path from 'node:path';
import { loadConfig } from '../../../config/config.ts';
import type { Config } from '../../../types.ts';
import { makeMessage } from '../../../session/session.ts';
import { streamChat } from '../../../llm/index.ts';
import { isRetryable, parseRetryAfter, withRetry } from '../../../llm/retry.ts';
import { TOOL_DEFINITIONS } from '../../../tools/index.ts';
import type { Harness } from '../harness.ts';
import { serveSse } from '../harness.ts';

export async function protocolRetryChecks(h: Harness): Promise<void> {
  const { tmp, check } = h;
  // ---- 协议适配：本地 SSE 服务器模拟三家形状 ----
  const collect = async (cfg: Config): Promise<{ text: string; calls: Array<{ name: string; args: Record<string, unknown> }>; usage: { input: number; output: number } | null }> => {
    let text = '';
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    let usage: { input: number; output: number } | null = null;
    for await (const ev of streamChat({
      cfg,
      systemPrompt: 'sys',
      messages: [makeMessage('user', 'hi')],
      tools: TOOL_DEFINITIONS,
    })) {
      if (ev.type === 'text') text += ev.delta;
      else if (ev.type === 'tool_call') calls.push({ name: ev.call.name, args: ev.call.args });
      else if (ev.type === 'usage') usage = ev.usage;
    }
    return { text, calls, usage };
  };
  const protocolCfg = (provider: string, baseURL: string): Config =>
    loadConfig({ provider, baseURL, apiKey: 'test-key', dataDir: path.join(tmp, 'home-proto'), cwd: tmp });

  const openaiSrv = await serveSse([
    JSON.stringify({ choices: [{ delta: { content: '你好' } }] }),
    JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'read_file', arguments: '{"path":' } }] } }] }),
    JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] } }] }),
    JSON.stringify({ choices: [{ finish_reason: 'tool_calls' }], usage: { prompt_tokens: 7, completion_tokens: 3 } }),
    '[DONE]',
  ]);
  const openaiOut = await collect(protocolCfg('openai', openaiSrv.url));
  await openaiSrv.close();
  check('协议：OpenAI 兼容流式拼装',
    openaiOut.text === '你好' && openaiOut.calls[0]?.name === 'read_file'
    && openaiOut.calls[0]?.args.path === 'a.txt' && openaiOut.usage?.input === 7, JSON.stringify(openaiOut));

  const anthropicSrv = await serveSse([
    JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 11, output_tokens: 0 } } }),
    JSON.stringify({ type: 'content_block_start', content_block: { type: 'text' } }),
    JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: '看' } }),
    JSON.stringify({ type: 'content_block_stop' }),
    JSON.stringify({ type: 'content_block_start', content_block: { type: 'tool_use', id: 'tu_1', name: 'read_file' } }),
    JSON.stringify({ type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{"path":"a.txt"}' } }),
    JSON.stringify({ type: 'content_block_stop' }),
    JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } }),
  ]);
  const anthropicOut = await collect(protocolCfg('anthropic', anthropicSrv.url));
  const anthropicBody = anthropicSrv.body();
  await anthropicSrv.close();
  check('协议：Anthropic 流式拼装',
    anthropicOut.text === '看' && anthropicOut.calls[0]?.name === 'read_file'
    && anthropicOut.calls[0]?.args.path === 'a.txt' && anthropicOut.usage?.input === 11, JSON.stringify(anthropicOut));
  check('协议：Anthropic 请求带 cache_control 与 input_schema',
    anthropicBody.includes('"cache_control":{"type":"ephemeral"}') && anthropicBody.includes('"input_schema"'), anthropicBody.slice(0, 200));

  const geminiSrv = await serveSse([
    JSON.stringify({ candidates: [{ content: { parts: [{ text: '看' }] } }] }),
    JSON.stringify({ candidates: [{ content: { parts: [{ functionCall: { name: 'read_file', args: { path: 'a.txt' } } }] }, finishReason: 'STOP' }] }),
    JSON.stringify({ usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4 } }),
  ]);
  const geminiOut = await collect(protocolCfg('gemini', geminiSrv.url));
  await geminiSrv.close();
  check('协议：Gemini 流式拼装',
    geminiOut.text === '看' && geminiOut.calls[0]?.name === 'read_file'
    && geminiOut.calls[0]?.args.path === 'a.txt' && geminiOut.usage?.input === 9, JSON.stringify(geminiOut));

  // ---- 重试 ----
  const retryDelays: number[] = [];
  let retryCalls = 0;
  const flaky = await withRetry(async () => {
    retryCalls++;
    if (retryCalls < 3) throw Object.assign(new Error('429'), { status: 429 });
    return 'ok';
  }, { sleepFn: async (ms) => { retryDelays.push(ms); }, baseDelayMs: 500 });
  check('重试：429 退避后成功', flaky === 'ok' && retryCalls === 3, `${retryCalls} 次`);
  check('重试：退避按指数增长', retryDelays.length === 2 && retryDelays[0] >= 500 && retryDelays[1] >= 1000, JSON.stringify(retryDelays));

  let authCalls = 0;
  let authStatus: number | undefined;
  try {
    await withRetry(async () => {
      authCalls++;
      throw Object.assign(new Error('401'), { status: 401 });
    }, { sleepFn: async () => {} });
  } catch (err) {
    authStatus = (err as { status?: number }).status;
  }
  check('重试：401 不重试', authCalls === 1 && authStatus === 401, `${authCalls} 次`);

  const afterDelays: number[] = [];
  await withRetry(async () => {
    throw Object.assign(new Error('429'), { status: 429, retryAfterMs: 3000 });
  }, { attempts: 2, sleepFn: async (ms) => { afterDelays.push(ms); }, baseDelayMs: 1 }).catch(() => {});
  check('重试：遵守 Retry-After', afterDelays[0] >= 3000, JSON.stringify(afterDelays));
  check('重试：Retry-After 支持秒数与 HTTP 日期',
    parseRetryAfter('2') === 2000 && (parseRetryAfter(new Date(Date.now() + 5000).toUTCString()) ?? 0) > 3000);
  check('重试：5xx 可重试、4xx 不可', isRetryable({ status: 503 }) && !isRetryable({ status: 404 }) && !isRetryable({ status: 422 }));

  let flakyHits = 0;
  const flakyServer = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      flakyHits++;
      if (flakyHits === 1) {
        res.writeHead(429, { 'retry-after': '0' });
        res.end('rate limited');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise<void>((resolve) => flakyServer.listen(0, '127.0.0.1', resolve));
  const flakyPort = (flakyServer.address() as { port: number }).port;
  let retryNotices = 0;
  let flakyText = '';
  for await (const ev of streamChat({
    cfg: loadConfig({ provider: 'openai', baseURL: `http://127.0.0.1:${flakyPort}`, apiKey: 'k', dataDir: path.join(tmp, 'home-retry'), cwd: tmp }),
    systemPrompt: 's',
    messages: [makeMessage('user', 'hi')],
    tools: [],
    onRetry: () => { retryNotices++; },
  })) {
    if (ev.type === 'text') flakyText += ev.delta;
  }
  await new Promise<void>((resolve) => flakyServer.close(() => resolve()));
  check('重试：真实请求 429 后自动恢复', flakyText === 'ok' && flakyHits === 2 && retryNotices === 1, `hits=${flakyHits} notices=${retryNotices}`);
}
