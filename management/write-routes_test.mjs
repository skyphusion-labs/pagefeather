// The write routes and the end of a test change (#3234), on a real store in memory.
// The provider hosts are simulated. No case here uses a provider.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { actions, requiredAction } from './actions.mjs';
import { issueToken } from './auth.mjs';
import { edgeHandler } from './edge.mjs';
import { testStore } from './fixtures/store-v2.mjs';
import { serveBunny } from './hosts/bunny.mjs';
import { cloudflareHost } from './hosts/cloudflare.mjs';
import { SELF_CHECKED, parseOrigin } from './hosts/guard.mjs';
import { serviceStore } from './hosts/store.mjs';
import { localHandler, localWriteStore } from './hosts/local.mjs';
import { managementHandler, openapi } from './http.mjs';
import { operationStore } from './operations.mjs';
import { sqliteDriver, sqliteStore } from './sqlite.mjs';
import { StoreError, WORK } from './store-driver.mjs';
import { MAX_QUEUED_PER_PERSON, managementStore, newClaimId } from './store.mjs';
import { completeTestChange } from './test-change.mjs';
import { MAX_COMMAND_BYTES, TEST_CHANGE_TTL, acceptedCommands } from './write-routes.mjs';

const identity = { storeId: 'test-store', generation: 1 };
const command = '{"command":"test-change"}';
const scope = { tenant: 't', site: 's' };
const base = '/api/v1/tenants/t/sites/s/operations';

async function setup(run) {
  const auth = sqliteStore(':memory:');
  try {
    const { store, tokens } = await testStore(auth.db, { tenant: 't', sites: ['s', 's2', 'bare'], people: {
      dev: [['s', actions.testChange], ['s2', actions.testChange], ['bare', actions.testChange], ['s', actions.write]],
      lead: [['s', actions.testChange]], peer: [['s2', actions.testChange]], reader: [['s', actions.operationsRead]],
      writer: [['s', actions.write], ['s', actions.packagesWrite], ['s', actions.approve]],
    } });
    const set = async (kind, input) => assert.equal((await store[kind].set({ claimId: newClaimId(), actor: 'test', ...scope, ...input })).kind, 'won');
    for (const site of ['s', 's2']) {
      await set('enrollments', { site, adminOrigin: 'https://wp.example', state: 'active', expectedRevision: 0 });
      await set('policies', { site, selfConfirm: true, expectedRevision: 0 });
    }
    const db = auth.db;
    const f = { auth, db, store, tokens, driver: sqliteDriver(db), using: driver => managementStore(driver, identity),
      suspend: () => set('enrollments', { adminOrigin: 'https://wp.example', state: 'suspended', expectedRevision: 1 }),
      count: () => ['operations', 'audit'].map(name => db.prepare('SELECT count(*) AS n FROM ' + name).get().n).join(),
      // What a confirmation by passkey leaves. The store contract tests that step.
      confirm(id) {
        const claim = newClaimId();
        db.prepare("INSERT INTO audit (claim_id, tenant, site, event, subject, actor, at, digest) VALUES (?, 't', 's', 'operation.confirm', ?, 'passkey:x', 0, 'x')").run(claim, id);
        db.prepare("UPDATE operations SET state = 'running', run_claim = ? WHERE id = ?").run(claim, id);
        return claim;
      },
      handler: (writeStore = store) => managementHandler({ auth, operations: operationStore(db), writeStore }) };
    await run(f);
  } finally { auth.close(); }
}
let keys = 0;
function send(handle, person, path = base, { method = 'POST', headers, origin = 'https://management.example', ...rest } = {}) {
  const submit = method === 'POST' && path.split('?')[0].endsWith('/operations');
  const all = { host: new URL(origin).host, authorization: person && 'Bearer ' + person.token,
    ...(submit ? { 'content-type': 'application/json', 'idempotency-key': 'key-' + ++keys } : {}), ...headers };
  return handle(new Request(origin + path, { method, ...(submit ? { body: command } : {}), ...rest,
    headers: Object.entries(all).filter(([, value]) => value) }));
}
const result = async response => [response.status, await response.json()];
const refusal = async response => { const [status, body] = await result(response); return [status, body.error?.kind]; };
async function submitted(f, person = f.tokens.dev, handle = f.handler()) {
  const [status, body] = await result(await send(handle, person));
  assert.deepEqual([status, body.state], [201, 'queued']);
  return body.operationId;
}
// The reply of the next write is lost. The write itself can be stored or not.
const lost = (f, stored) => f.using({ ...f.driver, async atomic(statements) {
  if (stored) await f.driver.atomic(statements);
  throw new StoreError('unknown');
} });

test('N20: the routes accept one exact text and nothing else', () => setup(async f => {
  assert.deepEqual(acceptedCommands, [command]);
  assert.ok(Object.isFrozen(acceptedCommands));
  for (const text of acceptedCommands) assert.equal(requiredAction(text), null, 'no executor has this command');
  const handle = f.handler(), before = f.count();
  for (const body of ['{"command":"write"}', '{"command":"test","Command":"write"}', '{"command":"test-change","Command":"write"}',
    '{"Command":"test-change"}', '{"command":"Test-Change"}', '{"command":"test-change","command":"test-change"}',
    '{"command":"write","command":"test-change"}', '{"command":"test-change","extra":1}', '{ "command":"test-change"}',
    command + '\n', '\ufeff' + command, '{"command":"test\\u002dchange"}', '["test-change"]', '"test-change"', '',
    '{"command":"restore"}', '{"command":"remove"}', '{"command":"delete_data"}', '{"command":"packages.write"}']) {
    assert.deepEqual(await refusal(await send(handle, f.tokens.dev, base, { body })), [400, 'invalid_request'], body);
  }
  assert.deepEqual(await refusal(await send(handle, f.tokens.dev, base, { body: new Uint8Array([255, 254]) })), [400, 'invalid_request']);
  assert.equal(f.count(), before, 'a refused command stored something');
  const row = await f.store.operations.get('t', 's', await submitted(f));
  assert.deepEqual([row.required_action, row.request, row.principal, row.state], [actions.testChange, command, 'dev', 'queued']);
}));

test('N20: no executor is reachable from the write routes', () => setup(async f => {
  const reach = (file, seen = new Set()) => {
    if (seen.has(file)) return seen;
    seen.add(file);
    const text = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.doesNotMatch(text, /import\(|Deno\.|process\.|fetch\(/, file);
    for (const [, next] of text.matchAll(/\b(?:from|import)\s*['"]([^'"]+)['"]/g)) reach(next, seen);
    return seen;
  };
  // Add a file here only after you make sure that it starts no work.
  const pure = ['./actions.mjs', './history.mjs', './public-result.mjs', './sql-store.mjs', './store-driver.mjs', './store.mjs'];
  assert.deepEqual([...reach('./write-routes.mjs')].sort(), [...pure, './write-routes.mjs'].sort());
  assert.deepEqual([...reach('./test-change.mjs')].sort(), [...pure, './test-change.mjs'].sort());
  // The passkey routes too, which are behind the same switch.
  assert.deepEqual([...reach('./passkeys.mjs')].sort(), [...pure, './passkeys.mjs', './test-change.mjs', './webauthn.mjs'].sort());
  let calls = 0;
  const executor = new Proxy({}, { get: () => () => { calls++; } });
  const handle = edgeHandler({ auth: f.auth, operations: operationStore(f.db), executor, revision: 'a'.repeat(40), writeStore: f.store });
  const id = await submitted(f, f.tokens.dev, handle);
  f.confirm(id);
  assert.equal((await completeTestChange(f.store, { ...scope, operationId: id })).kind, 'completed');
  await send(handle, f.tokens.dev, base + '/' + id, { method: 'GET' });
  await send(handle, f.tokens.dev, base + '/' + await submitted(f, f.tokens.dev, handle) + '/cancel');
  assert.equal(calls, 0);
}));

const sdk = { net: { http: { serve: handler => handler } } };
const loopback = 'http://127.0.0.1:8080', hosted = 'https://management.example';
const checkedStore = serviceStore({ storeId: identity.storeId, generation: '1' });
const hosts = {
  local: (f, value) => [loopback, localHandler({ origin: parseOrigin(loopback, { localPort: 8080 }), auth: f.auth,
    operations: operationStore(f.db), writeStore: localWriteStore(f.db, name => ({ PF_MANAGEMENT_WRITES: value,
      PF_MANAGEMENT_STORE_ID: identity.storeId, PF_MANAGEMENT_GENERATION: '1' })[name]) })],
  cloudflare(f, value) {
    const host = cloudflareHost({ createDriver: binding => binding, createStore: checkedStore });
    return [hosted, request => host.fetch(request, { DB: f.driver, PF_MANAGEMENT_ORIGIN: hosted, PF_MANAGEMENT_WRITES: value })];
  },
  'cloudflare with private adapters'(f, value) {
    const host = cloudflareHost(), CONTROLLER = { ...checkedStore(f.driver), writeStore: f.store };
    return [hosted, async request => {
      // The same adapters with the switch on must not leave the routes on.
      await host.fetch(new Request(hosted + '/api/v1/health'), { CONTROLLER, PF_MANAGEMENT_ORIGIN: hosted, PF_MANAGEMENT_WRITES: 'test-change' });
      return host.fetch(request, { CONTROLLER, PF_MANAGEMENT_ORIGIN: hosted, PF_MANAGEMENT_WRITES: value });
    }];
  },
  bunny: (f, value) => [hosted, serveBunny(sdk, { origin: hosted, environmentNames: [], driver: f.driver, createStore: checkedStore, writes: value })],
  'bunny with private adapters': (f, value) =>
    [hosted, serveBunny(sdk, { origin: hosted, environmentNames: [], ...checkedStore(f.driver), writeStore: f.store, writes: value })],
};
for (const [name, make] of Object.entries(hosts)) {
  test('simulated ' + name + ': N21 only the exact word turns the write routes on', () => setup(async f => {
    const spec = async (origin, handle) => (await handle(new Request(origin + '/api/v1/openapi.json', { headers: { host: new URL(origin).host } }))).json();
    const before = f.count();
    for (const value of [undefined, '', 'true', '1', 'on', 'yes', 'Test-Change', 'TEST-CHANGE', ' test-change', 'test-change ',
      'test-change,write', 'test_change', true, ['test-change']]) {
      const [origin, handle] = make(f, value);
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        for (const path of [base, base + '/' + newClaimId() + '/cancel']) {
          assert.deepEqual(await refusal(await send(handle, f.tokens.dev, path, { method, origin })), [404, 'not_found'],
            String(value) + ' ' + method + ' ' + path);
        }
      }
      assert.deepEqual(await refusal(await send(handle, f.tokens.dev, base + '/x', { method: 'GET', origin })), [403, 'forbidden']);
      assert.deepEqual(await spec(origin, handle), openapi());
    }
    assert.equal(f.count(), before);
    const [origin, handle] = make(f, 'test-change');
    const [status, { operationId }] = await result(await send(handle, f.tokens.dev, base, { origin }));
    assert.equal(status, 201);
    assert.equal((await send(handle, f.tokens.dev, base + '/' + operationId + '/cancel', { origin })).status, 200);
    assert.deepEqual(await spec(origin, handle), openapi({ writes: true }));
  }));
}

test('simulated: hosts without the whole store contract refuse a submission', () => setup(async f => {
  const reads = { auth: f.auth, operations: operationStore(f.db), ready: SELF_CHECKED };
  const cloudflare = cloudflareHost();
  const on = { PF_MANAGEMENT_ORIGIN: hosted, PF_MANAGEMENT_WRITES: 'test-change' };
  for (const handle of [request => cloudflare.fetch(request, { ...on, DB: {} }), request => cloudflare.fetch(request, { ...on, CONTROLLER: reads }),
    serveBunny(sdk, { origin: hosted, environmentNames: [], writes: 'test-change' }), serveBunny(sdk, { origin: hosted, environmentNames: [], writes: 'test-change', ...reads })]) {
    assert.deepEqual(await refusal(await send(handle, f.tokens.dev)), [503, 'store_unavailable']);
  }
}));

test('N4: the local host takes its store ID and generation from the configuration', () => setup(async f => {
  const make = extra => localWriteStore(f.db, name => ({ PF_MANAGEMENT_WRITES: 'test-change', PF_MANAGEMENT_STORE_ID: 'test-store',
    PF_MANAGEMENT_GENERATION: '1', ...extra })[name]);
  assert.equal(localWriteStore(f.db, () => { throw new Error('no access'); }), undefined);
  for (const extra of [{ PF_MANAGEMENT_STORE_ID: undefined }, { PF_MANAGEMENT_STORE_ID: '' }, { PF_MANAGEMENT_GENERATION: undefined },
    ...['', '0', '-1', '1.5', '01', 'one'].map(value => ({ PF_MANAGEMENT_GENERATION: value }))]) {
    assert.throws(() => make(extra), /need PF_MANAGEMENT_STORE_ID and PF_MANAGEMENT_GENERATION/, JSON.stringify(extra));
  }
  const before = f.count();
  for (const extra of [{ PF_MANAGEMENT_GENERATION: '2' }, { PF_MANAGEMENT_STORE_ID: 'other' }]) {
    assert.deepEqual(await refusal(await send(f.handler(make(extra)), f.tokens.dev)), [409, 'refused']);
  }
  assert.equal(f.count(), before);
  await submitted(f, f.tokens.dev, f.handler(make({})));
}));

test('N22: a submission has one reply for each refusal, and stores nothing', () => setup(async f => {
  const handle = f.handler(), { dev, reader, writer } = f.tokens, before = f.count();
  const at = (tenant, site) => '/api/v1/tenants/' + tenant + '/sites/' + site + '/operations';
  const cases = [
    ['no token', [401, 'unauthenticated'], null, base],
    ['an unknown token', [401, 'unauthenticated'], issueToken(), base],
    ['a read grant', [403, 'forbidden'], reader, base],
    ['grants for real work', [403, 'forbidden'], writer, base],
    ['another site', [403, 'forbidden'], f.tokens.lead, at('t', 's2')],
    ['another tenant', [403, 'forbidden'], dev, at('u', 's')],
    ['a query', [400, 'invalid_query'], dev, base + '?command=write'],
    ['no content type', [415, 'unsupported_media_type'], dev, base, { headers: { 'content-type': 'text/plain' } }],
    ['a content type with a parameter', [415, 'unsupported_media_type'], dev, base, { headers: { 'content-type': 'application/json; charset=utf-16' } }],
    ['a large body', [413, 'too_large'], dev, base, { body: command + ' '.repeat(MAX_COMMAND_BYTES) }],
    ['no key', [400, 'invalid_idempotency_key'], dev, base, { headers: { 'idempotency-key': '' } }],
    ['a long key', [400, 'invalid_idempotency_key'], dev, base, { headers: { 'idempotency-key': 'k'.repeat(129) } }],
    ['a key with a space', [400, 'invalid_idempotency_key'], dev, base, { headers: { 'idempotency-key': 'a b' } }],
    ['a site with no enrollment', [409, 'refused'], dev, at('t', 'bare')],
  ];
  for (const [name, expected, person, path, options] of cases) {
    assert.deepEqual(await refusal(await send(handle, person, path, options)), expected, name);
  }
  assert.equal(f.count(), before);
  f.db.prepare('UPDATE tokens SET revoked_at = 1 WHERE digest = ?').run(f.tokens.lead.digest);
  assert.deepEqual(await refusal(await send(handle, f.tokens.lead)), [401, 'unauthenticated']);
  await submitted(f);
}));

test('N9: a store with a limit takes the test change, and an unsupported one is not a 503', () => setup(async f => {
  const limited = work => f.using({ ...f.driver, work });
  const before = f.count(), other = { claimId: newClaimId(), ...scope, key: 'other', request: '{"command":"write"}',
    action: actions.write, requesterDigest: f.tokens.dev.digest, ttl: TEST_CHANGE_TTL };
  // The controls: this limit refuses other work, and with no declared limit the store takes nothing.
  assert.equal((await limited(WORK.testChange).operations.submit(other)).kind, 'unsupported');
  assert.deepEqual(await refusal(await send(f.handler(limited(undefined)), f.tokens.dev)), [409, 'unsupported']);
  assert.equal(f.count(), before);
  await submitted(f, f.tokens.dev, f.handler(limited(WORK.testChange)));
}));

test('N22: a body without an end is stopped at the limit', () => setup(async f => {
  let pulled = 0, cancelled = false;
  const body = new ReadableStream({ pull(c) { pulled++; c.enqueue(new Uint8Array(256)); }, cancel() { cancelled = true; } });
  assert.deepEqual(await refusal(await send(f.handler(), f.tokens.dev, base, { body, duplex: 'half' })), [413, 'too_large']);
  assert.ok(cancelled && pulled <= MAX_COMMAND_BYTES / 256 + 3, String(pulled));
}));

test('N22: a person at a limit gets 429, a retry gets its operation, and another person still gets 201', () => setup(async f => {
  const handle = f.handler(), headers = { 'idempotency-key': 'first' }, elsewhere = base.replace('/s/', '/s2/');
  const [, first] = await result(await send(handle, f.tokens.dev, base, { headers }));
  for (let i = 1; i < MAX_QUEUED_PER_PERSON; i++) await submitted(f);
  const before = f.count(), refused = await send(handle, f.tokens.dev, elsewhere);
  const seconds = Number(refused.headers.get('retry-after'));
  assert.ok(Number.isInteger(seconds) && seconds > TEST_CHANGE_TTL / 1000 - 60 && seconds <= TEST_CHANGE_TTL / 1000, String(seconds));
  assert.equal(refused.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await refusal(refused), [429, 'limited']);
  assert.deepEqual(await result(await send(handle, f.tokens.dev, base, { headers })), [200, first]);
  assert.equal(f.count(), before);
  assert.equal((await send(handle, f.tokens.peer, elsewhere)).status, 201);
  assert.equal((await send(handle, f.tokens.dev, base + '/' + first.operationId + '/cancel')).status, 200);
  await submitted(f);
}));

test('test change: a read leaves it running, and the next submission ends it', () => setup(async f => {
  const id = await submitted(f), handle = f.handler();
  f.confirm(id);
  const state = () => f.db.prepare('SELECT state FROM operations WHERE id = ?').get(id).state, before = f.count();
  for (const person of [f.tokens.dev, f.tokens.reader]) {
    for (const path of [base, base + '/' + id, base.replace('operations', 'status')]) await send(handle, person, path, { method: 'GET' });
  }
  assert.deepEqual([state(), f.count()], ['running', before]);
  await submitted(f);
  assert.equal(state(), 'completed');
}));

test('N3: a retry with the same key gives the first operation, also after a lost reply', () => setup(async f => {
  const headers = { 'idempotency-key': 'one' }, go = (handle = f.handler(), person = f.tokens.dev, path = base) =>
    send(handle, person, path, { headers }).then(result);
  assert.deepEqual(await go(f.handler(lost(f, false))), [503, { error: { kind: 'store_unavailable' } }]);
  const [status, first] = await go(f.handler(lost(f, true)));
  assert.equal(status, 201, 'the read by claim ID finds the stored operation');
  assert.deepEqual(await go(), [200, first]);
  assert.equal((await go(f.handler(), f.tokens.lead))[0], 201, 'another person has other keys');
  assert.deepEqual(await go(f.handler(), f.tokens.dev, base.replace('/s/', '/s2/')), [409, { error: { kind: 'conflict' } }]);
  await f.suspend();
  assert.deepEqual(await go(), [200, first], 'a retry after a suspension');
  assert.deepEqual(await refusal(await send(f.handler(), f.tokens.dev)), [409, 'refused'], 'new work after a suspension');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM operations').get().n, 2);
}));

test('N3: the service makes each claim ID, and never takes one from a request', () => setup(async f => {
  const handle = f.handler(), sent = newClaimId();
  const headers = { 'idempotency-key': sent, 'claim-id': sent, 'x-claim-id': sent, 'x-request-id': sent };
  const claims = () => f.db.prepare('SELECT claim_id FROM audit').all().map(row => row.claim_id);
  const before = claims();
  const [status, { operationId }] = await result(await send(handle, f.tokens.dev, base, { headers }));
  assert.equal(status, 201);
  assert.equal((await send(handle, f.tokens.dev, base + '/' + operationId + '/cancel', { headers })).status, 200);
  const made = claims().filter(claim => !before.includes(claim));
  assert.equal(new Set(made).size, 2, 'one claim ID for each write');
  assert.ok(made.includes(operationId) && !made.includes(sent));
  // The two other places for input accept no extra member.
  const count = f.count();
  assert.deepEqual(await refusal(await send(handle, f.tokens.dev, base + '?claimId=' + sent)), [400, 'invalid_query']);
  assert.deepEqual(await refusal(await send(handle, f.tokens.dev, base,
    { body: JSON.stringify({ command: 'test-change', claimId: sent }) })), [400, 'invalid_request']);
  assert.equal(f.count(), count);
}));

test('N22: a read gives a requester their own test change only', () => setup(async f => {
  const handle = f.handler(), id = await submitted(f);
  const read = (person, target = id, use = handle) => send(use, person, base + '/' + target, { method: 'GET' }).then(result);
  const missing = [404, { error: { kind: 'not_found' } }];
  assert.deepEqual((await read(f.tokens.dev)).map(value => value.state ?? value), [200, 'queued']);
  assert.equal((await read(f.tokens.reader))[0], 200);
  assert.deepEqual(await read(f.tokens.lead), missing);
  assert.deepEqual(await read(f.tokens.lead, newClaimId()), missing);
  assert.equal((await read(f.tokens.writer))[0], 403);
  assert.equal((await read(null))[0], 401);
  assert.equal((await read(f.tokens.dev, id, managementHandler({ auth: f.auth, operations: operationStore(f.db) })))[0], 403);
  assert.equal((await send(handle, f.tokens.dev, base, { method: 'GET' })).status, 403, 'the list needs the read grant');
  const other = newClaimId();
  assert.equal((await f.store.operations.submit({ claimId: other, ...scope, key: 'w', request: '{"command":"write"}',
    action: actions.write, requesterDigest: f.tokens.dev.digest, ttl: 60000 })).kind, 'won');
  assert.deepEqual(await read(f.tokens.dev, other), missing, 'their own work of another kind');
  assert.deepEqual(await refusal(await send(handle, f.tokens.dev, base + '/' + other + '/cancel')), [404, 'not_found']);
}));

test('N22: a cancel stops only queued work of the same person', () => setup(async f => {
  const handle = f.handler(), id = await submitted(f);
  const cancel = (person, target = id, options, use = handle) => send(use, person, base + '/' + target + '/cancel', options).then(result);
  const missing = [404, { error: { kind: 'not_found' } }], done = operationId => [200, { operationId, state: 'cancelled' }];
  const before = f.count();
  assert.deepEqual(await cancel(f.tokens.lead), missing);
  assert.deepEqual(await cancel(f.tokens.dev, newClaimId()), missing);
  assert.deepEqual(await cancel(f.tokens.dev, 'not-an-id'), missing);
  assert.equal((await cancel(f.tokens.reader))[0], 403);
  assert.equal((await cancel(null))[0], 401);
  assert.deepEqual(await cancel(f.tokens.dev, id, { body: command }), [400, { error: { kind: 'invalid_request' } }]);
  assert.deepEqual(await refusal(await send(handle, f.tokens.dev, base + '/' + id + '/cancel?x=1')), [400, 'invalid_query']);
  assert.equal(f.count(), before);
  assert.deepEqual(await cancel(f.tokens.dev), done(id));
  const after = f.count();
  assert.deepEqual(await cancel(f.tokens.dev), done(id), 'a retry');
  assert.equal(f.count(), after);
  const running = await submitted(f);
  f.confirm(running);
  assert.deepEqual(await cancel(f.tokens.dev, running), [409, { error: { kind: 'refused' } }]);
  const third = await submitted(f);
  assert.equal((await cancel(f.tokens.dev, third, {}, f.handler(lost(f, false))))[0], 503);
  assert.deepEqual(await cancel(f.tokens.dev, third, {}, f.handler(lost(f, true))), done(third));
}));

test('test change: a lost completion stays running until the helper runs again', () => setup(async f => {
  const id = await submitted(f), target = { ...scope, operationId: id };
  const complete = (store = f.store, change = {}) => completeTestChange(store, { ...target, ...change }).then(value => value.kind);
  const read = async () => { const [, body] = await result(await send(f.handler(), f.tokens.dev, base + '/' + id, { method: 'GET' })); return [body.state, body.result]; };
  assert.equal(await complete(), 'refused', 'not confirmed');
  f.confirm(id);
  const before = f.count();
  assert.equal(await complete(lost(f, false)), 'unknown');
  assert.equal(await complete(f.using({ ...f.driver, async atomic() { throw new StoreError('unavailable'); } })), 'unavailable');
  assert.equal(await complete(f.using({ async read() { throw new StoreError('unavailable'); } })), 'unavailable');
  assert.deepEqual(await read(), ['running', null]);
  assert.deepEqual(await read(), ['running', null]);
  assert.equal(f.count(), before, 'a read stored something');
  await f.suspend();
  assert.deepEqual(await Promise.all([complete(), complete()]), ['completed', 'completed']);
  assert.equal(await complete(), 'completed');
  assert.deepEqual(await read(), ['completed', { code: 0, ok: true }]);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM audit WHERE actor = 'service:test-change'").get().n, 1);
  assert.equal(await complete(f.store, { operationId: newClaimId() }), 'refused');
  assert.equal(await complete(f.store, { site: 's2' }), 'refused');
}));

test('test change: the helper does not try to end other work', () => setup(async f => {
  const id = newClaimId();
  assert.equal((await f.store.operations.submit({ claimId: id, ...scope, key: 'w', request: '{"command":"write"}',
    action: actions.write, requesterDigest: f.tokens.dev.digest, ttl: 60000 })).kind, 'won');
  f.confirm(id);
  let writes = 0;
  const store = f.using({ ...f.driver, atomic: s => { writes++; return f.driver.atomic(s); } });
  assert.deepEqual(await completeTestChange(store, { ...scope, operationId: id }), { kind: 'refused' });
  assert.equal(writes, 0);
}));

test('test change: a completion with a stored but lost reply is completed', () => setup(async f => {
  const id = await submitted(f);
  f.confirm(id);
  assert.deepEqual(await completeTestChange(lost(f, true), { ...scope, operationId: id }), { kind: 'completed' });
}));

test('the document of the write routes names the one command', () => {
  const { paths } = openapi({ writes: true });
  assert.equal(Object.keys(paths).length, 6);
  const { post, get } = paths['/api/v1/tenants/{tenant}/sites/{site}/operations'];
  assert.ok(get);
  assert.deepEqual(post.requestBody.content['application/json'].schema.enum, [{ command: 'test-change' }]);
  assert.deepEqual(post.parameters.map(item => item.name), ['tenant', 'site', 'Idempotency-Key']);
  assert.ok(Object.values(openapi().paths).every(item => Object.keys(item).join() === 'get'));
});
