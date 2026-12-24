PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY);
INSERT OR IGNORE INTO schema_version VALUES (1);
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
  PRIMARY KEY (tenant, id)
);
-- Keep this seed in sync with actions.mjs. Existing stores retain their grants.
CREATE TABLE IF NOT EXISTS grant_actions (action TEXT PRIMARY KEY);
INSERT OR IGNORE INTO grant_actions VALUES
  ('operations.read'), ('sites.read'), ('sites.preflight'), ('sites.write'),
  ('sites.restore'), ('sites.remove'), ('sites.delete_data'), ('operations.approve');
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

-- Version 1 created these tables at run time. This file is a frozen copy of
-- that result for migration and snapshot tests. Do not use it for a new store.
CREATE TABLE IF NOT EXISTS operations (
  id TEXT PRIMARY KEY, tenant TEXT NOT NULL, principal TEXT NOT NULL,
  site TEXT NOT NULL, key TEXT NOT NULL, digest TEXT NOT NULL,
  state TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL, request TEXT NOT NULL,
  result TEXT, required_action TEXT, requester_token TEXT, UNIQUE(tenant, principal, key)
);
CREATE INDEX IF NOT EXISTS operations_site ON operations(tenant, site, created);
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY, approver TEXT NOT NULL, requester TEXT NOT NULL,
  tenant TEXT NOT NULL, site TEXT NOT NULL, operation_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL, consumed_at INTEGER, digest TEXT NOT NULL,
  config_revision TEXT NOT NULL, action TEXT, requester_token TEXT, approver_token TEXT
);
CREATE INDEX IF NOT EXISTS approvals_operation ON approvals(tenant, site, operation_id);
