CREATE TABLE source_poll_state (
  workflow_id TEXT NOT NULL,
  trigger_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  semantic_digest TEXT NOT NULL,
  next_check_at INTEGER NOT NULL DEFAULT 0,
  cursor TEXT,
  last_checked_at INTEGER,
  last_status TEXT NOT NULL DEFAULT 'never_checked',
  last_error TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (workflow_id, trigger_id)
);
CREATE INDEX source_poll_due ON source_poll_state(next_check_at, lease_until);
CREATE TABLE source_poll_items (
  workflow_id TEXT NOT NULL,
  trigger_id TEXT NOT NULL,
  identity_hash TEXT NOT NULL,
  identity_value TEXT NOT NULL,
  watch_json TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (workflow_id, trigger_id, identity_hash)
);
CREATE TABLE source_poll_pending (
  workflow_id TEXT NOT NULL,
  trigger_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  identity_hash TEXT NOT NULL,
  revision INTEGER NOT NULL,
  event_json TEXT NOT NULL,
  input_json TEXT NOT NULL,
  watch_json TEXT NOT NULL,
  admission_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (workflow_id, trigger_id, event_id),
  UNIQUE (workflow_id, admission_key)
);
CREATE INDEX source_poll_pending_order ON source_poll_pending(workflow_id, trigger_id, created_at);
ALTER TABLE source_poll_state ADD COLUMN baseline_complete INTEGER NOT NULL DEFAULT 0;
