// 自检 suite：命令分析与 git 只读判定

import { ApprovalPolicy, ruleFor } from '../../../agent/approval.ts';
import { shouldSnapshot } from '../../../agent/snapshot.ts';
import { analyzeCommand, gitCommandReadOnly, readOnlyCommand } from '../../../util/shellparse.ts';
import type { Harness } from '../harness.ts';

export async function shellAnalyzeChecks(h: Harness): Promise<void> {
  const { check } = h;
  // ---- 第二轮修复回归：平台语义 / 引号内替换 / git 变体 / 清单完整性 ----
  {
    // POSIX：双引号内 $( 与反引号仍执行，必须判为复合
    const posixInject = analyzeCommand('echo "$(rm -rf .)"', 'linux');
    const posixBacktick = analyzeCommand('echo "`whoami`"', 'linux');
    const posixVar = analyzeCommand('echo "$HOME"', 'linux');
    check('命令分析：POSIX 双引号内替换/展开判为复合',
      posixInject.hasOperators && posixBacktick.hasOperators && posixVar.hasOperators);
    const posixSafe = analyzeCommand('grep "a;b" file.txt', 'linux');
    check('命令分析：POSIX 双引号内普通分号仍是单命令',
      !posixSafe.hasOperators && posixSafe.tokens[0] === 'grep' && posixSafe.tokens[1] === 'a;b');
    const posixSingle = analyzeCommand("echo 'a$(b)c'", 'linux');
    check('命令分析：POSIX 单引号内一切字面', !posixSingle.hasOperators);
    const posixUnclosed = analyzeCommand('echo "abc', 'linux');
    check('命令分析：未闭合引号保守判为复合', posixUnclosed.hasOperators);
    // cmd：单引号不是引号、^ 转义与 %VAR% 保守
    const cmdSingle = analyzeCommand("echo '& calc'", 'win32');
    const cmdCaret = analyzeCommand('echo x^&calc', 'win32');
    const cmdVar = analyzeCommand('echo %PATH%', 'win32');
    const cmdQuoted = analyzeCommand('echo "a&b"', 'win32');
    check('命令分析：cmd 单引号不保护操作符', cmdSingle.hasOperators);
    check('命令分析：cmd ^ 转义与 %VAR% 保守判为复合', cmdCaret.hasOperators && cmdVar.hasOperators);
    check('命令分析：cmd 双引号保护操作符', !cmdQuoted.hasOperators && cmdQuoted.tokens[1] === 'a&b');

    // 授权：git 选项退化不再产生 git* 宽规则
    const gitOptRule = ruleFor('bash', { command: 'git -C . status' });
    check('授权：git 带全局选项退化为精确命令记忆',
      gitOptRule !== null && !gitOptRule.label.includes('*'), gitOptRule?.label ?? 'null');
    const p3 = new ApprovalPolicy('writes');
    if (gitOptRule) p3.remember(gitOptRule);
    check('授权：精确 git 规则不放行 push/clean',
      p3.needs('bash', { command: 'git push' }, false) && p3.needs('bash', { command: 'git clean -fdx' }, false)
      && !p3.needs('bash', { command: 'git -C . status' }, false));
    const lsOptRule = ruleFor('bash', { command: 'ls -la' });
    check('授权：普通工具选项退化仍为首词通配', lsOptRule?.label === 'bash:ls*', lsOptRule?.label ?? 'null');
    // 根级文件精确记忆、盘符路径拒绝
    const rootRule = ruleFor('write_file', { path: 'README.md' });
    check('授权：根级文件精确记忆不扩大为全树', rootRule?.label === 'write:README.md', rootRule?.label ?? 'null');
    check('授权：Windows 盘符绝对路径不生成规则',
      ruleFor('write_file', { path: 'E:/x.txt' }) === null && ruleFor('write_file', { path: '\\\\srv\\share\\f' }) === null);

    // git 只读判定的参数变体
    const gitTokens = (cmd: string): string[] => analyzeCommand(cmd, 'linux').tokens;
    check('git 判定：--output/--ext-diff 等写选项不再免快照',
      !gitCommandReadOnly(gitTokens('git diff --output=f'))
      && !gitCommandReadOnly(gitTokens('git log --ext-diff'))
      && !gitCommandReadOnly(gitTokens('git show --textconv HEAD')));
    check('git 判定：branch/tag 连写与等号变体可写',
      !gitCommandReadOnly(gitTokens('git branch -dfoo'))
      && !gitCommandReadOnly(gitTokens('git branch --delete=x'))
      && !gitCommandReadOnly(gitTokens('git tag -d v1'))
      && !gitCommandReadOnly(gitTokens('git branch newfeature')));
    check('git 判定：纯列表与过滤形式仍只读',
      gitCommandReadOnly(gitTokens('git branch'))
      && gitCommandReadOnly(gitTokens('git branch --list feature'))
      && gitCommandReadOnly(gitTokens('git branch -v'))
      && gitCommandReadOnly(gitTokens('git tag --list'))
      && gitCommandReadOnly(gitTokens('git branch --contains HEAD')));
    check('git 判定：全局选项后的子命令正确识别',
      gitCommandReadOnly(gitTokens('git -C dir status'))
      && !gitCommandReadOnly(gitTokens('git -C dir push'))
      && !gitCommandReadOnly(gitTokens('git --no-pager config user.name x')));
    check('git 判定：reflog expire 可写、show 只读',
      !gitCommandReadOnly(gitTokens('git reflog expire --all')) && gitCommandReadOnly(gitTokens('git reflog show')));
    check('快照：与授权共用同一分析器（平台一致）',
      shouldSnapshot('bash', { command: process.platform === 'win32' ? "echo '& calc'" : 'echo "$(id)"' })
      && !shouldSnapshot('bash', { command: 'git status --short' }));
    check('只读判定：find 危险参数与普通形式',
      !readOnlyCommand(gitTokens('find . -name x -delete')) && readOnlyCommand(gitTokens('find . -name "*.ts"')));
  }
}
