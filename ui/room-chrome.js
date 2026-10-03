import { RoomSpeakerStrip } from './room-speaker-strip.js';
import { RoomListenerRail } from './room-listener-rail.js';
import { roomChromeCopy, roomVoicePresentation } from './room-chrome-controls.js';

/** Presentation only. Authority and media lifetime remain in injected callbacks. */
export class RoomChrome {
  constructor({ container, language = 'en', mode = 'webrtc', resolveAvatar,
    layout, copy = {}, onVoiceAction = () => {}, onChat = () => {}, onMicRole = () => {},
    onError = () => {}, theme = {} } = {}) {
    if (!container) throw new TypeError('RoomChrome container required');
    this.container = container;
    this.mode = mode;
    this.language = language;
    this.copy = { ...roomChromeCopy(language), ...copy };
    this.closed = false;
    this.abort = new AbortController();
    const d = container.ownerDocument;
    const node = (tag, cls) => { const el = d.createElement(tag); el.className = cls; return el; };
    this.root = node('section', 'wd-sdk wd-room-chrome');
    for (const [key, value] of Object.entries(theme)) {
      if (/^--[a-z][a-z0-9-]*$/.test(key)) this.root.style.setProperty(key, String(value));
    }
    const speakers = node('div', 'room-speakers'); speakers.setAttribute('role', 'list');
    const listeners = node('aside', 'room-listener-rail');
    this.voice = node('button', 'room-voice-primary'); this.voice.type = 'button';
    this.detail = node('p', 'room-voice-detail'); this.detail.setAttribute('role', 'status');
    this.messages = node('div', 'room-messages'); this.messages.setAttribute('role', 'log');
    const form = node('form', 'room-chat-input');
    this.input = node('input', 'room-chat-text'); this.input.maxLength = 500;
    this.input.setAttribute('aria-label', this.copy.chat);
    const send = node('button', 'room-chat-send'); send.type = 'submit'; send.textContent = this.copy.chat;
    form.append(this.input, send);
    this.members = node('div', 'room-member-controls');
    this.root.append(speakers, listeners, this.members, this.messages, this.detail, form, this.voice);
    container.append(this.root);
    this.speakers = new RoomSpeakerStrip({ container: speakers, language, layout, resolveAvatar });
    this.listeners = new RoomListenerRail({ container: listeners, label: this.copy.listener, resolveAvatar });
    const act = async (callback) => { try { await callback(); } catch (error) { if (!this.closed) onError(error); } };
    this.voice.addEventListener('click', () => act(() => onVoiceAction(this.voice.dataset.action)), { signal: this.abort.signal });
    form.addEventListener('submit', (event) => {
      event.preventDefault(); const text = this.input.value.trim(); if (!text) return;
      this.input.value = ''; act(() => onChat(text));
    }, { signal: this.abort.signal });
    this.members.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-member-id]');
      if (button && this.members.contains(button)) act(() => onMicRole(button.dataset.memberId, button.dataset.enabled === 'true'));
    }, { signal: this.abort.signal });
  }

  update(snapshot, voiceState = null) {
    if (this.closed) throw new Error('RoomChrome is destroyed');
    this.speakers.update(snapshot); this.listeners.render(snapshot);
    const view = roomVoicePresentation(voiceState, this.mode, this.language);
    this.voice.dataset.action = view.action; this.voice.textContent = view.actionLabel;
    this.voice.setAttribute('aria-pressed', String(voiceState?.microphone === 'on'));
    this.voice.disabled = ['starting', 'stopping'].includes(voiceState?.microphone);
    this.detail.textContent = view.detail;
    this.members.replaceChildren();
    // Host can render management; server must recheck every command.
    if (snapshot?.you?.control?.canManageMic === true) for (const member of snapshot.room?.members || []) {
      const button = this.container.ownerDocument.createElement('button'); button.type = 'button';
      button.dataset.memberId = member.id; button.dataset.enabled = String(!member.micRole);
      button.textContent = `${member.name}: ${member.micRole ? this.copy.removeMic : this.copy.inviteToMic}`;
      this.members.append(button);
    }
  }

  appendMessage({ name = '', text = '' } = {}) {
    if (this.closed) return;
    const item = this.container.ownerDocument.createElement('p');
    item.textContent = `${name}: ${text}`; this.messages.append(item);
    while (this.messages.children.length > 100) this.messages.firstElementChild.remove();
  }

  destroy() {
    if (this.closed) return;
    this.closed = true; this.abort.abort(); this.speakers.destroy(); this.listeners.destroy(); this.root.remove();
  }
}
