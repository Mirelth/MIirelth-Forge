// 自检 suite：快照：git / 拷贝降级 / 保数据 / 清单

import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { SnapshotStore, shouldSnapshot } from '../../../agent/snapshot.ts';
import type { Harness } from '../harness.ts';

export async function snapshotChecks(h: Harness): Promise<void> {
  const { tmp, check, section } = h;
  check('快照：只读命令不建快照', !shouldSnapshot('bash', { command: 'ls -la' }) && !shouldSnapshot('bash', { command: 'git status' }));
  check('快照：写类工具与非只读命令建快照', shouldSnapshot('write_file', { path: 'a.txt' }) && shouldSnapshot('bash', { command: 'rm -rf build' }) && shouldSnapshot('bash', { command: 'git commit -m x' }));

  await section('git 快照', async () => {
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  fs.writeFileSync(path.join(repo, 'b.txt'), 'b\n');
  const gitIn = (args: string[]): string =>
    execFileSync('git', args, {
      cwd: repo,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      // 与快照同一套固定配置：断言基于 LF 字节，不受用户全局 autocrlf 影响
      env: {
        ...process.env,
        GIT_CONFIG_COUNT: '3',
        GIT_CONFIG_KEY_0: 'core.autocrlf', GIT_CONFIG_VALUE_0: 'false',
        GIT_CONFIG_KEY_1: 'core.safecrlf', GIT_CONFIG_VALUE_1: 'false',
        GIT_CONFIG_KEY_2: 'core.filemode', GIT_CONFIG_VALUE_2: 'false',
      },
    });
  gitIn(['init', '-q', '.']);
  gitIn(['add', '-A']);
  gitIn(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init']);

  const store = new SnapshotStore(repo, path.join(tmp, 'home-snap'), 'sess-git');
  const snap = store.create('write_file a.txt');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'BROKEN\n');
  fs.rmSync(path.join(repo, 'b.txt'));
  fs.writeFileSync(path.join(repo, 'c.txt'), 'new\n');
  const undoMsg = store.restore();
  check('快照：git 仓库恢复被改与被删的文件',
    fs.readFileSync(path.join(repo, 'a.txt'), 'utf8') === 'a\n' && fs.existsSync(path.join(repo, 'b.txt')), undoMsg);
  check('快照：清掉快照之后新增的文件', !fs.existsSync(path.join(repo, 'c.txt')), undoMsg);
  check('快照：git log 不被污染', gitIn(['log', '--oneline']).trim().split('\n').length === 1);
  check('快照：影子 ref 存在于 refs/forge', gitIn(['for-each-ref', 'refs/forge']).includes(`refs/forge/checkpoints/${snap?.id}`));
  check('快照：恢复后工作区与索引一致', gitIn(['status', '--porcelain']).trim() === '');
  check('快照：列表能读出编号与标签', store.list().some((e) => e.id === snap?.id && e.label.includes('a.txt')));
  });

  await section('非 git 快照', async () => {
  const plain = path.join(tmp, 'plain');
  fs.mkdirSync(plain, { recursive: true });
  fs.writeFileSync(path.join(plain, 'x.txt'), 'x\n');
  fs.writeFileSync(path.join(plain, 'y.txt'), 'y\n');
  const store2 = new SnapshotStore(plain, path.join(tmp, 'home-snap'), 'sess-copy');
  store2.create('write_file x.txt');
  fs.writeFileSync(path.join(plain, 'x.txt'), 'BROKEN\n');
  fs.rmSync(path.join(plain, 'y.txt'));
  fs.writeFileSync(path.join(plain, 'z.txt'), 'new\n');
  const copyMsg = store2.restore();
  check('快照：非 git 目录降级为文件拷贝',
    fs.readFileSync(path.join(plain, 'x.txt'), 'utf8') === 'x\n'
    && fs.existsSync(path.join(plain, 'y.txt'))
    && !fs.existsSync(path.join(plain, 'z.txt')), copyMsg);
  });
}

export async function snapshotCopyChecks(h: Harness): Promise<void> {
  const { tmp, check, section } = h;
  await section('非 git 恢复保数据', async () => {
    const plain2 = path.join(tmp, 'plain2');
    fs.mkdirSync(plain2, { recursive: true });
    fs.writeFileSync(path.join(plain2, 'small.txt'), 'small\n');
    fs.writeFileSync(path.join(plain2, 'big.bin'), Buffer.alloc(2 * 1024 * 1024 + 1024, 7)); // 超过拷贝上限
    const store3 = new SnapshotStore(plain2, path.join(tmp, 'home-snap'), 'sess-copy2');
    const snapA = store3.create('第一次写入');
    const snapB = store3.create('第二次写入');
    check('快照：连续两次写入各建一个快照', !!snapA && !!snapB && snapA.id !== snapB.id, `${snapA?.id}/${snapB?.id}`);
    fs.writeFileSync(path.join(plain2, 'small.txt'), 'BROKEN\n');
    fs.writeFileSync(path.join(plain2, 'added.txt'), 'new\n');
    const msg = store3.restore();
    check('快照：恢复不删除超限未拷贝的既有文件',
      fs.existsSync(path.join(plain2, 'big.bin')) && fs.statSync(path.join(plain2, 'big.bin')).size > 2 * 1024 * 1024, msg);
    check('快照：恢复仍清除快照后新增文件并还原改动',
      !fs.existsSync(path.join(plain2, 'added.txt')) && fs.readFileSync(path.join(plain2, 'small.txt'), 'utf8') === 'small\n', msg);
  });
}

export async function snapshotManifestChecks(h: Harness): Promise<void> {
  const { tmp, check, section } = h;
  await section('清单完整性', async () => {
    // 超量文件：拷贝截断但清单完整，恢复不误删超量既有文件
    const many = path.join(tmp, 'many');
    fs.mkdirSync(many, { recursive: true });
    // 直接构造「清单完整但拷贝被跳过」的等价场景：用大文件 + 正常文件混合，
    // 并手工验证 complete 标记写入
    fs.writeFileSync(path.join(many, 'a.txt'), 'a\n');
    const storeM = new SnapshotStore(many, path.join(tmp, 'home-many'), 'sess-many');
    const snapM = storeM.create('第一次');
    check('清单：complete 标记写入', !!snapM && (() => {
      const manifest = JSON.parse(fs.readFileSync(path.join(tmp, 'home-many', 'checkpoints', 'sess-many', String(snapM.id), '.forge-manifest.json'), 'utf8')) as { complete?: boolean };
      return manifest.complete === true;
    })());
    // 手工把清单改成不完整，验证恢复不删任何文件
    const manifestFile = path.join(tmp, 'home-many', 'checkpoints', 'sess-many', String(snapM?.id), '.forge-manifest.json');
    const parsed = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as Record<string, unknown>;
    parsed.complete = false;
    fs.writeFileSync(manifestFile, JSON.stringify(parsed));
    fs.writeFileSync(path.join(many, 'a.txt'), 'BROKEN\n');
    fs.writeFileSync(path.join(many, 'later.txt'), 'later\n');
    const msgM = storeM.restore();
    check('清单：不完整时恢复不删任何现有文件',
      fs.existsSync(path.join(many, 'later.txt')) && msgM.includes('不完整'), msgM);
    check('清单：不完整时仍还原已拷贝文件', fs.readFileSync(path.join(many, 'a.txt'), 'utf8') === 'a\n');
  });
}
