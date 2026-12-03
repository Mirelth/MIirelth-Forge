import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../config/config.ts';
import { type Base, type Check, type Harness, report } from './selftest/harness.ts';
import { configCommandChecks } from './selftest/suites/config-commands.ts';
import { textPathChecks } from './selftest/suites/text-paths.ts';
import { snapshotChecks, snapshotCopyChecks, snapshotManifestChecks } from './selftest/suites/snapshots.ts';
import { protocolRetryChecks } from './selftest/suites/protocol-retry.ts';
import { toolChecks, editFixChecks, mixedLineEndingChecks } from './selftest/suites/tools.ts';
import { concurrencyChecks, lockFixChecks, spawnBatchChecks } from './selftest/suites/concurrency.ts';
import { subagentChecks } from './selftest/suites/subagent.ts';
import { mcpChecks } from './selftest/suites/mcp.ts';
import { webFetchChecks, webFetchLimitChecks, webAddressChecks } from './selftest/suites/web-fetch.ts';
import { contextChecks } from './selftest/suites/context.ts';
import { renderChecks } from './selftest/suites/render.ts';
import { infraChecks } from './selftest/suites/infra.ts';
import { defectChecks } from './selftest/suites/defects.ts';
import { repeatGuardChecks } from './selftest/suites/repeat-guard.ts';
import { agentLoopChecks } from './selftest/suites/agent-loop.ts';
import { sandboxChecks } from './selftest/suites/sandbox.ts';
import { hooksChecks } from './selftest/suites/hooks.ts';
import { webSearchChecks } from './selftest/suites/web-search.ts';
import { lspChecks } from './selftest/suites/lsp.ts';
import { skillsChecks } from './selftest/suites/skills.ts';
import { securityChecks } from './selftest/suites/security.ts';
import { shellAnalyzeChecks } from './selftest/suites/shell-analyze.ts';
import { miscChecks } from './selftest/suites/misc.ts';

export async function selftest(): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-selftest-'));
  const checks: Check[] = [];
  const check = (name: string, ok: boolean, detail = ''): void => { checks.push({ name, ok, detail }); };
  // 局部隔离：高风险段（依赖 git / 网络模拟 / 子进程）单独兜异常，
  // 一段失败只记一条，不让后续所有检查被静默跳过
  const section = async (name: string, fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
    } catch (err) {
      check(`自检段「${name}」无异常`, false, err instanceof Error ? err.stack ?? err.message : String(err));
    }
  };
  const base: Base = { tmp, check, section };
  try {
    await textPathChecks(base);

    fs.writeFileSync(path.join(tmp, 'package.json'), '{"name":"demo"}\n');
    const cfg = loadConfig({ provider: 'mock', dataDir: path.join(tmp, 'home'), cwd: tmp, yes: true });
    const h: Harness = { ...base, cfg };

    await configCommandChecks(h);
    await snapshotChecks(h);
    await protocolRetryChecks(h);
    await toolChecks(h);
    await concurrencyChecks(h);
    await subagentChecks(h);
    await mcpChecks(h);
    await webFetchChecks(h);
    await contextChecks(h);
    await renderChecks(h);
    await infraChecks(h);
    await defectChecks(h);
    await repeatGuardChecks(h);
    await agentLoopChecks(h);
    await sandboxChecks(h);
    await hooksChecks(h);
    await webSearchChecks(h);
    await lspChecks(h);
    await skillsChecks(h);
    await securityChecks(h);
    await snapshotCopyChecks(h);
    await lockFixChecks(h);
    await editFixChecks(h);
    await webFetchLimitChecks(h);
    await miscChecks(h);
    await shellAnalyzeChecks(h);
    await snapshotManifestChecks(h);
    await mixedLineEndingChecks(h);
    await spawnBatchChecks(h);
    await webAddressChecks(h);
  } catch (err) {
    check('自检过程无异常', false, err instanceof Error ? err.stack ?? err.message : String(err));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  report(checks);
}
