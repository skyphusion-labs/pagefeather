// The local target (#3867): a SQLite store file with mode 600 on this machine. It never replaces a store.
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
// The address that the local service listens on (hosts/local.mjs).
const LOCAL_ADDRESS = '127.0.0.1';
import { migrateStore } from '../schema.mjs';
import { managementStore, newClaimId } from '../store.mjs';
import { dropSnapshot } from './move-store.mjs';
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
    if (record?.move) refuse('A store move is not finished. Run "move-store" or "move-store --cancel" first. Nothing was changed.');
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

// True when a program takes a connection on the port. A result that is neither is refused.
const answers = port => new Promise((resolve, reject) => {
  const socket = connect({ host: LOCAL_ADDRESS, port });
  const done = (act, value) => { socket.destroy(); act(value); };
  socket.setTimeout(3000, () => done(reject, new Error('timeout')));
  socket.on('connect', () => done(resolve, true));
  socket.on('error', error => done(error.code === 'ECONNREFUSED' ? resolve : reject,
    error.code === 'ECONNREFUSED' ? false : error));
});

// The store id in the file, read while no other program has a transaction on it.
async function storeIn(path) {
  let sqlite;
  try { sqlite = await import('node:sqlite'); }
  catch { refuse('This command needs node:sqlite: use Node 22.13 or later.'); }
  let db;
  try {
    db = new sqlite.DatabaseSync(path);
    db.exec('PRAGMA busy_timeout = 0');
    db.exec('BEGIN EXCLUSIVE');
    const rows = db.prepare('SELECT store_id FROM writer_authority LIMIT 2').all();
    db.exec('COMMIT');
    return rows.length === 1 ? rows[0].store_id : null;
  } catch (error) {
    // Deno gives no errcode, so the text is read.
    refuse(/database is (locked|busy)/.test(error.message) ? 'Another program uses the store. Stop the local service first. Nothing was deleted.'
      : `The store ${path} was not read. Nothing was deleted.`);
  } finally { db?.close(); }
}

// Which file a path names now, or null.
function fileId(path) {
  try { const stat = lstatSync(path); return `${stat.dev}:${stat.ino}`; }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    refuse(`${path} was not read. Nothing was deleted.`);
  }
}

const gone = path => {
  try { lstatSync(path); return false; }
  catch (error) { return error.code === 'ENOENT'; }
};

// A file of this user, or nothing. A link, a directory and each other thing are refused.
function ownFile(path, stop = why => refuse(`${path} ${why}. Nothing was deleted.`)) {
  let stat;
  try { stat = lstatSync(path); }
  catch (error) {
    if (error.code === 'ENOENT') return false;
    stop('was not read');
  }
  if (!stat.isFile() || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
    stop('is not a regular file of this user');
  }
  return true;
}

// The other store files that a record names: of earlier moves, and of a move that is not finished.
const otherStores = record => [...record.retired ?? [],
  ...record.move?.path && !record.move.pointed ? [{ path: record.move.path, storeId: record.move.destination.storeId, open: true }] : []];

// Each one is deleted only if it is the store of this record. A new one can have no writer yet.
async function removeOthers(record, recordPath, out, unlink) {
  for (const other of otherStores(record)) {
    const files = [other.path, `${other.path}-wal`, `${other.path}-shm`];
    if (files.map(file => ownFile(file))[0]) {
      const found = await storeIn(other.path);
      if (found !== other.storeId && !((other.open || other.copy) && found === null)) {
        refuse(`The file ${other.path} is not the store of this record. It was not deleted.`);
      }
    }
    for (const file of files) {
      if (!ownFile(file)) continue;
      try { unlink(file); }
      catch (error) { refuse(`Not all was deleted. ${file} was not deleted (${error.code ?? 'error'}). The record is kept.`); }
    }
    record.retired = (record.retired ?? []).filter(item => item.path !== other.path);
    if (other.open) delete record.move;
    saveRecord(recordPath, record);
    out(`removed: the store database ${other.path}`);
  }
  dropSnapshot(recordPath);
}

// The record is the only inventory: this deletes each store file that it names, and the record.
export async function removeLocal({ options, recordPath, out, unlink = unlinkSync }) {
  if (options.tokenFile !== undefined || options.account !== undefined || options.abandon.length ||
    options.acceptUnproven.length || Object.keys(options.resolve).length) {
    refuse('A local remove takes --delete-store and --record only. Nothing was changed.');
  }
  return locked(recordPath, async () => {
    const record = loadRecord(recordPath) ?? refuse('There is no record. This command deletes only what a record names.');
    if (record.provider !== 'local') refuse('The record belongs to another provider. Nothing was run.');
    const path = record.storePath;
    if (!options.deleteStore) {
      for (const other of otherStores(record)) out(`kept: the store database ${other.path}`);
      out(`kept: the store database ${path}`);
      out('Nothing was deleted, and the record is kept. To delete the store and the record, add --delete-store.');
      return 0;
    }
    const port = Number(new URL(record.origin).port || 80);
    let open;
    try { open = await answers(port); }
    catch { refuse(`It was not read if a program answers on ${LOCAL_ADDRESS}:${port}. Nothing was deleted.`); }
    if (open) refuse(`A program answers on ${LOCAL_ADDRESS}:${port}. Stop the local service first. Nothing was deleted.`);
    await removeOthers(record, recordPath, out, unlink);
    // The main file first. If its delete fails, the store keeps its side files and its data. While
    // the record is here, "install" makes no new database beside what is left.
    const files = [path, `${path}-wal`, `${path}-shm`];
    const main = files.map(file => ownFile(file))[0];
    if (main) {
      if (await storeIn(path) !== record.storeId) refuse(`The file ${path} is not the store of this record. Nothing was deleted.`);
      // The open of the store can end a side file. The mark holds which files were shown to be the
      // store with this id, so that a later run can end a delete that stopped here.
      record.store.deleting = { storeId: record.storeId, files: files.map(fileId) };
      saveRecord(recordPath, record);
    } else {
      const mark = record.store.deleting;
      if (mark?.storeId !== record.storeId || !Array.isArray(mark.files)) {
        refuse(`The store ${path} is not there, so it cannot be shown to be the one of this record. Nothing was deleted.`);
      }
      const other = files.find((file, i) => fileId(file) !== null && fileId(file) !== mark.files[i]);
      if (other) refuse(`The file ${other} is not the one that was beside the store of this record. Nothing was deleted.`);
    }
    const done = [];
    const stopped = (file, why) => {
      // With the store file still here nothing was deleted, and the next run checks it again.
      if (!done.length && !gone(path)) {
        delete record.store.deleting;
        saveRecord(recordPath, record);
      }
      refuse(`Not all was deleted. ${file} ${why}. Deleted: ${done.join(', ') || 'nothing'}. ` +
        'The record is kept. Run this command again.');
    };
    for (const file of [...files, recordPath]) {
      // A side file can change after the check above, so what was deleted is said.
      if (file !== recordPath && !ownFile(file, why => stopped(file, why))) continue;
      try { unlink(file); }
      catch (error) { stopped(file, `was not deleted (${error.code ?? 'error'})`); }
      if (!gone(file)) stopped(file, 'is still there');
      done.push(file);
    }
    const left = files.find(file => !gone(file));
    if (left) refuse(`Not all was deleted. ${left} is there again. The record is gone.`);
    out(`removed: the store database ${path}`);
    out('Everything in the record is gone.');
    return 0;
  });
}

// The part of "move-store" that only the local target has (#3943): a new SQLite file, and no provider.
// Step 6 is a start of the service with the new record.
export function localTarget({ recordPath, out }) {
  const paths = record => record.move.pointed
    ? { old: record.retired.at(-1).path, new: record.storePath } : { old: record.storePath, new: record.move.path };
  const there = record => {
    if (!record.store.setUp || !existsSync(record.storePath)) refuse('The install is not complete. Run "install". Nothing was changed.');
  };
  return {
    lossWindow: 0,
    load() {
      const record = loadRecord(recordPath) ?? refuse('There is no record. Run "install".');
      if (record.provider !== 'local') refuse('The record belongs to another provider. Nothing was run.');
      return record;
    },
    async check(record) {
      there(record);
      const { driver, close } = await sqliteAt(record.storePath);
      try {
        const writer = await managementStore(driver, record).writers.get();
        if (writer?.store_id !== record.storeId || writer.generation !== record.generation || writer.phase !== 'active') {
          refuse('This install is not the active writer of the store. Nothing was changed.');
        }
      } finally { close(); }
    },
    again: async record => there(record),
    async create(record) {
      const { move } = record;
      if (!move.path) {
        move.path = join(dirname(record.storePath), `management-${move.destination.storeId.slice(0, 8)}.db`);
        if (existsSync(move.path)) refuse(`${move.path} exists, and no record names it. It is not used and not replaced.`);
        saveRecord(recordPath, record);
      }
      if (!existsSync(move.path)) closeSync(openSync(move.path, 'wx', 0o600));
      const { driver, close } = await sqliteAt(move.path);
      try { await migrateStore(driver, schema()); } finally { close(); }
    },
    exists: async record => Boolean(record.move.path) && existsSync(record.move.path),
    async side(record, which) {
      const path = paths(record)[which];
      // A missing file is not made again here.
      if (!ownFile(path)) refuse(`The store ${path} is not there. Nothing was changed.`);
      return sqliteAt(path);
    },
    point(record, { storeId, generation }) {
      record.retired = [...record.retired ?? [], { path: record.storePath, storeId: record.storeId }];
      record.storePath = record.move.path;
      record.storeId = storeId;
      record.generation = generation;
    },
    async publish(record) {
      out('A running service reads the store when it starts. Stop it, and start it with:');
      out(startCommand(record));
      return [];
    },
    // A cancelled move leaves the new file. It holds token digests and passkeys, so the record keeps its
    // path, and "remove --delete-store" deletes it.
    remakes: true,
    async end(record, which) {
      const { move } = record;
      if (which === 'new' && !(record.retired ?? []).some(item => item.path === move.path)) {
        record.retired = [...record.retired ?? [], { path: move.path, storeId: move.destination.storeId, copy: true }];
      }
      return null;
    },
  };
}

// The migration step of a local store. The operator stops the service first and makes the backup.
export async function upgradeLocal({ recordPath, out }) {
  return locked(recordPath, async () => {
    const record = loadRecord(recordPath);
    if (record?.provider !== 'local' || !existsSync(record.storePath)) refuse('There is no local install. Run "install".');
    if (record.move) refuse('A store move is not finished. Run "move-store" or "move-store --cancel" first. Nothing was changed.');
    const { driver, close } = await sqliteAt(realpathSync(record.storePath));
    try {
      const { from, to } = await migrateStore(driver, schema());
      out(from === to ? `the store already has schema version ${to}` : `the store moved from schema version ${from} to ${to}`);
    } finally { close(); }
    return 0;
  });
}
