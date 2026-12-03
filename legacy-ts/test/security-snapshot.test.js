import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';

// 标准测试走构建产物（npm test 前会 build）
import { SnapshotStore } from '../dist/agent/snapshot.js';

const MAX_COPY_FILE = 2 * 1024 * 1024;

// 与快照内部同一套 git 配置：断言基于字节，不受用户全局 autocrlf 影响
const gitEnv = () => ({
  ...process.env,
  GIT_CONFIG_COUNT: '3',
  GIT_CONFIG_KEY_0: 'core.autocrlf', GIT_CONFIG_VALUE_0: 'false',
  GIT_CONFIG_KEY_1: 'core.safecrlf', GIT_CONFIG_VALUE_1: 'false',
  GIT_CONFIG_KEY_2: 'core.filemode', GIT_CONFIG_VALUE_2: 'false',
});

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
}

/** 全部测试用临时目录，绝不碰仓库自身的 git refs */
function makeRepo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-snap-'));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, ['init', '-q', '.']);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, repo, home: path.join(root, 'home') };
}

function commitAll(repo) {
  git(repo, ['add', '-A']);
  git(repo, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init']);
}

test('git 快照：.env 的 CRLF/混合字节按字节还原', (t) => {
  const { repo, home } = makeRepo(t);
  fs.writeFileSync(path.join(repo, '.gitignore'), '.env\n');
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'v1\n');
  const original = Buffer.concat([
    Buffer.from('A=1\r\nB=line\r\n'),
    Buffer.from([0x00, 0xff, 0x01, 0x0d, 0x0a, 0x80]),
  ]);
  fs.writeFileSync(path.join(repo, '.env'), original);
  commitAll(repo);

  const store = new SnapshotStore(repo, home, 's-bytes');
  assert.ok(store.create('snap'), '应建出 git 快照');
  fs.writeFileSync(path.join(repo, '.env'), Buffer.from('clobbered\r\n'));

  const msg = store.restore();
  assert.deepEqual(fs.readFileSync(path.join(repo, '.env')), original, msg);
  assert.match(msg, /已回到快照/);
  assert.match(msg, /ignored/);
});

test('git 快照：ignored 修改还原、快照后新增 ignored 删除', (t) => {
  const { repo, home } = makeRepo(t);
  fs.writeFileSync(path.join(repo, '.gitignore'), '.env\nextra.env\n');
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'v1\n');
  fs.writeFileSync(path.join(repo, '.env'), 'SECRET=old\n');
  commitAll(repo);

  const store = new SnapshotStore(repo, home, 's-ignored');
  assert.ok(store.create('snap'));
  fs.writeFileSync(path.join(repo, '.env'), 'SECRET=new\n');
  fs.writeFileSync(path.join(repo, 'extra.env'), 'NEW=1\n');

  const msg = store.restore();
  assert.equal(fs.readFileSync(path.join(repo, '.env'), 'utf8'), 'SECRET=old\n', msg);
  assert.equal(fs.existsSync(path.join(repo, 'extra.env')), false, msg);
  assert.match(msg, /ignored 恢复 1 个/);
  assert.match(msg, /删除 1 个快照后新增/);
  // tracked 恢复顺序未变：索引与工作区一致
  assert.equal(git(repo, ['status', '--porcelain']).trim(), '');
});

test('git 快照：超限未拷贝的 ignored 文件不被删除也不被覆盖', (t) => {
  const { repo, home } = makeRepo(t);
  fs.writeFileSync(path.join(repo, '.gitignore'), '*.env\n');
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'v1\n');
  fs.writeFileSync(path.join(repo, 'big.env'), Buffer.alloc(MAX_COPY_FILE + 1024, 7));
  commitAll(repo);

  const store = new SnapshotStore(repo, home, 's-big');
  assert.ok(store.create('snap'));
  const modified = Buffer.alloc(MAX_COPY_FILE + 512, 9);
  fs.writeFileSync(path.join(repo, 'big.env'), modified);
  fs.writeFileSync(path.join(repo, 'extra.env'), 'NEW=1\n');

  const msg = store.restore();
  assert.equal(fs.existsSync(path.join(repo, 'big.env')), true, msg);
  assert.deepEqual(fs.readFileSync(path.join(repo, 'big.env')), modified, msg);
  assert.equal(fs.existsSync(path.join(repo, 'extra.env')), false, msg);
  assert.match(msg, /未备份/);
});

test('git 快照：清单 complete:false 时零删除', (t) => {
  const { repo, home } = makeRepo(t);
  fs.writeFileSync(path.join(repo, '.gitignore'), '.env\nextra.env\n');
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'v1\n');
  fs.writeFileSync(path.join(repo, '.env'), 'SECRET=old\n');
  commitAll(repo);

  const store = new SnapshotStore(repo, home, 's-incomplete');
  const snap = store.create('snap');
  assert.ok(snap);
  const manifestFile = path.join(home, 'checkpoints', 's-incomplete', String(snap.id), '.forge-manifest.json');
  const parsed = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  parsed.complete = false;
  fs.writeFileSync(manifestFile, JSON.stringify(parsed));

  fs.writeFileSync(path.join(repo, '.env'), 'SECRET=new\n');
  fs.writeFileSync(path.join(repo, 'extra.env'), 'NEW=1\n');

  const msg = store.restore();
  assert.equal(fs.existsSync(path.join(repo, 'extra.env')), true, msg);
  assert.match(msg, /清单不完整/);
  assert.match(msg, /未删除任何 ignored 文件/);
});

test('git 快照：旧快照无 ignored 清单时 tracked 正常恢复且不碰 ignored', (t) => {
  const { repo, home } = makeRepo(t);
  fs.writeFileSync(path.join(repo, '.gitignore'), '.env\n');
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'v1\n');
  fs.writeFileSync(path.join(repo, '.env'), 'SECRET=old\n');
  commitAll(repo);

  const store = new SnapshotStore(repo, home, 's-old');
  const snap = store.create('snap');
  assert.ok(snap);
  // 模拟旧快照：没有 ignored 旁路目录
  fs.rmSync(path.join(home, 'checkpoints', 's-old', String(snap.id)), { recursive: true, force: true });

  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'BROKEN\n');
  fs.writeFileSync(path.join(repo, 'untracked.txt'), 'new\n');
  fs.writeFileSync(path.join(repo, '.env'), 'SECRET=new\n');

  const msg = store.restore();
  assert.equal(fs.readFileSync(path.join(repo, 'tracked.txt'), 'utf8'), 'v1\n', msg);
  assert.equal(fs.existsSync(path.join(repo, 'untracked.txt')), false, msg);
  assert.equal(fs.readFileSync(path.join(repo, '.env'), 'utf8'), 'SECRET=new\n', msg);
  assert.match(msg, /旧快照没有 ignored 旁路/);
});

test('git 快照：node_modules/dist/build/.forge 内文件永不删除', (t) => {
  const { repo, home } = makeRepo(t);
  fs.writeFileSync(path.join(repo, '.gitignore'), '.env\nnode_modules/\ndist/\nbuild/\n.forge/\n');
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'v1\n');
  commitAll(repo);

  const store = new SnapshotStore(repo, home, 's-deps');
  assert.ok(store.create('snap'));
  for (const dir of ['node_modules/pkg', 'dist', 'build', '.forge']) {
    fs.mkdirSync(path.join(repo, dir), { recursive: true });
    fs.writeFileSync(path.join(repo, dir, 'later.js'), 'new\n');
  }
  fs.writeFileSync(path.join(repo, '.env'), 'NEW=1\n');

  const msg = store.restore();
  for (const dir of ['node_modules/pkg', 'dist', 'build', '.forge']) {
    assert.equal(fs.existsSync(path.join(repo, dir, 'later.js')), true, `${dir} 不应被删：${msg}`);
  }
  assert.equal(fs.existsSync(path.join(repo, '.env')), false, msg);
});

test('非 git 快照：.env 也按字节恢复', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-snap-plain-'));
  const plain = path.join(root, 'plain');
  fs.mkdirSync(plain);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const original = Buffer.concat([Buffer.from('K=1\r\n'), Buffer.from([0x00, 0xfe, 0x0d, 0x0a])]);
  fs.writeFileSync(path.join(plain, '.env'), original);
  fs.writeFileSync(path.join(plain, 'x.txt'), 'x\n');

  const store = new SnapshotStore(plain, path.join(root, 'home'), 's-plain');
  assert.ok(store.create('snap'));
  fs.writeFileSync(path.join(plain, '.env'), Buffer.from('clobbered\n'));
  fs.writeFileSync(path.join(plain, 'added.env'), 'new\n');

  const msg = store.restore();
  assert.deepEqual(fs.readFileSync(path.join(plain, '.env')), original, msg);
  assert.equal(fs.existsSync(path.join(plain, 'added.env')), false, msg);
});

function tryLink(target, link, type) {
  try {
    fs.symlinkSync(target, link, type);
    return true;
  } catch {
    return false;
  }
}

function tryDirLink(target, link) {
  return tryLink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
}

test('ignored 符号链接/Junction：不读外部内容、记 skipped、恢复不写外部', (t) => {
  const { root, repo, home } = makeRepo(t);
  const externalDir = path.join(root, 'external');
  fs.mkdirSync(externalDir);
  const secret = path.join(externalDir, 'secret.txt');
  fs.writeFileSync(secret, 'SECRET-ORIGINAL');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'linked.env\nlink/\n');
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'v1\n');
  commitAll(repo);

  // POSIX 优先测文件符号链接；Windows 无权限时退到目录 junction
  let linkRel;
  if (tryLink(secret, path.join(repo, 'linked.env'), 'file')) {
    linkRel = 'linked.env';
  } else if (tryLink(externalDir, path.join(repo, 'link'), 'junction')) {
    linkRel = 'link';
  } else {
    t.skip('当前环境无法创建文件符号链接或目录 junction（权限不足）');
    return;
  }

  const store = new SnapshotStore(repo, home, 's-link');
  const snap = store.create('snap');
  assert.ok(snap);
  const sidecar = path.join(home, 'checkpoints', 's-link', String(snap.id));
  const manifest = JSON.parse(fs.readFileSync(path.join(sidecar, '.forge-manifest.json'), 'utf8'));
  assert.equal(manifest.complete, true);
  assert.ok(manifest.files.includes(linkRel), `清单应记录 ${linkRel}`);
  assert.ok(manifest.skipped.includes(linkRel), `链接应记 skipped：${JSON.stringify(manifest)}`);
  assert.equal(fs.existsSync(path.join(sidecar, linkRel)), false, '旁路不应包含链接本体');
  assert.equal(fs.existsSync(path.join(sidecar, 'secret.txt')), false, '旁路不应含外部内容');

  fs.writeFileSync(secret, 'SECRET-AFTER');
  const msg = store.restore();
  assert.equal(fs.readFileSync(secret, 'utf8'), 'SECRET-AFTER', msg);
  assert.equal(fs.lstatSync(path.join(repo, linkRel)).isSymbolicLink(), true, msg);
});

test('恢复时目标变成符号链接：拒绝回写，不写外部文件', (t) => {
  const { root, repo, home } = makeRepo(t);
  const outside = path.join(root, 'outside-secret.txt');
  fs.writeFileSync(outside, 'OUTSIDE-ORIGINAL');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'config.env\n');
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'v1\n');
  fs.writeFileSync(path.join(repo, 'config.env'), 'CONFIG=old\n');
  commitAll(repo);

  const store = new SnapshotStore(repo, home, 's-ret-link');
  assert.ok(store.create('snap'));
  fs.rmSync(path.join(repo, 'config.env'));
  if (!tryLink(outside, path.join(repo, 'config.env'), 'file')) {
    t.skip('当前环境无法创建文件符号链接（Windows 需开发者模式/管理员）');
    return;
  }

  const msg = store.restore();
  assert.equal(fs.readFileSync(outside, 'utf8'), 'OUTSIDE-ORIGINAL', msg);
  assert.equal(fs.lstatSync(path.join(repo, 'config.env')).isSymbolicLink(), true, msg);
  assert.match(msg, /回写失败/);
});

test('ignored 子目录被换成目录链接：restore 拒绝写外部，普通嵌套目录仍恢复', (t) => {
  const { root, repo, home } = makeRepo(t);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'secrets/\n*.env\n');
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'v1\n');
  fs.mkdirSync(path.join(repo, 'secrets'));
  fs.writeFileSync(path.join(repo, 'secrets', 'app.env'), 'SNAPSHOT-SECRET\n');
  fs.mkdirSync(path.join(repo, 'nested'));
  fs.writeFileSync(path.join(repo, 'nested', 'keep.env'), 'KEEP-OLD\n');
  commitAll(repo);

  const store = new SnapshotStore(repo, home, 's-ancestor');
  const snap = store.create('snap');
  assert.ok(snap);
  const sidecar = path.join(home, 'checkpoints', 's-ancestor', String(snap.id));
  // 快照确实包含 ignored 子目录里的文件
  assert.equal(fs.readFileSync(path.join(sidecar, 'secrets', 'app.env'), 'utf8'), 'SNAPSHOT-SECRET\n');
  assert.equal(fs.readFileSync(path.join(sidecar, 'nested', 'keep.env'), 'utf8'), 'KEEP-OLD\n');

  const external = path.join(root, 'external-secrets');
  fs.mkdirSync(external);
  fs.writeFileSync(path.join(external, 'app.env'), 'OUTSIDE-ORIGINAL\n');
  fs.rmSync(path.join(repo, 'secrets'), { recursive: true, force: true });
  if (!tryDirLink(external, path.join(repo, 'secrets'))) {
    t.skip('当前环境无法创建目录符号链接或 junction（权限不足）');
    return;
  }
  // 普通嵌套目录被改坏，恢复应还原；外部目录必须原样
  fs.writeFileSync(path.join(repo, 'nested', 'keep.env'), 'KEEP-BROKEN\n');

  const msg = store.restore();
  assert.equal(fs.readFileSync(path.join(external, 'app.env'), 'utf8'), 'OUTSIDE-ORIGINAL\n', msg);
  assert.equal(fs.lstatSync(path.join(repo, 'secrets')).isSymbolicLink(), true, msg);
  assert.equal(fs.readFileSync(path.join(repo, 'nested', 'keep.env'), 'utf8'), 'KEEP-OLD\n', msg);
  assert.match(msg, /回写失败/);
});

test('git 快照：快照后写 info/exclude 不会让 ignored 相删掉 tree 内文件', (t) => {
  const { repo, home } = makeRepo(t);
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'v1\n');
  commitAll(repo);
  // 快照时 untracked 且未 ignore -> 被 add -A 收进 tree
  fs.writeFileSync(path.join(repo, 'data.bin'), 'IMPORTANT\n');

  const store = new SnapshotStore(repo, home, 's-exclude-a');
  const snap = store.create('snap');
  assert.ok(snap);
  const tree = git(repo, ['ls-tree', '-r', '--name-only', `refs/forge/checkpoints/${snap.id}^{tree}`]);
  assert.ok(tree.includes('data.bin'), tree);

  // 快照后改 ignore 规则（.git/info/exclude 不在快照覆盖内）
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), 'data.bin\n');
  const msg = store.restore();
  assert.equal(fs.existsSync(path.join(repo, 'data.bin')), true, msg);
  assert.equal(fs.readFileSync(path.join(repo, 'data.bin'), 'utf8'), 'IMPORTANT\n', msg);
});

test('git 快照：快照后移除 info/exclude 不会让 tracked 相删掉 manifest 内超限文件', (t) => {
  const { repo, home } = makeRepo(t);
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'v1\n');
  commitAll(repo);
  // 快照时 ignored 且超限 -> 只进清单 skipped，不拷贝
  fs.writeFileSync(path.join(repo, '.git', 'info', 'exclude'), 'big.env\n');
  fs.writeFileSync(path.join(repo, 'big.env'), Buffer.alloc(MAX_COPY_FILE + 1024, 7));

  const store = new SnapshotStore(repo, home, 's-exclude-b');
  const snap = store.create('snap');
  assert.ok(snap);
  const manifest = JSON.parse(fs.readFileSync(path.join(home, 'checkpoints', 's-exclude-b', String(snap.id), '.forge-manifest.json'), 'utf8'));
  assert.ok(manifest.files.includes('big.env'), JSON.stringify(manifest));
  assert.ok(manifest.skipped.includes('big.env'), JSON.stringify(manifest));

  // 快照后移除 ignore 规则：big.env 变成「未跟踪未忽略」，不能当新增删掉
  fs.writeFileSync(path.join(repo, '.git', 'info', 'exclude'), '');
  const msg = store.restore();
  assert.equal(fs.existsSync(path.join(repo, 'big.env')), true, msg);
  assert.equal(fs.statSync(path.join(repo, 'big.env')).size, MAX_COPY_FILE + 1024, msg);
  assert.match(msg, /未备份/);
});
