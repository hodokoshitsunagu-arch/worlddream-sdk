function instanceId(value) {
  const id = typeof value === 'string' ? value : '';
  return /^[A-Za-z0-9_-]{1,200}$/.test(id) ? id : '';
}

export function createDiscordProvider({
  enabled, clientId, clientSecret, botToken, apiBase = 'https://discord.com/api/v10',
  allowDevEvidence = false, fetchImpl = fetch,
}) {
  async function verifyActivity(requested, userId) {
    const id = instanceId(requested);
    if (!botToken || !id || !userId) return null;
    const response = await fetchImpl(
      `${apiBase}/applications/${encodeURIComponent(clientId)}/activity-instances/${encodeURIComponent(id)}`,
      { headers: { authorization: `Bot ${botToken}` } },
    );
    if (!response.ok) return null;
    const activity = await response.json();
    if (String(activity.application_id || '') !== clientId
        || activity.instance_id !== id
        || !Array.isArray(activity.users)
        || !activity.users.map(String).includes(String(userId))) return null;
    return { provider: 'discord', instanceId: id };
  }

  return {
    enabled,
    authorize({ state, callbackUrl }) {
      const url = new URL('https://discord.com/oauth2/authorize');
      url.search = new URLSearchParams({ response_type: 'code', client_id: clientId,
        redirect_uri: callbackUrl, state, scope: 'identify' });
      return url.href;
    },
    async verify(evidence, context = {}) {
      if (allowDevEvidence && evidence?.kind === 'dev') {
        const name = String(evidence.name || 'dev').slice(0, 80);
        const requested = instanceId(evidence.instanceId);
        return {
          subject: `dev-${name}`, legacyUid: `discord:dev-${name}`, name, avatar: null,
          platformContext: requested ? { provider: 'discord', instanceId: requested } : null,
        };
      }
      if (evidence?.kind !== 'code' || !clientId || !clientSecret) return null;
      const tokenRequest = new URLSearchParams({
        client_id: clientId, client_secret: clientSecret,
        grant_type: 'authorization_code', code: String(evidence.code || ''),
      });
      if (context.callbackUrl) tokenRequest.set('redirect_uri', context.callbackUrl);
      const tokenResponse = await fetchImpl(`${apiBase}/oauth2/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: tokenRequest,
      });
      const token = await tokenResponse.json();
      if (!tokenResponse.ok || !token.access_token) return null;
      const userResponse = await fetchImpl(`${apiBase}/users/@me`, {
        headers: { authorization: `Bearer ${token.access_token}` },
      });
      const user = await userResponse.json();
      if (!userResponse.ok || !user.id) return null;
      let platformContext = null;
      if (evidence.instanceId != null) {
        platformContext = await verifyActivity(evidence.instanceId, user.id);
        if (!platformContext) return null;
      }
      return {
        subject: String(user.id), legacyUid: `dc:${user.id}`,
        name: String(user.global_name || user.username || 'Discord').slice(0, 80),
        avatar: user.avatar
          ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png` : null,
        platformContext,
        providerResult: { access_token: token.access_token },
      };
    },
  };
}

export { instanceId as discordInstanceId };
