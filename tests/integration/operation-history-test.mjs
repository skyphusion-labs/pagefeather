// Uses the merged management modules. PF_MANAGEMENT_DIR supports pinned experiments.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';

const dir = resolve(process.env.PF_MANAGEMENT_DIR || 'management');
const load = name => import(pathToFileURL(resolve(dir, name)).href);
const { operationStore } = await load('operations.mjs');
const { managementHandler } = await load('http.mjs');
const { issueToken } = await load('auth.mjs');
const fixture = JSON.parse(readFileSync(new URL('./fixtures/package-preview-v1.json', import.meta.url)));

test('management HTTP: retry identity and site-scoped history beyond 50', async () => {
  const db = new DatabaseSync(':memory:');
  const operations = operationStore(db);
  const { token } = issueToken();
  const auth = { lookup: () => ({ tenant: 't', principal: 'p', expiresAt: Date.now() + 60000,
    revokedAt: null, grants: [{ site: 's', action: 'operations.read' }] }) };
  const handler = managementHandler({ auth, operations });
  const server = createServer(async (req, res) => {
    const response = await handler(new Request('http://localhost' + req.url, { headers: req.headers }));
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(await response.text());
  });
  try {
    let dispatches = 0;
    const ids = new Set();
    for (let i = 0; i < fixture.workflow_cases.history_count; i++) {
      const input = { tenant: 't', principal: 'p', site: 's', key: 'k' + i, request: JSON.stringify(fixture.changes) };
      const id = operations.submit(input, 1).operation.id;
      ids.add(id);
      if (operations.claim(id, 2)) dispatches++;
      operations.finish(id, 'partial', { code: 3, ok: false, error: { kind: 'partial' } }, 3);
      assert.equal(operations.submit(input).operation.id, id);
      assert.equal(operations.claim(id), false);
      assert.equal(operations.submit({ ...input, request: '{}' }).kind, 'conflict');
    }
    assert.equal(dispatches, fixture.workflow_cases.history_count);
    operations.submit({ tenant: 't', principal: 'p', site: 'other', key: 'other', request: '{}' });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port + '/api/v1/tenants/t/sites/';
    const seen = new Set();
    let cursor = null;
    let pages = 0;
    do {
      assert.ok(++pages <= ids.size, 'cursor must advance');
      const query = new URLSearchParams({ limit: '50' });
      if (cursor) query.set('cursor', cursor);
      const response = await fetch(base + 's/operations?' + query, { headers: { authorization: 'Bearer ' + token } });
      assert.equal(response.status, 200);
      const page = await response.json();
      for (const row of page.operations) {
        assert.ok(ids.has(row.operationId), 'unexpected site operation');
        assert.ok(!seen.has(row.operationId), 'duplicate operation');
        assert.equal(row.state, 'partial');
        seen.add(row.operationId);
      }
      cursor = page.nextCursor;
      assert.ok(cursor === null || typeof cursor === 'string' && cursor.length > 0);
    } while (cursor);
    assert.deepEqual(seen, ids);
    assert.equal(pages, 2);
    assert.equal((await fetch(base + 'other/operations', { headers: { authorization: 'Bearer ' + token } })).status, 403);
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    db.close();
  }
});
