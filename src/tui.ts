import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import type {
  AgentEvent,
  ApprovalAnswer,
  ApprovalRequest,
  Config,
  Message,
  Session,
} from './types.ts';
import { compactSession, runTurn, type AgentContext } from './agent.ts';
import { PRESETS, describeConfig, printConfigTemplate, saveConfig } from './config.ts';
import {
  createSession,
  latestSession,
  listSessions,
  loadSession,
  makeMessage,
  saveSession,
} from './session.ts';
import { executeTool } from './tools.ts';
import { allCommands, commandListText, isBuiltin, renderPrompt, type CommandSpec } from './commands.ts';
import {
  ANSI,
  clamp,
  fit,
  formatNumber,
  paint,
  resolveWithin,
  stringWidth,
  truncate,
  wrapText,
} from './util.ts';

interface ViewLine {
  text: string;
  style: string;
}

interface KeyInfo {
  name?: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
  sequence?: string;
}

interface ConfirmState {
  request: ApprovalRequest;
  resolve: (answer: ApprovalAnswer) => void;
}

const HELP = `命令面板：输入 / 立即弹出命令列表，↑↓ 选择 · Tab 补全 · Enter 执行 · Esc 关闭。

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

export class TUI {
  private cfg: Config;
  private session: Session;
  private readonly onExit: () => void;
  private readonly initialPrompt: string | undefined;

  private started = false;
  private input: string[] = [];
  private cursor = 0;
  private history: string[] = [];
  private historyIndex = -1;
  private scroll = 0;
  private status = '';
  private busy = false;
  private abort: AbortController | null = null;
  private confirmState: ConfirmState | null = null;
  private view: ViewLine[] = [];
  private viewDirty = true;
  private renderTimer: NodeJS.Timeout | null = null;
  private lastCtrlC = 0;
  private commands: CommandSpec[] = [];
  private menuIndex = 0;
  private menuDismissed = false;

  constructor(cfg: Config, session: Session, onExit: () => void, initialPrompt?: string) {
    this.cfg = cfg;
    this.session = session;
    this.onExit = onExit;
    this.initialPrompt = initialPrompt;
    this.commands = allCommands(cfg);
  }

  start(): void {
    process.stdout.write('\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H');
    this.started = true;
    readline.emitKeypressEvents(process.stdin);
    if (process.stdin.isTTY) process.stdin.setRawMode(true);
    process.stdin.on('keypress', this.onKey);
    process.stdout.on('resize', this.onResize);
    process.stdin.resume();
    this.render();
    if (this.initialPrompt) {
      if (this.initialPrompt.startsWith('/')) void this.runSlashCommand(this.initialPrompt);
      else void this.runPrompt(this.initialPrompt);
    }
  }

  cleanup(): void {
    if (!this.started) return;
    this.started = false;
    if (this.renderTimer) clearTimeout(this.renderTimer);
    try {
      process.stdin.removeListener('keypress', this.onKey);
      process.stdout.removeListener('resize', this.onResize);
      if (process.stdin.isTTY) process.stdin.setRawMode(false);
    } catch {
      // 终端已关闭时忽略
    }
    process.stdout.write('\x1b[?25h\x1b[?1049l');
  }

  private onResize = (): void => {
    this.viewDirty = true;
    this.render();
  };

  private inputText(): string {
    return this.input.join('');
  }

  private setInput(text: string): void {
    this.input = Array.from(text);
    this.cursor = this.input.length;
  }

  private insert(text: string): void {
    this.input.splice(this.cursor, 0, ...Array.from(text));
    this.cursor += Array.from(text).length;
    this.scroll = 0;
  }

  /** 输入是单个 /xxx token 时打开命令面板；含空格（已带参数）则关闭 */
  private get menuQuery(): string | null {
    if (this.busy || this.confirmState || this.menuDismissed) return null;
    const text = this.inputText();
    if (!text.startsWith('/') || /\s/.test(text) || text.length > 40) return null;
    return text.slice(1).toLowerCase();
  }

  private get menuMatches(): CommandSpec[] {
    const query = this.menuQuery;
    if (query === null) return [];
    return this.commands.filter((c) => c.name.toLowerCase().startsWith(query)).slice(0, 8);
  }

  private commandList(): string {
    return commandListText(this.commands);
  }

  private menuViewLines(cols: number): ViewLine[] {
    const matches = this.menuMatches;
    if (matches.length === 0) return [];
    const selected = clamp(this.menuIndex, 0, matches.length - 1);
    const lines: ViewLine[] = [
      { text: '  / 命令  ·  ↑↓ 选择  ·  Tab 补全  ·  Enter 执行  ·  Esc 关闭', style: ANSI.gray + ANSI.bold },
    ];
    for (let i = 0; i < matches.length; i++) {
      const command = matches[i];
      const label = `/${command.name}${command.usage ? ' ' + command.usage : ''}`;
      const tag = command.source === 'builtin' ? '' : command.source === 'project' ? ' [项目]' : ' [全局]';
      const description = truncate(command.description + tag, Math.max(14, cols - 30));
      const text = `  ${i === selected ? '›' : ' '} ${label.padEnd(20)}${description}`;
      lines.push({ text, style: i === selected ? ANSI.bgHeader + ANSI.white + ANSI.bold : ANSI.gray });
    }
    return lines;
  }

  private onKey = (str: string | undefined, rawKey: KeyInfo | undefined): void => {
    const key = rawKey ?? {};
    const name = key.name ?? '';

    if (this.confirmState) {
      if (key.ctrl && name === 'c') {
        this.resolveConfirm('no');
        return;
      }
      const char = (str ?? '').toLowerCase();
      if (char === 'y' || name === 'return') this.resolveConfirm('yes');
      else if (char === 'n' || name === 'escape') this.resolveConfirm('no');
      else if (char === 'a') this.resolveConfirm('always');
      return;
    }

    if (key.ctrl && name === 'c') {
      if (this.busy) {
        this.abort?.abort();
        this.status = '正在取消…';
      } else if (Date.now() - this.lastCtrlC < 1200) {
        this.quit();
        return;
      } else {
        this.lastCtrlC = Date.now();
        this.status = '再按一次 Ctrl+C 退出';
      }
      this.schedule();
      return;
    }
    this.lastCtrlC = 0;

    if (key.ctrl && name === 'd' && this.input.length === 0) {
      this.quit();
      return;
    }
    if (key.ctrl && name === 'l') {
      this.viewDirty = true;
      this.render();
      return;
    }
    if (name === 'pageup') {
      this.scroll += 8;
      this.schedule();
      return;
    }
    if (name === 'pagedown') {
      this.scroll = Math.max(0, this.scroll - 8);
      this.schedule();
      return;
    }
    if (key.ctrl && name === 'u' && this.busy) {
      this.abort?.abort();
      return;
    }

    if (this.busy) {
      if (name === 'escape') this.abort?.abort();
      return;
    }
    // Ctrl+J 在多数终端里就是 \n，readline 可能把它报成 enter；优先按换行处理
    if (key.sequence === '\n') {
      this.insert('\n');
      this.schedule();
      return;
    }
    const matches = this.menuMatches;
    if (matches.length > 0) {
      const selected = matches[clamp(this.menuIndex, 0, matches.length - 1)];
      if (name === 'up') {
        this.menuIndex = (this.menuIndex - 1 + matches.length) % matches.length;
        this.schedule();
        return;
      }
      if (name === 'down') {
        this.menuIndex = (this.menuIndex + 1) % matches.length;
        this.schedule();
        return;
      }
      if (name === 'tab') {
        this.setInput('/' + selected.name + (selected.usage ? ' ' : ''));
        this.menuDismissed = true;
        this.menuIndex = 0;
        this.schedule();
        return;
      }
      if (name === 'return' || name === 'enter') {
        this.setInput('/' + selected.name);
        this.menuDismissed = true;
        this.submit();
        return;
      }
    }
    if (name === 'escape') {
      if (this.menuQuery !== null) this.menuDismissed = true;
      else {
        this.setInput('');
        this.status = '';
      }
      this.schedule();
      return;
    }

    if (key.ctrl) {
      switch (name) {
        case 'j':
          this.insert('\n');
          break;
        case 'a':
          this.cursor = 0;
          break;
        case 'e':
          this.cursor = this.input.length;
          break;
        case 'u':
          this.setInput('');
          break;
        case 'k':
          this.input.splice(this.cursor);
          break;
        case 'w': {
          let end = this.cursor;
          while (end > 0 && /\s/.test(this.input[end - 1])) end--;
          while (end > 0 && !/\s/.test(this.input[end - 1])) end--;
          this.input.splice(end, this.cursor - end);
          this.cursor = end;
          break;
        }
        default:
          return;
      }
      this.menuDismissed = false;
      this.menuIndex = 0;
      this.schedule();
      return;
    }

    switch (name) {
      case 'return':
      case 'enter':
        this.submit();
        return;
      case 'backspace':
        if (this.cursor > 0) {
          this.input.splice(this.cursor - 1, 1);
          this.cursor--;
        }
        break;
      case 'delete':
        this.input.splice(this.cursor, 1);
        break;
      case 'left':
        this.cursor = Math.max(0, this.cursor - 1);
        break;
      case 'right':
        this.cursor = Math.min(this.input.length, this.cursor + 1);
        break;
      case 'home':
        this.cursor = 0;
        break;
      case 'end':
        this.cursor = this.input.length;
        break;
      case 'up':
        if (this.history.length > 0) {
          this.historyIndex = this.historyIndex < 0 ? this.history.length - 1 : Math.max(0, this.historyIndex - 1);
          this.setInput(this.history[this.historyIndex]);
        }
        break;
      case 'down':
        if (this.historyIndex >= 0) {
          this.historyIndex++;
          if (this.historyIndex >= this.history.length) {
            this.historyIndex = -1;
            this.setInput('');
          } else {
            this.setInput(this.history[this.historyIndex]);
          }
        }
        break;
      default: {
        const printable = typeof str === 'string' && str.length > 0 && !key.meta && !/[\x00-\x1f\x7f]/.test(str);
        if (!printable) return;
        this.insert(key.name === 'space' ? ' ' : str);
      }
    }
    this.menuDismissed = false;
    this.menuIndex = 0;
    this.schedule();
  };

  private submit(): void {
    const text = this.inputText().trim();
    this.setInput('');
    this.menuDismissed = false;
    this.menuIndex = 0;
    if (!text) return;
    this.history.push(text);
    this.historyIndex = -1;
    this.scroll = 0;
    if (text.startsWith('/')) {
      void this.runSlashCommand(text);
    } else {
      void this.runPrompt(text);
    }
    this.schedule();
  }

  private async runPrompt(text: string): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.abort = new AbortController();
    const ctx: AgentContext = {
      cfg: this.cfg,
      session: this.session,
      signal: this.abort.signal,
      emit: (event) => this.onAgentEvent(event),
      confirm: (request) => this.askConfirm(request),
      onSave: () => saveSession(this.cfg.dataDir, this.session),
    };
    this.schedule();
    try {
      await runTurn(text, ctx);
    } finally {
      this.busy = false;
      this.abort = null;
      this.status = '';
      this.schedule();
    }
  }

  private onAgentEvent(event: AgentEvent): void {
    if (event.type === 'message' || event.type === 'update' || event.type === 'delta' || event.type === 'error') {
      this.viewDirty = true;
    } else if (event.type === 'status') {
      this.status = event.text;
    }
    this.schedule();
  }

  private askConfirm(request: ApprovalRequest): Promise<ApprovalAnswer> {
    return new Promise((resolve) => {
      this.confirmState = { request, resolve };
      this.schedule();
    });
  }

  private resolveConfirm(answer: ApprovalAnswer): void {
    const state = this.confirmState;
    this.confirmState = null;
    state?.resolve(answer);
    this.status = '';
    this.schedule();
  }

  private pushInfo(text: string): void {
    this.session.messages.push(makeMessage('info', text));
    saveSession(this.cfg.dataDir, this.session);
    this.viewDirty = true;
    this.schedule();
  }

  private async runSlashCommand(raw: string): Promise<void> {
    const [command, ...rest] = raw.slice(1).split(/\s+/);
    const arg = rest.join(' ').trim();

    if (!isBuiltin(command)) {
      const custom = this.commands.find((c) => c.source !== 'builtin' && c.name === command.toLowerCase());
      if (custom?.prompt) {
        const prompt = renderPrompt(custom.prompt, arg);
        if (!prompt) {
          this.pushInfo(`自定义命令 /${custom.name} 的内容为空。`);
          return;
        }
        this.pushInfo(`执行自定义命令 /${custom.name}${arg ? ' ' + arg : ''}`);
        await this.runPrompt(prompt);
        return;
      }
    }

    switch (command) {
      case 'help':
      case '?':
        this.pushInfo(`${HELP}\n\n当前可用命令：\n${this.commandList()}`);
        return;
      case 'commands':
        this.pushInfo(`全部命令（输入 / 打开命令面板，Tab 补全）：\n${this.commandList()}`);
        return;
      case 'reload': {
        this.commands = allCommands(this.cfg);
        const customCount = this.commands.filter((c) => c.source !== 'builtin').length;
        this.pushInfo(`已重新加载命令：内置 ${this.commands.length - customCount} 个，自定义 ${customCount} 个。`);
        return;
      }
      case 'quit':
      case 'exit':
      case 'q':
        this.quit();
        return;
      case 'new':
      case 'clear': {
        saveSession(this.cfg.dataDir, this.session);
        this.session = createSession(this.cfg.cwd);
        this.viewDirty = true;
        this.pushInfo('已新建会话。');
        return;
      }
      case 'sessions': {
        const items = listSessions(this.cfg.dataDir, this.cfg.cwd).slice(0, 12);
        const body = items.length
          ? items.map((s) => `  ${s.id}  ${new Date(s.updatedAt).toLocaleString()}  ${s.title}`).join('\n')
          : '  （暂无会话）';
        this.pushInfo(`本项目的会话（/resume <id> 恢复）：\n${body}`);
        return;
      }
      case 'resume': {
        const found = arg ? loadSession(this.cfg.dataDir, arg) : latestSession(this.cfg.dataDir, this.cfg.cwd);
        if (!found) {
          this.pushInfo('未找到该会话。');
          return;
        }
        this.session = found;
        this.viewDirty = true;
        this.pushInfo(`已恢复会话 ${found.id}（${found.messages.length} 条消息）。`);
        return;
      }
      case 'model': {
        if (!arg) {
          this.pushInfo(`当前模型：${this.cfg.model}\n用法：/model <名称>`);
          return;
        }
        this.cfg.model = arg;
        saveConfig(this.cfg, { model: arg });
        this.pushInfo(`模型已切换为 ${arg}。`);
        return;
      }
      case 'provider': {
        const preset = PRESETS[arg];
        if (!preset) {
          this.pushInfo(`未知服务商。可选：${Object.keys(PRESETS).join(' / ')}`);
          return;
        }
        this.cfg.provider = arg;
        this.cfg.baseURL = preset.baseURL;
        this.cfg.model = preset.model;
        saveConfig(this.cfg, { provider: arg, baseURL: preset.baseURL, model: preset.model });
        this.pushInfo(`已切换到 ${arg} / ${preset.model}。密钥仍从环境变量读取。`);
        return;
      }
      case 'config':
        this.pushInfo(
          `当前配置：\n  ${describeConfig(this.cfg)}\n  baseURL: ${this.cfg.baseURL || '(mock)'}\n  工作目录: ${this.cfg.cwd}\n  授权模式: ${this.cfg.approval}\n  数据目录: ${this.cfg.dataDir}\n  会话: ${this.session.id}\n\n配置模板：\n${printConfigTemplate()}`,
        );
        return;
      case 'cost':
        this.pushInfo(
          `本会话 token 用量：输入 ${this.session.usage.input}，输出 ${this.session.usage.output}，共 ${this.session.usage.input + this.session.usage.output}（以服务端上报为准）。`,
        );
        return;
      case 'init': {
        const target = path.join(this.cfg.cwd, 'AGENTS.md');
        if (fs.existsSync(target)) {
          this.pushInfo('AGENTS.md 已存在，未覆盖。');
          return;
        }
        const template = `# 项目约定\n\n## 概览\n<!-- 一句话说明这个项目的用途 -->\n\n## 常用命令\n- 安装依赖：\n- 运行测试：\n- 类型检查 / 构建：\n\n## 代码约定\n<!-- 命名、目录结构、错误处理、提交规范等 -->\n\n## 注意事项\n<!-- 不要修改的文件、需要人工确认的操作等 -->\n`;
        fs.writeFileSync(target, template, 'utf8');
        this.pushInfo('已生成 AGENTS.md，后续提问会自动注入系统提示。');
        return;
      }
      case 'diff': {
        const result = await executeTool('bash', { command: 'git diff --stat && git diff --no-color' }, this.cfg);
        this.pushInfo(`$ git diff\n${result.output.slice(0, 8000)}`);
        return;
      }
      case 'export': {
        const target = arg || `forge-session-${this.session.id}.md`;
        let abs: string;
        try {
          abs = resolveWithin(this.cfg.cwd, target);
        } catch (err) {
          this.pushInfo(`导出失败：${err instanceof Error ? err.message : String(err)}`);
          return;
        }
        const messages = this.session.messages.filter((m) => m.role !== 'info' && m.content);
        const body = messages
          .map((m) => {
            const title = m.role === 'user' ? '你' : m.role === 'tool' ? `工具 ${m.toolName ?? ''}` : 'Forge';
            return `## ${title}\n\n${m.content}`;
          })
          .join('\n\n---\n\n');
        fs.writeFileSync(abs, `# Forge 会话 ${this.session.id}\n\n${body}\n`, 'utf8');
        this.pushInfo(`已导出 ${messages.length} 条消息到 ${target}。`);
        return;
      }
      case 'compact': {
        const ctx: AgentContext = {
          cfg: this.cfg,
          session: this.session,
          emit: (e) => this.onAgentEvent(e),
          confirm: async () => 'yes',
        };
        try {
          const result = await compactSession(ctx);
          this.viewDirty = true;
          this.pushInfo(result);
        } catch (err) {
          this.pushInfo(`压缩失败：${err instanceof Error ? err.message : String(err)}`);
        }
        return;
      }
      default:
        if (command.startsWith('!')) {
          const shellCommand = (command.slice(1) + (arg ? ' ' + arg : '')).trim();
          if (!shellCommand) {
            this.pushInfo('用法：/! <命令>');
            return;
          }
          const result = await executeTool('bash', { command: shellCommand }, this.cfg);
          this.pushInfo(`$ ${shellCommand}\n${result.output}`);
          return;
        }
        this.pushInfo(`未知命令 /${command}。输入 / 打开命令面板，或用 /commands 查看全部命令。`);
    }
  }

  private quit(): void {
    saveSession(this.cfg.dataDir, this.session);
    this.cleanup();
    this.onExit();
  }

  private schedule(): void {
    if (!this.started || this.renderTimer) return;
    this.renderTimer = setTimeout(() => {
      this.renderTimer = null;
      this.render();
    }, 16);
  }

  private addLines(lines: ViewLine[], text: string, cols: number, style = '', prefix = '  '): void {
    const width = Math.max(10, cols - stringWidth(prefix) - 1);
    for (const line of wrapText(text, width)) lines.push({ text: prefix + line, style });
  }

  private renderAssistant(lines: ViewLine[], message: Message, cols: number): void {
    lines.push({ text: `◆ forge · ${this.cfg.model}`, style: ANSI.magenta + ANSI.bold });
    let text = message.content;
    if (message.status === 'streaming') text += '▊';
    let inCode = false;
    for (const raw of (text || ' ').split('\n')) {
      if (/^\s*```/.test(raw)) {
        inCode = !inCode;
        continue;
      }
      let display = raw || ' ';
      let style = '';
      if (inCode) {
        style = ANSI.bgCode + ANSI.white;
      } else if (/^#{1,6}\s/.test(raw)) {
        display = raw.replace(/^#{1,6}\s+/, '') + ' ';
        style = ANSI.bold + ANSI.cyan;
      } else {
        display = raw.replace(/^(\s*)[-*]\s+/, '$1• ');
      }
      this.addLines(lines, display, cols, style, inCode ? '    ' : '  ');
    }
  }

  private renderTool(lines: ViewLine[], message: Message, cols: number): void {
    const status = message.status ?? 'done';
    const icon = status === 'running' || status === 'pending' ? '◌' : status === 'denied' ? '⊘' : status === 'error' ? '✗' : '✓';
    const style =
      status === 'error' ? ANSI.red :
      status === 'denied' ? ANSI.yellow :
      status === 'running' || status === 'pending' ? ANSI.cyan : ANSI.green;
    const label = `  ${icon} ${message.toolName ?? 'tool'} ${truncate(message.detail ?? '', Math.max(12, cols - 20))}`;
    lines.push({ text: label, style });
    if (message.content) {
      const contentLines = message.content.split('\n');
      const width = Math.max(12, cols - 8);
      for (const line of contentLines.slice(0, 5)) {
        lines.push({ text: '      ' + truncate(line, width), style: ANSI.gray });
      }
      if (contentLines.length > 5) {
        lines.push({ text: `      … 共 ${contentLines.length} 行`, style: ANSI.gray });
      }
    }
  }

  private buildView(cols: number): ViewLine[] {
    const lines: ViewLine[] = [
      { text: '', style: '' },
      { text: `  Forge · 终端编程助手   ${describeConfig(this.cfg)}`, style: ANSI.bold },
      { text: `  工作目录 ${this.cfg.cwd}`, style: ANSI.gray },
      { text: `  会话 ${this.session.id}  ·  输入 / 打开命令菜单`, style: ANSI.gray },
      { text: '', style: '' },
    ];
    for (const message of this.session.messages) {
      switch (message.role) {
        case 'user':
          lines.push({ text: '❯ 你', style: ANSI.cyan + ANSI.bold });
          this.addLines(lines, message.content, cols, ANSI.white, '  ');
          lines.push({ text: '', style: '' });
          break;
        case 'assistant':
          this.renderAssistant(lines, message, cols);
          lines.push({ text: '', style: '' });
          break;
        case 'tool':
          this.renderTool(lines, message, cols);
          break;
        case 'info':
          this.addLines(lines, message.content, cols, ANSI.yellow, '  ℹ ');
          lines.push({ text: '', style: '' });
          break;
        case 'system':
          this.addLines(lines, message.content, cols, ANSI.gray, '  ');
          break;
      }
    }
    return lines;
  }

  private inputViewLines(cols: number): ViewLine[] {
    if (this.confirmState) {
      const { request } = this.confirmState;
      const lines: ViewLine[] = [
        { text: `  ⚠ 需要授权：${request.name}  ${truncate(request.detail, Math.max(12, cols - 30))}`, style: ANSI.yellow + ANSI.bold },
      ];
      for (const line of request.preview.split('\n').slice(0, 3)) {
        lines.push({ text: '  │ ' + truncate(line, Math.max(12, cols - 8)), style: ANSI.gray });
      }
      lines.push({ text: '  允许执行？ y 是 / n 否 / a 本会话始终允许 / Esc 拒绝', style: ANSI.yellow });
      return lines;
    }
    if (this.busy) {
      return [{ text: `  ◌ ${this.status || '处理中…'}   (Esc 取消)`, style: ANSI.cyan }];
    }
    const before = this.input.slice(0, this.cursor).join('');
    const after = this.input.slice(this.cursor).join('');
    const display = before + '▏' + after;
    const width = Math.max(10, cols - 4);
    const wrapped = wrapText(display, width);
    return wrapped.map((line) => ({ text: '  ❯ ' + line, style: ANSI.white + ANSI.bgInput }));
  }

  private headerLine(cols: number): string {
    const text = ` Forge  │  ${this.cfg.model}  │  ${truncate(this.cfg.cwd, Math.max(14, Math.floor(cols / 4)))}  │  ${this.session.id}`;
    return fit(text, cols, '…');
  }

  private footerLine(cols: number): string {
    const left = ` ${this.status || (this.busy ? '处理中…' : '就绪')}`;
    const right = `↑${formatNumber(this.session.usage.input)} ↓${formatNumber(this.session.usage.output)} tokens  │  ${this.busy ? 'Esc 取消' : 'Enter 发送 · Ctrl+J 换行 · / 命令菜单'}  `;
    const gap = Math.max(1, cols - stringWidth(left) - stringWidth(right));
    return fit(left + ' '.repeat(gap) + right, cols);
  }

  private render(): void {
    if (!this.started) return;
    const rows = Math.max(10, process.stdout.rows || 24);
    const cols = Math.max(40, process.stdout.columns || 80);
    if (this.viewDirty) {
      this.view = this.buildView(cols);
      this.viewDirty = false;
    }
    const inputLines = this.inputViewLines(cols);
    const menuLines = this.menuViewLines(cols);
    const inputHeight = clamp(inputLines.length, 1, 6);
    const shownInput = inputLines.slice(-inputHeight);
    const bodyHeight = Math.max(3, rows - inputHeight - menuLines.length - 4);
    const maxStart = Math.max(0, this.view.length - bodyHeight);
    const start = clamp(maxStart - this.scroll, 0, maxStart);
    const visible = this.view.slice(start, start + bodyHeight);

    const lines: string[] = [];
    lines.push(paint(fit(this.headerLine(cols), cols), ANSI.bgHeader + ANSI.white + ANSI.bold));
    lines.push(paint(fit('─'.repeat(cols), cols), ANSI.gray));
    for (let i = 0; i < bodyHeight; i++) {
      const line = visible[i];
      lines.push(line ? (line.style ? paint(fit(line.text, cols), line.style) : fit(line.text, cols)) : fit('', cols));
    }
    lines.push(paint(fit('─'.repeat(cols), cols), ANSI.gray));
    for (const line of menuLines) {
      lines.push(line.style ? paint(fit(line.text, cols), line.style) : fit(line.text, cols));
    }
    for (const line of shownInput) {
      lines.push(line.style ? paint(fit(line.text, cols), line.style) : fit(line.text, cols));
    }
    lines.push(paint(fit(this.footerLine(cols), cols), ANSI.bgInput + ANSI.gray));
    process.stdout.write('\x1b[H' + lines.join('\n') + '\x1b[J');
  }
}
