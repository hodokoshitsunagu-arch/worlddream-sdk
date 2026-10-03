import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PROVIDER = /^[a-z][a-z0-9-]{0,31}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeIdentity(input) {
  const provider = String(input?.provider || '').trim().toLowerCase();
  const subject = String(input?.subject || '').trim();
  const name = String(input?.name || '').trim().slice(0, 80);
  const avatar = input?.avatar == null ? null : String(input.avatar).slice(0, 2048);
  const legacyUid = String(input?.legacyUid || `${provider}:${subject}`).trim();
  if (!PROVIDER.test(provider) || !subject || subject.length > 255 || !name) {
    const error = new Error('invalid verified identity');
    error.code = 'INVALID_IDENTITY';
    throw error;
  }
  if (!legacyUid || legacyUid.length > 300) {
    const error = new Error('invalid legacy identity key');
    error.code = 'INVALID_IDENTITY';
    throw error;
  }
  return { provider, subject, name, avatar, legacyUid };
}

function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

function tokenParts(token) {
  const match = /^wd1\.([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/i.exec(String(token || ''));
  if (match && !UUID.test(match[1])) return null;
  return match ? { id: match[1], hash: hashToken(token) } : null;
}

export async function migrateAccounts(pool) {
  const sql = await readFile(new URL('./accounts.sql', import.meta.url), 'utf8');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('worlddream-account-migrations'))");
    await client.query(`
      CREATE TABLE IF NOT EXISTS worlddream_schema_migrations (
        version integer PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    const applied = await client.query(
      'SELECT 1 FROM worlddream_schema_migrations WHERE version = $1', [1],
    );
    if (!applied.rowCount) {
      await client.query(sql);
      await client.query('INSERT INTO worlddream_schema_migrations(version) VALUES ($1)', [1]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

function sessionView(row) {
  if (!row) return null;
  const aliases = Array.isArray(row.aliases) ? row.aliases : [];
  return {
    sessionId: row.session_id,
    accountId: row.account_id,
    identityId: row.identity_id,
    provider: row.provider,
    subject: row.subject,
    uid: row.legacy_uid || null,
    name: row.display_name,
    avatar: row.avatar_url,
    platformContext: row.platform_context || null,
    identityKeys: aliases.map(({ legacyUid }) => legacyUid),
    expiresAt: new Date(row.expires_at).getTime(),
  };
}

export async function openAccountStore({ pool, closePool = false } = {}) {
  if (!pool?.connect || !pool?.query) throw new Error('inject a dedicated application PostgreSQL pool');

  async function restoreControl(client, accountId, grant) {
    if (grant) {
      const active = await client.query(`
        SELECT 1 FROM worlddream_app_sessions
        WHERE id = $1 AND account_id = $2
          AND revoked_at IS NULL AND expires_at > now()
      `, [grant.sessionId, accountId]);
      if (active.rowCount) {
        await client.query(`
          UPDATE worlddream_account_controls
          SET room_id = $2, session_id = $3, revision = $4, granted_at = now()
          WHERE account_id = $1
        `, [accountId, grant.roomId, grant.sessionId, grant.revision]);
        return;
      }
    }
    await client.query(
      'DELETE FROM worlddream_account_controls WHERE account_id = $1', [accountId],
    );
  }

  return {
    async resolveVerifiedIdentity(input) {
      const identity = normalizeIdentity(input);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [
          identity.provider, identity.subject,
        ]);
        const existing = await client.query(`
          SELECT id AS "identityId", account_id AS "accountId"
          FROM worlddream_platform_identities
          WHERE provider = $1 AND subject = $2
          FOR UPDATE
        `, [identity.provider, identity.subject]);
        let row = existing.rows[0];
        if (!row) {
          const accountId = randomUUID();
          const identityId = randomUUID();
          await client.query('INSERT INTO worlddream_accounts(id) VALUES ($1)', [accountId]);
          await client.query(`
            INSERT INTO worlddream_platform_identities(
              id, account_id, provider, subject, legacy_uid, display_name, avatar_url
            ) VALUES ($1, $2, $3, $4, $5, $6, $7)
          `, [identityId, accountId, identity.provider, identity.subject, identity.legacyUid,
            identity.name, identity.avatar]);
          row = { identityId, accountId };
        }
        await client.query(`
          UPDATE worlddream_platform_identities
          SET display_name = $3, avatar_url = $4, verified_at = now()
          WHERE provider = $1 AND subject = $2
        `, [identity.provider, identity.subject, identity.name, identity.avatar]);
        await client.query('COMMIT');
        return { ...identity, ...row, uid: identity.legacyUid };
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },

    async linkVerifiedIdentityForSession(token, input) {
      const parsed = tokenParts(token);
      if (!parsed) throw Object.assign(new Error('active application session required'), { code: 'SESSION_INVALID' });
      return this.linkVerifiedIdentity(null, input, parsed);
    },

    async linkVerifiedIdentity(accountId, input, authenticatedSession = null) {
      const identity = normalizeIdentity(input);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [
          identity.provider, identity.subject,
        ]);
        if (authenticatedSession) {
          const located = await client.query('SELECT account_id FROM worlddream_app_sessions WHERE id = $1 AND token_hash = $2',
            [authenticatedSession.id, authenticatedSession.hash]);
          accountId = located.rows[0]?.account_id;
          if (!accountId) throw Object.assign(new Error('active application session required'), { code: 'SESSION_INVALID' });
          // Same account lock as revokeSession and Room control transitions.
          await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [accountId]);
          const active = await client.query(`SELECT 1 FROM worlddream_app_sessions
            WHERE id = $1 AND account_id = $2 AND token_hash = $3
              AND revoked_at IS NULL AND expires_at > clock_timestamp() FOR UPDATE`,
          [authenticatedSession.id, accountId, authenticatedSession.hash]);
          if (!active.rowCount) throw Object.assign(new Error('active application session required'), { code: 'SESSION_INVALID' });
        }
        const account = await client.query(
          'SELECT id FROM worlddream_accounts WHERE id = $1 FOR UPDATE', [accountId],
        );
        if (!account.rowCount) {
          const error = new Error('account not found');
          error.code = 'ACCOUNT_NOT_FOUND';
          throw error;
        }
        const owner = await client.query(`
          SELECT id AS "identityId", account_id AS "accountId"
          FROM worlddream_platform_identities
          WHERE provider = $1 AND subject = $2
          FOR UPDATE
        `, [identity.provider, identity.subject]);
        if (owner.rowCount && owner.rows[0].accountId !== accountId) {
          const error = new Error('identity already belongs to another account');
          error.code = 'IDENTITY_CONFLICT';
          error.accountId = owner.rows[0].accountId;
          throw error;
        }
        const identityId = owner.rows[0]?.identityId || randomUUID();
        if (!owner.rowCount) {
          await client.query(`
            INSERT INTO worlddream_platform_identities(
              id, account_id, provider, subject, legacy_uid, display_name, avatar_url
            ) VALUES ($1, $2, $3, $4, $5, $6, $7)
          `, [identityId, accountId, identity.provider, identity.subject, identity.legacyUid,
            identity.name, identity.avatar]);
        } else {
          await client.query(`
            UPDATE worlddream_platform_identities
            SET display_name = $3, avatar_url = $4, verified_at = now()
            WHERE provider = $1 AND subject = $2
          `, [identity.provider, identity.subject, identity.name, identity.avatar]);
        }
        if (authenticatedSession) {
          // Check wall time after any row-lock waits; transaction now() is frozen.
          const active = await client.query(`SELECT 1 FROM worlddream_app_sessions
            WHERE id = $1 AND revoked_at IS NULL AND expires_at > clock_timestamp()`, [authenticatedSession.id]);
          if (!active.rowCount) throw Object.assign(new Error('active application session required'), { code: 'SESSION_INVALID' });
        }
        await client.query('COMMIT');
        return {
          ...identity,
          identityId,
          accountId,
          uid: identity.legacyUid,
        };
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },

    async createSession(accountId, options = {}) {
      const id = randomUUID();
      const secret = randomBytes(32).toString('base64url');
      const token = `wd1.${id}.${secret}`;
      const expiresAt = new Date(Date.now() + (options.ttlMs || SESSION_TTL_MS));
      let identityId = options.identityId || null;
      const identity = identityId
        ? await pool.query(`
          SELECT id FROM worlddream_platform_identities
          WHERE id = $1 AND account_id = $2
        `, [identityId, accountId])
        : await pool.query(`
          SELECT id FROM worlddream_platform_identities
          WHERE account_id = $1 ORDER BY created_at, id LIMIT 1
        `, [accountId]);
      if (identityId && !identity.rowCount) {
        const error = new Error('identity is not linked to this account');
        error.code = 'IDENTITY_NOT_LINKED';
        throw error;
      }
      identityId = identity.rows[0]?.id || null;
      await pool.query(`
        INSERT INTO worlddream_app_sessions(
          id, account_id, identity_id, token_hash, platform_context, expires_at
        ) VALUES ($1, $2, $3, $4, $5, $6)
      `, [id, accountId, identityId, hashToken(token), options.platformContext || null, expiresAt]);
      return { id, token, accountId, expiresAt: expiresAt.getTime() };
    },

    async readSession(token) {
      const parsed = tokenParts(token);
      if (!parsed) return null;
      const result = await pool.query(`
        SELECT
          s.id AS session_id, s.account_id, s.identity_id, s.platform_context, s.expires_at,
          i.provider, i.subject, i.legacy_uid, i.display_name, i.avatar_url,
          COALESCE((
            SELECT jsonb_agg(jsonb_build_object('legacyUid', a.legacy_uid)
              ORDER BY a.created_at, a.id)
            FROM worlddream_platform_identities a WHERE a.account_id = s.account_id
          ), '[]'::jsonb) AS aliases
        FROM worlddream_app_sessions s
        LEFT JOIN worlddream_platform_identities i ON i.id = s.identity_id
        WHERE s.id = $1 AND s.token_hash = $2
          AND s.revoked_at IS NULL AND s.expires_at > now()
      `, [parsed.id, parsed.hash]);
      return sessionView(result.rows[0]);
    },

    async revokeSession(token) {
      const parsed = tokenParts(token);
      if (!parsed) return false;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const located = await client.query(`
          SELECT account_id FROM worlddream_app_sessions
          WHERE id = $1 AND token_hash = $2 AND revoked_at IS NULL
        `, [parsed.id, parsed.hash]);
        if (!located.rowCount) {
          await client.query('COMMIT');
          return false;
        }
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          located.rows[0].account_id,
        ]);
        const session = await client.query(`
          SELECT account_id FROM worlddream_app_sessions
          WHERE id = $1 AND token_hash = $2 AND revoked_at IS NULL
          FOR UPDATE
        `, [parsed.id, parsed.hash]);
        if (!session.rowCount) {
          await client.query('COMMIT');
          return false;
        }
        await client.query(`
          UPDATE worlddream_app_sessions SET revoked_at = now()
          WHERE id = $1
        `, [parsed.id]);
        await client.query(`
          DELETE FROM worlddream_account_controls WHERE session_id = $1
        `, [parsed.id]);
        await client.query('COMMIT');
        return true;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },

    async accountIdForIdentityKey(identityKey) {
      const result = await pool.query(`
        SELECT account_id FROM worlddream_platform_identities WHERE legacy_uid = $1
        LIMIT 1
      `, [identityKey]);
      return result.rows[0]?.account_id || null;
    },

    async acquireControl({
      accountId, sessionId, roomId, confirm = false,
      endpointActive = false, client: transactionClient = null,
    }) {
      const normalizedRoomId = String(roomId || '').trim();
      if (!normalizedRoomId || normalizedRoomId.length > 200) {
        const error = new Error('invalid room id');
        error.code = 'INVALID_ROOM';
        throw error;
      }
      const client = transactionClient || await pool.connect();
      try {
        if (!transactionClient) {
          await client.query('BEGIN');
          await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [accountId]);
        }
        const session = await client.query(`
          SELECT id FROM worlddream_app_sessions
          WHERE id = $1 AND account_id = $2
            AND revoked_at IS NULL AND expires_at > now()
          FOR UPDATE
        `, [sessionId, accountId]);
        if (!session.rowCount) {
          const error = new Error('application session is not active');
          error.code = 'SESSION_INVALID';
          throw error;
        }
        const current = await client.query(`
          SELECT c.room_id AS "roomId", c.session_id AS "sessionId", c.revision
          FROM worlddream_account_controls c
          JOIN worlddream_app_sessions s ON s.id = c.session_id
          WHERE c.account_id = $1
            AND s.revoked_at IS NULL AND s.expires_at > now()
          FOR UPDATE OF c
        `, [accountId]);
        const grant = current.rows[0];
        const sameGrant = grant?.sessionId === sessionId && grant?.roomId === normalizedRoomId;
        if ((endpointActive || (grant && !sameGrant)) && !confirm) {
          if (!transactionClient) await client.query('COMMIT');
          return {
            status: 'takeover-required',
            roomId: grant?.roomId || normalizedRoomId,
            recoverable: Boolean(grant && grant.sessionId === sessionId && !endpointActive),
          };
        }
        if (sameGrant && !endpointActive) {
          if (!transactionClient) await client.query('COMMIT');
          return { status: 'granted', changed: false, ...grant };
        }
        const revision = randomUUID();
        const updated = await client.query(`
          INSERT INTO worlddream_account_controls(
            account_id, room_id, session_id, revision
          ) VALUES ($1, $2, $3, $4)
          ON CONFLICT (account_id) DO UPDATE SET
            room_id = EXCLUDED.room_id,
            session_id = EXCLUDED.session_id,
            revision = EXCLUDED.revision,
            granted_at = now()
          RETURNING room_id AS "roomId", session_id AS "sessionId", revision
        `, [accountId, normalizedRoomId, sessionId, revision]);
        if (!transactionClient) await client.query('COMMIT');
        return {
          status: 'granted',
          changed: true,
          previous: grant || null,
          ...updated.rows[0],
        };
      } catch (error) {
        if (!transactionClient) await client.query('ROLLBACK');
        throw error;
      } finally {
        if (!transactionClient) client.release();
      }
    },

    async transitionControl({
      accountId, sessionId, roomId, confirm = false,
      isEndpointActive = null, keepControl = null,
    }, work, publish = null) {
      const normalizedRoomId = String(roomId || '').trim();
      if (!normalizedRoomId || normalizedRoomId.length > 200) {
        const error = new Error('invalid room id');
        error.code = 'INVALID_ROOM';
        throw error;
      }
      if (typeof work !== 'function') throw new TypeError('control work callback is required');
      if (publish !== null && typeof publish !== 'function') {
        throw new TypeError('control publish callback must be a function');
      }
      if (isEndpointActive !== null && typeof isEndpointActive !== 'function') {
        throw new TypeError('active endpoint callback must be a function');
      }
      if (keepControl !== null && typeof keepControl !== 'function') {
        throw new TypeError('control retention callback must be a function');
      }
      const client = await pool.connect();
      let locked = false;
      let inTransaction = false;
      let committed = false;
      let retained = false;
      let grant = null;
      try {
        await client.query('SELECT pg_advisory_lock(hashtext($1))', [accountId]);
        locked = true;
        await client.query('BEGIN');
        inTransaction = true;
        const endpointActive = Boolean(await isEndpointActive?.());
        grant = await this.acquireControl({
          accountId,
          sessionId,
          roomId: normalizedRoomId,
          confirm,
          endpointActive,
          client,
        });
        if (grant.status === 'takeover-required') {
          const error = new Error('another endpoint controls this account');
          error.code = 'TAKEOVER_REQUIRED';
          error.activeRoom = grant.roomId;
          error.recoverable = grant.recoverable === true;
          throw error;
        }
        const result = await work(client, grant);
        retained = keepControl ? Boolean(await keepControl(result, grant)) : true;
        if (!retained && grant.changed) await restoreControl(client, accountId, grant.previous);
        await client.query('COMMIT');
        inTransaction = false;
        committed = true;
        return publish ? await publish(result, grant, client) : result;
      } catch (error) {
        if (inTransaction) await client.query('ROLLBACK');
        if (committed && retained && grant?.changed) {
          try {
            await client.query('BEGIN');
            await restoreControl(client, accountId, grant.previous);
            await client.query('COMMIT');
          } catch (restoreError) {
            await client.query('ROLLBACK');
            error.controlRestoreError = restoreError;
          }
        }
        throw error;
      } finally {
        let unlockError = null;
        if (locked) {
          try {
            await client.query('SELECT pg_advisory_unlock(hashtext($1))', [accountId]);
          } catch (error) {
            unlockError = error;
          }
        }
        client.release(unlockError || undefined);
      }
    },

    async validateControl({ accountId, sessionId, roomId, revision }) {
      const result = await pool.query(`
        SELECT 1
        FROM worlddream_account_controls c
        JOIN worlddream_app_sessions s ON s.id = c.session_id
        WHERE c.account_id = $1 AND c.session_id = $2
          AND c.room_id = $3 AND c.revision = $4
          AND s.revoked_at IS NULL AND s.expires_at > now()
      `, [accountId, sessionId, roomId, revision]);
      return result.rowCount === 1;
    },

    async runWithControl(
      { accountId, sessionId, roomId, revision }, work, publish = null, recover = null,
    ) {
      if (typeof work !== 'function') throw new TypeError('control work callback is required');
      if (publish !== null && typeof publish !== 'function') {
        throw new TypeError('control publish callback must be a function');
      }
      if (recover !== null && typeof recover !== 'function') {
        throw new TypeError('control recovery callback must be a function');
      }
      const client = await pool.connect();
      let locked = false;
      let inTransaction = false;
      let committed = false;
      try {
        await client.query('SELECT pg_advisory_lock(hashtext($1))', [accountId]);
        locked = true;
        await client.query('BEGIN');
        inTransaction = true;
        const active = await client.query(`
          SELECT 1
          FROM worlddream_account_controls c
          JOIN worlddream_app_sessions s ON s.id = c.session_id
          WHERE c.account_id = $1 AND c.session_id = $2
            AND c.room_id = $3 AND c.revision = $4
            AND s.revoked_at IS NULL AND s.expires_at > now()
          FOR UPDATE OF c, s
        `, [accountId, sessionId, roomId, revision]);
        if (!active.rowCount) {
          const error = new Error('room control was revoked');
          error.code = 'CONTROL_REVOKED';
          throw error;
        }
        const result = await work(client);
        await client.query('COMMIT');
        inTransaction = false;
        committed = true;
        return publish ? await publish(result, client) : result;
      } catch (error) {
        if (inTransaction) await client.query('ROLLBACK');
        if (!committed && recover) await recover(error, client);
        throw error;
      } finally {
        let unlockError = null;
        if (locked) {
          try {
            await client.query('SELECT pg_advisory_unlock(hashtext($1))', [accountId]);
          } catch (error) {
            unlockError = error;
          }
        }
        client.release(unlockError || undefined);
      }
    },

    async releaseControl({
      accountId, sessionId, roomId, revision = null, restore = null,
      client: transactionClient = null,
    }) {
      const client = transactionClient || await pool.connect();
      try {
        if (!transactionClient) {
          await client.query('BEGIN');
          await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [accountId]);
        }
        const current = await client.query(`
          SELECT revision FROM worlddream_account_controls
          WHERE account_id = $1 AND session_id = $2 AND room_id = $3
          FOR UPDATE
        `, [accountId, sessionId, roomId]);
        if (!current.rowCount || (revision && current.rows[0].revision !== revision)) {
          if (!transactionClient) await client.query('COMMIT');
          return false;
        }
        if (restore) {
          const active = await client.query(`
            SELECT 1 FROM worlddream_app_sessions
            WHERE id = $1 AND account_id = $2
              AND revoked_at IS NULL AND expires_at > now()
          `, [restore.sessionId, accountId]);
          if (active.rowCount) {
            await client.query(`
              UPDATE worlddream_account_controls
              SET room_id = $2, session_id = $3, revision = $4, granted_at = now()
              WHERE account_id = $1
            `, [accountId, restore.roomId, restore.sessionId, restore.revision]);
          } else {
            await client.query(
              'DELETE FROM worlddream_account_controls WHERE account_id = $1', [accountId],
            );
          }
        } else {
          await client.query(
            'DELETE FROM worlddream_account_controls WHERE account_id = $1', [accountId],
          );
        }
        if (!transactionClient) await client.query('COMMIT');
        return true;
      } catch (error) {
        if (!transactionClient) await client.query('ROLLBACK');
        throw error;
      } finally {
        if (!transactionClient) client.release();
      }
    },

    async close() {
      if (closePool) await pool.end();
    },
  };
}
