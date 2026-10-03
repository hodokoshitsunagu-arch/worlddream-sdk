export const VOICE_PROVIDER_CATALOG = Object.freeze({
  livekit: Object.freeze({ available: true, implemented: true }),
  agora: Object.freeze({ available: false, implemented: false }),
});
export const LIVEKIT_BROWSER_SDK_VERSION = '2.22.3';

const initialState = () => ({
  connection: 'idle',
  microphone: 'off',
  playback: 'unknown',
  receivingAudio: false,
  remoteAudioTracks: 0,
  speaking: false,
  errorCode: null,
});

function publicError(error, fallback = 'VOICE_UNAVAILABLE') {
  const code = String(error?.code || error?.name || fallback).toUpperCase();
  return Object.assign(new Error(error?.message || 'Room voice is unavailable.'), { code });
}

export class LiveKitVoiceProvider {
  #authorize;
  #loadSdk;
  #document;
  #room = null;
  #sdk = null;
  #listeners = new Set();
  #audio = new Map();
  #state = initialState();
  #connectPromise = null;
  #disconnectPromise = null;
  #generation = 0;
  #intentionalDisconnect = false;
  #authorization = null;
  #playbackActivated = false;

  constructor({
    authorize,
    loadSdk = () => import('livekit-client'),
    documentRef = globalThis.document,
  } = {}) {
    if (typeof authorize !== 'function') throw new TypeError('media authorization callback is required');
    this.#authorize = authorize;
    this.#loadSdk = loadSdk;
    this.#document = documentRef;
  }

  get state() { return { ...this.#state }; }
  get canPublish() { return this.#authorization?.canPublish === true; }

  subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('voice state listener must be a function');
    this.#listeners.add(listener);
    listener(this.state);
    return () => this.#listeners.delete(listener);
  }

  #update(patch) {
    this.#state = { ...this.#state, ...patch };
    for (const listener of this.#listeners) listener(this.state);
  }

  async connect() {
    if (this.#disconnectPromise) await this.#disconnectPromise;
    if (this.#state.connection === 'connected') return this.state;
    if (this.#connectPromise) return this.#connectPromise;
    const generation = ++this.#generation;
    this.#intentionalDisconnect = false;
    this.#connectPromise = (async () => {
      try {
        this.#update({ connection: 'authorizing', errorCode: null });
        const sdk = await this.#loadSdk();
        const authorization = await this.#authorize();
        if (authorization?.provider !== 'livekit'
            || !authorization.serverUrl || !authorization.participantToken) {
          throw publicError(null, 'MEDIA_AUTHORIZATION_INVALID');
        }
        if (generation !== this.#generation) return this.state;
        const room = new sdk.Room({ autoSubscribe: true });
        this.#sdk = sdk;
        this.#room = room;
        this.#authorization = {
          canPublish: authorization.canPublish === true,
          expiresAt: authorization.expiresAt,
        };
        this.#playbackActivated = false;
        this.#bindRoom(room, sdk, generation);
        this.#update({ connection: 'connecting', microphone: 'off' });
        await room.connect(authorization.serverUrl, authorization.participantToken, {
          autoSubscribe: true,
        });
        if (generation !== this.#generation) {
          room.disconnect();
          return this.state;
        }
        this.#update({
          connection: 'connected',
          playback: 'blocked',
          errorCode: null,
        });
        return this.state;
      } catch (error) {
        if (generation === this.#generation) {
          this.#clearAudio();
          try { this.#room?.disconnect(); } catch {}
          this.#room = null;
          this.#authorization = null;
          this.#update({
            connection: 'degraded',
            microphone: 'off',
            playback: 'unknown',
            receivingAudio: false,
            remoteAudioTracks: 0,
            speaking: false,
            errorCode: publicError(error).code,
          });
        }
        throw publicError(error);
      } finally {
        if (generation === this.#generation) this.#connectPromise = null;
      }
    })();
    return this.#connectPromise;
  }

  #bindRoom(room, sdk, generation) {
    const active = () => generation === this.#generation && room === this.#room;
    room.on(sdk.RoomEvent.Reconnecting, () => {
      if (active()) this.#update({ connection: 'recovering', speaking: false });
    });
    room.on(sdk.RoomEvent.Reconnected, () => {
      if (active()) this.#update({ connection: 'connected', errorCode: null });
    });
    room.on(sdk.RoomEvent.Disconnected, () => {
      if (active() && !this.#intentionalDisconnect) {
        this.#clearAudio();
        this.#update({
          connection: 'degraded', microphone: 'off', receivingAudio: false,
          remoteAudioTracks: 0, speaking: false, errorCode: 'PROVIDER_DISCONNECTED',
        });
      }
    });
    room.on(sdk.RoomEvent.AudioPlaybackStatusChanged, () => {
      if (!active()) return;
      if (room.canPlaybackAudio === false) {
        this.#playbackActivated = false;
        this.#update({ playback: 'blocked', receivingAudio: false });
      } else if (this.#playbackActivated) {
        this.#update({ playback: 'active', receivingAudio: this.#audio.size > 0 });
      }
    });
    room.on(sdk.RoomEvent.MediaDevicesError, (error) => {
      if (!active()) return;
      this.#update({
        microphone: 'denied', speaking: false,
        errorCode: publicError(error, 'MICROPHONE_UNAVAILABLE').code,
      });
    });
    room.on(sdk.RoomEvent.TrackSubscribed, (track) => {
      if (!active() || track?.kind !== 'audio') return;
      const key = track.sid || `audio-${this.#audio.size}`;
      const element = this.#document.createElement('audio');
      element.autoplay = false;
      element.playsInline = true;
      element.hidden = true;
      element.dataset.worlddreamRoomVoice = 'remote';
      track.attach(element);
      this.#document.body.append(element);
      this.#audio.set(key, { track, element });
      if (this.#playbackActivated) {
        void element.play().then(() => this.#update({
          playback: 'active', receivingAudio: true,
        })).catch(() => {
          this.#playbackActivated = false;
          this.#update({ playback: 'blocked', receivingAudio: false });
        });
      }
      this.#update({
        receivingAudio: this.#playbackActivated,
        remoteAudioTracks: this.#audio.size,
        playback: this.#playbackActivated ? 'active' : 'blocked',
      });
    });
    room.on(sdk.RoomEvent.TrackUnsubscribed, (track) => {
      if (!active()) return;
      const key = track?.sid;
      const attached = key && this.#audio.get(key);
      if (attached) {
        try { track.detach(attached.element); } catch {}
        attached.element.remove();
        this.#audio.delete(key);
      }
      this.#update({
        receivingAudio: this.#playbackActivated && this.#audio.size > 0,
        remoteAudioTracks: this.#audio.size,
      });
    });
    if (sdk.RoomEvent.ActiveSpeakersChanged) {
      room.on(sdk.RoomEvent.ActiveSpeakersChanged, (speakers = []) => {
        if (!active()) return;
        const local = room.localParticipant;
        const speaking = this.#state.microphone === 'on' && speakers.some(
          (participant) => participant === local
            || (participant?.identity && participant.identity === local?.identity),
        );
        if (speaking !== this.#state.speaking) this.#update({ speaking });
      });
    }
  }

  async setMicrophoneIntent(enabled) {
    const room = this.#room;
    if (!room || this.#state.connection !== 'connected') {
      throw publicError(null, 'VOICE_NOT_CONNECTED');
    }
    if (enabled && !this.canPublish) throw publicError(null, 'MIC_ROLE_REQUIRED');
    this.#update({
      microphone: enabled ? 'starting' : 'stopping',
      ...(enabled ? {} : { speaking: false }),
      errorCode: null,
    });
    try {
      await room.localParticipant.setMicrophoneEnabled(enabled === true);
      this.#update({ microphone: enabled ? 'on' : 'off', speaking: false, errorCode: null });
      return this.state;
    } catch (error) {
      const denied = ['NOTALLOWEDERROR', 'PERMISSION_DENIED', 'NOTFOUNDERROR']
        .includes(String(error?.name || error?.code || '').toUpperCase());
      this.#update({
        microphone: denied ? 'denied' : 'off',
        speaking: false,
        errorCode: denied ? 'MICROPHONE_DENIED' : publicError(error).code,
      });
      if (denied) {
        throw Object.assign(new Error('Microphone permission was denied.'), {
          code: 'MICROPHONE_DENIED', cause: error,
        });
      }
      throw publicError(error, 'VOICE_UNAVAILABLE');
    }
  }

  async activatePlayback() {
    if (!this.#room) throw publicError(null, 'VOICE_NOT_CONNECTED');
    try {
      await this.#room.startAudio();
      await Promise.all([...this.#audio.values()].map(({ element }) => element.play()));
      this.#playbackActivated = true;
      this.#update({
        playback: 'active', receivingAudio: this.#audio.size > 0, errorCode: null,
      });
      return this.state;
    } catch (error) {
      this.#playbackActivated = false;
      this.#update({ playback: 'blocked', errorCode: 'PLAYBACK_BLOCKED' });
      throw publicError(error, 'PLAYBACK_BLOCKED');
    }
  }

  #clearAudio() {
    for (const { track, element } of this.#audio.values()) {
      try { track.detach(element); } catch {}
      element.remove();
    }
    this.#audio.clear();
  }

  disconnect() {
    if (this.#disconnectPromise) return this.#disconnectPromise;
    const operation = (async () => {
      ++this.#generation;
      this.#connectPromise = null;
      this.#intentionalDisconnect = true;
      const room = this.#room;
      this.#room = null;
      this.#authorization = null;
      this.#playbackActivated = false;
      this.#clearAudio();
      this.#update({
        connection: 'disconnecting', microphone: 'off', playback: 'unknown',
        receivingAudio: false, remoteAudioTracks: 0, speaking: false, errorCode: null,
      });
      if (room) {
        try { await room.localParticipant.setMicrophoneEnabled(false); } catch {}
        try { await Promise.resolve(room.disconnect()); } catch {}
        try { room.removeAllListeners?.(); } catch {}
      }
      this.#state = initialState();
      for (const listener of this.#listeners) listener(this.state);
    })();
    const tracked = operation.finally(() => {
      if (this.#disconnectPromise === tracked) this.#disconnectPromise = null;
    });
    this.#disconnectPromise = tracked;
    return this.#disconnectPromise;
  }
}
