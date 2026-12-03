import type {
  AgentEvent,
  ApprovalAnswer,
  ApprovalRequest,
  Config,
  Message,
  Session,
  ToolCall,
  ToolDefinition,
  ToolResult,
} from '../types.ts';
import { streamChat } from '../llm/index.ts';
import { TOOL_DEFINITIONS, executeTool, isReadOnlyTool, isWriteBarrier } from '../tools/index.ts';
import { ApprovalPolicy, buildApprovalRequest, ruleFor } from './approval.ts';
import { compactSession } from './compact.ts';
import { checkBudget, contextBudget, estimateMessagesTokens, estimateTokens, estimateToolsTokens } from './tokens.ts';
import { shouldSnapshot, type SnapshotStore } from './snapshot.ts';
import { RepeatGuard } from './repeat.ts';
import { GLOBAL_LOCK, withPathLocks } from '../tools/locks.ts';
import { buildSystemPrompt } from '../prompt.ts';
import { makeMessage } from '../session/session.ts';
import { shorten, truncateOutput } from '../util/text.ts';
import { fireHooks } from '../config/hooks.ts';

/** 子 agent 能力：由 agent/subagent.ts 实现，loop 只依赖这个接口，避免循环引用 */
export interface SubagentRunner {
  toolDefinition: ToolDefinition;
  spawn(task: string): Promise<ToolResult>;
}

/** MCP 能力：由 tools/mcp/registry.ts 实现，loop 只依赖这个接口 */
export interface McpRunner {
  toolDefinitions(): ToolDefinition[];
  call(name: string, args: Record<string, unknown>): Promise<ToolResult>;
}

export interface AgentContext {
  cfg: Config;
  session: Session;
  emit: (event: AgentEvent) => void;
  confirm: (request: ApprovalRequest) => Promise<ApprovalAnswer>;
  signal?: AbortSignal;
  /** 会话级授权策略；`a` 只记住当前这条规则 */
  approval: ApprovalPolicy;
  /** 写类工具执行前建快照，用于 /undo */
  snapshots?: SnapshotStore;
  /** 有它才把 spawn_agent 暴露给模型；子 agent 自己没有，深度因此固定为 1 */
  subagents?: SubagentRunner;
  /** 已连接的 MCP 服务器；外部工具名以 mcp__ 开头 */
  mcp?: McpRunner;
  /** 每次会话状态变化后触发，用于持久化 */
  onSave?: () => void;
}

/** 三家协议的「输出被长度上限截断」信号 */
const TRUNCATED = /^(length|max_tokens|MAX_TOKENS)$/i;

export function isTruncated(finishReason: string): boolean {
  return TRUNCATED.test(finishReason);
}

export function toolDetail(call: ToolCall): string {
  const args = call.args;
  for (const key of ['path', 'command', 'pattern']) {
    if (typeof args[key] === 'string') return String(args[key]);
  }
  return shorten(JSON.stringify(args), 90);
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

/**
 * 同一轮里的工具调用分批：连续的只读调用可以并发（互不依赖），
 * 写类调用是屏障，独占执行，保证「读到的就是写之后的」。
 * 例外：连续的 spawn_agent 合成一批并行派发（并发上限由池控制）——
 * 子代理之间靠共享的路径锁/全局锁互斥，不需要批间串行。
 */
export function batchToolCalls(calls: ToolCall[]): ToolCall[][] {
  const batches: ToolCall[][] = [];
  let reads: ToolCall[] = [];
  let spawns: ToolCall[] = [];
  const flushReads = (): void => {
    if (reads.length > 0) {
      batches.push(reads);
      reads = [];
    }
  };
  const flushSpawns = (): void => {
    if (spawns.length > 0) {
      batches.push(spawns);
      spawns = [];
    }
  };
  for (const call of calls) {
    if (call.name === 'spawn_agent') {
      flushReads();
      spawns.push(call);
      continue;
    }
    flushSpawns();
    if (!isWriteBarrier(call.name)) {
      reads.push(call);
      continue;
    }
    flushReads();
    batches.push([call]);
  }
  flushSpawns();
  flushReads();
  return batches;
}

export async function runTurn(userText: string, ctx: AgentContext): Promise<void> {
  const { cfg, session } = ctx;
  if (session.messages.filter((m) => m.role === 'user').length === 0) {
    session.title = shorten(userText, 40);
  }
  push(ctx, makeMessage('user', userText));

  // 请求前按预算检查：把 systemPrompt、工具定义与历史消息一并计入；
  // 过 80% 自动压缩一次（消息少但输出过大时启用 force 兜底），压缩后仍过 95% 就明确报错
  const ensureBudget = async (systemPrompt: string, tools: ToolDefinition[]): Promise<void> => {
    const budget = contextBudget(cfg.model);
    const toolsTokens = estimateToolsTokens(tools);
    let used = estimateMessagesTokens(session.messages) + estimateTokens(systemPrompt) + toolsTokens;
    let check = checkBudget(used, budget);
    if (check.shouldCompact) {
      ctx.emit({ type: 'status', text: `上下文占用 ${Math.round(check.ratio * 100)}%，自动压缩…` });
      await compactSession(ctx, { force: true });
      used = estimateMessagesTokens(session.messages) + estimateTokens(systemPrompt) + toolsTokens;
      check = checkBudget(used, budget);
    }
    if (check.overflow) {
      throw new Error(
        `上下文已占用 ${Math.round(check.ratio * 100)}%（约 ${used} / ${budget} token），压缩后仍超出上限。请用 /new 开新会话，或换上下文更大的模型。`,
      );
    }
  };

  // 每轮新建：跨轮不记忆，用户说「继续」时重新给一次重试机会
  const guard = new RepeatGuard();
  let reachedStepLimit = true;
  try {
    for (let step = 0; step < cfg.maxSteps; step++) {
      if (ctx.signal?.aborted) {
        reachedStepLimit = false;
        ctx.emit({ type: 'status', text: '已取消' });
        break;
      }
      ctx.emit({ type: 'status', text: step === 0 ? '思考中…' : `继续执行（第 ${step + 1} 步）…` });

      // 上一轮被截断留下的提示只用一次，随请求发出后即清空
      const note = session.pendingNote;
      const basePrompt = buildSystemPrompt(cfg);
      const systemPrompt = note ? `${basePrompt}\n\n<note>\n${note}\n</note>` : basePrompt;
      if (note) {
        session.pendingNote = undefined;
        ctx.onSave?.();
      }
      const baseTools = ctx.subagents
        ? TOOL_DEFINITIONS
        : TOOL_DEFINITIONS.filter((tool) => tool.name !== 'spawn_agent');
      const availableTools = [...baseTools, ...(ctx.mcp?.toolDefinitions() ?? [])];
      await ensureBudget(systemPrompt, availableTools);

      const assistant = push(ctx, makeMessage('assistant', '', { status: 'streaming' }));
      const pending: ToolCall[] = [];
      let finishReason = 'stop';
      try {
        for await (const event of streamChat({
          cfg,
          systemPrompt,
          messages: session.messages.slice(0, -1),
          tools: availableTools,
          signal: ctx.signal,
          onRetry: (attempt, max, reason) => ctx.emit({ type: 'status', text: `重试 (${attempt}/${max})：${reason}` }),
        })) {
          if (event.type === 'text') {
            assistant.content += event.delta;
            ctx.emit({ type: 'delta', id: assistant.id, text: event.delta });
          } else if (event.type === 'reasoning') {
            if (event.delta) assistant.reasoning = (assistant.reasoning ?? '') + event.delta;
            if (event.signature) assistant.thinkingSignature = (assistant.thinkingSignature ?? '') + event.signature;
            ctx.emit({ type: 'update', message: assistant });
          } else if (event.type === 'tool_call') {
            pending.push(event.call);
          } else if (event.type === 'usage') {
            session.usage.input += event.usage.input;
            session.usage.output += event.usage.output;
            ctx.emit({ type: 'usage', usage: session.usage });
          } else if (event.type === 'done') {
            // 工具循环由 pending 决定，但 finish_reason 要留下来判断是否被截断
            finishReason = event.finishReason;
          }
        }
      } catch (err) {
        // 流中途断开：把这条消息收尾成错误/取消，不留永远的 streaming 状态
        assistant.status = ctx.signal?.aborted ? 'cancelled' : 'error';
        assistant.toolCalls = undefined;
        update(ctx, assistant);
        throw err;
      }
      assistant.status = 'done';
      assistant.toolCalls = pending.length ? pending : undefined;
      update(ctx, assistant);

      if (isTruncated(finishReason)) {
        push(ctx, makeMessage('info', '模型输出达到长度上限被截断，这条回答不完整。回复「继续」可以接着写。'));
        session.pendingNote =
          'Your previous reply was cut off by the output length limit. If you need to continue, resume from where it stopped; do not repeat what you already wrote.';
        ctx.onSave?.();
      }
      if (pending.length === 0) {
        reachedStepLimit = false;
        ctx.emit({ type: 'status', text: '' });
        break;
      }

      const runTool = async (call: ToolCall): Promise<void> => {
        if (ctx.signal?.aborted) return;
        const toolMessage = push(ctx, makeMessage('tool', '', {
          toolCallId: call.id,
          toolName: call.name,
          detail: toolDetail(call),
          status: 'pending',
        }));

        // 参数根本没解析出来时，先别问授权也别建快照：那会弹出一个空命令的授权框
        if (call.args._parseError) {
          toolMessage.content = '工具参数解析失败，模型返回了非法 JSON。请重试。';
          toolMessage.status = 'error';
          update(ctx, toolMessage);
          return;
        }

        const readOnly = ctx.mcp?.toolDefinitions().find((tool) => tool.name === call.name)?.readOnly
          ?? isReadOnlyTool(call.name);

        const repeat = guard.shouldSkip(call.name, call.args);
        if (repeat) {
          toolMessage.content = [
            `已跳过执行：这与上一次失败的调用完全相同（${call.name} ${toolDetail(call)}），且期间没有任何写操作，重复执行只会得到同样的结果。`,
            '上一次的错误：',
            truncateOutput(repeat.output, 600),
            '',
            '换个方式：先确认目标是否存在（glob / grep / list_dir），或修正参数；如果确实需要重试，先做点别的让状态发生变化。',
          ].join('\n');
          toolMessage.status = 'skipped';
          update(ctx, toolMessage);
          return;
        }

        if (ctx.approval.needs(call.name, call.args, readOnly)) {
          ctx.emit({ type: 'status', text: `等待授权：${call.name}` });
          const answer = await ctx.confirm(buildApprovalRequest(call.name, call.args));
          if (answer === 'always') {
            const rule = ruleFor(call.name, call.args);
            if (rule) ctx.approval.remember(rule);
            else ctx.emit({ type: 'status', text: '此调用含复合命令或越界路径，没有可记忆的规则，下次仍会询问' });
          }
          if (answer === 'no') {
            toolMessage.content = '用户拒绝了此工具调用。不要假定它已执行，请换一种方式或直接说明。';
            toolMessage.status = 'denied';
            update(ctx, toolMessage);
            return;
          }
        }

        // PreToolUse 钩子：用户脚本可以在执行前拦截（例如禁止某些命令）
        const pre = await fireHooks(cfg, 'PreToolUse', call.name, call.args);
        if (pre.blocked) {
          toolMessage.content = pre.message;
          toolMessage.status = 'denied';
          update(ctx, toolMessage);
          return;
        }

        const takeSnapshot = (): void => {
          if (!shouldSnapshot(call.name, call.args)) return;
          const snap = ctx.snapshots?.create(`${call.name} ${toolDetail(call)}`.slice(0, 60));
          if (snap) ctx.emit({ type: 'status', text: `已建快照 #${snap.id}` });
        };

        toolMessage.status = 'running';
        update(ctx, toolMessage);
        let result: ToolResult;
        if (call.name === 'spawn_agent' && ctx.subagents) {
          // 子 agent 内部的文件写/命令各自走路径锁与全局锁（与主循环共用同一组锁），
          // 派发本身不再包全局锁——否则多个子 agent 会被串成一条，失去并行意义
          result = await ctx.subagents.spawn(typeof call.args.task === 'string' ? call.args.task : '');
        } else if (call.name.startsWith('mcp__') && ctx.mcp) {
          // 外部工具可能碰任何文件，占全局锁与 bash 互斥；快照在持锁后拍摄避免竞态
          result = await withPathLocks([GLOBAL_LOCK], () => {
            takeSnapshot();
            return (ctx.mcp as McpRunner).call(call.name, call.args);
          });
        } else {
          // 快照必须在 withPathLocks 持锁区内创建，防止并行子 agent 的写操作污染快照中间态
          result = await executeTool(call.name, call.args, cfg, ctx.signal, { beforeRun: takeSnapshot });
        }
        // PostToolUse 钩子：只通知不拦截，输出作为附注给模型（例如自动 lint 反馈）
        const post = await fireHooks(cfg, 'PostToolUse', call.name, call.args, { ok: result.ok, output: result.output });
        const content = post.message ? `${result.output}\n\n[hook] ${post.message}` : result.output;
        toolMessage.content = truncateOutput(content, 16_000);
        toolMessage.status = result.ok ? 'done' : result.cancelled ? 'cancelled' : 'error';
        if (result.ok) guard.recordSuccess(call.name, readOnly);
        else if (!result.cancelled) guard.recordFailure(call.name, call.args, result.output);
        update(ctx, toolMessage);
      };

      if (ctx.signal?.aborted) {
        reachedStepLimit = false;
        break;
      }

      for (const batch of batchToolCalls(pending)) {
        // 需要授权时退回串行：同时弹两个授权框会让 TUI 状态互相覆盖
        const needsConfirm = batch.some((call) => {
          const readOnly = ctx.mcp?.toolDefinitions().find((tool) => tool.name === call.name)?.readOnly
            ?? isReadOnlyTool(call.name);
          return ctx.approval.needs(call.name, call.args, readOnly);
        });
        if (batch.length === 1 || needsConfirm) {
          for (const call of batch) await runTool(call);
        } else {
          await Promise.all(batch.map(runTool));
        }
      }
    }
    if (reachedStepLimit) {
      push(ctx, makeMessage('info', `已达到单轮工具调用上限 ${cfg.maxSteps} 步，本轮先停在这里。要继续就直接发消息。`));
    }
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err);
    // 取消与错误用不同前缀：子代理据此区分「用户取消」与「执行失败」
    if (ctx.signal?.aborted) {
      push(ctx, makeMessage('info', `已取消：${text}`));
      ctx.emit({ type: 'status', text: '已取消' });
    } else {
      push(ctx, makeMessage('info', `错误：${text}`));
      ctx.emit({ type: 'error', text });
      ctx.emit({ type: 'status', text: '' });
    }
  } finally {
    ctx.emit({ type: 'done' });
  }
}
