// Uses the merged management modules. PF_MANAGEMENT_DIR supports pinned experiments.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';

const dir = resolve(process.env.PF_MANAGEMENT_DIR || 'management');
const load = name => import(pathToFileURL(resolve(dir, name)).href);
const { operationStore } = await load('operations.mjs');
const { managementHandler } = await load('http.mjs');
const { issueToken } = await load('auth.mjs');
// The merged base may precede the approval producer. Once present, all
// claims in this test must use its real transaction and a separate principal.
const approvalsAvailable = existsSync(resolve(dir, 'approvals.mjs'));
const approvalStore = approvalsAvailable ? (await load('approvals.mjs')).approvalStore : null;

const fixture = JSON.parse(readFileSync(new URL('./fixtures/package-preview-v1.json', import.meta.url)));

test('management HTTP: retry identity and site-scoped history beyond 50', async () => {
  const db = new DatabaseSync(':memory:');
  const operations = operationStore(db);
  let claim;
  let requesterDigest = null;
  if (approvalStore) {
    db.exec(readFileSync(resolve(dir, 'schema.sql'), 'utf8'));
    db.exec("INSERT INTO tenants VALUES ('t'); INSERT INTO principals VALUES ('t','p'),('t','approver'); INSERT INTO sites VALUES ('t','s'); INSERT INTO grants VALUES ('t','approver','s','operations.approve'),('t','p','s','sites.restore')");
    const requester = issueToken();
    requesterDigest = requester.digest;
    db.prepare('INSERT INTO tokens VALUES (?, ?, ?, ?, NULL)').run(requester.digest, 't', 'p', 1000);
    const approver = issueToken();
    db.prepare('INSERT INTO tokens VALUES (?, ?, ?, ?, NULL)').run(approver.digest, 't', 'approver', 1000);
    const approvals = approvalStore(db);
    claim = id => {
      const scope = { tenant: 't', site: 's', operationId: id, configRevision: 'fixture-revision' };
      const approval = approvals.issue({ ...scope, token: approver.token, expiresAt: 500 }, 100);
      // A repeated claim must not issue or consume another approval.
      if (approval.kind !== 'approved') return false;
      const first = approvals.claim({ ...scope, ...approval }, 200);
      assert.equal(approvals.claim({ ...scope, ...approval }, 200).kind, 'refused');
      return first.kind === 'claimed';
    };
  } else {
    assert.equal(typeof operations.claim, 'function', 'merged claim interface missing');
    claim = id => operations.claim(id, 2);
  }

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
      const input = { tenant: 't', principal: 'p', site: 's', key: 'k' + i, request: JSON.stringify({ command: 'restore', changes: fixture.changes }), requesterDigest };
      const id = operations.submit(input, 1).operation.id;
      ids.add(id);
      if (claim(id)) dispatches++;
      operations.finish(id, 'partial', { code: 3, ok: false, error: { kind: 'partial' } }, 3);
      assert.equal(operations.submit(input).operation.id, id);
      assert.equal(claim(id), false);
      assert.equal(operations.submit({ ...input, request: '{"command":"remove"}' }).kind, 'conflict');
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
