// MF02 reconnecting Leave behavior / node dev/room-client-test.mjs

import assert from 'node:assert/strict';

globalThis.location = { protocol: 'http:', host: 'worlddream.test' };
globalThis.localStorage = {
  values: new Map(),
  getItem(key) { return this.values.get(key) || null; },
  setItem(key, value) { this.values.set(key, value); },
};

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances = [];
  static retryErrorCode = 'TAKEOVER_REQUIRED';
  static dropContinuationReadyOnce = false;
  static initialHandoffInProgressOnce = false;
  static advanceInitialHandoffClock = null;
  static retryErrorDetails = {};
  static recoveryCode = null;

  constructor() {
    this.readyState = FakeWebSocket.CONNECTING;
    this.sent = [];
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => {
      this.readyState = FakeWebSocket.OPEN;
      this.onopen?.();
    });
  }

  send(raw) {
    const message = JSON.parse(raw);
    this.sent.push(message);
    if (message.type === 'room.media.authorize') {
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({
        type: 'room.media.authorized', requestId: message.requestId,
        provider: 'livekit', participantToken: 'fixture', canPublish: false,
      }) }));
      return;
    }
    if (message.type === 'room.handoff.join' || message.type === 'room.handoff.resume') {
      if (message.type === 'room.handoff.join'
          && FakeWebSocket.initialHandoffInProgressOnce) {
        FakeWebSocket.initialHandoffInProgressOnce = false;
        FakeWebSocket.advanceInitialHandoffClock?.();
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({
          type: 'room.error', code: 'HANDOFF_IN_PROGRESS',
          message: 'browser handoff confirmation is still in progress',
        }) }));
        return;
      }
      const rotated = message.type === 'room.handoff.join' ? 'wc1.initial' : 'wc1.rotated';
      queueMicrotask(() => {
        this.onmessage?.({ data: JSON.stringify({
          type: 'room.snapshot', room: { code: 'ABCD' }, you: { authenticated: true },
        }) });
        if (message.type === 'room.handoff.resume'
            && FakeWebSocket.dropContinuationReadyOnce) {
          FakeWebSocket.dropContinuationReadyOnce = false;
          this.close();
          return;
        }
        this.onmessage?.({ data: JSON.stringify({
          type: 'room.ready', code: 'ABCD', handoffResumeToken: rotated,
        }) });
      });
      return;
    }
    if (message.type !== 'room.join') return;
    if (FakeWebSocket.instances.indexOf(this) === 0) {
      queueMicrotask(() => {
        this.onmessage?.({ data: JSON.stringify({
          type: 'room.snapshot', room: { code: 'ABCD' }, you: { authenticated: true },
        }) });
        this.onmessage?.({ data: JSON.stringify({ type: 'room.ready', code: 'ABCD' }) });
      });
      return;
    }
    if (FakeWebSocket.recoveryCode && message.code === FakeWebSocket.recoveryCode) {
      queueMicrotask(() => {
        this.onmessage?.({ data: JSON.stringify({
          type: 'room.snapshot', room: { code: message.code }, you: { authenticated: true },
        }) });
        this.onmessage?.({ data: JSON.stringify({ type: 'room.ready', code: message.code }) });
      });
      return;
    }
    queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({
      type: 'room.error', code: FakeWebSocket.retryErrorCode,
      message: `room recovery failed: ${FakeWebSocket.retryErrorCode}`,
      details: FakeWebSocket.retryErrorDetails,
    }) }));
  }

  failNetwork() {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }

  close() {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }
}

globalThis.WebSocket = FakeWebSocket;
const { RoomClient } = await import('../room/room-client.js');
const events = [];
const states = [];
const client = new RoomClient({
  onEvent: (event) => events.push(event),
  onState: (state) => states.push(state),
});

await client.enter({ type: 'room.join', code: 'ABCD', name: 'Old tab' });
const mediaAuthorization = await client.requestMediaAuthorization();
assert.equal(mediaAuthorization.type, 'room.media.authorized');
assert.equal(mediaAuthorization.provider, 'livekit');
assert.equal(mediaAuthorization.canPublish, false);
assert.match(mediaAuthorization.requestId, /.+/,
  'request/response media commands correlate without entering the event stream');
const firstSocket = FakeWebSocket.instances[0];
const receive = (message) => firstSocket.onmessage?.({ data: JSON.stringify(message) });
receive({
  type: 'room.snapshot', room: { code: 'ABCD', currentGame: { gameSessionId: 'game-1' } },
  you: { authenticated: true },
});
receive({
  type: 'game.view', roomId: 'ABCD', gameSessionId: 'game-1', revision: 2,
  game: { gameId: 'dev-quiz' },
});
const eventCountAfterCurrentView = events.length;
receive({
  type: 'game.view', roomId: 'ABCD', gameSessionId: 'game-1', revision: 1,
  game: { gameId: 'stale' },
});
receive({
  type: 'game.event', roomId: 'ABCD', gameSessionId: 'game-old', event: { unsafe: true },
});
assert.equal(events.length, eventCountAfterCurrentView,
  'stale revisions and events from an old game session are ignored');
receive({
  type: 'room.chat', roomId: 'WXYZ',
  message: { id: 'old-room-chat', at: Date.now(), from: 'Old', text: 'late' },
});
assert.equal(events.length, eventCountAfterCurrentView,
  'chat from a previous Room is ignored on the real client event path');
receive({
  type: 'room.chat', roomId: 'ABCD',
  message: { id: 'current-room-chat', at: Date.now(), from: 'Here', text: 'current' },
});
assert.equal(events.at(-1).message.id, 'current-room-chat');
assert.equal(client.gameView.game.gameId, 'dev-quiz');
receive({
  type: 'room.snapshot', room: { code: 'ABCD', currentGame: { gameSessionId: 'game-2' } },
  you: { authenticated: true },
});
assert.equal(client.gameView, null);
assert.deepEqual(events.at(-2), { type: 'game.cleared', gameSessionId: 'game-1' },
  'a Room switch clears the prior game runtime before the next view');
FakeWebSocket.instances[0].failNetwork();
client.leave();
await new Promise((resolve) => setTimeout(resolve, 1_750));
const firstRetryCount = FakeWebSocket.instances.length;
const stateAfterRejection = states.at(-1);
const eventAfterRejection = events.at(-1);
await new Promise((resolve) => setTimeout(resolve, 1_750));
const finalRetryCount = FakeWebSocket.instances.length;
client.close();

assert.equal(firstRetryCount, 2,
  'a pending Leave may reconnect once to attempt persistent removal');
assert.equal(stateAfterRejection, 'revoked',
  'an active replacement must stop the old tab reconnect loop');
assert.deepEqual(eventAfterRejection, {
  type: 'room.leave.not-completed', code: 'ABCD', reason: 'TAKEOVER_REQUIRED',
});
assert.equal(finalRetryCount, 2,
  'a rejected pending Leave must not retry or silently request takeover');

FakeWebSocket.instances = [];
FakeWebSocket.retryErrorCode = 'AUTH_REQUIRED';
FakeWebSocket.retryErrorDetails = {};
FakeWebSocket.recoveryCode = null;
const authEvents = [];
const authStates = [];
const authClient = new RoomClient({
  onEvent: (event) => authEvents.push(event),
  onState: (state) => authStates.push(state),
});
await authClient.enter({ type: 'room.join', code: 'ABCD' });
FakeWebSocket.instances[0].failNetwork();
await new Promise((resolve) => setTimeout(resolve, 1_750));
assert.equal(FakeWebSocket.instances.length, 2,
  'authentication failure makes one recovery attempt and then stops');
assert.equal(authClient.closedByUser, true);
assert.equal(authStates.at(-1), 'authentication-required');
assert.deepEqual(authEvents.at(-1), {
  type: 'room.authentication.required',
  code: 'ABCD',
  reason: 'AUTH_REQUIRED',
  reauthenticate: '/rooms.html?code=ABCD',
});
await new Promise((resolve) => setTimeout(resolve, 1_750));
assert.equal(FakeWebSocket.instances.length, 2,
  'AUTH_REQUIRED must not continue as a generic network retry');
authClient.close();

FakeWebSocket.instances = [];
const leaveAuthEvents = [];
const leaveAuthClient = new RoomClient({ onEvent: (event) => leaveAuthEvents.push(event) });
await leaveAuthClient.enter({ type: 'room.join', code: 'ABCD' });
FakeWebSocket.instances[0].failNetwork();
leaveAuthClient.leave();
await new Promise((resolve) => setTimeout(resolve, 1_750));
assert.deepEqual(leaveAuthEvents.at(-1), {
  type: 'room.leave.not-completed',
  code: 'ABCD',
  reason: 'AUTH_REQUIRED',
  reauthenticate: '/rooms.html?code=ABCD',
});
assert.equal(leaveAuthClient.leaveRequested, false);
leaveAuthClient.close();

FakeWebSocket.instances = [];
FakeWebSocket.retryErrorCode = 'ROOM_EXPIRED';
const expiryEvents = [];
const expiryClient = new RoomClient({ onEvent: (event) => expiryEvents.push(event) });
await expiryClient.enter({ type: 'room.join', code: 'ABCD' });
FakeWebSocket.instances[0].failNetwork();
await new Promise((resolve) => setTimeout(resolve, 1_750));
assert.deepEqual(expiryEvents.at(-1), {
  type: 'room.expired', code: 'ABCD', reason: 'ROOM_EXPIRED',
});
assert.equal(expiryClient.closedByUser, true);
expiryClient.close();

FakeWebSocket.instances = [];
const handoffEvents = [];
const handoffClient = new RoomClient({ onEvent: (event) => handoffEvents.push(event) });
const systemNow = Date.now;
let handoffNow = systemNow();
Date.now = () => handoffNow;
FakeWebSocket.initialHandoffInProgressOnce = true;
FakeWebSocket.advanceInitialHandoffClock = () => { handoffNow += 15_000; };
await handoffClient.enter({
  type: 'room.handoff.join', handoffToken: 'wh1.one-time', takeover: true,
});
Date.now = systemNow;
FakeWebSocket.advanceInitialHandoffClock = null;
assert.equal(FakeWebSocket.instances.length, 2,
  'slow initial work does not consume a receipt window that starts only after completion');
assert.equal(FakeWebSocket.instances[1].sent[0].handoffAttemptId,
  FakeWebSocket.instances[0].sent[0].handoffAttemptId,
  'initial handoff confirmation keeps one stable attempt across retries');
assert.equal(handoffClient.handoffResumeToken, 'wc1.initial');
FakeWebSocket.dropContinuationReadyOnce = true;
FakeWebSocket.instances[1].failNetwork();
await new Promise((resolve) => setTimeout(resolve, 1_750));
assert.equal(FakeWebSocket.instances.length, 3);
assert.equal(FakeWebSocket.instances[2].sent[0].type, 'room.handoff.resume');
assert.equal(FakeWebSocket.instances[2].sent[0].handoffResumeToken, 'wc1.initial');
const lostReadyAttempt = FakeWebSocket.instances[2].sent[0].handoffAttemptId;
assert.match(lostReadyAttempt, /.+/);
await new Promise((resolve) => setTimeout(resolve, 1_750));
assert.equal(FakeWebSocket.instances.length, 4,
  'a lost continuation ready response schedules the same recovery again');
assert.equal(FakeWebSocket.instances[3].sent[0].handoffResumeToken, 'wc1.initial');
assert.equal(FakeWebSocket.instances[3].sent[0].handoffAttemptId, lostReadyAttempt,
  'continuation recovery keeps one stable attempt across confirmation loss');
assert.equal(handoffClient.handoffResumeToken, 'wc1.rotated');
assert.equal(handoffEvents.some((event) => event.type === 'room.authentication.required'), false,
  'handoff recovery must not pretend that a browser sign-in expired');
handoffClient.close();

FakeWebSocket.instances = [];
FakeWebSocket.retryErrorCode = 'TAKEOVER_REQUIRED';
FakeWebSocket.retryErrorDetails = { activeRoom: 'WXYZ', recoverable: true };
FakeWebSocket.recoveryCode = 'WXYZ';
const movedEvents = [];
const movedClient = new RoomClient({ onEvent: (event) => movedEvents.push(event) });
await movedClient.enter({ type: 'room.join', code: 'ABCD' });
FakeWebSocket.instances[0].failNetwork();
await new Promise((resolve) => setTimeout(resolve, 1_750));
const movedRetryCount = FakeWebSocket.instances.length;
const movedRetryCode = FakeWebSocket.instances[2]?.sent?.[0]?.code;
const movedSnapshotCode = movedClient.snapshot.room.code;
const movedStopped = movedClient.closedByUser;
const movedWasRevoked = movedEvents.some((event) => event.type === 'room.control.revoked');
movedClient.close();
assert.equal(movedRetryCount, 3,
  'a same-session committed move retries the server-authorized active Room');
assert.equal(movedRetryCode, 'WXYZ');
assert.equal(movedSnapshotCode, 'WXYZ');
assert.equal(movedStopped, false);
assert.equal(movedWasRevoked, false,
  'recovering a committed move is not reported as a second-device takeover');

console.log('PASS game-session filtering and recovery covers committed moves, stop conditions, and handoff continuation');
