import fs from 'node:fs';
import path from 'node:path';
export const BUILTIN_COMMANDS = [
    { name: 'help', description: '显示帮助与快捷键', usage: '', source: 'builtin' },
    { name: 'commands', description: '列出全部命令（含自定义）', usage: '', source: 'builtin' },
    { name: 'new', description: '新建会话', usage: '', source: 'builtin' },
    { name: 'clear', description: '清空当前会话', usage: '', source: 'builtin' },
    { name: 'sessions', description: '列出本项目的会话', usage: '', source: 'builtin' },
    { name: 'resume', description: '恢复会话（默认最近一次）', usage: '[id]', source: 'builtin' },
    { name: 'compact', description: '压缩上下文，保留最近消息', usage: '', source: 'builtin' },
    { name: 'cost', description: '查看 token 用量', usage: '', source: 'builtin' },
    { name: 'allow', description: '查看或新增本会话授权规则', usage: '[工具:模式]', source: 'builtin' },
    { name: 'deny', description: '撤销本会话的授权规则', usage: '<工具:模式>', source: 'builtin' },
    { name: 'undo', description: '回到改动前的快照', usage: '[编号]', source: 'builtin' },
    { name: 'checkpoints', description: '列出本会话的快照', usage: '', source: 'builtin' },
    { name: 'mcp', description: '查看 MCP 服务器连接状态', usage: '', source: 'builtin' },
    { name: 'model', description: '查看或切换模型', usage: '[名称]', source: 'builtin' },
    { name: 'provider', description: '切换服务商', usage: '<名称>', source: 'builtin' },
    { name: 'config', description: '查看当前配置（脱敏）', usage: '', source: 'builtin' },
    { name: 'init', description: '生成 AGENTS.md 项目约定模板', usage: '', source: 'builtin' },
    { name: 'diff', description: '查看当前 git 改动', usage: '', source: 'builtin' },
    { name: 'export', description: '把会话导出为 Markdown', usage: '[文件]', source: 'builtin' },
    { name: 'reload', description: '重新加载自定义命令', usage: '', source: 'builtin' },
    { name: '!', description: '直接执行 shell 命令，不经过模型', usage: '<命令>', source: 'builtin' },
    { name: 'quit', description: '退出 Forge', usage: '', source: 'builtin' },
];
export function isBuiltin(name) {
    const lower = name.toLowerCase();
    return BUILTIN_COMMANDS.some((c) => c.name === lower) || ['?', 'q', 'exit'].includes(lower);
}
/** 全局 ~/.forge/commands/*.md 与项目 <cwd>/.forge/commands/*.md，项目级同名覆盖 */
export function loadCustomCommands(cfg) {
    const sources = [
        { dir: path.join(cfg.dataDir, 'commands'), source: 'global' },
        { dir: path.join(cfg.cwd, '.forge', 'commands'), source: 'project' },
    ];
    const map = new Map();
    for (const { dir, source } of sources) {
        let files = [];
        try {
            files = fs.readdirSync(dir).filter((f) => f.endsWith('.md'));
        }
        catch {
            continue;
        }
        for (const file of files) {
            const name = file.slice(0, -3).toLowerCase();
            if (!/^[a-z0-9][a-z0-9_-]*$/.test(name))
                continue;
            try {
                const raw = fs.readFileSync(path.join(dir, file), 'utf8').trim();
                if (!raw)
                    continue;
                const lines = raw.split('\n');
                let description = `自定义命令（${source === 'project' ? '项目' : '全局'}）`;
                let body = raw;
                if (lines[0].startsWith('> ')) {
                    description = lines[0].slice(2).trim() || description;
                    body = lines.slice(1).join('\n').trim();
                }
                map.set(name, {
                    name,
                    description,
                    usage: body.includes('$ARGUMENTS') ? '<参数>' : '',
                    source,
                    prompt: body,
                });
            }
            catch {
                // 跳过不可读的命令文件
            }
        }
    }
    return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
}
export function allCommands(cfg) {
    return [...BUILTIN_COMMANDS, ...loadCustomCommands(cfg)];
}
export function renderPrompt(template, args) {
    return template.replaceAll('$ARGUMENTS', args).replaceAll('$1', args).trim();
}
export function commandListText(commands) {
    return commands
        .map((c) => {
        const label = `/${c.name}${c.usage ? ' ' + c.usage : ''}`;
        const tag = c.source === 'builtin' ? '' : c.source === 'project' ? '  [项目]' : '  [全局]';
        return `  ${label.padEnd(24)}${c.description}${tag}`;
    })
        .join('\n');
}
