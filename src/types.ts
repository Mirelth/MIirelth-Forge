export type Role = 'system' | 'user' | 'assistant' | 'tool' | 'info';

export type MessageStatus = 'streaming' | 'pending' | 'running' | 'done' | 'error' | 'denied';

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface Message {
  id: string;
  role: Role;
  content: string;
  createdAt: number;
  /** assistant 发起的工具调用 */
  toolCalls?: ToolCall[];
  /** tool 结果对应的调用 id 与工具名 */
  toolCallId?: string;
  toolName?: string;
  status?: MessageStatus;
  /** 工具调用的参数摘要，UI 用 */
  detail?: string;
}

export interface Usage {
  input: number;
  output: number;
}

export interface Session {
  id: string;
  title: string;
  cwd: string;
  createdAt: number;
  updatedAt: number;
  messages: Message[];
  usage: Usage;
}

export interface Config {
  provider: string;
  baseURL: string;
  apiKey: string;
  model: string;
  maxSteps: number;
  approval: 'all' | 'writes' | 'never';
  systemPromptExtra: string;
  dataDir: string;
  cwd: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /** 只读工具无需确认 */
  readOnly: boolean;
}

export interface ToolResult {
  ok: boolean;
  output: string;
}

export type StreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'tool_call'; call: ToolCall }
  | { type: 'usage'; usage: Usage }
  | { type: 'done'; finishReason: string };

export type ApprovalAnswer = 'yes' | 'no' | 'always';

export type ApprovalMode = 'all' | 'writes' | 'never';

export interface ApprovalRequest {
  name: string;
  detail: string;
  preview: string;
}

export type AgentEvent =
  | { type: 'message'; message: Message }
  | { type: 'delta'; id: string; text: string }
  | { type: 'update'; message: Message }
  | { type: 'status'; text: string }
  | { type: 'usage'; usage: Usage }
  | { type: 'error'; text: string }
  | { type: 'done' };
