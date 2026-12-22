import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createStateFixture, FIXTURE_AT, FIXTURE_BINDINGS } from './state-fixture.mjs';
import { canonical, readSnapshot, validateSnapshot, stageSnapshot, stagingTables } from './state-snapshot.mjs';
import { pauseMigration, pausedSnapshot, activateMigration, resumeSource, rollbackMigration } from './state-migration.mjs';
import { initializeAuthority, initializeStoreIdentity, sqliteAuthority, sqliteStateAdapter } from './state-sqlite.mjs';
import { testStore } from './fixtures/store-v2.mjs';

const refused = code => e => e.code === code;
const args = f => ({ authority: f.authority, source: f.source, destination: f.destination,
  lease: f.lease, bindings: FIXTURE_BINDINGS, at: FIXTURE_AT });
async function fixture(fn) {
  const f = createStateFixture();
  try { await fn(f); } finally { f.close(); }
}
async function reseal(snapshot) {
  const { digest, ...payload } = snapshot;
  snapshot.digest = createHash('sha256').update(canonical(payload)).digest('hex');
  return snapshot;
}
const liveTokens = db => db.prepare('SELECT count(*) AS n FROM tokens WHERE revoked_at IS NULL').get().n;
async function staged(f) {
  pauseMigration(args(f));
  const snapshot = await pausedSnapshot(args(f));
  await stageSnapshot(f.destination, snapshot, { expectedStoreId: 'store-b' });
  return snapshot;
}

test('guard 01: counts must match even with a valid digest', () => fixture(async f => {
  const snapshot = await readSnapshot(f.source);
  snapshot.counts.operations++;
  await reseal(snapshot);
  await assert.rejects(validateSnapshot(snapshot), refused('integrity'));
}));

test('guard 02: export refuses a generation change during the read', () => fixture(async f => {
  let calls = 0;
  const adapter = { identity: () => ({ storeId: 'store-a', generation: ++calls }),
    readTables: () => f.source.readTables() };
  await assert.rejects(readSnapshot(adapter), refused('authority'));
}));

test('guard 03: core rejects a mismatched destination before calling the adapter', () => fixture(async f => {
  const snapshot = await readSnapshot(f.source);
  let calls = 0;
  const adapter = { identity: () => ({ storeId: 'store-b', generation: 0 }),
    readTables: () => f.destination.readTables(), stageTables: () => { calls++; } };
  await assert.rejects(stageSnapshot(adapter, snapshot, { expectedStoreId: 'store-c' }), refused('authority'));
  assert.equal(calls, 0);
}));

test('guard 04: running work cannot be staged', () => fixture(async f => {
  const snapshot = await readSnapshot(f.source);
  snapshot.tables.operations[0].state = 'running';
  await reseal(snapshot);
  await validateSnapshot(snapshot);
  await assert.rejects(stageSnapshot(f.destination, snapshot, { expectedStoreId: 'store-b' }), refused('busy'));
  assert.equal(f.destinationDb.prepare('SELECT count(*) AS n FROM operations').get().n, 0);
}));

test('guard 05: staged rows must be read back and compared', () => fixture(async f => {
  const snapshot = await readSnapshot(f.source);
  let calls = 0;
  const adapter = { identity: () => ({ storeId: 'store-b', generation: 0 }),
    readTables: () => f.destination.readTables(), stageTables: () => { calls++; } };
  await assert.rejects(stageSnapshot(adapter, snapshot, { expectedStoreId: 'store-b' }), refused('integrity'));
  assert.equal(calls, 1);
}));

test('guard 06: approval scope must match its operation', () => fixture(async f => {
  const snapshot = await readSnapshot(f.source);
  snapshot.tables.approvals[0].requester = 'approver';
  await reseal(snapshot);
  await assert.rejects(validateSnapshot(snapshot), refused('incompatible'));
}));

test('guard 07: tokens require a known principal and a valid digest', () => fixture(async f => {
  const original = await readSnapshot(f.source);
  for (const [field, value] of [['principal', 'missing'], ['digest', 'invalid']]) {
    const snapshot = structuredClone(original);
    snapshot.tables.tokens[0][field] = value;
    await reseal(snapshot);
    await assert.rejects(validateSnapshot(snapshot), refused('incompatible'));
  }
}));

test('guard 08: SQLite rejects staging into the authority store even when empty', () => fixture(async f => {
  const snapshot = await readSnapshot(f.source);
  f.sourceDb.exec('DELETE FROM approvals; DELETE FROM operations; DELETE FROM tokens; DELETE FROM grants; DELETE FROM sites; DELETE FROM principals; DELETE FROM tenants;');
  assert.throws(() => f.source.stageTables(stagingTables(snapshot), { expectedStoreId: 'store-a' }), refused('authority'));
  assert.equal(f.sourceDb.prepare('SELECT count(*) AS n FROM tenants').get().n, 0);
}));

test('guard 09: write authority is checked again after recording intent', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const lease = initializeAuthority(db, { storeId: 'store-a', controllerId: 'local-a' });
    let begins = 0;
    const control = { prepare: sql => db.prepare(sql), exec(sql) {
      if (sql === 'BEGIN IMMEDIATE' && ++begins === 2) {
        const state = JSON.parse(db.prepare('SELECT state FROM controller_authority').get().state);
        db.prepare('UPDATE controller_authority SET state = ?').run(JSON.stringify({ ...state, generation: 2 }));
      }
      return db.exec(sql);
    } };
    let writes = 0;
    assert.throws(() => sqliteAuthority(control).withWriter(lease, () => { writes++; }), refused('authority'));
    assert.equal(writes, 0);
    assert.equal(begins, 2);
  } finally { db.close(); }
});

test('guard 10: shared handoff revokes existing tokens', () => fixture(async f => {
  const shared = { ...args(f), destination: f.shared };
  assert.equal(liveTokens(f.sourceDb), 1);
  pauseMigration(shared);
  const snapshot = await pausedSnapshot(shared);
  await activateMigration({ ...shared, snapshot, controllerId: 'container-b' });
  assert.equal(liveTokens(f.sourceDb), 0);
}));

test('guard 11: changed staged destination blocks activation', () => fixture(async f => {
  const snapshot = await staged(f);
  f.destinationDb.exec("UPDATE grants SET action = 'sites.read' WHERE action = 'sites.write'");
  await assert.rejects(activateMigration({ ...args(f), snapshot, controllerId: 'container-b' }), refused('integrity'));
  assert.equal(f.authority.status().storeId, 'store-a');
}));

test('guard 12: changed paused source blocks activation', () => fixture(async f => {
  const snapshot = await staged(f);
  f.sourceDb.exec("UPDATE operations SET key = 'changed' WHERE id = 'op-0'");
  await assert.rejects(activateMigration({ ...args(f), snapshot, controllerId: 'container-b' }), refused('reconcile'));
  assert.equal(f.authority.status().storeId, 'store-a');
}));

test('guard 13: resume revokes source tokens', () => fixture(async f => {
  assert.equal(liveTokens(f.sourceDb), 1);
  pauseMigration(args(f));
  resumeSource(args(f));
  assert.equal(liveTokens(f.sourceDb), 0);
}));

test('guard 14: rollback revokes previous store tokens', () => fixture(async f => {
  const snapshot = await staged(f);
  const next = await activateMigration({ ...args(f), snapshot, controllerId: 'container-b' });
  // Seed a new credential in the previous store to observe rollback revocation independently.
  f.sourceDb.exec('UPDATE tokens SET revoked_at = 900 WHERE revoked_at IS NULL');
  f.sourceDb.prepare('INSERT INTO tokens VALUES (?, ?, ?, ?, NULL)').run('d'.repeat(64), 'tenant-a', 'requester', 999999);
  assert.equal(liveTokens(f.sourceDb), 1);
  rollbackMigration({ authority: f.authority, previousStore: f.source, lease: next, at: FIXTURE_AT });
  assert.equal(liveTokens(f.sourceDb), 0);
}));

test('guard 15: SQLite refuses an occupied destination containing only grants', () => fixture(async f => {
  const snapshot = await readSnapshot(f.source);
  f.destinationDb.exec("PRAGMA foreign_keys = OFF; INSERT INTO grants VALUES ('tenant-a', 'requester', NULL, 'sites.read'); PRAGMA foreign_keys = ON;");
  assert.throws(() => f.destination.stageTables(stagingTables(snapshot), { expectedStoreId: 'store-b' }), refused('stage'));
  assert.equal(f.destinationDb.prepare('SELECT count(*) AS n FROM tenants').get().n, 0);
  assert.equal(f.destinationDb.prepare('SELECT count(*) AS n FROM grants').get().n, 1);
}));

test('cross-store handoff revokes source credentials', () => fixture(async f => {
  const snapshot = await staged(f);
  await activateMigration({ ...args(f), snapshot, controllerId: 'container-b' });
  assert.equal(liveTokens(f.sourceDb), 0);
  assert.equal(liveTokens(f.destinationDb), 0);
}));

test('direct authority changes require fixture activation and valid transitions', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const lease = initializeAuthority(db, { storeId: 'store-a', controllerId: 'local-a' });
    const disabled = sqliteAuthority(db);
    assert.throws(() => disabled.change(lease, 'active', s => ({ ...s, generation: 2 })), refused('authority'));
    const enabled = sqliteAuthority(db, { fixtureActivation: true });
    for (const patch of [{ generation: 0 }, { phase: 'unknown' }, { generation: 3 }, { storeId: '' }]) {
      assert.throws(() => enabled.change(lease, 'active', s => ({ ...s, ...patch })), refused('authority'));
      assert.deepEqual(enabled.status(), lease);
    }
  } finally { db.close(); }
});

// This code writes version 1 stores only. Each guard has a control: the same call
// is accepted after the version marker changes.
async function versionTwo(call, marker = 'SELECT 1') {
  const db = new DatabaseSync(':memory:');
  try {
    await testStore(db, { tenant: 't', sites: ['s'], people: { p: [['s', 'operations.read']] } });
    const rows = () => JSON.stringify([db.prepare('SELECT name FROM sqlite_master').all(), db.prepare('SELECT * FROM tokens').all()]);
    db.exec("CREATE TABLE controller_store_identity (singleton INTEGER PRIMARY KEY, store_id TEXT); INSERT INTO controller_store_identity VALUES (1, 'v2')");
    const authority = { assertChanging() {}, withWriter: (lease, fn) => fn() };
    const adapter = sqliteStateAdapter(db, { storeId: 'v2', controllerId: 'c', authority });
    db.exec(marker);
    const before = rows();
    assert.throws(() => call(db, adapter), refused('incompatible'));
    assert.equal(rows(), before);
    db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER); DELETE FROM schema_version; INSERT INTO schema_version VALUES (1)');
    call(db, adapter);
    assert.notEqual(rows(), before, 'control');
  } finally { db.close(); }
}
test('guard 16: a version 2 store gets no version 1 identity', () => versionTwo(db => {
  db.exec('DROP TABLE controller_store_identity');
  try { initializeStoreIdentity(db, 'v2'); db.exec('CREATE TABLE made (n)'); }
  finally {
    db.exec("CREATE TABLE IF NOT EXISTS controller_store_identity (singleton INTEGER PRIMARY KEY, store_id TEXT)");
    db.exec("INSERT OR IGNORE INTO controller_store_identity VALUES (1, 'v2')");
  }
}));
test('guard 17: a version 1 writer never changes a version 2 store', () => versionTwo((db, adapter) =>
  adapter.runWrite({ storeId: 'v2', controllerId: 'c' }, store => store.exec('DELETE FROM tokens'))));
test('guard 18: a transfer never revokes the tokens of a version 2 store', () => versionTwo((db, adapter) =>
  adapter.revokeTokens(1)));
test('guard 19: the version is read inside the transaction that revokes', () => fixture(async f => {
  // Another connection moves the store to version 2 just before the write lock.
  const moved = { prepare: text => f.sourceDb.prepare(text), exec(text) {
    if (text === 'BEGIN IMMEDIATE') f.sourceDb.exec('UPDATE schema_version SET version = 2');
    return f.sourceDb.exec(text);
  } };
  const live = liveTokens(f.sourceDb);
  assert.ok(live > 0);
  const make = db => sqliteStateAdapter(db, { storeId: 'store-a', controllerId: 'c', authority: { assertChanging() {} } });
  assert.throws(() => make(moved).revokeTokens(1), refused('incompatible'));
  assert.equal(liveTokens(f.sourceDb), live);
  f.sourceDb.exec('UPDATE schema_version SET version = 1');
  assert.equal(make(f.sourceDb).revokeTokens(1), live, 'control');
}));
test('guard 20: a version 2 store gets no version 1 authority', () => versionTwo(db =>
  initializeAuthority(db, { storeId: 'v2', controllerId: 'c' })));
test('guard 21: a store with no version, an empty marker or two versions is refused', async () => {
  for (const marker of ['DROP TABLE schema_version', 'DELETE FROM schema_version', 'INSERT INTO schema_version VALUES (1)']) {
    await versionTwo((db, adapter) => adapter.revokeTokens(1), marker);
  }
});

test('core refuses live or occupied destinations before calling stageTables', () => fixture(async f => {
  const snapshot = await readSnapshot(f.source);
  let calls = 0;
  for (const [generation, occupied, code] of [[1, false, 'authority'], [0, true, 'stage']]) {
    const adapter = { identity: () => ({ storeId: 'store-b', generation }),
      readTables: () => {
        const tables = f.destination.readTables();
        if (occupied) tables.grants.push({ tenant: 'tenant-a', principal: 'requester', site: null, action: 'sites.read' });
        return tables;
      },
      stageTables: () => { calls++; } };
    await assert.rejects(stageSnapshot(adapter, snapshot, { expectedStoreId: 'store-b' }), refused(code));
  }
  assert.equal(calls, 0);
}));

test('staging uses a detached validated snapshot across awaits', () => fixture(async f => {
  const snapshot = await readSnapshot(f.source);
  const pending = stageSnapshot(f.destination, snapshot, { expectedStoreId: 'store-b' });
  snapshot.tables.operations[0].key = 'changed-after-validation-start';
  await pending;
  assert.equal(f.destinationDb.prepare("SELECT key FROM operations WHERE id = 'op-0'").get().key, 'key-0');
}));
