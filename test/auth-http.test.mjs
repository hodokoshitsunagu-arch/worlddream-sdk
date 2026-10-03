import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, createHmac } from 'node:crypto';
import { Pool } from 'pg';
import { startTemporaryPostgres } from './auth-postgres-helper.mjs';
import { createAuthFlow, createAuthHttp, createTelegramProvider, createLineProvider,
  createDiscordProvider, createWechatProvider, openAccountStore, migrateAccounts,
  createHostIdentityAdapter } from '../server/auth/index.mjs';

const pg = await startTemporaryPostgres('sdk-auth-http');
const pool = new Pool({ connectionString: pg.connectionString });
let server;
try {
  await migrateAccounts(pool);
  const store = await openAccountStore({ pool });
  const seen = new Set(); const botToken = 'test-only';
  const telegram = createTelegramProvider({ enabled: () => true, botToken,
    consumeEvidence(value) { if (seen.has(value)) return false; seen.add(value); return true; } });
  const providers = new Map([['telegram', telegram]]);
  const flow = createAuthFlow({ store, providers });
  let http;
  server = createServer((req, res) => http.handle(req, res).catch(() => { res.writeHead(500); res.end(); }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const revoked = [];
  http = createAuthHttp({ flow, providers, origin, cookieName: 'app_a_session', allowLocalHttp: true,
    onSessionRevoked: async session => { revoked.push(session.sessionId); } });
  const evidence = { id: '41', first_name: 'Alice', auth_date: String(Math.floor(Date.now() / 1000)) };
  const secret = createHash('sha256').update(botToken).digest();
  evidence.hash = createHmac('sha256', secret).update(Object.keys(evidence).sort().map(key => `${key}=${evidence[key]}`).join('\n')).digest('hex');
  const post = (path, body, cookie = '', requestOrigin = origin) => fetch(origin + path, {
    method: 'POST', headers: { origin: requestOrigin, cookie, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await post('/auth/telegram/login', evidence, '', 'https://evil.invalid')).status, 403);
  const login = await post('/auth/telegram/login', evidence);
  assert.equal(login.status, 200);
  const result = await login.json();
  assert(result.session.accountId);
  assert.equal(result.token, undefined);
  assert.equal(result.providerResult, undefined);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  assert.match(login.headers.get('set-cookie'), /HttpOnly/);
  assert.equal((await post('/auth/telegram/login', evidence)).status, 400, 'evidence replay rejected');
  const me = await (await fetch(origin + '/auth/me', { headers: { cookie } })).json();
  assert.equal(me.session.accountId, result.session.accountId);
  const secondApp = createAuthHttp({ flow, providers, origin, cookieName: 'app_b_session', allowLocalHttp: true });
  assert.equal(await secondApp.readSession({ headers: { cookie } }), null, 'distinct application cookie');
  const accountBPool = new Pool({ connectionString: pg.connectionString, options: '-c search_path=app_b' });
  try {
    await pool.query('CREATE SCHEMA app_b');
    await migrateAccounts(accountBPool);
    const b = await openAccountStore({ pool: accountBPool });
    assert.equal(await b.readSession(cookie.split('=')[1]), null, 'distinct database/schema rejects same bearer');
  } finally { await accountBPool.end(); }
  assert.equal((await post('/auth/logout', {}, cookie)).status, 200);
  assert.deepEqual(revoked, [result.session.sessionId], 'await external connection/media termination');
  assert.equal((await (await fetch(origin + '/auth/me', { headers: { cookie } })).json()).session, null);
  const adapter = createHostIdentityAdapter({ verifyRequest: async () => null, resolveSession: () => { throw new Error('must not run'); } });
  assert.equal(await adapter({ body: { accountId: 'forged' } }), null);

  const response = data => new Response(JSON.stringify(data));
  const line = createLineProvider({ enabled: () => true, channelId: 'line-app', channelSecret: 'secret', fetchImpl: async url =>
    response(String(url).endsWith('/token') ? { id_token: 'opaque' } : { sub: 'line-user', name: 'L', iss: 'https://access.line.me', aud: 'line-app', exp: Date.now() / 1000 + 60, nonce: 'nonce' }) });
  assert.equal((await line.verify({ kind: 'code', code: 'good' }, { callbackUrl: origin, nonce: 'nonce' })).subject, 'line-user');
  assert.equal(await line.verify({ kind: 'code', code: 'good' }, { callbackUrl: origin, nonce: 'wrong' }), null);
  const discord = createDiscordProvider({ enabled: () => true, clientId: 'discord-app', clientSecret: 'secret', fetchImpl: async url =>
    response(String(url).endsWith('/token') ? { access_token: 'private' } : { id: 'discord-user', username: 'D' }) });
  assert.equal((await discord.verify({ kind: 'code', code: 'good' }, { callbackUrl: origin })).subject, 'discord-user');
  const wechat = createWechatProvider({ enabled: () => true, appId: 'wechat-app', appSecret: 'secret', fetchImpl: async url =>
    response(String(url).includes('/access_token') ? { access_token: 'private', openid: 'wx-user' } : { openid: 'wrong-user', nickname: 'W' }) });
  assert.equal(await wechat.verify({ kind: 'code', code: 'good' }), null, 'WeChat subject mismatch');
  for (const provider of [telegram, line, discord, wechat]) assert.equal(await provider.verify({ kind: 'dev', name: 'forged' }), null);
  console.log('PASS auth HTTP: signed Telegram, CSRF, replay, redaction, logout, independent app store; LINE nonce, Discord exchange, WeChat subject, host identity');
} finally {
  if (server) await new Promise(resolve => server.close(resolve));
  await pool.end(); pg.stop();
}
