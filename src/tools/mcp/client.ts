import { spawn, type ChildProcess } from 'node:child_process';
import type { McpServerConfig } from '../../config/mcp.ts';
import { killTree } from '../shell.ts';

export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id?: number | string;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

const PROTOCOL_VERSION = '2024-11-05';
const REQUEST_TIMEOUT_MS = 20_000;
const STDERR_BUFFER = 4000;

/**
 * 单个 MCP 服务器的 JSON-RPC 客户端。
 * stdio 用换行分隔的 JSON-RPC；远程端点用 HTTP POST，响应可能是 JSON 也可能是 SSE。
 */
export class McpClient {
  private readonly name: string;
  private readonly config: McpServerConfig;
  private child: ChildProcess | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  private buffer = '';
  private stderr = '';
  private closed = false;
  /** 流式解码：chunk 边界可能劈开多字节 UTF-8 字符，不能逐块 toString */
  private readonly stdoutDecoder = new TextDecoder('utf-8');
  private readonly stderrDecoder = new TextDecoder('utf-8');
  /** streamable HTTP 服务器在 initialize 响应里下发的会话 id，后续请求要带上 */
  private sessionId: string | null = null;

  constructor(name: string, config: McpServerConfig) {
    this.name = name;
    this.config = config;
  }

  get serverName(): string {
    return this.name;
  }

  get stderrTail(): string {
    return this.stderr.slice(-STDERR_BUFFER);
  }

  async connect(): Promise<void> {
    if (this.config.command) this.startProcess();
    try {
      await this.send('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'forge', version: '0.2.0' },
      });
      this.notify('notifications/initialized', {});
    } catch (err) {
      // 握手失败不能把已 spawn 的子进程留成孤儿
      await this.close().catch(() => {});
      throw err;
    }
  }

  private startProcess(): void {
    // Windows 上 npx / uvx 之类是 .cmd，必须过 shell；而过 shell 时 Node 不会转义参数，得自己加引号
    const useShell = process.platform === 'win32';
    const quote = (value: string): string => (useShell && /[\s"]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value);
    const command = quote(this.config.command as string);
    const args = (this.config.args ?? []).map(quote);
    const child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...this.config.env },
      shell: useShell,
    });
    this.child = child;
    child.stdout?.on('data', (chunk: Buffer) => this.onData(this.stdoutDecoder.decode(chunk, { stream: true })));
    child.stderr?.on('data', (chunk: Buffer) => {
      this.stderr = (this.stderr + this.stderrDecoder.decode(chunk, { stream: true })).slice(-STDERR_BUFFER);
    });
    child.on('exit', (code) => {
      this.closed = true;
      const message = `MCP 服务器 ${this.name} 退出（code ${code}）${this.stderr ? `\n${this.stderr}` : ''}`;
      for (const [, waiter] of this.pending) waiter.reject(new Error(message));
      this.pending.clear();
    });
    child.on('error', (err) => {
      this.closed = true;
      for (const [, waiter] of this.pending) waiter.reject(new Error(`MCP 服务器 ${this.name} 启动失败：${err.message}`));
      this.pending.clear();
    });
  }

  private onData(text: string): void {
    this.buffer += text;
    let newline = this.buffer.indexOf('\n');
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) this.onMessage(line);
      newline = this.buffer.indexOf('\n');
    }
  }

  private onMessage(line: string): void {
    let message: JsonRpcResponse;
    try {
      message = JSON.parse(line) as JsonRpcResponse;
    } catch {
      return;
    }
    if (typeof message.id !== 'number') return;
    const waiter = this.pending.get(message.id);
    if (!waiter) return;
    this.pending.delete(message.id);
    if (message.error) waiter.reject(new Error(`MCP ${this.name}: ${message.error.message}`));
    else waiter.resolve(message.result ?? {});
  }

  private write(payload: Record<string, unknown>): void {
    this.child?.stdin?.write(JSON.stringify(payload) + '\n');
  }

  private notify(method: string, params: Record<string, unknown>): void {
    this.write({ jsonrpc: '2.0', method, params });
  }

  private async send(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.closed) throw new Error(`MCP 服务器 ${this.name} 已断开`);
    const id = this.nextId++;
    const payload = { jsonrpc: '2.0', id, method, params };
    if (this.config.url) return this.post(payload);
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP ${this.name} 调用 ${method} 超时`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      this.write(payload);
    });
  }

  /** 远程传输：POST 一次，响应可能是 application/json 或 text/event-stream */
  private async post(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const res = await fetch(this.config.url as string, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
        ...(this.config.headers ?? {}),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`MCP ${this.name} 请求失败 (HTTP ${res.status})`);
    // streamable HTTP：initialize 响应带 Mcp-Session-Id，之后每个请求都要回传
    const sessionHeader = res.headers.get('mcp-session-id');
    if (sessionHeader) this.sessionId = sessionHeader;
    const contentType = res.headers.get('content-type') ?? '';
    if (!contentType.includes('text/event-stream')) {
      const json = (await res.json()) as JsonRpcResponse;
      if (json.error) throw new Error(`MCP ${this.name}: ${json.error.message}`);
      return json.result ?? {};
    }
    const reader = res.body?.getReader();
    if (!reader) throw new Error(`MCP ${this.name} 没有响应体`);
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data) continue;
        try {
          const json = JSON.parse(data) as JsonRpcResponse;
          if (json.error) throw new Error(`MCP ${this.name}: ${json.error.message}`);
          if (json.result) return json.result;
        } catch (err) {
          if (err instanceof Error && err.message.startsWith('MCP ')) throw err;
        }
      }
    }
    throw new Error(`MCP ${this.name} 的 SSE 响应里没有结果`);
  }

  async listTools(): Promise<McpTool[]> {
    const result = await this.send('tools/list', {});
    const tools = result.tools;
    return Array.isArray(tools) ? (tools as McpTool[]) : [];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<{ ok: boolean; output: string }> {
    const result = await this.send('tools/call', { name, arguments: args });
    const content = result.content;
    if (!Array.isArray(content)) return { ok: true, output: JSON.stringify(result).slice(0, 20_000) };
    const parts: string[] = [];
    for (const item of content as Array<Record<string, unknown>>) {
      if (item.type === 'text' && typeof item.text === 'string') parts.push(item.text);
      else parts.push(JSON.stringify(item));
    }
    return { ok: result.isError !== true, output: parts.join('\n') || '(无输出)' };
  }

  async close(): Promise<void> {
    this.closed = true;
    const child = this.child;
    this.child = null;
    // 信号退出时 exitCode 为 null：用 signalCode 一并判断，避免对死进程空等 5 秒
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        // Windows 上 shell:true 启动的是 cmd 壳，只 kill 壳会留下服务孙进程；杀整棵树
        killTree(child);
        resolve();
      }, 5000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      if (process.platform === 'win32') killTree(child);
      else child.kill('SIGTERM');
    });
  }
}
