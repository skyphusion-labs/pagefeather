// The local target (#3867): a SQLite store file with mode 600 on this machine. It never replaces a store.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrateStore } from '../schema.mjs';
import { managementStore, newClaimId } from '../store.mjs';
import { loadRecord, locked, newRecord, refuse, saveRecord, switchText } from './record.mjs';
import { GENERATION_VAR, STORE_ID_VAR } from '../hosts/store-vars.mjs';

const schema = () => readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
// The service file is in a source checkout only.
const serve = join(dirname(fileURLToPath(import.meta.url)), '..', 'serve.mjs');

export async function sqliteAt(path) {
  let sqlite;
  try { sqlite = await import('../sqlite.mjs'); }
  catch { refuse('This command needs node:sqlite: use Node 22.13 or later.'); }
  const store = sqlite.sqliteStore(path);
  return { driver: sqlite.sqliteDriver(store.db), close: () => store.close() };
}

const quoted = value => `'${String(value).replaceAll("'", `'\\''`)}'`;

export function startCommand(record) {
  if (!existsSync(serve)) return 'To start the service, use a source checkout: this package does not hold it.';
  const port = new URL(record.origin).port || '80';
  // The service checks that the file is this store. The write routes also write it under this generation.
  const identity = ` ${STORE_ID_VAR}=${record.storeId} ${GENERATION_VAR}=${record.generation}`;
  const writes = (record.writes === true ? ' PF_MANAGEMENT_WRITES=test-change' : '') + identity;
  return [`start: PF_MANAGEMENT_SQLITE=${quoted(record.storePath)} PF_MANAGEMENT_ORIGIN=${record.origin}${writes}`,
    `PF_MANAGEMENT_PORT=${port} deno run --allow-env --allow-read --allow-write=${quoted(dirname(record.storePath))}`,
    `--allow-net=127.0.0.1:${port} ${quoted(serve)}`].join(' ');
}

export async function installLocal({ options, recordPath, out, actor }) {
  return locked(recordPath, async () => {
    let record = loadRecord(recordPath);
    if (record && record.provider !== 'local') refuse('The record belongs to another provider. Nothing was run.');
    const port = Number(options.port ?? (record ? new URL(record.origin).port || 80 : 8080));
    if (!Number.isInteger(port) || port < 1 || port > 65535) refuse('--port must be a port number.');
    const origin = new URL(`http://localhost:${port}`).origin;
    if (!record) {
      const storePath = resolve(options.store ?? join(dirname(recordPath), 'management.db'));
      if (existsSync(storePath)) refuse(`${storePath} exists, and no record names it. It is not used and not replaced.`);
      record = { ...newRecord({ provider: 'local', account: null, origin }), storePath };
      saveRecord(recordPath, record);
    } else {
      if (record.origin !== origin) refuse('A new port is a new origin, and passkeys belong to the origin. Nothing was changed.');
      if (options.store !== undefined && resolve(options.store) !== record.storePath) refuse('The record names another store. Nothing was changed.');
      if (record.store.setUp && !existsSync(record.storePath)) refuse(`The store ${record.storePath} is not there. It is not made again.`);
    }
    if (!existsSync(record.storePath)) {
      mkdirSync(dirname(record.storePath), { recursive: true, mode: 0o700 });
      closeSync(openSync(record.storePath, 'wx', 0o600));
    }
    if (!record.store.setUp) {
      const { driver, close } = await sqliteAt(record.storePath);
      try {
        await migrateStore(driver, schema());
        const store = managementStore(driver, { storeId: record.storeId, generation: record.generation });
        if (!await store.writers.get()) await store.writers.initialize({ claimId: newClaimId(), actor });
        if ((await store.writers.get())?.store_id !== record.storeId) refuse('The store belongs to another install.');
      } finally { close(); }
      record.store.setUp = true;
      saveRecord(recordPath, record);
    }
    if (options.writes !== undefined) {
      record.writes = options.writes === 'on';
      saveRecord(recordPath, record);
    }
    const host = new URL(record.origin).hostname;
    if (options.acceptHost !== undefined) {
      if (options.acceptHost !== host) refuse(`--accept-host-name does not match. The host name is ${host}.`);
      record.hostAccepted = host;
      saveRecord(recordPath, record);
    }
    out(`installed: local, store ${record.storePath}`);
    out(`origin: ${record.origin}`);
    if (record.hostAccepted !== host) {
      out(`A local passkey belongs to ${host} on this computer. It is no defence against another program of the same user.`);
      out(`No registration link is given until you accept it: --accept-host-name ${host}`);
    }
    out(switchText(record));
    if (options.writes !== undefined) out('A running service reads the switch when it starts. Restart it.');
    out(startCommand(record));
    return 0;
  });
}

// The migration step of a local store. The operator stops the service first and makes the backup.
export async function upgradeLocal({ recordPath, out }) {
  return locked(recordPath, async () => {
    const record = loadRecord(recordPath);
    if (record?.provider !== 'local' || !existsSync(record.storePath)) refuse('There is no local install. Run "install".');
    const { driver, close } = await sqliteAt(realpathSync(record.storePath));
    try {
      const { from, to } = await migrateStore(driver, schema());
      out(from === to ? `the store already has schema version ${to}` : `the store moved from schema version ${from} to ${to}`);
    } finally { close(); }
    return 0;
  });
}
