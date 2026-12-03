import type { Config, ToolDefinition, ToolResult } from '../../types.ts';
import { loadMcpServers, pendingProjectMcp, type McpServerConfig } from '../../config/mcp.ts';
import { McpClient, type McpTool } from './client.ts';

export interface McpServerState {
  name: string;
  client: McpClient;
  config: McpServerConfig;
  tools: McpTool[];
  /** 最近 60 秒内重启过几次 */
  restarts: number[];
  lastRestartAt: number;
}

const MAX_RESTARTS = 3;
const RESTART_WINDOW_MS = 60_000;

function safeName(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/g, '_');
}

function toolId(server: string, tool: string): string {
  return `mcp__${safeName(server)}__${tool}`;
}

/**
 * 所有 MCP 服务器的集合：启动时握手 + 拉工具列表，把外部工具桥接成普通工具定义。
 * 崩溃后按退避重启，60 秒内最多 3 次；超过就不再自动重启，等用户处理。
 */
export class McpRegistry {
  private readonly servers: McpServerState[] = [];

  static async create(
    cfg: Config,
    onStatus?: (text: string) => void,
    only?: string[],
  ): Promise<McpRegistry> {
    const registry = new McpRegistry();
    // 未信任的项目级配置已在 loadMcpServers 里过滤，这里只把跳过原因透出给非交互 stderr / TUI 状态
    if (pendingProjectMcp(cfg)) onStatus?.('项目级 MCP 配置未获信任，已跳过（在 TUI 中用 /mcp-trust 确认）。');
    const servers = loadMcpServers(cfg);
    const names = Object.keys(servers).filter((name) => !only || only.includes(name));
    if (names.length === 0) return registry;

    await Promise.all(names.map(async (name) => {
      const config = servers[name];
      const state: McpServerState = { name, config, client: new McpClient(name, config), tools: [], restarts: [], lastRestartAt: 0 };
      try {
        await state.client.connect();
        state.tools = await state.client.listTools();
        registry.servers.push(state);
        onStatus?.(`MCP ${name} 已连接（${state.tools.length} 个工具）`);
      } catch (err) {
        onStatus?.(`MCP ${name} 连接失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }));
    return registry;
  }

  get count(): number {
    return this.servers.length;
  }

  toolDefinitions(): ToolDefinition[] {
    const out: ToolDefinition[] = [];
    for (const state of this.servers) {
      for (const tool of state.tools) {
        out.push({
          name: toolId(state.name, tool.name),
          description: `[MCP ${state.name}] ${tool.description ?? tool.name}`,
          // 外部工具默认不可信：一律走授权
          readOnly: state.config.trust === 'read',
          parameters: (tool.inputSchema as Record<string, unknown>) ?? { type: 'object', properties: {} },
        });
      }
    }
    return out;
  }

  private find(toolName: string): { state: McpServerState; tool: McpTool } | null {
    for (const state of this.servers) {
      for (const tool of state.tools) {
        if (toolId(state.name, tool.name) === toolName) return { state, tool };
      }
    }
    return null;
  }

  async call(toolName: string, args: Record<string, unknown>): Promise<ToolResult> {
    const target = this.find(toolName);
    if (!target) return { ok: false, output: `未知的 MCP 工具：${toolName}` };
    try {
      const result = await target.state.client.callTool(target.tool.name, args);
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const revived = await this.restart(target.state);
      if (!revived) return { ok: false, output: `MCP ${target.state.name} 调用失败：${message}` };
      try {
        const retry = await target.state.client.callTool(target.tool.name, args);
        return retry;
      } catch (retryErr) {
        return { ok: false, output: `MCP ${target.state.name} 重启后仍然失败：${retryErr instanceof Error ? retryErr.message : String(retryErr)}` };
      }
    }
  }

  private async restart(state: McpServerState): Promise<boolean> {
    const now = Date.now();
    state.restarts = state.restarts.filter((at) => now - at < RESTART_WINDOW_MS);
    if (state.restarts.length >= MAX_RESTARTS) return false;
    state.restarts.push(now);
    state.lastRestartAt = now;
    const delay = 1000 * 2 ** (state.restarts.length - 1);
    await new Promise((resolve) => setTimeout(resolve, delay));
    await state.client.close().catch(() => {});
    const client = new McpClient(state.name, state.config);
    try {
      await client.connect();
      const tools = await client.listTools();
      state.client = client;
      state.tools = tools;
      return true;
    } catch {
      // 新客户端握手/列表失败也要清理，否则每次重启失败都泄漏一个进程
      await client.close().catch(() => {});
      return false;
    }
  }

  async close(): Promise<void> {
    await Promise.all(this.servers.map((state) => state.client.close()));
    this.servers.length = 0;
  }
}
