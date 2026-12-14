import { createHash, createHmac, createPublicKey, verify as verifySignature } from 'node:crypto';

const text = (value) => typeof value === 'string' && value.length <= 8192 ? value : '';
const subject = (value) => typeof value === 'string' ? value
  : Number.isSafeInteger(value) ? String(value) : '';
const profile = (id, name, avatar, fallback) => {
  const sub = subject(id);
  if (!sub || sub.length > 255) return null;
  let picture = null;
  try {
    const url = new URL(text(avatar));
    if (url.protocol === 'https:' && !url.username && !url.password) picture = url.href;
  } catch {}
  return { subject: sub, name: (text(name).trim() || fallback).slice(0, 80), avatar: picture };
};

// Fixed upstreams; injection belongs to the test harness, never browser input.
async function json(fetchImpl, url, options = {}) {
  const response = await fetchImpl(url, {
    ...options, redirect: 'error', signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error('provider request failed');
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 262144) throw new Error('provider response too large');
      chunks.push(Buffer.from(value));
    }
  } finally { await reader.cancel(); }
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!body || typeof body !== 'object' || Array.isArray(body) || body.error) {
    throw new Error('provider rejected request');
  }
  return body;
}

const post = (fetchImpl, url, params) => json(fetchImpl, url, {
  method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(params),
});

function oidcVerifier({ fetchImpl, jwksUrl, issuers, clientId, now }) {
  let keys = [];
  let fetchedAt = -Infinity;
  let loading;
  return async (token, nonce) => {
    if (!text(token) || !nonce) return null;
    const parts = token.split('.');
    if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part))) return null;
    const header = JSON.parse(Buffer.from(parts[0], 'base64url'));
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url'));
    if (!header || header.alg !== 'RS256' || !text(header.kid) || header.crit) return null;
    const seconds = now() / 1000;
    const audiences = Array.isArray(claims?.aud) ? claims.aud : [claims?.aud];
    if (!claims || !issuers.includes(claims.iss) || !audiences.includes(clientId)
        || (audiences.length > 1 && claims.azp !== clientId)
        || (claims.azp != null && claims.azp !== clientId)
        || typeof claims.sub !== 'string' || !claims.sub
        || !Number.isFinite(claims.exp) || claims.exp <= seconds
        || !Number.isFinite(claims.iat) || claims.iat > seconds + 60
        || claims.exp <= claims.iat
        || (claims.nbf != null && (!Number.isFinite(claims.nbf) || claims.nbf > seconds + 60))
        || claims.nonce !== nonce) return null;
    if (now() - fetchedAt > 3600000
        || (!keys.some((key) => key.kid === header.kid) && now() - fetchedAt > 60000)) {
      loading ||= json(fetchImpl, jwksUrl).then((body) => {
        if (!Array.isArray(body.keys) || body.keys.length > 30) throw new Error('invalid keys');
        keys = body.keys;
        fetchedAt = now();
      }).finally(() => { loading = null; });
      await loading;
    }
    const matching = keys.filter((key) => key.kid === header.kid && key.kty === 'RSA'
      && (!key.alg || key.alg === 'RS256') && (!key.use || key.use === 'sig')
      && (!key.key_ops || key.key_ops.includes('verify')));
    if (matching.length !== 1) return null;
    const key = createPublicKey({ key: matching[0], format: 'jwk' });
    if (!verifySignature('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key,
      Buffer.from(parts[2], 'base64url'))) return null;
    return claims;
  };
}

export function createWebProviders({ env = process.env, fetchImpl = fetch, now = Date.now } = {}) {
  const allowlist = new Set(String(env.SDK_ENABLED_AUTH || '').split(',').map((s) => s.trim().toLowerCase()));
  const providers = new Map();
  for (const [id, label, prefix, authorizeUrl, tokenUrl, jwksUrl, issuers, scope] of [
    ['google', 'Google', 'GOOGLE', 'https://accounts.google.com/o/oauth2/v2/auth',
      'https://oauth2.googleapis.com/token', 'https://www.googleapis.com/oauth2/v3/certs',
      ['https://accounts.google.com', 'accounts.google.com'], 'openid profile'],
    ['kakao', 'Kakao', 'KAKAO', 'https://kauth.kakao.com/oauth/authorize',
      'https://kauth.kakao.com/oauth/token', 'https://kauth.kakao.com/.well-known/jwks.json',
      ['https://kauth.kakao.com'], 'openid profile_nickname'],
  ]) {
    const clientId = env[`${prefix}_CLIENT_ID`] || '';
    const clientSecret = env[`${prefix}_CLIENT_SECRET`] || '';
    const verifyIdToken = oidcVerifier({ fetchImpl, jwksUrl, issuers, clientId, now });
    providers.set(id, {
      clientId,
      enabled: () => allowlist.has(id) && !!clientId && !!clientSecret,
      authorize({ state, nonce, verifier, callbackUrl }) {
        const url = new URL(authorizeUrl);
        url.search = new URLSearchParams({
          client_id: clientId, redirect_uri: callbackUrl, response_type: 'code', scope, state, nonce,
          ...(id === 'google' ? {
            code_challenge: createHash('sha256').update(verifier).digest('base64url'),
            code_challenge_method: 'S256',
          } : {}),
        });
        return url.href;
      },
      async verify(evidence, context = {}) {
        if (evidence?.kind !== 'code' || !text(evidence.code) || !context.callbackUrl
            || !context.nonce || !context.verifier) return null;
        try {
          const tokens = await post(fetchImpl, tokenUrl, {
            grant_type: 'authorization_code', code: evidence.code, client_id: clientId,
            client_secret: clientSecret, redirect_uri: context.callbackUrl,
            ...(id === 'google' ? { code_verifier: context.verifier } : {}),
          });
          const claims = await verifyIdToken(tokens.id_token, context.nonce);
          return claims ? profile(claims.sub, claims.name || claims.nickname,
            id === 'google' ? claims.picture : null, label) : null;
        } catch { return null; }
      },
    });
  }

  const facebookId = env.FACEBOOK_CLIENT_ID || '';
  const facebookSecret = env.FACEBOOK_CLIENT_SECRET || '';
  // Pin the version selected in the Meta app dashboard; never guess "latest".
  const facebookVersion = /^v\d{1,3}\.\d{1,2}$/.test(env.FACEBOOK_GRAPH_VERSION || '')
    ? env.FACEBOOK_GRAPH_VERSION : '';
  const facebookGraph = `https://graph.facebook.com/${facebookVersion}`;
  providers.set('facebook', {
    clientId: facebookId,
    enabled: () => allowlist.has('facebook') && !!facebookId && !!facebookSecret && !!facebookVersion,
    authorize({ state, callbackUrl }) {
      const url = new URL(`https://www.facebook.com/${facebookVersion}/dialog/oauth`);
      url.search = new URLSearchParams({
        client_id: facebookId, redirect_uri: callbackUrl, response_type: 'code',
        scope: 'public_profile', state,
      });
      return url.href;
    },
    async verify(evidence, context = {}) {
      if (!facebookId || !facebookSecret || !facebookVersion || evidence?.kind !== 'code'
          || !text(evidence.code) || !context.callbackUrl) return null;
      try {
        const tokenUrl = new URL(`${facebookGraph}/oauth/access_token`);
        tokenUrl.search = new URLSearchParams({
          client_id: facebookId, client_secret: facebookSecret,
          redirect_uri: context.callbackUrl, code: evidence.code,
        });
        const tokens = await json(fetchImpl, tokenUrl);
        if (!text(tokens.access_token)) return null;
        const debugUrl = new URL(`${facebookGraph}/debug_token`);
        debugUrl.search = new URLSearchParams({ input_token: tokens.access_token });
        const { data } = await json(fetchImpl, debugUrl, {
          headers: { authorization: `Bearer ${facebookId}|${facebookSecret}` },
        });
        const seconds = now() / 1000;
        if (!data || data.is_valid !== true || data.type !== 'USER'
            || subject(data.app_id) !== facebookId || !subject(data.user_id)
            || !Number.isFinite(data.expires_at) || data.expires_at <= seconds
            || (data.data_access_expires_at != null && data.data_access_expires_at !== 0
              && (!Number.isFinite(data.data_access_expires_at) || data.data_access_expires_at <= seconds))
            || !Array.isArray(data.scopes) || !data.scopes.includes('public_profile')) return null;
        const userUrl = new URL(`${facebookGraph}/me`);
        userUrl.search = new URLSearchParams({
          fields: 'id,name',
          appsecret_proof: createHmac('sha256', facebookSecret).update(tokens.access_token).digest('hex'),
        });
        const user = await json(fetchImpl, userUrl, {
          headers: { authorization: `Bearer ${tokens.access_token}` },
        });
        if (subject(user.id) !== subject(data.user_id)) return null;
        return profile(user.id, user.name, null, 'Facebook');
      } catch { return null; }
    },
  });

  const vkId = env.VK_CLIENT_ID || '';
  providers.set('vk', {
    clientId: vkId,
    enabled: () => allowlist.has('vk') && !!vkId,
    authorize({ state, verifier, callbackUrl }) {
      const url = new URL('https://id.vk.ru/authorize');
      url.search = new URLSearchParams({
        client_id: vkId, redirect_uri: callbackUrl, response_type: 'code',
        scope: 'vkid.personal_info', state,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 's256',
      });
      return url.href;
    },
    async verify(evidence, context = {}) {
      if (evidence?.kind !== 'code' || !text(evidence.code) || !text(evidence.deviceId)
          || !context.verifier || !context.state || !context.callbackUrl) return null;
      try {
        const tokens = await post(fetchImpl, 'https://id.vk.ru/oauth2/auth', {
          grant_type: 'authorization_code', code: evidence.code, client_id: vkId,
          redirect_uri: context.callbackUrl, code_verifier: context.verifier,
          device_id: evidence.deviceId, state: context.state,
        });
        if (!text(tokens.access_token) || tokens.state !== context.state || !subject(tokens.user_id)) return null;
        const result = await post(fetchImpl, 'https://id.vk.ru/oauth2/user_info', {
          client_id: vkId, access_token: tokens.access_token,
        });
        const user = result.user;
        if (!user || subject(user.user_id) !== subject(tokens.user_id)) return null;
        return profile(user.user_id, [user.first_name, user.last_name].filter((v) => typeof v === 'string').join(' '), null, 'VK');
      } catch { return null; }
    },
  });
  const baifanIssuer = (env.BAIFAN_ISSUER || '').trim().replace(/\/+$/, '');
  const baifanClientId = env.BAIFAN_CLIENT_ID || '';
  const baifanClientSecret = env.BAIFAN_CLIENT_SECRET || '';
  const baifanVerifyIdToken = baifanIssuer && baifanClientId
    ? oidcVerifier({
        fetchImpl,
        jwksUrl: `${baifanIssuer}/.well-known/jwks.json`,
        issuers: [baifanIssuer],
        clientId: baifanClientId,
        now,
      })
    : null;
  providers.set('baifan', {
    clientId: baifanClientId,
    enabled: () => allowlist.has('baifan') && !!baifanIssuer && !!baifanClientId,
    authorize({ state, nonce, verifier, callbackUrl }) {
      const url = new URL(`${baifanIssuer}/oauth/authorize`);
      url.search = new URLSearchParams({
        client_id: baifanClientId,
        redirect_uri: callbackUrl,
        response_type: 'code',
        scope: 'openid profile characters:read games:report',
        state,
        nonce,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
      });
      return url.href;
    },
    async verify(evidence, context = {}) {
      if (!baifanVerifyIdToken || evidence?.kind !== 'code' || !text(evidence.code)
          || !context.callbackUrl || !context.nonce || !context.verifier) return null;
      try {
        const tokens = await json(fetchImpl, `${baifanIssuer}/oauth/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            grant_type: 'authorization_code',
            code: evidence.code,
            client_id: baifanClientId,
            ...(baifanClientSecret ? { client_secret: baifanClientSecret } : {}),
            redirect_uri: context.callbackUrl,
            code_verifier: context.verifier,
          }),
        });
        const claims = await baifanVerifyIdToken(tokens.id_token, context.nonce);
        if (!claims) return null;
        const resolved = profile(claims.sub, claims.name, claims.picture, 'Baifan');
        if (!resolved) return null;
        const characters = Array.isArray(claims.baifan_characters)
          ? claims.baifan_characters
              .filter((c) => c && typeof c.id === 'string' && typeof c.archetypeId === 'string')
              .slice(0, 32)
              .map((c) => ({
                id: c.id,
                archetypeId: c.archetypeId,
                displayName: text(c.displayName).slice(0, 80) || c.archetypeId,
              }))
          : [];
        return {
          ...resolved,
          platformContext: {
            baifanIssuer,
            baifanUserId: claims.sub,
            baifanCharacters: characters,
          },
        };
      } catch { return null; }
    },
  });

  return providers;
}
