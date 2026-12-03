import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { Config, ApprovalMode } from '../types.ts';
import { PRESETS } from './presets.ts';

export interface ConfigOverrides {
  provider?: string;
  baseURL?: string;
  model?: string;
  apiKey?: string;
  approval?: ApprovalMode;
  dataDir?: string;
  cwd?: string;
  maxSteps?: number;
  maxTokens?: number;
  yes?: boolean;
}

interface ConfigFile {
  provider?: string;
  baseURL?: string;
  model?: string;
  approval?: ApprovalMode;
  maxSteps?: number;
  maxTokens?: number;
  systemPrompt?: string;
  sandbox?: boolean;
  sandboxNetwork?: boolean;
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
  // OPENAI_API_KEY 兜底只对 OpenAI 兼容协议生效：把它发给 Anthropic/Gemini 端点
  // 既是错误的鉴权，也是把密钥泄漏给第三方
  const protocol = provider === 'mock' ? 'mock' : preset.protocol;
  const genericFallback = protocol === 'openai' ? env.OPENAI_API_KEY : undefined;
  const apiKey = overrides.apiKey ?? env.FORGE_API_KEY ?? keyFromPreset ?? genericFallback ?? '';
  const approval: ApprovalMode = overrides.yes
    ? 'never'
    : overrides.approval ?? file.approval ?? 'writes';
  const envMaxTokens = env.FORGE_MAX_TOKENS ? Number(env.FORGE_MAX_TOKENS) : undefined;
  const rawMaxTokens = overrides.maxTokens ?? (Number.isFinite(envMaxTokens) ? envMaxTokens : undefined) ?? file.maxTokens;
  const maxTokens = typeof rawMaxTokens === 'number' && Number.isFinite(rawMaxTokens) && rawMaxTokens > 0
    ? Math.floor(rawMaxTokens)
    : undefined;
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
    sandbox: file.sandbox ?? true,
    sandboxNetwork: file.sandboxNetwork ?? false,
    ...(maxTokens !== undefined ? { maxTokens } : {}),
  };
}

/**
 * 明显配不上就跑不起来的情况，在开场就说清楚，
 * 而不是等第一次请求抛一个 `fetch failed`。
 */
export function configWarning(cfg: Config): string | null {
  if (cfg.protocol === 'mock' || cfg.apiKey) return null;
  const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)([:/]|$)/i.test(cfg.baseURL);
  if (local) return null;
  return `没有检测到 API key。请设置 FORGE_API_KEY（或 ${cfg.provider} 对应的环境变量），或用 --provider mock 离线体验。`;
}

export function describeConfig(cfg: Config): string {
  const protocol = cfg.protocol === 'openai' ? '' : ` [${cfg.protocol}]`;
  return `${cfg.provider}${protocol} / ${cfg.model}${cfg.apiKey ? '' : ' (未设置 API key)'}`;
}

export function printConfigTemplate(): string {
  return JSON.stringify(
    {
      provider: 'openai',
      baseURL: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      approval: 'writes',
      maxSteps: 32,
      systemPrompt: '',
    },
    null,
    2,
  );
}
