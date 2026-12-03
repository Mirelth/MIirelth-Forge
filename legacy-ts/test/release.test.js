import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(root, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const readRepo = (p) => fs.readFileSync(path.join(repoRoot, p), 'utf8');

// 去掉纯注释行，避免把文档里的“不要 npm publish”当成发布步骤
const codeLines = (yaml) =>
  yaml.split('\n').filter((line) => !line.trimStart().startsWith('#'));

const topLevelBlock = (yaml, key) => {
  const lines = yaml.split('\n');
  const start = lines.findIndex((line) => line.trimEnd() === `${key}:`);
  assert.ok(start >= 0, `缺少顶层键 ${key}:`);
  const out = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') continue;
    if (!/^\s/.test(line)) break;
    out.push(line);
  }
  return out;
};

test('package.json 与 src/main.ts 版本一致', () => {
  const pkg = JSON.parse(read('package.json'));
  const main = read('src/main.ts');
  const match = main.match(/forge (\d+\.\d+\.\d+)/);
  assert.ok(match, 'src/main.ts 中找不到 forge X.Y.Z 版本字符串');
  assert.equal(match[1], pkg.version, 'src/main.ts 版本与 package.json 不一致');
});

test('package-lock.json 根版本与 package.json 一致', () => {
  const pkg = JSON.parse(read('package.json'));
  const lock = JSON.parse(read('package-lock.json'));
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[''].version, pkg.version);
});

test('发布内容包含 dist 与文档，且真正发布前会先自检', () => {
  const pkg = JSON.parse(read('package.json'));
  for (const entry of ['dist', 'README.md', 'LICENSE', 'CHANGELOG.md']) {
    assert.ok(pkg.files.includes(entry), `files 缺少 ${entry}`);
  }
  assert.equal(pkg.bin.forge, 'dist/main.js');
  assert.ok(pkg.scripts.prepublishOnly, 'prepublishOnly 缺失，publish 将失去构建与自检兜底');
});

test('release workflow 仅手动触发，且不含真实发布步骤', () => {
  const yaml = readRepo('.github/workflows/release.yml');
  const triggers = topLevelBlock(yaml, 'on')
    .map((line) => line.match(/^\s{2}([\w-]+):/)?.[1])
    .filter(Boolean);
  assert.deepEqual(triggers, ['workflow_dispatch'], '只允许 workflow_dispatch 触发');

  const body = codeLines(yaml).join('\n');
  const forbidden = [
    [/\bnpm\s+publish\b/, 'npm publish'],
    [/\bnpm-cli-login\b/, 'npm-cli-login'],
    [/\bNODE_AUTH_TOKEN\b/, 'NODE_AUTH_TOKEN'],
    [/\bNPM_TOKEN\b/, 'NPM_TOKEN'],
    [/\bsecrets\./, 'secrets'],
    [/id-token:\s*write/, 'id-token: write'],
    [/\bgh\s+release\s+create\b/, 'gh release create'],
    [/\bgit\s+push\b[^\n]*--tags/, 'git push --tags'],
  ];
  for (const [pattern, name] of forbidden) {
    assert.ok(!pattern.test(body), `release workflow 不得包含 ${name}`);
  }
});

test('release dry-run 覆盖构建与打包预检', () => {
  const yaml = readRepo('.github/workflows/release.yml');
  for (const step of ['go vet ./...', 'go test -count=1 ./...', '--selftest', 'CGO_ENABLED=0', 'SHA256SUMS.txt']) {
    assert.ok(yaml.includes(step), `release workflow 缺少 ${step}`);
  }
  assert.match(yaml, /go-version: '1\.26'/);
});

test('发布与贡献文档存在', () => {
  for (const doc of ['CONTRIBUTING.md', 'RELEASING.md', 'NOTICE']) {
    assert.ok(fs.existsSync(path.join(repoRoot, doc)), `缺少 ${doc}`);
  }
});
