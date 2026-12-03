import type { Message } from '../types.ts';
import { complete } from '../llm/index.ts';
import { makeMessage } from '../session/session.ts';
import { shorten } from '../util/text.ts';
import type { AgentContext } from './loop.ts';

export interface CompactOptions {
  /** 自动预算触发时为 true：消息数少但单条体积过大时放宽保留窗口并允许裁剪超大工具输出 */
  force?: boolean;
}

/** 找出不会切断 tool_calls / tool 结果配对的安全切点 */
function findCut(messages: Message[], keep: number): number {
  let cut = Math.max(0, messages.length - keep);
  while (cut > 0 && cut < messages.length) {
    const m = messages[cut];
    if (m.role === 'tool' || (m.role === 'assistant' && m.toolCalls?.length)) cut += 1;
    else break;
  }
  return cut;
}

/** 兜底裁剪：把超长工具输出截断，防止消息数很少但单条工具输出撑爆上下文 */
export function truncateOversizedToolOutputs(
  messages: Message[],
  maxChars = 4000,
  keepChars = 2000,
): number {
  let trimmed = 0;
  for (const m of messages) {
    if (m.role === 'tool' && m.content.length > maxChars) {
      m.content = `${m.content.slice(0, keepChars)}\n…[上下文超限，工具输出已从 ${m.content.length} 字符裁剪]`;
      trimmed++;
    }
  }
  return trimmed;
}

export async function compactSession(ctx: AgentContext, options?: CompactOptions): Promise<string> {
  const { session, cfg } = ctx;
  const force = options?.force === true;
  const windows = force ? [10, 6, 4, 2, 1] : [10];

  let cut = 0;
  let older: Message[] = [];
  for (const keep of windows) {
    const candidateCut = findCut(session.messages, keep);
    const candidateOlder = session.messages.slice(0, candidateCut).filter((m) => m.role !== 'info');
    const minOlder = keep === 10 ? 3 : 1;
    if (candidateOlder.length >= minOlder) {
      cut = candidateCut;
      older = candidateOlder;
      break;
    }
  }

  if (older.length === 0) {
    if (force) {
      const trimmed = truncateOversizedToolOutputs(session.messages);
      if (trimmed > 0) {
        ctx.emit({ type: 'status', text: '已裁剪超长工具输出' });
        ctx.onSave?.();
        return `消息条数较少，已直接裁剪 ${trimmed} 条超长工具输出。`;
      }
    }
    return '上下文还很短，暂时不需要压缩。';
  }

  const transcript = older
    .map((m) => `[${m.role}${m.toolName ? ':' + m.toolName : ''}] ${shorten(m.content, 1200)}`)
    .join('\n');
  let summary = '';
  try {
    summary = await complete({
      cfg,
      systemPrompt: '你是上下文压缩助手。用中文写一份紧凑、信息完整的摘要：包含用户目标、已做出的代码改动、涉及的文件、运行过的命令与结果、尚未解决的问题和下一步。不要寒暄，不要编造。',
      messages: [makeMessage('user', `请压缩以下对话记录：\n\n${transcript.slice(0, 40_000)}`)],
      tools: [],
      signal: ctx.signal,
    });
  } catch (err) {
    if (ctx.signal?.aborted) throw err;
    if (force) {
      const trimmed = truncateOversizedToolOutputs(session.messages);
      if (trimmed > 0) {
        ctx.emit({ type: 'status', text: '摘要失败，已裁剪超长工具输出' });
        ctx.onSave?.();
        return `摘要生成失败，已兜底裁剪 ${trimmed} 条超长工具输出。`;
      }
    }
    // 摘要请求失败不能把历史丢了：保留原对话，让上层的预算检查给出可读错误
    ctx.emit({ type: 'status', text: '摘要生成失败，保留原对话' });
    return `摘要生成失败（${err instanceof Error ? err.message : String(err)}），未压缩，原对话完整保留。`;
  }
  if (!summary.trim()) {
    if (force) {
      const trimmed = truncateOversizedToolOutputs(session.messages);
      if (trimmed > 0) {
        ctx.emit({ type: 'status', text: '摘要为空，已裁剪超长工具输出' });
        ctx.onSave?.();
        return `摘要生成结果为空，已兜底裁剪 ${trimmed} 条超长工具输出。`;
      }
    }
    ctx.emit({ type: 'status', text: '摘要为空，保留原对话' });
    return '摘要生成结果为空，未压缩，原对话完整保留。';
  }
  const summaryMessage = makeMessage('user', `<context-summary>\n${summary}\n</context-summary>\n以上是之前对话的摘要，请据此继续。`);
  session.messages = [summaryMessage, ...session.messages.slice(cut)];
  ctx.emit({ type: 'status', text: '上下文已压缩' });
  ctx.onSave?.();
  return `已把 ${older.length} 条历史消息压缩为摘要，保留最近 ${session.messages.length - 1} 条。`;
}
