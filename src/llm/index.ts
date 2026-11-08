import type { Message, StreamEvent, ToolDefinition } from '../types.ts';
import type { Config } from '../types.ts';
import { streamAnthropic } from './anthropic.ts';
import { streamGemini } from './gemini.ts';
import { streamMock } from './mock.ts';
import { streamOpenAI } from './openai.ts';

/** 一次对话请求的完整输入；所有协议适配器共用这一个形状 */
export interface ChatRequest {
  cfg: Config;
  systemPrompt: string;
  messages: Message[];
  tools: ToolDefinition[];
  signal?: AbortSignal;
  /** 重试发生时通知界面，例如「重试 (2/4)：HTTP 429」 */
  onRetry?: (attempt: number, max: number, reason: string) => void;
}

export type ApiMessage = Record<string, unknown>;

/** 按 provider / protocol 选择协议适配器，对外只暴露这一个入口 */
export async function* streamChat(req: ChatRequest): AsyncGenerator<StreamEvent> {
  switch (req.cfg.protocol) {
    case 'mock':
      yield* streamMock(req);
      return;
    case 'anthropic':
      yield* streamAnthropic(req);
      return;
    case 'gemini':
      yield* streamGemini(req);
      return;
    default:
      yield* streamOpenAI(req);
  }
}

/** 非流式补全（用于会话压缩），复用流式接口避免第二套协议实现 */
export async function complete(req: ChatRequest): Promise<string> {
  let text = '';
  for await (const ev of streamChat({ ...req, tools: [] })) {
    if (ev.type === 'text') text += ev.delta;
  }
  return text.trim();
}
