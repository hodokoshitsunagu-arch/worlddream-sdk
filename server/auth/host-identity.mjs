// Server-only: verification and the persistent session mapping belong to the host.
// No account id, session id, or grants may come directly from request JSON.
export function createHostIdentityAdapter({ verifyRequest, resolveSession, now = Date.now }) {
  if (typeof verifyRequest !== 'function' || typeof resolveSession !== 'function') {
    throw new TypeError('server verifier and session resolver required');
  }
  return async function readSession(req) {
    const verified = await verifyRequest(req);
    if (!verified) return null;
    const session = await resolveSession(verified);
    if (!session?.accountId || !session.sessionId || !Number.isFinite(session.expiresAt)
        || session.expiresAt <= now()) return null;
    return session;
  };
}
