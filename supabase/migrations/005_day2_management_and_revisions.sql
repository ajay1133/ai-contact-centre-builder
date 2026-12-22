-- Day-2 management: live contact centre snapshots and flow revision history.
-- Named 005 because 003_security_rls_and_approval.sql already occupies the 003 slot.

CREATE TABLE IF NOT EXISTS contact_center_snapshots (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  aws_connection_id UUID NOT NULL REFERENCES aws_connections(id) ON DELETE CASCADE,
  instance_id TEXT NOT NULL,
  snapshot JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(user_id, instance_id)
);

CREATE TABLE IF NOT EXISTS flow_revisions (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  instance_id TEXT NOT NULL,
  contact_flow_id TEXT NOT NULL,
  previous_content_json TEXT NOT NULL,
  change_summary TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS flow_revisions_instance_idx
  ON flow_revisions (user_id, instance_id, created_at DESC);

ALTER TABLE contact_center_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE flow_revisions ENABLE ROW LEVEL SECURITY;
