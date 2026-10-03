// MF04 public /room-ws demotion race and media frequency guard
// node dev/room-media-race-test.mjs

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Pool } from 'pg';
import { openAccountStore, migrateAccounts } from '../server/auth/account-store.mjs';
import { createControlConnections } from '../server/auth/control-connections.mjs';
import { openRoomDirectory } from '../server/room/room.mjs';
import {
  createRoomTransport, ROOM_MEDIA_COMMAND_LIMIT, ROOM_SPEAKING_COMMAND_LIMIT,
} from '../server/room/room-transport.mjs';
import { openRoomStore } from '../server/room/room-store.mjs';
import { startTemporaryPostgres } from './room-postgres-helper.mjs';

const PORT = 8553;
const postgres = await startTemporaryPostgres('worlddream-room-media-race');
const pool = new Pool({ connectionString: postgres.connectionString, max: 12 });
await migrateAccounts(pool);
const accountStore = await openAccountStore({ pool });
const roomStore = await openRoomStore({ pool, migrate: true });
const sessions = new Map();
const revocations = [];
const activeMedia = new Set();
const activeMediaEpochs = new Set();
const issuedMediaEpochs = [];
let roleGate = null;
let revokeGate = null;
let revokeOutage = false;
let revokeNotFound = false;
let revokeLostAckFor = null;
let failRevocationSaveFor = null;
let revocationSaveGate = null;
let sessionNow = Date.now();
const sessionTimers = [];

const delayedStore = {
  ...roomStore,
  async saveMediaRevocation(args) {
    if (revocationSaveGate?.memberId === args.memberId) {
      const gate = revocationSaveGate;
      gate.reached();
      await gate.releasePromise;
      if (revocationSaveGate === gate) revocationSaveGate = null;
    }
    if (failRevocationSaveFor === args.memberId) {
      failRevocationSaveFor = null;
      throw Object.assign(new Error('controlled transient cutoff persistence failure'), {
        code: '08006',
      });
    }
    return roomStore.saveMediaRevocation(args);
  },
  async setMicRole(args) {
    if (roleGate) {
      roleGate.reached();
      await roleGate.releasePromise;
      roleGate = null;
    }
    return roomStore.setMicRole(args);
  },
};
const mediaService = {
  available: true,
  provider: 'livekit',
  async issue({ member }) {
    activeMedia.add(member.id);
    activeMediaEpochs.add(`${member.id}:${member.mediaEpoch}`);
    issuedMediaEpochs.push(member.mediaEpoch);
    return {
      provider: 'livekit',
      serverUrl: 'wss://fixture.livekit.cloud',
      participantToken: member.mediaEpoch,
      canPublish: member.micRole === true,
      expiresAt: Date.now() + 60_000,
    };
  },
  async revoke({ member }) {
    revocations.push(member.mediaEpoch);
    if (revokeOutage) {
      throw Object.assign(new Error('controlled provider outage'), {
        code: 'MEDIA_REVOKE_FAILED',
      });
    }
    if (revokeNotFound) {
      throw Object.assign(new Error('controlled participant absence'), {
        code: 'MEDIA_REVOKE_FAILED', providerNotFound: true,
      });
    }
    if (revokeGate?.memberId === member.id) {
      revokeGate.reached();
      await revokeGate.releasePromise;
    }
    const authorityKey = `${member.id}:${member.mediaEpoch}`;
    if (revokeLostAckFor === authorityKey) {
      revokeLostAckFor = null;
      activeMediaEpochs.delete(authorityKey);
      revokeNotFound = true;
      throw Object.assign(new Error('controlled provider acknowledgement loss'), {
        code: 'MEDIA_REVOKE_FAILED',
      });
    }
    activeMediaEpochs.delete(`${member.id}:${member.mediaEpoch}`);
    if (![...activeMediaEpochs].some((entry) => entry.startsWith(`${member.id}:`))) {
      activeMedia.delete(member.id);
    }
  },
};
const directoryOptions = {
  store: delayedStore,
  accountStore,
  mediaService,
  sessionClock: {
    now: () => sessionNow,
    setTimeout(fn, delay) {
      const timer = { fn, at: sessionNow + delay, cleared: false, fired: false };
      sessionTimers.push(timer);
      return timer;
    },
    clearTimeout(timer) { if (timer) timer.cleared = true; },
  },
};
let directory = await openRoomDirectory({ allowPublicRooms: true,
  ...directoryOptions, controlConnections: createControlConnections(),
});
const transport = createRoomTransport({
  directory,
  sessionForRequest(req) {
    const who = new URL(req.url, 'http://worlddream.test').searchParams.get('who');
    return sessions.get(who) || null;
  },
});
const server = createServer((_req, res) => { res.writeHead(404); res.end(); });
server.on('upgrade', (req, socket) => transport.handleUpgrade(req, socket));

function deferred() {
  let reached;
  let release;
  return {
    reachedPromise: new Promise((resolve) => { reached = resolve; }),
    releasePromise: new Promise((resolve) => { release = resolve; }),
    reached,
    release,
  };
}

let directConnectionId = 0;
function directConnection(label) {
  const value = {
    id: `direct-${label}-${++directConnectionId}`,
    events: [], closed: false,
    send(event) { value.events.push(structuredClone(event)); },
    close() { value.closed = true; },
  };
  return value;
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

async function connect(who, intent, { awaitReady = true } = {}) {
  const socket = new WebSocket(`ws://127.0.0.1:${PORT}/room-ws?who=${who}`);
  const messages = [];
  const waiters = new Set();
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    messages.push(message);
    for (const waiter of waiters) {
      if (!waiter.predicate(message)) continue;
      waiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    }
  });
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  const waitFor = (predicate, label, timeoutMs = 8_000) => {
    const found = messages.find(predicate);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, timer: null };
      waiter.timer = setTimeout(() => {
        waiters.delete(waiter);
        reject(new Error(`timeout: ${label}`));
      }, timeoutMs);
      waiters.add(waiter);
    });
  };
  socket.send(JSON.stringify(intent));
  const client = {
    socket, messages, waitFor,
    send(type, fields = {}) { socket.send(JSON.stringify({ type, ...fields })); },
  };
  client.ready = waitFor((message) => message.type === 'room.ready', `${who} ready`);
  if (awaitReady) await client.ready;
  return client;
}

async function fireSessionTimers(through) {
  sessionNow = through;
  for (const timer of sessionTimers.filter(
    (entry) => !entry.cleared && !entry.fired && entry.at <= sessionNow,
  )) {
    timer.fired = true;
    timer.fn();
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
}

try {
  sessions.set('host', await account('RaceHost'));
  sessions.set('listener', await account('RaceListener'));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(PORT, '127.0.0.1', resolve);
  });

  const host = await connect('host', {
    type: 'room.create', name: 'Public media race', visibility: 'private',
  });
  const code = host.messages.find((message) => message.type === 'room.ready').code;
  const listener = await connect('listener', { type: 'room.join', code });
  const listenerSnapshot = listener.messages.find((message) => message.type === 'room.snapshot');
  const listenerId = listenerSnapshot.you.memberId;

  host.send('room.mic-role.set', { memberId: listenerId, enabled: true });
  await listener.waitFor((message) => message.type === 'room.snapshot'
    && message.room.members.find((member) => member.id === listenerId)?.micRole === true,
  'listener receives mic role');
  listener.send('room.media.authorize', { requestId: 'before-demotion' });
  const before = await listener.waitFor(
    (message) => message.requestId === 'before-demotion', 'publish grant before demotion',
  );
  assert.equal(before.canPublish, true);

  roleGate = deferred();
  host.send('room.mic-role.set', { memberId: listenerId, enabled: false });
  await roleGate.reachedPromise;
  listener.send('room.media.authorize', { requestId: 'during-demotion' });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(listener.messages.some(
    (message) => message.requestId === 'during-demotion'), false,
  'authorization must wait until demotion commits and publishes');
  roleGate.release();
  const raced = await listener.waitFor(
    (message) => message.requestId === 'during-demotion', 'authorization after demotion',
  );
  assert.equal(raced.canPublish, false);
  assert.notEqual(raced.participantToken, before.participantToken);
  assert.ok(revocations.includes(before.participantToken));

  const revisionBeforeRegrant = listener.messages.filter(
    (message) => message.type === 'room.snapshot',
  ).at(-1).room.revision;
  host.send('room.mic-role.set', { memberId: listenerId, enabled: true });
  await listener.waitFor((message) => message.type === 'room.snapshot'
    && message.room.revision > revisionBeforeRegrant
    && message.room.members.find((member) => member.id === listenerId)?.micRole === true,
  'listener regains mic role');
  const reportGate = deferred();
  const runWithControl = accountStore.runWithControl.bind(accountStore);
  let gateReport = true;
  accountStore.runWithControl = async (args, ...callbacks) => {
    if (gateReport && args.accountId === sessions.get('listener').accountId) {
      gateReport = false;
      reportGate.reached();
      await reportGate.releasePromise;
    }
    return runWithControl(args, ...callbacks);
  };
  listener.send('room.media.state', { state: 'microphone-on', requestId: 'stale-report' });
  await reportGate.reachedPromise;
  const revisionBeforeReportDemotion = listener.messages.filter(
    (message) => message.type === 'room.snapshot',
  ).at(-1).room.revision;
  host.send('room.mic-role.set', { memberId: listenerId, enabled: false });
  await listener.waitFor((message) => message.type === 'room.snapshot'
    && message.room.revision > revisionBeforeReportDemotion
    && message.room.members.find((member) => member.id === listenerId)?.micRole === false,
  'demotion completes while stale report waits');
  const messagesAfterDemotion = listener.messages.length;
  reportGate.release();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(listener.messages.slice(messagesAfterDemotion).some(
    (message) => message.type === 'room.snapshot'
    && message.room.members.find((member) => member.id === listenerId)?.mediaState
      === 'microphone-on'), false, 'stale microphone state must never be broadcast');
  const rejectedReport = await listener.waitFor(
    (message) => message.type === 'room.error' && message.requestId === 'stale-report',
    'stale microphone state is rejected',
  );
  assert.equal(rejectedReport.code, 'MIC_ROLE_REQUIRED');
  accountStore.runWithControl = runWithControl;

  sessions.set('target-owner', await account('TargetOwner'));
  const targetOwner = await connect('target-owner', {
    type: 'room.create', name: 'Target room', visibility: 'private',
  });
  const targetCode = targetOwner.messages.find((message) => message.type === 'room.ready').code;
  const revisionBeforeMoveSpeaking = host.messages.filter(
    (message) => message.type === 'room.snapshot',
  ).at(-1).room.revision;
  host.send('room.mic-role.set', { memberId: listenerId, enabled: true });
  await host.waitFor((message) => message.type === 'room.snapshot'
    && message.room.revision > revisionBeforeMoveSpeaking
    && message.room.members.find((member) => member.id === listenerId)?.micRole === true,
  'source member regains mic role before moving Rooms');
  listener.send('room.media.state', { state: 'microphone-on' });
  await host.waitFor((message) => message.type === 'room.snapshot'
    && message.room.members.find((member) => member.id === listenerId)?.mediaState
      === 'microphone-on', 'source microphone becomes active before moving Rooms');
  listener.send('room.media.speaking', { speaking: true });
  await host.waitFor((message) => message.type === 'room.snapshot'
    && message.room.members.find((member) => member.id === listenerId)?.speaking === true,
  'source speaking projection becomes active before moving Rooms');
  listener.send('room.media.authorize', { requestId: 'source-active' });
  await listener.waitFor((message) => message.requestId === 'source-active', 'source media active');
  assert.ok(activeMedia.has(listenerId));
  const removalGate = deferred();
  revokeGate = { ...removalGate, memberId: listenerId };
  const replacement = await connect('listener', {
    type: 'room.join', code: targetCode, takeover: true,
  }, { awaitReady: false });
  await removalGate.reachedPromise;
  const earlyReady = await Promise.race([
    replacement.ready.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 150)),
  ]);
  assert.equal(earlyReady, false,
    'target room must not become ready before source media revocation finishes');
  assert.ok(activeMedia.has(listenerId));
  removalGate.release();
  await replacement.ready;
  revokeGate = null;
  assert.equal(activeMedia.has(listenerId), false);
  assert.equal(host.messages.filter((message) => message.type === 'room.snapshot').at(-1)
    .room.members.find((member) => member.id === listenerId)?.speaking, undefined,
  'moving Rooms clears the source speaking projection');
  replacement.send('room.media.authorize', { requestId: 'target-authorized' });
  await replacement.waitFor(
    (message) => message.requestId === 'target-authorized', 'target media after cutoff',
  );

  const retainedSession = await account('RetainedOnRevokeFailure');
  sessions.set('retained', retainedSession);
  const retained = await connect('retained', {
    type: 'room.create', name: 'Retained source', visibility: 'private',
  });
  const retainedSnapshot = retained.messages.find((message) => message.type === 'room.snapshot');
  const retainedId = retainedSnapshot.you.memberId;
  retained.send('room.media.authorize', { requestId: 'retained-active' });
  await retained.waitFor((message) => message.requestId === 'retained-active',
    'retained source media active');
  revokeOutage = true;
  const failedReplacement = await connect('retained', {
    type: 'room.join', code: targetCode, takeover: true,
  }, { awaitReady: false });
  void failedReplacement.ready.catch(() => {});
  const failedTakeover = await failedReplacement.waitFor(
    (message) => message.type === 'room.error' && message.code === 'MEDIA_REVOKE_FAILED',
    'provider failure rejects target takeover',
  );
  assert.equal(failedTakeover.code, 'MEDIA_REVOKE_FAILED');
  assert.equal(retained.socket.readyState, WebSocket.OPEN,
    'failed provider cutoff preserves the old control endpoint');
  assert.ok(activeMedia.has(retainedId));
  retained.send('room.chat.send', { text: 'old endpoint remains authoritative' });
  await retained.waitFor((message) => message.type === 'room.chat'
    && message.message.text === 'old endpoint remains authoritative',
  'old endpoint remains usable after failed takeover');
  revokeOutage = false;

  const expiringSession = await account('ExpiringProviderOutage', 5_000);
  sessions.set('expiring', expiringSession);
  const expiring = await connect('expiring', { type: 'room.join', code });
  const expiringSnapshot = expiring.messages.find((message) => message.type === 'room.snapshot');
  const expiringId = expiringSnapshot.you.memberId;
  for (const enabled of [true, false, true]) {
    const revision = host.messages.filter((message) => message.type === 'room.snapshot').at(-1)
      .room.revision;
    host.send('room.mic-role.set', { memberId: expiringId, enabled });
    await host.waitFor((message) => message.type === 'room.snapshot'
      && message.room.revision > revision
      && message.room.members.find((member) => member.id === expiringId)?.micRole === enabled,
    `expiring member role becomes ${enabled}`);
  }
  expiring.send('room.media.authorize', { requestId: 'expiring-active' });
  await expiring.waitFor((message) => message.requestId === 'expiring-active',
    'expiring media active');
  assert.ok(activeMedia.has(expiringId));
  revokeOutage = true;
  const closed = new Promise((resolve) => expiring.socket.addEventListener('close', resolve,
    { once: true }));
  await fireSessionTimers(expiringSession.expiresAt);
  await closed;
  assert.ok(activeMedia.has(expiringId));
  const expiryPending = await host.waitFor((message) => message.type === 'room.snapshot'
    && message.room.members.find((member) => member.id === expiringId)?.mediaState
      === 'revocation-pending', 'failed removal remains visibly pending');
  assert.equal(expiryPending.room.members.find((member) => member.id === expiringId).online, false,
    'expiry detaches the authoritative member after stored Room replacements');
  revokeOutage = false;
  await fireSessionTimers(sessionNow + 60_000);
  assert.equal(activeMedia.has(expiringId), false,
    'pending removal retries after the provider recovers');

  sessions.set('speaking-rate', await account('SpeakingRate'));
  const speakingRate = await connect('speaking-rate', {
    type: 'room.join', code: targetCode,
  });
  for (let index = 0; index <= ROOM_SPEAKING_COMMAND_LIMIT; index++) {
    speakingRate.send('room.media.speaking', {
      speaking: true, requestId: `speaking-rate-${index}`,
    });
  }
  const speakingLimited = await speakingRate.waitFor(
    (message) => message.type === 'room.error' && message.code === 'MEDIA_RATE_LIMIT',
    'speaking frequency guard',
  );
  assert.equal(speakingLimited.details.limit, ROOM_SPEAKING_COMMAND_LIMIT);
  speakingRate.send('room.media.speaking', {
    speaking: false, requestId: 'speaking-cleanup-after-limit',
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(speakingRate.messages.some(
    (message) => message.requestId === 'speaking-cleanup-after-limit'
      && message.code === 'MEDIA_RATE_LIMIT'), false,
  'a false report always remains available to clear a stale speaking projection');
  speakingRate.socket.close();

  sessions.set('combined-rate', await account('CombinedRate'));
  const combinedRate = await connect('combined-rate', {
    type: 'room.join', code: targetCode,
  });
  const combinedSnapshot = combinedRate.messages.find(
    (message) => message.type === 'room.snapshot');
  const combinedId = combinedSnapshot.you.memberId;
  const combinedRoleRevision = targetOwner.messages.filter(
    (message) => message.type === 'room.snapshot').at(-1).room.revision;
  targetOwner.send('room.mic-role.set', { memberId: combinedId, enabled: true });
  await combinedRate.waitFor((message) => message.type === 'room.snapshot'
    && message.room.revision > combinedRoleRevision
    && message.room.members.find((member) => member.id === combinedId)?.micRole === true,
  'combined-rate member receives mic role');
  for (const state of [
    'connected', 'receiving', 'connected', 'receiving', 'connected', 'microphone-on',
  ]) {
    combinedRate.send('room.media.state', { state });
  }
  await combinedRate.waitFor((message) => message.type === 'room.snapshot'
    && message.room.members.find((member) => member.id === combinedId)?.mediaState
      === 'microphone-on', 'combined-rate microphone becomes active');
  combinedRate.send('room.media.speaking', { speaking: true });
  await combinedRate.waitFor((message) => message.type === 'room.snapshot'
    && message.room.members.find((member) => member.id === combinedId)?.speaking === true,
  'combined-rate speaking becomes active');
  for (let index = 0; index < 4; index++) {
    combinedRate.send('room.media.state', { state: 'microphone-on' });
  }
  combinedRate.send('room.media.speaking', {
    speaking: true, requestId: 'combined-budget-limit',
  });
  const combinedLimited = await combinedRate.waitFor(
    (message) => message.type === 'room.error'
      && message.requestId === 'combined-budget-limit' && message.code === 'MEDIA_RATE_LIMIT',
    'speaking shares the existing media command budget',
  );
  assert.equal(combinedLimited.details.limit, ROOM_MEDIA_COMMAND_LIMIT);
  const targetMessagesBeforeCleanup = targetOwner.messages.length;
  combinedRate.send('room.media.speaking', {
    speaking: false, requestId: 'combined-budget-cleanup',
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(targetOwner.messages.slice(targetMessagesBeforeCleanup).some(
    (message) => message.type === 'room.snapshot'
      && message.room.members.find((member) => member.id === combinedId)?.speaking !== true),
  'the reserved final media command clears speaking at the combined limit');
  combinedRate.socket.close();

  for (let index = 0; index < ROOM_MEDIA_COMMAND_LIMIT; index++) {
    replacement.send('room.media.state', {
      state: index % 2 ? 'connected' : 'receiving', requestId: `rate-${index}`,
    });
  }
  const limited = await replacement.waitFor(
    (message) => message.type === 'room.error' && message.code === 'MEDIA_RATE_LIMIT',
    'media frequency guard',
  );
  assert.equal(limited.details.limit, ROOM_MEDIA_COMMAND_LIMIT);
  replacement.send('room.chat.send', { text: 'chat survives media throttling' });
  await targetOwner.waitFor((message) => message.type === 'room.chat'
    && message.message.text === 'chat survives media throttling', 'chat after media throttle');

  sessionNow = Date.now();
  const durableSession = await account('DurableProviderOutage', 500);
  sessions.set('durable', durableSession);
  const durable = await connect('durable', { type: 'room.join', code });
  const durableSnapshot = durable.messages.find((message) => message.type === 'room.snapshot');
  const durableId = durableSnapshot.you.memberId;
  durable.send('room.media.authorize', { requestId: 'durable-active' });
  await durable.waitFor((message) => message.requestId === 'durable-active',
    'durable cutoff fixture is active');
  revokeOutage = true;
  const durableClosed = new Promise((resolve) => durable.socket.addEventListener('close', resolve,
    { once: true }));
  await fireSessionTimers(durableSession.expiresAt);
  await durableClosed;
  await new Promise((resolve) => setTimeout(resolve,
    Math.max(0, durableSession.expiresAt - Date.now() + 25)));
  const replacementSession = await account('DurableProviderOutage');
  sessions.set('durable-new', replacementSession);
  const durableNew = await connect('durable-new', { type: 'room.join', code });
  const issueCountBeforePending = issuedMediaEpochs.length;
  durableNew.send('room.media.authorize', { requestId: 'pending-cutoff-media' });
  const pendingMedia = await durableNew.waitFor(
    (message) => message.requestId === 'pending-cutoff-media',
    'pending cutoff rejects a second media identity',
  );
  assert.equal(pendingMedia.code, 'MEDIA_REVOKE_PENDING');
  assert.equal(issuedMediaEpochs.length, issueCountBeforePending);
  durableNew.send('room.chat.send', { text: 'text remains available during voice cleanup' });
  await host.waitFor((message) => message.type === 'room.chat'
    && message.message.text === 'text remains available during voice cleanup',
  'text remains available while media cutoff is pending');

  await Promise.all([
    host, listener, targetOwner, replacement, retained, failedReplacement, durableNew,
  ].map(({ socket }) => new Promise((resolve) => {
    if (socket.readyState === WebSocket.CLOSED) return resolve();
    socket.addEventListener('close', resolve, { once: true });
    socket.close();
  })));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok((await roomStore.loadMediaRevocations()).length > 0,
    'failed cutoff obligations are durable before shutdown');
  await directory.close();
  assert.ok((await roomStore.loadMediaRevocations()).length > 0,
    'graceful shutdown retains failed cutoff obligations');
  revokeOutage = false;
  directory = await openRoomDirectory({ allowPublicRooms: true,
    ...directoryOptions, controlConnections: createControlConnections(),
  });
  await fireSessionTimers(sessionNow + 60_000);
  assert.equal(activeMediaEpochs.size, 0,
    'restart reloads and removes every retained provider epoch');
  assert.deepEqual(await roomStore.loadMediaRevocations(), []);

  sessionNow = Date.now();
  const writeFaultSession = await account('WriteFaultExpiry', 500);
  const writeFault = directConnection('write-fault');
  const writeFaultJoin = await directory.join({
    connection: writeFault, session: writeFaultSession, code,
  });
  const writeFaultMemberId = writeFaultJoin.snapshot.you.memberId;
  await directory.authorizeMedia(writeFault.id);
  const removalsBeforeWriteFault = revocations.length;
  failRevocationSaveFor = writeFaultMemberId;
  await fireSessionTimers(writeFaultSession.expiresAt);
  for (let attempt = 0; attempt < 40 && !writeFault.closed; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(revocations.length > removalsBeforeWriteFault,
    'a cutoff persistence fault does not prevent the provider attempt');
  assert.equal(directory.inspect(code).members.get(writeFaultMemberId).online, false,
    'a cutoff persistence fault does not retain application control');

  sessionNow = Date.now();
  const stalledWriteSession = await account('StalledWriteExpiry', 500);
  const stalledWrite = directConnection('stalled-write');
  const stalledWriteJoin = await directory.join({
    connection: stalledWrite, session: stalledWriteSession, code,
  });
  const stalledWriteMemberId = stalledWriteJoin.snapshot.you.memberId;
  await directory.authorizeMedia(stalledWrite.id);
  const stalledGate = deferred();
  revocationSaveGate = { ...stalledGate, memberId: stalledWriteMemberId };
  const removalsBeforeStalledWrite = revocations.length;
  await fireSessionTimers(stalledWriteSession.expiresAt);
  await stalledGate.reachedPromise;
  const providerAdvancedDuringStalledWrite = revocations.length > removalsBeforeStalledWrite;
  stalledGate.release();
  for (let attempt = 0; attempt < 40; attempt++) {
    if (!(await roomStore.loadMediaRevocations()).some(
      (entry) => entry.memberId === stalledWriteMemberId,
    )) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(providerAdvancedDuringStalledWrite, true,
    'provider cutoff starts independently while the revocation-start SQL update is pending');
  assert.equal(stalledWrite.closed, true,
    'stalled revocation persistence does not retain application control');
  assert.equal(activeMedia.has(stalledWriteMemberId), false,
    'stalled revocation persistence does not retain provider media');
  assert.equal((await roomStore.loadMediaRevocations()).some(
    (entry) => entry.memberId === stalledWriteMemberId,
  ), false, 'a late revocation-start write cannot recreate a cleared issued-authority row');

  sessionNow = Date.now();
  const absentSession = await account('AbsentConvergence');
  const absent = directConnection('absent');
  const absentJoin = await directory.join({ connection: absent, session: absentSession, code });
  const absentMemberId = absentJoin.snapshot.you.memberId;
  const absentGrant = await directory.authorizeMedia(absent.id);
  revokeLostAckFor = [...activeMediaEpochs].find(
    (entry) => entry.startsWith(`${absentMemberId}:`),
  );
  await directory.disconnect(absent.id);
  const absentFreshSession = await account('AbsentConvergence');
  const absentFresh = directConnection('absent-fresh');
  await directory.join({
    connection: absentFresh, session: absentFreshSession, code, takeover: true,
  });
  await assert.rejects(directory.authorizeMedia(absentFresh.id), {
    code: 'MEDIA_REVOKE_PENDING',
  });
  await fireSessionTimers(Math.min(absentGrant.expiresAt - 1, sessionNow + 5_000));
  await assert.rejects(directory.authorizeMedia(absentFresh.id), {
    code: 'MEDIA_REVOKE_PENDING',
  });
  await fireSessionTimers(absentGrant.expiresAt + 1);
  assert.equal((await directory.authorizeMedia(absentFresh.id)).type,
    'room.media.authorized');
  revokeNotFound = false;

  const crashSession = await account('AbruptAuthorityLoss');
  const crashEndpoint = directConnection('crash-authority');
  const crashJoin = await directory.join({ connection: crashEndpoint, session: crashSession, code });
  const crashMemberId = crashJoin.snapshot.you.memberId;
  await directory.authorizeMedia(crashEndpoint.id);
  assert.equal((await roomStore.loadMediaRevocations()).some(
    (entry) => entry.memberId === crashMemberId && entry.revocationStartedAt === null), true,
  'an issued epoch is durable before revocation starts');
  const crashControls = createControlConnections();
  const crashDirectory = await openRoomDirectory({ allowPublicRooms: true,
    ...directoryOptions, controlConnections: crashControls,
  });
  const crashFreshSession = await account('AbruptAuthorityLoss');
  const crashFresh = directConnection('crash-fresh');
  await crashDirectory.join({
    connection: crashFresh, session: crashFreshSession, code, takeover: true,
  });
  await assert.rejects(crashDirectory.authorizeMedia(crashFresh.id), {
    code: 'MEDIA_REVOKE_PENDING',
  });
  assert.equal(crashControls.hasMediaBarrier(crashSession.accountId), true,
    'startup owns the durable account media barrier after volatile-state loss');
  await crashDirectory.close();

  sessionNow = Date.now();
  const closeRaceSession = await account('CloseRacePersistence', 500);
  const closeRace = directConnection('close-race');
  const closeRaceJoin = await directory.join({
    connection: closeRace, session: closeRaceSession, code,
  });
  const closeRaceMemberId = closeRaceJoin.snapshot.you.memberId;
  const closeRaceGrant = await directory.authorizeMedia(closeRace.id);
  const closeRaceGate = deferred();
  revocationSaveGate = { ...closeRaceGate, memberId: closeRaceMemberId };
  await fireSessionTimers(closeRaceSession.expiresAt);
  await closeRaceGate.reachedPromise;
  assert.equal(activeMedia.has(closeRaceMemberId), false,
    'provider cutoff completes while the revocation marker is delayed');
  let closeSettled = false;
  const closeOperation = directory.close();
  const repeatedClose = directory.close();
  const repeatedCloseSharesOperation = closeOperation === repeatedClose;
  const firstClose = closeOperation.then(() => { closeSettled = true; });
  await new Promise((resolve) => setTimeout(resolve, 100));
  const returnedBeforeMarker = closeSettled;
  closeRaceGate.release();
  await Promise.all([firstClose, repeatedClose]);
  revocationSaveGate = null;
  const staleCloseRows = (await roomStore.loadMediaRevocations()).filter(
    (entry) => entry.memberId === closeRaceMemberId,
  );
  const reopenedControls = createControlConnections();
  revokeNotFound = true;
  directory = await openRoomDirectory({ allowPublicRooms: true,
    ...directoryOptions, controlConnections: reopenedControls,
  });
  await fireSessionTimers(sessionNow + 1_000);
  assert.equal(returnedBeforeMarker, false,
    'close waits boundedly for an already-started revocation marker');
  assert.equal(repeatedCloseSharesOperation, true,
    'concurrent close callers share one shutdown operation');
  assert.equal(staleCloseRows.length, 0,
    'close deletes a late marker after provider cutoff before releasing store ownership');
  assert.equal(reopenedControls.hasMediaBarrier(closeRaceSession.accountId), false,
    'reopen does not recreate a false media barrier for an already removed participant');
  assert.ok(closeRaceGrant.expiresAt > sessionNow,
    'close/reopen convergence does not rely on waiting for the provider grant to expire');
  revokeNotFound = false;

  await directory.close();
  const closeDeadlineControls = createControlConnections();
  directory = await openRoomDirectory({ allowPublicRooms: true,
    ...directoryOptions,
    controlConnections: closeDeadlineControls,
    mediaCloseDrainTimeoutMs: 100,
  });
  const closeDeadlineSession = await account('CloseDeadlineProvider');
  const closeDeadlineEndpoint = directConnection('close-deadline-provider');
  const closeDeadlineJoin = await directory.join({
    connection: closeDeadlineEndpoint,
    session: closeDeadlineSession,
    code,
  });
  const closeDeadlineMemberId = closeDeadlineJoin.snapshot.you.memberId;
  await directory.authorizeMedia(closeDeadlineEndpoint.id);
  const closeDeadlineGate = deferred();
  revokeGate = { ...closeDeadlineGate, memberId: closeDeadlineMemberId };
  let closeDeadlineSettled = false;
  const closeDeadlineOperation = directory.close();
  const repeatedDeadlineClose = directory.close();
  const closingWithinDeadline = closeDeadlineOperation.then(() => {
    closeDeadlineSettled = true;
  });
  await closeDeadlineGate.reachedPromise;
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(closeDeadlineSettled, true,
    'close returns after one total deadline even while provider revocation is unresolved');
  assert.equal(closeDeadlineEndpoint.closed, true,
    'close detaches local signaling without waiting indefinitely for the provider');
  assert.equal(closeDeadlineOperation, repeatedDeadlineClose,
    'deadline-bounded close callers share one shutdown operation');
  assert.equal(activeMedia.has(closeDeadlineMemberId), true,
    'a timed-out provider revocation remains a real external authority obligation');
  assert.equal((await roomStore.loadMediaRevocations()).some(
    (entry) => entry.memberId === closeDeadlineMemberId), true,
  'the unresolved authority remains durable after close returns');

  const deadlineReopenedControls = createControlConnections();
  directory = await openRoomDirectory({ allowPublicRooms: true,
    ...directoryOptions,
    controlConnections: deadlineReopenedControls,
    mediaCloseDrainTimeoutMs: 100,
  });
  assert.equal(deadlineReopenedControls.hasMediaBarrier(closeDeadlineSession.accountId), true,
    'reopen restores the durable barrier for a provider cutoff that timed out');
  closeDeadlineGate.release();
  revokeGate = null;
  await closingWithinDeadline;
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal((await roomStore.loadMediaRevocations()).some(
    (entry) => entry.memberId === closeDeadlineMemberId), true,
  'late completion from the closed owner cannot delete the durable obligation');
  await fireSessionTimers(sessionNow + 1_000);
  assert.equal(deadlineReopenedControls.hasMediaBarrier(closeDeadlineSession.accountId), false,
    'the reopened owner clears the barrier after its own provider retry succeeds');
  assert.equal((await roomStore.loadMediaRevocations()).some(
    (entry) => entry.memberId === closeDeadlineMemberId), false,
  'the reopened owner deletes the obligation after provider convergence');

  await directory.close();
  directory = await openRoomDirectory({ allowPublicRooms: true,
    ...directoryOptions,
    controlConnections: createControlConnections(),
    mediaCloseDrainTimeoutMs: 100,
  });
  const lateMarkerSession = await account('LateMarkerResurrection', 5_000);
  const lateMarkerEndpoint = directConnection('late-marker-resurrection');
  const lateMarkerJoin = await directory.join({
    connection: lateMarkerEndpoint,
    session: lateMarkerSession,
    code,
  });
  const lateMarkerMemberId = lateMarkerJoin.snapshot.you.memberId;
  const lateMarkerGrant = await directory.authorizeMedia(lateMarkerEndpoint.id);
  const lateMarkerGate = deferred();
  revocationSaveGate = { ...lateMarkerGate, memberId: lateMarkerMemberId };
  revokeOutage = true;
  await fireSessionTimers(lateMarkerSession.expiresAt);
  await lateMarkerGate.reachedPromise;
  assert.equal(lateMarkerEndpoint.closed, true,
    'session expiry detaches while the old marker write is pending');
  assert.equal(activeMedia.has(lateMarkerMemberId), true,
    'the old provider failure leaves a real authority for the new owner');
  const lateMarkerCloseStartedAt = Date.now();
  await directory.close();
  assert.ok(Date.now() - lateMarkerCloseStartedAt < 500,
    'the old owner closes within its injected total deadline');

  const firstMarkerReopenControls = createControlConnections();
  directory = await openRoomDirectory({ allowPublicRooms: true,
    ...directoryOptions,
    store: roomStore,
    controlConnections: firstMarkerReopenControls,
    mediaCloseDrainTimeoutMs: 100,
  });
  assert.equal(firstMarkerReopenControls.hasMediaBarrier(lateMarkerSession.accountId), true,
    'the first new owner restores the genuine pending authority');
  revokeOutage = false;
  await fireSessionTimers(sessionNow + 1_000);
  assert.equal(activeMedia.has(lateMarkerMemberId), false,
    'the first new owner removes the real provider participant');
  assert.equal(firstMarkerReopenControls.hasMediaBarrier(lateMarkerSession.accountId), false,
    'the first new owner releases its barrier after successful cleanup');
  assert.equal((await roomStore.loadMediaRevocations()).some(
    (entry) => entry.memberId === lateMarkerMemberId), false,
  'the first new owner deletes the reconciled issued row');

  lateMarkerGate.release();
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal((await roomStore.loadMediaRevocations()).some(
    (entry) => entry.memberId === lateMarkerMemberId), false,
  'the old marker cannot recreate an epoch deleted by the new owner');
  await directory.close();
  const secondMarkerReopenControls = createControlConnections();
  revokeNotFound = true;
  directory = await openRoomDirectory({ allowPublicRooms: true,
    ...directoryOptions,
    store: roomStore,
    controlConnections: secondMarkerReopenControls,
    mediaCloseDrainTimeoutMs: 100,
  });
  assert.equal(secondMarkerReopenControls.hasMediaBarrier(lateMarkerSession.accountId), false,
    'a second reopen has no false barrier after the stale marker completes');
  assert.ok(lateMarkerGrant.expiresAt > sessionNow,
    'the second reopen result does not rely on grant expiry');
  revokeNotFound = false;
  console.log('PASS public protocol preserves current state, durable cutoff, retry, and limits');
} finally {
  revokeOutage = false;
  revokeNotFound = false;
  revokeLostAckFor = null;
  revocationSaveGate?.release?.();
  revocationSaveGate = null;
  revokeGate?.release?.();
  transport.close();
  await directory.close();
  await accountStore.close();
  await new Promise((resolve) => server.close(resolve));
  await pool.end().catch(() => {});
  postgres.stop();
}
