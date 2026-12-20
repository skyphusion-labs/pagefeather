import test from 'node:test';
import assert from 'node:assert/strict';
import { managementHandler } from '../../management/http.mjs';
import { issueToken } from '../../management/auth.mjs';
import {
  fixtureVersion, hosts, routes, moves, storageMoves, recoveryCases, recoveryRefusals, snapshotInventory,
} from './fixtures/controller-portability-v1.mjs';

test('portability fixture enumerates the required independent cases', () => {
  assert.equal(fixtureVersion, 1);
  assert.equal(routes.length, 5);
  assert.equal(new Set(routes.map(r => r.path)).size, 5);
  assert.deepEqual(hosts, ['local', 'container', 'cloudflare', 'bunny']);
  assert.equal(moves.length, 10);
  const pairs = new Set(moves.map(pair => pair.join('/')));
  assert.equal(pairs.size, 10);
  for (const edge of ['cloudflare', 'bunny']) {
    for (const other of ['local', 'container']) {
      assert.ok(pairs.has(other + '/' + edge));
      assert.ok(pairs.has(edge + '/' + other));
    }
  }
  assert.ok(pairs.has('local/container') && pairs.has('container/local'));
  assert.deepEqual(storageMoves, [['sqlite', 'd1'], ['d1', 'sqlite'], ['sqlite', 'bunny'], ['bunny', 'sqlite']]);
  assert.equal(recoveryCases.length, 32);
  assert.equal(new Set(recoveryCases.map(c => [c.storage, c.source, c.destination].join('/'))).size, 32);
  assert.ok(recoveryRefusals.includes('stale_source_restart'));
  assert.ok(snapshotInventory.includes('approvals') && snapshotInventory.includes('operations'));
});

// Exercise the merged controller with delayed authorization. A refused request
// must never reach the status service or the operation store.
test('five read routes enforce authorization before dispatch', async () => {
  const { token } = issueToken();
  const calls = [];
  let release;
  const delay = new Promise(resolve => { release = resolve; });
  const auth = { lookup: async () => {
    await delay;
    return { tenant: 't', principal: 'p', expiresAt: Date.now() + 60000, revokedAt: null,
      grants: [{ site: 's', action: 'sites.read' }, { site: 's', action: 'operations.read' }] };
  } };
  const operations = {
    get: () => { calls.push('get'); return { id: 'op', state: 'queued' }; },
    historyPage: () => { calls.push('history'); return { operations: [], nextCursor: null }; },
  };
  const siteStatus = async () => {
    calls.push('status');
    return { kind: 'status', siteId: 's', outcome: 'completed', cli: { schema: 1, command: 'site status', code: 0, ok: true, error: null } };
  };
  const handle = managementHandler({ auth, operations, siteStatus });
  const request = (path, bearer = token) => handle(new Request('https://fixture.invalid' + path, {
    headers: bearer ? { authorization: 'Bearer ' + bearer } : {},
  }));
  for (const route of routes.filter(r => r.public)) assert.equal((await request(route.path, null)).status, 200);
  const privateRoutes = routes.filter(r => !r.public);
  for (const route of privateRoutes) assert.equal((await request(route.path, null)).status, 401);
  assert.deepEqual(calls, []);
  const pending = request(privateRoutes[0].path);
  await Promise.resolve();
  assert.deepEqual(calls, []);
  release();
  assert.equal((await pending).status, 200);
  for (const route of privateRoutes.slice(1)) assert.equal((await request(route.path)).status, 200);
  assert.deepEqual(calls, ['status', 'history', 'get']);
  calls.length = 0;
  for (const route of privateRoutes) assert.equal((await request(route.path.replace('/sites/s/', '/sites/other/'))).status, 403);
  assert.equal((await request(privateRoutes[0].path + '?argv=x')).status, 400);
  assert.deepEqual(calls, []);
});

test('unavailable authorization and missing executor fail closed', async () => {
  const { token } = issueToken();
  const path = 'https://fixture.invalid/api/v1/tenants/t/sites/s/status';
  const request = () => new Request(path, { headers: { authorization: 'Bearer ' + token } });
  const unavailable = managementHandler({ auth: { lookup: async () => { throw new Error('private fixture'); } } });
  const response = await unavailable(request());
  assert.equal(response.status, 503);
  assert.equal(JSON.stringify(await response.json()).includes('private fixture'), false);
  const auth = { lookup: async () => ({ tenant: 't', principal: 'p', expiresAt: Date.now() + 60000,
    revokedAt: null, grants: [{ site: 's', action: 'sites.read' }] }) };
  assert.equal((await managementHandler({ auth })(request())).status, 503);
});

import { portabilityStore } from './fixtures/portability-store.mjs';

test('the real local fixture retains retry and approval history without replay', () => {
  const f = portabilityStore();
  try {
    const { operations, approvals, entries } = f;
    assert.equal(operations.get('t', 'site', entries.unknown.id).state, 'unknown');
    assert.equal(operations.get('t', 'site', entries.partial.id).state, 'partial');
    assert.equal(operations.get('t', 'site', entries.retained.id).request, '');
    for (const key of ['completed', 'partial', 'unknown', 'queued', 'retained']) {
      const entry = entries[key];
      const retry = operations.submit(entry.request, 230);
      assert.equal(retry.kind, 'accepted', key);
      assert.equal(retry.operation.id, entry.id, key);
      if (key !== 'queued') assert.equal(approvals.claim({ ...entry.scope, ...entry.approval }, 230).kind, 'refused');
    }
    assert.equal(operations.historyPage('t', 'site').operations.length, 5);
  } finally { f.close(); }
});
