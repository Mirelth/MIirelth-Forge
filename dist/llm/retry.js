import { sleep as realSleep } from "../util/text.js";
/** 429/5xx 与网络抖动值得重试；鉴权、参数、未找到类错误重试只会浪费配额 */
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const NON_RETRYABLE_STATUS = new Set([400, 401, 403, 404, 422]);
export function parseRetryAfter(value) {
    if (!value)
        return null;
    const seconds = Number(value);
    if (Number.isFinite(seconds))
        return Math.max(0, Math.round(seconds * 1000));
    const at = Date.parse(value);
    if (Number.isFinite(at))
        return Math.max(0, at - Date.now());
    return null;
}
export function isRetryable(err) {
    const e = err;
    if (typeof e?.status === 'number') {
        if (NON_RETRYABLE_STATUS.has(e.status))
            return false;
        return RETRYABLE_STATUS.has(e.status);
    }
    // 没有 status：fetch 层的网络错误（DNS、连接重置、超时），可以重试
    return true;
}
function reasonOf(err) {
    const e = err;
    if (typeof e?.status === 'number')
        return `HTTP ${e.status}`;
    return e?.message ? e.message.slice(0, 80) : '网络错误';
}
/**
 * 指数退避重试：500ms → 1s → 2s（+抖动），并遵守服务端的 Retry-After。
 * 只包住「建立响应」这一步；流式输出中途断开不重试，避免把已显示的内容重放一遍。
 */
export async function withRetry(fn, opts = {}) {
    const attempts = Math.max(1, opts.attempts ?? 4);
    const base = opts.baseDelayMs ?? 500;
    const sleepFn = opts.sleepFn ?? realSleep;
    for (let attempt = 1;; attempt++) {
        try {
            return await fn();
        }
        catch (err) {
            const e = err;
            if (opts.signal?.aborted)
                throw e;
            if (attempt >= attempts || !isRetryable(e))
                throw e;
            const backoff = base * 2 ** (attempt - 1) + Math.floor(Math.random() * 250);
            const delay = Math.max(e.retryAfterMs ?? 0, backoff);
            opts.onRetry?.(attempt, attempts, reasonOf(e), delay);
            await sleepFn(delay);
        }
    }
}
