import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

/**
 * 改动前的快照。git 仓库里走影子 ref（refs/forge/checkpoints/N），
 * 只碰 .git 内部，不进 git log、不动当前分支；非 git 目录降级为文件拷贝。
 */

const IGNORED_DIRS = new Set([
  'node_modules', '.git', '.forge', '.svn', '.hg', 'vendor', '__pycache__',
  '.venv', 'dist', 'build', 'target', '.next', '.cache',
]);
const MAX_COPY_FILE = 2 * 1024 * 1024;
const MAX_COPY_FILES = 5000;
/** 非 git 快照的文件清单：恢复时只删除「清单里没有」的文件，没拷进快照的既有文件绝不误删 */
const MANIFEST_NAME = '.forge-manifest.json';

/** 明显只读的 bash 命令不建快照，避免连续查询把仓库反复哈希一遍 */
const READ_ONLY_COMMANDS = new Set([
  'ls', 'cat', 'head', 'tail', 'wc', 'pwd', 'which', 'echo', 'stat', 'file',
  'rg', 'fd', 'find', 'du', 'df', 'env', 'date', 'whoami', 'uname',
]);

/** 白名单命令带上这些参数就可能写/删文件（find -delete、tee 等），不再视为只读 */
const MUTATING_FLAGS = new Set(['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls']);

/** git 的这些子命令只读；branch/remote/config 等可写形式不在此列，一律建快照 */
const GIT_READ_ONLY_SUBS = new Set([
  'status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'ls-tree',
  'blame', 'describe', 'shortlog', 'cat-file', 'for-each-ref', 'reflog',
]);

/** 引号外的重定向与控制操作符：出现即按可写处理 */
function hasWriteOperators(command: string): boolean {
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

const WRITE_TOOLS = new Set(['write_file', 'edit_file', 'apply_patch']);

export interface Snapshot {
  id: number;
  createdAt: number;
  label: string;
  kind: 'git' | 'copy';
}

export interface SnapshotEntry extends Snapshot {
  summary: string;
}

export function bashNeedsSnapshot(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  // `echo x > file`、`find . -delete`、`a && b`：白名单首词不代表整条命令只读
  if (hasWriteOperators(trimmed)) return true;
  const tokens = trimmed.split(/\s+/);
  const first = tokens[0] ?? '';
  if (first === 'git') {
    const sub = tokens[1] ?? '';
    if (sub === 'branch' || sub === 'tag') {
      // 纯列表形式只读；带删除/改名/新建参数则可写
      return tokens.slice(2).some((t) => /^-(d|D|-delete|-m|-M|-move|-c|-C|-copy|-f|-force)$/.test(t) || !t.startsWith('-'));
    }
    return !GIT_READ_ONLY_SUBS.has(sub);
  }
  if (!READ_ONLY_COMMANDS.has(first)) return true;
  if (first === 'find' && tokens.some((t) => MUTATING_FLAGS.has(t))) return true;
  return false;
}

function gitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_AUTHOR_NAME: 'forge',
    GIT_AUTHOR_EMAIL: 'forge@localhost',
    GIT_COMMITTER_NAME: 'forge',
    GIT_COMMITTER_EMAIL: 'forge@localhost',
    // 快照必须字节级忠实：不受用户全局 core.autocrlf / safecrlf / filemode 影响，
    // 否则 Windows 上 checkout 会把 LF 转成 CRLF，恢复后内容与快照不一致
    GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: 'core.autocrlf',
    GIT_CONFIG_VALUE_0: 'false',
    GIT_CONFIG_KEY_1: 'core.safecrlf',
    GIT_CONFIG_VALUE_1: 'false',
    GIT_CONFIG_KEY_2: 'core.filemode',
    GIT_CONFIG_VALUE_2: 'false',
    ...extra,
  };
}

function runGit(cwd: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv(env), stdio: ['ignore', 'pipe', 'pipe'] });
}

function walkFiles(root: string): string[] {
  const out: string[] = [];
  const visit = (dir: string, depth: number): void => {
    if (depth > 20 || out.length >= MAX_COPY_FILES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(abs, depth + 1);
      else if (entry.isFile()) out.push(abs);
      if (out.length >= MAX_COPY_FILES) return;
    }
  };
  visit(root, 0);
  return out;
}

/** 删除时必须跳过的路径：永远不碰依赖目录与构建产物 */
function deletable(rel: string): boolean {
  const first = rel.split('/')[0];
  return !IGNORED_DIRS.has(first);
}

export class SnapshotStore {
  private readonly cwd: string;
  private readonly dataDir: string;
  private readonly sessionId: string;
  private readonly gitDir: string | null;
  private nextId = 1;
  private last: Snapshot | null = null;

  constructor(cwd: string, dataDir: string, sessionId: string) {
    this.cwd = cwd;
    this.dataDir = dataDir;
    this.sessionId = sessionId;
    this.gitDir = detectGitDir(cwd);
    this.nextId = this.scanExistingIds() + 1;
  }

  get isGit(): boolean {
    return this.gitDir !== null;
  }

  get latest(): Snapshot | null {
    return this.last;
  }

  private scanExistingIds(): number {
    if (!this.gitDir) return this.copyRootIds();
    try {
      const out = runGit(this.cwd, ['for-each-ref', '--format=%(refname)', 'refs/forge/checkpoints']);
      const ids = out.split('\n').map((line) => Number(line.split('/').pop())).filter((n) => Number.isFinite(n) && n > 0);
      return ids.length ? Math.max(...ids) : 0;
    } catch {
      return 0;
    }
  }

  private copyRootIds(): number {
    try {
      const dir = this.copyRoot();
      const ids = fs.readdirSync(dir).map(Number).filter((n) => Number.isFinite(n) && n > 0);
      return ids.length ? Math.max(...ids) : 0;
    } catch {
      return 0;
    }
  }

  private copyRoot(): string {
    return path.join(this.dataDir, 'checkpoints', this.sessionId);
  }

  /** 每次写入前各建一个快照：秒级去重会让 /undo 一次回滚多次写入，宁可多哈希也不合并 */
  create(label: string): Snapshot | null {
    const now = Date.now();
    const snapshot = this.gitDir ? this.createGit(label, now) : this.createCopy(label, now);
    if (snapshot) this.last = snapshot;
    return snapshot;
  }

  private createGit(label: string, now: number): Snapshot | null {
    const gitDir = this.gitDir as string;
    const forgeDir = path.join(gitDir, 'forge');
    const tmpIndex = path.join(forgeDir, 'tmp-index');
    const id = this.nextId++;
    try {
      fs.mkdirSync(forgeDir, { recursive: true });
      const env = { GIT_INDEX_FILE: tmpIndex };
      let hasHead = true;
      try {
        runGit(this.cwd, ['rev-parse', '--verify', 'HEAD']);
      } catch {
        hasHead = false;
      }
      if (hasHead) runGit(this.cwd, ['read-tree', 'HEAD'], env);
      else runGit(this.cwd, ['read-tree', '--empty'], env);
      runGit(this.cwd, ['add', '-A'], env);
      const tree = runGit(this.cwd, ['write-tree'], env).trim();
      const commitArgs = ['commit-tree', tree, '-m', `forge checkpoint ${id} · ${label}`];
      if (hasHead) commitArgs.push('-p', 'HEAD');
      const commit = runGit(this.cwd, commitArgs, env).trim();
      runGit(this.cwd, ['update-ref', `refs/forge/checkpoints/${id}`, commit]);
      const realIndex = path.join(gitDir, 'index');
      if (fs.existsSync(realIndex)) fs.copyFileSync(realIndex, path.join(forgeDir, `ck-${id}.index`));
      return { id, createdAt: now, label, kind: 'git' };
    } catch {
      this.nextId = id;
      return null;
    } finally {
      try { fs.rmSync(tmpIndex, { force: true }); } catch { /* 忽略 */ }
    }
  }

  private createCopy(label: string, now: number): Snapshot | null {
    const id = this.nextId++;
    const target = path.join(this.copyRoot(), String(id));
    try {
      fs.mkdirSync(target, { recursive: true });
      // 清单记录快照时刻的全部文件（含因体积/数量被跳过拷贝的），
      // 恢复时据此区分「快照后新增」与「快照里就有但没拷」，后者绝不能删
      const manifest: string[] = [];
      const skipped: string[] = [];
      for (const abs of walkFiles(this.cwd)) {
        const rel = path.relative(this.cwd, abs).split(path.sep).join('/');
        manifest.push(rel);
        try {
          if (fs.statSync(abs).size > MAX_COPY_FILE) {
            skipped.push(rel);
            continue;
          }
        } catch {
          skipped.push(rel);
          continue;
        }
        const dest = path.join(target, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(abs, dest);
      }
      fs.writeFileSync(path.join(target, MANIFEST_NAME), JSON.stringify({ files: manifest, skipped }), 'utf8');
      return { id, createdAt: now, label, kind: 'copy' };
    } catch {
      this.nextId = id;
      return null;
    }
  }

  list(): SnapshotEntry[] {
    if (!this.gitDir) return this.listCopy();
    try {
      const out = runGit(this.cwd, [
        'for-each-ref',
        '--sort=refname',
        '--format=%(refname)%09%(creatordate:unix)%09%(subject)',
        'refs/forge/checkpoints',
      ]);
      return out
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [ref, at, subject] = line.split('\t');
          const id = Number(ref.split('/').pop());
          return {
            id,
            createdAt: Number(at) * 1000,
            label: (subject ?? '').replace(/^forge checkpoint \d+ · /, ''),
            kind: 'git' as const,
            summary: `#${id}`,
          };
        })
        .filter((entry) => Number.isFinite(entry.id));
    } catch {
      return [];
    }
  }

  private listCopy(): SnapshotEntry[] {
    try {
      const dir = this.copyRoot();
      return fs
        .readdirSync(dir)
        .map(Number)
        .filter((n) => Number.isFinite(n) && n > 0)
        .sort((a, b) => a - b)
        .map((id) => ({
          id,
          createdAt: fs.statSync(path.join(dir, String(id))).mtimeMs,
          label: '',
          kind: 'copy' as const,
          summary: `#${id}`,
        }));
    } catch {
      return [];
    }
  }

  /** 回到指定快照（默认最近一个）；返回给用户看的说明 */
  restore(id?: number): string {
    const target = id ?? this.last?.id ?? this.list().at(-1)?.id;
    if (!target) return '还没有任何快照，无法撤销。';
    return this.gitDir ? this.restoreGit(target) : this.restoreCopy(target);
  }

  private restoreGit(id: number): string {
    const gitDir = this.gitDir as string;
    const forgeDir = path.join(gitDir, 'forge');
    const tmpIndex = path.join(forgeDir, 'tmp-index');
    const env = { GIT_INDEX_FILE: tmpIndex };
    try {
      const ref = `refs/forge/checkpoints/${id}`;
      const tree = runGit(this.cwd, ['rev-parse', `${ref}^{tree}`]).trim();
      runGit(this.cwd, ['read-tree', tree], env);
      runGit(this.cwd, ['checkout-index', '-a', '-f'], env);
      // 快照之后新增、且未被忽略的文件要清掉，否则「撤销」会留下残渣
      const keep = new Set(runGit(this.cwd, ['ls-tree', '-r', '--name-only', tree]).split('\n').filter(Boolean));
      const untracked = runGit(this.cwd, ['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean);
      let removed = 0;
      for (const rel of untracked) {
        if (!deletable(rel) || keep.has(rel)) continue;
        try {
          fs.rmSync(path.join(this.cwd, rel), { force: true });
          removed++;
        } catch { /* 忽略 */ }
      }
      const savedIndex = path.join(forgeDir, `ck-${id}.index`);
      if (fs.existsSync(savedIndex)) fs.copyFileSync(savedIndex, path.join(gitDir, 'index'));
      return `已回到快照 #${id}（恢复 ${keep.size} 个文件${removed ? `，删除 ${removed} 个快照后新增的文件` : ''}）。`;
    } catch (err) {
      return `恢复到快照 #${id} 失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      try { fs.rmSync(tmpIndex, { force: true }); } catch { /* 忽略 */ }
    }
  }

  private restoreCopy(id: number): string {
    const source = path.join(this.copyRoot(), String(id));
    if (!fs.existsSync(source)) return `没有找到快照 #${id}。`;
    try {
      const keep = new Set<string>();
      for (const abs of walkFiles(source)) {
        const rel = path.relative(source, abs).split(path.sep).join('/');
        if (rel !== MANIFEST_NAME) keep.add(rel);
      }
      // 快照时刻的完整清单（含被跳过拷贝的大文件/超量文件）；旧格式快照没有清单，
      // 无法区分「新增」与「没拷」，宁可保留全部现有文件也不误删
      let present: Set<string> | null = null;
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(source, MANIFEST_NAME), 'utf8')) as { files?: unknown };
        if (Array.isArray(parsed.files)) present = new Set(parsed.files.filter((f): f is string => typeof f === 'string'));
      } catch {
        present = null;
      }
      let removed = 0;
      if (present) {
        for (const abs of walkFiles(this.cwd)) {
          const rel = path.relative(this.cwd, abs).split(path.sep).join('/');
          if (present.has(rel) || !deletable(rel)) continue;
          try {
            fs.rmSync(abs, { force: true });
            removed++;
          } catch { /* 忽略 */ }
        }
      }
      for (const rel of keep) {
        const dest = path.join(this.cwd, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(path.join(source, rel), dest);
      }
      const note = present ? '' : '（该快照缺少文件清单，未删除任何现有文件）';
      return `已回到快照 #${id}（恢复 ${keep.size} 个文件${removed ? `，删除 ${removed} 个快照后新增的文件` : ''}）${note}。`;
    } catch (err) {
      return `恢复到快照 #${id} 失败：${err instanceof Error ? err.message : String(err)}`;
    }
  }
}

function detectGitDir(cwd: string): string | null {
  try {
    const out = execFileSync('git', ['rev-parse', '--absolute-git-dir'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.trim() || null;
  } catch {
    return null;
  }
}

/** 供 loop 判断：这次工具调用是否需要先建快照 */
export function shouldSnapshot(toolName: string, args: Record<string, unknown>): boolean {
  if (WRITE_TOOLS.has(toolName)) return true;
  if (toolName === 'bash') {
    const command = typeof args.command === 'string' ? args.command : '';
    return bashNeedsSnapshot(command);
  }
  return false;
}
