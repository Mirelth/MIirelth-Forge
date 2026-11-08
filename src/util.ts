import path from 'node:path';

export const ESC = '\x1b';

export const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  italic: '\x1b[3m',
  underline: '\x1b[4m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
  gray: '\x1b[90m',
  bgCode: '\x1b[48;5;236m',
  bgHeader: '\x1b[48;5;24m',
  bgInput: '\x1b[48;5;235m',
} as const;

export function paint(text: string, ...styles: string[]): string {
  if (styles.length === 0) return text;
  return styles.join('') + text + ANSI.reset;
}

const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}

/** 单个码点在终端中占的列数（处理 CJK、emoji、组合字符） */
export function charWidth(cp: number): number {
  if (cp === 0) return 0;
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    cp === 0x200d
  ) return 0;
  const wide =
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 || cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd);
  return wide ? 2 : 1;
}

export function stringWidth(text: string): number {
  let width = 0;
  for (const ch of stripAnsi(text)) width += charWidth(ch.codePointAt(0) ?? 0);
  return width;
}

function pushLine(lines: string[], current: string[], currentWidth: { value: number }): void {
  lines.push(current.join(''));
  current.length = 0;
  currentWidth.value = 0;
}

/** 按显示宽度折行，保留换行与原有空格，tab 展开为 4 空格 */
export function wrapText(text: string, width: number): string[] {
  const max = Math.max(1, width);
  const lines: string[] = [];
  const current: string[] = [];
  const currentWidth = { value: 0 };
  for (const rawLine of text.split('\n')) {
    if (current.length > 0) pushLine(lines, current, currentWidth);
    for (const ch of rawLine.replace(/\t/g, '    ').replace(/\r/g, '')) {
      const w = charWidth(ch.codePointAt(0) ?? 0);
      if (currentWidth.value + w > max && current.length > 0) pushLine(lines, current, currentWidth);
      current.push(ch);
      currentWidth.value += w;
    }
    pushLine(lines, current, currentWidth);
  }
  if (lines.length === 0) lines.push('');
  return lines;
}

/** 截断或补齐到指定显示宽度 */
export function fit(text: string, width: number, ellipsis = ''): string {
  const max = Math.max(0, width);
  const plain = stripAnsi(text);
  if (stringWidth(plain) <= max) return plain + ' '.repeat(max - stringWidth(plain));
  const limit = max - stringWidth(ellipsis);
  let out = '';
  let used = 0;
  for (const ch of plain) {
    const w = charWidth(ch.codePointAt(0) ?? 0);
    if (used + w > limit) break;
    out += ch;
    used += w;
  }
  return out + ellipsis + ' '.repeat(Math.max(0, max - used - stringWidth(ellipsis)));
}

export function truncate(text: string, width: number): string {
  return fit(text, width, '…').trimEnd();
}

export function generateId(): string {
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}

export function formatNumber(n: number): string {
  if (n >= 1000) return (n / 1000).toFixed(1) + 'k';
  return String(n);
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** 把用户给出的路径限制在工作目录内，拒绝 ../ 与绝对路径逃逸 */
export function resolveWithin(cwd: string, target: string): string {
  const abs = path.resolve(cwd, target);
  const rel = path.relative(cwd, abs);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    throw new Error(`路径超出工作目录，已拒绝：${target}`);
  }
  return abs;
}

export function relativeDisplay(cwd: string, abs: string): string {
  const rel = path.relative(cwd, abs);
  return rel === '' ? '.' : rel;
}

export function isBinary(buf: Buffer): boolean {
  const sample = buf.subarray(0, 8192);
  for (const byte of sample) if (byte === 0) return true;
  return false;
}

export function shorten(text: string, max = 200): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? oneLine.slice(0, max) + '…' : oneLine;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function truncateOutput(text: string, maxChars = 30_000): string {
  if (text.length <= maxChars) return text;
  const head = text.slice(0, Math.floor(maxChars * 0.7));
  const tail = text.slice(-Math.floor(maxChars * 0.2));
  return `${head}\n\n… 输出已截断（共 ${text.length} 字符，省略 ${text.length - head.length - tail.length} 字符）…\n\n${tail}`;
}
