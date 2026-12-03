export type Role = 'system' | 'user' | 'assistant' | 'tool' | 'info';

export type MessageStatus = 'streaming' | 'pending' | 'running' | 'done' | 'error' | 'denied' | 'cancelled' | 'skipped';

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  /** Gemini 思考模式下回传的推理签名，多轮工具调用必须原样保留 */
  thoughtSignature?: string;
}

export interface Message {
  id: string;
  role: Role;
  content: string;
  createdAt: number;
  /** 推理模型输出的思考过程（不直接计入最终回答文本，按协议按需回传） */
  reasoning?: string;
  /** Anthropic extended thinking 签名，回传 thinking block 时需要 */
  thinkingSignature?: string;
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
  /** 上一轮回答被长度上限截断时留下的提示，下一次请求的 system 里追加一次后清空 */
  pendingNote?: string;
}

/** 协议族：决定用哪个适配器说话，与 provider 品牌解耦 */
export type LlmProtocol = 'openai' | 'anthropic' | 'gemini' | 'mock';

export interface Config {
  provider: string;
  protocol: LlmProtocol;
  baseURL: string;
  apiKey: string;
  model: string;
  maxSteps: number;
  approval: 'all' | 'writes' | 'never';
  systemPromptExtra: string;
  dataDir: string;
  cwd: string;
  /** bash 命令是否包进 OS 级沙箱（机制可用时）；默认开 */
  sandbox: boolean;
  /** 沙箱内是否允许命令访问网络；默认禁止，需要联网的命令显式放行 */
  sandboxNetwork: boolean;
  /** 可选输出 token 上限（未配置时各协议使用安全默认值） */
  maxTokens?: number;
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
  /** 被用户取消（而不是出错），UI 用不同图标 */
  cancelled?: boolean;
}

export type StreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'reasoning'; delta: string; signature?: string }
  | { type: 'tool_call'; call: ToolCall }
  | { type: 'usage'; usage: Usage }
  | { type: 'done'; finishReason: string };

export type ApprovalAnswer = 'yes' | 'no' | 'always';

export type ApprovalMode = 'all' | 'writes' | 'never';

export interface ApprovalRequest {
  name: string;
  detail: string;
  preview: string;
  /** 按 a 之后会被记住的规则，例如 `bash:git status*` */
  rule: string;
}

export interface SubagentActivity {
  id: string;
  /** 展示用的序号 */
  index: number;
  task: string;
  status: 'running' | 'done' | 'error' | 'cancelled';
  toolCount: number;
  startedAt: number;
  finishedAt?: number;
  /** 展开时显示的工具调用摘要 */
  log: string[];
  result?: string;
}

export type AgentEvent =
  | { type: 'message'; message: Message }
  | { type: 'delta'; id: string; text: string }
  | { type: 'update'; message: Message }
  | { type: 'status'; text: string }
  | { type: 'usage'; usage: Usage }
  | { type: 'error'; text: string }
  | { type: 'subagent'; activity: SubagentActivity }
  | { type: 'done' };
