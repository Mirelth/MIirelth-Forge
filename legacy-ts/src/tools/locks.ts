/**
 * 按路径的异步互斥。子 agent 与主 agent 共用同一组锁，
 * 因此「两个 agent 同时改同一个文件」会被串行化，不会写出半截文件。
 *
 * GLOBAL_LOCK 是排他屏障：bash / apply_patch / MCP 工具可能碰任何文件，
 * 它们与所有路径任务互斥；不同路径的任务之间仍并行。
 *
 * 无死锁的关键：所有等待都指向「登记时刻之前」的快照——
 * 路径任务等登记前的全局链，全局任务等登记前的全部路径链。
 * 登记是同步的，等待关系永远指向更早的登记，不可能成环。
 */

const tails = new Map<string, Promise<unknown>>();
let globalTail: Promise<unknown> = Promise.resolve();

/** 通配键：bash 可能碰任何文件，用它把整条链串起来 */
export const GLOBAL_LOCK = '*';

const settled = (p: Promise<unknown>): Promise<void> => p.then(() => undefined, () => undefined);

/** 排队到某条链尾部；前一个任务失败也继续排队，一次失败不会卡死后续 */
function enqueue(previous: Promise<unknown>, fn: () => Promise<unknown>): { run: Promise<unknown>; tail: Promise<void> } {
  const run = previous.then(fn, fn);
  return { run, tail: settled(run) };
}

/**
 * 一次性锁住多个键；按键名排序获取，避免两个任务交叉持锁造成死锁。
 * 含 GLOBAL_LOCK 时排他执行：等所有已登记的路径任务与全局任务结束。
 */
export async function withPathLocks<T>(keys: string[], fn: () => Promise<T>): Promise<T> {
  const unique = [...new Set(keys)];
  if (unique.includes(GLOBAL_LOCK)) {
    const waiters = [globalTail, ...tails.values()].map(settled);
    const { run, tail } = enqueue(Promise.all(waiters), fn);
    globalTail = tail;
    return run as Promise<T>;
  }
  const ordered = unique.sort();
  if (ordered.length === 0) return fn();

  // 同步登记：本任务的完成并入每条路径链（让后来的同路径任务与全局任务等到它），
  // 但不并入全局链——不同路径的任务不应经全局链互相串行
  let release!: () => void;
  const done = new Promise<void>((resolve) => { release = resolve; });
  const prevGlobal = globalTail;
  const prevTails = ordered.map((key) => tails.get(key) ?? Promise.resolve());
  for (let i = 0; i < ordered.length; i++) {
    const key = ordered[i];
    const merged = Promise.all([prevTails[i], done]).then(() => undefined);
    tails.set(key, merged);
    // 链尾仍是本任务时清掉条目：长会话里锁表不会只增不删
    void merged.then(() => {
      if (tails.get(key) === merged) tails.delete(key);
    });
  }

  // 先等登记前的全局链（与更早的 bash 等互斥），再按序拿路径锁。
  // 用登记前的链尾快照排队：登记后的链尾含本任务的 done，直接等它会自锁
  const step = (index: number): Promise<T> => {
    if (index >= ordered.length) return fn();
    const { run } = enqueue(prevTails[index], () => step(index + 1));
    return run as Promise<T>;
  };
  try {
    await settled(prevGlobal);
    return await step(0);
  } finally {
    release();
  }
}
