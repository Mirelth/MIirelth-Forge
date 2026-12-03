// 自检 suite：工具层：读写/编辑/补丁/换行

import fs from 'node:fs';
import path from 'node:path';
import { executeTool } from '../../../tools/index.ts';
import type { Harness } from '../harness.ts';

export async function toolChecks(h: Harness): Promise<void> {
  const { tmp, cfg, check } = h;
  const glob = await executeTool('glob', { pattern: '**/*.json' }, cfg);
  check('glob 查找文件', glob.ok && glob.output.includes('package.json'), glob.output.slice(0, 120));
  const grep = await executeTool('grep', { pattern: 'demo', glob: '*.json' }, cfg);
  check('grep 搜索内容', grep.ok && grep.output.includes('package.json'), grep.output.slice(0, 120));
  const read = await executeTool('read_file', { path: 'package.json' }, cfg);
  check('read_file 输出行号', read.ok && read.output.includes('1 |'), read.output.slice(0, 120));
  const edit = await executeTool('edit_file', { path: 'package.json', old_str: 'demo', new_str: 'demo2' }, cfg);
  check('edit_file 精确替换', edit.ok && fs.readFileSync(path.join(tmp, 'package.json'), 'utf8').includes('demo2'), edit.output);
  const noMatch = await executeTool('edit_file', { path: 'package.json', old_str: 'missing', new_str: 'x' }, cfg);
  check('edit_file 拒绝不存在的原文', !noMatch.ok, noMatch.output);

  fs.writeFileSync(path.join(tmp, 'fuzzy.txt'), 'function f() {\n    return 1;\n}\n');
  const fuzzyEdit = await executeTool('edit_file', {
    path: 'fuzzy.txt',
    old_str: 'function f() {\n  return 1;\n}',
    new_str: 'function f() {\n  return 2;\n}',
  }, cfg);
  check('编辑：缩进差异走模糊匹配',
    fuzzyEdit.ok && fs.readFileSync(path.join(tmp, 'fuzzy.txt'), 'utf8') === 'function f() {\n  return 2;\n}\n' && fuzzyEdit.output.includes('模糊匹配'),
    fuzzyEdit.output);

  fs.writeFileSync(path.join(tmp, 'dup.txt'), 'a\nfoo\nb\nfoo\nc\n');
  const dup = await executeTool('edit_file', { path: 'dup.txt', old_str: 'foo', new_str: 'bar' }, cfg);
  check('编辑：多重匹配返回行号与上下文', !dup.ok && dup.output.includes('第 2 行') && dup.output.includes('第 4 行'), dup.output);

  fs.writeFileSync(path.join(tmp, 'dollar.txt'), 'price: 10\n');
  const dollar = await executeTool('edit_file', { path: 'dollar.txt', old_str: '10', new_str: '$&$1' }, cfg);
  check('编辑：new_str 里的 $ 不被当成替换模式',
    dollar.ok && fs.readFileSync(path.join(tmp, 'dollar.txt'), 'utf8') === 'price: $&$1\n',
    fs.readFileSync(path.join(tmp, 'dollar.txt'), 'utf8'));

  fs.writeFileSync(path.join(tmp, 'p.txt'), 'one\ntwo\nthree\nfour\nfive\n');
  const multiHunk = '--- a/p.txt\n+++ b/p.txt\n@@ -1,2 +1,2 @@\n one\n-two\n+TWO\n@@ -4,2 +4,2 @@\n four\n-five\n+FIVE\n';
  const patched = await executeTool('apply_patch', { patch: multiHunk }, cfg);
  check('编辑：apply_patch 多 hunk',
    patched.ok && fs.readFileSync(path.join(tmp, 'p.txt'), 'utf8') === 'one\nTWO\nthree\nfour\nFIVE\n', patched.output);

  const beforeBad = fs.readFileSync(path.join(tmp, 'p.txt'), 'utf8');
  const badPatch = '--- a/p.txt\n+++ b/p.txt\n@@ -1,1 +1,1 @@\n one\n+ONE\n@@ -9,1 +9,1 @@\n nonexistent\n+X\n';
  const badResult = await executeTool('apply_patch', { patch: badPatch }, cfg);
  check('编辑：apply_patch 任一 hunk 失败则整体不写入',
    !badResult.ok && fs.readFileSync(path.join(tmp, 'p.txt'), 'utf8') === beforeBad, badResult.output);

  const filePatch = '*** Add File: new/dir/n.txt\n+hello\n*** Delete File: dup.txt\n';
  const fileResult = await executeTool('apply_patch', { patch: filePatch }, cfg);
  check('编辑：apply_patch 支持新增与删除文件',
    fileResult.ok && fs.readFileSync(path.join(tmp, 'new/dir/n.txt'), 'utf8').trim() === 'hello' && !fs.existsSync(path.join(tmp, 'dup.txt')),
    fileResult.output);
}

export async function editFixChecks(h: Harness): Promise<void> {
  const { tmp, cfg, check } = h;
  // ---- 编辑修复回归：CRLF / 落盘回滚 ----
  {
    fs.writeFileSync(path.join(tmp, 'crlf.txt'), 'alpha\r\nbeta\r\ngamma\r\n');
    const crlfEdit = await executeTool('edit_file', { path: 'crlf.txt', old_str: 'beta', new_str: 'BETA' }, cfg);
    const crlfBody = fs.readFileSync(path.join(tmp, 'crlf.txt'), 'utf8');
    check('编辑：CRLF 文件 LF 匹配成功且保持 CRLF',
      crlfEdit.ok && crlfBody === 'alpha\r\nBETA\r\ngamma\r\n', JSON.stringify(crlfBody));
    const crlfPatch = '--- a/crlf.txt\n+++ b/crlf.txt\n@@ -1,2 +1,2 @@\n alpha\n-BETA\n+beta2\n';
    const crlfPatched = await executeTool('apply_patch', { patch: crlfPatch }, cfg);
    const crlfPatchedBody = fs.readFileSync(path.join(tmp, 'crlf.txt'), 'utf8');
    check('编辑：apply_patch 在 CRLF 文件上落位且不产生混合换行',
      crlfPatched.ok && crlfPatchedBody === 'alpha\r\nbeta2\r\ngamma\r\n' && !/[^\r]\n/.test(crlfPatchedBody),
      JSON.stringify(crlfPatchedBody));

    // 落盘中途失败：先正常改一个文件，再删除一个「目录」必失败（rmSync 不带 recursive），
    // 第一个文件的改动必须被回滚
    fs.writeFileSync(path.join(tmp, 'roll-a.txt'), 'ORIGINAL-A\n');
    fs.mkdirSync(path.join(tmp, 'roll-dir'), { recursive: true });
    const rollPatch = '--- a/roll-a.txt\n+++ b/roll-a.txt\n@@ -1,1 +1,1 @@\n-ORIGINAL-A\n+CHANGED-A\n*** Delete File: roll-dir\n';
    const rollResult = await executeTool('apply_patch', { patch: rollPatch }, cfg);
    check('编辑：apply_patch 落盘中途失败整体回滚',
      !rollResult.ok && rollResult.output.includes('回滚')
      && fs.readFileSync(path.join(tmp, 'roll-a.txt'), 'utf8') === 'ORIGINAL-A\n',
      rollResult.output.slice(0, 100));
  }
}

export async function mixedLineEndingChecks(h: Harness): Promise<void> {
  const { tmp, cfg, check } = h;
  {
    // 混合换行文件：补丁不得改动未触及行的裸 \n
    fs.writeFileSync(path.join(tmp, 'mixed.txt'), 'alpha\r\nbeta\n gamma\r\ndelta\n');
    const mixedPatch = '--- a/mixed.txt\n+++ b/mixed.txt\n@@ -1,2 +1,2 @@\n alpha\r\n-beta\r\n+beta2\r\n';
    // patch 文本里的 hunk 行按 LF 解析；目标文件混合换行 → 按原样匹配会失败，
    // 用能命中的形式：直接改纯 LF 行
    const mixedPatch2 = '--- a/mixed.txt\n+++ b/mixed.txt\n@@ -4,1 +4,1 @@\n-delta\n+delta2\n';
    const mixedResult = await executeTool('apply_patch', { patch: mixedPatch2 }, cfg);
    const mixedBody = fs.readFileSync(path.join(tmp, 'mixed.txt'), 'utf8');
    check('编辑：混合换行文件未触及行保持原样',
      mixedResult.ok && mixedBody === 'alpha\r\nbeta\n gamma\r\ndelta2\n', JSON.stringify(mixedBody));
    void mixedPatch;
  }
}
