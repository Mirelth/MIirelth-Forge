import fs from 'node:fs';
import path from 'node:path';
import { isBinary, resolveWithin } from "../util/paths.js";
const IGNORED_DIRS = new Set(['node_modules', '.git', '.forge', '.svn', '.hg', 'vendor', '__pycache__', '.venv', 'dist', 'build', 'target']);
const MAX_WALK_FILES = 20_000;
function str(args, key, fallback = '') {
    const value = args[key];
    return typeof value === 'string' ? value : fallback;
}
function int(args, key, fallback) {
    const value = args[key];
    return typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
}
export function globToRegExp(pattern) {
    let out = '^';
    for (let i = 0; i < pattern.length; i++) {
        const c = pattern[i];
        if (c === '*') {
            if (pattern[i + 1] === '*') {
                if (pattern[i + 2] === '/') {
                    out += '(?:.*/)?';
                    i += 2;
                }
                else {
                    out += '.*';
                    i += 1;
                }
            }
            else {
                out += '[^/]*';
            }
        }
        else if (c === '?') {
            out += '[^/]';
        }
        else if ('.+^${}()|[]\\'.includes(c)) {
            out += '\\' + c;
        }
        else {
            out += c;
        }
    }
    return new RegExp(out + '$');
}
export function walk(start, onFile) {
    let count = 0;
    const visit = (dir, depth) => {
        if (depth > 12 || count >= MAX_WALK_FILES)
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
            if (entry.isDirectory()) {
                visit(abs, depth + 1);
            }
            else if (entry.isFile()) {
                count++;
                onFile(abs, path.relative(start, abs).split(path.sep).join('/'));
            }
            if (count >= MAX_WALK_FILES)
                return;
        }
    };
    visit(start, 0);
}
export function globTool(args, cfg) {
    const pattern = str(args, 'pattern');
    if (!pattern)
        return { ok: false, output: '缺少 pattern 参数' };
    const start = resolveWithin(cfg.cwd, str(args, 'path', '.'));
    const re = globToRegExp(pattern);
    const hits = [];
    walk(start, (abs) => {
        const relToCwd = path.relative(cfg.cwd, abs).split(path.sep).join('/');
        if (re.test(relToCwd) || re.test(path.basename(abs)))
            hits.push(relToCwd);
    });
    hits.sort();
    return {
        ok: true,
        output: hits.length
            ? hits.slice(0, 300).join('\n') + (hits.length > 300 ? `\n… 还有 ${hits.length - 300} 项` : '')
            : '没有匹配的文件',
    };
}
export function grepTool(args, cfg) {
    const pattern = str(args, 'pattern');
    if (!pattern)
        return { ok: false, output: '缺少 pattern 参数' };
    let re;
    try {
        re = new RegExp(pattern, 'i');
    }
    catch (err) {
        return { ok: false, output: `无效的正则表达式: ${String(err)}` };
    }
    const start = resolveWithin(cfg.cwd, str(args, 'path', '.'));
    const fileFilter = str(args, 'glob') ? globToRegExp(str(args, 'glob')) : null;
    const limit = Math.max(1, Math.min(500, int(args, 'limit', 100)));
    const hits = [];
    walk(start, (abs, rel) => {
        if (hits.length >= limit)
            return;
        if (fileFilter && !fileFilter.test(rel) && !fileFilter.test(path.basename(abs)))
            return;
        let stat;
        try {
            stat = fs.statSync(abs);
        }
        catch {
            return;
        }
        if (stat.size > 512 * 1024)
            return;
        const buf = fs.readFileSync(abs);
        if (isBinary(buf))
            return;
        const lines = buf.toString('utf8').split('\n');
        const relToCwd = path.relative(cfg.cwd, abs).split(path.sep).join('/');
        for (let i = 0; i < lines.length && hits.length < limit; i++) {
            if (re.test(lines[i]))
                hits.push(`${relToCwd}:${i + 1}: ${lines[i].trim().slice(0, 300)}`);
        }
    });
    return {
        ok: true,
        output: hits.length ? hits.join('\n') + (hits.length >= limit ? `\n… 达到上限 ${limit} 条` : '') : '没有匹配结果',
    };
}
const SYMBOL_RE = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const|let|var|def|fn|struct|trait|impl|func)\s+([A-Za-z_$][\w$]*)/;
const MAX_SYMBOL_BYTES = 256 * 1024;
const MAX_SYMBOLS_PER_FILE = 12;
const MAX_MAP_LINES = 200;
/**
 * 仓库结构概览：按顶层目录分组，每个文件列出顶层声明。
 * 做成按需工具而不是自动注入，避免大仓库每次开会话都付扫描成本。
 */
export function repoMapTool(args, cfg) {
    const limit = Math.max(1, Math.min(2000, int(args, 'limit', 600)));
    const groups = new Map();
    let scanned = 0;
    let skipped = 0;
    walk(cfg.cwd, (abs, rel) => {
        if (scanned >= limit)
            return;
        let stat;
        try {
            stat = fs.statSync(abs);
        }
        catch {
            return;
        }
        if (stat.size > MAX_SYMBOL_BYTES) {
            skipped++;
            return;
        }
        let text;
        try {
            text = fs.readFileSync(abs, 'utf8');
        }
        catch {
            return;
        }
        if (isBinary(Buffer.from(text.slice(0, 8192))))
            return;
        scanned++;
        const symbols = [];
        for (const line of text.split('\n')) {
            const match = SYMBOL_RE.exec(line);
            if (!match)
                continue;
            if (!symbols.includes(match[1]))
                symbols.push(match[1]);
            if (symbols.length >= MAX_SYMBOLS_PER_FILE)
                break;
        }
        const top = rel.includes('/') ? rel.slice(0, rel.indexOf('/')) : '.';
        const entry = symbols.length > 0 ? `${rel}: ${symbols.join(', ')}` : rel;
        const bucket = groups.get(top) ?? [];
        bucket.push(entry);
        groups.set(top, bucket);
    });
    const lines = [];
    for (const [dir, entries] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        if (lines.length >= MAX_MAP_LINES)
            break;
        lines.push(`${dir}/`);
        for (const entry of entries) {
            if (lines.length >= MAX_MAP_LINES)
                break;
            lines.push(`  ${entry}`);
        }
    }
    const footer = [
        '',
        `扫描 ${scanned} 个文件${skipped > 0 ? `，跳过 ${skipped} 个超大文件` : ''}${scanned >= limit ? `（达到上限 ${limit}，可用 limit 调大）` : ''}`,
    ].join('');
    return { ok: true, output: lines.length > 0 ? lines.join('\n') + footer : '没有可扫描的文件' };
}
