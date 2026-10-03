import { createWebProviders } from './web-providers.mjs';
import { createTelegramProvider } from './telegram.mjs';
import { createLineProvider } from './line.mjs';
import { createDiscordProvider } from './discord.mjs';
import { createWechatProvider } from './wechat.mjs';

export function createConfiguredProviders({ env = process.env, fetchImpl = fetch, now = Date.now } = {}) {
  const allowed = new Set(String(env.SDK_ENABLED_AUTH || '').split(',').map(s => s.trim().toLowerCase()));
  const enabled = (id, ...credentials) => () => allowed.has(id) && credentials.every(Boolean);
  const seen = new Map();
  const providers = createWebProviders({ env, fetchImpl, now });
  providers.set('telegram', createTelegramProvider({
    enabled: enabled('telegram', env.TELEGRAM_BOT_TOKEN), botToken: env.TELEGRAM_BOT_TOKEN,
    consumeEvidence(key) {
      const time = now();
      for (const [value, expires] of seen) if (expires <= time) seen.delete(value);
      if (seen.has(key) || seen.size >= 100000) return false;
      // Source accepts timestamps up to 24h ahead; keep evidence for 48h.
      seen.set(key, time + 48 * 60 * 60 * 1000); return true;
    },
  }));
  providers.set('line', createLineProvider({ enabled: enabled('line', env.LINE_CHANNEL_ID, env.LINE_CHANNEL_SECRET),
    channelId: env.LINE_CHANNEL_ID, channelSecret: env.LINE_CHANNEL_SECRET, fetchImpl }));
  providers.set('discord', createDiscordProvider({ enabled: enabled('discord', env.DISCORD_CLIENT_ID, env.DISCORD_CLIENT_SECRET),
    clientId: env.DISCORD_CLIENT_ID, clientSecret: env.DISCORD_CLIENT_SECRET, botToken: env.DISCORD_BOT_TOKEN, fetchImpl }));
  providers.set('wechat', createWechatProvider({ enabled: enabled('wechat', env.WECHAT_APP_ID, env.WECHAT_APP_SECRET),
    appId: env.WECHAT_APP_ID, appSecret: env.WECHAT_APP_SECRET, fetchImpl }));
  return providers;
}
