// 自检 suite：web_search 结果解析

import { executeTool } from '../../../tools/index.ts';
import { parseBing, parseDuckDuckGo } from '../../../tools/search_web.ts';
import type { Harness } from '../harness.ts';

export async function webSearchChecks(h: Harness): Promise<void> {
  const { cfg, check } = h;
  // ---- web_search 解析 ----
  {
    const sample = `
        <div class="result">
          <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa&amp;rut=x">Result <b>One</b></a>
          <a class="result__snippet" href="#">First <b>snippet</b> text</a>
        </div>
        <div class="result">
          <a class="result__a" href="https://example.org/b">Result Two</a>
          <a class="result__snippet" href="#">Second snippet</a>
        </div>`;
    const hits = parseDuckDuckGo(sample);
    check('web_search：DDG 结果解析（跳转链接还原/去标签）',
      hits.length === 2 && hits[0].url === 'https://example.com/a' && hits[0].title === 'Result One'
      && hits[0].snippet === 'First snippet text' && hits[1].url === 'https://example.org/b',
      JSON.stringify(hits).slice(0, 160));
    const empty = await executeTool('web_search', {}, cfg);
    check('web_search：缺 query 明确报错', !empty.ok && empty.output.includes('query'));
    const bingSample = `
        <li class="b_algo"><h2><a href="https://example.com/a">Title <b>A</b></a></h2>
          <p class="b_lineclamp2">Snippet&nbsp;one &amp; more&#0183;text</p></li>
        <li class="b_algo"><h2><a href="https://example.org/b">Title B</a></h2>
          <p class="b_lineclamp2">Snippet two</p></li>`;
    const bingHits = parseBing(bingSample);
    check('web_search：Bing 结果解析与实体解码',
      bingHits.length === 2 && bingHits[0].title === 'Title A' && bingHits[0].url === 'https://example.com/a'
      && bingHits[0].snippet.includes('Snippet one & more·text') && bingHits[1].snippet === 'Snippet two',
      JSON.stringify(bingHits).slice(0, 160));
  }
}
