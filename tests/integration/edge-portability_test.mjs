import assert from 'node:assert/strict';
import { managementHandler } from '../../management/http.mjs';
import { edgeHandler, statusExecutor } from '../../management/edge.mjs';
import worker from '../../management/hosts/cloudflare.mjs';
import { serveBunny } from '../../management/hosts/bunny.mjs';
import { issueToken } from '../../management/auth.mjs';
import { routes } from './fixtures/controller-portability-v1.mjs';

const revision = 'a'.repeat(40);
const origin = 'https://management.example';
const result = { kind: 'status', siteId: 's', outcome: 'completed',
  cli: { schema: 1, command: 'site status', code: 0, ok: true, error: null, state: 'present' } };

Deno.test('portable read routes agree across four simulated controller hosts', async () => {
  const { token, digest } = issueToken();
  let current = { tenant: 't', principal: 'p', expiresAt: Date.now() + 60000, revokedAt: null,
    grants: [{ site: 's', action: 'sites.read' }, { site: 's', action: 'operations.read' }] };
  let calls = 0;
  const auth = { async lookup(input) { assert.equal(input, digest); await Promise.resolve(); return current; } };
  const operations = {
    async get() { calls++; return { id: 'op', state: 'completed', created: 1, updated: 2 }; },
    async historyPage() { calls++; return { operations: [], nextCursor: null }; },
  };
  const siteStatus = async (tenant, site) => {
    assert.equal(tenant, 't'); assert.equal(site, 's'); calls++;
    return result;
  };
  const trusted = statusExecutor({ auth, revision, siteStatus });
  const executor = { async status(input, options) {
    return { ...await trusted.status(input, options), privateDiagnostic: 'never expose' };
  } };
  const config = { auth, operations, executor, revision };
  const hosts = [
    managementHandler({ auth, operations, siteStatus }),
    managementHandler({ auth, operations, siteStatus }),
    req => worker.fetch(req, { CONTROLLER: { ...config, ready: 'self-checked' }, PF_MANAGEMENT_ORIGIN: origin }),
    serveBunny({ net: { http: { serve: handler => handler } } }, { ...config, ready: 'self-checked', origin, environmentNames: [] }),
  ];
  const request = (path, bearer = token, method = 'GET') => new Request(origin + path, {
    method, headers: bearer ? { authorization: 'Bearer ' + bearer } : {},
  });
  const compare = async (path, bearer, method, status) => {
    const responses = await Promise.all(hosts.map(handle => handle(request(path, bearer, method))));
    assert.deepEqual(responses.map(r => r.status), hosts.map(() => status));
    const bodies = await Promise.all(responses.map(r => r.json()));
    for (const body of bodies) assert.deepEqual(body, bodies[0]);
  };
  for (const route of routes) {
    if (route.public) await compare(route.path, null, 'GET', 200);
    else {
      const before = calls;
      await compare(route.path, null, 'GET', 401);
      await compare(route.path.replace('/sites/s/', '/sites/other/'), token, 'GET', 403);
      await compare(route.path, token, 'POST', 404);
      assert.equal(calls, before);
      await compare(route.path, token, 'GET', 200);
    }
  }
  current = { ...current, revokedAt: 1 };
  const before = calls;
  for (const route of routes.filter(r => !r.public)) await compare(route.path, token, 'GET', 401);
  assert.equal(calls, before);
});

Deno.test('edge adapters refuse missing executor and unavailable stores without dispatch', async () => {
  const { token } = issueToken();
  const auth = { async lookup() { return { tenant: 't', principal: 'p', expiresAt: Date.now() + 60000,
    revokedAt: null, grants: [{ site: 's', action: 'sites.read' }] }; } };
  const request = () => new Request(origin + '/api/v1/tenants/t/sites/s/status', {
    headers: { authorization: 'Bearer ' + token },
  });
  for (const make of [config => edgeHandler(config), config => req => worker.fetch(req, { CONTROLLER: { ...config, ready: 'self-checked' }, PF_MANAGEMENT_ORIGIN: origin }),
    config => serveBunny({ net: { http: { serve: handler => handler } } }, { ...config, ready: 'self-checked', origin, environmentNames: [] })]) {
    const missing = await make({ auth })(request());
    assert.equal(missing.status, 503);
    assert.deepEqual(await missing.json(), { error: { kind: 'unavailable' } });
    const unavailable = await make({ auth: { async lookup() { throw Error('private'); } },
      revision, executor: { status() { assert.fail('must not dispatch'); } } })(request());
    assert.equal(unavailable.status, 503);
    assert.deepEqual(await unavailable.json(), { error: { kind: 'store_unavailable' } });
  }
});

Deno.test('each edge caller is reauthorized after the private executor handoff', async () => {
  const first = issueToken(), second = issueToken();
  const record = principal => ({ tenant: 't', principal, expiresAt: Date.now() + 60000,
    revokedAt: null, grants: [{ site: 's', action: 'sites.read' }] });
  const records = new Map([[first.digest, record('first')], [second.digest, record('second')]]);
  const auth = { async lookup(digest) { return records.get(digest); } };
  let dispatches = 0, entered, release;
  const waiting = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const trusted = statusExecutor({ auth, revision, siteStatus: async () => { dispatches++; return result; } });
  const executor = { async status(input, options) {
    if (input.principal === 'first') { entered(); await gate; }
    return trusted.status(input, options);
  } };
  const handler = edgeHandler({ auth, revision, executor });
  const request = token => new Request(origin + '/api/v1/tenants/t/sites/s/status', {
    headers: { authorization: 'Bearer ' + token },
  });
  const pending = handler(request(first.token));
  await waiting;
  records.set(first.digest, { ...records.get(first.digest), revokedAt: 1 });
  const allowed = await handler(request(second.token));
  assert.equal(allowed.status, 200);
  release();
  const denied = await pending;
  assert.equal(denied.status, 503);
  assert.deepEqual(await denied.json(), { error: { kind: 'unavailable' } });
  assert.equal(dispatches, 1);
});
