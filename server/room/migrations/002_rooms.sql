CREATE TABLE IF NOT EXISTS worlddream_rooms (
  id uuid PRIMARY KEY,
  code text NOT NULL UNIQUE,
  display_name text NOT NULL,
  visibility text NOT NULL DEFAULT 'private',
  host_account_id uuid REFERENCES worlddream_accounts(id) ON DELETE SET NULL,
  current_game_session_id text,
  status text NOT NULL DEFAULT 'active',
  revision bigint NOT NULL DEFAULT 1,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT worlddream_room_code_format CHECK (code ~ '^[A-Z]{4}$'),
  CONSTRAINT worlddream_room_name_length CHECK (length(display_name) BETWEEN 1 AND 80),
  CONSTRAINT worlddream_room_visibility CHECK (visibility IN ('private', 'public')),
  CONSTRAINT worlddream_room_status CHECK (status IN ('active', 'expired')),
  CONSTRAINT worlddream_room_game_id_length CHECK (
    current_game_session_id IS NULL OR length(current_game_session_id) BETWEEN 1 AND 200
  )
);

CREATE INDEX IF NOT EXISTS worlddream_room_lobby_idx
  ON worlddream_rooms(status, visibility, created_at)
  WHERE status = 'active' AND visibility = 'public';

CREATE INDEX IF NOT EXISTS worlddream_room_expiry_idx
  ON worlddream_rooms(expires_at)
  WHERE status = 'active' AND current_game_session_id IS NULL AND expires_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS worlddream_room_members (
  id uuid PRIMARY KEY,
  room_id uuid NOT NULL REFERENCES worlddream_rooms(id) ON DELETE CASCADE,
  account_id uuid REFERENCES worlddream_accounts(id) ON DELETE CASCADE,
  resume_hash text NOT NULL,
  display_name text NOT NULL,
  avatar_url text,
  mic_role boolean NOT NULL DEFAULT false,
  joined_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT worlddream_room_member_name_length CHECK (length(display_name) BETWEEN 1 AND 80),
  CONSTRAINT worlddream_room_member_resume_length CHECK (length(resume_hash) = 64),
  CONSTRAINT worlddream_room_member_resume_unique UNIQUE (room_id, resume_hash)
);

CREATE UNIQUE INDEX IF NOT EXISTS worlddream_room_member_account_unique
  ON worlddream_room_members(room_id, account_id)
  WHERE account_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS worlddream_room_member_room_order_idx
  ON worlddream_room_members(room_id, joined_at, id);
