import type { StreamEvent, ToolCall, Usage } from '../types.ts';
import { generateId } from '../util/text.ts';
import type { ChatRequest } from './index.ts';
import { fetchWithHint, httpError, readErrorDetail, sseEvents } from './sse.ts';
import { withRetry } from './retry.ts';

export type ApiMessage = Record<string, unknown>;

export function toApiMessages(systemPrompt: string, messages: ChatRequest['messages']): ApiMessage[] {
  const result: ApiMessage[] = [{ role: 'system', content: systemPrompt }];
  for (const m of messages) {
    if (m.role === 'info') continue;
    if (m.role === 'tool') {
      result.push({ role: 'tool', tool_call_id: m.toolCallId ?? '', content: m.content });
    } else if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      result.push({
        role: 'assistant',
        content: m.content || '',
        tool_calls: m.toolCalls.map((c) => ({
          id: c.id,
          type: 'function',
          function: { name: c.name, arguments: JSON.stringify(c.args) },
        })),
      });
    } else if (m.content) {
      result.push({ role: m.role, content: m.content });
    }
  }
  return result;
}

function buildBody(req: ChatRequest, minimal: boolean): string {
  const body: Record<string, unknown> = {
    model: req.cfg.model,
    messages: toApiMessages(req.systemPrompt, req.messages),
    stream: true,
  };
  if (req.tools.length > 0) {
    body.tools = req.tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
    body.tool_choice = 'auto';
  }
  if (!minimal) {
    body.temperature = 0.2;
    body.stream_options = { include_usage: true };
    if (req.cfg.maxTokens) body.max_tokens = req.cfg.maxTokens;
  }
  return JSON.stringify(body);
}

async function request(req: ChatRequest, minimal: boolean): Promise<Response> {
  const url = req.cfg.baseURL.replace(/\/+$/, '') + '/chat/completions';
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (req.cfg.apiKey) headers.authorization = `Bearer ${req.cfg.apiKey}`;
  const res = await fetchWithHint(url, { method: 'POST', headers, body: buildBody(req, minimal), signal: req.signal }, req.cfg.apiKey);
  if (!res.ok || !res.body) throw httpError(res, await readErrorDetail(res));
  return res;
}

interface PartialCall {
  id: string;
  name: string;
  args: string;
}

function finishCalls(calls: Map<number, PartialCall>): ToolCall[] {
  return [...calls.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, c]) => {
      let args: Record<string, unknown> = {};
      try {
        const parsed: unknown = c.args ? JSON.parse(c.args) : {};
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
      } catch {
        args = { _parseError: c.args };
      }
      return { id: c.id || `call_${index}_${generateId()}`, name: c.name, args };
    });
}

export async function* streamOpenAI(req: ChatRequest): AsyncGenerator<StreamEvent> {
  if (!req.cfg.baseURL) throw new Error('未配置 baseURL。请设置 FORGE_BASE_URL 或 ~/.forge/config.json');

  // 部分网关不支持 stream_options / temperature，400 时降级重发一次最小请求体
  const retryOpts = {
    signal: req.signal,
    onRetry: (attempt: number, max: number, reason: string) => req.onRetry?.(attempt, max, reason),
  };
  let res = await withRetry(() => request(req, false), retryOpts).catch((err: Error & { status?: number }) => {
    if (err.status === 400) return null;
    throw err;
  });
  if (!res) res = await withRetry(() => request(req, true), retryOpts);

  let finishReason = 'stop';
  let usage: Usage | null = null;
  const calls = new Map<number, PartialCall>();

  for await (const data of sseEvents(res.body as unknown as AsyncIterable<Uint8Array>, req.signal)) {
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(data) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (json.usage && typeof json.usage === 'object') {
      const u = json.usage as { prompt_tokens?: number; completion_tokens?: number };
      usage = { input: u.prompt_tokens ?? 0, output: u.completion_tokens ?? 0 };
    }
    const choices = json.choices as Array<Record<string, unknown>> | undefined;
    const choice = choices?.[0];
    if (!choice) continue;
    if (typeof choice.finish_reason === 'string') finishReason = choice.finish_reason;
    const delta = choice.delta as Record<string, unknown> | undefined;
    if (!delta) continue;
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
      yield { type: 'reasoning', delta: delta.reasoning_content };
    }
    if (typeof delta.content === 'string' && delta.content) {
      yield { type: 'text', delta: delta.content };
    }
    const deltas = delta.tool_calls as Array<Record<string, unknown>> | undefined;
    if (Array.isArray(deltas)) {
      for (const tc of deltas) {
        const index = typeof tc.index === 'number' ? tc.index : 0;
        const current = calls.get(index) ?? { id: '', name: '', args: '' };
        if (typeof tc.id === 'string') current.id = tc.id;
        const fn = tc.function as Record<string, unknown> | undefined;
        if (fn) {
          if (typeof fn.name === 'string') current.name += fn.name;
          if (typeof fn.arguments === 'string') current.args += fn.arguments;
        }
        calls.set(index, current);
      }
    }
  }

  for (const call of finishCalls(calls)) yield { type: 'tool_call', call };
  if (usage) yield { type: 'usage', usage };
  yield { type: 'done', finishReason };
}
