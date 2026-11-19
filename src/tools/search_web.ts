import type { ToolResult } from '../types.ts';
import { dnsRejection, isBlockedHost } from './web.ts';

/**
 * web_search：补齐与 Claude Code / Codex / OpenCode 的搜索能力差距。
 *
 * 后端选择（按可用性自动降级）：
 * 1. BRAVE_API_KEY 存在 → Brave Search API（JSON，质量最好）
 * 2. BING_API_KEY 存在  → Bing Web Search API（JSON）
 * 3. 都没有            → DuckDuckGo HTML 端点（免密钥，解析结果页）
 *
 * 所有请求复用 web.ts 的内网黑名单与 DNS 校验；端点本身是公网域名，
 * 但用户可通过环境变量覆盖端点，因此同样走校验。
 */

const TIMEOUT_MS = 15_000;
const MAX_RESULTS = 8;

interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_m, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_m, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ').replace(/&ensp;/g, ' ').replace(/&emsp;/g, ' ')
    .replace(/&hellip;/g, '…').replace(/&mdash;/g, '—').replace(/&ndash;/g, '–');
}

function stripTags(s: string): string {
  return decodeEntities(s.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
}

async function guardedFetch(url: string, init?: RequestInit): Promise<Response> {
  const deadline = Date.now() + TIMEOUT_MS;
  let current = new URL(url);
  for (let hop = 0; hop <= 5; hop++) {
    if (current.protocol !== 'http:' && current.protocol !== 'https:') throw new Error('只支持 http/https');
    if (isBlockedHost(current.hostname)) throw new Error(`拒绝访问内网地址：${current.hostname}`);
    const dns = await dnsRejection(current.hostname, deadline - Date.now());
    if (dns) throw new Error(dns);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('搜索请求超时');
    const res = await fetch(current, { ...init, redirect: 'manual', signal: AbortSignal.timeout(remaining) });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) return res;
      if (hop === 5) throw new Error('重定向次数过多');
      current = new URL(location, current);
      continue;
    }
    return res;
  }
  throw new Error('重定向次数过多');
}

async function braveSearch(query: string, key: string): Promise<SearchHit[]> {
  const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${MAX_RESULTS}`;
  const res = await guardedFetch(url, { headers: { 'X-Subscription-Token': key, accept: 'application/json' } });
  if (!res.ok) throw new Error(`Brave Search HTTP ${res.status}`);
  const data = await res.json() as { web?: { results?: Array<{ title?: string; url?: string; description?: string }> } };
  return (data.web?.results ?? []).slice(0, MAX_RESULTS).map((r) => ({
    title: stripTags(r.title ?? ''),
    url: r.url ?? '',
    snippet: stripTags(r.description ?? ''),
  }));
}

async function bingSearch(query: string, key: string): Promise<SearchHit[]> {
  const url = `https://api.bing.microsoft.com/v7.0/search?q=${encodeURIComponent(query)}&count=${MAX_RESULTS}`;
  const res = await guardedFetch(url, { headers: { 'Ocp-Apim-Subscription-Key': key, accept: 'application/json' } });
  if (!res.ok) throw new Error(`Bing Search HTTP ${res.status}`);
  const data = await res.json() as { webPages?: { value?: Array<{ name?: string; url?: string; snippet?: string }> } };
  return (data.webPages?.value ?? []).slice(0, MAX_RESULTS).map((r) => ({
    title: stripTags(r.name ?? ''),
    url: r.url ?? '',
    snippet: stripTags(r.snippet ?? ''),
  }));
}

/** DuckDuckGo HTML 结果页解析：result__a 是标题链接，result__snippet 是摘要 */
export function parseDuckDuckGo(html: string): SearchHit[] {
  const hits: SearchHit[] = [];
  const blockRe = /<a[^>]+class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  const snippetRe = /class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
  const snippets: string[] = [];
  let sm: RegExpExecArray | null;
  while ((sm = snippetRe.exec(html)) !== null) snippets.push(stripTags(sm[1]));
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = blockRe.exec(html)) !== null && hits.length < MAX_RESULTS) {
    let url = decodeEntities(m[1]);
    // DDG 跳转链接形如 //duckduckgo.com/l/?uddg=<encoded>
    const uddg = /[?&]uddg=([^&]+)/.exec(url);
    if (uddg) url = decodeURIComponent(uddg[1]);
    if (!/^https?:\/\//.test(url)) { i++; continue; }
    hits.push({ title: stripTags(m[2]), url, snippet: snippets[i] ?? '' });
    i++;
  }
  return hits;
}

async function duckSearch(query: string): Promise<SearchHit[]> {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const res = await guardedFetch(url, {
    headers: { 'user-agent': 'Mozilla/5.0 (compatible; forge/0.2)', accept: 'text/html' },
  });
  if (!res.ok) throw new Error(`DuckDuckGo HTTP ${res.status}`);
  return parseDuckDuckGo(await res.text());
}

/** 必应网页结果解析：b_algo 块内的 h2 链接是标题，b_lineclamp 是摘要 */
export function parseBing(html: string): SearchHit[] {
  const hits: SearchHit[] = [];
  const blockRe = /<li class="b_algo"[\s\S]*?<\/li>/g;
  let block: RegExpExecArray | null;
  while ((block = blockRe.exec(html)) !== null && hits.length < MAX_RESULTS) {
    const body = block[0];
    const link = /<h2><a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a><\/h2>/.exec(body);
    if (!link) continue;
    const url = decodeEntities(link[1]);
    if (!/^https?:\/\//.test(url)) continue;
    const sn = /class="b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/.exec(body)
      ?? /class="b_lineclamp[^"]*"[^>]*>([\s\S]{0,400})/.exec(body);
    hits.push({
      title: stripTags(link[2]),
      url,
      snippet: sn ? stripTags(sn[1]).slice(0, 300) : '',
    });
  }
  return hits;
}

async function bingWebSearch(query: string): Promise<SearchHit[]> {
  const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=en`;
  const res = await guardedFetch(url, {
    headers: {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
      accept: 'text/html',
      'accept-language': 'en-US,en;q=0.9',
    },
  });
  if (!res.ok) throw new Error(`Bing HTTP ${res.status}`);
  return parseBing(await res.text());
}

export async function webSearchTool(args: Record<string, unknown>): Promise<ToolResult> {
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  if (!query) return { ok: false, output: '缺少 query 参数' };
  const brave = process.env.BRAVE_API_KEY ?? '';
  const bing = process.env.BING_API_KEY ?? '';
  let backend = brave ? 'Brave' : bing ? 'Bing API' : 'DuckDuckGo（免密钥）';
  try {
    let hits: SearchHit[];
    if (brave) hits = await braveSearch(query, brave);
    else if (bing) hits = await bingSearch(query, bing);
    else {
      // 免密钥路径：DDG 优先，网络不通（部分区域被墙）时降级到必应网页
      try {
        hits = await duckSearch(query);
      } catch {
        backend = 'Bing 网页（免密钥，DDG 不可达自动降级）';
        hits = await bingWebSearch(query);
      }
    }
    if (hits.length === 0) {
      return { ok: true, output: `搜索「${query}」（${backend}）：没有结果。换个关键词试试。` };
    }
    const lines = hits.map((h, i) => `${i + 1}. ${h.title}\n   ${h.url}${h.snippet ? `\n   ${h.snippet}` : ''}`);
    return { ok: true, output: `搜索「${query}」（${backend}，${hits.length} 条）\n\n${lines.join('\n\n')}\n\n需要正文时用 web_fetch 抓取对应 URL。` };
  } catch (err) {
    return { ok: false, output: `搜索失败（${backend}）：${err instanceof Error ? err.message : String(err)}` };
  }
}