import test from 'node:test';
import assert from 'node:assert/strict';
import { issueToken } from './auth.mjs';
import { managementHandler, openapi } from './http.mjs';

const { token, digest } = issueToken();
const record = { tenant: 't', principal: 'p', revokedAt: null, expiresAt: Date.now() + 600000,
  grants: ['sites.read', 'operations.read'].map(action => ({ site: 's', action })) };
const auth = { async lookup(key) { await Promise.resolve(); return key === digest ? record : null; } };
const request = (path, options = {}) => new Request('https://example.org/api/v1/tenants/t/sites/s/' + path,
  { headers: { authorization: 'Bearer ' + token }, ...options });
const row = { id: 'one', state: 'completed', result: '{"ok":true,"code":0,"secret":"private"}' };
const operations = {
  async get(tenant, site, id) { await Promise.resolve(); return id === 'one' ? row : null; },
  async historyPage() { await Promise.resolve(); return { operations: [row], nextCursor: 'next' }; },
};

test('shared controller awaits operation reads and sanitizes delayed errors', async () => {
  const handle = managementHandler({ auth, operations });
  assert.deepEqual(await (await handle(request('operations/one'))).json(),
    { operationId: 'one', state: 'completed', result: { code: 0, ok: true } });
  assert.equal((await handle(request('operations/other'))).status, 404);
  assert.deepEqual(await (await handle(request('operations'))).json(),
    { operations: [{ operationId: 'one', state: 'completed' }], nextCursor: 'next' });
  const broken = managementHandler({ auth, operations: {
    async get() { throw Error('private'); }, async historyPage() { throw Error('Invalid cursor'); },
  } });
  assert.equal((await broken(request('operations'))).status, 400);
  assert.deepEqual(await (await broken(request('operations/one'))).json(), { error: { kind: 'store_unavailable' } });
});

import worker from './worker.mjs';
import { serveBunny } from './bunny.mjs';
import { edgeHandler, statusExecutor } from './edge.mjs';

const revision = 'a'.repeat(40);
const status = { kind: 'status', siteId: 's', outcome: 'completed',
  cli: { schema: 1, command: 'site status', code: 0, ok: true, error: null, state: 'present' } };
const adapters = {
  worker: config => req => worker.fetch(req, { CONTROLLER: config }),
  bunny: config => serveBunny({ net: { http: { serve: handler => handler } } }, config),
};

for (const [name, adapter] of Object.entries(adapters)) {
  test(name + ' shares five GETs and refuses unauthorized dispatch', async () => {
    const calls = [];
    const executor = { async status(input) {
      calls.push(input);
      return { ...status, extra: 'private', cli: { ...status.cli, report: 'private' } };
    } };
    const handle = adapter({ auth, operations, executor, revision });
    const publicGet = path => handle(new Request('https://example.org/api/v1/' + path));
    assert.equal((await publicGet('health')).status, 200);
    assert.deepEqual(await (await publicGet('openapi.json')).json(), openapi());
    assert.equal(Object.keys(openapi().paths).length, 5);
    assert.equal((await handle(request('operations'))).status, 200);
    assert.equal((await handle(request('operations/one'))).status, 200);
    assert.equal((await handle(request('status', { headers: {} }))).status, 401);
    assert.equal((await handle(new Request(request('status').url.replace('/s/', '/other/'),
      { headers: request('status').headers }))).status, 403);
    assert.equal((await handle(request('status?argv=x'))).status, 400);
    assert.equal((await handle(request('status', { method: 'POST' }))).status, 404);
    assert.equal(calls.length, 0);
    assert.deepEqual(await (await handle(request('status'))).json(), status);
    assert.deepEqual(calls, [{ tenant: 't', site: 's', principal: 'p', digest, command: 'site status', revision }]);
    for (const config of [{}, { executor }, { revision, executor: { status() { throw Error('private'); } } },
      { revision, executor: { status: () => ({ kind: 'private' }) } },
      { revision, executor: { status: () => ({ ...status, siteId: 'wrong' }) } },
      { revision, executor, auth: { async lookup() { throw Error('private'); } } }]) {
      const response = await adapter({ auth, operations, ...config })(request('status'));
      assert.equal(response.status, 503);
      assert.doesNotMatch(await response.text(), /private/);
    }
    assert.equal(calls.length, 1);
  });
}

test('trusted host checks current authorization, revision and fixed command before execution', async () => {
  let current = record, calls = 0;
  const executor = statusExecutor({ auth: { lookup: () => current }, revision, siteStatus() { calls++; return status; } });
  const input = { tenant: 't', site: 's', principal: 'p', digest, command: 'site status', revision };
  for (const change of [{ revision: 'b'.repeat(40) }, { principal: 'other' }, { tenant: 'u' },
    { command: 'site remove' }, { site: 'other' }, { argv: [] }]) {
    assert.equal((await executor.status({ ...input, ...change })).kind, 'unavailable');
  }
  current = { ...record, revokedAt: 1 };
  const handle = edgeHandler({ auth, executor, revision });
  assert.equal((await handle(request('status'))).status, 503);
  assert.equal(calls, 0);
  current = record;
  assert.equal((await handle(request('status'))).status, 200);
  assert.equal(calls, 1);
});

test('edge shares status work and limits distinct sites while a caller disconnects', async () => {
  const started = [], releases = [];
  const config = { revision, auth: { lookup: () => ({ ...record,
    grants: ['s', 'a', 'b', 'c', 'd'].map(site => ({ site, action: 'sites.read' })) }) },
    executor: { status(input, { signal }) {
      started.push(signal);
      return new Promise(resolve => releases.push(() => resolve({ ...status, siteId: input.site })));
    } } };
  const handle = adapters.worker(config);
  const controller = new AbortController();
  const first = handle(request('status', { signal: controller.signal }));
  const others = Array.from({ length: 19 }, () => handle(request('status')));
  const bySite = site => handle(new Request(request('status').url.replace('/s/', '/' + site + '/'),
    { headers: request('status').headers }));
  const pending = ['a', 'b', 'c'].map(bySite);
  for (let i = 0; i < 100 && started.length < 4; i++) await new Promise(resolve => setTimeout(resolve, 2));
  assert.equal(started.length, 4);
  assert.deepEqual(await (await bySite('d')).json(), { error: { kind: 'busy' } });
  controller.abort();
  assert.equal((await first).status, 503);
  assert.ok(started.every(signal => !signal.aborted));
  releases.forEach(release => release());
  for (const response of await Promise.all([...others, ...pending])) assert.equal(response.status, 200);
  assert.equal(started.length, 4);
});

test('both browser bundles are self-contained and serve the shared OpenAPI document', async () => {
  for (const name of ['worker', 'bunny']) {
    const path = new URL('./' + name + '.mjs', import.meta.url);
    const build = await new Deno.Command(Deno.execPath(), {
      args: ['bundle', '--platform=browser', path.pathname],
    }).output();
    assert.equal(build.code, 0, new TextDecoder().decode(build.stderr));
    const source = new TextDecoder().decode(build.stdout);
    assert.doesNotMatch(source, /node:|Deno\.|process\.|sqlite|child_process|import\s*\(/);
    const module = await import('data:text/javascript;charset=utf-8,' + encodeURIComponent(source));
    const handle = name === 'worker' ? module.default.fetch :
      module.serveBunny({ net: { http: { serve: handler => handler } } }, {});
    const response = await handle(new Request('https://example.org/api/v1/openapi.json'));
    assert.deepEqual(await response.json(), openapi());
  }
});

test('last waiter aborts dispatch and capacity waits for cancellation acknowledgement', async () => {
  const started = Promise.withResolvers(), done = Promise.withResolvers();
  const handle = edgeHandler({ auth, revision, executor: { status(input, { signal }) {
    started.resolve(signal);
    return done.promise;
  } } });
  const controller = new AbortController();
  const pending = handle(request('status', { signal: controller.signal }));
  const signal = await started.promise;
  controller.abort();
  assert.equal((await pending).status, 503);
  assert.equal(signal.aborted, true);
  assert.deepEqual(await (await handle(request('status'))).json(), { error: { kind: 'busy' } });
  done.resolve(status);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal((await handle(request('status'))).status, 200);
});

async function statusResponse(cli, outcome = 'completed') {
  const executor = { status: () => ({ ...status, outcome, cli: { ...status.cli, ...cli } }) };
  const response = await edgeHandler({ auth, revision, executor })(request('status'));
  return [response.status, await response.json()];
}

test('status rejects unknown public errors and errors on successful results', async () => {
  const unknown = [503, { error: { kind: 'unknown' } }];
  assert.deepEqual(await statusResponse({ code: 1, ok: false, error: { kind: 'private-detail' } }, 'failed'), unknown);
  assert.deepEqual(await statusResponse({ error: { kind: 'provider' } }), unknown);
  const [code, body] = await statusResponse({
    code: 1, ok: false, error: { kind: 'provider', message: 'private-detail' },
  }, 'failed');
  assert.equal(code, 200);
  assert.deepEqual(body.cli.error, { kind: 'provider' });
});

test('null command is public only for a code 2 refusal', async () => {
  const cli = { command: null, code: 2, ok: false, error: { kind: 'refused' } };
  const [code, body] = await statusResponse(cli, 'refused');
  assert.equal(code, 200);
  assert.equal(body.cli.command, null);
  assert.deepEqual(body.cli.error, cli.error);
  assert.deepEqual(await statusResponse({ ...cli, error: { kind: 'usage' } }, 'refused'),
    [503, { error: { kind: 'unknown' } }]);
});

test('status publishes only the four documented states', async () => {
  for (const state of ['present', 'absent', 'unowned', 'unreadable']) {
    const [code, body] = await statusResponse({ state });
    assert.equal(code, 200);
    assert.equal(body.cli.state, state);
  }
  const [code, body] = await statusResponse({ state: 'private-account-detail' });
  assert.equal(code, 200);
  assert.equal(Object.hasOwn(body.cli, 'state'), false);
  assert.doesNotMatch(JSON.stringify(body), /private-account-detail/);
});

test('a stalled executor loses its last waiter after 12 seconds', async () => {
  const done = Promise.withResolvers();
  let executionSignal;
  const handle = edgeHandler({ auth, revision, executor: { status(input, { signal }) {
    executionSignal = signal;
    return done.promise;
  } } });
  // End the test even if the controller never fires its own deadline.
  const watchdog = setTimeout(() => done.resolve(status), 16000);
  const start = performance.now();
  try {
    const response = await handle(request('status'));
    const elapsed = performance.now() - start;
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: { kind: 'unknown' } });
    assert.ok(elapsed >= 11900 && elapsed < 16000, 'waited ' + elapsed + 'ms');
    assert.equal(executionSignal.aborted, true);
    assert.deepEqual(await (await handle(request('status'))).json(), { error: { kind: 'busy' } });
  } finally {
    clearTimeout(watchdog);
    done.resolve(status);
  }
});
