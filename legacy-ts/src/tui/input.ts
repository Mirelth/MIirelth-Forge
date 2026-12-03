import { ANSI, wrapText } from '../util/text.ts';
import type { ViewLine } from './view.ts';

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

/**
 * 纯内存输入编辑器：管理光标、历史记录与跨分块括号粘贴，
 * 不依赖 TTY，便于单元测试。
 */
export class InputEditor {
  private chars: string[] = [];
  private cursor = 0;
  private history: string[] = [];
  private historyIndex = -1;
  private pasting = false;
  private pasteBuffer = '';

  get length(): number {
    return this.chars.length;
  }

  get cursorPos(): number {
    return this.cursor;
  }

  text(): string {
    return this.chars.join('');
  }

  setText(value: string): void {
    this.chars = Array.from(value);
    this.cursor = this.chars.length;
  }

  insert(value: string): void {
    const items = Array.from(value);
    this.chars.splice(this.cursor, 0, ...items);
    this.cursor += items.length;
  }

  backspace(): void {
    if (this.cursor <= 0) return;
    this.chars.splice(this.cursor - 1, 1);
    this.cursor--;
  }

  deleteForward(): void {
    this.chars.splice(this.cursor, 1);
  }

  moveLeft(): void {
    this.cursor = Math.max(0, this.cursor - 1);
  }

  moveRight(): void {
    this.cursor = Math.min(this.chars.length, this.cursor + 1);
  }

  moveHome(): void {
    this.cursor = 0;
  }

  moveEnd(): void {
    this.cursor = this.chars.length;
  }

  clear(): void {
    this.setText('');
  }

  killToEnd(): void {
    this.chars.splice(this.cursor);
  }

  deleteWordBack(): void {
    let end = this.cursor;
    while (end > 0 && /\s/.test(this.chars[end - 1])) end--;
    while (end > 0 && !/\s/.test(this.chars[end - 1])) end--;
    this.chars.splice(end, this.cursor - end);
    this.cursor = end;
  }

  historyPrev(): boolean {
    if (this.history.length === 0) return false;
    this.historyIndex = this.historyIndex < 0 ? this.history.length - 1 : Math.max(0, this.historyIndex - 1);
    this.setText(this.history[this.historyIndex]);
    return true;
  }

  historyNext(): boolean {
    if (this.historyIndex < 0) return false;
    this.historyIndex++;
    if (this.historyIndex >= this.history.length) {
      this.historyIndex = -1;
      this.setText('');
    } else {
      this.setText(this.history[this.historyIndex]);
    }
    return true;
  }

  commit(): string {
    const trimmed = this.text().trim();
    this.clear();
    if (trimmed) {
      this.history.push(trimmed);
      this.historyIndex = -1;
    }
    return trimmed;
  }

  /**
   * 括号粘贴：结束标记可能跨多个 keypress 分块，尾部保留可能前缀等待下一块；
   * 收到结束标记时返回其后的剩余序列以便调用方继续按普通按键处理。
   */
  consumePaste(sequence: string): { active: boolean; rest: string; inserted: boolean } {
    if (!this.pasting) {
      if (!sequence.startsWith(PASTE_START)) return { active: false, rest: sequence, inserted: false };
      this.pasting = true;
      this.pasteBuffer = '';
      const rest = this.appendPaste(sequence.slice(PASTE_START.length));
      return { active: true, rest, inserted: true };
    }
    const rest = this.appendPaste(sequence);
    return { active: true, rest, inserted: true };
  }

  private appendPaste(text: string): string {
    this.pasteBuffer += text;
    const endAt = this.pasteBuffer.indexOf(PASTE_END);
    if (endAt >= 0) {
      const body = this.pasteBuffer.slice(0, endAt);
      const rest = this.pasteBuffer.slice(endAt + PASTE_END.length);
      this.pasting = false;
      this.pasteBuffer = '';
      if (body) this.insert(body.replace(/\r\n?/g, '\n'));
      return rest;
    }
    const keep = Math.min(PASTE_END.length - 1, this.pasteBuffer.length);
    let safe = this.pasteBuffer.length - keep;
    while (safe < this.pasteBuffer.length && !PASTE_END.startsWith(this.pasteBuffer.slice(safe))) safe++;
    const body = this.pasteBuffer.slice(0, safe);
    this.pasteBuffer = this.pasteBuffer.slice(safe);
    if (body) this.insert(body.replace(/\r\n?/g, '\n'));
    return '';
  }

  renderLines(cols: number): ViewLine[] {
    const before = this.chars.slice(0, this.cursor).join('');
    const after = this.chars.slice(this.cursor).join('');
    const display = before + '▏' + after;
    const width = Math.max(10, cols - 4);
    return wrapText(display, width).map((line) => ({ text: '  ❯ ' + line, style: ANSI.white + ANSI.bgInput }));
  }
}
