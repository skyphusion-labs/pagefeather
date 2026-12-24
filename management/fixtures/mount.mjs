// The cases of the one switch (#3926). Each host runs these same cases, and so
// does a built bundle that can take a store:
//   mountCases[name](world, make)
// make(value) gives { origin, handle } for one value of the switch.
import assert from 'node:assert/strict';
import { actions } from '../actions.mjs';
import { issueToken } from '../auth.mjs';
import { passkeyRoutes } from '../passkeys.mjs';
import { sqliteDriver, sqliteStore } from '../sqlite.mjs';
import { StoreError } from '../store-driver.mjs';
import { managementStore, newClaimId } from '../store.mjs';
import { authenticator } from './authenticator.mjs';
import { testStore } from './store-v2.mjs';

export const ON = 'test-change', identity = { storeId: 'test-store', generation: 1 };
const scope = { tenant: 't', site: 's' }, base = '/api/v1/tenants/t/sites/s/';
export const pagePaths = ['/passkeys/register/t/s', '/changes/t/s/01234567-89ab-cdef-0123-456789abcdef',
  ...['style.css', 'ui.js', 'register.js', 'confirm.js'].map(name => '/assets/pages/' + name)];
const passkeyPaths = passkeyRoutes.map(route => route.path.replace('{tenant}', 't').replace('{site}', 's'));
const writePaths = [base + 'operations', base + 'operations/01234567-89ab-cdef-0123-456789abcdef/cancel'];

const won = async promise => assert.equal((await promise).kind, 'won');

// One enrolled site, and one person who can ask for and confirm a test change.
export async function mountWorld(path = ':memory:') {
  const auth = sqliteStore(path), db = auth.db;
  const { store, tokens } = await testStore(db, { tenant: 't', sites: ['s'],
    people: { dev: [['s', actions.testChange], ['s', actions.packagesWrite], ['s', actions.operationsRead]] } });
  const by = input => ({ claimId: newClaimId(), actor: 'test', ...scope, ...input });
  await won(store.enrollments.set(by({ adminOrigin: 'https://wp.example', state: 'active', expectedRevision: 0 })));
  await won(store.policies.set(by({ selfConfirm: true, expectedRevision: 0 })));
  const driver = sqliteDriver(db);
  return { auth, db, driver, store, person: tokens.dev, by, close: () => auth.close(),
    using: other => managementStore(other, identity),
    // A driver as one with a write constant that is false: it reads, and it takes no write.
    readOnly: { work: driver.work, read: statement => driver.read(statement), async atomic() { throw new StoreError('unavailable'); } },
    count: () => ['operations', 'audit', 'challenges', 'passkeys'].map(name =>
      db.prepare('SELECT count(*) AS n FROM ' + name).get().n).join() };
}

// Each reply of a management path has these, on each host.
function secured(response, message, origin) {
  const header = name => response.headers.get(name);
  assert.equal(header('strict-transport-security'), origin.startsWith('https:') ? 'max-age=31536000' : null, message);
  assert.equal(header('cache-control'), 'private, no-store, no-cache, max-age=0', message);
  assert.equal(header('cdn-cache-control'), 'no-store', message);
  assert.equal(header('surrogate-control'), 'no-store', message);
  assert.equal(header('x-content-type-options'), 'nosniff', message);
  assert.equal(header('referrer-policy'), 'no-referrer', message);
  assert.match(header('content-security-policy') ?? '', /default-src 'none'.*frame-ancestors 'none'/, message);
  for (const name of response.headers.keys()) assert.doesNotMatch(name, /^(set-cookie|access-control-)/, message);
}
async function send({ origin, handle }, path, { method = 'POST', headers = {}, body } = {}) {
  const response = await handle(new Request(origin + path, { method, body,
    headers: { host: new URL(origin).host, ...headers } }));
  secured(response, method + ' ' + path, origin);
  return response;
}
async function json(response, status) {
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  return body;
}
const passkey = (host, step, body) => send(host, base + 'passkeys/' + step, { body: JSON.stringify(body),
  headers: { origin: host.origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' } });
const submit = (w, host, key, body = '{"command":"test-change"}') => send(host, base + 'operations', { body,
  headers: { authorization: 'Bearer ' + w.person.token, 'content-type': 'application/json', 'idempotency-key': key } });
async function link(w) {
  const { token, digest } = issueToken();
  await won(w.store.passkeys.issueLink(w.by({ principal: 'dev', digest, ttl: 60000 })));
  return token;
}
export async function registered(w, host) {
  const device = await authenticator({ rpId: new URL(host.origin).hostname, origin: host.origin }), secret = await link(w);
  const { nonce, options } = await json(await passkey(host, 'registration/begin', { link: secret }), 200);
  const { pendingId, shortCode } = await json(await passkey(host, 'registration/finish',
    { link: secret, nonce, ...await device.create(options) }), 200);
  await won(w.store.passkeys.accept(w.by({ pendingId, code: shortCode })));
  return device;
}
const refusedKind = async (response, status, kind) =>
  assert.deepEqual(await json(response, status), { error: { kind } });

// Values that do not turn the switch on.
export const wrongValues = [undefined, '', 'true', '1', 'on', 'Test-Change', ' test-change', 'test-change ', 'test-change,write', 'packages.write'];

export const mountCases = {
  async 'off or a wrong value gives the same bytes as an unknown path'(w, make) {
    const before = w.count();
    const whole = async (host, path, method) => {
      const response = await send(host, path, { method, body: method === 'POST' ? '{}' : undefined, headers: { origin: host.origin,
        'sec-fetch-site': 'same-origin', 'content-type': 'application/json', authorization: 'Bearer ' + w.person.token } });
      return [response.status, [...response.headers].filter(([name]) => name !== 'date'), await response.text()];
    };
    for (const value of wrongValues) {
      const host = await make(value);
      for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
        const unknown = await whole(host, '/no-such-path', method);
        assert.equal(unknown[0], 404);
        // A GET of the operations is a read route, on and off.
        for (const path of [...pagePaths, ...passkeyPaths, ...method === 'GET' ? [] : writePaths]) {
          assert.deepEqual(await whole(host, path, method), unknown, String(value) + ' ' + method + ' ' + path);
        }
      }
    }
    assert.equal(w.count(), before);
  },

  async 'on, one test change goes from its request to its end, on every route and page'(w, make) {
    const host = await make(ON);
    for (const path of pagePaths) {
      const response = await send(host, path, { method: 'GET' });
      assert.equal(response.status, 200, path);
      assert.match(response.headers.get('content-security-policy'), /script-src 'self'/, path);
      await response.body.cancel();
    }
    const device = await registered(w, host);
    for (const [purpose, end] of [['confirm', 'completed'], ['refuse', 'refused']]) {
      const { operationId } = await json(await submit(w, host, purpose), 201);
      const begun = await json(await passkey(host, 'decision/begin', { operationId, purpose }), 200);
      assert.deepEqual(begun.change.request, { command: 'test-change' });
      const done = await json(await passkey(host, 'decision/finish', { operationId, purpose, nonce: begun.nonce,
        ...await device.get(begun.options) }), 200);
      assert.deepEqual([done.state, done.final], [end, true]);
      const read = await json(await send(host, base + 'operations/' + operationId, { method: 'GET',
        headers: { authorization: 'Bearer ' + w.person.token } }), 200);
      assert.equal(read.state, end);
    }
    const { operationId } = await json(await submit(w, host, 'cancel'), 201);
    await json(await send(host, base + 'operations/' + operationId + '/cancel',
      { headers: { authorization: 'Bearer ' + w.person.token } }), 200);
  },

  async 'on, a command other than the test change is refused'(w, make) {
    const host = await make(ON), device = await registered(w, host);
    // This is work that the store takes from a person with the grant.
    const operationId = newClaimId();
    await won(w.store.operations.submit({ claimId: operationId, ...scope, key: 'packages', changeId: 'packages',
      request: '{"packages":["one"]}', action: actions.packagesWrite, requesterDigest: w.person.digest, ttl: 60000,
      enrollmentRevision: 1, policyRevision: 1 }));
    const { operationId: allowed } = await json(await submit(w, host, 'control'), 201);
    const before = w.count();
    for (const body of ['{"command":"packages.write"}', '{"command":"write"}', '{"packages":["one"]}']) {
      await refusedKind(await submit(w, host, 'other', body), 400, 'invalid_request');
    }
    for (const purpose of ['confirm', 'refuse']) {
      await refusedKind(await passkey(host, 'decision/begin', { operationId, purpose }), 403, 'refused');
    }
    assert.equal(w.count(), before);
    // A valid reply for the control does not decide the other work.
    const begun = await json(await passkey(host, 'decision/begin', { operationId: allowed, purpose: 'confirm' }), 200);
    const signed = { purpose: 'confirm', nonce: begun.nonce, ...await device.get(begun.options) };
    await refusedKind(await passkey(host, 'decision/finish', { operationId, ...signed }), 403, 'refused');
    assert.equal((await w.store.operations.get('t', 's', operationId)).state, 'queued');
    assert.equal((await json(await passkey(host, 'decision/finish', { operationId: allowed, ...signed }), 200)).state, 'completed');
  },

  async 'on, a suspended site takes no new write on any route'(w, make) {
    const host = await make(ON), device = await registered(w, host), secret = await link(w);
    const control = await json(await submit(w, host, 'control'), 201);
    const spare = await json(await submit(w, host, 'spare'), 201);
    const registration = await json(await passkey(host, 'registration/begin', { link: secret }), 200);
    const created = await device.create(registration.options), signed = {};
    for (const purpose of ['confirm', 'refuse']) {
      const { nonce, options } = await json(await passkey(host, 'decision/begin', { operationId: control.operationId, purpose }), 200);
      signed[purpose] = { nonce, ...await device.get(options) };
    }
    await won(w.store.enrollments.set(w.by({ adminOrigin: 'https://wp.example', state: 'suspended', expectedRevision: 1 })));
    const before = w.count();
    await refusedKind(await submit(w, host, 'new'), 409, 'refused');
    await refusedKind(await passkey(host, 'registration/begin', { link: secret }), 403, 'refused');
    await refusedKind(await passkey(host, 'registration/finish', { link: secret, nonce: registration.nonce, ...created }), 403, 'refused');
    for (const purpose of ['confirm', 'refuse']) {
      const input = { operationId: control.operationId, purpose };
      await refusedKind(await passkey(host, 'decision/begin', input), 403, 'refused');
      await refusedKind(await passkey(host, 'decision/finish', { ...input, ...signed[purpose] }), 403, 'refused');
    }
    assert.equal(w.count(), before);
    assert.equal((await w.store.operations.get('t', 's', control.operationId)).state, 'queued');
    // A cancel only takes work away, so it stays.
    await json(await send(host, base + 'operations/' + spare.operationId + '/cancel',
      { headers: { authorization: 'Bearer ' + w.person.token } }), 200);
  },

  async 'on, a store adapter that takes no write stays without writes'(w, make) {
    // Each write starts on a host that takes writes, so only the driver can refuse its end.
    const open = await make(ON), device = await registered(w, open), secret = await link(w);
    const control = await json(await submit(w, open, 'control'), 201);
    const registration = await json(await passkey(open, 'registration/begin', { link: secret }), 200);
    const created = await device.create(registration.options), signed = {};
    for (const purpose of ['confirm', 'refuse']) {
      const { nonce, options } = await json(await passkey(open, 'decision/begin', { operationId: control.operationId, purpose }), 200);
      signed[purpose] = { nonce, ...await device.get(options) };
    }
    const before = w.count(), host = await make(ON, w.readOnly);
    assert.equal((await send(host, pagePaths[0], { method: 'GET' })).status, 200);
    await refusedKind(await submit(w, host, 'new'), 503, 'store_unavailable');
    await refusedKind(await send(host, base + 'operations/' + control.operationId + '/cancel',
      { headers: { authorization: 'Bearer ' + w.person.token } }), 503, 'store_unavailable');
    await refusedKind(await passkey(host, 'registration/begin', { link: secret }), 503, 'unavailable');
    await refusedKind(await passkey(host, 'registration/finish', { link: secret, nonce: registration.nonce, ...created }), 503, 'unavailable');
    for (const purpose of ['confirm', 'refuse']) {
      const input = { operationId: control.operationId, purpose };
      await refusedKind(await passkey(host, 'decision/begin', input), 503, 'unavailable');
      await refusedKind(await passkey(host, 'decision/finish', { ...input, ...signed[purpose] }), 503, 'unavailable');
    }
    assert.equal(w.count(), before);
    assert.equal((await w.store.operations.get('t', 's', control.operationId)).state, 'queued');
    // The same replies are good where the driver takes writes.
    assert.equal((await json(await passkey(open, 'decision/finish', { operationId: control.operationId, purpose: 'confirm',
      ...signed.confirm }), 200)).state, 'completed');
  },
};
