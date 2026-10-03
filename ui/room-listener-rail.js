import { roomListeners } from './room-chrome-controls.js';
import { RoomInteractionSurface } from './room-interaction-surface.js';

const MASCOTS = Object.freeze(['🦊', '🐧', '🐼', '🦁', '🐰', '🐯', '🐨', '🐸']);

function mascot(member) {
  const source = String(member?.id || member?.name || '?');
  let hash = 0;
  for (const character of source) hash = ((hash * 31) + character.codePointAt(0)) >>> 0;
  return MASCOTS[hash % MASCOTS.length];
}

function avatar(member, resolveAvatar) {
  const node = document.createElement('span');
  node.className = 'avatar';
  if (member.avatar) {
    const image = document.createElement('img');
    image.src = resolveAvatar(member.avatar, member);
    image.alt = '';
    node.append(image);
  } else node.textContent = mascot(member);
  return node;
}

function scrollCue(direction, label) {
  const cue = document.createElement('button');
  cue.type = 'button';
  cue.className = 'room-listener-scroll-cue';
  cue.dataset.direction = direction;
  cue.dataset.active = 'false';
  cue.setAttribute('aria-label', label);
  const path = direction === 'up' ? 'm6 15 6-6 6 6' : 'm6 9 6 6 6-6';
  cue.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`;
  cue.disabled = true;
  return cue;
}

export class RoomListenerRail {
  constructor({
    container, label = 'listener', previousLabel = 'Previous listeners', moreLabel = 'More listeners',
    resolveAvatar = (url) => url,
  } = {}) {
    if (!container) throw new TypeError('listener rail container is required');
    this.container = container;
    this.resolveAvatar = resolveAvatar;
    this.label = label;
    this.frame = 0;
    this.abort = new AbortController();
    this.scroller = document.createElement('div');
    this.scroller.className = 'room-listener-scroll';
    this.scroller.setAttribute('role', 'list');
    this.scroller.setAttribute('aria-label', container.getAttribute('aria-label') || moreLabel);
    this.upCue = scrollCue('up', previousLabel);
    this.downCue = scrollCue('down', moreLabel);
    container.removeAttribute('role');
    container.replaceChildren(this.upCue, this.scroller, this.downCue);
    this.activity = new RoomInteractionSurface({ element: container });
    this.scroller.addEventListener('scroll', () => {
      this.activity.pulse();
      this.#scheduleOverflow();
    }, { signal: this.abort.signal, passive: true });
    for (const cue of [this.upCue, this.downCue]) {
      cue.addEventListener('click', () => {
        const distance = Math.max(47, this.scroller.clientHeight * .45);
        this.scroller.scrollBy({
          top: cue.dataset.direction === 'up' ? -distance : distance,
          behavior: 'smooth',
        });
      }, { signal: this.abort.signal });
    }
    this.observer = typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => this.#scheduleOverflow()) : null;
    this.observer?.observe(container);
    this.observer?.observe(this.scroller);
  }

  render(snapshot) {
    const listeners = roomListeners(snapshot);
    this.container.hidden = listeners.length === 0;
    this.scroller.replaceChildren();
    this.scroller.tabIndex = listeners.length ? 0 : -1;
    for (const member of listeners) {
      const item = document.createElement('span');
      item.className = 'room-listener-avatar';
      item.dataset.memberId = member.id;
      item.setAttribute('role', 'listitem');
      item.setAttribute('aria-label', `${member.name}, ${this.label}`);
      const name = document.createElement('span');
      name.className = 'room-listener-name';
      name.textContent = member.name;
      item.append(avatar(member, this.resolveAvatar), name);
      this.scroller.append(item);
    }
    this.#scheduleOverflow();
    return listeners.length;
  }

  destroy() {
    cancelAnimationFrame(this.frame);
    this.observer?.disconnect();
    this.abort.abort();
    this.activity.destroy();
    this.container.replaceChildren();
  }

  #scheduleOverflow() {
    cancelAnimationFrame(this.frame);
    this.frame = requestAnimationFrame(() => this.#updateOverflow());
  }

  #updateOverflow() {
    const maxScroll = Math.max(0, this.scroller.scrollHeight - this.scroller.clientHeight);
    const hasOverflow = maxScroll > 1;
    const canScrollUp = hasOverflow && this.scroller.scrollTop > 1;
    const canScrollDown = hasOverflow && this.scroller.scrollTop < maxScroll - 1;
    this.container.dataset.scrollPosition = !hasOverflow
      ? 'none' : !canScrollUp ? 'start' : !canScrollDown ? 'end' : 'middle';
    for (const [cue, active] of [[this.upCue, canScrollUp], [this.downCue, canScrollDown]]) {
      cue.dataset.active = String(active);
      cue.disabled = !active;
    }
  }
}
