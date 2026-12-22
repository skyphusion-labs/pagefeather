import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sqliteStore } from '../../management/sqlite.mjs';
import { issueToken } from '../../management/auth.mjs';
import { operationStore } from '../../management/operations.mjs';
import { approvalStore } from '../../management/approvals.mjs';

test('restart preserves unknown and partial outcomes without replay', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pf-recovery-'));
  const path = join(dir, 'store.sqlite');
  let store;
  try {
    store = sqliteStore(path);
    store.db.exec(readFileSync(new URL('../../management/fixtures/schema-v1.sql', import.meta.url), 'utf8'));
    store.db.exec("INSERT INTO tenants VALUES ('t'),('other'); INSERT INTO principals VALUES ('t','requester'),('t','approver'),('other','requester'); INSERT INTO sites VALUES ('t','site'),('other','site'); INSERT INTO grants VALUES ('t','requester','site','sites.write'),('t','approver','site','operations.approve')");
    const requester = issueToken(), approver = issueToken(), replacement = issueToken();
    const token = store.db.prepare('INSERT INTO tokens VALUES (?, ?, ?, ?, NULL)');
    token.run(requester.digest, 't', 'requester', 1000);
    token.run(approver.digest, 't', 'approver', 1000);
    token.run(replacement.digest, 't', 'requester', 1000);
    let operations = operationStore(store.db);
    let approvals = approvalStore(store.db);
    const input = { tenant: 't', principal: 'requester', site: 'site', key: 'lost',
      request: JSON.stringify({ command: 'write', value: 'original' }), requesterDigest: requester.digest };
    let claims = 0;
    const claim = (scope, approval, now) => {
      const result = approvals.claim({ ...scope, ...approval }, now);
      if (result.kind === 'claimed') claims++;
      return result.kind;
    };
    const start = key => {
      const request = { ...input, key };
      const submitted = operations.submit(request, 10);
      assert.equal(submitted.kind, 'accepted');
      const id = submitted.operation.id;
      const scope = { tenant: 't', site: 'site', operationId: id, configRevision: 'config-1' };
      const approval = approvals.issue({ ...scope, token: approver.token, expiresAt: 500 }, 100);
      assert.equal(approval.kind, 'approved');
      assert.equal(claim(scope, approval, 200), 'claimed');
      return { request, id, scope, approval };
    };
    const lost = start('lost');
    const partial = start('partial');
    const result = { code: 3, ok: false, error: { kind: 'partial' } };
    assert.equal(operations.finish(partial.id, 'partial', result, 210), true);
    assert.equal(operations.get('t', 'site', lost.id).state, 'running');
    assert.equal(claims, 2);
    store.close();
    store = null;

    store = sqliteStore(path);
    operations = operationStore(store.db);
    approvals = approvalStore(store.db);
    assert.equal(operations.recover(300), 1, 'one interrupted operation must be recovered');
    assert.equal(operations.recover(301), 0);
    for (const [entry, state] of [[lost, 'unknown'], [partial, 'partial']]) {
      const row = operations.get('t', 'site', entry.id);
      assert.equal(row.state, state);
      assert.equal(row.request, entry.request.request);
      assert.equal(row.requester_token, requester.digest);
      assert.equal(row.required_action, 'sites.write');
      const retry = operations.submit(entry.request, 310);
      assert.equal(retry.kind, 'accepted');
      assert.equal(retry.operation.id, entry.id);
      assert.equal(retry.operation.state, state);
      assert.equal(operations.submit({ ...entry.request, request: JSON.stringify({
        command: 'write', value: 'changed',
      }) }, 310).kind, 'conflict');
      assert.equal(operations.submit({ ...entry.request, requesterDigest: replacement.digest }, 310).kind, 'conflict');
      assert.equal(approvals.issue({ ...entry.scope, token: approver.token, expiresAt: 500 }, 310).kind, 'refused');
      assert.equal(claim(entry.scope, entry.approval, 310), 'refused');
      assert.equal(operations.get('other', 'site', entry.id), null);
      assert.equal(operations.get('t', 'other-site', entry.id), null);
    }
    assert.equal(operations.get('t', 'site', lost.id).result, null);
    assert.deepEqual(JSON.parse(operations.get('t', 'site', partial.id).result), result);
    assert.deepEqual(operations.historyPage('other', 'site').operations, []);
    assert.equal(claims, 2, 'restart and retry must not claim another operation');
  } finally {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
