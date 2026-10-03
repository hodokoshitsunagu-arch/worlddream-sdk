import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Pool } from 'pg';
import { startTemporaryPostgres } from './auth-postgres-helper.mjs';
import { createConfiguredProviders, createAuthFlow, createAuthHttp, migrateAccounts, openAccountStore } from '../server/auth/index.mjs';
const pg = await startTemporaryPostgres('sdk-platform-callbacks');
const pool = new Pool({ connectionString: pg.connectionString });
let server;
let nonce;
const env = { SDK_ENABLED_AUTH: 'line,discord,wechat', LINE_CHANNEL_ID: 'line-app', LINE_CHANNEL_SECRET: 'test',
  DISCORD_CLIENT_ID: 'discord-app', DISCORD_CLIENT_SECRET: 'test', WECHAT_APP_ID: 'wx-app', WECHAT_APP_SECRET: 'test' };
let reject = false;
const fetchImpl = async (raw, options = {}) => {
  const url = new URL(raw); const body = new URLSearchParams(options.body);
  let value;
  if (url.hostname === 'api.line.me') value = url.pathname.endsWith('/token') ? { id_token: 'controlled' }
    : { sub: 'line-user', name: 'LINE', iss: 'https://access.line.me', aud: 'line-app', exp: Date.now() / 1000 + 60, nonce };
  else if (url.hostname === 'discord.com') value = url.pathname.endsWith('/token') ? { access_token: 'private' } : { id: 'discord-user', username: 'Discord' };
  else if (url.hostname === 'api.weixin.qq.com') value = url.pathname.endsWith('/access_token') ? { access_token: 'private', openid: 'wx-user' } : { openid: 'wx-user', nickname: 'WeChat' };
  else throw new Error('unrecognized upstream');
  if (url.pathname.endsWith('/token')) assert(body.get('code'));
  return new Response(JSON.stringify(reject ? { error: 'denied', errcode: 1 } : value), { status: reject ? 400 : 200 });
};
try {
  await migrateAccounts(pool);
  const store = await openAccountStore({ pool });
  const providers = createConfiguredProviders({ env, fetchImpl });
  const flow = createAuthFlow({ providers, store });
  let http;
  server = createServer((req, res) => http.handle(req, res).catch(() => { res.writeHead(500); res.end(); }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  http = createAuthHttp({ flow, providers, origin, allowLocalHttp: true, cookieName: 'platform_app' });
  const request = (path, cookie = '') => fetch(origin + path, { redirect: 'manual', headers: { cookie } });
  for (const id of ['line', 'discord', 'wechat']) {
    const start = async (suffix = '', session = '') => {
      const res = await request(`/auth/${id}/start${suffix}`, session);
      assert.equal(res.status, 302); const location = new URL(res.headers.get('location'));
      nonce = location.searchParams.get('nonce');
      return { state: location.searchParams.get('state'), cookie: res.headers.getSetCookie()[0].split(';')[0] };
    };
    const attempt = await start();
    const cb = `/auth/${id}/cb?state=${attempt.state}&code=controlled`;
    const wrongBrowser = await request(cb); assert.match(wrongBrowser.headers.get('location'), /login-failed/);
    const res = await request(cb, attempt.cookie); assert.equal(res.status, 302);
    const session = res.headers.getSetCookie().find(s => s.startsWith('platform_app='))?.split(';')[0]; assert(session);
    const account = await store.readSession(session.split('=')[1]); assert(account.accountId);
    assert.match((await request(cb, attempt.cookie)).headers.get('location'), /login-failed/, `${id} replay`);
    const denied = await start(); assert.match((await request(`/auth/${id}/cb?state=${denied.state}&error=access_denied`, denied.cookie)).headers.get('location'), /login-failed/);
    const failed = await start(); reject = true;
    assert.match((await request(`/auth/${id}/cb?state=${failed.state}&code=bad`, failed.cookie)).headers.get('location'), /login-failed/);
    reject = false;
    const retry = await start();
    assert((await request(`/auth/${id}/cb?state=${retry.state}&code=good`, retry.cookie)).headers.getSetCookie().some(s => s.startsWith('platform_app=')), `${id} retry`);
    const link = await start('?link=1', session);
    assert.match((await request(`/auth/${id}/cb?state=${link.state}&code=good`, `${link.cookie}; ${session}`)).headers.get('location'), /auth=linked/);
    const changed = await start('?link=1', session);
    assert.match((await request(`/auth/${id}/cb?state=${changed.state}&code=good`, changed.cookie)).headers.get('location'), /link-failed/);
    console.log(`PASS ${id}: HTTP authorize/callback/session, browser binding, replay, cancel, failure/retry, explicit linking, changed-session rejection`);
  }
  assert([...createConfiguredProviders({ env: {} }).values()].every(p => !p.enabled()));
} finally {
  if (server) await new Promise(resolve => server.close(resolve));
  await pool.end(); pg.stop();
}
