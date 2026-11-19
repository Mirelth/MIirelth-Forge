import fs from 'node:fs';
import path from 'node:path';
import type { Config, ToolResult } from '../types.ts';
import { resolveWithin } from '../util/paths.ts';

/**
 * Agent Skills（对齐 Claude Code 的技能机制）：
 *
 * 与自定义 / 命令的区别：命令是用户手动触发的提示词快捷方式；
 * 技能是模型自主决定何时使用的能力包——名称+描述常驻系统提示（渐进披露），
 * 任务匹配时模型调用 use_skill 加载完整指令，还能读取技能附带的脚本/资源。
 *
 * 存放位置（项目级同名覆盖全局）：
 *   <dataDir>/skills/<名称>/SKILL.md   全局，目录形式，可附带资源文件
 *   <dataDir>/skills/<名称>.md         全局，单文件形式（无资源）
 *   <cwd>/.forge/skills/...            项目级，同上两种形式
 *
 * SKILL.md 格式：可选 YAML frontmatter（name / description），正文是给模型的指令。
 *   ---
 *   name: code-review
 *   description: 按团队规范做代码审查
 *   ---
 *   审查步骤……
 */

export interface SkillSpec {
  name: string;
  description: string;
  /** SKILL.md（或单文件）的绝对路径 */
  file: string;
  /** 目录形式的技能根目录；单文件形式为 null（无资源） */
  dir: string | null;
  source: 'global' | 'project';
}

const NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;
const MAX_BODY = 40_000;
const MAX_RESOURCE_BYTES = 100_000;

/** 解析可选 frontmatter；只认 name / description 两个键，其余忽略 */
export function parseFrontmatter(raw: string): { name?: string; description?: string; body: string } {
  const text = raw.replace(/^﻿/, '');
  if (!text.startsWith('---')) return { body: text.trim() };
  const end = text.indexOf('\n---', 3);
  if (end < 0) return { body: text.trim() };
  const head = text.slice(3, end);
  const body = text.slice(end + 4).replace(/^\r?\n/, '').trim();
  const out: { name?: string; description?: string; body: string } = { body };
  for (const line of head.split('\n')) {
    const m = /^\s*(name|description)\s*:\s*(.+?)\s*$/.exec(line);
    if (!m) continue;
    const value = m[2].replace(/^["']|["']$/g, '');
    if (m[1] === 'name') out.name = value;
    else out.description = value;
  }
  return out;
}

function readSkill(file: string, dir: string | null, fallbackName: string, source: 'global' | 'project'): SkillSpec | null {
  try {
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (!raw) return null;
    const { name, description, body } = parseFrontmatter(raw);
    const finalName = (name ?? fallbackName).toLowerCase();
    if (!NAME_RE.test(finalName)) return null;
    return {
      name: finalName,
      description: description ?? body.split('\n')[0].replace(/^#\s*/, '').slice(0, 120),
      file,
      dir,
      source,
    };
  } catch {
    return null;
  }
}

/** 全局 + 项目级合并，项目级同名覆盖 */
export function loadSkills(cfg: Config): SkillSpec[] {
  const roots: Array<{ dir: string; source: 'global' | 'project' }> = [
    { dir: path.join(cfg.dataDir, 'skills'), source: 'global' },
    { dir: path.join(cfg.cwd, '.forge', 'skills'), source: 'project' },
  ];
  const map = new Map<string, SkillSpec>();
  for (const { dir, source } of roots) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const skillFile = path.join(dir, entry.name, 'SKILL.md');
        const spec = readSkill(skillFile, path.join(dir, entry.name), entry.name, source);
        if (spec) map.set(spec.name, spec);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        const base = entry.name.slice(0, -3);
        const spec = readSkill(path.join(dir, entry.name), null, base, source);
        if (spec) map.set(spec.name, spec);
      }
    }
  }
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** 注入系统提示的技能清单：只有名称+描述，正文按需加载（渐进披露） */
export function skillIndexText(skills: SkillSpec[]): string {
  if (skills.length === 0) return '';
  const lines = skills.map((s) => `- ${s.name}: ${s.description}`);
  return [
    '<skills>',
    'Available skills. When a task matches a skill description, call use_skill with its name to load the full instructions BEFORE acting. Skills may bundle scripts/resources; use_skill lists them and can read them.',
    ...lines,
    '</skills>',
  ].join('\n');
}

function listResources(dir: string): string[] {
  const out: string[] = [];
  const visit = (rel: string, depth: number): void => {
    if (depth > 4 || out.length >= 50) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) visit(r, depth + 1);
      else if (e.isFile() && e.name !== 'SKILL.md') out.push(r);
      if (out.length >= 50) return;
    }
  };
  visit('', 0);
  return out;
}

export function useSkillTool(args: Record<string, unknown>, cfg: Config): ToolResult {
  const name = typeof args.name === 'string' ? args.name.trim().toLowerCase() : '';
  if (!name) return { ok: false, output: '缺少 name 参数（技能名）' };
  const skills = loadSkills(cfg);
  const skill = skills.find((s) => s.name === name);
  if (!skill) {
    const known = skills.map((s) => s.name).join(', ') || '（无）';
    return { ok: false, output: `没有名为 ${name} 的技能。可用技能：${known}` };
  }

  // resource 参数：读取技能目录内的附带文件（脚本/模板/参考），禁止越出技能目录
  const resource = typeof args.resource === 'string' ? args.resource.trim() : '';
  if (resource) {
    if (!skill.dir) return { ok: false, output: `技能 ${name} 是单文件形式，没有附带资源` };
    let abs: string;
    try {
      abs = resolveWithin(skill.dir, resource);
    } catch (err) {
      return { ok: false, output: err instanceof Error ? err.message : String(err) };
    }
    try {
      const buf = fs.readFileSync(abs);
      if (buf.length > MAX_RESOURCE_BYTES) {
        return { ok: false, output: `资源过大（${buf.length} 字节，上限 ${MAX_RESOURCE_BYTES}）：${resource}` };
      }
      if (buf.subarray(0, 8192).includes(0)) {
        return { ok: false, output: `二进制资源，无法按文本读取：${resource}` };
      }
      return { ok: true, output: `# 技能 ${name} 的资源 ${resource}\n\n${buf.toString('utf8')}` };
    } catch {
      return { ok: false, output: `资源不存在：${resource}。可用资源：${listResources(skill.dir).join(', ') || '（无）'}` };
    }
  }

  let body: string;
  try {
    body = parseFrontmatter(fs.readFileSync(skill.file, 'utf8')).body;
  } catch {
    return { ok: false, output: `技能文件读取失败：${skill.file}` };
  }
  const truncated = body.length > MAX_BODY;
  const parts = [`# 技能：${name}${skill.description ? `\n${skill.description}` : ''}`, '', truncated ? body.slice(0, MAX_BODY) + '\n（正文过长，已截断）' : body];
  if (skill.dir) {
    const resources = listResources(skill.dir);
    if (resources.length > 0) {
      parts.push('', `附带资源（用 use_skill name="${name}" resource="<路径>" 读取）：`, ...resources.map((r) => `- ${r}`));
    }
  }
  return { ok: true, output: parts.join('\n') };
}