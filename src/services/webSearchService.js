// 联网搜索：为 AI 小助理提供站外信息（可选能力，未配置时完全不影响站内问答）。
//
// 支持的后端（默认 bing）：
//   - bing      ：GET  https://www.bing.com/search?q=...&format=rss（免 Key，RSS 结果，默认后端）
//   - duckduckgo：免 Key 兜底（html/lite 端点，可能被限流或拦截，属尽力而为）
//   - tavily    ：POST https://api.tavily.com/search        （需要 API Key，专为 LLM 设计，返回摘要）
//   - metaso    ：POST https://metaso.cn/api/open/search/v2 （需要 API Key，秘塔 AI 搜索，中文效果好、按次计费；
//                  服务端要先生成结果，响应明显偏慢，因此单独放宽超时，见 METASO_TIMEOUT_MS）
//
// 所有出站请求都走 safeFetch（禁内网、逐跳校验），并带超时与响应体大小上限。

import { cleanText } from '../lib/utils.js';
import { decryptSecret, encryptSecret } from '../lib/crypto.js';
import { getSetting, setSetting } from './settingsService.js';
import { safeFetch, readTextWithLimit } from '../lib/ssrf.js';

const SEARCH_PREFIX = 'search.';
const MAX_RESULTS = 8;
const REQUEST_TIMEOUT_MS = 9000;
// 秘塔是「AI 搜索」，要等服务端生成完结果才返回，9 秒经常不够（前台表现为
// “搜索失败：The operation was aborted due to timeout”），因此单独放宽。
const METASO_TIMEOUT_MS = 25000;
const MAX_RESPONSE_BYTES = 512 * 1024;

// 只保留这 4 个后端；默认 bing（免 Key）。
export const WEB_SEARCH_PROVIDERS = [
  { id: 'bing', label: 'Bing（默认，免 Key）', needsKey: false },
  { id: 'duckduckgo', label: 'DuckDuckGo（免 Key 兜底）', needsKey: false },
  { id: 'tavily', label: 'Tavily（返回摘要，需 Key）', needsKey: true },
  { id: 'metaso', label: '秘塔 AI 搜索（Metaso，中文效果好，需 Key）', needsKey: true },
];

export const DEFAULT_WEB_SEARCH_SETTINGS = {
  enabled: 'false',
  provider: 'bing',
  apiKey: '',
  maxResults: '5',
  autoMode: 'false',
};

function boolString(value) {
  return value === true || String(value) === 'true' ? 'true' : 'false';
}

function providerNeedsKey(provider) {
  return Boolean(WEB_SEARCH_PROVIDERS.find((item) => item.id === provider)?.needsKey);
}

export function normalizeProvider(value) {
  const id = cleanText(value).toLowerCase();
  return WEB_SEARCH_PROVIDERS.some((item) => item.id === id) ? id : 'bing';
}

/** 各后端的实际超时（秘塔单独放宽）。 */
function providerTimeoutMs(provider) {
  return provider === 'metaso' ? METASO_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
}

/**
 * 读取联网搜索配置。
 *
 * @param {object} env
 * @param {{includeSecret?: boolean}} [options]
 */
export async function getWebSearchSettings(env, { includeSecret = false } = {}) {
  // 并行读取：逐项 await 在问答链路上会白白多叠几次 D1 往返。
  const entries = Object.entries(DEFAULT_WEB_SEARCH_SETTINGS);
  const values = await Promise.all(
    entries.map(([key, defaultValue]) => getSetting(env, `${SEARCH_PREFIX}${key}`, defaultValue)),
  );
  const settings = {};
  entries.forEach(([key], index) => { settings[key] = values[index]; });
  settings.enabled = boolString(settings.enabled);
  settings.autoMode = boolString(settings.autoMode);
  settings.provider = normalizeProvider(settings.provider);
  settings.maxResults = String(Math.max(1, Math.min(MAX_RESULTS, Number(settings.maxResults) || 5)));
  settings.configured = Boolean(settings.apiKey);

  if (includeSecret) {
    settings.apiKey = await decryptSecret(env, settings.apiKey);
  } else {
    settings.apiKey = settings.configured ? '********' : '';
  }
  return settings;
}

/**
 * 保存联网搜索配置。apiKey 传空或 `********` 表示保持不变。
 *
 * @param {object} env
 * @param {object} payload
 */
export async function updateWebSearchSettings(env, payload = {}) {
  const provider = normalizeProvider(payload.provider);
  const maxResults = String(Math.max(1, Math.min(MAX_RESULTS, Number(payload.maxResults) || 5)));

  await setSetting(env, `${SEARCH_PREFIX}enabled`, boolString(payload.enabled));
  await setSetting(env, `${SEARCH_PREFIX}provider`, provider);
  await setSetting(env, `${SEARCH_PREFIX}maxResults`, maxResults);
  await setSetting(env, `${SEARCH_PREFIX}autoMode`, boolString(payload.autoMode));

  const apiKey = cleanText(payload.apiKey);
  if (apiKey && apiKey !== '********') {
    await setSetting(env, `${SEARCH_PREFIX}apiKey`, await encryptSecret(env, apiKey));
  } else if (payload.clearApiKey === true) {
    await setSetting(env, `${SEARCH_PREFIX}apiKey`, '');
  }

  return getWebSearchSettings(env);
}

export function stripHtml(value = '') {
  return cleanText(String(value)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' '))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function decodeDuckDuckGoLink(href = '') {
  const raw = String(href || '');
  if (!raw) return '';
  // DDG 会把结果包成 //duckduckgo.com/l/?uddg=<encoded>&rut=...
  const match = raw.match(/[?&]uddg=([^&]+)/);
  if (match) {
    try {
      return decodeURIComponent(match[1]);
    } catch {
      return '';
    }
  }
  if (raw.startsWith('//')) return `https:${raw}`;
  return raw;
}

/**
 * 提取元素开始标签里的属性值（单双引号均可，纯函数）。
 *
 * @param {string} tag `<a ...>` 形式的标签文本。
 * @param {string} name 属性名。
 * @returns {string}
 */
export function extractAttr(tag = '', name = '') {
  const key = String(name || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!key) return '';
  const doubleQuoted = tag.match(new RegExp(`${key}\\s*=\\s*"([^"]*)"`, 'i'));
  if (doubleQuoted) return doubleQuoted[1];
  const singleQuoted = tag.match(new RegExp(`${key}\\s*=\\s*'([^']*)'`, 'i'));
  return singleQuoted ? singleQuoted[1] : '';
}

/**
 * 取出标签内的 href（兼容单引号 / 无引号写法，纯函数）。
 *
 * @param {string} tag
 * @returns {string}
 */
export function extractHref(tag = '') {
  return extractAttr(tag, 'href') || String(tag).match(/href\s*=\s*([^\s>"']+)/i)?.[1] || '';
}

/**
 * 按 class 名收集元素（属性顺序无关，纯函数）。
 * 用于解析搜索引擎返回的 HTML，不依赖 DOM。
 *
 * @param {string} html
 * @param {string} className class 名片段。
 * @param {number} [limit] 最多收集数量。
 * @returns {Array<{tag:string,inner:string,index:number}>}
 */
export function collectByClass(html = '', className = '', limit = 40) {
  const text = String(html || '');
  const results = [];
  const openPattern = /<([a-zA-Z][a-zA-Z0-9]*)(\s[^>]*)?>/g;
  let match;
  while ((match = openPattern.exec(text)) && results.length < limit) {
    const attrs = match[2] || '';
    const classValue = extractAttr(`<x${attrs}>`, 'class');
    if (!classValue || !classValue.split(/\s+/).includes(className)) continue;
    const closeTag = `</${match[1]}>`;
    const closeIndex = text.toLowerCase().indexOf(closeTag, openPattern.lastIndex);
    const inner = closeIndex === -1 ? '' : text.slice(openPattern.lastIndex, closeIndex);
    results.push({ tag: `<${match[1]}${attrs}>`, inner, index: match.index });
  }
  return results;
}

/**
 * 解析 DuckDuckGo HTML 结果页（纯函数，便于单测）。
 *
 * @param {string} html
 * @param {number} [limit]
 * @returns {Array<{title:string,url:string,snippet:string}>}
 */
export function parseDuckDuckGoHtml(html = '', limit = 5) {
  const text = String(html || '');
  const results = [];
  const blocks = collectByClass(text, 'result__a');
  const snippets = collectByClass(text, 'result__snippet').map((item) => stripHtml(item.inner));
  blocks.slice(0, limit).forEach((block, index) => {
    const url = decodeDuckDuckGoLink(extractHref(block.tag));
    const title = stripHtml(block.inner);
    if (url && title) results.push({ title, url, snippet: snippets[index] || '' });
  });
  return results;
}

/**
 * 解析 DuckDuckGo Lite 结果页（表格布局，纯函数）。
 *
 * @param {string} html
 * @param {number} [limit]
 * @returns {Array<{title:string,url:string,snippet:string}>}
 */
export function parseDuckDuckGoLite(html = '', limit = 5) {
  const text = String(html || '');
  const results = [];
  const links = collectByClass(text, 'result-link');
  const snippets = collectByClass(text, 'result-snippet').map((item) => stripHtml(item.inner));
  links.slice(0, limit).forEach((link, index) => {
    const url = decodeDuckDuckGoLink(extractHref(link.tag));
    const title = stripHtml(link.inner);
    if (url && title) results.push({ title, url, snippet: snippets[index] || '' });
  });
  return results;
}

/**
 * 解码 XML/HTML 实体（RSS 里标题与摘要常带转义，纯函数）。
 *
 * @param {string} value
 * @returns {string}
 */
export function decodeXmlEntities(value = '') {
  const cdata = (match, inner) => inner;
  return String(value)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, cdata)
    .replace(/&#x([0-9a-f]+);/gi, (match, hex) => codePointToChar(parseInt(hex, 16), match))
    .replace(/&#(\d+);/g, (match, dec) => codePointToChar(Number(dec), match))
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&');
}

function codePointToChar(code, fallback = '') {
  return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : fallback;
}

function extractXmlTag(block = '', tag = '') {
  const match = String(block).match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
  return match ? decodeXmlEntities(match[1]).trim() : '';
}

/**
 * 解析 Bing RSS 结果（纯函数，便于单测）。
 * Bing 没有公开的免费搜索 API，这里用它的 RSS 输出（`&format=rss`），
 * 结构与 RSS 2.0 一致：channel 里为多条 <item>。
 *
 * @param {string} xml
 * @param {number} [limit]
 * @returns {Array<{title:string,url:string,snippet:string}>}
 */
export function parseBingRss(xml = '', limit = 5) {
  const text = String(xml || '');
  const items = text.match(/<item[\s>][\s\S]*?<\/item>/gi) || [];
  const results = [];
  for (const item of items) {
    const url = extractXmlTag(item, 'link');
    const title = stripHtml(extractXmlTag(item, 'title'));
    const snippet = stripHtml(extractXmlTag(item, 'description'));
    if (!url || !title) continue;
    results.push({ title, url, snippet });
    if (results.length >= limit) break;
  }
  return normalizeSearchResults(results, limit);
}

/**
 * 归一化不同后端返回的结果数组（纯函数）。
 *
 * @param {Array} items
 * @param {number} limit
 * @returns {Array<{title:string,url:string,snippet:string}>}
 */
export function normalizeSearchResults(items = [], limit = 5) {
  const seen = new Set();
  const results = [];
  for (const item of Array.isArray(items) ? items : []) {
    const url = cleanText(item?.url || item?.link || item?.href);
    const title = cleanText(item?.title || item?.name || url).slice(0, 160);
    const snippet = cleanText(item?.snippet || item?.content || item?.description || '').slice(0, 400);
    if (!url || !/^https?:\/\//i.test(url) || !title) continue;
    if (seen.has(url)) continue;
    seen.add(url);
    results.push({ title, url, snippet });
    if (results.length >= limit) break;
  }
  return results;
}

async function fetchJson(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const response = await safeFetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
  const text = await readTextWithLimit(response, MAX_RESPONSE_BYTES);
  if (!response.ok) {
    throw new Error(`${response.status} ${text.slice(0, 160)}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('搜索结果不是合法 JSON');
  }
}

// 秘塔 AI 搜索：官方 SDK 走 POST https://metaso.cn/api/open/search/v2，
// 请求体 { question, lang, stream }，Bearer Key，结果在 data.webpages[].
// 不同接入方式返回字段名有差异，因此解析做容错，并在无法识别时回携字段名便于排查。
// 注意：接口出错时 HTTP 状态码仍是 200，错误码在 body 的 errCode 里，
// 所以必须显式检查，否则会报成“未识别到网页结果”而看不出真实原因。

/**
 * 把秘塔的错误码翻译成可读提示（纯函数）。errCode 为 0 或不存在时返回空串。
 *
 * @param {object} json
 * @returns {string}
 */
export function describeMetasoError(json) {
  const code = Number(json?.errCode ?? json?.code);
  if (!Number.isFinite(code) || code === 0) return '';
  if (code === 401) return '秘塔 API Key 无效或未生效（errCode 401），请在 metaso.cn 重新申请并保存 Key';
  if (code === 402 || code === 403) return `秘塔账号额度不足或无权限（errCode ${code}），请检查余额与套餐`;
  if (code === 429) return '秘塔请求过于频繁（errCode 429），请稍后重试';
  const detail = stripHtml(json?.errMsg || json?.message || '');
  return `秘塔接口返回错误 errCode ${code}${detail ? `：${detail}` : ''}`;
}

/**
 * 从秘塔响应里提取结果（纯函数，便于单测）。
 *
 * @param {object} json 接口返回的 JSON。
 * @param {number} [limit]
 * @returns {{results:Array<{title:string,url:string,snippet:string}>, keys:string}}
 */
export function extractMetasoResults(json, limit = 5) {
  const payload = json?.data ?? json ?? {};
  const items = payload.webpages || payload.results || payload.items || payload.references || [];
  const results = normalizeSearchResults((Array.isArray(items) ? items : []).map((item) => ({
    title: item?.title || item?.name,
    url: item?.link || item?.url,
    snippet: item?.summary || item?.snippet || item?.content || item?.description || item?.text,
  })), limit);
  return { results, keys: Object.keys(payload || {}).slice(0, 10).join('、') };
}

async function searchMetaso(query, { apiKey, limit }) {
  const data = await fetchJson('https://metaso.cn/api/open/search/v2', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ question: query, lang: 'zh', stream: false }),
  }, METASO_TIMEOUT_MS);
  const metasoError = describeMetasoError(data);
  if (metasoError) throw new Error(metasoError);
  const { results, keys } = extractMetasoResults(data, limit);
  if (!results.length) {
    throw new Error(`秘塔返回中未识别到网页结果（顶层字段：${keys || '空'}），请确认 Key 与套餐是否可用`);
  }
  return results;
}

async function searchTavily(query, { apiKey, limit }) {
  const data = await fetchJson('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      api_key: apiKey,
      query,
      max_results: limit,
      search_depth: 'basic',
      include_answer: false,
    }),
  });
  return normalizeSearchResults(data?.results || [], limit);
}

// Bing：官方 Web Search API 已下线，这里走它的 RSS 输出（免 Key、响应快、结构稳定）。
async function searchBing(query, { limit }) {
  const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&format=rss&count=${limit}`;
  const response = await safeFetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36',
      Accept: 'application/rss+xml,application/xml;q=0.9,text/xml;q=0.8,*/*;q=0.5',
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Bing 返回 ${response.status}`);
  const xml = await readTextWithLimit(response, MAX_RESPONSE_BYTES);
  const results = parseBingRss(xml, limit);
  if (!results.length) throw new Error('Bing 未返回可解析的结果（可能被限流，可改用 DuckDuckGo）');
  return results;
}

async function searchDuckDuckGo(query, { limit }) {
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36',
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'text/html,application/xhtml+xml',
  };
  let lastError = null;

  try {
    const response = await safeFetch('https://html.duckduckgo.com/html/', {
      method: 'POST',
      headers,
      body: `q=${encodeURIComponent(query)}`,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.ok) {
      const html = await readTextWithLimit(response, MAX_RESPONSE_BYTES);
      const parsed = parseDuckDuckGoHtml(html, limit);
      if (parsed.length) return parsed;
      lastError = new Error('HTML 端点未解析到结果');
    } else {
      lastError = new Error(`HTML 端点返回 ${response.status}`);
    }
  } catch (error) {
    lastError = error;
    // 第一个端点直接超时，通常说明网络整个连不上 DDG，再试 lite 只会再等一个超时周期
    if (error?.name === 'TimeoutError') throw error;
  }

  const response = await safeFetch(`https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`, {
    headers,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`DuckDuckGo 返回 ${response.status}（${lastError?.message || 'HTML 端点不可用'}）`);
  const html = await readTextWithLimit(response, MAX_RESPONSE_BYTES);
  const parsed = parseDuckDuckGoLite(html, limit);
  if (!parsed.length) throw new Error('DuckDuckGo 未返回可解析的结果（可能被限流，建议改用 Bing 或 Tavily）');
  return parsed;
}

/**
 * 执行联网搜索。
 *
 * @param {object} env
 * @param {string} query 搜索词。
 * @param {{limit?: number, settings?: object}} [options]
 * @returns {Promise<{ok:boolean,provider:string,results:Array,error:string,configured:boolean}>}
 */
export async function webSearch(env, query, { limit, settings } = {}) {
  const keyword = cleanText(query).slice(0, 200);
  const resolved = settings || await getWebSearchSettings(env, { includeSecret: true });
  const provider = normalizeProvider(resolved.provider);
  const safeLimit = Math.max(1, Math.min(MAX_RESULTS, Number(limit) || Number(resolved.maxResults) || 5));

  if (resolved.enabled !== 'true') {
    return { ok: false, provider, results: [], configured: false, error: '联网搜索未启用' };
  }
  if (!keyword) {
    return { ok: false, provider, results: [], configured: true, error: '搜索词为空' };
  }
  if (providerNeedsKey(provider) && !resolved.apiKey) {
    return { ok: false, provider, results: [], configured: false, error: '未配置搜索 API Key' };
  }

  try {
    let results = [];
    if (provider === 'bing') results = await searchBing(keyword, { limit: safeLimit });
    else if (provider === 'tavily') results = await searchTavily(keyword, { apiKey: resolved.apiKey, limit: safeLimit });
    else if (provider === 'metaso') results = await searchMetaso(keyword, { apiKey: resolved.apiKey, limit: safeLimit });
    else results = await searchDuckDuckGo(keyword, { limit: safeLimit });

    return {
      ok: true,
      provider,
      results: results.slice(0, safeLimit),
      configured: true,
      error: '',
    };
  } catch (error) {
    const message = describeSearchError(provider, error);
    console.warn(`[web-search] ${provider} failed: ${message}`);
    return {
      ok: false,
      provider,
      results: [],
      configured: true,
      error: message,
    };
  }
}

/**
 * 把底层异常（含 AbortSignal 超时）翻译成人看得懂的提示（纯函数）。
 *
 * @param {string} provider
 * @param {Error} error
 * @returns {string}
 */
export function describeSearchError(provider, error) {
  const raw = String(error?.message || error || '');
  const timedOut = error?.name === 'TimeoutError' || /aborted due to timeout|timed out|timeoute?d/i.test(raw);
  if (timedOut) {
    const seconds = Math.round(providerTimeoutMs(provider) / 1000);
    return `搜索超时：${provider} 后端 ${seconds} 秒内没有返回。可稍后重试，或改用其他搜索后端`;
  }
  return raw || '搜索失败';
}

/**
 * 抓取指定网页的标题 / 摘要 / 正文片段，供 AI 理解用户贴出的链接。
 *
 * @param {string} rawUrl
 * @param {{maxChars?: number}} [options]
 * @returns {Promise<{ok:boolean,url:string,title:string,description:string,text:string,error:string}>}
 */
export async function fetchPageDigest(rawUrl, { maxChars = 2000 } = {}) {
  const target = cleanText(rawUrl);
  if (!target) return { ok: false, url: '', title: '', description: '', text: '', error: '缺少链接' };
  try {
    const response = await safeFetch(target, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; StarNavBot/1.0; +https://workers.dev)',
        Accept: 'text/html,application/xhtml+xml',
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      return { ok: false, url: target, title: '', description: '', text: '', error: `目标站点返回 ${response.status}` };
    }
    const html = await readTextWithLimit(response, MAX_RESPONSE_BYTES);
    const title = stripHtml(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '');
    const description = stripHtml(
      html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i)?.[1]
      || html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i)?.[1]
      || '',
    );
    const body = stripHtml(
      (html.match(/<body[\s\S]*?<\/body>/i)?.[0] || '')
        .replace(/<(nav|footer|header|aside)[\s\S]*?<\/\1>/gi, ' '),
    );
    return {
      ok: true,
      url: target,
      title,
      description,
      text: body.slice(0, Math.max(200, Math.min(6000, maxChars))),
      error: '',
    };
  } catch (error) {
    return { ok: false, url: target, title: '', description: '', text: '', error: error?.message || String(error) };
  }
}

/**
 * 连通性自检：真正发起一次搜索，返回耗时与样例结果。
 *
 * @param {object} env
 * @param {object} [payload] 可覆盖已保存配置（未保存也能测）。
 */
export async function testWebSearch(env, payload = {}) {
  const saved = await getWebSearchSettings(env, { includeSecret: true });
  const merged = {
    ...saved,
    ...(payload.provider ? { provider: normalizeProvider(payload.provider) } : {}),
    ...(payload.maxResults ? { maxResults: payload.maxResults } : {}),
    enabled: 'true',
  };
  const apiKey = cleanText(payload.apiKey);
  if (apiKey && apiKey !== '********') merged.apiKey = apiKey;

  const started = Date.now();
  const result = await webSearch(env, cleanText(payload.query) || 'cloudflare workers', {
    limit: 3,
    settings: merged,
  });
  return {
    ok: result.ok,
    provider: result.provider,
    elapsedMs: Date.now() - started,
    results: result.results,
    error: result.error,
  };
}
