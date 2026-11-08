import { generateId } from "../util/text.js";
import { fetchWithHint, httpError, readErrorDetail, sseEvents } from "./sse.js";
import { withRetry } from "./retry.js";
function textBlocks(text) {
    return text ? [{ type: 'text', text }] : [];
}
export function toAnthropicMessages(messages) {
    const result = [];
    let pendingResults = [];
    const flushResults = () => {
        if (pendingResults.length === 0)
            return;
        result.push({ role: 'user', content: pendingResults });
        pendingResults = [];
    };
    for (const m of messages) {
        if (m.role === 'info' || m.role === 'system')
            continue;
        if (m.role === 'tool') {
            pendingResults.push({
                type: 'tool_result',
                tool_use_id: m.toolCallId ?? '',
                content: m.content || '(无输出)',
            });
            continue;
        }
        flushResults();
        if (m.role === 'assistant') {
            const blocks = textBlocks(m.content);
            for (const call of m.toolCalls ?? []) {
                blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.args });
            }
            if (blocks.length > 0)
                result.push({ role: 'assistant', content: blocks });
            continue;
        }
        if (m.content)
            result.push({ role: 'user', content: [{ type: 'text', text: m.content }] });
    }
    flushResults();
    // 缓存断点打在最后一条消息的最后一个 block 上，命中整段前缀
    const lastMessage = result.at(-1);
    if (lastMessage && Array.isArray(lastMessage.content) && lastMessage.content.length > 0) {
        const blocks = lastMessage.content;
        blocks[blocks.length - 1] = { ...blocks[blocks.length - 1], cache_control: { type: 'ephemeral' } };
    }
    return result;
}
export function buildAnthropicBody(req) {
    const body = {
        model: req.cfg.model,
        max_tokens: 8192,
        stream: true,
        system: [{ type: 'text', text: req.systemPrompt, cache_control: { type: 'ephemeral' } }],
        messages: toAnthropicMessages(req.messages),
    };
    if (req.tools.length > 0) {
        body.tools = req.tools.map((t) => ({
            name: t.name,
            description: t.description,
            input_schema: t.parameters,
        }));
    }
    return JSON.stringify(body);
}
async function request(req) {
    const url = req.cfg.baseURL.replace(/\/+$/, '') + '/messages';
    const res = await fetchWithHint(url, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            'x-api-key': req.cfg.apiKey,
            'anthropic-version': '2023-06-01',
        },
        body: buildAnthropicBody(req),
        signal: req.signal,
    }, req.cfg.apiKey);
    if (!res.ok || !res.body)
        throw httpError(res, await readErrorDetail(res));
    return res;
}
export async function* streamAnthropic(req) {
    if (!req.cfg.baseURL)
        throw new Error('未配置 baseURL。请设置 FORGE_BASE_URL 或 ~/.forge/config.json');
    const res = await withRetry(() => request(req), {
        signal: req.signal,
        onRetry: (attempt, max, reason) => req.onRetry?.(attempt, max, reason),
    });
    const calls = [];
    let current = null;
    let usage = null;
    let finishReason = 'stop';
    for await (const data of sseEvents(res.body, req.signal)) {
        let json;
        try {
            json = JSON.parse(data);
        }
        catch {
            continue;
        }
        const type = json.type;
        if (type === 'message_start') {
            const message = json.message;
            const u = message?.usage;
            if (u)
                usage = { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0 };
        }
        else if (type === 'content_block_start') {
            const block = json.content_block;
            if (block?.type === 'tool_use') {
                current = { id: String(block.id ?? ''), name: String(block.name ?? ''), json: '' };
            }
        }
        else if (type === 'content_block_delta') {
            const delta = json.delta;
            if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
                yield { type: 'text', delta: delta.text };
            }
            else if (delta?.type === 'input_json_delta' && current && typeof delta.partial_json === 'string') {
                current.json += delta.partial_json;
            }
        }
        else if (type === 'content_block_stop') {
            if (current) {
                let args = {};
                try {
                    const parsed = current.json ? JSON.parse(current.json) : {};
                    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
                        args = parsed;
                }
                catch {
                    args = { _parseError: current.json };
                }
                calls.push({ id: current.id || `call_${generateId()}`, name: current.name, args });
                current = null;
            }
        }
        else if (type === 'message_delta') {
            const delta = json.delta;
            if (typeof delta?.stop_reason === 'string')
                finishReason = delta.stop_reason;
            const u = json.usage;
            if (u && usage)
                usage = { input: usage.input, output: u.output_tokens ?? usage.output };
        }
        else if (type === 'error') {
            const error = json.error;
            throw new Error(`Anthropic 返回错误：${String(error?.message ?? data).slice(0, 400)}`);
        }
    }
    for (const call of calls)
        yield { type: 'tool_call', call };
    if (usage)
        yield { type: 'usage', usage };
    yield { type: 'done', finishReason };
}
