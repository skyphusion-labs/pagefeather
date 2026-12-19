import { readFile } from 'node:fs/promises';
import { siteStatusService } from './site-status.mjs';
import { sqliteStore } from './sqlite.mjs';
import { operationStore } from './operations.mjs';
import { managementHandler } from './http.mjs';

const path = Deno.env.get('PF_MANAGEMENT_SQLITE');
if (!path) throw new Error('Set PF_MANAGEMENT_SQLITE to the initialized database path');
const auth = sqliteStore(path);
// Initialize auth schema separately under operator control.
const operations = operationStore(auth.db);
const port = Number(Deno.env.get('PF_MANAGEMENT_PORT') ?? '8080');
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid port');
const configPath = Deno.env.get('PF_MANAGEMENT_STATUS_CONFIG');
let siteStatus;
if (configPath) {
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  const environment = Object.fromEntries(config.sites.map(site => [site.tokenEnv, Deno.env.get(site.tokenEnv)]));
  siteStatus = await siteStatusService({ ...config, environment });
}
Deno.serve({ hostname: '127.0.0.1', port }, managementHandler({ auth, operations, siteStatus }));
