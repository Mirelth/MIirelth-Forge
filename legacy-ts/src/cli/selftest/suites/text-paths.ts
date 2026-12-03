// 自检 suite：文本宽度与路径沙箱

import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../../../config/config.ts';
import { executeTool } from '../../../tools/index.ts';
import { resolveWithin } from '../../../util/paths.ts';
import { stringWidth, wrapText } from '../../../util/text.ts';
import type { Base } from '../harness.ts';

export async function textPathChecks(h: Base): Promise<void> {
  const { tmp, check } = h;
  check('CJK 显示宽度', stringWidth('中文abc') === 7, `stringWidth('中文abc')=${stringWidth('中文abc')}`);
  check('按宽度折行', wrapText('中文abc', 4).length === 2, JSON.stringify(wrapText('中文abc', 4)));
  let blocked = false;
  try { resolveWithin(tmp, '../escape'); } catch { blocked = true; }
  check('路径沙箱阻止越界', blocked);
  {
    // 符号链接/junction 指向工作目录外时，读写都必须被拒绝
    const linkRoot = path.join(tmp, 'linktest');
    const outsideDir = path.join(linkRoot, 'outside');
    const workDir = path.join(linkRoot, 'work');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'OUTSIDE-SECRET');
    const linkCfg = { ...loadConfig({ provider: 'mock', dataDir: path.join(tmp, 'home'), cwd: workDir, yes: true }) };
    let linked = true;
    try {
      // Windows 用 junction（无需管理员）；POSIX 用目录符号链接
      fs.symlinkSync(outsideDir, path.join(workDir, 'esc'), process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      linked = false;
    }
    if (linked) {
      const readEsc = await executeTool('read_file', { path: 'esc/secret.txt' }, linkCfg);
      const writeEsc = await executeTool('write_file', { path: 'esc/pwned.txt', content: 'PWNED' }, linkCfg);
      check('路径沙箱：符号链接读取外部文件被拒绝',
        !readEsc.ok && readEsc.output.includes('符号链接'), readEsc.output.slice(0, 80));
      check('路径沙箱：符号链接写入外部文件被拒绝',
        !writeEsc.ok && !fs.existsSync(path.join(outsideDir, 'pwned.txt')), writeEsc.output.slice(0, 80));
      fs.writeFileSync(path.join(workDir, 'normal.txt'), 'NORMAL');
      const normalRead = await executeTool('read_file', { path: 'normal.txt' }, linkCfg);
      const newWrite = await executeTool('write_file', { path: 'sub/dir/new.txt', content: 'NEW' }, linkCfg);
      check('路径沙箱：正常读取与新建深层文件不受影响',
        normalRead.ok && newWrite.ok && fs.existsSync(path.join(workDir, 'sub', 'dir', 'new.txt')));
      let innerLinked = true;
      try {
        fs.symlinkSync(path.join(workDir, 'normal.txt'), path.join(workDir, 'inner'), 'file');
      } catch {
        innerLinked = false; // Windows 文件符号链接可能需要权限
      }
      if (innerLinked) {
        const innerRead = await executeTool('read_file', { path: 'inner' }, linkCfg);
        check('路径沙箱：指向内部的符号链接仍可用', innerRead.ok && innerRead.output.includes('NORMAL'), innerRead.output.slice(0, 80));
      }
    }
  }
}
