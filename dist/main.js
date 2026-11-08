#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { configWarning, loadConfig, printConfigTemplate, saveConfig } from "./config/config.js";
import { createSession, latestSession, listSessions, loadSession } from "./session/session.js";
import { TUI } from "./tui/tui.js";
import { HELP, parseArgs } from "./cli/args.js";
import { runOnce, readStdin } from "./cli/noninteractive.js";
import { selftest } from "./cli/selftest.js";
function interactivePrecheck() {
    return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}
async function main() {
    let cli;
    try {
        cli = parseArgs(process.argv.slice(2));
    }
    catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        console.error('输入 forge --help 查看用法');
        process.exitCode = 1;
        return;
    }
    if (cli.help) {
        console.log(HELP);
        return;
    }
    if (cli.version) {
        console.log('forge 0.2.0');
        return;
    }
    if (cli.selftest) {
        await selftest();
        return;
    }
    const cfg = loadConfig(cli.overrides);
    if (cli.overrides.cwd) {
        try {
            process.chdir(cfg.cwd);
            cfg.cwd = process.cwd();
        }
        catch (err) {
            console.error(`无法进入工作目录 ${cfg.cwd}: ${err instanceof Error ? err.message : String(err)}`);
            process.exitCode = 1;
            return;
        }
    }
    if (cli.initConfig) {
        fs.mkdirSync(cfg.dataDir, { recursive: true });
        saveConfig(cfg, {});
        const file = path.join(cfg.dataDir, 'config.json');
        fs.writeFileSync(file, printConfigTemplate() + '\n', { mode: 0o600 });
        console.log(`已写入 ${file}\n请通过环境变量设置 API 密钥，不要把密钥写进配置文件。`);
        return;
    }
    if (cli.list) {
        const items = listSessions(cfg.dataDir, cfg.cwd);
        if (items.length === 0)
            console.log('暂无会话');
        for (const s of items)
            console.log(`${s.id}\t${new Date(s.updatedAt).toLocaleString()}\t${s.title}`);
        return;
    }
    const warning = configWarning(cfg);
    if (warning && !interactivePrecheck())
        console.error(`[warn] ${warning}`);
    let session = null;
    if (cli.sessionId)
        session = loadSession(cfg.dataDir, cli.sessionId);
    else if (cli.continueSession)
        session = latestSession(cfg.dataDir, cfg.cwd);
    if (!session)
        session = createSession(cfg.cwd);
    const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY) && !cli.print;
    let prompt = cli.prompt;
    if (!prompt && !process.stdin.isTTY)
        prompt = (await readStdin()).trim() || undefined;
    if (interactive) {
        const tui = new TUI(cfg, session, () => process.exit(0), prompt);
        process.on('exit', () => tui.cleanup());
        process.on('SIGTERM', () => { tui.cleanup(); process.exit(0); });
        tui.start();
        return;
    }
    if (!prompt) {
        console.error('非交互模式需要问题文本。用法见 forge --help');
        process.exitCode = 1;
        return;
    }
    await runOnce(cfg, session, prompt);
}
await main();
