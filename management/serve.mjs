import { readFile } from 'node:fs/promises';
import { siteStatusService } from './site-status.mjs';
import { sqliteDriver, sqliteStore } from './sqlite.mjs';
import { operationStore } from './operations.mjs';
import { managementHandler } from './http.mjs';
import { SCHEMA_VERSION, verifySchema } from './schema.mjs';

const path = Deno.env.get('PF_MANAGEMENT_SQLITE');
if (!path) throw new Error('Set PF_MANAGEMENT_SQLITE to the initialized database path');
const auth = sqliteStore(path);
// Initialize auth schema separately under operator control.
try {
  const versions = auth.db.prepare('SELECT version FROM schema_version LIMIT 2').all();
  if (versions.length !== 1 || versions[0].version !== SCHEMA_VERSION) throw new Error('Unexpected version marker');
  await verifySchema(sqliteDriver(auth.db));
} catch (cause) {
  auth.close();
  throw new Error('Unsupported management schema. Expected version ' + SCHEMA_VERSION +
    '. For a version 1 store, stop the service, make a backup, then run management/migrate.mjs', { cause });
}
const port = Number(Deno.env.get('PF_MANAGEMENT_PORT') ?? '8080');
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid port');
const configPath = Deno.env.get('PF_MANAGEMENT_STATUS_CONFIG');
let siteStatus;
if (configPath) {
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  const environment = Object.fromEntries(config.sites.map(site => [site.tokenEnv, Deno.env.get(site.tokenEnv)]));
  siteStatus = await siteStatusService({ ...config, environment });
}
const operations = operationStore(auth.db);
Deno.serve({ hostname: '127.0.0.1', port }, managementHandler({ auth, operations, siteStatus }));
