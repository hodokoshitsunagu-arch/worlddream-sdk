export class RoomInteractionSurface {
  constructor({ element, idleDelay = 900 } = {}) {
    if (!element) throw new TypeError('interaction surface element is required');
    this.element = element;
    this.idleDelay = Math.max(0, Number(idleDelay) || 0);
    this.reasons = new Set();
    this.abort = new AbortController();
    this.idleTimer = 0;
    this.element.dataset.interaction = 'idle';
    const options = { signal: this.abort.signal };
    const hold = (reason) => { this.reasons.add(reason); this.#show(); };
    const release = (reason) => { this.reasons.delete(reason); this.#schedule(); };
    element.addEventListener('pointerenter', () => hold('pointer'), options);
    element.addEventListener('pointerleave', () => release('pointer'), options);
    element.addEventListener('pointerdown', () => hold('press'), options);
    for (const type of ['pointerup', 'pointercancel']) {
      element.addEventListener(type, () => release('press'), options);
    }
    element.addEventListener('touchstart', () => hold('touch'), { ...options, passive: true });
    for (const type of ['touchend', 'touchcancel']) {
      element.addEventListener(type, () => release('touch'), options);
    }
    element.addEventListener('focusin', () => hold('focus'), options);
    element.addEventListener('focusout', () => {
      setTimeout(() => {
        if (!element.contains(document.activeElement)) release('focus');
      });
    }, options);
    for (const type of ['click', 'input', 'keydown', 'wheel', 'scroll']) {
      element.addEventListener(type, () => this.pulse(), { ...options, passive: type === 'wheel' || type === 'scroll' });
    }
  }

  pulse() {
    this.#show();
    this.#schedule();
  }

  destroy() {
    this.abort.abort();
    clearTimeout(this.idleTimer);
    this.reasons.clear();
  }

  #show() {
    clearTimeout(this.idleTimer);
    this.element.classList.add('is-interacting');
    this.element.dataset.interaction = 'active';
  }

  #schedule() {
    clearTimeout(this.idleTimer);
    if (this.reasons.size) return;
    this.idleTimer = setTimeout(() => {
      if (this.reasons.size) return;
      this.element.classList.remove('is-interacting');
      this.element.dataset.interaction = 'idle';
    }, this.idleDelay);
  }
}
