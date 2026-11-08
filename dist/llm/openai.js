import { generateId } from "../util/text.js";
import { fetchWithHint, httpError, readErrorDetail, sseEvents } from "./sse.js";
import { withRetry } from "./retry.js";
export function toApiMessages(systemPrompt, messages) {
    const result = [{ role: 'system', content: systemPrompt }];
    for (const m of messages) {
        if (m.role === 'info')
            continue;
        if (m.role === 'tool') {
            result.push({ role: 'tool', tool_call_id: m.toolCallId ?? '', content: m.content });
        }
        else if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
            result.push({
                role: 'assistant',
                content: m.content || '',
                tool_calls: m.toolCalls.map((c) => ({
                    id: c.id,
                    type: 'function',
                    function: { name: c.name, arguments: JSON.stringify(c.args) },
                })),
            });
        }
        else if (m.content) {
            result.push({ role: m.role, content: m.content });
        }
    }
    return result;
}
function buildBody(req, minimal) {
    const body = {
        model: req.cfg.model,
        messages: toApiMessages(req.systemPrompt, req.messages),
        stream: true,
    };
    if (req.tools.length > 0) {
        body.tools = req.tools.map((t) => ({
            type: 'function',
            function: { name: t.name, description: t.description, parameters: t.parameters },
        }));
        body.tool_choice = 'auto';
    }
    if (!minimal) {
        body.temperature = 0.2;
        body.stream_options = { include_usage: true };
    }
    return JSON.stringify(body);
}
async function request(req, minimal) {
    const url = req.cfg.baseURL.replace(/\/+$/, '') + '/chat/completions';
    const headers = { 'content-type': 'application/json' };
    if (req.cfg.apiKey)
        headers.authorization = `Bearer ${req.cfg.apiKey}`;
    const res = await fetchWithHint(url, { method: 'POST', headers, body: buildBody(req, minimal), signal: req.signal }, req.cfg.apiKey);
    if (!res.ok || !res.body)
        throw httpError(res, await readErrorDetail(res));
    return res;
}
function finishCalls(calls) {
    return [...calls.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([index, c]) => {
        let args = {};
        try {
            const parsed = c.args ? JSON.parse(c.args) : {};
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
                args = parsed;
        }
        catch {
            args = { _parseError: c.args };
        }
        return { id: c.id || `call_${index}_${generateId()}`, name: c.name, args };
    });
}
export async function* streamOpenAI(req) {
    if (!req.cfg.baseURL)
        throw new Error('未配置 baseURL。请设置 FORGE_BASE_URL 或 ~/.forge/config.json');
    // 部分网关不支持 stream_options / temperature，400 时降级重发一次最小请求体
    const retryOpts = {
        signal: req.signal,
        onRetry: (attempt, max, reason) => req.onRetry?.(attempt, max, reason),
    };
    let res = await withRetry(() => request(req, false), retryOpts).catch((err) => {
        if (err.status === 400)
            return null;
        throw err;
    });
    if (!res)
        res = await request(req, true);
    let finishReason = 'stop';
    let usage = null;
    const calls = new Map();
    for await (const data of sseEvents(res.body, req.signal)) {
        let json;
        try {
            json = JSON.parse(data);
        }
        catch {
            continue;
        }
        if (json.usage && typeof json.usage === 'object') {
            const u = json.usage;
            usage = { input: u.prompt_tokens ?? 0, output: u.completion_tokens ?? 0 };
        }
        const choices = json.choices;
        const choice = choices?.[0];
        if (!choice)
            continue;
        if (typeof choice.finish_reason === 'string')
            finishReason = choice.finish_reason;
        const delta = choice.delta;
        if (!delta)
            continue;
        if (typeof delta.content === 'string' && delta.content) {
            yield { type: 'text', delta: delta.content };
        }
        const deltas = delta.tool_calls;
        if (Array.isArray(deltas)) {
            for (const tc of deltas) {
                const index = typeof tc.index === 'number' ? tc.index : 0;
                const current = calls.get(index) ?? { id: '', name: '', args: '' };
                if (typeof tc.id === 'string')
                    current.id = tc.id;
                const fn = tc.function;
                if (fn) {
                    if (typeof fn.name === 'string')
                        current.name += fn.name;
                    if (typeof fn.arguments === 'string')
                        current.args += fn.arguments;
                }
                calls.set(index, current);
            }
        }
    }
    for (const call of finishCalls(calls))
        yield { type: 'tool_call', call };
    if (usage)
        yield { type: 'usage', usage };
    yield { type: 'done', finishReason };
}
