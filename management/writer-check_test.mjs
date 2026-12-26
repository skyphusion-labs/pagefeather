// The writer row is read for each protected request (#4076). A state move changes that row while copies of the old
// service can still run. Everything here is simulated, on SQLite: the local host, and
// each provider host with its shipped driver.
import assert from 'node:assert/strict';
import { d1Driver } from './d1-driver.mjs';
import { bunnyHost } from './hosts/bunny.mjs';
import { bunnyStore } from './hosts/bunny-store.mjs';
import { cloudflareHost } from './hosts/cloudflare.mjs';
import { SELF_CHECKED, parseOrigin } from './hosts/guard.mjs';
import { localHandler, localWriteStore } from './hosts/local.mjs';
import { serviceStore, verifyWriter } from './hosts/store.mjs';
import { fakeD1, fakePipeline } from './fixtures/hosted-databases.mjs';
import { ON, identity, mountWorld, pagePaths, registered } from './fixtures/mount.mjs';
import { migrateStore } from './schema.mjs';
import { sqliteDriver, sqliteStore } from './sqlite.mjs';
import { activateMove, cancelMove, pauseSource, resumeSource } from './state-move.mjs';
import { readSnapshot, stageSnapshot } from './state-snapshot.mjs';
import { schemaText } from './store-contract.mjs';
import { managementStore, newClaimId } from './store.mjs';

const hosted = 'https://manage.example', loopback = 'http://localhost:8787', base = '/api/v1/tenants/t/sites/s/';
const names = { PF_MANAGEMENT_STORE_ID: identity.storeId, PF_MANAGEMENT_GENERATION: '1', PF_MANAGEMENT_WRITES: ON,
  PF_MANAGEMENT_ORIGIN: hosted };

// One running copy: what it keeps, it keeps for all requests of the test. generation is the one it was published with.
const named = generation => ({ ...names, PF_MANAGEMENT_GENERATION: String(generation) });
const copies = {
  local(w, generation = 1) {
    const values = named(generation);
    return { origin: loopback, handle: localHandler({ origin: parseOrigin(loopback, { localPort: 8787 }), auth: w.auth,
      operations: w.store.operations, writeStore: localWriteStore(w.db, name => values[name]),
      ready: () => verifyWriter(sqliteDriver(w.db), { ...identity, generation }) }) };
  },
  cloudflare(w, generation = 1) {
    const host = cloudflareHost({ createDriver: d1Driver }), env = { ...named(generation), DB: fakeD1(w.db) };
    return { origin: hosted, handle: request => host.fetch(request, env) };
  },
  bunny(w, generation = 1) {
    const values = { ...named(generation), PF_MANAGEMENT_DB_URL: 'libsql://test.lite.bunnydb.net', PF_MANAGEMENT_DB_TOKEN: 'database-token' };
    return { origin: hosted, handle: bunnyHost({ origin: hosted, writes: ON, environmentNames: [],
      ...bunnyStore(name => values[name], { fetcher: fakePipeline(w.db) }) }) };
  },
};

async function send({ origin, handle }, path, { method = 'GET', headers = {}, body } = {}) {
  const response = await handle(new Request(origin + path, { method, body, headers: { host: new URL(origin).host, ...headers } }));
  const type = response.headers.get('content-type') ?? '';
  return { status: response.status, body: type.startsWith('application/json') ? await response.json() : await response.text() };
}
const id = '01234567-89ab-4def-8123-456789abcdef', text = 'A'.repeat(43);
const bearer = w => ({ authorization: 'Bearer ' + w.person.token });
const submit = (w, copy, key = 'key') => send(copy, base + 'operations', { method: 'POST', body: '{"command":"test-change"}',
  headers: { ...bearer(w), 'content-type': 'application/json', 'idempotency-key': key } });
const passkey = (copy, step, body) => send(copy, base + 'passkeys/' + step, { method: 'POST', body: JSON.stringify(body),
  headers: { origin: copy.origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' } });

// Each protected route, and the kind of its refusal.
const protectedRoutes = operationId => ({
  'a read of one change': [(w, copy) => send(copy, base + 'operations/' + operationId, { headers: bearer(w) }), 'store_unavailable'],
  'a read of the history': [(w, copy) => send(copy, base + 'operations', { headers: bearer(w) }), 'store_unavailable'],
  'a read of the site status': [(w, copy) => send(copy, base + 'status', { headers: bearer(w) }), 'store_unavailable'],
  'a read with an unknown token': [(w, copy) => send(copy, base + 'operations', { headers: { authorization: 'Bearer ' + text } }), 'store_unavailable'],
  'a read with no token': [(w, copy) => send(copy, base + 'operations'), 'store_unavailable'],
  'a write': [(w, copy) => submit(w, copy), 'store_unavailable'],
  'a write with no token': [(w, copy) => send(copy, base + 'operations', { method: 'POST' }), 'store_unavailable'],
  'a cancel': [(w, copy) => send(copy, base + 'operations/' + operationId + '/cancel', { method: 'POST', headers: bearer(w) }), 'store_unavailable'],
  'the start of a registration': [(w, copy) => passkey(copy, 'registration/begin', { link: text }), 'unavailable'],
  'the end of a registration': [(w, copy) => passkey(copy, 'registration/finish', { link: text, nonce: text, credentialId: text,
    clientDataJSON: text, attestationObject: text }), 'unavailable'],
  'the start of a decision': [(w, copy) => passkey(copy, 'decision/begin', { operationId, purpose: 'confirm' }), 'unavailable'],
  'the end of a decision': [(w, copy) => passkey(copy, 'decision/finish', { operationId, purpose: 'confirm', nonce: text,
    credentialId: text, clientDataJSON: text, authenticatorData: text, signature: text }), 'unavailable'],
  'a decision from another page': [(w, copy) => send(copy, base + 'passkeys/decision/begin', { method: 'POST', body: '{}' }), 'unavailable'],
});

// The two steps of a move that change the old store: the pause, then the end of its authority and of its tokens.
async function pause(w) {
  const { writers } = managementStore(w.driver, identity);
  assert.equal((await writers.advance({ claimId: newClaimId(), actor: 'test', phase: 'paused' })).kind, 'won');
}
async function move(w) {
  await pause(w);
  const { writers } = managementStore(w.driver, { ...identity, generation: 2 });
  assert.equal((await writers.advance({ claimId: newClaimId(), actor: 'test', phase: 'paused' })).kind, 'won');
  w.db.exec('UPDATE tokens SET revoked_at = 1 WHERE revoked_at IS NULL');
}
async function refuses(w, copy, operationId, when) {
  for (const [route, [ask, kind]] of Object.entries(protectedRoutes(operationId))) {
    const reply = await ask(w, copy);
    assert.deepEqual([reply.status, reply.body], [503, { error: { kind } }], `${route}, ${when}`);
  }
  // These read no store, so an old copy still serves them.
  for (const path of ['/api/v1/health', pagePaths[0], pagePaths[2]]) assert.equal((await send(copy, path)).status, 200, path);
}

for (const [kind, make] of Object.entries(copies)) {
  Deno.test(kind + ': a warm copy of an old service answers 503 on each protected route', async () => {
    const w = await mountWorld();
    try {
      const copy = make(w), made = await submit(w, copy);
      // The control: before the move, this copy reads, writes and starts a decision.
      assert.equal(made.status, 201);
      const { operationId } = made.body, routes = protectedRoutes(operationId);
      assert.equal((await routes['a read of one change'][0](w, copy)).status, 200);
      assert.equal((await routes['the start of a decision'][0](w, copy)).status, 200);
      assert.equal((await routes['a read with no token'][0](w, copy)).status, 401);
      assert.equal((await routes['a read with an unknown token'][0](w, copy)).status, 401);
      assert.equal((await routes['the end of a decision'][0](w, copy)).status, 403);
      await pause(w);
      const before = w.count();
      await refuses(w, copy, operationId, 'during the pause');
      const { writers } = managementStore(w.driver, { ...identity, generation: 2 });
      await writers.advance({ claimId: newClaimId(), actor: 'test', phase: 'paused' });
      w.db.exec('UPDATE tokens SET revoked_at = 1 WHERE revoked_at IS NULL');
      await refuses(w, copy, operationId, 'after the move');
      // The one row more is the audit row of the second step.
      assert.deepEqual(w.count().split(',').map(Number).map((n, index) => n - before.split(',')[index]), [0, 1, 0, 0]);
    } finally { w.close(); }
  });

  Deno.test(kind + ': same generation on another store refuses each protected route', async () => {
    const w = await mountWorld();
    try {
      const copy = make(w);
      w.db.exec("UPDATE writer_authority SET store_id = 'other' WHERE singleton = 1");
      await refuses(w, copy, id, 'different store, unchanged generation');
    } finally { w.close(); }
  });

  Deno.test(kind + ': a cold copy of an old service answers 503 on each protected route', async () => {
    const w = await mountWorld();
    try {
      const copy = make(w);
      await move(w);
      await refuses(w, copy, id, 'first requests after the move');
    } finally { w.close(); }
  });
}

// The store of an earlier time (#4692): its writer row is the same, its version is not, and a token that was revoked
// since then is live in it. store-upgrade_test.mjs does this with a real version 3 store.
const CHANGED = [['of version 3', 'UPDATE schema_version SET version = 3'], ['with no version', 'DELETE FROM schema_version'],
  ['with two versions', "ALTER TABLE schema_version RENAME TO v; CREATE TABLE schema_version (version); INSERT INTO schema_version VALUES (4), (4)"],
  ['with no version table', 'DROP TABLE schema_version'], ['with no writer row', 'DELETE FROM writer_authority']];
for (const [kind, make] of Object.entries(copies)) {
  Deno.test(kind + ': a warm copy refuses a store of another version on each protected route', async () => {
    for (const [name, change] of CHANGED) {
      const w = await mountWorld();
      try {
        const copy = make(w), { operationId } = (await submit(w, copy)).body, read = protectedRoutes(operationId)['a read of one change'][0];
        w.db.exec('UPDATE tokens SET revoked_at = 1');
        assert.equal((await read(w, copy)).status, 401, 'the control: the token is revoked');
        w.db.exec(`UPDATE tokens SET revoked_at = NULL; ${change}`);
        await refuses(w, copy, operationId, 'a store ' + name);
      } finally { w.close(); }
    }
  });
}

Deno.test('another version ends the kept check of the schema, and one read has the version and the writer row', async () => {
  const w = await mountWorld();
  try {
    const { seen, copy } = watched(w), ask = async () => {
      seen.reads.length = 0;
      return [(await protectedRoutes(id)['a read with no token'][0](w, copy)).status, seen.reads.length];
    };
    const [first, reads] = await ask();
    assert.ok(first === 401 && reads > 1, 'the first request reads the schema');
    assert.deepEqual(await ask(), [401, 1]);
    w.db.exec('UPDATE schema_version SET version = 3');
    assert.deepEqual(await ask(), [503, 1]);
    // The same version again, with rules that are not its own.
    w.db.exec('UPDATE schema_version SET version = 4; DROP INDEX IF EXISTS extra; CREATE INDEX extra ON tokens (principal)');
    assert.equal((await ask())[0], 503);
    w.db.exec('DROP INDEX extra');
    assert.deepEqual(await ask(), [401, reads]);
  } finally { w.close(); }
});

// A second store, and the real steps of a move of the state to it. No provider that loses a write is here.
async function realMove(w) {
  const other = sqliteStore(':memory:'), driver = sqliteDriver(other.db);
  await migrateStore(driver, schemaText);
  const side = (sideDriver, storeId) => ({ driver: sideDriver, storeId, host: 'manage.example', lossWindow: 0 });
  const source = side(w.driver, identity.storeId), destination = side(driver, 'store-2');
  const claimIds = Object.fromEntries(['retire', 'open', 'abandon', 'reclaim'].map(name => [name, newClaimId()]));
  const by = () => ({ claimId: newClaimId(), actor: 'test' });
  let snapshot;
  const all = () => ({ source, destination, snapshot, claimIds, actor: 'test', bindings: [{ tenant: 't', site: 's', ready: true }] });
  return {
    pause: () => pauseSource({ source, generation: 1, ...by() }),
    resume: () => resumeSource({ source, generation: 2, ...by() }),
    async end() {
      snapshot = await readSnapshot(source);
      await stageSnapshot(destination, snapshot, { expectedStoreId: 'store-2' });
      return activateMove(all());
    },
    cancel: () => cancelMove(all()),
    // Each row of each table of the two stores.
    rows: () => JSON.stringify([w.db, other.db].map(db => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all()
      .map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]))),
    close: () => other.close(),
  };
}

for (const [kind, make] of Object.entries(copies)) {
  Deno.test(kind + ': after a cancelled move the service answers 503 until it is published again', async () => {
    // Before the new store is open, and after it.
    for (const late of [false, true]) {
      const w = await mountWorld(), steps = await realMove(w), when = late ? 'cancelled at its end' : 'cancelled at the pause';
      try {
        const warm = make(w), { operationId } = (await submit(w, warm)).body;
        await steps.pause();
        if (late) await steps.end();
        const { generation } = await (late ? steps.cancel() : steps.resume());
        assert.equal(w.db.prepare('SELECT phase FROM writer_authority').get().phase, 'active', when);
        const before = steps.rows();
        await refuses(w, warm, operationId, 'a warm copy, ' + when);
        await refuses(w, make(w), operationId, 'a cold copy, ' + when);
        assert.equal(steps.rows(), before, when);
        // Published again, with the generation that the store has now.
        const again = make(w, generation), routes = protectedRoutes(operationId);
        assert.equal((await routes['a read with no token'][0](w, again)).status, 401, when);
        // The end of a move ends each token, so there the person needs a new one.
        assert.equal((await routes['a read of one change'][0](w, again)).status, late ? 401 : 200, when);
        assert.equal((await submit(w, again, 'after')).status, late ? 401 : 201, when);
      } finally { steps.close(); w.close(); }
    }
  });
}

// A hosted copy on a driver that notes each statement. after runs once, right after the next read of the writer row.
function watched(w) {
  const seen = { reads: [], after: null }, isWriter = sql => sql.startsWith('SELECT store_id, generation, (SELECT');
  const driver = { work: w.driver.work, atomic: statements => w.driver.atomic(statements), async read(statement) {
    const result = await w.driver.read(statement);
    seen.reads.push(isWriter(statement.sql) ? 'writer' : 'other');
    const { after } = seen;
    if (after && isWriter(statement.sql)) { seen.after = null; await after(); }
    return result;
  } };
  const createStore = serviceStore({ storeId: identity.storeId, generation: '1' });
  return { seen, copy: { origin: hosted, handle: bunnyHost({ origin: hosted, writes: ON, environmentNames: [], driver, createStore }) } };
}

Deno.test('each protected request reads the version and the writer row once, and the schema only the first time', async () => {
  const w = await mountWorld();
  try {
    const { seen, copy } = watched(w), { operationId } = (await submit(w, copy)).body;
    assert.equal(seen.reads.filter(name => name === 'writer').length, 1, 'the first request of a copy');
    for (const [route, [ask]] of Object.entries(protectedRoutes(operationId))) {
      seen.reads.length = 0;
      await ask(w, copy);
      assert.equal(seen.reads[0], 'writer', route);
      assert.equal(seen.reads.filter(name => name === 'writer').length, 1, route);
    }
    // Two reads for the token, one for the change. The writer row is the one read more.
    seen.reads.length = 0;
    await protectedRoutes(operationId)['a read of one change'][0](w, copy);
    assert.deepEqual(seen.reads, ['writer', 'other', 'other', 'other']);
    // A person who can read only their own change is looked up two times, with one check.
    w.db.exec("DELETE FROM grants WHERE action = 'operations.read'");
    seen.reads.length = 0;
    assert.equal((await protectedRoutes(operationId)['a read of one change'][0](w, copy)).status, 200);
    assert.deepEqual(seen.reads, ['writer', 'other', 'other', 'other', 'other', 'other']);
    seen.reads.length = 0;
    for (const path of ['/api/v1/health', '/api/v1/openapi.json', ...pagePaths, '/no-such-path']) await send(copy, path);
    assert.deepEqual(seen.reads, [], 'a path that is not protected');
  } finally { w.close(); }
});

Deno.test('a move that lands after the check stores nothing, and the next request gets 503', async () => {
  // The writer rule in each write stops it. One reply can still be 401, 403 or 409.
  for (const [step, lands, ask, status] of [
    ['a write, the pause', pause, submit, 409],
    ['a write, the whole move', move, submit, 401],
    ['a decision, the pause', pause, (w, copy, operationId) => passkey(copy, 'decision/begin', { operationId, purpose: 'confirm' }), 403],
  ]) {
    const w = await mountWorld();
    try {
      const { seen, copy } = watched(w), { operationId } = (await submit(w, copy, 'first')).body;
      let before;
      seen.after = async () => { await lands(w); before = w.count(); };
      const reply = step.startsWith('a write') ? await submit(w, copy, 'second') : await ask(w, copy, operationId);
      assert.equal(reply.status, status, step);
      assert.equal(w.count(), before, step);
      assert.equal((await submit(w, copy, 'third')).status, 503, step);
    } finally { w.close(); }
  }
});

Deno.test('two requests at one time in one copy, across a move: a check from before the move does not count for the later one', async () => {
  const history = (w, copy) => send(copy, base + 'operations', { headers: bearer(w) });
  const decide = (w, copy, operationId) => passkey(copy, 'decision/begin', { operationId, purpose: 'confirm' });
  const asks = { history, submit: (w, copy) => submit(w, copy, 'second'), decide };
  const turns = () => new Promise(done => setTimeout(done, 20));
  for (const [first, early] of Object.entries(asks)) for (const [second, late] of Object.entries(asks)) {
    // The answer to the check of the later request comes before the one of the early request, or after it.
    for (const lastAnswer of ['early', 'late']) {
      const w = await mountWorld(), when = `${first} then ${second}, the ${lastAnswer} check answers last`;
      try {
        const { seen, copy } = watched(w), { operationId } = (await submit(w, copy, 'first')).body;
        // Hold the answer to the next read of the writer row. The read itself is done.
        const hold = () => {
          const held = {};
          held.done = new Promise(done => { held.reached = done; });
          held.open = new Promise(done => { held.release = done; });
          seen.after = () => { held.reached(); return held.open; };
          return held;
        };
        const a = hold(), one = early(w, copy, operationId);
        await a.done;
        await move(w);
        const before = w.count(), b = lastAnswer === 'late' ? hold() : null, two = late(w, copy, operationId);
        let answered = false;
        two.then(() => { answered = true; });
        await turns();
        assert.equal(answered, !b, when + ': the later request has a check of its own');
        a.release();
        await turns();
        b?.release();
        assert.deepEqual([(await one).status, (await two).status], [503, 503], when);
        assert.equal(w.count(), before, when);
      } finally { w.close(); }
    }
  }
});

Deno.test('a move that lands during decision/finish changes no row of the two stores, and the next request gets 503', async () => {
  // The pause, or the whole move, lands before each request to the store in turn, from the first one to the one
  // after the last. After the whole move, other rules of the store refuse too. At the pause, only the writer rule does.
  for (const part of ['the pause', 'the whole move']) {
    const ends = [];
    for (let at = 0, reached = true; reached; at++) {
      const w = await mountWorld(), steps = await realMove(w);
      try {
        let calls = -1, moved = null;
        const step = async () => {
          if (calls < 0 || calls++ !== at) return;
          // A test change that runs stops the pause, so there the move does not land.
          try { await steps.pause(); } catch (error) { moved = error.code; return; }
          if (part === 'the whole move') await steps.end();
          moved = steps.rows();
        };
        const driver = { work: w.driver.work, read: async statement => { await step(); return w.driver.read(statement); },
          atomic: async statements => { await step(); return w.driver.atomic(statements); } };
        const createStore = serviceStore({ storeId: identity.storeId, generation: '1' });
        const copy = { origin: hosted, handle: bunnyHost({ origin: hosted, writes: ON, environmentNames: [], driver, createStore }) };
        const device = await registered(w, copy), { operationId } = (await submit(w, copy)).body, purpose = 'confirm';
        const begun = (await passkey(copy, 'decision/begin', { operationId, purpose })).body;
        const signed = { operationId, purpose, nonce: begun.nonce, ...await device.get(begun.options) };
        calls = 0;
        const reply = await passkey(copy, 'decision/finish', signed);
        reached = calls > at;
        calls = -1;
        const state = () => w.db.prepare('SELECT state FROM operations WHERE id = ?').get(operationId).state;
        if (!reached || moved === 'busy') {
          assert.deepEqual([reply.status, reply.body.state, state()], [200, 'completed', 'completed'], 'no move at ' + at);
        } else {
          const done = reply.status === 200;
          assert.ok(done || [403, 503].includes(reply.status), at + ': ' + reply.status);
          assert.equal(steps.rows(), moved, part + ' at ' + at);
          // The copy has it as cancelled. The old store keeps it as it was at the pause.
          assert.equal(state(), done ? 'completed' : 'queued', part + ' at ' + at);
          const next = await passkey(copy, 'decision/finish', signed);
          assert.deepEqual([next.status, next.body], [503, { error: { kind: 'unavailable' } }], part + ' at ' + at);
          assert.equal(steps.rows(), moved, 'the request after ' + part + ' at ' + at);
        }
        ends.push(!reached ? 'none' : moved === 'busy' ? 'busy' : reply.status);
      } finally { steps.close(); w.close(); }
    }
    // Each part of the request was reached: the check, the reads, the decision and the end of the test change.
    assert.equal(ends[0], 503, part + ': ' + ends.join());
    for (const end of [403, 'busy', 'none']) assert.ok(ends.includes(end), part + ': ' + ends.join());
  }
});

Deno.test('a hosted service with a store and no check of it is not built', async () => {
  const w = await mountWorld();
  try {
    const health = '/api/v1/health', env = { PF_MANAGEMENT_ORIGIN: hosted, PF_MANAGEMENT_WRITES: ON };
    const { ready: _, ...bare } = serviceStore({ storeId: identity.storeId, generation: '1' })(w.driver);
    const workerOf = (adapters, own) => ({ origin: hosted, handle: request => own
      ? cloudflareHost().fetch(request, { ...env, CONTROLLER: adapters })
      : cloudflareHost({ createDriver: () => w.driver, createStore: () => adapters }).fetch(request, { ...env, DB: {} }) });
    const bunnyOf = (adapters, own) => ({ origin: hosted, handle: bunnyHost({ origin: hosted, writes: ON, environmentNames: [],
      ...own ? adapters : { driver: w.driver, createStore: () => adapters } }) });
    const good = async copy => {
      assert.equal((await send(copy, health)).status, 200);
      assert.equal((await send(copy, base + 'operations', { headers: bearer(w) })).status, 200);
    };
    for (const own of [true, false]) {
      for (const ready of [undefined, null, true, 'none', '', ...own ? [] : [SELF_CHECKED]]) {
        const adapters = { ...bare, ready }, message = `${own ? 'private adapters' : 'createStore'}, ready: ${ready}`;
        // The reply names no cause. The log has one line for each refusal, always the same text.
        const lines = [], { error } = console;
        console.error = (...input) => { lines.push(input); };
        try {
          for (const path of [health, base + 'operations']) {
            assert.deepEqual(await send(workerOf(adapters, own), path), { status: 503, body: { error: { kind: 'unavailable' } } }, message);
          }
          assert.throws(() => bunnyOf(adapters, own), /store_check_missing/, message);
        } finally { console.error = error; }
        assert.deepEqual(lines, Array(3).fill(['pagefeather management: store_check_missing']), message);
      }
      for (const of of [workerOf, bunnyOf]) {
        await good(of({ ...bare, async ready() {} }, own));
        // The check that the adapters bring is the one that runs.
        const refused = of({ ...bare, async ready() { throw new Error('moved'); } }, own);
        assert.equal((await send(refused, base + 'operations', { headers: bearer(w) })).status, 503);
      }
    }
    // Private adapters say in one word that they check their store themselves.
    for (const of of [workerOf, bunnyOf]) await good(of({ ...bare, ready: SELF_CHECKED }, true));
  } finally { w.close(); }
});

Deno.test('bunny: private adapters with auth do not go together with a store of the service', async () => {
  const w = await mountWorld();
  try {
    const store = serviceStore({ storeId: identity.storeId, generation: '1' }), { ready, ...bare } = store(w.driver);
    const make = config => bunnyHost({ origin: hosted, writes: ON, environmentNames: [], ...config });
    for (const own of [{ ...bare, ready: SELF_CHECKED }, { ...bare, ready }]) {
      for (const more of [{ driver: w.driver }, { createStore: () => ({}) }, { driver: w.driver, createStore: () => ({}) },
        { driver: w.driver, createStore: store }]) {
        assert.throws(() => make({ ...own, ...more }), /two_stores/, String(own.ready) + ' ' + Object.keys(more));
      }
      // The control: each one alone answers.
      for (const config of [own, { driver: w.driver, createStore: store }]) {
        assert.equal((await send({ origin: hosted, handle: make(config) }, base + 'operations', { headers: bearer(w) })).status, 200);
      }
    }
  } finally { w.close(); }
});

Deno.test('a check that failed once is done again for the next request', async () => {
  const w = await mountWorld();
  try {
    const { seen, copy } = watched(w);
    assert.equal((await submit(w, copy, 'first')).status, 201);
    seen.after = () => { throw new Error('no answer'); };
    assert.equal((await submit(w, copy, 'second')).status, 503);
    assert.equal((await submit(w, copy, 'second')).status, 201);
    // The same for a caller that uses the store and does not call ready.
    let down = true;
    const store = serviceStore({ storeId: identity.storeId, generation: '1' })({ ...w.driver,
      read: statement => down ? Promise.reject(new Error('no answer')) : w.driver.read(statement) });
    await assert.rejects(store.enrollments.get('t', 's'), /no answer/);
    down = false;
    assert.equal((await store.enrollments.get('t', 's')).state, 'active');
  } finally { w.close(); }
});

Deno.test('the local service that runs answers 503 after a move of its store', async () => {
  const dir = await Deno.makeTempDir(), path = dir + '/management.db', w = await mountWorld(path);
  const listener = Deno.listen({ hostname: '127.0.0.1', port: 0 }), { port } = listener.addr;
  listener.close();
  const child = new Deno.Command(Deno.execPath(), { args: ['run', '--no-prompt', '--allow-read', '--allow-write=' + dir,
    '--allow-net=127.0.0.1:' + port, '--allow-env', new URL('./serve.mjs', import.meta.url).pathname], clearEnv: true,
  stdout: 'null', stderr: 'null', env: { PF_MANAGEMENT_SQLITE: path, PF_MANAGEMENT_PORT: String(port),
    PF_MANAGEMENT_STORE_ID: identity.storeId, PF_MANAGEMENT_GENERATION: '1' } }).spawn();
  try {
    const read = async () => {
      const reply = await fetch(`http://127.0.0.1:${port}${base}operations`, { headers: bearer(w), signal: AbortSignal.timeout(5000) });
      await reply.body.cancel();
      return reply.status;
    };
    let status;
    for (let turn = 0; turn < 100 && status === undefined; turn++) {
      try { status = await read(); } catch { await new Promise(done => setTimeout(done, 100)); }
    }
    assert.equal(status, 200, 'the control');
    await move(w);
    assert.equal(await read(), 503);
  } finally {
    try { child.kill(); } catch { /* it ended */ }
    await child.status;
    w.close();
    await Deno.remove(dir, { recursive: true });
  }
});
