import type { Config, Session } from '../types.ts';
import type { AgentContext } from '../agent/loop.ts';
import { runTurn } from '../agent/loop.ts';
import { ApprovalPolicy } from '../agent/approval.ts';
import { SnapshotStore } from '../agent/snapshot.ts';
import { SubagentPool } from '../agent/subagent.ts';
import { McpRegistry } from '../tools/mcp/registry.ts';
import { saveSession } from '../session/session.ts';

export async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

/** 非交互执行一次提问，结果写 stdout，工具与错误写 stderr */
export async function runOnce(cfg: Config, session: Session, prompt: string): Promise<void> {
  const abort = new AbortController();
  const onSigint = (): void => abort.abort();
  process.on('SIGINT', onSigint);
  const approval = new ApprovalPolicy(cfg.approval);
  const mcp = await McpRegistry.create(cfg, (text) => process.stderr.write(`[mcp] ${text}\n`));
  const pool = new SubagentPool({
    cfg,
    approval,
    signal: abort.signal,
    emit: (event) => {
      if (event.type === 'subagent') {
        process.stderr.write(`[subagent #${event.activity.index}] ${event.activity.status} ${event.activity.toolCount} 个工具\n`);
      }
    },
    confirm: async (request, label) => {
      process.stderr.write(`[denied] ${label} 请求 ${request.name}，非交互模式需要 --yes\n`);
      return 'no';
    },
  });
  const ctx: AgentContext = {
    cfg,
    session,
    signal: abort.signal,
    emit: (event) => {
      if (event.type === 'delta') process.stdout.write(event.text);
      else if (event.type === 'message' && event.message.role === 'tool') {
        process.stderr.write(`[tool] ${event.message.toolName ?? ''} ${event.message.detail ?? ''}\n`);
      } else if (event.type === 'error') {
        process.stderr.write(`[error] ${event.text}\n`);
      }
    },
    approval,
    snapshots: new SnapshotStore(cfg.cwd, cfg.dataDir, session.id),
    subagents: pool,
    mcp,
    confirm: async (request) => {
      if (cfg.approval === 'never') {
        process.stderr.write(`[auto-approved] ${request.name}: ${request.detail}\n`);
        return 'yes';
      }
      process.stderr.write(`[denied] 非交互模式拒绝 ${request.name}，需要自动授权请加 --yes\n`);
      return 'no';
    },
    onSave: () => saveSession(cfg.dataDir, session),
  };
  try {
    await runTurn(prompt, ctx);
    process.stdout.write('\n');
  } finally {
    process.removeListener('SIGINT', onSigint);
    await mcp.close();
    saveSession(cfg.dataDir, session);
  }
}
