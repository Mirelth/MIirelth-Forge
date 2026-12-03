import type { Config, Message, Session, SubagentActivity, Usage } from '../types.ts';
import { describeConfig } from '../config/config.ts';
import { renderMarkdown } from './markdown.ts';
import type { CommandSpec } from './commands.ts';
import { ANSI, clamp, fit, formatDuration, formatNumber, stringWidth, truncate, wrapText } from '../util/text.ts';

export interface ViewLine {
  text: string;
  style: string;
}

function addLines(lines: ViewLine[], text: string, cols: number, style = '', prefix = '  '): void {
  const width = Math.max(10, cols - stringWidth(prefix) - 1);
  for (const line of wrapText(text, width)) lines.push({ text: prefix + line, style });
}

function renderAssistant(lines: ViewLine[], message: Message, model: string, cols: number): void {
  lines.push({ text: `◆ forge · ${model}`, style: ANSI.magenta + ANSI.bold });
  if (message.reasoning) {
    const label = message.status === 'streaming' && !message.content
      ? `  💭 思考中…（${message.reasoning.length} 字）`
      : `  💭 已思考（${message.reasoning.length} 字）`;
    lines.push({ text: label, style: ANSI.gray });
  }
  let text = message.content;
  if (message.status === 'streaming') text += '▊';
  // 流式过程中可能出现没闭合的围栏，补一个收尾，避免整段按代码块渲染
  if ((text.match(/```/g) ?? []).length % 2 === 1) text += '\n```';
  for (const line of renderMarkdown(text || ' ', cols)) lines.push(line);
}

function renderTool(lines: ViewLine[], message: Message, cols: number): void {
  const status = message.status ?? 'done';
  const icon =
    status === 'running' || status === 'pending' ? '◌'
      : status === 'denied' || status === 'cancelled' || status === 'skipped' ? '⊘'
        : status === 'error' ? '✗' : '✓';
  const style =
    status === 'error' ? ANSI.red :
    status === 'denied' || status === 'cancelled' || status === 'skipped' ? ANSI.yellow :
    status === 'running' || status === 'pending' ? ANSI.cyan : ANSI.green;
  const label = `  ${icon} ${message.toolName ?? 'tool'} ${truncate(message.detail ?? '', Math.max(12, cols - 20))}`;
  lines.push({ text: label, style });
  if (message.content) {
    const contentLines = message.content.split('\n');
    const width = Math.max(12, cols - 8);
    for (const line of contentLines.slice(0, 5)) {
      lines.push({ text: '      ' + truncate(line, width), style: ANSI.gray });
    }
    if (contentLines.length > 5) {
      lines.push({ text: `      … 共 ${contentLines.length} 行`, style: ANSI.gray });
    }
  }
}

/** 子 agent 折叠成一行，Tab 展开看工具流水 */
export function subagentViewLines(
  subagents: SubagentActivity[],
  expandedSubagent: string | null,
  cols: number,
  now = Date.now(),
): ViewLine[] {
  const out: ViewLine[] = [];
  if (subagents.length === 0) return out;
  out.push({ text: '', style: '' });
  for (const activity of subagents) {
    const elapsed = formatDuration((activity.finishedAt ?? now) - activity.startedAt);
    const icon = activity.status === 'running' ? '▸' : activity.status === 'done' ? '✓' : activity.status === 'cancelled' ? '⊘' : '✗';
    const expanded = expandedSubagent === activity.id;
    const style = activity.status === 'error' ? ANSI.red
      : activity.status === 'running' ? ANSI.cyan
      : activity.status === 'cancelled' ? ANSI.gray
      : ANSI.green;
    out.push({
      text: `  ${icon} 子 agent #${activity.index} · ${activity.toolCount} 个工具 · ${elapsed}   ${expanded ? '[Tab 收起]' : '[Tab 展开]'}`,
      style,
    });
    if (!expanded) continue;
    for (const line of activity.log.slice(-20)) {
      out.push({ text: '      ' + truncate(line, Math.max(12, cols - 8)), style: ANSI.gray });
    }
    if (activity.status !== 'running' && activity.result) {
      out.push({ text: '      → ' + truncate(activity.result, Math.max(12, cols - 8)), style: ANSI.gray });
    }
  }
  return out;
}

export function buildMessageView(
  cfg: Config,
  session: Session,
  subagents: SubagentActivity[],
  expandedSubagent: string | null,
  cols: number,
): ViewLine[] {
  const lines: ViewLine[] = [
    { text: '', style: '' },
    { text: `  Forge · 终端编程助手   ${describeConfig(cfg)}`, style: ANSI.bold },
    { text: `  工作目录 ${cfg.cwd}`, style: ANSI.gray },
    { text: `  会话 ${session.id}  ·  输入 / 打开命令菜单`, style: ANSI.gray },
    { text: '', style: '' },
  ];
  for (const message of session.messages) {
    switch (message.role) {
      case 'user':
        lines.push({ text: '❯ 你', style: ANSI.cyan + ANSI.bold });
        addLines(lines, message.content, cols, ANSI.white, '  ');
        lines.push({ text: '', style: '' });
        break;
      case 'assistant':
        renderAssistant(lines, message, cfg.model, cols);
        lines.push({ text: '', style: '' });
        break;
      case 'tool':
        renderTool(lines, message, cols);
        break;
      case 'info':
        addLines(lines, message.content, cols, ANSI.yellow, '  ℹ ');
        lines.push({ text: '', style: '' });
        break;
      case 'system':
        addLines(lines, message.content, cols, ANSI.gray, '  ');
        break;
    }
  }
  lines.push(...subagentViewLines(subagents, expandedSubagent, cols));
  return lines;
}

export function renderMenuLines(matches: CommandSpec[], menuIndex: number, cols: number): ViewLine[] {
  if (matches.length === 0) return [];
  const selected = clamp(menuIndex, 0, matches.length - 1);
  const lines: ViewLine[] = [
    { text: '  / 命令  ·  ↑↓ 选择  ·  Tab 补全  ·  Enter 执行  ·  Esc 关闭', style: ANSI.gray + ANSI.bold },
  ];
  for (let i = 0; i < matches.length; i++) {
    const command = matches[i];
    const label = `/${command.name}${command.usage ? ' ' + command.usage : ''}`;
    const tag = command.source === 'builtin' ? '' : command.source === 'project' ? ' [项目]' : ' [全局]';
    const description = truncate(command.description + tag, Math.max(14, cols - 30));
    const text = `  ${i === selected ? '›' : ' '} ${label.padEnd(20)}${description}`;
    lines.push({ text, style: i === selected ? ANSI.bgHeader + ANSI.white + ANSI.bold : ANSI.gray });
  }
  return lines;
}

export function headerLine(cfg: Config, session: Session, cols: number): string {
  const text = ` Forge  │  ${cfg.model}  │  ${truncate(cfg.cwd, Math.max(14, Math.floor(cols / 4)))}  │  ${session.id}`;
  return fit(text, cols, '…');
}

export function footerLine(status: string, busy: boolean, usage: Usage, cols: number): string {
  const left = ` ${status || (busy ? '处理中…' : '就绪')}`;
  const right = `↑${formatNumber(usage.input)} ↓${formatNumber(usage.output)} tokens  │  ${busy ? 'Esc 取消' : 'Enter 发送 · Ctrl+J 换行 · / 命令菜单'}  `;
  const gap = Math.max(1, cols - stringWidth(left) - stringWidth(right));
  return fit(left + ' '.repeat(gap) + right, cols);
}
