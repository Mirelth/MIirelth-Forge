// 自检 suite：缺陷回归：工具参数 / 提示词 / 截断 / 取消

import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../../../config/config.ts';
import { createSession } from '../../../session/session.ts';
import { isTruncated, runTurn } from '../../../agent/loop.ts';
import { ApprovalPolicy } from '../../../agent/approval.ts';
import { SnapshotStore } from '../../../agent/snapshot.ts';
import { runCommand } from '../../../tools/shell.ts';
import { buildSystemPrompt } from '../../../prompt.ts';
import { executeTool } from '../../../tools/index.ts';
import type { Harness } from '../harness.ts';
import { serveSse } from '../harness.ts';

export async function defectChecks(h: Harness): Promise<void> {
  const { tmp, cfg, check } = h;
  // ---- 五项缺陷的回归 ----
  fs.writeFileSync(path.join(tmp, 'keep.txt'), 'IMPORTANT\n');
  const noContent = await executeTool('write_file', { path: 'keep.txt' }, cfg);
  check('缺陷：write_file 缺 content 时报错且不落盘',
    !noContent.ok && noContent.output.includes('缺少 content') && fs.readFileSync(path.join(tmp, 'keep.txt'), 'utf8') === 'IMPORTANT\n',
    noContent.output);
  const emptyContent = await executeTool('write_file', { path: 'blank.txt', content: '' }, cfg);
  check('缺陷：write_file 显式 content:"" 仍合法',
    emptyContent.ok && fs.readFileSync(path.join(tmp, 'blank.txt'), 'utf8') === '', emptyContent.output);
  const noNewStr = await executeTool('edit_file', { path: 'keep.txt', old_str: 'IMPORTANT' }, cfg);
  check('缺陷：edit_file 缺 new_str 时报错且不落盘',
    !noNewStr.ok && noNewStr.output.includes('缺少 new_str') && fs.readFileSync(path.join(tmp, 'keep.txt'), 'utf8') === 'IMPORTANT\n',
    noNewStr.output);
  const emptyNewStr = await executeTool('edit_file', { path: 'keep.txt', old_str: 'IMPORTANT', new_str: '' }, cfg);
  check('缺陷：edit_file 显式 new_str:"" 仍合法（删除该段）',
    emptyNewStr.ok && fs.readFileSync(path.join(tmp, 'keep.txt'), 'utf8') === '\n', emptyNewStr.output);

  const promptText = buildSystemPrompt(cfg);
  check('缺陷：提示词说明并行/授权可拒/快照可回滚',
    promptText.includes('run in parallel') && promptText.includes('may refuse') && promptText.includes('roll back with /undo'));

  check('缺陷：三家截断信号都被识别',
    isTruncated('length') && isTruncated('max_tokens') && isTruncated('MAX_TOKENS') && !isTruncated('stop') && !isTruncated('tool_calls'));

  const lateScript = path.join(tmp, 'late.mjs');
  fs.writeFileSync(lateScript, "import fs from 'node:fs';\nsetTimeout(() => fs.writeFileSync('late-marker.txt', 'x'), 900);\n");
  const bashAbort = new AbortController();
  setTimeout(() => bashAbort.abort(), 150);
  const startedAt = Date.now();
  const cancelledRun = await runCommand('node late.mjs', tmp, 60_000, bashAbort.signal);
  const took = Date.now() - startedAt;
  await new Promise((resolve) => setTimeout(resolve, 1300));
  check('缺陷：取消 bash 会杀掉进程树且无副作用',
    cancelledRun.cancelled && took < 800 && !fs.existsSync(path.join(tmp, 'late-marker.txt')),
    `cancelled=${cancelledRun.cancelled} took=${took}ms marker=${fs.existsSync(path.join(tmp, 'late-marker.txt'))}`);

  const parseSrv = await serveSse([
    JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'bad', function: { name: 'bash', arguments: '{"command":' } }] } }] }),
    JSON.stringify({ choices: [{ finish_reason: 'tool_calls' }] }),
    '[DONE]',
  ]);
  const parseSession = createSession(tmp);
  let parsePrompts = 0;
  let parseSnapshots = 0;
  await runTurn('跑一下', {
    cfg: { ...loadConfig({ provider: 'openai', baseURL: parseSrv.url, apiKey: 'k', dataDir: path.join(tmp, 'home-parse'), cwd: tmp }), maxSteps: 1, approval: 'writes' },
    session: parseSession,
    emit: () => {},
    confirm: async () => { parsePrompts++; return 'yes'; },
    approval: new ApprovalPolicy('writes'),
    snapshots: { create: () => { parseSnapshots++; return { id: 1, createdAt: 0, label: '', kind: 'git' as const }; } } as unknown as SnapshotStore,
  });
  await parseSrv.close();
  check('缺陷：参数非法时不弹授权、不建快照',
    parsePrompts === 0 && parseSnapshots === 0
    && parseSession.messages.some((m) => m.role === 'tool' && m.status === 'error'),
    `prompts=${parsePrompts} snapshots=${parseSnapshots}`);

  const truncSrv = await serveSse([
    JSON.stringify({ choices: [{ delta: { content: '半截回答' } }] }),
    JSON.stringify({ choices: [{ finish_reason: 'length' }] }),
    '[DONE]',
  ]);
  const truncCfg = { ...loadConfig({ provider: 'openai', baseURL: truncSrv.url, apiKey: 'k', dataDir: path.join(tmp, 'home-trunc'), cwd: tmp }), maxSteps: 1 };
  const truncSession = createSession(tmp);
  await runTurn('第一次', { cfg: truncCfg, session: truncSession, emit: () => {}, confirm: async () => 'yes', approval: new ApprovalPolicy('never') });
  await truncSrv.close();
  check('缺陷：输出被截断时提示用户并留下下一轮提示',
    truncSession.messages.some((m) => m.role === 'info' && m.content.includes('截断'))
    && typeof truncSession.pendingNote === 'string'
    && truncSession.pendingNote.includes('cut off by the output length limit'),
    JSON.stringify(truncSession.pendingNote));

  const noteSrv = await serveSse([
    JSON.stringify({ choices: [{ delta: { content: 'ok' } }] }),
    JSON.stringify({ choices: [{ finish_reason: 'stop' }] }),
    '[DONE]',
  ]);
  await runTurn('第二次', {
    cfg: { ...truncCfg, baseURL: noteSrv.url },
    session: truncSession,
    emit: () => {},
    confirm: async () => 'yes',
    approval: new ApprovalPolicy('never'),
  });
  await noteSrv.close();
  check('缺陷：截断提示只带一次，用完即清空',
    truncSession.pendingNote === undefined && noteSrv.body().includes('<note>'), noteSrv.body().includes('<note>') ? '请求里带了 note' : '请求里没带 note');
}
