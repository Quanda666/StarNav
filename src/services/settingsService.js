import { cleanText } from '../lib/utils.js';

export async function getSetting(env, key, defaultValue = '') {
  const normalizedKey = cleanText(key);
  if (!normalizedKey) return defaultValue;

  try {
    const setting = await env.NAV_DB.prepare('SELECT value FROM settings WHERE key = ?')
      .bind(normalizedKey)
      .first();

    return setting?.value === undefined || setting?.value === null ? defaultValue : setting.value;
  } catch (error) {
    console.warn(`[settings] get fallback for ${normalizedKey}: ${error?.message || error}`);
    return defaultValue;
  }
}

export async function getSettingRecord(env, key, defaultValue = '', fallbackSource = 'fallback') {
  const normalizedKey = cleanText(key);
  if (!normalizedKey) {
    return { value: defaultValue, source: fallbackSource, exists: false };
  }

  try {
    const setting = await env.NAV_DB.prepare('SELECT value FROM settings WHERE key = ?')
      .bind(normalizedKey)
      .first();

    if (setting?.value !== undefined && setting?.value !== null) {
      return { value: setting.value, source: 'settings', exists: true };
    }
  } catch (error) {
    console.warn(`[settings] get record fallback for ${normalizedKey}: ${error?.message || error}`);
  }

  return { value: defaultValue, source: fallbackSource, exists: false };
}

export async function setSetting(env, key, value) {
  const normalizedKey = cleanText(key);
  if (!normalizedKey) throw new Error('Setting key is required');

  await env.NAV_DB.prepare(`
    INSERT INTO settings (key, value)
    VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).bind(normalizedKey, value === undefined || value === null ? '' : String(value)).run();
}

/**
 * 批量写入设置项。
 *
 * 后台保存 AI 配置一次要写 7 个 key，逐个 await 就是 7 次 D1 往返；
 * 用 batch 一次提交，既省往返也保证原子性（不会出现「baseUrl 改了但 model 没改」的中间态）。
 *
 * @param {object} env
 * @param {Record<string, string|number|boolean>} entries
 */
export async function setSettings(env, entries = {}) {
  const statements = Object.entries(entries)
    .map(([key, value]) => [cleanText(key), value])
    .filter(([key]) => Boolean(key))
    .map(([key, value]) => env.NAV_DB.prepare(`
      INSERT INTO settings (key, value)
      VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).bind(key, value === undefined || value === null ? '' : String(value)));

  if (!statements.length) return;
  await env.NAV_DB.batch(statements);
}

export async function deleteSetting(env, key) {
  const normalizedKey = cleanText(key);
  if (!normalizedKey) return;

  await env.NAV_DB.prepare('DELETE FROM settings WHERE key = ?').bind(normalizedKey).run();
}

export async function listSettings(env, prefix = '') {
  const normalizedPrefix = cleanText(prefix);
  if (normalizedPrefix) {
    const { results } = await env.NAV_DB.prepare(`
      SELECT key, value
      FROM settings
      WHERE key LIKE ?
      ORDER BY key ASC
    `).bind(`${normalizedPrefix}%`).all();
    return results || [];
  }

  const { results } = await env.NAV_DB.prepare(`
    SELECT key, value
    FROM settings
    ORDER BY key ASC
  `).all();
  return results || [];
}