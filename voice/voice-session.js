import { LiveKitVoiceProvider } from './voice-provider.js';

function reportedState(state) {
  if (state.connection === 'authorizing') return 'authorizing';
  if (state.connection === 'connecting') return 'connecting';
  if (state.connection === 'recovering') return 'recovering';
  if (state.connection === 'degraded') return 'degraded';
  if (state.connection !== 'connected') return 'not-connected';
  if (state.microphone === 'on') return 'microphone-on';
  if (state.canPublish && state.microphone === 'off') return 'microphone-off';
  if (state.playback === 'blocked') return 'playback-blocked';
  if (state.receivingAudio) return 'receiving';
  return 'connected';
}

export class VoiceSession {
  #client;
  #provider;
  #unsubscribe;
  #onState;
  #snapshot = null;
  #syncing = null;
  #closed = false;
  #lastReported = 'not-connected';
  #pendingReport = null;
  #reportTimer = null;
  #mediaReportDelayMs;
  #desiredPublish = null;
  #desiredScope = null;
  #forceRetry = false;
  #speaking = false;
  #speakingDesired = false;
  #speakingOffTimer = null;
  #speakingOffDelayMs;

  constructor({
    client, onState, providerFactory, speakingOffDelayMs = 320, mediaReportDelayMs = 80,
  } = {}) {
    if (!client) throw new TypeError('RoomClient is required');
    this.#client = client;
    this.#onState = onState || (() => {});
    this.#speakingOffDelayMs = Math.max(0, Number(speakingOffDelayMs) || 0);
    this.#mediaReportDelayMs = Math.max(0, Number(mediaReportDelayMs) || 0);
    this.#provider = providerFactory
      ? providerFactory({ authorize: () => this.#client.requestMediaAuthorization() })
      : new LiveKitVoiceProvider({
        authorize: () => this.#client.requestMediaAuthorization(),
      });
    this.#unsubscribe = this.#provider.subscribe((state) => this.#handleProviderState(state));
  }

  get state() { return this.#provider.state; }

  #clearReportTimer() {
    if (this.#reportTimer) clearTimeout(this.#reportTimer);
    this.#reportTimer = null;
    this.#pendingReport = null;
  }

  #publishMediaState(report) {
    if (!report || report === this.#lastReported || this.#closed) return;
    this.#lastReported = report;
    this.#client.reportMediaState(report);
  }

  #queueMediaState(report) {
    if (!report || report === this.#lastReported) return;
    const immediate = [
      'not-connected', 'recovering', 'degraded', 'microphone-on', 'microphone-off',
    ].includes(report);
    if (immediate || this.#mediaReportDelayMs === 0) {
      this.#clearReportTimer();
      this.#publishMediaState(report);
      return;
    }
    this.#pendingReport = report;
    if (this.#reportTimer) return;
    this.#reportTimer = setTimeout(() => {
      const pending = this.#pendingReport;
      this.#reportTimer = null;
      this.#pendingReport = null;
      this.#publishMediaState(pending);
    }, this.#mediaReportDelayMs);
  }

  #clearSpeakingTimer() {
    if (this.#speakingOffTimer) clearTimeout(this.#speakingOffTimer);
    this.#speakingOffTimer = null;
  }

  #publishSpeaking(next) {
    if (this.#speaking === next || this.#closed) return;
    this.#speaking = next;
    this.#client.reportSpeaking(next);
  }

  #syncSpeaking(state) {
    const next = state.speaking === true && state.connection === 'connected'
      && state.microphone === 'on' && this.#provider.canPublish;
    this.#speakingDesired = next;
    if (next) {
      this.#clearSpeakingTimer();
      this.#publishSpeaking(true);
      return;
    }
    if (!this.#speaking) return;
    if (state.connection !== 'connected' || state.microphone !== 'on') {
      this.#clearSpeakingTimer();
      this.#publishSpeaking(false);
      return;
    }
    if (this.#speakingOffTimer) return;
    this.#speakingOffTimer = setTimeout(() => {
      this.#speakingOffTimer = null;
      if (!this.#speakingDesired) this.#publishSpeaking(false);
    }, this.#speakingOffDelayMs);
  }

  #handleProviderState(state) {
    const publicState = { ...state, canPublish: this.#provider.canPublish };
    this.#onState(publicState);
    const report = reportedState(publicState);
    this.#queueMediaState(report);
    this.#syncSpeaking(publicState);
  }

  sync(snapshot, { force = false } = {}) {
    this.#snapshot = snapshot;
    this.#forceRetry ||= force;
    if (this.#closed) return Promise.resolve();
    if (this.#syncing) return this.#syncing;
    this.#syncing = (async () => {
      do {
        const current = this.#snapshot;
        this.#snapshot = null;
        const me = current?.room?.members?.find(
          (member) => member.id === current.you?.memberId,
        );
        if (!me) continue;
        const desiredPublish = me.micRole === true;
        const desiredChanged = this.#desiredPublish !== desiredPublish;
        const desiredScope = `${current.room.code}:${me.id}`;
        const scopeChanged = this.#desiredScope !== desiredScope;
        const retry = this.#forceRetry;
        this.#forceRetry = false;
        this.#desiredPublish = desiredPublish;
        this.#desiredScope = desiredScope;
        if (this.#provider.state.connection === 'connected'
            && this.#provider.canPublish === desiredPublish && !scopeChanged) continue;
        if (!desiredChanged && !scopeChanged && !retry) continue;
        if (this.#provider.state.connection !== 'idle') await this.#provider.disconnect();
        if (this.#closed) break;
        try { await this.#provider.connect(); } catch { /* text chat remains available */ }
      } while (this.#snapshot && !this.#closed);
    })().finally(() => { this.#syncing = null; });
    return this.#syncing;
  }

  retry() {
    if (this.#closed) return Promise.resolve();
    return this.sync(this.#snapshot || this.#client.snapshot, { force: true });
  }

  setMicrophoneIntent(enabled) {
    return this.#provider.setMicrophoneIntent(enabled);
  }

  activatePlayback() {
    return this.#provider.activatePlayback();
  }

  async suspend() {
    this.#clearSpeakingTimer();
    this.#clearReportTimer();
    this.#speakingDesired = false;
    this.#publishSpeaking(false);
    this.#lastReported = null;
    this.#desiredPublish = null;
    this.#desiredScope = null;
    await this.#provider.disconnect();
  }

  async close() {
    this.#clearSpeakingTimer();
    this.#clearReportTimer();
    this.#speakingDesired = false;
    this.#publishSpeaking(false);
    this.#closed = true;
    this.#snapshot = null;
    this.#desiredPublish = null;
    this.#desiredScope = null;
    this.#unsubscribe?.();
    await this.#provider.disconnect();
  }
}
