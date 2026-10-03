// MF03 + MF04 VoiceSession scope lifecycle / node dev/voice-session-test.mjs

import assert from 'node:assert/strict';
import { VoiceSession } from '@worlddream/sdk/voice';

const reports = [];
const speakingReports = [];
const client = {
  snapshot: null,
  requestMediaAuthorization: async () => ({ canPublish: false }),
  reportMediaState(state) { reports.push(state); },
  reportSpeaking(speaking) { speakingReports.push(speaking); },
};
const lifecycle = [];
let canPublish = false;
let state = {
  connection: 'idle', microphone: 'off', playback: 'unknown',
  receivingAudio: false, remoteAudioTracks: 0, speaking: false,
};
let listener = () => {};
const provider = {
  get state() { return { ...state }; },
  get canPublish() { return canPublish; },
  subscribe(next) {
    listener = next;
    next({ ...state });
    return () => { listener = () => {}; };
  },
  async connect() {
    lifecycle.push('connect');
    state = { ...state, connection: 'connected' };
    listener({ ...state });
  },
  async disconnect() {
    lifecycle.push('disconnect');
    state = { ...state, connection: 'idle' };
    listener({ ...state });
  },
  async setMicrophoneIntent() {},
  async activatePlayback() {},
};
const voice = new VoiceSession({
  client,
  providerFactory: () => provider,
  speakingOffDelayMs: 0,
  mediaReportDelayMs: 0,
});

function snapshot(code, memberId, gameSessionId = null) {
  return {
    room: {
      code,
      currentGame: gameSessionId ? { gameSessionId } : null,
      members: [{ id: memberId, micRole: false }],
    },
    you: { memberId },
  };
}

await voice.sync(snapshot('AAAA', 'member-a'));
assert.deepEqual(lifecycle, ['connect']);

await voice.sync(snapshot('AAAA', 'member-a', 'game-1'));
await voice.sync(snapshot('AAAA', 'member-a', 'game-2'));
assert.deepEqual(lifecycle, ['connect'],
  'GameSession changes inside one Room preserve the VoiceSession provider connection');

await voice.sync(snapshot('BBBB', 'member-b'));
assert.deepEqual(lifecycle, ['connect', 'disconnect', 'connect'],
  'a Room transfer rotates voice even when the mic role is unchanged');

canPublish = true;
state = { ...state, connection: 'connected', microphone: 'on', speaking: true };
listener({ ...state });
listener({ ...state });
assert.deepEqual(speakingReports, [true], 'duplicate speaking-on signals are coalesced');
state = { ...state, speaking: false };
listener({ ...state });
await new Promise((resolve) => setTimeout(resolve, 0));
assert.deepEqual(speakingReports, [true, false], 'stable speaking-off is reported once');

await voice.suspend();
await voice.sync(snapshot('BBBB', 'member-b', 'game-3'));
assert.deepEqual(lifecycle, ['connect', 'disconnect', 'connect', 'disconnect', 'connect'],
  'resuming after a transport suspension reconnects the current Room scope');

await voice.close();
assert.equal(lifecycle.at(-1), 'disconnect');
assert.ok(reports.includes('connected'));
console.log('PASS VoiceSession rotates only across RoomMember scope changes');
