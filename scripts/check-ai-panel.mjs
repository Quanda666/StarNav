// 校验后台 AI 面板新增的「超时 / 输出上限」输入框与脚本接线是否一致。
// 这类问题只会在浏览器里静默失效（$('aiTimeoutMs') 拿到 null），
// 所以放在脚本里做静态核对。
import { adminHtml } from '../src/pages/admin/html.js';
import { readFileSync } from 'node:fs';

const script = readFileSync(new URL('../src/pages/admin/scripts/index.js', import.meta.url), 'utf8');

const ids = ['aiTimeoutMs', 'aiMaxTokens'];
let failed = 0;

for (const id of ids) {
  const inHtml = new RegExp(`id="${id}"`).test(adminHtml);
  const inScript = script.includes(`$('${id}')`);
  console.log(`${inHtml && inScript ? '✓' : '✗'} ${id}: html=${inHtml} script=${inScript}`);
  if (!inHtml || !inScript) failed += 1;
}

if (!/timeoutMs:\$\('aiTimeoutMs'\)/.test(script)) {
  console.log('✗ getAiPayload 未把 aiTimeoutMs 带进请求体');
  failed += 1;
}
if (!/maxTokens:\$\('aiMaxTokens'\)/.test(script)) {
  console.log('✗ getAiPayload 未把 aiMaxTokens 带进请求体');
  failed += 1;
}

// 服务端渲染的输入框必须有对应的回填逻辑，否则刷新后永远空白
if (!/if\(\$\('aiTimeoutMs'\)\)\$\('aiTimeoutMs'\)\.value=s\.timeoutMs/.test(script)) {
  console.log('✗ fetchAiSettings 未回填 aiTimeoutMs');
  failed += 1;
}

console.log(failed ? `\n${failed} 项不一致` : '\nAI 面板输入框接线一致');
process.exit(failed ? 1 : 0);
