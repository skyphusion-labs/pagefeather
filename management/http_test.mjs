import test from 'node:test';
import assert from 'node:assert/strict';
import { managementHandler, openapi } from './http.mjs';
import { issueToken } from './auth.mjs';

test('operation routes enforce current site grants', async () => {
  const { token } = issueToken();
  const handler = managementHandler({
    auth: { lookup: () => ({ tenant: 't', principal: 'p', expiresAt: Date.now() + 10000,
      grants: [{ site: 's', action: 'operations.read' }] }) },
    operations: { get: () => ({ id: 'id', state: 'queued' }), history: () => [] },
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
