export function createWechatProvider({
  enabled, appId, appSecret, apiBase = 'https://api.weixin.qq.com', allowDevEvidence = false, fetchImpl = fetch,
}) {
  return {
    enabled,
    authorize({ state, callbackUrl }) {
      const url = new URL('https://open.weixin.qq.com/connect/oauth2/authorize');
      url.search = new URLSearchParams({ appid: appId, redirect_uri: callbackUrl,
        response_type: 'code', scope: 'snsapi_userinfo', state });
      url.hash = 'wechat_redirect';
      return url.href;
    },
    async verify(evidence) {
      if (allowDevEvidence && evidence?.kind === 'dev') {
        const name = String(evidence.name || 'dev').slice(0, 80);
        return { subject: `dev-${name}`, legacyUid: `wechat:dev-${name}`, name, avatar: null };
      }
      if (evidence?.kind !== 'code' || !appId || !appSecret) return null;
      const tokenUrl = new URL('/sns/oauth2/access_token', apiBase);
      tokenUrl.search = new URLSearchParams({
        appid: appId, secret: appSecret, code: String(evidence.code || ''),
        grant_type: 'authorization_code',
      });
      const auth = await (await fetchImpl(tokenUrl)).json();
      if (!auth.access_token || !auth.openid) return null;
      const userUrl = new URL('/sns/userinfo', apiBase);
      userUrl.search = new URLSearchParams({
        access_token: auth.access_token, openid: auth.openid, lang: 'zh_CN',
      });
      const info = await (await fetchImpl(userUrl)).json();
      if (!info.openid || info.openid !== auth.openid || info.errcode) return null;
      return {
        subject: String(info.openid), legacyUid: `wx:${info.openid}`,
        name: String(info.nickname || '微信玩家').slice(0, 80),
        avatar: info.headimgurl || null,
      };
    },
  };
}
