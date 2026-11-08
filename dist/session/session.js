import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { generateId } from "../util/text.js";
let tmpCounter = 0;
function sessionDir(dataDir) {
    return path.join(dataDir, 'sessions');
}
function sessionFile(dataDir, id) {
    return path.join(sessionDir(dataDir), `${id}.json`);
}
export function createSession(cwd) {
    const now = Date.now();
    return {
        id: now.toString(36) + '-' + crypto.randomBytes(3).toString('hex'),
        title: '新会话',
        cwd,
        createdAt: now,
        updatedAt: now,
        messages: [],
        usage: { input: 0, output: 0 },
    };
}
export function saveSession(dataDir, session) {
    const dir = sessionDir(dataDir);
    fs.mkdirSync(dir, { recursive: true });
    session.updatedAt = Date.now();
    const target = sessionFile(dataDir, session.id);
    // 并发保存（并行工具 / 子 agent）时共用一个 .tmp 会互相截断，所以临时名带序号
    const tmp = `${target}.${process.pid}.${tmpCounter++}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(session, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, target);
}
export function loadSession(dataDir, id) {
    try {
        const parsed = JSON.parse(fs.readFileSync(sessionFile(dataDir, id), 'utf8'));
        if (!Array.isArray(parsed.messages))
            return null;
        return parsed;
    }
    catch {
        return null;
    }
}
export function listSessions(dataDir, cwd) {
    const dir = sessionDir(dataDir);
    let files = [];
    try {
        files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    }
    catch {
        return [];
    }
    const result = [];
    for (const file of files) {
        try {
            const s = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
            if (cwd && s.cwd !== cwd)
                continue;
            result.push({ id: s.id, title: s.title, cwd: s.cwd, updatedAt: s.updatedAt ?? 0, count: s.messages.length });
        }
        catch {
            // 跳过损坏的会话文件
        }
    }
    return result.sort((a, b) => b.updatedAt - a.updatedAt);
}
export function latestSession(dataDir, cwd) {
    const meta = listSessions(dataDir, cwd)[0];
    return meta ? loadSession(dataDir, meta.id) : null;
}
export function deleteSession(dataDir, id) {
    try {
        fs.unlinkSync(sessionFile(dataDir, id));
        return true;
    }
    catch {
        return false;
    }
}
/** 生成一条会话内消息 */
export function makeMessage(role, content, extra = {}) {
    return { id: generateId(), role, content, createdAt: Date.now(), ...extra };
}
export function sessionTitle(text) {
    const oneLine = text.replace(/\s+/g, ' ').trim();
    return oneLine.length > 40 ? oneLine.slice(0, 40) + '…' : oneLine || '新会话';
}
