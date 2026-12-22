import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { enablePasskey } from './install/passkey-enable.mjs';
import { sqliteDriver } from './sqlite.mjs';
import { migrateStore } from './schema.mjs';
import { schemaText } from './store-contract.mjs';
import { WRITE_KINDS, moveCases, oldWriterChangesNothing, oldWriterWins, sideOf, usedStore, stagedMove, activation, freshNames } from './state-move-contract.mjs';
import { CHUNK_ROWS, readSnapshot, stageSnapshot } from './state-snapshot.mjs';
import { LOSS_WINDOW, activateMove } from './state-move.mjs';
import { managementStore, newClaimId } from './store.mjs';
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
  // The control needs a store in which the old writer wins, and not the old writer row.
  const { red, notRed } = await oldWriterWins(await freshNames(f), 'store-1', 1, managementStore);
  assert.deepEqual([red.length, notRed.length], [0, WRITE_KINDS]);
  await f.driver.atomic([{ sql: "UPDATE writer_authority SET generation = 1, phase = 'active'", params: [] }]);
  await assert.rejects(oldWriterWins(f, 'store-1', 1, managementStore), /this is the current writer/);
}));

test('passkey enable: the operator sees the time first, and one passkey is turned on', () => local(async open => {
  const f = await usedStore(await open()), copy = await open();
  const source = sideOf(f, 'store-1'), destination = sideOf(copy, 'store-2');
  const { generation } = await activateMove(activation(source, destination, await stagedMove(source, destination)));
  const store = managementStore(copy.driver, { storeId: 'store-2', generation });
  const run = async (options, origin = 'https://manage.example') => {
    const lines = [];
    const refuse = text => { throw new Error(text); };
    const write = async (send, why) => { if ((await send(newClaimId())).kind !== 'won') refuse(why); };
    const confirmed = async (done, holds) => { lines.push(done); return await holds() ? 0 : 3; };
    const code = await enablePasskey({ store, record: { origin }, actor: 'op', write, confirmed, refuse, out: line => lines.push(line),
      options: { tenant: 't', site: 's', credential: 'cred_open', ...options } }).catch(error => error.message);
    return { code, text: lines.join('\n') };
  };
  const on = async () => (await store.passkeys.list('t', 's')).filter(row => row.enabled).map(row => row.credential_id);
  const created = new Date((await store.passkeys.get('t', 's', 'cred_open')).created).toISOString();
  assert.match((await run({ credential: 'none' })).code, /no passkey with this id/);
  for (const wrong of [undefined, '', '2026-01-01T00:00:00.000Z']) {
    const shown = await run({ created: wrong });
    assert.ok(shown.code.includes('--created ' + created) && shown.text.includes('dev, off, created ' + created), shown.code);
  }
  assert.match((await run({ created }, 'https://other.example')).code, /another host name/);
  assert.deepEqual(await on(), []);
  assert.deepEqual(await run({ created }), { code: 0, text: 'passkey enabled: cred_open' });
  assert.deepEqual(await on(), ['cred_open']);
  assert.match((await run({ created })).code, /is on/);
  const rows = (await store.audit.list('t')).filter(row => row.event === 'passkey.enable');
  assert.deepEqual(rows.map(row => [row.subject, row.actor]), [['cred_open', 'operator:op']]);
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
