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
CREATE TABLE IF NOT EXISTS grants (
  tenant TEXT NOT NULL,
  principal TEXT NOT NULL,
  site TEXT,
  action TEXT NOT NULL,
  FOREIGN KEY (tenant, principal) REFERENCES principals(tenant, id),
  FOREIGN KEY (tenant, site) REFERENCES sites(tenant, id)
);
CREATE INDEX IF NOT EXISTS grants_principal ON grants(tenant, principal);
