import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { sqliteStore } from '../../management/sqlite.mjs';
import { testStore } from '../../management/fixtures/store-v2.mjs';
import { newClaimId } from '../../management/store.mjs';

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
    const { store: { operations, approvals }, tokens: { requester, approver } } = await testStore(store.db, {
      tenant: 't', sites: ['example'],
      people: { requester: [['example', 'sites.write']], approver: [['example', 'operations.approve']] },
    });
    const operationId = newClaimId();
    const request = { tenant: 't', site: 'example', key: 'retry', request: JSON.stringify({ command: 'write', revision: original }),
      action: 'sites.write', requesterDigest: requester.digest, ttl: 60000 };
    assert.equal((await operations.submit({ ...request, claimId: operationId })).kind, 'won');
    const retry = await operations.submit({ ...request, claimId: newClaimId() });
    assert.equal(retry.kind, 'existing');
    assert.equal(retry.operation.id, operationId);
    const changedRequest = JSON.stringify({ command: 'write', revision: changed });
    assert.equal((await operations.submit({ ...request, claimId: newClaimId(), request: changedRequest })).kind, 'conflict');
    const scope = { tenant: 't', site: 'example', operationId, configRevision: 'config-1' };
    const issue = async (approverDigest, claimId) => (await approvals.issue({ ...scope, claimId, approverDigest, ttl: 60000 })).kind;
    assert.equal(await issue(requester.digest, newClaimId()), 'refused');
    const approvalId = newClaimId();
    assert.equal(await issue(approver.digest, approvalId), 'won');
    const claim = async configRevision => (await operations.claim({ ...scope, approvalId, configRevision, claimId: newClaimId() })).kind;
    assert.equal(await claim('config-2'), 'refused');
    assert.equal((await operations.get('t', 'example', operationId)).state, 'queued');
    const consumed = () => store.db.prepare('SELECT consumed_claim FROM approvals WHERE id=?').get(approvalId).consumed_claim;
    assert.equal(consumed(), null);
    // The store does not let the approved request change.
    assert.throws(() => store.db.prepare('UPDATE operations SET request=? WHERE id=?').run(changedRequest, operationId), /permanent/);
    const claimIds = [newClaimId(), newClaimId()];
    const gate = new SharedArrayBuffer(4);
    const ready = [], results = [];
    for (let i = 0; i < 2; i++) {
      const worker = new Worker(new URL('./fixtures/approval-claim-worker.mjs', import.meta.url),
        { workerData: { path, input: { ...scope, approvalId, claimId: claimIds[i] }, gate } });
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
    assert.deepEqual([...claims].sort(), ['refused', 'won']);
    const winner = claimIds[claims.indexOf('won')];
    assert.equal(consumed(), winner);
    const row = await operations.get('t', 'example', operationId);
    assert.equal(row.state, 'running');
    assert.equal(row.run_claim, winner);
    assert.equal(await claim('config-1'), 'refused');
  } finally {
    await Promise.all(workers.map(w => w.terminate()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a write grant cannot submit, approve or start a remove request', async () => {
  const database = sqliteStore(':memory:');
  try {
    const { store, tokens: { requester, approver } } = await testStore(database.db, { tenant: 't', sites: ['example'],
      people: { requester: [['example', 'sites.write']], approver: [['example', 'operations.approve']] } });
    const scope = { tenant: 't', site: 'example' };
    const grant = change => store.grants[change]({ claimId: newClaimId(), actor: 'test', ...scope, principal: 'requester', action: 'sites.remove' });
    const operationId = newClaimId();
    const submit = action => store.operations.submit({ claimId: operationId, ...scope, key: 'remove',
      request: JSON.stringify({ command: 'remove' }), action, requesterDigest: requester.digest, ttl: 60000 });
    await assert.rejects(submit('sites.write'), /Invalid store input: action/);
    assert.equal((await submit('sites.remove')).kind, 'refused');
    assert.equal((await grant('add')).kind, 'won');
    assert.equal((await submit('sites.remove')).kind, 'won');
    const work = { ...scope, operationId, configRevision: 'revision-1' };
    const approvalId = newClaimId();
    const issue = () => store.approvals.issue({ ...work, claimId: approvalId, approverDigest: approver.digest, ttl: 60000 });
    const claim = () => store.operations.claim({ ...work, claimId: newClaimId(), approvalId });
    assert.equal((await grant('remove')).kind, 'won');
    assert.equal((await issue()).kind, 'refused');
    assert.equal(database.db.prepare('SELECT count(*) AS n FROM approvals').get().n, 0);
    assert.equal((await grant('add')).kind, 'won');
    assert.equal((await issue()).kind, 'won');
    assert.equal((await grant('remove')).kind, 'won');
    assert.equal((await claim()).kind, 'refused');
    assert.equal(database.db.prepare('SELECT consumed_at FROM approvals WHERE id=?').get(approvalId).consumed_at, null);
    assert.equal((await store.operations.get('t', 'example', operationId)).state, 'queued');
    assert.equal((await grant('add')).kind, 'won');
    assert.equal((await claim()).kind, 'won');
    assert.equal((await claim()).kind, 'refused');
  } finally { database.close(); }
});
