import type { Message, ToolDefinition } from '../types.ts';

/**
 * 粗略的 token 估算：CJK 字符按 1 token/字，其余按 4 字符/token。
 * 真实分词器不同，误差通常在 ±20% 以内——这里只用它判断「是不是快到上限了」，
 * 不作为计费依据，所以不需要精确。
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const wide =
      (code >= 0x2e80 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0x1f300 && code <= 0x1faff);
    if (wide) cjk++;
    else other++;
  }
  return Math.ceil(cjk + other / 4);
}

export function estimateMessagesTokens(messages: Message[]): number {
  let total = 0;
  for (const message of messages) {
    if (message.role === 'info') continue;
    total += estimateTokens(message.content) + 8;
    for (const call of message.toolCalls ?? []) {
      total += estimateTokens(call.name) + estimateTokens(JSON.stringify(call.args)) + 12;
    }
  }
  return total;
}

export function estimateToolsTokens(tools: ToolDefinition[]): number {
  let total = 0;
  for (const tool of tools) {
    total += estimateTokens(tool.name) + estimateTokens(tool.description) + estimateTokens(JSON.stringify(tool.parameters)) + 16;
  }
  return total;
}

/** 模型上下文预算（token）。按模型名里的关键词匹配，未命中用保守默认值。 */
const BUDGETS: Array<{ match: RegExp; tokens: number }> = [
  { match: /gemini/i, tokens: 1_000_000 },
  { match: /claude/i, tokens: 200_000 },
  { match: /gpt-4\.1|gpt-5/i, tokens: 400_000 },
  { match: /gpt-4o|o3|o4/i, tokens: 128_000 },
  { match: /deepseek/i, tokens: 128_000 },
  { match: /qwen|kimi|moonshot|glm/i, tokens: 128_000 },
];

export const DEFAULT_CONTEXT_BUDGET = 128_000;

export function contextBudget(model: string): number {
  for (const entry of BUDGETS) {
    if (entry.match.test(model)) return entry.tokens;
  }
  return DEFAULT_CONTEXT_BUDGET;
}

export interface BudgetCheck {
  used: number;
  budget: number;
  /** 占用比例 0..1 */
  ratio: number;
  shouldCompact: boolean;
  overflow: boolean;
}

export function checkBudget(used: number, budget: number): BudgetCheck {
  const ratio = budget > 0 ? used / budget : 0;
  return { used, budget, ratio, shouldCompact: ratio >= 0.8, overflow: ratio >= 0.95 };
}
