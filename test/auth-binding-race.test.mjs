import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Pool } from 'pg';
import { startTemporaryPostgres } from './auth-postgres-helper.mjs';
import { createAuthFlow, createAuthHttp, openAccountStore, migrateAccounts } from '../server/auth/index.mjs';
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const pg = await startTemporaryPostgres('sdk-bind-race');
const pool = new Pool({ connectionString: pg.connectionString });
let server;
try {
  await migrateAccounts(pool);
  const store = await openAccountStore({ pool });
  let entered, release;
  const providers = new Map([['fixture', { enabled: () => true, async verify(evidence) {
    if (evidence.wait) { entered.resolve(); await release.promise; }
    return { subject: evidence.subject, name: evidence.subject };
  } }]]);
  const flow = createAuthFlow({ store, providers });
  let router;
  server = createServer((req, res) => router.handle(req, res).catch(() => { res.writeHead(500); res.end(); }));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  router = createAuthHttp({ flow, providers, origin, cookieName: 'binding_app', allowLocalHttp: true });
  const post = (path, body, cookie) => fetch(origin + path, { method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  for (const scenario of ['logout', 'expiry']) {
    const account = await store.resolveVerifiedIdentity({ provider: 'fixture', subject: `${scenario}-owner`, name: 'Owner' });
    const issued = await store.createSession(account.accountId);
    const cookie = `binding_app=${issued.token}`;
    entered = deferred(); release = deferred();
    const pending = post('/auth/fixture/link', { subject: `${scenario}-late`, wait: true }, cookie);
    await entered.promise;
    if (scenario === 'logout') assert.equal((await post('/auth/logout', {}, cookie)).status, 200);
    else await pool.query('UPDATE worlddream_app_sessions SET created_at = clock_timestamp() - interval \'2 minutes\', expires_at = clock_timestamp() - interval \'1 minute\' WHERE id = $1', [issued.id]);
    release.resolve();
    const result = await pending;
    assert.equal(result.status, 400); assert.equal((await result.json()).error, 'SESSION_INVALID');
    assert.equal((await pool.query('SELECT 1 FROM worlddream_platform_identities WHERE subject = $1', [`${scenario}-late`])).rowCount, 0);
  }
  // Expiry after BEGIN while waiting for the account row must use clock_timestamp,
  // not transaction-frozen now(), and roll back any staged identity write.
  const account = await store.resolveVerifiedIdentity({ provider: 'fixture', subject: 'row-wait-owner', name: 'Owner' });
  const issued = await store.createSession(account.accountId, { ttlMs: 500 });
  const blocker = await pool.connect();
  try {
    await blocker.query('BEGIN'); await blocker.query('SELECT id FROM worlddream_accounts WHERE id = $1 FOR UPDATE', [account.accountId]);
    const pending = store.linkVerifiedIdentityForSession(issued.token, { provider: 'fixture', subject: 'expired-row-wait', name: 'Late' });
    const rejection = assert.rejects(pending, { code: 'SESSION_INVALID' });
    await new Promise(resolve => setTimeout(resolve, 650));
    await blocker.query('COMMIT'); await rejection;
    assert.equal((await pool.query('SELECT 1 FROM worlddream_platform_identities WHERE subject = $1', ['expired-row-wait'])).rowCount, 0);
  } finally { await blocker.query('ROLLBACK'); blocker.release(); }
  const active = await store.createSession(account.accountId);
  const success = await post('/auth/fixture/link', { subject: 'successful-binding' }, `binding_app=${active.token}`);
  assert.equal(success.status, 200);
  assert.equal((await pool.query('SELECT account_id FROM worlddream_platform_identities WHERE subject = $1', ['successful-binding'])).rows[0].account_id, account.accountId);
  // The reverse ordering is also legal: binding already holding the session/account
  // lock commits first, then logout takes that same lock and revokes the session.
  const writeEntered = deferred(), writeRelease = deferred();
  const controlledPool = { query: (...args) => pool.query(...args), async connect() {
    const client = await pool.connect();
    return { release: () => client.release(), async query(sql, values) {
      if (sql.includes('INSERT INTO worlddream_platform_identities') && values?.includes('linearized-binding')) {
        writeEntered.resolve(); await writeRelease.promise;
      }
      return client.query(sql, values);
    } };
  } };
  const controlled = await openAccountStore({ pool: controlledPool });
  const binding = controlled.linkVerifiedIdentityForSession(active.token, { provider: 'fixture', subject: 'linearized-binding', name: 'Linearized' });
  await writeEntered.promise;
  const logout = store.revokeSession(active.token);
  let waiting = false;
  for (let n = 0; n < 100; n++) {
    const locks = await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'advisory'");
    if (locks.rowCount) { waiting = true; break; }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  writeRelease.resolve();
  assert(waiting, 'logout must wait for the binding account lock');
  assert.equal((await binding).accountId, account.accountId);
  assert.equal(await logout, true);
  assert.equal(await store.readSession(active.token), null);
  let legacyCalled = false;
  const unsupported = createAuthFlow({ providers, store: { readSession: store.readSession, linkVerifiedIdentity: () => { legacyCalled = true; } } });
  await assert.rejects(unsupported.link({ token: active.token, provider: 'fixture', evidence: { subject: 'never' } }), { code: 'SESSION_BINDING_UNAVAILABLE' });
  assert.equal(legacyCalled, false);
  console.log('PASS binding atomicity: HTTP provider-wait logout/expiry deny without identity; in-transaction expiry rollback; active binding; missing atomic store fails closed');
} finally {
  if (server) await new Promise(r => server.close(r));
  await pool.end(); pg.stop();
}
