import { ANSI } from "../util/text.js";
/** 每种语言的关键字表；没有列出的语言按纯文本渲染 */
const KEYWORDS = {
    ts: ['import', 'from', 'export', 'default', 'const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break', 'continue', 'class', 'extends', 'implements', 'interface', 'type', 'enum', 'new', 'throw', 'try', 'catch', 'finally', 'async', 'await', 'yield', 'typeof', 'instanceof', 'in', 'of', 'as', 'this', 'super', 'null', 'undefined', 'true', 'false', 'void', 'delete', 'static', 'readonly', 'private', 'public', 'protected'],
    py: ['import', 'from', 'as', 'def', 'class', 'return', 'if', 'elif', 'else', 'for', 'while', 'break', 'continue', 'pass', 'try', 'except', 'finally', 'with', 'lambda', 'yield', 'async', 'await', 'global', 'nonlocal', 'assert', 'raise', 'del', 'in', 'is', 'not', 'and', 'or', 'None', 'True', 'False', 'self'],
    go: ['package', 'import', 'func', 'return', 'if', 'else', 'for', 'range', 'switch', 'case', 'default', 'break', 'continue', 'var', 'const', 'type', 'struct', 'interface', 'map', 'chan', 'go', 'defer', 'select', 'nil', 'true', 'false', 'make', 'new'],
    rs: ['use', 'mod', 'pub', 'fn', 'let', 'mut', 'const', 'static', 'struct', 'enum', 'trait', 'impl', 'for', 'while', 'loop', 'if', 'else', 'match', 'return', 'break', 'continue', 'async', 'await', 'move', 'where', 'as', 'dyn', 'ref', 'self', 'Self', 'super', 'crate', 'true', 'false', 'None', 'Some', 'Ok', 'Err'],
    sh: ['if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'do', 'done', 'case', 'esac', 'function', 'return', 'export', 'local', 'readonly', 'in', 'echo', 'cd', 'exit', 'set', 'unset'],
    json: ['true', 'false', 'null'],
};
const HASH_COMMENT_LANGS = new Set(['py', 'sh', 'yaml', 'toml', 'rb', 'makefile']);
const SLASH_COMMENT_LANGS = new Set(['ts', 'js', 'go', 'rs', 'json', 'c', 'cpp', 'java', 'cs', 'swift', 'kt', 'scss', 'css']);
export function normalizeLang(lang) {
    const key = lang.trim().toLowerCase();
    const alias = {
        typescript: 'ts', javascript: 'ts', js: 'ts', tsx: 'ts', jsx: 'ts', mts: 'ts',
        python: 'py', python3: 'py', golang: 'go', rust: 'rs', bash: 'sh', shell: 'sh', zsh: 'sh', console: 'sh',
        yml: 'yaml',
    };
    return alias[key] ?? key;
}
function buildRules(lang) {
    const rules = [];
    const keywords = KEYWORDS[lang] ?? [];
    if (SLASH_COMMENT_LANGS.has(lang)) {
        rules.push({ re: /\/\/[^\n]*/, style: () => ANSI.gray });
    }
    if (HASH_COMMENT_LANGS.has(lang)) {
        rules.push({ re: /#[^\n]*/, style: () => ANSI.gray });
    }
    rules.push({ re: /"(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?|`(?:[^`\\]|\\.)*`?/, style: () => ANSI.green });
    rules.push({ re: /\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/, style: () => ANSI.yellow });
    rules.push({
        re: /\b[A-Za-z_$][\w$]*\b/,
        style: (token, next) => {
            if (keywords.includes(token))
                return ANSI.blue + ANSI.bold;
            if (next.trimStart().startsWith('('))
                return ANSI.cyan;
            return '';
        },
    });
    return rules;
}
function combined(rules) {
    return new RegExp(rules.map((rule) => `(${rule.re.source})`).join('|'), 'g');
}
/**
 * 粗粒度语法高亮：注释、字符串、数字、关键字、函数调用。
 * 不做完整词法分析——终端里能一眼分出结构就够了，代价是每行一次正则扫描。
 */
export function highlight(code, lang) {
    const key = normalizeLang(lang);
    if (!KEYWORDS[key] && !SLASH_COMMENT_LANGS.has(key) && !HASH_COMMENT_LANGS.has(key)) {
        return code.split('\n').map((line) => [{ text: line, style: '' }]);
    }
    const rules = buildRules(key);
    const re = combined(rules);
    const out = [];
    let inBlockComment = false;
    for (const line of code.split('\n')) {
        const segments = [];
        let index = 0;
        if (inBlockComment) {
            const end = line.indexOf('*/');
            if (end < 0) {
                out.push([{ text: line, style: ANSI.gray }]);
                continue;
            }
            segments.push({ text: line.slice(0, end + 2), style: ANSI.gray });
            index = end + 2;
            inBlockComment = false;
        }
        const rest = line.slice(index);
        re.lastIndex = 0;
        let match;
        let last = 0;
        while ((match = re.exec(rest))) {
            const token = match[0];
            if (match.index > last)
                segments.push({ text: rest.slice(last, match.index), style: '' });
            const groupIndex = match.slice(1).findIndex((value) => value !== undefined);
            const rule = rules[groupIndex] ?? rules[rules.length - 1];
            segments.push({ text: token, style: rule.style(token, rest.slice(match.index + token.length)) });
            last = match.index + token.length;
            if (token === '')
                re.lastIndex++;
        }
        if (last < rest.length)
            segments.push({ text: rest.slice(last), style: '' });
        // 记下跨行块注释的开头，下一行整行按注释渲染
        const open = rest.lastIndexOf('/*');
        if (open >= 0 && rest.indexOf('*/', open) < 0)
            inBlockComment = true;
        out.push(segments.length > 0 ? segments : [{ text: '', style: '' }]);
    }
    return out;
}
