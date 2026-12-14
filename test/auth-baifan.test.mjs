import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import { createWebLogin } from '../server/auth/web-login.mjs';
import { createWebProviders } from '../server/auth/web-providers.mjs';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const otherKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'baifan-k1', alg: 'RS256', use: 'sig' };

function makeJwt(claims, { key = privateKey, kid = 'baifan-k1', alg = 'RS256' } = {}) {
  const body = [
    Buffer.from(JSON.stringify({ alg, typ: 'JWT', kid })).toString('base64url'),
    Buffer.from(JSON.stringify(claims)).toString('base64url'),
  ].join('.');
  return `${body}.${sign('RSA-SHA256', Buffer.from(body), key).toString('base64url')}`;
}

test('baifan web provider is disabled unless allowlisted and configured', () => {
  const off = createWebProviders({ env: { BAIFAN_ISSUER: 'https://api.baifan.app', BAIFAN_CLIENT_ID: 'worlddream' } });
  assert.equal(off.get('baifan').enabled(), false);

  const missingIssuer = createWebProviders({ env: { SDK_ENABLED_AUTH: 'baifan', BAIFAN_CLIENT_ID: 'worlddream' } });
  assert.equal(missingIssuer.get('baifan').enabled(), false);

  const on = createWebProviders({
    env: { SDK_ENABLED_AUTH: 'baifan', BAIFAN_ISSUER: 'https://api.baifan.app/', BAIFAN_CLIENT_ID: 'worlddream' },
  });
  assert.equal(on.get('baifan').enabled(), true);
});

test('baifan web provider completes PKCE S256 + RS256 JWKS verification and rejects invalid tokens', async () => {
  const issuer = 'https://api.baifan.app';
  let mode = 'good';
  let expectedChallenge = '';
  let capturedNonce = '';

  const fetchImpl = async (rawUrl, options) => {
    const url = new URL(rawUrl);
    assert.equal(options.redirect, 'error');
    if (url.pathname === '/.well-known/jwks.json') {
      return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
    }
    if (url.pathname === '/oauth/token') {
      const body = JSON.parse(options.body);
      assert.equal(body.grant_type, 'authorization_code');
      assert.equal(body.client_id, 'worlddream_web');
      assert.equal(body.client_secret, 'wd_secret');
      const challenge = createHash('sha256').update(body.code_verifier).digest('base64url');
      assert.equal(challenge, expectedChallenge);
      const nowSec = Math.floor(Date.now() / 1000);
      const claims = {
        iss: mode === 'bad-iss' ? 'https://evil.test' : issuer,
        sub: 'usr_mark_01',
        aud: 'worlddream_web',
        iat: nowSec,
        exp: mode === 'expired' ? nowSec - 10 : nowSec + 600,
        nonce: mode === 'bad-nonce' ? 'wrong-nonce' : capturedNonce,
        name: 'Mark',
        picture: 'https://cdn.baifan.app/avatar.png',
        baifan_characters: [
          { id: 'chr_deepseek_01', archetypeId: 'deepseek', displayName: '大肥鱼' },
        ],
      };
      return new Response(
        JSON.stringify({
          access_token: 'bf_at',
          id_token: makeJwt(claims, { key: mode === 'bad-sig' ? otherKey : privateKey }),
        }),
        { status: 200 },
      );
    }
    return new Response('not found', { status: 404 });
  };

  const providers = createWebProviders({
    env: {
      SDK_ENABLED_AUTH: 'baifan',
      BAIFAN_ISSUER: issuer,
      BAIFAN_CLIENT_ID: 'worlddream_web',
      BAIFAN_CLIENT_SECRET: 'wd_secret',
    },
    fetchImpl,
  });

  const baifan = providers.get('baifan');
  const verifier = 'v'.repeat(48);
  expectedChallenge = createHash('sha256').update(verifier).digest('base64url');
  capturedNonce = 'nonce-baifan-1';

  const authHref = baifan.authorize({
    state: 'st_1',
    nonce: capturedNonce,
    verifier,
    callbackUrl: 'https://worlddream.example/auth/baifan/cb',
  });
  const authUrl = new URL(authHref);
  assert.equal(authUrl.origin, issuer);
  assert.equal(authUrl.pathname, '/oauth/authorize');
  assert.equal(authUrl.searchParams.get('code_challenge'), expectedChallenge);
  assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');

  const verified = await baifan.verify(
    { kind: 'code', code: 'bfcode_ok' },
    { callbackUrl: 'https://worlddream.example/auth/baifan/cb', nonce: capturedNonce, verifier },
  );
  assert.equal(verified.subject, 'usr_mark_01');
  assert.equal(verified.name, 'Mark');
  assert.equal(verified.avatar, 'https://cdn.baifan.app/avatar.png');
  assert.equal(verified.platformContext.baifanUserId, 'usr_mark_01');
  assert.equal(verified.platformContext.baifanCharacters.length, 1);
  assert.equal(verified.platformContext.baifanCharacters[0].id, 'chr_deepseek_01');

  // Negative checks: bad signature, bad issuer, bad nonce, expired token
  for (const bad of ['bad-sig', 'bad-iss', 'bad-nonce', 'expired']) {
    mode = bad;
    const rejected = await baifan.verify(
      { kind: 'code', code: 'bfcode_bad' },
      { callbackUrl: 'https://worlddream.example/auth/baifan/cb', nonce: capturedNonce, verifier },
    );
    assert.equal(rejected, null, `expected rejection for mode=${bad}`);
  }
  mode = 'good';

  // Verify createWebLogin routes /auth/baifan/start & /auth/baifan/cb
  let loginCall = null;
  const webLogin = createWebLogin({
    providers,
    origin: 'https://worlddream.example',
    sessionToken: () => '',
    cookie: (t) => `wd_sess=${t}; Path=/`,
    readSession: async () => null,
    login: async (provider, evidence, context) => {
      const profile = await providers.get(provider).verify(evidence, context);
      assert.ok(profile);
      loginCall = { provider, profile };
      return { token: 'wd_tok_1' };
    },
    link: async () => {},
  });

  assert.equal(webLogin.publicConfig().baifan, 'worlddream_web');

  let startHeaders = {};
  let startStatus = 0;
  const handledStart = await webLogin.handle(
    { method: 'GET', headers: { host: 'worlddream.example', cookie: '' } },
    { writeHead: (s, h) => { startStatus = s; startHeaders = h; }, end: () => {} },
    new URL('https://worlddream.example/auth/baifan/start'),
  );
  assert.equal(handledStart, true);
  assert.equal(startStatus, 302);
  const startLoc = new URL(startHeaders.location);
  expectedChallenge = startLoc.searchParams.get('code_challenge');
  capturedNonce = startLoc.searchParams.get('nonce');
  const oauthState = startLoc.searchParams.get('state');
  const binderCookie = String(startHeaders['set-cookie']).split(';')[0];

  let cbStatus = 0;
  let cbHeaders = {};
  const handledCb = await webLogin.handle(
    { method: 'GET', headers: { host: 'worlddream.example', cookie: binderCookie } },
    { writeHead: (s, h) => { cbStatus = s; cbHeaders = h; }, end: () => {} },
    new URL(`https://worlddream.example/auth/baifan/cb?code=bfcode_2&state=${encodeURIComponent(oauthState)}`),
  );
  assert.equal(handledCb, true);
  assert.equal(cbStatus, 302);
  assert.equal(cbHeaders.location, '/');
  assert.equal(loginCall.provider, 'baifan');
  assert.equal(loginCall.profile.subject, 'usr_mark_01');
});
