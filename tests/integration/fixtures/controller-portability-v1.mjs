// Independent acceptance expectations for #3549. These do not import producer declarations.
export const fixtureVersion = 1;
export const hosts = ['local', 'container', 'cloudflare', 'bunny'];
export const routes = [
  { path: '/api/v1/health', public: true },
  { path: '/api/v1/openapi.json', public: true },
  { path: '/api/v1/tenants/t/sites/s/status', action: 'sites.read' },
  { path: '/api/v1/tenants/t/sites/s/operations', action: 'operations.read' },
  { path: '/api/v1/tenants/t/sites/s/operations/op', action: 'operations.read' },
];
// Expand the six host moves for both direct edge targets.
export const moves = [
  ['local', 'container'], ['container', 'local'],
  ['local', 'cloudflare'], ['cloudflare', 'local'],
  ['local', 'bunny'], ['bunny', 'local'],
  ['container', 'cloudflare'], ['cloudflare', 'container'],
  ['container', 'bunny'], ['bunny', 'container'],
];
export const storageMoves = [
  ['sqlite', 'd1'], ['d1', 'sqlite'], ['sqlite', 'bunny'], ['bunny', 'sqlite'],
];
// Recovery may use a fresh instance of the same host type.
export const recoveryCases = ['r2', 's3'].flatMap(storage =>
  hosts.flatMap(source => hosts.map(destination => ({ storage, source, destination }))));
export const recoveryRefusals = [
  'wrong_key', 'corrupt', 'incomplete', 'incompatible', 'interrupted_upload',
  'retention_failure', 'denied_access', 'stale_authority', 'consumed_approval',
  'lost_result', 'interrupted_import', 'stale_source_restart',
];
export const snapshotInventory = [
  'schema_version', 'tenants', 'principals', 'tokens', 'sites', 'grant_actions',
  'grants', 'operations', 'approvals', 'enrollments', 'policies', 'passkeys', 'audit',
];
