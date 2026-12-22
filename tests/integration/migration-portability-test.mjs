import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { sqliteStore } from '../../management/sqlite.mjs';
import { operationStore } from '../../management/operations.mjs';
import { approvalStore } from '../../management/approvals.mjs';
import { issueToken } from '../../management/auth.mjs';
import { authorize } from '../../management/authorize.mjs';
import { initializeAuthority, initializeStoreIdentity, sqliteAuthority, sqliteStateAdapter } from '../../management/state-sqlite.mjs';
import * as snapshots from '../../management/state-snapshot.mjs';
import { previewMigration, pauseMigration, pausedSnapshot, activateMigration, rollbackMigration } from '../../management/state-migration.mjs';
import { portabilityStore } from './fixtures/portability-store.mjs';
import { moves } from './fixtures/controller-portability-v1.mjs';

const bindings = [{ tenant: 't', site: 'site', ready: true }, { tenant: 'other', site: 'site', ready: true }];
const refused = code => error => error.code === code;
function environment(sourceController) {
  const original = portabilityStore();
  const control = new DatabaseSync(':memory:');
  const stores = [];
  initializeStoreIdentity(original.db, 'original');
  const lease = initializeAuthority(control, { storeId: 'original', controllerId: sourceController });
  const authority = sqliteAuthority(control, { fixtureActivation: true });
  const adapt = (db, storeId, controllerId) => sqliteStateAdapter(db, { storeId, controllerId, authority });
  const source = adapt(original.db, 'original', sourceController);
  function empty(storeId, controllerId) {
    const store = sqliteStore(':memory:');
    stores.push(store);
    store.db.exec(readFileSync(new URL('../../management/fixtures/schema-v1.sql', import.meta.url), 'utf8'));
    operationStore(store.db);
    approvalStore(store.db);
    initializeStoreIdentity(store.db, storeId);
    return { db: store.db, adapter: adapt(store.db, storeId, controllerId) };
  }
  return { original, control, authority, lease, source, adapt, empty,
    close() { for (const store of stores) store.close(); original.close(); control.close(); } };
}

for (const [from, to] of moves) {
  test('fixture move and reverse with new history: ' + from + ' to ' + to, async () => {
    const f = environment(from);
    try {
      const target = f.empty('destination', to);
      const final = f.empty('return-store', from);
      const args = { authority: f.authority, source: f.source, destination: target.adapter,
        lease: f.lease, bindings, at: 300 };
      const preview = await previewMigration(args);
      assert.equal(preview.copyRequired, true);
      assert.equal(preview.canPause, true);
      assert.equal(preview.counts.operations, 5);
      pauseMigration(args);
      assert.throws(() => f.source.runWrite(f.lease, () => 1), refused('authority'));
      const snapshot = await pausedSnapshot(args);
      assert.equal(snapshot.tables.operations.every(row => row.request === ''), true);
      await snapshots.stageSnapshot(target.adapter, snapshot, { expectedStoreId: 'destination' });
      const tokenScope = { tenant: 't', site: 'site', action: 'sites.read' };
      const oldToken = f.original.requester.token;
      assert.equal((await authorize(f.original, oldToken, tokenScope, 300)).allowed, true);
      const next = await activateMigration({ ...args, snapshot, controllerId: to });
      assert.equal((await authorize(f.original, oldToken, tokenScope, 300)).allowed, false);
      assert.throws(() => f.source.runWrite(f.lease, () => 1), refused('authority'));
      const fresh = issueToken();
      const added = target.adapter.runWrite(next, db => {
        db.prepare('INSERT INTO tokens VALUES (?, ?, ?, ?, NULL)').run(fresh.digest, 't', 'requester', 9000);
        const prior = f.original.entries.partial;
        assert.equal(operationStore(db).submit({ ...prior.request, requesterDigest: fresh.digest }, 350).kind, 'conflict');
        assert.equal(approvalStore(db).claim({ ...prior.scope, ...prior.approval }, 350).kind, 'refused');
        assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get().n, 5);
        return operationStore(db).submit({ tenant: 't', principal: 'requester', site: 'site', key: 'after-move',
          request: '{"command":"write","value":"new"}', requesterDigest: fresh.digest }, 350);
      });
      assert.equal(added.kind, 'accepted');
      assert.throws(() => rollbackMigration({ authority: f.authority, previousStore: f.source, lease: next }), refused('reconcile'));
      const back = { authority: f.authority, source: target.adapter, destination: final.adapter,
        lease: next, bindings, at: 400 };
      pauseMigration(back);
      const reverse = await pausedSnapshot(back);
      assert.equal(reverse.counts.operations, 6);
      await snapshots.stageSnapshot(final.adapter, reverse, { expectedStoreId: 'return-store' });
      const last = await activateMigration({ ...back, snapshot: reverse, controllerId: from });
      assert.equal(f.authority.status().storeId, 'return-store');
      assert.throws(() => target.adapter.runWrite(next, () => 1), refused('authority'));
      assert.equal(final.adapter.runWrite(last, db => db.prepare('SELECT count(*) AS n FROM operations').get().n), 6);
      const rows = final.adapter.readTables();
      assert.equal(rows.operations.find(row => row.id === added.operation.id).key, 'after-move');
      assert.ok(rows.tokens.every(row => row.revoked_at !== null));
      assert.equal(rows.grants.length, snapshot.counts.grants);
      assert.equal(rows.operations.filter(row => ['partial', 'unknown'].includes(row.state)).length, 2);
    } finally { f.close(); }
  });
}

test('shared store handoff copies no rows and fences old controller', async () => {
  const f = environment('local');
  try {
    const target = f.adapt(f.original.db, 'original', 'container');
    const args = { authority: f.authority, source: f.source, destination: target, lease: f.lease, bindings, at: 300 };
    const preview = await previewMigration(args);
    assert.equal(preview.copyRequired, false);
    pauseMigration(args);
    const snapshot = await pausedSnapshot(args);
    const next = await activateMigration({ ...args, snapshot, controllerId: 'container' });
    assert.throws(() => f.source.runWrite(f.lease, () => 1), refused('authority'));
    assert.equal(target.runWrite(next, db => db.prepare('SELECT count(*) AS n FROM operations').get().n), 5);
  } finally { f.close(); }
});

test('competing claims cannot dispatch twice and running work blocks a move', async () => {
  const f = environment('local');
  try {
    const { scope, approval } = f.original.entries.queued;
    const claim = () => f.source.runWrite(f.lease, () => f.original.approvals.claim({ ...scope, ...approval }, 230));
    assert.equal(claim().kind, 'claimed');
    assert.equal(claim().kind, 'refused');
    const target = f.empty('destination', 'container');
    const args = { authority: f.authority, source: f.source, destination: target.adapter, lease: f.lease, bindings, at: 300 };
    assert.equal((await previewMigration(args)).canPause, false);
    assert.throws(() => pauseMigration(args), refused('busy'));
  } finally { f.close(); }
});

test('read-only D1 and Bunny adapters cannot be used for migration writes', async () => {
  const { d1Store, bunnyStore } = await import('../../management/remote-store.mjs');
  let calls = 0;
  const fetcher = () => { calls++; throw Error('no provider calls permitted'); };
  const remote = [
    d1Store({ account: 'a'.repeat(32), database: 'b'.repeat(36), token: 'fixture', fetcher }),
    bunnyStore({ endpoint: 'https://fixture.lite.bunnydb.net/v2/pipeline', token: 'fixture', fetcher }),
  ];
  const f = environment('local');
  try {
    const snapshot = await snapshots.readSnapshot(f.source, { at: 300 });
    for (const destination of remote) {
      await assert.rejects(previewMigration({ authority: f.authority, source: destination, destination: f.source, lease: f.lease, bindings, at: 300 }), refused('authority'));
      const args = { authority: f.authority, source: f.source, destination, lease: f.lease, bindings, at: 300 };
      await assert.rejects(previewMigration(args), refused('authority'));
      await assert.rejects(snapshots.stageSnapshot(destination, snapshot, { expectedStoreId: 'remote' }), refused('stage'));
      await assert.rejects(snapshots.readSnapshot(destination), refused('snapshot'));
    }
    assert.equal(calls, 0);
    assert.equal(f.authority.status().storeId, 'original');
  } finally { f.close(); }
});

test('independent writers compete for one approval under the authority fence', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { Worker } = await import('node:worker_threads');
  const dir = mkdtempSync(join(tmpdir(), 'pf-portability-claims-'));
  const storePath = join(dir, 'store.sqlite'), controlPath = join(dir, 'control.sqlite');
  const store = portabilityStore(storePath);
  const control = new DatabaseSync(controlPath);
  const workers = [];
  try {
    initializeStoreIdentity(store.db, 'original');
    const lease = initializeAuthority(control, { storeId: 'original', controllerId: 'local' });
    const { scope, approval } = store.entries.queued;
    const gate = new SharedArrayBuffer(4);
    const ready = [], results = [], exits = [];
    for (let i = 0; i < 2; i++) {
      const worker = new Worker(new URL('./fixtures/portability-claim-worker.mjs', import.meta.url),
        { workerData: { store: storePath, control: controlPath, lease, claim: { ...scope, ...approval }, gate } });
      workers.push(worker);
      ready.push(new Promise((resolve, reject) => {
        worker.on('message', message => { if (message === 'ready') resolve(); });
        worker.on('error', reject);
      }));
      results.push(new Promise((resolve, reject) => {
        worker.on('message', message => { if (message !== 'ready') resolve(message); });
        worker.on('error', reject);
      }));
      exits.push(new Promise((resolve, reject) => {
        worker.on('exit', code => code === 0 ? resolve() : reject(Error('Fixture worker exited ' + code)));
        worker.on('error', reject);
      }));
    }
    await Promise.all(ready);
    Atomics.store(new Int32Array(gate), 0, 1);
    Atomics.notify(new Int32Array(gate), 0);
    assert.deepEqual((await Promise.all(results)).sort(), ['claimed', 'refused']);
    await Promise.all(exits);
    assert.equal(store.operations.get('t', 'site', store.entries.queued.id).state, 'running');
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
    store.close(); control.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('portable snapshot excludes arbitrary payloads and rejects a rehashed injection', async () => {
  const { createHash } = await import('node:crypto');
  const f = environment('local');
  try {
    const id = f.original.entries.unknown.id;
    const marker = 'synthetic-private-fixture';
    f.original.db.prepare('UPDATE operations SET request = ?, result = ? WHERE id = ?').run(
      JSON.stringify({ command: 'write', nested: { path: '/fixture/' + marker, credential: marker } }),
      JSON.stringify({ code: 1, ok: false, error: { kind: 'provider', message: marker } }), id);
    const snapshot = await snapshots.readSnapshot(f.source, { at: 300 });
    assert.equal(JSON.stringify(snapshot).includes(marker), false);
    assert.equal(snapshot.tables.operations.find(row => row.id === id).request, '');
    const altered = structuredClone(snapshot);
    altered.tables.operations.find(row => row.id === id).request = marker;
    const { digest: ignored, ...payload } = altered;
    altered.digest = createHash('sha256').update(snapshots.canonical(payload)).digest('hex');
    await assert.rejects(snapshots.validateSnapshot(altered), refused('incompatible'));
    const target = f.empty('destination', 'container');
    await assert.rejects(snapshots.stageSnapshot(target.adapter, altered, { expectedStoreId: 'destination' }), refused('incompatible'));
    assert.equal(target.adapter.readTables().operations.length, 0);
  } finally { f.close(); }
});

test('interrupted import and missing bindings cannot transfer authority', async () => {
  const f = environment('local');
  try {
    const target = f.empty('destination', 'container');
    const args = { authority: f.authority, source: f.source, destination: target.adapter,
      lease: f.lease, bindings: [], at: 300 };
    const preview = await previewMigration(args);
    assert.equal(preview.canPause, false);
    assert.equal(preview.missingBindings.length, 2);
    pauseMigration(args);
    const snapshot = await pausedSnapshot(args);
    target.db.exec(`CREATE TRIGGER fixture_interrupt BEFORE INSERT ON operations
      BEGIN SELECT RAISE(ABORT, 'fixture interruption'); END`);
    await assert.rejects(snapshots.stageSnapshot(target.adapter, snapshot, { expectedStoreId: 'destination' }), refused('stage'));
    assert.equal(target.db.prepare('SELECT count(*) AS n FROM tenants').get().n, 0);
    assert.equal(target.db.prepare('SELECT count(*) AS n FROM operations').get().n, 0);
    assert.equal(f.authority.status().phase, 'paused');
    target.db.exec('DROP TRIGGER fixture_interrupt');
    await snapshots.stageSnapshot(target.adapter, snapshot, { expectedStoreId: 'destination' });
    await assert.rejects(activateMigration({ ...args, snapshot, controllerId: 'container' }), refused('bindings'));
    assert.equal(f.authority.status().storeId, 'original');
    assert.throws(() => target.adapter.runWrite({ storeId: 'destination', controllerId: 'container', generation: 1 }, () => 1), refused('authority'));
  } finally { f.close(); }
});
