// "manage restore" (#4692): go back to a private copy that "upgrade" made, for the older package. A restored
// store has the next writer generation and the service has writes off, so an earlier deploy or start command
// cannot write to it. A restore that stopped leaves a store that the service refuses, and can continue.
import { closeSync, constants, existsSync, fsyncSync, openSync, renameSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { actions } from '../actions.mjs';
import { SCHEMA_VERSION, headGuard, schemaDigest, storeHead, storeObjects, storedVersion } from '../schema.mjs';
import { checks, nextLink } from '../store.mjs';
import { copyPath, noCopyLeft, refuse, restoreLine } from './record.mjs';
import { columnsOf, copyName, headParts, insertInto, newPrivate, openCopy, pages, readPrivate, sameHead, sha256, sideFiles, sqlite, tableDigests, writerIn } from './store-copy.mjs';
import { NOT_READ, lostRights, mergeRights, rightsOf, sayOpenRights, sayRights, settleRights, shown } from './store-rights.mjs';
import { BOOKMARK_DAYS } from './store-upgrade.mjs';

const NOTHING = 'Nothing was changed.';
const ROWS = 500;
// The limits of one batch: statements, and characters of their values.
const BATCH = 50, BATCH_SIZE = 500_000;
const notDone = (message, cause) => { throw Object.assign(new Error(message, { cause }), { exitCode: 3 }); };

// The events of work that can run again when the store has no row of it any more. Each one is named.
const AGAIN = /^(operation|approval|challenge)\.|^passkey\.(link|register|accept|refuse)$|^site\.add$/;

// What the live store has after the copy. null: there is no store, or it was not read. known is false when the
// copy is of version 1, or the store does not have the audit row of the copy and a whole chain after it (R2).
// A store of another generation than the record went back, so what it does not have any more is not known.
async function lostWrites(live, copy, entry, record) {
  let opened;
  try { opened = await live(); }
  catch (error) {
    if (error.exitCode) throw error;
    return null;
  }
  if (!opened) return null;
  const { driver } = opened;
  try {
    let head;
    try { head = await storeHead(driver); } catch { return null; }
    const writer = writerIn(head);
    if (writer && writer.storeId !== record.storeId) refuse(`The store belongs to another install. ${NOTHING}`);
    const back = writer !== null && writer.generation !== record.generation;
    try { return { head, ...await eventsAfter(driver, entry), ...back ? { known: false } : {}, store: await rightsOf(driver) }; } catch { return { head }; }
  } finally { opened.close?.(); }
}

// The audit rows after the copy: how many, those of work that can run again, and a count of each other word.
async function eventsAfter(driver, entry) {
  if (!entry.head) return {};
  const { seq, digest } = headParts(entry.head), again = [], others = {};
  const { rows: [row] } = await driver.read({ sql: 'SELECT digest FROM audit WHERE seq = ?', params: [seq] });
  if (!digest || row?.digest !== digest) return {};
  let chain = { count: 0, last: digest, full: null };
  for (let last = seq; ;) {
    const { rows } = await driver.read({ sql: `SELECT a.*, o.required_action AS action
      FROM audit a LEFT JOIN operations o ON a.event = 'operation.submit' AND o.id = a.subject
      WHERE a.seq > ? ORDER BY a.seq LIMIT ${ROWS}`, params: [last] });
    for (const { action, ...one } of rows) {
      chain = await nextLink(chain, one);
      if (chain.reason) return {};
      const { tenant, site, event, subject } = one;
      const adds = event === 'operation.submit' && action === actions.siteAdd;
      if (adds || AGAIN.test(event) && checks.word(event)) again.push({ event: adds ? 'site.add' : event, tenant, site, subject });
      else {
        const word = checks.word(event) ? event : '(a word of another form)';
        others[word] = (others[word] ?? 0) + 1;
      }
    }
    if (rows.length < ROWS) return { known: true, count: chain.count, again, others };
    last = rows.at(-1).seq;
  }
}

function sayLost({ count, rights, again, others }, out) {
  if (count === 'unknown') {
    out('It is not known which writes are lost: the store was not read, it does not have the audit rows of the copy and a whole chain after them, it went back to an earlier state (its writer generation is not the one of the record), or the copy is of version 1.');
    if (rights.length) out('Rights of the copy. Each one may have been taken away after it, and will be there again:');
    sayRights(rights, out);
    sayAgain(again, out);
    if (Object.keys(others).length) out('Other lost writes, from an earlier count:');
    return sayOthers(others, out);
  }
  out(`Writes after the copy that will be lost: ${count}`);
  const sure = rights.filter(({ maybe }) => !maybe), other = rights.filter(({ maybe }) => maybe);
  if (sure.length) out('Rights that the store does not have now, and that will be there again:');
  sayRights(sure, out);
  if (other.length) out('Rights that an earlier restore gave back, that were then taken away, and that the store has again. The store can have gone back to an earlier state:');
  sayRights(other, out);
  sayAgain(again, out);
  sayOthers(others, out);
}
const sayOthers = (others, out) => { for (const [word, n] of Object.entries(others)) out(`  ${word}: ${n}`); };
// The work of the counts of this restore and of the earlier ones, each item one time.
const mergeWork = (...lists) => [...new Map(lists.flatMap(list => list ?? []).map(item =>
  [JSON.stringify([item.event, item.tenant, item.site, item.subject]), item])).values()];
export function sayAgain(list, out) {
  if (list.length) out('Work whose rows are lost, in this restore or an earlier one. It can run again, and a site that was added is still at your provider. Check each one by hand:');
  for (const { event, tenant, site, subject } of list) out(`  ${event} ${shown(tenant)}/${shown(site)} ${shown(subject)}`);
}

function sayWork({ count, again }, { record, path, from, out }) {
  out('Do this work NOW, before the service starts or is deployed. A token that was revoked after the copy can read from the moment that the service answers, also with writes off.');
  out('Queued work, approvals and policies are as they were in the copy. Look at each of them before you turn writes on. Passkeys that waited then wait again: "passkey pending" shows them, and "passkey refuse" ends one.');
  out(`Run each command with the older package, for store version ${from}. It works with writes off.`);
  if (count === 'unknown') out('The lost writes are not known. Look at each token, grant, passkey, policy and enrollment with "list", and remove what must not come back.');
  else if (!record.openRights?.length) out('The compare of the tokens, grants, passkeys, enrollments and policies found no right that comes back.');
  sayOpenRights({ record, path, older: true, out });
  sayAgain(again, out);
}

const id = name => '"' + name.replaceAll('"', '""') + '"';
const statement = (sql, params = []) => ({ sql, params });
const named = (objects, type) => objects.filter(object => object.type === type);

// Tables in an order in which each one comes after the tables that it refers to.
export function parentsFirst(objects) {
  const left = named(objects, 'table'), done = [];
  while (left.length) {
    const next = left.findIndex(({ name, sql }) => [...sql.matchAll(/REFERENCES "?(\w+)/g)]
      .every(([, parent]) => parent === name || !left.some(other => other.name === parent)));
    if (next < 0) throw new Error('Unsupported management schema');
    done.push(...left.splice(next, 1));
  }
  return done;
}

const LAST = ['schema_version', 'writer_authority'];

// First of all: without the version marker and the writer row the service refuses the store. With a known
// head, a write that came after the count stops the restore. A request can also land after the restore ended.
// With a known head it then changes nothing, because the head is another one. generation: without a known
// head it changes nothing in a store that has the generation of this restore or a later one. A version 1 store
// has no generation to compare: there it changes nothing after the next "upgrade" made a writer row.
async function closeStore(driver, head, generation) {
  // first: no later step ran, so a store that still has its writer row is not changed.
  try {
    const { rows } = await driver.read(statement(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('${[...LAST, 'write_guard'].join("', '")}')`));
    const names = rows.map(({ name }) => name), last = LAST.filter(name => names.includes(name));
    let left = 0;
    for (const name of last) left += (await driver.read(statement(`SELECT count(*) AS n FROM ${id(name)}`))).rows[0].n;
    // A closed store gets no request that can land later.
    if (left === 0) return;
    const late = generation && names.length === LAST.length + 1
      ? [statement('INSERT INTO write_guard (ok) SELECT 0 WHERE EXISTS (SELECT 1 FROM writer_authority WHERE generation >= ?)', [generation])] : [];
    // A second row with the same key cancels the batch.
    const noWriter = last.includes('writer_authority') ? []
      : [statement("INSERT INTO schema_version SELECT * FROM schema_version WHERE EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'writer_authority')")];
    await driver.atomic([...noWriter, ...head ? [headGuard(head)] : late, ...last.map(name => statement(`DELETE FROM ${id(name)}`))]);
  }
  catch (error) { throw Object.assign(new Error('the store was not closed', { cause: error }), { first: true, kind: error.kind }); }
}

// Load the copy into a database of a provider, in batches. The marker and the writer row go last, in one batch.
async function loadRows(driver, copy, generation) {
  const live = await storeObjects(driver), objects = await storeObjects(copy);
  // A request of an earlier run can land after the restore ended. The store then has its last rows, and a second
  // row with the same key cancels the batch. The rows of a table with no key would come back without this.
  const once = list => named(list, 'table').filter(({ name }) => LAST.includes(name)).map(({ name }) => statement(`INSERT INTO ${id(name)} SELECT * FROM ${id(name)}`));
  await driver.atomic([...once(live), ...named(live, 'view').map(({ name }) => statement(`DROP VIEW ${id(name)}`)),
    ...parentsFirst(live).reverse().map(({ name }) => statement(`DROP TABLE ${id(name)}`)),
    ...parentsFirst(objects).map(({ sql }) => statement(sql))]);
  let batch = [], size = 0;
  const send = async () => { if (batch.length) await driver.atomic([...once(objects), ...batch]); batch = []; size = 0; };
  const end = [];
  for (const { name } of parentsFirst(objects)) {
    const columns = await columnsOf(copy, name), sql = insertInto(name, columns);
    for await (const page of pages(copy, name, columns)) {
      for (const row of page) {
        if (LAST.includes(name)) {
          end.push(statement(sql, row.map((value, i) => name === 'writer_authority' && columns[i] === 'generation' ? generation : value)));
          continue;
        }
        const length = row.reduce((sum, value) => sum + String(value).length, sql.length);
        if (batch.length === BATCH || size + length > BATCH_SIZE) await send();
        batch.push(statement(sql, row));
        size += length;
      }
    }
  }
  await send();
  await driver.atomic([...objects.filter(({ type }) => type !== 'table').map(({ sql }) => statement(sql)), ...end]);
}

const nextWriter = (storeId, generation) =>
  statement('UPDATE writer_authority SET generation = ? WHERE singleton = 1 AND store_id = ? AND generation < ?', [generation, storeId, generation]);

// For a store of version 2 or 3, which has no claim of this package: only from the generation that the caller read.
export const raiseOlder = (driver, storeId, from) => driver.atomic([statement(
  "UPDATE writer_authority SET generation = ? WHERE singleton = 1 AND store_id = ? AND generation = ? AND phase = 'active'", [from + 1, storeId, from])]);

// Everything but the generation of the writer row must be as in the copy.
async function sameAsCopy(driver, copy, { from }, generation) {
  if (await storedVersion(driver) !== from || await schemaDigest(driver) !== await schemaDigest(copy)) return false;
  const [one, other] = [await tableDigests(driver), await tableDigests(copy)];
  delete one.writer_authority; delete other.writer_authority;
  if (JSON.stringify(one) !== JSON.stringify(other)) return false;
  if (from === 1) return true;
  const wanted = headParts(await storeHead(copy));
  wanted.writers[0][1] = generation;
  return JSON.stringify(headParts(await storeHead(driver))) === JSON.stringify(wanted);
}

// Where an earlier run of this restore left the store.
// closed: the marker and the writer row are gone. done: the copy is there with the generation of the restore.
// loaded: the store has a generation of this restore, and it is not as the copy.
// landed: a Time Travel call worked and its reply was lost. open: the store is as before the restore. A read
// that fails gives an error, never a state.
async function stateOf(live, copy, entry, record) {
  const opened = await live(), { restore } = record;
  if (!opened) throw new Error('there is no store');
  const { driver } = opened;
  try {
    const { rows } = await driver.read(statement(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('${LAST.join("', '")}')`));
    let left = 0;
    for (const { name } of rows) left += (await driver.read(statement(`SELECT count(*) AS n FROM ${id(name)}`))).rows[0].n;
    if (left === 0) return 'closed';
    const version = await storedVersion(driver), travelled = restore.from === 'bookmark' || restore.switched;
    if (version === 1) return entry.from === 1 && await sameAsCopy(driver, copy.driver, entry, 1) ? travelled ? 'landed' : 'done' : 'other';
    const now = await storeHead(driver), writer = writerIn(now);
    if (writer?.storeId !== entry.storeId) return 'other';
    if (version === entry.from) {
      if (writer.generation === restore.generation && await sameAsCopy(driver, copy.driver, entry, restore.generation)) return 'done';
      if (writer.generation > record.generation && writer.generation <= restore.generation) return 'loaded';
      const [one, two] = [headParts(now), headParts(entry.head)];
      if (travelled && one.seq === two.seq && one.digest === two.digest) return 'landed';
    }
    return version === SCHEMA_VERSION && writer.generation === record.generation ? 'open' : 'other';
  } finally { opened.close?.(); }
}
const leftAs = async (...where) => { try { return await stateOf(...where); } catch { return 'unread'; } };
const STATE = {
  closed: 'A new read shows that the store is closed: the service refuses it until the restore ends.',
  unread: 'The store was not read, so it is not known if the service refuses it.',
};

// The part of a hosted database. open(): a driver that can write. travel(bookmark): the Time Travel call of D1.
export const hostedRestore = ({ open, travel, settled }) => ({
  async load({ entry, copy, restore, head, landed, done }) {
    if (!landed && !done) await closeStore(await open(), head, restore.generation);
    if (done) { /* only the wait and the read */ }
    else if (landed || restore.from === 'bookmark') {
      if (!landed) await travel(entry.bookmark.id);
      const next = await open();
      if (entry.from !== 1) {
        const [{ changes }] = await next.atomic([nextWriter(entry.storeId, restore.generation)]);
        if (changes !== 1) throw new Error('the database did not go back to the bookmark');
      }
    } else await loadRows(await open(), copy.driver, restore.generation);
    // A Time Travel call of an earlier run can still land after the load. The wait and the read look for it.
    await settled(Boolean(restore.switched));
    return sameAsCopy(await open(), copy.driver, entry, restore.generation);
  },
});

const unlinkIfThere = path => { try { unlinkSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; } };
export const restoreFile = storePath => storePath + '.restore';

// A new file takes the place of the store file. false: the new file is not as the copy.
async function replaceFile(storePath, { entry, copy, restore, head }) {
  const { DatabaseSync, sqliteDriver } = await sqlite();
  const bytes = readPrivate(copy.path);
  if (sha256(bytes) !== entry.sha256) throw new Error('the private file changed');
  if (existsSync(storePath)) {
    const db = new DatabaseSync(storePath);
    try {
      db.exec('PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE');
      await closeStore(sqliteDriver(db), head);
    } catch (error) {
      if (head || /database is (locked|busy)/.test(`${error.message} ${error.cause?.message} ${error.cause?.cause?.message}`)) throw error;
      // A file that is no store. It is replaced.
    } finally { db.close(); }
  }
  const path = restoreFile(storePath);
  for (const file of [path, ...sideFiles(path)]) unlinkIfThere(file);
  newPrivate(path, bytes);
  const db = new DatabaseSync(path);
  try {
    const driver = sqliteDriver(db);
    if (entry.from !== 1) await driver.atomic([nextWriter(entry.storeId, restore.generation)]);
    if (!await sameAsCopy(driver, copy.driver, entry, restore.generation)) return false;
  } finally { db.close(); }
  // SQLite would play an old side file into the new store.
  for (const file of sideFiles(storePath)) unlinkIfThere(file);
  for (const file of [path, dirname(path)]) {
    const fd = openSync(file, constants.O_RDONLY);
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }
  renameSync(path, storePath);
  return true;
}

// The part of the local target.
export const localRestore = storePath => ({
  async load({ entry, copy, restore, head, done }) {
    const { DatabaseSync, sqliteDriver } = await sqlite();
    if (!done && !await replaceFile(storePath, { entry, copy, restore, head })) return false;
    const fd = openSync(dirname(storePath), constants.O_RDONLY);
    try { fsyncSync(fd); } finally { closeSync(fd); }
    const store = new DatabaseSync(storePath);
    try { return await sameAsCopy(sqliteDriver(store), copy.driver, entry, restore.generation); } finally { store.close(); }
  },
});

// The same site, with another admin origin.
const isOther = (item, row) => item.kind === row.kind && item.tenant === row.tenant && item.site === row.site && item.origin !== row.origin;

async function headNow(live) {
  let opened;
  try { opened = await live(); return await storeHead(opened.driver); }
  catch { return null; }
  finally { opened?.close?.(); }
}

// All that the entry says about the file. openCopy compared its digest.
async function checkedCopy({ driver }, { from, storeId, head }) {
  let good = false;
  try {
    good = await storedVersion(driver) === from &&
      (from === 1 ? head === null : sameHead(await storeHead(driver), head) && writerIn(head)?.storeId === storeId);
  } catch { /* not proven */ }
  if (!good) refuse(`The copy is not the one that its entry in the record describes. ${NOTHING}`);
}

// host: stopped() refuses if the service can write. live() gives a driver that reads the store. load() does
// the work and says if the store is as the copy. bookmarks: the host has Time Travel. path: of the record.
export async function restoreStore({ record, path, save, options, out, host }) {
  const { copy: name, from, confirmLostWrites } = options, open = record.restore;
  if (!name || !['file', 'bookmark'].includes(from)) refuse(`Give --copy with a name from "copies", and --from file or --from bookmark. ${NOTHING}`);
  // The bookmark and the file of one copy are the same state. A restore can go from the bookmark to the file,
  // and never back.
  const toFile = open?.copy === name && open.from === 'bookmark' && from === 'file';
  const lost = open && noCopyLeft(record, path);
  if (lost) refuse(`${NOTHING} ${lost}`);
  if (open && !toFile && (open.copy !== name || open.from !== from)) refuse(`${NOTHING} ${restoreLine(record, path)}`);
  const entry = record.copies?.find(item => copyName(item) === name) ?? refuse(`The record names no such copy. "copies" lists them. ${NOTHING}`);
  // An older package does not see an open restore, so it can finish a move. This restore can then never go on.
  if (open && entry.storeId !== record.storeId) {
    delete record.restore;
    save();
    refuse('A store move ended after this restore began, so the copy is of the store before that move. The restore is no longer in the record. The store was not changed.');
  }
  if (entry.storeId !== record.storeId) refuse(`The copy is of another store than the record names now. ${NOTHING}`);
  if (from === 'bookmark' && (!host.bookmarks || !entry.bookmark?.id)) refuse(`This copy has no D1 bookmark. Use --from file. ${NOTHING}`);
  if (!open && from === 'bookmark' && !(Date.now() - Date.parse(entry.bookmark.at) < BOOKMARK_DAYS * 86_400_000)) {
    refuse(`The bookmark is older than ${BOOKMARK_DAYS} days, and Cloudflare can have deleted it. Use --from file: it is the same state. ${NOTHING}`);
  }
  if (!open && from === 'bookmark') {
    // A late Time Travel call gives a version 1 store that has no generation to compare, so nothing would show it.
    if (entry.from === 1) refuse(`A version 1 copy is not put back from its bookmark: a Time Travel call that lands late could not be seen. Use --from file: it is the same state. ${NOTHING}`);
    // After the Time Travel call the store has its old generation for a short time. An older service with that
    // generation would answer, with the rights that come back. The service of this package refuses an older store.
    if (!await host.ownCode()) refuse(`Cloudflare does not show that the deployed service is the one of this package. An older service would answer from the store before the restore ends. Use --from file: it closes the store first. ${NOTHING}`);
  }
  await host.stopped();
  const copy = await openCopy(entry, copyPath(path, entry));
  try {
    await checkedCopy(copy, entry);
    const { writes } = record;
    // A count that was made before the store was closed cannot be made again, so one failed read does not end it.
    let state = open ? await leftAs(host.live, copy, entry, record) : 'open';
    if (state === 'unread') state = await leftAs(host.live, copy, entry, record);
    if (toFile && state === 'unread') refuse(`The store was not read, so it is not known if the bookmark restore ended. ${NOTHING} Run the command again.`);
    if (toFile && state === 'other') refuse(`The store is not as this restore left it, and it is not as the copy. ${NOTHING}`);
    const landed = state === 'landed' && from === 'file';
    let restore = open, head = null, origins = [];
    // An open restore that did not close the store: the store can have more writes since the count.
    const counts = !['closed', 'loaded', 'landed', 'done'].includes(state);
    if (counts) {
      const lost = await lostWrites(host.live, copy.driver, entry, record), known = Boolean(lost?.known);
      const made = entry.head ? writerIn(entry.head).generation : 1;
      restore = { ...open, copy: name, from: open?.from ?? from, count: known ? lost.count : 'unknown',
        rights: lostRights(await rightsOf(copy.driver), lost?.store, known, record.settledRights),
        // A new count does not take back what an earlier one found.
        again: mergeWork(record.restored?.again, open?.again, lost?.again),
        others: lost?.others ?? open?.others ?? record.restored?.others ?? {}, version: entry.from,
        generation: open?.generation ?? Math.max(made, record.generation) + 1, phase: 'sent' };
      head = lost?.head ?? null;
      if (known) origins = [...lost.store.values()].filter(row => row.kind === 'enrollment' && restore.rights.some(item => isOther(item, row)));
    }
    out(`The store will go back to the copy ${name}, of store version ${entry.from}. Each write after the copy is lost, and this cannot be undone.`);
    out('Queued work, approvals, policies, tokens, grants and passkeys that wait come back as they were in the copy. A passkey that waited then can be accepted again, also if it was refused after the copy.');
    sayLost(restore, out);
    // Only told here. It is not in the record, because it can change after this count.
    for (const { tenant, site, origin } of origins) out(`At the count of ${new Date().toISOString()} the store had admin origin ${shown(origin)} for ${shown(tenant)}/${shown(site)}.`);
    if (confirmLostWrites !== String(restore.count)) {
      refuse(`${confirmLostWrites === undefined ? '' : '--confirm-lost-writes does not match. '}${NOTHING} To go back, run the command again with --confirm-lost-writes ${restore.count}.`);
    }
    const { openRights, settledRights } = record;
    if (counts) {
      record.restore = restore;
      record.writes = false;
      mergeRights(record, restore.rights);
      save();
    }
    if (landed) out('The database went back to the bookmark in an earlier run. No file is loaded.');
    else if (toFile) {
      Object.assign(restore, { from: 'file', switched: true });
      save();
    }
    const done = state === 'done';
    if (done) out('The store is as the copy already. Nothing is loaded.');
    // The store has a generation of this restore, but not the rows of the copy. The next load has a later one,
    // so that no request of the earlier load can count as one of it.
    const now = head || done ? null : await headNow(host.live), writer = now && writerIn(now);
    if (writer?.generation >= restore.generation) { restore.generation = writer.generation + 1; save(); }
    let good;
    try { good = await host.load({ entry, copy, restore, head, landed, done }); }
    catch (error) {
      // A first batch that was refused changed nothing, and then the store still has its writer row.
      const now = error.first && head && await headNow(host.live);
      if (now && writerIn(now) && (now !== head || error.kind === 'unavailable')) {
        delete record.restore;
        record.writes = writes;
        Object.assign(record, { openRights, settledRights });
        save();
        refuse(`${now === head ? 'The store did not take the first change.' : 'A write came after the count.'} ${NOTHING} Run "restore" again.`);
      }
      const left = await leftAs(host.live, copy, entry, record);
      notDone(`The restore did not end. ${STATE[left] ?? 'A new read shows that the store is not closed.'} ${restoreLine(record, path)}${restore.from === 'bookmark'
        ? ' If Cloudflare does not take the bookmark, run the same command with --from file.' : ''}`, error);
    }
    if (!good) notDone(`The restore was sent, and a new read of the store does not show the copy. ${restoreLine(record, path)}${restore.from === 'bookmark'
      ? ' If this comes again, the bookmark is not the state of the copy: run the same command with --from file.' : ''}`);
    // Without this read each item stays. The list is printed before the record says that the restore ended.
    try {
      const opened = await host.live();
      try { await settleRights(record, opened.driver, { generation: restore.generation, version: entry.from }); } finally { opened.close?.(); }
    } catch { if (record.openRights) out(NOT_READ); }
    record.writes = false;
    out(`restored: store version ${entry.from}, writer generation ${restore.generation}, write switch: off`);
    sayWork(restore, { record, path, from: entry.from, out });
    record.generation = restore.generation;
    record.restored = { ...restore, at: new Date().toISOString(), phase: 'done' };
    // The mark of a move that did not end: the store is as before that move, with its grants.
    for (const item of record.droppedGrants ?? []) {
      if (item.state === 'sent') item.state = item.copy === record.schemaMove?.copy ? 'restored' : 'not done';
    }
    delete record.schemaMove;
    delete record.restore;
    // The store is back, so a local delete that stopped has no part in it.
    delete record.store.deleting;
    save();
  } finally { copy.close(); }
  return 0;
}
