/**
 * 按路径的异步互斥。子 agent 与主 agent 共用同一组锁，
 * 因此「两个 agent 同时改同一个文件」会被串行化，不会写出半截文件。
 */

const tails = new Map<string, Promise<unknown>>();

/** 通配键：bash 可能碰任何文件，用它把整条链串起来 */
export const GLOBAL_LOCK = '*';

function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = tails.get(key) ?? Promise.resolve();
  // 前一个任务失败也要继续排队，否则一次失败会让后面的写入全部卡死
  const run = previous.then(fn, fn);
  tails.set(key, run.then(() => undefined, () => undefined));
  return run;
}

/** 一次性锁住多个键；按键名排序获取，避免两个任务交叉持锁造成死锁 */
export async function withPathLocks<T>(keys: string[], fn: () => Promise<T>): Promise<T> {
  const ordered = [...new Set(keys)].sort();
  const step = (index: number): Promise<T> =>
    index >= ordered.length ? fn() : withLock(ordered[index], () => step(index + 1));
  return step(0);
}
