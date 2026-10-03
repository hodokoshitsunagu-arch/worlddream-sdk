import assert from 'node:assert/strict';
import {
  roomChromeCopy, roomChromeLanguage, roomListeners, roomVoicePresentation,
} from '@worlddream/sdk/ui';

assert.equal(roomChromeLanguage('?lang=zh', 'en-US'), 'zh');
assert.equal(roomChromeLanguage('?lang=ja', 'zh-CN'), 'ja');
assert.equal(roomChromeLanguage('', 'en-GB'), 'en');
assert.equal(roomChromeCopy('zh').chat, '聊天');
assert.equal(roomChromeCopy('ja').chat, 'チャット');

const snapshot = {
  room: {
    members: [
      { id: 'online-listener', online: true, micRole: false },
      { id: 'offline-off-mic', online: false, micRole: false },
      { id: 'online-speaker', online: true, micRole: true },
      { id: 'offline-speaker', online: false, micRole: true },
      { id: 'missing-role', online: true },
    ],
  },
};
assert.deepEqual(roomListeners(snapshot).map((member) => member.id), [
  'online-listener', 'missing-role',
], 'Listener means online RoomMember without a Microphone Role');

assert.deepEqual(roomVoicePresentation({
  connection: 'connected', microphone: 'off', playback: 'blocked', canPublish: false,
}, 'webrtc', 'en').action, 'playback');
assert.deepEqual(roomVoicePresentation({
  connection: 'connected', microphone: 'off', playback: 'active', canPublish: true,
}, 'webrtc', 'en').action, 'microphone-on');
assert.deepEqual(roomVoicePresentation({
  connection: 'connected', microphone: 'on', playback: 'active', canPublish: true,
}, 'webrtc', 'en').action, 'microphone-off');
assert.deepEqual(roomVoicePresentation({ connection: 'degraded' }, 'webrtc', 'en').action, 'retry');
assert.deepEqual(roomVoicePresentation(null, 'platform', 'en').label, 'Platform voice');
assert.deepEqual(roomVoicePresentation(null, 'text', 'en').label, 'Text only here');

console.log('PASS RC04 Listener definition, localization and truthful voice actions');
