// MF04 room/media authority integration with real PostgreSQL / node dev/room-media-test.mjs

import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { openAccountStore, migrateAccounts } from '../server/auth/account-store.mjs';
import { createControlConnections } from '../server/auth/control-connections.mjs';
import { openRoomDirectory } from '../server/room/room.mjs';
import { createRoomHandoffService } from '../server/room/room-handoff.mjs';
import { openRoomStore } from '../server/room/room-store.mjs';
import { startTemporaryPostgres } from './room-postgres-helper.mjs';

const postgres = await startTemporaryPostgres('worlddream-room-media');
const pool = new Pool({ connectionString: postgres.connectionString, max: 10 });
await migrateAccounts(pool);
const accountStore = await openAccountStore({ pool });
const roomStore = await openRoomStore({ pool, migrate: true });
const controlConnections = createControlConnections();
let now = Date.now();
let sessionNow = now;
const sessionTimers = [];
const issued = [];
const revoked = [];
let revokeGate = null;
let revokeFailure = false;
const mediaService = {
  available: true,
  provider: 'livekit',
  async issue({ room, member }) {
    const grant = {
      provider: 'livekit', serverUrl: 'wss://fixture.livekit.cloud',
      participantToken: `fixture-${issued.length + 1}`,
      canPublish: member.micRole === true, expiresAt: now + 60_000,
    };
    issued.push({ room: room.code, member: member.id, grant });
    return grant;
  },
  async revoke({ room, member }) {
    revoked.push({ room: room.code, member: member.id });
    if (revokeFailure) {
      throw Object.assign(new Error('controlled provider removal failure'), {
        code: 'MEDIA_REVOKE_FAILED',
      });
    }
    if (revokeGate) {
      revokeGate.reached();
      await revokeGate.promise;
      revokeGate = null;
    }
    return { revoked: true };
  },
};
const directory = await openRoomDirectory({ allowPublicRooms: true,
  store: roomStore,
  accountStore,
  controlConnections,
  mediaService,
  handoffService: createRoomHandoffService({ clock: { now: () => now } }),
  clock: { now: () => now, setTimeout: () => null, clearTimeout() {} },
  sessionClock: {
    now: () => sessionNow,
    setTimeout(fn, delay) {
      const timer = { fn, at: sessionNow + delay, cleared: false, fired: false };
      sessionTimers.push(timer);
      return timer;
    },
    clearTimeout(timer) { if (timer) timer.cleared = true; },
  },
});
let connectionId = 0;

function connection(label) {
  const value = {
    id: `${label}-${++connectionId}`,
    events: [],
    closed: false,
    send(event) { value.events.push(structuredClone(event)); },
    close() { value.closed = true; },
  };
  return value;
}

function deferred() {
  let reached;
  let release;
  return {
    reachedPromise: new Promise((resolve) => { reached = resolve; }),
    promise: new Promise((resolve) => { release = resolve; }),
    reached,
    release,
  };
}

async function account(name, ttlMs = null) {
  const identity = await accountStore.resolveVerifiedIdentity({
    provider: 'test', subject: name.toLowerCase(), name,
  });
  const created = await accountStore.createSession(identity.accountId, {
    identityId: identity.identityId,
    ...(ttlMs ? { ttlMs } : {}),
  });
  return accountStore.readSession(created.token);
}

try {
  const hostSession = await account('MediaHost');
  const listenerSession = await account('MediaListener');
  const host = connection('host');
  const listener = connection('listener');
  const created = await directory.create({
    connection: host, session: hostSession, name: 'Voice room', visibility: 'private',
  });
  const code = created.snapshot.room.code;
  const joined = await directory.join({ connection: listener, session: listenerSession, code });
  const listenerId = joined.snapshot.you.memberId;

  const listenerAuth = await directory.authorizeMedia(listener.id);
  assert.equal(listenerAuth.canPublish, false);
  assert.equal(listenerAuth.provider, 'livekit');
  await assert.rejects(directory.reportMediaState(listener.id, 'microphone-on'), {
    code: 'MIC_ROLE_REQUIRED',
  });
  await assert.rejects(directory.reportSpeaking(listener.id, true), {
    code: 'MIC_ROLE_REQUIRED',
  });
  await directory.reportMediaState(listener.id, 'connected');
  assert.equal(directory.snapshot(host.id).room.members.find(
    (member) => member.id === listenerId).mediaState, 'connected');

  const revokedBeforeGrant = revoked.length;
  await directory.setMicRole(host.id, listenerId, true);
  assert.equal(revoked.length, revokedBeforeGrant + 1,
    'role changes revoke every previously issued participant authority');
  const speakerAuth = await directory.authorizeMedia(listener.id);
  assert.equal(speakerAuth.canPublish, true);
  await directory.reportMediaState(listener.id, 'microphone-off');
  assert.equal(directory.snapshot(host.id).room.members.find(
    (member) => member.id === listenerId).mediaState, 'microphone-off');
  await directory.reportMediaState(listener.id, 'microphone-on');
  assert.equal(directory.snapshot(host.id).room.members.find(
    (member) => member.id === listenerId).mediaState, 'microphone-on');
  await directory.reportSpeaking(listener.id, true);
  assert.equal(directory.snapshot(host.id).room.members.find(
    (member) => member.id === listenerId).speaking, true);
  await directory.reportMediaState(listener.id, 'microphone-off');
  assert.equal(directory.snapshot(host.id).room.members.find(
    (member) => member.id === listenerId).speaking, undefined,
  'microphone-off clears transient speaking state');
  await directory.reportMediaState(listener.id, 'microphone-on');

  const speakingColumns = await pool.query(`
    SELECT column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND column_name ILIKE '%speaking%'
  `);
  assert.deepEqual(speakingColumns.rows, [], 'speaking state has no PostgreSQL column');

  const grant = await directory.issueHandoff(listener.id);
  const replacement = connection('browser');
  await assert.rejects(directory.joinHandoff({
    connection: replacement, token: grant.token, takeover: false,
  }), { code: 'HANDOFF_CONFIRM_REQUIRED' });
  const moved = await directory.joinHandoff({
    connection: replacement, token: grant.token,
    attemptId: 'handoff-attempt-room-0001', takeover: true,
  });
  assert.equal(moved.handoff, true);
  assert.match(moved.handoffResumeToken, /^wc1\./);
  assert.equal(moved.snapshot.you.memberId, listenerId);
  assert.equal(listener.closed, true, 'confirmed handoff closes the embedded endpoint');
  assert.ok(listener.events.some((event) => event.type === 'room.control.revoked'));
  assert.equal(directory.snapshot(replacement.id).room.members.find(
    (member) => member.id === listenerId).mediaState, 'not-connected');
  assert.equal(directory.snapshot(replacement.id).room.members.find(
    (member) => member.id === listenerId).speaking, undefined,
  'control handoff clears transient speaking state');
  await assert.rejects(directory.joinHandoff({
    connection: connection('replay'), token: grant.token,
    attemptId: 'handoff-attempt-room-0002', takeover: true,
  }), { code: 'HANDOFF_INVALID' });
  await assert.rejects(directory.authorizeMedia(listener.id), { code: 'NOT_JOINED' });

  await directory.authorizeMedia(replacement.id);
  revokeGate = deferred();
  const slowDisconnect = directory.disconnect(replacement.id);
  await revokeGate.reachedPromise;
  await assert.rejects(directory.resumeHandoff({
    connection: connection('continuation-during-cleanup'), token: moved.handoffResumeToken,
    attemptId: 'continuation-attempt-room-0001',
  }), { code: 'HANDOFF_IN_PROGRESS' });
  revokeGate.release();
  await slowDisconnect;
  const resumed = connection('browser-resumed');
  const resumedResult = await directory.resumeHandoff({
    connection: resumed, token: moved.handoffResumeToken,
    attemptId: 'continuation-attempt-room-0001',
  });
  assert.equal(resumedResult.snapshot.you.memberId, listenerId);
  assert.notEqual(resumedResult.handoffResumeToken, moved.handoffResumeToken);
  await directory.disconnect(resumed.id);
  const recoveredAfterLostReady = connection('browser-after-lost-ready');
  const recoveredResult = await directory.resumeHandoff({
    connection: recoveredAfterLostReady,
    token: moved.handoffResumeToken,
    attemptId: 'continuation-attempt-room-0001',
  });
  assert.equal(recoveredResult.handoffResumeToken, resumedResult.handoffResumeToken,
    'the same continuation attempt retrieves its completed rotation after ready loss');
  await assert.rejects(directory.resumeHandoff({
    connection: connection('continuation-replay'), token: moved.handoffResumeToken,
    attemptId: 'continuation-attempt-room-0002',
  }), { code: 'HANDOFF_INVALID' });

  await directory.authorizeMedia(recoveredAfterLostReady.id);
  await directory.reportMediaState(recoveredAfterLostReady.id, 'microphone-on');
  await directory.reportSpeaking(recoveredAfterLostReady.id, true);
  const revokeBeforeDemotion = revoked.length;
  await directory.setMicRole(host.id, listenerId, false);
  assert.equal(revoked.length, revokeBeforeDemotion + 1);
  assert.equal(directory.snapshot(host.id).room.members.find(
    (member) => member.id === listenerId).speaking, undefined,
  'microphone-role removal clears transient speaking state');
  assert.equal((await directory.authorizeMedia(recoveredAfterLostReady.id)).canPublish, false);

  const handoffForExpiry = await directory.issueHandoff(recoveredAfterLostReady.id);
  now += 2 * 60 * 1_000 + 1;
  await assert.rejects(directory.joinHandoff({
    connection: connection('expired'), token: handoffForExpiry.token,
    attemptId: 'handoff-attempt-room-0003', takeover: true,
  }), { code: 'HANDOFF_EXPIRED' });

  const revokeBeforeLeave = revoked.length;
  await directory.leave(recoveredAfterLostReady.id);
  assert.equal(revoked.length, revokeBeforeLeave + 1);

  const expiringSession = await account('ExpiringMedia', 5_000);
  const expiring = connection('expiring');
  await directory.join({ connection: expiring, session: expiringSession, code });
  const expiringId = directory.snapshot(expiring.id).you.memberId;
  await directory.setMicRole(host.id, expiringId, true);
  await directory.authorizeMedia(expiring.id);
  await directory.reportMediaState(expiring.id, 'microphone-on');
  await directory.reportSpeaking(expiring.id, true);
  assert.equal(directory.snapshot(host.id).room.members.find(
    (member) => member.id === expiringId).speaking, true);
  const revokeBeforeSessionExpiry = revoked.length;
  sessionNow = expiringSession.expiresAt;
  for (const timer of sessionTimers.filter(
    (entry) => !entry.cleared && !entry.fired && entry.at <= sessionNow,
  )) {
    timer.fired = true;
    timer.fn();
  }
  for (let attempt = 0; attempt < 50 && !expiring.closed; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(expiring.closed, true, 'application-session expiry closes the control endpoint');
  assert.ok(expiring.events.some((event) => event.type === 'room.authentication.required'));
  assert.equal(directory.snapshot(host.id).room.members.find(
    (member) => member.id === expiringId).speaking, undefined,
  'application-session expiry clears transient speaking state');
  assert.ok(revoked.length > revokeBeforeSessionExpiry,
    'application-session expiry revokes active media without waiting for a room command');

  const logoutSession = await account('LogoutPersistenceFault');
  const logout = connection('logout-persistence-fault');
  const logoutJoin = await directory.join({ connection: logout, session: logoutSession, code });
  await directory.authorizeMedia(logout.id);
  const originalSaveMediaRevocation = roomStore.saveMediaRevocation.bind(roomStore);
  let injectedLogoutWriteFault = false;
  roomStore.saveMediaRevocation = async (args) => {
    if (!injectedLogoutWriteFault && args.memberId === logoutJoin.snapshot.you.memberId) {
      injectedLogoutWriteFault = true;
      throw Object.assign(new Error('controlled logout persistence fault'), { code: '08006' });
    }
    return originalSaveMediaRevocation(args);
  };
  const revokeBeforeLogout = revoked.length;
  await controlConnections.revokeSession(logoutSession.sessionId);
  roomStore.saveMediaRevocation = originalSaveMediaRevocation;
  assert.equal(logout.closed, true,
    'logout terminates application control even when cutoff persistence initially fails');
  assert.ok(logout.events.some((event) => event.type === 'room.control.revoked'));
  assert.ok(revoked.length > revokeBeforeLogout,
    'logout still attempts provider cleanup after the persistence fault');

  const failedLogoutSession = await account('LogoutProviderFault');
  const failedLogout = connection('logout-provider-fault');
  const failedLogoutJoin = await directory.join({
    connection: failedLogout, session: failedLogoutSession, code,
  });
  await directory.authorizeMedia(failedLogout.id);
  revokeFailure = true;
  let failedLogoutError = null;
  try {
    await controlConnections.revokeSession(failedLogoutSession.sessionId);
  } catch (error) {
    failedLogoutError = error;
  }
  const failedLogoutState = {
    error: failedLogoutError?.code || null,
    closed: failedLogout.closed,
    online: directory.inspect(code).members.get(
      failedLogoutJoin.snapshot.you.memberId,
    ).online,
    registered: controlConnections.hasOther(failedLogoutSession.accountId),
  };
  revokeFailure = false;
  if (!failedLogout.closed) {
    await controlConnections.revokeSession(failedLogoutSession.sessionId);
  }
  assert.deepEqual(failedLogoutState, {
    error: null, closed: true, online: false, registered: false,
  }, 'logout uses detach-first termination even when provider cleanup remains pending');
  assert.ok(issued.every((entry) => !entry.grant.participantToken.includes(hostSession.accountId)));
  console.log('PASS PostgreSQL room authority governs voice roles, states, handoff, and revocation');
} finally {
  await directory.close();
  await accountStore.close();
  postgres.stop();
}
