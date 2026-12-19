import test from 'node:test';
import assert from 'node:assert/strict';
import { managementHandler, openapi } from './http.mjs';
import { issueToken } from './auth.mjs';

test('operation routes enforce current site grants', async () => {
  const { token } = issueToken();
  const handler = managementHandler({
    auth: { lookup: () => ({ tenant: 't', principal: 'p', expiresAt: Date.now() + 10000,
      grants: [{ site: 's', action: 'operations.read' }] }) },
    operations: { get: () => ({ id: 'id', state: 'queued' }), historyPage: () => ({ operations: [], nextCursor: null }) },
  });
  const call = (site, authorization) => handler(new Request(
    'http://localhost/api/v1/tenants/t/sites/' + site + '/operations/id',
    { headers: authorization ? { authorization: 'Bearer ' + authorization } : {} },
  ));
  assert.equal((await call('s', token)).status, 200);
  assert.equal((await call('other', token)).status, 403);
  assert.equal((await call('s')).status, 401);
  assert.ok(openapi().paths['/api/v1/tenants/{tenant}/sites/{site}/operations/{id}']);
});

test('history exposes cursor and rejects invalid limits', async () => {
  const { token } = issueToken();
  const handler = managementHandler({
    auth: { lookup: () => ({ tenant: 't', principal: 'p', expiresAt: Date.now() + 10000,
      grants: [{ site: 's', action: 'operations.read' }] }) },
    operations: { historyPage: (_tenant, _site, options) => {
      if (options.limit > 100) throw new Error('Invalid limit');
      return { operations: [{ id: 'id', state: 'queued' }], nextCursor: 'next' };
    } },
  });
  const call = query => handler(new Request(
    'http://localhost/api/v1/tenants/t/sites/s/operations?' + query,
    { headers: { authorization: 'Bearer ' + token } },
  ));
  const page = await (await call('limit=2')).json();
  assert.equal(page.operations[0].operationId, 'id');
  assert.equal(page.nextCursor, 'next');
  assert.equal((await call('limit=101')).status, 400);
});
