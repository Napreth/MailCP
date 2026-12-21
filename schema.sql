-- MailCP schema for a new D1 database.

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  identity_issuer TEXT NOT NULL,
  identity_subject TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at INTEGER NOT NULL,
  identity_display_name TEXT,
  UNIQUE (identity_issuer, identity_subject)
);

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('gmail', 'outlook', 'imap')),
  external_key TEXT NOT NULL,
  address TEXT NOT NULL,
  display_name TEXT,
  config_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'disabled', 'reauth_required', 'error')),
  auth_version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  settings_json TEXT NOT NULL DEFAULT '{}',
  settings_updated_at INTEGER NOT NULL DEFAULT 0,
  UNIQUE (user_id, provider, external_key),
  UNIQUE (id, user_id)
);

CREATE TABLE IF NOT EXISTS credentials (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('oauth', 'imap')),
  sealed TEXT NOT NULL,
  expires_at INTEGER,
  revision INTEGER NOT NULL DEFAULT 1,
  lease_id TEXT,
  lease_until INTEGER
);

CREATE TABLE IF NOT EXISTS grants (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  oauth_grant_ref TEXT,
  client_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER,
  client_name TEXT,
  permission_revision INTEGER NOT NULL DEFAULT 1,
  future_account_scopes TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(future_account_scopes)),
  permission_defaults TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(permission_defaults)),
  future_owner_scopes TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(future_owner_scopes)),
  folder_policy TEXT NOT NULL DEFAULT '{}',
  permissions_updated_at INTEGER NOT NULL DEFAULT 0,
  oauth_missing_at INTEGER,
  oauth_resource TEXT,
  oauth_connected_at INTEGER,
  UNIQUE (id, user_id)
);

CREATE TABLE IF NOT EXISTS grant_accounts (
  grant_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  owner_added INTEGER NOT NULL DEFAULT 0 CHECK (owner_added IN (0, 1)),
  inherits_global INTEGER NOT NULL DEFAULT 0 CHECK (inherits_global IN (0, 1)),
  PRIMARY KEY (grant_id, account_id, scope),
  FOREIGN KEY (grant_id, user_id) REFERENCES grants(id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (account_id, user_id) REFERENCES accounts(id, user_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS browser_flows (
  id TEXT PRIMARY KEY,
  purpose TEXT NOT NULL,
  browser TEXT NOT NULL,
  sealed TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS mail_page_history (
  id TEXT PRIMARY KEY,
  parent TEXT,
  hashes TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

-- Each cursor points at one immutable branch. Its block IDs are small
-- compared with the message digests, and never need to leave D1.
CREATE TABLE IF NOT EXISTS mail_page_paths (
  head TEXT PRIMARY KEY REFERENCES mail_page_history(id) ON DELETE CASCADE,
  blocks TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS mail_page_members (
  digest TEXT NOT NULL,
  block_id TEXT NOT NULL,
  PRIMARY KEY (digest, block_id)
) WITHOUT ROWID;

-- The block already lists every digest. Delete by the same composite key
-- used for reads, avoiding a second index write for every message.
CREATE TRIGGER IF NOT EXISTS mail_page_members_cleanup
AFTER DELETE ON mail_page_history
BEGIN
  DELETE FROM mail_page_members
  WHERE digest IN (SELECT value FROM json_each('["' || replace(OLD.hashes,' ','","') || '"]'))
    AND block_id=OLD.id;
END;

CREATE TABLE IF NOT EXISTS imap_tag_snapshots (
  id TEXT PRIMARY KEY,
  sealed TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS imap_tag_catalogs (
  id TEXT PRIMARY KEY,
  query_key TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS selections (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  grant_version INTEGER NOT NULL,
  resource_type TEXT NOT NULL CHECK (resource_type='message'),
  query_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('building', 'ready', 'failed')),
  complete INTEGER NOT NULL DEFAULT 0,
  capped INTEGER NOT NULL DEFAULT 0,
  member_count INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1,
  expires_at INTEGER NOT NULL,
  permission_revision INTEGER NOT NULL DEFAULT 1,
  read_filtered INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (grant_id, user_id) REFERENCES grants(id, user_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS selection_accounts (
  selection_id TEXT NOT NULL REFERENCES selections(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  auth_version INTEGER NOT NULL,
  PRIMARY KEY (selection_id, account_id)
);

CREATE TABLE IF NOT EXISTS selection_members (
  selection_id TEXT NOT NULL REFERENCES selections(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  account_id TEXT NOT NULL,
  original_ref TEXT NOT NULL,
  current_ref TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'stale')),
  PRIMARY KEY (selection_id, ordinal),
  UNIQUE (selection_id, original_ref)
);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  grant_version INTEGER NOT NULL,
  selection_id TEXT REFERENCES selections(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  sealed TEXT,
  state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'cancel_requested', 'cancelled', 'completed', 'partial_failed', 'failed')),
  phase TEXT NOT NULL CHECK (phase IN ('selecting', 'executing', 'reconciling', 'finished')),
  total INTEGER,
  succeeded INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  unknown INTEGER NOT NULL DEFAULT 0,
  workflow_id TEXT,
  result_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  awaiting_approval INTEGER NOT NULL DEFAULT 0 CHECK (awaiting_approval IN (0, 1)),
  approval_review TEXT,
  approved_result TEXT,
  oauth_scopes TEXT,
  approval_expires_at INTEGER,
  result_scope TEXT,
  FOREIGN KEY (grant_id, user_id) REFERENCES grants(id, user_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS job_items (
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  account_id TEXT NOT NULL,
  input_index INTEGER NOT NULL DEFAULT 0,
  target_ref TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'succeeded', 'failed', 'skipped', 'unknown')),
  attempts INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  resulting_ref TEXT,
  result_json TEXT,
  next_retry_at INTEGER,
  PRIMARY KEY (job_id, ordinal)
);

CREATE TABLE IF NOT EXISTS idempotency (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  result_ref TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, key)
);

CREATE TABLE IF NOT EXISTS attachment_resources (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  grant_id TEXT,
  name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('upload', 'download')),
  source_ref TEXT,
  account_version INTEGER NOT NULL DEFAULT 0,
  job_id TEXT REFERENCES jobs(id) ON DELETE CASCADE,
  stored_at INTEGER NOT NULL,
  retained_until INTEGER GENERATED ALWAYS AS (
    stored_at + CASE WHEN job_id IS NULL THEN 86400000 ELSE 604800000 END
  ) VIRTUAL,
  CHECK (purpose <> 'download' OR source_ref IS NOT NULL),
  FOREIGN KEY (account_id, user_id) REFERENCES accounts(id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (grant_id, user_id) REFERENCES grants(id, user_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  grant_id TEXT,
  action TEXT NOT NULL,
  target_count INTEGER,
  outcome TEXT NOT NULL,
  trace_id TEXT NOT NULL,
  timestamp INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rate_windows (
  key TEXT NOT NULL,
  window INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (key, window)
);

CREATE TABLE IF NOT EXISTS attachment_cleanup (
  id INTEGER PRIMARY KEY CHECK (id=1),
  after_key TEXT NOT NULL
,
  job_after_key TEXT);

CREATE TABLE IF NOT EXISTS attachment_deletions (
  object_key TEXT PRIMARY KEY NOT NULL,
  ready INTEGER NOT NULL DEFAULT 0 CHECK (ready IN (0,1))
);

CREATE TABLE IF NOT EXISTS job_recovery_cursor (
  id INTEGER PRIMARY KEY CHECK (id=1),
  after_updated_at INTEGER NOT NULL,
  after_job_id TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS outlook_mailbox_state (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  folder_version INTEGER NOT NULL DEFAULT 0,
  folder_directory TEXT,
  folder_expires_at INTEGER NOT NULL DEFAULT 0,
  folder_lease TEXT,
  folder_lease_until INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS outlook_write_cooldowns (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  retry_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS accounts_user ON accounts(user_id, id);

CREATE INDEX IF NOT EXISTS grants_user ON grants(user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS grant_accounts_account ON grant_accounts(account_id);

CREATE INDEX IF NOT EXISTS sessions_expiration ON sessions(expires_at);

CREATE INDEX IF NOT EXISTS browser_flows_expiration ON browser_flows(expires_at);

CREATE INDEX IF NOT EXISTS imap_tag_snapshots_expiration ON imap_tag_snapshots(expires_at);
CREATE INDEX IF NOT EXISTS mail_page_history_expiration ON mail_page_history(expires_at);
CREATE INDEX IF NOT EXISTS mail_page_history_parent ON mail_page_history(parent);

CREATE INDEX IF NOT EXISTS imap_tag_catalogs_query ON imap_tag_catalogs(query_key, observed_at DESC);

CREATE INDEX IF NOT EXISTS imap_tag_catalogs_expiration ON imap_tag_catalogs(expires_at);

CREATE INDEX IF NOT EXISTS selections_expiration ON selections(expires_at);

CREATE INDEX IF NOT EXISTS selection_current_ref ON selection_members(current_ref, selection_id) WHERE current_ref IS NOT NULL;

CREATE INDEX IF NOT EXISTS jobs_grant ON jobs(grant_id, created_at DESC, id);

CREATE INDEX IF NOT EXISTS jobs_selection ON jobs(selection_id, state);

CREATE INDEX IF NOT EXISTS jobs_cleanup ON jobs(updated_at);

CREATE INDEX IF NOT EXISTS jobs_recovery ON jobs(updated_at, id)
  WHERE awaiting_approval=0 AND state IN ('queued','running','cancel_requested');

CREATE INDEX IF NOT EXISTS job_items_progress ON job_items(job_id, status, ordinal);

CREATE INDEX IF NOT EXISTS job_items_account ON job_items(job_id, account_id);

CREATE INDEX IF NOT EXISTS job_items_pending_account ON job_items(job_id, account_id, next_retry_at, ordinal) WHERE status='pending';

CREATE INDEX IF NOT EXISTS idempotency_expiration ON idempotency(expires_at);


CREATE INDEX IF NOT EXISTS audit_user ON audit_events(user_id, timestamp DESC);

CREATE INDEX IF NOT EXISTS audit_cleanup ON audit_events(timestamp);

CREATE INDEX IF NOT EXISTS rate_window_cleanup ON rate_windows(window);

CREATE INDEX IF NOT EXISTS grants_user_client ON grants(user_id, client_id);

CREATE INDEX IF NOT EXISTS jobs_approval_expiration ON jobs(approval_expires_at) WHERE awaiting_approval=1;

CREATE INDEX IF NOT EXISTS grants_unlinked_expiration ON grants(created_at) WHERE oauth_grant_ref IS NULL;

CREATE INDEX IF NOT EXISTS grants_oauth_connection ON grants(user_id, client_id, oauth_resource, created_at, id)
WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS resources_retention ON attachment_resources(retained_until, id);

CREATE INDEX IF NOT EXISTS resources_job ON attachment_resources(job_id) WHERE job_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS attachment_deletions_ready ON attachment_deletions(object_key) WHERE ready=1;


CREATE TRIGGER IF NOT EXISTS credentials_supported_kind_insert
BEFORE INSERT ON credentials
WHEN NEW.kind NOT IN ('oauth', 'imap')
BEGIN
  SELECT RAISE(ABORT, 'Unsupported credential kind');
END;

CREATE TRIGGER IF NOT EXISTS credentials_supported_kind_update
BEFORE UPDATE OF kind ON credentials
WHEN NEW.kind NOT IN ('oauth', 'imap')
BEGIN
  SELECT RAISE(ABORT, 'Unsupported credential kind');
END;

CREATE TRIGGER IF NOT EXISTS accounts_supported_provider_insert
BEFORE INSERT ON accounts
WHEN NEW.provider NOT IN ('gmail', 'outlook', 'imap')
BEGIN
  SELECT RAISE(ABORT, 'Unsupported account provider');
END;

CREATE TRIGGER IF NOT EXISTS accounts_supported_provider_update
BEFORE UPDATE OF provider ON accounts
WHEN NEW.provider NOT IN ('gmail', 'outlook', 'imap')
BEGIN
  SELECT RAISE(ABORT, 'Unsupported account provider');
END;
