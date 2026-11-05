import test from 'node:test';
import assert from 'node:assert/strict';

import {
  stripHtml,
  parseDuckDuckGoHtml,
  parseDuckDuckGoLite,
  parseBingRss,
  decodeXmlEntities,
  describeMetasoError,
  describeSearchError,
  normalizeSearchResults,
  normalizeProvider,
  extractMetasoResults,
  WEB_SEARCH_PROVIDERS,
} from '../src/services/webSearchService.js';

test('stripHtml 去标签、解码实体、压空白', () => {
  assert.equal(stripHtml('<b>Hello</b> &amp; <i>world</i>'), 'Hello & world');
  assert.equal(stripHtml('<script>var a=1;</script>正文'), '正文');
  assert.equal(stripHtml('  a\n\n  b  '), 'a b');
});

test('解析 DuckDuckGo HTML 结果（含 uddg 跳转还原）', () => {
  const html = `
    <div class="result">
      <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fpage&amp;rut=abc">Example <b>Site</b></a>
      <a class="result__snippet" href="x">示例站点，提供 API 服务</a>
    </div>
    <div class="result">
      <a class="result__a" href="https://direct.example.org/">Direct</a>
      <div class="result__snippet">直链结果</div>
    </div>`;
  const results = parseDuckDuckGoHtml(html, 5);
  assert.equal(results.length, 2);
  assert.equal(results[0].url, 'https://example.com/page');
  assert.equal(results[0].title, 'Example Site');
  assert.match(results[0].snippet, /示例站点/);
  assert.equal(results[1].url, 'https://direct.example.org/');
});

test('解析 DuckDuckGo Lite 结果（链接与摘要按序配对）', () => {
  const html = `
    <table>
      <tr><td><a class="result-link" href="https://a.example/">A 站</a></td></tr>
      <tr><td class="result-snippet">A 的摘要</td></tr>
      <tr><td><a class="result-link" href="https://b.example/">B 站</a></td></tr>
      <tr><td class="result-snippet">B 的摘要</td></tr>
    </table>`;
  const results = parseDuckDuckGoLite(html, 5);
  assert.equal(results.length, 2);
  assert.deepEqual(results.map((item) => item.title), ['A 站', 'B 站']);
  assert.deepEqual(results.map((item) => item.snippet), ['A 的摘要', 'B 的摘要']);
});

test('normalizeSearchResults 只保留 http(s) 结果并去重', () => {
  const results = normalizeSearchResults([
    { title: 'A', link: 'https://a.example/', snippet: 'x' },
    { title: 'A 重复', link: 'https://a.example/', snippet: 'y' },
    { title: '非法', link: 'javascript:alert(1)' },
    { name: 'B', url: 'http://b.example/', content: '内容' },
  ], 5);
  assert.equal(results.length, 2);
  assert.equal(results[0].snippet, 'x');
  assert.equal(results[1].url, 'http://b.example/');
});

test('normalizeProvider 回退到默认后端 Bing', () => {
  assert.equal(normalizeProvider('tavily'), 'tavily');
  assert.equal(normalizeProvider('TAVILY'), 'tavily');
  assert.equal(normalizeProvider('metaso'), 'metaso');
  assert.equal(normalizeProvider('bing'), 'bing');
  assert.equal(normalizeProvider('duckduckgo'), 'duckduckgo');
  assert.equal(normalizeProvider('不存在'), 'bing');
  assert.equal(normalizeProvider(''), 'bing');
  // 旧版本存过的后端（serper/brave/searxng/none）应回落到默认值
  assert.equal(normalizeProvider('serper'), 'bing');
  assert.equal(normalizeProvider('brave'), 'bing');
  assert.equal(normalizeProvider('searxng'), 'bing');
  assert.equal(normalizeProvider('none'), 'bing');
});

test('联网后端只保留 Bing / DuckDuckGo / Tavily / 秘塔，且首个为默认的 Bing', () => {
  assert.deepEqual(WEB_SEARCH_PROVIDERS.map((item) => item.id), ['bing', 'duckduckgo', 'tavily', 'metaso']);
  assert.equal(WEB_SEARCH_PROVIDERS[0].needsKey, false, 'Bing 免 Key');
  assert.equal(WEB_SEARCH_PROVIDERS.find((item) => item.id === 'tavily').needsKey, true);
});

test('解析 Bing RSS 结果（实体解码 + CDATA + 跳过无效条目）', () => {
  const xml = `<?xml version="1.0" encoding="utf-8" ?><rss version="2.0"><channel>
    <title>Bing: cloudflare workers</title>
    <item><title>Cloudflare &amp; Workers</title><link>https://www.cloudflare.com/</link><description>Build for the agent era&#39;s edge.</description></item>
    <item><title><![CDATA[D1 文档]]></title><link>https://developers.cloudflare.com/d1/</link><description>SQLite at the edge</description></item>
    <item><title>缺少链接</title><description>无 link</description></item>
  </channel></rss>`;
  const results = parseBingRss(xml, 5);
  assert.equal(results.length, 2);
  assert.equal(results[0].title, 'Cloudflare & Workers');
  assert.equal(results[0].snippet, "Build for the agent era's edge.");
  assert.equal(results[1].url, 'https://developers.cloudflare.com/d1/');
  assert.equal(results[1].snippet, 'SQLite at the edge');
});

test('decodeXmlEntities 处理命名实体、十进制/十六进制实体与 CDATA', () => {
  assert.equal(decodeXmlEntities('&lt;a&gt; &amp; &#39;b&#39;'), "<a> & 'b'");
  assert.equal(decodeXmlEntities('&#x4e2d;文'), '中文');
  assert.equal(decodeXmlEntities('<![CDATA[原样 <b>保留</b>]]>'), '原样 <b>保留</b>');
  assert.equal(decodeXmlEntities('&#xzz;'), '&#xzz;');
});

test('秘塔错误码翻译成人话（接口 200 但 body 带 errCode）', () => {
  assert.equal(describeMetasoError({ errCode: 0 }), '');
  assert.equal(describeMetasoError({ data: { webpages: [] } }), '');
  assert.match(describeMetasoError({ errCode: 401 }), /Key 无效/);
  assert.match(describeMetasoError({ errCode: 402 }), /额度不足/);
  assert.match(describeMetasoError({ errCode: 500, errMsg: 'boom' }), /errCode 500：boom/);
});

test('搜索超时错误提示不再直接抛出 AbortSignal 原文', () => {
  const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  const message = describeSearchError('metaso', timeout);
  assert.match(message, /搜索超时/);
  assert.match(message, /metaso/);
  assert.match(message, /25/);
  assert.doesNotMatch(message, /aborted/);
  assert.equal(describeSearchError('bing', new Error('Bing 返回 429')), 'Bing 返回 429');
});

test('秘塔搜索后端已注册且需要 Key', () => {
  const metaso = WEB_SEARCH_PROVIDERS.find((item) => item.id === 'metaso');
  assert.ok(metaso, '应包含 metaso 后端');
  assert.equal(metaso.needsKey, true);
});

test('秘塔响应解析：兼容 data.webpages / results / items 三种结构', () => {
  const pages = extractMetasoResults({
    data: {
      webpages: [
        { position: 1, title: 'Workers 文档', link: 'https://developers.cloudflare.com/workers/', summary: '运行时文档' },
        { position: 2, title: '重复项', link: 'https://developers.cloudflare.com/workers/', summary: '同链接' },
      ],
      credits: 99,
    },
  }, 5);
  assert.equal(pages.results.length, 1, '同链接应去重');
  assert.equal(pages.results[0].title, 'Workers 文档');
  assert.equal(pages.results[0].snippet, '运行时文档');

  const flat = extractMetasoResults({ results: [{ name: 'A', url: 'https://a.example/', content: '内容' }] }, 5);
  assert.deepEqual(flat.results.map((item) => item.url), ['https://a.example/']);

  const empty = extractMetasoResults({ data: { answer: '只有 AI 回答' } }, 5);
  assert.equal(empty.results.length, 0);
  assert.match(empty.keys, /answer/, '未识别时应回携顶层字段名便于排查');
});
