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
const { newClaimId } = await load('store.mjs');
const { testStore } = await load('fixtures/store-v2.mjs');

const fixture = JSON.parse(readFileSync(new URL('./fixtures/package-preview-v1.json', import.meta.url)));

test('management HTTP: retry identity and site-scoped history beyond 50', async () => {
  const db = new DatabaseSync(':memory:');
  const { store, tokens } = await testStore(db, { tenant: 't', sites: ['s', 'other'], people: {
    p: [['s', 'sites.restore'], ['other', 'sites.restore']], approver: [['s', 'operations.approve']],
  } });
  const operations = operationStore(db);
  const token = tokens.p.token;
  // Each claim uses the real transaction and the approval of another person.
  const claim = async (operationId, runClaimId) => {
    const scope = { tenant: 't', site: 's', operationId, configRevision: 'fixture-revision' };
    const approvalId = newClaimId();
    const approval = await store.approvals.issue({ ...scope, claimId: approvalId, approverDigest: tokens.approver.digest, ttl: 60000 });
    // A repeated claim must not issue or consume another approval.
    if (approval.kind !== 'won') return false;
    const first = await store.operations.claim({ ...scope, claimId: runClaimId, approvalId });
    assert.equal((await store.operations.claim({ ...scope, claimId: newClaimId(), approvalId })).kind, 'refused');
    return first.kind === 'won';
  };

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
      const id = newClaimId(), runClaimId = newClaimId();
      const input = { tenant: 't', site: 's', key: 'k' + i, request: JSON.stringify({ command: 'restore', changes: fixture.changes }),
        action: 'sites.restore', requesterDigest: tokens.p.digest, ttl: 60000 };
      const submit = change => store.operations.submit({ ...input, claimId: newClaimId(), ...change });
      assert.equal((await submit({ claimId: id })).kind, 'won');
      ids.add(id);
      if (await claim(id, runClaimId)) dispatches++;
      assert.equal((await store.operations.finish({ claimId: newClaimId(), actor: 'test', tenant: 't', site: 's', operationId: id,
        runClaimId, state: 'partial', result: { code: 3, ok: false, error: { kind: 'partial' } } })).kind, 'won');
      assert.equal((await submit()).operation.id, id);
      assert.equal(await claim(id, newClaimId()), false);
      assert.equal((await submit({ request: '{"command":"restore"}' })).kind, 'conflict');
      // A tenant has a limit of new operations in one hour. Make this one older.
      db.prepare('UPDATE operations SET created = created - 3600000 WHERE id = ?').run(id);
    }
    assert.equal(dispatches, fixture.workflow_cases.history_count);
    assert.equal((await store.operations.submit({ claimId: newClaimId(), tenant: 't', site: 'other', key: 'other',
      request: '{"command":"restore"}', action: 'sites.restore', requesterDigest: tokens.p.digest, ttl: 60000 })).kind, 'won');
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
