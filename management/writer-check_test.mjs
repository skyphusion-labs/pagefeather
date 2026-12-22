// The writer row is read for each protected request (#4076). A state move changes that row while copies of the old
// service can still run. Everything here is simulated, on SQLite: the local host, and
// each provider host with its shipped driver.
import assert from 'node:assert/strict';
import { d1Driver } from './d1-driver.mjs';
import { bunnyHost } from './hosts/bunny.mjs';
import { bunnyStore } from './hosts/bunny-store.mjs';
import { cloudflareHost } from './hosts/cloudflare.mjs';
import { parseOrigin } from './hosts/guard.mjs';
import { localHandler, localWriteStore } from './hosts/local.mjs';
import { serviceStore, verifyWriter } from './hosts/store.mjs';
import { fakeD1, fakePipeline } from './fixtures/hosted-databases.mjs';
import { ON, identity, mountWorld, pagePaths } from './fixtures/mount.mjs';
import { sqliteDriver } from './sqlite.mjs';
import { managementStore, newClaimId } from './store.mjs';

const hosted = 'https://manage.example', loopback = 'http://localhost:8787', base = '/api/v1/tenants/t/sites/s/';
const names = { PF_MANAGEMENT_STORE_ID: identity.storeId, PF_MANAGEMENT_GENERATION: '1', PF_MANAGEMENT_WRITES: ON,
  PF_MANAGEMENT_ORIGIN: hosted };

// One running copy: what it keeps, it keeps for all requests of the test.
const copies = {
  local(w) {
    return { origin: loopback, handle: localHandler({ origin: parseOrigin(loopback, { localPort: 8787 }), auth: w.auth,
      operations: w.store.operations, writeStore: localWriteStore(w.db, name => names[name]),
      ready: () => verifyWriter(sqliteDriver(w.db), identity) }) };
  },
  cloudflare(w) {
    const host = cloudflareHost({ createDriver: d1Driver }), env = { ...names, DB: fakeD1(w.db) };
    return { origin: hosted, handle: request => host.fetch(request, env) };
  },
  bunny(w) {
    const values = { ...names, PF_MANAGEMENT_DB_URL: 'libsql://test.lite.bunnydb.net', PF_MANAGEMENT_DB_TOKEN: 'database-token' };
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

  Deno.test(kind + ': a cold copy of an old service answers 503 on each protected route', async () => {
    const w = await mountWorld();
    try {
      const copy = make(w);
      await move(w);
      await refuses(w, copy, id, 'first requests after the move');
    } finally { w.close(); }
  });
}

// A hosted copy on a driver that notes each statement. after runs once, right after the next read of the writer row.
function watched(w) {
  const seen = { reads: [], after: null }, isWriter = sql => sql.startsWith('SELECT store_id, generation, phase FROM writer_authority');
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

Deno.test('each protected request reads the writer row once, and the version and the schema only the first time', async () => {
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
