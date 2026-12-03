// 自检 suite：缺 path 与重复失败拦截

import http from 'node:http';
import path from 'node:path';
import { loadConfig } from '../../../config/config.ts';
import type { Message } from '../../../types.ts';
import { createSession } from '../../../session/session.ts';
import { runTurn } from '../../../agent/loop.ts';
import { ApprovalPolicy } from '../../../agent/approval.ts';
import { RepeatGuard, fingerprint } from '../../../agent/repeat.ts';
import { executeTool } from '../../../tools/index.ts';
import type { Harness } from '../harness.ts';

export async function repeatGuardChecks(h: Harness): Promise<void> {
  const { tmp, cfg, check } = h;
  const escaped = await executeTool('write_file', { path: '../escape.txt', content: 'x' }, cfg);

  // ---- 缺 path 与重复失败 ----
  const noPathRead = await executeTool('read_file', {}, cfg);
  const noPathEdit = await executeTool('edit_file', { old_str: 'x', new_str: 'y' }, cfg);
  check('缺陷：缺 path 时给出明确报错而不是 EISDIR',
    !noPathRead.ok && noPathRead.output.includes('缺少 path')
    && !noPathEdit.ok && noPathEdit.output.includes('缺少 path')
    && !noPathRead.output.includes('EISDIR'),
    `${noPathRead.output} | ${noPathEdit.output}`);
  const emptyDirPath = await executeTool('list_dir', { path: '' }, cfg);
  check('缺陷：list_dir 的空 path 仍按「默认 .」处理', emptyDirPath.ok, emptyDirPath.output.slice(0, 60));

  check('重复失败：指纹与参数键顺序无关',
    fingerprint('read_file', { path: 'a', offset: 1 }) === fingerprint('read_file', { offset: 1, path: 'a' })
    && fingerprint('read_file', { path: 'a' }) !== fingerprint('read_file', { path: 'b' }));

  const guard = new RepeatGuard();
  check('重复失败：第一次失败不拦，第二次相同失败才拦',
    guard.shouldSkip('read_file', { path: 'a' }) === null
    && (guard.recordFailure('read_file', { path: 'a' }, 'ENOENT'), guard.shouldSkip('read_file', { path: 'a' }) !== null)
    && guard.shouldSkip('read_file', { path: 'b' }) === null);
  guard.recordSuccess('read_file', true);
  check('重复失败：只读工具成功不解除拦截', guard.shouldSkip('read_file', { path: 'a' }) !== null);
  guard.recordSuccess('write_file', false);
  check('重复失败：写成功后解除拦截', guard.shouldSkip('read_file', { path: 'a' }) === null);
  guard.recordFailure('read_file', { path: 'a' }, 'ENOENT');
  guard.recordSuccess('spawn_agent', true);
  check('重复失败：子 agent 成功也解除拦截（可能改过文件）', guard.shouldSkip('read_file', { path: 'a' }) === null);

  // 逐请求脚本化的 SSE 服务器
  const serveScript = async (steps: Array<{ call?: { name: string; arguments: string } }>): Promise<{ url: string; close: () => Promise<void> }> => {
    let index = 0;
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        const step = steps[index++];
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        if (step?.call) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: `c${index}`, function: step.call }] } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ finish_reason: 'tool_calls' }] })}\n\n`);
        } else {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '结束' } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ finish_reason: 'stop' }] })}\n\n`);
        }
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
  };
  const runScript = async (steps: Array<{ call?: { name: string; arguments: string } }>): Promise<Message[]> => {
    const server = await serveScript(steps);
    const session = createSession(tmp);
    await runTurn('x', {
      cfg: { ...loadConfig({ provider: 'openai', baseURL: server.url, apiKey: 'k', dataDir: path.join(tmp, 'home-script'), cwd: tmp }), maxSteps: 8 },
      session,
      emit: () => {},
      confirm: async () => 'yes',
      approval: new ApprovalPolicy('never'),
    });
    await server.close();
    return session.messages.filter((m) => m.role === 'tool');
  };

  const repeated = await runScript(Array.from({ length: 4 }, () => ({ call: { name: 'read_file', arguments: '{"path":"nope.txt"}' } })));
  check('重复失败：连续 4 次相同失败只有第 1 次真的执行',
    repeated.map((m) => m.status).join(',') === 'error,skipped,skipped,skipped'
    // 第 1 条必须是真的读过文件（ENOENT），而不是参数缺失被拦
    && (repeated[0]?.content ?? '').includes('ENOENT')
    && (repeated[1]?.content ?? '').includes('已跳过执行'),
    repeated.map((m) => `${m.status}:${(m.content ?? '').slice(0, 40)}`).join(' || '));

  const legitRetry = await runScript([
    { call: { name: 'bash', arguments: '{"command":"exit 1"}' } },
    { call: { name: 'write_file', arguments: '{"path":"retry.txt","content":"x"}' } },
    { call: { name: 'bash', arguments: '{"command":"exit 1"}' } },
  ]);
  check('重复失败：改过文件后的相同命令不被拦截',
    legitRetry.map((m) => `${m.toolName}:${m.status}`).join(',') === 'bash:error,write_file:done,bash:error',
    legitRetry.map((m) => `${m.toolName}:${m.status}`).join(','));
  check('工具层路径沙箱', !escaped.ok && escaped.output.includes('超出工作目录'), escaped.output);
}
