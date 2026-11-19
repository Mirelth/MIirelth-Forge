import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { Config } from '../types.ts';

/**
 * Hooks：在工具执行前后跑用户自己的脚本，对齐 Claude Code / Codex 的钩子机制。
 *
 * 配置位置（两处合并，项目级覆盖同名钩子）：
 *   <dataDir>/hooks.json   全局
 *   <cwd>/.forge/hooks.json 项目级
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
 * 每个钩子默认 10s 超时，超时按失败处理（Pre 拦截，Post 附注）。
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

/** 全局 + 项目级合并；项目级同名事件整体覆盖全局 */
export function loadHooks(cfg: Config): Partial<Record<HookEvent, HookSpec[]>> {
  const global = readHookFile(path.join(cfg.dataDir, 'hooks.json'));
  const project = readHookFile(path.join(cfg.cwd, '.forge', 'hooks.json'));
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
      child = spawn(spec.command, { cwd, shell: true, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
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
      try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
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
 */
export async function fireHooks(
  cfg: Config,
  event: HookEvent,
  tool: string,
  args: Record<string, unknown>,
  result?: { ok: boolean; output: string },
): Promise<HookOutcome> {
  const hooks = loadHooks(cfg)[event] ?? [];
  const matched = hooks.filter((h) => matches(h, tool));
  if (matched.length === 0) return { blocked: false, message: '' };
  const notes: string[] = [];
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