-- Day-2 CREATE_USERS temporary passwords. Stored AES-256-GCM encrypted, returned once in the
-- apply response, and deleted in the same request.

CREATE TABLE IF NOT EXISTS day2_user_secrets (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  apply_id UUID NOT NULL,
  username TEXT NOT NULL,
  encrypted_password TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS day2_user_secrets_apply_idx ON day2_user_secrets (apply_id);

ALTER TABLE day2_user_secrets ENABLE ROW LEVEL SECURITY;
