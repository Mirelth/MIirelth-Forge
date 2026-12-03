import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { Config } from '../types.ts';
import { killTree } from '../tools/shell.ts';

/**
 * Hooks：在工具执行前后跑用户自己的脚本，对齐 Claude Code / Codex 的钩子机制。
 *
 * 配置位置（两处合并，项目级覆盖同名钩子）：
 *   <dataDir>/hooks.json   全局
 *   <cwd>/.forge/hooks.json 项目级
 *
 * 项目级配置来自仓库本身，克隆陌生仓库等于引入任意命令，因此首次使用必须
 * 显式信任（TUI 里确认一次，或 /hooks-trust）；内容变更后信任失效。
 * 非交互环境不弹框，未信任的项目级钩子一律不执行并附注说明。
 *
 * 格式：
 * {
 *   "PreToolUse":  [{ "matcher": "bash|write_file", "command": "node check.js" }],
 *   "PostToolUse": [{ "matcher": "*", "command": "node lint.js" }]
 * }
 *
 * 钩子进程通过 stdin 收到 JSON：{ event, tool, args, cwd, result? }。
 * PreToolUse 钩子退出码非 0 → 拦截该工具调用，stderr/stdout 作为原因反馈给模型。
 * PostToolUse 钩子只通知，不改变结果；失败仅在输出里附注。
 * 每个钩子默认 10s 超时，超时按失败处理（Pre 拦截，Post 附注），并终止整棵进程树。
 */

export type HookEvent = 'PreToolUse' | 'PostToolUse';

export interface HookSpec {
  /** 工具名正则；缺省或 "*" 匹配全部 */
  matcher?: string;
  command: string;
  timeoutMs?: number;
}

export interface HookOutcome {
  blocked: boolean;
  /** 拦截原因或附注信息 */
  message: string;
}

const DEFAULT_TIMEOUT = 10_000;

function readHookFile(file: string): Partial<Record<HookEvent, HookSpec[]>> {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Partial<Record<HookEvent, HookSpec[]>> = {};
    for (const event of ['PreToolUse', 'PostToolUse'] as HookEvent[]) {
      const list = (parsed as Record<string, unknown>)[event];
      if (!Array.isArray(list)) continue;
      out[event] = list.filter((h): h is HookSpec =>
        !!h && typeof h === 'object' && typeof (h as HookSpec).command === 'string' && (h as HookSpec).command.trim() !== '');
    }
    return out;
  } catch {
    return {};
  }
}

function projectHookFile(cfg: Config): string {
  return path.join(cfg.cwd, '.forge', 'hooks.json');
}

function trustFile(cfg: Config): string {
  return path.join(cfg.dataDir, 'trusted-hooks.json');
}

function readTrust(cfg: Config): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(trustFile(cfg), 'utf8'));
    if (parsed && typeof parsed === 'object') return parsed as Record<string, string>;
  } catch {
    // 没有信任记录
  }
  return {};
}

/** 项目钩子文件的绝对路径 → 内容哈希；内容一变，旧信任自动失效 */
function trustKey(cfg: Config): string {
  let real = projectHookFile(cfg);
  try {
    real = fs.realpathSync(real);
  } catch {
    // 文件不存在时用原路径
  }
  return path.resolve(real);
}

export function projectHooksHash(cfg: Config): string | null {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(projectHookFile(cfg))).digest('hex');
  } catch {
    return null;
  }
}

export function projectHooksTrusted(cfg: Config): boolean {
  const hash = projectHooksHash(cfg);
  if (hash === null) return true; // 没有项目级配置就没有信任问题
  return readTrust(cfg)[trustKey(cfg)] === hash;
}

/**
 * 用户确认后调用：记住当前内容的哈希。
 * 边界：信任只覆盖 hooks.json 本身；command 引用的脚本（如 node check.js）
 * 内容变化不会使信任失效——信任的是「这个仓库的这套钩子命令」，脚本属于仓库代码，
 * 与信任仓库本身是同一层决策。
 */
export function trustProjectHooks(cfg: Config): boolean {
  const hash = projectHooksHash(cfg);
  if (hash === null) return false;
  const trust = readTrust(cfg);
  trust[trustKey(cfg)] = hash;
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  fs.writeFileSync(trustFile(cfg), JSON.stringify(trust, null, 2) + '\n', { mode: 0o600 });
  return true;
}

/** 有未信任的项目级钩子时返回待确认说明，否则 null */
export function pendingProjectHooks(cfg: Config): string | null {
  if (projectHooksTrusted(cfg)) return null;
  const hooks = readHookFile(projectHookFile(cfg));
  const commands = [...(hooks.PreToolUse ?? []), ...(hooks.PostToolUse ?? [])].map((h) => h.command);
  if (commands.length === 0) return null;
  return `项目 .forge/hooks.json 定义了 ${commands.length} 个钩子命令（来自仓库，可能执行任意代码）：\n${commands.map((c) => `  ${c}`).join('\n')}`;
}

/** 全局 + 项目级合并；项目级同名事件整体覆盖全局。未信任的项目级配置不参与合并 */
export function loadHooks(cfg: Config): Partial<Record<HookEvent, HookSpec[]>> {
  const global = readHookFile(path.join(cfg.dataDir, 'hooks.json'));
  if (!projectHooksTrusted(cfg)) return global;
  const project = readHookFile(projectHookFile(cfg));
  return { ...global, ...project };
}

function matches(spec: HookSpec, tool: string): boolean {
  if (!spec.matcher || spec.matcher === '*') return true;
  try {
    return new RegExp(`^(?:${spec.matcher})$`).test(tool);
  } catch {
    // 非法正则按字面量匹配，避免配置错误炸掉整个循环
    return spec.matcher === tool;
  }
}

function runHook(spec: HookSpec, payload: Record<string, unknown>, cwd: string): Promise<{ code: number; output: string }> {
  const timeout = Math.max(100, Math.min(120_000, spec.timeoutMs ?? DEFAULT_TIMEOUT));
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let child;
    try {
      // POSIX 独立进程组：超时能连钩子派生的子进程一起终止
      child = spawn(spec.command, { cwd, shell: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      resolve({ code: -1, output: `钩子启动失败：${err instanceof Error ? err.message : String(err)}` });
      return;
    }
    const finish = (code: number): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, output: [stdout.trim(), stderr.trim()].filter(Boolean).join('\n').slice(0, 2000) });
    };
    const timer = setTimeout(() => {
      killTree(child);
      finish(-1);
    }, timeout);
    child.stdout?.on('data', (b: Buffer) => { if (stdout.length < 4000) stdout += b.toString(); });
    child.stderr?.on('data', (b: Buffer) => { if (stderr.length < 4000) stderr += b.toString(); });
    child.on('error', (err) => finish(err.message.includes('ENOENT') ? 127 : -1));
    child.on('close', (code) => finish(code ?? 0));
    child.stdin?.on('error', () => { /* 钩子不读 stdin 时忽略 EPIPE */ });
    try {
      child.stdin?.end(JSON.stringify(payload));
    } catch { /* 忽略 */ }
  });
}

/**
 * 执行某事件的全部匹配钩子。
 * PreToolUse：任一钩子非 0 退出即拦截（blocked=true）。
 * PostToolUse：永不拦截，失败信息汇总为附注。
 * 未信任的项目级钩子不执行，以附注告知（不拦截工具本身）。
 */
export async function fireHooks(
  cfg: Config,
  event: HookEvent,
  tool: string,
  args: Record<string, unknown>,
  result?: { ok: boolean; output: string },
): Promise<HookOutcome> {
  const notes: string[] = [];
  if (!projectHooksTrusted(cfg) && (readHookFile(projectHookFile(cfg))[event] ?? []).length > 0) {
    notes.push('项目级 hooks 未获信任，已跳过（在 TUI 中确认信任，或用 /hooks-trust）。');
  }
  const hooks = loadHooks(cfg)[event] ?? [];
  const matched = hooks.filter((h) => matches(h, tool));
  if (matched.length === 0) return { blocked: false, message: notes.join('\n') };
  for (const spec of matched) {
    const payload: Record<string, unknown> = { event, tool, args, cwd: cfg.cwd };
    if (result) payload.result = { ok: result.ok, output: result.output.slice(0, 4000) };
    const { code, output } = await runHook(spec, payload, cfg.cwd);
    if (code !== 0) {
      if (event === 'PreToolUse') {
        return { blocked: true, message: `钩子拦截了 ${tool}（退出码 ${code}）${output ? `：${output}` : ''}` };
      }
      notes.push(`PostToolUse 钩子失败（退出码 ${code}）${output ? `：${output}` : ''}`);
    } else if (event === 'PostToolUse' && output) {
      notes.push(output);
    }
  }
  return { blocked: false, message: notes.join('\n') };
}
