import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import {
  ACTIVE_ROOM_LIMIT, ACTIVE_ROOM_MEMBER_LIMIT, ROOM_MEMBER_LIMIT, ROOM_MIC_LIMIT,
} from './room-policy.mjs';

function roomError(code, message = code, details = {}) {
  return Object.assign(new Error(message), { code, details });
}

function roomView(row, members = []) {
  if (!row) return null;
  return {
    id: row.id,
    code: row.code,
    name: row.display_name,
    visibility: row.visibility,
    hostAccountId: row.host_account_id || null,
    currentGameSessionId: row.current_game_session_id || null,
    status: row.status,
    revision: Number(row.revision),
    expiresAt: row.expires_at ? new Date(row.expires_at).getTime() : null,
    createdAt: new Date(row.created_at).getTime(),
    members,
  };
}

function memberView(row) {
  return {
    id: row.id,
    accountId: row.account_id || null,
    name: row.display_name,
    avatar: row.avatar_url || null,
    micRole: row.mic_role === true,
    joinedAt: new Date(row.joined_at).getTime(),
  };
}

export async function migrateRoomStore(pool) {
  const migrations = await Promise.all([
    [2, './migrations/002_rooms.sql'],
    [4, './migrations/004_room_media_revocations.sql'],
  ].map(async ([version, path]) => ({
    version,
    sql: await readFile(new URL(path, import.meta.url), 'utf8'),
  })));
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('worlddream-room-migrations'))");
    await client.query(`
      CREATE TABLE IF NOT EXISTS worlddream_schema_migrations (
        version integer PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    const accounts = await client.query(`
      SELECT to_regclass('public.worlddream_accounts') AS table_name
    `);
    if (!accounts.rows[0]?.table_name) {
      throw roomError('ACCOUNT_SCHEMA_REQUIRED', 'account schema must be migrated first');
    }
    for (const migration of migrations) {
      const applied = await client.query(
        'SELECT 1 FROM worlddream_schema_migrations WHERE version = $1', [migration.version],
      );
      if (applied.rowCount) continue;
      await client.query(migration.sql);
      await client.query(
        'INSERT INTO worlddream_schema_migrations(version) VALUES ($1)', [migration.version],
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function readRoom(client, clause, value) {
  const result = await client.query(`
    SELECT id, code, display_name, visibility, host_account_id,
      current_game_session_id, status, revision, expires_at, created_at
    FROM worlddream_rooms WHERE ${clause} = $1
  `, [value]);
  const row = result.rows[0];
  if (!row) return null;
  const members = await client.query(`
    SELECT id, account_id, display_name, avatar_url, mic_role, joined_at
    FROM worlddream_room_members WHERE room_id = $1
    ORDER BY joined_at, id
  `, [row.id]);
  return roomView(row, members.rows.map(memberView));
}

async function lockCapacity(client) {
  await client.query("SELECT pg_advisory_xact_lock(hashtext('worlddream-room-capacity'))");
}

async function activeCapacity(client) {
  const result = await client.query(`
    SELECT
      (SELECT count(*)::integer FROM worlddream_rooms WHERE status = 'active') AS rooms,
      (SELECT count(*)::integer
       FROM worlddream_room_members member
       JOIN worlddream_rooms room ON room.id = member.room_id
       WHERE room.status = 'active') AS members
  `);
  return {
    rooms: Number(result.rows[0]?.rooms || 0),
    members: Number(result.rows[0]?.members || 0),
  };
}

export async function openRoomStore({ connectionString, pool: suppliedPool, migrate = false, queryTimeoutMs = 5_000, poolSize = 10 } = {}) {
  if (!suppliedPool && !connectionString) throw new Error('room database connection required');
  const timeoutMs = Math.max(250, Number(queryTimeoutMs) || 5_000);
  const pool = suppliedPool || new Pool({
    connectionString,
    max: Math.max(1, Number(poolSize) || 10),
    application_name: 'worlddream-room',
    connectionTimeoutMillis: timeoutMs,
    query_timeout: timeoutMs,
    statement_timeout: timeoutMs,
  });
  pool.on('error', (error) => {
    console.error('[room-store]', error?.message || 'database connection failed');
  });
  if (migrate) await migrateRoomStore(pool);

  return {
    async getRoomByCode(code, transactionClient = null) {
      return readRoom(transactionClient || pool, 'code', String(code || '').toUpperCase());
    },

    async getRoomById(roomId, transactionClient = null) {
      return readRoom(transactionClient || pool, 'id', roomId);
    },

    async loadActiveRooms() {
      const result = await pool.query(`
        SELECT id FROM worlddream_rooms WHERE status = 'active' ORDER BY created_at, id
      `);
      return Promise.all(result.rows.map((row) => readRoom(pool, 'id', row.id)));
    },

    async lockTransfer({ sourceRoomId, targetCode, client }) {
      if (!client) throw new TypeError('room transfer requires a transaction client');
      const target = await client.query(
        'SELECT id FROM worlddream_rooms WHERE code = $1',
        [String(targetCode || '').toUpperCase()],
      );
      if (!target.rowCount) throw roomError('ROOM_NOT_FOUND', 'room does not exist');
      const ids = [...new Set([
        ...(sourceRoomId ? [String(sourceRoomId)] : []),
        String(target.rows[0].id),
      ])].sort();
      const locked = await client.query(`
        SELECT id, code, status FROM worlddream_rooms
        WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE
      `, [ids]);
      if (locked.rowCount !== ids.length) {
        throw roomError('ROOM_NOT_FOUND', 'source or destination room does not exist');
      }
      return { targetRoomId: target.rows[0].id };
    },

    async createRoom({
      id = randomUUID(), code, name, visibility = 'private', hostAccountId, member,
      client: transactionClient = null,
    }) {
      const client = transactionClient || await pool.connect();
      try {
        if (!transactionClient) await client.query('BEGIN');
        await lockCapacity(client);
        const capacity = await activeCapacity(client);
        if (capacity.rooms >= ACTIVE_ROOM_LIMIT) {
          throw roomError('ACTIVE_ROOM_LIMIT', 'active room limit reached', {
            limit: ACTIVE_ROOM_LIMIT,
          });
        }
        if (capacity.members >= ACTIVE_ROOM_MEMBER_LIMIT) {
          throw roomError('ACTIVE_MEMBER_LIMIT', 'active room member limit reached', {
            limit: ACTIVE_ROOM_MEMBER_LIMIT,
          });
        }
        await client.query(`
          INSERT INTO worlddream_rooms(
            id, code, display_name, visibility, host_account_id
          ) VALUES ($1, $2, $3, $4, $5)
        `, [id, code, name, visibility, hostAccountId]);
        await client.query(`
          INSERT INTO worlddream_room_members(
            id, room_id, account_id, resume_hash, display_name, avatar_url, mic_role
          ) VALUES ($1, $2, $3, $4, $5, $6, $7)
        `, [member.id, id, member.accountId, member.resumeHash, member.name,
          member.avatar || null, member.micRole === true]);
        if (!transactionClient) await client.query('COMMIT');
        return readRoom(client, 'id', id);
      } catch (error) {
        if (!transactionClient) await client.query('ROLLBACK');
        if (error.code === '23505') throw roomError('ROOM_CODE_TAKEN', 'room code already exists');
        throw error;
      } finally {
        if (!transactionClient) client.release();
      }
    },

    async admitMember({
      code, now, member, movingFromRoomId = null, client: transactionClient = null,
    }) {
      const client = transactionClient || await pool.connect();
      let committed = false;
      try {
        if (!transactionClient) await client.query('BEGIN');
        const locked = await client.query(`
          SELECT * FROM worlddream_rooms WHERE code = $1 FOR UPDATE
        `, [code]);
        const room = locked.rows[0];
        if (!room) throw roomError('ROOM_NOT_FOUND', 'room does not exist');
        if (room.status === 'expired'
            || (room.expires_at && !room.current_game_session_id
              && new Date(room.expires_at).getTime() <= now)) {
          await client.query(`
            UPDATE worlddream_rooms SET status = 'expired', expires_at = NULL,
              revision = revision + 1, updated_at = to_timestamp($2 / 1000.0)
            WHERE id = $1
          `, [room.id, now]);
          await client.query('DELETE FROM worlddream_room_members WHERE room_id = $1', [room.id]);
          if (!transactionClient) await client.query('COMMIT');
          committed = true;
          return { expired: true, code: room.code, roomId: room.id };
        }
        if (!member.accountId && room.visibility === 'public') {
          throw roomError('AUTH_REQUIRED', 'login required for public room');
        }
        const byAccount = member.accountId
          ? await client.query(`
            SELECT * FROM worlddream_room_members
            WHERE room_id = $1 AND account_id = $2::uuid
            FOR UPDATE
          `, [room.id, member.accountId])
          : { rows: [], rowCount: 0 };
        const byResume = await client.query(`
          SELECT * FROM worlddream_room_members
          WHERE room_id = $1 AND resume_hash = $2
          FOR UPDATE
        `, [room.id, member.resumeHash]);
        if (!member.accountId && byResume.rows[0]?.account_id) {
          throw roomError('AUTH_REQUIRED',
            'an active account session is required for this resume credential');
        }
        if (member.accountId && byResume.rows[0]?.account_id
            && byResume.rows[0].account_id !== member.accountId) {
          throw roomError('MEMBER_CREDENTIAL_CONFLICT',
            'resume credential belongs to another account');
        }
        if (byAccount.rowCount && byResume.rowCount
            && byAccount.rows[0].id !== byResume.rows[0].id) {
          throw roomError('DUPLICATE_MEMBER',
            'the account and resume credential identify different members');
        }
        const existing = byAccount.rowCount ? byAccount : byResume;
        let accepted;
        let duplicate = false;
        if (existing.rowCount) {
          duplicate = true;
          const updated = await client.query(`
            UPDATE worlddream_room_members
            SET display_name = $2, avatar_url = $3,
              account_id = COALESCE(account_id, $4::uuid)
            WHERE id = $1 RETURNING *
          `, [existing.rows[0].id, member.name, member.avatar || null, member.accountId]);
          accepted = updated.rows[0];
        } else {
          const count = await client.query(
            'SELECT count(*)::integer AS count FROM worlddream_room_members WHERE room_id = $1',
            [room.id],
          );
          if (count.rows[0].count >= ROOM_MEMBER_LIMIT) {
            throw roomError('ROOM_FULL', 'room member limit reached', {
              limit: ROOM_MEMBER_LIMIT,
            });
          }
          await lockCapacity(client);
          const capacity = await activeCapacity(client);
          let transferCredit = 0;
          if (movingFromRoomId && member.accountId && movingFromRoomId !== room.id) {
            const source = await client.query(`
              SELECT 1
              FROM worlddream_room_members source_member
              JOIN worlddream_rooms source_room ON source_room.id = source_member.room_id
              WHERE source_room.id = $1 AND source_room.status = 'active'
                AND source_member.account_id = $2::uuid
            `, [movingFromRoomId, member.accountId]);
            transferCredit = source.rowCount ? 1 : 0;
          }
          if (capacity.members - transferCredit >= ACTIVE_ROOM_MEMBER_LIMIT) {
            throw roomError('ACTIVE_MEMBER_LIMIT', 'active room member limit reached', {
              limit: ACTIVE_ROOM_MEMBER_LIMIT,
            });
          }
          const inserted = await client.query(`
            INSERT INTO worlddream_room_members(
              id, room_id, account_id, resume_hash, display_name, avatar_url, mic_role
            ) VALUES ($1, $2, $3, $4, $5, $6, false)
            RETURNING *
          `, [member.id, room.id, member.accountId, member.resumeHash, member.name,
            member.avatar || null]);
          accepted = inserted.rows[0];
        }
        await client.query(`
          UPDATE worlddream_rooms SET expires_at = NULL, revision = revision + 1,
            updated_at = to_timestamp($2 / 1000.0) WHERE id = $1
        `, [room.id, now]);
        if (!transactionClient) await client.query('COMMIT');
        return {
          room: await readRoom(client, 'id', room.id),
          member: memberView(accepted),
          duplicate,
        };
      } catch (error) {
        if (!transactionClient && !committed) await client.query('ROLLBACK');
        if (error.code === '23505') throw roomError('DUPLICATE_MEMBER', 'member already joined');
        throw error;
      } finally {
        if (!transactionClient) client.release();
      }
    },

    async removeMember({
      roomId, memberId, now, actorAccountId = null, client: transactionClient = null,
    }) {
      const client = transactionClient || await pool.connect();
      try {
        if (!transactionClient) await client.query('BEGIN');
        const room = await client.query(
          'SELECT host_account_id FROM worlddream_rooms WHERE id = $1 FOR UPDATE', [roomId],
        );
        if (!room.rowCount) {
          if (!transactionClient) await client.query('COMMIT');
          return false;
        }
        const removed = await client.query(`
          DELETE FROM worlddream_room_members
          WHERE room_id = $1 AND id = $2
            AND ($3::uuid IS NULL OR account_id = $3::uuid)
          RETURNING account_id
        `, [roomId, memberId, actorAccountId]);
        if (!removed.rowCount) {
          if (!transactionClient) await client.query('COMMIT');
          return false;
        }
        const departedHost = removed.rows[0].account_id
          && removed.rows[0].account_id === room.rows[0].host_account_id;
        let nextHostAccountId = null;
        if (departedHost) {
          const successor = await client.query(`
            SELECT account_id FROM worlddream_room_members
            WHERE room_id = $1 AND account_id IS NOT NULL
            ORDER BY joined_at, id LIMIT 1
            FOR UPDATE
          `, [roomId]);
          nextHostAccountId = successor.rows[0]?.account_id || null;
        }
        await client.query(`
          UPDATE worlddream_rooms SET
            host_account_id = CASE WHEN $2 THEN $3::uuid ELSE host_account_id END,
            visibility = CASE WHEN $2 AND $3::uuid IS NULL THEN 'private' ELSE visibility END,
            revision = revision + 1, updated_at = to_timestamp($4 / 1000.0)
          WHERE id = $1
        `, [roomId, departedHost, nextHostAccountId, now]);
        if (!transactionClient) await client.query('COMMIT');
        return true;
      } catch (error) {
        if (!transactionClient) await client.query('ROLLBACK');
        throw error;
      } finally {
        if (!transactionClient) client.release();
      }
    },

    async setVisibility({
      roomId, visibility, now, actorAccountId = null, client: transactionClient = null,
    }) {
      const result = await (transactionClient || pool).query(`
        UPDATE worlddream_rooms SET visibility = $2, revision = revision + 1,
          updated_at = to_timestamp($3 / 1000.0)
        WHERE id = $1 AND status = 'active'
          AND ($4::uuid IS NULL OR host_account_id = $4::uuid)
        RETURNING id
      `, [roomId, visibility, now, actorAccountId]);
      return result.rowCount === 1;
    },

    async setMicRole({
      roomId, memberId, enabled, now, actorAccountId = null, client: transactionClient = null,
    }) {
      const client = transactionClient || await pool.connect();
      try {
        if (!transactionClient) await client.query('BEGIN');
        const room = await client.query(`
          SELECT id FROM worlddream_rooms
          WHERE id = $1 AND ($2::uuid IS NULL OR host_account_id = $2::uuid)
          FOR UPDATE
        `, [roomId, actorAccountId]);
        if (!room.rowCount) throw roomError('HOST_REQUIRED', 'only the Room Host can manage microphone roles');
        const target = await client.query(`
          SELECT mic_role FROM worlddream_room_members WHERE room_id = $1 AND id = $2 FOR UPDATE
        `, [roomId, memberId]);
        if (!target.rowCount) throw roomError('MEMBER_NOT_FOUND', 'member does not exist');
        if (enabled && !target.rows[0].mic_role) {
          const count = await client.query(`
            SELECT count(*)::integer AS count FROM worlddream_room_members
            WHERE room_id = $1 AND mic_role = true
          `, [roomId]);
          if (count.rows[0].count >= ROOM_MIC_LIMIT) {
            throw roomError('MIC_STAGE_FULL', 'microphone role limit reached', {
              limit: ROOM_MIC_LIMIT,
            });
          }
        }
        await client.query(`
          UPDATE worlddream_room_members SET mic_role = $3 WHERE room_id = $1 AND id = $2
        `, [roomId, memberId, enabled]);
        await client.query(`
          UPDATE worlddream_rooms SET revision = revision + 1,
            updated_at = to_timestamp($2 / 1000.0) WHERE id = $1
        `, [roomId, now]);
        if (!transactionClient) await client.query('COMMIT');
        return true;
      } catch (error) {
        if (!transactionClient) await client.query('ROLLBACK');
        throw error;
      } finally {
        if (!transactionClient) client.release();
      }
    },

    async setExpiry({ roomId, expiresAt, now }) {
      const result = await pool.query(`
        UPDATE worlddream_rooms SET expires_at = to_timestamp($2 / 1000.0),
          revision = revision + 1, updated_at = to_timestamp($3 / 1000.0)
        WHERE id = $1 AND status = 'active' AND current_game_session_id IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM worlddream_room_members WHERE room_id = worlddream_rooms.id
          )
        RETURNING id
      `, [roomId, expiresAt, now]);
      return result.rowCount === 1;
    },

    async clearExpiry({ roomId, now }) {
      await pool.query(`
        UPDATE worlddream_rooms SET expires_at = NULL, revision = revision + 1,
          updated_at = to_timestamp($2 / 1000.0)
        WHERE id = $1 AND expires_at IS NOT NULL
      `, [roomId, now]);
    },

    async setGameSession({ roomId, gameSessionId, now }) {
      const result = await pool.query(`
        UPDATE worlddream_rooms SET current_game_session_id = $2,
          expires_at = CASE WHEN $2::text IS NULL THEN expires_at ELSE NULL END,
          revision = revision + 1, updated_at = to_timestamp($3 / 1000.0)
        WHERE id = $1 AND status = 'active' RETURNING id
      `, [roomId, gameSessionId || null, now]);
      return result.rowCount === 1;
    },

    async saveMediaAuthority({
      roomId, memberId, accountId = null, mediaEpoch, expiresAt, now,
    }) {
      await pool.query(`
        INSERT INTO worlddream_room_media_revocations(
          room_id, member_id, account_id, media_epoch, expires_at, created_at
        ) VALUES ($1, $2, $3, $4, to_timestamp($5 / 1000.0), to_timestamp($6 / 1000.0))
        ON CONFLICT (room_id, member_id, media_epoch) DO UPDATE SET
          account_id = EXCLUDED.account_id,
          expires_at = EXCLUDED.expires_at
      `, [roomId, memberId, accountId, mediaEpoch, expiresAt, now]);
    },

    async saveMediaRevocation({ roomId, memberId, mediaEpoch, now }) {
      await pool.query(`
        UPDATE worlddream_room_media_revocations
        SET revocation_started_at = COALESCE(
          revocation_started_at, to_timestamp($4 / 1000.0)
        )
        WHERE room_id = $1 AND member_id = $2 AND media_epoch = $3
      `, [roomId, memberId, mediaEpoch, now]);
    },

    async deleteMediaRevocation({ roomId, memberId, mediaEpoch }) {
      const result = await pool.query(`
        DELETE FROM worlddream_room_media_revocations
        WHERE room_id = $1 AND member_id = $2 AND media_epoch = $3
      `, [roomId, memberId, mediaEpoch]);
      return result.rowCount === 1;
    },

    async loadMediaRevocations() {
      const result = await pool.query(`
        SELECT pending.room_id AS "roomId", room.code AS "roomCode",
          pending.member_id AS "memberId", pending.account_id AS "accountId",
          pending.media_epoch AS "mediaEpoch",
          (extract(epoch FROM pending.expires_at) * 1000)::bigint AS "expiresAt",
          CASE WHEN pending.revocation_started_at IS NULL THEN NULL
            ELSE (extract(epoch FROM pending.revocation_started_at) * 1000)::bigint
          END AS "revocationStartedAt"
        FROM worlddream_room_media_revocations pending
        LEFT JOIN worlddream_rooms room ON room.id = pending.room_id
        ORDER BY pending.created_at, pending.room_id, pending.member_id, pending.media_epoch
      `);
      return result.rows.map((row) => ({
        ...row,
        expiresAt: Number(row.expiresAt),
        revocationStartedAt: row.revocationStartedAt === null
          ? null : Number(row.revocationStartedAt),
      }));
    },

    async expireDue(now) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const due = await client.query(`
          UPDATE worlddream_rooms SET status = 'expired', expires_at = NULL,
            revision = revision + 1, updated_at = to_timestamp($1 / 1000.0)
          WHERE status = 'active' AND current_game_session_id IS NULL
            AND expires_at IS NOT NULL AND expires_at <= to_timestamp($1 / 1000.0)
            AND NOT EXISTS (
              SELECT 1 FROM worlddream_room_members
              WHERE room_id = worlddream_rooms.id
            )
          RETURNING id, code
        `, [now]);
        if (due.rowCount) {
          await client.query(`
            DELETE FROM worlddream_room_members WHERE room_id = ANY($1::uuid[])
          `, [due.rows.map((row) => row.id)]);
        }
        await client.query('COMMIT');
        return due.rows;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },

    async deleteRoom(roomId) {
      await pool.query('DELETE FROM worlddream_rooms WHERE id = $1', [roomId]);
    },

    async close() {
      if (!suppliedPool) await pool.end();
    },
  };
}
