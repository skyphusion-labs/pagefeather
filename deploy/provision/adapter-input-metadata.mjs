// Explicit adapter input classifications. Unknown inputs remain local.
// Update these declarations when an adapter adds an option.
export const adapterInputMetadata = Object.freeze({
  "cloudflare": Object.freeze({
    value: ["backup", "confirm", "delete-data", "hyperdrive", "keep-data", "keep-source", "kind", "placement", "planetscale", "resume", "sample-store", "version", "writes-paused"],
    secret: ["admin-file", "retry-file", "site-token-out", "token-file"],
    path: ["from", "out", "report"],
  }),
  "cloudflare-wfp": Object.freeze({
    value: ["compat-date", "compat-flags", "confirm", "cust-zone", "dcv-delegation", "delete-data", "domain", "hyperdrive", "hyperdrive-sql-mode", "keep-data", "keep-database", "kind", "mode", "no-entry", "placement", "provider", "read-only"],
    secret: ["admin-file", "token-file"],
  }),
  "bunny": Object.freeze({
    path: ["alert-url-file", "archive-dir", "assets", "out", "public-assets", "restore-bundle", "snapshot", "source", "terraform-upstash"],
    secret: ["admin-app-password-file", "bunny-key-file", "mysql-ca", "mysql-config", "qstash-token-file"],
    value: ["admin-user", "azure-firewall-id", "backup-max-age-hours", "bunny-network", "confirm", "delete-data", "guest-cache", "hostname", "keep-data", "kind", "mail-allowed-to", "prepare-only", "public", "qstash-external-schedules", "qstash-region", "resume", "verify-admin", "woocommerce"],
    url: ["smtp-plugin-relay"],
    exec: ["quiesce-script"],
  }),
  "azion": Object.freeze({
    path: ["archive-dir", "bundle", "out", "snapshot", "source", "woocommerce-archive", "wordpress-archive"],
    secret: ["azion-token-file", "cloudflare-token-file", "login-file"],
    value: ["backup-max-age-hours", "confirm", "delete-data", "keep-data"],
    url: ["site-url", "woocommerce-url"],
  }),
  "fastedge": Object.freeze({
    path: ["artifact", "bridge-config", "build", "source", "wordpress"],
    secret: ["gcore-token-file"],
    value: ["confirm", "delete-data", "keep-data", "kind"],
  }),
  "wasmer": Object.freeze({
    value: ["admin-email", "confirm", "cron", "delete-data", "diagnose", "discard-database", "discard-uploads", "keep-data", "managed-mysql", "name", "owner", "persistent-uploads", "prepare-only", "region", "wasmer-volume", "woocommerce"],
    secret: ["mysql-ca", "mysql-config"],
    path: ["out", "uploads-dir", "uploads-out"],
    url: ["from-origin"],
  }),
});
export const sharedInputDeclarations = Object.freeze({ 'cloudflare-wfp': 'site' });
