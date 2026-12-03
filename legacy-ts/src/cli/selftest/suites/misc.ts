// 自检 suite：其余修复回归：Seatbelt / 摘要 / 密钥 / 参数 / MCP 会话头

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { loadConfig } from '../../../config/config.ts';
import { createSession, makeMessage } from '../../../session/session.ts';
import { ApprovalPolicy } from '../../../agent/approval.ts';
import { McpRegistry } from '../../../tools/mcp/registry.ts';
import { compactSession } from '../../../agent/compact.ts';
import { seatbeltProfile } from '../../../util/sandbox.ts';
import { parseArgs } from '../.././args.ts';
import type { Harness } from '../harness.ts';

export async function miscChecks(h: Harness): Promise<void> {
  const { tmp, cfg, check } = h;
  // ---- 其余修复回归：Seatbelt 引号 / 摘要为空 / 密钥兜底 / 管道参数 / MCP 会话头 ----
  {
    const profile = seatbeltProfile({ cwd: '/tmp/work dir "quoted"', network: false });
    check('沙箱：Seatbelt 路径用双引号转义',
      profile.includes('(subpath "/tmp/work dir \\"quoted\\"")') && !profile.includes("'"),
      profile.split('\n').find((l) => l.includes('work dir')) ?? '');

    const emptySummaryCfg = loadConfig({ provider: 'mock', dataDir: path.join(tmp, 'home-empty'), cwd: tmp, yes: true });
    const emptySession = createSession(tmp);
    for (let i = 0; i < 14; i++) emptySession.messages.push(makeMessage('user', `旧消息 ${i}`));
    const beforeCount = emptySession.messages.length;
    // 指向拒绝服务器模拟摘要请求失败（401 不重试，立即返回）
    const failSrv = http.createServer((_req, res) => { res.writeHead(401); res.end('no'); });
    await new Promise<void>((resolve) => failSrv.listen(0, '127.0.0.1', resolve));
    const failPort = (failSrv.address() as { port: number }).port;
    const failCfg = { ...emptySummaryCfg, provider: 'openai', protocol: 'openai' as const, baseURL: `http://127.0.0.1:${failPort}`, apiKey: 'k' };
    const compactMsg = await compactSession({
      cfg: failCfg, session: emptySession, emit: () => {}, confirm: async () => 'yes',
      approval: new ApprovalPolicy('never'),
    });
    failSrv.close();
    check('压缩：摘要失败时历史完整保留',
      emptySession.messages.length === beforeCount && compactMsg.includes('保留'), compactMsg);

    const savedOpenaiKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'sk-should-not-leak';
    try {
      const anthropicCfg = loadConfig({ provider: 'anthropic', dataDir: path.join(tmp, 'home-key'), cwd: tmp });
      const openaiCfg = loadConfig({ provider: 'openai', dataDir: path.join(tmp, 'home-key'), cwd: tmp });
      check('配置：OPENAI_API_KEY 不兜底给非 OpenAI 协议',
        anthropicCfg.apiKey === '' && openaiCfg.apiKey === 'sk-should-not-leak',
        `anthropic=${anthropicCfg.apiKey ? '泄漏' : '空'}`);
    } finally {
      if (savedOpenaiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = savedOpenaiKey;
    }

    const piped = parseArgs(['-p']);
    check('参数：forge -p 无值时进入管道模式', piped.print && piped.prompt === undefined);
    const valued = parseArgs(['-p', '问题']);
    check('参数：forge -p 带值仍正常', valued.print && valued.prompt === '问题');

    // MCP streamable HTTP：initialize 下发会话 id，后续请求必须带上
    let sawSessionHeader = false;
    let initSeen = false;
    const httpMcpSrv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (b: Buffer) => { body += b.toString(); });
      req.on('end', () => {
        const msg = JSON.parse(body) as { id?: number; method?: string };
        if (msg.method === 'initialize') {
          initSeen = true;
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-42' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'h', version: '1' } } }));
          return;
        }
        if (req.headers['mcp-session-id'] === 'sess-42') sawSessionHeader = true;
        if (msg.method === 'tools/list') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
      });
    });
    await new Promise<void>((resolve) => httpMcpSrv.listen(0, '127.0.0.1', resolve));
    const httpMcpPort = (httpMcpSrv.address() as { port: number }).port;
    // 项目级 MCP 需显式信任；会话头用例走全局配置，避开信任门槛
    fs.mkdirSync(cfg.dataDir, { recursive: true });
    const mcpHttpFile = path.join(cfg.dataDir, 'mcp.json');
    fs.writeFileSync(mcpHttpFile, JSON.stringify({ servers: { httpsrv: { url: `http://127.0.0.1:${httpMcpPort}/mcp` } } }));
    const httpRegistry = await McpRegistry.create(cfg, () => {});
    check('MCP：HTTP 传输回传 Mcp-Session-Id', initSeen && sawSessionHeader && httpRegistry.count === 1,
      `init=${initSeen} header=${sawSessionHeader}`);
    await httpRegistry.close();
    httpMcpSrv.close();
    fs.rmSync(mcpHttpFile, { force: true });
  }
}
