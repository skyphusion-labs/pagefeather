// The private copy of a store before its schema version changes (#4692), for each host. It is one SQLite
// file with mode 600 in the folder "copies" beside the install record. It holds token digests, passkeys and
// requests, so nothing of its content is printed. The record holds its path, SHA-256 and audit head.
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { schemaDigest, storeHead, storeObjects, storedVersion } from '../schema.mjs';
import { managementStore } from '../store.mjs';
import { privateRoot } from '../tenant-profile.mjs';
import { quoted } from './audit-lines.mjs';
import { commandLine, refuse, saveRecord } from './record.mjs';

const PAGE = 100;
const READS = 3;
const id = name => '"' + name.replaceAll('"', '""') + '"';
const mine = stat => typeof process.getuid !== 'function' || stat.uid === process.getuid();

// sqlite.mjs calls columns(), and Node 22.13 to 22.15 have node:sqlite without it.
export async function sqlite() {
  try {
    const node = await import('node:sqlite');
    if (typeof node.StatementSync.prototype.columns === 'function') return { ...node, ...await import('../sqlite.mjs') };
  } catch { /* refused below */ }
  return refuse('This command needs Node 22.16 or later. Nothing was changed.');
}

// The files that SQLite can keep beside a database file.
export const sideFiles = path => ['-wal', '-shm', '-journal'].map(end => path + end);

export const copiesFolder = recordPath => join(dirname(resolve(recordPath)), 'copies');

const folderRule = folder => `The folder ${folder} must be a folder of this user with mode 700, and no part of its path can be a link. Nothing was changed.`;

// Make the folder if it is not there. It must be a real folder of this user, closed to others.
async function openFolder(folder) {
  try { mkdirSync(folder, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  if (!await privateRoot(folder)) {
    refuse(folderRule(folder));
  }
}

export async function columnsOf(driver, table) {
  return (await driver.read({ sql: `PRAGMA table_info(${id(table)})`, params: [] })).rows.map(row => row.name);
}

// Each row of a table, in the order of the source, one page at a time.
export async function* pages(driver, table, columns) {
  for (let last = null; ;) {
    const { rows } = await driver.read({ sql: `SELECT rowid AS "copy rowid", ${columns.map(id).join(', ')} FROM ${id(table)}
      WHERE ? IS NULL OR rowid > ? ORDER BY rowid LIMIT ${PAGE}`, params: [last, last] });
    const values = rows.map(row => columns.map(name => row[name]));
    if (!values.flat().every(value => value === null || typeof value === 'string' || Number.isSafeInteger(value))) {
      refuse('The store has a value that a copy cannot hold. Nothing was changed.');
    }
    if (values.length) yield values;
    if (rows.length < PAGE) return;
    last = rows.at(-1)['copy rowid'];
  }
}

const tablesOf = objects => objects.filter(object => object.type === 'table').map(object => object.name);

// One digest for the columns and the rows of each table. Two stores with equal digests have the same rows
// in the same order.
export async function tableDigests(driver) {
  const digests = {};
  for (const table of tablesOf(await storeObjects(driver)).sort()) {
    const columns = await columnsOf(driver, table), hash = createHash('sha256').update(JSON.stringify(columns));
    for await (const rows of pages(driver, table, columns)) for (const row of rows) hash.update('\n' + JSON.stringify(row));
    digests[table] = hash.digest('hex');
  }
  return digests;
}

const same = (one, other) => JSON.stringify(one) === JSON.stringify(other);

// The parts of a head: the sequence and the digest of the newest audit row, and the writer rows. SQLite in Node
// gives the rows as a string in the list and D1 gives them as a list, so the text of two databases can differ.
export function headParts(head) {
  const [seq, digest, writers] = JSON.parse(head);
  return { seq, digest, writers: typeof writers === 'string' ? JSON.parse(writers) : writers };
}
export const sameHead = (one, other) => JSON.stringify(headParts(one)) === JSON.stringify(headParts(other));

// The writer row in a head: { storeId, generation, phase } or null.
export function writerIn(head) {
  const { writers } = headParts(head);
  return writers.length === 1 ? { storeId: writers[0][0], generation: writers[0][1], phase: writers[0][2] } : null;
}

// Read the head, all objects and all rows, and the head again. An equal head means that no write came between.
async function readSource(driver, from) {
  for (let i = 0; i < READS; i++) {
    const head = from === 1 ? null : await storeHead(driver);
    const objects = await storeObjects(driver), rows = [];
    for (const table of tablesOf(objects)) {
      const columns = await columnsOf(driver, table);
      for await (const page of pages(driver, table, columns)) rows.push({ table, columns, page });
    }
    if (from === 1 || await storeHead(driver) === head) return { head, objects, rows };
  }
  refuse(`The store changed in each of ${READS} reads, so there is no exact copy. Run "install --writes off", then "upgrade", ` +
    'and then turn writes on again. Nothing was changed.');
}

export const insertInto = (table, columns) =>
  `INSERT INTO ${id(table)} (${columns.map(id).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`;

// Tables, then rows, then indexes and triggers: with a trigger first, a grant of an old word cannot be loaded.
function fill(db, { objects, rows }) {
  db.exec('PRAGMA journal_mode = MEMORY; PRAGMA synchronous = FULL; PRAGMA foreign_keys = OFF; BEGIN');
  for (const { type, sql } of objects) if (type === 'table') db.exec(sql);
  for (const { table, columns, page } of rows) {
    const insert = db.prepare(insertInto(table, columns));
    for (const row of page) insert.run(...row);
  }
  for (const { type, sql } of objects) if (type !== 'table') db.exec(sql);
  db.exec('COMMIT');
}

// Open the file one time, and read it only if it is a private file of this user.
export function readPrivate(path) {
  const bad = why => refuse(`The copy ${path} ${why}. Nothing was changed.`);
  let fd;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0)); }
  catch (error) { bad(error.code === 'ENOENT' ? 'is not there' : 'was not read'); }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || !mine(stat) || (stat.mode & 0o777) !== 0o600) bad('must be a regular file of this user with mode 600');
    return readFileSync(fd);
  } finally { closeSync(fd); }
}
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function newPrivate(path, bytes = '') {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
}

function flush(path) {
  for (const name of [path, dirname(path)]) {
    const fd = openSync(name, constants.O_RDONLY);
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }
}

// Make one checked copy. started(entry) runs before the file is made, and dropped() if a file with that
// name is there. The result is the entry of the copy and unchanged(), which compares the store with it again.
export async function makeCopy(driver, { folder, storeId, from, now = Date.now(), started = () => {}, dropped = () => {} }) {
  const { DatabaseSync, sqliteDriver } = await sqlite();
  await openFolder(folder);
  const source = await readSource(driver, from);
  const stamp = new Date(now).toISOString().replace(/[-:]|\.\d+/g, '');
  const path = join(folder, `${/^[\w-]{1,64}$/.test(storeId) ? storeId : 'store'}-v${from}-${stamp}.db`);
  const entry = { path, storeId, from };
  started(entry);
  try { newPrivate(path); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    dropped(entry);
    refuse(`${path} exists. It is not used and not replaced. Nothing was changed. Run the command again.`);
  }
  const damaged = what => refuse(`The copy ${path} is not equal to the store (${what}). It is not used. Nothing was changed.`);
  let digests;
  const db = new DatabaseSync(path);
  try {
    fill(db, source);
    const copy = sqliteDriver(db);
    if (await storedVersion(copy) !== from) damaged('version');
    if (await schemaDigest(copy) !== await schemaDigest(driver)) damaged('schema');
    digests = await tableDigests(copy);
    if (!same(digests, await tableDigests(driver))) damaged('rows');
    // No test reaches this one: only a fault of the disk or of SQLite makes a file with these rows and a bad page.
    if (db.prepare('PRAGMA integrity_check').all().map(row => row.integrity_check).join() !== 'ok') damaged('integrity');
    if (db.prepare('PRAGMA foreign_key_check').all().length) damaged('foreign keys');
    if (from !== 1) {
      // The same compare as in "restore", so a copy that it would refuse stops the move.
      if (!sameHead(await storeHead(copy), source.head)) damaged('head');
      const trail = await managementStore(copy, { storeId, generation: writerIn(source.head)?.generation ?? 1 }).audit.verify();
      if (!trail.ok) refuse(`The audit trail in the copy ${path} is not whole. The store is not moved. Nothing was changed.`);
    }
  } finally { db.close(); }
  flush(path);
  Object.assign(entry, { sha256: sha256(readPrivate(path)), head: source.head });
  return { entry, unchanged: async () => await schemaDigest(driver) === await schemaDigestOf(entry) && same(digests, await tableDigests(driver)) };
}

const schemaDigestOf = async entry => {
  const copy = await openCopy(entry);
  try { return await schemaDigest(copy.driver); } finally { copy.close(); }
};

export function sayCopy(entry, out) {
  out(`private copy: ${entry.path}`);
  out(`sha256: ${entry.sha256}`);
  out('The copy is private: it holds token digests, passkeys and requests. Do not share it.');
  if (entry.from === 1) out('A version 1 store has no audit trail, so that check of the copy was left out.');
}

// A copy that the install record names. The entry is in the record before the file is there.
export async function recordedCopy(driver, { record, recordPath, from, out, now }) {
  const save = () => saveRecord(recordPath, record);
  const { entry, unchanged } = await makeCopy(driver, { folder: copiesFolder(recordPath), storeId: record.storeId, from, now,
    started: entry => {
      if ((record.copies ?? []).some(item => item.path === entry.path)) refuse(`${entry.path} exists. Nothing was changed. Run the command again.`);
      record.copies = [...record.copies ?? [], entry];
      save();
    },
    dropped: entry => {
      record.copies = record.copies.filter(item => item !== entry);
      save();
    } });
  save();
  sayCopy(entry, out);
  return { entry, unchanged };
}

// Open the copy of an entry. The bytes are read one time, and a new private file holds exactly the bytes that
// passed the check. A change of the copy after that has no effect.
export async function openCopy(entry) {
  const { DatabaseSync, sqliteDriver } = await sqlite(), folder = dirname(entry.path);
  if (gone(folder)) refuse(`The folder ${folder} is not there, so its copies cannot be read. Put the folder back at this path. Nothing was changed.`);
  if (!await privateRoot(folder) || (lstatSync(folder).mode & 0o777) !== 0o700) {
    refuse(`${folderRule(folder)} If it is yours, run: chmod 700 ${quoted(folder)}`);
  }
  if (!entry.sha256) refuse(`The copy ${entry.path} did not end. It can be deleted and not restored. Nothing was changed.`);
  const bytes = readPrivate(entry.path);
  if (sha256(bytes) !== entry.sha256) refuse(`The copy ${entry.path} is not the file that the record names (SHA-256). Nothing was changed.`);
  const path = entry.path + '.load';
  unlinkIfThere(path);
  newPrivate(path, bytes);
  const db = new DatabaseSync(path);
  const close = () => { db.close(); unlinkIfThere(path); };
  try {
    const driver = sqliteDriver(db);
    const store = entry.from === 1 ? entry.storeId : writerIn(await storeHead(driver))?.storeId;
    if (await storedVersion(driver) !== entry.from || store !== entry.storeId) {
      refuse(`The copy ${entry.path} has another store id or version than the record names. Nothing was changed.`);
    }
    return { driver, path, close };
  } catch (error) {
    close();
    throw error;
  }
}

const gone = path => { try { lstatSync(path); return false; } catch (error) { return error.code === 'ENOENT'; } };
function unlinkIfThere(path) { try { unlinkSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; } }

export const copyName = entry => basename(entry.path);

// Delete one copy by the path of the record. It is not opened: a copy that did not end is no store.
// The checks before a delete of a copy. It gives the files that are there. A record can be named through
// a link to its folder, but the folder "copies" must not be a link.
export async function checkCopy(recordPath, { path }) {
  const real = folder => { try { return join(realpathSync(dirname(folder)), basename(folder)); } catch { return folder; } };
  const folder = real(copiesFolder(recordPath));
  const stop = why => refuse(`The copy ${path} ${why}. It was not deleted. The record is kept.`);
  if (real(dirname(path)) !== folder) stop(`is not in the folder ${folder}`);
  const files = [];
  for (const file of [path, path + '.load']) {
    if (gone(file)) continue;
    if (!await privateRoot(folder)) stop('is in a folder that is not a private folder of this user');
    let stat;
    try { stat = lstatSync(file); } catch { stop('was not read'); }
    if (!stat.isFile() || !mine(stat)) stop('is not a regular file of this user');
    files.push(file);
  }
  return files;
}
export async function deleteCopy(record, recordPath, entry, out, unlink = unlinkSync) {
  const { path } = entry;
  for (const file of await checkCopy(recordPath, entry)) {
    const stop = why => refuse(`The copy ${path} ${why}. It was not deleted. The record is kept.`);
    try { unlink(file); } catch (error) { stop(`was not deleted (${error.code ?? 'error'})`); }
    if (!gone(file)) stop('is still there');
  }
  record.copies = record.copies.filter(item => item !== entry);
  saveRecord(recordPath, record);
  out(`removed: the store copy ${path}`);
}

// The copy to go back to: the last one of the generation of the record, or the newest one that ended.
export function usableCopy(record) {
  const good = (record.copies ?? []).filter(({ sha256, storeId }) => sha256 && storeId === record.storeId);
  const last = good.findLast(({ head }) => head && writerIn(head).generation === record.generation);
  return { copy: last ?? good.at(-1), older: !last };
}

// A store of version 2 or later that no install can own. A row is not added here: that would take a store whose owner is not known.
export function noWriterRow(record, path) {
  const { copy } = usableCopy(record), local = record.provider === 'local';
  return `The store has no writer row. An older package leaves it so when it moves a version 1 store. This package does not add the row. ${copy
    ? `To go back to a private copy, run: ${commandLine(record, path, `restore --copy ${copyName(copy)} --from file`)}`
    : 'The record names no copy to go back to. If you have the version 1 store of before that move, put it back and run "upgrade". ' +
      (local ? `If not, start again with no management data. "remove --delete-store" refuses this store, because nothing shows that it is the one of the record. This command deletes nothing and names each file of the record: ${commandLine(record, path, 'remove')} ` +
        `Stop the service and delete by hand each file that you do not want to keep, and all of these: ${[record.storePath, ...sideFiles(record.storePath), path].map(quoted).join(' ')} Then run "install".`
        : `If not, this command deletes all management data: ${commandLine(record, path, 'remove --delete-store')} After it, run "install".`)}`;
}

export function listCopies(record, out) {
  if (!record.copies?.length) out('The record names no store copy.');
  for (const entry of record.copies ?? []) {
    out(`${copyName(entry)} version ${entry.from} ${entry.sha256 ? `sha256 ${entry.sha256}` : 'did not end: delete it, it cannot be restored'}` +
      (entry.bookmark ? ` with a D1 bookmark of ${entry.bookmark.at}` : ''));
  }
}
