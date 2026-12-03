import fs from 'node:fs';
import path from 'node:path';
import { execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import type { Config, ToolResult } from '../types.ts';
import { resolveWithin } from '../util/paths.ts';
import { resolveOnPath, spawnCrossPlatform } from '../util/winspawn.ts';

/**
 * LSP 诊断：对齐 OpenCode 的「把语言服务器的诊断喂回模型」能力。
 *
 * 零依赖实现 JSON-RPC（Content-Length 帧），按 (cwd, 语言服务器) 维护会话级常驻池：
 *   .ts/.tsx/.js/.jsx → typescript-language-server --stdio（需在 PATH 中）
 *   .py               → pyright-langserver --stdio（需在 PATH 中）
 * 只从显式 PATH 条目解析绝对路径并跳过工作目录本身：未进 PATH 的仓库内
 * node_modules/.bin 同名文件不会被只读诊断执行；显式加入 PATH 的安装仍可用。
 * 服务器不可用时给出可读提示，不假装诊断过。
 *
 * 流程：首次 initialize + didOpen → 后续同一文件走 didChange 增量刷新 →
 * 闲置超时或进程退出时通过 disposeAllLsp() 统一关闭。只读工具，不修改任何文件。
 */

interface LspServerSpec {
  command: string;
  args: string[];
  languageId: string;
  installHint: string;
}

const SERVERS: Record<string, LspServerSpec> = {
  ts: {
    command: 'typescript-language-server',
    args: ['--stdio'],
    languageId: 'typescript',
    installHint: 'npm i -g typescript typescript-language-server（或把项目 node_modules/.bin 显式加入 PATH）',
  },
  js: {
    command: 'typescript-language-server',
    args: ['--stdio'],
    languageId: 'javascript',
    installHint: 'npm i -g typescript typescript-language-server',
  },
  py: {
    command: 'pyright-langserver',
    args: ['--stdio'],
    languageId: 'python',
    installHint: 'npm i -g pyright',
  },
};

const IDLE_TTL_MS = 5 * 60_000;

function specFor(file: string): LspServerSpec | null {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.ts' || ext === '.tsx' || ext === '.mts' || ext === '.cts') return SERVERS.ts;
  if (ext === '.js' || ext === '.jsx' || ext === '.mjs' || ext === '.cjs') return SERVERS.js;
  if (ext === '.py') return SERVERS.py;
  return null;
}

interface Diagnostic {
  range: { start: { line: number; character: number } };
  severity?: number;
  message: string;
  source?: string;
}

const SEVERITY = ['', 'error', 'warning', 'info', 'hint'];

/** tsserver 用大写盘符的 file URI（file:///E:/...），小写会导致 didOpen 被忽略 */
function fileUri(p: string): string {
  const uri = pathToFileURL(p).href;
  return uri.replace(/^file:\/\/\/([a-z]):/, (_m, d: string) => `file:///${d.toUpperCase()}:`);
}

/** 服务器回推的 URI 可能盘符小写、冒号编码成 %3A：解码后按 Windows 习惯忽略大小写比较 */
function uriKey(uri: string): string {
  let decoded = uri;
  try { decoded = decodeURIComponent(uri); } catch { /* 保留原样 */ }
  return process.platform === 'win32' ? decoded.toLowerCase() : decoded;
}

/** 会话级常驻 LSP 客户端 */
class LspClient {
  private readonly poolKey: string;
  readonly binary: string;
  private readonly cwd: string;
  private child: ChildProcessWithoutNullStreams;
  private buffer = Buffer.alloc(0);
  private nextId = 1;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();
  readonly diagnostics = new Map<string, Diagnostic[]>();
  private readonly diagSeq = new Map<string, number>();
  private readonly diagWaiters = new Map<string, Array<{ afterSeq: number; resolve: () => void }>>();
  private readonly openDocs = new Map<string, number>();
  private initPromise: Promise<void> | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private disposing = false;
  closed = false;
  spawnError: Error | null = null;

  constructor(poolKey: string, binary: string, spec: LspServerSpec, cwd: string) {
    this.poolKey = poolKey;
    this.binary = binary;
    this.cwd = cwd;
    this.child = spawnCrossPlatform(binary, spec.args, {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    }) as ChildProcessWithoutNullStreams;
    this.child.stdout.on('data', (chunk: Buffer) => this.onData(chunk));
    this.child.stdin.on('error', () => { /* 服务器先退出时忽略 EPIPE */ });
    this.child.on('error', (err) => {
      this.spawnError = err;
      this.markClosed(err);
    });
    this.child.on('exit', (code) => {
      this.markClosed(new Error(`LSP 服务器退出（code ${code}）`));
    });
    this.touch();
  }

  private markClosed(err: Error): void {
    if (this.closed) return;
    this.closed = true;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (pool.get(this.poolKey) === this) pool.delete(this.poolKey);
    for (const [, waiter] of this.pending) waiter.reject(err);
    this.pending.clear();
    for (const [, list] of this.diagWaiters) {
      for (const w of list) w.resolve();
    }
    this.diagWaiters.clear();
  }

  private touch(): void {
    if (this.closed || this.disposing) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      void this.dispose();
    }, IDLE_TTL_MS);
    this.idleTimer.unref();
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const header = this.buffer.slice(0, headerEnd).toString('ascii');
      const match = /Content-Length:\s*(\d+)/i.exec(header);
      if (!match) { this.buffer = this.buffer.slice(headerEnd + 4); continue; }
      const len = Number(match[1]);
      if (this.buffer.length < headerEnd + 4 + len) return;
      const body = this.buffer.slice(headerEnd + 4, headerEnd + 4 + len).toString('utf8');
      this.buffer = this.buffer.slice(headerEnd + 4 + len);
      try {
        this.handle(JSON.parse(body) as Record<string, unknown>);
      } catch { /* 非法帧忽略 */ }
    }
  }

  private handle(msg: Record<string, unknown>): void {
    if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
      const waiter = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      waiter.resolve(msg.result ?? msg.error ?? null);
      return;
    }
    if (msg.method === 'textDocument/publishDiagnostics') {
      const params = msg.params as { uri: string; diagnostics: Diagnostic[] };
      const key = uriKey(params.uri);
      this.diagnostics.set(key, params.diagnostics ?? []);
      const seq = (this.diagSeq.get(key) ?? 0) + 1;
      this.diagSeq.set(key, seq);
      const waiters = this.diagWaiters.get(key);
      if (waiters) {
        const remaining = [];
        for (const w of waiters) {
          if (seq > w.afterSeq) w.resolve();
          else remaining.push(w);
        }
        if (remaining.length > 0) this.diagWaiters.set(key, remaining);
        else this.diagWaiters.delete(key);
      }
      return;
    }
    // 服务器发来的请求（window/workDoneProgress/create 等）一律回空结果，避免卡住
    if (typeof msg.id === 'number' && typeof msg.method === 'string') {
      this.send({ jsonrpc: '2.0', id: msg.id, result: null });
    }
  }

  private send(obj: Record<string, unknown>): void {
    if (this.closed) return;
    const body = JSON.stringify(obj);
    try {
      this.child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    } catch { /* 已退出 */ }
  }

  request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    if (this.closed) return Promise.reject(this.spawnError ?? new Error('LSP 服务器已关闭'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(this.spawnError ?? new Error(`LSP 请求超时：${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: Record<string, unknown>): void {
    this.send({ jsonrpc: '2.0', method, params });
  }

  async ensureInitialized(): Promise<void> {
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      const rootUri = fileUri(this.cwd);
      await this.request('initialize', {
        processId: process.pid,
        rootUri,
        capabilities: {
          textDocument: {
            publishDiagnostics: { relatedInformation: false },
            diagnostic: { dynamicRegistration: false },
          },
          workspace: { diagnostic: { dynamicRegistration: false } },
        },
        workspaceFolders: [{ uri: rootUri, name: path.basename(this.cwd) }],
      }, 15_000);
      this.notify('initialized', {});
      // 仅在首次冷启动时稍候，给 tsserver 一点时间加载项目配置
      await new Promise((r) => setTimeout(r, 300));
    })();
    try {
      await this.initPromise;
    } catch (err) {
      this.initPromise = null;
      throw err;
    }
  }

  private waitForDiagnosticsAfter(key: string, afterSeq: number, ms: number): Promise<boolean> {
    if ((this.diagSeq.get(key) ?? 0) > afterSeq) return Promise.resolve(true);
    if (this.closed) return Promise.resolve(false);
    return new Promise((resolve) => {
      let settled = false;
      const done = (got: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(got);
      };
      const timer = setTimeout(() => {
        const list = this.diagWaiters.get(key);
        if (list) {
          const filtered = list.filter((w) => w !== entry);
          if (filtered.length > 0) this.diagWaiters.set(key, filtered);
          else this.diagWaiters.delete(key);
        }
        done(false);
      }, ms);
      const entry = { afterSeq, resolve: () => done(true) };
      const list = this.diagWaiters.get(key) ?? [];
      list.push(entry);
      this.diagWaiters.set(key, list);
    });
  }

  async checkDocument(abs: string, spec: LspServerSpec): Promise<Diagnostic[]> {
    this.touch();
    await this.ensureInitialized();
    const uri = fileUri(abs);
    const key = uriKey(uri);
    const text = fs.readFileSync(abs, 'utf8');
    const prevSeq = this.diagSeq.get(key) ?? 0;
    const openedVersion = this.openDocs.get(key);
    const warm = openedVersion !== undefined;

    if (!warm) {
      this.openDocs.set(key, 1);
      this.notify('textDocument/didOpen', {
        textDocument: { uri, languageId: spec.languageId, version: 1, text },
      });
    } else {
      const nextVersion = openedVersion + 1;
      this.openDocs.set(key, nextVersion);
      this.notify('textDocument/didChange', {
        textDocument: { uri, version: nextVersion },
        contentChanges: [{ text }],
      });
    }

    const gotPush = await this.waitForDiagnosticsAfter(key, prevSeq, warm ? 4_000 : 12_000);
    if (gotPush) return this.diagnostics.get(key) ?? [];

    // 推送未及时到达时主动拉取（LSP 3.17 pull diagnostics）
    try {
      const pulled = await this.request('textDocument/diagnostic', { textDocument: { uri } }, 10_000) as
        { kind?: string; items?: Diagnostic[] } | null;
      if (pulled?.items) return pulled.items;
    } catch { /* 服务器不支持 pull 模式 */ }

    if (!warm) await this.waitForDiagnosticsAfter(key, prevSeq, 4_000);
    return this.diagnostics.get(key) ?? [];
  }

  async dispose(): Promise<void> {
    if (this.disposing) return;
    this.disposing = true;
    if (pool.get(this.poolKey) === this) pool.delete(this.poolKey);
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (!this.closed) {
      try {
        await this.request('shutdown', {}, 1500);
        this.notify('exit', {});
      } catch { /* 忽略 */ }
    }
    const pid = this.child.pid;
    if (this.closed || this.child.exitCode !== null || this.child.signalCode !== null || pid === undefined) {
      this.markClosed(new Error('LSP 已关闭'));
      return;
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        clearTimeout(hardTimer);
        resolve();
      };
      this.child.once('exit', finish);
      const killTimer = setTimeout(() => {
        if (process.platform === 'win32') {
          execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => finish());
        } else {
          try { this.child.kill('SIGKILL'); } catch { /* 已退出 */ }
          finish();
        }
      }, 250);
      const hardTimer = setTimeout(finish, 1200);
      killTimer.unref();
      hardTimer.unref();
    });
    this.markClosed(new Error('LSP 已关闭'));
  }
}

const pool = new Map<string, LspClient>();

/** 获取或创建会话级复用的 LSP 客户端 */
function acquireClient(spec: LspServerSpec, cwd: string): LspClient {
  const binary = resolveOnPath(spec.command, process.env.PATH, [cwd]);
  if (!binary) throw new Error(`语言服务器 not found in PATH: ${spec.command}`);
  const key = `${path.resolve(cwd)}\0${spec.command}`;
  const existing = pool.get(key);
  if (existing && !existing.closed && existing.binary === binary) {
    return existing;
  }
  if (existing) {
    pool.delete(key);
    void existing.dispose();
  }
  const client = new LspClient(key, binary, spec, cwd);
  pool.set(key, client);
  return client;
}

/** 关闭所有常驻 LSP 进程，供 TUI / runOnce / 测试退出时调用 */
export async function disposeAllLsp(): Promise<void> {
  const clients = [...pool.values()];
  pool.clear();
  await Promise.all(clients.map((c) => c.dispose()));
}

export async function diagnosticsTool(args: Record<string, unknown>, cfg: Config): Promise<ToolResult> {
  const target = typeof args.path === 'string' ? args.path : '';
  if (!target) return { ok: false, output: '缺少 path 参数' };
  let abs: string;
  try {
    abs = resolveWithin(cfg.cwd, target);
  } catch (err) {
    return { ok: false, output: err instanceof Error ? err.message : String(err) };
  }
  if (!fs.existsSync(abs)) return { ok: false, output: `文件不存在：${target}` };
  const spec = specFor(abs);
  if (!spec) return { ok: false, output: `暂不支持该文件类型的诊断：${path.extname(abs)}（当前支持 ts/tsx/js/jsx/py）` };

  for (let attempt = 0; attempt < 2; attempt++) {
    let client: LspClient | null = null;
    try {
      client = acquireClient(spec, cfg.cwd);
      const list = await client.checkDocument(abs, spec);
      if (list.length === 0) {
        return { ok: true, output: `${target}：LSP 未报告诊断问题（${spec.command}）。注意：这不代表整个项目无错误，只覆盖该文件及其可见依赖。` };
      }
      const lines = list.slice(0, 50).map((d) => {
        const sev = SEVERITY[d.severity ?? 1] ?? 'error';
        return `${target}:${d.range.start.line + 1}:${d.range.start.character + 1} [${sev}] ${d.message.replace(/\s+/g, ' ').trim()}${d.source ? ` (${d.source})` : ''}`;
      });
      return {
        ok: true,
        output: `${target}：${list.length} 条诊断${list.length > 50 ? '（只显示前 50 条）' : ''}\n${lines.join('\n')}`,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/ENOENT|not found|不是内部或外部命令/i.test(message)) {
        return { ok: false, output: `语言服务器不可用：${spec.command}。安装方法：${spec.installHint}` };
      }
      if (client) await client.dispose();
      // 若是常驻连接中途意外断开，清掉旧实例并重试一次冷启动
      if (attempt === 0 && client?.closed) continue;
      return { ok: false, output: `LSP 诊断失败：${message}` };
    }
  }
  return { ok: false, output: `LSP 诊断失败：${spec.command}` };
}
