import type { Config, ToolDefinition, ToolResult } from '../types.ts';
import { resolveWithin } from '../util/paths.ts';
import { applyPatchTool, editFileTool, listDirTool, readFileTool, writeFileTool } from './fs.ts';
import { globTool, grepTool, repoMapTool } from './search.ts';
import { webFetchTool } from './web.ts';
import { webSearchTool } from './search_web.ts';
import { bashTool } from './shell.ts';
import { diagnosticsTool } from './lsp.ts';
import { useSkillTool } from './skills.ts';
import { GLOBAL_LOCK, withPathLocks } from './locks.ts';

const PATH_PARAM = { type: 'string', description: '相对工作目录的路径' };

/**
 * 派发本身不碰文件系统，也不单独弹授权（子 agent 内部的写操作照常询问）。
 * 合批里连续的 spawn_agent 合成一批并行派发（并发上限由池控制）；
 * 与只读/写类调用之间是屏障。子代理内部的文件写/命令走共享的路径锁/全局锁。
 */
export const SUBAGENT_TOOL: ToolDefinition = {
  name: 'spawn_agent',
  description:
    '把一段可以独立完成的子任务派给子 agent：它有独立上下文、可以自己读文件、改文件、跑命令，最后只把结论交回来。适合并行处理互不依赖的探索或改造。不要在子任务需要你逐步确认时使用。',
  readOnly: true,
  parameters: {
    type: 'object',
    properties: {
      task: { type: 'string', description: '交给子 agent 的完整任务描述，它看不到你现在的对话' },
    },
    required: ['task'],
  },
};

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: 'read_file',
    description: '读取文件内容，输出带行号。大文件请用 offset/limit 分段读取。',
    readOnly: true,
    parameters: {
      type: 'object',
      properties: {
        path: PATH_PARAM,
        offset: { type: 'integer', description: '起始行号（1 起），可选' },
        limit: { type: 'integer', description: '最多读取多少行，默认 2000' },
      },
      required: ['path'],
    },
  },
  {
    name: 'write_file',
    description: '创建或完整覆盖一个文件（自动创建父目录）。修改已有文件优先用 edit_file。',
    readOnly: false,
    parameters: {
      type: 'object',
      properties: { path: PATH_PARAM, content: { type: 'string', description: '完整文件内容' } },
      required: ['path', 'content'],
    },
  },
  {
    name: 'edit_file',
    description: '替换文件中的一段文本。old_str 需唯一；缩进有差异时会自动模糊匹配；跨多处或多文件改动请用 apply_patch。',
    readOnly: false,
    parameters: {
      type: 'object',
      properties: {
        path: PATH_PARAM,
        old_str: { type: 'string', description: '要被替换的原文' },
        new_str: { type: 'string', description: '替换后的文本' },
        replace_all: { type: 'boolean', description: '是否替换所有匹配，默认 false' },
      },
      required: ['path', 'old_str', 'new_str'],
    },
  },
  {
    name: 'apply_patch',
    description: '按 unified diff 修改文件，可一次改多处、多个文件。任一 hunk 落不了位就整体不写入。',
    readOnly: false,
    parameters: {
      type: 'object',
      properties: {
        patch: {
          type: 'string',
          description: 'unified diff 文本：`--- a/path` / `+++ b/path` / `@@ -1,3 +1,4 @@`；新增用 `*** Add File: path`，删除用 `*** Delete File: path`',
        },
      },
      required: ['patch'],
    },
  },
  {
    name: 'list_dir',
    description: '列出目录内容。',
    readOnly: true,
    parameters: {
      type: 'object',
      properties: { path: { ...PATH_PARAM, description: '相对工作目录的路径，默认 "."' } },
    },
  },
  {
    name: 'glob',
    description: '按 glob 模式查找文件，支持 * ? **，例如 "src/**/*.ts"。',
    readOnly: true,
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'glob 模式' },
        path: { ...PATH_PARAM, description: '搜索起始目录，默认 "."' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'grep',
    description: '在文件中按正则表达式搜索内容，输出 路径:行号:内容。',
    readOnly: true,
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: '正则表达式' },
        path: { ...PATH_PARAM, description: '搜索起始目录，默认 "."' },
        glob: { type: 'string', description: '文件名过滤，例如 "*.ts"' },
        limit: { type: 'integer', description: '最多输出多少条，默认 100' },
      },
      required: ['pattern'],
    },
  },
  SUBAGENT_TOOL,
  {
    name: 'use_skill',
    description: '加载一个技能的完整指令。系统提示里列出了可用技能的名称与描述；任务匹配某个技能时，先调用它加载正文再动手。技能可附带脚本/模板等资源，用 resource 参数读取。',
    readOnly: true,
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '技能名（见系统提示中的技能清单）' },
        resource: { type: 'string', description: '可选：技能附带资源的相对路径，读取该资源而不是正文' },
      },
      required: ['name'],
    },
  },
  {
    name: 'web_fetch',
    description: '抓取一个 http/https URL 并转成纯文本（HTML 会去标签）。用于看文档、看 issue。内网与回环地址会被拒绝。',
    readOnly: true,
    parameters: {
      type: 'object',
      properties: { url: { type: 'string', description: '要抓取的完整 URL' } },
      required: ['url'],
    },
  },
  {
    name: 'repo_map',
    description: '按顶层目录列出仓库结构，并给出每个文件的顶层声明。用来快速建立对陌生仓库的整体认识，比逐个 list_dir 省上下文。',
    readOnly: true,
    parameters: {
      type: 'object',
      properties: { limit: { type: 'integer', description: '最多扫描多少个文件，默认 600，上限 2000' } },
    },
  },
  {
    name: 'web_search',
    description: '搜索互联网，返回标题/链接/摘要列表。查文档、报错信息、最新资料时先用它，再用 web_fetch 读正文。默认 DuckDuckGo 免密钥；设置 BRAVE_API_KEY 或 BING_API_KEY 可换更好的后端。',
    readOnly: true,
    parameters: {
      type: 'object',
      properties: { query: { type: 'string', description: '搜索关键词' } },
      required: ['query'],
    },
  },
  {
    name: 'diagnostics',
    description: '用语言服务器（LSP）检查一个文件的编译/类型错误，返回 行:列 [级别] 信息。改完代码用它快速验证，比跑完整构建省时间。需要本机装有对应语言服务器（typescript-language-server / pyright），缺失时会给出安装提示。',
    readOnly: true,
    parameters: {
      type: 'object',
      properties: { path: PATH_PARAM },
      required: ['path'],
    },
  },
  {
    name: 'bash',
    description: '在工作目录中执行 shell 命令（用于测试、构建、git 状态等）。避免破坏性命令。平台支持时命令在 OS 级沙箱中运行：只能写工作目录与临时目录，默认断网；确需联网（装依赖、git push 等）时传 network=true。',
    readOnly: false,
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的命令' },
        timeout: { type: 'integer', description: '超时秒数，默认 120，最大 600' },
        network: { type: 'boolean', description: '允许该命令访问网络（默认 false）。仅在确实需要联网时使用' },
      },
      required: ['command'],
    },
  },
];

type Handler = (args: Record<string, unknown>, cfg: Config, signal?: AbortSignal) => ToolResult | Promise<ToolResult>;

const HANDLERS: Record<string, Handler> = {
  read_file: readFileTool,
  write_file: writeFileTool,
  edit_file: editFileTool,
  apply_patch: applyPatchTool,
  list_dir: listDirTool,
  glob: globTool,
  grep: grepTool,
  repo_map: repoMapTool,
  web_fetch: webFetchTool,
  web_search: webSearchTool,
  diagnostics: diagnosticsTool,
  use_skill: useSkillTool,
  bash: bashTool,
};

export function isReadOnlyTool(name: string): boolean {
  return TOOL_DEFINITIONS.find((t) => t.name === name)?.readOnly ?? false;
}

/**
 * 合批屏障：写类工具，以及「声明只读但可能改文件」的 spawn_agent。
 * 子 agent 派发本身免授权，但不能与同批只读调用并发——它随时可能写文件。
 */
export function isWriteBarrier(name: string): boolean {
  return !isReadOnlyTool(name) || name === 'spawn_agent';
}

/** 这次调用需要占用哪些锁；只读工具不占锁，所以能并行 */
export function lockKeysFor(name: string, args: Record<string, unknown>, cfg: Config): string[] {
  if (name === 'bash') return [GLOBAL_LOCK];
  if (name === 'write_file' || name === 'edit_file') {
    const target = typeof args.path === 'string' ? args.path : '';
    if (!target) return [GLOBAL_LOCK];
    try {
      return [resolveWithin(cfg.cwd, target)];
    } catch {
      return [GLOBAL_LOCK];
    }
  }
  // apply_patch 可能一次改多个文件，直接占全局锁
  if (name === 'apply_patch') return [GLOBAL_LOCK];
  return [];
}

export interface ExecuteToolOptions {
  /** 在拿到路径锁/全局锁之后、实际执行工具之前触发（用于建立一致的写前快照） */
  beforeRun?: () => void;
}

export async function executeTool(
  name: string,
  args: Record<string, unknown>,
  cfg: Config,
  signal?: AbortSignal,
  options?: ExecuteToolOptions,
): Promise<ToolResult> {
  if (args._parseError) return { ok: false, output: '工具参数解析失败，模型返回了非法 JSON。请重试。' };
  const handler = HANDLERS[name];
  if (!handler) return { ok: false, output: `未知工具: ${name}` };
  try {
    const keys = lockKeysFor(name, args, cfg);
    return keys.length > 0
      ? await withPathLocks(keys, async () => {
          options?.beforeRun?.();
          return handler(args, cfg, signal);
        })
      : await (() => {
          options?.beforeRun?.();
          return handler(args, cfg, signal);
        })();
  } catch (err) {
    return { ok: false, output: `工具执行失败: ${err instanceof Error ? err.message : String(err)}` };
  }
}
