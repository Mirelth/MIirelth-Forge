const MAX_BYTES = 200_000;
const TIMEOUT_MS = 10_000;
const BLOCKED_HOST = /^(localhost|.*\.local|.*\.internal|0\.0\.0\.0)$/i;
const BLOCKED_IPV4 = /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/;
const BLOCKED_IPV6 = /^(::1|::$|f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:)/i;
/** 阻断内网与回环地址，避免把 URL 抓取变成内网探测工具 */
export function isBlockedHost(hostname) {
    const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (BLOCKED_HOST.test(host))
        return true;
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host))
        return BLOCKED_IPV4.test(host);
    if (host.includes(':'))
        return BLOCKED_IPV6.test(host);
    return false;
}
const ENTITIES = {
    '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'", '&nbsp;': ' ',
};
export function htmlToText(html) {
    return html
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<\/(p|div|section|article|li|tr|h[1-6]|pre)>/gi, '\n')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&[a-z#0-9]+;/gi, (entity) => ENTITIES[entity.toLowerCase()] ?? entity)
        .split('\n')
        .map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim())
        .filter((line, index, all) => line.length > 0 || (index > 0 && all[index - 1].length > 0))
        .join('\n')
        .trim();
}
export async function webFetchTool(args) {
    const raw = typeof args.url === 'string' ? args.url.trim() : '';
    if (!raw)
        return { ok: false, output: '缺少 url 参数' };
    let url;
    try {
        url = new URL(raw);
    }
    catch {
        return { ok: false, output: `不是合法的 URL：${raw}` };
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        return { ok: false, output: `只支持 http/https，收到 ${url.protocol}` };
    }
    if (isBlockedHost(url.hostname)) {
        return { ok: false, output: `拒绝抓取内网或回环地址：${url.hostname}` };
    }
    let res;
    try {
        res = await fetch(url, {
            redirect: 'follow',
            signal: AbortSignal.timeout(TIMEOUT_MS),
            headers: { 'user-agent': 'forge/0.2.0 (+https://github.com/mlirelth/forge)', accept: 'text/html,text/plain,*/*' },
        });
    }
    catch (err) {
        return { ok: false, output: `抓取失败：${err instanceof Error ? err.message : String(err)}` };
    }
    if (!res.ok)
        return { ok: false, output: `抓取失败 (HTTP ${res.status} ${res.statusText})：${url.href}` };
    const contentType = res.headers.get('content-type') ?? '';
    const buffer = await res.arrayBuffer();
    const truncated = buffer.byteLength > MAX_BYTES;
    const body = new TextDecoder('utf-8', { fatal: false }).decode(buffer.slice(0, MAX_BYTES));
    const text = /html|xml/i.test(contentType) ? htmlToText(body) : body.trim();
    return {
        ok: true,
        output: [
            `# ${url.href}`,
            contentType ? `content-type: ${contentType}` : '',
            truncated ? `（响应超过 ${MAX_BYTES} 字节，已截断）` : '',
            '',
            text || '(响应没有可读文本)',
        ].filter((line) => line !== '').join('\n'),
    };
}
