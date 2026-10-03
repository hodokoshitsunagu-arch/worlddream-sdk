// MF04 LiveKit authority and one-time browser handoff / node dev/media-service-test.mjs

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { TokenVerifier } from 'livekit-server-sdk';
import {
  createLiveKitMediaService, createMediaServiceFromEnv, LIVEKIT_CLIENT_VERSION,
  LIVEKIT_SERVER_VERSION, MEDIA_TOKEN_TTL_SECONDS,
} from '../server/voice/media-service.mjs';
import { createRoomHandoffService } from '../server/room/room-handoff.mjs';
import { LIVEKIT_BROWSER_SDK_VERSION } from '../voice/voice-provider.js';

const apiKey = 'test-key';
const apiSecret = 'test-secret-long-enough-for-hmac';
let now = 1_800_000_000_000;
const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const packageLock = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url), 'utf8'));
assert.equal(packageJson.dependencies['livekit-client'], LIVEKIT_CLIENT_VERSION);
assert.equal(LIVEKIT_BROWSER_SDK_VERSION, LIVEKIT_CLIENT_VERSION);
assert.equal(packageJson.dependencies['livekit-server-sdk'], LIVEKIT_SERVER_VERSION);
assert.equal(packageLock.packages['node_modules/livekit-client'].version, LIVEKIT_CLIENT_VERSION);
assert.equal(packageLock.packages['node_modules/livekit-server-sdk'].version, LIVEKIT_SERVER_VERSION);
const removals = [];
const media = createLiveKitMediaService({
  serverUrl: 'wss://fixture.livekit.cloud',
  apiKey,
  apiSecret,
  clock: { now: () => now },
  roomService: {
    async removeParticipant(room, identity, options) {
      removals.push({ room, identity, options });
    },
  },
});
const room = { id: 'internal-room-123', code: 'ABCD' };
const listener = {
  id: 'internal-member-1', accountId: 'private-account', micRole: false, mediaEpoch: 'epoch-one',
};
const speaker = { ...listener, id: 'internal-member-2', micRole: true, mediaEpoch: 'epoch-two' };
const verifier = new TokenVerifier(apiKey, apiSecret);

const listenerGrant = await media.issue({ room, member: listener });
const listenerClaims = await verifier.verify(listenerGrant.participantToken);
assert.equal(listenerGrant.provider, 'livekit');
assert.equal(listenerGrant.serverUrl, 'wss://fixture.livekit.cloud');
assert.equal(listenerGrant.canPublish, false);
assert.equal(listenerGrant.expiresAt, now + MEDIA_TOKEN_TTL_SECONDS * 1_000);
assert.equal(listenerClaims.video.roomJoin, true);
assert.equal(listenerClaims.video.canSubscribe, true);
assert.equal(listenerClaims.video.canPublish, false);
assert.equal(listenerClaims.video.canPublishData, false);
assert.equal(listenerClaims.exp - listenerClaims.nbf, MEDIA_TOKEN_TTL_SECONDS);
assert.match(listenerClaims.video.room, /^wr_[A-Za-z0-9_-]{32}$/);
assert.match(listenerClaims.sub, /^wm_[A-Za-z0-9_-]{32}$/);
assert.ok(!listenerGrant.participantToken.includes(room.id));
assert.ok(!listenerGrant.participantToken.includes(listener.id));
assert.ok(!listenerGrant.participantToken.includes(listener.accountId));

const speakerGrant = await media.issue({ room, member: speaker });
const speakerClaims = await verifier.verify(speakerGrant.participantToken);
assert.equal(speakerGrant.canPublish, true);
assert.deepEqual(speakerClaims.video.canPublishSources, ['microphone']);
assert.notEqual(speakerClaims.sub, listenerClaims.sub);
assert.equal(speakerClaims.video.room, listenerClaims.video.room);

await media.revoke({ room, member: speaker });
assert.deepEqual(removals, [{
  room: speakerClaims.video.room,
  identity: speakerClaims.sub,
  options: { revokeTokenTs: BigInt(Math.floor(now / 1_000) + 1) },
}]);
const absentMedia = createLiveKitMediaService({
  serverUrl: 'wss://fixture.livekit.cloud', apiKey, apiSecret,
  roomService: {
    async removeParticipant() {
      throw Object.assign(new Error('participant not found'), { code: 'not_found', status: 404 });
    },
  },
});
await assert.rejects(absentMedia.revoke({ room, member: speaker }), (error) => {
  assert.equal(error.code, 'MEDIA_REVOKE_FAILED');
  assert.equal(error.providerNotFound, true,
    'the adapter must preserve LiveKit not_found for expiry-bounded convergence');
  return true;
});
const rotatedClaims = await verifier.verify((await media.issue({
  room, member: { ...speaker, mediaEpoch: 'epoch-three' },
})).participantToken);
assert.notEqual(rotatedClaims.sub, speakerClaims.sub,
  'a new media epoch must issue a different provider identity after revocation');

assert.equal(createMediaServiceFromEnv({}).available, false);
assert.equal(createMediaServiceFromEnv({ LIVEKIT_URL: 'wss://partial' }).reason,
  'incomplete-configuration');
assert.equal(LIVEKIT_CLIENT_VERSION, '2.22.3');
assert.equal(LIVEKIT_SERVER_VERSION, '2.19.0');

const handoff = createRoomHandoffService({
  ttlMs: 1_000,
  clock: { now: () => now },
});
const first = handoff.issue({
  roomCode: 'ABCD', memberId: 'member-1', accountId: 'account-1', sessionId: 'session-1',
  sessionExpiresAt: now + 60_000,
});
const firstAttempt = 'handoff-attempt-0001';
assert.match(first.token, /^wh1\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/);
assert.equal(first.expiresAt, now + 1_000);
assert.equal(handoff.inspect().pending, 1);
assert.throws(() => handoff.consume(`${first.token.slice(0, -1)}x`, firstAttempt), {
  code: 'HANDOFF_INVALID',
});
assert.equal(handoff.inspect().pending, 1, 'a tampered secret must not consume the valid ticket');
const consumedFirst = handoff.consume(first.token, firstAttempt);
assert.deepEqual(consumedFirst, {
  id: first.token.split('.')[1], roomCode: 'ABCD', memberId: 'member-1',
  accountId: 'account-1', sessionId: 'session-1', sessionExpiresAt: now + 60_000,
  expiresAt: now + 1_000, reconcile: false,
});
assert.throws(() => handoff.consume(first.token, firstAttempt), {
  code: 'HANDOFF_IN_PROGRESS',
});
handoff.complete(consumedFirst.id, 'revision-1');
assert.equal(handoff.consume(first.token, firstAttempt).reconcile, true);
handoff.fail(consumedFirst.id);
assert.throws(() => handoff.consume(first.token, 'handoff-attempt-0002'), {
  code: 'HANDOFF_INVALID',
});

let slowNow = now;
const slowReceiptHandoff = createRoomHandoffService({
  ttlMs: 1_000, confirmationRetryTtlMs: 15_000, clock: { now: () => slowNow },
});
const slowTicket = slowReceiptHandoff.issue({
  roomCode: 'SLOW', memberId: 'member-slow', accountId: 'account-slow',
  sessionId: 'session-slow', sessionExpiresAt: slowNow + 60_000,
});
const slowAttempt = 'handoff-attempt-slow-0001';
const slowConsumed = slowReceiptHandoff.consume(slowTicket.token, slowAttempt);
slowNow += 20_000;
slowReceiptHandoff.complete(slowConsumed.id, 'revision-slow', {
  token: 'wc1.completed-receipt', expiresAt: slowNow + 20_000,
});
assert.equal(slowReceiptHandoff.consume(slowTicket.token, slowAttempt).reconcile, true,
  'the completed confirmation window starts after slow cutoff work finishes');
slowReceiptHandoff.fail(slowConsumed.id);
slowNow += 15_001;
assert.throws(() => slowReceiptHandoff.consume(slowTicket.token, slowAttempt), {
  code: 'HANDOFF_EXPIRED',
});

const superseded = handoff.issue({
  roomCode: 'ABCD', memberId: 'member-1', accountId: 'account-1', sessionId: 'session-1',
  sessionExpiresAt: now + 60_000,
});
const current = handoff.issue({
  roomCode: 'ABCD', memberId: 'member-1', accountId: 'account-1', sessionId: 'session-1',
  sessionExpiresAt: now + 60_000,
});
assert.throws(() => handoff.consume(first.token, firstAttempt), {
  code: 'HANDOFF_INVALID',
}, 'a new same-member handoff also invalidates an older completed receipt');
assert.throws(() => handoff.consume(superseded.token, 'handoff-attempt-0003'), {
  code: 'HANDOFF_INVALID',
});
now += 1_001;
assert.throws(() => handoff.consume(current.token, 'handoff-attempt-0004'), {
  code: 'HANDOFF_EXPIRED',
});

now -= 1_001;
const failedBeforeReissue = handoff.issue({
  roomCode: 'REIS', memberId: 'member-reissue', accountId: 'account-reissue',
  sessionId: 'session-reissue', sessionExpiresAt: now + 60_000,
});
const failedBeforeReissueGrant = handoff.consume(
  failedBeforeReissue.token, 'handoff-attempt-reissue-0001',
);
handoff.fail(failedBeforeReissueGrant.id);
const replacementAfterFailure = handoff.issue({
  roomCode: 'REIS', memberId: 'member-reissue', accountId: 'account-reissue',
  sessionId: 'session-reissue', sessionExpiresAt: now + 60_000,
});
assert.throws(() => handoff.consume(
  failedBeforeReissue.token, 'handoff-attempt-reissue-0002',
), { code: 'HANDOFF_INVALID' },
  'a newly issued same-member handoff invalidates a previously failed ticket');
const replacementAfterFailureGrant = handoff.consume(
  replacementAfterFailure.token, 'handoff-attempt-reissue-0003',
);
handoff.fail(replacementAfterFailureGrant.id);

const reservedBeforeReissue = handoff.issue({
  roomCode: 'RSRV', memberId: 'member-reserved', accountId: 'account-reserved',
  sessionId: 'session-reserved', sessionExpiresAt: now + 60_000,
});
handoff.consume(reservedBeforeReissue.token, 'handoff-attempt-reserved-0001');
const replacementWhileReserved = handoff.issue({
  roomCode: 'RSRV', memberId: 'member-reserved', accountId: 'account-reserved',
  sessionId: 'session-reserved', sessionExpiresAt: now + 60_000,
});
assert.throws(() => handoff.assertCurrent(reservedBeforeReissue.token.split('.')[1]), {
  code: 'HANDOFF_INVALID',
}, 'an invalidated in-progress ticket is rejected before authoritative work begins');
assert.throws(() => handoff.consume(
  reservedBeforeReissue.token, 'handoff-attempt-reserved-0001',
), { code: 'HANDOFF_INVALID' },
  'a new same-member handoff invalidates an older reserved ticket');
const replacementWhileReservedGrant = handoff.consume(
  replacementWhileReserved.token, 'handoff-attempt-reserved-0002',
);
handoff.fail(replacementWhileReservedGrant.id);

const continuation = handoff.issueContinuation({
  roomCode: 'ABCD', memberId: 'member-1', accountId: 'account-1', sessionId: 'session-1',
  sessionExpiresAt: now + 60_000, controlRevision: 'revision-1',
});
assert.match(continuation.token, /^wc1\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/);
const continuationAttempt = 'continuation-attempt-0001';
const continued = handoff.reserveContinuation(continuation.token, continuationAttempt);
assert.equal(continued.roomCode, 'ABCD');
assert.equal(continued.controlRevision, 'revision-1');
assert.throws(() => handoff.reserveContinuation(continuation.token, continuationAttempt), {
  code: 'HANDOFF_IN_PROGRESS',
});
handoff.releaseContinuation(continued.id);
assert.equal(handoff.reserveContinuation(continuation.token, continuationAttempt).id, continued.id,
  'failed attachment releases the same continuation for a bounded retry');
const rotatedContinuation = handoff.rotateContinuation(continued.id);
assert.match(rotatedContinuation.token, /^wc1\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/);
const completedContinuation = handoff.reserveContinuation(continuation.token, continuationAttempt);
assert.equal(completedContinuation.reconcile, true,
  'the same completed continuation attempt can retrieve its rotated receipt');
assert.equal(completedContinuation.next.token, rotatedContinuation.token);
assert.throws(() => handoff.reserveContinuation(continuation.token,
  'continuation-attempt-0002'), { code: 'HANDOFF_INVALID' });
const rotatedGrant = handoff.reserveContinuation(rotatedContinuation.token,
  'continuation-attempt-0003');
assert.equal(rotatedGrant.roomCode, 'ABCD');
handoff.releaseContinuation(rotatedGrant.id);
const revokedContinuation = handoff.issueContinuation({
  roomCode: 'ABCD', memberId: 'member-1', accountId: 'account-1', sessionId: 'session-1',
  sessionExpiresAt: now + 60_000, controlRevision: 'revision-1',
});
assert.equal(handoff.revokeContinuations({ sessionId: 'session-1' }), 1);
assert.throws(() => handoff.reserveContinuation(revokedContinuation.token,
  'continuation-attempt-0004'), {
  code: 'HANDOFF_INVALID',
});

console.log('PASS short-lived opaque LiveKit grants and one-time browser handoffs');
