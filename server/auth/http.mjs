import { createWebLogin } from './web-login.mjs';

// Only server-verified session fields cross the HTTP boundary. Never return providerResult/token.
const publicSession = (session) => session ? {
  accountId: session.accountId, sessionId: session.sessionId,
  name: session.name, avatar: session.avatar, expiresAt: session.expiresAt,
} : null;

export function createAuthHttp({ flow, providers, origin, cookieName,
  allowedReturnPaths = ['/'], allowLocalHttp = false, maxBodyBytes = 16384,
  onSessionRevoked = async () => {} }) {
  const base = new URL(origin);
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(cookieName || '')) throw new Error('unique cookieName required');
  if (base.protocol !== 'https:' && !(allowLocalHttp && base.protocol === 'http:'
    && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname))) throw new Error('HTTPS origin required');
  const token = (req) => (req.headers.cookie || '').split(';').map(s => s.trim())
    .find(s => s.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1) || '';
  const cookie = (value, maxAge = 2592000) => `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${base.protocol === 'https:' ? '; Secure' : ''}`;
  const oauth = createWebLogin({ providers, origin, allowLocalHttp, allowedReturnPaths,
    sessionToken: token, cookie, readSession: value => flow.session(value),
    login: (provider, evidence, context) => flow.login({ provider, evidence, context }),
    link: (value, provider, evidence, context) => flow.link({ token: value, provider, evidence, context }),
  });
  const reply = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
  };
  return {
    readSession: req => flow.session(token(req)),
    async handle(req, res) {
      const url = new URL(req.url, base);
      if (!url.pathname.startsWith('/auth/')) return false;
      if (req.headers.host !== base.host) { reply(res, 400, { error: 'INVALID_HOST' }); return true; }
      if (await oauth.handle(req, res, url)) return true;
      if (url.pathname === '/auth/providers' && req.method === 'GET') {
        reply(res, 200, { providers: [...providers].filter(([, p]) => p.enabled()).map(([id, p]) => ({ id, mode: typeof p.authorize === 'function' ? 'redirect' : 'evidence' })) }); return true;
      }
      if (url.pathname === '/auth/me' && req.method === 'GET') {
        reply(res, 200, { session: publicSession(await flow.session(token(req))) }); return true;
      }
      if (req.method !== 'POST') { reply(res, 405, { error: 'METHOD_NOT_ALLOWED' }); return true; }
      // Reject same-site but cross-origin requests and missing Origin (including login CSRF).
      if (req.headers.origin !== base.origin) { reply(res, 403, { error: 'ORIGIN_REJECTED' }); return true; }
      try {
        if (url.pathname === '/auth/logout') {
          const active = await flow.session(token(req));
          await flow.logout(token(req));
          if (active?.sessionId) await onSessionRevoked(active);
          reply(res, 200, { session: null }, { 'set-cookie': cookie('', 0) }); return true;
        }
        const match = /^\/auth\/([a-z]+)\/(login|link)$/.exec(url.pathname);
        if (!match) { reply(res, 404, { error: 'NOT_FOUND' }); return true; }
        if (!String(req.headers['content-type'] || '').startsWith('application/json')) {
          reply(res, 415, { error: 'JSON_REQUIRED' }); return true;
        }
        const chunks = []; let size = 0;
        for await (const part of req) {
          size += Buffer.byteLength(part);
          if (size > maxBodyBytes) { reply(res, 413, { error: 'BODY_TOO_LARGE' }); return true; }
          chunks.push(Buffer.from(part));
        }
        const evidence = JSON.parse(Buffer.concat(chunks).toString());
        // Browser supplies only evidence; callback destinations/nonces are server-owned.
        const embedded = (match[1] === 'line' && evidence?.kind === 'id-token')
          || (match[1] === 'discord' && evidence?.kind === 'code' && typeof evidence.instanceId === 'string');
        if (providers.get(match[1])?.authorize && !embedded) { reply(res, 400, { error: 'REDIRECT_REQUIRED' }); return true; }
        const args = { provider: match[1], evidence, context: { channel: 'embedded' } };
        if (match[2] === 'link') {
          await flow.link({ ...args, token: token(req) });
          reply(res, 200, { session: publicSession(await flow.session(token(req))) });
        } else {
          const result = await flow.login(args);
          reply(res, 200, { session: publicSession(result.session) }, { 'set-cookie': cookie(result.token) });
        }
      } catch (error) {
        const safe = ['IDENTITY_CONFLICT', 'SESSION_INVALID', 'EVIDENCE_REJECTED', 'PROVIDER_UNAVAILABLE'];
        reply(res, 400, { error: safe.includes(error.code) ? error.code : 'AUTH_FAILED' });
      }
      return true;
    },
  };
}
