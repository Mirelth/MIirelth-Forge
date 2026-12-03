import fs from 'node:fs';
import path from 'node:path';
import type { Config, ToolResult } from '../types.ts';
import { isBinary, relativeDisplay, resolveWithin } from '../util/paths.ts';
import { applyHunks, contextAround, findAllFuzzy, findExact, lineNumberAt, parseUnifiedDiff } from './patch.ts';

function str(args: Record<string, unknown>, key: string, fallback = ''): string {
  const value = args[key];
  return typeof value === 'string' ? value : fallback;
}

function int(args: Record<string, unknown>, key: string, fallback: number): number {
  const value = args[key];
  return typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
}

const MISSING_PATH = '缺少 path 参数（相对工作目录的路径）';

export function readFileTool(args: Record<string, unknown>, cfg: Config): ToolResult {
  const target = str(args, 'path');
  if (!target) return { ok: false, output: MISSING_PATH };
  const abs = resolveWithin(cfg.cwd, target);
  const buf = fs.readFileSync(abs);
  if (isBinary(buf)) return { ok: false, output: `二进制文件，无法按文本读取：${str(args, 'path')}` };
  const lines = buf.toString('utf8').split('\n');
  const offset = Math.max(1, int(args, 'offset', 1));
  const limit = Math.max(1, Math.min(5000, int(args, 'limit', 2000)));
  const slice = lines.slice(offset - 1, offset - 1 + limit);
  const width = String(offset - 1 + slice.length).length;
  const body = slice.map((line, i) => `${String(offset + i).padStart(width)} | ${line}`).join('\n');
  const more = offset - 1 + slice.length < lines.length
    ? `\n… 共 ${lines.length} 行，可用 offset=${offset + slice.length} 继续读取`
    : '';
  return { ok: true, output: `${relativeDisplay(cfg.cwd, abs)}\n${body}${more}` };
}

export function writeFileTool(args: Record<string, unknown>, cfg: Config): ToolResult {
  const target = str(args, 'path');
  if (!target) return { ok: false, output: '缺少 path 参数' };
  // 只判断「键在不在」：content: "" 是合法的「建一个空文件」，缺键才是模型漏了参数
  if (!('content' in args)) {
    return {
      ok: false,
      output: `缺少 content 参数，未写入任何文件（${target} 保持原样）。要创建空文件请显式传 content: ""。`,
    };
  }
  const abs = resolveWithin(cfg.cwd, target);
  const content = str(args, 'content');
  const existed = fs.existsSync(abs);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return {
    ok: true,
    output: `${existed ? '已覆盖' : '已创建'} ${relativeDisplay(cfg.cwd, abs)}（${content.length} 字符，${content.split('\n').length} 行）`,
  };
}

/**
 * 三层匹配：精确 → 唯一失败时给出各处位置 → 精确零命中时按「忽略缩进/空白」模糊兜底。
 * 替换用函数形式，避免 new_str 里的 `$&`、`$1` 被当成替换模式。
 */
export function editFileTool(args: Record<string, unknown>, cfg: Config): ToolResult {
  const target = str(args, 'path');
  if (!target) return { ok: false, output: MISSING_PATH };
  const abs = resolveWithin(cfg.cwd, target);
  const original = fs.readFileSync(abs, 'utf8');
  const oldStr = str(args, 'old_str');
  const newStr = str(args, 'new_str');
  const replaceAll = args.replace_all === true;
  if (!oldStr) return { ok: false, output: 'old_str 不能为空' };
  // 同理：new_str 缺键是漏参数，显式 "" 是「删掉这一段」
  if (!('new_str' in args)) {
    return {
      ok: false,
      output: '缺少 new_str 参数，未改动任何文件。要删除 old_str 这段内容请显式传 new_str: ""。',
    };
  }

  const exact = findExact(original, oldStr);
  if (exact.length === 1 || (exact.length > 1 && replaceAll)) {
    const updated = replaceAll
      ? original.split(oldStr).join(newStr)
      : original.slice(0, exact[0]) + newStr + original.slice(exact[0] + oldStr.length);
    fs.writeFileSync(abs, updated, 'utf8');
    return { ok: true, output: `已修改 ${relativeDisplay(cfg.cwd, abs)}（替换 ${exact.length} 处）` };
  }

  // 纯 CRLF 文件：模型给的 old_str 通常是 LF，精确匹配必失败。归一化后重试，写回保持 CRLF。
  // 混合换行文件不做全局转换（会改动未触及行的裸 \n），按原样匹配
  const crlfCount = (original.match(/\r\n/g) ?? []).length;
  const pureCrlf = crlfCount > 0 && crlfCount === (original.match(/\n/g) ?? []).length;
  if (exact.length === 0 && pureCrlf && !oldStr.includes('\r\n')) {
    const lfOriginal = original.replace(/\r\n/g, '\n');
    const lfExact = findExact(lfOriginal, oldStr);
    if (lfExact.length === 1 || (lfExact.length > 1 && replaceAll)) {
      const lfUpdated = replaceAll
        ? lfOriginal.split(oldStr).join(newStr)
        : lfOriginal.slice(0, lfExact[0]) + newStr + lfOriginal.slice(lfExact[0] + oldStr.length);
      fs.writeFileSync(abs, lfUpdated.replace(/\n/g, '\r\n'), 'utf8');
      return { ok: true, output: `已修改 ${relativeDisplay(cfg.cwd, abs)}（替换 ${lfExact.length} 处，保留 CRLF 换行）` };
    }
    if (lfExact.length > 1) {
      const detail = lfExact
        .slice(0, 5)
        .map((offset) => `第 ${lineNumberAt(lfOriginal, offset)} 行：\n${contextAround(lfOriginal, offset, 1, 1)}`)
        .join('\n\n');
      return {
        ok: false,
        output: `old_str 在文件里出现 ${lfExact.length} 次，无法确定改哪一处。请把 old_str 写得更具体，或改用 apply_patch，或设置 replace_all=true。\n\n${detail}`,
      };
    }
  }

  if (exact.length > 1) {
    const detail = exact
      .slice(0, 5)
      .map((offset) => `第 ${lineNumberAt(original, offset)} 行：\n${contextAround(original, offset, 1, 1)}`)
      .join('\n\n');
    return {
      ok: false,
      output: `old_str 在文件里出现 ${exact.length} 次，无法确定改哪一处。请把 old_str 写得更具体，或改用 apply_patch，或设置 replace_all=true。\n\n${detail}`,
    };
  }

  const fuzzyMatches = findAllFuzzy(original, oldStr);
  if (fuzzyMatches.length === 0) {
    return {
      ok: false,
      output: `未找到 old_str（精确与忽略空白的模糊匹配都没有命中）。请先用 read_file 确认原文，注意缩进与换行。文件开头长这样：\n${contextAround(original, 0, 0, 4)}`,
    };
  }
  if (fuzzyMatches.length > 1 && !replaceAll) {
    const detail = fuzzyMatches
      .slice(0, 5)
      .map((m) => `第 ${m.line} 行：\n${contextAround(original, m.start, 1, 1)}`)
      .join('\n\n');
    return {
      ok: false,
      output: `old_str 在模糊匹配（忽略缩进与空白）下出现 ${fuzzyMatches.length} 次，无法确定改哪一处。请把 old_str 写得更具体，或改用 apply_patch，或设置 replace_all=true。\n\n${detail}`,
    };
  }
  let updated = original;
  for (let i = fuzzyMatches.length - 1; i >= 0; i--) {
    const m = fuzzyMatches[i];
    updated = updated.slice(0, m.start) + newStr + updated.slice(m.end);
  }
  // 纯 CRLF 文件而替换段是 LF 时，统一回 CRLF；混合换行文件不动未触及行
  if (pureCrlf && !newStr.includes('\r\n')) updated = updated.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
  fs.writeFileSync(abs, updated, 'utf8');
  return {
    ok: true,
    output: fuzzyMatches.length > 1
      ? `已修改 ${relativeDisplay(cfg.cwd, abs)}（模糊匹配替换 ${fuzzyMatches.length} 处）`
      : `已修改 ${relativeDisplay(cfg.cwd, abs)}（模糊匹配第 ${fuzzyMatches[0].line} 行：缩进或行内空白与 old_str 不完全一致）`,
  };
}

/**
 * 多文件多 hunk 的改动。先在内存里算出所有文件的结果，
 * 任何一个 hunk 落不了位就整体放弃，绝不写半截文件。
 */
export function applyPatchTool(args: Record<string, unknown>, cfg: Config): ToolResult {
  const patchText = str(args, 'patch');
  if (!patchText.trim()) return { ok: false, output: '缺少 patch 参数（unified diff 文本）' };
  const files = parseUnifiedDiff(patchText);
  if (files.length === 0) {
    return {
      ok: false,
      output: '没有从 patch 里解析出任何文件改动。需要 `--- a/path` / `+++ b/path` / `@@ -1,2 +1,2 @@` 形式，或 `*** Add File:` / `*** Delete File:`。',
    };
  }

  interface Staged { abs: string; rel: string; content: string | null }
  const staged: Staged[] = [];

  for (const file of files) {
    const abs = resolveWithin(cfg.cwd, file.path);
    const rel = relativeDisplay(cfg.cwd, abs);
    if (file.kind === 'delete') {
      staged.push({ abs, rel, content: null });
      continue;
    }
    if (file.kind === 'add') {
      staged.push({ abs, rel, content: file.lines.join('\n') });
      continue;
    }
    let original: string;
    try {
      original = fs.readFileSync(abs, 'utf8');
    } catch {
      return { ok: false, output: `文件不存在，无法修改：${rel}\n未写入任何文件。` };
    }
    const result = applyHunks(original, file.hunks);
    if (!result.ok) {
      return { ok: false, output: `${rel}: ${result.error}\n未写入任何文件。` };
    }
    staged.push({ abs, rel, content: result.content });
  }

  // 落盘也要原子：逐个写之前先备份原文件（含删除项），任何一步 IO 失败就整体回滚，
  // 不留「一半文件已改、另一半没改」的状态
  interface Backup { abs: string; existed: boolean; data: Buffer | null }
  // 同一路径在 patch 里出现多次时只备份第一次（原始状态），否则回滚会还原到中间态
  const backups = new Map<string, Backup>();
  const rollback = (): void => {
    for (const backup of [...backups.values()].reverse()) {
      try {
        if (!backup.existed) {
          fs.rmSync(backup.abs, { force: true });
        } else if (backup.data) {
          fs.mkdirSync(path.dirname(backup.abs), { recursive: true });
          fs.writeFileSync(backup.abs, backup.data);
        }
      } catch { /* 回滚尽力而为 */ }
    }
  };
  const summary: string[] = [];
  try {
    for (const item of staged) {
      const existed = fs.existsSync(item.abs);
      if (!backups.has(item.abs)) {
        backups.set(item.abs, { abs: item.abs, existed, data: existed ? fs.readFileSync(item.abs) : null });
      }
      if (item.content === null) {
        if (existed) fs.rmSync(item.abs);
        summary.push(`删除 ${item.rel}`);
        continue;
      }
      fs.mkdirSync(path.dirname(item.abs), { recursive: true });
      fs.writeFileSync(item.abs, item.content, 'utf8');
      summary.push(`${existed ? '写入' : '创建'} ${item.rel}`);
    }
  } catch (err) {
    rollback();
    return { ok: false, output: `写入中途失败，已回滚全部改动：${err instanceof Error ? err.message : String(err)}` };
  }
  return { ok: true, output: summary.join('\n') };
}

export function listDirTool(args: Record<string, unknown>, cfg: Config): ToolResult {
  const abs = resolveWithin(cfg.cwd, str(args, 'path', '.'));
  const entries = fs.readdirSync(abs, { withFileTypes: true });
  entries.sort((a, b) => {
    if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  const shown = entries.slice(0, 300);
  const lines = shown.map((e) => (e.isDirectory() ? e.name + '/' : e.name));
  const more = entries.length > shown.length ? `\n… 还有 ${entries.length - shown.length} 项` : '';
  return { ok: true, output: `${relativeDisplay(cfg.cwd, abs)}/\n${lines.join('\n')}${more}` };
}
