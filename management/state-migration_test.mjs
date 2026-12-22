import test from 'node:test';
import assert from 'node:assert/strict';
import { createStateFixture, FIXTURE_AT, FIXTURE_BINDINGS } from './state-fixture.mjs';
import { canonical, readSnapshot, validateSnapshot, stageSnapshot } from './state-snapshot.mjs';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initializeAuthority, sqliteAuthority } from './state-sqlite.mjs';
import { previewMigration, pauseMigration, pausedSnapshot, activateMigration, resumeSource, rollbackMigration } from './state-migration.mjs';
import { operationStore } from './fixtures/store-v1.mjs';

const refused = code => e => e.code === code;
const args = f => ({ authority: f.authority, source: f.source, destination: f.destination,
  lease: f.lease, bindings: FIXTURE_BINDINGS, at: FIXTURE_AT });

test('portable payloads exclude nested request and legacy result data on export and import', async () => {
  const f = createStateFixture();
  try {
    f.sourceDb.prepare('UPDATE operations SET request = ?, result = ? WHERE id = ?').run(
      JSON.stringify({ command: 'write', nested: { path: '/synthetic/host', credential: 'synthetic-value' } }),
      JSON.stringify({ code: 1, ok: false, error: { kind: 'provider', message: 'synthetic-value' } }), 'op-0');
    const snapshot = await readSnapshot(f.source, { at: FIXTURE_AT });
    assert.equal(JSON.stringify(snapshot).includes('synthetic-value'), false);
    const row = snapshot.tables.operations.find(r => r.id === 'op-0');
    assert.equal(row.request, '');
    assert.equal(row.digest, '0'.repeat(64));
    assert.deepEqual(JSON.parse(row.result), { code: 1, ok: false, error: { kind: 'provider' } });
    for (const [field, value] of [['request', '{"nested":{"path":"/synthetic/host"}}'],
      ['result', '{"code":1,"ok":false,"error":{"kind":"provider","message":"synthetic-value"}}']]) {
      const altered = structuredClone(snapshot);
      altered.tables.operations.find(r => r.id === 'op-0')[field] = value;
      const { digest: ignored, ...payload } = altered;
      altered.digest = createHash('sha256').update(canonical(payload)).digest('hex');
      await assert.rejects(validateSnapshot(altered), refused('incompatible'));
      await assert.rejects(stageSnapshot(f.destination, altered, { expectedStoreId: 'store-b' }), refused('incompatible'));
    }
    assert.equal(f.destinationDb.prepare('SELECT count(*) AS n FROM operations').get().n, 0);
    pauseMigration(args(f));
    const paused = await pausedSnapshot(args(f));
    await stageSnapshot(f.destination, paused, { expectedStoreId: 'store-b' });
    await activateMigration({ ...args(f), snapshot: paused, controllerId: 'container-b' });
    assert.equal(f.destinationDb.prepare("SELECT request FROM operations WHERE id = 'op-0'").get().request, '');
  } finally { f.close(); }
});

test('activation is disabled by default and cannot be enabled for a file-backed authority', () => {
  const f = createStateFixture();
  const db = new DatabaseSync(':memory:');
  const scratch = mkdtempSync(join(tmpdir(), 'pf-state-test-'));
  const fileDb = new DatabaseSync(join(scratch, 'authority.sqlite'));
  try {
    const lease = initializeAuthority(fileDb, { storeId: 'store-a', controllerId: 'local-a' });
    assert.throws(() => sqliteAuthority(db).assertFixtureActivation(f.source), refused('authority'));
    const fileAuthority = sqliteAuthority(fileDb, { fixtureActivation: true });
    assert.throws(() => fileAuthority.assertFixtureActivation(f.source), refused('authority'));
    assert.throws(() => fileAuthority.change(lease, 'active', s => ({ ...s, generation: 2 })), refused('authority'));
    assert.deepEqual(fileAuthority.status(), lease);
  } finally { fileDb.close(); db.close(); f.close(); rmSync(scratch, { recursive: true }); }
});

test('logical snapshot preserves history and stages inactive with credentials revoked', async () => {
  const f = createStateFixture();
  try {
    const preview = await previewMigration(args(f));
    assert.equal(preview.canPause, true);
    assert.equal(preview.counts.operations, 4);
    const snapshot = await readSnapshot(f.source, { at: FIXTURE_AT });
    await validateSnapshot(snapshot);
    const changed = structuredClone(snapshot);
    changed.tables.operations[0].key = 'changed';
    await assert.rejects(validateSnapshot(changed), refused('integrity'));
    const staged = await stageSnapshot(f.destination, snapshot, { expectedStoreId: 'store-b' });
    assert.equal(staged.reconciliationRequired, true);
    assert.equal(f.authority.status().storeId, 'store-a');
    assert.equal(f.destinationDb.prepare('SELECT revoked_at FROM tokens WHERE digest = ?').get('a'.repeat(64)).revoked_at, FIXTURE_AT);
    assert.equal(f.destinationDb.prepare('SELECT consumed_at FROM approvals').get().consumed_at, 700);
    assert.deepEqual(f.destinationDb.prepare('SELECT state FROM operations ORDER BY id').all().map(r => r.state),
      ['queued', 'completed', 'partial', 'unknown']);
    await assert.rejects(stageSnapshot(f.destination, snapshot, { expectedStoreId: 'store-b' }), refused('stage'));
  } finally { f.close(); }
});

test('interrupted import rolls back and paused source can resume with a new generation', async () => {
  const f = createStateFixture();
  try {
    pauseMigration(args(f));
    const snapshot = await pausedSnapshot(args(f));
    f.destinationDb.exec("CREATE TRIGGER interrupt_import BEFORE INSERT ON operations BEGIN SELECT RAISE(ABORT, 'synthetic interruption'); END");
    await assert.rejects(stageSnapshot(f.destination, snapshot, { expectedStoreId: 'store-b' }), refused('stage'));
    assert.equal(f.destinationDb.prepare('SELECT count(*) AS n FROM tenants').get().n, 0);
    assert.equal(f.authority.status().phase, 'paused');
    const resumed = resumeSource(args(f));
    assert.equal(resumed.generation, 2);
    assert.throws(() => f.source.runWrite(f.lease, () => 0), refused('authority'));
    assert.equal(f.source.runWrite(resumed, () => 42), 42);
  } finally { f.close(); }
});

test('handoff fences stale writers and reverse transfer retains new history', async () => {
  const f = createStateFixture();
  try {
    pauseMigration(args(f));
    const snapshot = await pausedSnapshot(args(f));
    await stageSnapshot(f.destination, snapshot, { expectedStoreId: 'store-b' });
    const next = await activateMigration({ ...args(f), snapshot, controllerId: 'container-b' });
    assert.equal(next.generation, 2);
    assert.throws(() => f.source.runWrite(f.lease, () => 0), refused('authority'));
    f.destination.runWrite(next, db => {
      operationStore(db).submit({ tenant: 'tenant-a', principal: 'requester', site: 'site-a',
        key: 'new-key', request: '{"command":"write"}' }, 1200);
    });
    assert.throws(() => rollbackMigration({ authority: f.authority, previousStore: f.source, lease: next }), refused('reconcile'));
    const reverse = { authority: f.authority, source: f.destination, destination: f.third, lease: next,
      bindings: FIXTURE_BINDINGS, at: 1500 };
    pauseMigration(reverse);
    const back = await pausedSnapshot(reverse);
    assert.equal(back.counts.operations, 5);
    await stageSnapshot(f.third, back, { expectedStoreId: 'store-c' });
    const returned = await activateMigration({ ...reverse, snapshot: back, controllerId: 'local-a' });
    assert.equal(returned.generation, 3);
    assert.equal(f.thirdDb.prepare("SELECT count(*) AS n FROM operations WHERE key = 'new-key'").get().n, 1);
    assert.throws(() => f.destination.runWrite(next, () => 0), refused('authority'));
  } finally { f.close(); }
});

test('shared store handoff, rollback before writes, and missing authority refuse safely', async () => {
  const f = createStateFixture();
  try {
    const shared = { ...args(f), destination: f.shared };
    const preview = await previewMigration(shared);
    assert.equal(preview.copyRequired, false);
    pauseMigration(shared);
    const snapshot = await pausedSnapshot(shared);
    await assert.rejects(activateMigration({ ...shared, snapshot, controllerId: 'container-b', bindings: [] }), refused('bindings'));
    const next = await activateMigration({ ...shared, snapshot, controllerId: 'container-b' });
    assert.throws(() => f.source.runWrite(f.lease, () => 0), refused('authority'));
    const rollback = rollbackMigration({ authority: f.authority, previousStore: f.source, lease: next, at: 1200 });
    assert.equal(rollback.generation, 3);
    assert.throws(() => f.source.runWrite(next, () => 0), refused('authority'));
    assert.equal(f.sourceDb.prepare('SELECT count(*) AS n FROM operations').get().n, 4);
  } finally { f.close(); }
});

test('a version 2 store is refused as a snapshot source and as a destination', async () => {
  const f = createStateFixture();
  const { readFileSync } = await import('node:fs');
  const { DatabaseSync } = await import('node:sqlite');
  const { sqliteStateAdapter } = await import('./state-sqlite.mjs');
  const { readSnapshot } = await import('./state-snapshot.mjs');
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
    // The product code refuses to make this table in a version 2 store.
    db.exec("CREATE TABLE controller_store_identity (singleton INTEGER PRIMARY KEY, store_id TEXT); INSERT INTO controller_store_identity VALUES (1, 'store-v2')");
    const adapter = sqliteStateAdapter(db, { storeId: 'store-v2', controllerId: 'controller-v2', authority: f.authority });
    await assert.rejects(async () => readSnapshot(adapter, { at: 1000 }), refused('incompatible'));
    pauseMigration(args(f));
    const snapshot = await pausedSnapshot(args(f));
    await assert.rejects(stageSnapshot(adapter, snapshot, { expectedStoreId: 'store-v2' }), refused('incompatible'));
    // The control: the same snapshot goes into a version 1 store.
    await stageSnapshot(f.destination, snapshot, { expectedStoreId: 'store-b' });
  } finally { db.close(); f.close(); }
});

test('running operations, incompatible schema and unbound destinations refuse', async () => {
  const f = createStateFixture();
  try {
    f.source.runWrite(f.lease, db => db.exec("UPDATE operations SET state = 'running' WHERE id = 'op-0'"));
    assert.throws(() => pauseMigration(args(f)), refused('busy'));
    assert.equal(f.authority.status().phase, 'active');
    f.source.runWrite(f.lease, db => db.exec("UPDATE operations SET state = 'unknown' WHERE id = 'op-0'"));
    pauseMigration(args(f));
    const snapshot = await pausedSnapshot(args(f));
    f.destinationDb.exec('INSERT INTO schema_version VALUES (2)');
    await assert.rejects(stageSnapshot(f.destination, snapshot, { expectedStoreId: 'store-b' }), refused('incompatible'));
    await assert.rejects(stageSnapshot(f.third, snapshot, { expectedStoreId: 'store-b' }), refused('authority'));
    assert.equal(f.authority.status().storeId, 'store-a');
  } finally { f.close(); }
});

test('interrupted export stays paused and a backup stages without a source handle', async () => {
  const f = createStateFixture();
  try {
    pauseMigration(args(f));
    const snapshot = await pausedSnapshot(args(f));
    const read = f.source.readTables;
    f.source.readTables = () => { throw new Error('synthetic read interruption'); };
    await assert.rejects(pausedSnapshot(args(f)), refused('snapshot'));
    assert.equal(f.authority.status().phase, 'paused');
    await stageSnapshot(f.destination, snapshot, { expectedStoreId: 'store-b' });
    assert.equal(f.authority.status().storeId, 'store-a');
    f.source.readTables = read;
    const resumed = resumeSource(args(f));
    assert.equal(resumed.generation, 2);
  } finally { f.close(); }
});

test('separate authorities and a stale controller cannot obtain write authority', async () => {
  const f = createStateFixture();
  const other = createStateFixture();
  try {
    await assert.rejects(previewMigration({ ...args(f), destination: other.destination }), refused('authority'));
    pauseMigration(args(f));
    const snapshot = await pausedSnapshot(args(f));
    await assert.rejects(activateMigration({ ...args(f), destination: other.destination, snapshot,
      controllerId: 'container-b' }), refused('authority'));
    await stageSnapshot(f.destination, snapshot, { expectedStoreId: 'store-b' });
    const next = await activateMigration({ ...args(f), snapshot, controllerId: 'container-b' });
    assert.throws(() => f.source.runWrite(next, () => 1), refused('authority'));
    assert.throws(() => f.source.revokeTokens(2000), refused('authority'));
    assert.equal(f.destination.runWrite(next, () => 7), 7);
  } finally { f.close(); other.close(); }
});
