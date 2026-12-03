// 自检 suite：配置、自定义命令、授权与快照判定

import fs from 'node:fs';
import path from 'node:path';
import { ApprovalPolicy, parseRule, ruleFor } from '../../../agent/approval.ts';
import { BUILTIN_COMMANDS, allCommands, loadCustomCommands, renderPrompt } from '../../../tui/commands.ts';
import type { Harness } from '../harness.ts';

export async function configCommandChecks(h: Harness): Promise<void> {
  const { tmp, cfg, check } = h;
  fs.mkdirSync(path.join(tmp, 'home', 'commands'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'home', 'commands', 'review.md'), '> 全局审查\n全局模板 $ARGUMENTS\n');
  fs.mkdirSync(path.join(tmp, '.forge', 'commands'), { recursive: true });
  fs.writeFileSync(path.join(tmp, '.forge', 'commands', 'review.md'), '> 项目审查\n项目模板 $ARGUMENTS\n');
  fs.writeFileSync(path.join(tmp, '.forge', 'commands', 'notes.md'), '> 记录\n记录：$ARGUMENTS\n');
  const customs = loadCustomCommands(cfg);
  const review = customs.find((c) => c.name === 'review');
  check('自定义 / 命令加载与项目级覆盖', customs.length === 2 && review?.source === 'project' && review?.description === '项目审查', JSON.stringify(customs.map((c) => `${c.name}:${c.description}`)));
  const rendered = renderPrompt(review?.prompt ?? '', 'src/agent.ts');
  check('自定义命令参数替换', rendered.includes('src/agent.ts') && !rendered.includes('$ARGUMENTS'), rendered);
  const all = allCommands(cfg);
  check('命令注册表合并', all.length === BUILTIN_COMMANDS.length + 2, `共 ${all.length} 个`);
  check('内置命令数量', BUILTIN_COMMANDS.length >= 15, `${BUILTIN_COMMANDS.length} 个`);

  const gitRule = ruleFor('bash', { command: 'git status --short' });
  check('授权规则：bash 取首词+子命令', gitRule?.label === 'bash:git status*', gitRule?.label ?? 'null');
  const lsRule = ruleFor('bash', { command: 'ls   -la' });
  check('授权规则：选项退化为首词', lsRule?.label === 'bash:ls*', lsRule?.label ?? 'null');
  const writeRule = ruleFor('write_file', { path: 'src/agent/loop.ts' });
  check('授权规则：写类按目录', writeRule?.label === 'write:src/agent/**', writeRule?.label ?? 'null');
  const policy = new ApprovalPolicy('writes');
  check('授权：未记住时需询问', policy.needs('bash', { command: 'git status' }, false));
  if (gitRule) policy.remember(gitRule);
  check('授权：记住后同类命令放行', !policy.needs('bash', { command: 'git status -s' }, false));
  check('授权：对 bash 按 a 不放行写文件', policy.needs('write_file', { path: 'src/a.ts' }, false));
  check('授权：对 bash 按 a 不放行其它命令', policy.needs('bash', { command: 'rm -rf build' }, false));
  check('授权：只读工具从不询问', !policy.needs('read_file', { path: 'a.ts' }, true));
  check('授权：never 模式全放行', !new ApprovalPolicy('never').needs('bash', { command: 'rm -rf /' }, false));
  check('授权：/deny 能撤销规则', !!gitRule && policy.forget(gitRule.label) && policy.needs('bash', { command: 'git status' }, false));
  const manual = parseRule('write:src/**');
  check('授权：/allow 解析工具前缀', manual?.tool === 'write' && manual?.pattern === 'src/**', JSON.stringify(manual));
}
