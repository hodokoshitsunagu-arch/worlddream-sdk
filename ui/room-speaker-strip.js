import { roomSpeakerLayout } from './room-speaker-layout.js';

const STATUS = Object.freeze({
  offline: 'Offline',
  'not-connected': 'Voice off',
  authorizing: 'Authorizing',
  connecting: 'Connecting',
  connected: 'Connected',
  receiving: 'Listening',
  'playback-blocked': 'Needs audio tap',
  'microphone-on': 'Microphone on',
  'microphone-off': 'Muted',
  'revocation-pending': 'Voice cleanup pending',
  recovering: 'Recovering',
  degraded: 'Voice interrupted',
  speaking: 'Speaking',
});

const LOCAL_STATUS = Object.freeze({
  zh: Object.freeze({ offline: '离线', 'not-connected': '语音未开', authorizing: '授权中', connecting: '连接中', connected: '已连接', receiving: '收听中', 'playback-blocked': '需点击播放', 'microphone-on': '麦克风已开', 'microphone-off': '静音', 'revocation-pending': '清理中', recovering: '恢复中', degraded: '语音中断', speaking: '说话中' }),
  ja: Object.freeze({ offline: 'オフライン', 'not-connected': 'ボイスオフ', authorizing: '認証中', connecting: '接続中', connected: '接続済み', receiving: '聴取中', 'playback-blocked': 'タップが必要', 'microphone-on': 'マイクオン', 'microphone-off': 'ミュート', 'revocation-pending': 'クリーンアップ中', recovering: '復旧中', degraded: 'ボイス中断', speaking: '発言中' }),
});
const STRIP_LABEL = Object.freeze({
  en: (count) => count ? `Microphone roles, ${count} occupied` : 'No occupied microphone roles',
  zh: (count) => count ? `麦位，已占用 ${count} 个` : '暂无已占用麦位',
  ja: (count) => count ? `マイク枠、${count} 件使用中` : '使用中のマイク枠はありません',
});

const MASCOTS = Object.freeze(['🦊', '🐧', '🐼', '🦁', '🐰', '🐯', '🐨', '🐸']);

function mascot(member) {
  const source = String(member?.id || member?.name || '?');
  let hash = 0;
  for (const character of source) hash = ((hash * 31) + character.codePointAt(0)) >>> 0;
  return MASCOTS[hash % MASCOTS.length];
}

function avatar(member, resolveAvatar) {
  const node = document.createElement('span');
  node.className = 'room-speaker-avatar';
  if (member.avatar) {
    const image = document.createElement('img');
    image.src = resolveAvatar(member.avatar, member);
    image.alt = '';
    node.append(image);
  } else node.textContent = mascot(member);
  const microphone = document.createElement('span');
  microphone.className = 'room-speaker-mic-badge';
  microphone.setAttribute('aria-hidden', 'true');
  const microphoneOn = member.mediaState === 'microphone-on';
  microphone.dataset.state = microphoneOn ? 'on' : 'off';
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('focusable', 'false');
  icon.innerHTML = microphoneOn
    ? '<rect x="8" y="3" width="8" height="12" rx="4"/><path d="M5 11a7 7 0 0 0 14 0m-7 7v3m-4 0h8"/>'
    : '<path d="M9 5v6a3 3 0 0 0 4.7 2.5M15 9V6a3 3 0 0 0-4.8-2.4M5 11a7 7 0 0 0 11.5 5.4M19 11a7 7 0 0 1-.8 3.2M12 18v3m-4 0h8M3 3l18 18"/>';
  microphone.append(icon);
  node.append(microphone);
  return node;
}

function visualState(member) {
  if (!member.online) return 'offline';
  if (member.speaking === true && member.mediaState === 'microphone-on') return 'speaking';
  return STATUS[member.mediaState] ? member.mediaState : 'not-connected';
}

export class RoomSpeakerStrip {
  constructor({ container, language = 'en', layout, resolveAvatar = (url) => url } = {}) {
    if (!container) throw new TypeError('speaker strip container is required');
    this.container = container;
    this.resolveAvatar = resolveAvatar;
    this.destroyed = false;
    this.status = LOCAL_STATUS[language] || STATUS;
    this.stripLabel = STRIP_LABEL[language] || STRIP_LABEL.en;
    this.layout = roomSpeakerLayout(layout);
    container.dataset.capacity = String(this.layout.capacity);
    container.dataset.layout = this.layout.preset;
    container.style.setProperty('--room-speaker-item-size', `${this.layout.itemSize}px`);
    container.style.setProperty('--room-speaker-gap', `${this.layout.gap}px`);
    container.style.setProperty('--room-speaker-padding', `${this.layout.padding}px`);
    container.style.setProperty('--room-speaker-strip-max', `${this.layout.stripMax}px`);
  }

  render(snapshot) {
    if (this.destroyed) throw new Error('Speaker strip is destroyed');
    const speakers = (snapshot?.room?.members || []).filter((member) => member.micRole).slice(0, 8);
    this.container.replaceChildren();
    this.container.hidden = speakers.length === 0;
    this.container.tabIndex = speakers.length ? 0 : -1;
    this.container.setAttribute('aria-label', this.stripLabel(speakers.length));
    for (const member of speakers) {
      const state = visualState(member);
      const item = document.createElement('article');
      item.className = 'room-speaker';
      item.dataset.memberId = member.id;
      item.dataset.state = state;
      item.setAttribute('role', 'listitem');
      item.setAttribute('aria-label', `${member.name}, ${this.status[state]}`);
      const name = document.createElement('strong');
      name.className = 'room-speaker-name';
      name.textContent = member.name;
      const status = document.createElement('small');
      status.className = 'room-speaker-status';
      status.textContent = this.status[state];
      item.append(avatar(member, this.resolveAvatar), name, status);
      this.container.append(item);
    }
    return speakers.length;
  }

  update(snapshot) { return this.render(snapshot); }

  destroy() {
    this.destroyed = true;
    this.container.replaceChildren();
  }
}

export { visualState as roomSpeakerVisualState };
