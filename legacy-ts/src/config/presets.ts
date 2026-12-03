import type { LlmProtocol } from '../types.ts';

export interface Preset {
  baseURL: string;
  model: string;
  protocol: LlmProtocol;
  keyEnv?: string;
}

export const PRESETS: Record<string, Preset> = {
  openai: { baseURL: 'https://api.openai.com/v1', model: 'gpt-4o-mini', protocol: 'openai', keyEnv: 'OPENAI_API_KEY' },
  anthropic: { baseURL: 'https://api.anthropic.com/v1', model: 'claude-sonnet-4-5', protocol: 'anthropic', keyEnv: 'ANTHROPIC_API_KEY' },
  gemini: { baseURL: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-2.5-pro', protocol: 'gemini', keyEnv: 'GEMINI_API_KEY' },
  deepseek: { baseURL: 'https://api.deepseek.com/v1', model: 'deepseek-chat', protocol: 'openai', keyEnv: 'DEEPSEEK_API_KEY' },
  moonshot: { baseURL: 'https://api.moonshot.cn/v1', model: 'kimi-k2-0711-preview', protocol: 'openai', keyEnv: 'MOONSHOT_API_KEY' },
  ollama: { baseURL: 'http://localhost:11434/v1', model: 'qwen2.5-coder:7b', protocol: 'openai' },
  mock: { baseURL: '', model: 'mock-1', protocol: 'mock' },
};
