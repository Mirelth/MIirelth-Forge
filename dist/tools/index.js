import { resolveWithin } from "../util/paths.js";
import { applyPatchTool, editFileTool, listDirTool, readFileTool, writeFileTool } from "./fs.js";
import { globTool, grepTool, repoMapTool } from "./search.js";
import { webFetchTool } from "./web.js";
import { bashTool } from "./shell.js";
import { GLOBAL_LOCK, withPathLocks } from "./locks.js";
const PATH_PARAM = { type: 'string', description: '相对工作目录的路径' };
/** 它本身不碰文件系统；子 agent 的写操作会走同一套授权与快照 */
export const SUBAGENT_TOOL = {
    name: 'spawn_agent',
    description: '把一段可以独立完成的子任务派给子 agent：它有独立上下文、可以自己读文件、改文件、跑命令，最后只把结论交回来。适合并行处理互不依赖的探索或改造。不要在子任务需要你逐步确认时使用。',
    readOnly: true,
    parameters: {
        type: 'object',
        properties: {
            task: { type: 'string', description: '交给子 agent 的完整任务描述，它看不到你现在的对话' },
        },
        required: ['task'],
    },
};
export const TOOL_DEFINITIONS = [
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
        name: 'bash',
        description: '在工作目录中执行 shell 命令（用于测试、构建、git 状态等）。避免破坏性命令。',
        readOnly: false,
        parameters: {
            type: 'object',
            properties: {
                command: { type: 'string', description: '要执行的命令' },
                timeout: { type: 'integer', description: '超时秒数，默认 120，最大 600' },
            },
            required: ['command'],
        },
    },
];
const HANDLERS = {
    read_file: readFileTool,
    write_file: writeFileTool,
    edit_file: editFileTool,
    apply_patch: applyPatchTool,
    list_dir: listDirTool,
    glob: globTool,
    grep: grepTool,
    repo_map: repoMapTool,
    web_fetch: webFetchTool,
    bash: bashTool,
};
export function isReadOnlyTool(name) {
    return TOOL_DEFINITIONS.find((t) => t.name === name)?.readOnly ?? false;
}
/** 这次调用需要占用哪些锁；只读工具不占锁，所以能并行 */
export function lockKeysFor(name, args, cfg) {
    if (name === 'bash')
        return [GLOBAL_LOCK];
    if (name === 'write_file' || name === 'edit_file') {
        const target = typeof args.path === 'string' ? args.path : '';
        if (!target)
            return [GLOBAL_LOCK];
        try {
            return [resolveWithin(cfg.cwd, target)];
        }
        catch {
            return [GLOBAL_LOCK];
        }
    }
    // apply_patch 可能一次改多个文件，直接占全局锁
    if (name === 'apply_patch')
        return [GLOBAL_LOCK];
    return [];
}
export async function executeTool(name, args, cfg, signal) {
    if (args._parseError)
        return { ok: false, output: '工具参数解析失败，模型返回了非法 JSON。请重试。' };
    const handler = HANDLERS[name];
    if (!handler)
        return { ok: false, output: `未知工具: ${name}` };
    try {
        const keys = lockKeysFor(name, args, cfg);
        return keys.length > 0
            ? await withPathLocks(keys, async () => handler(args, cfg, signal))
            : await handler(args, cfg, signal);
    }
    catch (err) {
        return { ok: false, output: `工具执行失败: ${err instanceof Error ? err.message : String(err)}` };
    }
}
