// Controlled provider evidence only. No external credentials or platform acceptance.
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { generateKeyPairSync, sign, createHash, createHmac } from 'node:crypto';
import { createWebProviders } from '../server/auth/web-providers.mjs';
import { createWebLogin } from '../server/auth/web-login.mjs';
import { createAuthFlow } from '../server/auth/flow.mjs';
import { Pool } from 'pg';
import { openAccountStore, migrateAccounts } from '../server/auth/account-store.mjs';
import { startTemporaryPostgres } from './auth-postgres-helper.mjs';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256', use: 'sig' };
const otherKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
let clock = Date.now();
const env = {
  SDK_ENABLED_AUTH: 'google,facebook,kakao,vk',
  GOOGLE_CLIENT_ID: 'google-app', GOOGLE_CLIENT_SECRET: 'google-test-secret',
  KAKAO_CLIENT_ID: 'kakao-app', KAKAO_CLIENT_SECRET: 'kakao-test-secret',
  VK_CLIENT_ID: 'vk-app',
  FACEBOOK_CLIENT_ID: 'facebook-app', FACEBOOK_CLIENT_SECRET: 'facebook-test-secret',
  FACEBOOK_GRAPH_VERSION: 'v25.0', // test fixture, not a production version selection
};
let mode = 'good';
let currentNonce = 'nonce-test';
let facebookUserId = 'fb-user';
let upstreamCalls = 0;
let keyCalls = 0;
const jwt = (claims, { alg = 'RS256', key = privateKey, kid = 'test-key' } = {}) => {
  const body = [
    Buffer.from(JSON.stringify({ alg, kid })).toString('base64url'),
    Buffer.from(JSON.stringify(claims)).toString('base64url'),
  ].join('.');
  return `${body}.${sign('RSA-SHA256', Buffer.from(body), key).toString('base64url')}`;
};
const response = (data, status = 200) => new Response(JSON.stringify(data), { status });
const fetchImpl = async (rawUrl, options) => {
  upstreamCalls++;
  const url = new URL(rawUrl);
  assert.equal(options.redirect, 'error');
  assert(options.signal instanceof AbortSignal);
  if (url.pathname.endsWith('/certs') || url.pathname.endsWith('/jwks.json')) {
    keyCalls++;
    return response({ keys: [jwk] });
  }
  const params = new URLSearchParams(options.body);
  if (mode === 'network') throw new Error('private upstream error including tokens');
  if (mode === 'http-error') return response({ error: 'invalid_grant' }, 401);
  if (mode === 'large') return new Response('x'.repeat(262145));
  if (url.hostname === 'graph.facebook.com') {
    assert(url.pathname.startsWith('/v25.0/'));
    if (url.pathname.endsWith('/oauth/access_token')) {
      assert.equal(url.searchParams.get('client_id'), 'facebook-app');
      assert.equal(url.searchParams.get('client_secret'), 'facebook-test-secret');
      assert.match(url.searchParams.get('redirect_uri'), /\/auth\/facebook\/cb$/);
      assert(url.searchParams.get('code'));
      facebookUserId = url.searchParams.get('code') === 'facebook-new' ? 'fb-new-user' : 'fb-user';
      return response({ access_token: mode === 'fb-no-token' ? undefined : 'fb-test-token' });
    }
    if (url.pathname.endsWith('/debug_token')) {
      assert.equal(url.searchParams.get('input_token'), 'fb-test-token');
      assert.equal(options.headers.authorization, 'Bearer facebook-app|facebook-test-secret');
      const data = {
        app_id: 'facebook-app', user_id: facebookUserId, type: 'USER', is_valid: true,
        expires_at: Math.floor(clock / 1000) + 3600,
        data_access_expires_at: Math.floor(clock / 1000) + 86400,
        scopes: ['public_profile'],
      };
      if (mode === 'fb-invalid') data.is_valid = false;
      if (mode === 'fb-type') data.type = 'PAGE';
      if (mode === 'fb-app') data.app_id = 'another-app';
      if (mode === 'fb-subject') data.user_id = '';
      if (mode === 'fb-expired') data.expires_at = Math.floor(clock / 1000) - 1;
      if (mode === 'fb-data-expired') data.data_access_expires_at = Math.floor(clock / 1000) - 1;
      if (mode === 'fb-no-expiry') delete data.expires_at;
      if (mode === 'fb-scope') data.scopes = [];
      return response({ data });
    }
    if (url.pathname.endsWith('/me')) {
      assert.equal(url.searchParams.get('fields'), 'id,name');
      assert.equal(url.searchParams.get('appsecret_proof'),
        createHmac('sha256', env.FACEBOOK_CLIENT_SECRET).update('fb-test-token').digest('hex'));
      assert.equal(options.headers.authorization, 'Bearer fb-test-token');
      assert.equal(url.searchParams.has('access_token'), false);
      return response({ id: mode === 'fb-user' ? 'another-user' : facebookUserId,
        name: 'Same display name', email: 'not-persisted@example.test',
        picture: { data: { url: 'https://unrequested.example.test/image' } } });
    }
    throw new Error('unexpected Facebook endpoint');
  }
  if (url.pathname.endsWith('/token')) {
    const id = url.hostname === 'oauth2.googleapis.com' ? 'google' : 'kakao';
    assert.equal(params.get('grant_type'), 'authorization_code');
    assert.equal(params.get('client_id'), `${id}-app`);
    assert.equal(params.get('client_secret'), `${id}-test-secret`);
    assert.match(params.get('redirect_uri'), /\/auth\/(google|kakao)\/cb$/);
    if (id === 'google') assert(params.get('code_verifier'));
    const now = Math.floor(clock / 1000);
    const claims = {
      iss: id === 'google' ? 'https://accounts.google.com' : 'https://kauth.kakao.com',
      aud: `${id}-app`, sub: `${id}-${params.get('code')}`, nonce: currentNonce,
      iat: now, exp: now + 3600, name: 'Same display name', email: 'not-persisted@example.test',
      picture: 'https://images.example.test/avatar.png',
    };
    if (mode === 'issuer') claims.iss = 'https://attacker.invalid';
    if (mode === 'audience') claims.aud = 'other-app';
    if (mode === 'azp') claims.azp = 'other-app';
    if (mode === 'multi-aud') claims.aud = [claims.aud, 'other-app'];
    if (mode === 'expired') claims.exp = now - 1;
    if (mode === 'future') claims.iat = now + 1000;
    if (mode === 'nonce') claims.nonce = 'unrelated';
    if (mode === 'subject') claims.sub = null;
    if (mode === 'avatar') claims.picture = 'javascript:alert(1)';
    return response({ id_token: jwt(claims, {
      alg: mode === 'alg' ? 'none' : 'RS256', key: mode === 'signature' ? otherKey : privateKey,
      kid: mode === 'kid' ? 'unknown' : 'test-key',
    }), access_token: 'not-returned', refresh_token: 'not-persisted' });
  }
  if (url.pathname === '/oauth2/auth') {
    assert.equal(params.get('code_verifier')?.length >= 43, true);
    assert.equal(params.get('device_id'), 'device-test');
    assert.equal(params.get('client_id'), 'vk-app');
    return response({ access_token: 'vk-access', user_id: 'vk-user',
      state: mode === 'vk-state' ? 'wrong' : params.get('state') });
  }
  if (url.pathname === '/oauth2/user_info') {
    assert.equal(params.get('access_token'), 'vk-access');
    assert.equal(params.get('client_id'), 'vk-app');
    return response({ user: { user_id: mode === 'vk-user' ? 'wrong' : 'vk-user',
      first_name: 'VK', last_name: 'Player', avatar: 'https://images.example.test/vk.png' } });
  }
  throw new Error('unexpected upstream endpoint');
};
const providers = createWebProviders({ env, fetchImpl, now: () => clock });
const context = { nonce: currentNonce, verifier: 'v'.repeat(43), state: 'state-test',
  callbackUrl: 'https://game.example.test/auth/google/cb' };
for (const [id, provider] of providers) {
  assert.equal(provider.enabled(), true);
  assert.equal(await provider.verify({ kind: 'dev', name: 'forged' }, context), null);
  const authorize = new URL(provider.authorize(context));
  assert.equal(authorize.searchParams.has('client_secret'), false);
  assert(!/email|phone|friends|messages|offline/.test(authorize.searchParams.get('scope')));
  if (['google', 'vk'].includes(id)) assert.equal(authorize.searchParams.get('code_challenge'),
    createHash('sha256').update(context.verifier).digest('base64url'));
}
for (const id of ['google', 'kakao']) {
  const adapter = providers.get(id);
  const ctx = { ...context, callbackUrl: `https://game.example.test/auth/${id}/cb` };
  for (const invalid of ['issuer', 'audience', 'azp', 'multi-aud', 'expired', 'future', 'nonce',
    'subject', 'alg', 'signature', 'kid', 'network', 'http-error', 'large']) {
    mode = invalid;
    assert.equal(await adapter.verify({ kind: 'code', code: 'valid' }, ctx), null, `${id}: ${mode}`);
  }
  mode = 'good';
  const identity = await adapter.verify({ kind: 'code', code: 'valid' }, ctx);
  assert.equal(identity.subject, `${id}-valid`);
  assert.deepEqual(Object.keys(identity).sort(), ['avatar', 'name', 'subject']);
  mode = 'avatar';
  assert.equal((await adapter.verify({ kind: 'code', code: 'valid' }, ctx)).avatar, null);
}
assert.equal(keyCalls, 2, 'one cached key set per OIDC issuer');
for (const invalid of ['vk-state', 'vk-user', 'http-error']) {
  mode = invalid;
  assert.equal(await providers.get('vk').verify({ kind: 'code', code: 'valid', deviceId: 'device-test' }, context), null);
}
mode = 'good';
assert.equal(await providers.get('vk').verify({ kind: 'code', code: 'valid' }, context), null);
assert.equal((await providers.get('vk').verify({ kind: 'code', code: 'valid', deviceId: 'device-test' }, context)).subject, 'vk-user');
const fbContext = { ...context, callbackUrl: 'https://game.example.test/auth/facebook/cb' };
const facebook = providers.get('facebook');
assert.equal(new URL(facebook.authorize(fbContext)).searchParams.get('scope'), 'public_profile');
for (const invalid of ['fb-no-token', 'fb-invalid', 'fb-type', 'fb-app', 'fb-subject',
  'fb-expired', 'fb-data-expired', 'fb-no-expiry', 'fb-scope', 'fb-user', 'network', 'http-error', 'large']) {
  mode = invalid;
  assert.equal(await facebook.verify({ kind: 'code', code: 'valid' }, fbContext), null, invalid);
}
mode = 'good';
assert.deepEqual(await facebook.verify({ kind: 'code', code: 'valid' }, fbContext),
  { subject: 'fb-user', name: 'Same display name', avatar: null });
assert.equal(await facebook.verify({ kind: 'access-token', accessToken: 'forged' }, fbContext), null);
for (const version of ['', '../me', 'https://evil.invalid', 'v25.0/../me']) {
  assert.equal(createWebProviders({ env: { ...env, FACEBOOK_GRAPH_VERSION: version } }).get('facebook').enabled(), false);
}
assert([...createWebProviders({ env: { ...env, SDK_ENABLED_AUTH: '' } }).values()].every((p) => !p.enabled()));
assert([...createWebProviders({ env: { SDK_ENABLED_AUTH: env.SDK_ENABLED_AUTH } }).values()].every((p) => !p.enabled()));
console.log('PASS provider signatures, issuer/audience/nonce/expiry, PKCE, VK state/subject, Facebook app/type/expiry/scope/user/proof, minimal data, fail closed');

const postgres = await startTemporaryPostgres('worlddream-web-login');
let store;
let server;
try {
  const pool = new Pool({ connectionString: postgres.connectionString });
  await migrateAccounts(pool);
  store = await openAccountStore({ pool, closePool: true });
  const flow = createAuthFlow({ store, providers });
  let router;
  server = createServer(async (req, res) => {
    try {
      if (!await router.handle(req, res, new URL(req.url, 'http://127.0.0.1'))) { res.writeHead(404); res.end(); }
    } catch { res.writeHead(500); res.end(); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const args = {
    providers, origin, allowLocalHttp: true, allowedReturnPaths: ['/', '/rooms.html'],
    sessionToken: req => (req.headers.cookie || '').match(/(?:^|;\s*)momo_sess=([\w.-]+)/)?.[1] || '', now: () => clock, ttl: 10000,
    login: (provider, evidence, ctx) => flow.login({ provider, evidence, context: ctx }),
    link: (token, provider, evidence, ctx) => flow.link({ token, provider, evidence, context: ctx }),
    readSession: (token) => flow.session(token), canLink: () => true,
    cookie: (token) => `momo_sess=${token}; Path=/; SameSite=Lax; HttpOnly`,
  };
  router = createWebLogin(args);
  assert.equal(Object.keys(router.publicConfig()).length, 4);
  for (const badOrigin of ['', 'http://game.example.test', 'https://game.example.test/path', 'https://user:pass@game.example.test']) {
    assert.deepEqual(createWebLogin({ ...args, origin: badOrigin }).publicConfig(), {});
  }
  assert.deepEqual(createWebLogin({ ...args, allowLocalHttp: false }).publicConfig(), {});
  const request = (path, cookie = '', options = {}) => fetch(`${origin}${path}`, {
    redirect: 'manual', headers: { cookie, ...options.headers }, ...options,
  });
  async function begin(id, suffix = '', session = '') {
    const res = await request(`/auth/${id}/start${suffix}`, session);
    assert.equal(res.status, 302);
    const url = new URL(res.headers.get('location'));
    const state = url.searchParams.get('state');
    const cookie = res.headers.getSetCookie()[0].split(';')[0];
    return { state, cookie, nonce: url.searchParams.get('nonce'), id, session,
      cb: `/auth/${id}/cb?state=${state}&code=good${id === 'vk' ? '&device_id=device-test' : ''}` };
  }
  async function finish(attempt, suffix = '', cookies = `${attempt.cookie}; ${attempt.session}`) {
    currentNonce = attempt.nonce;
    return request(attempt.cb + suffix, cookies);
  }
  const sessionCookie = (res) => res.headers.getSetCookie().find((v) => v.startsWith('momo_sess='))?.split(';')[0];
  const tokenOf = (cookie) => cookie.slice('momo_sess='.length);
  const first = await begin('google', '?returnTo=%2Frooms.html%3Finvite%3Dabc');
  const calls = upstreamCalls;
  assert.match((await finish(first, '', '')).headers.get('location'), /login-failed/);
  assert.equal(upstreamCalls, calls, 'no cookie => no provider exchange');
  assert.match((await request(first.cb.replace('/google/', '/kakao/'), first.cookie)).headers.get('location'), /login-failed/);
  const success = await finish(first);
  assert.equal(success.headers.get('location'), '/rooms.html?invite=abc');
  const googleCookie = sessionCookie(success);
  assert(googleCookie);
  assert(success.headers.getSetCookie().every((v) => v.includes('HttpOnly')));
  assert.match((await finish(first)).headers.get('location'), /login-failed/);
  const googleSession = await flow.session(tokenOf(googleCookie));
  assert.equal(googleSession.provider, 'google');
  assert.equal(JSON.stringify(googleSession).includes('not-persisted'), false);
  const bound = await begin('kakao', '?link=1', googleCookie);
  assert.equal((await finish(bound)).headers.get('location'), '/?auth=linked');
  const kakaoLogin = await finish(await begin('kakao'));
  const kakaoSession = await flow.session(tokenOf(sessionCookie(kakaoLogin)));
  assert.equal(kakaoSession.accountId, googleSession.accountId, 'explicitly linked identity resumes same account');
  const vkLogin = await finish(await begin('vk'));
  const vkCookie = sessionCookie(vkLogin);
  const vkSession = await flow.session(tokenOf(vkCookie));
  assert.notEqual(vkSession.accountId, googleSession.accountId);
  const conflict = await begin('vk', '?link=1', googleCookie);
  assert.equal((await finish(conflict)).headers.get('location'), '/?auth=identity-conflict');
  const fbAttempt = await begin('facebook', '?returnTo=%2Frooms.html%3Fcode%3DFBROOM');
  const fbCalls = upstreamCalls;
  assert.match((await finish(fbAttempt, '', '')).headers.get('location'), /login-failed/);
  assert.equal(upstreamCalls, fbCalls);
  const fbLogin = await finish(fbAttempt);
  assert.equal(fbLogin.headers.get('location'), '/rooms.html?code=FBROOM');
  const fbCookie = sessionCookie(fbLogin);
  const fbSession = await flow.session(tokenOf(fbCookie));
  assert.equal(fbSession.provider, 'facebook');
  assert.notEqual(fbSession.accountId, googleSession.accountId, 'same name does not auto-merge Facebook identity');
  assert(!JSON.stringify(fbSession).includes('fb-test-token'));
  assert(!JSON.stringify(fbSession).includes('not-persisted'));
  assert.match((await finish(fbAttempt)).headers.get('location'), /login-failed/);
  assert.equal((await finish(await begin('facebook', '?link=1', googleCookie))).headers.get('location'), '/?auth=identity-conflict');
  const fbBinding = await begin('facebook', '?link=1', googleCookie);
  fbBinding.cb = fbBinding.cb.replace('code=good', 'code=facebook-new');
  assert.equal((await finish(fbBinding)).headers.get('location'), '/?auth=linked');
  const boundFbLogin = await begin('facebook');
  boundFbLogin.cb = boundFbLogin.cb.replace('code=good', 'code=facebook-new');
  assert.equal((await flow.session(tokenOf(sessionCookie(await finish(boundFbLogin))))).accountId,
    googleSession.accountId, 'Facebook login resumes the explicitly bound WorldDream Account');
  const freshGoogle = await begin('google', '?link=1', fbCookie);
  freshGoogle.cb = freshGoogle.cb.replace('code=good', 'code=facebook-linked');
  assert.equal((await finish(freshGoogle)).headers.get('location'), '/?auth=linked');
  const linkedGoogle = await begin('google');
  linkedGoogle.cb = linkedGoogle.cb.replace('code=good', 'code=facebook-linked');
  const linkedGoogleCookie = sessionCookie(await finish(linkedGoogle));
  assert.equal((await flow.session(tokenOf(linkedGoogleCookie))).accountId, fbSession.accountId);
  const fbDenied = await begin('facebook', '?returnTo=%2Frooms.html');
  assert.equal((await finish(fbDenied, '&error=access_denied')).headers.get('location'), '/rooms.html?auth=login-failed');
  mode = 'fb-app';
  const fbRejected = await finish(await begin('facebook'));
  assert.equal(sessionCookie(fbRejected), undefined);
  assert.match(fbRejected.headers.get('location'), /login-failed/);
  mode = 'good';
  const changed = await begin('google');
  const beforeChanged = upstreamCalls;
  assert.match((await finish(changed, '', `${changed.cookie}; ${vkCookie}`)).headers.get('location'), /login-failed/);
  assert.equal(upstreamCalls, beforeChanged, 'session changes cannot silently replace an account');
  const linkChanged = await begin('kakao', '?link=1', googleCookie);
  assert.match((await finish(linkChanged, '', `${linkChanged.cookie}; ${vkCookie}`)).headers.get('location'), /link-failed/);
  const revoked = await begin('google', '?link=1', vkCookie);
  await flow.logout(tokenOf(vkCookie));
  assert.match((await finish(revoked)).headers.get('location'), /link-failed/);
  const expired = await begin('google');
  clock += 10001;
  assert.match((await finish(expired)).headers.get('location'), /login-failed/);
  const denied = await begin('google', '?returnTo=%2Frooms.html%3Fcode%3DROOM');
  assert.equal((await finish(denied, '&error=access_denied')).headers.get('location'), '/rooms.html?code=ROOM&auth=login-failed');
  const duplicate = await begin('google');
  assert.match((await finish(duplicate, '&code=other')).headers.get('location'), /login-failed/);
  const injection = await begin('google', '?returnTo=https%3A%2F%2Fevil.invalid');
  assert.equal((await finish(injection)).headers.get('location'), '/');
  const failure = await begin('kakao');
  mode = 'network';
  const failed = await finish(failure);
  assert.equal(failed.headers.get('location'), '/?auth=login-failed');
  assert.equal(sessionCookie(failed), undefined);
  mode = 'good';
  assert.equal((await request('/auth/google/start', '', { method: 'POST' })).status, 405);
  const hostileHost = await new Promise((resolve, reject) => {
    const req = httpRequest(`${origin}/auth/google/start`, { headers: { host: 'attacker.invalid' } }, (res) => {
      res.resume(); resolve(res.statusCode);
    });
    req.on('error', reject); req.end();
  });
  assert.equal(hostileHost, 400);
  router = createWebLogin({ ...args, providers: createWebProviders({ env: {} }) });
  assert.equal((await request('/auth/google/start')).status, 404);
  assert.equal((await request('/auth/google/cb?code=anything')).status, 404);
  assert.equal((await request('/auth/facebook/start')).status, 404);
  assert.equal((await request('/auth/facebook/cb?code=anything')).status, 404);
  console.log('PASS real HTTP + PostgreSQL: login/binding/conflict, browser binding, replay, expiry, denial, return allowlist, changed/revoked session, disabled endpoints');
} finally {
  await new Promise((resolve) => server ? server.close(resolve) : resolve());
  await store?.close();
  postgres.stop();
}
