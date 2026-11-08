import type {
  AgentEvent,
  ApprovalAnswer,
  ApprovalRequest,
  Config,
  Message,
  Session,
  ToolCall,
} from './types.ts';
import { complete, streamChat } from './llm.ts';
import { TOOL_DEFINITIONS, buildApprovalRequest, executeTool } from './tools.ts';
import { buildSystemPrompt } from './prompt.ts';
import { makeMessage } from './session.ts';
import { shorten, truncateOutput } from './util.ts';

export interface AgentContext {
  cfg: Config;
  session: Session;
  emit: (event: AgentEvent) => void;
  confirm: (request: ApprovalRequest) => Promise<ApprovalAnswer>;
  signal?: AbortSignal;
  /** 每次会话状态变化后触发，用于持久化 */
  onSave?: () => void;
}

export function toolDetail(call: ToolCall): string {
  const args = call.args;
  for (const key of ['path', 'command', 'pattern']) {
    if (typeof args[key] === 'string') return String(args[key]);
  }
  return shorten(JSON.stringify(args), 90);
}

function needsApproval(name: string, cfg: Config, alwaysApproved: boolean): boolean {
  if (cfg.approval === 'never' || alwaysApproved) return false;
  if (cfg.approval === 'all') return true;
  const tool = TOOL_DEFINITIONS.find((t) => t.name === name);
  return tool ? !tool.readOnly : true;
}

function push(ctx: AgentContext, message: Message): Message {
  ctx.session.messages.push(message);
  ctx.emit({ type: 'message', message });
  ctx.onSave?.();
  return message;
}

function update(ctx: AgentContext, message: Message): void {
  ctx.emit({ type: 'update', message });
  ctx.onSave?.();
}

export async function runTurn(userText: string, ctx: AgentContext): Promise<void> {
  const { cfg, session } = ctx;
  if (session.messages.filter((m) => m.role === 'user').length === 0) {
    session.title = shorten(userText, 40);
  }
  push(ctx, makeMessage('user', userText));
  let alwaysApproved = false;

  try {
    for (let step = 0; step < cfg.maxSteps; step++) {
      if (ctx.signal?.aborted) {
        ctx.emit({ type: 'status', text: '已取消' });
        break;
      }
      ctx.emit({ type: 'status', text: step === 0 ? '思考中…' : `继续执行（第 ${step + 1} 步）…` });

      const assistant = push(ctx, makeMessage('assistant', '', { status: 'streaming' }));
      const pending: ToolCall[] = [];
      for await (const event of streamChat({
        cfg,
        systemPrompt: buildSystemPrompt(cfg),
        messages: session.messages.slice(0, -1),
        tools: TOOL_DEFINITIONS,
        signal: ctx.signal,
      })) {
        if (event.type === 'text') {
          assistant.content += event.delta;
          ctx.emit({ type: 'delta', id: assistant.id, text: event.delta });
        } else if (event.type === 'tool_call') {
          pending.push(event.call);
        } else if (event.type === 'usage') {
          session.usage.input += event.usage.input;
          session.usage.output += event.usage.output;
          ctx.emit({ type: 'usage', usage: session.usage });
        } else if (event.type === 'done') {
          // finish_reason 只用于诊断，工具循环由 pending 决定
        }
      }
      assistant.status = 'done';
      assistant.toolCalls = pending.length ? pending : undefined;
      update(ctx, assistant);
      if (pending.length === 0) {
        ctx.emit({ type: 'status', text: '' });
        break;
      }

      for (const call of pending) {
        if (ctx.signal?.aborted) break;
        const toolMessage = push(ctx, makeMessage('tool', '', {
          toolCallId: call.id,
          toolName: call.name,
          detail: toolDetail(call),
          status: 'pending',
        }));

        if (needsApproval(call.name, cfg, alwaysApproved)) {
          ctx.emit({ type: 'status', text: `等待授权：${call.name}` });
          const answer = await ctx.confirm(buildApprovalRequest(call.name, call.args));
          if (answer === 'always') alwaysApproved = true;
          if (answer === 'no') {
            toolMessage.content = '用户拒绝了此工具调用。不要假定它已执行，请换一种方式或直接说明。';
            toolMessage.status = 'denied';
            update(ctx, toolMessage);
            continue;
          }
        }

        toolMessage.status = 'running';
        update(ctx, toolMessage);
        const result = await executeTool(call.name, call.args, cfg);
        toolMessage.content = truncateOutput(result.output, 16_000);
        toolMessage.status = result.ok ? 'done' : 'error';
        update(ctx, toolMessage);
      }
    }
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err);
    push(ctx, makeMessage('info', `错误：${text}`));
    ctx.emit({ type: 'error', text });
    ctx.emit({ type: 'status', text: '' });
  } finally {
    ctx.emit({ type: 'done' });
  }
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

export async function compactSession(ctx: AgentContext): Promise<string> {
  const { session, cfg } = ctx;
  const cut = findCut(session.messages, 10);
  const older = session.messages.slice(0, cut).filter((m) => m.role !== 'info');
  if (older.length < 3) return '上下文还很短，暂时不需要压缩。';

  const transcript = older
    .map((m) => `[${m.role}${m.toolName ? ':' + m.toolName : ''}] ${shorten(m.content, 1200)}`)
    .join('\n');
  const summary = await complete({
    cfg,
    systemPrompt: '你是上下文压缩助手。用中文写一份紧凑、信息完整的摘要：包含用户目标、已做出的代码改动、涉及的文件、运行过的命令与结果、尚未解决的问题和下一步。不要寒暄，不要编造。',
    messages: [makeMessage('user', `请压缩以下对话记录：\n\n${transcript.slice(0, 40_000)}`)],
    tools: [],
    signal: ctx.signal,
  });
  const summaryMessage = makeMessage('user', `<context-summary>\n${summary || '（摘要生成失败，保留原对话）'}\n</context-summary>\n以上是之前对话的摘要，请据此继续。`);
  session.messages = [summaryMessage, ...session.messages.slice(cut)];
  ctx.emit({ type: 'status', text: '上下文已压缩' });
  ctx.onSave?.();
  return `已把 ${older.length} 条历史消息压缩为摘要，保留最近 ${session.messages.length - 1} 条。`;
}
