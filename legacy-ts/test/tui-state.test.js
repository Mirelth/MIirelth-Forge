import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { InputEditor } from '../dist/tui/input.js';
import { ConfirmQueue } from '../dist/tui/confirm.js';
import { buildMessageView, footerLine, headerLine, renderMenuLines } from '../dist/tui/view.js';
import { runSlashCommand } from '../dist/tui/slash.js';
import { allCommands } from '../dist/tui/commands.js';
import { ApprovalPolicy } from '../dist/agent/approval.js';
import { SnapshotStore } from '../dist/agent/snapshot.js';
import { loadConfig } from '../dist/config/config.js';
import { createSession, makeMessage } from '../dist/session/session.js';

function withTemp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-tui-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return root;
}

test('InputEditor：光标移动、删词、历史与跨分块括号粘贴', () => {
  const ed = new InputEditor();
  ed.insert('hello world');
  assert.equal(ed.text(), 'hello world');
  assert.equal(ed.cursorPos, 11);

  ed.deleteWordBack();
  assert.equal(ed.text(), 'hello ');
  ed.moveHome();
  ed.insert('say ');
  assert.equal(ed.text(), 'say hello ');
  ed.moveEnd();
  ed.moveLeft();
  ed.killToEnd();
  assert.equal(ed.text(), 'say hello');

  assert.equal(ed.commit(), 'say hello');
  assert.equal(ed.text(), '');
  ed.insert('second');
  assert.equal(ed.commit(), 'second');

  assert.equal(ed.historyPrev(), true);
  assert.equal(ed.text(), 'second');
  assert.equal(ed.historyPrev(), true);
  assert.equal(ed.text(), 'say hello');
  assert.equal(ed.historyNext(), true);
  assert.equal(ed.text(), 'second');
  assert.equal(ed.historyNext(), true);
  assert.equal(ed.text(), '');

  // 括号粘贴结束标记 \x1b[201~ 被劈成两块，且后面紧跟普通字符 '!'
  const p1 = ed.consumePaste('\x1b[200~line1\r\nline2\x1b[20');
  assert.equal(p1.active, true);
  assert.equal(p1.rest, '');
  const p2 = ed.consumePaste('1~!');
  assert.equal(p2.active, true);
  assert.equal(p2.rest, '!');
  assert.equal(ed.text(), 'line1\nline2');
  const lines = ed.renderLines(60);
  assert.ok(lines.some((l) => l.text.includes('line1')));
});

test('ConfirmQueue：并发授权排队、FIFO 放行与一键拒绝全部', async () => {
  const q = new ConfirmQueue();
  const r1 = q.ask({ name: 'bash', detail: 'npm test', preview: '$ npm test', rule: 'bash:npm test*' });
  const r2 = q.ask({ name: 'write_file', detail: 'a.ts', preview: '+ a', rule: 'write:a.ts' }, '子 agent #1');
  assert.equal(r1.becameActive, true);
  assert.equal(r2.becameActive, false);
  assert.equal(q.queuedCount, 1);

  const view = q.renderLines(80).map((l) => l.text).join('\n');
  assert.match(view, /还有 1 个请求排队/);
  assert.match(view, /npm test/);

  assert.equal(q.resolve('yes'), true);
  assert.equal(await r1.promise, 'yes');
  assert.equal(q.current?.request.detail, 'a.ts');
  assert.equal(q.queuedCount, 0);

  const r3 = q.ask({ name: 'bash', detail: 'rm -rf x', preview: '$ rm -rf x', rule: '' });
  assert.equal(q.rejectAll(), 2);
  assert.equal(await r2.promise, 'no');
  assert.equal(await r3.promise, 'no');
  assert.equal(q.current, null);
});

test('view：渲染消息、思考指示、子 agent 折叠/展开与命令菜单', () => {
  const cfg = loadConfig({ provider: 'mock', dataDir: os.tmpdir(), cwd: os.tmpdir() });
  const session = createSession(cfg.cwd);
  session.messages.push(
    makeMessage('user', '你好'),
    makeMessage('assistant', '最终回答', { reasoning: '先思考十个字左右', status: 'done' }),
    makeMessage('tool', 'ok', { toolName: 'read_file', detail: 'a.ts', status: 'done' }),
  );
  session.usage = { input: 1200, output: 300 };

  const subs = [{
    id: 'sub-1',
    index: 1,
    task: '检查文件',
    status: 'done',
    toolCount: 2,
    startedAt: 1000,
    finishedAt: 2500,
    log: ['grep subagent-marker'],
    result: '完成',
  }];

  const collapsed = buildMessageView(cfg, session, subs, null, 80).map((l) => l.text).join('\n');
  assert.match(collapsed, /💭 已思考（8 字）/);
  assert.match(collapsed, /\[Tab 展开\]/);
  assert.doesNotMatch(collapsed, /grep subagent-marker/);

  const expanded = buildMessageView(cfg, session, subs, 'sub-1', 80).map((l) => l.text).join('\n');
  assert.match(expanded, /\[Tab 收起\]/);
  assert.match(expanded, /grep subagent-marker/);

  const cmds = allCommands(cfg).slice(0, 3);
  const menu = renderMenuLines(cmds, 1, 80);
  assert.equal(menu.length, 4);
  assert.match(menu[2].text, /› \//);
  assert.match(headerLine(cfg, session, 80), /Forge/);
  assert.match(footerLine('就绪', false, session.usage, 80), /1,200|1\.2k|1200/);
});

test('runSlashCommand：/allow /deny /cost /model /export 与自定义命令', async (t) => {
  const root = withTemp(t);
  const cwd = path.join(root, 'work');
  const dataDir = path.join(root, 'home');
  fs.mkdirSync(path.join(cwd, '.forge', 'commands'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.forge', 'commands', 'greet.md'), '> 打招呼\n请对 $ARGUMENTS 说你好');

  const cfg = loadConfig({ provider: 'mock', cwd, dataDir });
  let session = createSession(cwd);
  session.usage = { input: 10, output: 5 };
  session.messages.push(makeMessage('user', 'hello'));
  let commands = allCommands(cfg);
  let snapshots = new SnapshotStore(cwd, dataDir, session.id);
  const approval = new ApprovalPolicy('writes');
  const infos = [];
  const prompts = [];

  const host = {
    cfg,
    getSession: () => session,
    setSession: (s) => { session = s; },
    getCommands: () => commands,
    setCommands: (c) => { commands = c; },
    approval,
    getSnapshots: () => snapshots,
    resetSnapshots: (id) => { snapshots = new SnapshotStore(cwd, dataDir, id); },
    getMcpStatus: () => [],
    reloadMcp: async () => {},
    setHooksTrustAsked: () => {},
    flushSession: () => {},
    markViewDirty: () => {},
    pushInfo: (txt) => infos.push(txt),
    askConfirm: async () => 'yes',
    runPrompt: async (p) => { prompts.push(p); },
    onAgentEvent: () => {},
    quit: () => {},
  };

  await runSlashCommand('/allow bash:git status*', host);
  assert.equal(approval.list().length, 1);
  await runSlashCommand('/deny bash:git status*', host);
  assert.equal(approval.list().length, 0);

  await runSlashCommand('/cost', host);
  assert.match(infos.at(-1), /输入 10，输出 5/);

  await runSlashCommand('/model custom-m', host);
  assert.equal(cfg.model, 'custom-m');

  await runSlashCommand('/export out.md', host);
  assert.ok(fs.existsSync(path.join(cwd, 'out.md')));

  await runSlashCommand('/greet 世界', host);
  assert.deepEqual(prompts, ['请对 世界 说你好']);
});
