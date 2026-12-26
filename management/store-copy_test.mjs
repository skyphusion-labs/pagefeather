// The private copy of a store before a move of its schema (#4692). install/store-copy.mjs makes, checks, opens
// and deletes it. Each case that a guard refuses also looks at what stays.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { sqliteDriver } from './sqlite.mjs';
import { managementStore, newClaimId } from './store.mjs';
import { copiesFolder, copyName, deleteCopy, listCopies, openCopy, recordedCopy, tableDigests, writerIn } from './install/store-copy.mjs';
import { loadRecord, newRecord, saveRecord } from './install/record.mjs';
import { storeHead } from './schema.mjs';

const oldSchema = version => readFileSync(new URL(`./fixtures/schema-v${version}.sql`, import.meta.url), 'utf8');
const refused = pattern => error => error.exitCode === 2 && pattern.test(error.message);
const NOW = Date.UTC(2026, 11, 25, 10, 20, 30);

// A store of an older version with a record beside it.
async function older(version, run, { base } = {}) {
  const dir = realpathSync(base ?? mkdtempSync(join(tmpdir(), 'pf-copy-'))), recordPath = join(dir, 'management.json');
  const db = new DatabaseSync(':memory:'), driver = sqliteDriver(db);
  const record = newRecord({ provider: 'local', account: null, origin: 'http://localhost:8080' });
  try {
    db.exec(oldSchema(version));
    const store = managementStore(driver, record);
    if (version > 1) {
      assert.ok(await store.writers.initialize({ claimId: newClaimId(), actor: 'test' }));
      await store.tenants.add({ claimId: newClaimId(), actor: 'test', tenant: 't' });
    } else db.exec("INSERT INTO tenants VALUES ('t')");
    db.exec("INSERT INTO principals VALUES ('t', 'p')");
    saveRecord(recordPath, record);
    const said = [];
    await run({ dir, db, driver, store, record, recordPath, said, out: line => said.push(line),
      copy: (more = {}) => recordedCopy(more.driver ?? driver, { record, recordPath, from: version, out: line => said.push(line), now: NOW, ...more }) });
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
const oldWord = version => `DROP TRIGGER grants_action_insert; INSERT INTO grants VALUES ('t', 'p', NULL, 'old.word');` +
  /CREATE TRIGGER IF NOT EXISTS grants_action_insert[^]*?END;/.exec(oldSchema(version))[0];

for (const version of [1, 2, 3]) {
  test(`copy: a version ${version} store gives one private file with each row, also a grant of an old word`, () =>
    older(version, async ({ db, driver, record, recordPath, said, copy }) => {
      db.exec(oldWord(version));
      const add = db.prepare('INSERT INTO tenants VALUES (?)');
      for (let i = 0; i < 250; i++) add.run('n' + i);
      const { entry, unchanged } = await copy();
      const folder = copiesFolder(recordPath);
      assert.equal(entry.path, join(folder, `${record.storeId}-v${version}-20261225T102030Z.db`));
      assert.equal(lstatSync(folder).mode & 0o777, 0o700);
      assert.equal(lstatSync(entry.path).mode & 0o777, 0o600);
      assert.deepEqual(readdirSync(folder), [basename(entry.path)], 'the copy is one file');
      assert.deepEqual(loadRecord(recordPath).copies, [entry]);
      assert.deepEqual(Object.keys(entry).sort(), ['from', 'head', 'path', 'sha256', 'storeId']);
      assert.equal(entry.head, version === 1 ? null : await storeHead(driver));
      const opened = await openCopy(entry);
      try {
        assert.deepEqual(await tableDigests(opened.driver), await tableDigests(driver));
        assert.equal((await opened.driver.read({ sql: 'SELECT count(*) AS n FROM tenants', params: [] })).rows[0].n, 251);
      } finally { opened.close(); }
      assert.deepEqual(readdirSync(folder), [basename(entry.path)], 'the file that was read is gone');
      const text = said.join('\n');
      assert.ok(text.includes(entry.path) && text.includes(entry.sha256) && /private/.test(text));
      assert.equal(/no audit trail/.test(text), version === 1);
      assert.equal(await unchanged(), true);
    }));
}

test('copy: a changed row with the same count is found', () => older(1, async ({ db, copy }) => {
  db.exec("INSERT INTO tenants VALUES ('free')");
  const { unchanged } = await copy();
  db.exec("UPDATE tenants SET id = 'fred' WHERE id = 'free'");
  assert.equal(await unchanged(), false);
  db.exec("UPDATE tenants SET id = 'free' WHERE id = 'fred'");
  assert.equal(await unchanged(), true);
}));

test('copy: a file that is not equal to the store is not used', () => older(3, async ({ db, driver, record, copy }) => {
  // The store gives another row for the compare than for the copy, with the same count.
  let reads = 0;
  const other = { ...driver, read: async statement => {
    const result = await driver.read(statement);
    if (/FROM "tenants"/.test(statement.sql) && reads++) result.rows[0].id = 'other';
    return result;
  } };
  await assert.rejects(copy({ driver: other }), refused(/not equal to the store \(rows\)/));
  assert.equal(record.copies.length, 1);
  assert.equal(record.copies[0].sha256, undefined);
  await assert.rejects(openCopy(record.copies[0]), refused(/did not end/));
  assert.equal(db.prepare('SELECT version FROM schema_version').get().version, 3);
}));

test('copy: a schema that changes after the read, and a row without its parent, are not used', () => older(3, async ({ db, driver, record, copy }) => {
  const late = { ...driver, read: async statement => {
    if (record.copies?.length === 1 && !db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'late'").get()) db.exec('CREATE INDEX late ON tenants (id)');
    return driver.read(statement);
  } };
  await assert.rejects(copy({ driver: late }), refused(/not equal to the store \(schema\)/));
  db.exec("DROP INDEX late; PRAGMA foreign_keys = OFF; INSERT INTO principals VALUES ('none', 'p')");
  await assert.rejects(copy({ now: NOW + 1000 }), refused(/not equal to the store \(foreign keys\)/));
  assert.deepEqual(record.copies.map(entry => entry.sha256), [undefined, undefined]);
}));

test('copy: a head in the form of D1 is equal to that of the file, and another head is refused', () => older(3, async ({ driver, copy }) => {
  const heads = change => ({ ...driver, read: async statement => {
    const result = await driver.read(statement);
    if (result.rows[0]?.head) {
      const [seq, digest, writers] = JSON.parse(result.rows[0].head);
      result.rows[0] = { head: JSON.stringify(change([seq, digest, typeof writers === 'string' ? JSON.parse(writers) : writers])) };
    }
    return result;
  } });
  const { entry } = await copy({ driver: heads(head => head) });
  assert.ok(Array.isArray(JSON.parse(entry.head)[2]), 'the entry keeps the text of the store');
  (await openCopy(entry)).close();
  let now = NOW;
  for (const change of [([seq, digest, writers]) => [seq + 1, digest, writers], ([seq, , writers]) => [seq, 'other', writers],
    ([seq, digest, [[storeId, generation]]]) => [seq, digest, [[storeId, generation, 'paused']]]]) {
    await assert.rejects(copy({ driver: heads(change), now: now += 1000 }), refused(/not equal to the store \(head\)/));
  }
}));

test('copy: a store that changes while it is read is read again, and after three times refused', () => older(3, async ({ store, driver, record, copy }) => {
  let left = 1;
  const busy = { ...driver, read: async statement => {
    if (/FROM "grants"/.test(statement.sql) && left-- > 0) await store.tenants.add({ claimId: newClaimId(), actor: 'test', tenant: 'late' + left });
    return driver.read(statement);
  } };
  const { entry } = await copy({ driver: busy });
  assert.equal(entry.head, await storeHead(driver));
  left = 1000;
  await assert.rejects(copy({ driver: busy, now: NOW + 5000 }), refused(/each of 3 reads.*install --writes off.*Nothing was changed/));
  assert.equal(record.copies.length, 1, 'no file and no entry for a copy that was refused');
}));

test('copy: the record names the file before it is there, and a file with that name is not used', () => older(3, async ({ record, recordPath, driver, copy }) => {
  const folder = copiesFolder(recordPath), path = join(folder, `${record.storeId}-v3-20261225T102030Z.db`);
  mkdirSync(folder, { mode: 0o700 });
  writeFileSync(path, 'other', { mode: 0o600 });
  await assert.rejects(copy(), refused(/exists\. It is not used and not replaced/));
  assert.equal(readFileSync(path, 'utf8'), 'other');
  assert.deepEqual(loadRecord(recordPath).copies, []);
  // A copy that stopped: the entry is there with no sha256.
  const stops = { ...driver, read: async statement => {
    if (record.copies.length) {
      assert.deepEqual(loadRecord(recordPath).copies.map(entry => [entry.path, entry.sha256]), [[record.copies[0].path, undefined]]);
      throw new Error('stopped');
    }
    return driver.read(statement);
  } };
  await assert.rejects(copy({ driver: stops, now: NOW + 1000 }), /stopped/);
  assert.equal(loadRecord(recordPath).copies.length, 1);
}));

test('copy: a folder that others can open, and a folder that is a link, are refused', () => older(3, async ({ dir, recordPath, record, copy }) => {
  const folder = copiesFolder(recordPath);
  mkdirSync(folder, { mode: 0o755 });
  chmodSync(folder, 0o755);
  await assert.rejects(copy(), refused(/mode 700/));
  rmSync(folder, { recursive: true });
  mkdirSync(join(dir, 'real'), { mode: 0o700 });
  symlinkSync(join(dir, 'real'), folder);
  await assert.rejects(copy(), refused(/mode 700/));
  assert.equal(record.copies, undefined);
  assert.deepEqual(readdirSync(join(dir, 'real')).filter(name => name.endsWith('.db')), []);
  // A link above it is no fault: the copy goes to the folder that the link names.
  symlinkSync(join(dir, 'real'), join(dir, 'link'));
  const { entry } = await copy({ recordPath: join(dir, 'link', 'management.json') });
  assert.equal(dirname(entry.path), join(realpathSync(dir), 'real', 'copies'));
}));

test('copy: a store with an audit trail that is not whole gives no copy that a move can use', () => older(3, async ({ db, record, copy }) => {
  db.exec("INSERT INTO audit SELECT 99, 'c', 't', NULL, 'token.revoke', 's', 'a', 1, 'bad', 'bad'");
  await assert.rejects(copy(), refused(/audit trail in the copy .* is not whole/));
  assert.equal(record.copies[0].sha256, undefined);
}));

test('copy: a value that a parameter cannot hold is refused before a file is made', () => older(3, async ({ db, record, copy }) => {
  db.exec("UPDATE principals SET id = x'00ff'");
  await assert.rejects(copy(), refused(/a value that a copy cannot hold/));
  assert.equal(record.copies, undefined);
}));

test('copy: only the file that the record names is opened: one changed byte, another store, another version, another mode or a link', () =>
  older(3, async ({ dir, record, copy }) => {
    const { entry } = await copy(), bytes = readFileSync(entry.path);
    const changed = Buffer.from(bytes);
    changed[changed.length - 1] ^= 1;
    writeFileSync(entry.path, changed);
    await assert.rejects(openCopy(entry), refused(/not the file that the record names/));
    writeFileSync(entry.path, bytes);
    await assert.rejects(openCopy({ ...entry, storeId: 'other' }), refused(/another store id or version/));
    await assert.rejects(openCopy({ ...entry, from: 2 }), refused(/another store id or version/));
    chmodSync(entry.path, 0o644);
    await assert.rejects(openCopy(entry), refused(/mode 600/));
    chmodSync(entry.path, 0o600);
    symlinkSync(entry.path, join(dir, 'link.db'));
    await assert.rejects(openCopy({ ...entry, path: join(dir, 'link.db') }), refused(/was not read/));
    assert.equal(existsSync(entry.path + '.load'), false);
    (await openCopy(entry)).close();
    assert.deepEqual(writerIn(entry.head), { storeId: record.storeId, generation: 1, phase: 'active' });
  }));

test('copy: a copy is deleted by the path of the record and read back gone', () => older(1, async ({ dir, record, recordPath, copy, out, said }) => {
  const { entry } = await copy();
  record.copies.push({ path: join(dirname(entry.path), 'half.db'), storeId: record.storeId, from: 1 }, { path: join(dir, 'management.json'), storeId: record.storeId, from: 1 });
  const [, half, outside] = record.copies;
  writeFileSync(half.path, 'half', { mode: 0o600 });
  listCopies(record, out);
  assert.ok(said.includes(`${copyName(entry)} version 1 sha256 ${entry.sha256}`));
  assert.ok(said.some(line => line.startsWith('half.db version 1 did not end')));
  // A path outside the folder is never used: only its name counts.
  await deleteCopy(record, recordPath, outside, out);
  assert.ok(existsSync(recordPath));
  assert.match(said.at(-1), /management\.json was not there, so this run did not delete it\. The record named it /);
  await assert.rejects(deleteCopy(record, recordPath, entry, out, { unlink: () => {} }), refused(/is still there/));
  assert.equal(record.copies.length, 2);
  for (const one of [entry, half]) {
    await deleteCopy(record, recordPath, one, out);
    assert.equal(existsSync(one.path), false);
  }
  assert.deepEqual(loadRecord(recordPath).copies, []);
  chmodSync(dirname(half.path), 0o755);
  record.copies = [half];
  writeFileSync(half.path, 'half', { mode: 0o600 });
  await assert.rejects(deleteCopy(record, recordPath, half, out), refused(/not a private folder of this user/));
  assert.ok(existsSync(half.path));
  chmodSync(dirname(half.path), 0o700);
  rmSync(half.path);
  // A copy that is gone already is no error. A folder or a link in its place is not deleted.
  record.copies = [half];
  await deleteCopy(record, recordPath, half, out);
  assert.deepEqual(loadRecord(recordPath).copies, []);
  record.copies = [half];
  symlinkSync(recordPath, half.path);
  await assert.rejects(deleteCopy(record, recordPath, half, out), refused(/is not a regular file/));
  assert.ok(existsSync(recordPath));
}));
