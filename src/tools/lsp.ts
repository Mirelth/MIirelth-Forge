import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import type { Config, ToolResult } from '../types.ts';
import { resolveWithin } from '../util/paths.ts';

/**
 * LSP 诊断：对齐 OpenCode 的「把语言服务器的诊断喂回模型」能力。
 *
 * 零依赖实现 JSON-RPC（Content-Length 帧），按需拉起语言服务器：
 *   .ts/.tsx/.js/.jsx → typescript-language-server --stdio（需项目或全局已安装）
 *   .py               → pyright-langserver --stdio（需已安装 pyright）
 * 服务器不可用时给出可读提示，不假装诊断过。
 *
 * 流程：initialize → didOpen 目标文件及其依赖入口 → 等 publishDiagnostics → shutdown。
 * 只读工具：不修改任何文件。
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
    installHint: 'npm i -g typescript typescript-language-server（或在项目里安装后确保 node_modules/.bin 在 PATH）',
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

/** 极简 LSP 客户端：够用于 initialize/didOpen/publishDiagnostics/shutdown */
class LspClient {
  private child: ChildProcessWithoutNullStreams;
  private buffer = Buffer.alloc(0);
  private nextId = 1;
  private pending = new Map<number, (value: unknown) => void>();
  readonly diagnostics = new Map<string, Diagnostic[]>();
  private gotDiagnostics: (() => void) | null = null;
  spawnError: Error | null = null;
  /** initialize 返回的 textDocumentSync 方式：1=Full 2=Incremental */
  syncKind: number | Record<string, unknown> | undefined;

  constructor(spec: LspServerSpec, cwd: string) {
    // 优先用项目本地 node_modules/.bin 里的服务器，其次才是全局 PATH
    const localBin = path.join(cwd, 'node_modules', '.bin', process.platform === 'win32' ? `${spec.command}.cmd` : spec.command);
    const useLocal = fs.existsSync(localBin);
    const file = useLocal ? localBin : spec.command;
    // Windows 上 .cmd 必须经 shell 启动；本地路径含空格时加引号
    const viaShell = process.platform === 'win32' && useLocal;
    this.child = spawn(viaShell ? `"${file}"` : file, spec.args, {
      cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: viaShell,
    }) as ChildProcessWithoutNullStreams;
    this.child.stdout.on('data', (chunk: Buffer) => this.onData(chunk));
    this.child.stdin.on('error', () => { /* 服务器先退出时忽略 EPIPE */ });
    this.child.on('error', (err) => { this.spawnError = err; });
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
      const resolve = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      const result = msg.result as Record<string, unknown> | undefined;
      if (result && typeof result === 'object' && 'capabilities' in result) {
        this.syncKind = (result.capabilities as Record<string, unknown>)?.textDocumentSync as number | Record<string, unknown> | undefined;
      }
      resolve(msg.result ?? msg.error ?? null);
      return;
    }
    if (msg.method === 'textDocument/publishDiagnostics') {
      const params = msg.params as { uri: string; diagnostics: Diagnostic[] };
      this.diagnostics.set(uriKey(params.uri), params.diagnostics ?? []);
      this.gotDiagnostics?.();
    }
    // 服务器发来的请求（window/workDoneProgress/create 等）一律回空结果，避免卡住
    if (typeof msg.id === 'number' && typeof msg.method === 'string') {
      this.send({ jsonrpc: '2.0', id: msg.id, result: null });
    }
  }

  private send(obj: Record<string, unknown>): void {
    const body = JSON.stringify(obj);
    try {
      this.child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    } catch { /* 已退出 */ }
  }

  request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(this.spawnError ?? new Error(`LSP 请求超时：${method}`));
      }, timeoutMs);
      // 启动失败（如命令不存在）时 error 事件可能先于或后于本次调用到达，短轮询兜底
      const probe = setInterval(() => {
        if (this.spawnError) {
          clearTimeout(timer);
          clearInterval(probe);
          this.pending.delete(id);
          reject(this.spawnError);
        }
      }, 50);
      this.pending.set(id, (value) => { clearTimeout(timer); clearInterval(probe); resolve(value); });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: Record<string, unknown>): void {
    this.send({ jsonrpc: '2.0', method, params });
  }

  /** 等待至少一次 publishDiagnostics（或超时） */
  waitForDiagnostics(ms: number): Promise<void> {
    if (this.diagnostics.size > 0) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.gotDiagnostics = null; resolve(); }, ms);
      this.gotDiagnostics = () => { clearTimeout(timer); this.gotDiagnostics = null; resolve(); };
    });
  }

  async dispose(): Promise<void> {
    try {
      await this.request('shutdown', {}, 2000);
      this.notify('exit', {});
    } catch { /* 忽略 */ }
    const pid = this.child.pid;
    setTimeout(() => {
      if (pid === undefined) return;
      if (process.platform === 'win32') {
        // .cmd 包裹会派生 cmd→node→tsserver 树，只杀顶层会留下占文件的孤儿
        execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
      } else {
        try { this.child.kill('SIGKILL'); } catch { /* 已退出 */ }
      }
    }, 500).unref();
  }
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

  const client = new LspClient(spec, cfg.cwd);
  try {
    const rootUri = fileUri(cfg.cwd);
    await client.request('initialize', {
      processId: process.pid,
      rootUri,
      capabilities: {
        textDocument: {
          publishDiagnostics: { relatedInformation: false },
          diagnostic: { dynamicRegistration: false },
        },
        workspace: { diagnostic: { dynamicRegistration: false } },
      },
      workspaceFolders: [{ uri: rootUri, name: path.basename(cfg.cwd) }],
    }, 15_000);
    client.notify('initialized', {});
    // tsserver 加载项目需要时间，稍候再 didOpen，避免文档被忽略
    await new Promise((r) => setTimeout(r, 800));
    const uri = fileUri(abs);
    client.notify('textDocument/didOpen', {
      textDocument: { uri, languageId: spec.languageId, version: 1, text: fs.readFileSync(abs, 'utf8') },
    });
    await client.waitForDiagnostics(12_000);
    let list = client.diagnostics.get(uriKey(uri)) ?? [];
    // 推送没来时主动拉取（LSP 3.17 pull diagnostics），再给 tsserver 一点计算时间
    if (list.length === 0) {
      try {
        const pulled = await client.request('textDocument/diagnostic', { textDocument: { uri } }, 15_000) as
          { kind?: string; items?: Diagnostic[] } | null;
        if (pulled?.items) list = pulled.items;
      } catch { /* 服务器不支持 pull 模式 */ }
      if (list.length === 0) {
        await client.waitForDiagnostics(8_000);
        list = client.diagnostics.get(uriKey(uri)) ?? [];
      }
    }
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
    return { ok: false, output: `LSP 诊断失败：${message}` };
  } finally {
    await client.dispose();
  }
}