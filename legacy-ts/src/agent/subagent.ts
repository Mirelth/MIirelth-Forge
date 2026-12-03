import type {
  AgentEvent,
  ApprovalAnswer,
  ApprovalRequest,
  Config,
  Session,
  SubagentActivity,
  ToolResult,
} from '../types.ts';
import { createSession } from '../session/session.ts';
import { generateId, truncate } from '../util/text.ts';
import type { AgentContext, SubagentRunner } from './loop.ts';
import { runTurn } from './loop.ts';
import type { ApprovalPolicy } from './approval.ts';
import type { SnapshotStore } from './snapshot.ts';
import { SUBAGENT_TOOL } from '../tools/index.ts';

export interface SubagentHost {
  cfg: Config;
  approval: ApprovalPolicy;
  snapshots?: SnapshotStore;
  signal?: AbortSignal;
  emit: (event: AgentEvent) => void;
  /** 子 agent 的授权请求冒泡到主会话，并标明是谁在要权限 */
  confirm: (request: ApprovalRequest, agentLabel: string) => Promise<ApprovalAnswer>;
}

const DEFAULT_LIMIT = 3;
const RESULT_LIMIT = 8000;

/**
 * 最终答复 = 最后一条 assistant 消息的文本。
 * 不能向前翻找「任意有文本的 assistant」——中途出错时早期的过程性文本
 * 会把失败掩盖成成功。
 */
function finalAssistantText(session: Session): string {
  for (let i = session.messages.length - 1; i >= 0; i--) {
    const message = session.messages[i];
    if (message.role === 'assistant') return message.content.trim();
  }
  return '';
}

/**
 * worker 子 agent：独立上下文、可读写、可并发。
 * 深度固定 1（子 agent 的工具集里没有 spawn_agent），并发上限 3，超出的排队。
 * 写冲突由 tools 层的按路径互斥锁串行化，不需要子 agent 自己协调。
 */
export class SubagentPool implements SubagentRunner {
  readonly toolDefinition = SUBAGENT_TOOL;

  private active = 0;
  private readonly waiting: Array<() => void> = [];
  private counter = 0;

  private readonly host: SubagentHost;
  private readonly limit: number;

  constructor(host: SubagentHost, limit = DEFAULT_LIMIT) {
    this.host = host;
    this.limit = limit;
  }

  /** 累计派发过的子 agent 数，用于验证深度与并发行为 */
  get spawned(): number {
    return this.counter;
  }

  async spawn(task: string): Promise<ToolResult> {
    if (!task.trim()) return { ok: false, output: 'spawn_agent 需要 task 参数' };
    await this.acquire();
    try {
      return await this.run(task);
    } finally {
      this.release();
    }
  }

  private async acquire(): Promise<void> {
    while (this.active >= this.limit) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    this.active++;
  }

  private release(): void {
    this.active--;
    this.waiting.shift()?.();
  }

  private async run(task: string): Promise<ToolResult> {
    const index = ++this.counter;
    const child = createSession(this.host.cfg.cwd);
    child.title = truncate(task, 40);
    const activity: SubagentActivity = {
      id: `sub-${index}-${generateId()}`,
      index,
      task: truncate(task, 120),
      status: 'running',
      toolCount: 0,
      startedAt: Date.now(),
      log: [],
    };
    const publish = (): void => this.host.emit({ type: 'subagent', activity });
    publish();

    const ctx: AgentContext = {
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
      // 用户取消：不是失败，也不记入失败守卫
      if (this.host.signal?.aborted) {
        activity.status = 'cancelled';
        activity.result = '已取消';
        return { ok: false, cancelled: true, output: '[已取消] 子 agent 被用户取消' };
      }
      // runTurn 把错误吞成 info 消息：这里检查子会话里的错误痕迹，失败不能报成功
      const errors = child.messages.filter((m) => m.role === 'info' && m.content.startsWith('错误：'));
      const text = finalAssistantText(child);
      if (errors.length > 0 && !text) {
        const message = errors.map((m) => m.content).join('\n');
        activity.status = 'error';
        activity.result = truncate(message, 200);
        return { ok: false, output: `子 agent 执行失败：${message}`.slice(0, RESULT_LIMIT) };
      }
      activity.status = 'done';
      activity.result = truncate(text, 200);
      const suffix = errors.length > 0 ? `\n\n[注意] 子 agent 过程中出现过错误：\n${errors.map((m) => m.content).join('\n')}` : '';
      return { ok: true, output: (text.slice(0, RESULT_LIMIT) || '（子 agent 没有给出最终答复）') + suffix };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      activity.status = 'error';
      activity.result = message;
      return { ok: false, output: `子 agent 执行失败：${message}` };
    } finally {
      activity.finishedAt = Date.now();
      publish();
    }
  }
}
