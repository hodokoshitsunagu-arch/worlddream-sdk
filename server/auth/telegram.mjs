import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

function sameHex(left, right) {
  if (typeof right !== 'string') return false;
  const expected = Buffer.from(left, 'hex');
  const received = Buffer.from(right, 'hex');
  return expected.length === received.length && timingSafeEqual(expected, received);
}

function profile(user, legacyPrefix = 'tg') {
  if (!user?.id) return null;
  return {
    subject: String(user.id),
    legacyUid: `${legacyPrefix}:${user.id}`,
    name: [user.first_name, user.last_name].filter(Boolean).join(' ').slice(0, 80)
      || user.username || `${legacyPrefix}${user.id}`,
    avatar: user.photo_url || null,
  };
}

export function createTelegramProvider({
  enabled, botToken, consumeEvidence, allowDevEvidence = false,
}) {
  return {
    enabled,
    async verify(evidence) {
      if (allowDevEvidence && evidence?.kind === 'dev') {
        const name = String(evidence.name || 'dev').slice(0, 80);
        return {
          subject: `dev-${name}`, legacyUid: `telegram:dev-${name}`, name, avatar: null,
        };
      }
      if (!botToken || !evidence || typeof evidence !== 'object') return null;
      if (typeof evidence.initData === 'string' && evidence.initData) {
        const params = new URLSearchParams(evidence.initData);
        const hash = params.get('hash');
        if (!hash) return null;
        params.delete('hash');
        const dataCheck = [...params.entries()].sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([key, value]) => `${key}=${value}`).join('\n');
        const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
        const check = createHmac('sha256', secret).update(dataCheck).digest('hex');
        if (!sameHex(check, hash)
            || Math.abs(Date.now() / 1000 - (+params.get('auth_date') || 0)) > 86400
            || !consumeEvidence(`mini:${hash}`)) return null;
        let user;
        try { user = JSON.parse(params.get('user') || ''); } catch { return null; }
        return profile(user);
      }
      const { hash, ...rest } = evidence;
      if (!hash) return null;
      const dataCheck = Object.keys(rest).sort().map((key) => `${key}=${rest[key]}`).join('\n');
      const secret = createHash('sha256').update(botToken).digest();
      const check = createHmac('sha256', secret).update(dataCheck).digest('hex');
      if (!sameHex(check, hash)
          || Math.abs(Date.now() / 1000 - (+rest.auth_date || 0)) > 86400
          || !consumeEvidence(`widget:${hash}`)) return null;
      return profile(rest);
    },
  };
}
