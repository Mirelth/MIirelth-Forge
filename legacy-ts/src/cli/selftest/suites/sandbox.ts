// 自检 suite：OS 级沙箱

import { runCommand } from '../../../tools/shell.ts';
import { detectSandbox, planSandbox, sandboxSelfCheck } from '../../../util/sandbox.ts';
import type { Harness } from '../harness.ts';

export async function sandboxChecks(h: Harness): Promise<void> {
  const { tmp, check } = h;
  // ---- OS 级沙箱 ----
  {
    const kind = detectSandbox();
    const plan = planSandbox('echo hi', { cwd: tmp, network: false });
    if (kind === 'unsupported') {
      check('沙箱：不可用平台诚实降级并提示', plan.file === null && plan.note.includes('无 OS 沙箱'), plan.note);
    } else {
      check('沙箱：可用平台生成包裹计划', plan.file !== null && plan.args.length > 0, `${kind} → ${plan.file}`);
      const probe = sandboxSelfCheck({ cwd: tmp, network: false });
      check('沙箱：越界写入被内核拒绝', probe.available && probe.enforced, probe.detail);
      const inside = await runCommand(process.platform === 'win32' ? 'echo ok' : 'echo ok > inside.txt && cat inside.txt',
        tmp, 15_000, undefined, { sandbox: { network: false } });
      check('沙箱：工作目录内命令正常执行', inside.code === 0 && inside.output.includes('ok'), inside.output.slice(0, 120));
    }
    const off = await runCommand(process.platform === 'win32' ? 'echo plain' : 'echo plain', tmp, 15_000);
    check('沙箱：关闭时行为与原来一致', off.code === 0 && off.output.includes('plain') && off.sandboxNote === undefined);
  }
}
