import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { PRESETS } from "./presets.js";
function readConfigFile(dataDir) {
    try {
        const raw = fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object')
            return parsed;
    }
    catch {
        // 文件不存在或格式错误都按默认配置处理
    }
    return {};
}
/** 只持久化非敏感配置；API key 永远只从环境变量读取 */
export function saveConfig(cfg, patch) {
    fs.mkdirSync(cfg.dataDir, { recursive: true });
    const file = path.join(cfg.dataDir, 'config.json');
    let current = {};
    try {
        current = JSON.parse(fs.readFileSync(file, 'utf8'));
    }
    catch {
        current = {};
    }
    const next = { ...current, ...patch };
    fs.writeFileSync(file, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
}
export function loadConfig(overrides = {}) {
    const dataDir = overrides.dataDir ?? process.env.FORGE_HOME ?? path.join(os.homedir(), '.forge');
    const file = readConfigFile(dataDir);
    const env = process.env;
    const provider = overrides.provider ?? env.FORGE_PROVIDER ?? file.provider ?? 'openai';
    const preset = PRESETS[provider] ?? PRESETS.openai;
    const baseURL = overrides.baseURL ?? env.FORGE_BASE_URL ?? env.OPENAI_BASE_URL ?? file.baseURL ?? preset.baseURL;
    const model = overrides.model ?? env.FORGE_MODEL ?? file.model ?? preset.model;
    const keyFromPreset = preset.keyEnv ? env[preset.keyEnv] : undefined;
    const apiKey = overrides.apiKey ?? env.FORGE_API_KEY ?? keyFromPreset ?? env.OPENAI_API_KEY ?? '';
    const approval = overrides.yes
        ? 'never'
        : overrides.approval ?? file.approval ?? 'writes';
    const protocol = provider === 'mock' ? 'mock' : preset.protocol;
    return {
        provider,
        protocol,
        baseURL,
        apiKey,
        model,
        maxSteps: overrides.maxSteps ?? file.maxSteps ?? 32,
        approval,
        systemPromptExtra: file.systemPrompt ?? '',
        dataDir,
        cwd: overrides.cwd ?? process.cwd(),
    };
}
/**
 * 明显配不上就跑不起来的情况，在开场就说清楚，
 * 而不是等第一次请求抛一个 `fetch failed`。
 */
export function configWarning(cfg) {
    if (cfg.protocol === 'mock' || cfg.apiKey)
        return null;
    const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)([:/]|$)/i.test(cfg.baseURL);
    if (local)
        return null;
    return `没有检测到 API key。请设置 FORGE_API_KEY（或 ${cfg.provider} 对应的环境变量），或用 --provider mock 离线体验。`;
}
export function describeConfig(cfg) {
    const protocol = cfg.protocol === 'openai' ? '' : ` [${cfg.protocol}]`;
    return `${cfg.provider}${protocol} / ${cfg.model}${cfg.apiKey ? '' : ' (未设置 API key)'}`;
}
export function printConfigTemplate() {
    return JSON.stringify({
        provider: 'openai',
        baseURL: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        approval: 'writes',
        maxSteps: 32,
        systemPrompt: '',
    }, null, 2);
}
