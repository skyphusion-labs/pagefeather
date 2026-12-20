import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { sqliteStore } from '../../management/sqlite.mjs';
import { issueToken } from '../../management/auth.mjs';
import { operationStore } from '../../management/operations.mjs';
import { approvalStore } from '../../management/approvals.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

// Obtain revisions from the real planner after a saved-record round trip.
function candidates() {
  const script = `
import copy, json, pathlib, sys
root = pathlib.Path(sys.argv[1])
sys.path.insert(0, str(root / "deploy/wfp"))
import package_manifest as planner
fixture = json.loads((root / "tests/integration/fixtures/package-preview-v1.json").read_text())
records = fixture["recovery_records"]
base = planner.enroll("example", records["build"], records["settings"], "db-1",
                      "release-1", "7.2", fixture["manifest"]["packages"])
saved = json.loads(json.dumps(planner.attach(base["build_inputs"], base)))
restored = planner.restore(saved, base["settings"], "example", "db-1")
revision = saved["package_manifest"]["revision"]
first = planner.plan(restored, revision, fixture["changes"])
changed = copy.deepcopy(fixture["changes"])
changed[0]["sha256"] = "d" * 64
second = planner.plan(restored, revision, changed)
print(json.dumps([first["revision"], second["revision"]]))
`;
  const result = spawnSync('python3', ['-I', '-c', script, root], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('a changed saved candidate cannot consume the original approval', async () => {
  const [original, changed] = candidates();
  assert.notEqual(original, changed);
  const dir = mkdtempSync(join(tmpdir(), 'pf-identity-'));
  const path = join(dir, 'store.sqlite');
  const store = sqliteStore(path);
  const workers = [];
  try {
    store.db.exec(readFileSync(new URL('../../management/schema.sql', import.meta.url), 'utf8'));
    store.db.exec("INSERT INTO tenants VALUES ('t'); INSERT INTO principals VALUES ('t','requester'),('t','approver'); INSERT INTO sites VALUES ('t','example'); INSERT INTO grants VALUES ('t','approver','example','operations.approve'),('t','requester','example','sites.write')");
    const requester = issueToken(), approver = issueToken();
    const token = store.db.prepare('INSERT INTO tokens VALUES (?, ?, ?, ?, NULL)');
    token.run(requester.digest, 't', 'requester', 1000);
    token.run(approver.digest, 't', 'approver', 1000);
    const operations = operationStore(store.db);
    const approvals = approvalStore(store.db);
    const request = { tenant: 't', principal: 'requester', site: 'example', key: 'retry',
      request: JSON.stringify({ command: 'write', revision: original }), requesterDigest: requester.digest };
    const submitted = operations.submit(request, 10);
    assert.equal(submitted.kind, 'accepted');
    const operationId = submitted.operation.id;
    assert.equal(operations.submit(request, 11).operation.id, operationId);
    assert.equal(operations.submit({ ...request, request: JSON.stringify({
      command: 'write', revision: changed,
    }) }, 12).kind, 'conflict');
    const scope = { tenant: 't', site: 'example', operationId, configRevision: 'config-1' };
    assert.equal(approvals.issue({ ...scope, token: requester.token, expiresAt: 500 }, 100).kind, 'refused');
    const approval = approvals.issue({ ...scope, token: approver.token, expiresAt: 500 }, 100);
    assert.equal(approval.kind, 'approved');
    const claim = configRevision => approvals.claim({ ...scope, ...approval, configRevision }, 200).kind;
    assert.equal(claim('config-2'), 'refused');
    assert.equal(operations.get('t', 'example', operationId).state, 'queued');
    const consumed = () => store.db.prepare('SELECT consumed_at FROM approvals WHERE id=?').get(approval.approvalId).consumed_at;
    assert.equal(consumed(), null);
    // A changed stored request must also fail with the original revision.
    store.db.prepare('UPDATE operations SET request=? WHERE id=?')
      .run(JSON.stringify({ command: 'write', revision: changed }), operationId);
    assert.equal(claim('config-1'), 'refused');
    assert.equal(consumed(), null);
    store.db.prepare('UPDATE operations SET request=? WHERE id=?').run(request.request, operationId);
    const gate = new SharedArrayBuffer(4);
    const ready = [], results = [];
    for (let i = 0; i < 2; i++) {
      const worker = new Worker(new URL('./fixtures/approval-claim-worker.mjs', import.meta.url),
        { workerData: { path, input: { ...scope, ...approval }, gate } });
      workers.push(worker);
      ready.push(new Promise((resolve, reject) => {
        worker.on('message', m => { if (m === 'ready') resolve(); });
        worker.on('error', reject);
        worker.on('exit', code => { if (code) reject(new Error('Worker exit ' + code)); });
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
    const claims = await Promise.all(results);
    assert.deepEqual([...claims].sort(), ['claimed', 'refused']);
    assert.equal(claims.filter(kind => kind === 'claimed').length, 1);
    assert.equal(consumed(), 200);
    assert.equal(operations.get('t', 'example', operationId).state, 'running');
    assert.equal(claim('config-1'), 'refused');
  } finally {
    await Promise.all(workers.map(w => w.terminate()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a write grant cannot approve a stored remove request', () => {
  const store = sqliteStore(':memory:');
  try {
    store.db.exec(readFileSync(new URL('../../management/schema.sql', import.meta.url), 'utf8'));
    store.db.exec("INSERT INTO tenants VALUES ('t'); INSERT INTO principals VALUES ('t','requester'),('t','approver'); INSERT INTO sites VALUES ('t','example'); INSERT INTO grants VALUES ('t','approver','example','operations.approve'),('t','requester','example','sites.write')");
    const requester = issueToken(), approver = issueToken();
    const token = store.db.prepare('INSERT INTO tokens VALUES (?, ?, ?, ?, NULL)');
    token.run(requester.digest, 't', 'requester', 1000);
    token.run(approver.digest, 't', 'approver', 1000);
    const operations = operationStore(store.db);
    const approvals = approvalStore(store.db);
    const submitted = operations.submit({ tenant: 't', principal: 'requester', site: 'example',
      key: 'remove', request: JSON.stringify({ command: 'remove' }), requesterDigest: requester.digest }, 10);
    assert.equal(submitted.kind, 'accepted');
    const operationId = submitted.operation.id;
    const scope = { tenant: 't', site: 'example', operationId, configRevision: 'revision-1' };
    const issue = () => approvals.issue({ ...scope, token: approver.token, expiresAt: 500 }, 100);
    assert.equal(issue().kind, 'refused');
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM approvals').get().n, 0);
    assert.equal(operations.get('t', 'example', operationId).state, 'queued');
    store.db.exec("INSERT INTO grants VALUES ('t','requester','example','sites.remove')");
    const approval = issue();
    assert.equal(approval.kind, 'approved');
    store.db.exec("DELETE FROM grants WHERE principal='requester' AND action='sites.remove'");
    assert.equal(approvals.claim({ ...scope, ...approval }, 200).kind, 'refused');
    assert.equal(store.db.prepare('SELECT consumed_at FROM approvals WHERE id=?').get(approval.approvalId).consumed_at, null);
    assert.equal(operations.get('t', 'example', operationId).state, 'queued');
    store.db.exec("INSERT INTO grants VALUES ('t','requester','example','sites.remove')");
    assert.equal(approvals.claim({ ...scope, ...approval }, 200).kind, 'claimed');
    assert.equal(approvals.claim({ ...scope, ...approval }, 200).kind, 'refused');
  } finally { store.close(); }
});
