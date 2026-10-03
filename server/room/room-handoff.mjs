import {
  createHash, randomBytes, randomUUID, timingSafeEqual,
} from 'node:crypto';

const HANDOFF = /^wh1\.([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/i;
const CONTINUATION = /^wc1\.([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/i;
const ATTEMPT = /^[A-Za-z0-9_-]{16,80}$/;

function domainError(code, message = code) {
  return Object.assign(new Error(message), { code });
}

function digest(value) {
  return createHash('sha256').update(value).digest();
}

export function createRoomHandoffService({
  ttlMs = 2 * 60 * 1_000,
  continuationTtlMs = 5 * 60 * 1_000,
  confirmationRetryTtlMs = 15_000,
  maximumTickets = 2_048,
  clock = { now: () => Date.now() },
} = {}) {
  const tickets = new Map();
  const byMember = new Map();
  const continuations = new Map();
  const continuationByMember = new Map();

  function sweep() {
    const now = clock.now();
    for (const [id, ticket] of tickets) {
      const deadline = ticket.controlRevision ? ticket.receiptExpiresAt
        : ticket.inProgress ? ticket.sessionExpiresAt : ticket.expiresAt;
      if (deadline > now) continue;
      tickets.delete(id);
      if (byMember.get(ticket.memberKey) === id) byMember.delete(ticket.memberKey);
    }
    for (const [id, ticket] of continuations) {
      const deadline = ticket.completed ? ticket.receiptExpiresAt
        : ticket.inProgress ? ticket.sessionExpiresAt : ticket.expiresAt;
      if (deadline > now) continue;
      continuations.delete(id);
      if (continuationByMember.get(ticket.memberKey) === id) {
        continuationByMember.delete(ticket.memberKey);
      }
    }
  }

  return {
    issue({ roomCode, memberId, accountId, sessionId, sessionExpiresAt }) {
      if (!roomCode || !memberId || !accountId || !sessionId || !sessionExpiresAt) {
        throw domainError('AUTH_REQUIRED', 'an authenticated RoomMember is required');
      }
      sweep();
      const memberKey = `${roomCode}:${memberId}`;
      const previousId = byMember.get(memberKey);
      if (previousId) tickets.delete(previousId);
      if (tickets.size >= maximumTickets) {
        throw domainError('HANDOFF_UNAVAILABLE', 'too many browser handoffs are pending');
      }
      const id = randomUUID();
      const secret = randomBytes(32).toString('base64url');
      const expiresAt = Math.min(sessionExpiresAt, clock.now() + ttlMs);
      if (expiresAt <= clock.now()) {
        throw domainError('HANDOFF_EXPIRED', 'browser handoff session has expired');
      }
      tickets.set(id, {
        id,
        hash: digest(secret),
        roomCode,
        memberId,
        accountId,
        sessionId,
        sessionExpiresAt,
        memberKey,
        expiresAt,
      });
      byMember.set(memberKey, id);
      return { token: `wh1.${id}.${secret}`, expiresAt };
    },

    consume(token, attemptId) {
      const match = HANDOFF.exec(String(token || ''));
      if (!match) throw domainError('HANDOFF_INVALID', 'browser handoff is invalid');
      const ticket = tickets.get(match[1]);
      if (!ticket) throw domainError('HANDOFF_INVALID', 'browser handoff is invalid or already used');
      const deadline = ticket.controlRevision ? ticket.receiptExpiresAt : ticket.expiresAt;
      if (!ticket.inProgress && deadline <= clock.now()) {
        tickets.delete(ticket.id);
        if (byMember.get(ticket.memberKey) === ticket.id) byMember.delete(ticket.memberKey);
        throw domainError('HANDOFF_EXPIRED', 'browser handoff has expired');
      }
      const supplied = digest(match[2]);
      if (supplied.length !== ticket.hash.length || !timingSafeEqual(supplied, ticket.hash)) {
        throw domainError('HANDOFF_INVALID', 'browser handoff is invalid');
      }
      const normalizedAttempt = String(attemptId || '');
      if (!ATTEMPT.test(normalizedAttempt)) {
        throw domainError('HANDOFF_INVALID', 'browser handoff confirmation is invalid');
      }
      if (ticket.attemptId && ticket.attemptId !== normalizedAttempt) {
        throw domainError('HANDOFF_INVALID', 'browser handoff was confirmed by another attempt');
      }
      if (ticket.inProgress) {
        throw domainError('HANDOFF_IN_PROGRESS', 'browser handoff confirmation is still in progress');
      }
      const reconcile = Boolean(ticket.controlRevision);
      ticket.attemptId = normalizedAttempt;
      ticket.inProgress = true;
      const grant = { ...ticket };
      delete grant.hash;
      delete grant.memberKey;
      delete grant.attemptId;
      delete grant.inProgress;
      delete grant.controlRevision;
      return {
        ...grant,
        reconcile,
        ...(ticket.controlRevision ? { controlRevision: ticket.controlRevision } : {}),
        ...(ticket.continuation ? { continuation: { ...ticket.continuation } } : {}),
      };
    },

    complete(id, controlRevision, continuation = null) {
      const ticket = tickets.get(id);
      if (!ticket || !controlRevision) {
        throw domainError('HANDOFF_INVALID', 'browser handoff confirmation is no longer valid');
      }
      if (!ticket.controlRevision) {
        ticket.controlRevision = controlRevision;
        if (continuation) ticket.continuation = { ...continuation };
        ticket.receiptExpiresAt = Math.min(
          ticket.sessionExpiresAt, clock.now() + confirmationRetryTtlMs,
        );
      }
      ticket.inProgress = false;
    },

    fail(id) {
      const ticket = tickets.get(id);
      if (ticket) {
        ticket.inProgress = false;
        if (!ticket.controlRevision) ticket.attemptId = null;
      }
    },

    assertCurrent(id) {
      const ticket = tickets.get(id);
      if (!ticket || byMember.get(ticket.memberKey) !== id) {
        throw domainError('HANDOFF_INVALID', 'browser handoff is no longer current');
      }
      return true;
    },

    issueContinuation({
      roomCode, memberId, accountId, sessionId, sessionExpiresAt, controlRevision,
    }) {
      if (!roomCode || !memberId || !accountId || !sessionId
          || !sessionExpiresAt || !controlRevision) {
        throw domainError('HANDOFF_INVALID', 'browser handoff continuation is invalid');
      }
      sweep();
      const memberKey = `${roomCode}:${memberId}`;
      const previousId = continuationByMember.get(memberKey);
      if (previousId) continuations.delete(previousId);
      if (continuations.size >= maximumTickets) {
        throw domainError('HANDOFF_UNAVAILABLE', 'too many browser handoffs are pending');
      }
      const id = randomUUID();
      const secret = randomBytes(32).toString('base64url');
      const expiresAt = Math.min(sessionExpiresAt, clock.now() + continuationTtlMs);
      if (expiresAt <= clock.now()) {
        throw domainError('HANDOFF_EXPIRED', 'browser handoff session has expired');
      }
      continuations.set(id, {
        id, hash: digest(secret), roomCode, memberId, accountId, sessionId,
        sessionExpiresAt, controlRevision, memberKey, expiresAt,
      });
      continuationByMember.set(memberKey, id);
      return { token: `wc1.${id}.${secret}`, expiresAt };
    },

    reserveContinuation(token, attemptId) {
      const match = CONTINUATION.exec(String(token || ''));
      if (!match) throw domainError('HANDOFF_INVALID', 'browser handoff continuation is invalid');
      const ticket = continuations.get(match[1]);
      if (!ticket) {
        throw domainError('HANDOFF_INVALID', 'browser handoff continuation is invalid or already used');
      }
      const deadline = ticket.completed ? ticket.receiptExpiresAt : ticket.expiresAt;
      if (!ticket.inProgress && deadline <= clock.now()) {
        continuations.delete(ticket.id);
        if (continuationByMember.get(ticket.memberKey) === ticket.id) {
          continuationByMember.delete(ticket.memberKey);
        }
        throw domainError('HANDOFF_EXPIRED', 'browser handoff continuation has expired');
      }
      const supplied = digest(match[2]);
      if (supplied.length !== ticket.hash.length || !timingSafeEqual(supplied, ticket.hash)) {
        throw domainError('HANDOFF_INVALID', 'browser handoff continuation is invalid');
      }
      const normalizedAttempt = String(attemptId || '');
      if (!ATTEMPT.test(normalizedAttempt)) {
        throw domainError('HANDOFF_INVALID', 'browser handoff recovery is invalid');
      }
      if (ticket.attemptId && ticket.attemptId !== normalizedAttempt) {
        throw domainError('HANDOFF_INVALID', 'browser handoff recovery used another attempt');
      }
      if (ticket.inProgress) {
        throw domainError('HANDOFF_IN_PROGRESS', 'browser handoff recovery is still in progress');
      }
      ticket.attemptId = normalizedAttempt;
      ticket.inProgress = true;
      const grant = { ...ticket };
      delete grant.hash;
      delete grant.memberKey;
      delete grant.inProgress;
      delete grant.attemptId;
      delete grant.completed;
      delete grant.receiptExpiresAt;
      return {
        ...grant,
        reconcile: ticket.completed === true,
        ...(ticket.next ? { next: { ...ticket.next } } : {}),
      };
    },

    releaseContinuation(id) {
      const ticket = continuations.get(id);
      if (ticket) {
        ticket.inProgress = false;
        if (!ticket.completed) ticket.attemptId = null;
      }
    },

    rotateContinuation(id) {
      sweep();
      const ticket = continuations.get(id);
      if (!ticket?.inProgress) {
        throw domainError('HANDOFF_INVALID', 'browser handoff continuation is no longer valid');
      }
      const nextId = randomUUID();
      const secret = randomBytes(32).toString('base64url');
      const expiresAt = Math.min(ticket.sessionExpiresAt, clock.now() + continuationTtlMs);
      if (expiresAt <= clock.now()) {
        throw domainError('HANDOFF_EXPIRED', 'browser handoff continuation has expired');
      }
      if (continuations.size >= maximumTickets) {
        throw domainError('HANDOFF_UNAVAILABLE', 'too many browser handoffs are pending');
      }
      continuations.set(nextId, {
        ...ticket,
        id: nextId,
        hash: digest(secret),
        expiresAt,
        attemptId: null,
        inProgress: false,
        completed: false,
        next: null,
        receiptExpiresAt: null,
      });
      ticket.inProgress = false;
      ticket.completed = true;
      ticket.next = { token: `wc1.${nextId}.${secret}`, expiresAt };
      ticket.receiptExpiresAt = Math.min(
        ticket.sessionExpiresAt, clock.now() + confirmationRetryTtlMs,
      );
      continuationByMember.set(ticket.memberKey, nextId);
      return { ...ticket.next };
    },

    revokeContinuations({ roomCode = null, memberId = null, accountId = null, sessionId = null } = {}) {
      let revoked = 0;
      for (const [id, ticket] of continuations) {
        if (roomCode && ticket.roomCode !== roomCode) continue;
        if (memberId && ticket.memberId !== memberId) continue;
        if (accountId && ticket.accountId !== accountId) continue;
        if (sessionId && ticket.sessionId !== sessionId) continue;
        continuations.delete(id);
        if (continuationByMember.get(ticket.memberKey) === id) {
          continuationByMember.delete(ticket.memberKey);
        }
        if (!ticket.completed) revoked += 1;
      }
      return revoked;
    },

    sweep,
    inspect() { return { pending: tickets.size, continuations: continuations.size }; },
  };
}
