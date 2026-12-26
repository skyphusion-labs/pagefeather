// The local target (#3867): a SQLite store file with mode 600 on this machine. It never replaces a store.
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCHEMA_VERSION, migrateStore, storeHead } from '../schema.mjs';
import { managementStore, newClaimId } from '../store.mjs';
import { quoted } from './audit-lines.mjs';
import { stoppedAt } from './local-port.mjs';
import { dropSnapshot, keptMove, moveOpen, notOurMove, OLD_MOVE, UNFINISHED } from './move-store.mjs';
import { EMPTY_STORE, copyPath, gone, loadRecord, locked, newRecord, noOpenRestore, OLD_SCHEMA, OLD_STORE, refuse, restoreLine, saveRecord, switchText } from './record.mjs';
import { checkCopy, copiesFolder, deleteCopy, recordedCopy, sideFiles, sqlite, writerIn } from './store-copy.mjs';
import { localRestore, restoreFile, restoreStore } from './store-restore.mjs';
import { WENT_BACK, openRights, wentBack } from './store-rights.mjs';
import { upgradeStore, versionOf } from './store-upgrade.mjs';
import { GENERATION_VAR, STORE_ID_VAR } from '../hosts/store-vars.mjs';

const schema = () => readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
// The service file is in a source checkout only.
const serve = join(dirname(fileURLToPath(import.meta.url)), '..', 'serve.mjs');

// A store that is not there is not made here.
export async function sqliteAt(path) {
  if (!existsSync(path)) refuse(`The store ${path} is not there. Nothing was changed.`);
  const { sqliteStore, sqliteDriver } = await sqlite();
  const store = sqliteStore(path);
  return { driver: sqliteDriver(store.db), close: () => store.close() };
}

async function versionAt(path) {
  const { driver, close } = await sqliteAt(path);
  try { return await versionOf(driver); } finally { close(); }
}
const portOf = record => Number(new URL(record.origin).port || 80);

// The path of the program is not known when it is the one of an older package.
export const OLDER_SERVE = '/PATH/OF/OLDER/PACKAGE/management/serve.mjs';
export function startCommand(record, program = serve) {
  if (program === serve && !existsSync(serve)) return 'To start the service, use a source checkout: this package does not hold it.';
  const port = new URL(record.origin).port || '80';
  // The service checks that the file is this store. The write routes also write it under this generation.
  const identity = ` ${STORE_ID_VAR}=${record.storeId} ${GENERATION_VAR}=${record.generation}`;
  const writes = (record.writes === true ? ' PF_MANAGEMENT_WRITES=test-change' : '') + identity;
  return [`start: PF_MANAGEMENT_SQLITE=${quoted(record.storePath)} PF_MANAGEMENT_ORIGIN=${record.origin}${writes}`,
    `PF_MANAGEMENT_PORT=${port} deno run --allow-env --allow-read --allow-write=${quoted(dirname(record.storePath))}`,
    `--allow-net=127.0.0.1:${port} ${quoted(program)}`].join(' ');
}

// A store file that is lost comes before an open move: neither "install" nor "move-store" goes on without it.
const noStore = record => `The store ${record.storePath} is not there. It is not made again.${!record.store.deleting ? ''
  : record.copies?.length && !record.move ? ' A delete did not end. "copies" lists the private copies, and "restore" puts one back.'
    : ' A delete did not end. Run "remove --delete-store" again.'}`;
const openMove = (record, recordPath) => {
  const other = notOurMove(record, recordPath);
  return record.restore ? OLD_MOVE : other ? `${other} Nothing was changed.` : UNFINISHED;
};
// The right store is there, so a delete that stopped before is over: its mark must not let a later delete go on.
async function storeIsBack(record, recordPath, driver) {
  if (!record.store.deleting || writerIn(await storeHead(driver))?.storeId !== record.storeId) return;
  delete record.store.deleting;
  saveRecord(recordPath, record);
}

export async function installLocal({ options, recordPath, out, actor }) {
  return locked(recordPath, async () => {
    await sqlite();
    let record = loadRecord(recordPath);
    if (record && record.provider !== 'local') refuse('The record belongs to another provider. Nothing was run.');
    if (record?.store.setUp && !existsSync(record.storePath)) refuse(noStore(record));
    if (record?.move) refuse(openMove(record, recordPath));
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
    }
    // A store that this package cannot use stays as it is. Only "off" can go in the record.
    const version = record.store.setUp && !record.restore ? await versionAt(record.storePath) : SCHEMA_VERSION;
    const old = record.restore ? restoreLine(record, recordPath)
      : !version ? EMPTY_STORE : version !== SCHEMA_VERSION ? OLD_SCHEMA : null;
    if (old) {
      const more = options.acceptHost !== undefined || options.writes !== 'off';
      if (more) refuse(`${old} Nothing was changed.`);
      record.writes = false;
      saveRecord(recordPath, record);
      out(switchText(record));
      out(`The switch in the record is off. ${old}`);
      return 0;
    }
    await notHalf(record);
    if (!record.store.setUp && existsSync(record.storePath) && [1, 2, 3].includes(await versionAt(record.storePath))) refuse(OLD_STORE);
    if (!existsSync(record.storePath)) {
      mkdirSync(dirname(record.storePath), { recursive: true, mode: 0o700 });
      closeSync(openSync(record.storePath, 'wx', 0o600));
    }
    if (record.store.deleting) {
      const { driver, close } = await sqliteAt(record.storePath);
      try { await storeIsBack(record, recordPath, driver); } finally { close(); }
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

// An older package made the schema and stopped before the writer row. Only that package can finish it.
async function notHalf(record) {
  if (record.store.setUp || !existsSync(record.storePath)) return;
  const { driver, close } = await sqliteAt(record.storePath);
  try {
    const version = await versionOf(driver);
    if (![2, 3].includes(version) || writerIn(await storeHead(driver))) return;
    const { rows: [{ n }] } = await driver.read({ sql: 'SELECT (SELECT count(*) FROM tenants) + (SELECT count(*) FROM audit) AS n', params: [] });
    refuse(`An older package did not finish this install. Finish "install" with that package${n ? '' :
      `, or delete the empty file ${record.storePath} and run "install" again`}. Nothing was changed.`);
  } finally { close(); }
}

// The store id in the file, read while no other program has a transaction on it.
async function storeIn(path) {
  const { DatabaseSync } = await sqlite();
  let db;
  try {
    db = new DatabaseSync(path);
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

// Before a command that changes or replaces a store file. A link is not followed.
const ownStores = paths => {
  for (const file of paths.flatMap(path => [path, ...sideFiles(path)])) ownFile(file, why => refuse(`${file} ${why}. Nothing was changed.`));
};

// The other store files that a record names: of earlier moves, and of a move that is not finished.
const otherStores = record => [...record.retired ?? [],
  ...record.move?.path && !record.move.pointed ? [{ path: record.move.path, storeId: record.move.destination.storeId, open: true }] : []];

// Each one is deleted only if it is the store of this record. A new one can have no writer yet.
async function checkOther(other) {
  const files = [other.path, ...sideFiles(other.path)].filter(file => ownFile(file));
  if (files[0] !== other.path) return files;
  const found = await storeIn(other.path);
  if (found !== other.storeId && !((other.open || other.copy) && found === null)) {
    refuse(`The file ${other.path} is not the store of this record. Nothing was deleted.`);
  }
  return files;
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
      for (const entry of record.copies ?? []) out(`kept: the store copy ${copyPath(recordPath, entry)}`);
      if (record.move) out(keptMove(record, recordPath, moveOpen(record, recordPath)));
      out('Nothing was deleted, and the record is kept. To delete the store and the record, add --delete-store.');
      return 0;
    }
    await stoppedAt(portOf(record), 'Nothing was deleted.');
    // All that is known of the main store is checked before the first delete: a copy can be the only good data.
    // A restore that did not end leaves the store with no writer row, and maybe its new file.
    const files = [path, ...sideFiles(path)], main = files.map(file => ownFile(file))[0];
    const half = [restoreFile(path), ...sideFiles(restoreFile(path))].filter(file => ownFile(file));
    if (main) {
      const found = await storeIn(path);
      if (found !== record.storeId && !(record.restore && found === null)) refuse(`The file ${path} is not the store of this record. Nothing was deleted.`);
    } else {
      const mark = record.store.deleting;
      if (mark?.storeId !== record.storeId || !Array.isArray(mark.files)) {
        refuse(`The store ${path} is not there, so it cannot be shown to be the one of this record. Nothing was deleted.`);
      }
      const other = files.find((file, i) => fileId(file) !== null && fileId(file) !== mark.files[i]);
      if (other) refuse(`The file ${other} is not the one that was beside the store of this record. Nothing was deleted.`);
    }
    const others = [];
    for (const other of otherStores(record)) others.push({ path: other.path, there: (await checkOther(other)).includes(other.path) });
    for (const entry of record.copies ?? []) await checkCopy(recordPath, entry);
    // All is checked. From here each stop says what this run deleted. An open move and its snapshot stay until the
    // record goes: with them, the store is opened again.
    const done = [];
    const stopped = (file, why) => {
      // With the store file still here, the next run checks it again.
      if (record.store.deleting && !gone(path)) {
        delete record.store.deleting;
        saveRecord(recordPath, record);
      }
      refuse(`Not all was deleted. ${file} ${why}. Deleted: ${done.join(', ') || 'nothing'}. ` +
        'The record is kept. Run this command again.');
    };
    const deleteFile = file => {
      // A side file can change after the check above, so what was deleted is said.
      if (file !== recordPath && !ownFile(file, why => stopped(file, why))) return;
      try { unlink(file); }
      catch (error) { stopped(file, `was not deleted (${error.code ?? 'error'})`); }
      if (!gone(file)) stopped(file, 'is still there');
      done.push(file);
    };
    for (const entry of [...record.copies ?? []]) await deleteCopy(record, recordPath, entry, out, { unlink, done });
    for (const file of half) deleteFile(file);
    for (const other of others) {
      for (const file of [other.path, ...sideFiles(other.path)]) deleteFile(file);
      out(other.there ? `removed: the store database ${other.path}` : `The store database ${other.path} was not there, so this run did not delete it.`);
    }
    // The main file goes before its side files. If its delete fails, the store keeps them and its data. While
    // the record is here, "install" makes no new database beside what is left.
    if (main) {
      // The open of the store can end a side file. The mark holds which files were shown to be the
      // store with this id, so that a later run can end a delete that stopped here.
      record.store.deleting = { storeId: record.storeId, files: files.map(fileId) };
      saveRecord(recordPath, record);
    }
    for (const file of files) deleteFile(file);
    dropSnapshot(recordPath);
    deleteFile(recordPath);
    const left = files.find(file => !gone(file));
    if (left) refuse(`Not all was deleted. ${left} is there again. The record is gone.`);
    out(main ? `removed: the store database ${path}` : `The store database ${path} was not there, so this run did not delete it.`);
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
    if (!record.store.setUp) refuse('The install is not complete. Run "install". Nothing was changed.');
    if (!existsSync(record.storePath)) refuse(`${noStore(record)} Nothing was changed.`);
  };
  return {
    lossWindow: 0,
    way: record => notOurMove(record, recordPath),
    load() {
      const record = loadRecord(recordPath) ?? refuse('There is no record. Run "install".');
      if (record.provider !== 'local') refuse('The record belongs to another provider. Nothing was run.');
      noOpenRestore(record, recordPath);
      return record;
    },
    async check(record) {
      there(record);
      const { driver, close } = await sqliteAt(record.storePath);
      try {
        if (await versionOf(driver) !== SCHEMA_VERSION) refuse(OLD_STORE);
        const writer = await managementStore(driver, record).writers.get();
        if (writer?.store_id !== record.storeId || writer.generation !== record.generation || writer.phase !== 'active') {
          refuse('This install is not the active writer of the store. Nothing was changed.');
        }
      } finally { close(); }
    },
    // Both stores of an open move must have the schema of this package (#4696). A new file can be empty.
    async again(record) {
      there(record);
      const { old, new: next } = paths(record);
      const made = next && existsSync(next) ? await versionAt(next) : 0;
      // A lost old file is named by the step that needs it. It is not made here.
      if (existsSync(old) && await versionAt(old) !== SCHEMA_VERSION || ![0, SCHEMA_VERSION].includes(made)) refuse(OLD_MOVE);
    },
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

// The move of a local store to the schema of this package. The operator stops the service first.
export async function upgradeLocal({ options = {}, recordPath, out }) {
  return locked(recordPath, async () => {
    const record = loadRecord(recordPath);
    if (record?.provider !== 'local' || !existsSync(record.storePath)) refuse('There is no local install. Run "install".');
    noOpenRestore(record, recordPath);
    if (record.move) refuse(openMove(record, recordPath));
    ownStores([record.storePath]);
    await notHalf(record);
    const { driver, close } = await sqliteAt(record.storePath);
    try {
      if (await wentBack({ record, path: recordPath, save: () => saveRecord(recordPath, record), driver, out })) refuse(WENT_BACK);
      await storeIsBack(record, recordPath, driver);
      const { from, to } = await upgradeStore(driver, { owner: { record, path: recordPath, save: () => saveRecord(recordPath, record) }, options,
        folder: copiesFolder(recordPath), out, stopped: () => stoppedAt(portOf(record)),
        copy: version => recordedCopy(driver, { record, recordPath, from: version, out }) });
      out(from === to ? `the store already has schema version ${to}` : `the store moved from schema version ${from} to ${to}`);
      await openRights({ record, path: recordPath, save: () => saveRecord(recordPath, record), out, open: () => ({ driver }) });
    } finally { close(); }
    return 0;
  });
}

// Back to a private copy, for the older package. The operator stops the service first.
export async function restoreLocal({ options, recordPath, out }) {
  return locked(recordPath, async () => {
    const record = loadRecord(recordPath);
    if (record?.provider !== 'local') refuse('There is no local install. Nothing was changed.');
    if (record.move) refuse(openMove(record, recordPath));
    const path = record.storePath;
    const code = await restoreStore({ record, path: recordPath, save: () => saveRecord(recordPath, record), options, out, host: {
      async stopped() {
        await stoppedAt(portOf(record));
        ownStores([path, restoreFile(path)]);
      },
      live: async () => existsSync(path) ? sqliteAt(path) : null,
      ...localRestore(path),
    } });
    out('The older package does not know the private copies: its "remove --delete-store" deletes the record and leaves the copies. Before you run that, delete each copy with "copies --delete" of this package.');
    out('After that work, start the service of the older package with this command. Put the path of that package in it. The old start command is refused.');
    out(startCommand(record, OLDER_SERVE));
    return code;
  });
}
