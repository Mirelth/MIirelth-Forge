import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { Config } from './types.ts';

const BASE_PROMPT = `You are Forge, an AI coding agent running inside a terminal. You work directly in the user's codebase.

Principles:
- Be concise and concrete. No filler, no long preambles, no repeating the user's request.
- Inspect before editing: use list_dir / glob / grep / read_file to understand the code first.
- Make the smallest correct change. Prefer edit_file for targeted changes over rewriting whole files.
- After changing code, verify with an available command (tests, typecheck, build) when it makes sense.
- Never guess the contents of a file you have not read. Never claim you ran a command you did not run.
- Paths are relative to the working directory. All file tools are sandboxed to the working directory.
- Destructive shell commands (rm -rf, git push --force, etc.) must be avoided unless the user explicitly asked.
- If the user writes in Chinese, answer in Chinese. Match the user's language.
- Use markdown only when it helps (short code blocks, bullet lists). Plain terminal-friendly text is preferred.

Available tools: read_file, write_file, edit_file, list_dir, glob, grep, bash.`;

const PROJECT_INSTRUCTION_FILES = ['AGENTS.md', 'FORGE.md', 'CLAUDE.md', '.forge/AGENTS.md'];

function loadProjectInstructions(cwd: string): string {
  const parts: string[] = [];
  for (const name of PROJECT_INSTRUCTION_FILES) {
    try {
      const file = path.join(cwd, name);
      const text = fs.readFileSync(file, 'utf8').trim();
      if (text) parts.push(`<project-instructions source="${name}">\n${text.slice(0, 20_000)}\n</project-instructions>`);
    } catch {
      // 不存在则跳过
    }
  }
  return parts.join('\n\n');
}

export function buildSystemPrompt(cfg: Config): string {
  const envInfo = [
    `Working directory: ${cfg.cwd}`,
    `Platform: ${process.platform} ${process.arch}`,
    `OS: ${os.type()} ${os.release()}`,
    `Shell: ${process.env.SHELL ?? 'unknown'}`,
    `Date: ${new Date().toISOString().slice(0, 10)}`,
  ].join('\n');
  const extras = [
    envInfo,
    loadProjectInstructions(cfg.cwd),
    cfg.systemPromptExtra ? `<user-instructions>\n${cfg.systemPromptExtra.slice(0, 20_000)}\n</user-instructions>` : '',
  ].filter(Boolean);
  return `${BASE_PROMPT}\n\n<environment>\n${extras.join('\n\n')}\n</environment>`;
}
