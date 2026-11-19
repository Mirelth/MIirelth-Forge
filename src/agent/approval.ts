import path from 'node:path';
import type { ApprovalMode, ApprovalRequest } from '../types.ts';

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
 * 含 shell 控制字符/替换的命令不参与模式化记忆：`git status; rm -rf .`
 * 的前缀与 `git status` 相同，靠 glob 无法区分。这类命令永远逐条询问。
 * 引号内的字符不触发（`grep "a;b"` 仍是单条命令）。
 */
export function hasShellOperators(command: string): boolean {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === '\\' && quote !== "'") {
      i++;
      continue;
    }
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (';|&<>`'.includes(c)) return true;
    if (c === '$' && command[i + 1] === '(') return true;
    if (c === '\n' || c === '\r') return true;
  }
  return false;
}

/**
 * bash 的规则取「首词 + 子命令」：`git status --short` → `git status*`，
 * 首词后面直接是选项时退化为「首词 + *」：`ls -la` → `ls*`。
 * 展示给用户的就是最终生效的模式，不存在隐藏的扩大。
 * 复合命令没有可安全记忆的前缀，返回 null（按 a 也不会放行后续同类命令）。
 */
function bashPattern(subject: string): string | null {
  if (hasShellOperators(subject)) return null;
  const tokens = subject.split(' ').filter(Boolean);
  if (tokens.length === 0) return null;
  const head = tokens[0];
  const second = tokens[1];
  if (second && !second.startsWith('-')) return `${head} ${second}*`;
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

function writePattern(subject: string): string {
  if (!subject) return '*';
  const dir = path.posix.dirname(subject);
  if (dir === '.' || dir === '') return '*';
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
  if (WRITE_TOOLS.has(name)) {
    const subject = writeSubject(args);
    // 逃出工作目录的路径不生成规则，避免把越界路径记成授权
    if (subject === '..' || subject.startsWith('../') || path.posix.isAbsolute(subject)) return null;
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
    // 复合命令与越界/绝对路径没有可安全比对的主体，规则一律不适用
    if (name === 'bash' && hasShellOperators(subject)) return false;
    if (WRITE_TOOLS.has(name) && (subject === '..' || subject.startsWith('../') || path.posix.isAbsolute(subject))) return false;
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
