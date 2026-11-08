import { createSession } from "../session/session.js";
import { generateId, truncate } from "../util/text.js";
import { runTurn } from "./loop.js";
import { SUBAGENT_TOOL } from "../tools/index.js";
const DEFAULT_LIMIT = 3;
const RESULT_LIMIT = 8000;
function lastAssistantText(session) {
    for (let i = session.messages.length - 1; i >= 0; i--) {
        const message = session.messages[i];
        if (message.role === 'assistant' && message.content.trim())
            return message.content.trim();
    }
    return '';
}
/**
 * worker 子 agent：独立上下文、可读写、可并发。
 * 深度固定 1（子 agent 的工具集里没有 spawn_agent），并发上限 3，超出的排队。
 * 写冲突由 tools 层的按路径互斥锁串行化，不需要子 agent 自己协调。
 */
export class SubagentPool {
    toolDefinition = SUBAGENT_TOOL;
    active = 0;
    waiting = [];
    counter = 0;
    host;
    limit;
    constructor(host, limit = DEFAULT_LIMIT) {
        this.host = host;
        this.limit = limit;
    }
    /** 累计派发过的子 agent 数，用于验证深度与并发行为 */
    get spawned() {
        return this.counter;
    }
    async spawn(task) {
        if (!task.trim())
            return { ok: false, output: 'spawn_agent 需要 task 参数' };
        await this.acquire();
        try {
            return await this.run(task);
        }
        finally {
            this.release();
        }
    }
    async acquire() {
        while (this.active >= this.limit) {
            await new Promise((resolve) => this.waiting.push(resolve));
        }
        this.active++;
    }
    release() {
        this.active--;
        this.waiting.shift()?.();
    }
    async run(task) {
        const index = ++this.counter;
        const child = createSession(this.host.cfg.cwd);
        child.title = truncate(task, 40);
        const activity = {
            id: `sub-${index}-${generateId()}`,
            index,
            task: truncate(task, 120),
            status: 'running',
            toolCount: 0,
            startedAt: Date.now(),
            log: [],
        };
        const publish = () => this.host.emit({ type: 'subagent', activity });
        publish();
        const ctx = {
            cfg: this.host.cfg,
            session: child,
            approval: this.host.approval,
            snapshots: this.host.snapshots,
            signal: this.host.signal,
            emit: (event) => {
                if (event.type === 'message' && event.message.role === 'tool') {
                    activity.toolCount++;
                    activity.log.push(`${event.message.toolName ?? 'tool'} ${event.message.detail ?? ''}`.trim());
                }
                publish();
            },
            confirm: (request) => this.host.confirm(request, `子 agent #${index}`),
        };
        try {
            await runTurn(task, ctx);
            activity.status = 'done';
            activity.result = truncate(lastAssistantText(child), 200);
            const text = lastAssistantText(child);
            return { ok: true, output: text.slice(0, RESULT_LIMIT) || '（子 agent 没有给出最终答复）' };
        }
        catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            activity.status = 'error';
            activity.result = message;
            return { ok: false, output: `子 agent 执行失败：${message}` };
        }
        finally {
            activity.finishedAt = Date.now();
            publish();
        }
    }
}
