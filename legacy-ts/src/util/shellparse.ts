/**
 * 命令安全判定的唯一实现，授权（approval）与快照（snapshot）共用，
 * 避免两套检测器各自漏判。
 *
 * 原则：默认保守——只有能证明是「单一简单命令」时才允许免询问/免快照。
 * 检测按平台语义做：
 *   POSIX（/bin/sh）：单引号内一切字面；双引号内 $( 与反引号仍会执行；\ 转义。
 *   Windows（cmd.exe）：单引号不是引号；双引号保护 & | < >；%VAR% 展开会改变语义；
 *     ^ 转义符可能藏操作符。
 * 拿不准的形式（未闭合引号、cmd 变量展开、^ 转义）一律按「含操作符」处理。
 */

export interface CommandAnalysis {
  /** 含操作符/替换/展开等：不可模式化记忆、不可免快照 */
  hasOperators: boolean;
  /** 按对应 shell 语义切出的词（引号已剥掉）；hasOperators 时仅供参考 */
  tokens: string[];
}

function analyzePosix(command: string): CommandAnalysis {
  const tokens: string[] = [];
  let current = '';
  let hasToken = false;
  let quote: '"' | "'" | null = null;
  let operators = false;
  const flush = (): void => {
    if (hasToken) tokens.push(current);
    current = '';
    hasToken = false;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === '\\' && quote !== "'") {
      // 转义换行是续行（多行命令），保守按复合处理
      if (command[i + 1] === '\n' || command[i + 1] === '\r') operators = true;
      i++;
      if (i < command.length) {
        current += command[i];
        hasToken = true;
      }
      continue;
    }
    if (quote === "'") {
      if (c === "'") quote = null;
      else {
        current += c;
        hasToken = true;
      }
      continue;
    }
    if (quote === '"') {
      // 双引号内 $( 与反引号仍然执行——这正是「echo "$(rm -rf .)"」的注入面；
      // $VAR 展开会改变实际语义，同样保守处理
      if (c === '`' || (c === '$' && /[({A-Za-z_]/.test(command[i + 1] ?? ''))) operators = true;
      if (c === '"') quote = null;
      else {
        current += c;
        hasToken = true;
      }
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      hasToken = true;
      continue;
    }
    if (';|&<>`'.includes(c) || c === '\n' || c === '\r') {
      operators = true;
      continue;
    }
    if (c === '$' && /[({A-Za-z_]/.test(command[i + 1] ?? '')) {
      operators = true;
      continue;
    }
    if (/\s/.test(c)) {
      flush();
      continue;
    }
    current += c;
    hasToken = true;
  }
  flush();
  // 未闭合引号：语义不明，保守按复合处理
  if (quote !== null) operators = true;
  return { hasOperators: operators, tokens };
}

function analyzeCmd(command: string): CommandAnalysis {
  const tokens: string[] = [];
  let current = '';
  let hasToken = false;
  let inQuote = false;
  let operators = false;
  const flush = (): void => {
    if (hasToken) tokens.push(current);
    current = '';
    hasToken = false;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === '"') {
      inQuote = !inQuote;
      hasToken = true;
      continue;
    }
    if (c === '^') {
      // cmd 转义符：可能把操作符藏到下一层解析，保守按复合处理
      operators = true;
      i++;
      if (i < command.length) {
        current += command[i];
        hasToken = true;
      }
      continue;
    }
    if (c === '%' && command.indexOf('%', i + 1) > i) {
      // %VAR% 展开会改变实际执行的命令，无法静态判定
      operators = true;
      continue;
    }
    if (!inQuote && (';|&<>'.includes(c) || c === '\n' || c === '\r')) {
      operators = true;
      continue;
    }
    // cmd 里单引号是普通字符，不保护任何东西
    if (/\s/.test(c) && !inQuote) {
      flush();
      continue;
    }
    current += c;
    hasToken = true;
  }
  flush();
  if (inQuote) operators = true;
  return { hasOperators: operators, tokens };
}

/** 按平台默认 shell 语义分析命令；platform 参数供测试跨平台语义 */
export function analyzeCommand(command: string, platform: NodeJS.Platform = process.platform): CommandAnalysis {
  return platform === 'win32' ? analyzeCmd(command) : analyzePosix(command);
}

/** 兼容旧调用：是否含操作符/替换/展开 */
export function hasShellOperators(command: string, platform: NodeJS.Platform = process.platform): boolean {
  return analyzeCommand(command, platform).hasOperators;
}

/** git 全局选项（出现在子命令之前），识别它们才能找到真正的子命令 */
const GIT_GLOBAL_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path']);
const GIT_GLOBAL_FLAGS = new Set([
  '--no-pager', '--paginate', '-p', '--bare', '--no-replace-objects',
  '--literal-pathspecs', '--noglob-pathspecs', '--icase-pathspecs', '--no-optional-locks',
]);

/** 跳过 git 全局选项，返回真正的子命令与其后的参数 */
export function gitSubcommand(tokens: string[]): { sub: string; rest: string[] } {
  let i = 1;
  while (i < tokens.length) {
    const t = tokens[i];
    if (GIT_GLOBAL_WITH_VALUE.has(t)) {
      i += 2;
      continue;
    }
    if (t.startsWith('--') && t.includes('=')) {
      const name = t.slice(0, t.indexOf('='));
      if (GIT_GLOBAL_WITH_VALUE.has(name)) {
        i += 1;
        continue;
      }
    }
    if (GIT_GLOBAL_FLAGS.has(t)) {
      i += 1;
      continue;
    }
    break;
  }
  return { sub: tokens[i] ?? '', rest: tokens.slice(i + 1) };
}

/** 这些选项让「只读」git 子命令也能写文件/执行外部程序 */
const GIT_WRITE_OPTIONS = /^(--output(=.*)?|--ext-diff|--textconv|--open-files-in-pager(=.*)?|-O.*)$/;

/** git 只读子命令 + 参数是否真的无副作用 */
export function gitCommandReadOnly(tokens: string[]): boolean {
  const { sub, rest } = gitSubcommand(tokens);
  switch (sub) {
    case 'status':
    case 'diff':
    case 'log':
    case 'show':
    case 'blame':
    case 'shortlog':
      // --output= 写文件、--ext-diff/--textconv 执行外部程序
      return !rest.some((t) => GIT_WRITE_OPTIONS.test(t));
    case 'rev-parse':
    case 'ls-files':
    case 'ls-tree':
    case 'describe':
    case 'cat-file':
    case 'for-each-ref':
      return true;
    case 'reflog': {
      // reflog expire/delete 会改写历史引用记录
      const action = rest.find((t) => !t.startsWith('-')) ?? 'show';
      return action === 'show' || action === 'exists';
    }
    case 'branch':
    case 'tag': {
      // 纯列表只读；任何非选项参数（新建/改名目标）或写选项都可写。
      // --list/--contains 等过滤选项带值时值不算「新建目标」；
      // 显式 --list/-l 之后的位置参数是匹配模式，也不是新建目标
      const LIST_VALUE_FLAGS = new Set(['--contains', '--no-contains', '--merged', '--no-merged', '--points-at', '--sort', '--format', '--color']);
      let listMode = false;
      for (let i = 0; i < rest.length; i++) {
        const t = rest[i];
        if (!t.startsWith('-')) {
          if (listMode) continue; // --list 后的模式参数
          const prev = rest[i - 1] ?? '';
          if (LIST_VALUE_FLAGS.has(prev)) continue;
          return false;
        }
        if (t === '--list' || t === '-l') {
          listMode = true;
          continue;
        }
        if (t === '--show-current' || t === '-v' || t === '-vv' || t === '-a' || t === '-r'
          || t === '--all' || t === '--remotes' || t === '--verbose' || t === '--no-color' || t === '--color'
          || LIST_VALUE_FLAGS.has(t) || t.startsWith('--sort=') || t.startsWith('--format=') || t.startsWith('--color=')
          || t.startsWith('--contains=') || t.startsWith('--no-contains=') || t.startsWith('--merged=')
          || t.startsWith('--no-merged=') || t.startsWith('--points-at=')) continue;
        // -d/-D/-m/-M/-c/-C/-f、--delete、-dfoo 连写、--delete=x 等一律可写
        return false;
      }
      return true;
    }
    default:
      return false;
  }
}

/** find 的这些参数会写/删文件或执行命令 */
const FIND_MUTATING = new Set(['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls']);

/** 单横线短旗簇里是否含某个旗标字符：fd 的 -x/-X 可与其他短选项连写（如 -Hx） */
function shortClusterHas(token: string, flags: string): boolean {
  return token.length > 1 && token[0] === '-' && token[1] !== '-'
    && [...token.slice(1)].some((c) => flags.includes(c));
}

/** fd 的 -x/-X/--exec/--exec-batch 会执行外部命令 */
function fdMutating(tokens: string[]): boolean {
  return tokens.some((t) => t === '--exec' || t.startsWith('--exec=')
    || t === '--exec-batch' || t.startsWith('--exec-batch=')
    || shortClusterHas(t, 'xX'));
}

/** rg 的 --pre/--hostname-bin 会执行外部程序 */
function rgMutating(tokens: string[]): boolean {
  return tokens.some((t) => t === '--pre' || t.startsWith('--pre=')
    || t === '--hostname-bin' || t.startsWith('--hostname-bin='));
}

/** date 的 -s/--set 会改系统时间 */
function dateMutating(tokens: string[]): boolean {
  return tokens.some((t) => t === '--set' || t.startsWith('--set=')
    || (t.startsWith('-s') && !t.startsWith('--')));
}

/** 白名单只读命令 + 参数是否真的无副作用（在 hasOperators=false 前提下调用） */
export function readOnlyCommand(tokens: string[]): boolean {
  const first = tokens[0] ?? '';
  if (first === 'git') return gitCommandReadOnly(tokens);
  if (first === 'find') return !tokens.some((t) => FIND_MUTATING.has(t));
  if (first === 'fd') return !fdMutating(tokens);
  if (first === 'rg') return !rgMutating(tokens);
  if (first === 'date') return !dateMutating(tokens);
  // env 能执行任意命令，不能按普通只读命令放行
  const SIMPLE = new Set([
    'ls', 'cat', 'head', 'tail', 'wc', 'pwd', 'which', 'echo', 'stat', 'file',
    'du', 'df', 'whoami', 'uname',
  ]);
  return SIMPLE.has(first);
}
