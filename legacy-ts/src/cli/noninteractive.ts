import type { Config, Session } from '../types.ts';
import type { AgentContext } from '../agent/loop.ts';
import { runTurn } from '../agent/loop.ts';
import { ApprovalPolicy } from '../agent/approval.ts';
import { SnapshotStore } from '../agent/snapshot.ts';
import { SubagentPool } from '../agent/subagent.ts';
import { McpRegistry } from '../tools/mcp/registry.ts';
import { disposeAllLsp } from '../tools/lsp.ts';
import { SessionSaver } from '../session/session.ts';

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
  const snapshots = new SnapshotStore(cfg.cwd, cfg.dataDir, session.id);
  const mcp = await McpRegistry.create(cfg, (text) => process.stderr.write(`[mcp] ${text}\n`));
  const pool = new SubagentPool({
    cfg,
    approval,
    snapshots,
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
  let hadError = false;
  const saver = new SessionSaver(cfg.dataDir, () => session);
  const ctx: AgentContext = {
    cfg,
    session,
    signal: abort.signal,
    emit: (event) => {
      if (event.type === 'delta') process.stdout.write(event.text);
      else if (event.type === 'message' && event.message.role === 'tool') {
        process.stderr.write(`[tool] ${event.message.toolName ?? ''} ${event.message.detail ?? ''}\n`);
      } else if (event.type === 'error') {
        hadError = true;
        process.stderr.write(`[error] ${event.text}\n`);
      }
    },
    approval,
    snapshots,
    subagents: pool,
    mcp,
    // never 模式（--yes）下 needs() 恒为 false，不会走到这里；
    // 其余模式没有交互界面，一律拒绝并提示加 --yes
    confirm: async (request) => {
      process.stderr.write(`[denied] 非交互模式拒绝 ${request.name}，需要自动授权请加 --yes\n`);
      return 'no';
    },
    onSave: () => saver.schedule(),
  };
  try {
    await runTurn(prompt, ctx);
    process.stdout.write('\n');
    if (hadError) process.exitCode = 1;
  } finally {
    process.removeListener('SIGINT', onSigint);
    await mcp.close();
    await disposeAllLsp();
    saver.flush(true);
  }
}
