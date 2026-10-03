import { createHash, randomBytes, randomUUID } from 'node:crypto';
// Public lobby projection belongs to an optional host adapter.
const emptyLobby = () => [];
import {
  ROOM_LIMITS, ROOM_MEMBER_LIMIT, ROOM_MIC_LIMIT, ROOM_PROTOCOL_VERSION,
} from './room-policy.mjs';
import { createUnavailableMediaService } from '../voice/media-service.mjs';
import { createRoomHandoffService } from './room-handoff.mjs';

export { ROOM_MEMBER_LIMIT, ROOM_MIC_LIMIT, ROOM_PROTOCOL_VERSION };

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const RESUME_TOKEN = /^wr1\.([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/i;
const MEDIA_REVOKE_RETRY_DELAYS_MS = [1_000, 5_000, 15_000, 60_000];
const MEDIA_CLOSE_DRAIN_TIMEOUT_MS = 6_000;

function domainError(code, message = code, details = {}) {
  return Object.assign(new Error(message), { code, details });
}

function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

function newResumeCredential() {
  const id = randomUUID();
  const token = `wr1.${id}.${randomBytes(32).toString('base64url')}`;
  return { id, token, hash: hashToken(token) };
}

function resumeCredential(token) {
  const match = RESUME_TOKEN.exec(String(token || ''));
  return match ? { id: match[1], token, hash: hashToken(token) } : null;
}

function makeCode() {
  let code = '';
  for (let index = 0; index < 4; index++) {
    code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  }
  return code;
}

function normalizeName(value, fallback = '') {
  const name = String(value || fallback).trim().slice(0, 80);
  if (!name) throw domainError('NAME_REQUIRED', 'a display name is required');
  return name;
}

function normalizeVisibility(value) {
  const visibility = String(value || 'private').toLowerCase();
  if (!['private', 'public'].includes(visibility)) {
    throw domainError('VISIBILITY_INVALID', 'visibility must be private or public');
  }
  return visibility;
}

function hydrate(stored) {
  return {
    ...stored,
    members: new Map(stored.members.map((member) => [member.id, {
      ...member,
      online: false,
      connection: null,
      sessionId: null,
      sessionExpiresAt: null,
      sessionExpiryTimer: null,
      controlRevision: null,
      chatTimes: [],
      mediaEpoch: randomUUID(),
      mediaAuthorized: false,
      mediaExpiresAt: null,
      mediaState: 'not-connected',
      speaking: false,
    }])),
    expiryTimer: null,
  };
}

function publicMember(room, member) {
  const result = {
    id: member.id,
    name: member.name,
    avatar: member.avatar,
    online: member.online,
    host: !!member.accountId && member.accountId === room.hostAccountId,
    micRole: member.micRole,
    mediaState: member.mediaState || 'not-connected',
  };
  if (member.speaking === true) result.speaking = true;
  return result;
}

function snapshot(room, viewer) {
  const host = [...room.members.values()].find(
    (member) => member.accountId && member.accountId === room.hostAccountId,
  );
  return {
    type: 'room.snapshot',
    protocolVersion: ROOM_PROTOCOL_VERSION,
    limits: ROOM_LIMITS,
    room: {
      code: room.code,
      name: room.name,
      visibility: room.visibility,
      revision: room.revision,
      expiresAt: room.expiresAt,
      currentGame: room.currentGameSessionId
        ? { gameSessionId: room.currentGameSessionId } : null,
      hostState: room.hostAccountId
        ? (host?.online ? 'online' : 'offline') : 'unavailable',
      members: [...room.members.values()].map((member) => publicMember(room, member)),
    },
    you: {
      memberId: viewer.id,
      authenticated: !!viewer.accountId,
      control: {
        active: !viewer.accountId || !!viewer.controlRevision,
        canHost: !!viewer.accountId && viewer.accountId === room.hostAccountId,
        canManageMic: !!viewer.accountId && viewer.accountId === room.hostAccountId,
        canChangeVisibility: !!viewer.accountId && viewer.accountId === room.hostAccountId,
        canChat: true,
        canLeave: true,
      },
    },
  };
}

function mergeStored(room, stored) {
  const prior = room?.members || new Map();
  const next = hydrate(stored);
  for (const [memberId, member] of next.members) {
    const old = prior.get(member.id);
    if (!old) continue;
    const runtime = {
      online: old.online,
      connection: old.connection,
      sessionId: old.sessionId,
      sessionExpiresAt: old.sessionExpiresAt,
      sessionExpiryTimer: old.sessionExpiryTimer,
      controlRevision: old.controlRevision,
      chatTimes: old.chatTimes,
      mediaEpoch: old.mediaEpoch,
      mediaAuthorized: old.mediaAuthorized,
      mediaExpiresAt: old.mediaExpiresAt,
      mediaState: old.mediaState,
      speaking: old.speaking === true,
    };
    // Publishers may yield after taking Room and RoomMember references. Keep
    // the identity of every retained endpoint while refreshing durable fields
    // so a later revision cannot orphan an in-flight attach or its response.
    Object.assign(old, member, runtime);
    next.members.set(memberId, old);
  }
  next.expiryTimer = room?.expiryTimer || null;
  if (!room) return next;
  Object.assign(room, next);
  return room;
}

export async function openRoomDirectory({
  store,
  accountStore,
  allowPublicRooms = false,
  projectLobby = emptyLobby,
  controlConnections = null,
  mediaService = createUnavailableMediaService(),
  handoffService = createRoomHandoffService(),
  graceMs = 30 * 60 * 1000,
  mediaCloseDrainTimeoutMs = MEDIA_CLOSE_DRAIN_TIMEOUT_MS,
  clock = {
    now: () => Date.now(),
    setTimeout: (fn, delay) => setTimeout(fn, delay),
    clearTimeout: (timer) => clearTimeout(timer),
  },
  sessionClock = {
    now: () => Date.now(),
    setTimeout: (fn, delay) => setTimeout(fn, delay),
    clearTimeout: (timer) => clearTimeout(timer),
  },
} = {}) {
  if (!store || !accountStore) throw new Error('room and account stores are required');
  const rooms = new Map();
  const connections = new Map();
  const mediaLocks = new Map();
  const pendingMediaRevocations = new Map();
  const disconnectingConnections = new Set();
  let gamePresenceListener = null;
  let closed = false;
  let closing = false;
  let closePromise = null;
  const requestedCloseDrainTimeoutMs = Number(mediaCloseDrainTimeoutMs);
  const closeDrainTimeoutMs = Number.isFinite(requestedCloseDrainTimeoutMs)
    && requestedCloseDrainTimeoutMs >= 0
    ? requestedCloseDrainTimeoutMs : MEDIA_CLOSE_DRAIN_TIMEOUT_MS;
  async function acquireMediaLock(roomCode, memberId) {
    const key = `${roomCode}:${memberId}`;
    const previous = mediaLocks.get(key) || Promise.resolve();
    let releaseGate;
    const gate = new Promise((resolve) => { releaseGate = resolve; });
    mediaLocks.set(key, gate);
    await previous.catch(() => {});
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseGate();
      if (mediaLocks.get(key) === gate) mediaLocks.delete(key);
    };
  }

  async function withMediaLock(roomCode, memberId, work) {
    const release = await acquireMediaLock(roomCode, memberId);
    try { return await work(); } finally { release(); }
  }

  function clearSessionExpiry(member) {
    if (member.sessionExpiryTimer) sessionClock.clearTimeout(member.sessionExpiryTimer);
    member.sessionExpiryTimer = null;
  }

  function gameMember(room, member) {
    return {
      memberId: member.id,
      accountId: member.accountId || null,
      name: member.name,
      avatar: member.avatar || null,
      online: member.online === true,
      host: !!member.accountId && member.accountId === room.hostAccountId,
    };
  }

  function gameRoom(room, member = null) {
    return {
      room: {
        id: room.id,
        code: room.code,
        currentGameSessionId: room.currentGameSessionId || null,
      },
      actor: member ? gameMember(room, member) : null,
      members: [...room.members.values()].map((entry) => gameMember(room, entry)),
    };
  }

  async function notifyGamePresence(room, member, online, removed = false) {
    if (!gamePresenceListener || !room.currentGameSessionId) return false;
    return gamePresenceListener({
      roomCode: room.code,
      memberId: member.id,
      online: online === true,
      removed,
    });
  }

  async function notifyGamePresenceSafely(room, member, online, removed = false) {
    try {
      return await notifyGamePresence(room, member, online, removed);
    } catch (error) {
      console.error('[game-presence]', error.message);
      return false;
    }
  }

  function cancelExpiry(room) {
    if (room.expiryTimer) clock.clearTimeout(room.expiryTimer);
    room.expiryTimer = null;
    room.expiresAt = null;
  }

  async function expireDue() {
    if (closed) return [];
    const due = await store.expireDue(clock.now());
    for (const row of due) evictExpiredRoom(row.code);
    return due;
  }

  function evictExpiredRoom(code) {
    const room = rooms.get(code);
    if (!room) return;
    for (const member of room.members.values()) {
      clearSessionExpiry(member);
      member.connection?.send({ type: 'room.expired', code: room.code });
      member.connection?.close();
      if (member.connection) controlConnections?.unregister(member.connection.id);
    }
    if (room.expiryTimer) clock.clearTimeout(room.expiryTimer);
    rooms.delete(code);
  }

  async function armExpiry(room, preferredAt = null) {
    if (room.members.size || room.currentGameSessionId || room.status !== 'active') {
      cancelExpiry(room);
      await store.clearExpiry({ roomId: room.id, now: clock.now() });
      return;
    }
    const now = clock.now();
    const expiresAt = preferredAt ?? room.expiresAt ?? now + graceMs;
    if (room.expiryTimer) clock.clearTimeout(room.expiryTimer);
    room.expiryTimer = null;
    const armed = await store.setExpiry({ roomId: room.id, expiresAt, now });
    const stored = await store.getRoomById(room.id);
    if (!stored) return null;
    const current = replaceRoom(stored);
    if (!armed || current.members.size || current.currentGameSessionId
        || current.status !== 'active' || current.expiresAt !== expiresAt) {
      cancelExpiry(current);
      return current;
    }
    current.expiryTimer = clock.setTimeout(
      () => expireDue().catch((error) => console.error('[room-expiry]', error.message)),
      Math.max(0, expiresAt - now),
    );
    current.expiryTimer?.unref?.();
    return current;
  }

  function reconcileExpiry(room, preferredAt, logLabel = '[room-expiry]') {
    const intendedAt = preferredAt ?? room.expiresAt ?? clock.now() + graceMs;
    return armExpiry(room, intendedAt).catch((error) => {
      console.error(logLabel, error.message);
      const current = rooms.get(room.code);
      if (closed || !current || current.members.size || current.currentGameSessionId
          || current.status !== 'active') return current;
      current.expiresAt = intendedAt;
      if (current.expiryTimer) clock.clearTimeout(current.expiryTimer);
      const remaining = intendedAt - clock.now();
      const delay = Math.min(1_000, Math.max(100, remaining));
      current.expiryTimer = clock.setTimeout(() => {
        current.expiryTimer = null;
        return reconcileExpiry(current, intendedAt, logLabel);
      }, delay);
      current.expiryTimer?.unref?.();
      return current;
    });
  }

  function replaceRoom(stored) {
    const prior = rooms.get(stored.code);
    // Every durable Room mutation advances this revision. Async publishers
    // may finish out of order, but the live projection must never move back.
    if (prior && stored.revision < prior.revision) return prior;
    const room = mergeStored(prior, stored);
    rooms.set(room.code, room);
    return room;
  }

  function broadcast(room, eventFactory = (member) => snapshot(room, member)) {
    for (const member of room.members.values()) {
      if (member.online) member.connection?.send(eventFactory(member));
    }
  }

  function revocationMatchesMember(obligation, room, member) {
    return member.accountId
      ? obligation.accountId === member.accountId
      : obligation.room.id === room.id && obligation.member.id === member.id;
  }

  function barrierRequired(obligation) {
    return !obligation.providerRevoked;
  }

  function syncMediaBarrier(obligation) {
    if (!obligation.accountId) return;
    if (barrierRequired(obligation)) {
      controlConnections?.holdMediaBarrier?.(obligation.accountId, obligation.key);
    } else {
      controlConnections?.releaseMediaBarrier?.(obligation.accountId, obligation.key);
    }
  }

  function retainMediaRevocation(obligation) {
    pendingMediaRevocations.set(obligation.key, obligation);
    syncMediaBarrier(obligation);
  }

  function releaseMediaRevocation(obligation) {
    pendingMediaRevocations.delete(obligation.key);
    controlConnections?.releaseMediaBarrier?.(obligation.accountId, obligation.key);
  }

  function hasPendingMediaRevocation(room, member) {
    return [...pendingMediaRevocations.values()].some(
      (obligation) => barrierRequired(obligation)
        && revocationMatchesMember(obligation, room, member),
    );
  }

  function refreshPendingMediaStates() {
    for (const room of rooms.values()) {
      let changed = false;
      for (const member of room.members.values()) {
        if (member.mediaState !== 'revocation-pending'
            || hasPendingMediaRevocation(room, member)) continue;
        member.mediaState = 'not-connected';
        changed = true;
      }
      if (changed) broadcast(room);
    }
  }

  function scheduleMediaRevocation(obligation) {
    if (closed || closing || obligation.timer || !pendingMediaRevocations.has(obligation.key)) return;
    const retryDelay = MEDIA_REVOKE_RETRY_DELAYS_MS[Math.min(
      obligation.attempts - 1, MEDIA_REVOKE_RETRY_DELAYS_MS.length - 1,
    )];
    const untilExpiry = Math.max(0, Number(obligation.expiresAt) - sessionClock.now());
    const delay = obligation.providerNotFound && untilExpiry > 0
      ? Math.min(retryDelay, untilExpiry) : retryDelay;
    obligation.timer = sessionClock.setTimeout(() => {
      obligation.timer = null;
      const lockRoom = obligation.room.code || obligation.room.id;
      void withMediaLock(lockRoom, obligation.member.id,
        () => retryMediaRevocation(obligation));
    }, delay);
    obligation.timer?.unref?.();
  }

  function beginMediaRevocationPersistence(obligation) {
    if (obligation.revocationPersisted || obligation.revocationPersistenceInFlight
        || obligation.providerRevoked) return;
    let result;
    try {
      result = store.saveMediaRevocation({
        roomId: obligation.room.id,
        memberId: obligation.member.id,
        accountId: obligation.accountId,
        mediaEpoch: obligation.member.mediaEpoch,
        expiresAt: obligation.expiresAt,
        now: obligation.revocationStartedAt,
      });
    } catch {
      obligation.revocationPersisted = false;
      return;
    }
    let trackedWrite;
    trackedWrite = Promise.resolve(result).then(() => {
      obligation.revocationPersisted = true;
    }, () => {
      obligation.revocationPersisted = false;
    }).then(() => {
      if (obligation.revocationPersistenceInFlight !== trackedWrite) return;
      obligation.revocationPersistenceInFlight = null;
      if (closing || !obligation.providerRevoked
          || pendingMediaRevocations.get(obligation.key) !== obligation) return;
      const lockRoom = obligation.room.code || obligation.room.id;
      void withMediaLock(lockRoom, obligation.member.id,
        () => retryMediaRevocation(obligation));
    });
    obligation.revocationPersistenceInFlight = trackedWrite;
  }

  async function retryMediaRevocation(obligation) {
    if (closed || pendingMediaRevocations.get(obligation.key) !== obligation) return;
    beginMediaRevocationPersistence(obligation);
    if (!obligation.providerRevoked) {
      try {
        if (!mediaService.available) {
          throw domainError('MEDIA_UNAVAILABLE', 'room voice is not configured');
        }
        await mediaService.revoke({ room: obligation.room, member: obligation.member });
        obligation.providerRevoked = true;
      } catch (error) {
        obligation.providerNotFound = error?.providerNotFound === true;
        if (obligation.providerNotFound
            && Number(obligation.expiresAt) <= sessionClock.now()) {
          obligation.providerRevoked = true;
        }
      }
      if (closed || pendingMediaRevocations.get(obligation.key) !== obligation) {
        return obligation.providerRevoked;
      }
      syncMediaBarrier(obligation);
    }
    if (!obligation.providerRevoked) {
      refreshPendingMediaStates();
      obligation.attempts += 1;
      scheduleMediaRevocation(obligation);
      return false;
    }
    if (obligation.revocationPersistenceInFlight) return true;
    let deleted = false;
    try {
      await store.deleteMediaRevocation({
        roomId: obligation.room.id,
        memberId: obligation.member.id,
        mediaEpoch: obligation.member.mediaEpoch,
      });
      deleted = true;
    } catch {}
    if (closed || pendingMediaRevocations.get(obligation.key) !== obligation) {
      return obligation.providerRevoked;
    }
    if (deleted) {
      releaseMediaRevocation(obligation);
      refreshPendingMediaStates();
      return true;
    }
    syncMediaBarrier(obligation);
    refreshPendingMediaStates();
    obligation.attempts += 1;
    scheduleMediaRevocation(obligation);
    return true;
  }

  async function settleWithin(promises, timeoutMs) {
    if (!promises.length) return true;
    let timer = null;
    const completed = await Promise.race([
      Promise.allSettled(promises).then(() => true),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs));
      }),
    ]);
    if (timer) clearTimeout(timer);
    return completed;
  }

  async function drainMediaRevocationsForClose(deadline) {
    const mediaWork = [...mediaLocks.values()];
    if (!await settleWithin(mediaWork, deadline - Date.now())) return false;
    const writes = [...pendingMediaRevocations.values()]
      .map((obligation) => obligation.revocationPersistenceInFlight)
      .filter(Boolean);
    if (!await settleWithin(writes, deadline - Date.now())) return false;
    if (Date.now() >= deadline) return false;
    const cleanup = [...pendingMediaRevocations.values()]
      .filter((obligation) => obligation.providerRevoked
        && !obligation.revocationPersistenceInFlight)
      .map((obligation) => {
        const lockRoom = obligation.room.code || obligation.room.id;
        return withMediaLock(lockRoom, obligation.member.id,
          () => retryMediaRevocation(obligation));
      });
    return settleWithin(cleanup, deadline - Date.now());
  }

  function mediaObligation(room, member) {
    const expiresAt = Number(member.mediaExpiresAt);
    return {
      key: `${room.id}:${member.id}:${member.mediaEpoch}`,
      room: { id: room.id, code: room.code },
      member: { id: member.id, mediaEpoch: member.mediaEpoch },
      accountId: member.accountId || null,
      expiresAt: Number.isFinite(expiresAt) ? expiresAt : sessionClock.now() + 60_000,
      revocationStartedAt: sessionClock.now(),
      revocationPersisted: false,
      revocationPersistenceInFlight: null,
      providerRevoked: false,
      providerNotFound: false,
      attempts: 1,
      timer: null,
    };
  }

  function rotateMediaAuthority(room, member) {
    member.mediaEpoch = randomUUID();
    member.mediaAuthorized = false;
    member.mediaExpiresAt = null;
    member.mediaState = hasPendingMediaRevocation(room, member)
      ? 'revocation-pending' : 'not-connected';
    member.speaking = false;
  }

  async function revokeMedia(room, member) {
    if (!member.mediaAuthorized) {
      rotateMediaAuthority(room, member);
      return;
    }
    const obligation = mediaObligation(room, member);
    try {
      await store.saveMediaRevocation({
        roomId: obligation.room.id,
        memberId: obligation.member.id,
        accountId: obligation.accountId,
        mediaEpoch: obligation.member.mediaEpoch,
        expiresAt: obligation.expiresAt,
        now: obligation.revocationStartedAt,
      });
      obligation.revocationPersisted = true;
    } catch {
      // The issued-authority row already owns this epoch. A transient update
      // failure must not prevent the provider cutoff attempt.
    }
    try {
      await mediaService.revoke({ room: obligation.room, member: obligation.member });
      obligation.providerRevoked = true;
    } catch (error) {
      if (error?.providerNotFound === true
          && obligation.expiresAt <= sessionClock.now()) {
        obligation.providerRevoked = true;
      } else {
        throw error;
      }
    }
    rotateMediaAuthority(room, member);
    try {
      await store.deleteMediaRevocation({
        roomId: obligation.room.id,
        memberId: obligation.member.id,
        mediaEpoch: obligation.member.mediaEpoch,
      });
    } catch {
      obligation.attempts += 1;
      retainMediaRevocation(obligation);
      scheduleMediaRevocation(obligation);
    }
  }

  async function revokeMediaEventually(room, member) {
    if (closed) return false;
    if (!member.mediaAuthorized) {
      rotateMediaAuthority(room, member);
      return true;
    }
    const obligation = mediaObligation(room, member);
    retainMediaRevocation(obligation);
    rotateMediaAuthority(room, member);
    const revoked = await retryMediaRevocation(obligation);
    if (closed || rooms.get(room.code)?.members.get(member.id) !== member) return revoked;
    member.mediaState = hasPendingMediaRevocation(room, member)
      ? 'revocation-pending' : 'not-connected';
    return revoked;
  }

  function detachMember(room, member, connectionId) {
    connections.delete(connectionId);
    controlConnections?.unregister(connectionId);
    clearSessionExpiry(member);
    member.online = false;
    member.connection = null;
    member.sessionId = null;
    member.sessionExpiresAt = null;
    member.controlRevision = null;
    member.speaking = false;
  }

  async function revokeControlledEndpoint(roomCode, memberId, connectionId, {
    eventual = false,
  } = {}) {
    return withMediaLock(roomCode, memberId, async () => {
      const room = rooms.get(roomCode);
      const member = room?.members.get(memberId);
      if (!room || !member || member.connection?.id !== connectionId) return false;
      const connection = member.connection;
      handoffService.revokeContinuations({ roomCode, memberId });
      if (eventual) {
        const revocation = revokeMediaEventually(room, member);
        detachMember(room, member, connectionId);
        broadcast(room);
        connection.send({ type: 'room.control.revoked', code: room.code });
        connection.close();
        await revocation;
        await notifyGamePresenceSafely(room, member, false);
        return true;
      }
      await revokeMedia(room, member);
      detachMember(room, member, connectionId);
      broadcast(room);
      connection.send({ type: 'room.control.revoked', code: room.code });
      connection.close();
      await notifyGamePresenceSafely(room, member, false);
      return true;
    });
  }

  function armSessionExpiry(room, member, connection) {
    clearSessionExpiry(member);
    const expiresAt = Number(member.sessionExpiresAt);
    if (!member.accountId || !Number.isFinite(expiresAt)) return;
    const roomCode = room.code;
    const memberId = member.id;
    const connectionId = connection.id;
    const sessionId = member.sessionId;
    const check = () => {
      const currentRoom = rooms.get(roomCode);
      const currentMember = currentRoom?.members.get(memberId);
      if (!currentRoom || !currentMember || currentMember.connection?.id !== connectionId
          || currentMember.sessionId !== sessionId
          || currentMember.sessionExpiresAt !== expiresAt) return;
      const remaining = expiresAt - sessionClock.now();
      if (remaining > 0) {
        currentMember.sessionExpiryTimer = sessionClock.setTimeout(check,
          Math.min(remaining, 24 * 60 * 60 * 1_000));
        currentMember.sessionExpiryTimer?.unref?.();
        return;
      }
      currentMember.sessionExpiryTimer = null;
      void withMediaLock(roomCode, memberId, async () => {
        const lockedRoom = rooms.get(roomCode);
        const lockedMember = lockedRoom?.members.get(memberId);
        if (!lockedRoom || !lockedMember || lockedMember.connection?.id !== connectionId
            || lockedMember.sessionId !== sessionId
            || lockedMember.sessionExpiresAt !== expiresAt) return;
        handoffService.revokeContinuations({ sessionId });
        const revocation = revokeMediaEventually(lockedRoom, lockedMember);
        detachMember(lockedRoom, lockedMember, connectionId);
        broadcast(lockedRoom);
        connection.send({
          type: 'room.authentication.required',
          code: roomCode,
          reason: 'AUTH_REQUIRED',
          reauthenticate: `/rooms.html?code=${encodeURIComponent(roomCode)}`,
        });
        connection.close();
        await revocation;
        await notifyGamePresenceSafely(lockedRoom, lockedMember, false);
      }).catch((error) => console.error('[room-session-expiry]', error.message));
    };
    check();
  }

  async function attach(
    room, member, connection, session, controlRevision, takeover = false,
    preserveContinuation = false,
  ) {
    const roomCode = room.code;
    const memberId = member.id;
    const accountId = member.accountId || null;
    if (member.accountId) {
      if (controlConnections?.revokeOthersAndWait) {
        await controlConnections.revokeOthersAndWait(member.accountId, connection.id);
      } else {
        controlConnections?.revokeOthers(member.accountId, connection.id);
      }
    }
    return withMediaLock(roomCode, memberId, async () => {
      room = rooms.get(roomCode);
      member = room?.members.get(memberId);
      if (!room || !member || (member.accountId || null) !== accountId) {
        throw domainError('CONTROL_REVOKED', 'Room membership changed during attach');
      }
      const old = member.connection;
      const sameEndpoint = old === connection;
      if (old && !sameEndpoint) {
        await revokeMedia(room, member);
        if (rooms.get(roomCode) !== room || room.members.get(memberId) !== member) {
          throw domainError('CONTROL_REVOKED', 'Room membership changed during media cutoff');
        }
      }
      clearSessionExpiry(member);
      member.connection = connection;
      member.online = true;
      member.sessionId = session?.sessionId || null;
      member.sessionExpiresAt = session?.expiresAt || null;
      member.controlRevision = controlRevision || null;
      if (!sameEndpoint) {
        member.mediaAuthorized = false;
        member.mediaExpiresAt = null;
        member.mediaState = hasPendingMediaRevocation(room, member)
          ? 'revocation-pending' : 'not-connected';
        member.speaking = false;
      }
      connections.set(connection.id, { roomCode: room.code, memberId: member.id });
      if (old && !sameEndpoint) {
        connections.delete(old.id);
        controlConnections?.unregister(old.id);
        old.send({
          type: takeover ? 'room.control.revoked' : 'room.connection.replaced',
          code: room.code,
        });
        old.close();
      }
      cancelExpiry(room);
      if (member.accountId) {
        if (!preserveContinuation) {
          handoffService.revokeContinuations({ accountId: member.accountId });
        }
        const attachedSessionId = member.sessionId;
        const attachedRoomCode = room.code;
        const attachedMemberId = member.id;
        controlConnections?.register({
          id: connection.id,
          accountId: member.accountId,
          sessionId: attachedSessionId,
          revoke() {
            handoffService.revokeContinuations({ sessionId: attachedSessionId });
            return revokeControlledEndpoint(
              attachedRoomCode, attachedMemberId, connection.id, { eventual: true },
            );
          },
          revokeForTakeover() {
            return revokeControlledEndpoint(attachedRoomCode, attachedMemberId, connection.id);
          },
        });
        armSessionExpiry(room, member, connection);
      }
    });
  }

  async function runWithMemberControl(room, member, work, publish = null) {
    if (!member.accountId) {
      const result = await work(null);
      return publish ? publish(result) : result;
    }
    const controlledConnection = member.connection;
    const controlledRevision = member.controlRevision;
    const roomCode = room.code;
    const memberId = member.id;
    try {
      return await accountStore.runWithControl({
        accountId: member.accountId,
        sessionId: member.sessionId,
        roomId: roomCode,
        revision: controlledRevision,
      }, work, publish);
    } catch (error) {
      if (error.code !== 'CONTROL_REVOKED') throw error;
      const currentMember = rooms.get(roomCode)?.members.get(memberId);
      if (currentMember?.connection === controlledConnection
          && currentMember.controlRevision === controlledRevision) {
        currentMember.controlRevision = null;
      }
      controlledConnection?.send({ type: 'room.control.revoked', code: roomCode });
      controlledConnection?.close();
      throw domainError('CONTROL_REVOKED', 'room control was revoked');
    }
  }

  async function transitionControl(
    session, connection, roomId, takeover, work, publish, keepControl = null,
  ) {
    try {
      return await accountStore.transitionControl({
        accountId: session.accountId,
        sessionId: session.sessionId,
        roomId,
        confirm: takeover,
        isEndpointActive: () => controlConnections?.hasOther(
          session.accountId, connection.id,
        ),
        keepControl,
      }, work, publish);
    } catch (error) {
      if (error.code !== 'TAKEOVER_REQUIRED') throw error;
      throw domainError('TAKEOVER_REQUIRED', 'another endpoint controls this account', {
        activeRoom: error.activeRoom || roomId,
        recoverable: error.recoverable === true,
      });
    }
  }

  async function reconcileHandoff(connection, handoff) {
    let room = rooms.get(handoff.roomCode);
    if (!room) {
      const stored = await store.getRoomByCode(handoff.roomCode);
      if (!stored || stored.status === 'expired') {
        throw domainError('ROOM_NOT_FOUND', 'room does not exist');
      }
      room = replaceRoom(stored);
    }
    const current = room.members.get(handoff.memberId);
    if (!current || current.accountId !== handoff.accountId) {
      throw domainError('HANDOFF_INVALID', 'browser handoff member is no longer valid');
    }
    if (current.connection) {
      throw domainError('HANDOFF_IN_PROGRESS', 'confirmed browser handoff is still disconnecting');
    }
    const session = {
      accountId: handoff.accountId,
      sessionId: handoff.sessionId,
      expiresAt: handoff.sessionExpiresAt,
      name: current.name,
      avatar: current.avatar,
    };
    try {
      return await accountStore.runWithControl({
        accountId: handoff.accountId,
        sessionId: handoff.sessionId,
        roomId: room.code,
        revision: handoff.controlRevision,
      }, async (client) => {
        handoffService.assertCurrent(handoff.id);
        const stored = await store.getRoomById(room.id, client);
        const storedMember = stored?.members?.find((entry) => entry.id === handoff.memberId);
        if (!storedMember || storedMember.accountId !== handoff.accountId) {
          throw domainError('HANDOFF_INVALID', 'browser handoff member is no longer valid');
        }
        return stored;
      }, async (stored) => {
        room = replaceRoom(stored);
        const member = room.members.get(handoff.memberId);
        if (member.connection) {
          throw domainError('HANDOFF_IN_PROGRESS', 'confirmed browser handoff is still active');
        }
        await attach(
          room, member, connection, session, handoff.controlRevision, false, true,
        );
        const continuation = handoff.continuation;
        if (!continuation?.token) {
          throw domainError('HANDOFF_INVALID', 'browser handoff receipt is no longer valid');
        }
        handoffService.complete(handoff.id, handoff.controlRevision, continuation);
        broadcast(room);
        return {
          snapshot: snapshot(room, member),
          resumeToken: null,
          handoff: true,
          handoffResumeToken: continuation.token,
          handoffResumeExpiresAt: continuation.expiresAt,
        };
      });
    } catch (error) {
      if (error.code !== 'CONTROL_REVOKED') throw error;
      throw domainError('HANDOFF_INVALID', 'browser handoff control is no longer valid');
    }
  }

  function connectionMember(connectionId) {
    const location = connections.get(connectionId);
    const room = location && rooms.get(location.roomCode);
    const member = room && room.members.get(location.memberId);
    if (!room || !member || member.connection?.id !== connectionId) {
      throw domainError('NOT_JOINED', 'connection has not joined a room');
    }
    return { room, member };
  }

  function connectionIsActive(connection) {
    if (!connection) return false;
    if (typeof connection.isActive === 'function') return connection.isActive() === true;
    return connection.closed !== true;
  }

  function connectionStillOwnsSource(connection, source = null) {
    if (!connectionIsActive(connection)) return false;
    if (!source) return true;
    const location = connections.get(connection.id);
    return location?.roomCode === source.roomCode && location?.memberId === source.memberId;
  }

  function currentActiveEndpoint(connection, {
    roomCode, memberId, accountId, sessionId, controlRevision,
  }) {
    if (!connectionIsActive(connection)) return null;
    const location = connections.get(connection.id);
    const room = rooms.get(roomCode);
    const member = room?.members.get(memberId);
    if (location?.roomCode !== roomCode || location?.memberId !== memberId
        || member?.connection !== connection || member.online !== true
        || member.accountId !== accountId || member.sessionId !== sessionId
        || member.controlRevision !== controlRevision) return null;
    return { room, member };
  }

  async function transitionAuthorizedDestination({
    connection, session, destinationId, takeover = false, source = null,
  }, { resolve, accept, kind = 'party' }) {
    const isInvite = kind === 'invite';
    if (!session?.accountId || !session?.sessionId) {
      throw domainError('AUTH_REQUIRED', `login is required to accept this ${isInvite ? 'invitation' : 'Party destination'}`);
    }
    if (typeof resolve !== 'function' || typeof accept !== 'function') {
      throw new TypeError('destination authorization is required');
    }
    const preview = await resolve(session.accountId, destinationId);
    const credential = newResumeCredential();
    return transitionControl(
      session,
      connection,
      preview.roomCode,
      takeover,
      async (client, grant) => {
        if (!connectionStillOwnsSource(connection, source)) {
          throw domainError('CONNECTION_CLOSED', 'room connection closed during destination change');
        }
        const prior = grant.changed ? grant.previous : grant;
        if (source && (!prior || prior.roomId !== source.roomCode
            || prior.sessionId !== session.sessionId || prior.revision !== source.controlRevision)) {
          throw domainError('CONTROL_REVOKED', 'room control was revoked');
        }
        const destination = await resolve(session.accountId, destinationId, client);
        if (destination.roomCode !== preview.roomCode) {
          throw domainError(isInvite ? 'INVITE_CHANGED' : 'DESTINATION_CHANGED',
            `${isInvite ? 'invitation' : 'Party'} destination changed`);
        }
        const sourceCode = prior?.roomId || null;
        let sourceCandidate = sourceCode
          ? await store.getRoomByCode(sourceCode, client)
          : null;
        if (source && !sourceCandidate) {
          throw domainError('CONTROL_REVOKED', 'source Room is no longer available');
        }
        await store.lockTransfer({
          sourceRoomId: sourceCandidate?.id || null,
          targetCode: destination.roomCode,
          client,
        });
        if (sourceCandidate) sourceCandidate = await store.getRoomById(sourceCandidate.id, client);
        const admission = await store.admitMember({
          code: destination.roomCode,
          now: clock.now(),
          client,
          movingFromRoomId: sourceCandidate?.id || null,
          member: {
            id: credential.id,
            accountId: session.accountId,
            resumeHash: credential.hash,
            name: session.name,
            avatar: session.avatar,
          },
        });
        if (admission.expired) throw domainError('ROOM_EXPIRED', 'room has expired');
        let sourceStored = null;
        let sourceRemoval = null;
        if (sourceCode && sourceCode !== destination.roomCode && sourceCandidate) {
          const sourceMember = sourceCandidate.members.find(
            (member) => member.accountId === session.accountId,
          );
          if (!sourceMember || (source && sourceMember.id !== source.memberId)) {
            throw domainError('CONTROL_REVOKED', 'source Room membership changed');
          }
          const removed = await store.removeMember({
            roomId: sourceCandidate.id,
            memberId: sourceMember.id,
            now: clock.now(),
            actorAccountId: session.accountId,
            client,
          });
          if (!removed) throw domainError('CONTROL_REVOKED', 'source Room membership changed');
          sourceRemoval = { roomCode: sourceCandidate.code, memberId: sourceMember.id };
          sourceStored = await store.getRoomById(sourceCandidate.id, client);
        }
        await accept(session.accountId, destinationId, destination.roomCode, client);
        if (!connectionStillOwnsSource(connection, source)) {
          throw domainError('CONNECTION_CLOSED', 'room connection closed during destination change');
        }
        return { admission, sourceStored, sourceRemoval, destination };
      },
      async ({ admission, sourceStored, sourceRemoval, destination }, grant) => {
        const sourceRuntime = sourceRemoval
          ? rooms.get(sourceRemoval.roomCode)?.members.get(sourceRemoval.memberId) : null;
        if (sourceRuntime?.connection?.id === connection.id) {
          await withMediaLock(sourceRemoval.roomCode, sourceRemoval.memberId, () =>
            revokeMediaEventually(
              rooms.get(sourceRemoval.roomCode) || { id: sourceStored.id, code: sourceRemoval.roomCode },
              sourceRuntime,
            ));
        }
        if (controlConnections?.revokeOthersEventuallyAndWait) {
          await controlConnections.revokeOthersEventuallyAndWait(
            session.accountId, connection.id,
          );
        } else if (controlConnections?.revokeOthersAndWait) {
          await controlConnections.revokeOthersAndWait(session.accountId, connection.id);
        } else {
          controlConnections?.revokeOthers(session.accountId, connection.id);
        }
        const activeAtPublish = connectionStillOwnsSource(connection, source);
        if (!activeAtPublish) {
          connections.delete(connection.id);
          controlConnections?.unregister(connection.id);
        }
        let departed = null;
        if (sourceStored) departed = replaceRoom(sourceStored);
        const target = replaceRoom(admission.room);
        const targetMember = target.members.get(admission.member.id);
        if (activeAtPublish) {
          await attach(target, targetMember, connection, session, grant.revision, true);
        } else {
          targetMember.online = false;
          targetMember.connection = null;
          targetMember.sessionId = null;
          targetMember.controlRevision = null;
        }
        if (departed) {
          if (sourceRemoval) {
            handoffService.revokeContinuations({
              roomCode: sourceRemoval.roomCode,
              memberId: sourceRemoval.memberId,
            });
          }
          broadcast(departed);
          if (sourceRemoval) {
            await notifyGamePresenceSafely(
              departed, { id: sourceRemoval.memberId }, false, true,
            );
          }
          await reconcileExpiry(
            departed, clock.now() + graceMs, '[room-transfer-expiry]',
          );
        }
        broadcast(target);
        const targetEndpoint = {
          roomCode: target.code,
          memberId: targetMember.id,
          accountId: session.accountId,
          sessionId: session.sessionId,
          controlRevision: grant.revision,
        };
        let activeTarget = activeAtPublish
          ? currentActiveEndpoint(connection, targetEndpoint) : null;
        if (activeTarget) {
          await notifyGamePresenceSafely(activeTarget.room, activeTarget.member, true);
          activeTarget = currentActiveEndpoint(connection, targetEndpoint);
        }
        if (activeTarget) {
          connection.send({
            type: isInvite ? 'room.invite.accepted' : 'party.destination.followed',
            destinationId: destination.id,
            code: activeTarget.room.code,
            duplicate: admission.duplicate === true,
          });
        }
        const currentTarget = rooms.get(target.code) || target;
        const currentTargetMember = currentTarget.members.get(targetMember.id) || targetMember;
        return {
          snapshot: snapshot(currentTarget, currentTargetMember),
          resumeToken: null,
          duplicate: admission.duplicate === true,
          destinationId: destination.id,
          connected: Boolean(activeTarget),
        };
      },
    );
  }

  for (const stored of await store.loadActiveRooms()) {
    const room = hydrate(stored);
    rooms.set(room.code, room);
  }
  for (const persisted of await store.loadMediaRevocations()) {
    const obligation = {
      key: `${persisted.roomId}:${persisted.memberId}:${persisted.mediaEpoch}`,
      room: { id: persisted.roomId, code: persisted.roomCode || null },
      member: { id: persisted.memberId, mediaEpoch: persisted.mediaEpoch },
      accountId: persisted.accountId || null,
      expiresAt: persisted.expiresAt,
      revocationStartedAt: persisted.revocationStartedAt || sessionClock.now(),
      revocationPersisted: persisted.revocationStartedAt !== null,
      revocationPersistenceInFlight: null,
      providerRevoked: false,
      providerNotFound: false,
      attempts: 1,
      timer: null,
    };
    retainMediaRevocation(obligation);
    scheduleMediaRevocation(obligation);
  }
  for (const room of rooms.values()) {
    for (const member of room.members.values()) {
      if (hasPendingMediaRevocation(room, member)) member.mediaState = 'revocation-pending';
    }
  }
  for (const room of rooms.values()) {
    if (!room.currentGameSessionId) await armExpiry(room, room.expiresAt);
  }

  return {
    async create({ connection, session, name, visibility = 'private', takeover = false }) {
      if (!session?.accountId || !session?.sessionId) {
        throw domainError('AUTH_REQUIRED', 'login is required to create a room');
      }
      const roomName = normalizeName(name);
      const roomVisibility = normalizeVisibility(visibility);
      if (roomVisibility === 'public' && !allowPublicRooms) throw domainError('VISIBILITY_INVALID', 'public rooms require a host adapter');
      for (let attempt = 0; attempt < 20; attempt++) {
        const code = makeCode();
        const credential = newResumeCredential();
        try {
          const result = await transitionControl(
            session, connection, code, takeover, async (client) => {
              return store.createRoom({
                code,
                name: roomName,
                visibility: roomVisibility,
                hostAccountId: session.accountId,
                client,
                member: {
                  id: credential.id,
                  accountId: session.accountId,
                  resumeHash: credential.hash,
                  name: normalizeName(session.name, roomName),
                  avatar: session.avatar || null,
                  micRole: true,
                },
              });
            }, async (stored, grant) => {
              const room = replaceRoom(stored);
              const member = room.members.get(credential.id);
              await attach(room, member, connection, session, grant.revision,
                takeover || (grant.changed && grant.previous?.sessionId !== session.sessionId));
              broadcast(room);
              await notifyGamePresenceSafely(room, member, true);
              return { snapshot: snapshot(room, member), resumeToken: null };
            });
          return result;
        } catch (error) {
          if (error.code === 'ROOM_CODE_TAKEN') continue;
          throw error;
        }
      }
      throw domainError('ROOM_CODE_UNAVAILABLE', 'could not allocate a room code');
    },

    async join({
      connection, session, code, name, resumeToken, takeover = false, requireAuth = false,
    }) {
      const normalizedCode = String(code || '').trim().toUpperCase();
      if (!/^[A-Z]{4}$/.test(normalizedCode)) {
        throw domainError('ROOM_CODE_INVALID', 'room code must contain four letters');
      }
      if (requireAuth && !session?.accountId) {
        throw domainError('AUTH_REQUIRED', 'sign in again to recover this account member');
      }
      let room = rooms.get(normalizedCode);
      if (!room) {
        const stored = await store.getRoomByCode(normalizedCode);
        if (!stored) throw domainError('ROOM_NOT_FOUND', 'room does not exist');
        if (stored.status === 'expired') throw domainError('ROOM_EXPIRED', 'room has expired');
        room = replaceRoom(stored);
      }
      if (!session?.accountId && room.visibility === 'public') {
        throw domainError('AUTH_REQUIRED', 'login is required for public rooms');
      }
      const supplied = resumeCredential(resumeToken);
      const credential = supplied || newResumeCredential();
      try {
        const admit = async (client = null) => {
          return store.admitMember({
            code: normalizedCode,
            now: clock.now(),
            client,
            member: {
              id: credential.id,
              accountId: session?.accountId || null,
              resumeHash: credential.hash,
              name: normalizeName(session?.name || name, 'Guest'),
              avatar: session?.avatar || null,
            },
          });
        };
        const publish = async (result, grant = null) => {
          if (result.expired) return result;
          room = replaceRoom(result.room);
          const member = room.members.get(result.member.id);
          await attach(room, member, connection, session, grant?.revision || null,
            takeover || (grant?.changed && grant.previous?.sessionId !== session?.sessionId));
          broadcast(room);
          await notifyGamePresenceSafely(room, member, true);
          return {
            snapshot: snapshot(room, member),
            resumeToken: session?.accountId ? null : credential.token,
            duplicate: result.duplicate,
          };
        };
        const result = session?.accountId
          ? await transitionControl(
            session, connection, normalizedCode, takeover, admit, publish,
            (admission) => !admission.expired,
          )
          : await publish(await admit());
        if (result.expired) {
          evictExpiredRoom(normalizedCode);
          throw domainError('ROOM_EXPIRED', 'room has expired');
        }
        return result;
      } catch (error) {
        throw error;
      }
    },

    async sendChat(connectionId, text) {
      const { room, member } = connectionMember(connectionId);
      return runWithMemberControl(room, member, async () => {
        const message = String(text || '').trim().slice(0, 400);
        if (!message) throw domainError('CHAT_EMPTY', 'chat message is empty');
        const now = clock.now();
        const recent = member.chatTimes.filter((at) => now - at < 10_000);
        if (recent.length >= 20) throw domainError('CHAT_RATE_LIMIT', 'chat rate exceeded');
        const event = {
          type: 'room.chat',
          roomId: room.code,
          message: {
            id: randomUUID(),
            at: now,
            memberId: member.id,
            from: member.name,
            avatar: member.avatar,
            text: message,
          },
        };
        return { event, now, recent };
      }, ({ event, now, recent }) => {
        member.chatTimes = recent;
        member.chatTimes.push(now);
        broadcast(room, () => event);
        return event;
      });
    },

    async setVisibility(connectionId, visibility) {
      const current = connectionMember(connectionId);
      const { room } = current;
      const { member } = current;
      const next = normalizeVisibility(visibility);
      if (next === 'public' && !allowPublicRooms) throw domainError('VISIBILITY_INVALID', 'public rooms require a host adapter');
      return runWithMemberControl(room, member, async (client) => {
        if (!member.accountId || member.accountId !== room.hostAccountId) {
          throw domainError('HOST_REQUIRED', 'only the Room Host can change visibility');
        }
        const changed = await store.setVisibility({
          roomId: room.id,
          visibility: next,
          now: clock.now(),
          actorAccountId: member.accountId,
          client,
        });
        if (!changed) throw domainError('HOST_REQUIRED', 'only the Room Host can change visibility');
        return store.getRoomById(room.id, client);
      }, (stored) => {
        const updated = replaceRoom(stored);
        broadcast(updated);
        return snapshot(updated, updated.members.get(member.id));
      });
    },

    async setMicRole(connectionId, targetMemberId, enabled) {
      const { room, member } = connectionMember(connectionId);
      const targetId = String(targetMemberId || '');
      let releaseMedia = null;
      try {
        return await runWithMemberControl(room, member, async (client) => {
          if (!member.accountId || member.accountId !== room.hostAccountId) {
            throw domainError('HOST_REQUIRED', 'only the Room Host can manage microphone roles');
          }
          releaseMedia = await acquireMediaLock(room.code, targetId);
          const target = room.members.get(targetId);
          if (!target) throw domainError('MEMBER_NOT_FOUND', 'member does not exist');
          const next = enabled === true;
          if (target.micRole !== next) await revokeMedia(room, target);
          await store.setMicRole({
            roomId: room.id,
            memberId: targetId,
            enabled: next,
            now: clock.now(),
            actorAccountId: member.accountId,
            client,
          });
          return store.getRoomById(room.id, client);
        }, (stored) => {
          const updated = replaceRoom(stored);
          const target = updated.members.get(targetId);
          if (target) {
            target.mediaState = hasPendingMediaRevocation(updated, target)
              ? 'revocation-pending' : 'not-connected';
          }
          broadcast(updated);
          return snapshot(updated, updated.members.get(member.id));
        });
      } finally {
        releaseMedia?.();
      }
    },

    async createPartyDestination(connectionId, createInvitation) {
      if (typeof createInvitation !== 'function') {
        throw new TypeError('Party destination creator is required');
      }
      const { room, member } = connectionMember(connectionId);
      if (!member.accountId) throw domainError('AUTH_REQUIRED', 'login is required for Party actions');
      return runWithMemberControl(room, member, async (client) => createInvitation({
        accountId: member.accountId,
        room: { code: room.code, name: room.name, visibility: room.visibility },
      }, client));
    },

    async followPartyDestination(connectionId, destinationId, authorization) {
      const current = connectionMember(connectionId);
      const sourceRoom = current.room;
      const sourceMember = current.member;
      if (!sourceMember.accountId || !sourceMember.sessionId || !sourceMember.controlRevision) {
        throw domainError('AUTH_REQUIRED', 'login is required to follow a Party destination');
      }
      return transitionAuthorizedDestination({
        connection: sourceMember.connection,
        session: {
          accountId: sourceMember.accountId,
          sessionId: sourceMember.sessionId,
          name: sourceMember.name,
          avatar: sourceMember.avatar,
        },
        destinationId,
        takeover: true,
        source: {
          roomCode: sourceRoom.code,
          memberId: sourceMember.id,
          controlRevision: sourceMember.controlRevision,
        },
      }, authorization);
    },

    async followPartyDestinationFromSession({
      connection, session, destinationId, takeover = false,
    }, authorization) {
      return transitionAuthorizedDestination({
        connection, session, destinationId, takeover, source: null,
      }, authorization);
    },

    async createPlatformInvite(connectionId, createInvitation) {
      if (typeof createInvitation !== 'function') {
        throw new TypeError('platform invitation creator is required');
      }
      const { room, member } = connectionMember(connectionId);
      if (!member.accountId) throw domainError('AUTH_REQUIRED', 'login is required to create an invitation');
      return runWithMemberControl(room, member, async (client) => createInvitation({
        accountId: member.accountId,
        room: { code: room.code, name: room.name, visibility: room.visibility },
      }, client));
    },

    async acceptPlatformInvite(connectionId, token, authorization) {
      const current = connectionMember(connectionId);
      const sourceRoom = current.room;
      const sourceMember = current.member;
      if (!sourceMember.accountId || !sourceMember.sessionId || !sourceMember.controlRevision) {
        throw domainError('AUTH_REQUIRED', 'login is required to accept an invitation');
      }
      return transitionAuthorizedDestination({
        connection: sourceMember.connection,
        session: {
          accountId: sourceMember.accountId,
          sessionId: sourceMember.sessionId,
          name: sourceMember.name,
          avatar: sourceMember.avatar,
        },
        destinationId: token,
        takeover: true,
        source: {
          roomCode: sourceRoom.code,
          memberId: sourceMember.id,
          controlRevision: sourceMember.controlRevision,
        },
      }, { ...authorization, kind: 'invite' });
    },

    async acceptPlatformInviteFromSession({
      connection, session, token, takeover = false,
    }, authorization) {
      return transitionAuthorizedDestination({
        connection, session, destinationId: token, takeover, source: null,
      }, { ...authorization, kind: 'invite' });
    },

    async leave(connectionId) {
      const { room, member } = connectionMember(connectionId);
      let releaseMedia = null;
      try {
        const departed = await runWithMemberControl(room, member, async (client) => {
          releaseMedia = await acquireMediaLock(room.code, member.id);
          await revokeMedia(room, member);
          const removed = await store.removeMember({
            roomId: room.id,
            memberId: member.id,
            now: clock.now(),
            actorAccountId: member.accountId,
            client,
          });
          if (!removed) throw domainError('MEMBER_NOT_FOUND', 'member does not exist');
          if (member.accountId) {
            const released = await accountStore.releaseControl({
              accountId: member.accountId,
              sessionId: member.sessionId,
              roomId: room.code,
              revision: member.controlRevision,
              client,
            });
            if (!released) throw domainError('CONTROL_REVOKED', 'room control was revoked');
          }
          return store.getRoomById(room.id, client);
        }, (stored) => {
          clearSessionExpiry(member);
          handoffService.revokeContinuations({ roomCode: room.code, memberId: member.id });
          connections.delete(connectionId);
          controlConnections?.unregister(connectionId);
          member.online = false;
          member.connection = null;
          member.sessionId = null;
          member.sessionExpiresAt = null;
          member.controlRevision = null;
          return replaceRoom(stored);
        });
        const current = rooms.get(room.code) || departed;
        broadcast(current);
        await notifyGamePresenceSafely(current, member, false, true);
        await armExpiry(current);
        return { type: 'room.left', code: room.code };
      } finally {
        releaseMedia?.();
      }
    },

    async disconnect(connectionId) {
      const location = connections.get(connectionId);
      if (!location) return false;
      const room = rooms.get(location.roomCode);
      const member = room?.members.get(location.memberId);
      if (!room || !member || member.connection?.id !== connectionId) return false;
      disconnectingConnections.add(connectionId);
      try {
        await withMediaLock(room.code, member.id, async () => {
          const currentRoom = rooms.get(location.roomCode);
          const currentMember = currentRoom?.members.get(location.memberId);
          if (!currentRoom || !currentMember
              || currentMember.connection?.id !== connectionId) return;
          await revokeMediaEventually(currentRoom, currentMember);
          detachMember(currentRoom, currentMember, connectionId);
          broadcast(currentRoom);
          await notifyGamePresenceSafely(currentRoom, currentMember, false);
        });
        return true;
      } finally {
        disconnectingConnections.delete(connectionId);
      }
    },

    async authorizeMedia(connectionId) {
      const { room, member } = connectionMember(connectionId);
      return runWithMemberControl(room, member, async () => {
        return withMediaLock(room.code, member.id, async () => {
          const current = connectionMember(connectionId);
          if (hasPendingMediaRevocation(current.room, current.member)) {
            current.member.mediaState = 'revocation-pending';
            throw domainError('MEDIA_REVOKE_PENDING',
              'previous voice access is still being removed');
          }
          const authorization = await mediaService.issue(current);
          const expiresAt = Number(authorization.expiresAt);
          if (!Number.isFinite(expiresAt) || expiresAt <= sessionClock.now()) {
            throw domainError('MEDIA_UNAVAILABLE', 'room voice authorization has already expired');
          }
          await store.saveMediaAuthority({
            roomId: current.room.id,
            memberId: current.member.id,
            accountId: current.member.accountId || null,
            mediaEpoch: current.member.mediaEpoch,
            expiresAt,
            now: sessionClock.now(),
          });
          current.member.mediaAuthorized = true;
          current.member.mediaExpiresAt = expiresAt;
          return {
            type: 'room.media.authorized',
            ...authorization,
          };
        });
      });
    },

    async reportMediaState(connectionId, state) {
      const allowed = new Set([
        'not-connected', 'authorizing', 'connecting', 'connected', 'receiving',
        'playback-blocked', 'microphone-on', 'microphone-off', 'recovering', 'degraded',
      ]);
      if (!allowed.has(state)) throw domainError('MEDIA_STATE_INVALID', 'invalid media state');
      const initial = connectionMember(connectionId);
      return runWithMemberControl(initial.room, initial.member, async () => {
        return withMediaLock(initial.room.code, initial.member.id, async () => {
          const { room, member } = connectionMember(connectionId);
          if (hasPendingMediaRevocation(room, member)) {
            member.mediaState = 'revocation-pending';
            member.speaking = false;
            throw domainError('MEDIA_REVOKE_PENDING',
              'previous voice access is still being removed');
          }
          if (['microphone-on', 'microphone-off'].includes(state) && !member.micRole) {
            throw domainError('MIC_ROLE_REQUIRED', 'a microphone role is required to publish');
          }
          const speakingChanged = state !== 'microphone-on' && member.speaking === true;
          if (speakingChanged) member.speaking = false;
          if (member.mediaState !== state || speakingChanged) {
            member.mediaState = state;
            broadcast(room);
          }
          return snapshot(room, member);
        });
      });
    },

    async reportSpeaking(connectionId, speaking) {
      const initial = connectionMember(connectionId);
      return runWithMemberControl(initial.room, initial.member, async () => {
        return withMediaLock(initial.room.code, initial.member.id, async () => {
          const { room, member } = connectionMember(connectionId);
          const next = speaking === true;
          if (next && !member.micRole) {
            throw domainError('MIC_ROLE_REQUIRED', 'a microphone role is required to speak');
          }
          if (next && member.mediaState !== 'microphone-on') {
            throw domainError('MEDIA_STATE_INVALID', 'the microphone must be on to report speaking');
          }
          if (member.speaking !== next) {
            member.speaking = next;
            broadcast(room);
          }
          return snapshot(room, member);
        });
      });
    },

    async issueHandoff(connectionId) {
      const { room, member } = connectionMember(connectionId);
      return runWithMemberControl(room, member, async () => {
        if (!member.accountId || !member.sessionId || !member.controlRevision) {
          throw domainError('AUTH_REQUIRED', 'an authenticated RoomMember is required');
        }
        return {
          type: 'room.handoff.issued',
          ...handoffService.issue({
            roomCode: room.code,
            memberId: member.id,
            accountId: member.accountId,
            sessionId: member.sessionId,
            sessionExpiresAt: member.sessionExpiresAt,
          }),
        };
      });
    },

    async joinHandoff({ connection, token, attemptId, takeover = false }) {
      if (!takeover) {
        throw domainError('HANDOFF_CONFIRM_REQUIRED', 'browser handoff requires explicit takeover');
      }
      const handoff = handoffService.consume(token, attemptId);
      if (handoff.reconcile) {
        try {
          const result = await reconcileHandoff(connection, handoff);
          handoffService.complete(handoff.id, handoff.controlRevision);
          return result;
        } catch (error) {
          handoffService.fail(handoff.id);
          throw error;
        }
      }
      let room = rooms.get(handoff.roomCode);
      if (!room) {
        const stored = await store.getRoomByCode(handoff.roomCode);
        if (!stored || stored.status === 'expired') {
          throw domainError('ROOM_NOT_FOUND', 'room does not exist');
        }
        room = replaceRoom(stored);
      }
      const current = room.members.get(handoff.memberId);
      if (!current || current.accountId !== handoff.accountId) {
        throw domainError('HANDOFF_INVALID', 'browser handoff member is no longer valid');
      }
      const session = {
        accountId: handoff.accountId,
        sessionId: handoff.sessionId,
        expiresAt: handoff.sessionExpiresAt,
        name: current.name,
        avatar: current.avatar,
      };
      try {
        return await transitionControl(
          session, connection, room.code, true, async (client) => {
            handoffService.assertCurrent(handoff.id);
            const stored = await store.getRoomById(room.id, client);
            const storedMember = stored?.members?.find((entry) => entry.id === handoff.memberId);
            if (!storedMember || storedMember.accountId !== handoff.accountId) {
              throw domainError('HANDOFF_INVALID', 'browser handoff member is no longer valid');
            }
            return stored;
          }, async (stored, grant) => {
            room = replaceRoom(stored);
            const member = room.members.get(handoff.memberId);
            handoffService.revokeContinuations({ accountId: handoff.accountId });
            await attach(room, member, connection, session, grant.revision, true, true);
            const continuation = handoffService.issueContinuation({
              ...handoff,
              controlRevision: grant.revision,
            });
            handoffService.complete(handoff.id, grant.revision, continuation);
            broadcast(room);
            return {
              snapshot: snapshot(room, member),
              resumeToken: null,
              handoff: true,
              handoffResumeToken: continuation.token,
              handoffResumeExpiresAt: continuation.expiresAt,
            };
          },
        );
      } catch (error) {
        handoffService.fail(handoff.id);
        throw error;
      }
    },

    async resumeHandoff({ connection, token, attemptId }) {
      const continuation = handoffService.reserveContinuation(token, attemptId);
      try {
        let room = rooms.get(continuation.roomCode);
        if (!room) {
          const stored = await store.getRoomByCode(continuation.roomCode);
          if (!stored || stored.status === 'expired') {
            throw domainError('ROOM_NOT_FOUND', 'room does not exist');
          }
          room = replaceRoom(stored);
        }
        const current = room.members.get(continuation.memberId);
        if (!current || current.accountId !== continuation.accountId) {
          throw domainError('HANDOFF_INVALID', 'browser handoff member is no longer valid');
        }
        if (current.connection) {
          throw domainError(
            disconnectingConnections.has(current.connection.id)
              ? 'HANDOFF_IN_PROGRESS' : 'TAKEOVER_REQUIRED',
            disconnectingConnections.has(current.connection.id)
              ? 'browser handoff recovery is waiting for media cleanup'
              : 'browser handoff control is still active',
          );
        }
        const session = {
          accountId: continuation.accountId,
          sessionId: continuation.sessionId,
          expiresAt: continuation.sessionExpiresAt,
          name: current.name,
          avatar: current.avatar,
        };
        return await accountStore.runWithControl({
          accountId: continuation.accountId,
          sessionId: continuation.sessionId,
          roomId: room.code,
          revision: continuation.controlRevision,
        }, async (client) => {
          const stored = await store.getRoomById(room.id, client);
          const storedMember = stored?.members?.find(
            (entry) => entry.id === continuation.memberId,
          );
          if (!storedMember || storedMember.accountId !== continuation.accountId) {
            throw domainError('HANDOFF_INVALID', 'browser handoff member is no longer valid');
          }
          return stored;
        }, async (stored) => {
          room = replaceRoom(stored);
          const member = room.members.get(continuation.memberId);
          if (member.connection) {
            const cleaning = disconnectingConnections.has(member.connection.id);
            throw domainError(cleaning ? 'HANDOFF_IN_PROGRESS' : 'TAKEOVER_REQUIRED',
              cleaning ? 'browser handoff recovery is waiting for media cleanup'
                : 'browser handoff control is still active');
          }
          await attach(
            room, member, connection, session, continuation.controlRevision, false, true,
          );
          const next = continuation.reconcile
            ? continuation.next : handoffService.rotateContinuation(continuation.id);
          if (!next?.token) {
            throw domainError('HANDOFF_INVALID', 'browser handoff receipt is no longer valid');
          }
          if (continuation.reconcile) {
            handoffService.releaseContinuation(continuation.id);
          }
          broadcast(room);
          return {
            snapshot: snapshot(room, member),
            resumeToken: null,
            handoff: true,
            handoffResumeToken: next.token,
            handoffResumeExpiresAt: next.expiresAt,
          };
        });
      } catch (error) {
        handoffService.releaseContinuation(continuation.id);
        if (error.code === 'CONTROL_REVOKED') {
          throw domainError('HANDOFF_INVALID', 'browser handoff control is no longer valid');
        }
        throw error;
      }
    },

    snapshot(connectionId) {
      const { room, member } = connectionMember(connectionId);
      return snapshot(room, member);
    },

    revokeSession(sessionId) {
      handoffService.revokeContinuations({ sessionId });
      return controlConnections?.revokeSession(sessionId);
    },

    lobby(session) {
      if (!session?.accountId) throw domainError('AUTH_REQUIRED', 'login is required for the lobby');
      return {
        protocolVersion: ROOM_PROTOCOL_VERSION,
        limits: ROOM_LIMITS,
        rooms: projectLobby(rooms.values()),
      };
    },

    async setGameSession(roomCode, gameSessionId) {
      const room = rooms.get(String(roomCode || '').toUpperCase());
      if (!room) throw domainError('ROOM_NOT_FOUND', 'room does not exist');
      await store.setGameSession({ roomId: room.id, gameSessionId, now: clock.now() });
      const next = replaceRoom(await store.getRoomById(room.id));
      if (next.currentGameSessionId) cancelExpiry(next);
      else await armExpiry(next);
      broadcast(next);
      return next;
    },

    async runGameCommand(connectionId, work) {
      if (typeof work !== 'function') throw new TypeError('game command callback is required');
      const { room, member } = connectionMember(connectionId);
      return runWithMemberControl(room, member, async () => {
        return work(gameRoom(room, member));
      });
    },

    async gameRoster(roomCode) {
      const code = String(roomCode || '').toUpperCase();
      let room = rooms.get(code);
      if (!room) {
        const stored = await store.getRoomByCode(code);
        if (!stored || stored.status !== 'active') {
          throw domainError('ROOM_NOT_FOUND', 'room does not exist');
        }
        room = replaceRoom(stored);
      }
      return gameRoom(room);
    },

    sendGameEvent(roomCode, memberId, event) {
      const room = rooms.get(String(roomCode || '').toUpperCase());
      const member = room?.members.get(String(memberId || ''));
      if (!member?.online || !member.connection) return false;
      member.connection.send(event);
      return true;
    },

    async syncGameSession(roomCode) {
      const code = String(roomCode || '').toUpperCase();
      const current = rooms.get(code);
      if (!current) throw domainError('ROOM_NOT_FOUND', 'room does not exist');
      const stored = await store.getRoomById(current.id);
      if (!stored) throw domainError('ROOM_NOT_FOUND', 'room does not exist');
      const next = replaceRoom(stored);
      if (next.currentGameSessionId) cancelExpiry(next);
      else await armExpiry(next);
      broadcast(next);
      return gameRoom(next);
    },

    setGamePresenceListener(listener) {
      if (listener !== null && typeof listener !== 'function') {
        throw new TypeError('game presence listener must be a function');
      }
      gamePresenceListener = listener;
    },

    async sweepExpired() {
      return expireDue();
    },

    inspect(code) {
      return rooms.get(String(code || '').toUpperCase()) || null;
    },

    close() {
      if (closePromise) return closePromise;
      closePromise = (async () => {
        closing = true;
        const deadline = Date.now() + closeDrainTimeoutMs;
        try {
          for (const obligation of pendingMediaRevocations.values()) {
            if (obligation.timer) sessionClock.clearTimeout(obligation.timer);
          }
          const revocations = [];
          for (const room of rooms.values()) {
            if (room.expiryTimer) clock.clearTimeout(room.expiryTimer);
            for (const member of room.members.values()) {
              clearSessionExpiry(member);
              const connection = member.connection;
              if (!member.online || !connection) continue;
              revocations.push(withMediaLock(room.code, member.id, async () => {
                const currentRoom = rooms.get(room.code);
                const currentMember = currentRoom?.members.get(member.id);
                if (closed || !currentRoom || currentMember !== member) return;
                await revokeMediaEventually(currentRoom, currentMember);
              }));
              detachMember(room, member, connection.id);
              connection.close();
            }
          }
          await settleWithin(revocations, deadline - Date.now());
          await drainMediaRevocationsForClose(deadline);
          closed = true;
          pendingMediaRevocations.clear();
          disconnectingConnections.clear();
          connections.clear();
          const storeClose = Promise.resolve().then(() => store.close());
          await settleWithin([storeClose], deadline - Date.now());
        } finally {
          closing = false;
        }
      })();
      return closePromise;
    },
  };
}
