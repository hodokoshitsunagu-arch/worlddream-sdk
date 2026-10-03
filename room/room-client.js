import { randomClientId } from './random-id.js';

const roomWsUrl = () => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/room-ws`;
const HANDOFF_CONFIRM_RETRY_DELAY_MS = 500;
const HANDOFF_CONFIRM_MAX_ATTEMPTS = 32;

export class RoomClient {
  constructor({ onEvent, onState, url = roomWsUrl, WebSocket: Socket = globalThis.WebSocket, storage = globalThis.localStorage, storagePrefix = 'worlddream.room.resume.', reauthenticateUrl = (code) => `/rooms.html?code=${encodeURIComponent(code)}` } = {}) {
    this.storage = storage;
    this.storagePrefix = storagePrefix;
    this.url = url;
    this.Socket = Socket;
    this.reauthenticateUrl = reauthenticateUrl;
    this.onEvent = onEvent || (() => {});
    this.onState = onState || (() => {});
    this.socket = null;
    this.snapshot = null;
    this.resumeToken = null;
    this.intent = null;
    this.closedByUser = false;
    this.leaveRequested = false;
    this.reconnectTimer = null;
    this.pendingRequests = new Map();
    this.handoffResumeToken = null;
    this.handoffResumeExpiresAt = null;
    this.handoffResumeAttemptId = null;
    this.gameCatalog = [];
    this.gameView = null;
    this.gameRevisions = new Map();
  }

  async enter(intent) {
    this.intent = { ...intent };
    if (this.intent.type === 'room.handoff.join' && !this.intent.handoffAttemptId) {
      this.intent.handoffAttemptId = `${randomClientId()}-handoff`;
    }
    if (this.intent.type === 'room.handoff.resume' && !this.intent.handoffAttemptId) {
      this.intent.handoffAttemptId = this.#newHandoffAttemptId('continuation');
    }
    if (intent.type !== 'room.handoff.resume') {
      this.handoffResumeToken = null;
      this.handoffResumeExpiresAt = null;
      this.handoffResumeAttemptId = null;
    }
    this.closedByUser = false;
    this.leaveRequested = false;
    const handoffConfirmation = this.intent.type === 'room.handoff.join';
    const attempts = handoffConfirmation ? HANDOFF_CONFIRM_MAX_ATTEMPTS : 1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        return await this.#dial(this.intent);
      } catch (error) {
        const retryable = ['CONNECTION_CLOSED', 'CONNECTION_TIMEOUT', 'NO_SERVER',
          'HANDOFF_IN_PROGRESS'].includes(error?.code);
        if (!retryable || this.closedByUser || attempt === attempts - 1) throw error;
        await new Promise((resolve) => setTimeout(resolve, HANDOFF_CONFIRM_RETRY_DELAY_MS));
      }
    }
    throw Object.assign(new Error('Browser handoff could not be confirmed.'), {
      code: 'CONNECTION_CLOSED',
    });
  }

  #dial(intent) {
    return new Promise((resolve, reject) => {
      const socket = new this.Socket(typeof this.url === 'function' ? this.url() : this.url);
      this.socket = socket;
      let ready = false;
      const timeout = setTimeout(() => {
        reject(Object.assign(new Error('Room connection timed out.'), { code: 'CONNECTION_TIMEOUT' }));
        socket.close();
      }, 12_000);
      this.onState('connecting');
      socket.onopen = () => socket.send(JSON.stringify(intent));
      socket.onerror = () => {
        if (!ready) reject(Object.assign(new Error('Could not reach the room service.'), { code: 'NO_SERVER' }));
      };
      socket.onmessage = (event) => {
        if (this.socket !== socket) return;
        let message;
        try { message = JSON.parse(event.data); } catch { return; }
        if (message.type === 'room.snapshot') {
          this.snapshot = message;
          const current = message.room?.currentGame?.gameSessionId || null;
          if (this.gameView && this.gameView.gameSessionId !== current) {
            const prior = this.gameView.gameSessionId;
            this.gameView = null;
            this.onEvent({ type: 'game.cleared', gameSessionId: prior });
          }
        }
        const pending = message.requestId && this.pendingRequests.get(message.requestId);
        if (pending && ['room.media.authorized', 'room.handoff.issued'].includes(message.type)) {
          this.pendingRequests.delete(message.requestId);
          clearTimeout(pending.timer);
          pending.resolve(message);
          return;
        }
        if (pending && message.type === 'room.error') {
          this.pendingRequests.delete(message.requestId);
          clearTimeout(pending.timer);
          pending.reject(Object.assign(new Error(message.message), {
            code: message.code,
            details: message.details || {},
          }));
          return;
        }
        if (message.type === 'game.catalog') this.gameCatalog = message.games || [];
        if (message.type === 'game.view') {
          const current = this.snapshot?.room?.currentGame?.gameSessionId;
          const last = this.gameRevisions.get(message.gameSessionId) || -1;
          if (message.roomId !== this.snapshot?.room?.code
              || message.gameSessionId !== current || Number(message.revision) <= last) return;
          this.gameRevisions.set(message.gameSessionId, Number(message.revision));
          this.gameView = message;
        }
        if (message.type === 'game.event') {
          const current = this.snapshot?.room?.currentGame?.gameSessionId;
          if (message.roomId !== this.snapshot?.room?.code || message.gameSessionId !== current) return;
        }
        if (message.type === 'room.chat' && message.roomId !== this.snapshot?.room?.code) return;
        if (message.type === 'room.ready') {
          ready = true;
          clearTimeout(timeout);
          if (message.resumeToken) {
            this.resumeToken = message.resumeToken;
            this.storage?.setItem(`${this.storagePrefix}${message.code}`, message.resumeToken);
          }
          if (message.handoffResumeToken) {
            this.handoffResumeToken = message.handoffResumeToken;
            this.handoffResumeExpiresAt = message.handoffResumeExpiresAt || null;
            this.handoffResumeAttemptId = null;
          }
          this.onState('connected');
          if (this.leaveRequested) this.send('room.leave');
          resolve(message);
        }
        if (!ready && message.type === 'room.error') {
          clearTimeout(timeout);
          const error = Object.assign(new Error(message.message), {
            code: message.code,
            details: message.details || {},
          });
          reject(error);
          socket.close();
          return;
        }
        if ([
          'room.control.revoked', 'room.connection.replaced', 'room.expired',
          'room.authentication.required',
        ].includes(message.type)) {
          this.closedByUser = true;
        }
        if (message.type === 'room.left') {
          this.leaveRequested = false;
          this.closedByUser = true;
          this.handoffResumeToken = null;
          this.handoffResumeExpiresAt = null;
          this.handoffResumeAttemptId = null;
        }
        if (message.type === 'room.control.revoked') this.onState('revoked');
        if (message.type === 'room.authentication.required') {
          this.onState('authentication-required');
        }
        this.onEvent(message);
      };
      socket.onclose = () => {
        clearTimeout(timeout);
        if (this.socket !== socket) return;
        this.#rejectPending('CONNECTION_CLOSED', 'Room connection closed.');
        this.onState(this.closedByUser ? 'closed' : 'reconnecting');
        if (!ready) reject(Object.assign(new Error('Room connection closed.'), { code: 'CONNECTION_CLOSED' }));
        if (ready && !this.closedByUser && this.snapshot?.room?.code) this.#scheduleReconnect();
      };
    });
  }

  #scheduleReconnect() {
    if (this.reconnectTimer || this.closedByUser) return;
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      const code = this.snapshot.room.code;
      try {
        if (this.handoffResumeToken && !this.handoffResumeAttemptId) {
          this.handoffResumeAttemptId = this.#newHandoffAttemptId('continuation');
        }
        await this.#dial(this.handoffResumeToken ? {
          type: 'room.handoff.resume',
          handoffResumeToken: this.handoffResumeToken,
          handoffAttemptId: this.handoffResumeAttemptId,
        } : {
          type: 'room.join',
          code,
          name: this.intent?.name,
          resumeToken: this.storage?.getItem(`${this.storagePrefix}${code}`),
          requireAuth: this.snapshot?.you?.authenticated === true,
        });
      } catch (error) {
        let failure = error;
        let failedCode = code;
        const committedMove = this.#committedMoveIntent(error, code);
        if (committedMove) {
          try {
            await this.#dial(committedMove);
            return;
          } catch (moveError) {
            failure = moveError;
            failedCode = committedMove.code;
          }
        }
        if (this.#stopRecovery(failure, failedCode)) return;
        this.#scheduleReconnect();
      }
    }, 1_500);
  }

  #committedMoveIntent(error, attemptedCode) {
    const activeRoom = String(error?.details?.activeRoom || '').trim().toUpperCase();
    if (error?.code !== 'TAKEOVER_REQUIRED' || error?.details?.recoverable !== true
        || !/^[A-Z]{4}$/.test(activeRoom) || activeRoom === attemptedCode) return null;
    return {
      type: 'room.join',
      code: activeRoom,
      name: this.intent?.name,
      resumeToken: this.storage?.getItem(`${this.storagePrefix}${activeRoom}`),
      requireAuth: true,
    };
  }

  #stopRecovery(error, code) {
    const reason = error?.code;
    const moved = ['TAKEOVER_REQUIRED', 'CONTROL_REVOKED'].includes(reason);
    const authentication = reason === 'AUTH_REQUIRED';
    const expired = reason === 'ROOM_EXPIRED';
    const unavailable = reason === 'ROOM_NOT_FOUND';
    const handoffEnded = ['HANDOFF_INVALID', 'HANDOFF_EXPIRED'].includes(reason);
    if (!moved && !authentication && !expired && !unavailable && !handoffEnded) return false;
    const leaveNotCompleted = this.leaveRequested;
    this.closedByUser = true;
    this.leaveRequested = false;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const reauthenticate = this.reauthenticateUrl(code);
    if (leaveNotCompleted) {
      this.onState(authentication ? 'authentication-required' : moved ? 'revoked' : 'closed');
      this.onEvent({
        type: 'room.leave.not-completed',
        code,
        reason,
        ...(authentication ? { reauthenticate } : {}),
      });
      return true;
    }
    if (authentication) {
      this.onState('authentication-required');
      this.onEvent({ type: 'room.authentication.required', code, reason, reauthenticate });
      return true;
    }
    if (expired) {
      this.onState('closed');
      this.onEvent({ type: 'room.expired', code, reason });
      return true;
    }
    if (handoffEnded) {
      this.handoffResumeToken = null;
      this.handoffResumeExpiresAt = null;
      this.handoffResumeAttemptId = null;
      this.onState('closed');
      this.onEvent({ type: 'room.handoff.recovery.failed', code, reason });
      return true;
    }
    this.onState(moved ? 'revoked' : 'closed');
    this.onEvent({
      type: moved ? 'room.control.revoked' : 'room.unavailable', code, reason,
    });
    return true;
  }

  send(type, fields = {}) {
    if (this.socket?.readyState !== this.Socket.OPEN) return false;
    this.socket.send(JSON.stringify({ type, ...fields }));
    return true;
  }

  #newHandoffAttemptId(kind) {
    return `${randomClientId()}-${kind}`;
  }

  sendChat(text) { return this.send('room.chat.send', { text }); }
  setVisibility(visibility) { return this.send('room.visibility.set', { visibility }); }
  setMicRole(memberId, enabled) { return this.send('room.mic-role.set', { memberId, enabled }); }
  createPartyDestination() { return this.send('party.destination.invite'); }
  followPartyDestination(destinationId) {
    return this.send('party.destination.follow', { destinationId });
  }
  createPlatformInvite(requestId = randomClientId()) {
    return this.send('room.invite.create', { requestId });
  }
  acceptPlatformInvite(token) { return this.send('room.invite.accept', { token }); }
  requestSnapshot() { return this.send('room.snapshot.get'); }
  reportMediaState(state) { return this.send('room.media.state', { state }); }
  reportSpeaking(speaking) { return this.send('room.media.speaking', { speaking: speaking === true }); }

  requestMediaAuthorization() {
    return this.#request('room.media.authorize');
  }

  issueBrowserHandoff() {
    return this.#request('room.handoff.issue');
  }

  #request(type, fields = {}, timeoutMs = 8_000) {
    const requestId = randomClientId();
    return new Promise((resolve, reject) => {
      if (this.socket?.readyState !== this.Socket.OPEN) {
        reject(Object.assign(new Error('Room connection is unavailable.'), {
          code: 'CONNECTION_CLOSED',
        }));
        return;
      }
      const timer = setTimeout(() => {
        this.pendingRequests.delete(requestId);
        reject(Object.assign(new Error('Room request timed out.'), { code: 'REQUEST_TIMEOUT' }));
      }, timeoutMs);
      this.pendingRequests.set(requestId, { resolve, reject, timer });
      if (!this.send(type, { ...fields, requestId })) {
        clearTimeout(timer);
        this.pendingRequests.delete(requestId);
        reject(Object.assign(new Error('Room connection is unavailable.'), {
          code: 'CONNECTION_CLOSED',
        }));
      }
    });
  }

  #rejectPending(code, message) {
    for (const pending of this.pendingRequests.values()) {
      clearTimeout(pending.timer);
      pending.reject(Object.assign(new Error(message), { code }));
    }
    this.pendingRequests.clear();
  }

  selectGame(gameId, config = {}) {
    return this.send('game.select', {
      roomId: this.snapshot?.room?.code, gameId, config,
      operationId: randomClientId(),
    });
  }
  joinGame(gameSessionId = this.snapshot?.room?.currentGame?.gameSessionId) {
    return this.send('game.join', {
      roomId: this.snapshot?.room?.code, gameSessionId,
      operationId: randomClientId(),
    });
  }
  leaveGame(gameSessionId = this.snapshot?.room?.currentGame?.gameSessionId) {
    return this.send('game.leave', {
      roomId: this.snapshot?.room?.code, gameSessionId,
      operationId: randomClientId(),
    });
  }
  startGame(gameSessionId = this.snapshot?.room?.currentGame?.gameSessionId) {
    return this.send('game.start', {
      roomId: this.snapshot?.room?.code, gameSessionId,
      operationId: randomClientId(),
    });
  }
  sendGameAction(gameSessionId, action) {
    return this.send('game.action', {
      roomId: this.snapshot?.room?.code, gameSessionId, action,
      operationId: randomClientId(),
    });
  }
  startEndVote(gameSessionId = this.snapshot?.room?.currentGame?.gameSessionId) {
    return this.send('game.vote.start', {
      roomId: this.snapshot?.room?.code, gameSessionId,
      operationId: randomClientId(),
    });
  }
  castEndVote(approve, gameSessionId = this.snapshot?.room?.currentGame?.gameSessionId) {
    return this.send('game.vote.cast', {
      roomId: this.snapshot?.room?.code, gameSessionId, approve: approve === true,
      operationId: randomClientId(),
    });
  }

  leave() {
    this.leaveRequested = true;
    this.closedByUser = false;
    if (!this.send('room.leave') && !this.reconnectTimer) this.#scheduleReconnect();
  }

  close() {
    this.closedByUser = true;
    this.leaveRequested = false;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.handoffResumeToken = null;
    this.handoffResumeExpiresAt = null;
    this.handoffResumeAttemptId = null;
    this.#rejectPending('CONNECTION_CLOSED', 'Room connection closed.');
    try { this.socket?.close(); } catch {}
  }
}
