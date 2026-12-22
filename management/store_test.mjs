import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SCHEMA_VERSION, migrateStore, schemaDigest, schemaStatements } from './schema.mjs';
import { sqliteDriver } from './sqlite.mjs';
import { managementStore } from './store.mjs';
import { brokenStore, contractCases, schemaText } from './store-contract.mjs';
import { StoreError, sql } from './store-driver.mjs';

const version1 = readFileSync(new URL('./fixtures/schema-v1.sql', import.meta.url), 'utf8');

// Local SQLite on a real file, so a second connection is a second writer.
async function local(run) {
  const dir = mkdtempSync(join(tmpdir(), 'pf-store-'));
  const path = join(dir, 'store.sqlite');
  const databases = [];
  const reopen = async () => { databases.push(new DatabaseSync(path)); return sqliteDriver(databases.at(-1)); };
  try {
    const driver = await reopen();
    await migrateStore(driver, schemaText);
    await run({ driver, reopen });
  } finally {
    for (const db of databases) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const [name, run] of Object.entries(contractCases)) {
  test('local SQLite: ' + name, () => local(host => run(host, managementStore)));
}

test('the suite reports a store that reads and then writes as red', async () => {
  for (const [name, message] of [
    ['N1: a withdrawal that commits first gives no winner for an approval claim', /requester token revoked/],
    ['N1: many claims at the same time give one winner', /!==/],
    ['N4: after the generation moves, each kind of write from the old writer changes nothing', /operation\.claim/],
    ['N12: each kind of write has one audit row, and without it nothing changes', /operation\.claim/],
  ]) {
    await assert.rejects(local(host => contractCases[name](host, brokenStore)),
      error => error.code === 'ERR_ASSERTION' && message.test(error.message), name);
  }
});

const memory = text => {
  const db = new DatabaseSync(':memory:');
  if (text) db.exec(text);
  return { db, driver: sqliteDriver(db) };
};

test('N7: a new store, the SQL file and a migrated store have one schema digest', async () => {
  const created = memory(), file = memory(schemaText), full = memory(version1);
  const bare = memory(version1.slice(0, version1.indexOf('-- Version 1 created these tables')));
  const old = memory(version1.replaceAll(/, required_action TEXT, requester_token TEXT|, action TEXT, requester_token TEXT, approver_token TEXT/g, ''));
  try {
    assert.equal(old.db.prepare('PRAGMA table_info(operations)').all().length, 11);
    assert.deepEqual(await migrateStore(created.driver, schemaText), { from: 0, to: SCHEMA_VERSION });
    const digest = await schemaDigest(created.driver);
    for (const store of [file, bare, full, old]) {
      if (store !== file) assert.notEqual(await schemaDigest(store.driver), digest);
      const { from } = await migrateStore(store.driver, schemaText);
      assert.equal(from, store === file ? SCHEMA_VERSION : 1);
      assert.equal(await schemaDigest(store.driver), digest);
      assert.deepEqual(store.db.prepare('SELECT version FROM schema_version').all().map(r => r.version), [SCHEMA_VERSION]);
    }
    file.db.exec('DROP INDEX operations_active');
    assert.notEqual(await schemaDigest(file.driver), digest);
  } finally { for (const { db } of [created, file, bare, full, old]) db.close(); }
});

test('migration keeps the rows, and a conflict leaves version 1 unchanged', async () => {
  const rows = `INSERT INTO tenants VALUES ('t'); INSERT INTO principals VALUES ('t', 'p'); INSERT INTO sites VALUES ('t', 's');
    INSERT INTO tokens VALUES ('d', 't', 'p', 5, NULL); INSERT INTO grants VALUES ('t', 'p', 's', 'sites.write');
    INSERT INTO operations VALUES ('a', 't', 'p', 's', 'k1', 'd', 'unknown', 1, 2, '{}', NULL, 'sites.write', 'd'),
      ('b', 't', 'p', 's', 'k2', 'd', 'queued', 1, 2, '{}', NULL, 'sites.write', 'd');
    INSERT INTO approvals VALUES ('x', 'q', 'p', 't', 's', 'b', 9, NULL, 'd', 'c', 'sites.write', 'd', 'e');`;
  const good = memory(version1 + rows), conflict = memory(version1 + rows);
  const dump = db => JSON.stringify(['schema_version', 'tokens', 'grants', 'operations', 'approvals']
    .map(name => db.prepare('SELECT * FROM ' + name).all()));
  try {
    const before = good.db.prepare('SELECT * FROM operations ORDER BY id').all();
    await migrateStore(good.driver, schemaText);
    const after = good.db.prepare('SELECT * FROM operations ORDER BY id').all();
    before.forEach((row, i) => {
      for (const [name, value] of Object.entries(row)) assert.equal(after[i][name], value, name);
      assert.equal(after[i].expires_at, null);
    });
    assert.equal(good.db.prepare('SELECT approver_token FROM approvals').get().approver_token, 'e');
    assert.equal(good.db.prepare('SELECT count(*) AS n FROM grants').get().n, 1);

    conflict.db.exec("UPDATE operations SET state = 'running' WHERE id = 'b'");
    const unchanged = dump(conflict.db);
    await assert.rejects(migrateStore(conflict.driver, schemaText), StoreError);
    assert.equal(dump(conflict.db), unchanged);
    conflict.db.exec("UPDATE operations SET state = 'failed' WHERE id = 'b'");
    assert.equal((await migrateStore(conflict.driver, schemaText)).from, 1);
  } finally { good.db.close(); conflict.db.close(); }
});

test('migration refuses a store that it does not know', async () => {
  for (const text of ['CREATE TABLE tokens (x)', version1 + 'INSERT INTO schema_version VALUES (3);',
    version1 + 'DELETE FROM schema_version;', version1 + 'ALTER TABLE operations ADD COLUMN extra TEXT;']) {
    const { db, driver } = memory(text);
    try { await assert.rejects(migrateStore(driver, schemaText), /Unsupported management schema/); }
    finally { db.close(); }
  }
  assert.throws(() => schemaStatements('CREATE TABLE x (y)'), /Invalid schema file/);
});

test('the operator command migrates one existing store', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pf-migrate-'));
  const path = join(dir, 'auth.db');
  const run = target => spawnSync('node', [fileURLToPath(new URL('./migrate.mjs', import.meta.url)), target], { encoding: 'utf8' });
  try {
    assert.notEqual(run(path).status, 0);
    const db = new DatabaseSync(path);
    db.exec(version1);
    db.close();
    assert.match(run(path).stdout, /from version 1 to 2/);
    assert.match(run(path).stdout, /already has version 2/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('caller text is always a parameter, never SQL', () => {
  const inner = sql`a = ${"x' OR 1=1"}`;
  assert.deepEqual({ ...sql`SELECT ${1} WHERE ${inner}` }, { sql: 'SELECT ? WHERE a = ?', params: [1, "x' OR 1=1"] });
  assert.throws(() => sql`SELECT ${{ sql: 'DROP TABLE x', params: [] }}`, /Invalid SQL value/);
});
