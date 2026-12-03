import { spawn, execFile, type ChildProcess } from 'node:child_process';
import type { Config, ToolResult } from '../types.ts';
import { truncateOutput } from '../util/text.ts';
import { spawnSandboxed, type SandboxPlan } from '../util/sandbox.ts';

function str(args: Record<string, unknown>, key: string, fallback = ''): string {
  const value = args[key];
  return typeof value === 'string' ? value : fallback;
}

function int(args: Record<string, unknown>, key: string, fallback: number): number {
  const value = args[key];
  return typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
}

/**
 * 杀掉整棵进程树，而不只是 shell 本身。
 * 只 kill shell 的话 `npm test` 派生的 vitest 会变成孤儿继续跑，
 * 用户按了 Esc 却还在占 CPU——这是「取消」最容易被做假的地方。
 */
export function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  // 被信号杀死时 exitCode 为 null 但 signalCode 非空：壳已死，孙进程可能还活着，
  // 仍要按 pid 杀树（taskkill /T、进程组 kill 对已死的组长依然能清理组员）
  if (process.platform === 'win32') {
    // /T 连子进程一起杀，/F 强制；进程已退出时 taskkill 会非零退出，忽略即可
    execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
    return;
  }
  try {
    // detached 让子进程成为新进程组的组长，pgid === pid，取负号即整组
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // 已经退出
    }
  }
}

export interface CommandResult {
  code: number;
  output: string;
  cancelled: boolean;
  timedOut: boolean;
  /** 沙箱状态说明；未启用沙箱时为 undefined */
  sandboxNote?: string;
}

export interface RunCommandOptions {
  /** 提供时把命令包进 OS 级沙箱（机制可用时） */
  sandbox?: { network: boolean };
}

/**
 * 不启用沙箱时 `shell: true` 由 Node 选平台默认 shell（POSIX 是 /bin/sh，Windows 是 ComSpec），
 * 比自己拼 `$SHELL` 更稳：用户把 SHELL 设成 fish 之类也不会突然拿不到 -c 语义。
 * 启用沙箱时由 sandbox 模块选择 sandbox-exec / bwrap 包裹。
 */
export function runCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
  options?: RunCommandOptions,
): Promise<CommandResult> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ code: -1, output: '[已取消] 命令未执行', cancelled: true, timedOut: false });
      return;
    }

    let stdout = '';
    let stderr = '';
    let cancelled = false;
    let timedOut = false;
    let child: ChildProcess;
    let plan: SandboxPlan | undefined;
    try {
      if (options?.sandbox) {
        const wrapped = spawnSandboxed(command, { cwd, network: options.sandbox.network });
        child = wrapped.child;
        plan = wrapped.plan;
      } else {
        // POSIX 上用独立进程组，取消时能一次杀掉整棵树
        child = spawn(command, { cwd, shell: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
      }
    } catch (err) {
      resolve({ code: -1, output: `命令启动失败: ${String(err)}`, cancelled: false, timedOut: false });
      return;
    }

    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = (): void => {
      cancelled = true;
      killTree(child);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (b: Buffer) => {
      if (stdout.length < 200_000) stdout += b.toString();
    });
    child.stderr?.on('data', (b: Buffer) => {
      if (stderr.length < 100_000) stderr += b.toString();
    });

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);

    child.on('error', (err) => {
      cleanup();
      resolve({ code: -1, output: `命令启动失败: ${err.message}`, cancelled: false, timedOut: false });
    });
    child.on('close', (code) => {
      cleanup();
      const parts = [stdout];
      if (stderr) parts.push(`[stderr]\n${stderr}`);
      if (cancelled) parts.push('[已取消] 用户取消了这条命令，进程组已终止');
      else if (timedOut) parts.push(`[超时 ${Math.round(timeoutMs / 1000)}s，已终止进程组]`);
      resolve({
        code: cancelled || timedOut ? -1 : (code ?? 0),
        output: parts.filter(Boolean).join('\n'),
        cancelled,
        timedOut,
        sandboxNote: plan?.note,
      });
    });
  });
}

export async function bashTool(
  args: Record<string, unknown>,
  cfg: Config,
  signal?: AbortSignal,
): Promise<ToolResult> {
  const command = str(args, 'command');
  if (!command) return { ok: false, output: '缺少 command 参数' };
  const timeout = Math.max(1, Math.min(600, int(args, 'timeout', 120)));
  const network = args.network === true || cfg.sandboxNetwork;
  const result = await runCommand(command, cfg.cwd, timeout * 1000, signal,
    cfg.sandbox ? { sandbox: { network } } : undefined);
  const body = truncateOutput(result.output.trim() || '(无输出)');
  const note = result.sandboxNote ? `\n[${result.sandboxNote}]` : '';
  if (result.cancelled) return { ok: false, cancelled: true, output: body + note };
  return { ok: result.code === 0, output: `[exit ${result.code}]${note}\n${body}` };
}
