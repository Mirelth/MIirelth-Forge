/** 三家协议的流式响应都是 `data: <json>` 行；这里只做分帧，解析留给各自适配器 */
export async function* sseEvents(
  body: AsyncIterable<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body) {
    if (signal?.aborted) throw new Error('已取消');
    buffer += decoder.decode(chunk, { stream: true });
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      const line = buffer.slice(0, newline).replace(/\r$/, '');
      buffer = buffer.slice(newline + 1);
      if (line.startsWith('data:')) {
        const data = line.slice(5).trim();
        if (data && data !== '[DONE]') yield data;
      }
      newline = buffer.indexOf('\n');
    }
  }
}

import { parseRetryAfter, type LlmHttpError } from './retry.ts';

/** 统一的错误形状：带 status 与 Retry-After 供重试层判断 */
export function httpError(res: Response, detail: string): LlmHttpError {
  const err = new Error(`LLM 请求失败 (HTTP ${res.status}): ${detail || res.statusText}`) as LlmHttpError;
  err.status = res.status;
  const after = parseRetryAfter(res.headers.get('retry-after'));
  if (after !== null) err.retryAfterMs = after;
  return err;
}

/** 连接层的失败给一句人话，而不是裸的 `fetch failed` */
export async function fetchWithHint(url: string, init: RequestInit, apiKey: string): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (err) {
    const error = err as Error;
    if (error.name === 'AbortError' || error.name === 'TimeoutError') throw new Error('已取消');
    const hint = apiKey ? '' : '（没有检测到 API key，请设置 FORGE_API_KEY 或对应服务商的环境变量）';
    throw new Error(`无法连接 ${url}：${error.message}${hint}`);
  }
}

export async function readErrorDetail(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 600).replace(/sk-[\w-]{8,}/g, 'sk-***');
  } catch {
    return '无法读取响应';
  }
}
