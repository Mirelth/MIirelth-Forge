import assert from 'node:assert/strict';
import test from 'node:test';

// 在测试进程内跑自检：coverage 才能覆盖自检实际加载的模块
import { selftest } from '../dist/cli/selftest.js';

test('离线自检全部通过（exitCode 与汇总一致）', async () => {
  const lines = [];
  const originalLog = console.log;
  const previousExitCode = process.exitCode;
  console.log = (...args) => { lines.push(args.join(' ')); };
  try {
    await selftest();
  } finally {
    console.log = originalLog;
  }
  const exitCode = process.exitCode;
  process.exitCode = previousExitCode;

  const output = lines.join('\n');
  const failed = lines.filter((line) => line.includes('✗'));
  const summary = output.match(/(\d+)\/(\d+) 项通过/);
  assert.ok(summary, `缺少汇总行：\n${output}`);
  assert.ok(Number(summary[2]) > 0, `自检没有执行任何检查：\n${output}`);
  assert.deepEqual(failed, [], `自检存在失败项：\n${failed.join('\n')}`);
  assert.equal(summary[1], summary[2], `通过数不等于总数：${summary[0]}`);
  // 失败时 selftest() 会置 1；断言顺序在恢复之后，失败不会被吞掉
  assert.equal(exitCode, 0, 'selftest() 必须把失败反映到 process.exitCode');
});
