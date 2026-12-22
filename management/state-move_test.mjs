import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { enablePasskey } from './install/passkey-enable.mjs';
import { sqliteDriver } from './sqlite.mjs';
import { migrateStore } from './schema.mjs';
import { schemaText } from './store-contract.mjs';
import { WRITE_KINDS, activeCount, claims, losing, moveCases, oldWriterChangesNothing, oldWriterWins, sideOf, usedStore, stagedMove, activation, freshNames } from './state-move-contract.mjs';
import { CHUNK_ROWS, StateTransferError, readSnapshot, stageSnapshot } from './state-snapshot.mjs';
import { LOSS_WINDOW, activateMove, cancelMove, pauseSource, resumeSource } from './state-move.mjs';
import { MOVE_EVENTS, managementStore, newClaimId } from './store.mjs';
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

// Lose each request of a step in turn: a read one time, a write before and after
// it reached the store. After each write of each side, at most one store is
// active or can become active with resumeSource. Then the operator repeats the
// step, and it ends as if nothing was lost.
const canWrite = async ({ driver }) => {
  const { rows } = await driver.read({ sql: `SELECT event FROM audit WHERE event IN (${Object.keys(MOVE_EVENTS).map(() => '?').join()})
    ORDER BY seq DESC LIMIT 1`, params: Object.keys(MOVE_EVENTS) });
  return !MOVE_EVENTS[rows[0]?.event];
};
async function loseEachRequest(prepare, step, end) {
  const run = (loss, check) => local(async open => {
    const start = await prepare(open), sides = [start.source, start.destination], count = {};
    const input = { ...start };
    let two = false;
    for (const name of ['source', 'destination']) {
      const { driver } = start[name];
      const checked = { ...driver, async atomic(statements) {
        try { return await driver.atomic(statements); } finally {
          if ((await Promise.all(sides.map(canWrite))).every(Boolean)) two = true;
        }
      } };
      const lossy = loss?.name === name ? losing(checked, loss.method, loss.at, loss.arrived) : checked;
      input[name] = { ...start[name], driver: { ...driver, ...Object.fromEntries(['read', 'atomic'].map(method => [method, s => {
        count[name + ' ' + method] = (count[name + ' ' + method] ?? 0) + 1;
        return lossy[method](s);
      }])) } };
    }
    await check(() => step(input), () => step(start), count, sides);
    assert.equal(two, false, 'two stores can write: ' + JSON.stringify(loss));
  });
  const active = async sides => (await Promise.all(sides.map(side => activeCount([side])))).join();
  let requests, stops = 0, cases = 0;
  await run(null, async (first, _, count, sides) => { await first(); requests = count; assert.equal(await active(sides), end); });
  for (const [key, total] of Object.entries(requests)) {
    const [name, method] = key.split(' ');
    for (let at = 1; at <= total; at++) for (const arrived of method === 'read' ? [false] : [false, true]) {
      const text = `${key} ${at} of ${total}, ${arrived ? 'stored' : 'not stored'}`;
      await run({ name, method, at, arrived }, async (first, again, _, sides) => {
        cases++;
        const error = await first().then(() => null, e => e);
        if (error) { assert.ok(error instanceof StateTransferError, text + ': ' + error); stops++; }
        await again().catch(e => assert.fail(text + ': the second call failed: ' + e.message));
        assert.equal(await active(sides), end, text);
      });
    }
  }
  return { cases, stops };
}
const staged = async open => {
  const f = await usedStore(await open()), source = sideOf(f, 'store-1'), destination = sideOf(await open(), 'store-2');
  return activation(source, destination, await stagedMove(source, destination), claims());
};
const opened = async open => { const start = await staged(open); await activateMove(start); return start; };
const retired = async open => {
  const start = await staged(open), { destination } = start;
  await assert.rejects(activateMove({ ...start, destination: { ...destination, driver: losing(destination.driver, 'atomic', 1, false) } }), StateTransferError);
  return start;
};
for (const [name, ...input] of [['each lost request, one at a time: activateMove', staged, activateMove, '0,1'],
  ['each lost request, one at a time: cancelMove after the copy took over', opened, cancelMove, '1,0'],
  ['each lost request, one at a time: cancelMove before the copy took over', retired, cancelMove, '1,0']]) {
  test(name, async () => {
    const { cases, stops } = await loseEachRequest(...input);
    assert.ok(stops > 5 && cases > stops, 'control: ' + stops + ' of ' + cases);
  });
}

// A provider that loses its newest write 10 seconds after it confirmed it, as
// Bunny Database can. The clock moves only when the product waits, so the result
// does not depend on the speed of the computer: a step that does not wait goes
// on before the loss, and the loss comes after it.
const LOST_AFTER = 10000;
async function withLoss(run) {
  const directory = mkdtempSync(join(tmpdir(), 'pf-move-loss-')), databases = [], stores = [];
  let now = 0;
  const pass = time => {
    now += time;
    for (const store of stores) if (store.loss && store.loss.at <= now) {
      store.db = store.loss.before;
      store.loss = null;
      store.lost++;
    }
  };
  const real = Object.getOwnPropertyDescriptor(globalThis, 'setTimeout');
  Object.defineProperty(globalThis, 'setTimeout', { configurable: true, value: (done, time) => { pass(time); queueMicrotask(done); } });
  const keep = db => { databases.push(db); return db; };
  const open = async storeId => {
    const store = { db: keep(new DatabaseSync(':memory:')), loses: false, loss: null, lost: 0 };
    stores.push(store);
    const driver = { ...sqliteDriver(store.db), read: s => sqliteDriver(store.db).read(s), async atomic(statements) {
      const copy = join(directory, databases.length + '.db');
      if (store.loses) store.db.exec(`VACUUM INTO '${copy}'`);
      const reply = await sqliteDriver(store.db).atomic(statements);
      if (store.loses) store.loss = { at: now + LOST_AFTER, before: keep(new DatabaseSync(copy)) };
      return reply;
    } };
    await migrateStore(driver, schemaText);
    // No lossWindow: the step uses the default.
    return { store, driver, side: { ...sideOf({ driver }, storeId), lossWindow: undefined } };
  };
  try {
    const from = await open('store-1'), to = await open('store-2');
    await usedStore(from);
    const source = from.side, destination = to.side;
    const step = (side, generation) => ({ source: side, generation, claimId: newClaimId(), actor: 'op' });
    // The step does not confirm the lost write. After that no two stores can write.
    const refuses = async (provider, call, writers) => {
      provider.store.loses = true;
      const error = await call().then(() => null, e => e);
      provider.store.loses = false;
      pass(LOST_AFTER);
      assert.equal(provider.store.lost, 1, 'control: the provider lost one write');
      const active = [await activeCount([source]), await activeCount([destination])].join();
      assert.ok(error instanceof StateTransferError, `the step was confirmed: ${error}, active: ${active}`);
      assert.equal(active, writers);
    };
    await run({ from, to, source, destination, step, refuses });
  } finally {
    Object.defineProperty(globalThis, 'setTimeout', real);
    for (const db of databases) db.close();
    rmSync(directory, { recursive: true });
  }
}
const lossCases = {
  async 'a write lost inside the window: the pause'({ from, source, step, refuses }) {
    await refuses(from, () => pauseSource(step(source, 1)), '1,0');
  },
  async 'a write lost inside the window: the resume'({ from, source, step, refuses }) {
    await pauseSource(step(source, 1));
    await refuses(from, () => resumeSource(step(source, 2)), '0,0');
    await resumeSource(step(source, 2));
  },
  async 'a write lost inside the window: the last part of the copy'({ to, source, destination, step, refuses }) {
    await pauseSource(step(source, 1));
    const snapshot = await readSnapshot(source);
    await refuses(to, async () => {
      await stageSnapshot(destination, snapshot, { expectedStoreId: 'store-2' });
      await activateMove(activation(source, destination, snapshot));
    }, '0,0');
    // The source did not lose its authority.
    await resumeSource(step(source, 2));
    assert.equal(await activeCount([source]), 1);
  },
  async 'a write lost inside the window: the end of the source'({ from, source, destination, refuses }) {
    const snapshot = await stagedMove(source, destination);
    await refuses(from, () => activateMove(activation(source, destination, snapshot)), '0,0');
  },
  async 'a write lost inside the window: the start of the copy'({ to, source, destination, refuses }) {
    const input = activation(source, destination, await stagedMove(source, destination));
    await refuses(to, () => activateMove(input), '0,0');
    await activateMove(input);
    assert.equal(await activeCount([destination]), 1);
  },
  async 'a write lost inside the window: the end of the copy'({ to, source, destination, refuses }) {
    const input = activation(source, destination, await stagedMove(source, destination));
    await activateMove(input);
    await refuses(to, () => cancelMove(input), '0,1');
    await cancelMove(input);
    assert.equal(await activeCount([source]), 1);
  },
  async 'a write lost inside the window: the return of the source'({ from, source, destination, refuses }) {
    const input = activation(source, destination, await stagedMove(source, destination));
    await activateMove(input);
    await refuses(from, () => cancelMove(input), '0,0');
    await cancelMove(input);
    assert.equal(await activeCount([source]), 1);
  },
};
for (const [name, run] of Object.entries(lossCases)) test(name, () => withLoss(run));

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
  const counting = { ...destination.driver, atomic: s => { requests++; return destination.driver.atomic(s); } };
  await stageSnapshot({ ...destination, driver: counting }, snapshot, { expectedStoreId: 'store-2' });
  assert.ok(requests > 1200 * 700 / 100000, 'the limit in characters: ' + requests);
  assert.ok(requests < 30, String(requests));
}));

test('a hosted driver with writes off is not a destination, and it gets no write', () => local(async open => {
  const f = await usedStore(await open());
  const source = sideOf(f, 'store-1'), { driver } = await open();
  let writes = 0;
  const destination = sideOf({ driver: gated({ ...driver, atomic: s => { writes++; return driver.atomic(s); } }, false) }, 'store-2');
  await assert.rejects(stageSnapshot(destination, await readSnapshot(source), { expectedStoreId: 'store-2' }), error => error.code === 'stage');
  assert.equal(writes, 0);
}));

test('the default wait is longer than the time in which Bunny Database can lose a write', () => {
  assert.ok(LOSS_WINDOW > 10000);
});
