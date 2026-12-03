import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { cleanup, killLive, makeSandbox, readSessions, runCli } from '../test-support/e2e/helpers.js';

const withSandbox = (t) => {
  const box = makeSandbox();
  t.after(() => {
    killLive();
    cleanup(box.root);
  });
  return box;
};

test('help / version：写 stdout，退出码 0', { timeout: 20_000 }, async (t) => {
  const box = withSandbox(t);
  const help = await runCli(['--help'], box);
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /用法/);
  assert.match(help.stdout, /--list-sessions/);
  assert.match(help.stdout, /FORGE_HOME/);
  assert.equal(help.stderr, '');

  const version = await runCli(['--version'], box);
  assert.equal(version.code, 0, version.stderr);
  assert.match(version.stdout.trim(), /^forge \d+\.\d+\.\d+$/);
});

test('坏参数：缺值 / 非法枚举 / 未知参数 / 不存在的 --cwd 都以 1 退出并给可读提示', { timeout: 30_000 }, async (t) => {
  const box = withSandbox(t);
  const cases = [
    { args: ['--bogus'], expect: /未知参数: --bogus[\s\S]*--help/ },
    { args: ['--model'], expect: /缺少值/ },
    { args: ['--approval', 'sometimes'], expect: /无效的 --approval/ },
    { args: ['--cwd', path.join(box.root, 'missing')], expect: /无法进入工作目录/ },
  ];
  for (const { args, expect } of cases) {
    const result = await runCli(args, box);
    assert.equal(result.code, 1, `${args.join(' ')} 应以 1 退出：${result.stdout}`);
    assert.match(result.stderr, expect, args.join(' '));
    assert.equal(result.stdout, '', `${args.join(' ')} 不该往 stdout 写内容`);
  }
});

test('init-config 只写默认配置（无密钥），list-sessions 空目录给出明确提示', { timeout: 20_000 }, async (t) => {
  const box = withSandbox(t);
  const init = await runCli(['--init-config'], box);
  assert.equal(init.code, 0, init.stderr);
  const configFile = path.join(box.home, 'config.json');
  assert.ok(fs.existsSync(configFile), '配置应写在 FORGE_HOME 下的临时目录');
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  assert.equal(config.provider, 'openai');
  assert.ok(!('apiKey' in config) && !('api_key' in config), '配置文件不得包含密钥字段');
  assert.ok(init.stdout.includes(configFile));

  const list = await runCli(['--list-sessions'], box);
  assert.equal(list.code, 0, list.stderr);
  assert.equal(list.stdout.trim(), '暂无会话');
});

test('mock 非交互 + --yes：写文件、账号隔离、退出码与文件状态一致', { timeout: 30_000 }, async (t) => {
  const box = withSandbox(t);
  const result = await runCli(['--provider', 'mock', '--cwd', box.work, '--yes', '-p', '帮我创建文件'], box);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.timedOut, false);
  assert.match(result.stdout, /已完成检查/);
  assert.match(result.stderr, /\[tool\] write_file forge-selftest\.txt/);
  assert.ok(!result.stderr.includes('[denied]'));
  assert.equal(
    fs.readFileSync(path.join(box.work, 'forge-selftest.txt'), 'utf8'),
    'hello from forge\n',
  );
  const sessions = readSessions(box.home);
  assert.equal(sessions.length, 1);
  assert.ok(sessions[0].messages.some((m) => m.role === 'tool' && m.status === 'done'));
});

test('mock 非交互未加 --yes：工具被拒仍 exit 0，stderr 说明原因、目标文件不存在', { timeout: 30_000 }, async (t) => {
  const box = withSandbox(t);
  const result = await runCli(['--provider', 'mock', '--cwd', box.work, '-p', '帮我创建文件'], box);
  assert.equal(result.code, 0, '拒绝工具调用不应该变成进程失败');
  assert.match(result.stderr, /\[denied\] 非交互模式拒绝 write_file/);
  assert.equal(fs.existsSync(path.join(box.work, 'forge-selftest.txt')), false);
  assert.match(result.stdout, /已完成检查/);
  const tool = readSessions(box.home)[0].messages.find((m) => m.role === 'tool');
  assert.equal(tool.status, 'denied');
  assert.match(tool.content, /用户拒绝了此工具调用/);
});

test('stdin 管道：问题从管道读入，run 子命令写入成功', { timeout: 30_000 }, async (t) => {
  const box = withSandbox(t);
  const result = await runCli(['--provider', 'mock', '--cwd', box.work, '--yes', 'run'], {
    ...box,
    input: '帮我创建文件\n',
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(fs.readFileSync(path.join(box.work, 'forge-selftest.txt'), 'utf8'), 'hello from forge\n');
  assert.match(result.stdout, /已完成检查/);
});

test('非交互且没有问题文本：exit 1 而不是静默挂住', { timeout: 20_000 }, async (t) => {
  const box = withSandbox(t);
  const result = await runCli(['--provider', 'mock', '--cwd', box.work], { ...box, input: '' });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /非交互模式需要问题文本/);
  assert.equal(result.stdout, '');
});

test('会话恢复：-s 指定会话、-c 续接最近会话，都不新建会话', { timeout: 60_000 }, async (t) => {
  const box = withSandbox(t);

  const first = await runCli(['--provider', 'mock', '--cwd', box.work, '--yes', 'run', '帮我创建文件'], box);
  assert.equal(first.code, 0, first.stderr);

  const listed = await runCli(['--cwd', box.work, '--list-sessions'], box);
  assert.equal(listed.code, 0, listed.stderr);
  const lines = listed.stdout.trim().split('\n').filter(Boolean);
  assert.equal(lines.length, 1, listed.stdout);
  const [id, , title] = lines[0].split('\t');
  assert.match(id, /^[a-z0-9]+-[0-9a-f]+$/);
  assert.equal(title, '帮我创建文件');

  const before = readSessions(box.home).find((s) => s.id === id);
  assert.ok(before.messages.length > 0);

  const resumed = await runCli(['--provider', 'mock', '--cwd', box.work, '--yes', '-s', id, '-p', '继续'], box);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(readSessions(box.home).length, 1, '-s 不应新建会话');
  const afterResume = readSessions(box.home).find((s) => s.id === id);
  assert.ok(afterResume.messages.length > before.messages.length);
  assert.ok(afterResume.messages.some((m) => m.content === '帮我创建文件'), '恢复后应保留历史消息');

  const continued = await runCli(['--provider', 'mock', '--cwd', box.work, '--yes', '-c', '-p', '继续'], box);
  assert.equal(continued.code, 0, continued.stderr);
  assert.equal(readSessions(box.home).length, 1, '-c 不应新建会话');
  const afterContinue = readSessions(box.home).find((s) => s.id === id);
  assert.ok(afterContinue.messages.length > afterResume.messages.length);
  // macOS 的 TMPDIR 可能是符号链接，比较 realpath 才不会误报
  assert.equal(fs.realpathSync(afterContinue.cwd), fs.realpathSync(box.work));
});
