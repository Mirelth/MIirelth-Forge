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
/** 明显只读的 bash 命令不建快照，避免连续查询把仓库反复哈希一遍 */
const READ_ONLY_COMMANDS = new Set([
    'ls', 'cat', 'head', 'tail', 'wc', 'pwd', 'which', 'echo', 'stat', 'file',
    'rg', 'fd', 'find', 'du', 'df', 'env', 'date', 'whoami', 'uname',
]);
const WRITE_TOOLS = new Set(['write_file', 'edit_file', 'apply_patch']);
export function bashNeedsSnapshot(command) {
    const first = command.trim().split(/\s+/)[0] ?? '';
    if (!first)
        return false;
    if (first === 'git') {
        const sub = command.trim().split(/\s+/)[1] ?? '';
        return !['status', 'diff', 'log', 'show', 'branch', 'remote', 'config', 'rev-parse', 'ls-files'].includes(sub);
    }
    return !READ_ONLY_COMMANDS.has(first);
}
function gitEnv(extra = {}) {
    return {
        ...process.env,
        GIT_AUTHOR_NAME: 'forge',
        GIT_AUTHOR_EMAIL: 'forge@localhost',
        GIT_COMMITTER_NAME: 'forge',
        GIT_COMMITTER_EMAIL: 'forge@localhost',
        ...extra,
    };
}
function runGit(cwd, args, env = {}) {
    return execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv(env), stdio: ['ignore', 'pipe', 'pipe'] });
}
function walkFiles(root) {
    const out = [];
    const visit = (dir, depth) => {
        if (depth > 20 || out.length >= MAX_COPY_FILES)
            return;
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        }
        catch {
            return;
        }
        for (const entry of entries) {
            if (IGNORED_DIRS.has(entry.name))
                continue;
            const abs = path.join(dir, entry.name);
            if (entry.isDirectory())
                visit(abs, depth + 1);
            else if (entry.isFile())
                out.push(abs);
            if (out.length >= MAX_COPY_FILES)
                return;
        }
    };
    visit(root, 0);
    return out;
}
/** 删除时必须跳过的路径：永远不碰依赖目录与构建产物 */
function deletable(rel) {
    const first = rel.split('/')[0];
    return !IGNORED_DIRS.has(first);
}
export class SnapshotStore {
    cwd;
    dataDir;
    sessionId;
    gitDir;
    nextId = 1;
    last = null;
    constructor(cwd, dataDir, sessionId) {
        this.cwd = cwd;
        this.dataDir = dataDir;
        this.sessionId = sessionId;
        this.gitDir = detectGitDir(cwd);
        this.nextId = this.scanExistingIds() + 1;
    }
    get isGit() {
        return this.gitDir !== null;
    }
    get latest() {
        return this.last;
    }
    scanExistingIds() {
        if (!this.gitDir)
            return this.copyRootIds();
        try {
            const out = runGit(this.cwd, ['for-each-ref', '--format=%(refname)', 'refs/forge/checkpoints']);
            const ids = out.split('\n').map((line) => Number(line.split('/').pop())).filter((n) => Number.isFinite(n) && n > 0);
            return ids.length ? Math.max(...ids) : 0;
        }
        catch {
            return 0;
        }
    }
    copyRootIds() {
        try {
            const dir = this.copyRoot();
            const ids = fs.readdirSync(dir).map(Number).filter((n) => Number.isFinite(n) && n > 0);
            return ids.length ? Math.max(...ids) : 0;
        }
        catch {
            return 0;
        }
    }
    copyRoot() {
        return path.join(this.dataDir, 'checkpoints', this.sessionId);
    }
    /** 建一个快照；同一秒内的连续写入复用上一个，避免无意义的重复哈希 */
    create(label) {
        const now = Date.now();
        if (this.last && now - this.last.createdAt < 1000)
            return this.last;
        const snapshot = this.gitDir ? this.createGit(label, now) : this.createCopy(label, now);
        if (snapshot)
            this.last = snapshot;
        return snapshot;
    }
    createGit(label, now) {
        const gitDir = this.gitDir;
        const forgeDir = path.join(gitDir, 'forge');
        const tmpIndex = path.join(forgeDir, 'tmp-index');
        const id = this.nextId++;
        try {
            fs.mkdirSync(forgeDir, { recursive: true });
            const env = { GIT_INDEX_FILE: tmpIndex };
            let hasHead = true;
            try {
                runGit(this.cwd, ['rev-parse', '--verify', 'HEAD']);
            }
            catch {
                hasHead = false;
            }
            if (hasHead)
                runGit(this.cwd, ['read-tree', 'HEAD'], env);
            else
                runGit(this.cwd, ['read-tree', '--empty'], env);
            runGit(this.cwd, ['add', '-A'], env);
            const tree = runGit(this.cwd, ['write-tree'], env).trim();
            const commitArgs = ['commit-tree', tree, '-m', `forge checkpoint ${id} · ${label}`];
            if (hasHead)
                commitArgs.push('-p', 'HEAD');
            const commit = runGit(this.cwd, commitArgs, env).trim();
            runGit(this.cwd, ['update-ref', `refs/forge/checkpoints/${id}`, commit]);
            const realIndex = path.join(gitDir, 'index');
            if (fs.existsSync(realIndex))
                fs.copyFileSync(realIndex, path.join(forgeDir, `ck-${id}.index`));
            return { id, createdAt: now, label, kind: 'git' };
        }
        catch {
            this.nextId = id;
            return null;
        }
        finally {
            try {
                fs.rmSync(tmpIndex, { force: true });
            }
            catch { /* 忽略 */ }
        }
    }
    createCopy(label, now) {
        const id = this.nextId++;
        const target = path.join(this.copyRoot(), String(id));
        try {
            fs.mkdirSync(target, { recursive: true });
            for (const abs of walkFiles(this.cwd)) {
                const rel = path.relative(this.cwd, abs);
                try {
                    if (fs.statSync(abs).size > MAX_COPY_FILE)
                        continue;
                }
                catch {
                    continue;
                }
                const dest = path.join(target, rel);
                fs.mkdirSync(path.dirname(dest), { recursive: true });
                fs.copyFileSync(abs, dest);
            }
            return { id, createdAt: now, label, kind: 'copy' };
        }
        catch {
            this.nextId = id;
            return null;
        }
    }
    list() {
        if (!this.gitDir)
            return this.listCopy();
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
                    kind: 'git',
                    summary: `#${id}`,
                };
            })
                .filter((entry) => Number.isFinite(entry.id));
        }
        catch {
            return [];
        }
    }
    listCopy() {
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
                kind: 'copy',
                summary: `#${id}`,
            }));
        }
        catch {
            return [];
        }
    }
    /** 回到指定快照（默认最近一个）；返回给用户看的说明 */
    restore(id) {
        const target = id ?? this.last?.id ?? this.list().at(-1)?.id;
        if (!target)
            return '还没有任何快照，无法撤销。';
        return this.gitDir ? this.restoreGit(target) : this.restoreCopy(target);
    }
    restoreGit(id) {
        const gitDir = this.gitDir;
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
                if (!deletable(rel) || keep.has(rel))
                    continue;
                try {
                    fs.rmSync(path.join(this.cwd, rel), { force: true });
                    removed++;
                }
                catch { /* 忽略 */ }
            }
            const savedIndex = path.join(forgeDir, `ck-${id}.index`);
            if (fs.existsSync(savedIndex))
                fs.copyFileSync(savedIndex, path.join(gitDir, 'index'));
            return `已回到快照 #${id}（恢复 ${keep.size} 个文件${removed ? `，删除 ${removed} 个快照后新增的文件` : ''}）。`;
        }
        catch (err) {
            return `恢复到快照 #${id} 失败：${err instanceof Error ? err.message : String(err)}`;
        }
        finally {
            try {
                fs.rmSync(tmpIndex, { force: true });
            }
            catch { /* 忽略 */ }
        }
    }
    restoreCopy(id) {
        const source = path.join(this.copyRoot(), String(id));
        if (!fs.existsSync(source))
            return `没有找到快照 #${id}。`;
        try {
            const keep = new Set();
            for (const abs of walkFiles(source))
                keep.add(path.relative(source, abs).split(path.sep).join('/'));
            let removed = 0;
            for (const abs of walkFiles(this.cwd)) {
                const rel = path.relative(this.cwd, abs).split(path.sep).join('/');
                if (keep.has(rel) || !deletable(rel))
                    continue;
                try {
                    fs.rmSync(abs, { force: true });
                    removed++;
                }
                catch { /* 忽略 */ }
            }
            for (const rel of keep) {
                const dest = path.join(this.cwd, rel);
                fs.mkdirSync(path.dirname(dest), { recursive: true });
                fs.copyFileSync(path.join(source, rel), dest);
            }
            return `已回到快照 #${id}（恢复 ${keep.size} 个文件${removed ? `，删除 ${removed} 个快照后新增的文件` : ''}）。`;
        }
        catch (err) {
            return `恢复到快照 #${id} 失败：${err instanceof Error ? err.message : String(err)}`;
        }
    }
}
function detectGitDir(cwd) {
    try {
        const out = execFileSync('git', ['rev-parse', '--absolute-git-dir'], {
            cwd,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
        });
        return out.trim() || null;
    }
    catch {
        return null;
    }
}
/** 供 loop 判断：这次工具调用是否需要先建快照 */
export function shouldSnapshot(toolName, args) {
    if (WRITE_TOOLS.has(toolName))
        return true;
    if (toolName === 'bash') {
        const command = typeof args.command === 'string' ? args.command : '';
        return bashNeedsSnapshot(command);
    }
    return false;
}
