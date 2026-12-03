// 自检 suite：上下文预算与步数上限

import fs from 'node:fs';
import path from 'node:path';
import { createSession } from '../../../session/session.ts';
import { runTurn } from '../../../agent/loop.ts';
import { ApprovalPolicy } from '../../../agent/approval.ts';
import { checkBudget, contextBudget, estimateTokens } from '../../../agent/tokens.ts';
import { executeTool } from '../../../tools/index.ts';
import type { Harness } from '../harness.ts';

export async function contextChecks(h: Harness): Promise<void> {
  const { tmp, cfg, check } = h;
  // ---- 上下文预算 ----
  check('上下文：token 估算区分 CJK', estimateTokens('中文') === 2 && estimateTokens('abcd') === 1, `${estimateTokens('中文')}/${estimateTokens('abcd')}`);
  check('上下文：按模型名匹配预算', contextBudget('claude-sonnet-4-5') === 200_000 && contextBudget('gemini-2.5-pro') === 1_000_000 && contextBudget('unknown-model') === 128_000);
  const tight = checkBudget(85, 100);
  const over = checkBudget(96, 100);
  check('上下文：80% 触发压缩、95% 报错', tight.shouldCompact && !tight.overflow && over.overflow);

  fs.mkdirSync(path.join(tmp, 'mapdir'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'mapdir', 'mod.ts'), 'export function alpha() {}\nexport class Beta {}\n');
  const repoMap = await executeTool('repo_map', { limit: 100 }, cfg);
  check('repo_map：按目录列出顶层声明',
    repoMap.ok && repoMap.output.includes('mapdir/') && repoMap.output.includes('alpha') && repoMap.output.includes('Beta'),
    repoMap.output.split('\n').slice(0, 4).join(' / '));

  const stepSession = createSession(tmp);
  await runTurn('请写入一个 selftest 文件', {
    cfg: { ...cfg, maxSteps: 1 },
    session: stepSession,
    emit: () => {},
    confirm: async () => 'yes',
    approval: new ApprovalPolicy('never'),
  });
  check('上下文：到单轮步数上限时给出继续提示',
    stepSession.messages.some((m) => m.role === 'info' && m.content.includes('上限')),
    stepSession.messages.filter((m) => m.role === 'info').map((m) => m.content).join(' | '));
}
