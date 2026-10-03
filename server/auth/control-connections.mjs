export function createControlConnections() {
  const entries = new Map();
  const mediaBarriers = new Map();
  const mediaBarrierListeners = new Set();

  function notifyMediaBarrier(accountId) {
    const pending = Boolean(mediaBarriers.get(accountId)?.size);
    for (const listener of mediaBarrierListeners) listener(accountId, pending);
  }

  function captureRevocation(result) {
    return Promise.resolve(result).catch((error) => {
      console.error('[control-revocation]', error?.message || 'controlled endpoint revocation failed');
    });
  }

  function revokeMatching(predicate) {
    for (const [id, entry] of entries) {
      if (!predicate(entry, id)) continue;
      entries.delete(id);
      try {
        void captureRevocation(entry.revoke());
      } catch (error) {
        console.error('[control-revocation]', error?.message || 'controlled endpoint revocation failed');
      }
    }
  }

  async function terminateMatchingAndWait(predicate) {
    const revocations = [];
    const matched = [];
    for (const [id, entry] of [...entries]) {
      if (!predicate(entry, id) || entries.get(id) !== entry) continue;
      matched.push([id, entry]);
      try {
        revocations.push(captureRevocation(entry.revoke()));
      } catch (error) {
        console.error('[control-revocation]', error?.message || 'controlled endpoint revocation failed');
      }
    }
    await Promise.all(revocations);
    for (const [id, entry] of matched) {
      if (entries.get(id) === entry) entries.delete(id);
    }
  }

  async function revokeMatchingAndWait(predicate) {
    for (const [id, entry] of [...entries]) {
      if (!predicate(entry, id) || entries.get(id) !== entry) continue;
      await (entry.revokeForTakeover ? entry.revokeForTakeover() : entry.revoke());
      if (entries.get(id) === entry) entries.delete(id);
    }
  }

  return {
    register(entry) {
      if (!entry?.id || !entry.accountId || typeof entry.revoke !== 'function') {
        throw new TypeError('controlled connection requires id, accountId, and revoke');
      }
      entries.set(entry.id, entry);
    },

    unregister(id) {
      return entries.delete(id);
    },

    hasOther(accountId, keepId = null) {
      return [...entries.entries()].some(
        ([id, entry]) => entry.accountId === accountId && id !== keepId,
      );
    },

    revokeOthers(accountId, keepId) {
      revokeMatching((entry, id) => entry.accountId === accountId && id !== keepId);
    },

    revokeOthersAndWait(accountId, keepId) {
      return revokeMatchingAndWait(
        (entry, id) => entry.accountId === accountId && id !== keepId,
      );
    },

    revokeOthersEventuallyAndWait(accountId, keepId) {
      return terminateMatchingAndWait(
        (entry, id) => entry.accountId === accountId && id !== keepId,
      );
    },
    revokeMediaBarriersAndWait(accountId, keepId = null) {
      return revokeMatchingAndWait(
        (entry, id) => entry.accountId === accountId && id !== keepId
          && typeof entry.revokeForTakeover === 'function',
      );
    },

    revokeSession(sessionId) {
      return terminateMatchingAndWait((entry) => entry.sessionId === sessionId);
    },

    holdMediaBarrier(accountId, key) {
      if (!accountId || !key) return false;
      const barriers = mediaBarriers.get(accountId) || new Set();
      const wasPending = barriers.size > 0;
      barriers.add(key);
      mediaBarriers.set(accountId, barriers);
      if (!wasPending) notifyMediaBarrier(accountId);
      return true;
    },

    releaseMediaBarrier(accountId, key) {
      const barriers = mediaBarriers.get(accountId);
      if (!barriers) return false;
      const released = barriers.delete(key);
      if (!barriers.size) mediaBarriers.delete(accountId);
      if (released && !barriers.size) notifyMediaBarrier(accountId);
      return released;
    },

    hasMediaBarrier(accountId) {
      return Boolean(accountId && mediaBarriers.get(accountId)?.size);
    },

    subscribeMediaBarriers(listener) {
      if (typeof listener !== 'function') throw new TypeError('media barrier listener required');
      mediaBarrierListeners.add(listener);
      return () => mediaBarrierListeners.delete(listener);
    },

    clear() {
      entries.clear();
      mediaBarriers.clear();
      mediaBarrierListeners.clear();
    },
  };
}
