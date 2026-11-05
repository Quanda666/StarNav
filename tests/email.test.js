import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';

import {
  sendMailSession,
  buildMimeMessage,
  dotStuff,
  encodeHeaderValue,
  normalizeMailCredential,
  parseAuthMechanisms,
  describeSmtpAuthFailure,
} from '../src/lib/smtpClient.js';
import { renderEmail, EMAIL_TEMPLATES } from '../src/services/emailTemplates.js';
import { parseRecipients, checkEmailReadiness, notifyReviewDecision, notifySubmission } from '../src/services/emailService.js';

// ─── 最小 SMTP 服务器（用于端到端验证协议实现）──────────────

function createFakeSmtpServer({ rcptReject = false, authAdvertise = 'AUTH PLAIN LOGIN' } = {}) {
  const session = { commands: [], data: '', auth: null, mailFrom: '', rcptTo: [] };
  const server = net.createServer((socket) => {
    let buffer = '';
    let inData = false;
    const send = (line) => socket.write(`${line}\r\n`);

    send('220 fake.smtp ESMTP ready');

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let index;
      while ((index = buffer.indexOf('\r\n')) !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);

        if (inData) {
          if (line === '.') {
            inData = false;
            send('250 2.0.0 Ok: queued as FAKE123');
          } else {
            session.data += `${line}\n`;
          }
          continue;
        }

        session.commands.push(line);
        const upper = line.toUpperCase();

        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
          socket.write('250-fake.smtp\r\n');
          socket.write('250-SIZE 10485760\r\n');
          socket.write(`250-${authAdvertise}\r\n`);
          socket.write('250 STARTTLS\r\n');
        } else if (upper.startsWith('AUTH PLAIN')) {
          session.auth = { method: 'PLAIN', payload: line.split(' ')[2] || '' };
          send('235 2.7.0 Authentication successful');
        } else if (upper.startsWith('AUTH LOGIN')) {
          session.auth = { method: 'LOGIN', stage: 'user' };
          send('334 VXNlcm5hbWU6');
        } else if (session.auth?.method === 'LOGIN' && session.auth.stage === 'user') {
          session.auth.user = Buffer.from(line, 'base64').toString('utf8');
          session.auth.stage = 'pass';
          send('334 UGFzc3dvcmQ6');
        } else if (session.auth?.method === 'LOGIN' && session.auth.stage === 'pass') {
          session.auth.pass = Buffer.from(line, 'base64').toString('utf8');
          session.auth.stage = 'done';
          send('235 2.7.0 Authentication successful');
        } else if (upper.startsWith('MAIL FROM')) {
          session.mailFrom = line;
          send('250 2.1.0 Ok');
        } else if (upper.startsWith('RCPT TO')) {
          session.rcptTo.push(line);
          send(rcptReject ? '550 5.1.1 No such user' : '250 2.1.5 Ok');
        } else if (upper === 'DATA') {
          inData = true;
          send('354 End data with <CR><LF>.<CR><LF>');
        } else if (upper === 'QUIT') {
          send('221 2.0.0 Bye');
          socket.end();
        } else if (upper === 'STARTTLS') {
          send('454 4.7.0 TLS not available');
        } else {
          send('250 2.0.0 Ok');
        }
      }
    });

    socket.on('error', () => {});
  });
  return { server, session };
}

function createNodeIo(socket) {
  let buffer = '';
  const pending = [];
  let ended = false;

  const takeReply = () => {
    const lines = buffer.split('\r\n');
    if (lines.length < 2) return null;
    for (let i = 0; i < lines.length - 1; i += 1) {
      const line = lines[i];
      // 单行响应（首行就是 "ddd 文本"）或续行中的最后一行（"ddd 文本"）
      if (/^\d{3} /.test(line)) {
        const collected = lines.slice(0, i + 1).map((item) => `${item}\r\n`).join('');
        buffer = lines.slice(i + 1).join('\r\n');
        return collected;
      }
    }
    return null;
  };

  const flush = () => {
    while (pending.length) {
      const text = takeReply();
      if (text === null) return;
      const replyLines = text.split('\r\n').filter(Boolean);
      const last = replyLines[replyLines.length - 1] || '';
      pending.shift().resolve({ code: Number(last.slice(0, 3)) || 0, lines: replyLines, text: replyLines.join('\n') });
    }
  };

  socket.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    flush();
  });
  socket.on('end', () => {
    ended = true;
    while (pending.length) pending.shift().resolve({ code: 0, lines: [], text: '' });
  });
  socket.on('error', () => { ended = true; });

  return {
    write: (text) => new Promise((resolve) => socket.write(text, resolve)),
    readReply: () => new Promise((resolve, reject) => {
      if (ended) {
        reject(new Error('connection ended'));
        return;
      }
      pending.push({ resolve });
      flush();
    }),
    startTls: async () => { throw new Error('tests do not use STARTTLS'); },
    close: () => new Promise((resolve) => socket.end(resolve)),
  };
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

// ─── 测试 ──────────────────────────────────────────────

test('SMTP 会话：EHLO → AUTH LOGIN → MAIL/RCPT → DATA 全流程与报文内容', async () => {
  const { server, session } = createFakeSmtpServer();
  const port = await listen(server);
  const socket = net.connect(port, '127.0.0.1');
  await new Promise((resolve) => socket.once('connect', resolve));

  const result = await sendMailSession(createNodeIo(socket), {
    from: { name: '星漫旅站', address: 'noreply@starnav.test' },
    to: ['admin@starnav.test'],
    subject: '【新书签提交】Cloudflare 文档',
    html: '<h1>有新的书签提交</h1><p>开发工具</p>',
    text: '有新的书签提交',
    auth: { user: 'smtp-user', pass: 'smtp-pass' },
  });

  assert.deepEqual(result.accepted, ['admin@starnav.test']);
  // 服务器同时提供 PLAIN/LOGIN，客户端应优先用 AUTH PLAIN
  assert.equal(session.auth.method, 'PLAIN');
  const decodedAuth = Buffer.from(session.auth.payload, 'base64').toString('utf8').split('\u0000');
  assert.deepEqual(decodedAuth, ['', 'smtp-user', 'smtp-pass']);
  assert.match(session.mailFrom, /MAIL FROM:<noreply@starnav\.test>/);
  assert.equal(session.rcptTo.length, 1);

  // 报文头与正文编码
  assert.match(session.data, /From: =\?UTF-8\?B\?/);
  assert.match(session.data, /Subject: =\?UTF-8\?B\?/);
  assert.match(session.data, /Content-Type: multipart\/alternative; boundary=/);
  assert.match(session.data, /Content-Transfer-Encoding: base64/);

  // 主题 base64 解回来应是原文
  const subjectLine = session.data.split('\n').find((line) => line.startsWith('Subject: '));
  const encoded = subjectLine.replace('Subject: ', '').trim();
  assert.equal(Buffer.from(encoded.replace(/=\?UTF-8\?B\?|\?=/g, ''), 'base64').toString('utf8'), '【新书签提交】Cloudflare 文档');

  // 最后一个命令应是 QUIT
  assert.equal(session.commands[session.commands.length - 1], 'QUIT');
  server.close();
});

test('SMTP 会话：仅提供 AUTH LOGIN 时走 LOGIN 分支', async () => {
  const { server, session } = createFakeSmtpServer({ authAdvertise: 'AUTH LOGIN' });
  const port = await listen(server);
  const socket = net.connect(port, '127.0.0.1');
  await new Promise((resolve) => socket.once('connect', resolve));

  await sendMailSession(createNodeIo(socket), {
    from: { address: 'noreply@starnav.test' },
    to: ['admin@starnav.test'],
    subject: 'login branch',
    text: 'hi',
    auth: { user: 'user@starnav.test', pass: 'secret-code' },
  });

  assert.equal(session.auth.method, 'LOGIN');
  assert.equal(session.auth.user, 'user@starnav.test');
  assert.equal(session.auth.pass, 'secret-code');
  server.close();
});

test('SMTP 会话：收件人被拒时抛出带阶段的错误', async () => {
  const { server } = createFakeSmtpServer({ rcptReject: true });
  const port = await listen(server);
  const socket = net.connect(port, '127.0.0.1');
  await new Promise((resolve) => socket.once('connect', resolve));

  await assert.rejects(
    () => sendMailSession(createNodeIo(socket), {
      from: { address: 'noreply@starnav.test' },
      to: ['nobody@starnav.test'],
      subject: '测试',
      text: 'hi',
    }),
    (error) => {
      assert.equal(error.stage, 'rcpt-to');
      assert.match(error.message, /550/);
      return true;
    },
  );
  server.close();
});

test('SMTP 会话：多个收件人逐个 RCPT', async () => {
  const { server, session } = createFakeSmtpServer();
  const port = await listen(server);
  const socket = net.connect(port, '127.0.0.1');
  await new Promise((resolve) => socket.once('connect', resolve));

  const result = await sendMailSession(createNodeIo(socket), {
    from: { address: 'noreply@starnav.test' },
    to: ['a@starnav.test', 'b@starnav.test'],
    subject: 'hello',
    text: 'body',
  });

  assert.equal(session.rcptTo.length, 2);
  assert.deepEqual(result.accepted, ['a@starnav.test', 'b@starnav.test']);
  server.close();
});

test('MIME 构造：纯 ASCII 主题不编码，中文主题按 RFC2047 编码', () => {
  assert.equal(encodeHeaderValue('Weekly digest'), 'Weekly digest');
  assert.match(encodeHeaderValue('站点周报'), /^=\?UTF-8\?B\?/);

  const message = buildMimeMessage({
    from: { name: '星漫旅站', address: 'noreply@starnav.test' },
    to: ['admin@starnav.test'],
    subject: 'Plain subject',
    text: 'plain body',
  });
  assert.match(message, /^From: =\?UTF-8\?B\?/m);
  assert.match(message, /Subject: Plain subject/);
  assert.match(message, /Content-Type: text\/plain; charset=UTF-8/);
  // 正文为 base64，不应出现原始明文（避免 8bit 兼容问题）
  assert.doesNotMatch(message, /plain body/);
});

test('dotStuff 对以点开头的行做转义', () => {
  assert.equal(dotStuff('.hidden\nnormal'), '..hidden\r\nnormal');
  assert.equal(dotStuff('a\n.\nb'), 'a\r\n..\r\nb');
});

test('六种邮件模板都能渲染出主题与 HTML', () => {
  for (const template of EMAIL_TEMPLATES) {
    const rendered = renderEmail({ template, data: {}, settings: { siteName: '星漫旅站' } });
    assert.ok(rendered.subject && rendered.subject.length > 0, `${template} 应有主题`);
    assert.match(rendered.html, /星漫旅站/, `${template} 应包含站点名`);
    assert.ok(rendered.text.length > 0, `${template} 应有纯文本兜底`);
    assert.doesNotMatch(rendered.html, /undefined|\[object Object\]/, `${template} 不应出现未填充占位`);
  }
});

test('邮件模板对 HTML 注入做转义，且拒绝非 http(s) 链接', () => {
  const rendered = renderEmail({
    template: 'submission',
    data: { site: { name: '<script>alert(1)</script>', url: 'javascript:alert(1)', desc: '" onmouseover="x' } },
    settings: {},
  });
  assert.doesNotMatch(rendered.html, /<script>alert\(1\)<\/script>/);
  assert.match(rendered.html, /&lt;script&gt;/);
  assert.doesNotMatch(rendered.html, /href="javascript:/);
});

test('收件人解析与就绪校验', () => {
  assert.deepEqual(parseRecipients('a@x.com, b@y.com; a@x.com  c@z.com'), ['a@x.com', 'b@y.com', 'c@z.com']);
  assert.deepEqual(parseRecipients('不是邮箱, a@x.com, bad@'), ['a@x.com']);

  assert.equal(checkEmailReadiness({ enabled: 'false' }).ready, false);
  assert.equal(checkEmailReadiness({ enabled: 'true', provider: 'resend', fromAddress: 'a@x.com', recipients: 'b@y.com' }).reason, 'Resend 需要 API Key');
  assert.equal(checkEmailReadiness({
    enabled: 'true', provider: 'resend', fromAddress: 'a@x.com', recipients: 'b@y.com', apiKey: 're_x',
  }).ready, true);
  assert.equal(checkEmailReadiness({
    enabled: 'true', provider: 'smtp', fromAddress: 'a@x.com', recipients: 'b@y.com', smtpHost: 'smtp.qq.com', smtpUser: 'u', smtpPass: '',
  }).reason, 'SMTP 已填用户名但缺少密码/授权码');
});

// ── SMTP 认证凭据规范化与失败诊断 ────────────────────────────────

test('凭据规范化：去掉授权码中的空格、引号、全角空格与零宽字符', () => {
  // QQ/163 授权码是 4 组 4 位展示，复制时极易带空格——原样发送必然 535
  assert.equal(normalizeMailCredential('abcd efgh ijkl mnop'), 'abcdefghijklmnop');
  assert.equal(normalizeMailCredential('  abcd efgh ijkl mnop  '), 'abcdefghijklmnop');
  assert.equal(normalizeMailCredential('"abcdefghijklmnop"'), 'abcdefghijklmnop');
  assert.equal(normalizeMailCredential('abcd\u3000efgh'), 'abcdefgh');
  assert.equal(normalizeMailCredential('abc\u200bdefghijklmn'), 'abcdefghijklmn');
});

test('凭据规范化：不误伤真正含空格的密码', () => {
  assert.equal(normalizeMailCredential('my pass phrase'), 'my pass phrase');
  assert.equal(normalizeMailCredential('abc def'), 'abc def'); // 去空格后不足 8 位
  assert.equal(normalizeMailCredential('a'.repeat(40)), 'a'.repeat(40)); // 去空格后超 32 位
});

test('解析 EHLO 认证机制：兼容 AUTH / AUTH= 两种写法', () => {
  assert.deepEqual(parseAuthMechanisms(['250-smtp.qq.com', '250-AUTH LOGIN PLAIN', '250 OK']), ['LOGIN', 'PLAIN']);
  assert.deepEqual(parseAuthMechanisms(['250-AUTH=LOGIN PLAIN', '250 OK']), ['LOGIN', 'PLAIN']);
  assert.deepEqual(parseAuthMechanisms(['250-smpt.163.com', '250 OK']), []);
  assert.deepEqual(parseAuthMechanisms(['250-AUTH CRAM-MD5']), ['CRAM-MD5']);
});

test('535 诊断：QQ 提示授权码 + SMTP 服务 + 空格 + 频率限制', () => {
  const hint = describeSmtpAuthFailure(
    { code: 535, stage: 'auth-pass', message: 'Login fail' },
    { host: 'smtp.qq.com', user: 'user@qq.com', pass: 'abcd efgh ijkl mnop' },
  );
  assert.match(hint, /授权码/);
  assert.match(hint, /SMTP 服务/);
  assert.match(hint, /空格/);
  assert.match(hint, /限制登录/);
});

test('535 诊断：Gmail 提示应用专用密码', () => {
  const hint = describeSmtpAuthFailure({ code: 535, stage: 'auth-pass' }, { host: 'smtp.gmail.com', user: 'a@gmail.com', pass: 'x' });
  assert.match(hint, /应用专用密码/);
});

test('535 诊断：用户名不是完整邮箱时提醒', () => {
  const hint = describeSmtpAuthFailure(
    { code: 535, stage: 'auth-login' },
    { host: 'smtp.example.com', user: 'someone', pass: 'x' },
  );
  assert.match(hint, /完整邮箱/);
});

test('非认证类错误不附加认证建议', () => {
  assert.equal(describeSmtpAuthFailure({ code: 550, stage: 'rcpt-to' }, { host: 'smtp.qq.com' }), '');
  assert.equal(describeSmtpAuthFailure({ code: 0, stage: 'greeting' }, { host: 'smtp.qq.com' }), '');
});

// ─── 通知收件人策略 ───────────────────────────────────────
// 只需要读设置的场景，用一个按 key 返回值的假 D1 即可（不产生任何真实发送）。

function fakeSettingsEnv(values = {}) {
  const rows = new Map(Object.entries(values));
  const kv = new Map();
  return {
    NAV_DB: {
      prepare() {
        return {
          bind(key) {
            return {
              first: async () => (rows.has(key) ? { value: rows.get(key) } : null),
              run: async () => ({}),
            };
          },
        };
      },
    },
    NAV_AUTH: {
      get: async (key) => (kv.has(key) ? kv.get(key) : null),
      put: async (key, value) => { kv.set(key, value); },
    },
  };
}

// 把 fetch 换掉，只为捕获「发给了谁、主题是什么」，不做真实请求。
async function captureSend(run) {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    let body = null;
    try { body = JSON.parse(options.body); } catch { body = null; }
    calls.push({ url: String(url), body });
    return new Response(JSON.stringify({ id: 'fake-id' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const result = await run();
    return { calls, result };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

const sendableEnv = () => fakeSettingsEnv({
  'email.enabled': 'true',
  'email.notifySubmission': 'true',
  'email.notifyReview': 'true',
  'email.provider': 'resend',
  'email.apiKey': 're_fake',
  'email.fromAddress': 'noreply@example.com',
  'email.recipients': 'admin@example.com',
});

test('新书签提交提醒：提交者没填邮箱也照常发给管理员收件人', async () => {
  const { calls, result } = await captureSend(() => notifySubmission(sendableEnv(), {
    site: { name: 'A 站', url: 'https://a.example/', catelog: '工具' },
    siteId: 1,
    totalPending: 2,
    siteUrl: 'https://nav.example.com',
  }));

  assert.equal(result.ok, true);
  assert.equal(calls.length, 1, '提交提醒应真的发一封');
  assert.deepEqual(calls[0].body.to, ['admin@example.com'], '提交提醒收件人＝后台配置的收件人');
  assert.match(calls[0].body.subject, /新书签提交/);
});

test('审核结果通知：只发给提交者邮箱，不再回落到管理员收件人', async () => {
  const { calls, result } = await captureSend(() => notifyReviewDecision(sendableEnv(), {
    approved: true,
    submitterEmail: 'user@example.com',
    site: { name: 'A 站' },
    siteUrl: 'https://nav.example.com',
  }));

  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body.to, ['user@example.com'], '收录结果只发给提交者');
});

test('审核结果通知：提交者未填邮箱时直接跳过，不回落到管理员收件人', async () => {
  const { calls, result } = await captureSend(() => notifyReviewDecision(sendableEnv(), { approved: true, submitterEmail: '', site: { name: 'A' } }));

  assert.equal(result.ok, false);
  assert.equal(result.skipped, true);
  assert.match(result.reason, /未填写邮箱/);
  assert.equal(calls.length, 0, '不应该发出任何邮件');

  const invalid = await notifyReviewDecision(sendableEnv(), { approved: false, submitterEmail: 'not-an-email', site: {} });
  assert.equal(invalid.skipped, true);
});

test('审核结果通知：未开启开关时也跳过', async () => {
  const env = fakeSettingsEnv({
    'email.enabled': 'true',
    'email.notifyReview': 'false',
    'email.recipients': 'admin@example.com',
  });
  const skipped = await notifyReviewDecision(env, { approved: true, submitterEmail: 'user@example.com', site: {} });
  assert.equal(skipped.skipped, true);
  assert.match(skipped.reason, /未开启/);
});
