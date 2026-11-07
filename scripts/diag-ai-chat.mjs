// 诊断「后台测试连接成功、前台 AI 助理永远超时」。
//
// 做法：起一个假的 OpenAI 兼容中转（耗时与请求体大小、输出长度成正比，模拟真实
// prefill + decode），然后用同一份配置分别跑：
//   1) testAiSettings        —— 后台「测试连接」
//   2) chatWithAiAssistant   —— 前台小助理
// 同时统计 chat 路径发起的 D1 查询次数（Workers 免费版每次调用上限 50 个 subrequest）。
//
// 用法：
//   node scripts/diag-ai-chat.mjs                 # 默认：慢模型（每字符 6ms）
//   FACTOR=0.0005 node scripts/diag-ai-chat.mjs   # 快模型，验证其他瓶颈
import http from 'node:http';

const FACTOR = Number(process.env.FACTOR || 0.006); // 每字符 6ms
const PORT = Number(process.env.PORT || 8788);
const DB_LATENCY_MS = Number(process.env.DB_LATENCY_MS || 8);

let seq = 0;
const stats = { calls: 0, chars: 0, maxChars: 0, delays: [] };

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    seq += 1;
    const id = seq;
    let payload = null;
    try { payload = JSON.parse(body); } catch { /* ignore */ }
    const chars = body.length;
    const messages = Array.isArray(payload?.messages) ? payload.messages.length : 0;
    const maxTokens = payload?.max_tokens ?? payload?.max_completion_tokens ?? '(未设置)';
    const delay = payload?.model === 'slow-model'
      ? 6000
      : payload?.model === 'very-slow-model'
        ? 15000
        : Math.round(chars * FACTOR);
    stats.calls += 1;
    stats.chars += chars;
    stats.maxChars = Math.max(stats.maxChars, chars);
    stats.delays.push(delay);
    console.log(`[mock #${id}] chars=${chars} messages=${messages} max_tokens=${maxTokens} 模拟耗时=${delay}ms`);
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '模拟模型回答。'.repeat(20) } }],
      }));
    }, delay);
  });
});

const SETTINGS = new Map();
const dbStats = { queries: 0 };

function stubDb() {
  const sites = Array.from({ length: 60 }, (_, i) => ({
    id: i + 1,
    name: `示例站点 ${i + 1}`,
    url: `https://example${i + 1}.com`,
    desc: `这是一个用于测试的书签描述，长度接近真实数据。第 ${i + 1} 条。`,
    catelog: `分类${(i % 8) + 1}`,
    hits: i * 3,
    tags: [`标签${i % 10}`, `标签${(i + 3) % 10}`],
    visibility: 'public',
  }));
  const tags = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, name: `标签${i}`, site_count: 6 }));
  const categories = Array.from({ length: 8 }, (_, i) => ({ id: i + 1, name: `分类${i + 1}`, site_count: 7 }));
  const sleep = () => new Promise((r) => setTimeout(r, DB_LATENCY_MS));

  return {
    NAV_DB: {
      prepare(sql) {
        const api = {
          bound: [],
          bind(...args) { api.bound = args; return api; },
          async first() {
            dbStats.queries += 1;
            await sleep();
            if (/FROM settings/i.test(sql)) {
              const key = api.bound[0];
              return SETTINGS.has(key) ? { value: SETTINGS.get(key) } : null;
            }
            if (/total_sites/i.test(sql)) {
              return { total_sites: 60, visited_sites: 40, total_hits: 900, today_new: 1, week_new: 4, month_new: 12 };
            }
            if (/FROM categories/i.test(sql)) return { total: 8 };
            if (/FROM tags/i.test(sql)) return { total: 30 };
            if (/FROM spaces/i.test(sql)) return { total: 1 };
            if (/site_count/i.test(sql)) return { name: '分类1', site_count: 8 };
            if (/pending_sites/i.test(sql)) return { total: 0 };
            return null;
          },
          async all() {
            dbStats.queries += 1;
            await sleep();
            if (/FROM tags/i.test(sql)) return { results: tags };
            if (/FROM categories/i.test(sql)) return { results: categories };
            if (/FROM sites/i.test(sql)) return { results: sites };
            return { results: [] };
          },
          async run() {
            dbStats.queries += 1;
            await sleep();
            if (/INSERT INTO settings/i.test(sql)) SETTINGS.set(api.bound[0], api.bound[1]);
            return { meta: {} };
          },
        };
        return api;
      },
      async batch(statements) {
        dbStats.queries += 1;
        const out = [];
        for (const statement of statements || []) out.push(await statement.run());
        return out;
      },
    },
    NAV_AUTH: { get: async () => null, put: async () => {} },
  };
}

async function main() {
  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));
  console.log(`mock provider: http://127.0.0.1:${PORT}/v1/chat/completions（每字符 ${FACTOR * 1000}ms，D1 每次 ${DB_LATENCY_MS}ms）\n`);

  const { testAiSettings, chatWithAiAssistant, updateAiSettings } = await import('../src/services/aiService.js');
  const env = stubDb();
  await updateAiSettings(env, {
    enabled: true,
    baseUrl: `http://127.0.0.1:${PORT}/v1/chat/completions`,
    model: 'mock-model',
    apiKey: 'sk-test',
  });

  // ── 1) 后台「测试连接」──
  dbStats.queries = 0;
  const t0 = Date.now();
  const test = await testAiSettings(env, {});
  const testCost = Date.now() - t0;
  console.log(`\n[后台测试连接] 耗时 ${testCost}ms  D1查询 ${dbStats.queries} 次  ok=${test.ok}`);

  // ── 2) 前台 AI 助理 ──
  dbStats.queries = 0;
  const before = stats.calls;
  const t1 = Date.now();
  const chat = await chatWithAiAssistant(env, {}, {
    message: '今天的热点新闻给我说说看',
    history: Array.from({ length: 8 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: '上一轮对话内容。'.repeat(30) })),
  });
  const chatCost = Date.now() - t1;
  console.log(`\n[前台 AI 助理] 耗时 ${chatCost}ms  D1查询 ${dbStats.queries} 次  mode=${chat.data.mode}`);
  console.log(`  模型请求：${stats.calls - before} 次，最大请求体 ${stats.maxChars} 字符`);
  console.log(`  answer 尾部：${String(chat.data.answer).slice(-180)}`);

  console.log(`\n结论：测试连接 ${testCost}ms / 前台 ${chatCost}ms，前台是测试的 ${(chatCost / Math.max(1, testCost)).toFixed(1)} 倍；` +
    `前台单次请求触发 ${dbStats.queries} 次 D1 查询（Workers 免费版单次调用上限 50 个 subrequest）。`);

  // ── 3) 超时路径：换一个故意很慢的模型，验证「重试一次 + 降级文案」──
  await updateAiSettings(env, {
    enabled: true,
    baseUrl: `http://127.0.0.1:${PORT}/v1/chat/completions`,
    model: 'slow-model',
    apiKey: 'sk-test',
    timeoutMs: 5000,
  });
  const beforeTimeout = stats.calls;
  const t2 = Date.now();
  const timedOut = await chatWithAiAssistant(env, {}, { message: '给我推荐几个好用的在线工具' });
  console.log(`\n[超时路径] 耗时 ${Date.now() - t2}ms mode=${timedOut.data.mode} 模型请求 ${stats.calls - beforeTimeout} 次（含 1 次重试）`);
  console.log(`  降级文案：${String(timedOut.data.answer).slice(-220)}`);

  // ── 4) 默认 60 秒超时 + 15 秒才回话的慢模型：应当成功 ──
  // 这一条对应真实场景：中转排队 10~20 秒。旧代码 30 秒超时 + 串行联网/抓页
  // 就会在这里失败，新代码应该能等到回答。
  await updateAiSettings(env, {
    enabled: true,
    baseUrl: `http://127.0.0.1:${PORT}/v1/chat/completions`,
    model: 'very-slow-model',
    apiKey: 'sk-test',
    timeoutMs: 60000,
  });
  const t3 = Date.now();
  const slow = await chatWithAiAssistant(env, {}, { message: '给我推荐几个好用的在线工具' });
  console.log(`\n[默认 60s 超时 + 慢模型] 耗时 ${Date.now() - t3}ms mode=${slow.data.mode}`);

  server.close();
}

main().catch((error) => {
  console.error(error);
  server.close();
  process.exit(1);
});
