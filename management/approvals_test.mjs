import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { sqliteStore } from './sqlite.mjs';
import { issueToken } from './auth.mjs';
import { operationStore } from './operations.mjs';
import { approvalStore, approvalDigest } from './approvals.mjs';

function fixture(path = ':memory:') {
  const store = sqliteStore(path);
  store.db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  store.db.exec("INSERT INTO tenants VALUES ('t'),('u'); INSERT INTO principals VALUES ('t','p'),('t','q'),('u','p'),('u','q'); INSERT INTO sites VALUES ('t','s'),('u','s'); INSERT INTO grants VALUES ('t','p','s','sites.restore'),('t','p','s','operations.approve'),('t','q','s','operations.approve'),('u','q','s','operations.approve')");
  const requester = issueToken(), approver = issueToken(), other = issueToken();
  const token = store.db.prepare('INSERT INTO tokens VALUES (?, ?, ?, ?, NULL)');
  token.run(requester.digest, 't', 'p', 1000);
  token.run(approver.digest, 't', 'q', 1000);
  token.run(other.digest, 'u', 'q', 1000);
  const operations = operationStore(store.db);
  const request = { tenant: 't', principal: 'p', site: 's', key: 'k', request: '{"command":"restore"}', requesterDigest: requester.digest };
  const operation = operations.submit(request, 10).operation;
  const approvals = approvalStore(store.db);
  const input = { tenant: 't', site: 's', operationId: operation.id, configRevision: 'revision-1' };
  return { ...store, operations, approvals, request, input, requester, approver, other };
}

test('independent approvals bind identity, operation, expiry and configuration', () => {
  const f = fixture();
  try {
    const issue = token => f.approvals.issue({ ...f.input, token, expiresAt: 500 }, 100);
    assert.equal(issue(f.requester.token).kind, 'refused');
    assert.equal(issue(f.other.token).kind, 'refused');
    const approval = issue(f.approver.token);
    assert.equal(approval.kind, 'approved');
    const claim = overrides => f.approvals.claim({ ...f.input, approvalId: approval.approvalId,
      approvalDigest: approval.approvalDigest, ...overrides }, 200);
    const second = f.operations.submit({ ...f.request, key: 'other' }, 10).operation;
    const cross = f.operations.submit({ ...f.request, tenant: 'u' }, 10).operation;
    for (const change of [{ tenant: 'u', operationId: cross.id }, { operationId: second.id },
      { configRevision: 'revision-2' }, { approvalDigest: 'bad' }]) {
      assert.equal(claim(change).kind, 'refused');
    }
    assert.equal(f.approvals.claim({ ...f.input, approvalId: approval.approvalId,
      approvalDigest: approval.approvalDigest }, 500).kind, 'refused');
    assert.equal(claim({}).kind, 'claimed');
    assert.equal(claim({}).kind, 'refused');
    assert.equal(f.operations.get('t', 's', f.input.operationId).state, 'running');
  } finally { f.close(); }
});

test('revoking the approver grant prevents dispatch without consuming the approval', () => {
  const f = fixture();
  try {
    const a = f.approvals.issue({ ...f.input, token: f.approver.token, expiresAt: 500 }, 100);
    f.db.exec("DELETE FROM grants WHERE tenant='t' AND principal='q'");
    assert.equal(f.approvals.claim({ ...f.input, ...a }, 200).kind, 'refused');
    assert.equal(f.operations.get('t', 's', f.input.operationId).state, 'queued');
    assert.equal(f.db.prepare('SELECT consumed_at FROM approvals WHERE id = ?').get(a.approvalId).consumed_at, null);
  } finally { f.close(); }
});

test('two independent dispatchers consume one approval once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pf-approval-test-'));
  const path = join(dir, 'store.sqlite');
  const f = fixture(path);
  const workers = [];
  try {
    const a = f.approvals.issue({ ...f.input, token: f.approver.token, expiresAt: 500 }, 100);
    const gate = new SharedArrayBuffer(4);
    const ready = [];
    const results = [];
    for (let i = 0; i < 2; i++) {
      const worker = new Worker(new URL('./fixtures/approval-claim-worker.mjs', import.meta.url),
        { workerData: { path, input: { ...f.input, ...a }, gate } });
      workers.push(worker);
      ready.push(new Promise((resolve, reject) => {
        worker.on('message', m => { if (m === 'ready') resolve(); });
        worker.on('error', reject);
      }));
      results.push(new Promise((resolve, reject) => {
        worker.on('message', m => { if (m !== 'ready') resolve(m); });
        worker.on('error', reject);
        worker.on('exit', code => { if (code) reject(new Error('Worker exit ' + code)); });
      }));
    }
    await Promise.all(ready);
    Atomics.store(new Int32Array(gate), 0, 1);
    Atomics.notify(new Int32Array(gate), 0);
    assert.deepEqual((await Promise.all(results)).sort(), ['claimed', 'refused']);
  } finally {
    await Promise.all(workers.map(w => w.terminate()));
    f.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('approval binds the exact stored request and rolls back consumption on claim failure', () => {
  const f = fixture();
  try {
    const a = f.approvals.issue({ ...f.input, token: f.approver.token, expiresAt: 500 }, 100);
    const claim = () => f.approvals.claim({ ...f.input, ...a }, 200);
    f.db.prepare('UPDATE operations SET request = ? WHERE id = ?').run('{"command":"remove"}', f.input.operationId);
    assert.equal(claim().kind, 'refused');
    f.db.prepare('UPDATE operations SET request = ? WHERE id = ?').run(f.request.request, f.input.operationId);
    f.db.exec("CREATE TRIGGER fail_claim BEFORE UPDATE OF state ON operations BEGIN SELECT RAISE(ABORT, 'test failure'); END");
    assert.throws(claim, /test failure/);
    assert.equal(f.db.prepare('SELECT consumed_at FROM approvals WHERE id = ?').get(a.approvalId).consumed_at, null);
    assert.equal(f.operations.get('t', 's', f.input.operationId).state, 'queued');
    f.db.exec('DROP TRIGGER fail_claim');
    assert.equal(claim().kind, 'claimed');
  } finally { f.close(); }
});

test('approval requires a current site grant and a valid separate token', () => {
  const f = fixture();
  try {
    const issue = () => f.approvals.issue({ ...f.input, token: f.approver.token, expiresAt: 500 }, 100);
    f.db.prepare('UPDATE tokens SET revoked_at = 50 WHERE digest = ?').run(f.approver.digest);
    assert.equal(issue().kind, 'refused');
    f.db.prepare('UPDATE tokens SET revoked_at = NULL, expires_at = 100 WHERE digest = ?').run(f.approver.digest);
    assert.equal(issue().kind, 'refused');
    f.db.prepare('UPDATE tokens SET expires_at = 1000 WHERE digest = ?').run(f.approver.digest);
    f.db.exec("UPDATE grants SET site = NULL WHERE tenant = 't' AND principal = 'q'");
    assert.equal(issue().kind, 'refused');
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM approvals').get().n, 0);
  } finally { f.close(); }
});

test('approval lifetime is bounded and both credentials and grants remain current', () => {
  const f = fixture();
  try {
    const issue = expiresAt => f.approvals.issue({ ...f.input, token: f.approver.token, expiresAt }, 100);
    assert.equal(issue(300101).kind, 'refused');
    assert.equal(issue(Number.MAX_SAFE_INTEGER).kind, 'refused');
    assert.equal(issue(300100).kind, 'approved');
    const a = issue(500);
    const claim = () => f.approvals.claim({ ...f.input, ...a }, 200);
    for (const [credential, principal, action] of [
      [f.requester, 'p', 'sites.restore'], [f.approver, 'q', 'operations.approve'],
    ]) {
      f.db.prepare('UPDATE tokens SET revoked_at = 150 WHERE digest = ?').run(credential.digest);
      assert.equal(claim().kind, 'refused');
      f.db.prepare('UPDATE tokens SET revoked_at = NULL, expires_at = 200 WHERE digest = ?').run(credential.digest);
      assert.equal(claim().kind, 'refused');
      f.db.prepare('UPDATE tokens SET expires_at = 1000 WHERE digest = ?').run(credential.digest);
      f.db.prepare('DELETE FROM grants WHERE tenant = ? AND principal = ? AND action = ?').run('t', principal, action);
      assert.equal(claim().kind, 'refused');
      assert.equal(f.operations.get('t', 's', f.input.operationId).state, 'queued');
      assert.equal(f.db.prepare('SELECT consumed_at FROM approvals WHERE id = ?').get(a.approvalId).consumed_at, null);
      f.db.prepare('INSERT INTO grants VALUES (?, ?, ?, ?)').run('t', principal, 's', action);
    }
    assert.equal(claim().kind, 'claimed');
  } finally { f.close(); }
});

test('issuance requires requester authority and a queued operation with a request', () => {
  const f = fixture();
  try {
    const issue = () => f.approvals.issue({ ...f.input, token: f.approver.token, expiresAt: 500 }, 100);
    f.db.exec("DELETE FROM grants WHERE tenant='t' AND principal='p' AND action='sites.restore'");
    assert.equal(issue().kind, 'refused');
    f.db.exec("INSERT INTO grants VALUES ('t','p','s','sites.restore')");
    f.db.prepare("UPDATE operations SET state='running' WHERE id=?").run(f.input.operationId);
    assert.equal(issue().kind, 'refused');
    f.db.prepare("UPDATE operations SET state='queued', request='' WHERE id=?").run(f.input.operationId);
    assert.equal(issue().kind, 'refused');
  } finally { f.close(); }
});

test('claim refuses inconsistent approval records without changing state', () => {
  for (const field of ['consumed_at', 'requester', 'approver', 'config_revision', 'digest', 'state']) {
    const f = fixture();
    try {
      const a = f.approvals.issue({ ...f.input, token: f.approver.token, expiresAt: 500 }, 100);
      if (field === 'consumed_at') f.db.prepare('UPDATE approvals SET consumed_at=150 WHERE id=?').run(a.approvalId);
      if (field === 'requester') f.db.prepare("UPDATE approvals SET requester='other' WHERE id=?").run(a.approvalId);
      if (field === 'approver') {
        f.db.exec("INSERT INTO grants VALUES ('t','p','s','operations.approve')");
        f.db.prepare("UPDATE approvals SET approver='p', approver_token=? WHERE id=?").run(f.requester.digest, a.approvalId);
      }
      if (field === 'config_revision') f.db.prepare("UPDATE approvals SET config_revision='other' WHERE id=?").run(a.approvalId);
      if (field === 'digest') a.approvalDigest = '0'.repeat(64);
      if (field === 'state') f.db.prepare("UPDATE operations SET state='running' WHERE id=?").run(f.input.operationId);
      assert.equal(f.approvals.claim({ ...f.input, ...a }, 200).kind, 'refused', field);
      assert.equal(f.db.prepare('SELECT consumed_at FROM approvals WHERE id=?').get(a.approvalId).consumed_at,
        field === 'consumed_at' ? 150 : null);
    } finally { f.close(); }
  }
});

test('submission derives action and approval cannot substitute authority', () => {
  const f = fixture();
  try {
    const input = { ...f.request, key: 'remove', request: '{"command":"remove"}' };
    const op = f.operations.submit(input, 100).operation;
    assert.equal(op.required_action, 'sites.remove');
    assert.equal(op.requester_token, f.requester.digest);
    const issue = () => f.approvals.issue({ ...f.input, operationId: op.id, token: f.approver.token,
      action: 'sites.write', requesterToken: f.approver.token, expiresAt: 500 }, 100);
    f.db.exec("INSERT INTO grants VALUES ('t','p','s','sites.write')");
    assert.equal(issue().kind, 'refused');
    f.db.exec("INSERT INTO grants VALUES ('t','p','s','sites.remove')");
    assert.equal(issue().kind, 'approved');
    f.db.prepare("UPDATE operations SET required_action='sites.write' WHERE id=?").run(op.id);
    assert.equal(issue().kind, 'refused');
    assert.throws(() => f.operations.submit({ ...input, key: 'bad', request: '{}' }), /Invalid authorized/);
  } finally { f.close(); }
});

test('requester credential must belong to the operation principal', () => {
  const f = fixture();
  try {
    f.db.exec("INSERT INTO grants VALUES ('t','q','s','sites.restore')");
    f.db.prepare('UPDATE operations SET requester_token=? WHERE id=?').run(f.approver.digest, f.input.operationId);
    assert.equal(f.approvals.issue({ ...f.input, token: f.approver.token, expiresAt: 500 }, 100).kind, 'refused');
  } finally { f.close(); }
});

test('legacy approval schema migrates without authorizing old records', () => {
  const f = fixture();
  try {
    f.db.exec("DROP TABLE approvals; CREATE TABLE approvals (id TEXT PRIMARY KEY, approver TEXT NOT NULL, requester TEXT NOT NULL, tenant TEXT NOT NULL, site TEXT NOT NULL, operation_id TEXT NOT NULL, expires_at INTEGER NOT NULL, consumed_at INTEGER, digest TEXT NOT NULL, config_revision TEXT NOT NULL)");
    const store = approvalStore(f.db);
    const columns = f.db.prepare('PRAGMA table_info(approvals)').all().map(c => c.name);
    for (const column of ['action', 'requester_token', 'approver_token']) assert.ok(columns.includes(column));
    assert.equal(store.issue({ ...f.input, token: f.approver.token, expiresAt: 500 }, 100).kind, 'approved');
  } finally { f.close(); }
});

test('approval digest includes the required action', () => {
  const fields = { tenant: 't', requester: 'p', site: 's', operationId: 'id',
    expiresAt: 500, request: '{}', configRevision: 'r', action: 'sites.restore' };
  assert.notEqual(approvalDigest(fields), approvalDigest({ ...fields, action: 'sites.remove' }));
});
