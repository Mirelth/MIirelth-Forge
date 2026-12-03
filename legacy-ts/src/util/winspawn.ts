import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';

/**
 * 在显式 PATH 条目中解析可执行文件的绝对路径。
 * 空条目与 skipDirs（如工作目录本身）一律跳过；
 * Windows 按 PATHEXT 依次尝试 .COM/.EXE/.BAT/.CMD；POSIX 校验可执行权限。
 */
export function resolveOnPath(
  command: string,
  envPath: string = process.env.PATH ?? '',
  skipDirs: string[] = [],
): string | null {
  if (!command) return null;
  const win = process.platform === 'win32';
  const normalize = (p: string): string => {
    const abs = path.resolve(p);
    return win ? abs.toLowerCase() : abs;
  };
  const skips = new Set(skipDirs.map(normalize));
  const exts = win
    ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : [''];

  const tryFile = (candidate: string): string | null => {
    try {
      if (!fs.statSync(candidate).isFile()) return null;
      if (!win) fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      return null;
    }
  };

  // 已带路径分隔符时直接检查该路径（含 PATHEXT 补全），不再去 PATH 找
  if (command.includes('/') || command.includes('\\')) {
    const direct = tryFile(command);
    if (direct) return direct;
    if (win && !path.extname(command)) {
      for (const ext of exts) {
        const hit = tryFile(command + ext);
        if (hit) return hit;
      }
    }
    return null;
  }

  for (const raw of envPath.split(path.delimiter)) {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    const base = path.resolve(dir);
    if (skips.has(normalize(base))) continue;
    if (win && path.extname(command)) {
      const hit = tryFile(path.join(base, command));
      if (hit) return hit;
    }
    for (const ext of exts) {
      const hit = tryFile(path.join(base, command + ext));
      if (hit) return hit;
    }
  }
  return null;
}

/**
 * 为 Windows cmd.exe /d /v:off /s /c "..." 转义单个参数：
 * 避免 Node `shell: true` + `args` 触发 DEP0190 告警，同时防止 `& | < > ^ % !` 等元字符被解释。
 */
export function escapeCmdArg(arg: string): string {
  if (/[\r\n]/.test(arg)) {
    throw new Error('Windows .cmd/.bat 参数不能包含换行符');
  }
  if (arg === '') return '""';
  if (!/[\s"&|<>()^;,=%!]/.test(arg)) return arg;
  const escaped = arg
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\*)$/, '$1$1');
  return `"${escaped}"`;
}

/**
 * 跨平台安全启动子进程（永不传 `shell: true` 给带 args 数组的 spawn，避免 DEP0190）。
 * Windows 上对 `.cmd`/`.bat` 显式走 `cmd.exe /d /v:off /s /c` + `windowsVerbatimArguments`，
 * 其余可执行文件直接 `spawn(target, args, { shell: false })`。
 */
export function spawnCrossPlatform(
  command: string,
  args: string[],
  options: SpawnOptions = {},
): ChildProcess {
  if (process.platform !== 'win32') {
    return spawn(command, args, { ...options, shell: false });
  }
  const envPath = typeof options.env?.PATH === 'string'
    ? options.env.PATH
    : typeof options.env?.Path === 'string'
      ? options.env.Path
      : process.env.PATH ?? '';
  const resolved = resolveOnPath(command, envPath) ?? command;
  if (/\.(cmd|bat)$/i.test(resolved)) {
    const cmdLine = `"${[escapeCmdArg(resolved), ...args.map(escapeCmdArg)].join(' ')}"`;
    const comspec = process.env.ComSpec || 'cmd.exe';
    return spawn(comspec, ['/d', '/v:off', '/s', '/c', cmdLine], {
      ...options,
      shell: false,
      windowsVerbatimArguments: true,
      windowsHide: options.windowsHide ?? true,
    });
  }
  return spawn(resolved, args, {
    ...options,
    shell: false,
    windowsHide: options.windowsHide ?? true,
  });
}
