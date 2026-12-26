// Local Deno host, on loopback only: configuration and wiring only.
import { readFile } from 'node:fs/promises';
import { commandService, preflightOf } from '../commands.mjs';
import { statusOf } from '../site-status.mjs';
import { sqliteDriver, sqliteStore } from '../sqlite.mjs';
import { operationStore } from '../operations.mjs';
import { managementHandler } from '../http.mjs';
import { SCHEMA_VERSION, verifySchema } from '../schema.mjs';
import { verifyStore, verifyWriter } from './store.mjs';
import { managementStore } from '../store.mjs';
import { WRITES_VAR, guarded, parseOrigin, writesEnabled } from './guard.mjs';
import { SITE_ADD_SWITCH } from '../site-add.mjs';

export const LOCAL_ADDRESS = '127.0.0.1';
// The second switch of the site add, beside the write switch (W13). Only this host reads it.
export const SITE_ADD_VAR = 'PF_MANAGEMENT_SITE_ADD';

// The default is the loopback address and the listening port. A set value must be exact.
export function localOrigin(value, port) {
  const origin = parseOrigin(value ?? new URL('http://' + LOCAL_ADDRESS + ':' + port).origin, { localPort: port });
  if (!origin) {
    throw new Error('Invalid PF_MANAGEMENT_ORIGIN: use http://127.0.0.1 or http://localhost with the listening port');
  }
  return origin;
}

export function localHandler({ origin, auth, operations, siteStatus, preflight, writeStore, siteAdd, versions, ready }) {
  // The Host header must be the exact text. URL parsing alone would accept other spellings (N19).
  return guarded({ origin, handler: managementHandler({ auth, operations, siteStatus, preflight, writeStore, siteAdd, versions, origin, ready }),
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

// The keys of the status file that reach the command table. A file gives no
// clock or log function (#4244). Only the listed token names are read.
export function localCommands(file, read, switches, database) {
  const { packageRoot, version, node, sites, preflight, profiles, workDir, addProfiles } = file;
  // The add compares its token with each preflight token, also with the preflight off (W13).
  const adds = switches !== undefined && writesEnabled(switches.writes) && switches.siteAdd === SITE_ADD_SWITCH;
  const named = [...sites, ...(preflight === true || adds ? profiles ?? [] : []), ...(adds ? addProfiles ?? [] : [])];
  const environment = Object.fromEntries(named.map(entry => [entry.tokenEnv, read(entry.tokenEnv)]));
  const add = adds ? { ...switches, profiles: addProfiles, database } : undefined;
  return commandService({ packageRoot, version, node, sites, preflight, profiles, workDir, environment, add });
}
export const localStatusService = async (file, read) => statusOf(await localCommands(file, read));

// One service for one store, when that service can run an add. The lock is on a file
// beside the database, and the system drops it when the process ends.
export async function holdStore(path) {
  const file = await Deno.open(await Deno.realPath(path) + '.service-lock', { read: true, write: true, create: true, mode: 0o600 });
  if (!await file.tryLock(true)) {
    file.close();
    throw new Error('Another management service holds this store');
  }
  return file;
}

// Before the service listens: take the store, set each add that was left running to
// unknown (W7), and give the add service. Nothing is started again.
export async function openSiteAdds({ path, db, identity, commands }) {
  const lock = await holdStore(path);
  try {
    const store = managementStore(sqliteDriver(db), { ...identity, commands: [SITE_ADD_SWITCH] });
    const recovered = await store.operations.recoverAdds({ actor: 'service' });
    if (recovered.kind !== 'done' || recovered.left.length) {
      throw new Error('The site adds that were left running could not be set to unknown');
    }
    return { lock, service: commands?.siteAdd(store) };
  } catch (error) {
    lock.close();
    throw error;
  }
}

// A stop takes no new request and no new run, and waits for each open request and each
// run. No child gets a signal. A run ends at its time limit. An open request, such as an
// approve whose store call never returns, has no limit, so the stop has none.
export function stopService({ server, service, lock, exit = code => Deno.exit(code) }) {
  let stopping;
  return () => stopping ??= (async () => {
    void service?.stop();
    await server.shutdown();
    // A request that was open at the stop can start its run after the stop began. No
    // request is open now, so this wait holds every run.
    await service?.stop();
    lock.close();
    exit(0);
  })();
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
      '. For a store of an older version, stop the service, then run "pagefeather manage upgrade --provider local". ' +
      'Only for a store file with no install record: make a backup, then run management/migrate.mjs', { cause });
  }
  const port = Number(Deno.env.get('PF_MANAGEMENT_PORT') ?? '8080');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid port');
  const origin = localOrigin(Deno.env.get('PF_MANAGEMENT_ORIGIN'), port);
  // A launch that gives no access to a variable gives no value.
  const read = name => { try { return Deno.env.get(name); } catch { return undefined; } };
  const switches = { writes: read(WRITES_VAR), siteAdd: read(SITE_ADD_VAR) };
  const adds = writesEnabled(switches.writes) && switches.siteAdd === SITE_ADD_SWITCH;
  const configPath = Deno.env.get('PF_MANAGEMENT_STATUS_CONFIG');
  let siteStatus, preflight, commands, versions;
  if (configPath) {
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    commands = await localCommands(config, name => Deno.env.get(name), switches, path);
    siteStatus = statusOf(commands);
    preflight = preflightOf(commands);
    versions = await commands.versions();
  }
  // The service starts on the store that it is told, and on no other one.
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
  let added;
  if (adds) {
    try { added = await openSiteAdds({ path, db: auth.db, identity: named, commands }); }
    catch (error) { auth.close(); throw error; }
  }
  const server = Deno.serve({ hostname: LOCAL_ADDRESS, port },
    localHandler({ origin, auth, operations, siteStatus, preflight, writeStore, siteAdd: added?.service, versions, ready }));
  if (added) {
    const stop = stopService({ server, service: added.service, lock: added.lock });
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) Deno.addSignalListener(signal, stop);
  }
  return server;
}
