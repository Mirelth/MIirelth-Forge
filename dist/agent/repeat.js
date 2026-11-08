/**
 * 拦住「同一个调用、同样的失败、期间什么都没变」的无意义重试。
 *
 * 关键点：参数完全相同**不等于**无意义重试——`npm test` 失败 → 改代码 → 再跑同一条
 * `npm test` 是合法且常见的流程。所以判定里带一个 generation：任何可能改动过文件的
 * 成功调用都会推进它，让之后的相同调用重新被允许。
 */
/** 稳定序列化：键排序，保证同样的参数得到同样的字符串 */
function stable(value) {
    if (value === null || typeof value !== 'object')
        return JSON.stringify(value) ?? 'null';
    if (Array.isArray(value))
        return `[${value.map(stable).join(',')}]`;
    const entries = Object.entries(value).sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`).join(',')}}`;
}
/** 判断「是不是同一个调用」的指纹 */
export function fingerprint(name, args) {
    return `${name}\u0000${stable(args)}`;
}
/** 这些工具即使声明只读，也可能通过子 agent 或外部服务器改动文件 */
function mayMutate(name, readOnly) {
    return !readOnly || name === 'spawn_agent' || name.startsWith('mcp__');
}
export class RepeatGuard {
    generation = 0;
    last = null;
    /** 这次调用是否该被跳过（不改变状态） */
    shouldSkip(name, args) {
        if (!this.last)
            return null;
        if (this.last.generation !== this.generation)
            return null;
        if (this.last.key !== fingerprint(name, args))
            return null;
        return this.last;
    }
    recordFailure(name, args, output) {
        const key = fingerprint(name, args);
        const same = this.last && this.last.key === key && this.last.generation === this.generation;
        this.last = {
            key,
            generation: this.generation,
            output,
            count: (same ? this.last.count : 0) + 1,
        };
    }
    recordSuccess(name, readOnly) {
        if (!mayMutate(name, readOnly))
            return;
        this.generation++;
        this.last = null;
    }
    /** 测试与调试用 */
    get state() {
        return { generation: this.generation, last: this.last };
    }
}
