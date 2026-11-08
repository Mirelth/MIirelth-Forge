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

/** 全局 ~/.forge/mcp.json 与项目 <cwd>/.forge/mcp.json，按名字合并，项目覆盖全局 */
export function loadMcpServers(cfg: Config): Record<string, McpServerConfig> {
  const paths = mcpConfigPaths(cfg);
  return { ...readFile(paths.global), ...readFile(paths.project) };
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
