export function createLineProvider({
  enabled, channelId, channelSecret, apiBase = 'https://api.line.me',
  allowDevEvidence = false, fetchImpl = fetch,
}) {
  const verifyToken = async (idToken, nonce) => {
    const response = await fetchImpl(`${apiBase}/oauth2/v2.1/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ id_token: String(idToken || ''), client_id: channelId,
        ...(nonce ? { nonce } : {}) }),
    });
    const info = await response.json();
    if (!response.ok || !info.sub || info.iss !== 'https://access.line.me'
        || String(info.aud) !== String(channelId) || !Number.isFinite(info.exp)
        || info.exp <= Date.now() / 1000 || (nonce && info.nonce !== nonce)) return null;
    return {
      subject: String(info.sub), legacyUid: `line:${info.sub}`,
      name: String(info.name || 'LINE').slice(0, 80), avatar: info.picture || null,
    };
  };
  return {
    enabled,
    authorize({ state, nonce, callbackUrl }) {
      const url = new URL('https://access.line.me/oauth2/v2.1/authorize');
      url.search = new URLSearchParams({ response_type: 'code', client_id: channelId,
        redirect_uri: callbackUrl, state, nonce, scope: 'openid profile' });
      return url.href;
    },
    async verify(evidence, context = {}) {
      if (allowDevEvidence && evidence?.kind === 'dev') {
        const name = String(evidence.name || 'dev').slice(0, 80);
        return { subject: `dev-${name}`, legacyUid: `line:dev-${name}`, name, avatar: null };
      }
      if (evidence?.kind === 'id-token') return verifyToken(evidence.idToken);
      if (evidence?.kind !== 'code' || !channelId || !channelSecret || !context.callbackUrl) return null;
      const response = await fetchImpl(`${apiBase}/oauth2/v2.1/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code', code: String(evidence.code || ''),
          redirect_uri: context.callbackUrl, client_id: channelId, client_secret: channelSecret,
        }),
      });
      const token = await response.json();
      if (!response.ok || !token.id_token) return null;
      return verifyToken(token.id_token, context.nonce);
    },
  };
}
