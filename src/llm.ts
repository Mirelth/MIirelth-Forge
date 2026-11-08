import type { Config, Message, StreamEvent, ToolCall, ToolDefinition, Usage } from './types.ts';
import { generateId, sleep } from './util.ts';

export interface ChatRequest {
  cfg: Config;
  systemPrompt: string;
  messages: Message[];
  tools: ToolDefinition[];
  signal?: AbortSignal;
}

type ApiMessage = Record<string, unknown>;

export function toApiMessages(systemPrompt: string, messages: Message[]): ApiMessage[] {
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
  }
  return JSON.stringify(body);
}

async function request(req: ChatRequest, minimal: boolean): Promise<Response> {
  const url = req.cfg.baseURL.replace(/\/+$/, '') + '/chat/completions';
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (req.cfg.apiKey) headers.authorization = `Bearer ${req.cfg.apiKey}`;
  const res = await fetch(url, { method: 'POST', headers, body: buildBody(req, minimal), signal: req.signal });
  if (!res.ok || !res.body) {
    let detail = '';
    try {
      detail = (await res.text()).slice(0, 600).replace(/sk-[\w-]{8,}/g, 'sk-***');
    } catch {
      detail = '无法读取响应';
    }
    const err = new Error(`LLM 请求失败 (HTTP ${res.status}): ${detail || res.statusText}`);
    (err as Error & { status?: number }).status = res.status;
    throw err;
  }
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

export async function* streamChat(req: ChatRequest): AsyncGenerator<StreamEvent> {
  if (req.cfg.provider === 'mock') {
    yield* mockStream(req);
    return;
  }
  if (!req.cfg.baseURL) throw new Error('未配置 baseURL。请设置 FORGE_BASE_URL 或 ~/.forge/config.json');

  let res = await request(req, false).catch((err: Error & { status?: number }) => {
    if (err.status === 400) return null;
    throw err;
  });
  if (!res) res = await request(req, true);

  const body = res.body as unknown as AsyncIterable<Uint8Array>;
  const decoder = new TextDecoder();
  let buffer = '';
  let finishReason = 'stop';
  let usage: Usage | null = null;
  const calls = new Map<number, PartialCall>();

  for await (const chunk of body) {
    if (req.signal?.aborted) throw new Error('已取消');
    buffer += decoder.decode(chunk, { stream: true });
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      const line = buffer.slice(0, newline).replace(/\r$/, '');
      buffer = buffer.slice(newline + 1);
      if (line.startsWith('data:')) {
        const data = line.slice(5).trim();
        if (data && data !== '[DONE]') {
          let json: Record<string, unknown> | null = null;
          try {
            json = JSON.parse(data) as Record<string, unknown>;
          } catch {
            json = null;
          }
          if (json) {
            if (json.usage && typeof json.usage === 'object') {
              const u = json.usage as { prompt_tokens?: number; completion_tokens?: number };
              usage = { input: u.prompt_tokens ?? 0, output: u.completion_tokens ?? 0 };
            }
            const choices = json.choices as Array<Record<string, unknown>> | undefined;
            const choice = choices?.[0];
            if (choice) {
              if (typeof choice.finish_reason === 'string') finishReason = choice.finish_reason;
              const delta = choice.delta as Record<string, unknown> | undefined;
              if (delta) {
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
            }
          }
        }
      }
      newline = buffer.indexOf('\n');
    }
  }

  for (const call of finishCalls(calls)) yield { type: 'tool_call', call };
  if (usage) yield { type: 'usage', usage };
  yield { type: 'done', finishReason };
}

/** 非流式补全（用于会话压缩），复用流式接口避免第二套协议实现 */
export async function complete(req: ChatRequest): Promise<string> {
  let text = '';
  for await (const ev of streamChat({ ...req, tools: [] })) {
    if (ev.type === 'text') text += ev.delta;
  }
  return text.trim();
}

async function* emitText(text: string, signal?: AbortSignal): AsyncGenerator<StreamEvent> {
  const chunks = text.match(/.{1,12}/gs) ?? [];
  for (const chunk of chunks) {
    if (signal?.aborted) throw new Error('已取消');
    await sleep(12);
    yield { type: 'text', delta: chunk };
  }
}

/** 内置离线模型：不联网也能完整演示流式输出与工具调用链路 */
async function* mockStream(req: ChatRequest): AsyncGenerator<StreamEvent> {
  const lastUser = [...req.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
  const lastTool = [...req.messages].reverse().find((m) => m.role === 'tool');
  if (req.tools.length === 0) {
    yield* emitText('这是离线 mock 模型生成的会话摘要，用于压缩上下文。', req.signal);
    yield { type: 'usage', usage: { input: 0, output: 0 } };
    yield { type: 'done', finishReason: 'stop' };
    return;
  }
  if (lastTool) {
    yield* emitText(
      `已完成检查。工具返回了 ${lastTool.content.split('\n').length} 行信息，这是本地 mock 模型的演示回复（未调用任何真实模型）。\n\n可以输入 /help 查看命令，或配置 FORGE_API_KEY 接入真实模型。`,
      req.signal,
    );
    yield { type: 'usage', usage: { input: 128, output: 64 } };
    yield { type: 'done', finishReason: 'stop' };
    return;
  }

  yield* emitText('我先在项目里看一下，再回答。\n', req.signal);
  let call: ToolCall;
  if (/写入|创建文件|selftest|write/i.test(lastUser)) {
    call = { id: 'call_' + generateId(), name: 'write_file', args: { path: 'forge-selftest.txt', content: 'hello from forge\n' } };
  } else if (/读取|查看文件|read/i.test(lastUser)) {
    call = { id: 'call_' + generateId(), name: 'read_file', args: { path: 'package.json' } };
  } else if (/运行|命令|bash|run/i.test(lastUser)) {
    call = { id: 'call_' + generateId(), name: 'bash', args: { command: 'node -v' } };
  } else {
    call = { id: 'call_' + generateId(), name: 'list_dir', args: { path: '.' } };
  }
  yield { type: 'tool_call', call };
  yield { type: 'usage', usage: { input: 96, output: 32 } };
  yield { type: 'done', finishReason: 'tool_calls' };
}
