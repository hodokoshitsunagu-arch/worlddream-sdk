// MF02 Room/Lobby public-interface integration / node dev/room-store-test.mjs

import assert from 'node:assert/strict';
import { projectLobby } from './room-lobby-fixture.mjs';
import { Pool } from 'pg';
import { openAccountStore, migrateAccounts } from '../server/auth/account-store.mjs';
import { createControlConnections } from '../server/auth/control-connections.mjs';
import { openRoomStore } from '../server/room/room-store.mjs';
import { openRoomDirectory } from '../server/room/room.mjs';
import { startTemporaryPostgres } from './room-postgres-helper.mjs';

const postgres = await startTemporaryPostgres('worlddream-room-store');
const pool = new Pool({ connectionString: postgres.connectionString, max: 40 });
await migrateAccounts(pool);
const accountStore = await openAccountStore({ pool });
const roomStore = await openRoomStore({ pool, migrate: true });
const controlConnections = createControlConnections();
const migrationVersions = await pool.query(
  'SELECT version FROM worlddream_schema_migrations ORDER BY version',
);
assert.deepEqual(migrationVersions.rows.map(({ version }) => version), [1, 2, 4]);
const persistedRevocation = {
  roomId: crypto.randomUUID(),
  memberId: crypto.randomUUID(),
  accountId: null,
  mediaEpoch: crypto.randomUUID(),
  expiresAt: Date.now() + 60_000,
  now: Date.now(),
};
await roomStore.saveMediaAuthority(persistedRevocation);
assert.deepEqual(await roomStore.loadMediaRevocations(), [{
  roomId: persistedRevocation.roomId,
  roomCode: null,
  memberId: persistedRevocation.memberId,
  accountId: null,
  mediaEpoch: persistedRevocation.mediaEpoch,
  expiresAt: persistedRevocation.expiresAt,
  revocationStartedAt: null,
}]);
await roomStore.saveMediaRevocation({
  ...persistedRevocation,
  accountId: crypto.randomUUID(),
  expiresAt: persistedRevocation.expiresAt + 10_000,
});
const markedRevocation = (await roomStore.loadMediaRevocations())[0];
assert.equal(markedRevocation.revocationStartedAt, persistedRevocation.now);
assert.equal(markedRevocation.accountId, persistedRevocation.accountId,
  'revocation bookkeeping cannot rewrite the issued account identity');
assert.equal(markedRevocation.expiresAt, persistedRevocation.expiresAt,
  'revocation bookkeeping cannot rewrite the issued expiry');
assert.equal(await roomStore.deleteMediaRevocation(persistedRevocation), true);
assert.deepEqual(await roomStore.loadMediaRevocations(), []);
await roomStore.saveMediaRevocation(persistedRevocation);
assert.deepEqual(await roomStore.loadMediaRevocations(), [],
  'revocation bookkeeping cannot recreate an issued epoch after deletion');
let now = 1_800_000_000_000;
const timers = new Set();
const clock = {
  now: () => now,
  setTimeout(fn, delay) {
    const timer = { fn, at: now + delay, cleared: false, unref() {} };
    timers.add(timer);
    return timer;
  },
  clearTimeout(timer) { if (timer) timer.cleared = true; },
};
let directory = await openRoomDirectory({ allowPublicRooms: true, projectLobby,
  store: roomStore, accountStore, controlConnections, graceMs: 1_000, clock,
});

let connectionNumber = 0;
const allConnections = [];
function connection(label) {
  const value = {
    id: `test-${++connectionNumber}-${label}`,
    events: [],
    closed: false,
    send(event) { value.events.push(structuredClone(event)); },
    close() { value.closed = true; },
  };
  allConnections.push(value);
  return value;
}

async function account(name, subject = name.toLowerCase()) {
  const identity = await accountStore.resolveVerifiedIdentity({
    provider: 'test', subject, name, legacyUid: `test:${subject}`,
  });
  const created = await accountStore.createSession(identity.accountId, {
    identityId: identity.identityId,
  });
  const session = await accountStore.readSession(created.token);
  return { identity, created, session };
}

async function rejectsCode(promise, code) {
  await assert.rejects(promise, (error) => error.code === code, code);
}

try {
  const host = await account('Host');
  const successor = await account('Successor');
  const hostConnection = connection('host');
  const created = await directory.create({
    connection: hostConnection,
    session: host.session,
    name: 'MF02 chat first',
    visibility: 'private',
  });
  const code = created.snapshot.room.code;
  assert.equal(created.snapshot.room.currentGame, null);
  assert.deepEqual(created.snapshot.limits, { members: 32, microphoneRoles: 8 });
  assert.equal(created.snapshot.you.control.canHost, true);
  const createdHost = created.snapshot.room.members.find(
    (member) => member.id === created.snapshot.you.memberId,
  );
  assert.deepEqual({ host: createdHost.host, micRole: createdHost.micRole,
    mediaState: createdHost.mediaState }, {
    host: true, micRole: true, mediaState: 'not-connected',
  }, 'Room creation persists one server-authoritative mic role without starting media');
  await directory.setMicRole(hostConnection.id, createdHost.id, false);
  assert.equal(directory.snapshot(hostConnection.id).room.members.find(
    (member) => member.id === createdHost.id,
  ).micRole, false, 'host status does not permanently bind the creator microphone role');
  await directory.setMicRole(hostConnection.id, createdHost.id, true);

  const guestConnection = connection('guest');
  const guest = await directory.join({
    connection: guestConnection, code, name: 'Guest One',
  });
  assert.ok(guest.resumeToken.startsWith('wr1.'));
  const chatPhrase = `chat-is-live-only-${crypto.randomUUID()}`;
  await directory.sendChat(guestConnection.id, chatPhrase);
  assert.equal(hostConnection.events.at(-1).message.text, chatPhrase);

  const guestReconnect = connection('guest-reconnect');
  const repeated = await directory.join({
    connection: guestReconnect,
    code,
    name: 'Guest One',
    resumeToken: guest.resumeToken,
  });
  assert.equal(repeated.duplicate, true);
  assert.equal(repeated.snapshot.room.members.length, 2);
  assert.equal(guestConnection.closed, true);

  const successorConnection = connection('successor');
  await directory.join({ connection: successorConnection, code, session: successor.session });
  await directory.setVisibility(hostConnection.id, 'public');
  const lobbyRoom = directory.lobby(host.session).rooms[0];
  assert.equal(lobbyRoom.code, code);
  assert.equal(lobbyRoom.micRoleCount, 1);
  assert.deepEqual(Object.keys(lobbyRoom).sort(), [
    'code', 'game', 'hostPresent', 'micRoleCount', 'name', 'onlineCount',
  ]);
  assert.equal(JSON.stringify(lobbyRoom).includes('Guest One'), false);
  assert.throws(() => directory.lobby(null), (error) => error.code === 'AUTH_REQUIRED');
  await rejectsCode(
    directory.setVisibility(guestReconnect.id, 'private'),
    'HOST_REQUIRED',
  );
  await rejectsCode(
    directory.join({ connection: connection('public-guest'), code, name: 'Denied Guest' }),
    'AUTH_REQUIRED',
  );

  await directory.leave(hostConnection.id);
  const succession = directory.snapshot(successorConnection.id);
  assert.equal(succession.you.control.canHost, true);
  assert.equal(succession.room.visibility, 'public');
  assert.equal(succession.room.hostState, 'online');

  const isolatedHost = await account('Isolated Host');
  const isolatedHostConnection = connection('isolated-host');
  const isolatedRoom = await directory.create({
    connection: isolatedHostConnection,
    session: isolatedHost.session,
    name: 'No authenticated successor',
    visibility: 'private',
  });
  const isolatedGuestConnection = connection('isolated-guest');
  await directory.join({
    connection: isolatedGuestConnection,
    code: isolatedRoom.snapshot.room.code,
    name: 'Guest only',
  });
  await directory.setVisibility(isolatedHostConnection.id, 'public');
  await directory.leave(isolatedHostConnection.id);
  const governedGuest = directory.snapshot(isolatedGuestConnection.id);
  assert.equal(governedGuest.room.hostState, 'unavailable');
  assert.equal(governedGuest.room.visibility, 'private');
  assert.equal(governedGuest.you.control.canHost, false);

  const atomicHost = await account('Atomic Host');
  const atomicSuccessor = await account('Atomic Successor');
  const atomicFinalHost = await account('Atomic Final Host');
  const atomicHostConnection = connection('atomic-host');
  const atomicRoom = await directory.create({
    connection: atomicHostConnection,
    session: atomicHost.session,
    name: 'Atomic succession',
  });
  const atomicSuccessorConnection = connection('atomic-successor');
  const atomicFinalConnection = connection('atomic-final');
  await directory.join({
    connection: atomicSuccessorConnection,
    code: atomicRoom.snapshot.room.code,
    session: atomicSuccessor.session,
  });
  await directory.join({
    connection: atomicFinalConnection,
    code: atomicRoom.snapshot.room.code,
    session: atomicFinalHost.session,
  });
  await Promise.all([
    directory.leave(atomicHostConnection.id),
    directory.leave(atomicSuccessorConnection.id),
  ]);
  assert.equal(directory.snapshot(atomicFinalConnection.id).you.control.canHost, true);

  await directory.setVisibility(successorConnection.id, 'private');
  const currentCount = directory.snapshot(successorConnection.id).room.members.length;
  const admissions = await Promise.allSettled(Array.from({ length: 33 - currentCount }, (_, index) => {
    const client = connection(`capacity-${index}`);
    return directory.join({ connection: client, code, name: `Capacity ${index}` });
  }));
  assert.equal(admissions.filter((result) => result.status === 'fulfilled').length + currentCount, 32);
  assert.equal(admissions.filter((result) => result.status === 'rejected').length, 1);
  assert.equal(admissions.find((result) => result.status === 'rejected').reason.code, 'ROOM_FULL');
  assert.equal(admissions.find((result) => result.status === 'rejected').reason.details.limit, 32);
  assert.equal(directory.snapshot(successorConnection.id).room.members.length, 32);
  await rejectsCode(
    directory.join({ connection: connection('overflow'), code, name: 'Overflow' }),
    'ROOM_FULL',
  );

  const micTargets = directory.snapshot(successorConnection.id).room.members.slice(0, 9);
  for (const member of micTargets.slice(0, 8)) {
    await directory.setMicRole(successorConnection.id, member.id, true);
  }
  assert.equal(
    directory.snapshot(successorConnection.id).room.members.filter((member) => member.micRole).length,
    8,
  );
  await assert.rejects(
    directory.setMicRole(successorConnection.id, micTargets[8].id, true),
    (error) => error.code === 'MIC_STAGE_FULL' && error.details.limit === 8,
  );
  const role = directory.snapshot(successorConnection.id).room.members.find(
    (member) => member.id === micTargets[0].id,
  );
  assert.equal(role.mediaState, 'not-connected');

  const successorSecondSession = await accountStore.createSession(successor.identity.accountId, {
    identityId: successor.identity.identityId,
  });
  const successorSecond = await accountStore.readSession(successorSecondSession.token);
  await rejectsCode(
    directory.join({
      connection: connection('takeover-unconfirmed'), code, session: successorSecond,
    }),
    'TAKEOVER_REQUIRED',
  );
  const takeoverConnection = connection('takeover-confirmed');
  await directory.join({
    connection: takeoverConnection,
    code,
    session: successorSecond,
    takeover: true,
  });
  assert.equal(successorConnection.closed, true);
  assert.ok(successorConnection.events.some((event) => event.type === 'room.control.revoked'));
  await rejectsCode(directory.sendChat(successorConnection.id, 'stale control'), 'NOT_JOINED');
  await directory.sendChat(takeoverConnection.id, 'new control is active');

  const storedText = JSON.stringify((await pool.query(`
    SELECT r.display_name, m.display_name
    FROM worlddream_rooms r LEFT JOIN worlddream_room_members m ON m.room_id = r.id
    WHERE r.code = $1
  `, [code])).rows);
  assert.equal(storedText.includes(chatPhrase), false, 'chat must not be stored in room metadata');
  const chatColumn = await pool.query(`
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name LIKE 'worlddream_room%'
      AND column_name LIKE '%chat%'
  `);
  assert.equal(chatColumn.rowCount, 0, 'room persistence must not have a chat column');

  const online = directory.inspect(code).members;
  for (const member of online.values()) {
    if (member.connection) await directory.disconnect(member.connection.id);
  }
  let persisted = await roomStore.getRoomByCode(code);
  assert.equal(persisted.expiresAt, null, 'offline RoomMembers keep membership alive');

  await directory.close();
  const restartedStore = await openRoomStore({ pool, migrate: true });
  directory = await openRoomDirectory({ allowPublicRooms: true, projectLobby,
    store: restartedStore, accountStore, controlConnections, graceMs: 1_000, clock,
  });
  const restarted = directory.inspect(code);
  assert.equal([...restarted.members.values()].some((member) => member.online), false);
  assert.equal(restarted.members.size, 32);
  assert.equal([...restarted.members.values()].filter((member) => member.micRole).length, 8,
    'microphone roles survive store recovery');

  const expiryHost = await account('Expiry Host');
  const expiryHostConnection = connection('expiry-host');
  const expiryRoom = await directory.create({
    connection: expiryHostConnection,
    session: expiryHost.session,
    name: 'Return window',
  });
  const expiryCode = expiryRoom.snapshot.room.code;
  await directory.leave(expiryHostConnection.id);
  persisted = await restartedStore.getRoomByCode(expiryCode);
  assert.equal(persisted.members.length, 0);
  assert.equal(persisted.expiresAt, now + 1_000);

  const returnedConnection = connection('return-before-expiry');
  await directory.join({ connection: returnedConnection, code: expiryCode, session: expiryHost.session });
  persisted = await restartedStore.getRoomByCode(expiryCode);
  assert.equal(persisted.expiresAt, null, 'a valid return cancels expiry');
  await directory.leave(returnedConnection.id);

  const gameHost = await account('Game Host');
  const gameHostConnection = connection('game-host');
  const gameRoom = await directory.create({
    connection: gameHostConnection,
    session: gameHost.session,
    name: 'Running game protection',
  });
  const gameCode = gameRoom.snapshot.room.code;
  await directory.setGameSession(gameCode, 'test-game-session');
  await directory.leave(gameHostConnection.id);
  assert.equal((await restartedStore.getRoomByCode(gameCode)).expiresAt, null);

  now += 1_001;
  const expired = await directory.sweepExpired();
  assert.equal(expired.some((room) => room.code === expiryCode), true);
  assert.equal(expired.some((room) => room.code === gameCode), false);
  await rejectsCode(
    directory.join({ connection: connection('expired-return'), code: expiryCode, session: expiryHost.session }),
    'ROOM_EXPIRED',
  );

  console.log('PASS Room/RoomMember/Lobby persistence, capacity, control, chat, restart, and expiry');
} finally {
  await directory.close().catch(() => {});
  await accountStore.close().catch(() => {});
  await pool.end().catch(() => {});
  postgres.stop();
}
