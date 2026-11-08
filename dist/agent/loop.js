import { streamChat } from "../llm/index.js";
import { TOOL_DEFINITIONS, executeTool, isReadOnlyTool } from "../tools/index.js";
import { ApprovalPolicy, buildApprovalRequest, ruleFor } from "./approval.js";
import { compactSession } from "./compact.js";
import { checkBudget, contextBudget, estimateMessagesTokens, estimateTokens } from "./tokens.js";
import { shouldSnapshot } from "./snapshot.js";
import { RepeatGuard } from "./repeat.js";
import { GLOBAL_LOCK, withPathLocks } from "../tools/locks.js";
import { buildSystemPrompt } from "../prompt.js";
import { makeMessage } from "../session/session.js";
import { shorten, truncateOutput } from "../util/text.js";
/** 三家协议的「输出被长度上限截断」信号 */
const TRUNCATED = /^(length|max_tokens|MAX_TOKENS)$/i;
export function isTruncated(finishReason) {
    return TRUNCATED.test(finishReason);
}
export function toolDetail(call) {
    const args = call.args;
    for (const key of ['path', 'command', 'pattern']) {
        if (typeof args[key] === 'string')
            return String(args[key]);
    }
    return shorten(JSON.stringify(args), 90);
}
function push(ctx, message) {
    ctx.session.messages.push(message);
    ctx.emit({ type: 'message', message });
    ctx.onSave?.();
    return message;
}
function update(ctx, message) {
    ctx.emit({ type: 'update', message });
    ctx.onSave?.();
}
/**
 * 同一轮里的工具调用分批：连续的只读调用可以并发（互不依赖），
 * 写类调用是屏障，独占执行，保证「读到的就是写之后的」。
 */
export function batchToolCalls(calls) {
    const batches = [];
    let reads = [];
    for (const call of calls) {
        if (isReadOnlyTool(call.name)) {
            reads.push(call);
            continue;
        }
        if (reads.length > 0) {
            batches.push(reads);
            reads = [];
        }
        batches.push([call]);
    }
    if (reads.length > 0)
        batches.push(reads);
    return batches;
}
export async function runTurn(userText, ctx) {
    const { cfg, session } = ctx;
    if (session.messages.filter((m) => m.role === 'user').length === 0) {
        session.title = shorten(userText, 40);
    }
    push(ctx, makeMessage('user', userText));
    // 请求前按预算检查：过 80% 自动压缩一次，压缩后仍过 95% 就明确报错而不是让服务端 400
    const ensureBudget = async (systemPrompt) => {
        const budget = contextBudget(cfg.model);
        let used = estimateMessagesTokens(session.messages) + estimateTokens(systemPrompt);
        let check = checkBudget(used, budget);
        if (check.shouldCompact) {
            ctx.emit({ type: 'status', text: `上下文占用 ${Math.round(check.ratio * 100)}%，自动压缩…` });
            await compactSession(ctx);
            used = estimateMessagesTokens(session.messages) + estimateTokens(systemPrompt);
            check = checkBudget(used, budget);
        }
        if (check.overflow) {
            throw new Error(`上下文已占用 ${Math.round(check.ratio * 100)}%（约 ${used} / ${budget} token），压缩后仍超出上限。请用 /new 开新会话，或换上下文更大的模型。`);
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
            await ensureBudget(systemPrompt);
            const assistant = push(ctx, makeMessage('assistant', '', { status: 'streaming' }));
            const pending = [];
            let finishReason = 'stop';
            const baseTools = ctx.subagents
                ? TOOL_DEFINITIONS
                : TOOL_DEFINITIONS.filter((tool) => tool.name !== 'spawn_agent');
            const availableTools = [...baseTools, ...(ctx.mcp?.toolDefinitions() ?? [])];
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
                }
                else if (event.type === 'tool_call') {
                    pending.push(event.call);
                }
                else if (event.type === 'usage') {
                    session.usage.input += event.usage.input;
                    session.usage.output += event.usage.output;
                    ctx.emit({ type: 'usage', usage: session.usage });
                }
                else if (event.type === 'done') {
                    // 工具循环由 pending 决定，但 finish_reason 要留下来判断是否被截断
                    finishReason = event.finishReason;
                }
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
            const runTool = async (call) => {
                if (ctx.signal?.aborted)
                    return;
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
                    if (answer === 'always')
                        ctx.approval.remember(ruleFor(call.name, call.args));
                    if (answer === 'no') {
                        toolMessage.content = '用户拒绝了此工具调用。不要假定它已执行，请换一种方式或直接说明。';
                        toolMessage.status = 'denied';
                        update(ctx, toolMessage);
                        return;
                    }
                }
                if (shouldSnapshot(call.name, call.args)) {
                    const snap = ctx.snapshots?.create(`${call.name} ${toolDetail(call)}`.slice(0, 60));
                    if (snap)
                        ctx.emit({ type: 'status', text: `已建快照 #${snap.id}` });
                }
                toolMessage.status = 'running';
                update(ctx, toolMessage);
                let result;
                if (call.name === 'spawn_agent' && ctx.subagents) {
                    result = await ctx.subagents.spawn(typeof call.args.task === 'string' ? call.args.task : '');
                }
                else if (call.name.startsWith('mcp__') && ctx.mcp) {
                    // 外部工具可能碰任何文件，占全局锁与 bash 互斥
                    result = await withPathLocks([GLOBAL_LOCK], () => ctx.mcp.call(call.name, call.args));
                }
                else {
                    result = await executeTool(call.name, call.args, cfg, ctx.signal);
                }
                toolMessage.content = truncateOutput(result.output, 16_000);
                toolMessage.status = result.ok ? 'done' : result.cancelled ? 'cancelled' : 'error';
                if (result.ok)
                    guard.recordSuccess(call.name, readOnly);
                else if (!result.cancelled)
                    guard.recordFailure(call.name, call.args, result.output);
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
                    for (const call of batch)
                        await runTool(call);
                }
                else {
                    await Promise.all(batch.map(runTool));
                }
            }
        }
        if (reachedStepLimit) {
            push(ctx, makeMessage('info', `已达到单轮工具调用上限 ${cfg.maxSteps} 步，本轮先停在这里。要继续就直接发消息。`));
        }
    }
    catch (err) {
        const text = err instanceof Error ? err.message : String(err);
        push(ctx, makeMessage('info', `错误：${text}`));
        ctx.emit({ type: 'error', text });
        ctx.emit({ type: 'status', text: '' });
    }
    finally {
        ctx.emit({ type: 'done' });
    }
}
