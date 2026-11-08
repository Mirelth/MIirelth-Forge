#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { Config, Session } from './types.ts';
import { loadConfig, printConfigTemplate, saveConfig, type ConfigOverrides } from './config.ts';
import { createSession, latestSession, listSessions, loadSession, saveSession } from './session.ts';
import { compactSession, runTurn, type AgentContext } from './agent.ts';
import { TUI } from './tui.ts';
import { executeTool } from './tools.ts';
import { BUILTIN_COMMANDS, allCommands, loadCustomCommands, renderPrompt } from './commands.ts';
import { resolveWithin, stringWidth, wrapText } from './util.ts';

const HELP = `Forge · 终端里的 AI 编程助手

用法：
  forge                         启动全屏 TUI
  forge "问题"                  在 TUI 中直接提问
  forge run "问题"              单次执行，结果输出到 stdout（适合管道/脚本）
  forge -p "问题"               同 run，强制非交互
  forge -c                      恢复本项目最近一次会话
  forge -s <会话id>             恢复指定会话

参数：
  --provider <名称>   openai / deepseek / moonshot / ollama / mock，或自定义（配合 --base-url）
  --base-url <URL>     OpenAI 兼容接口地址
  --model <名称>       模型名
  --cwd <目录>         工作目录（文件工具的沙箱根目录）
  --approval <模式>    all | writes（默认）| never
  -y, --yes            自动批准所有工具调用（非交互脚本常用）
  --print              强制非交互输出
  --list-sessions      列出本项目的会话
  --init-config        生成默认配置文件（不含密钥）
  --selftest           离线自检：mock 模型 + 工具链路 + 会话持久化
  -h, --help           显示帮助
  -v, --version        显示版本

环境变量：
  FORGE_API_KEY / OPENAI_API_KEY   API 密钥（不同 provider 也支持各自的环境变量）
  FORGE_BASE_URL / OPENAI_BASE_URL 接口地址
  FORGE_MODEL                      模型名
  FORGE_PROVIDER                   服务商
  FORGE_HOME                       数据目录（默认 ~/.forge）
  FORGE_CONFIG 相关配置也可写入 ~/.forge/config.json

示例：
  FORGE_API_KEY=sk-... forge
  forge --provider mock                 # 无需联网的完整演示
  forge --provider ollama --model qwen2.5-coder:7b
  forge run "解释这个仓库的结构" | less`;

interface Cli {
  overrides: ConfigOverrides;
  prompt?: string;
  print: boolean;
  continueSession: boolean;
  sessionId?: string;
  selftest: boolean;
  list: boolean;
  initConfig: boolean;
  help: boolean;
  version: boolean;
}

function parseArgs(argv: string[]): Cli {
  const cli: Cli = {
    overrides: {},
    print: false,
    continueSession: false,
    selftest: false,
    list: false,
    initConfig: false,
    help: false,
    version: false,
  };
  const positional: string[] = [];
  const take = (i: number, flag: string): [string, number] => {
    const inline = flag.includes('=') ? flag.slice(flag.indexOf('=') + 1) : undefined;
    if (inline !== undefined) return [inline, i];
    const next = argv[i + 1];
    if (!next || next.startsWith('-')) throw new Error(`参数 ${flag} 缺少值`);
    return [next, i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const flag = arg.split('=')[0];
    switch (flag) {
      case '-h': case '--help': cli.help = true; break;
      case '-v': case '--version': cli.version = true; break;
      case '-c': case '--continue': cli.continueSession = true; break;
      case '-y': case '--yes': cli.overrides.yes = true; break;
      case '-p': case '--prompt': {
        const [value, next] = take(i, arg);
        cli.prompt = value;
        cli.print = true;
        i = next;
        break;
      }
      case '-s': case '--session': {
        const [value, next] = take(i, arg);
        cli.sessionId = value;
        i = next;
        break;
      }
      case '--provider': { const [v, n] = take(i, arg); cli.overrides.provider = v; i = n; break; }
      case '--base-url': { const [v, n] = take(i, arg); cli.overrides.baseURL = v; i = n; break; }
      case '--model': { const [v, n] = take(i, arg); cli.overrides.model = v; i = n; break; }
      case '--cwd': { const [v, n] = take(i, arg); cli.overrides.cwd = path.resolve(v); i = n; break; }
      case '--approval': {
        const [v, n] = take(i, arg);
        if (v !== 'all' && v !== 'writes' && v !== 'never') throw new Error(`无效的 --approval: ${v}`);
        cli.overrides.approval = v;
        i = n;
        break;
      }
      case '--print': cli.print = true; break;
      case '--selftest': cli.selftest = true; break;
      case '--list-sessions': cli.list = true; break;
      case '--init-config': cli.initConfig = true; break;
      default:
        if (arg.startsWith('-')) throw new Error(`未知参数: ${arg}`);
        positional.push(arg);
    }
  }
  if (positional[0] === 'run') {
    positional.shift();
    cli.print = true;
  }
  if (positional.length > 0 && !cli.prompt) cli.prompt = positional.join(' ');
  return cli;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

async function runOnce(cfg: Config, session: Session, prompt: string): Promise<void> {
  const abort = new AbortController();
  const onSigint = (): void => abort.abort();
  process.on('SIGINT', onSigint);
  const ctx: AgentContext = {
    cfg,
    session,
    signal: abort.signal,
    emit: (event) => {
      if (event.type === 'delta') process.stdout.write(event.text);
      else if (event.type === 'message' && event.message.role === 'tool') {
        process.stderr.write(`[tool] ${event.message.toolName ?? ''} ${event.message.detail ?? ''}\n`);
      } else if (event.type === 'error') {
        process.stderr.write(`[error] ${event.text}\n`);
      }
    },
    confirm: async (request) => {
      if (cfg.approval === 'never') {
        process.stderr.write(`[auto-approved] ${request.name}: ${request.detail}\n`);
        return 'yes';
      }
      process.stderr.write(`[denied] 非交互模式拒绝 ${request.name}，需要自动授权请加 --yes\n`);
      return 'no';
    },
    onSave: () => saveSession(cfg.dataDir, session),
  };
  try {
    await runTurn(prompt, ctx);
    process.stdout.write('\n');
  } finally {
    process.removeListener('SIGINT', onSigint);
    saveSession(cfg.dataDir, session);
  }
}

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

async function selftest(): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-selftest-'));
  const checks: Check[] = [];
  const check = (name: string, ok: boolean, detail = ''): void => { checks.push({ name, ok, detail }); };
  try {
    check('CJK 显示宽度', stringWidth('中文abc') === 7, `stringWidth('中文abc')=${stringWidth('中文abc')}`);
    check('按宽度折行', wrapText('中文abc', 4).length === 2, JSON.stringify(wrapText('中文abc', 4)));
    let blocked = false;
    try { resolveWithin(tmp, '../escape'); } catch { blocked = true; }
    check('路径沙箱阻止越界', blocked);

    fs.writeFileSync(path.join(tmp, 'package.json'), '{"name":"demo"}\n');
    const cfg = loadConfig({ provider: 'mock', dataDir: path.join(tmp, 'home'), cwd: tmp, yes: true });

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
    const shell = await executeTool('bash', { command: 'node -v' }, cfg);
    check('bash 执行命令', shell.ok && shell.output.includes('v'), shell.output.slice(0, 80));
    const escaped = await executeTool('write_file', { path: '../escape.txt', content: 'x' }, cfg);
    check('工具层路径沙箱', !escaped.ok && escaped.output.includes('超出工作目录'), escaped.output);

    const session = createSession(tmp);
    let finalText = '';
    let toolDone = 0;
    let toolOutput = '';
    const ctx: AgentContext = {
      cfg,
      session,
      emit: (event) => {
        if (event.type === 'delta') finalText += event.text;
        if (event.type === 'update' && event.message.role === 'tool' && event.message.status === 'done') {
          toolDone++;
          toolOutput = event.message.content;
        }
      },
      confirm: async () => 'yes',
    };
    await runTurn('请写入一个 selftest 文件', ctx);
    const written = fs.existsSync(path.join(tmp, 'forge-selftest.txt'));
    check('mock 模型流式输出', finalText.includes('演示回复') && finalText.length > 20, `${finalText.length} 字符`);
    check('工具调用真实写入文件', toolDone === 1 && written, toolOutput.slice(0, 100));
    check('消息链完整', ['user', 'assistant', 'tool'].every((r) => session.messages.some((m) => m.role === r)));
    check('工具结果回流后模型给出最终答复', session.messages.filter((m) => m.role === 'assistant').length === 2);
    check('token 用量统计', session.usage.input > 0 && session.usage.output > 0, JSON.stringify(session.usage));
    saveSession(cfg.dataDir, session);
    const reloaded = loadSession(cfg.dataDir, session.id);
    check('会话持久化与恢复', reloaded !== null && reloaded.messages.length === session.messages.length);

    for (let i = 0; i < 12; i++) {
      session.messages.push({ id: `x${i}`, role: 'user', content: `历史消息 ${i}`, createdAt: Date.now() });
    }
    const before = session.messages.length;
    const compactResult = await compactSession(ctx);
    check('上下文压缩', session.messages.length < before && session.messages[0].content.includes('context-summary'), compactResult);
  } catch (err) {
    check('自检过程无异常', false, err instanceof Error ? err.stack ?? err.message : String(err));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  console.log('Forge 离线自检（无需 API key / 无需联网）');
  for (const c of checks) console.log(`  ${c.ok ? '✓' : '✗'} ${c.name}${c.detail && !c.ok ? `  → ${c.detail}` : ''}`);
  const passed = checks.filter((c) => c.ok).length;
  console.log(`\n  ${passed}/${checks.length} 项通过`);
  process.exitCode = checks.every((c) => c.ok) ? 0 : 1;
}

async function main(): Promise<void> {
  let cli: Cli;
  try {
    cli = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    console.error('输入 forge --help 查看用法');
    process.exitCode = 1;
    return;
  }
  if (cli.help) { console.log(HELP); return; }
  if (cli.version) { console.log('forge 0.1.0'); return; }
  if (cli.selftest) { await selftest(); return; }

  const cfg = loadConfig(cli.overrides);
  if (cli.overrides.cwd) {
    try {
      process.chdir(cfg.cwd);
      cfg.cwd = process.cwd();
    } catch (err) {
      console.error(`无法进入工作目录 ${cfg.cwd}: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
      return;
    }
  }

  if (cli.initConfig) {
    fs.mkdirSync(cfg.dataDir, { recursive: true });
    saveConfig(cfg, {});
    const file = path.join(cfg.dataDir, 'config.json');
    fs.writeFileSync(file, printConfigTemplate() + '\n', { mode: 0o600 });
    console.log(`已写入 ${file}\n请通过环境变量设置 API 密钥，不要把密钥写进配置文件。`);
    return;
  }
  if (cli.list) {
    const items = listSessions(cfg.dataDir, cfg.cwd);
    if (items.length === 0) console.log('暂无会话');
    for (const s of items) console.log(`${s.id}\t${new Date(s.updatedAt).toLocaleString()}\t${s.title}`);
    return;
  }

  let session: Session | null = null;
  if (cli.sessionId) session = loadSession(cfg.dataDir, cli.sessionId);
  else if (cli.continueSession) session = latestSession(cfg.dataDir, cfg.cwd);
  if (!session) session = createSession(cfg.cwd);

  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY) && !cli.print;
  let prompt = cli.prompt;
  if (!prompt && !process.stdin.isTTY) prompt = (await readStdin()).trim() || undefined;

  if (interactive) {
    const tui = new TUI(cfg, session, () => process.exit(0), prompt);
    process.on('exit', () => tui.cleanup());
    process.on('SIGTERM', () => { tui.cleanup(); process.exit(0); });
    tui.start();
    return;
  }
  if (!prompt) {
    console.error('非交互模式需要问题文本。用法见 forge --help');
    process.exitCode = 1;
    return;
  }
  await runOnce(cfg, session, prompt);
}

await main();
