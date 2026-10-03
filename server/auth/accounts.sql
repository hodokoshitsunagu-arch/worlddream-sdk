CREATE TABLE IF NOT EXISTS worlddream_accounts (
  id uuid PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS worlddream_platform_identities (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES worlddream_accounts(id) ON DELETE RESTRICT,
  provider text NOT NULL,
  subject text NOT NULL,
  legacy_uid text NOT NULL,
  display_name text NOT NULL,
  avatar_url text,
  verified_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT worlddream_platform_identity_unique UNIQUE (provider, subject),
  CONSTRAINT worlddream_platform_legacy_uid_unique UNIQUE (legacy_uid),
  CONSTRAINT worlddream_platform_provider_format CHECK (provider ~ '^[a-z][a-z0-9-]{0,31}$'),
  CONSTRAINT worlddream_platform_subject_length CHECK (length(subject) BETWEEN 1 AND 255),
  CONSTRAINT worlddream_platform_legacy_uid_length CHECK (length(legacy_uid) BETWEEN 1 AND 300),
  CONSTRAINT worlddream_platform_name_length CHECK (length(display_name) BETWEEN 1 AND 80)
);

CREATE INDEX IF NOT EXISTS worlddream_platform_identity_account_idx
  ON worlddream_platform_identities(account_id);

CREATE TABLE IF NOT EXISTS worlddream_app_sessions (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES worlddream_accounts(id) ON DELETE CASCADE,
  identity_id uuid REFERENCES worlddream_platform_identities(id) ON DELETE SET NULL,
  token_hash text NOT NULL UNIQUE,
  platform_context jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  CONSTRAINT worlddream_app_session_expiry CHECK (expires_at > created_at)
);

CREATE INDEX IF NOT EXISTS worlddream_app_session_account_idx
  ON worlddream_app_sessions(account_id);

CREATE TABLE IF NOT EXISTS worlddream_account_controls (
  account_id uuid PRIMARY KEY REFERENCES worlddream_accounts(id) ON DELETE CASCADE,
  room_id text NOT NULL,
  session_id uuid NOT NULL REFERENCES worlddream_app_sessions(id) ON DELETE CASCADE,
  revision uuid NOT NULL,
  granted_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS worlddream_account_control_session_idx
  ON worlddream_account_controls(session_id);
