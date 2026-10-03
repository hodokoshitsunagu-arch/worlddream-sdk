// MF02 authorization/lifecycle interleavings / node dev/room-concurrency-test.mjs

import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { openAccountStore, migrateAccounts } from '../server/auth/account-store.mjs';
import { createControlConnections } from '../server/auth/control-connections.mjs';
import { openRoomDirectory } from '../server/room/room.mjs';
import { openRoomStore } from '../server/room/room-store.mjs';
import { startTemporaryPostgres } from './room-postgres-helper.mjs';

const postgres = await startTemporaryPostgres('worlddream-room-concurrency');
const pool = new Pool({ connectionString: postgres.connectionString, max: 20 });
await migrateAccounts(pool);
const accountStore = await openAccountStore({ pool });
const roomStore = await openRoomStore({ pool, migrate: true });
let now = 1_900_000_000_000;
let blocker = null;
let controlBlocker = null;
let releaseBlocker = null;
const delayedStore = { ...roomStore };
for (const method of ['admitMember', 'setVisibility', 'setMicRole', 'removeMember', 'setExpiry']) {
  delayedStore[method] = async (args) => {
    if (blocker?.method === method) {
      blocker.reached();
      await blocker.releasePromise;
    }
    return roomStore[method](args);
  };
}
const delayedAccountStore = {
  ...accountStore,
  async acquireControl(args) {
    const grant = await accountStore.acquireControl(args);
    if (controlBlocker) {
      controlBlocker.reached();
      await controlBlocker.releasePromise;
    }
    return grant;
  },
  async transitionControl(args, work, publish) {
    return accountStore.transitionControl(args, async (...workArgs) => {
      if (controlBlocker) {
        controlBlocker.reached();
        await controlBlocker.releasePromise;
      }
      return work(...workArgs);
    }, publish);
  },
  async releaseControl(args) {
    if (releaseBlocker) {
      releaseBlocker.reached();
      await releaseBlocker.releasePromise;
    }
    return accountStore.releaseControl(args);
  },
};
let directory = await openRoomDirectory({ allowPublicRooms: true,
  store: delayedStore,
  accountStore: delayedAccountStore,
  controlConnections: createControlConnections(),
  graceMs: 1_000,
  clock: { now: () => now, setTimeout: () => null, clearTimeout() {} },
});
let connectionNumber = 0;

function connection(label) {
  const value = {
    id: `${label}-${++connectionNumber}`,
    events: [],
    closed: false,
    send(event) { value.events.push(structuredClone(event)); },
    close() { value.closed = true; },
  };
  return value;
}

async function account(name) {
  const identity = await accountStore.resolveVerifiedIdentity({
    provider: 'test', subject: name.toLowerCase().replaceAll(' ', '-'), name,
  });
  const created = await accountStore.createSession(identity.accountId, {
    identityId: identity.identityId,
  });
  return { identity, session: await accountStore.readSession(created.token) };
}

async function anotherSession(owner) {
  const created = await accountStore.createSession(owner.identity.accountId, {
    identityId: owner.identity.identityId,
  });
  return accountStore.readSession(created.token);
}

function block(method) {
  let reached;
  let release;
  const reachedPromise = new Promise((resolve) => { reached = resolve; });
  const releasePromise = new Promise((resolve) => { release = resolve; });
  blocker = { method, reached, reachedPromise, release, releasePromise };
  return blocker;
}

function blockControlTransition() {
  let reached;
  let release;
  const reachedPromise = new Promise((resolve) => { reached = resolve; });
  const releasePromise = new Promise((resolve) => { release = resolve; });
  controlBlocker = { reached, reachedPromise, release, releasePromise };
  return controlBlocker;
}

function blockControlRelease() {
  let reached;
  let release;
  const reachedPromise = new Promise((resolve) => { reached = resolve; });
  const releasePromise = new Promise((resolve) => { release = resolve; });
  releaseBlocker = { reached, reachedPromise, release, releasePromise };
  return releaseBlocker;
}

async function settledWithin(promise, ms = 75) {
  let settled = false;
  promise.finally(() => { settled = true; }).catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, ms));
  return settled;
}

async function roomFor(name, withGuest = false) {
  const owner = await account(name);
  const host = connection(`${name}-host`);
  const created = await directory.create({ connection: host, session: owner.session, name });
  let guest = null;
  if (withGuest) {
    guest = connection(`${name}-guest`);
    await directory.join({ connection: guest, code: created.snapshot.room.code, name: 'Guest' });
  }
  return { owner, host, guest, code: created.snapshot.room.code };
}

try {
  const rollback = await roomFor('Commit rollback', true);
  await pool.query(`
    CREATE FUNCTION reject_mf02_public_commit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.visibility = 'public' THEN RAISE EXCEPTION 'injected commit rejection'; END IF;
      RETURN NEW;
    END $$;
    CREATE CONSTRAINT TRIGGER reject_mf02_public_commit
      AFTER UPDATE ON worlddream_rooms DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION reject_mf02_public_commit();
  `);
  const rollbackGuestEventCount = rollback.guest.events.length;
  let rollbackError;
  try {
    await directory.setVisibility(rollback.host.id, 'public');
  } catch (error) {
    rollbackError = error;
  } finally {
    await pool.query(`
      DROP TRIGGER reject_mf02_public_commit ON worlddream_rooms;
      DROP FUNCTION reject_mf02_public_commit();
    `);
  }
  assert.equal(rollbackError?.code, 'P0001', 'the deferred constraint must reject COMMIT');
  assert.equal((await roomStore.getRoomByCode(rollback.code)).visibility, 'private');
  assert.equal(directory.snapshot(rollback.host.id).room.visibility, 'private',
    'a rejected COMMIT must not publish private room state into memory');
  assert.equal(rollback.guest.events.slice(rollbackGuestEventCount).some(
    (event) => event.type === 'room.snapshot' && event.room.visibility === 'public'), false,
  'a rejected COMMIT must not broadcast public visibility');
  assert.equal(directory.lobby(rollback.owner.session).rooms.some(
    (room) => room.code === rollback.code), false,
  'a rejected COMMIT must not leak a private room into the Lobby');

  const createRollbackOwner = await account('Create rollback');
  const createRollbackConnection = connection('create-rollback');
  const roomCountBeforeCreate = Number((await pool.query(
    'SELECT count(*) AS count FROM worlddream_rooms',
  )).rows[0].count);
  await pool.query(`
    CREATE FUNCTION reject_mf02_create_commit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.display_name = 'Rejected create' THEN RAISE EXCEPTION 'injected create rejection'; END IF;
      RETURN NEW;
    END $$;
    CREATE CONSTRAINT TRIGGER reject_mf02_create_commit
      AFTER INSERT ON worlddream_rooms DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION reject_mf02_create_commit();
  `);
  try {
    await assert.rejects(directory.create({
      connection: createRollbackConnection,
      session: createRollbackOwner.session,
      name: 'Rejected create',
    }), (error) => error.code === 'P0001');
  } finally {
    await pool.query(`
      DROP TRIGGER reject_mf02_create_commit ON worlddream_rooms;
      DROP FUNCTION reject_mf02_create_commit();
    `);
  }
  assert.equal(Number((await pool.query(
    'SELECT count(*) AS count FROM worlddream_rooms',
  )).rows[0].count), roomCountBeforeCreate);
  assert.deepEqual(createRollbackConnection.events, [],
    'a rejected create must not publish snapshots or attach the connection');
  const createRecovery = await directory.create({
    connection: createRollbackConnection,
    session: createRollbackOwner.session,
    name: 'Create recovery',
  });
  assert.equal(createRecovery.snapshot.room.name, 'Create recovery',
    'a rejected create must restore its provisional control grant');

  const joinRollback = await roomFor('Join rollback');
  const joinRollbackOwner = await account('Rejected join');
  const joinRollbackConnection = connection('join-rollback');
  const joinCountBefore = (await roomStore.getRoomByCode(joinRollback.code)).members.length;
  await pool.query(`
    CREATE FUNCTION reject_mf02_join_commit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.display_name = 'Rejected join' THEN RAISE EXCEPTION 'injected join rejection'; END IF;
      RETURN NEW;
    END $$;
    CREATE CONSTRAINT TRIGGER reject_mf02_join_commit
      AFTER INSERT ON worlddream_room_members DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION reject_mf02_join_commit();
  `);
  try {
    await assert.rejects(directory.join({
      connection: joinRollbackConnection,
      session: joinRollbackOwner.session,
      code: joinRollback.code,
    }), (error) => error.code === 'P0001');
  } finally {
    await pool.query(`
      DROP TRIGGER reject_mf02_join_commit ON worlddream_room_members;
      DROP FUNCTION reject_mf02_join_commit();
    `);
  }
  assert.equal((await roomStore.getRoomByCode(joinRollback.code)).members.length, joinCountBefore);
  assert.deepEqual(joinRollbackConnection.events, [],
    'a rejected join must not publish snapshots or attach the connection');
  const joinRecovery = await directory.join({
    connection: joinRollbackConnection,
    session: joinRollbackOwner.session,
    code: joinRollback.code,
  });
  assert.equal(joinRecovery.snapshot.you.authenticated, true,
    'a rejected join must restore its provisional control grant');

  const micRollback = await roomFor('Mic rollback', true);
  const micRollbackTarget = directory.snapshot(micRollback.host.id).room.members
    .find((member) => !member.host);
  const micGuestEventCount = micRollback.guest.events.length;
  await pool.query(`
    CREATE FUNCTION reject_mf02_mic_commit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.mic_role AND NOT OLD.mic_role THEN RAISE EXCEPTION 'injected mic rejection'; END IF;
      RETURN NEW;
    END $$;
    CREATE CONSTRAINT TRIGGER reject_mf02_mic_commit
      AFTER UPDATE ON worlddream_room_members DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION reject_mf02_mic_commit();
  `);
  try {
    await assert.rejects(
      directory.setMicRole(micRollback.host.id, micRollbackTarget.id, true),
      (error) => error.code === 'P0001',
    );
  } finally {
    await pool.query(`
      DROP TRIGGER reject_mf02_mic_commit ON worlddream_room_members;
      DROP FUNCTION reject_mf02_mic_commit();
    `);
  }
  assert.equal((await roomStore.getRoomByCode(micRollback.code)).members.find(
    (member) => member.id === micRollbackTarget.id).micRole, false);
  assert.equal(directory.snapshot(micRollback.host.id).room.members.find(
    (member) => member.id === micRollbackTarget.id).micRole, false);
  assert.equal(micRollback.guest.events.slice(micGuestEventCount).some(
    (event) => event.type === 'room.snapshot'
      && event.room.members.find((member) => member.id === micRollbackTarget.id)?.micRole), false,
  'a rejected microphone role must not be broadcast');

  const leaveRollback = await roomFor('Leave rollback');
  await pool.query(`
    CREATE FUNCTION reject_mf02_leave_commit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF OLD.display_name = 'Leave rollback' THEN RAISE EXCEPTION 'injected leave rejection'; END IF;
      RETURN OLD;
    END $$;
    CREATE CONSTRAINT TRIGGER reject_mf02_leave_commit
      AFTER DELETE ON worlddream_room_members DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION reject_mf02_leave_commit();
  `);
  try {
    await assert.rejects(directory.leave(leaveRollback.host.id),
      (error) => error.code === 'P0001');
  } finally {
    await pool.query(`
      DROP TRIGGER reject_mf02_leave_commit ON worlddream_room_members;
      DROP FUNCTION reject_mf02_leave_commit();
    `);
  }
  assert.equal((await roomStore.getRoomByCode(leaveRollback.code)).members.length, 1);
  assert.equal(directory.snapshot(leaveRollback.host.id).room.members.length, 1,
    'a rejected leave must keep the endpoint attached to its persisted member');
  assert.equal(leaveRollback.host.closed, false);
  await directory.sendChat(leaveRollback.host.id, 'failed leave retained control');

  const leaveReturn = await roomFor('Leave then return');
  const leaveReleaseGate = blockControlRelease();
  const leavingBeforeReturn = directory.leave(leaveReturn.host.id);
  await leaveReleaseGate.reachedPromise;
  const returnedConnection = connection('leave-return-replacement');
  const returningAfterLeave = directory.join({
    connection: returnedConnection,
    session: leaveReturn.owner.session,
    code: leaveReturn.code,
  });
  assert.equal(await settledWithin(returningAfterLeave), false,
    'same-session return must wait until member removal and grant release commit together');
  leaveReleaseGate.release();
  releaseBlocker = null;
  await leavingBeforeReturn;
  const returned = await returningAfterLeave;
  assert.equal(returned.snapshot.you.authenticated, true);
  await directory.sendChat(returnedConnection.id, 'return retained its new control grant');
  assert.equal(returnedConnection.closed, false);
  assert.equal((await roomStore.getRoomByCode(leaveReturn.code)).members.length, 1);

  const takeoverRollback = await roomFor('Takeover rollback');
  const takeoverRollbackConnection = connection('takeover-rollback');
  const takeoverRollbackSession = await anotherSession(takeoverRollback.owner);
  await pool.query(`
    CREATE FUNCTION reject_mf02_takeover_commit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.display_name = 'Takeover rollback' THEN RAISE EXCEPTION 'injected takeover rejection'; END IF;
      RETURN NEW;
    END $$;
    CREATE CONSTRAINT TRIGGER reject_mf02_takeover_commit
      AFTER UPDATE ON worlddream_room_members DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION reject_mf02_takeover_commit();
  `);
  const takeoverGate = blockControlTransition();
  const failedTakeover = directory.join({
    connection: takeoverRollbackConnection,
    session: takeoverRollbackSession,
    code: takeoverRollback.code,
    takeover: true,
  });
  await takeoverGate.reachedPromise;
  const oldActionDuringRollback = directory.sendChat(
    takeoverRollback.host.id, 'old control waited for rollback',
  );
  assert.equal(await settledWithin(oldActionDuringRollback), false,
    'old control must wait while a provisional takeover is unresolved');
  try {
    takeoverGate.release();
    await assert.rejects(failedTakeover, (error) => error.code === 'P0001');
    await oldActionDuringRollback;
  } finally {
    takeoverGate.release();
    controlBlocker = null;
    await pool.query(`
      DROP TRIGGER reject_mf02_takeover_commit ON worlddream_room_members;
      DROP FUNCTION reject_mf02_takeover_commit();
    `);
  }
  assert.equal(takeoverRollback.host.closed, false,
    'a failed takeover must not revoke the existing endpoint');
  assert.deepEqual(takeoverRollbackConnection.events, [],
    'a failed takeover must not attach or publish the replacement endpoint');
  await directory.sendChat(takeoverRollback.host.id, 'old control survived rollback');

  const promoted = await roomFor('Guest promotion');
  const guestBeforeLogin = connection('guest-before-login');
  const guestEntry = await directory.join({
    connection: guestBeforeLogin, code: promoted.code, name: 'Before login',
  });
  await directory.disconnect(guestBeforeLogin.id);
  const promotedOwner = await account('Promoted guest');
  const guestAfterLogin = connection('guest-after-login');
  const promotedEntry = await directory.join({
    connection: guestAfterLogin,
    session: promotedOwner.session,
    code: promoted.code,
    resumeToken: guestEntry.resumeToken,
  });
  assert.equal(promotedEntry.snapshot.you.authenticated, true,
    'a verified account with the Guest resume credential owns that RoomMember');
  assert.equal((await roomStore.getRoomByCode(promoted.code)).members.find(
    (member) => member.id === promotedEntry.snapshot.you.memberId)?.accountId,
  promotedOwner.identity.accountId);
  const promotedReplacement = connection('promoted-replacement');
  await directory.join({
    connection: promotedReplacement,
    session: await anotherSession(promotedOwner),
    code: promoted.code,
    takeover: true,
  });
  assert.equal(guestAfterLogin.closed, true,
    'taking over a promoted Guest member must revoke the old authenticated endpoint');
  await assert.rejects(directory.sendChat(guestAfterLogin.id, 'stale promoted member'),
    (error) => ['NOT_JOINED', 'CONTROL_REVOKED'].includes(error.code));
  const unauthenticatedReplay = connection('promoted-unauthenticated-replay');
  await assert.rejects(directory.join({
    connection: unauthenticatedReplay,
    code: promoted.code,
    resumeToken: guestEntry.resumeToken,
  }), (error) => error.code === 'AUTH_REQUIRED');
  assert.equal(promotedReplacement.closed, false,
    'an account-owned RoomMember credential requires an active account session');
  assert.deepEqual(unauthenticatedReplay.events, []);
  const revokedSessionRecord = await accountStore.createSession(promotedOwner.identity.accountId, {
    identityId: promotedOwner.identity.identityId,
  });
  const revokedSession = await accountStore.readSession(revokedSessionRecord.token);
  await accountStore.revokeSession(revokedSessionRecord.token);
  const revokedReplay = connection('promoted-revoked-session-replay');
  await assert.rejects(directory.join({
    connection: revokedReplay,
    session: revokedSession,
    code: promoted.code,
    resumeToken: guestEntry.resumeToken,
    takeover: true,
  }), (error) => error.code === 'SESSION_INVALID');
  assert.equal(promotedReplacement.closed, false,
    'a revoked session cannot claim or revoke an account-owned RoomMember credential');
  assert.deepEqual(revokedReplay.events, []);
  const credentialIntruder = await account('Credential intruder');
  const credentialIntruderConnection = connection('credential-intruder');
  await assert.rejects(directory.join({
    connection: credentialIntruderConnection,
    session: credentialIntruder.session,
    code: promoted.code,
    resumeToken: guestEntry.resumeToken,
  }), (error) => error.code === 'MEMBER_CREDENTIAL_CONFLICT');
  assert.equal(promotedReplacement.closed, false,
    'a conflicting account cannot claim or revoke a promoted Guest credential');
  assert.deepEqual(credentialIntruderConnection.events, []);

  const sameSession = await roomFor('Same session replay');
  await directory.disconnect(sameSession.host.id);
  const liveTab = connection('same-session-live-tab');
  await directory.join({
    connection: liveTab, session: sameSession.owner.session, code: sameSession.code,
  });
  const oldTabReturn = connection('same-session-old-tab');
  await assert.rejects(directory.join({
    connection: oldTabReturn, session: sameSession.owner.session, code: sameSession.code,
  }), (error) => error.code === 'TAKEOVER_REQUIRED');
  assert.equal(liveTab.closed, false,
    'same-session replay must not silently replace the active endpoint');
  assert.equal((await roomStore.getRoomByCode(sameSession.code)).members.length, 1,
    'a rejected old-tab return cannot delete the live RoomMember');

  const privateAuthRecovery = await roomFor('Private authenticated recovery');
  await directory.disconnect(privateAuthRecovery.host.id);
  const privateRecoveryAttempt = connection('private-auth-recovery');
  await assert.rejects(directory.join({
    connection: privateRecoveryAttempt,
    session: null,
    code: privateAuthRecovery.code,
    name: 'Must not become Guest',
    requireAuth: true,
  }), (error) => error.code === 'AUTH_REQUIRED');
  assert.equal((await roomStore.getRoomByCode(privateAuthRecovery.code)).members.length, 1,
    'authenticated private-room recovery cannot silently create a Guest member');
  assert.deepEqual(privateRecoveryAttempt.events, []);

  const publicAuthRecovery = await roomFor('Public authenticated recovery');
  await directory.setVisibility(publicAuthRecovery.host.id, 'public');
  await directory.disconnect(publicAuthRecovery.host.id);
  const publicRecoveryAttempt = connection('public-auth-recovery');
  await assert.rejects(directory.join({
    connection: publicRecoveryAttempt,
    session: null,
    code: publicAuthRecovery.code,
    requireAuth: true,
  }), (error) => error.code === 'AUTH_REQUIRED');
  assert.equal((await roomStore.getRoomByCode(publicAuthRecovery.code)).members.length, 1);
  assert.deepEqual(publicRecoveryAttempt.events, []);

  const sameSessionTakeover = await roomFor('Same session takeover');
  const sameSessionReplacement = connection('same-session-takeover-replacement');
  const sameSessionGate = blockControlTransition();
  const confirmedSameSessionTakeover = directory.join({
    connection: sameSessionReplacement,
    session: sameSessionTakeover.owner.session,
    code: sameSessionTakeover.code,
    takeover: true,
  });
  await sameSessionGate.reachedPromise;
  const queuedOldLeave = directory.leave(sameSessionTakeover.host.id);
  assert.equal(await settledWithin(queuedOldLeave), false,
    'the old endpoint must wait while a same-session takeover is unresolved');
  sameSessionGate.release();
  controlBlocker = null;
  await confirmedSameSessionTakeover;
  await assert.rejects(queuedOldLeave, (error) => error.code === 'CONTROL_REVOKED');
  assert.equal(sameSessionTakeover.host.closed, true);
  assert.equal(sameSessionReplacement.closed, false);
  assert.equal((await roomStore.getRoomByCode(sameSessionTakeover.code)).members.length, 1,
    'a confirmed same-session transfer must rotate control before an old Leave runs');

  const visibility = await roomFor('Visibility race');
  const visibilityGate = block('setVisibility');
  const oldVisibility = directory.setVisibility(visibility.host.id, 'public');
  await visibilityGate.reachedPromise;
  const visibilityReplacement = connection('visibility-replacement');
  const visibilityTakeover = directory.join({
    connection: visibilityReplacement,
    session: await anotherSession(visibility.owner),
    code: visibility.code,
    takeover: true,
  });
  const visibilitySerialized = !await settledWithin(visibilityTakeover);
  visibilityGate.release();
  await oldVisibility;
  await visibilityTakeover;

  const microphone = await roomFor('Microphone race', true);
  const targetId = directory.snapshot(microphone.host.id).room.members
    .find((member) => !member.host).id;
  const microphoneGate = block('setMicRole');
  const oldMicrophone = directory.setMicRole(microphone.host.id, targetId, true);
  await microphoneGate.reachedPromise;
  const microphoneReplacement = connection('microphone-replacement');
  const microphoneTakeover = directory.join({
    connection: microphoneReplacement,
    session: await anotherSession(microphone.owner),
    code: microphone.code,
    takeover: true,
  });
  const microphoneSerialized = !await settledWithin(microphoneTakeover);
  microphoneGate.release();
  await oldMicrophone;
  await microphoneTakeover;

  const leaving = await roomFor('Leave race');
  const leaveGate = block('removeMember');
  const oldLeave = directory.leave(leaving.host.id);
  await leaveGate.reachedPromise;
  const leaveReplacement = connection('leave-replacement');
  const leaveTakeover = directory.join({
    connection: leaveReplacement,
    session: await anotherSession(leaving.owner),
    code: leaving.code,
    takeover: true,
  });
  const leaveSerialized = !await settledWithin(leaveTakeover);
  leaveGate.release();
  await oldLeave;
  await leaveTakeover;
  assert.equal((await roomStore.getRoomByCode(leaving.code)).members.length, 1,
    'the confirmed replacement must not be deleted by the old leave');

  const expiry = await roomFor('Expiry race');
  const expiryGate = block('setExpiry');
  const lastLeave = directory.leave(expiry.host.id);
  await expiryGate.reachedPromise;
  const returningGuest = connection('returning-guest');
  await directory.join({ connection: returningGuest, code: expiry.code, name: 'Returned' });
  expiryGate.release();
  await lastLeave;
  let stored = await roomStore.getRoomByCode(expiry.code);
  assert.equal(stored.members.length, 1);
  assert.equal(stored.expiresAt, null, 'a successful return must cancel an older expiry write');
  now += 1_001;
  await directory.sweepExpired();
  stored = await roomStore.getRoomByCode(expiry.code);
  assert.equal(stored.status, 'active');
  assert.equal(stored.members.length, 1);
  assert.equal(returningGuest.events.some((event) => event.type === 'room.expired'), false);

  const staleExpiry = await roomFor('Expired cache');
  await directory.leave(staleExpiry.host.id);
  now += 1_001;
  await assert.rejects(
    directory.join({ connection: connection('expired-join'), code: staleExpiry.code, name: 'Late' }),
    (error) => error.code === 'ROOM_EXPIRED',
  );
  assert.equal(directory.inspect(staleExpiry.code), null,
    'an expired join must evict the active in-memory Room');

  assert.deepEqual({ visibilitySerialized, microphoneSerialized, leaveSerialized }, {
    visibilitySerialized: true,
    microphoneSerialized: true,
    leaveSerialized: true,
  }, 'takeover must wait for the prior authorized mutation boundary');
  console.log('PASS transactional room publication, control races, ownership, takeover, and expiry');
} finally {
  blocker?.release?.();
  controlBlocker?.release?.();
  releaseBlocker?.release?.();
  await directory.close().catch(() => {});
  await accountStore.close().catch(() => {});
  await pool.end().catch(() => {});
  postgres.stop();
}
