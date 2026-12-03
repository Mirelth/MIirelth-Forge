// 自检 suite：mock 循环、会话持久化与压缩

import fs from 'node:fs';
import path from 'node:path';
import { createSession, loadSession, saveSession } from '../../../session/session.ts';
import { runTurn } from '../../../agent/loop.ts';
import type { AgentContext } from '../../../agent/loop.ts';
import { ApprovalPolicy } from '../../../agent/approval.ts';
import { compactSession } from '../../../agent/compact.ts';
import type { Harness } from '../harness.ts';

export async function agentLoopChecks(h: Harness): Promise<void> {
  const { tmp, cfg, check } = h;
  const session = createSession(tmp);
  let finalText = '';
  let toolDone = 0;
  let toolOutput = '';
  const ctx: AgentContext = {
    cfg,
    session,
    emit: (event) => {
      if (event.type === 'delta') finalText += event.text;
      if (event.type === 'update' && event.message.role === 'tool' && event.message.status === 'done') {
        toolDone++;
        toolOutput = event.message.content;
      }
    },
    confirm: async () => 'yes',
    approval: new ApprovalPolicy(cfg.approval),
  };
  await runTurn('请写入一个 selftest 文件', ctx);
  const written = fs.existsSync(path.join(tmp, 'forge-selftest.txt'));
  check('mock 模型流式输出', finalText.includes('演示回复') && finalText.length > 20, `${finalText.length} 字符`);
  check('工具调用真实写入文件', toolDone === 1 && written, toolOutput.slice(0, 100));
  check('消息链完整', ['user', 'assistant', 'tool'].every((r) => session.messages.some((m) => m.role === r)));
  check('工具结果回流后模型给出最终答复', session.messages.filter((m) => m.role === 'assistant').length === 2);
  check('token 用量统计', session.usage.input > 0 && session.usage.output > 0, JSON.stringify(session.usage));
  saveSession(cfg.dataDir, session);
  const reloaded = loadSession(cfg.dataDir, session.id);
  check('会话持久化与恢复', reloaded !== null && reloaded.messages.length === session.messages.length);

  for (let i = 0; i < 12; i++) {
    session.messages.push({ id: `x${i}`, role: 'user', content: `历史消息 ${i}`, createdAt: Date.now() });
  }
  const before = session.messages.length;
  const compactResult = await compactSession(ctx);
  check('上下文压缩', session.messages.length < before && session.messages[0].content.includes('context-summary'), compactResult);
}
