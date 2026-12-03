// 自检 suite：子 agent

import { createSession } from '../../../session/session.ts';
import { ApprovalPolicy } from '../../../agent/approval.ts';
import { SubagentPool } from '../../../agent/subagent.ts';
import type { Harness } from '../harness.ts';

export async function subagentChecks(h: Harness): Promise<void> {
  const { tmp, cfg, check } = h;
  // ---- 子 agent ----
  const parentSession = createSession(tmp);
  const poolSeen: string[] = [];
  const pool = new SubagentPool({
    cfg,
    approval: new ApprovalPolicy('writes'),
    emit: (event) => {
      if (event.type === 'subagent') poolSeen.push(`${event.activity.index}:${event.activity.status}:${event.activity.toolCount}`);
    },
    confirm: async (request, label) => {
      poolSeen.push(`${label}:${request.name}`);
      return 'yes';
    },
  });
  const subResult = await pool.spawn('请写入一个子 agent 文件');
  check('子 agent：返回子会话的最终答复', subResult.ok && subResult.output.includes('演示回复'), subResult.output.slice(0, 80));
  check('子 agent：父会话不被子 agent 写入', parentSession.messages.length === 0);
  check('子 agent：授权冒泡到主会话并标明来源',
    poolSeen.some((entry) => entry.startsWith('子 agent #1:write_file')), poolSeen.join(' | '));
  check('子 agent：活动事件带工具计数', poolSeen.some((entry) => entry === '1:done:1'), poolSeen.join(' | '));

  const order: string[] = [];
  const lastStatus = new Map<number, string>();
  const serialPool = new SubagentPool({
    cfg,
    approval: new ApprovalPolicy('never'),
    emit: (event) => {
      if (event.type !== 'subagent') return;
      const { index, status } = event.activity;
      // 每次子 agent 有动静都会重发事件，这里只记录状态跃迁
      if (lastStatus.get(index) === status) return;
      lastStatus.set(index, status);
      order.push(`${status === 'running' ? 'start' : status === 'done' ? 'end' : 'error'}${index}`);
    },
    confirm: async () => 'yes',
  }, 1);
  await Promise.all([serialPool.spawn('读取文件 package.json'), serialPool.spawn('读取文件 package.json')]);
  check('子 agent：并发上限生效（limit=1 时严格串行）',
    order.join(',') === 'start1,end1,start2,end2', order.join(','));

  const depthPool = new SubagentPool({
    cfg,
    approval: new ApprovalPolicy('never'),
    emit: () => {},
    confirm: async () => 'yes',
  });
  await depthPool.spawn('用子 agent 并行看一下项目');
  check('子 agent：深度固定为 1，子 agent 不能再派子 agent', depthPool.spawned === 1);
}
