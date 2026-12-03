// 自检 suite：LSP 诊断

import fs from 'node:fs';
import path from 'node:path';
import { diagnosticsTool, disposeAllLsp } from '../../../tools/lsp.ts';
import type { Harness } from '../harness.ts';

export async function lspChecks(h: Harness): Promise<void> {
  const { tmp, cfg, check } = h;
  // ---- LSP 诊断 ----
  try {
    const tsFile = path.join(tmp, 'diag.ts');
    fs.writeFileSync(tsFile, 'export const x: number = 1;\n');
    const diag = await diagnosticsTool({ path: 'diag.ts' }, cfg);
    // 环境里可能装了也可能没装语言服务器：两种结果都必须可读、不能崩；
    // 成功时必须真的给出诊断结论（无错误也算结论），不能拿降级提示冒充成功
    const unavailable = diag.output.includes('语言服务器不可用');
    check('diagnostics：可用时给结论，缺失时给安装提示',
      (diag.ok && /未报告诊断问题|\d+ 条诊断/.test(diag.output))
      || (!diag.ok && unavailable && diag.output.includes('安装方法')),
      diag.output.slice(0, 120));
    const unsupported = await diagnosticsTool({ path: 'diag.xyz' }, cfg);
    fs.writeFileSync(path.join(tmp, 'diag.xyz'), 'x');
    const unsupported2 = await diagnosticsTool({ path: 'diag.xyz' }, cfg);
    check('diagnostics：不支持的类型明确拒绝', !unsupported2.ok && unsupported2.output.includes('暂不支持'));
    void unsupported;
    const missing = await diagnosticsTool({ path: 'no-such-file.ts' }, cfg);
    check('diagnostics：文件不存在明确报错', !missing.ok && missing.output.includes('不存在'));
    const outside = await diagnosticsTool({ path: '../escape.ts' }, cfg);
    check('diagnostics：同样受路径沙箱约束', !outside.ok && outside.output.includes('超出工作目录'));
  } finally {
    await disposeAllLsp();
  }
}
