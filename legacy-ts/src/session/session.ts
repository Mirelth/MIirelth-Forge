import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { Message, Session } from '../types.ts';
import { generateId } from '../util/text.ts';

let tmpCounter = 0;

function sessionDir(dataDir: string): string {
  return path.join(dataDir, 'sessions');
}

export function isValidSessionId(id: string): boolean {
  return id.length > 0 && !/[\\/]/.test(id) && id !== '.' && id !== '..' && !id.includes('..');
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
  if (!isValidSessionId(session.id)) throw new Error(`无效会话 id: ${session.id}`);
  const dir = sessionDir(dataDir);
  fs.mkdirSync(dir, { recursive: true });
  session.updatedAt = Date.now();
  const target = sessionFile(dataDir, session.id);
  // 并发保存（并行工具 / 子 agent）时共用一个 .tmp 会互相截断，所以临时名带序号
  const tmp = `${target}.${process.pid}.${tmpCounter++}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(session, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, target);
}

/**
 * 防抖会话持久化：把工具流转期间的高频保存合并成一次原子写盘，
 * 在轮次结束、切换会话或退出时通过 flush() 立即落盘。
 */
export class SessionSaver {
  private readonly dataDir: string;
  private readonly getSession: () => Session;
  private readonly delayMs: number;
  private timer: NodeJS.Timeout | null = null;
  private dirty = false;

  constructor(dataDir: string, getSession: () => Session, delayMs = 250) {
    this.dataDir = dataDir;
    this.getSession = getSession;
    this.delayMs = delayMs;
  }

  schedule(): void {
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.dirty) return;
      this.dirty = false;
      saveSession(this.dataDir, this.getSession());
    }, this.delayMs);
    this.timer.unref();
  }

  flush(force = false): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.dirty && !force) return;
    this.dirty = false;
    saveSession(this.dataDir, this.getSession());
  }

  dispose(): void {
    this.flush(false);
  }
}

export function loadSession(dataDir: string, id: string): Session | null {
  if (!isValidSessionId(id)) return null;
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
  if (!isValidSessionId(id)) return false;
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
