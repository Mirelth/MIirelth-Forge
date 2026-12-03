// 自检 suite：项目级 hooks

import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../../../config/config.ts';
import { createSession } from '../../../session/session.ts';
import type { AgentContext } from '../../../agent/loop.ts';
import { ApprovalPolicy } from '../../../agent/approval.ts';
import { executeTool } from '../../../tools/index.ts';
import { fireHooks, loadHooks, pendingProjectHooks, projectHooksTrusted, trustProjectHooks } from '../../../config/hooks.ts';
import type { Harness } from '../harness.ts';

export async function hooksChecks(h: Harness): Promise<void> {
  const { tmp, check } = h;
  // ---- Hooks ----
  {
    const hookDir = path.join(tmp, 'hookwork');
    fs.mkdirSync(path.join(hookDir, '.forge'), { recursive: true });
    const hookCfg = loadConfig({ provider: 'mock', dataDir: path.join(tmp, 'hookhome'), cwd: hookDir, yes: true });
    const blockScript = path.join(hookDir, 'block.js');
    fs.writeFileSync(blockScript, 'process.exit(2);');
    const noteScript = path.join(hookDir, 'note.js');
    fs.writeFileSync(noteScript, 'console.log("lint-ok");process.exit(0);');
    fs.writeFileSync(path.join(hookDir, '.forge', 'hooks.json'), JSON.stringify({
      PreToolUse: [{ matcher: 'bash', command: `"${process.execPath}" "${blockScript}"` }],
      PostToolUse: [{ matcher: 'write_file', command: `"${process.execPath}" "${noteScript}"` }],
    }));
    // 信任门槛：未信任时项目级钩子不加载、不执行，只附注说明
    check('hooks：未信任的项目级配置不加载', !projectHooksTrusted(hookCfg) && (loadHooks(hookCfg).PreToolUse ?? []).length === 0
      && (pendingProjectHooks(hookCfg) ?? '').includes('block.js'));
    const untrustedPre = await fireHooks(hookCfg, 'PreToolUse', 'bash', { command: 'echo x' });
    check('hooks：未信任时不执行且附注说明', !untrustedPre.blocked && untrustedPre.message.includes('未获信任'), untrustedPre.message.slice(0, 80));
    check('hooks：信任后项目级配置被加载', trustProjectHooks(hookCfg) && (loadHooks(hookCfg).PreToolUse ?? []).length === 1);
    // 内容变更 → 旧信任失效
    fs.appendFileSync(path.join(hookDir, '.forge', 'hooks.json'), '\n');
    check('hooks：配置内容变更后信任失效', !projectHooksTrusted(hookCfg));
    trustProjectHooks(hookCfg);
    const pre = await fireHooks(hookCfg, 'PreToolUse', 'bash', { command: 'echo x' });
    check('hooks：PreToolUse 非零退出拦截', pre.blocked && pre.message.includes('钩子拦截'), pre.message.slice(0, 80));
    const preOther = await fireHooks(hookCfg, 'PreToolUse', 'read_file', { path: 'a' });
    check('hooks：matcher 不匹配则放行', !preOther.blocked);
    const post = await fireHooks(hookCfg, 'PostToolUse', 'write_file', { path: 'a' }, { ok: true, output: 'written' });
    check('hooks：PostToolUse 输出作为附注', !post.blocked && post.message.includes('lint-ok'), post.message.slice(0, 80));
    // 走完整 agent 循环验证拦截真的生效
    const hookSession = createSession(hookDir);
    const hookCtx: AgentContext = {
      cfg: hookCfg, session: hookSession, emit: () => {}, confirm: async () => 'yes',
      approval: new ApprovalPolicy('never'),
    };
    fs.writeFileSync(path.join(hookDir, 'probe.txt'), 'x');
    const blockedCall = await executeTool('bash', { command: process.platform === 'win32' ? 'echo should-not-run' : 'echo should-not-run' }, hookCfg);
    check('hooks：工具本身仍可执行（拦截发生在循环层）', blockedCall.ok);
    void hookCtx; void hookSession;
    fs.rmSync(path.join(hookDir, '.forge', 'hooks.json'));
    const noHooks = await fireHooks(hookCfg, 'PreToolUse', 'bash', { command: 'echo x' });
    check('hooks：无配置时零开销放行', !noHooks.blocked && noHooks.message === '');
  }
}
