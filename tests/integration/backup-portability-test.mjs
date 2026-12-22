import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { authorize } from '../../management/authorize.mjs';
import { sqliteStore } from '../../management/sqlite.mjs';
import { operationStore } from '../../management/operations.mjs';
import { approvalStore } from '../../management/approvals.mjs';
import { initializeAuthority, initializeStoreIdentity, sqliteAuthority, sqliteStateAdapter } from '../../management/state-sqlite.mjs';
import * as snapshots from '../../management/state-snapshot.mjs';
import { controllerBackups } from '../../management/backup.mjs';
import { fakeR2, fakeS3 } from './fixtures/portability-storage.mjs';
import { portabilityStore } from './fixtures/portability-store.mjs';
import { recoveryCases } from './fixtures/controller-portability-v1.mjs';

const refused = code => error => error.code === code;
function cleanDestination(controllerId) {
  const control = new DatabaseSync(':memory:');
  const store = sqliteStore(':memory:');
  store.db.exec(readFileSync(new URL('../../management/fixtures/schema-v1.sql', import.meta.url), 'utf8'));
  operationStore(store.db);
  approvalStore(store.db);
  initializeStoreIdentity(store.db, 'restored');
  initializeAuthority(control, { storeId: 'control', controllerId: 'inactive-control' });
  const authority = sqliteAuthority(control, { fixtureActivation: true });
  const adapter = sqliteStateAdapter(store.db, { storeId: 'restored', controllerId, authority });
  return { adapter, db: store.db, store, authority, close() { store.close(); control.close(); } };
}

for (const { storage, source, destination } of recoveryCases) {
  test('source-loss fixture: ' + storage + '/' + source + '/' + destination, async () => {
    const bucket = storage === 'r2' ? fakeR2() : fakeS3();
    const key = crypto.getRandomValues(new Uint8Array(32));
    const options = { storage: bucket.storage, storeId: 'original', recoveryKey: key, snapshots, now: () => 300 };
    const original = portabilityStore();
    const control = new DatabaseSync(':memory:');
    initializeStoreIdentity(original.db, 'original');
    initializeAuthority(control, { storeId: 'original', controllerId: source });
    const authority = sqliteAuthority(control, { fixtureActivation: true });
    const adapter = sqliteStateAdapter(original.db, { storeId: 'original', controllerId: source, authority });
    let info;
    const token = original.requester.token;
    const scope = { tenant: 't', site: 'site', action: 'sites.read' };
    try {
      assert.equal((await authorize(original, token, scope, 300)).allowed, true);
      info = await controllerBackups({ ...options, source: adapter, revision: 'fixture-1' }).backup();
      assert.equal(info.counts.operations, 5);
    } finally { original.close(); control.close(); }
    // The source and its authority are closed before the clean host is created.
    const clean = cleanDestination(destination);
    try {
      const recovery = controllerBackups(options);
      const preview = await recovery.preview(info.id);
      assert.equal(preview.staged, false);
      assert.equal(preview.cutoff.at, 300);
      const staged = await recovery.restore(info.id, clean.adapter, { expectedStoreId: 'restored' });
      assert.deepEqual([staged.staged, staged.active, staged.access, staged.execution], [true, false, false, false]);
      assert.equal(staged.reconciliationRequired, true);
      assert.equal(clean.authority.status().storeId, 'control');
      assert.equal((await authorize(clean.store, token, scope, 300)).allowed, false);
      const tables = clean.adapter.readTables();
      assert.equal(tables.operations.length, 5);
      assert.ok(tables.operations.every(row => row.request === ''));
      assert.ok(tables.tokens.every(row => row.revoked_at !== null));
      assert.equal(tables.approvals.filter(row => row.consumed_at !== null).length, 4);
      assert.equal(tables.operations.filter(row => ['partial', 'unknown'].includes(row.state)).length, 2);
      assert.throws(() => clean.adapter.runWrite({ storeId: 'restored', controllerId: destination, generation: 1 }, () => 1), refused('authority'));
    } finally { clean.close(); }
  });
}

for (const [name, factory] of [['r2', fakeR2], ['s3', fakeS3]]) {
  test(name + ' corrupt and interrupted archives cannot stage or replace a verified copy', async () => {
    const bucket = factory();
    const key = crypto.getRandomValues(new Uint8Array(32));
    const original = portabilityStore();
    const control = new DatabaseSync(':memory:');
    initializeStoreIdentity(original.db, 'original');
    initializeAuthority(control, { storeId: 'original', controllerId: 'local' });
    const authority = sqliteAuthority(control);
    const source = sqliteStateAdapter(original.db, { storeId: 'original', controllerId: 'local', authority });
    const options = { storage: bucket.storage, storeId: 'original', recoveryKey: key, snapshots, now: () => 300 };
    try {
      const writer = controllerBackups({ ...options, source, revision: 'fixture-1' });
      const good = await writer.backup();
      bucket.failNext('put', '.complete');
      await assert.rejects(writer.backup(), refused('storage'));
      assert.deepEqual((await writer.list()).map(x => x.id), [good.id]);
      const clean = cleanDestination('container');
      try {
        const wrong = controllerBackups({ ...options, recoveryKey: crypto.getRandomValues(new Uint8Array(32)) });
        await assert.rejects(wrong.restore(good.id, clean.adapter, { expectedStoreId: 'restored' }), refused('integrity'));
        const keyName = [...bucket.objects.keys()].find(k => k.endsWith(good.id + '.snapshot'));
        const bytes = bucket.objects.get(keyName);
        const corrupt = bytes.slice();
        corrupt[corrupt.length - 1] ^= 1;
        bucket.objects.set(keyName, corrupt);
        await assert.rejects(writer.restore(good.id, clean.adapter, { expectedStoreId: 'restored' }), refused('integrity'));
        assert.equal(clean.adapter.readTables().operations.length, 0);
        bucket.objects.set(keyName, bytes);
        bucket.failNext('get');
        await assert.rejects(writer.restore(good.id, clean.adapter, { expectedStoreId: 'restored' }), refused('storage'));
        assert.equal(clean.adapter.readTables().operations.length, 0);
        const broken = { ...clean.adapter, stageTables() { throw Error('fixture interruption'); } };
        await assert.rejects(writer.restore(good.id, broken, { expectedStoreId: 'restored' }), refused('stage'));
        assert.equal(clean.adapter.readTables().operations.length, 0);
      } finally { clean.close(); }
    } finally { original.close(); control.close(); }
  });
}

for (const [name, factory] of [['r2', fakeR2], ['s3', fakeS3]]) {
  test(name + ' failed retention keeps the newest verified recovery point', async () => {
    const bucket = factory(), original = portabilityStore();
    const control = new DatabaseSync(':memory:');
    initializeStoreIdentity(original.db, 'original');
    initializeAuthority(control, { storeId: 'original', controllerId: 'local' });
    const source = sqliteStateAdapter(original.db, { storeId: 'original', controllerId: 'local', authority: sqliteAuthority(control) });
    let at = 300;
    const writer = controllerBackups({ storage: bucket.storage, storeId: 'original',
      recoveryKey: crypto.getRandomValues(new Uint8Array(32)), snapshots, source,
      revision: 'fixture-1', keep: 1, now: () => at });
    try {
      const first = await writer.backup();
      at++;
      const latest = await writer.backup();
      bucket.failNext('delete', first.id + '.complete');
      await assert.rejects(writer.prune(), refused('retention'));
      assert.equal((await writer.verify(latest.id)).id, latest.id);
      assert.deepEqual(await writer.prune(), [first.id]);
      assert.deepEqual((await writer.list()).map(item => item.id), [latest.id]);
    } finally { original.close(); control.close(); }
  });
}
