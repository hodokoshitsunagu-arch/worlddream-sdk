// MF04 browser voice provider state machine / node dev/voice-provider-test.mjs

import assert from 'node:assert/strict';
import { LiveKitVoiceProvider, VOICE_PROVIDER_CATALOG } from '@worlddream/sdk/voice';

const events = {
  Reconnecting: 'reconnecting', Reconnected: 'reconnected', Disconnected: 'disconnected',
  AudioPlaybackStatusChanged: 'playback', MediaDevicesError: 'device-error',
  TrackSubscribed: 'subscribed', TrackUnsubscribed: 'unsubscribed',
  ActiveSpeakersChanged: 'active-speakers',
};
const microphoneCalls = [];
const createdAudio = [];

class FakeRoom {
  static instances = [];
  constructor(options) {
    this.options = options;
    this.handlers = new Map();
    this.canPlaybackAudio = true;
    this.localParticipant = {
      identity: 'local-fixture',
      setMicrophoneEnabled: async (enabled) => microphoneCalls.push(enabled),
    };
    FakeRoom.instances.push(this);
  }
  on(name, handler) { this.handlers.set(name, handler); return this; }
  removeAllListeners() { this.handlers.clear(); this.listenersRemoved = true; }
  emit(name, ...args) { this.handlers.get(name)?.(...args); }
  async connect(url, token, options) { this.connected = { url, token, options }; }
  async startAudio() { this.startAudioCalled = true; this.canPlaybackAudio = true; }
  disconnect() { this.disconnected = true; }
}

const documentRef = {
  body: { append(element) { element.appended = true; } },
  createElement(tag) {
    assert.equal(tag, 'audio');
    const element = {
      dataset: {},
      playCalls: 0,
      async play() { this.playCalls += 1; if (this.blocked) throw new Error('blocked'); },
      remove() { this.removed = true; },
    };
    createdAudio.push(element);
    return element;
  },
};
let authorization = {
  provider: 'livekit', serverUrl: 'wss://fixture.livekit.cloud',
  participantToken: 'short-lived-token', canPublish: false,
};
const states = [];
const provider = new LiveKitVoiceProvider({
  authorize: async () => authorization,
  loadSdk: async () => ({ Room: FakeRoom, RoomEvent: events }),
  documentRef,
});
provider.subscribe((state) => states.push(state));

await provider.connect();
const room = FakeRoom.instances.at(-1);
assert.deepEqual(room.options, { autoSubscribe: true });
assert.deepEqual(room.connected, {
  url: authorization.serverUrl, token: authorization.participantToken, options: { autoSubscribe: true },
});
assert.deepEqual(microphoneCalls, [], 'joining as a listener must not request microphone capture');
assert.equal(provider.state.connection, 'connected');
assert.equal(provider.canPublish, false);
await assert.rejects(provider.setMicrophoneIntent(true), { code: 'MIC_ROLE_REQUIRED' });
assert.deepEqual(microphoneCalls, []);

const track = {
  kind: 'audio', sid: 'remote-audio-1',
  attach(element) { this.attached = element; },
  detach(element) { this.detached = element; },
};
room.emit(events.TrackSubscribed, track);
await new Promise((resolve) => setTimeout(resolve, 0));
assert.equal(provider.state.receivingAudio, false,
  'a subscribed track must stay silent until the playback gesture');
assert.equal(provider.state.remoteAudioTracks, 1);
assert.equal(track.attached.appended, true);
assert.equal(track.attached.playCalls, 0);

room.canPlaybackAudio = false;
room.emit(events.AudioPlaybackStatusChanged);
assert.equal(provider.state.playback, 'blocked');
await provider.activatePlayback();
assert.equal(room.startAudioCalled, true);
assert.equal(provider.state.playback, 'active');
assert.equal(provider.state.receivingAudio, true);
assert.equal(track.attached.playCalls, 1);

room.emit(events.TrackUnsubscribed, track);
assert.equal(provider.state.receivingAudio, false);
assert.equal(track.detached.removed, true);
let finishDisconnect;
room.disconnect = () => new Promise((resolve) => { finishDisconnect = resolve; });
authorization = { ...authorization, canPublish: true };
const disconnecting = provider.disconnect();
const reconnecting = provider.connect();
await new Promise((resolve) => setTimeout(resolve, 0));
assert.notEqual(provider.state.connection, 'idle',
  'idle must not be published before provider disconnect completes');
assert.equal(FakeRoom.instances.length, 1,
  'a replacement room must wait until the old room and listeners are released');
finishDisconnect();
await Promise.all([disconnecting, reconnecting]);
assert.equal(room.listenersRemoved, true);
assert.equal(FakeRoom.instances.length, 2);
assert.equal(provider.state.connection, 'connected');
assert.equal(provider.canPublish, true);

assert.deepEqual(microphoneCalls, [false], 'disconnect defensively disables any local microphone');
await provider.setMicrophoneIntent(true);
assert.equal(provider.state.microphone, 'on');
assert.deepEqual(microphoneCalls, [false, true]);
const publishingRoom = FakeRoom.instances.at(-1);
publishingRoom.emit(events.ActiveSpeakersChanged, [publishingRoom.localParticipant]);
assert.equal(provider.state.speaking, true, 'LiveKit local active-speaker signal is exposed transiently');
publishingRoom.emit(events.ActiveSpeakersChanged, []);
assert.equal(provider.state.speaking, false);
FakeRoom.instances.at(-1).localParticipant.setMicrophoneEnabled = async () => {
  throw Object.assign(new Error('permission denied'), { name: 'NotAllowedError' });
};
await assert.rejects(provider.setMicrophoneIntent(true), { code: 'MICROPHONE_DENIED' });
assert.equal(provider.state.microphone, 'denied');
assert.equal(provider.state.speaking, false);
assert.equal(provider.state.connection, 'connected', 'microphone denial must not break listening');
assert.deepEqual(VOICE_PROVIDER_CATALOG, {
  livekit: { available: true, implemented: true },
  agora: { available: false, implemented: false },
});
assert.ok(states.some((state) => state.connection === 'connecting'));

await provider.disconnect();
console.log('PASS listener-first voice, explicit microphone, playback, and degraded states');
