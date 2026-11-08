/**
 * 帧缓冲 + 增量重绘。
 * 全屏重画会在长会话里肉眼可见地闪，所以这里只重写发生变化的行；
 * 行数变化（窗口 resize、菜单开合）时才整屏重画。
 */
/**
 * 纯函数版的帧差量：只返回需要重写的行，便于单独测试。
 * 行数变化时整屏重画。
 */
export function frameDiff(previous, lines) {
    if (previous.length !== lines.length) {
        return '\x1b[H' + lines.join('\n') + '\x1b[J';
    }
    let out = '';
    for (let i = 0; i < lines.length; i++) {
        if (lines[i] === previous[i])
            continue;
        out += `\x1b[${i + 1};1H` + lines[i];
    }
    return out;
}
export class Screen {
    previous = [];
    started = false;
    start() {
        // 备用屏 + 隐藏光标 + 括号粘贴 + 鼠标（SGR 编码）
        process.stdout.write('\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H');
        process.stdout.write('\x1b[?2004h\x1b[?1000h\x1b[?1006h');
        this.started = true;
    }
    stop() {
        if (!this.started)
            return;
        this.started = false;
        process.stdout.write('\x1b[?1000l\x1b[?1006l\x1b[?2004l\x1b[?25h\x1b[?1049l');
    }
    get running() {
        return this.started;
    }
    /** 下一帧整屏重画（resize 后必须调用，旧行内容已失效） */
    invalidate() {
        this.previous = [];
    }
    draw(lines) {
        if (!this.started)
            return;
        const out = frameDiff(this.previous, lines);
        if (!out)
            return;
        // 关掉自动换行：每行都是整宽，写到最后一列不能让终端自己卷屏
        process.stdout.write('\x1b[?7l' + out + '\x1b[?7h');
        this.previous = lines.slice();
    }
}
