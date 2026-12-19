import test from 'node:test';
import assert from 'node:assert/strict';
import { d1Store, bunnyStore } from './remote-store.mjs';
import { authorize, issueToken } from './auth.mjs';

test('D1 adapter binds digests and fails closed on provider errors', async () => {
  const { token, digest } = issueToken();
  const fetcher = async (_url, options) => {
    const { sql, params } = JSON.parse(options.body);
    assert.equal(options.redirect, 'error');
    if (sql.includes('FROM tokens')) {
      assert.deepEqual(params, [digest]);
      return Response.json({ success: true, result: [{ success: true, results: [
        { tenant: 't', principal: 'p', expires_at: 100, revoked_at: null },
      ] }] });
    }
    assert.deepEqual(params, ['t', 'p']);
    return Response.json({ success: true, result: [{ success: true, results: [{ site: 's', action: 'read' }] }] });
  };
  const config = { account: 'a'.repeat(32), database: 'b'.repeat(36), token: 'test', fetcher };
  const request = { tenant: 't', site: 's', action: 'read' };
  assert.equal((await authorize(d1Store(config), token, request, 99)).allowed, true);
  config.fetcher = async () => new Response('', { status: 503 });
  assert.equal((await authorize(d1Store(config), token, request, 99)).kind, 'store_unavailable');
});

test('Bunny configuration rejects non database origins', () => {
  assert.throws(() => bunnyStore({ endpoint: 'https://example.com/v2/pipeline', token: 'test' }));
});

test('Bunny adapter reads scoped grants through a closed SQL pipeline', async () => {
  const { token } = issueToken();
  const fetcher = async (_url, options) => {
    const { requests } = JSON.parse(options.body);
    assert.equal(requests[1].type, 'close');
    const isToken = requests[0].stmt.sql.includes('FROM tokens');
    const values = isToken ? ['t', 'p', 100, null] : ['s', 'read'];
    const names = isToken ? ['tenant', 'principal', 'expires_at', 'revoked_at'] : ['site', 'action'];
    return Response.json({
      baton: null,
      results: [
        { type: 'ok', response: { type: 'execute', result: {
          cols: names.map(name => ({ name })),
          rows: [values.map(value => value === null ? { type: 'null' } :
            typeof value === 'number' ? { type: 'integer', value: String(value) } : { type: 'text', value })],
        } } },
        { type: 'ok', response: { type: 'close' } },
      ],
    });
  };
  const store = bunnyStore({ endpoint: 'https://test.lite.bunnydb.net/v2/pipeline', token: 'test', fetcher });
  const request = { tenant: 't', site: 's', action: 'read' };
  assert.equal((await authorize(store, token, request, 99)).allowed, true);
  assert.equal((await authorize(store, token, { ...request, tenant: 'other' }, 99)).kind, 'forbidden');
});
