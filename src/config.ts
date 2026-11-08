import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { Config, ApprovalMode } from './types.ts';

export interface ConfigOverrides {
  provider?: string;
  baseURL?: string;
  model?: string;
  apiKey?: string;
  approval?: ApprovalMode;
  dataDir?: string;
  cwd?: string;
  maxSteps?: number;
  yes?: boolean;
}

interface Preset {
  baseURL: string;
  model: string;
  keyEnv?: string;
}

export const PRESETS: Record<string, Preset> = {
  openai: { baseURL: 'https://api.openai.com/v1', model: 'gpt-4o-mini', keyEnv: 'OPENAI_API_KEY' },
  deepseek: { baseURL: 'https://api.deepseek.com/v1', model: 'deepseek-chat', keyEnv: 'DEEPSEEK_API_KEY' },
  moonshot: { baseURL: 'https://api.moonshot.cn/v1', model: 'kimi-k2-0711-preview', keyEnv: 'MOONSHOT_API_KEY' },
  ollama: { baseURL: 'http://localhost:11434/v1', model: 'qwen2.5-coder:7b' },
  mock: { baseURL: '', model: 'mock-1' },
};

interface ConfigFile {
  provider?: string;
  baseURL?: string;
  model?: string;
  approval?: ApprovalMode;
  maxSteps?: number;
  systemPrompt?: string;
}

function readConfigFile(dataDir: string): ConfigFile {
  try {
    const raw = fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') return parsed as ConfigFile;
  } catch {
    // 文件不存在或格式错误都按默认配置处理
  }
  return {};
}

/** 只持久化非敏感配置；API key 永远只从环境变量读取 */
export function saveConfig(cfg: Config, patch: Partial<ConfigFile>): void {
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const file = path.join(cfg.dataDir, 'config.json');
  let current: ConfigFile = {};
  try {
    current = JSON.parse(fs.readFileSync(file, 'utf8')) as ConfigFile;
  } catch {
    current = {};
  }
  const next: ConfigFile = { ...current, ...patch };
  fs.writeFileSync(file, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
}

export function loadConfig(overrides: ConfigOverrides = {}): Config {
  const dataDir = overrides.dataDir ?? process.env.FORGE_HOME ?? path.join(os.homedir(), '.forge');
  const file = readConfigFile(dataDir);
  const env = process.env;
  const provider = overrides.provider ?? env.FORGE_PROVIDER ?? file.provider ?? 'openai';
  const preset = PRESETS[provider] ?? PRESETS.openai;
  const baseURL = overrides.baseURL ?? env.FORGE_BASE_URL ?? env.OPENAI_BASE_URL ?? file.baseURL ?? preset.baseURL;
  const model = overrides.model ?? env.FORGE_MODEL ?? file.model ?? preset.model;
  const keyFromPreset = preset.keyEnv ? env[preset.keyEnv] : undefined;
  const apiKey = overrides.apiKey ?? env.FORGE_API_KEY ?? keyFromPreset ?? env.OPENAI_API_KEY ?? '';
  const approval: ApprovalMode = overrides.yes
    ? 'never'
    : overrides.approval ?? file.approval ?? 'writes';
  return {
    provider,
    baseURL,
    apiKey,
    model,
    maxSteps: overrides.maxSteps ?? file.maxSteps ?? 24,
    approval,
    systemPromptExtra: file.systemPrompt ?? '',
    dataDir,
    cwd: overrides.cwd ?? process.cwd(),
  };
}

export function describeConfig(cfg: Config): string {
  return `${cfg.provider} / ${cfg.model}${cfg.apiKey ? '' : ' (未设置 API key)'}`;
}

export function printConfigTemplate(): string {
  return JSON.stringify(
    {
      provider: 'openai',
      baseURL: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      approval: 'writes',
      maxSteps: 24,
      systemPrompt: '',
    },
    null,
    2,
  );
}
