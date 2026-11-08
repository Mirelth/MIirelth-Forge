import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { Message, Session } from '../types.ts';
import { generateId } from '../util/text.ts';

let tmpCounter = 0;

function sessionDir(dataDir: string): string {
  return path.join(dataDir, 'sessions');
}

function sessionFile(dataDir: string, id: string): string {
  return path.join(sessionDir(dataDir), `${id}.json`);
}

export function createSession(cwd: string): Session {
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

export function saveSession(dataDir: string, session: Session): void {
  const dir = sessionDir(dataDir);
  fs.mkdirSync(dir, { recursive: true });
  session.updatedAt = Date.now();
  const target = sessionFile(dataDir, session.id);
  // 并发保存（并行工具 / 子 agent）时共用一个 .tmp 会互相截断，所以临时名带序号
  const tmp = `${target}.${process.pid}.${tmpCounter++}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(session, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, target);
}

export function loadSession(dataDir: string, id: string): Session | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(sessionFile(dataDir, id), 'utf8')) as Session;
    if (!Array.isArray(parsed.messages)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export interface SessionMeta {
  id: string;
  title: string;
  cwd: string;
  updatedAt: number;
  count: number;
}

export function listSessions(dataDir: string, cwd?: string): SessionMeta[] {
  const dir = sessionDir(dataDir);
  let files: string[] = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  const result: SessionMeta[] = [];
  for (const file of files) {
    try {
      const s = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')) as Session;
      if (cwd && s.cwd !== cwd) continue;
      result.push({ id: s.id, title: s.title, cwd: s.cwd, updatedAt: s.updatedAt ?? 0, count: s.messages.length });
    } catch {
      // 跳过损坏的会话文件
    }
  }
  return result.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function latestSession(dataDir: string, cwd: string): Session | null {
  const meta = listSessions(dataDir, cwd)[0];
  return meta ? loadSession(dataDir, meta.id) : null;
}

export function deleteSession(dataDir: string, id: string): boolean {
  try {
    fs.unlinkSync(sessionFile(dataDir, id));
    return true;
  } catch {
    return false;
  }
}

/** 生成一条会话内消息 */
export function makeMessage(role: Message['role'], content: string, extra: Partial<Message> = {}): Message {
  return { id: generateId(), role, content, createdAt: Date.now(), ...extra };
}

export function sessionTitle(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > 40 ? oneLine.slice(0, 40) + '…' : oneLine || '新会话';
}
