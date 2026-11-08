import type { StreamEvent, ToolCall } from '../types.ts';
import { generateId, sleep } from '../util/text.ts';
import type { ChatRequest } from './index.ts';

async function* emitText(text: string, signal?: AbortSignal): AsyncGenerator<StreamEvent> {
  const chunks = text.match(/.{1,12}/gs) ?? [];
  for (const chunk of chunks) {
    if (signal?.aborted) throw new Error('已取消');
    await sleep(12);
    yield { type: 'text', delta: chunk };
  }
}

/** 内置离线模型：不联网也能完整演示流式输出与工具调用链路 */
export async function* streamMock(req: ChatRequest): AsyncGenerator<StreamEvent> {
  const lastUser = [...req.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
  const lastTool = [...req.messages].reverse().find((m) => m.role === 'tool');
  if (req.tools.length === 0) {
    yield* emitText('这是离线 mock 模型生成的会话摘要，用于压缩上下文。', req.signal);
    yield { type: 'usage', usage: { input: 0, output: 0 } };
    yield { type: 'done', finishReason: 'stop' };
    return;
  }
  if (lastTool) {
    yield* emitText(
      `已完成检查。工具返回了 ${lastTool.content.split('\n').length} 行信息，这是本地 mock 模型的演示回复（未调用任何真实模型）。\n\n可以输入 /help 查看命令，或配置 FORGE_API_KEY 接入真实模型。`,
      req.signal,
    );
    yield { type: 'usage', usage: { input: 128, output: 64 } };
    yield { type: 'done', finishReason: 'stop' };
    return;
  }

  yield* emitText('我先在项目里看一下，再回答。\n', req.signal);
  let call: ToolCall;
  const canSpawn = req.tools.some((t) => t.name === 'spawn_agent');
  if (canSpawn && /子\s*agent|spawn|并行|parallel/i.test(lastUser)) {
    call = {
      id: 'call_' + generateId(),
      name: 'spawn_agent',
      args: { task: '请读取 package.json 并报告项目名字' },
    };
  } else if (/写入|创建文件|selftest|write/i.test(lastUser)) {
    call = { id: 'call_' + generateId(), name: 'write_file', args: { path: 'forge-selftest.txt', content: 'hello from forge\n' } };
  } else if (/读取|查看文件|read/i.test(lastUser)) {
    call = { id: 'call_' + generateId(), name: 'read_file', args: { path: 'package.json' } };
  } else if (/运行|命令|bash|run/i.test(lastUser)) {
    call = { id: 'call_' + generateId(), name: 'bash', args: { command: 'node -v' } };
  } else {
    call = { id: 'call_' + generateId(), name: 'list_dir', args: { path: '.' } };
  }
  yield { type: 'tool_call', call };
  yield { type: 'usage', usage: { input: 96, output: 32 } };
  yield { type: 'done', finishReason: 'tool_calls' };
}
