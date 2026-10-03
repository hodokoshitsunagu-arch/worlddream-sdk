export function createAuthClient({ baseUrl = '', fetchImpl = globalThis.fetch, navigate = url => { globalThis.location.href = url; } } = {}) {
  async function request(path, evidence) {
    const response = await fetchImpl(`${baseUrl}/auth/${path}`, {
      credentials: 'same-origin', ...(evidence === undefined ? {} : {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(evidence),
      }),
    });
    const body = await response.json();
    if (!response.ok) throw Object.assign(new Error(body.error || 'AUTH_FAILED'), { code: body.error });
    return body;
  }
  return {
    providers: () => request('providers'), session: () => request('me'), logout: () => request('logout', {}),
    login: (provider, evidence) => request(`${encodeURIComponent(provider)}/login`, evidence),
    link: (provider, evidence) => request(`${encodeURIComponent(provider)}/link`, evidence),
    authorize(provider, { returnTo = '/', link = false } = {}) {
      navigate(`${baseUrl}/auth/${encodeURIComponent(provider)}/start?${new URLSearchParams({ returnTo, ...(link ? { link: '1' } : {}) })}`);
    },
  };
}

export { createBrowserPlatform, detectBrowserPlatform, mountTelegramLoginWidget } from './browser-platform.js';

export function mountLoginPicker({ container, client, onEvidence, onLogin = () => {}, onError = () => {}, labels = {}, link = false }) {
  const root = container.ownerDocument.createElement('div');
  root.className = 'wd-sdk-login'; container.append(root);
  let destroyed = false;
  const ready = client.providers().then(({ providers }) => {
    if (destroyed) return;
    for (const { id, mode } of providers) {
      const button = container.ownerDocument.createElement('button');
      button.type = 'button'; button.textContent = labels[id] || id;
      button.onclick = async () => {
        button.disabled = true;
        try {
          if (mode === 'redirect') client.authorize(id, { link });
          else if (onEvidence) {
            const evidence = await onEvidence(id);
            if (destroyed) return;
            if (evidence) { const result = await client[link ? 'link' : 'login'](id, evidence); if (!destroyed) onLogin(result); }
          }
          else throw new Error('host platform evidence bridge required');
        } catch (error) { if (!destroyed) onError(error); }
        finally { if (!destroyed) button.disabled = false; }
      };
      root.append(button);
    }
  }).catch(error => { if (!destroyed) onError(error); });
  return { ready, destroy() { destroyed = true; for (const button of root.children) button.onclick = null; root.remove(); } };
}
