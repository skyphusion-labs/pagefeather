import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bunnyHost } from './hosts/bunny.mjs';
import { cloudflareHost } from './hosts/cloudflare.mjs';
import { WRITES_ON, WRITES_VAR, parseOrigin } from './hosts/guard.mjs';
import { managementHandler, openapi } from './http.mjs';
import { origin, passkeyCases, post, rpId } from './fixtures/passkeys-contract.mjs';
import { adminHostAllowed, deriveChallenge, passkeyFlow, passkeyPurposes, passkeyRoutes } from './passkeys.mjs';
import { migrateStore } from './schema.mjs';
import { sqliteDriver } from './sqlite.mjs';
import { schemaText } from './store-contract.mjs';

async function local(run) {
  const dir = mkdtempSync(join(tmpdir(), 'pf-passkeys-'));
  const databases = [];
  const reopen = async () => { databases.push(new DatabaseSync(join(dir, 'store.sqlite'))); return sqliteDriver(databases.at(-1)); };
  try {
    const driver = await reopen();
    await migrateStore(driver, schemaText);
    await run({ driver, reopen });
  } finally {
    for (const db of databases) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
for (const [name, run] of Object.entries(passkeyCases)) test('local SQLite: ' + name, () => local(run));

test('N18: the RP ID is the full host of the origin', () => {
  const make = (from, id) => () => passkeyFlow({ store: {}, origin: from, rpId: id });
  make(origin, rpId)();
  make('http://localhost:8787', 'localhost')();
  for (const [from, id] of [[origin, 'example'], [origin, 'a.manage.example'], [origin, null], [origin, undefined],
    [origin + '/', rpId], ['http://manage.example', rpId], ['http://127.0.0.1:8787', null]]) {
    assert.throws(make(from, id), /full host/, from + ' ' + id);
  }
  for (const [admin, allowed] of [['https://wp.example', true], ['https://example', true], ['https://xmanage.example', true],
    [origin, false], ['https://manage.example:8443', false], ['https://a.b.manage.example', false]]) {
    assert.equal(adminHostAllowed(admin, rpId), allowed, admin);
  }
});

test('N23: each part of the record changes the challenge', async () => {
  const parts = ['n', 'confirm', 't', 's', 'op', 'digest', 1, 1];
  const good = await deriveChallenge(...parts);
  assert.match(good, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(await deriveChallenge(...parts), good);
  for (let i = 0; i < parts.length; i++) {
    assert.notEqual(await deriveChallenge(...parts.with(i, typeof parts[i] === 'number' ? 2 : 'x')), good, 'part ' + i);
  }
  // Parts do not run together.
  assert.notEqual(await deriveChallenge('n', 'confirm', 'ab', 'c'), await deriveChallenge('n', 'confirm', 'a', 'bc'));
});

// The checks in front of the flow. A request that fails one never reaches it.
const link = 'A'.repeat(43);
const recorder = () => {
  const calls = [];
  return { calls, origin, beginRegistration: async input => { calls.push(input); return { kind: 'ok', nonce: 'n' }; } };
};
const kindOf = async response => [response.status, (await response.json()).error?.kind];
test('N18 N23: each route refuses a wrong request before the flow', async () => {
  const flow = recorder(), send = (change, body = { link }) => post(flow, 'registration/begin', body, change);
  const refusals = [
    [400, 'invalid_request', { headers: { authorization: 'Bearer x' } }],
    [400, 'invalid_request', { headers: { authorization: '' } }],
    [400, 'invalid_request', { search: '?return=https://evil.example' }],
    ...['same-site', 'cross-site', 'none', 'Same-Origin', 'same-origin, same-origin', '', null]
      .map(value => [403, 'wrong_origin', { headers: { 'sec-fetch-site': value } }]),
    ...['https://evil.example', 'http://manage.example', 'https://manage.example:8443', 'null', '', null]
      .map(value => [403, 'wrong_origin', { headers: { origin: value } }]),
    ...['text/plain', 'application/x-www-form-urlencoded', 'application/json; charset=utf-8', null]
      .map(value => [415, 'unsupported_media_type', { headers: { 'content-type': value } }]),
    [405, 'method_not_allowed', { method: 'GET' }],
    [405, 'method_not_allowed', { method: 'PUT' }],
  ];
  for (const [status, kind, change] of refusals) {
    assert.deepEqual(await kindOf(await send(change)), [status, kind], JSON.stringify(change));
  }
  for (const [status, kind, body] of [
    [413, 'too_large', { link: 'A'.repeat(16384) }], [400, 'invalid_request', ''], [400, 'invalid_request', '{'],
    [400, 'invalid_request', 'null'], [400, 'invalid_request', [link]], [400, 'invalid_request', {}],
    [400, 'invalid_request', { link, tenant: 'u' }], [400, 'invalid_request', { link: [link] }],
    [400, 'invalid_request', { link: null }], [400, 'invalid_request', '{"link":"x","link":"' + link + '"}'],
    [400, 'invalid_request', JSON.stringify({ link }) + ' '], [400, 'invalid_request', Uint8Array.of(0x22, 0xff, 0x22)],
  ]) assert.deepEqual(await kindOf(await send({}, body)), [status, kind], JSON.stringify(body).slice(0, 80));
  assert.equal(flow.calls.length, 0);
  assert.equal((await send({})).status, 200);
  assert.deepEqual(flow.calls, [{ link, tenant: 't', site: 's' }]);
  // Every route has the same checks.
  for (const { path } of passkeyRoutes) {
    const response = await post(flow, path.split('/passkeys/')[1], {}, { headers: { 'sec-fetch-site': 'same-site' } });
    assert.deepEqual(await kindOf(response), [403, 'wrong_origin'], path);
  }
});

test('an endless body stops at the limit', async () => {
  let sent = 0, cancelled = false;
  const body = new ReadableStream({
    pull(controller) { sent += 4096; controller.enqueue(new Uint8Array(4096).fill(32)); },
    cancel() { cancelled = true; },
  });
  const request = { method: 'POST', url: origin + '/x', body,
    headers: new Headers({ origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' }) };
  const response = await passkeyRoutes[0].handle(request, { flow: recorder(), params: { tenant: 't', site: 's' } });
  assert.deepEqual(await kindOf(response), [413, 'too_large']);
  assert.ok(cancelled && sent <= 16384 + 3 * 4096);
});

test('a reply has a fixed code and drops the reason', async () => {
  for (const [result, status] of [[{ kind: 'refused', reason: 'counter' }, 403],
    [{ kind: 'unavailable', error: new Error('private') }, 503], [{ kind: 'unknown' }, 503]]) {
    const response = await post({ origin, beginRegistration: async () => result }, 'registration/begin', { link });
    assert.equal(response.status, status);
    assert.equal(await response.text(), JSON.stringify({ error: { kind: result.kind } }));
  }
});

test('N25: the purposes are a closed set, and no code sets a cookie', () => {
  assert.deepEqual([...passkeyPurposes], ['register', 'confirm', 'refuse']);
  assert.deepEqual(passkeyRoutes.map(route => route.method + ' ' + route.path.split('/passkeys/')[1]),
    ['POST registration/begin', 'POST registration/finish', 'POST decision/begin', 'POST decision/finish']);
  const source = readFileSync(new URL('./passkeys.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /cookie|access-control/i);
});

// The one switch of the host turns these on (#3926). mount_test.mjs has the same
// cases on each host with a real store.
test('the routes are off without the switch, and only the shared handler has them', async () => {
  const target = parseOrigin(origin);
  const hosts = {
    shared: managementHandler({ origin: target }),
    'shared, no origin': managementHandler({ writeStore: {} }),
    'shared, on': managementHandler({ writeStore: {}, origin: target }),
    worker: request => cloudflareHost().fetch(request, { CONTROLLER: {}, PF_MANAGEMENT_ORIGIN: origin }),
    'worker, on': request => cloudflareHost().fetch(request,
      { CONTROLLER: {}, PF_MANAGEMENT_ORIGIN: origin, [WRITES_VAR]: WRITES_ON }),
    bunny: bunnyHost({ origin, environmentNames: [] }),
    'bunny, on': bunnyHost({ origin, environmentNames: [], writes: WRITES_ON }),
  };
  const headers = { origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' };
  for (const [name, handle] of Object.entries(hosts)) {
    assert.equal((await handle(new Request(origin + '/api/v1/health'))).status, 200, name);
    for (const { path } of passkeyRoutes) {
      const url = origin + path.replace('{tenant}', 't').replace('{site}', 's');
      for (const method of ['POST', 'GET']) {
        const response = await handle(new Request(url, { method, headers, body: method === 'POST' ? '{}' : undefined }));
        // A route that is on refuses this empty input itself.
        assert.equal(response.status, name.endsWith(', on') ? { POST: 400, GET: 405 }[method] : 404, name + ' ' + method + ' ' + path);
      }
    }
  }
  for (const writes of [false, true]) assert.ok(!Object.keys(openapi({ writes }).paths).some(path => path.includes('passkeys')));
  const directory = new URL('./', import.meta.url);
  const files = readdirSync(directory, { recursive: true }).filter(file => /\.(mjs|js|ts)$/.test(file) &&
    !/_test\.mjs$|^fixtures\//.test(file));
  const users = files.filter(file => /['"/]passkeys\.mjs['"]/.test(readFileSync(new URL(file, directory), 'utf8')));
  assert.deepEqual(users.sort(), ['http.mjs', 'pages.mjs']);
});
