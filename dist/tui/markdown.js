import { ANSI, segmentsToAnsi, stringWidth, wrapSegments } from "../util/text.js";
import { highlight } from "./highlight.js";
const INLINE = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*\n]+\*|\[[^\]]+\]\([^)]+\))/g;
/** 行内样式：`code`、**bold**、*italic*、[文字](链接) */
export function inlineSegments(text) {
    const out = [];
    let last = 0;
    INLINE.lastIndex = 0;
    let match;
    while ((match = INLINE.exec(text))) {
        if (match.index > last)
            out.push({ text: text.slice(last, match.index), style: '' });
        const token = match[0];
        if (token.startsWith('`')) {
            out.push({ text: token.slice(1, -1), style: ANSI.cyan + ANSI.bgCode });
        }
        else if (token.startsWith('**')) {
            out.push({ text: token.slice(2, -2), style: ANSI.bold });
        }
        else if (token.startsWith('*')) {
            out.push({ text: token.slice(1, -1), style: ANSI.italic });
        }
        else {
            const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
            out.push({ text: link ? link[1] : token, style: ANSI.underline });
        }
        last = match.index + token.length;
    }
    if (last < text.length)
        out.push({ text: text.slice(last), style: '' });
    return out;
}
/**
 * Markdown → 带样式的行。块级支持围栏代码块、标题、有序/无序列表、
 * 引用、分割线、表格行；围栏内的代码走语法高亮。
 */
export function renderMarkdown(text, width, options = {}) {
    const indent = options.indent ?? '  ';
    const gutter = options.gutter ?? '│ ';
    const inner = Math.max(10, width - stringWidth(indent));
    const out = [];
    const pushSegments = (segments) => {
        for (const line of wrapSegments(segments, inner))
            out.push({ text: indent + line, style: '' });
    };
    const lines = text.replace(/\r\n/g, '\n').split('\n');
    let i = 0;
    while (i < lines.length) {
        const line = lines[i];
        const fence = /^\s*(?:```|~~~)\s*([\w+-]*)\s*$/.exec(line);
        if (fence) {
            const lang = fence[1] ?? '';
            i++;
            const body = [];
            while (i < lines.length && !/^\s*(?:```|~~~)\s*$/.test(lines[i])) {
                body.push(lines[i]);
                i++;
            }
            i++;
            if (body.length === 0)
                continue;
            const highlighted = highlight(body.join('\n'), lang);
            const bar = ANSI.gray + gutter + ANSI.reset;
            for (const segments of highlighted) {
                out.push({ text: indent + bar + segmentsToAnsi(segments), style: '' });
            }
            out.push({ text: '', style: '' });
            continue;
        }
        if (/^\s*$/.test(line)) {
            i++;
            continue;
        }
        if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
            out.push({ text: indent + ANSI.gray + '─'.repeat(Math.max(4, Math.min(inner, 40))) + ANSI.reset, style: '' });
            i++;
            continue;
        }
        const heading = /^(#{1,6})\s+(.*)$/.exec(line);
        if (heading) {
            const level = heading[1].length;
            const style = level === 1 ? ANSI.bold + ANSI.cyan : level === 2 ? ANSI.bold + ANSI.white : ANSI.bold;
            const prefix = level <= 2 ? '■ ' : '· ';
            pushSegments([{ text: prefix + heading[2].replace(/\s*#+\s*$/, ''), style }]);
            i++;
            continue;
        }
        const quote = /^\s*>\s?(.*)$/.exec(line);
        if (quote) {
            pushSegments([{ text: gutter + quote[1], style: ANSI.gray }]);
            i++;
            continue;
        }
        const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
        if (bullet) {
            const depth = Math.floor(bullet[1].length / 2);
            const marker = depth === 0 ? '• ' : '◦ ';
            pushSegments([{ text: '  '.repeat(depth) + marker, style: ANSI.gray }, ...inlineSegments(bullet[2])]);
            i++;
            continue;
        }
        const ordered = /^(\s*)(\d+)[.)]\s+(.*)$/.exec(line);
        if (ordered) {
            const depth = Math.floor(ordered[1].length / 2);
            pushSegments([{ text: '  '.repeat(depth) + ordered[2] + '. ', style: ANSI.gray }, ...inlineSegments(ordered[3])]);
            i++;
            continue;
        }
        if (line.trimStart().startsWith('|')) {
            const cells = line.split('|').slice(1, -1).map((cell) => cell.trim());
            if (cells.every((cell) => /^:?-{2,}:?$/.test(cell))) {
                i++;
                continue;
            }
            pushSegments([{ text: cells.join(ANSI.gray + ' │ ' + ANSI.reset), style: '' }]);
            i++;
            continue;
        }
        pushSegments(inlineSegments(line));
        i++;
    }
    return out.length > 0 ? out : [{ text: '', style: '' }];
}
