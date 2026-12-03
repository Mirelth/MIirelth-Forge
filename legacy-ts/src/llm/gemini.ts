import type { Message, StreamEvent, ToolCall, Usage } from '../types.ts';
import { generateId } from '../util/text.ts';
import type { ChatRequest } from './index.ts';
import { fetchWithHint, httpError, readErrorDetail, sseEvents } from './sse.ts';
import { withRetry } from './retry.ts';

type Part = Record<string, unknown>;
type Content = { role: 'user' | 'model'; parts: Part[] };

function textParts(text: string): Part[] {
  return text ? [{ text }] : [];
}

/** Gemini 用 user/model 两种角色，工具结果是带 functionResponse 的 user turn */
export function toGeminiContents(messages: Message[]): Content[] {
  const contents: Content[] = [];
  let pendingResults: Part[] = [];

  const push = (role: 'user' | 'model', parts: Part[]): void => {
    if (parts.length === 0) return;
    const last = contents.at(-1);
    if (last && last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts: [...parts] });
  };

  const flushResults = (): void => {
    if (pendingResults.length === 0) return;
    push('user', pendingResults);
    pendingResults = [];
  };

  for (const m of messages) {
    if (m.role === 'info' || m.role === 'system') continue;
    if (m.role === 'tool') {
      pendingResults.push({
        functionResponse: {
          name: m.toolName ?? 'unknown',
          response: { output: m.content || '(无输出)' },
        },
      });
      continue;
    }
    flushResults();
    if (m.role === 'assistant') {
      const parts: Part[] = textParts(m.content);
      for (const call of m.toolCalls ?? []) {
        const part: Part = { functionCall: { name: call.name, args: call.args } };
        if (call.thoughtSignature) part.thoughtSignature = call.thoughtSignature;
        parts.push(part);
      }
      push('model', parts);
      continue;
    }
    push('user', textParts(m.content));
  }
  flushResults();
  return contents;
}

export function buildGeminiBody(req: ChatRequest): string {
  const generationConfig: Record<string, unknown> = { temperature: 0.2 };
  if (req.cfg.maxTokens) generationConfig.maxOutputTokens = req.cfg.maxTokens;
  const body: Record<string, unknown> = {
    systemInstruction: { parts: [{ text: req.systemPrompt }] },
    contents: toGeminiContents(req.messages),
    generationConfig,
  };
  if (req.tools.length > 0) {
    body.tools = [{
      functionDeclarations: req.tools.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      })),
    }];
  }
  return JSON.stringify(body);
}

async function request(req: ChatRequest): Promise<Response> {
  const base = req.cfg.baseURL.replace(/\/+$/, '');
  const url = `${base}/models/${encodeURIComponent(req.cfg.model)}:streamGenerateContent?alt=sse`;
  const res = await fetchWithHint(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': req.cfg.apiKey },
    body: buildGeminiBody(req),
    signal: req.signal,
  }, req.cfg.apiKey);
  if (!res.ok || !res.body) throw httpError(res, await readErrorDetail(res));
  return res;
}

export async function* streamGemini(req: ChatRequest): AsyncGenerator<StreamEvent> {
  if (!req.cfg.baseURL) throw new Error('未配置 baseURL。请设置 FORGE_BASE_URL 或 ~/.forge/config.json');
  const res = await withRetry(() => request(req), {
    signal: req.signal,
    onRetry: (attempt, max, reason) => req.onRetry?.(attempt, max, reason),
  });

  let usage: Usage | null = null;
  let finishReason = 'stop';
  const calls: ToolCall[] = [];
  let index = 0;

  for await (const data of sseEvents(res.body as unknown as AsyncIterable<Uint8Array>, req.signal)) {
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(data) as Record<string, unknown>;
    } catch {
      continue;
    }
    const meta = json.usageMetadata as { promptTokenCount?: number; candidatesTokenCount?: number } | undefined;
    if (meta) usage = { input: meta.promptTokenCount ?? 0, output: meta.candidatesTokenCount ?? 0 };

    const candidates = json.candidates as Array<Record<string, unknown>> | undefined;
    const candidate = candidates?.[0];
    if (!candidate) continue;
    if (typeof candidate.finishReason === 'string') finishReason = candidate.finishReason;

    const content = candidate.content as { parts?: Part[] } | undefined;
    for (const part of content?.parts ?? []) {
      if (part.thought === true && typeof part.text === 'string' && part.text) {
        yield { type: 'reasoning', delta: part.text };
      } else if (typeof part.text === 'string' && part.text) {
        yield { type: 'text', delta: part.text };
      }
      const fn = part.functionCall as { name?: string; args?: unknown } | undefined;
      if (fn?.name) {
        const args = fn.args && typeof fn.args === 'object' && !Array.isArray(fn.args)
          ? (fn.args as Record<string, unknown>)
          : {};
        const thoughtSignature = typeof part.thoughtSignature === 'string' ? part.thoughtSignature : undefined;
        // Gemini 不返回调用 id，这里合成一个稳定 id 供 tool_result 配对
        calls.push({
          id: `call_${index++}_${generateId()}`,
          name: fn.name,
          args,
          ...(thoughtSignature ? { thoughtSignature } : {}),
        });
      }
    }
  }

  for (const call of calls) yield { type: 'tool_call', call };
  if (usage) yield { type: 'usage', usage };
  yield { type: 'done', finishReason };
}
