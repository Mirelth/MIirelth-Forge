import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { ApprovalRequest, Config, ToolDefinition, ToolResult } from './types.ts';
import { isBinary, relativeDisplay, resolveWithin, truncateOutput } from './util.ts';

const PATH_PARAM = { type: 'string', description: '相对工作目录的路径' };

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: 'read_file',
    description: '读取文件内容，输出带行号。大文件请用 offset/limit 分段读取。',
    readOnly: true,
    parameters: {
      type: 'object',
      properties: {
        path: PATH_PARAM,
        offset: { type: 'integer', description: '起始行号（1 起），可选' },
        limit: { type: 'integer', description: '最多读取多少行，默认 2000' },
      },
      required: ['path'],
    },
  },
  {
    name: 'write_file',
    description: '创建或完整覆盖一个文件（自动创建父目录）。修改已有文件优先用 edit_file。',
    readOnly: false,
    parameters: {
      type: 'object',
      properties: { path: PATH_PARAM, content: { type: 'string', description: '完整文件内容' } },
      required: ['path', 'content'],
    },
  },
  {
    name: 'edit_file',
    description: '精确替换文件中的一段文本。old_str 必须唯一，除非 replace_all 为 true。',
    readOnly: false,
    parameters: {
      type: 'object',
      properties: {
        path: PATH_PARAM,
        old_str: { type: 'string', description: '要被替换的原文，需与文件完全一致' },
        new_str: { type: 'string', description: '替换后的文本' },
        replace_all: { type: 'boolean', description: '是否替换所有匹配，默认 false' },
      },
      required: ['path', 'old_str', 'new_str'],
    },
  },
  {
    name: 'list_dir',
    description: '列出目录内容。',
    readOnly: true,
    parameters: {
      type: 'object',
      properties: { path: { ...PATH_PARAM, description: '相对工作目录的路径，默认 "."' } },
    },
  },
  {
    name: 'glob',
    description: '按 glob 模式查找文件，支持 * ? **，例如 "src/**/*.ts"。',
    readOnly: true,
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'glob 模式' },
        path: { ...PATH_PARAM, description: '搜索起始目录，默认 "."' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'grep',
    description: '在文件中按正则表达式搜索内容，输出 路径:行号:内容。',
    readOnly: true,
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: '正则表达式' },
        path: { ...PATH_PARAM, description: '搜索起始目录，默认 "."' },
        glob: { type: 'string', description: '文件名过滤，例如 "*.ts"' },
        limit: { type: 'integer', description: '最多输出多少条，默认 100' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'bash',
    description: '在工作目录中执行 shell 命令（用于测试、构建、git 状态等）。避免破坏性命令。',
    readOnly: false,
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的命令' },
        timeout: { type: 'integer', description: '超时秒数，默认 120，最大 600' },
      },
      required: ['command'],
    },
  },
];

const IGNORED_DIRS = new Set(['node_modules', '.git', '.forge', '.svn', '.hg', 'vendor', '__pycache__']);
const MAX_WALK_FILES = 20_000;

function str(args: Record<string, unknown>, key: string, fallback = ''): string {
  const value = args[key];
  return typeof value === 'string' ? value : fallback;
}

function int(args: Record<string, unknown>, key: string, fallback: number): number {
  const value = args[key];
  return typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
}

function globToRegExp(pattern: string): RegExp {
  let out = '^';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else if ('.+^${}()|[]\\'.includes(c)) {
      out += '\\' + c;
    } else {
      out += c;
    }
  }
  return new RegExp(out + '$');
}

function walk(cwd: string, start: string, onFile: (abs: string, rel: string) => void): void {
  let count = 0;
  const visit = (dir: string, depth: number): void => {
    if (depth > 12 || count >= MAX_WALK_FILES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(abs, depth + 1);
      } else if (entry.isFile()) {
        count++;
        onFile(abs, path.relative(start, abs).split(path.sep).join('/'));
      }
      if (count >= MAX_WALK_FILES) return;
    }
  };
  visit(start, 0);
}

function previewLines(text: string, max = 14): string {
  const lines = text.split('\n');
  const head = lines.slice(0, max);
  return head.join('\n') + (lines.length > max ? `\n… 其余 ${lines.length - max} 行省略` : '');
}

export function buildApprovalRequest(name: string, args: Record<string, unknown>): ApprovalRequest {
  if (name === 'bash') {
    const command = str(args, 'command');
    return { name, detail: command, preview: `$ ${command}` };
  }
  const file = str(args, 'path', '(未指定路径)');
  if (name === 'write_file') {
    return { name, detail: file, preview: previewLines('+ ' + str(args, 'content').split('\n').join('\n+ '), 16) };
  }
  if (name === 'edit_file') {
    const oldText = str(args, 'old_str').split('\n').map((l) => '- ' + l).join('\n');
    const newText = str(args, 'new_str').split('\n').map((l) => '+ ' + l).join('\n');
    return { name, detail: file, preview: previewLines(oldText + '\n' + newText) };
  }
  return { name, detail: file, preview: '' };
}

function runCommand(command: string, cwd: string, timeoutMs: number): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let killed = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, { cwd, shell: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ code: -1, output: `命令启动失败: ${String(err)}` });
      return;
    }
    child.stdout?.on('data', (b: Buffer) => {
      if (stdout.length < 200_000) stdout += b.toString();
    });
    child.stderr?.on('data', (b: Buffer) => {
      if (stderr.length < 100_000) stderr += b.toString();
    });
    const timer = setTimeout(() => {
      killed = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, output: `命令启动失败: ${err.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const parts = [stdout];
      if (stderr) parts.push(`[stderr]\n${stderr}`);
      if (killed) parts.push(`[超时 ${Math.round(timeoutMs / 1000)}s，已终止进程]`);
      resolve({ code: killed ? -1 : (code ?? 0), output: parts.filter(Boolean).join('\n') });
    });
  });
}

export async function executeTool(name: string, args: Record<string, unknown>, cfg: Config): Promise<ToolResult> {
  if (args._parseError) return { ok: false, output: '工具参数解析失败，模型返回了非法 JSON。请重试。' };
  try {
    switch (name) {
      case 'read_file': {
        const abs = resolveWithin(cfg.cwd, str(args, 'path'));
        const buf = fs.readFileSync(abs);
        if (isBinary(buf)) return { ok: false, output: `二进制文件，无法按文本读取：${str(args, 'path')}` };
        const lines = buf.toString('utf8').split('\n');
        const offset = Math.max(1, int(args, 'offset', 1));
        const limit = Math.max(1, Math.min(5000, int(args, 'limit', 2000)));
        const slice = lines.slice(offset - 1, offset - 1 + limit);
        const width = String(offset - 1 + slice.length).length;
        const body = slice.map((line, i) => `${String(offset + i).padStart(width)} | ${line}`).join('\n');
        const more = offset - 1 + slice.length < lines.length ? `\n… 共 ${lines.length} 行，可用 offset=${offset + slice.length} 继续读取` : '';
        return { ok: true, output: `${relativeDisplay(cfg.cwd, abs)}\n${body}${more}` };
      }
      case 'write_file': {
        const target = str(args, 'path');
        if (!target) return { ok: false, output: '缺少 path 参数' };
        const abs = resolveWithin(cfg.cwd, target);
        const content = str(args, 'content');
        const existed = fs.existsSync(abs);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, 'utf8');
        return { ok: true, output: `${existed ? '已覆盖' : '已创建'} ${relativeDisplay(cfg.cwd, abs)}（${content.length} 字符，${content.split('\n').length} 行）` };
      }
      case 'edit_file': {
        const abs = resolveWithin(cfg.cwd, str(args, 'path'));
        const original = fs.readFileSync(abs, 'utf8');
        const oldStr = str(args, 'old_str');
        const newStr = str(args, 'new_str');
        if (!oldStr) return { ok: false, output: 'old_str 不能为空' };
        const occurrences = original.split(oldStr).length - 1;
        if (occurrences === 0) return { ok: false, output: '未找到 old_str，请先用 read_file 确认原文（含缩进与换行）' };
        if (occurrences > 1 && args.replace_all !== true) {
          return { ok: false, output: `old_str 出现 ${occurrences} 次，请写得更具体，或设置 replace_all=true` };
        }
        const updated = args.replace_all === true ? original.split(oldStr).join(newStr) : original.replace(oldStr, newStr);
        fs.writeFileSync(abs, updated, 'utf8');
        return { ok: true, output: `已修改 ${relativeDisplay(cfg.cwd, abs)}（替换 ${occurrences} 处）` };
      }
      case 'list_dir': {
        const abs = resolveWithin(cfg.cwd, str(args, 'path', '.'));
        const entries = fs.readdirSync(abs, { withFileTypes: true });
        entries.sort((a, b) => {
          if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
          return a.name.localeCompare(b.name);
        });
        const shown = entries.slice(0, 300);
        const lines = shown.map((e) => (e.isDirectory() ? e.name + '/' : e.name));
        const more = entries.length > shown.length ? `\n… 还有 ${entries.length - shown.length} 项` : '';
        return { ok: true, output: `${relativeDisplay(cfg.cwd, abs)}/\n${lines.join('\n')}${more}` };
      }
      case 'glob': {
        const pattern = str(args, 'pattern');
        if (!pattern) return { ok: false, output: '缺少 pattern 参数' };
        const start = resolveWithin(cfg.cwd, str(args, 'path', '.'));
        const re = globToRegExp(pattern);
        const hits: string[] = [];
        walk(cfg.cwd, start, (abs) => {
          const relToCwd = path.relative(cfg.cwd, abs).split(path.sep).join('/');
          if (re.test(relToCwd) || re.test(path.basename(abs))) hits.push(relToCwd);
        });
        hits.sort();
        return { ok: true, output: hits.length ? hits.slice(0, 300).join('\n') + (hits.length > 300 ? `\n… 还有 ${hits.length - 300} 项` : '') : '没有匹配的文件' };
      }
      case 'grep': {
        const pattern = str(args, 'pattern');
        if (!pattern) return { ok: false, output: '缺少 pattern 参数' };
        let re: RegExp;
        try {
          re = new RegExp(pattern, 'i');
        } catch (err) {
          return { ok: false, output: `无效的正则表达式: ${String(err)}` };
        }
        const start = resolveWithin(cfg.cwd, str(args, 'path', '.'));
        const fileFilter = str(args, 'glob') ? globToRegExp(str(args, 'glob')) : null;
        const limit = Math.max(1, Math.min(500, int(args, 'limit', 100)));
        const hits: string[] = [];
        walk(cfg.cwd, start, (abs, rel) => {
          if (hits.length >= limit) return;
          if (fileFilter && !fileFilter.test(rel) && !fileFilter.test(path.basename(abs))) return;
          let stat: fs.Stats;
          try {
            stat = fs.statSync(abs);
          } catch {
            return;
          }
          if (stat.size > 512 * 1024) return;
          const buf = fs.readFileSync(abs);
          if (isBinary(buf)) return;
          const lines = buf.toString('utf8').split('\n');
          const relToCwd = path.relative(cfg.cwd, abs).split(path.sep).join('/');
          for (let i = 0; i < lines.length && hits.length < limit; i++) {
            if (re.test(lines[i])) hits.push(`${relToCwd}:${i + 1}: ${lines[i].trim().slice(0, 300)}`);
          }
        });
        return { ok: true, output: hits.length ? hits.join('\n') + (hits.length >= limit ? `\n… 达到上限 ${limit} 条` : '') : '没有匹配结果' };
      }
      case 'bash': {
        const command = str(args, 'command');
        if (!command) return { ok: false, output: '缺少 command 参数' };
        const timeout = Math.max(1, Math.min(600, int(args, 'timeout', 120)));
        const { code, output } = await runCommand(command, cfg.cwd, timeout * 1000);
        const body = truncateOutput(output.trim() || '(无输出)');
        return { ok: code === 0, output: `[exit ${code}]\n${body}` };
      }
      default:
        return { ok: false, output: `未知工具: ${name}` };
    }
  } catch (err) {
    return { ok: false, output: `工具执行失败: ${err instanceof Error ? err.message : String(err)}` };
  }
}
