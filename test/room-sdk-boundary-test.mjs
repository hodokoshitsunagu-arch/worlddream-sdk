import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { migrateAccounts, openAccountStore, createAuthFlow, createAuthHttp, createControlConnections } from '../server/auth/index.mjs';
import { migrateRoomStore, createRoomServer } from '../server/room/index.js';
import { startTemporaryPostgres } from './room-postgres-helper.mjs';

const postgres = await startTemporaryPostgres('sdk-room-boundary');
const pool = new Pool({ connectionString: postgres.connectionString });
let room;
try {
  await migrateAccounts(pool); await migrateRoomStore(pool);
  const store = await openAccountStore({ pool });
  const controls = createControlConnections();
  const providers = new Map([['test', { enabled: () => true, verify: async () => ({ subject: 'local', name: 'Local' }) }]]);
  const flow = createAuthFlow({ store, providers });
  const login = await flow.login({ provider: 'test', evidence: {} });
  const auth = createAuthHttp({ flow, providers, origin: 'https://app-a.test', cookieName: 'app_a',
    onSessionRevoked: session => controls.revokeSession(session.sessionId) });
  const revoked = [];
  room = await createRoomServer({ pool, accountStore: store, readSession: auth.readSession,
    origin: 'https://app-a.test', controlConnections: controls,
    mediaService: { available: true, provider: 'livekit',
      issue: async () => ({ provider: 'livekit', participantToken: 'fixture', serverUrl: 'wss://fixture.invalid', expiresAt: Date.now() + 60_000 }),
      revoke: async ({ member }) => { revoked.push(member.id); return { revoked: true }; } } });
  const socket = { destroyed: 0, destroy() { this.destroyed++; } };
  assert.equal(room.handleUpgrade({ url: '/unowned', headers: {} }, socket), false);
  assert.equal(socket.destroyed, 0);
  for (const headers of [{ host: 'app-a.test', origin: 'https://app-b.test' },
    { host: 'app-b.test', origin: 'https://app-b.test' }, { host: 'app-a.test' }]) {
    assert.equal(room.handleUpgrade({ url: '/room-ws', headers }, socket), true);
  }
  assert.equal(socket.destroyed, 3);
  assert.equal(await auth.readSession({ headers: { cookie: `app_b=${login.token}` } }), null);
  const connection = { id: 'sdk-boundary', events: [], closed: false,
    send(event) { this.events.push(event); }, close() { this.closed = true; } };
  await assert.rejects(room.directory.create({ connection, session: login.session, name: 'Public', visibility: 'public' }), { code: 'VISIBILITY_INVALID' });
  const created = await room.directory.create({ connection, session: login.session, name: 'Private' });
  assert.equal(created.snapshot.room.visibility, 'private');
  await room.directory.authorizeMedia(connection.id);
  const issued = await pool.query('SELECT * FROM worlddream_room_media_revocations');
  assert.equal(issued.rowCount, 1, 'issued authority is durable before token response');
  let status;
  await auth.handle({ url: '/auth/logout', method: 'POST', headers: { host: 'app-a.test', origin: 'https://app-a.test', cookie: `app_a=${login.token}` } },
    { writeHead(code) { status = code; }, end() {} });
  assert.equal(status, 200);
  assert.equal(await store.readSession(login.token), null);
  assert.equal(revoked.length, 1, 'HTTP logout invokes Room media revocation');
  assert.equal(connection.closed, true);
  await assert.rejects(room.directory.authorizeMedia(connection.id), { code: 'NOT_JOINED' });
  console.log('PASS SDK private-room, same-origin mount, cookie isolation, durable issuance and HTTP logout media cutoff');
} finally {
  await room?.close(); await pool.end(); await postgres.stop();
}
