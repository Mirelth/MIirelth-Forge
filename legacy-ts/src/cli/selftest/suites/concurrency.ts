// 自检 suite：并行合批与写锁

import path from 'node:path';
import { batchToolCalls } from '../../../agent/loop.ts';
import { lockKeysFor } from '../../../tools/index.ts';
import { GLOBAL_LOCK, withPathLocks } from '../../../tools/locks.ts';
import type { Harness } from '../harness.ts';

export async function concurrencyChecks(h: Harness): Promise<void> {
  const { tmp, cfg, check } = h;
  // ---- 并行与写锁 ----
  const mk = (name: string): { id: string; name: string; args: Record<string, unknown> } => ({ id: name, name, args: {} });
  const batched = batchToolCalls([mk('read_file'), mk('grep'), mk('write_file'), mk('read_file'), mk('glob')]);
  check('并行：连续只读合批、写类为屏障',
    batched.length === 3 && batched[0].length === 2 && batched[1].length === 1 && batched[2].length === 2,
    batched.map((b) => b.map((c) => c.name).join('+')).join(' | '));

  check('写锁：只读工具不占锁、bash 占全局锁',
    lockKeysFor('read_file', { path: 'a.txt' }, cfg).length === 0
    && lockKeysFor('bash', { command: 'ls' }, cfg)[0] === GLOBAL_LOCK
    && lockKeysFor('write_file', { path: 'a.txt' }, cfg)[0].endsWith('a.txt'),
    JSON.stringify(lockKeysFor('write_file', { path: 'a.txt' }, cfg)));

  let sameConcurrent = 0;
  let sameMax = 0;
  const sameKey = path.join(tmp, 'locked.txt');
  await Promise.all([1, 2, 3].map(() => withPathLocks([sameKey], async () => {
    sameConcurrent++;
    sameMax = Math.max(sameMax, sameConcurrent);
    await new Promise((resolve) => setTimeout(resolve, 15));
    sameConcurrent--;
  })));
  check('写锁：同一路径串行执行', sameMax === 1, `峰值并发 ${sameMax}`);

  let otherConcurrent = 0;
  let otherMax = 0;
  await Promise.all([1, 2].map((i) => withPathLocks([path.join(tmp, `free-${i}.txt`)], async () => {
    otherConcurrent++;
    otherMax = Math.max(otherMax, otherConcurrent);
    await new Promise((resolve) => setTimeout(resolve, 15));
    otherConcurrent--;
  })));
  check('写锁：不同路径互不阻塞', otherMax === 2, `峰值并发 ${otherMax}`);

  let lockErrors = 0;
  await withPathLocks([sameKey], async () => { throw new Error('boom'); }).catch(() => { lockErrors++; });
  const afterFailure = await withPathLocks([sameKey], async () => 'ok');
  check('写锁：前一个任务失败不会卡死后续', lockErrors === 1 && afterFailure === 'ok');
}

export async function lockFixChecks(h: Harness): Promise<void> {
  const { tmp, check } = h;
  // ---- 并发修复回归：全局锁互斥 / spawn_agent 屏障 ----
  {
    const barrierBatch = batchToolCalls([
      { id: '1', name: 'read_file', args: {} },
      { id: '2', name: 'spawn_agent', args: {} },
      { id: '3', name: 'grep', args: {} },
    ]);
    check('并行：spawn_agent 是写屏障不与只读合批',
      barrierBatch.length === 3 && barrierBatch[1][0].name === 'spawn_agent',
      barrierBatch.map((b) => b.map((c) => c.name).join('+')).join(' | '));

    const events: string[] = [];
    let globalActive = 0;
    let pathActive = 0;
    let overlap = false;
    const globalTask = withPathLocks([GLOBAL_LOCK], async () => {
      globalActive++;
      events.push('g-start');
      await new Promise((r) => setTimeout(r, 30));
      if (pathActive > 0) overlap = true;
      events.push('g-end');
      globalActive--;
    });
    await new Promise((r) => setTimeout(r, 5));
    const pathTask = withPathLocks([path.join(tmp, 'lock-probe.txt')], async () => {
      pathActive++;
      if (globalActive > 0) overlap = true;
      events.push('p-start');
      await new Promise((r) => setTimeout(r, 10));
      events.push('p-end');
      pathActive--;
    });
    await Promise.all([globalTask, pathTask]);
    check('写锁：全局锁与路径锁互斥', !overlap && events.join(',') === 'g-start,g-end,p-start,p-end', events.join(','));

    // 反向：路径任务先跑，全局任务必须等它
    const events2: string[] = [];
    const pathFirst = withPathLocks([path.join(tmp, 'lock-probe2.txt')], async () => {
      events2.push('p-start');
      await new Promise((r) => setTimeout(r, 30));
      events2.push('p-end');
    });
    await new Promise((r) => setTimeout(r, 5));
    const globalSecond = withPathLocks([GLOBAL_LOCK], async () => {
      events2.push('g-start');
      events2.push('g-end');
    });
    await Promise.all([pathFirst, globalSecond]);
    check('写锁：全局任务等待在跑的路径任务', events2.join(',') === 'p-start,p-end,g-start,g-end', events2.join(','));
  }
}

export async function spawnBatchChecks(h: Harness): Promise<void> {
  const { check } = h;
    // 子代理同轮并行合批
    const spawnBatch = batchToolCalls([
      { id: '1', name: 'spawn_agent', args: {} },
      { id: '2', name: 'spawn_agent', args: {} },
      { id: '3', name: 'read_file', args: {} },
    ]);
    check('并行：连续 spawn_agent 合成一批',
      spawnBatch.length === 2 && spawnBatch[0].length === 2 && spawnBatch[0].every((c) => c.name === 'spawn_agent'),
      spawnBatch.map((b) => b.map((c) => c.name).join('+')).join(' | '));
    const mixedBatch = batchToolCalls([
      { id: '1', name: 'read_file', args: {} },
      { id: '2', name: 'spawn_agent', args: {} },
      { id: '3', name: 'spawn_agent', args: {} },
      { id: '4', name: 'write_file', args: {} },
      { id: '5', name: 'spawn_agent', args: {} },
    ]);
    check('并行：spawn 批与读写批互为屏障',
      mixedBatch.length === 4 && mixedBatch[1].length === 2 && mixedBatch[2][0].name === 'write_file' && mixedBatch[3][0].name === 'spawn_agent',
      mixedBatch.map((b) => b.map((c) => c.name).join('+')).join(' | '));
}
