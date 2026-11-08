import { spawn } from 'node:child_process';
const PROTOCOL_VERSION = '2024-11-05';
const REQUEST_TIMEOUT_MS = 20_000;
const STDERR_BUFFER = 4000;
/**
 * 单个 MCP 服务器的 JSON-RPC 客户端。
 * stdio 用换行分隔的 JSON-RPC；远程端点用 HTTP POST，响应可能是 JSON 也可能是 SSE。
 */
export class McpClient {
    name;
    config;
    child = null;
    nextId = 1;
    pending = new Map();
    buffer = '';
    stderr = '';
    closed = false;
    constructor(name, config) {
        this.name = name;
        this.config = config;
    }
    get serverName() {
        return this.name;
    }
    get stderrTail() {
        return this.stderr.slice(-STDERR_BUFFER);
    }
    async connect() {
        if (this.config.command)
            this.startProcess();
        await this.send('initialize', {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: 'forge', version: '0.2.0' },
        });
        this.notify('notifications/initialized', {});
    }
    startProcess() {
        // Windows 上 npx / uvx 之类是 .cmd，必须过 shell；而过 shell 时 Node 不会转义参数，得自己加引号
        const useShell = process.platform === 'win32';
        const quote = (value) => (useShell && /[\s"]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value);
        const command = quote(this.config.command);
        const args = (this.config.args ?? []).map(quote);
        const child = spawn(command, args, {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: { ...process.env, ...this.config.env },
            shell: useShell,
        });
        this.child = child;
        child.stdout?.on('data', (chunk) => this.onData(chunk.toString()));
        child.stderr?.on('data', (chunk) => {
            this.stderr = (this.stderr + chunk.toString()).slice(-STDERR_BUFFER);
        });
        child.on('exit', (code) => {
            this.closed = true;
            const message = `MCP 服务器 ${this.name} 退出（code ${code}）${this.stderr ? `\n${this.stderr}` : ''}`;
            for (const [, waiter] of this.pending)
                waiter.reject(new Error(message));
            this.pending.clear();
        });
        child.on('error', (err) => {
            this.closed = true;
            for (const [, waiter] of this.pending)
                waiter.reject(new Error(`MCP 服务器 ${this.name} 启动失败：${err.message}`));
            this.pending.clear();
        });
    }
    onData(text) {
        this.buffer += text;
        let newline = this.buffer.indexOf('\n');
        while (newline >= 0) {
            const line = this.buffer.slice(0, newline).trim();
            this.buffer = this.buffer.slice(newline + 1);
            if (line)
                this.onMessage(line);
            newline = this.buffer.indexOf('\n');
        }
    }
    onMessage(line) {
        let message;
        try {
            message = JSON.parse(line);
        }
        catch {
            return;
        }
        if (typeof message.id !== 'number')
            return;
        const waiter = this.pending.get(message.id);
        if (!waiter)
            return;
        this.pending.delete(message.id);
        if (message.error)
            waiter.reject(new Error(`MCP ${this.name}: ${message.error.message}`));
        else
            waiter.resolve(message.result ?? {});
    }
    write(payload) {
        this.child?.stdin?.write(JSON.stringify(payload) + '\n');
    }
    notify(method, params) {
        this.write({ jsonrpc: '2.0', method, params });
    }
    async send(method, params) {
        if (this.closed)
            throw new Error(`MCP 服务器 ${this.name} 已断开`);
        const id = this.nextId++;
        const payload = { jsonrpc: '2.0', id, method, params };
        if (this.config.url)
            return this.post(payload);
        return new Promise((resolve, reject) => {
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
    async post(payload) {
        const res = await fetch(this.config.url, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                accept: 'application/json, text/event-stream',
                ...(this.config.headers ?? {}),
            },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!res.ok)
            throw new Error(`MCP ${this.name} 请求失败 (HTTP ${res.status})`);
        const contentType = res.headers.get('content-type') ?? '';
        if (!contentType.includes('text/event-stream')) {
            const json = (await res.json());
            if (json.error)
                throw new Error(`MCP ${this.name}: ${json.error.message}`);
            return json.result ?? {};
        }
        const reader = res.body?.getReader();
        if (!reader)
            throw new Error(`MCP ${this.name} 没有响应体`);
        const decoder = new TextDecoder();
        let buffer = '';
        while (true) {
            const { done, value } = await reader.read();
            if (done)
                break;
            buffer += decoder.decode(value, { stream: true });
            let newline = buffer.indexOf('\n');
            while (newline >= 0) {
                const line = buffer.slice(0, newline).trim();
                buffer = buffer.slice(newline + 1);
                newline = buffer.indexOf('\n');
                if (!line.startsWith('data:'))
                    continue;
                const data = line.slice(5).trim();
                if (!data)
                    continue;
                try {
                    const json = JSON.parse(data);
                    if (json.error)
                        throw new Error(`MCP ${this.name}: ${json.error.message}`);
                    if (json.result)
                        return json.result;
                }
                catch (err) {
                    if (err instanceof Error && err.message.startsWith('MCP '))
                        throw err;
                }
            }
        }
        throw new Error(`MCP ${this.name} 的 SSE 响应里没有结果`);
    }
    async listTools() {
        const result = await this.send('tools/list', {});
        const tools = result.tools;
        return Array.isArray(tools) ? tools : [];
    }
    async callTool(name, args) {
        const result = await this.send('tools/call', { name, arguments: args });
        const content = result.content;
        if (!Array.isArray(content))
            return { ok: true, output: JSON.stringify(result).slice(0, 20_000) };
        const parts = [];
        for (const item of content) {
            if (item.type === 'text' && typeof item.text === 'string')
                parts.push(item.text);
            else
                parts.push(JSON.stringify(item));
        }
        return { ok: result.isError !== true, output: parts.join('\n') || '(无输出)' };
    }
    async close() {
        this.closed = true;
        const child = this.child;
        this.child = null;
        if (!child || child.exitCode !== null)
            return;
        await new Promise((resolve) => {
            const timer = setTimeout(() => {
                child.kill('SIGKILL');
                resolve();
            }, 5000);
            child.once('exit', () => {
                clearTimeout(timer);
                resolve();
            });
            child.kill('SIGTERM');
        });
    }
}
