// Local Deno host, on loopback only: configuration and wiring only.
import { readFile } from 'node:fs/promises';
import { siteStatusService } from '../site-status.mjs';
import { sqliteDriver, sqliteStore } from '../sqlite.mjs';
import { operationStore } from '../operations.mjs';
import { managementHandler } from '../http.mjs';
import { SCHEMA_VERSION, verifySchema } from '../schema.mjs';
import { verifyStore, verifyWriter } from './store.mjs';
import { managementStore } from '../store.mjs';
import { WRITES_VAR, guarded, parseOrigin, writesEnabled } from './guard.mjs';

export const LOCAL_ADDRESS = '127.0.0.1';

// The default is the loopback address and the listening port. A set value must be exact.
export function localOrigin(value, port) {
  const origin = parseOrigin(value ?? new URL('http://' + LOCAL_ADDRESS + ':' + port).origin, { localPort: port });
  if (!origin) {
    throw new Error('Invalid PF_MANAGEMENT_ORIGIN: use http://127.0.0.1 or http://localhost with the listening port');
  }
  return origin;
}

export function localHandler({ origin, auth, operations, siteStatus, writeStore, ready }) {
  // The Host header must be the exact text. URL parsing alone would accept other spellings (N19).
  return guarded({ origin, handler: managementHandler({ auth, operations, siteStatus, writeStore, origin, ready }),
    accepts: request => request.headers.get('host') === origin?.host });
}

// The store ID and the generation come from the configuration only (N4).
function storeIdentity(read) {
  const storeId = read('PF_MANAGEMENT_STORE_ID'), generation = read('PF_MANAGEMENT_GENERATION');
  if (!storeId || !/^[1-9][0-9]{0,14}$/.test(generation ?? '')) {
    throw new Error('The service and its write routes need PF_MANAGEMENT_STORE_ID and PF_MANAGEMENT_GENERATION: ' +
      'the store and the generation of the database, readable by the service');
  }
  return { storeId, generation: Number(generation) };
}

// The store contract for the write routes and the passkeys, or undefined when the switch is off.
export function localWriteStore(db, read = name => Deno.env.get(name)) {
  let value;
  // A launch that does not give access to the variable keeps the routes off.
  try { value = read(WRITES_VAR); } catch { return undefined; }
  if (!writesEnabled(value)) return undefined;
  return managementStore(sqliteDriver(db), storeIdentity(read));
}

// The keys of the status file that reach the command table. A file gives no switch,
// clock or log function (#4244).
export function localStatusService(file, read) {
  const { packageRoot, version, node, sites } = file;
  const environment = Object.fromEntries(sites.map(site => [site.tokenEnv, read(site.tokenEnv)]));
  return siteStatusService({ packageRoot, version, node, sites, environment });
}

export async function startLocal() {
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
  const origin = localOrigin(Deno.env.get('PF_MANAGEMENT_ORIGIN'), port);
  const configPath = Deno.env.get('PF_MANAGEMENT_STATUS_CONFIG');
  let siteStatus;
  if (configPath) {
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    siteStatus = await localStatusService(config, name => Deno.env.get(name));
  }
  // The service starts on the store that it is told, and on no other one.
  // A launch that gives no access to one of the two variables gives no value.
  const read = name => { try { return Deno.env.get(name); } catch { return undefined; } };
  let named;
  try { named = storeIdentity(read); }
  catch (error) { auth.close(); throw error; }
  try { await verifyStore(sqliteDriver(auth.db), named); }
  catch (cause) {
    auth.close();
    throw new Error('The store is not the one of PF_MANAGEMENT_STORE_ID and PF_MANAGEMENT_GENERATION', { cause });
  }
  const operations = operationStore(auth.db);
  const writeStore = localWriteStore(auth.db);
  const ready = () => verifyWriter(sqliteDriver(auth.db), named);
  return Deno.serve({ hostname: LOCAL_ADDRESS, port }, localHandler({ origin, auth, operations, siteStatus, writeStore, ready }));
}
