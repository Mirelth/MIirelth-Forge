import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CLI = fileURLToPath(new URL('../../dist/main.js', import.meta.url));

/** 只保留跑 node 需要的系统变量：宿主里的 API key / FORGE_* / 代理一律不带进子进程 */
const ENV_ALLOW = [
  'PATH', 'PATHEXT', 'SystemRoot', 'SystemDrive', 'windir', 'COMSPEC', 'ComSpec',
  'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'LANG', 'LC_ALL', 'TZ',
];

const live = new Set();

export function killLive() {
  for (const child of live) child.kill('SIGKILL');
  live.clear();
}

export function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-e2e-'));
  const home = path.join(root, 'home');
  const work = path.join(root, 'work');
  fs.mkdirSync(home);
  fs.mkdirSync(work);
  return { root, home, work };
}

export function cleanup(root) {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

export function sandboxEnv(home) {
  const env = {};
  for (const key of ENV_ALLOW) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  env.FORGE_HOME = home;
  return env;
}

/** 用编译后的 dist/main.js 起真实子进程；cwd 与 --cwd 都由调用方给临时目录 */
export function runCli(args, { home, work, input, timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: work,
      env: sandboxEnv(home),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    live.add(child);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdin.on('error', () => {}); // 子进程提前退出时忽略 EPIPE
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.once('error', (err) => {
      clearTimeout(timer);
      live.delete(child);
      reject(err);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      live.delete(child);
      resolve({ code, signal, stdout, stderr, timedOut });
    });
    child.stdin.end(input ?? '');
  });
}

export function readSessions(home) {
  const dir = path.join(home, 'sessions');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((file) => file.endsWith('.json'))
    .map((file) => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')));
}

export function sseBody(events) {
  return events.map((event) => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join('');
}

/** 回环地址上的假模型端点；记录每个请求，供断言请求体与协议细节 */
export async function startServer(respond) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const info = { method: req.method, url: req.url, headers: req.headers, body };
    requests.push(info);
    const out = await respond(info, requests.length);
    res.writeHead(out.status ?? 200, out.headers ?? { 'content-type': 'text/event-stream' });
    res.end(out.body ?? '');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}
