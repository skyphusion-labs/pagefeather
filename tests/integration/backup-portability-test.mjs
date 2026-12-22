import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { authorize } from '../../management/authorize.mjs';
import { sqliteDriver } from '../../management/sqlite.mjs';
import { migrateStore } from '../../management/schema.mjs';
import { managementStore, newClaimId } from '../../management/store.mjs';
import { schemaText } from '../../management/store-contract.mjs';
import { activation, sideOf, usedStore } from '../../management/state-move-contract.mjs';
import { activateMove } from '../../management/state-move.mjs';
import * as snapshots from '../../management/state-snapshot.mjs';
import { controllerBackups } from '../../management/backup.mjs';
import { fakeR2, fakeS3 } from './fixtures/portability-storage.mjs';
import { snapshotInventory } from './fixtures/controller-portability-v1.mjs';

const refused = code => error => error.code === code;
async function host() {
  const db = new DatabaseSync(':memory:');
  const driver = sqliteDriver(db);
  await migrateStore(driver, schemaText);
  return { driver, db, close: () => db.close() };
}
async function original() {
  const item = await host();
  const f = await usedStore(item);
  return { ...f, db: item.db, close: item.close, source: sideOf(item, 'store-1') };
}
const count = (item, table) => item.db.prepare('SELECT count(*) AS n FROM ' + table).get().n;
const restored = { expectedStoreId: 'restored' };

test('the snapshot holds the tables of the acceptance list', () => {
  assert.deepEqual(Object.keys(snapshots.STATE_TABLES).sort(), [...snapshotInventory].sort());
});

for (const [name, factory] of [['r2', fakeR2], ['s3', fakeS3]]) {
  test(name + ' a store that is lost is staged on a clean host, and stays without authority', async () => {
    const options = { storage: factory().storage, storeId: 'store-1', recoveryKey: crypto.getRandomValues(new Uint8Array(32)), snapshots };
    const f = await original();
    const { token } = f.dev, scope = { tenant: 't', site: 's', action: 'operations.read' };
    let info;
    try {
      assert.equal((await authorize(f.store.auth, token, scope)).allowed, true);
      info = await controllerBackups({ ...options, source: f.source, revision: 'fixture-1' }).backup();
      assert.equal(info.counts.operations, count(f, 'operations'));
    } finally { f.close(); }
    // The source is closed before the clean host is made.
    const clean = await host(), destination = sideOf(clean, 'restored');
    try {
      const recovery = controllerBackups(options);
      const preview = await recovery.preview(info.id);
      assert.equal(preview.staged, false);
      assert.deepEqual(preview.cutoff, info.cutoff);
      const staged = await recovery.restore(info.id, destination, restored);
      assert.deepEqual([staged.staged, staged.active, staged.access, staged.execution], [true, false, false, false]);
      assert.equal(staged.reconciliationRequired, true);
      assert.equal(count(clean, 'operations'), info.counts.operations);
      const generation = clean.db.prepare('SELECT generation FROM writer_authority').get().generation;
      const store = managementStore(clean.driver, { storeId: 'restored', generation });
      assert.equal((await authorize(store.auth, token, scope)).allowed, false);
      for (const at of [generation, generation + 1]) {
        const { tenants, writers } = managementStore(clean.driver, { storeId: 'restored', generation: at });
        assert.equal((await tenants.add({ claimId: newClaimId(), actor: 'op', tenant: 'x' })).kind, 'refused');
        assert.equal((await writers.advance({ claimId: newClaimId(), actor: 'op', phase: 'active' })).kind, 'refused');
      }
      // The archive came from a store that was not paused. So it stays inactive.
      const lost = await original();
      try {
        const snapshot = await snapshots.readSnapshot(lost.source);
        await assert.rejects(activateMove(activation(lost.source, destination, snapshot)), refused('reconcile'));
      } finally { lost.close(); }
    } finally { clean.close(); }
  });

  test(name + ' corrupt and interrupted archives cannot stage or replace a verified copy', async () => {
    const bucket = factory();
    const options = { storage: bucket.storage, storeId: 'store-1', recoveryKey: crypto.getRandomValues(new Uint8Array(32)), snapshots };
    const f = await original(), clean = await host(), destination = sideOf(clean, 'restored');
    try {
      const writer = controllerBackups({ ...options, source: f.source, revision: 'fixture-1' });
      const good = await writer.backup();
      bucket.failNext('put', '.complete');
      await assert.rejects(writer.backup(), refused('storage'));
      assert.deepEqual((await writer.list()).map(x => x.id), [good.id]);
      const wrong = controllerBackups({ ...options, recoveryKey: crypto.getRandomValues(new Uint8Array(32)) });
      await assert.rejects(wrong.restore(good.id, destination, restored), refused('integrity'));
      const keyName = [...bucket.objects.keys()].find(k => k.endsWith(good.id + '.snapshot'));
      const bytes = bucket.objects.get(keyName);
      const corrupt = bytes.slice();
      corrupt[corrupt.length - 1] ^= 1;
      bucket.objects.set(keyName, corrupt);
      await assert.rejects(writer.restore(good.id, destination, restored), refused('integrity'));
      bucket.objects.set(keyName, bytes);
      bucket.failNext('get');
      await assert.rejects(writer.restore(good.id, destination, restored), refused('storage'));
      for (const table of ['audit', 'operations', 'writer_authority']) assert.equal(count(clean, table), 0, table);
      // An interrupted staging has no authority, and it goes on later.
      let requests = 0;
      const broken = { ...destination, driver: { read: s => clean.driver.read(s), atomic: s => {
        if (++requests > 3) throw Error('fixture interruption');
        return clean.driver.atomic(s);
      } } };
      await assert.rejects(writer.restore(good.id, broken, restored), refused('stage'));
      assert.equal(clean.db.prepare('SELECT phase FROM writer_authority').get().phase, 'paused');
      assert.equal((await writer.restore(good.id, destination, restored)).staged, true);
    } finally { f.close(); clean.close(); }
  });

  test(name + ' failed retention keeps the newest verified recovery point', async () => {
    const bucket = factory(), f = await original();
    const writer = controllerBackups({ storage: bucket.storage, storeId: 'store-1',
      recoveryKey: crypto.getRandomValues(new Uint8Array(32)), snapshots, source: f.source, revision: 'fixture-1', keep: 1 });
    try {
      const first = await writer.backup();
      await new Promise(done => setTimeout(done, 5));
      const latest = await writer.backup();
      bucket.failNext('delete', first.id + '.complete');
      await assert.rejects(writer.prune(), refused('retention'));
      assert.equal((await writer.verify(latest.id)).id, latest.id);
      assert.deepEqual(await writer.prune(), [first.id]);
      assert.deepEqual((await writer.list()).map(item => item.id), [latest.id]);
    } finally { f.close(); }
  });
}
