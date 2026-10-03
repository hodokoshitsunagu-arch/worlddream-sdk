export function detectBrowserPlatform({ location = globalThis.location, userAgent = globalThis.navigator?.userAgent || '' } = {}) {
  const query = new URLSearchParams(location?.search || '');
  const hash = new URLSearchParams((location?.hash || '').replace(/^#/, ''));
  if (query.get('frame_id') && query.get('platform')) return 'discord';
  if (hash.get('tgWebAppData') || query.get('tgWebAppStartParam')) return 'telegram';
  if (query.has('liff.state') || /Line\//i.test(userAgent)) return 'line';
  if (/MicroMessenger/i.test(userAgent)) return 'wechat';
  return 'web';
}

export function mountTelegramLoginWidget({ container, botUsername, onEvidence, onError = () => {},
  global = container.ownerDocument.defaultView, loadScript = (script, root) => root.append(script) }) {
  if (!/^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(botUsername || '')) throw new TypeError('Telegram botUsername required');
  const doc = container.ownerDocument;
  const root = doc.createElement('div'); root.className = 'wd-sdk-telegram-widget'; container.append(root);
  let name;
  do { name = `wdTelegram_${global.crypto.randomUUID().replaceAll('-', '')}`; } while (name in global);
  let destroyed = false;
  global[name] = evidence => { if (!destroyed) onEvidence(evidence); };
  const script = doc.createElement('script');
  script.async = true; script.src = 'https://telegram.org/js/telegram-widget.js?22';
  script.setAttribute('data-telegram-login', botUsername);
  script.setAttribute('data-size', 'large');
  script.setAttribute('data-onauth', `${name}(user)`);
  script.onerror = () => { if (!destroyed) onError(new Error('Telegram widget failed to load')); };
  // Root owns script and widget-generated iframe; a loader may intercept for tests/CSP.
  try { loadScript(script, root); } catch (error) { script.onerror(); }
  return { destroy() { destroyed = true; delete global[name]; script.onerror = null; script.remove(); root.remove(); } };
}

export function createBrowserPlatform({ platform, global = globalThis, location = global.location,
  loadTelegram, loadLine, loadDiscord, liffId, discordClientId, navigate = url => { location.href = url; } } = {}) {
  const id = platform || detectBrowserPlatform({ location, userAgent: global.navigator?.userAgent });
  if (!['web', 'telegram', 'line', 'discord', 'wechat'].includes(id)) throw new TypeError('unknown browser platform');
  let sdk; let pending; let destroyed = false;
  const active = () => { if (destroyed) throw new Error('platform bridge destroyed'); };
  const bridge = {
    id, voiceMode: id === 'discord' ? 'platform' : id === 'web' ? 'webrtc' : 'text',
    url: path => id === 'discord' ? `/.proxy${path}` : path,
    ready() {
      active();
      return pending ||= (async () => {
        if (id === 'telegram') {
          sdk = loadTelegram ? await loadTelegram() : global.Telegram?.WebApp;
          active(); sdk?.ready?.(); sdk?.expand?.();
        } else if (id === 'line') {
          sdk = loadLine ? await loadLine() : global.liff;
          active(); if (!sdk || !liffId) throw new Error('LINE loader and liffId required');
          await sdk.init({ liffId });
        } else if (id === 'discord') {
          if (!loadDiscord || !discordClientId) throw new Error('Discord loader and client ID required');
          const loaded = await loadDiscord(); active();
          sdk = loaded.DiscordSDK ? new loaded.DiscordSDK(discordClientId) : loaded;
          await sdk.ready();
        }
        active(); return bridge;
      })();
    },
    async evidence() {
      await bridge.ready(); active();
      if (id === 'telegram') {
        const initData = new URLSearchParams((location.hash || '').replace(/^#/, '')).get('tgWebAppData') || sdk?.initData;
        if (!initData) throw new Error('Telegram Mini App evidence unavailable');
        return { initData };
      }
      if (id === 'line') {
        if (!sdk.isLoggedIn()) { sdk.login({ redirectUri: location.href }); return null; }
        const idToken = sdk.getIDToken(); if (!idToken) throw new Error('LINE ID token unavailable');
        return { kind: 'id-token', idToken };
      }
      if (id === 'discord') {
        const { code } = await sdk.commands.authorize({ client_id: discordClientId, response_type: 'code', prompt: 'none', scope: ['identify'] });
        active(); if (!code || !sdk.instanceId) throw new Error('Discord Activity evidence unavailable');
        return { kind: 'code', code, instanceId: sdk.instanceId };
      }
      return null;
    },
    async login(client, { link = false, returnTo = '/' } = {}) {
      if (id === 'wechat') { active(); client.authorize('wechat', { link, returnTo }); return null; }
      if (id === 'web') return null;
      const evidence = await bridge.evidence(); active();
      return evidence ? await client[link ? 'link' : 'login'](id, evidence) : null;
    },
    async openExternal(url) {
      const target = new URL(url, location.href);
      if (!['https:', 'http:'].includes(target.protocol)) throw new TypeError('HTTP browser URL required');
      await bridge.ready(); active();
      if (id === 'telegram' && sdk?.openLink) sdk.openLink(target.href);
      else if (id === 'line' && sdk?.openWindow) sdk.openWindow({ url: target.href, external: true });
      else if (id === 'discord' && sdk?.commands?.openExternalLink) await sdk.commands.openExternalLink({ url: target.href });
      else navigate(target.href);
    },
    destroy() { destroyed = true; sdk = null; },
  };
  return bridge;
}
