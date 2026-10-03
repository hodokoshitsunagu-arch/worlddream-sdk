function authError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function providerMap(providers) {
  return providers instanceof Map ? providers : new Map(Object.entries(providers || {}));
}

export function createAuthFlow({ store, providers, onLogin = () => {} }) {
  if (!store) throw new Error('AuthFlow requires an account store');
  const adapters = providerMap(providers);

  async function verify(providerId, evidence, context) {
    const provider = String(providerId || '').trim().toLowerCase();
    const adapter = adapters.get(provider);
    if (!adapter || !adapter.enabled()) {
      throw authError('PROVIDER_UNAVAILABLE', 'login provider unavailable');
    }
    const result = await adapter.verify(evidence, context);
    if (!result?.subject || !result?.name) {
      throw authError('EVIDENCE_REJECTED', 'provider evidence rejected');
    }
    return {
      provider,
      subject: String(result.subject),
      legacyUid: result.legacyUid == null ? undefined : String(result.legacyUid),
      name: String(result.name),
      avatar: result.avatar == null ? null : String(result.avatar),
      platformContext: result.platformContext || context?.platformContext || null,
      providerResult: result.providerResult,
    };
  }

  return {
    async login({ provider, evidence, context = {} }) {
      const verified = await verify(provider, evidence, context);
      const account = await store.resolveVerifiedIdentity(verified);
      const issued = await store.createSession(account.accountId, {
        identityId: account.identityId,
        identity: account,
        platformContext: verified.platformContext,
      });
      const session = await store.readSession(issued.token);
      await onLogin({ account, session, context });
      return {
        account,
        session,
        token: issued.token,
        providerResult: verified.providerResult,
      };
    },

    async link({ token, provider, evidence, context = {} }) {
      if (typeof store.linkVerifiedIdentityForSession !== 'function') {
        throw authError('SESSION_BINDING_UNAVAILABLE', 'session-atomic identity binding required');
      }
      const session = await store.readSession(token);
      if (!session) throw authError('SESSION_INVALID', 'active application session required');
      const verified = await verify(provider, evidence, context);
      const account = await store.linkVerifiedIdentityForSession(token, verified);
      return { account, session, providerResult: verified.providerResult };
    },

    session(token) {
      return store.readSession(token);
    },

    logout(token) {
      return store.revokeSession(token);
    },

    providerEnabled(provider) {
      const adapter = adapters.get(String(provider || '').toLowerCase());
      return !!adapter?.enabled();
    },
  };
}
