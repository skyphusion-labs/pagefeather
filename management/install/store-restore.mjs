// "manage restore" (#4692): go back to a private copy that "upgrade" made, for the older package. A restored
// store has the next writer generation and the service has writes off, so an earlier deploy or start command
// cannot write to it. A restore that stopped leaves a store that the service refuses, and can continue.
import { closeSync, constants, existsSync, fsyncSync, openSync, renameSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { actions } from '../actions.mjs';
import { headGuard, schemaDigest, storeHead, storeObjects, storedVersion } from '../schema.mjs';
import { checks } from '../store.mjs';
import { HIDDEN, quoted } from './audit-lines.mjs';
import { refuse, restoreLine } from './record.mjs';
import { columnsOf, copyName, insertInto, newPrivate, openCopy, pages, readPrivate, sha256, tableDigests, writerIn } from './store-copy.mjs';
import { BOOKMARK_DAYS, grantFlags } from './store-upgrade.mjs';

const NOTHING = 'Nothing was changed.';
const ROWS = 500;
// The limits of one batch: statements, and characters of their values.
const BATCH = 50, BATCH_SIZE = 500_000;
const notDone = (message, cause) => { throw Object.assign(new Error(message, { cause }), { exitCode: 3 }); };

// The events whose loss can give a right back or repeat work.
const WEIGHTY = ['token.revoke', 'grant.remove', 'passkey.disable', 'policy.set', 'enrollment.suspended', 'enrollment.active',
  'enrollment.resumed', 'operation.claim', 'operation.confirm', 'operation.cancel', 'operation.refuse', 'operation.expire', 'site.add'];

// What the live store has after the head of the copy, or null if that cannot be known: the store is not
// read, the copy is of version 1, or the store does not have the row of that head (R2).
async function lostWrites(live, entry, record) {
  let opened;
  try { opened = await live(); }
  catch (error) {
    if (error.exitCode) throw error;
    return null;
  }
  if (!opened) return null;
  try { return await readLost(opened.driver, entry, record); } finally { opened.close?.(); }
}

async function readLost(driver, entry, record) {
  let head;
  try { head = await storeHead(driver); } catch { return null; }
  const writer = writerIn(head);
  if (writer && writer.storeId !== record.storeId) refuse(`The store belongs to another install. ${NOTHING}`);
  if (!entry.head) return null;
  const [seq, digest] = JSON.parse(entry.head), list = [], others = {};
  let count = 0;
  try {
    const { rows: [row] } = await driver.read({ sql: 'SELECT digest FROM audit WHERE seq = ?', params: [seq] });
    if (!digest || row?.digest !== digest) return null;
    for (let last = seq; ;) {
      const { rows } = await driver.read({ sql: `SELECT a.seq, a.tenant, a.site, a.event, a.subject, o.required_action AS action
        FROM audit a LEFT JOIN operations o ON a.event = 'operation.submit' AND o.id = a.subject
        WHERE a.seq > ? ORDER BY a.seq LIMIT ${ROWS}`, params: [last] });
      for (const { tenant, site, event, subject, action } of rows) {
        const adds = event === 'operation.submit' && action === actions.siteAdd;
        if (adds || WEIGHTY.includes(event)) list.push({ event: adds ? 'site.add' : event, tenant, site, subject });
        else {
          const word = checks.word(event) ? event : '(a word of another form)';
          others[word] = (others[word] ?? 0) + 1;
        }
      }
      count += rows.length;
      if (rows.length < ROWS) break;
      last = rows.at(-1).seq;
    }
  } catch { return null; }
  return { count, list, others, head };
}

const shown = value => value === null || value === undefined ? '-' : String(value).replace(HIDDEN, '?').slice(0, 300);
function sayLost({ count, list, others }, out) {
  if (count === 'unknown') {
    return out('It is not known which writes are lost: the store was not read, it does not have the last audit row of the copy, or the copy is of version 1.');
  }
  out(`Writes after the copy that will be lost: ${count}`);
  for (const { event, tenant, site, subject } of list) out(`  ${event} ${shown(tenant)}/${shown(site)} ${shown(subject)}`);
  for (const [word, n] of Object.entries(others)) out(`  ${word}: ${n}`);
}

// The command that does one lost change again, or null if there is none.
export function againCommand({ event, tenant, site, subject }) {
  const plain = value => typeof value === 'string' && value !== '' && value.search(HIDDEN) < 0;
  if (event === 'grant.remove') {
    let grant;
    try { grant = JSON.parse(subject); } catch { return null; }
    const [principal, of, action] = Array.isArray(grant) ? grant : [];
    const flags = checks.word(action) && grantFlags({ tenant, principal, site: of ?? null, action });
    return flags ? `grant remove ${flags}` : null;
  }
  if (!plain(tenant) || !plain(subject)) return null;
  if (event === 'token.revoke') return `revoke --tenant ${quoted(tenant)} --token-id ${quoted(subject)}`;
  if (!plain(site)) return null;
  const at = `--tenant ${quoted(tenant)} --site ${quoted(site)}`;
  if (event === 'passkey.disable') return `passkey revoke ${at} --credential ${quoted(subject)}`;
  if (event === 'enrollment.suspended') return `suspend ${at}`;
  if (event === 'policy.set' && /^self_confirm=[01]$/.test(subject)) return `policy ${at} --self-confirm ${subject.endsWith('1') ? 'yes' : 'no'}`;
  return null;
}

const byHand = {
  'site.add': 'the site is at your provider and has no row in the store',
  'enrollment.active': 'the enrollment is as it was in the copy',
  'enrollment.resumed': 'the enrollment is as it was in the copy',
};

function sayWork({ count, list }, { from, provider, out }) {
  out('Do this work NOW, before the service starts or is deployed. A token that was revoked after the copy can read from the moment that the service answers, also with writes off.');
  out('Queued work, approvals and policies are as they were in the copy. Look at each of them before you turn writes on.');
  out(`Run each command with the older package, for store version ${from}. It works with writes off. An item that was made after the copy is not in the store, and its command then changes nothing.`);
  if (count === 'unknown') return out('The lost writes are not known. Look at each token, grant, passkey, policy and enrollment with "list", and remove what must not come back.');
  if (!list.length) out('No lost write gives a right back.');
  for (const item of list) {
    const command = againCommand(item);
    const label = `${item.event} ${shown(item.tenant)}/${shown(item.site)}`;
    out(command ? `  ${label}: pagefeather manage ${command} --provider ${provider}`
      : `  ${label} ${shown(item.subject)}: ${byHand[item.event] ?? 'check it by hand, because the work can run again'}`);
  }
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
// head, a write that came after the count stops the restore.
async function closeStore(driver, head) {
  const { rows } = await driver.read(statement(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('${LAST.join("', '")}')`));
  const list = [...head ? [headGuard(head)] : [], ...rows.map(({ name }) => statement(`DELETE FROM ${id(name)}`))];
  // first: no later step ran, so a store that still has its writer row is not changed.
  try { if (list.length) await driver.atomic(list); }
  catch (error) { throw Object.assign(new Error('the store was not closed', { cause: error }), { first: true, kind: error.kind }); }
}

// Load the copy into a database of a provider, in batches. The marker and the writer row go last, in one batch.
async function loadRows(driver, copy, generation) {
  const live = await storeObjects(driver), objects = await storeObjects(copy);
  await driver.atomic([...named(live, 'view').map(({ name }) => statement(`DROP VIEW ${id(name)}`)),
    ...parentsFirst(live).reverse().map(({ name }) => statement(`DROP TABLE ${id(name)}`)),
    ...parentsFirst(objects).map(({ sql }) => statement(sql))]);
  let batch = [], size = 0;
  const send = async () => { if (batch.length) await driver.atomic(batch); batch = []; size = 0; };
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
  statement('UPDATE writer_authority SET generation = ? WHERE singleton = 1 AND store_id = ?', [generation, storeId]);

// Everything but the generation of the writer row must be as in the copy.
async function sameAsCopy(driver, copy, { from }, generation) {
  if (await storedVersion(driver) !== from || await schemaDigest(driver) !== await schemaDigest(copy)) return false;
  const [one, other] = [await tableDigests(driver), await tableDigests(copy)];
  delete one.writer_authority; delete other.writer_authority;
  if (JSON.stringify(one) !== JSON.stringify(other)) return false;
  if (from === 1) return true;
  const [seq, digest, writers] = JSON.parse(await storeHead(copy));
  const row = (typeof writers === 'string' ? JSON.parse(writers) : writers)[0];
  const now = JSON.parse(await storeHead(driver));
  const live = typeof now[2] === 'string' ? JSON.parse(now[2]) : now[2];
  return JSON.stringify([now[0], now[1], live]) === JSON.stringify([seq, digest, [[row[0], generation, row[2]]]]);
}

// Where a Time Travel call of an earlier run left the database. A read that fails gives an error, never a state.
// closed: this restore took the marker and the writer row away. landed: the call worked and its reply was lost.
async function travelState(live, copy, entry) {
  const opened = await live(), { driver } = opened;
  try {
    const { rows } = await driver.read(statement(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('${LAST.join("', '")}')`));
    let left = 0;
    for (const { name } of rows) left += (await driver.read(statement(`SELECT count(*) AS n FROM ${id(name)}`))).rows[0].n;
    if (left === 0) return 'closed';
    if (await storedVersion(driver) !== entry.from) return 'other';
    if (entry.from === 1) return await sameAsCopy(driver, copy.driver, entry, 1) ? 'landed' : 'other';
    const now = await storeHead(driver), [one, two] = [JSON.parse(now), JSON.parse(entry.head)];
    return one[0] === two[0] && one[1] === two[1] && writerIn(now)?.storeId === entry.storeId ? 'landed' : 'other';
  } finally { opened.close?.(); }
}

// The part of a hosted database. open(): a driver that can write. travel(bookmark): the Time Travel call of D1.
export const hostedRestore = ({ open, travel, settled }) => ({
  async load({ entry, copy, restore, head, landed }) {
    if (!landed) await closeStore(await open(), head);
    if (landed || restore.from === 'bookmark') {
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

// The part of the local target: a new file takes the place of the store file.
export const localRestore = storePath => ({
  async load({ entry, copy, restore, head }) {
    const { DatabaseSync } = await import('node:sqlite'), { sqliteDriver } = await import('../sqlite.mjs');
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
    unlinkIfThere(path);
    const bytes = readPrivate(copy.path);
    if (sha256(bytes) !== entry.sha256) throw new Error('the private file changed');
    newPrivate(path, bytes);
    const db = new DatabaseSync(path);
    try {
      const driver = sqliteDriver(db);
      if (entry.from !== 1) await driver.atomic([nextWriter(entry.storeId, restore.generation)]);
      if (!await sameAsCopy(driver, copy.driver, entry, restore.generation)) return false;
    } finally { db.close(); }
    for (const side of ['-wal', '-shm']) unlinkIfThere(storePath + side);
    for (const file of [path, dirname(path)]) {
      const fd = openSync(file, constants.O_RDONLY);
      try { fsyncSync(fd); } finally { closeSync(fd); }
    }
    renameSync(path, storePath);
    const fd = openSync(dirname(path), constants.O_RDONLY);
    try { fsyncSync(fd); } finally { closeSync(fd); }
    return true;
  },
});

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
      (from === 1 ? head === null : await storeHead(driver) === head && writerIn(head)?.storeId === storeId);
  } catch { /* not proven */ }
  if (!good) refuse(`The copy is not the one that its entry in the record describes. ${NOTHING}`);
}

// host: stopped() refuses if the service can write. live() gives a driver that reads the store. load() does
// the work and says if the store is as the copy. bookmarks: the host has Time Travel.
export async function restoreStore({ record, save, options, provider, out, host }) {
  const { copy: name, from, confirmLostWrites } = options, open = record.restore;
  if (!name || !['file', 'bookmark'].includes(from)) refuse(`Give --copy with a name from "copies", and --from file or --from bookmark. ${NOTHING}`);
  // The bookmark and the file of one copy are the same state. A restore can go from the bookmark to the file,
  // and never back.
  const toFile = open?.copy === name && open.from === 'bookmark' && from === 'file';
  if (open && !toFile && (open.copy !== name || open.from !== from)) refuse(`${restoreLine(record)} ${NOTHING}`);
  const entry = record.copies?.find(item => copyName(item) === name) ?? refuse(`The record names no such copy. "copies" lists them. ${NOTHING}`);
  if (entry.storeId !== record.storeId) refuse(`The copy is of another store than the record names now. ${NOTHING}`);
  if (from === 'bookmark' && (!host.bookmarks || !entry.bookmark?.id)) refuse(`This copy has no D1 bookmark. Use --from file. ${NOTHING}`);
  if (!open && from === 'bookmark' && !(Date.now() - Date.parse(entry.bookmark.at) < BOOKMARK_DAYS * 86_400_000)) {
    refuse(`The bookmark is older than ${BOOKMARK_DAYS} days, and Cloudflare can have deleted it. Use --from file: it is the same state. ${NOTHING}`);
  }
  await host.stopped();
  const copy = await openCopy(entry);
  try {
    await checkedCopy(copy, entry);
    const { writes } = record;
    let restore = open, head = null, landed = false;
    if (!restore) {
      const lost = await lostWrites(host.live, entry, record);
      const made = entry.head ? writerIn(entry.head).generation : 1;
      restore = { copy: name, from, count: lost?.count ?? 'unknown', list: lost?.list ?? [], others: lost?.others ?? {},
        generation: Math.max(made, record.generation) + 1, phase: 'sent' };
      head = lost?.head ?? null;
    }
    out(`The store will go back to the copy ${name}, of store version ${entry.from}. Each write after the copy is lost, and this cannot be undone.`);
    out('Queued work, approvals, policies, tokens and grants come back as they were in the copy.');
    sayLost(restore, out);
    if (confirmLostWrites !== String(restore.count)) {
      refuse(`${confirmLostWrites === undefined ? '' : '--confirm-lost-writes does not match. '}${NOTHING} To go back, run the command again with --confirm-lost-writes ${restore.count}.`);
    }
    if (!open) {
      record.restore = restore;
      record.writes = false;
      save();
    }
    if (toFile) {
      let state;
      try { state = await travelState(host.live, copy, entry); }
      catch { refuse(`The store was not read, so it is not known if the bookmark restore ended. ${NOTHING} Run the command again.`); }
      if (state === 'other') refuse(`The store is not as this restore left it, and it is not as the copy. ${NOTHING}`);
      landed = state === 'landed';
      if (landed) out('The database went back to the bookmark in an earlier run. No file is loaded.');
      else {
        Object.assign(restore, { from: 'file', switched: true });
        save();
      }
    }
    let good;
    try { good = await host.load({ entry, copy, restore, head, landed }); }
    catch (error) {
      // A first batch that was refused changed nothing, and then the store still has its writer row.
      const now = error.first && head && await headNow(host.live);
      if (now && writerIn(now) && (now !== head || error.kind === 'unavailable')) {
        delete record.restore;
        record.writes = writes;
        save();
        refuse(`${now === head ? 'The store did not take the first change.' : 'A write came after the count.'} ${NOTHING} Run "restore" again.`);
      }
      notDone(`The restore did not end. The service refuses the store until it ends. ${restoreLine(record)}${restore.from === 'bookmark'
        ? ' If Cloudflare does not take the bookmark, run the same command with --from file.' : ''}`, error);
    }
    if (!good) notDone(`The restore was sent, and a new read of the store does not show the copy. ${restoreLine(record)}`);
    record.generation = restore.generation;
    record.restored = { ...restore, at: new Date().toISOString(), phase: 'done' };
    delete record.restore;
    save();
    out(`restored: store version ${entry.from}, writer generation ${restore.generation}, write switch: off`);
    sayWork(restore, { from: entry.from, provider, out });
  } finally { copy.close(); }
  return 0;
}
