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
};
export function paint(text, ...styles) {
    if (styles.length === 0)
        return text;
    return styles.join('') + text + ANSI.reset;
}
const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
export function stripAnsi(text) {
    return text.replace(ANSI_RE, '');
}
/** 单个码点在终端中占的列数（处理 CJK、emoji、组合字符） */
export function charWidth(cp) {
    if (cp === 0)
        return 0;
    if (cp < 32 || (cp >= 0x7f && cp < 0xa0))
        return 0;
    if ((cp >= 0x0300 && cp <= 0x036f) ||
        (cp >= 0x1ab0 && cp <= 0x1aff) ||
        (cp >= 0x1dc0 && cp <= 0x1dff) ||
        (cp >= 0x20d0 && cp <= 0x20ff) ||
        (cp >= 0xfe00 && cp <= 0xfe0f) ||
        (cp >= 0xfe20 && cp <= 0xfe2f) ||
        cp === 0x200d)
        return 0;
    const wide = (cp >= 0x1100 && cp <= 0x115f) ||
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
export function stringWidth(text) {
    let width = 0;
    for (const ch of stripAnsi(text))
        width += charWidth(ch.codePointAt(0) ?? 0);
    return width;
}
function pushLine(lines, current, currentWidth) {
    lines.push(current.join(''));
    current.length = 0;
    currentWidth.value = 0;
}
/** 按显示宽度折行，保留换行与原有空格，tab 展开为 4 空格 */
export function wrapText(text, width) {
    const max = Math.max(1, width);
    const lines = [];
    const current = [];
    const currentWidth = { value: 0 };
    for (const rawLine of text.split('\n')) {
        if (current.length > 0)
            pushLine(lines, current, currentWidth);
        for (const ch of rawLine.replace(/\t/g, '    ').replace(/\r/g, '')) {
            const w = charWidth(ch.codePointAt(0) ?? 0);
            if (currentWidth.value + w > max && current.length > 0)
                pushLine(lines, current, currentWidth);
            current.push(ch);
            currentWidth.value += w;
        }
        pushLine(lines, current, currentWidth);
    }
    if (lines.length === 0)
        lines.push('');
    return lines;
}
/** 截断或补齐到指定显示宽度 */
export function fit(text, width, ellipsis = '') {
    const max = Math.max(0, width);
    const plain = stripAnsi(text);
    if (stringWidth(plain) <= max)
        return plain + ' '.repeat(max - stringWidth(plain));
    const limit = max - stringWidth(ellipsis);
    let out = '';
    let used = 0;
    for (const ch of plain) {
        const w = charWidth(ch.codePointAt(0) ?? 0);
        if (used + w > limit)
            break;
        out += ch;
        used += w;
    }
    return out + ellipsis + ' '.repeat(Math.max(0, max - used - stringWidth(ellipsis)));
}
export function truncate(text, width) {
    return fit(text, width, '…').trimEnd();
}
export function generateId() {
    return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}
export function formatNumber(n) {
    if (n >= 1000)
        return (n / 1000).toFixed(1) + 'k';
    return String(n);
}
export function formatDuration(ms) {
    if (ms < 1000)
        return `${Math.round(ms)}ms`;
    if (ms < 60_000)
        return `${(ms / 1000).toFixed(1)}s`;
    return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;
}
export function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}
export function shorten(text, max = 200) {
    const oneLine = text.replace(/\s+/g, ' ').trim();
    return oneLine.length > max ? oneLine.slice(0, max) + '…' : oneLine;
}
export function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
export function truncateOutput(text, maxChars = 30_000) {
    if (text.length <= maxChars)
        return text;
    const head = text.slice(0, Math.floor(maxChars * 0.7));
    const tail = text.slice(-Math.floor(maxChars * 0.2));
    return `${head}\n\n… 输出已截断（共 ${text.length} 字符，省略 ${text.length - head.length - tail.length} 字符）…\n\n${tail}`;
}
export function segmentsToAnsi(segments) {
    return segments.map((seg) => (seg.style ? paint(seg.text, seg.style) : seg.text)).join('');
}
/**
 * 按显示宽度折行，保留样式：跨行时每行自带完整样式前缀，
 * 不会出现「样式串到下一行」或「ANSI 序列被从中间劈开」。
 */
export function wrapSegments(segments, width) {
    const max = Math.max(1, width);
    const lines = [];
    let runs = [];
    let used = 0;
    const flush = () => {
        lines.push(segmentsToAnsi(runs));
        runs = [];
        used = 0;
    };
    const append = (ch, style) => {
        const last = runs[runs.length - 1];
        if (last && last.style === style)
            last.text += ch;
        else
            runs.push({ text: ch, style });
    };
    for (const seg of segments) {
        if (!seg.text)
            continue;
        for (const ch of seg.text) {
            if (ch === '\n') {
                flush();
                continue;
            }
            const w = charWidth(ch.codePointAt(0) ?? 0);
            if (used + w > max && used > 0)
                flush();
            append(ch, seg.style);
            used += w;
        }
    }
    flush();
    return lines.length > 0 ? lines : [''];
}
/**
 * 截断或补齐到指定显示宽度，**保留内联 ANSI 样式**。
 * fit() 会剥掉样式，只适合单色行；正文（Markdown / 代码高亮）必须用这个。
 */
export function fitStyled(text, width, ellipsis = '') {
    const max = Math.max(0, width);
    const total = stringWidth(text);
    const suffix = text.includes(ESC) ? ANSI.reset : '';
    if (total <= max)
        return text + suffix + ' '.repeat(max - total);
    const ellipsisWidth = stringWidth(ellipsis);
    const limit = Math.max(0, max - ellipsisWidth);
    let out = '';
    let used = 0;
    let i = 0;
    while (i < text.length && used < limit) {
        if (text[i] === ESC) {
            const match = /^\x1b\[[0-9;]*[A-Za-z]/.exec(text.slice(i));
            if (match) {
                out += match[0];
                i += match[0].length;
                continue;
            }
        }
        const code = text.codePointAt(i) ?? 0;
        const ch = String.fromCodePoint(code);
        const w = charWidth(code);
        if (used + w > limit)
            break;
        out += ch;
        used += w;
        i += ch.length;
    }
    return out + ANSI.reset + ellipsis + ' '.repeat(Math.max(0, max - used - ellipsisWidth));
}
