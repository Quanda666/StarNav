import test from 'node:test';
import assert from 'node:assert/strict';

import { detectRealtimeIntent, buildRealtimeAnswer, buildSearchPlan, decideWebSearch, chatWithAiAssistant, describeAiFailure, resolveAiTimeoutMs, resolveAiMaxTokens } from '../src/services/aiService.js';

const NOW = Date.UTC(2026, 9, 30, 7, 30, 0); // 北京时间 2026-10-30 15:30 星期五

// 极简 D1 桩：按 SQL 文本特征返回固定行，用于验证“统计类问题不经过模型”的接线
function stubEnv() {
  const db = {
    prepare(sql) {
      return {
        bind() { return this; },
        async first() {
          if (sql.includes('total_sites')) {
            return {
              total_sites: 42,
              visited_sites: 10,
              total_hits: 300,
              today_new: 2,
              week_new: 5,
              month_new: 9,
              first_created: '2026-01-01 00:00:00',
              last_created: '2026-10-30 01:00:00',
            };
          }
          if (sql.includes('FROM categories')) return { total: 6 };
          if (sql.includes('FROM tags')) return { total: 21 };
          if (sql.includes('FROM spaces')) return { total: 1 };
          if (sql.includes('site_count')) return { name: '开发工具', site_count: 12 };
          if (sql.includes('pending_sites')) return { total: 3 };
          return null;
        },
        async all() { return { results: [] }; },
        async run() { return { meta: {} }; },
      };
    },
    async batch() { return []; },
  };
  return { NAV_DB: db, NAV_AUTH: { get: async () => null, put: async () => {} } };
}

// 带 settings 读写的 D1 桩：用于验证「模型调用超时」这条路径。
// 默认把 AI 配置成已启用，可通过 overrides 覆盖任意 ai.* 项。
function aiStubEnv(overrides = {}) {
  const settings = {
    'ai.enabled': 'true',
    'ai.apiKey': 'sk-test',
    'ai.baseUrl': 'https://example.com/v1/chat/completions',
    'ai.model': 'mock-model',
    'ai.timeoutMs': '5000',
    'ai.maxTokens': '800',
    ...overrides,
  };
  const base = stubEnv();
  const originalPrepare = base.NAV_DB.prepare.bind(base.NAV_DB);
  base.NAV_DB.prepare = (sql) => {
    const statement = originalPrepare(sql);
    const bound = [];
    statement.bind = (...args) => { bound.push(...args); return statement; };
    const originalFirst = statement.first.bind(statement);
    statement.first = async () => {
      if (/FROM settings/i.test(sql)) {
        const key = bound[0];
        return key in settings ? { value: settings[key] } : null;
      }
      return originalFirst();
    };
    return statement;
  };
  return base;
}

test('识别时间/日期/星期类问题', () => {
  assert.equal(detectRealtimeIntent('今天星期几').kind, 'weekday');
  assert.equal(detectRealtimeIntent('今天是星期几？').kind, 'weekday');
  assert.equal(detectRealtimeIntent('现在几点了').kind, 'clock');
  assert.equal(detectRealtimeIntent('现在时间是多少').kind, 'clock');
  assert.equal(detectRealtimeIntent('今天几号').kind, 'date');
  assert.equal(detectRealtimeIntent('今年是哪一年').kind, 'year');
});

test('识别站点统计类问题及其焦点', () => {
  const sites = detectRealtimeIntent('本站一共有多少书签');
  assert.equal(sites.kind, 'stats');
  assert.equal(sites.focus, 'sites');
  assert.equal(detectRealtimeIntent('有多少个标签').focus, 'tags');
  assert.equal(detectRealtimeIntent('收录了多少个分类').focus, 'categories');
  assert.equal(detectRealtimeIntent('有多少次访问').focus, 'hits');
  assert.equal(detectRealtimeIntent('今天新增了多少书签').focus, 'new');
});

test('推荐类提问不应被误判成统计问题', () => {
  assert.equal(detectRealtimeIntent('推荐几个 AI 网站').kind, '');
  assert.equal(detectRealtimeIntent('帮我找几个设计工具').kind, '');
  assert.equal(detectRealtimeIntent('有没有图床').kind, '');
  assert.equal(detectRealtimeIntent('周一有哪些书签').kind, '');
});

test('时间类回答不经过大模型且事实正确', () => {
  assert.equal(buildRealtimeAnswer({ kind: 'weekday' }, {}, { now: NOW }), '今天是 2026年10月30日 星期五（北京时间）。');
  assert.match(buildRealtimeAnswer({ kind: 'clock' }, {}, { now: NOW }), /15:30/);
  assert.match(buildRealtimeAnswer({ kind: 'date' }, {}, { now: NOW }), /2026年10月30日/);
  assert.match(buildRealtimeAnswer({ kind: 'year' }, {}, { now: NOW }), /2026 年/);
});

test('统计类回答按焦点给出对应数字', () => {
  const stats = {
    totalSites: 120,
    totalCategories: 9,
    totalTags: 48,
    totalHits: 3400,
    visitedSites: 90,
    todayNew: 2,
    weekNew: 11,
    monthNew: 37,
    pendingSites: 3,
    topCategory: { name: '开发工具', count: 30 },
    topTag: { name: 'AI', count: 25 },
    latestSites: [{ name: 'Example', catelog: '工具' }],
    scope: 'public',
  };
  assert.match(buildRealtimeAnswer({ kind: 'stats', focus: 'tags' }, stats, { now: NOW }), /48 个标签/);
  assert.match(buildRealtimeAnswer({ kind: 'stats', focus: 'categories' }, stats, { now: NOW }), /9 个分类/);
  assert.match(buildRealtimeAnswer({ kind: 'stats', focus: 'hits' }, stats, { now: NOW }), /3400 次/);
  assert.match(buildRealtimeAnswer({ kind: 'stats', focus: 'new' }, stats, { now: NOW }), /今天新增 2 条/);
  assert.match(buildRealtimeAnswer({ kind: 'stats', focus: 'sites' }, stats, { now: NOW }), /120 条书签/);
  // 待审数量对非管理员不泄露
  assert.match(buildRealtimeAnswer({ kind: 'stats', focus: 'pending' }, stats, { now: NOW, adminAuthed: false }), /只有管理员可见/);
  assert.match(buildRealtimeAnswer({ kind: 'stats', focus: 'pending' }, stats, { now: NOW, adminAuthed: true }), /3 条书签提交/);
});

test('检索计划把站内标签与分类识别为精确条件', () => {
  const vocabulary = {
    categories: ['开发工具', '设计素材', '影音娱乐'],
    tags: [{ name: 'AI', count: 30 }, { name: '图床', count: 8 }, { name: '网盘', count: 5 }],
  };
  const plan = buildSearchPlan('帮我找 AI 相关的书签', vocabulary);
  assert.deepEqual(plan.tags, ['AI']);
  assert.ok(plan.phrase.length > 0);

  const plan2 = buildSearchPlan('设计素材分类里有什么', vocabulary);
  assert.deepEqual(plan2.categories, ['设计素材']);

  const plan3 = buildSearchPlan('图床和网盘推荐', vocabulary);
  assert.deepEqual(plan3.tags.sort(), ['图床', '网盘']);
});

test('联网决策：未启用/用户关闭时不联网，明确要求时联网', () => {
  const enabled = { enabled: 'true', autoMode: 'false' };
  assert.equal(decideWebSearch('今天有什么新闻', { siteCount: 0, settings: { enabled: 'false' } }).use, false);
  assert.equal(decideWebSearch('今天有什么新闻', { siteCount: 0, settings: enabled, preference: false }).use, false);
  assert.equal(decideWebSearch('联网查一下 X', { siteCount: 3, settings: enabled }).use, true);
  // auto 模式只在站内无结果时兜底
  const auto = { enabled: 'true', autoMode: 'true' };
  assert.equal(decideWebSearch('某某工具是什么', { siteCount: 0, settings: auto }).use, true);
  assert.equal(decideWebSearch('某某工具是什么', { siteCount: 4, settings: auto }).use, false);
  // 前端开关显式开启
  assert.equal(decideWebSearch('随便问问', { siteCount: 9, settings: enabled, preference: true }).use, true);
});

test('端到端：时间类问题不碰数据库直接回答', async () => {
  const result = await chatWithAiAssistant({}, {}, { message: '今天星期几' });
  assert.equal(result.code, 200);
  assert.equal(result.data.mode, 'local_realtime');
  assert.equal(result.data.usedWebSearch, false);
  assert.match(result.data.answer, /星期/);
});

test('端到端：统计类问题走本地查库并给出准确数字', async () => {
  const result = await chatWithAiAssistant(stubEnv(), {}, { message: '本站一共有多少书签', adminAuthed: true });
  assert.equal(result.data.mode, 'local_stats');
  assert.match(result.data.answer, /42 条书签/);
  assert.match(result.data.answer, /6 个分类/);
});

test('端到端：统计类问题区分焦点（标签数）', async () => {
  const result = await chatWithAiAssistant(stubEnv(), {}, { message: '一共有多少个标签', adminAuthed: true });
  assert.equal(result.data.mode, 'local_stats');
  assert.match(result.data.answer, /21 个标签/);
});

// ─── 回归：后台「测试连接」成功但前台永远超时 ───────────────────────
// 根因是模型调用的超时写死 30 秒，而前台请求比后台测试重得多：
// 多轮历史 + 站内检索结果 + 站点规模快照，提示词常在 3k~10k 字符；
// 又没有输出上限，联网与抓页还是串行的，很容易在模型还没回话时就超时。
// 下面锁定修复后的行为：超时可配、输出上限可关、超时只重试「快速失败」、失败文案可读。

test('超时时间默认放宽到 60 秒，且带上下限夹取', () => {
  assert.equal(resolveAiTimeoutMs({}), 60000);
  assert.equal(resolveAiTimeoutMs({ timeoutMs: '' }), 60000);
  assert.equal(resolveAiTimeoutMs({ timeoutMs: 'abc' }), 60000);
  assert.equal(resolveAiTimeoutMs({ timeoutMs: '90000' }), 90000);
  // 太小会误杀正常请求，太大会撞上 Worker 出站上限
  assert.equal(resolveAiTimeoutMs({ timeoutMs: '100' }), 5000);
  assert.equal(resolveAiTimeoutMs({ timeoutMs: '999999' }), 110000);
});

test('输出上限默认 800，填 0 表示不发送 max_tokens', () => {
  assert.equal(resolveAiMaxTokens({}), 800);
  assert.equal(resolveAiMaxTokens({ maxTokens: '' }), 800);
  assert.equal(resolveAiMaxTokens({ maxTokens: '0' }), 0);
  assert.equal(resolveAiMaxTokens({ maxTokens: '1500' }), 1500);
  assert.equal(resolveAiMaxTokens({ maxTokens: '99999' }), 8000);
});

test('失败文案把底层报错翻译成可操作建议', () => {
  const timeoutError = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  const timeoutText = describeAiFailure(timeoutError, { timeoutMs: 60000 });
  assert.match(timeoutText, /60 秒内没有返回/);
  assert.match(timeoutText, /调大超时时间/);
  assert.doesNotMatch(timeoutText, /aborted due to timeout/);

  assert.match(describeAiFailure(new Error('AI provider error: 401 {"error":"invalid key"}')), /鉴权失败/);
  assert.match(describeAiFailure(new Error('AI provider error: 404 model not found')), /模型名或接口地址/);
  assert.match(describeAiFailure(new Error('AI provider error: 429 rate limit')), /限流|额度/);
  assert.match(describeAiFailure(new Error('AI provider error: 502 bad gateway')), /AI 服务端报错/);
  assert.match(describeAiFailure(new Error('AI provider returned empty answer')), /空内容/);
  assert.match(describeAiFailure(new Error('fetch failed')), /连不上 AI 接口地址/);
  // 未识别的错误仍保留原文，便于排查
  assert.match(describeAiFailure(new Error('某种未知故障')), /某种未知故障/);
});

test('端到端：模型超时后降级，且不把等待翻倍', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  // 模拟一个「等满超时才失败」的上游：耗时超过超时的一半
  globalThis.fetch = async () => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 2600));
    throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  };
  try {
    const result = await chatWithAiAssistant(aiStubEnv({ 'ai.timeoutMs': '5000' }), {}, { message: '给我推荐几个好用的在线工具' });
    assert.equal(result.data.mode, 'fallback');
    assert.match(result.data.answer, /5 秒内没有返回/);
    // 等满了超时的一半以上，说明模型是真的慢，不应该再重试一次
    assert.equal(calls, 1, '等满超时的请求不应重试');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('端到端：上游快速失败时会重试，但最多一次', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    // 立即失败（远小于超时的一半）→ 属于网关抖动，应该重试
    throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  };
  try {
    const result = await chatWithAiAssistant(aiStubEnv({ 'ai.timeoutMs': '60000' }), {}, { message: '给我推荐几个好用的在线工具' });
    assert.equal(result.data.mode, 'fallback');
    assert.equal(calls, 2, '快速失败应重试一次');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('模型请求会带上 max_tokens，避免长输出拖超时', async () => {
  const originalFetch = globalThis.fetch;
  let body = null;
  globalThis.fetch = async (url, options) => {
    body = JSON.parse(options.body);
    return new Response(JSON.stringify({ choices: [{ message: { content: '好的。' } }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  try {
    const result = await chatWithAiAssistant(aiStubEnv(), {}, { message: '给我推荐几个好用的在线工具' });
    assert.equal(result.data.mode, 'ai');
    assert.equal(body.max_tokens, 800);
    assert.equal(body.model, 'mock-model');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

