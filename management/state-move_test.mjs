import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { sqliteDriver } from './sqlite.mjs';
import { migrateStore } from './schema.mjs';
import { schemaText } from './store-contract.mjs';
import { moveCases, oldWriterChangesNothing, sideOf, usedStore, stagedMove, activation, freshNames } from './state-move-contract.mjs';
import { CHUNK_ROWS, readSnapshot, stageSnapshot } from './state-snapshot.mjs';
import { LOSS_WINDOW, activateMove } from './state-move.mjs';
import { managementStore } from './store.mjs';
import { gated } from './store-driver.mjs';

async function local(run) {
  const databases = [];
  const open = async () => {
    const db = new DatabaseSync(':memory:');
    databases.push(db);
    const driver = sqliteDriver(db);
    await migrateStore(driver, schemaText);
    return { driver };
  };
  try { return await run(open); } finally { for (const db of databases) db.close(); }
}

for (const [name, run] of Object.entries(moveCases)) test('move: ' + name, () => local(run));

test('the check of the old writer is red for a store that does not look at the writer row', () => local(async open => {
  const f = await usedStore(await open());
  const source = sideOf(f, 'store-1'), destination = sideOf(await open(), 'store-2');
  await activateMove(activation(source, destination, await stagedMove(source, destination)));
  const broken = (driver, identity) => {
    const store = managementStore(driver, identity);
    return { ...store, tenants: { async add({ tenant }) {
      await driver.atomic([{ sql: 'INSERT INTO tenants VALUES (?)', params: [tenant] }]);
      return { kind: 'refused' };
    } } };
  };
  await freshNames(f);
  await assert.rejects(oldWriterChangesNothing(f, 'store-1', 1, broken), /tenant\.add of the old writer changed the store/);
}));

test('a store with more rows than one page and one request is copied', () => local(async open => {
  const f = await usedStore(await open());
  const source = sideOf(f, 'store-1'), destination = sideOf(await open(), 'store-2');
  const many = 1200;
  assert.ok(many > 5 * CHUNK_ROWS);
  await f.driver.atomic([{ sql: `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${many})
    INSERT INTO principals SELECT 't', printf('p%05d', i) || ? FROM n`, params: ['x'.repeat(700)] }]);
  const snapshot = await readSnapshot(source);
  let requests = 0;
  const counting = { read: s => destination.driver.read(s), atomic: s => { requests++; return destination.driver.atomic(s); } };
  await stageSnapshot({ ...destination, driver: counting }, snapshot, { expectedStoreId: 'store-2' });
  assert.ok(requests > 1200 * 700 / 100000, 'the limit in characters: ' + requests);
  assert.ok(requests < 30, String(requests));
}));

test('a hosted driver with writes off is not a destination, and it gets no write', () => local(async open => {
  const f = await usedStore(await open());
  const source = sideOf(f, 'store-1'), { driver } = await open();
  let writes = 0;
  const destination = sideOf({ driver: gated({ read: s => driver.read(s), atomic: s => { writes++; return driver.atomic(s); } }, false) }, 'store-2');
  await assert.rejects(stageSnapshot(destination, await readSnapshot(source), { expectedStoreId: 'store-2' }), error => error.code === 'stage');
  assert.equal(writes, 0);
}));

test('the default wait is longer than the time in which Bunny Database can lose a write', () => {
  assert.ok(LOSS_WINDOW > 10000);
});
