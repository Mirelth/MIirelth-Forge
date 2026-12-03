/**
 * 编辑策略的纯字符串部分，便于单独测试。
 * 分两层兜底：精确匹配失败后退化为「忽略缩进与行内多余空白」的模糊匹配；
 * 多文件多 hunk 的改动走 unified diff。
 */

export interface MatchRange {
  /** 命中区间在原文中的字符偏移 */
  start: number;
  end: number;
  /** 命中起始行号（1 起） */
  line: number;
  /** 是否为模糊匹配 */
  fuzzy: boolean;
}

function normalizeLine(line: string): string {
  return line.replace(/[ \t]+/g, ' ').trim();
}

/** 精确匹配：返回每一处命中的起始字符偏移 */
export function findExact(content: string, needle: string): number[] {
  const hits: number[] = [];
  let index = content.indexOf(needle);
  while (index >= 0) {
    hits.push(index);
    index = content.indexOf(needle, index + Math.max(1, needle.length));
  }
  return hits;
}

function lineStarts(content: string): number[] {
  const starts = [0];
  for (let i = 0; i < content.length; i++) {
    if (content[i] === '\n') starts.push(i + 1);
  }
  return starts;
}

function lineOfOffset(starts: number[], offset: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (starts[mid] <= offset) low = mid;
    else high = mid - 1;
  }
  return low + 1;
}

/**
 * 模糊匹配：忽略缩进与行内多余空白，返回所有非重叠命中。
 * 缩进差异是大文件里精确匹配失败的头号原因，同时保留多重命中检出，避免静默改错位置。
 */
export function findAllFuzzy(content: string, needle: string): MatchRange[] {
  const needleLines = needle.split('\n').map(normalizeLine).filter((line, i, all) => !(line === '' && i === all.length - 1));
  if (needleLines.length === 0) return [];
  const contentLines = content.split('\n');
  const normalized = contentLines.map(normalizeLine);
  const starts = lineStarts(content);
  const matches: MatchRange[] = [];

  for (let i = 0; i + needleLines.length <= normalized.length; i++) {
    let matched = true;
    for (let j = 0; j < needleLines.length; j++) {
      if (normalized[i + j] !== needleLines[j]) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;
    const startOffset = starts[i];
    const endLineIndex = i + needleLines.length - 1;
    const endOffset = endLineIndex + 1 < starts.length
      ? starts[endLineIndex + 1] - 1
      : content.length;
    matches.push({ start: startOffset, end: endOffset, line: i + 1, fuzzy: true });
    i += needleLines.length - 1;
  }
  return matches;
}

/** 模糊匹配首个命中（兼容旧调用） */
export function findFuzzy(content: string, needle: string): MatchRange | null {
  return findAllFuzzy(content, needle)[0] ?? null;
}

/** 给失败信息用的上下文片段：命中行前后各取几行 */
export function contextAround(content: string, offset: number, before = 2, after = 2): string {
  const lines = content.split('\n');
  const starts = lineStarts(content);
  const line = lineOfOffset(starts, offset);
  const from = Math.max(0, line - 1 - before);
  const to = Math.min(lines.length, line + after);
  return lines
    .slice(from, to)
    .map((text, i) => `${String(from + i + 1).padStart(4)} | ${text}`)
    .join('\n');
}

export function lineNumberAt(content: string, offset: number): number {
  return lineOfOffset(lineStarts(content), offset);
}

export interface Hunk {
  oldLines: string[];
  newLines: string[];
  /** unified diff 头里声明的旧起始行，作为搜索提示 */
  oldStart: number;
}

export interface FilePatch {
  path: string;
  kind: 'update' | 'add' | 'delete';
  hunks: Hunk[];
  lines: string[];
}

/**
 * 解析 unified diff。支持 `--- a/path` / `+++ b/path` / `@@ -l,c +l,c @@`，
 * 也支持 `*** Add File:` / `*** Delete File:` 这类纯新增与删除。
 */
export function parseUnifiedDiff(patch: string): FilePatch[] {
  const lines = patch.replace(/\r\n/g, '\n').split('\n');
  const files: FilePatch[] = [];
  let current: FilePatch | null = null;
  let hunk: Hunk | null = null;
  let oldRemaining = 0;
  let newRemaining = 0;

  const flushHunk = (): void => {
    if (current && hunk) current.hunks.push(hunk);
    hunk = null;
  };
  const flushFile = (): void => {
    flushHunk();
    if (current) files.push(current);
    current = null;
  };

  for (const raw of lines) {
    const line = raw;
    const updateMatch = /^\*\*\* Update File:\s*(.+)$/.exec(line);
    const addMatch = /^\*\*\* Add File:\s*(.+)$/.exec(line);
    const deleteMatch = /^\*\*\* Delete File:\s*(.+)$/.exec(line);
    if (updateMatch || addMatch || deleteMatch) {
      flushFile();
      const path = (updateMatch ?? addMatch ?? deleteMatch)![1].trim();
      current = {
        path,
        kind: updateMatch ? 'update' : addMatch ? 'add' : 'delete',
        hunks: [],
        lines: [],
      };
      hunk = current.kind === 'add' ? { oldLines: [], newLines: [], oldStart: 0 } : null;
      continue;
    }
    if (/^\*\*\* (Begin Patch|End Patch)/.test(line)) continue;

    if (line.startsWith('--- ')) {
      flushFile();
      const path = line.slice(4).trim().replace(/^[ab]\//, '');
      current = { path, kind: 'update', hunks: [], lines: [] };
      continue;
    }
    if (line.startsWith('+++ ')) {
      if (current) current.path = line.slice(4).trim().replace(/^[ab]\//, '');
      continue;
    }
    const hunkMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunkMatch) {
      flushHunk();
      hunk = { oldLines: [], newLines: [], oldStart: Number(hunkMatch[1]) };
      oldRemaining = hunkMatch[2] === undefined ? 1 : Number(hunkMatch[2]);
      newRemaining = hunkMatch[4] === undefined ? 1 : Number(hunkMatch[4]);
      continue;
    }
    if (!current) continue;
    if (current.kind === 'add') {
      if (line.startsWith('+')) current.lines.push(line.slice(1));
      else if (line.startsWith(' ')) current.lines.push(line.slice(1));
      continue;
    }
    if (!hunk) continue;
    if (oldRemaining <= 0 && newRemaining <= 0 && line.trim() === '') continue;
    if (line.startsWith('\\')) continue;
    const prefix = line[0];
    const body = line.slice(1);
    if (prefix === ' ') {
      hunk.oldLines.push(body);
      hunk.newLines.push(body);
      oldRemaining--;
      newRemaining--;
    } else if (prefix === '-') {
      hunk.oldLines.push(body);
      oldRemaining--;
    } else if (prefix === '+') {
      hunk.newLines.push(body);
      newRemaining--;
    } else if (line === '') {
      hunk.oldLines.push('');
      hunk.newLines.push('');
    }
  }
  flushFile();
  return files.filter((f) => f.kind !== 'update' || f.hunks.length > 0);
}

export interface ApplyResult {
  ok: boolean;
  content: string;
  /** 每个 hunk 的落点行号，用于回显 */
  lines: number[];
  /** 是否有 hunk 是靠模糊匹配落位的 */
  fuzzy: boolean;
  error?: string;
}

function matchesAt(fileLines: string[], index: number, block: string[]): boolean {
  for (let j = 0; j < block.length; j++) {
    if (fileLines[index + j] !== block[j]) return false;
  }
  return true;
}

function fuzzyMatchesAt(fileLines: string[], index: number, block: string[]): boolean {
  for (let j = 0; j < block.length; j++) {
    if (normalizeLine(fileLines[index + j] ?? '') !== normalizeLine(block[j])) return false;
  }
  return true;
}

/** 逐个 hunk 应用；任何一个 hunk 找不到落点就整体失败，不写半截文件。
 * 纯 CRLF 文件先归一化成 LF 匹配，写回时恢复 CRLF。
 * 混合换行文件（既有 \r\n 又有裸 \n）不做全局转换——那会把未触及行的
 * 裸 \n 也改成 \r\n，字节改动超出 hunk 范围；此时按原样匹配。 */
export function applyHunks(content: string, hunks: Hunk[]): ApplyResult {
  const crlfCount = (content.match(/\r\n/g) ?? []).length;
  const lfCount = (content.match(/\n/g) ?? []).length;
  const pureCrlf = crlfCount > 0 && crlfCount === lfCount;
  const normalized = pureCrlf ? content.replace(/\r\n/g, '\n') : content;
  const restore = (text: string): string => (pureCrlf ? text.replace(/\n/g, '\r\n') : text);
  const fileLines = normalized.split('\n');
  const applied: number[] = [];
  let fuzzyUsed = false;

  for (const hunk of hunks) {
    const hint = Math.max(0, hunk.oldStart - 1);
    let found = -1;
    let fuzzy = false;

    const search = (from: number, matcher: (lines: string[], index: number, block: string[]) => boolean): number => {
      for (let i = from; i + hunk.oldLines.length <= fileLines.length; i++) {
        if (matcher(fileLines, i, hunk.oldLines)) return i;
      }
      return -1;
    };

    if (hunk.oldLines.length === 0) {
      found = Math.min(hint, fileLines.length);
    } else {
      found = search(Math.max(0, hint - 3), matchesAt);
      if (found < 0) found = search(0, matchesAt);
      if (found < 0) {
        found = search(Math.max(0, hint - 3), fuzzyMatchesAt);
        if (found >= 0) fuzzy = true;
      }
      if (found < 0) {
        found = search(0, fuzzyMatchesAt);
        if (found >= 0) fuzzy = true;
      }
    }

    if (found < 0) {
      return {
        ok: false,
        content,
        lines: applied,
        fuzzy: fuzzyUsed,
        error: `第 ${applied.length + 1} 个 hunk 在文件里找不到落点（期望第 ${hunk.oldStart} 行附近）。原文片段：\n${hunk.oldLines.slice(0, 6).map((l) => `  | ${l}`).join('\n')}`,
      };
    }

    fileLines.splice(found, hunk.oldLines.length, ...hunk.newLines);
    applied.push(found + 1);
    if (fuzzy) fuzzyUsed = true;
  }

  return { ok: true, content: restore(fileLines.join('\n')), lines: applied, fuzzy: fuzzyUsed };
}
