import http from 'node:http';
import type { Config } from '../../types.ts';

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

export type CheckFn = (name: string, ok: boolean, detail?: string) => void;
export type SectionFn = (name: string, fn: () => Promise<void>) => Promise<void>;

/** 所有 suite 共享：临时目录与检查收集器 */
export interface Base {
  tmp: string;
  check: CheckFn;
  section: SectionFn;
}

/** 配置就绪之后的 suite（绝大多数） */
export interface Harness extends Base {
  cfg: Config;
}

export interface Served {
  url: string;
  close: () => Promise<void>;
  body: () => string;
}

/** 协议 suite 用：本地 SSE 服务器模拟三家形状 */
export const serveSse = async (chunks: string[]): Promise<Served> => {
  let captured = '';
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (b: Buffer) => { body += b.toString(); });
    req.on('end', () => {
      captured = body;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const chunk of chunks) res.write(`data: ${chunk}\n\n`);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    body: () => captured,
  };
};

export function report(checks: Check[]): void {
  console.log('Forge 离线自检（无需 API key / 无需联网）');
  for (const c of checks) console.log(`  ${c.ok ? '✓' : '✗'} ${c.name}${c.detail && !c.ok ? `  → ${c.detail}` : ''}`);
  const passed = checks.filter((c) => c.ok).length;
  console.log(`\n  ${passed}/${checks.length} 项通过`);
  process.exitCode = checks.every((c) => c.ok) ? 0 : 1;
}
