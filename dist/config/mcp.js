import fs from 'node:fs';
import path from 'node:path';
function readFile(file) {
    try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!parsed || typeof parsed !== 'object')
            return {};
        const servers = parsed.servers;
        if (!servers || typeof servers !== 'object')
            return {};
        const out = {};
        for (const [name, value] of Object.entries(servers)) {
            if (!value || typeof value !== 'object')
                continue;
            const entry = value;
            if (!entry.command && !entry.url)
                continue;
            out[name] = entry;
        }
        return out;
    }
    catch {
        // 文件不存在或格式错误都当作没有配置
        return {};
    }
}
export function mcpConfigPaths(cfg) {
    return {
        global: path.join(cfg.dataDir, 'mcp.json'),
        project: path.join(cfg.cwd, '.forge', 'mcp.json'),
    };
}
/** 全局 ~/.forge/mcp.json 与项目 <cwd>/.forge/mcp.json，按名字合并，项目覆盖全局 */
export function loadMcpServers(cfg) {
    const paths = mcpConfigPaths(cfg);
    return { ...readFile(paths.global), ...readFile(paths.project) };
}
export function printMcpTemplate() {
    return JSON.stringify({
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
    }, null, 2);
}
