import test from 'node:test';
import assert from 'node:assert/strict';
import { managementHandler, openapi } from './http.mjs';
import { issueToken } from './auth.mjs';

test('operation routes enforce current site grants', async () => {
  const { token } = issueToken();
  const handler = managementHandler({
    auth: { lookup: () => ({ tenant: 't', principal: 'p', expiresAt: Date.now() + 10000, revokedAt: null,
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
    auth: { lookup: () => ({ tenant: 't', principal: 'p', expiresAt: Date.now() + 10000, revokedAt: null,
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

import { readFileSync } from 'node:fs';
import { sqliteStore } from './sqlite.mjs';
import { operationStore } from './operations.mjs';

test('real store denies revoked, expired and cross-scope requests and projects results', async () => {
  const auth = sqliteStore(':memory:');
  try {
    auth.db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
    auth.db.exec("INSERT INTO tenants VALUES ('t'), ('u'); INSERT INTO principals VALUES ('t','p'), ('t','q'); INSERT INTO sites VALUES ('t','s'), ('t','other'); INSERT INTO grants VALUES ('t','p','s','operations.read'), ('t','q','s','operations.read')");
    const a = issueToken(), b = issueToken();
    const insert = auth.db.prepare('INSERT INTO tokens VALUES (?, ?, ?, ?, NULL)');
    insert.run(a.digest, 't', 'p', Date.now() + 10000);
    insert.run(b.digest, 't', 'q', Date.now() + 10000);
    const operations = operationStore(auth.db);
    const id = operations.submit({ tenant: 't', principal: 'p', site: 's', key: 'k', request: '{}' }).operation.id;
    auth.db.prepare("UPDATE operations SET state = 'running' WHERE id = ?").run(id);
    operations.finish(id, 'failed', { code: 1, ok: false, error: { kind: 'provider', message: 'private' } });
    const handler = managementHandler({ auth, operations });
    const call = (token, tenant = 't', site = 's', suffix = '/' + id) => handler(new Request(
      'http://localhost/api/v1/tenants/' + tenant + '/sites/' + site + '/operations' + suffix,
      { headers: { authorization: 'bearer ' + token } },
    ));
    const response = await call(b.token);
    assert.equal(response.status, 200);
    assert.equal(JSON.stringify(await response.json()).includes('private'), false);
    assert.equal((await call(a.token, 'u')).status, 403);
    assert.equal((await call(a.token, 't', 'other')).status, 403);
    const list = await (await call(a.token, 't', 's', '')).json();
    assert.equal('result' in list.operations[0], false);
    auth.db.prepare('UPDATE tokens SET revoked_at = ? WHERE digest = ?').run(1, a.digest);
    assert.equal((await call(a.token)).status, 401);
    auth.db.prepare('UPDATE tokens SET expires_at = ? WHERE digest = ?').run(1, b.digest);
    assert.equal((await call(b.token)).status, 401);
  } finally { auth.close(); }
});

test('status checks site grants before execution and describes its response', async () => {
  const { token } = issueToken();
  let calls = 0;
  const handler = managementHandler({
    auth: { lookup: () => ({ tenant: 't', principal: 'p', revokedAt: null, expiresAt: Date.now() + 10000,
      grants: [{ site: 's', action: 'sites.read' }] }) },
    siteStatus: async (tenant, site) => {
      calls++;
      assert.equal(tenant, 't');
      return { kind: 'status', siteId: site, outcome: 'refused',
        cli: { schema: 1, command: 'site status', code: 2, ok: false, error: { kind: 'refused' } } };
    },
  });
  const call = (site, query = '') => handler(new Request(
    'http://localhost/api/v1/tenants/t/sites/' + site + '/status' + query,
    { headers: { authorization: 'Bearer ' + token } },
  ));
  assert.equal((await call('other')).status, 403);
  assert.equal((await call('s', '?argv=x')).status, 400);
  assert.equal(calls, 0);
  assert.equal((await (await call('s')).json()).outcome, 'refused');
  assert.equal(calls, 1);
  assert.equal(openapi().components.schemas.SiteStatus.properties.cli.properties.schema.const, 1);
});

test('real store rechecks removed grants and rejects tenant grants on site routes', async () => {
  const auth = sqliteStore(':memory:');
  try {
    auth.db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
    auth.db.exec("INSERT INTO tenants VALUES ('t'); INSERT INTO principals VALUES ('t','p'); INSERT INTO sites VALUES ('t','s'); INSERT INTO grants VALUES ('t','p','s','operations.read')");
    const { token, digest } = issueToken();
    auth.db.prepare('INSERT INTO tokens VALUES (?, ?, ?, ?, NULL)').run(digest, 't', 'p', Date.now() + 10000);
    const handler = managementHandler({ auth, operations: { historyPage: () => ({ operations: [], nextCursor: null }) } });
    const call = () => handler(new Request('http://localhost/api/v1/tenants/t/sites/s/operations', {
      headers: { authorization: 'Bearer ' + token },
    }));
    assert.equal((await call()).status, 200);
    auth.db.exec("DELETE FROM grants WHERE tenant = 't' AND principal = 'p'");
    assert.equal((await call()).status, 403);
    auth.db.exec("INSERT INTO grants VALUES ('t','p',NULL,'operations.read')");
    assert.equal((await call()).status, 403);
  } finally { auth.close(); }
});
