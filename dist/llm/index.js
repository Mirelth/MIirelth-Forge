import { streamAnthropic } from "./anthropic.js";
import { streamGemini } from "./gemini.js";
import { streamMock } from "./mock.js";
import { streamOpenAI } from "./openai.js";
/** 按 provider / protocol 选择协议适配器，对外只暴露这一个入口 */
export async function* streamChat(req) {
    switch (req.cfg.protocol) {
        case 'mock':
            yield* streamMock(req);
            return;
        case 'anthropic':
            yield* streamAnthropic(req);
            return;
        case 'gemini':
            yield* streamGemini(req);
            return;
        default:
            yield* streamOpenAI(req);
    }
}
/** 非流式补全（用于会话压缩），复用流式接口避免第二套协议实现 */
export async function complete(req) {
    let text = '';
    for await (const ev of streamChat({ ...req, tools: [] })) {
        if (ev.type === 'text')
            text += ev.delta;
    }
    return text.trim();
}
