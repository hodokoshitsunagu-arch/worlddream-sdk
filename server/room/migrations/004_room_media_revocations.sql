CREATE TABLE IF NOT EXISTS worlddream_room_media_revocations (
  room_id uuid NOT NULL,
  member_id uuid NOT NULL,
  account_id uuid,
  media_epoch uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  revocation_started_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (room_id, member_id, media_epoch)
);

CREATE INDEX IF NOT EXISTS worlddream_room_media_revocation_account_idx
  ON worlddream_room_media_revocations(account_id)
  WHERE account_id IS NOT NULL;
