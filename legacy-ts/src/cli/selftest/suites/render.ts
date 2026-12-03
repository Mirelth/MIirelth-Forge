// 自检 suite：TUI 渲染

import { renderMarkdown } from '../../../tui/markdown.ts';
import { highlight } from '../../../tui/highlight.ts';
import { frameDiff } from '../../../tui/screen.ts';
import { fitStyled, stringWidth, stripAnsi, wrapSegments } from '../../../util/text.ts';
import type { Harness } from '../harness.ts';

export async function renderChecks(h: Harness): Promise<void> {
  const { check } = h;
  // ---- TUI 渲染 ----
  const md = renderMarkdown('## 标题\n正文有 `代码` 与 **粗体**\n\n- 项目一\n- 项目二\n\n```ts\nconst a = 1;\n```', 60);
  const mdPlain = md.map((line) => stripAnsi(line.text));
  check('渲染：Markdown 标题/列表/围栏',
    mdPlain.some((line) => line.includes('■ 标题'))
    && mdPlain.some((line) => line.includes('• 项目一'))
    && mdPlain.some((line) => line.includes('const a = 1;'))
    && mdPlain.some((line) => line.includes('│ ')),
    mdPlain.slice(0, 8).join(' / '));
  check('渲染：行内代码与粗体带样式',
    md.some((line) => line.text.includes('\x1b[36m') && stripAnsi(line.text).includes('代码'))
    && md.some((line) => line.text.includes('\x1b[1m') && stripAnsi(line.text).includes('粗体')));

  const hl = highlight('const a = "x"; // note', 'ts');
  const hlStyles = hl[0].map((seg) => `${seg.text}:${seg.style}`).join('|');
  check('渲染：代码高亮区分关键字/字符串/注释',
    hl[0].some((seg) => seg.text === 'const' && seg.style !== '')
    && hl[0].some((seg) => seg.text === '"x"' && seg.style !== '')
    && hl[0].some((seg) => seg.text.includes('//') && seg.style !== ''),
    hlStyles);

  const wrapped = wrapSegments([{ text: '中文中文中文中文', style: '\x1b[36m' }], 4);
  check('渲染：折行保留样式且不劈开 ANSI',
    wrapped.length === 4 && wrapped.every((line) => line.startsWith('\x1b[36m') && stringWidth(line) === 4),
    wrapped.map((line) => JSON.stringify(line)).join(' '));

  const padded = fitStyled('\x1b[36mab\x1b[0m', 6);
  check('渲染：fitStyled 保留样式并补齐宽度', stringWidth(padded) === 6 && padded.includes('\x1b[36m'), JSON.stringify(padded));

  const diff = frameDiff(['a', 'b', 'c'], ['a', 'X', 'c']);
  check('渲染：增量重绘只重写变化的行',
    diff.includes('\x1b[2;1H') && !diff.includes('\x1b[1;1H') && !diff.includes('\x1b[3;1H'), JSON.stringify(diff));
  check('渲染：行数变化时整屏重画', frameDiff(['a', 'b'], ['a']).startsWith('\x1b[H'));
}
