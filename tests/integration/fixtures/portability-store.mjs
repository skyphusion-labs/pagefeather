// A real local store with retained retries, approvals and uncertain outcomes.
import { readFileSync } from 'node:fs';
import { sqliteStore } from '../../../management/sqlite.mjs';
import { issueToken } from '../../../management/auth.mjs';
import { operationStore } from '../../../management/operations.mjs';
import { approvalStore } from '../../../management/approvals.mjs';

export function portabilityStore(path = ':memory:') {
  const store = sqliteStore(path);
  try {
    store.db.exec(readFileSync(new URL('../../../management/fixtures/schema-v1.sql', import.meta.url), 'utf8'));
    store.db.exec(`
      INSERT INTO tenants VALUES ('t'), ('other');
      INSERT INTO principals VALUES ('t','requester'), ('t','approver'), ('other','requester');
      INSERT INTO sites VALUES ('t','site'), ('other','site');
      INSERT INTO grants VALUES ('t','requester','site','sites.write'),
        ('t','requester','site','sites.read'), ('t','approver','site','operations.approve');
    `);
    const requester = issueToken(), approver = issueToken(), revoked = issueToken(), expired = issueToken();
    const token = store.db.prepare('INSERT INTO tokens VALUES (?, ?, ?, ?, ?)');
    token.run(requester.digest, 't', 'requester', 1000, null);
    token.run(approver.digest, 't', 'approver', 1000, null);
    token.run(revoked.digest, 't', 'requester', 1000, 50);
    token.run(expired.digest, 't', 'requester', 20, null);
    const operations = operationStore(store.db);
    const approvals = approvalStore(store.db);
    const entries = {};
    for (const key of ['completed', 'partial', 'unknown', 'queued', 'retained']) {
      const request = { tenant: 't', principal: 'requester', site: 'site', key,
        request: JSON.stringify({ command: 'write', value: key }), requesterDigest: requester.digest };
      const submitted = operations.submit(request, 60);
      if (submitted.kind !== 'accepted') throw new Error('Fixture submission failed');
      const id = submitted.operation.id;
      const scope = { tenant: 't', site: 'site', operationId: id, configRevision: 'fixture-revision' };
      const approval = approvals.issue({ ...scope, token: approver.token, expiresAt: 500 }, 100);
      if (approval.kind !== 'approved') throw new Error('Fixture approval failed');
      if (key !== 'queued') {
        if (approvals.claim({ ...scope, ...approval }, 200).kind !== 'claimed') throw new Error('Fixture claim failed');
        if (key !== 'unknown') {
          const state = key === 'partial' ? 'partial' : 'completed';
          const code = state === 'partial' ? 3 : 0;
          if (!operations.finish(id, state, { code, ok: code === 0, error: code ? { kind: 'partial' } : null }, 210)) {
            throw new Error('Fixture completion failed');
          }
        }
      }
      entries[key] = { id, request, scope, approval };
    }
    if (operations.recover(220) !== 1) throw new Error('Fixture recovery failed');
    operations.prune(215);
    return { ...store, operations, approvals, entries, requester, approver, revoked, expired };
  } catch (error) {
    store.close();
    throw error;
  }
}
