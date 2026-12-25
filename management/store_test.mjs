import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SCHEMA_DIGEST, SCHEMA_VERSION, migrateStore, reservedGrants, schemaDigest, schemaStatements, storeHead, verifySchema } from './schema.mjs';
import { sqliteDriver } from './sqlite.mjs';
import { managementStore } from './store.mjs';
import { brokenStore, contractCases, schemaText } from './store-contract.mjs';
import { StoreError, sql } from './store-driver.mjs';
import { checkedCopy } from './fixtures/checked-copy.mjs';

const version1 = readFileSync(new URL('./fixtures/schema-v1.sql', import.meta.url), 'utf8');
const version2 = readFileSync(new URL('./fixtures/schema-v2.sql', import.meta.url), 'utf8');
const version3 = readFileSync(new URL('./fixtures/schema-v3.sql', import.meta.url), 'utf8');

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
    assert.equal(SCHEMA_DIGEST, digest, 'set SCHEMA_DIGEST in schema.mjs to the digest of schema.sql');
    for (const store of [file, bare, full, old]) {
      if (store !== file) assert.notEqual(await schemaDigest(store.driver), digest);
      const { from } = await migrateStore(store.driver, schemaText, await checkedCopy(store.driver));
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
    await migrateStore(good.driver, schemaText, await checkedCopy(good.driver));
    const after = good.db.prepare('SELECT * FROM operations ORDER BY id').all();
    before.forEach((row, i) => {
      for (const [name, value] of Object.entries(row)) assert.equal(after[i][name], value, name);
      assert.equal(after[i].expires_at, null);
    });
    assert.equal(good.db.prepare('SELECT approver_token FROM approvals').get().approver_token, 'e');
    assert.equal(good.db.prepare('SELECT count(*) AS n FROM grants').get().n, 1);

    conflict.db.exec("UPDATE operations SET state = 'running' WHERE id = 'b'");
    const unchanged = dump(conflict.db);
    await assert.rejects(migrateStore(conflict.driver, schemaText, await checkedCopy(conflict.driver)), StoreError);
    assert.equal(dump(conflict.db), unchanged);
    conflict.db.exec("UPDATE operations SET state = 'failed' WHERE id = 'b'");
    assert.equal((await migrateStore(conflict.driver, schemaText, await checkedCopy(conflict.driver))).from, 1);
  } finally { good.db.close(); conflict.db.close(); }
});

test('a version 2 store moves to version 4, and each site that it has is active', async () => {
  const rows = `INSERT INTO tenants VALUES ('t'); INSERT INTO principals VALUES ('t', 'p'); INSERT INTO sites VALUES ('t', 's');
    INSERT INTO grants VALUES ('t', 'p', 's', 'sites.write');
    INSERT INTO operations (id, tenant, principal, site, key, digest, state, created, updated, request)
      VALUES ('a', 't', 'p', 's', 'k', 'd', 'unknown', 1, 2, '{}');`;
  const old = memory(version2 + rows), fresh = memory(schemaText), extra = memory(version2 + 'CREATE TABLE extra (x);');
  const kept = db => JSON.stringify(['grants', 'operations'].map(name => db.prepare('SELECT * FROM ' + name).all()));
  try {
    assert.throws(() => old.db.exec("INSERT INTO grants VALUES ('t', 'p', NULL, 'sites.add')"), /Unknown grant action/);
    const before = kept(old.db);
    assert.deepEqual(await migrateStore(old.driver, schemaText, await checkedCopy(old.driver)), { from: 2, to: 4 });
    await verifySchema(old.driver);
    assert.equal(await schemaDigest(old.driver), await schemaDigest(fresh.driver));
    assert.equal(kept(old.db), before);
    assert.deepEqual(old.db.prepare('SELECT * FROM sites').all().map(row => ({ ...row })), [{ tenant: 't', id: 's', state: 'active', account_id: null, worker_name: null, worker_id: null, nonce: null, add_id: null }]);
    assert.deepEqual(old.db.prepare('SELECT version FROM schema_version').all().map(r => r.version), [4]);
    old.db.exec("INSERT INTO grants VALUES ('t', 'p', NULL, 'sites.add'), ('t', 'p', NULL, 'sites.add.approve')");
    assert.throws(() => old.db.exec("UPDATE sites SET state = 'gone'"), /CHECK/);
    assert.deepEqual(old.db.prepare('PRAGMA foreign_key_check').all(), []);
    await assert.rejects(migrateStore(extra.driver, schemaText, await checkedCopy(extra.driver)), StoreError);
    assert.deepEqual(extra.db.prepare('SELECT version FROM schema_version').all().map(r => r.version), [2]);
    assert.equal(extra.db.prepare('PRAGMA table_info(sites)').all().length, 2);
  } finally { for (const { db } of [old, fresh, extra]) db.close(); }
});

test('a version 3 store moves to version 4: each site keeps its state, and no other row changes', async () => {
  const text = version3 + `INSERT INTO tenants VALUES ('t'); INSERT INTO principals VALUES ('t', 'p');
    INSERT INTO sites VALUES ('t', 'a', 'active'), ('t', 'b', 'pending');
    INSERT INTO grants VALUES ('t', 'p', 'a', 'sites.write'), ('t', 'p', NULL, 'sites.add');`;
  const old = memory(text), fresh = memory(schemaText), extra = memory(version3 + 'CREATE TABLE extra (x);');
  const kept = db => JSON.stringify(['tenants', 'principals', 'grants'].map(name => db.prepare('SELECT * FROM ' + name).all()));
  try {
    const before = kept(old.db);
    assert.deepEqual(await migrateStore(old.driver, schemaText, await checkedCopy(old.driver)), { from: 3, to: 4 });
    assert.equal(await schemaDigest(old.driver), await schemaDigest(fresh.driver));
    assert.equal(kept(old.db), before);
    const none = { account_id: null, worker_name: null, worker_id: null, nonce: null, add_id: null };
    assert.deepEqual(old.db.prepare('SELECT * FROM sites ORDER BY id').all().map(row => ({ ...row })),
      [{ tenant: 't', id: 'a', state: 'active', ...none }, { tenant: 't', id: 'b', state: 'pending', ...none }]);
    assert.deepEqual(old.db.prepare('PRAGMA foreign_key_check').all(), []);
    old.db.exec("UPDATE sites SET state = 'removed' WHERE id = 'b'");
    assert.throws(() => old.db.exec("UPDATE sites SET state = 'gone'"), /CHECK/);
    // Two live sites cannot name one Worker. A removed site does not hold it.
    const name = (id, worker, script) => old.db.exec(`UPDATE sites SET account_id = 'x', worker_id = '${worker}', worker_name = '${script}' WHERE id = '${id}'`);
    old.db.exec("INSERT INTO sites (tenant, id) VALUES ('t', 'c')");
    name('a', 'w1', 'n1');
    assert.throws(() => name('c', 'w1', 'n2'), /UNIQUE/);
    assert.throws(() => name('c', 'w2', 'n1'), /UNIQUE/);
    name('b', 'w1', 'n1');
    assert.throws(() => old.db.exec("UPDATE sites SET state = 'active' WHERE id = 'b'"), /UNIQUE/);
    // A store with another rule is refused and stays at version 3.
    await assert.rejects(migrateStore(extra.driver, schemaText, await checkedCopy(extra.driver)), StoreError);
    assert.deepEqual(extra.db.prepare('SELECT version FROM schema_version').all().map(r => r.version), [3]);
    assert.equal(extra.db.prepare('PRAGMA table_info(sites)').all().length, 3);
  } finally { for (const { db } of [old, fresh, extra]) db.close(); }
});

// The guards of the move to version 4 (#4692). Each refused move leaves the store as it was.
const people = `INSERT INTO tenants VALUES ('t'); INSERT INTO principals VALUES ('t', 'p');`;
const whole = db => JSON.stringify(db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name").all()
  .map(({ name, sql }) => [name, sql, db.prepare('SELECT * FROM "' + name + '"').all()]));
const audited = (n, digest = 'd' + n) => `INSERT INTO audit VALUES (${n}, 'c${n}', 't', NULL, 'token.revoke', 's', 'a', 1, '${digest}', NULL);`;

test('move: no store above version 0 moves without a checked copy of its version', async () => {
  for (const [from, text] of [[1, version1], [2, version2], [3, version3]]) {
    const { db, driver } = memory(text);
    try {
      const before = whole(db), { backup } = await checkedCopy(driver);
      for (const bad of [undefined, {}, { backup: { ...backup, sha256: undefined } }, { backup: { ...backup, from: from + 1 } },
        { backup: { ...backup, head: from === 1 ? '[]' : null } }]) {
        await assert.rejects(migrateStore(driver, schemaText, bad), { code: 'no_copy' }, `version ${from}`);
        assert.equal(whole(db), before);
      }
      assert.equal((await migrateStore(driver, schemaText, { backup })).from, from);
    } finally { db.close(); }
  }
});

test('move: a write after the copy stops the move, by its sequence, its digest or the writer row', async () => {
  const writer = "INSERT INTO writer_authority VALUES (1, 's', 1, 'active');";
  for (const text of [version2, version3]) {
    for (const [name, late] of Object.entries({
      'a new audit row': audited(2),
      'another audit row with the same number': 'DROP TRIGGER audit_delete; DELETE FROM audit;' + audited(1, 'other') +
        /CREATE TRIGGER IF NOT EXISTS audit_delete[^]*?END;/.exec(text)[0],
      'another writer': 'UPDATE writer_authority SET generation = 2',
    })) {
      const { db, driver } = memory(text + people + writer + audited(1));
      try {
        const copy = await checkedCopy(driver);
        db.exec(late);
        const before = whole(db);
        await assert.rejects(migrateStore(driver, schemaText, copy), StoreError, name);
        assert.equal(whole(db), before, name);
        await migrateStore(driver, schemaText, await checkedCopy(driver));
      } finally { db.close(); }
    }
  }
});

test('move: a version 1 store that is not the one of the copy stays at version 1', async () => {
  const { db, driver } = memory(version1);
  try {
    const before = whole(db);
    for (const unchanged of [undefined, async () => false]) {
      await assert.rejects(migrateStore(driver, schemaText, await checkedCopy(driver, { unchanged })), { code: 'late_write' });
      assert.equal(whole(db), before);
    }
  } finally { db.close(); }
});

const oldGrant = (action, site = 'NULL') => `INSERT INTO grants VALUES ('t', 'p', ${site}, ${action});`;
const loose = text => text + people + 'DROP TRIGGER grants_action_insert;';
const triggers = text => /CREATE TRIGGER IF NOT EXISTS grants_action_insert[^]*?END;/.exec(text)[0];

test('move: a grant of a reserved word stops the move, and only the flag deletes it', async () => {
  for (const [from, text] of [[1, version1], [2, version2], [3, version3]]) {
    const { db, driver } = memory(loose(text) + oldGrant("'sites.backup'") + oldGrant("'sites.write'") + oldGrant("'old.word'") + triggers(text));
    try {
      const before = whole(db);
      await assert.rejects(migrateStore(driver, schemaText, await checkedCopy(driver)),
        error => error.code === 'reserved_grants' && !error.message.includes('sites.backup'));
      assert.equal(whole(db), before);
      const seen = await reservedGrants(driver);
      assert.deepEqual(seen.words, [{ tenant: 't', principal: 'p', site: null, action: 'sites.backup' }]);
      assert.equal(seen.other, 0);
      assert.equal((await migrateStore(driver, schemaText, await checkedCopy(driver, { reserved: seen.text }))).from, from);
      // Another unknown word of the right form stays. It gives nothing, and the notice names it.
      assert.deepEqual(db.prepare('SELECT action FROM grants ORDER BY 1').all().map(row => row.action), ['old.word', 'sites.write']);
    } finally { db.close(); }
  }
});

test('move: a reserved grant that came after the list stops the move, also with the flag', async () => {
  const { db, driver } = memory(loose(version3) + oldGrant("'sites.backup'"));
  try {
    const { text } = await reservedGrants(driver);
    db.exec(oldGrant("'sites.update'") + triggers(version3));
    const before = whole(db);
    await assert.rejects(migrateStore(driver, schemaText, await checkedCopy(driver, { reserved: text })), StoreError);
    assert.equal(whole(db), before);
    // A driver that hides the grant on the read before the batch: the guard in the batch sees it.
    const blind = { ...driver, read: async statement => statement.sql.includes('AS list') ? { rows: [{ list: '[]' }] } : driver.read(statement) };
    await assert.rejects(migrateStore(blind, schemaText, await checkedCopy(driver)), StoreError);
    assert.equal(whole(db), before);
  } finally { db.close(); }
});

test('move: a word of another form stops the move, is shown as a number only, and the flag deletes it', async () => {
  const words = ["'Sites.write'", "'sites write'", "'9sites'", "''", `'${'a'.repeat(65)}'`, "'sit' || char(233) || 's'", "'sites.write' || char(0) || 'x'", "'a' || char(10)"];
  for (const word of words) {
    const { db, driver } = memory(loose(version3) + oldGrant(word) + triggers(version3));
    try {
      const seen = await reservedGrants(driver);
      assert.deepEqual([seen.words, seen.other], [[], 1], word);
      await assert.rejects(migrateStore(driver, schemaText, await checkedCopy(driver)), { code: 'reserved_grants' }, word);
      await migrateStore(driver, schemaText, await checkedCopy(driver, { reserved: seen.text }));
      assert.equal(db.prepare('SELECT count(*) AS n FROM grants').get().n, 0, word);
    } finally { db.close(); }
  }
  const { db, driver } = memory(loose(version3) + oldGrant(`'${'a'.repeat(64)}'`) + oldGrant("'a_9.z'"));
  try { assert.deepEqual(await reservedGrants(driver), { text: '[]', words: [], other: 0 }); } finally { db.close(); }
});

test('move: the head of a store is the newest audit row and the writer row', async () => {
  const { db, driver } = memory(version3 + people);
  try {
    assert.deepEqual(JSON.parse(await storeHead(driver)).slice(0, 2), [null, null]);
    db.exec(audited(1) + audited(2));
    assert.deepEqual(JSON.parse(await storeHead(driver)).slice(0, 2), [2, 'd2']);
  } finally { db.close(); }
});

test('N7: a store without the rules of the current version is refused, and a migration leaves it at version 1', async () => {
  const start = version1.indexOf('CREATE TABLE IF NOT EXISTS grants (');
  const loose = version1.slice(0, start) + 'CREATE TABLE grants (tenant TEXT, principal TEXT, site TEXT, action TEXT);' +
    version1.slice(version1.indexOf(');', start) + 2);
  const changed = {
    'a table with no foreign keys': loose,
    'a trigger that hides behind a provider name': version1 +
      'CREATE TRIGGER _cf_x BEFORE INSERT ON grants BEGIN SELECT RAISE(IGNORE); END;',
    'a lost trigger under the same name': version1.replace(/(grants_action_insert[^]*?WHEN) NOT EXISTS/, '$1 EXISTS'),
    'an extra table': version1 + 'CREATE TABLE extra (x);',
  };
  for (const [name, text] of Object.entries(changed)) {
    assert.notEqual(text, version1, name);
    const { db, driver } = memory(text);
    const dump = () => JSON.stringify(db.prepare('SELECT * FROM sqlite_master').all());
    try {
      const before = dump();
      await assert.rejects(migrateStore(driver, schemaText, await checkedCopy(driver)), StoreError, name);
      assert.equal(dump(), before, name);
      assert.deepEqual(db.prepare('SELECT version FROM schema_version').all().map(r => r.version), [1], name);
    } finally { db.close(); }
  }
  const control = memory(version1);
  try {
    await migrateStore(control.driver, schemaText, await checkedCopy(control.driver));
    await verifySchema(control.driver);
    control.db.exec('DROP TRIGGER grants_action_insert');
    await assert.rejects(verifySchema(control.driver), /Unsupported management schema/);
    await assert.rejects(migrateStore(control.driver, schemaText), /Unsupported management schema/);
  } finally { control.db.close(); }
});

// The last statement of a migration names each object of the schema file with its type and its table.
// This case tests which objects are read. Its time limit is not a proof for CodeQL alert 95: the pattern
// before this one passes it too, and no measurement showed that pattern to be slow.
test('the objects that a migration expects, also for long hostile text', async () => {
  const expected = async text => {
    let sent;
    await migrateStore({ read: async () => ({ rows: [] }), atomic: async statements => { sent = statements.at(-1); } }, text);
    return JSON.parse(sent.params[0]).map(row => row.slice(0, 3));
  };
  assert.deepEqual(await expected([
    'CREATE TABLE IF NOT EXISTS a (b);', 'CREATE UNIQUE INDEX i ON a (b);',
    'CREATE TRIGGER t BEFORE DELETE ON a BEGIN', 'SELECT 1 FROM c JOIN d ON d.e = 1;', 'END;',
  ].join('\n')), [['table', 'a', 'a'], ['index', 'i', 'a'], ['trigger', 't', 'a']]);
  const name = '0'.repeat(200_000);
  const started = performance.now();
  assert.deepEqual(await expected(`CREATE TABLE ${name} (b);`), [['table', name, name]]);
  assert.deepEqual(await expected(`CREATE INDEX ${name}${' ON'.repeat(100_000)};`), [['index', name, 'ON']]);
  assert.ok(performance.now() - started < 2000);
});

test('migration refuses a store that it does not know', async () => {
  for (const text of ['CREATE TABLE tokens (x)', version1 + 'INSERT INTO schema_version VALUES (3);', version3 + 'UPDATE schema_version SET version = 5;',
    version1 + 'DELETE FROM schema_version;', version1 + 'ALTER TABLE operations ADD COLUMN extra TEXT;']) {
    const { db, driver } = memory(text);
    try { await assert.rejects(migrateStore(driver, schemaText, { backup: { from: 1, sha256: '0'.repeat(64), head: null, unchanged: async () => true } }), /Unsupported management schema/); }
    finally { db.close(); }
  }
  assert.throws(() => schemaStatements('CREATE TABLE x (y)'), /Invalid schema file/);
});

test('the operator command migrates one existing store, and stops before each step that it cannot prove', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pf-migrate-'))), path = join(dir, 'auth.db'), folder = join(dir, 'copies');
  const run = (target, ...args) => new Promise(done => {
    const child = spawn('node', [fileURLToPath(new URL('./migrate.mjs', import.meta.url)), target, ...args]), text = { stdout: '', stderr: '' };
    for (const name of ['stdout', 'stderr']) child[name].on('data', part => { text[name] += part; });
    child.on('close', status => done({ status, ...text }));
  });
  const make = (file, text) => { const db = new DatabaseSync(file); db.exec(text); db.close(); };
  const server = createServer(socket => socket.end());
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const port = String(server.address().port), confirm = ['--confirm-store-version', '4'];
  const stops = async (pattern, ...args) => {
    const before = readFileSync(path), done = await run(path, ...args);
    assert.equal(done.status, 2, done.stderr);
    assert.match(done.stderr, pattern);
    assert.ok(readFileSync(path).equals(before) && !existsSync(folder), 'something was changed');
    return done;
  };
  try {
    assert.notEqual((await run(path)).status, 0);
    make(path, version1);
    assert.match((await stops(/--confirm-store-version 4/)).stdout, /cannot be undone by an older package/);
    await stops(/must be 4/, '--confirm-store-version', '5');
    await stops(/needs --port/, ...confirm);
    await stops(/Stop the local service first/, ...confirm, '--port', port);
    await new Promise(done => server.close(done));
    make(path, "INSERT INTO tenants VALUES ('t'); INSERT INTO principals VALUES ('t', 'p'); DROP TRIGGER grants_action_insert; " +
      "INSERT INTO grants VALUES ('t', 'p', NULL, 'sites.update');" + /CREATE TRIGGER IF NOT EXISTS grants_action_insert[^]*?END;/.exec(version1)[0]);
    await stops(/--drop-reserved-grants/, ...confirm, '--port', port);
    const done = await run(path, ...confirm, '--port', port, '--drop-reserved-grants');
    assert.match(done.stdout, /from version 1 to 4/, done.stderr);
    assert.match(done.stdout, /deleted grant: p sites\.update on the tenant t/);
    assert.equal(readdirSync(folder).length, 1);
    assert.match((await run(path)).stdout, /already has version 4/);
    const other = join(dir, 'other.db');
    make(other, version1 + 'CREATE TABLE extra (x);');
    const refused = await run(other, ...confirm, '--port', port);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /not changed|Nothing was changed/);
    const db = new DatabaseSync(other);
    assert.equal(db.prepare('SELECT version FROM schema_version').get().version, 1);
    db.close();
  } finally { server.close(); rmSync(dir, { recursive: true, force: true }); }
});

// The product modules of this directory. The rest are tests and test tools. No
// product module may import one of those, because they can write.
// bundle/dist is ignored by git. build.mjs makes it from the files that are scanned.
const testCode = /_test\.mjs$|^(fixtures|race|bundle\/dist)\/|^(store-contract|state-move-contract|execution-fixture|packed-status-smoke)\.mjs$/;
const product = readdirSync(new URL('.', import.meta.url), { recursive: true })
  .filter(name => name.endsWith('.mjs') && !testCode.test(name)).sort()
  .map(name => ({ name, text: readFileSync(new URL(name, import.meta.url), 'utf8') }));
// An HTTP method in a call to a provider API is not SQL.
const noMethods = text => text.replace(/call\('DELETE'/g, '');
const having = pattern => product.filter(({ text }) => pattern.test(noMethods(text))).map(({ name }) => name);
// passkeyFlow takes the actions that a passkey can decide as accepts, and only the
// default is allowed (#4014). So outside its own module a product file can import it
// and call it with exactly these three values. No other form or use passes.
// A namespace, star or dynamic import of the module can also reach it.
const widens = text => /\bpasskeyFlow\b|(\*|\bimport\()[^;\n]*passkeys\.mjs/.test(text
  .replace(/^\s*\/\/.*$/gm, '')
  .replace(/^import \{ passkeyFlow \} from '(?:\.\.?\/)+passkeys\.mjs';$/gm, '')
  .replace(/\bpasskeyFlow\(\{ store: \w+, origin: [\w.]+, rpId: [\w.]+ \}\)/g, ''));

test('only the passkey module says which actions a passkey can decide', () => {
  const good = "import { passkeyFlow } from './passkeys.mjs';\nconst flow = passkeyFlow({ store: writeStore, origin: at.origin, rpId: at.rpId });";
  assert.equal(widens(good), false, 'control');
  assert.equal(widens("import { passkeyRoutes } from './passkeys.mjs';"), false, 'another export of the module');
  for (const bad of [good.replace('rpId: at.rpId', 'rpId: at.rpId, accepts: wider'), good.replace('rpId: at.rpId', 'rpId: at.rpId, ...rest'),
    good.replace('passkeyFlow({', 'passkeyFlow(options ?? {'), "import { passkeyFlow as open } from '../passkeys.mjs';",
    "import * as keys from './passkeys.mjs';", "export * from './passkeys.mjs';",
    "const keys = await import('./passkeys.mjs');"]) assert.equal(widens(bad), true, bad);
  const others = product.filter(({ name }) => name !== 'passkeys.mjs');
  assert.ok(others.some(({ text }) => text.includes('passkeyFlow(')), 'the scan reads the one caller');
  assert.deepEqual(others.filter(({ text }) => widens(text)).map(({ name }) => name), []);
});

const writesRows = /\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE)\b|(?:insert|replace)\s+into\s|(?:delete|update)\s+[\w\s]*(?:from|set)\s|\.atomic\(/;

// The gate of the hosted drivers names the words that write, and passes a write
// on. Only these two texts, each in its one place, are not a write of their own.
const gateTexts = [String.raw`/\b(?:INSERT|UPDATE|DELETE|REPLACE\s+INTO)\b/i.test(text)) {`,
  "cause: new Error('Hosted writes are off') });\n      return driver.atomic(statements);"];
const withoutGate = text => gateTexts.reduce((rest, part) => {
  assert.equal(rest.split(part).length, 2, 'the gate of store-driver.mjs changed: ' + part);
  return rest.replace(part, '');
}, text);

test('only the store contract and the schema module write to a store', () => {
  for (const text of ['db.exec("UPDATE tokens SET revoked_at = 1")', 'db.exec(`delete from tokens where 1`)',
    'db.prepare("insert into grants values (1)")', 'driver.atomic([statement])']) assert.match(text, writesRows, 'control');
  // state-snapshot.mjs fills an empty store with a copy. Its writes need a store
  // that is empty, or the paused writer row that the first of them made.
  // install/store-copy.mjs fills the new private file of a copy.
  // install/store-restore.mjs puts such a copy back. Its first write takes the writer row away.
  assert.deepEqual(having(writesRows), ['install/store-copy.mjs', 'install/store-restore.mjs', 'schema.mjs', 'state-snapshot.mjs', 'store-driver.mjs', 'store.mjs']);
  const { text } = product.find(({ name }) => name === 'store-driver.mjs');
  assert.doesNotMatch(withoutGate(text), writesRows);
  assert.match(withoutGate(text + '\ndriver.atomic(statements);'), writesRows, 'control: a second write in that file');
  assert.deepEqual(having(/from '[^']*(?:fixtures\/|-fixture\.mjs|store-contract|state-move-contract|packed-status-smoke)/), []);
});

test('the service takes its generation from its configuration, never from the store', () => {
  // The operator tool in install/ compares the store with its own record.
  const reads = /\.writers\b|\{[^}]*\bwriters\b[^}]*\}\s*=|writer_authority/;
  for (const text of ['await store.writers.get()', 'const { writers } = store', 'SELECT generation FROM writer_authority']) {
    assert.match(text, reads, 'control');
  }
  // The two modules of a state move also do. Only an operator uses them
  // ("manage move-store"), and no module of the service imports them.
  const readers = having(reads).filter(name => !name.startsWith('install/'));
  // schema.mjs has the guard of a migration. Only an operator migrates or reads the head.
  assert.deepEqual(readers, ['schema.mjs', 'state-move.mjs', 'state-snapshot.mjs', 'store.mjs']);
  assert.deepEqual(having(/\b(?:migrateStore|storeHead|reservedGrants)\b/).filter(name => !name.startsWith('install/')), ['migrate.mjs', 'schema.mjs']);
  assert.deepEqual(having(/state-(move|snapshot)\.mjs'/), ['install/move-store.mjs', 'state-move.mjs']);
  const { db, driver } = memory(schemaText);
  try {
    for (const generation of [undefined, null, 0, '1']) {
      assert.throws(() => managementStore(driver, { storeId: 'store-1', generation }), /Invalid store input: generation/);
    }
    assert.ok(managementStore(driver, { storeId: 'store-1', generation: 1 }), 'control');
  } finally { db.close(); }
});

test('only state-move.mjs can use the steps that move the authority to another store', () => {
  const { db, driver } = memory(schemaText);
  try {
    assert.deepEqual(Object.keys(managementStore(driver, { storeId: 'store-1', generation: 1 }).writers), ['get', 'initialize', 'advance']);
  } finally { db.close(); }
  // Also the files outside this directory that the npm package holds. A copy of
  // this directory alone, as in the mutation suite, has no package.json.
  const root = new URL('../', import.meta.url), list = new URL('package.json', root);
  const files = existsSync(list) ? JSON.parse(readFileSync(list, 'utf8')).files.filter(name => /\.m?js$/.test(name)) : [];
  const shipped = [...product, ...files.map(name => ({ name, text: readFileSync(new URL(name, root), 'utf8') }))];
  const using = pattern => shipped.filter(({ text }) => pattern.test(text)).map(({ name }) => name.replace(/^management\//, ''));
  assert.deepEqual([...new Set(using(/\bmoveSteps\b/))].sort(), ['state-move.mjs', 'store.mjs']);
  // An import of the whole module would hide the name.
  const whole = /(?:\*(?:\s+as\s+\w+)?\s+from\s*|\bimport\s*\(\s*)['"`][^'"`]*\/store\.mjs/;
  for (const text of ["import * as s from './store.mjs'", "export * from '../store.mjs'", "await import('./store.mjs')"]) assert.match(text, whole, 'control');
  assert.deepEqual(using(whole), []);
});

test('caller text is always a parameter, never SQL', () => {
  const inner = sql`a = ${"x' OR 1=1"}`;
  assert.deepEqual({ ...sql`SELECT ${1} WHERE ${inner}` }, { sql: 'SELECT ? WHERE a = ?', params: [1, "x' OR 1=1"] });
  assert.throws(() => sql`SELECT ${{ sql: 'DROP TABLE x', params: [] }}`, /Invalid SQL value/);
});
