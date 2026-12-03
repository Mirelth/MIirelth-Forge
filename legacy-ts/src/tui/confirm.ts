import type { ApprovalAnswer, ApprovalRequest } from '../types.ts';
import { ANSI, truncate } from '../util/text.ts';
import type { ViewLine } from './view.ts';

export interface ConfirmState {
  request: ApprovalRequest;
  label?: string;
  resolve: (answer: ApprovalAnswer) => void;
}

/**
 * 并发授权请求排队队列：同一时刻只展示一个确认框，
 * 避免子 agent 并行请求授权时互相覆盖导致 Promise 永不返回。
 */
export class ConfirmQueue {
  private active: ConfirmState | null = null;
  private queue: ConfirmState[] = [];

  get current(): ConfirmState | null {
    return this.active;
  }

  get queuedCount(): number {
    return this.queue.length;
  }

  ask(request: ApprovalRequest, label?: string): { promise: Promise<ApprovalAnswer>; becameActive: boolean } {
    let becameActive = false;
    const promise = new Promise<ApprovalAnswer>((resolve) => {
      const state: ConfirmState = { request, label, resolve };
      if (this.active) {
        this.queue.push(state);
        return;
      }
      this.active = state;
      becameActive = true;
    });
    return { promise, becameActive };
  }

  resolve(answer: ApprovalAnswer): boolean {
    if (!this.active) return false;
    const state = this.active;
    this.active = this.queue.shift() ?? null;
    state.resolve(answer);
    return true;
  }

  rejectAll(): number {
    let count = 0;
    while (this.resolve('no')) count++;
    return count;
  }

  renderLines(cols: number): ViewLine[] {
    if (!this.active) return [];
    const { request, label } = this.active;
    const who = label ? `${label} ` : '';
    const queued = this.queue.length > 0 ? `（还有 ${this.queue.length} 个请求排队）` : '';
    const lines: ViewLine[] = [
      {
        text: `  ⚠ ${who}需要授权：${request.name}  ${truncate(request.detail, Math.max(12, cols - 30 - who.length))}${queued}`,
        style: ANSI.yellow + ANSI.bold,
      },
    ];
    for (const line of request.preview.split('\n').slice(0, 3)) {
      lines.push({ text: '  │ ' + truncate(line, Math.max(12, cols - 8)), style: ANSI.gray });
    }
    const always = request.rule ? `a 本会话允许 ${request.rule}` : 'a 仅允许这一次（复合命令/越界路径不记忆规则）';
    lines.push({ text: `  y 允许 / n 拒绝 / ${always} / Esc 拒绝`, style: ANSI.yellow });
    return lines;
  }
}
