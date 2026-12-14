import { createHash, randomBytes } from 'node:crypto';

const random = () => randomBytes(32).toString('base64url');
const hash = (value) => createHash('sha256').update(value || '').digest('hex');


function publicOrigin(value, allowLocalHttp) {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
    if (url.protocol !== 'https:' && !(allowLocalHttp && url.protocol === 'http:'
        && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) return null;
    return url.origin;
  } catch { return null; }
}

function returnTarget(value, allowedReturnPaths) {
  if (!value || value.length > 500) return '/';
  try {
    const target = new URL(value, 'https://worlddream.invalid');
    if (target.origin !== 'https://worlddream.invalid' || !allowedReturnPaths.includes(target.pathname)) return '/';
    // Do not carry stale OAuth messages into a new attempt.
    target.searchParams.delete('auth');
    return `${target.pathname}${target.search}`;
  } catch { return '/'; }
}

export function createWebLogin({ providers, origin, allowLocalHttp = false,
  login, link, readSession, canLink = () => true, cookie, sessionToken, allowedReturnPaths = ['/'], now = Date.now, ttl = 600000 }) {
  const base = publicOrigin(origin, allowLocalHttp);
  const states = new Map();
  const lifetime = Math.max(1, Math.min(ttl, 600000));
  const configured = (id) => !!base && !!providers.get(id)?.enabled();
  const oauthCookie = (state, value, maxAge) => `wd_oauth_${state}=${value}; Path=/auth/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${base?.startsWith('https:') ? '; Secure' : ''}`;
  const redirect = (res, pending, status, cookies = []) => {
    const target = new URL(pending?.returnTo || '/', 'https://worlddream.invalid');
    if (status) target.searchParams.set('auth', status);
    res.writeHead(302, {
      location: `${target.pathname}${target.search}`, 'cache-control': 'no-store',
      'referrer-policy': 'no-referrer', ...(cookies.length ? { 'set-cookie': cookies } : {}),
    });
    res.end();
  };
  return {
    publicConfig() {
      return Object.fromEntries([...providers].filter(([id]) => configured(id)).map(([id, p]) => [id, p.clientId]));
    },
    async handle(req, res, url) {
      const match = /^\/auth\/(baifan|google|facebook|kakao|vk|line|discord|wechat)\/(start|cb)$/.exec(url.pathname);
      if (!match) return false;
      const [, id, action] = match;
      if (!configured(id)) { res.writeHead(404); res.end(); return true; }
      if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }); res.end(); return true; }
      // Never derive a callback or credential destination from Host / forwarded headers.
      if (req.headers.host !== new URL(base).host) { res.writeHead(400); res.end(); return true; }
      for (const [key, pending] of states) if (now() - pending.at >= lifetime) states.delete(key);
      if (action === 'start') {
        if (states.size >= 1000) { res.writeHead(429); res.end(); return true; }
        const wantsLink = url.searchParams.get('link') === '1';
        const token = sessionToken(req);
        if (wantsLink && (!canLink() || !(await readSession(token))?.sessionId)) {
          redirect(res, null, 'link-failed'); return true;
        }
        const state = random();
        const binder = random();
        const pending = {
          at: now(), id, state, nonce: random(), verifier: random(), binder: hash(binder),
          session: hash(token), link: wantsLink,
          callbackUrl: `${base}/auth/${id}/cb`,
          returnTo: wantsLink ? '/' : returnTarget(url.searchParams.get('returnTo'), allowedReturnPaths),
        };
        states.set(state, pending);
        res.writeHead(302, {
          location: providers.get(id).authorize(pending), 'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
          'set-cookie': oauthCookie(state, binder, Math.ceil(lifetime / 1000)),
        });
        res.end(); return true;
      }
      const state = url.searchParams.get('state');
      const pending = states.get(state);
      if (!pending || pending.id !== id) { redirect(res, null, 'login-failed'); return true; }
      const binder = (req.headers.cookie || '').split(';').map((v) => v.trim())
        .find((v) => v.startsWith(`wd_oauth_${state}=`))?.slice(`wd_oauth_${state}=`.length);
      if (!binder || hash(binder) !== pending.binder) { redirect(res, null, 'login-failed'); return true; }
      states.delete(state); // Single-use, including a denial or a failed exchange.
      const clear = oauthCookie(state, '', 0);
      const failure = pending.link ? 'link-failed' : 'login-failed';
      if (hash(sessionToken(req)) !== pending.session || url.searchParams.has('error')
          || url.searchParams.getAll('state').length !== 1 || url.searchParams.getAll('code').length !== 1
          || !url.searchParams.get('code')) {
        redirect(res, pending, failure, [clear]); return true;
      }
      try {
        const evidence = { kind: 'code', code: url.searchParams.get('code'), deviceId: url.searchParams.get('device_id') };
        const context = { ...pending, channel: 'web' };
        if (pending.link) {
          await link(sessionToken(req), id, evidence, context);
          redirect(res, pending, 'linked', [clear]);
        } else {
          const result = await login(id, evidence, context);
          // All new login cookies are HttpOnly; public identities come from /auth/me.
          let sessionCookie = cookie(result.token);
          if (!sessionCookie.includes('HttpOnly')) sessionCookie += '; HttpOnly';
          if (base.startsWith('https:') && !sessionCookie.includes('; Secure')) sessionCookie += '; Secure';
          redirect(res, pending, null, [clear, sessionCookie]);
        }
      } catch (error) {
        redirect(res, pending, error?.code === 'IDENTITY_CONFLICT' ? 'identity-conflict' : failure, [clear]);
      }
      return true;
    },
  };
}
