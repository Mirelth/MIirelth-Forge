import path from 'node:path';
import type { ApprovalMode, ApprovalRequest } from '../types.ts';
import { analyzeCommand, hasShellOperators } from '../util/shellparse.ts';

export { hasShellOperators };

/** 一条可复用的授权规则：工具 + 归一化模式 */
export interface ApprovalRule {
  tool: string;
  /** 对该工具归一化主体（命令 / 相对路径 / 工具全名）的 glob */
  pattern: string;
  /** 展示给用户的完整规则，例如 `bash:git status*` */
  label: string;
}

function normalizeSpaces(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** 把任意 glob（支持 * ? **）转成正则；`**` 可跨 `/`，`*` 不可 */
function globToRegExp(pattern: string): RegExp {
  let out = '^';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        out += '.*';
        i += 1;
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else if ('.+^${}()|[]\\'.includes(c)) {
      out += '\\' + c;
    } else {
      out += c;
    }
  }
  return new RegExp(out + '$');
}

export function globMatch(pattern: string, value: string): boolean {
  return globToRegExp(pattern).test(value);
}

function commandSubject(args: Record<string, unknown>): string {
  return normalizeSpaces(typeof args.command === 'string' ? args.command : '');
}

/**
 * bash 的规则取「首词 + 子命令」：`git status --short` → `git status*`。
 * 次词是选项时不能退化成 `git*`——那会把 push/clean 一起放行；
 * 对 git 这类子命令决定危险性的工具，退化为**精确命令**记忆（只放行一模一样的命令）。
 * 其余工具（ls -la → ls*）首词即语义，退化安全。
 * 复合命令没有可安全记忆的前缀，返回 null（按 a 也不会放行后续同类命令）。
 */
const SUBCOMMAND_TOOLS = new Set(['git', 'npm', 'pnpm', 'yarn', 'docker', 'kubectl', 'cargo', 'pip', 'pip3', 'brew', 'apt', 'systemctl']);

function bashPattern(subject: string): string | null {
  // 规则可能在任意平台被记忆与比对：两种 shell 语义都判一遍，
  // 任一视为复合就不记忆（cmd 不认 $(，但 POSIX 认；反之单引号 cmd 不保护）
  const posix = analyzeCommand(subject, 'linux');
  const cmd = analyzeCommand(subject, 'win32');
  if (posix.hasOperators || cmd.hasOperators) return null;
  const tokens = posix.tokens;
  if (tokens.length === 0) return null;
  const head = tokens[0];
  const second = tokens[1];
  if (second && !second.startsWith('-')) return `${head} ${second}*`;
  if (SUBCOMMAND_TOOLS.has(head)) return subject; // 精确匹配，不加通配
  return `${head}*`;
}

function writeSubject(args: Record<string, unknown>): string {
  const raw = typeof args.path === 'string' ? args.path : '';
  const unified = raw.split(path.sep).join('/');
  // 先按 posix 语义消掉 `.` 与 `..`：`src/../other/f` 实际指向 other/f，
  // 不归一化就会匹配上 write:src/** 越出授权目录
  const normalized = path.posix.normalize(unified).replace(/^\.\//, '').replace(/\/+$/, '');
  return normalized === '.' ? '' : normalized;
}

/** 越界或绝对路径（含 Windows 盘符/UNC）没有可安全记忆的主体 */
function outsideWorkspace(subject: string): boolean {
  return subject === '..' || subject.startsWith('../')
    || path.posix.isAbsolute(subject) || path.win32.isAbsolute(subject);
}

function writePattern(subject: string): string {
  if (!subject) return '*';
  const dir = path.posix.dirname(subject);
  // 根级文件精确记忆：`write:*` 会一次放行整棵树，语义扩大太多
  if (dir === '.' || dir === '') return subject;
  return `${dir}/**`;
}

const WRITE_TOOLS = new Set(['write_file', 'edit_file', 'apply_patch']);

/** 为一次工具调用推导出「按 a 之后会被记住」的那条规则；null 表示这次没有可记忆的规则 */
export function ruleFor(name: string, args: Record<string, unknown>): ApprovalRule | null {
  if (name === 'bash') {
    const pattern = bashPattern(commandSubject(args));
    if (!pattern) return null;
    return { tool: name, pattern, label: `bash:${pattern}` };
  }
  // 多文件 patch 不解析路径，永远不生成可记忆规则（显式 /allow write:* 不受影响）
  if (name === 'apply_patch') return null;
  if (WRITE_TOOLS.has(name)) {
    const subject = writeSubject(args);
    // 空主体若退化成 write:* 会一次放行整棵树；越界路径也不能记成授权
    if (!subject || outsideWorkspace(subject)) return null;
    const pattern = writePattern(subject);
    return { tool: 'write', pattern, label: `write:${pattern}` };
  }
  if (name.startsWith('mcp__')) {
    return { tool: 'mcp', pattern: name, label: `mcp:${name}` };
  }
  return { tool: name, pattern: '*', label: `${name}:*` };
}

/** 把 `/allow` 的参数解析成规则：带 `tool:` 前缀按前缀解析，否则当作 bash 命令 */
export function parseRule(text: string): ApprovalRule | null {
  const raw = text.trim();
  if (!raw) return null;
  const index = raw.indexOf(':');
  if (index <= 0) {
    const pattern = bashPattern(normalizeSpaces(raw));
    if (!pattern) return null;
    return { tool: 'bash', pattern, label: `bash:${pattern}` };
  }
  const tool = raw.slice(0, index).trim();
  const pattern = raw.slice(index + 1).trim() || '*';
  return { tool, pattern, label: `${tool}:${pattern}` };
}

/** 规则实际比对的主体 */
export function subjectFor(name: string, args: Record<string, unknown>): string {
  if (name === 'bash') return commandSubject(args);
  if (WRITE_TOOLS.has(name)) return writeSubject(args);
  return name;
}

/** 规则里的 tool 与实际工具名可能不同（写类工具共用 write） */
function ruleToolMatches(ruleTool: string, name: string): boolean {
  if (ruleTool === name) return true;
  if (ruleTool === 'write') return WRITE_TOOLS.has(name);
  if (ruleTool === 'mcp') return name.startsWith('mcp__');
  return false;
}

/**
 * 会话级授权策略。`a` 只记住当前这一条规则，
 * 不再像过去那样一次放行整个会话的所有工具。
 */
export class ApprovalPolicy {
  private readonly rules: ApprovalRule[] = [];
  private readonly mode: ApprovalMode;

  constructor(mode: ApprovalMode) {
    this.mode = mode;
  }

  /** 模式为 never 时一切自动放行 */
  get fullyTrusted(): boolean {
    return this.mode === 'never';
  }

  needs(name: string, args: Record<string, unknown>, readOnly: boolean): boolean {
    if (this.fullyTrusted) return false;
    if (this.mode === 'all') return true;
    if (!readOnly) return !this.matches(name, args);
    return false;
  }

  matches(name: string, args: Record<string, unknown>): boolean {
    const subject = subjectFor(name, args);
    // 复合命令与越界/绝对路径没有可安全比对的主体，规则一律不适用。
    // 双平台语义都判：规则与执行可能不在同一种 shell 语义下
    if (name === 'bash' && (analyzeCommand(subject, 'linux').hasOperators || analyzeCommand(subject, 'win32').hasOperators)) return false;
    if (WRITE_TOOLS.has(name) && outsideWorkspace(subject)) return false;
    return this.rules.some((r) => ruleToolMatches(r.tool, name) && globMatch(r.pattern, subject));
  }

  remember(rule: ApprovalRule): void {
    if (this.rules.some((r) => r.label === rule.label)) return;
    this.rules.push(rule);
  }

  forget(label: string): boolean {
    const index = this.rules.findIndex((r) => r.label === label);
    if (index < 0) return false;
    this.rules.splice(index, 1);
    return true;
  }

  list(): ApprovalRule[] {
    return [...this.rules];
  }
}

function str(args: Record<string, unknown>, key: string, fallback = ''): string {
  const value = args[key];
  return typeof value === 'string' ? value : fallback;
}

function previewLines(text: string, max = 14): string {
  const lines = text.split('\n');
  const head = lines.slice(0, max);
  return head.join('\n') + (lines.length > max ? `\n… 其余 ${lines.length - max} 行省略` : '');
}

/** 构造授权提示：展示将执行的内容、预览，以及按 a 会记住的规则 */
export function buildApprovalRequest(name: string, args: Record<string, unknown>): ApprovalRequest {
  const rule = ruleFor(name, args)?.label ?? '';
  if (name === 'bash') {
    const command = str(args, 'command');
    return { name, detail: command, preview: `$ ${command}`, rule };
  }
  const file = str(args, 'path', '(未指定路径)');
  if (name === 'write_file') {
    return { name, detail: file, preview: previewLines('+ ' + str(args, 'content').split('\n').join('\n+ '), 16), rule };
  }
  if (name === 'edit_file') {
    const oldText = str(args, 'old_str').split('\n').map((l) => '- ' + l).join('\n');
    const newText = str(args, 'new_str').split('\n').map((l) => '+ ' + l).join('\n');
    return { name, detail: file, preview: previewLines(oldText + '\n' + newText), rule };
  }
  if (name === 'apply_patch') {
    return { name, detail: file || 'patch', preview: previewLines(str(args, 'patch'), 16), rule };
  }
  return { name, detail: file, preview: '', rule };
}
