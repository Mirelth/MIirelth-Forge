import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { analyzeCommand, readOnlyCommand } from '../util/shellparse.ts';
import { resolveWithin } from '../util/paths.ts';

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
  // 与授权共用同一套平台感知分析：操作符/替换/展开一律建快照，
  // 白名单还要看参数（git diff --output=、find -delete、git branch -dfoo 等）
  const analysis = analyzeCommand(trimmed);
  if (analysis.hasOperators) return true;
  return !readOnlyCommand(analysis.tokens);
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

interface WalkResult {
  files: string[];
  /** 枚举是否完整：撞上限/读不了的目录都算不完整，清单不完整时恢复绝不删文件 */
  complete: boolean;
}

function walkFiles(root: string, maxFiles = MAX_COPY_FILES, maxDepth = 20): WalkResult {
  const out: string[] = [];
  let complete = true;
  const visit = (dir: string, depth: number): void => {
    if (depth > maxDepth || out.length >= maxFiles) {
      complete = false;
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      complete = false;
      return;
    }
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(abs, depth + 1);
      else if (entry.isFile()) out.push(abs);
      if (out.length >= maxFiles) {
        complete = false;
        return;
      }
    }
  };
  visit(root, 0);
  return { files: out, complete };
}

/** 清单枚举：不受拷贝数量限制（拷贝可以跳过，清单必须完整），只留防失控的硬上限 */
const MANIFEST_MAX_FILES = 200_000;
const MANIFEST_MAX_DEPTH = 64;

/** 删除时必须跳过的路径：永远不碰依赖目录与构建产物 */
function deletable(rel: string): boolean {
  const first = rel.split('/')[0];
  return !IGNORED_DIRS.has(first);
}

interface IgnoredList {
  /** 仓库相对路径（用 / 分隔），含只进清单、因超限没拷贝的文件 */
  files: string[];
  /** 枚举是否完整：git 命令失败、目录读不了、撞上限都算不完整，恢复时据此零删除 */
  complete: boolean;
}

/** 旁路清单的读取结果；缺失/损坏时 present 为 null，恢复保持零删除 */
interface IgnoredManifest {
  present: Set<string> | null;
  skipped: number;
  complete: boolean;
  missing: boolean;
}

/**
 * 枚举仓库里被 .gitignore 忽略的文件。--directory 让整目录被忽略的项折叠成一条，
 * 首段命中 IGNORED_DIRS 的直接跳过，不枚举 node_modules/dist/build 这类大目录。
 */
function listIgnored(cwd: string): IgnoredList {
  let raw: string;
  try {
    raw = runGit(cwd, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z']);
  } catch {
    return { files: [], complete: false };
  }
  const out: string[] = [];
  let complete = true;
  for (const entry of raw.split('\0')) {
    if (!entry) continue;
    if (out.length >= MANIFEST_MAX_FILES) {
      complete = false;
      break;
    }
    if (entry.endsWith('/')) {
      const rel = entry.slice(0, -1);
      if (IGNORED_DIRS.has(rel.split('/')[0])) continue;
      const dirAbs = path.join(cwd, rel);
      let dirStat: fs.Stats;
      try {
        dirStat = fs.lstatSync(dirAbs);
      } catch {
        complete = false;
        continue;
      }
      if (!dirStat.isDirectory()) {
        // 符号链接/junction：只把路径记进清单当 skipped，绝不跟随枚举外部内容
        out.push(rel);
        continue;
      }
      // 目录本身被忽略但不是依赖/产物目录：继续枚举里面的文件，清单才完整
      const walk = walkFiles(dirAbs, MANIFEST_MAX_FILES - out.length, MANIFEST_MAX_DEPTH);
      if (!walk.complete) complete = false;
      for (const abs of walk.files) {
        out.push(path.relative(cwd, abs).split(path.sep).join('/'));
        if (out.length >= MANIFEST_MAX_FILES) {
          complete = false;
          break;
        }
      }
    } else {
      out.push(entry);
    }
  }
  return { files: out, complete };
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
      // ignored 文件（.env 等）不在 git 树里，用限量旁路拷贝兜底；失败只降级为 complete:false，
      // 绝不影响上面已经建好的 tracked 快照
      this.createIgnoredSidecar(id);
      return { id, createdAt: now, label, kind: 'git' };
    } catch {
      this.nextId = id;
      return null;
    } finally {
      try { fs.rmSync(tmpIndex, { force: true }); } catch { /* 忽略 */ }
    }
  }

  /**
   * 把 ignored 文件限量拷到 copyRoot()/<id>/，与 tracked 影子 ref 并列。
   * 清单记录枚举到的全部 ignored 文件（含因体积/数量没拷的），恢复时据此区分新增与未备份。
   */
  private createIgnoredSidecar(id: number): void {
    const target = path.join(this.copyRoot(), String(id));
    const manifest: string[] = [];
    const skipped: string[] = [];
    let copied = 0;
    let complete = false;
    try {
      fs.mkdirSync(target, { recursive: true });
      const listed = listIgnored(this.cwd);
      complete = listed.complete;
      let overLimit = false;
      for (const rel of listed.files) {
        manifest.push(rel);
        if (overLimit || !deletable(rel) || rel === MANIFEST_NAME) {
          skipped.push(rel);
          continue;
        }
        if (copied >= MAX_COPY_FILES) {
          overLimit = true;
          skipped.push(rel);
          continue;
        }
        try {
          // resolveWithin：真实路径必须还在 cwd 内（含祖先 junction/symlink），再 lstat 只拷普通文件
          const safe = resolveWithin(this.cwd, rel);
          const stat = fs.lstatSync(safe);
          if (!stat.isFile()) {
            skipped.push(rel);
            continue;
          }
          if (stat.size > MAX_COPY_FILE) {
            skipped.push(rel);
            continue;
          }
          const dest = path.join(target, rel);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.copyFileSync(safe, dest);
          copied += 1;
        } catch {
          skipped.push(rel);
        }
      }
    } catch {
      complete = false;
    } finally {
      try {
        if (fs.existsSync(target)) {
          fs.writeFileSync(path.join(target, MANIFEST_NAME), JSON.stringify({ files: manifest, skipped, complete }), 'utf8');
        }
      } catch { /* 旁路失败不影响 tracked 快照 */ }
    }
  }

  private createCopy(label: string, now: number): Snapshot | null {
    const id = this.nextId++;
    const target = path.join(this.copyRoot(), String(id));
    try {
      fs.mkdirSync(target, { recursive: true });
      // 清单记录快照时刻的全部文件（含因体积/数量被跳过拷贝的），
      // 恢复时据此区分「快照后新增」与「快照里就有但没拷」，后者绝不能删。
      // 清单枚举与拷贝限量分开：拷贝到 5000 个就停，但清单继续数到硬上限，
      // 否则超量文件不进清单、恢复时被当「新增」误删
      const walk = walkFiles(this.cwd, MANIFEST_MAX_FILES, MANIFEST_MAX_DEPTH);
      const manifest: string[] = [];
      const skipped: string[] = [];
      let copied = 0;
      for (const abs of walk.files) {
        const rel = path.relative(this.cwd, abs).split(path.sep).join('/');
        manifest.push(rel);
        if (copied >= MAX_COPY_FILES) {
          skipped.push(rel);
          continue;
        }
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
        copied++;
      }
      fs.writeFileSync(path.join(target, MANIFEST_NAME), JSON.stringify({ files: manifest, skipped, complete: walk.complete }), 'utf8');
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
      // 快照之后新增、且未被忽略的文件要清掉，否则「撤销」会留下残渣；
      // 但同时豁免 tree 与 ignored 旁路清单，避免 info/exclude/全局 excludes 变化后被另一相误删
      const keep = new Set(runGit(this.cwd, ['ls-tree', '-r', '--name-only', tree]).split('\n').filter(Boolean));
      const ignoredManifest = this.readIgnoredManifest(id);
      const untracked = runGit(this.cwd, ['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean);
      let removed = 0;
      for (const rel of untracked) {
        if (!deletable(rel) || keep.has(rel) || ignoredManifest.present?.has(rel)) continue;
        try {
          fs.rmSync(resolveWithin(this.cwd, rel), { force: true });
          removed++;
        } catch { /* 忽略 */ }
      }
      const savedIndex = path.join(forgeDir, `ck-${id}.index`);
      if (fs.existsSync(savedIndex)) fs.copyFileSync(savedIndex, path.join(gitDir, 'index'));
      const ignoredNote = this.restoreIgnoredSidecar(id, keep, ignoredManifest);
      return `已回到快照 #${id}（恢复 ${keep.size} 个文件${removed ? `，删除 ${removed} 个快照后新增的文件` : ''}）${ignoredNote}。`;
    } catch (err) {
      return `恢复到快照 #${id} 失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      try { fs.rmSync(tmpIndex, { force: true }); } catch { /* 忽略 */ }
    }
  }

  /** 读取旁路清单（缺失=旧快照，损坏/非法=不可用），供两相删除共用 */
  private readIgnoredManifest(id: number): IgnoredManifest {
    const manifestFile = path.join(this.copyRoot(), String(id), MANIFEST_NAME);
    if (!fs.existsSync(manifestFile)) return { present: null, skipped: 0, complete: false, missing: true };
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as { files?: unknown; skipped?: unknown; complete?: unknown };
      if (!Array.isArray(parsed.files)) return { present: null, skipped: 0, complete: false, missing: false };
      return {
        present: new Set(parsed.files.filter((f): f is string => typeof f === 'string')),
        skipped: Array.isArray(parsed.skipped) ? parsed.skipped.length : 0,
        complete: parsed.complete === true,
        missing: false,
      };
    } catch {
      return { present: null, skipped: 0, complete: false, missing: false };
    }
  }

  /**
   * ignored 相恢复：只删「当前 ignored 枚举里、tree keep 与快照清单里都没有」的文件，再按字节回写旁路拷贝。
   * 清单缺失（旧快照）/不完整（创建或当前枚举失败）时零删除；skipped 与 deletable 拦截项永不删。
   */
  private restoreIgnoredSidecar(id: number, keep: Set<string>, manifest: IgnoredManifest): string {
    const source = path.join(this.copyRoot(), String(id));
    if (manifest.missing) return '；旧快照没有 ignored 旁路，未改动 ignored 文件';
    const present = manifest.present;
    if (!present) return '；ignored 清单无法读取，未删除任何 ignored 文件';
    let incomplete = !manifest.complete;
    const skippedCount = manifest.skipped;
    let removed = 0;
    if (!incomplete) {
      const current = listIgnored(this.cwd);
      if (current.complete) {
        for (const rel of current.files) {
          // present 含 skipped；keep 兜住快照后新增 ignore 规则导致 tree 内文件出现在 ignored 枚举的情况
          if (present.has(rel) || keep.has(rel) || !deletable(rel)) continue;
          try {
            // 删除同样走真实路径边界：祖先被换成 junction/symlink 时拒绝，不删外部文件
            fs.rmSync(resolveWithin(this.cwd, rel), { force: true });
            removed += 1;
          } catch { /* 忽略 */ }
        }
      } else {
        incomplete = true;
      }
    }
    let restored = 0;
    let failed = 0;
    try {
      for (const abs of walkFiles(source, MANIFEST_MAX_FILES, MANIFEST_MAX_DEPTH).files) {
        const rel = path.relative(source, abs).split(path.sep).join('/');
        if (rel === MANIFEST_NAME) continue;
        try {
          // resolveWithin 覆盖目标不存在时最近已存在祖先；越界（含祖先链接）直接记失败、不跟随
          const dest = resolveWithin(this.cwd, rel);
          let existing: fs.Stats | null = null;
          try {
            existing = fs.lstatSync(dest);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
          }
          if (existing && !existing.isFile()) {
            failed += 1;
            continue;
          }
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.copyFileSync(abs, dest);
          restored += 1;
        } catch {
          failed += 1;
        }
      }
    } catch {
      failed += 1;
    }
    const bits = [`ignored 恢复 ${restored} 个`];
    if (removed) bits.push(`删除 ${removed} 个快照后新增`);
    if (skippedCount) bits.push(`${skippedCount} 个未备份（超限或非普通文件）、保持现状`);
    if (failed) bits.push(`${failed} 个回写失败`);
    if (incomplete) bits.push('清单不完整，未删除任何 ignored 文件');
    return `；${bits.join('，')}`;
  }

  private restoreCopy(id: number): string {
    const source = path.join(this.copyRoot(), String(id));
    if (!fs.existsSync(source)) return `没有找到快照 #${id}。`;
    try {
      const keep = new Set<string>();
      for (const abs of walkFiles(source, MANIFEST_MAX_FILES, MANIFEST_MAX_DEPTH).files) {
        const rel = path.relative(source, abs).split(path.sep).join('/');
        if (rel !== MANIFEST_NAME) keep.add(rel);
      }
      // 快照时刻的完整清单（含被跳过拷贝的大文件/超量文件）；旧格式快照没有清单、
      // 或清单标记不完整（枚举撞上限/目录读不了），都无法区分「新增」与「没拷」，
      // 宁可保留全部现有文件也不误删
      let present: Set<string> | null = null;
      let incomplete = false;
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(source, MANIFEST_NAME), 'utf8')) as { files?: unknown; complete?: unknown };
        if (Array.isArray(parsed.files)) {
          present = new Set(parsed.files.filter((f): f is string => typeof f === 'string'));
          if (parsed.complete === false) incomplete = true;
        }
      } catch {
        present = null;
      }
      let removed = 0;
      if (present && !incomplete) {
        const current = walkFiles(this.cwd, MANIFEST_MAX_FILES, MANIFEST_MAX_DEPTH);
        // 当前枚举不完整时也不能删：漏枚举的既有文件会被误判为新增
        if (current.complete) {
          for (const abs of current.files) {
            const rel = path.relative(this.cwd, abs).split(path.sep).join('/');
            if (present.has(rel) || !deletable(rel)) continue;
            try {
              fs.rmSync(abs, { force: true });
              removed++;
            } catch { /* 忽略 */ }
          }
        } else {
          incomplete = true;
        }
      }
      for (const rel of keep) {
        const dest = path.join(this.cwd, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(path.join(source, rel), dest);
      }
      const note = present && !incomplete ? '' : '（文件清单缺失或不完整，未删除任何现有文件）';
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
