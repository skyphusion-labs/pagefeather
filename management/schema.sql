-- Schema version 4. This file creates a new store. Use migrate.mjs, which runs
-- these same statements in one transaction, to move a store of an older version.
-- End each statement with a semicolon at the end of a line. Start each trigger
-- body with BEGIN on its own line and end it with END on the same line.
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY);
CREATE TABLE IF NOT EXISTS tenants (id TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS principals (
  tenant TEXT NOT NULL REFERENCES tenants(id),
  id TEXT NOT NULL,
  PRIMARY KEY (tenant, id)
);
CREATE TABLE IF NOT EXISTS tokens (
  digest TEXT PRIMARY KEY,
  tenant TEXT NOT NULL,
  principal TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  FOREIGN KEY (tenant, principal) REFERENCES principals(tenant, id)
);
CREATE TABLE IF NOT EXISTS sites (
  tenant TEXT NOT NULL REFERENCES tenants(id),
  id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('pending', 'active', 'removed')),
  account_id TEXT,
  worker_name TEXT,
  worker_id TEXT,
  nonce TEXT,
  add_id TEXT,
  PRIMARY KEY (tenant, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS sites_worker ON sites(account_id, worker_id) WHERE state <> 'removed';
CREATE UNIQUE INDEX IF NOT EXISTS sites_worker_name ON sites(account_id, worker_name) WHERE state <> 'removed';
-- Keep this seed in sync with actions.mjs. Existing stores retain their grants.
CREATE TABLE IF NOT EXISTS grant_actions (action TEXT PRIMARY KEY);
-- A separate statement before the other seed. The race test counts each CREATE statement
-- with the row count of the last INSERT, so this order keeps that count (#4360).
INSERT OR IGNORE INTO grant_actions VALUES ('sites.add'), ('sites.add.approve'),
  ('sites.update'), ('sites.rollback'), ('sites.backup'), ('sites.rotate_secrets'),
  ('sites.reset_password'), ('sites.remove.approve'),
  ('sites.delete_data.approve'), ('sites.restore.approve');
INSERT OR IGNORE INTO grant_actions VALUES
  ('operations.read'), ('sites.read'), ('sites.preflight'), ('sites.write'),
  ('sites.restore'), ('sites.remove'), ('sites.delete_data'), ('operations.approve'),
  ('packages.write'), ('packages.test_change');
CREATE TABLE IF NOT EXISTS grants (
  tenant TEXT NOT NULL,
  principal TEXT NOT NULL,
  site TEXT,
  action TEXT NOT NULL,
  FOREIGN KEY (tenant, principal) REFERENCES principals(tenant, id),
  FOREIGN KEY (tenant, site) REFERENCES sites(tenant, id)
);
CREATE INDEX IF NOT EXISTS grants_principal ON grants(tenant, principal);

-- Triggers also apply to stores created before this constraint existed.
CREATE TRIGGER IF NOT EXISTS grants_action_insert
BEFORE INSERT ON grants
WHEN NOT EXISTS (SELECT 1 FROM grant_actions WHERE action = NEW.action)
BEGIN SELECT RAISE(ABORT, 'Unknown grant action'); END;
CREATE TRIGGER IF NOT EXISTS grants_action_update
BEFORE UPDATE OF action ON grants
WHEN NOT EXISTS (SELECT 1 FROM grant_actions WHERE action = NEW.action)
BEGIN SELECT RAISE(ABORT, 'Unknown grant action'); END;

CREATE TABLE IF NOT EXISTS operations (
  id TEXT PRIMARY KEY,
  tenant TEXT NOT NULL,
  principal TEXT NOT NULL,
  site TEXT NOT NULL,
  key TEXT NOT NULL,
  digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'completed', 'refused',
    'failed', 'partial', 'unknown', 'cancelled', 'expired')),
  created INTEGER NOT NULL,
  updated INTEGER NOT NULL,
  request TEXT NOT NULL,
  result TEXT,
  required_action TEXT,
  requester_token TEXT,
  expires_at INTEGER,
  change_id TEXT,
  enrollment_revision INTEGER,
  policy_revision INTEGER,
  run_claim TEXT UNIQUE,
  UNIQUE (tenant, principal, key)
);
CREATE INDEX IF NOT EXISTS operations_site ON operations(tenant, site, created);
-- One running or unknown operation for each site, one operation for each change.
CREATE UNIQUE INDEX IF NOT EXISTS operations_active ON operations(tenant, site)
  WHERE state IN ('running', 'unknown');
CREATE UNIQUE INDEX IF NOT EXISTS operations_change ON operations(tenant, site, change_id)
  WHERE change_id IS NOT NULL;
-- An approval and a challenge bind the digest of the stored request, so the
-- request and its action stay the same. Retention can only make a request empty.
CREATE TRIGGER IF NOT EXISTS operations_request
BEFORE UPDATE OF request, digest, required_action ON operations
WHEN NEW.digest IS NOT OLD.digest OR NEW.required_action IS NOT OLD.required_action
  OR (NEW.request IS NOT OLD.request AND NEW.request <> '')
BEGIN SELECT RAISE(ABORT, 'The request of an operation is permanent'); END;

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  approver TEXT NOT NULL,
  requester TEXT NOT NULL,
  tenant TEXT NOT NULL,
  site TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  digest TEXT NOT NULL,
  config_revision TEXT NOT NULL,
  action TEXT,
  requester_token TEXT,
  approver_token TEXT,
  consumed_claim TEXT UNIQUE
);
CREATE INDEX IF NOT EXISTS approvals_operation ON approvals(tenant, site, operation_id);

-- The one writer that may change this store.
CREATE TABLE IF NOT EXISTS writer_authority (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  store_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  phase TEXT NOT NULL CHECK (phase IN ('active', 'paused'))
);

CREATE TABLE IF NOT EXISTS enrollments (
  tenant TEXT NOT NULL,
  site TEXT NOT NULL,
  admin_origin TEXT NOT NULL,
  revision INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'suspended')),
  PRIMARY KEY (tenant, site),
  FOREIGN KEY (tenant, site) REFERENCES sites(tenant, id)
);
CREATE TABLE IF NOT EXISTS policies (
  tenant TEXT NOT NULL,
  site TEXT NOT NULL,
  revision INTEGER NOT NULL,
  self_confirm INTEGER NOT NULL CHECK (self_confirm IN (0, 1)),
  PRIMARY KEY (tenant, site),
  FOREIGN KEY (tenant, site) REFERENCES sites(tenant, id)
);
CREATE TABLE IF NOT EXISTS passkeys (
  tenant TEXT NOT NULL,
  site TEXT NOT NULL,
  credential_id TEXT NOT NULL,
  principal TEXT NOT NULL,
  public_key TEXT NOT NULL,
  sign_count INTEGER NOT NULL CHECK (sign_count >= 0),
  backup_eligible INTEGER NOT NULL CHECK (backup_eligible IN (0, 1)),
  backup_state INTEGER NOT NULL CHECK (backup_state IN (0, 1)),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  created INTEGER NOT NULL,
  PRIMARY KEY (tenant, site, credential_id),
  FOREIGN KEY (tenant, principal) REFERENCES principals(tenant, id),
  FOREIGN KEY (tenant, site) REFERENCES sites(tenant, id)
);
CREATE TABLE IF NOT EXISTS registration_links (
  digest TEXT PRIMARY KEY,
  tenant TEXT NOT NULL,
  site TEXT NOT NULL,
  principal TEXT NOT NULL,
  enrollment_revision INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_claim TEXT UNIQUE,
  FOREIGN KEY (tenant, principal) REFERENCES principals(tenant, id),
  FOREIGN KEY (tenant, site) REFERENCES sites(tenant, id)
);
CREATE TABLE IF NOT EXISTS pending_registrations (
  id TEXT PRIMARY KEY,
  link_digest TEXT NOT NULL UNIQUE REFERENCES registration_links(digest),
  tenant TEXT NOT NULL,
  site TEXT NOT NULL,
  principal TEXT NOT NULL,
  credential_id TEXT NOT NULL,
  public_key TEXT NOT NULL,
  short_code TEXT NOT NULL,
  sign_count INTEGER NOT NULL,
  backup_eligible INTEGER NOT NULL,
  backup_state INTEGER NOT NULL,
  enrollment_revision INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'accepted', 'refused'))
);
CREATE TABLE IF NOT EXISTS challenges (
  digest TEXT PRIMARY KEY,
  tenant TEXT NOT NULL,
  site TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('register', 'confirm', 'refuse')),
  link_digest TEXT REFERENCES registration_links(digest),
  operation_id TEXT REFERENCES operations(id),
  change_digest TEXT,
  enrollment_revision INTEGER NOT NULL,
  policy_revision INTEGER,
  expires_at INTEGER NOT NULL,
  used_claim TEXT UNIQUE,
  CHECK ((purpose = 'register') = (link_digest IS NOT NULL)),
  CHECK ((purpose = 'register') = (operation_id IS NULL)),
  CHECK ((purpose = 'register') = (change_digest IS NULL)),
  CHECK ((purpose = 'register') = (policy_revision IS NULL))
);
CREATE INDEX IF NOT EXISTS challenges_unused ON challenges(expires_at) WHERE used_claim IS NULL;

-- Each change of state has one row here, written by the statement that decides.
CREATE TABLE IF NOT EXISTS audit (
  seq INTEGER PRIMARY KEY,
  claim_id TEXT NOT NULL UNIQUE,
  tenant TEXT,
  site TEXT,
  event TEXT NOT NULL,
  subject TEXT NOT NULL,
  actor TEXT NOT NULL,
  at INTEGER NOT NULL,
  digest TEXT NOT NULL,
  previous TEXT
);
CREATE TRIGGER IF NOT EXISTS audit_update
BEFORE UPDATE ON audit
BEGIN SELECT RAISE(ABORT, 'Audit rows are permanent'); END;
CREATE TRIGGER IF NOT EXISTS audit_delete
BEFORE DELETE ON audit
BEGIN SELECT RAISE(ABORT, 'Audit rows are permanent'); END;
-- A row here is not possible. The attempt cancels an incomplete transaction.
CREATE TABLE IF NOT EXISTS write_guard (ok INTEGER NOT NULL CHECK (ok = 1));

-- Keep this last. It does not change the marker of an older store.
INSERT INTO schema_version SELECT 4 WHERE NOT EXISTS (SELECT 1 FROM schema_version);
