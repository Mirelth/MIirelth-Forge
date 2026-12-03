import readline from 'node:readline';
import type {
  AgentEvent,
  ApprovalAnswer,
  ApprovalRequest,
  Config,
  Session,
  SubagentActivity,
} from '../types.ts';
import { runTurn, type AgentContext } from '../agent/loop.ts';
import { ApprovalPolicy } from '../agent/approval.ts';
import { SnapshotStore } from '../agent/snapshot.ts';
import { SubagentPool } from '../agent/subagent.ts';
import { McpRegistry } from '../tools/mcp/registry.ts';
import { disposeAllLsp } from '../tools/lsp.ts';
import { configWarning } from '../config/config.ts';
import { pendingProjectHooks, trustProjectHooks } from '../config/hooks.ts';
import { makeMessage, SessionSaver } from '../session/session.ts';
import { Screen } from './screen.ts';
import { allCommands, type CommandSpec } from './commands.ts';
import { InputEditor } from './input.ts';
import { ConfirmQueue } from './confirm.ts';
import { runSlashCommand } from './slash.ts';
import { buildMessageView, footerLine, headerLine, renderMenuLines, type ViewLine } from './view.ts';
import { ANSI, clamp, fitStyled, paint } from '../util/text.ts';

interface KeyInfo {
  name?: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
  sequence?: string;
}

export class TUI {
  private cfg: Config;
  private session: Session;
  private readonly onExit: () => void;
  private readonly initialPrompt: string | undefined;

  private started = false;
  private screen = new Screen();
  private editor = new InputEditor();
  private confirms = new ConfirmQueue();
  private scroll = 0;
  private status = '';
  private busy = false;
  private abort: AbortController | null = null;
  /** 本会话是否已就项目级 hooks 询问过信任（拒绝后不再反复弹） */
  private hooksTrustAsked = false;
  private approval: ApprovalPolicy;
  private snapshots: SnapshotStore;
  private saver: SessionSaver;
  private mcp: McpRegistry | null = null;
  private mcpReady: Promise<void> | null = null;
  private mcpStatus: string[] = [];
  private subagents: SubagentActivity[] = [];
  private expandedSubagent: string | null = null;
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
    this.approval = new ApprovalPolicy(cfg.approval);
    this.snapshots = new SnapshotStore(cfg.cwd, cfg.dataDir, session.id);
    this.saver = new SessionSaver(cfg.dataDir, () => this.session);
    // 后台连接 MCP，不阻塞首帧
    void this.startMcp();
  }

  /** 重建 MCP registry：信任状态变化后要关掉旧连接再按新配置重连 */
  private startMcp(): Promise<void> {
    this.mcpStatus = [];
    this.mcpReady = McpRegistry.create(this.cfg, (text) => {
      this.mcpStatus.push(text);
      this.status = text;
      this.schedule();
    }).then((registry) => {
      this.mcp = registry;
      this.viewDirty = true;
      this.schedule();
    });
    return this.mcpReady;
  }

  start(): void {
    // Windows 传统 conhost 不支持 SGR 鼠标捕获，降级不开鼠标。
    // Windows Terminal / VSCode / ConEmu / Cmder 等现代终端有各自的环境标记，不能误判
    const modernTerminal = !!(process.env.WT_SESSION || process.env.TERM_PROGRAM || process.env.ConEmuANSI || process.env.ConEmuPID || process.env.CMDER_ROOT);
    const legacyConsole = process.platform === 'win32' && !modernTerminal;
    this.screen.start(legacyConsole);
    this.started = true;
    readline.emitKeypressEvents(process.stdin);
    if (process.stdin.isTTY) process.stdin.setRawMode(true);
    process.stdin.on('keypress', this.onKey);
    process.stdout.on('resize', this.onResize);
    process.stdin.resume();
    const warning = configWarning(this.cfg);
    if (warning) this.pushInfo(warning);
    this.render();
    if (this.initialPrompt) {
      if (this.initialPrompt.startsWith('/')) void this.dispatchSlash(this.initialPrompt);
      else void this.runPrompt(this.initialPrompt);
    }
  }

  cleanup(): void {
    this.saver.dispose();
    void this.mcp?.close();
    void disposeAllLsp();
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
    this.screen.stop();
  }

  private onResize = (): void => {
    this.viewDirty = true;
    this.screen.invalidate();
    this.render();
  };

  /** 输入是单个 /xxx token 时打开命令面板；含空格（已带参数）则关闭 */
  private get menuQuery(): string | null {
    if (this.busy || this.confirms.current || this.menuDismissed) return null;
    const text = this.editor.text();
    if (!text.startsWith('/') || /\s/.test(text) || text.length > 40) return null;
    return text.slice(1).toLowerCase();
  }

  private get menuMatches(): CommandSpec[] {
    const query = this.menuQuery;
    if (query === null) return [];
    return this.commands.filter((c) => c.name.toLowerCase().startsWith(query)).slice(0, 8);
  }

  private onKey = (str: string | undefined, rawKey: KeyInfo | undefined): void => {
    const key = rawKey ?? {};
    const name = key.name ?? '';
    const sequence = key.sequence ?? str ?? '';

    const paste = this.editor.consumePaste(sequence);
    if (paste.active) {
      this.scroll = 0;
      this.schedule();
      if (!paste.rest) return;
      this.onKey(paste.rest, { ...key, sequence: paste.rest, name: paste.rest.length === 1 ? paste.rest : '' });
      return;
    }

    // 鼠标滚轮：SGR 编码 \x1b[<b;x;yM，b=64 上滚、65 下滚
    const mouse = /^\x1b\[<(\d+);\d+;\d+[Mm]$/.exec(sequence);
    if (mouse) {
      const button = Number(mouse[1]);
      if (button === 64) {
        this.scroll += 8;
        this.schedule();
      } else if (button === 65) {
        this.scroll = Math.max(0, this.scroll - 8);
        this.schedule();
      }
      return;
    }

    if (this.confirms.current) {
      if ((key.ctrl && name === 'c') || name === 'escape') {
        this.confirms.rejectAll();
        if (this.busy) this.abort?.abort();
        this.status = '';
        this.schedule();
        return;
      }
      const char = (str ?? '').toLowerCase();
      if (char === 'y' || name === 'return') this.resolveConfirm('yes');
      else if (char === 'n') this.resolveConfirm('no');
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

    if (key.ctrl && name === 'd' && this.editor.length === 0) {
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
      this.editor.insert('\n');
      this.scroll = 0;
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
        this.editor.setText('/' + selected.name + (selected.usage ? ' ' : ''));
        this.menuDismissed = true;
        this.menuIndex = 0;
        this.schedule();
        return;
      }
      if (name === 'return' || name === 'enter') {
        this.editor.setText('/' + selected.name);
        this.menuDismissed = true;
        this.submit();
        return;
      }
    }
    if (name === 'escape') {
      if (this.menuQuery !== null) this.menuDismissed = true;
      else {
        this.editor.clear();
        this.status = '';
      }
      this.schedule();
      return;
    }

    if (name === 'tab' && this.subagents.length > 0) {
      const target = [...this.subagents].reverse().find((a) => a.status === 'running') ?? this.subagents.at(-1);
      if (target) this.expandedSubagent = this.expandedSubagent === target.id ? null : target.id;
      this.viewDirty = true;
      this.schedule();
      return;
    }

    if (key.ctrl) {
      switch (name) {
        case 'j': this.editor.insert('\n'); this.scroll = 0; break;
        case 'a': this.editor.moveHome(); break;
        case 'e': this.editor.moveEnd(); break;
        case 'u': this.editor.clear(); break;
        case 'k': this.editor.killToEnd(); break;
        case 'w': this.editor.deleteWordBack(); break;
        default: return;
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
      case 'backspace': this.editor.backspace(); break;
      case 'delete': this.editor.deleteForward(); break;
      case 'left': this.editor.moveLeft(); break;
      case 'right': this.editor.moveRight(); break;
      case 'home': this.editor.moveHome(); break;
      case 'end': this.editor.moveEnd(); break;
      case 'up': this.editor.historyPrev(); break;
      case 'down': this.editor.historyNext(); break;
      default: {
        const printable = typeof str === 'string' && str.length > 0 && !key.meta && !/[\x00-\x1f\x7f]/.test(str);
        if (!printable) return;
        this.editor.insert(key.name === 'space' ? ' ' : str);
        this.scroll = 0;
      }
    }
    this.menuDismissed = false;
    this.menuIndex = 0;
    this.schedule();
  };

  private submit(): void {
    const text = this.editor.commit();
    this.menuDismissed = false;
    this.menuIndex = 0;
    if (!text) return;
    this.scroll = 0;
    if (text.startsWith('/')) {
      void this.dispatchSlash(text);
    } else {
      void this.runPrompt(text);
    }
    this.schedule();
  }

  private async dispatchSlash(raw: string): Promise<void> {
    await runSlashCommand(raw, {
      cfg: this.cfg,
      getSession: () => this.session,
      setSession: (session) => { this.session = session; },
      getCommands: () => this.commands,
      setCommands: (commands) => { this.commands = commands; },
      approval: this.approval,
      getSnapshots: () => this.snapshots,
      resetSnapshots: (id) => { this.snapshots = new SnapshotStore(this.cfg.cwd, this.cfg.dataDir, id); },
      getMcpStatus: () => this.mcpStatus,
      reloadMcp: async () => {
        if (this.mcpReady) await this.mcpReady;
        const old = this.mcp;
        this.mcp = null;
        await old?.close();
        await this.startMcp();
      },
      setHooksTrustAsked: (asked) => { this.hooksTrustAsked = asked; },
      flushSession: () => this.saver.flush(true),
      markViewDirty: () => { this.viewDirty = true; },
      pushInfo: (text) => this.pushInfo(text),
      askConfirm: (req, label) => this.askConfirm(req, label),
      runPrompt: (prompt) => this.runPrompt(prompt),
      onAgentEvent: (ev) => this.onAgentEvent(ev),
      quit: () => this.quit(),
    });
  }

  private async runPrompt(text: string): Promise<void> {
    if (this.busy) return;
    // 项目级 hooks 来自仓库，可能执行任意命令：首次使用必须显式信任
    if (!this.hooksTrustAsked) {
      const pending = pendingProjectHooks(this.cfg);
      if (pending) {
        this.hooksTrustAsked = true;
        const answer = await this.askConfirm({
          name: 'hooks',
          detail: '.forge/hooks.json',
          preview: pending,
          rule: '',
        }, '项目钩子信任');
        if (answer !== 'no') {
          trustProjectHooks(this.cfg);
          this.pushInfo('已信任本项目的 hooks 配置（内容变更后会再次询问）。');
        } else {
          this.pushInfo('未信任项目级 hooks，本次会话不会执行它们（可用 /hooks-trust 重新确认）。');
        }
      }
    }
    this.busy = true;
    this.abort = new AbortController();
    if (this.mcpReady) await this.mcpReady;
    const signal = this.abort.signal;
    const pool = new SubagentPool({
      cfg: this.cfg,
      approval: this.approval,
      snapshots: this.snapshots,
      signal,
      emit: (event) => this.onAgentEvent(event),
      confirm: (request, label) => this.askConfirm(request, label),
    });
    this.subagents = [];
    this.expandedSubagent = null;
    const ctx: AgentContext = {
      cfg: this.cfg,
      session: this.session,
      signal,
      emit: (event) => this.onAgentEvent(event),
      confirm: (request) => this.askConfirm(request),
      approval: this.approval,
      snapshots: this.snapshots,
      subagents: pool,
      mcp: this.mcp ?? undefined,
      onSave: () => this.saver.schedule(),
    };
    this.schedule();
    try {
      await runTurn(text, ctx);
    } finally {
      this.saver.flush(true);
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
    } else if (event.type === 'subagent') {
      const index = this.subagents.findIndex((a) => a.id === event.activity.id);
      if (index >= 0) this.subagents[index] = { ...event.activity };
      else this.subagents.push({ ...event.activity });
      this.viewDirty = true;
    }
    this.schedule();
  }

  private askConfirm(request: ApprovalRequest, label?: string): Promise<ApprovalAnswer> {
    const { promise, becameActive } = this.confirms.ask(request, label);
    if (becameActive) this.schedule();
    return promise;
  }

  private resolveConfirm(answer: ApprovalAnswer): void {
    this.confirms.resolve(answer);
    this.status = '';
    this.schedule();
  }

  private pushInfo(text: string): void {
    this.session.messages.push(makeMessage('info', text));
    this.saver.schedule();
    this.viewDirty = true;
    this.schedule();
  }

  private quit(): void {
    this.saver.flush(true);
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

  private inputViewLines(cols: number): ViewLine[] {
    if (this.confirms.current) return this.confirms.renderLines(cols);
    if (this.busy) {
      return [{ text: `  ◌ ${this.status || '处理中…'}   (Esc 取消)`, style: ANSI.cyan }];
    }
    return this.editor.renderLines(cols);
  }

  private render(): void {
    if (!this.started) return;
    const rows = Math.max(10, process.stdout.rows || 24);
    const cols = Math.max(40, process.stdout.columns || 80);
    if (this.viewDirty) {
      this.view = buildMessageView(this.cfg, this.session, this.subagents, this.expandedSubagent, cols);
      this.viewDirty = false;
    }
    const inputLines = this.inputViewLines(cols);
    const menuLines = renderMenuLines(this.menuMatches, this.menuIndex, cols);
    const inputHeight = clamp(inputLines.length, 1, 6);
    const shownInput = inputLines.slice(-inputHeight);
    const bodyHeight = Math.max(3, rows - inputHeight - menuLines.length - 4);
    const maxStart = Math.max(0, this.view.length - bodyHeight);
    const start = clamp(maxStart - this.scroll, 0, maxStart);
    const visible = this.view.slice(start, start + bodyHeight);

    const lines: string[] = [];
    const full = (text: string, style = ''): string =>
      style ? paint(fitStyled(text, cols), style) : fitStyled(text, cols);
    lines.push(full(headerLine(this.cfg, this.session, cols), ANSI.bgHeader + ANSI.white + ANSI.bold));
    lines.push(full('─'.repeat(cols), ANSI.gray));
    for (let i = 0; i < bodyHeight; i++) {
      const line = visible[i];
      lines.push(line ? full(line.text, line.style) : full(''));
    }
    lines.push(full('─'.repeat(cols), ANSI.gray));
    for (const line of menuLines) lines.push(full(line.text, line.style));
    for (const line of shownInput) lines.push(full(line.text, line.style));
    lines.push(full(footerLine(this.status, this.busy, this.session.usage, cols), ANSI.bgInput + ANSI.gray));
    this.screen.draw(lines);
  }
}
