import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '../types.ts';

/** 一个 MCP 服务器：要么是本地进程（command），要么是远程端点（url） */
export interface McpServerConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  /** 默认不信任：MCP 工具一律需要授权；设为 read 表示它自报的工具都是只读 */
  trust?: 'read' | 'all';
}

interface McpFile {
  servers?: Record<string, McpServerConfig>;
}

function readFile(file: string): Record<string, McpServerConfig> {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return {};
    const servers = (parsed as McpFile).servers;
    if (!servers || typeof servers !== 'object') return {};
    const out: Record<string, McpServerConfig> = {};
    for (const [name, value] of Object.entries(servers)) {
      if (!value || typeof value !== 'object') continue;
      const entry = value as McpServerConfig;
      if (!entry.command && !entry.url) continue;
      out[name] = entry;
    }
    return out;
  } catch {
    // 文件不存在或格式错误都当作没有配置
    return {};
  }
}

export function mcpConfigPaths(cfg: Config): { global: string; project: string } {
  return {
    global: path.join(cfg.dataDir, 'mcp.json'),
    project: path.join(cfg.cwd, '.forge', 'mcp.json'),
  };
}

/**
 * 项目级 MCP 配置来自仓库，启动服务器等于执行仓库给的任意命令，
 * 因此首次使用必须显式信任；内容变更后信任失效。信任记录只覆盖 mcp.json 本身。
 */
function trustFile(cfg: Config): string {
  return path.join(cfg.dataDir, 'trusted-mcp.json');
}

function readTrust(cfg: Config): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(trustFile(cfg), 'utf8'));
    if (parsed && typeof parsed === 'object') return parsed as Record<string, string>;
  } catch {
    // 没有信任记录
  }
  return {};
}

/** 项目 mcp.json 的绝对路径 → 内容哈希；内容一变，旧信任自动失效 */
function trustKey(cfg: Config): string {
  let real = mcpConfigPaths(cfg).project;
  try {
    real = fs.realpathSync(real);
  } catch {
    // 文件不存在时用原路径
  }
  return path.resolve(real);
}

export function projectMcpHash(cfg: Config): string | null {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(mcpConfigPaths(cfg).project)).digest('hex');
  } catch {
    return null;
  }
}

export function projectMcpTrusted(cfg: Config): boolean {
  const hash = projectMcpHash(cfg);
  if (hash === null) return true; // 没有项目级配置就没有信任问题
  return readTrust(cfg)[trustKey(cfg)] === hash;
}

/** 用户确认后调用：记住当前内容的哈希 */
export function trustProjectMcp(cfg: Config): boolean {
  const hash = projectMcpHash(cfg);
  if (hash === null) return false;
  const trust = readTrust(cfg);
  trust[trustKey(cfg)] = hash;
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  fs.writeFileSync(trustFile(cfg), JSON.stringify(trust, null, 2) + '\n', { mode: 0o600 });
  return true;
}

/** 有未信任的项目级 MCP 服务器时返回待确认说明，否则 null */
export function pendingProjectMcp(cfg: Config): string | null {
  if (projectMcpTrusted(cfg)) return null;
  const entries = Object.entries(readFile(mcpConfigPaths(cfg).project));
  if (entries.length === 0) return null;
  const lines = entries.map(([name, entry]) =>
    entry.command ? `  ${name}: ${[entry.command, ...(entry.args ?? [])].join(' ')}` : `  ${name}: ${entry.url}`,
  );
  return `项目 .forge/mcp.json 定义了 ${entries.length} 个 MCP 服务器（来自仓库，连接时会执行任意命令）：\n${lines.join('\n')}`;
}

/** 全局 ~/.forge/mcp.json 与项目 <cwd>/.forge/mcp.json，按名字合并，项目覆盖全局；未信任的项目级配置不加载 */
export function loadMcpServers(cfg: Config): Record<string, McpServerConfig> {
  const paths = mcpConfigPaths(cfg);
  const global = readFile(paths.global);
  if (!projectMcpTrusted(cfg)) return global;
  return { ...global, ...readFile(paths.project) };
}

export function printMcpTemplate(): string {
  return JSON.stringify(
    {
      servers: {
        filesystem: {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-filesystem', '.'],
        },
        remote: {
          url: 'https://example.com/mcp',
          headers: { authorization: 'Bearer <token>' },
        },
      },
    },
    null,
    2,
  );
}
