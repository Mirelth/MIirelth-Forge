import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

/**
 * OS 级命令沙箱：把 bash 命令包进内核强制的边界里。
 *
 * 与 Codex CLI 的差距说明（诚实版）：
 * - macOS：sandbox-exec（Seatbelt）默认拒绝，只放行工作目录与临时目录的读写、网络按需。
 * - Linux：bubblewrap（bwrap）只读挂载系统目录，可写仅工作目录与私有 /tmp，网络用 --unshare-net 切断。
 * - Windows：没有等价的轻量内核机制（AppContainer 需要原生代码），不假装能沙箱，
 *   明确返回 unsupported，由上层提示用户依赖审批与快照。
 *
 * 机制不存在时返回 null（降级为无沙箱），绝不静默假装已隔离。
 */

export type SandboxKind = 'seatbelt' | 'bubblewrap' | 'unsupported';

export interface SandboxPlan {
  kind: SandboxKind;
  /** 实际 spawn 用的文件与参数；kind=unsupported 时为 null */
  file: string | null;
  args: string[];
  /** 给用户/模型看的一行说明 */
  note: string;
}

export interface SandboxOptions {
  cwd: string;
  /** 是否允许命令访问网络 */
  network: boolean;
  /** 额外可写目录（绝对路径），例如包管理器缓存 */
  extraWritable?: string[];
}

let cachedKind: SandboxKind | null = null;

function exists(bin: string): boolean {
  const probe = process.platform === 'win32' ? 'where' : 'which';
  try {
    const r = spawnSync(probe, [bin], { stdio: 'ignore', windowsHide: true });
    return r.status === 0;
  } catch {
    return false;
  }
}

/** 当前平台可用的沙箱机制（探测一次后缓存） */
export function detectSandbox(): SandboxKind {
  if (cachedKind) return cachedKind;
  if (process.platform === 'darwin' && exists('sandbox-exec')) cachedKind = 'seatbelt';
  else if (process.platform === 'linux' && exists('bwrap')) cachedKind = 'bubblewrap';
  else cachedKind = 'unsupported';
  return cachedKind;
}

/** 测试用：重置探测缓存 */
export function resetSandboxCache(): void {
  cachedKind = null;
}

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Seatbelt 策略里的字符串是双引号语义（反斜杠转义），不是 shell 单引号 */
export function seatbeltQuote(s: string): string {
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** Seatbelt 策略：默认拒绝一切，逐项放行 */
export function seatbeltProfile(opts: SandboxOptions): string {
  const writable = [opts.cwd, os.tmpdir(), '/private/tmp', '/dev/null', '/dev/zero', '/dev/random', '/dev/urandom', ...(opts.extraWritable ?? [])];
  const lines = [
    '(version 1)',
    '(deny default)',
    '(allow process-exec*)',
    '(allow process-fork)',
    '(allow signal (target self))',
    '(allow sysctl-read)',
    '(allow mach-lookup)',
    '(allow file-read*)',
    ...writable.map((p) => `(allow file-write* (subpath ${seatbeltQuote(p)}))`),
    '(allow file-write-data (literal "/dev/null"))',
    '(allow file-ioctl (literal "/dev/null"))',
  ];
  if (opts.network) lines.push('(allow network*)');
  return lines.join('\n');
}

/**
 * 生成沙箱执行计划。kind=unsupported 或机制缺失时 file=null，
 * 上层应照常执行命令但在输出里注明「无 OS 沙箱」。
 */
export function planSandbox(command: string, opts: SandboxOptions): SandboxPlan {
  const kind = detectSandbox();
  if (kind === 'seatbelt') {
    const profile = seatbeltProfile(opts);
    return {
      kind,
      file: 'sandbox-exec',
      args: ['-p', profile, '/bin/sh', '-c', command],
      note: `OS 沙箱：macOS Seatbelt（可写=工作目录+临时目录，网络=${opts.network ? '允许' : '禁止'}）`,
    };
  }
  if (kind === 'bubblewrap') {
    const args = [
      '--ro-bind', '/', '/',
      '--dev', '/dev',
      '--proc', '/proc',
      '--tmpfs', '/tmp',
      '--bind', opts.cwd, opts.cwd,
      '--chdir', opts.cwd,
      '--die-with-parent',
      '--new-session',
    ];
    for (const dir of opts.extraWritable ?? []) args.push('--bind', dir, dir);
    if (!opts.network) args.push('--unshare-net');
    args.push('--', '/bin/sh', '-c', command);
    return {
      kind,
      file: 'bwrap',
      args,
      note: `OS 沙箱：bubblewrap（可写=工作目录+私有/tmp，网络=${opts.network ? '允许' : '禁止'}）`,
    };
  }
  return {
    kind: 'unsupported',
    file: null,
    args: [],
    note: process.platform === 'win32'
      ? '无 OS 沙箱：Windows 暂无等价轻量内核机制，命令安全依赖审批与快照回滚'
      : '无 OS 沙箱：未检测到 sandbox-exec / bwrap，命令安全依赖审批与快照回滚',
  };
}

/** 沙箱机制自检：在沙箱里尝试写工作目录外的文件，必须失败才算有效 */
export function sandboxSelfCheck(opts: SandboxOptions): { available: boolean; enforced: boolean; detail: string } {
  const kind = detectSandbox();
  if (kind === 'unsupported') return { available: false, enforced: false, detail: '当前平台无可用 OS 沙箱机制' };
  const outside = path.join(os.homedir(), `.forge-sandbox-probe-${process.pid}`);
  const probeCmd = process.platform === 'win32'
    ? `echo probe > "${outside}"`
    : `echo probe > ${shQuote(outside)}`;
  const plan = planSandbox(probeCmd, { ...opts, network: false });
  if (!plan.file) return { available: false, enforced: false, detail: plan.note };
  try {
    const r = spawnSync(plan.file, plan.args, { stdio: 'ignore', timeout: 15_000, windowsHide: true });
    const leaked = fs.existsSync(outside);
    if (leaked) {
      try { fs.rmSync(outside); } catch { /* 忽略 */ }
      return { available: true, enforced: false, detail: '沙箱未生效：探针文件写到了工作目录外' };
    }
    return { available: true, enforced: r.status !== 0, detail: r.status !== 0 ? '沙箱生效：越界写入被内核拒绝' : '探针命令成功但文件未出现（异常，视为未验证）' };
  } catch (err) {
    return { available: true, enforced: false, detail: `沙箱探测失败：${err instanceof Error ? err.message : String(err)}` };
  }
}

/** 供 runCommand 使用：按平台选择 spawn 方式 */
export function spawnSandboxed(
  command: string,
  opts: SandboxOptions,
): { child: ReturnType<typeof spawn>; plan: SandboxPlan } {
  const plan = planSandbox(command, opts);
  if (plan.file) {
    const child = spawn(plan.file, plan.args, {
      cwd: opts.cwd,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { child, plan };
  }
  const child = spawn(command, {
    cwd: opts.cwd,
    shell: true,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return { child, plan };
}