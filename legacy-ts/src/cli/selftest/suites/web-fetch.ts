// 自检 suite：web_fetch 网络安全与读体限额

import http from 'node:http';
import dns from 'node:dns/promises';
import { dnsRejection, htmlToText, isBlockedHost, webFetchTool } from '../../../tools/web.ts';
import type { Harness } from '../harness.ts';

export async function webFetchChecks(h: Harness): Promise<void> {
  const { check } = h;
  // ---- 联网工具 ----
  check('web_fetch：阻断内网与回环地址',
    ['localhost', '127.0.0.1', '10.0.0.5', '192.168.1.1', '172.16.3.4', '169.254.1.1', '::1', 'box.local'].every(isBlockedHost)
    && !isBlockedHost('example.com') && !isBlockedHost('8.8.8.8'));
  check('web_fetch：HTML 转纯文本去标签与脚本',
    htmlToText('<html><script>bad()</script><style>.a{}</style><h1>标题</h1><p>正文 &amp; 实体</p></html>') === '标题\n正文 & 实体');
  check('web_fetch：拒绝非 http 协议与内网 URL',
    !(await webFetchTool({ url: 'file:///etc/passwd' })).ok && !(await webFetchTool({ url: 'http://127.0.0.1:1/' })).ok);
  check('web_fetch：阻断非常规内网写法（整数/十六进制/简写/IPv6 映射）',
    ['2130706433', '0x7f000001', '127.1', '0177.0.0.1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.5']
      .every(isBlockedHost)
    && !isBlockedHost('134744072') && !isBlockedHost('::ffff:8.8.8.8') && !isBlockedHost('2001:db8::1'));
  {
    // 映射地址直连：本地回环服务器实测（不访问外网）
    let secretHits = 0;
    const secretServer = http.createServer((_req, res) => {
      secretHits++;
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('INTERNAL-SECRET');
    });
    await new Promise<void>((resolve) => secretServer.listen(0, '127.0.0.1', () => resolve()));
    const secretPort = (secretServer.address() as { port: number }).port;
    try {
      const mapped = await webFetchTool({ url: `http://[::ffff:127.0.0.1]:${secretPort}/secret` });
      check('web_fetch：IPv6 映射地址不能直连内网', !mapped.ok && secretHits === 0, mapped.output.slice(0, 80));
    } finally {
      secretServer.close();
    }
    // 重定向逐跳校验：临时替换全局 fetch 与 DNS 解析模拟公网响应，完全离线
    const realFetch = globalThis.fetch;
    const realLookup = dns.lookup;
    let followCalls = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      followCalls++;
      const u = new URL(String(input));
      if (u.pathname === '/to-internal') return new Response('', { status: 302, headers: { location: 'http://127.0.0.1:9/secret' } });
      if (u.pathname === '/to-file') return new Response('', { status: 302, headers: { location: 'file:///etc/passwd' } });
      if (u.pathname === '/loop') return new Response('', { status: 302, headers: { location: '/loop' } });
      if (u.pathname === '/to-rebind') return new Response('', { status: 302, headers: { location: 'http://rebind.test/secret' } });
      if (u.pathname === '/ok') return new Response('PUBLIC-OK', { status: 200, headers: { 'content-type': 'text/plain' } });
      return new Response('unexpected', { status: 500 });
    }) as typeof fetch;
    // 模拟 DNS：example.test 解析到公网 IP，rebind.test 解析到回环
    (dns as { lookup: unknown }).lookup = (async (hostname: string) => {
      if (hostname === 'rebind.test') return [{ address: '127.0.0.1', family: 4 }];
      return [{ address: '93.184.216.34', family: 4 }];
    }) as unknown as typeof dns.lookup;
    try {
      const redir = await webFetchTool({ url: 'https://example.test/to-internal' });
      check('web_fetch：重定向到内网主机被拒绝',
        !redir.ok && redir.output.includes('拒绝重定向') && followCalls === 1, redir.output.slice(0, 80));
      const toFile = await webFetchTool({ url: 'https://example.test/to-file' });
      check('web_fetch：重定向到非 http 协议被拒绝', !toFile.ok && toFile.output.includes('拒绝重定向'), toFile.output.slice(0, 80));
      const loop = await webFetchTool({ url: 'https://example.test/loop' });
      check('web_fetch：重定向循环有跳数上限', !loop.ok && loop.output.includes('重定向次数过多'), loop.output.slice(0, 80));
      const ok = await webFetchTool({ url: 'https://example.test/ok' });
      check('web_fetch：正常响应不受重定向改造影响', ok.ok && ok.output.includes('PUBLIC-OK'), ok.output.slice(0, 80));
      const callsBeforeRebind = followCalls;
      const rebind = await webFetchTool({ url: 'https://example.test/to-rebind' });
      check('web_fetch：重定向目标解析到内网被拒绝',
        !rebind.ok && rebind.output.includes('解析到内网') && followCalls === callsBeforeRebind + 1,
        `增量=${followCalls - callsBeforeRebind} ${rebind.output.slice(0, 80)}`);
    } finally {
      globalThis.fetch = realFetch;
      (dns as { lookup: unknown }).lookup = realLookup;
    }
    // DNS 层校验的独立用例
    (dns as { lookup: unknown }).lookup = (async (hostname: string) => {
      if (hostname === 'rebind.test') return [{ address: '127.0.0.1', family: 4 }];
      if (hostname === 'mixed.test') return [{ address: '93.184.216.34', family: 4 }, { address: '10.1.2.3', family: 4 }];
      if (hostname === 'v6inner.test') return [{ address: '::1', family: 6 }];
      if (hostname === 'public.test') return [{ address: '93.184.216.34', family: 4 }];
      throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
    }) as unknown as typeof dns.lookup;
    try {
      check('web_fetch：域名解析到内网 IP 被拒绝（含混合记录）',
        (await dnsRejection('rebind.test', 1000))?.includes('内网') === true
        && (await dnsRejection('mixed.test', 1000))?.includes('内网') === true
        && (await dnsRejection('v6inner.test', 1000))?.includes('内网') === true);
      check('web_fetch：公网解析放行、IP 字面量跳过解析、解析失败可读',
        (await dnsRejection('public.test', 1000)) === null
        && (await dnsRejection('127.0.0.1', 1000)) === null
        && (await dnsRejection('nonexistent.test', 1000))?.includes('域名解析失败') === true);
      const viaTool = await webFetchTool({ url: 'http://rebind.test/secret' });
      check('web_fetch：工具入口拦截解析到内网的域名', !viaTool.ok && viaTool.output.includes('解析到内网'), viaTool.output.slice(0, 80));
    } finally {
      (dns as { lookup: unknown }).lookup = realLookup;
    }
  }
}

export async function webFetchLimitChecks(h: Harness): Promise<void> {
  const { check } = h;
  // ---- web 修复回归：新增黑名单段 / 展开映射 / 流式限额 ----
  {
    check('web_fetch：补齐特殊用途网段',
      ['100.64.1.1', '100.127.9.9', '192.0.0.1', '198.18.0.5', '224.0.0.1', '240.1.2.3', '0.1.2.3'].every(isBlockedHost)
      && !isBlockedHost('100.63.1.1') && !isBlockedHost('100.128.1.1') && !isBlockedHost('198.20.1.1') && !isBlockedHost('8.8.8.8'));
    check('web_fetch：全展开 IPv6 映射地址被识别',
      ['0:0:0:0:0:ffff:7f00:1', '0:0:0:0:0:ffff:127.0.0.1', '::ffff:0:127.0.0.1'].every(isBlockedHost)
      && !isBlockedHost('0:0:0:0:0:ffff:808:808'));
    const bigSrv = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      // 远超限额的响应：必须被截断而不是整体下载
      const chunk = 'x'.repeat(64 * 1024);
      let n = 0;
      const pump = (): void => {
        while (n < 64) {
          n++;
          if (!res.write(chunk)) {
            res.once('drain', pump);
            return;
          }
        }
        res.end();
      };
      pump();
    });
    await new Promise<void>((resolve) => bigSrv.listen(0, '127.0.0.1', resolve));
    const bigPort = (bigSrv.address() as { port: number }).port;
    const realFetchForBig = globalThis.fetch;
    const realLookupForBig = dns.lookup;
    // 离线 DNS 替身：example.test 解析到公网 IP，放行到 fetch 替身
    (dns as { lookup: unknown }).lookup = (async () => [{ address: '93.184.216.34', family: 4 }]) as unknown as typeof dns.lookup;
    try {
      const realIsBlocked = await webFetchTool({ url: `http://127.0.0.1:${bigPort}/big` });
      check('web_fetch：直连回环仍被拒（限额测试前置）', !realIsBlocked.ok);
      // fetch 替身返回超大流，专测读体限额路径（不访问外网）
      globalThis.fetch = (async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const chunk = new TextEncoder().encode('y'.repeat(64 * 1024));
            for (let i = 0; i < 64; i++) controller.enqueue(chunk);
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/plain' } });
      }) as typeof fetch;
      const limited = await webFetchTool({ url: 'https://example.test/big' });
      check('web_fetch：超大响应流式截断不整体下载',
        limited.ok && limited.output.includes('已截断') && limited.output.length < 400_000,
        `${limited.output.length} 字符`);
      globalThis.fetch = (async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('partial'));
            controller.error(new Error('connection reset'));
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/plain' } });
      }) as typeof fetch;
      const broken = await webFetchTool({ url: 'https://example.test/broken' });
      check('web_fetch：读体中断返回可读错误而不是抛异常',
        !broken.ok && broken.output.includes('读取响应失败'), broken.output.slice(0, 80));
    } finally {
      globalThis.fetch = realFetchForBig;
      (dns as { lookup: unknown }).lookup = realLookupForBig;
      bigSrv.close();
    }
  }
}

export async function webAddressChecks(h: Harness): Promise<void> {
  const { check } = h;
    // IPv6 翻译地址与 NAT64
    check('web_fetch：IPv4 翻译地址全展开被识别',
      isBlockedHost('0:0:0:0:ffff:0:7f00:1') && isBlockedHost('::ffff:0:127.0.0.1'));
    check('web_fetch：NAT64 内嵌回环被拦、公网放行',
      isBlockedHost('64:ff9b::7f00:1') && isBlockedHost('64:ff9b::127.0.0.1') && !isBlockedHost('64:ff9b::808:808'));
}
