import fs from 'node:fs';
import path from 'node:path';
import type { AgentEvent, ApprovalAnswer, ApprovalRequest, Config, Session } from '../types.ts';
import { compactSession } from '../agent/compact.ts';
import type { AgentContext } from '../agent/loop.ts';
import { ApprovalPolicy, parseRule } from '../agent/approval.ts';
import { SnapshotStore } from '../agent/snapshot.ts';
import { describeConfig, printConfigTemplate, saveConfig } from '../config/config.ts';
import { pendingProjectHooks, trustProjectHooks } from '../config/hooks.ts';
import { pendingProjectMcp, trustProjectMcp } from '../config/mcp.ts';
import { PRESETS } from '../config/presets.ts';
import { createSession, latestSession, listSessions, loadSession } from '../session/session.ts';
import { executeTool } from '../tools/index.ts';
import { allCommands, commandListText, isBuiltin, renderPrompt, type CommandSpec } from './commands.ts';
import { resolveWithin } from '../util/paths.ts';

export const HELP = `命令面板：输入 / 立即弹出命令列表，↑↓ 选择 · Tab 补全 · Enter 执行 · Esc 关闭。

快捷键：
  Enter 发送 · Ctrl+J 换行 · ↑/↓ 输入历史（面板打开时为选择）· PageUp/PageDown 滚动
  Ctrl+A/E 行首行尾 · Ctrl+U 清空 · Ctrl+W 删词 · Ctrl+L 重绘
  Esc 取消当前生成 · Ctrl+C 中断 / 连按两次退出 · Ctrl+D 空输入时退出

自定义 / 命令：
  在 <项目>/.forge/commands/ 或 ~/.forge/commands/ 放 .md 文件，文件名即命令名。
  首行可用 "> 描述" 写命令说明；正文是发给模型的提示词，$ARGUMENTS 会替换为参数。
  例：review.md → /review src/agent.ts。用 /reload 重新加载，/commands 查看全部。

工具授权：写文件、改文件、执行命令前会询问 y(允许) / n(拒绝) / a(本会话始终允许)。
文件工具只在当前工作目录内生效。`;

export interface SlashHost {
  cfg: Config;
  getSession: () => Session;
  setSession: (session: Session) => void;
  getCommands: () => CommandSpec[];
  setCommands: (commands: CommandSpec[]) => void;
  approval: ApprovalPolicy;
  getSnapshots: () => SnapshotStore;
  resetSnapshots: (sessionId: string) => void;
  getMcpStatus: () => string[];
  reloadMcp: () => Promise<void>;
  setHooksTrustAsked: (asked: boolean) => void;
  flushSession: () => void;
  markViewDirty: () => void;
  pushInfo: (text: string) => void;
  askConfirm: (request: ApprovalRequest, label?: string) => Promise<ApprovalAnswer>;
  runPrompt: (prompt: string) => Promise<void>;
  onAgentEvent: (event: AgentEvent) => void;
  quit: () => void;
}

export async function runSlashCommand(raw: string, host: SlashHost): Promise<void> {
  const [command, ...rest] = raw.slice(1).split(/\s+/);
  const arg = rest.join(' ').trim();
  const cfg = host.cfg;

  if (!isBuiltin(command)) {
    const custom = host.getCommands().find((c) => c.source !== 'builtin' && c.name === command.toLowerCase());
    if (custom?.prompt) {
      const prompt = renderPrompt(custom.prompt, arg);
      if (!prompt) {
        host.pushInfo(`自定义命令 /${custom.name} 的内容为空。`);
        return;
      }
      host.pushInfo(`执行自定义命令 /${custom.name}${arg ? ' ' + arg : ''}`);
      await host.runPrompt(prompt);
      return;
    }
  }

  switch (command) {
    case 'help':
    case '?':
      host.pushInfo(`${HELP}\n\n当前可用命令：\n${commandListText(host.getCommands())}`);
      return;
    case 'commands':
      host.pushInfo(`全部命令（输入 / 打开命令面板，Tab 补全）：\n${commandListText(host.getCommands())}`);
      return;
    case 'reload': {
      const commands = allCommands(cfg);
      host.setCommands(commands);
      const customCount = commands.filter((c) => c.source !== 'builtin').length;
      host.pushInfo(`已重新加载命令：内置 ${commands.length - customCount} 个，自定义 ${customCount} 个。`);
      return;
    }
    case 'quit':
    case 'exit':
    case 'q':
      host.quit();
      return;
    case 'new':
    case 'clear': {
      host.flushSession();
      const next = createSession(cfg.cwd);
      host.setSession(next);
      host.resetSnapshots(next.id);
      host.markViewDirty();
      host.pushInfo('已新建会话。');
      return;
    }
    case 'sessions': {
      const items = listSessions(cfg.dataDir, cfg.cwd).slice(0, 12);
      const body = items.length
        ? items.map((s) => `  ${s.id}  ${new Date(s.updatedAt).toLocaleString()}  ${s.title}`).join('\n')
        : '  （暂无会话）';
      host.pushInfo(`本项目的会话（/resume <id> 恢复）：\n${body}`);
      return;
    }
    case 'resume': {
      const found = arg ? loadSession(cfg.dataDir, arg) : latestSession(cfg.dataDir, cfg.cwd);
      if (!found) {
        host.pushInfo('未找到该会话。');
        return;
      }
      host.flushSession();
      host.setSession(found);
      host.resetSnapshots(found.id);
      host.markViewDirty();
      host.pushInfo(`已恢复会话 ${found.id}（${found.messages.length} 条消息）。`);
      return;
    }
    case 'model': {
      if (!arg) {
        host.pushInfo(`当前模型：${cfg.model}\n用法：/model <名称>`);
        return;
      }
      cfg.model = arg;
      saveConfig(cfg, { model: arg });
      host.pushInfo(`模型已切换为 ${arg}。`);
      return;
    }
    case 'provider': {
      const preset = PRESETS[arg];
      if (!preset) {
        host.pushInfo(`未知服务商。可选：${Object.keys(PRESETS).join(' / ')}`);
        return;
      }
      cfg.provider = arg;
      cfg.protocol = preset.protocol;
      cfg.baseURL = preset.baseURL;
      cfg.model = preset.model;
      saveConfig(cfg, { provider: arg, baseURL: preset.baseURL, model: preset.model });
      host.pushInfo(`已切换到 ${arg} / ${preset.model}。密钥仍从环境变量读取。`);
      return;
    }
    case 'config': {
      const session = host.getSession();
      host.pushInfo(
        `当前配置：\n  ${describeConfig(cfg)}\n  baseURL: ${cfg.baseURL || '(mock)'}\n  工作目录: ${cfg.cwd}\n  授权模式: ${cfg.approval}\n  数据目录: ${cfg.dataDir}\n  会话: ${session.id}\n\n配置模板：\n${printConfigTemplate()}`,
      );
      return;
    }
    case 'cost': {
      const session = host.getSession();
      host.pushInfo(
        `本会话 token 用量：输入 ${session.usage.input}，输出 ${session.usage.output}，共 ${session.usage.input + session.usage.output}（以服务端上报为准）。`,
      );
      return;
    }
    case 'allow': {
      const input = arg.trim();
      if (!input) {
        const rules = host.approval.list();
        host.pushInfo(
          rules.length === 0
            ? '本会话还没有记住任何授权规则。授权时按 a 只会记住当前那一条。'
            : `本会话已记住的授权规则：\n${rules.map((r) => `  ${r.label}`).join('\n')}`,
        );
        return;
      }
      const rule = parseRule(input);
      if (!rule) {
        host.pushInfo('用法：/allow bash:git status* 或 /allow write:src/**');
        return;
      }
      host.approval.remember(rule);
      host.pushInfo(`已允许：${rule.label}`);
      return;
    }
    case 'undo': {
      const target = arg.trim() ? Number(arg.trim()) : undefined;
      if (target !== undefined && !Number.isFinite(target)) {
        host.pushInfo('用法：/undo 或 /undo <快照编号>');
        return;
      }
      const message = host.getSnapshots().restore(target);
      host.pushInfo(message);
      host.markViewDirty();
      return;
    }
    case 'hooks-trust': {
      const pending = pendingProjectHooks(cfg);
      if (!pending) {
        host.pushInfo('没有待信任的项目级 hooks（不存在配置，或当前内容已被信任）。');
        return;
      }
      const answer = await host.askConfirm({ name: 'hooks', detail: '.forge/hooks.json', preview: pending, rule: '' }, '项目钩子信任');
      if (answer !== 'no' && trustProjectHooks(cfg)) {
        host.setHooksTrustAsked(true);
        host.pushInfo('已信任本项目的 hooks 配置（内容变更后会再次询问）。');
      } else {
        host.pushInfo('未信任项目级 hooks，不会执行它们。');
      }
      return;
    }
    case 'mcp-trust': {
      const pending = pendingProjectMcp(cfg);
      if (!pending) {
        host.pushInfo('没有待信任的项目级 MCP 配置（不存在配置，或当前内容已被信任）。');
        return;
      }
      const answer = await host.askConfirm({ name: 'mcp', detail: '.forge/mcp.json', preview: pending, rule: '' }, '项目 MCP 信任');
      if (answer === 'no' || !trustProjectMcp(cfg)) {
        host.pushInfo('未信任项目级 MCP 配置，不会启动这些服务器。');
        return;
      }
      await host.reloadMcp();
      host.pushInfo('已信任本项目的 MCP 配置，已重新连接（内容变更后会再次询问）。');
      return;
    }
    case 'mcp': {
      const status = host.getMcpStatus();
      const lines = status.length > 0 ? status : ['没有配置 MCP 服务器。'];
      host.pushInfo(
        `${lines.join('\n')}\n\n配置文件：~/.forge/mcp.json（全局）或 .forge/mcp.json（项目）`,
      );
      return;
    }
    case 'checkpoints': {
      const items = host.getSnapshots().list();
      host.pushInfo(
        items.length === 0
          ? '本会话还没有快照。写文件、改文件或执行非只读命令前会自动建一个。'
          : `本会话的快照（用 /undo <编号> 回到任意一个）：\n${items
              .map((s) => `  #${s.id}  ${new Date(s.createdAt).toLocaleTimeString()}  ${s.label || s.kind}`)
              .join('\n')}`,
      );
      return;
    }
    case 'deny': {
      const input = arg.trim();
      if (!input) {
        const rules = host.approval.list();
        host.pushInfo(
          rules.length === 0
            ? '本会话还没有记住任何授权规则。'
            : `用 /deny <规则> 删除其中一条：\n${rules.map((r) => `  ${r.label}`).join('\n')}`,
        );
        return;
      }
      const rule = parseRule(input);
      host.pushInfo(rule && host.approval.forget(rule.label) ? `已撤销：${rule.label}` : `没有找到规则：${input}`);
      return;
    }
    case 'init': {
      const target = path.join(cfg.cwd, 'AGENTS.md');
      if (fs.existsSync(target)) {
        host.pushInfo('AGENTS.md 已存在，未覆盖。');
        return;
      }
      const template = `# 项目约定\n\n## 概览\n<!-- 一句话说明这个项目的用途 -->\n\n## 常用命令\n- 安装依赖：\n- 运行测试：\n- 类型检查 / 构建：\n\n## 代码约定\n<!-- 命名、目录结构、错误处理、提交规范等 -->\n\n## 注意事项\n<!-- 不要修改的文件、需要人工确认的操作等 -->\n`;
      fs.writeFileSync(target, template, 'utf8');
      host.pushInfo('已生成 AGENTS.md，后续提问会自动注入系统提示。');
      return;
    }
    case 'diff': {
      const result = await executeTool('bash', { command: 'git diff --stat && git diff --no-color' }, cfg);
      host.pushInfo(`$ git diff\n${result.output.slice(0, 8000)}`);
      return;
    }
    case 'export': {
      const session = host.getSession();
      const target = arg || `forge-session-${session.id}.md`;
      let abs: string;
      try {
        abs = resolveWithin(cfg.cwd, target);
      } catch (err) {
        host.pushInfo(`导出失败：${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      const messages = session.messages.filter((m) => m.role !== 'info' && m.content);
      const body = messages
        .map((m) => {
          const title = m.role === 'user' ? '你' : m.role === 'tool' ? `工具 ${m.toolName ?? ''}` : 'Forge';
          return `## ${title}\n\n${m.content}`;
        })
        .join('\n\n---\n\n');
      fs.writeFileSync(abs, `# Forge 会话 ${session.id}\n\n${body}\n`, 'utf8');
      host.pushInfo(`已导出 ${messages.length} 条消息到 ${target}。`);
      return;
    }
    case 'compact': {
      const session = host.getSession();
      const ctx: AgentContext = {
        cfg,
        session,
        emit: (e) => host.onAgentEvent(e),
        confirm: async () => 'yes',
        approval: host.approval,
      };
      try {
        const result = await compactSession(ctx);
        host.markViewDirty();
        host.pushInfo(result);
      } catch (err) {
        host.pushInfo(`压缩失败：${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }
    default:
      if (command.startsWith('!')) {
        const shellCommand = (command.slice(1) + (arg ? ' ' + arg : '')).trim();
        if (!shellCommand) {
          host.pushInfo('用法：/! <命令>');
          return;
        }
        const result = await executeTool('bash', { command: shellCommand }, cfg);
        host.pushInfo(`$ ${shellCommand}\n${result.output}`);
        return;
      }
      host.pushInfo(`未知命令 /${command}。输入 / 打开命令面板，或用 /commands 查看全部命令。`);
  }
}
