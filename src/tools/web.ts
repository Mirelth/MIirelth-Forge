import dns from 'node:dns/promises';
import net from 'node:net';
import type { ToolResult } from '../types.ts';

const MAX_BYTES = 200_000;
const TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 5;

const BLOCKED_HOST = /^(localhost|.*\.local|.*\.internal|0\.0\.0\.0)$/i;
const BLOCKED_IPV4 = /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/;
const BLOCKED_IPV6 = /^(::1|::$|f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:)/i;

/**
 * 把非常规 IPv4 写法（纯整数、十六进制、八进制、1~3 段简写）按 inet_aton 语义
 * 归一化成点分十进制；不是 IPv4 形式或已经是标准写法时返回 null。
 */
function looseIPv4(host: string): string | null {
  if (!/^[0-9a-fx.]+$/i.test(host)) return null;
  const parts = host.split('.');
  if (parts.length > 4 || parts.some((p) => p === '')) return null;
  const nums: number[] = [];
  for (const p of parts) {
    let n: number;
    if (/^0x[0-9a-f]+$/i.test(p)) n = parseInt(p, 16);
    else if (/^0[0-7]*$/.test(p)) n = parseInt(p, 8) || 0;
    else if (/^\d+$/.test(p)) n = parseInt(p, 10);
    else return null;
    if (!Number.isFinite(n) || n < 0) return null;
    nums.push(n);
  }
  // 最后一段吸收剩余字节：a.b.c.d / a.b.c / a.b / a
  const maxLast = [0xffffffff, 0xffffff, 0xffff, 0xff][nums.length - 1];
  for (let i = 0; i < nums.length - 1; i++) if (nums[i] > 255) return null;
  if (nums[nums.length - 1] > maxLast) return null;
  let val = nums[nums.length - 1];
  for (let i = 0; i < nums.length - 1; i++) val += nums[i] * 256 ** (3 - i);
  const normalized = [Math.floor(val / 2 ** 24) % 256, Math.floor(val / 2 ** 16) % 256, Math.floor(val / 2 ** 8) % 256, val % 256].join('.');
  return normalized === host ? null : normalized;
}

/** ::ffff:127.0.0.1 / ::ffff:7f00:1 这类 IPv6 映射地址展开成 IPv4 */
function mappedToV4(rest: string): string | null {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(rest)) {
    return rest.split('.').every((p) => Number(p) <= 255) ? rest : null;
  }
  const g = rest.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (!g) return null;
  const hi = parseInt(g[1], 16);
  const lo = parseInt(g[2], 16);
  return [(hi >> 8) & 255, hi & 255, (lo >> 8) & 255, lo & 255].join('.');
}

/** 阻断内网与回环地址，避免把 URL 抓取变成内网探测工具 */
export function isBlockedHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (BLOCKED_HOST.test(host)) return true;
  // IPv6 映射/翻译地址实际连的是 IPv4，展开后再判
  const mapped = host.match(/^::ffff:(?:0:)?([0-9a-f:.]+)$/);
  if (mapped) {
    const v4 = mappedToV4(mapped[1]);
    if (v4) return isBlockedHost(v4);
  }
  if (host.includes(':')) return BLOCKED_IPV6.test(host);
  const loose = looseIPv4(host);
  if (loose) return isBlockedHost(loose);
  return BLOCKED_IPV4.test(host);
}

/**
 * DNS 层校验：公网域名可能解析到内网 IP（DNS rebinding / 恶意解析）。
 * 请求前解析全部 A/AAAA 记录，任一地址落在黑名单就拒绝。
 * 返回拒绝原因；通过返回 null。IP 字面量已在 isBlockedHost 判过，直接放行。
 * 注意：解析与实际连接之间仍有理论上的 TOCTOU 窗口（见已知限制）。
 */
export async function dnsRejection(hostname: string, timeoutMs: number): Promise<string | null> {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (net.isIP(host)) return null;
  let addresses: Array<{ address: string; family: number }>;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    addresses = await Promise.race([
      dns.lookup(host, { all: true, verbatim: true }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('DNS 解析超时')), Math.max(1, timeoutMs));
      }),
    ]);
  } catch (err) {
    return `域名解析失败：${err instanceof Error ? err.message : String(err)}`;
  } finally {
    if (timer) clearTimeout(timer);
  }
  for (const { address } of addresses) {
    if (isBlockedHost(address)) return `域名 ${host} 解析到内网或回环地址 ${address}，已拒绝`;
  }
  return null;
}

const ENTITIES: Record<string, string> = {
  '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'", '&nbsp;': ' ',
};

export function htmlToText(html: string): string {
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

export async function webFetchTool(args: Record<string, unknown>): Promise<ToolResult> {
  const raw = typeof args.url === 'string' ? args.url.trim() : '';
  if (!raw) return { ok: false, output: '缺少 url 参数' };

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, output: `不是合法的 URL：${raw}` };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, output: `只支持 http/https，收到 ${url.protocol}` };
  }
  if (isBlockedHost(url.hostname)) {
    return { ok: false, output: `拒绝抓取内网或回环地址：${url.hostname}` };
  }

  // 手动处理重定向：每一跳都重新校验协议与主机，防止公网 URL 302 到内网绕过黑名单
  const deadline = Date.now() + TIMEOUT_MS;
  const initialDns = await dnsRejection(url.hostname, deadline - Date.now());
  if (initialDns) return { ok: false, output: initialDns };
  let current = url;
  let res: Response | undefined;
  try {
    for (let hop = 0; ; hop++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { ok: false, output: `抓取超时（超过 ${TIMEOUT_MS / 1000}s）：${url.href}` };
      const r = await fetch(current, {
        redirect: 'manual',
        signal: AbortSignal.timeout(remaining),
        headers: { 'user-agent': 'forge/0.2.0 (+https://github.com/mlirelth/forge)', accept: 'text/html,text/plain,*/*' },
      });
      if (r.status >= 300 && r.status < 400) {
        const location = r.headers.get('location');
        if (!location) {
          res = r; // 没有 Location 的重定向响应按普通响应处理
          break;
        }
        if (hop >= MAX_REDIRECTS) {
          return { ok: false, output: `重定向次数过多（超过 ${MAX_REDIRECTS} 次）：${url.href}` };
        }
        let next: URL;
        try {
          next = new URL(location, current);
        } catch {
          return { ok: false, output: `重定向目标不是合法的 URL：${location}` };
        }
        if (next.protocol !== 'http:' && next.protocol !== 'https:') {
          return { ok: false, output: `拒绝重定向到非 http/https 协议：${next.protocol}` };
        }
        if (isBlockedHost(next.hostname)) {
          return { ok: false, output: `拒绝重定向到内网或回环地址：${next.hostname}` };
        }
        const hopDns = await dnsRejection(next.hostname, deadline - Date.now());
        if (hopDns) return { ok: false, output: `拒绝重定向：${hopDns}` };
        current = next;
        continue;
      }
      res = r;
      break;
    }
  } catch (err) {
    return { ok: false, output: `抓取失败：${err instanceof Error ? err.message : String(err)}` };
  }
  if (!res.ok) return { ok: false, output: `抓取失败 (HTTP ${res.status} ${res.statusText})：${current.href}` };

  const contentType = res.headers.get('content-type') ?? '';
  const buffer = await res.arrayBuffer();
  const truncated = buffer.byteLength > MAX_BYTES;
  const body = new TextDecoder('utf-8', { fatal: false }).decode(buffer.slice(0, MAX_BYTES));
  const text = /html|xml/i.test(contentType) ? htmlToText(body) : body.trim();

  return {
    ok: true,
    output: [
      `# ${current.href}`,
      contentType ? `content-type: ${contentType}` : '',
      truncated ? `（响应超过 ${MAX_BYTES} 字节，已截断）` : '',
      '',
      text || '(响应没有可读文本)',
    ].filter((line) => line !== '').join('\n'),
  };
}
