// The old synchronous store of schema version 1. It makes rows for the tests of
// the snapshot, transfer and backup code, which reads version 1 only. It refuses
// a store of any other version. Product code writes only through ../store.mjs.
import { createHash, randomUUID } from 'node:crypto';
import { tokenDigest } from '../auth.mjs';
import { actions, requiredAction } from '../actions.mjs';
import { operationStore as readStore } from '../operations.mjs';
import { publicResult } from '../public-result.mjs';

function versionOne(db) {
  const versions = db.prepare('SELECT version FROM schema_version').all().map(row => row.version);
  if (versions.length !== 1 || versions[0] !== 1) throw new Error('This test store is for schema version 1 only');
}

export function operationStore(db) {
  versionOne(db);
  const reads = readStore(db);
  const find = db.prepare('SELECT * FROM operations WHERE tenant = ? AND principal = ? AND key = ?');
  const insert = db.prepare('INSERT OR IGNORE INTO operations (id, tenant, principal, site, key, digest, state, created, updated, request, result, required_action, requester_token) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)');
  return {
    // request is the validated, canonical JSON string from the transport.
    submit({ tenant, principal, site, key, request, requesterDigest = null }, now = Date.now()) {
      if (![tenant, principal, site, key, request].every(x => typeof x === 'string' && x.length > 0) ||
          key.length > 128 || request.length > 65536) throw new Error('Invalid submission');
      try {
        if (JSON.stringify(JSON.parse(request)) !== request) throw new Error();
      } catch { throw new Error('Invalid canonical request'); }
      const action = requesterDigest === null ? null : requiredAction(request);
      if (requesterDigest !== null && (!action || typeof requesterDigest !== 'string' ||
          !/^[a-f0-9]{64}$/.test(requesterDigest))) throw new Error('Invalid authorized submission');
      const digest = createHash('sha256').update(JSON.stringify([site, request])).digest('hex');
      insert.run(randomUUID(), tenant, principal, site, key, digest, 'queued', now, now, request, action, requesterDigest);
      const row = find.get(tenant, principal, key);
      if (!row || row.digest !== digest || row.required_action !== action || row.requester_token !== requesterDigest) return { kind: 'conflict' };
      return { kind: 'accepted', operation: row };
    },
    get(tenant, site, id) { return reads.get(tenant, site, id); },
    finish(id, state, result, now = Date.now()) {
      if (!['completed', 'refused', 'failed', 'partial', 'unknown'].includes(state)) {
        throw new Error('Invalid terminal state');
      }
      // Store only the public projection. Raw CLI output never enters this table.
      return db.prepare("UPDATE operations SET state = ?, result = ?, updated = ? WHERE id = ? AND state = 'running'")
        .run(state, JSON.stringify(publicResult(result)), now, id).changes === 1;
    },
    recover(now = Date.now()) {
      // Call only after exclusive ownership of the executor is established.
      return db.prepare("UPDATE operations SET state = 'unknown', updated = ? WHERE state = 'running'")
        .run(now).changes;
    },
    prune(before) {
      if (!Number.isSafeInteger(before)) throw new Error('Invalid retention cutoff');
      // Keep the key, digest, ID and outcome for the lifetime of the store.
      // Partial and unknown effects remain available for reconciliation.
      return db.prepare("UPDATE operations SET request = '', result = NULL WHERE updated < ? AND request != '' AND state IN ('completed', 'refused')")
        .run(before).changes;
    },
    historyPage(tenant, site, options) { return reads.historyPage(tenant, site, options); },
  };
}

const refused = () => ({ kind: 'refused' });
const text = value => typeof value === 'string' && value.length > 0 && value.length <= 256;
const MAX_APPROVAL_MS = 300000;
const timestamp = value => Number.isSafeInteger(value) && value >= 0;

// Versioned tuple. request is the exact validated canonical JSON stored by submit.
function approvalDigest({ tenant, requester, site, operationId, expiresAt, request, configRevision, action }) {
  return createHash('sha256').update(JSON.stringify([
    2, tenant, requester, site, operationId, expiresAt, request, configRevision, action,
  ]), 'utf8').digest('hex');
}

export function approvalStore(db) {
  versionOne(db);
  // schema.sql owns the table. Old approvals lack credential bindings and remain
  // unusable, because claim refuses a row without an action.
  db.exec('PRAGMA busy_timeout = 5000');
  const operation = db.prepare('SELECT * FROM operations WHERE tenant = ? AND site = ? AND id = ?');
  const approval = db.prepare('SELECT * FROM approvals WHERE tenant = ? AND site = ? AND operation_id = ? AND id = ?');
  const grant = db.prepare('SELECT 1 FROM grants WHERE tenant = ? AND principal = ? AND site = ? AND action = ? LIMIT 1');
  const token = db.prepare('SELECT tenant, principal, expires_at, revoked_at FROM tokens WHERE digest = ?');

  function current(digest, tenant, principal, site, action, now) {
    if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) return false;
    const identity = token.get(digest);
    return !!identity && identity.tenant === tenant && identity.principal === principal &&
      identity.revoked_at === null && timestamp(identity.expires_at) && identity.expires_at > now &&
      !!grant.get(tenant, principal, site, action);
  }
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  function validScope(input) {
    return input && [input.tenant, input.site, input.operationId, input.configRevision].every(text);
  }
  return {
    // token comes from a separate authenticated approval request. The server
    // supplies configRevision; callers cannot choose the execution configuration.
    issue(input, now = Date.now()) {
      if (!validScope(input) || !timestamp(now) || !timestamp(input.expiresAt) ||
          input.expiresAt <= now || input.expiresAt - now > MAX_APPROVAL_MS ||
          typeof input.token !== 'string' ||
          !/^[A-Za-z0-9_-]{43}$/.test(input.token)) return refused();
      return transaction(() => {
        const identity = token.get(tokenDigest(input.token));
        const row = operation.get(input.tenant, input.site, input.operationId);
        if (!identity || identity.tenant !== input.tenant || identity.revoked_at !== null ||
            !timestamp(identity.expires_at) || identity.expires_at <= now ||
            !row || row.state !== 'queued' || !row.request || identity.principal === row.principal ||
            !grant.get(input.tenant, identity.principal, input.site, actions.approve)) return refused();
        const requesterToken = row.requester_token;
        const action = row.required_action;
        // requiredAction maps only supported writes. Reject unbound legacy rows.
        if (!action || requiredAction(row.request) !== action || !current(requesterToken, input.tenant, row.principal, input.site, action, now)) return refused();
        const approverToken = tokenDigest(input.token);
        const approvalId = randomUUID();
        const digest = approvalDigest({ ...input, requester: row.principal, request: row.request, action });
        db.prepare('INSERT INTO approvals (id, approver, requester, tenant, site, operation_id, expires_at, consumed_at, digest, config_revision, action, requester_token, approver_token) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)')
          .run(approvalId, identity.principal, row.principal, input.tenant, input.site,
            input.operationId, input.expiresAt, digest, input.configRevision, action, requesterToken, approverToken);
        return { kind: 'approved', approvalId, approvalDigest: digest };
      });
    },
    // No executor may start until this transaction returns claimed.
    claim(input, now = Date.now()) {
      if (!validScope(input) || !timestamp(now) || !text(input.approvalId) ||
          typeof input.approvalDigest !== 'string' || !/^[a-f0-9]{64}$/.test(input.approvalDigest)) return refused();
      return transaction(() => {
        const a = approval.get(input.tenant, input.site, input.operationId, input.approvalId);
        const row = operation.get(input.tenant, input.site, input.operationId);
        if (!a || !row || row.state !== 'queued' || !row.request || a.consumed_at !== null ||
            a.expires_at <= now || a.requester !== row.principal || a.approver === row.principal ||
            a.config_revision !== input.configRevision || a.digest !== input.approvalDigest ||
            !a.action || requiredAction(row.request) !== a.action || a.action !== row.required_action || a.requester_token !== row.requester_token ||
            !current(a.approver_token, input.tenant, a.approver, input.site, actions.approve, now) ||
            !current(a.requester_token, input.tenant, row.principal, input.site, a.action, now)) return refused();
        const digest = approvalDigest({ ...input, requester: row.principal,
          expiresAt: a.expires_at, request: row.request, action: a.action });
        if (digest !== a.digest) return refused();
        const consumed = db.prepare('UPDATE approvals SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL')
          .run(now, a.id).changes;
        const claimed = db.prepare("UPDATE operations SET state = 'running', updated = ? WHERE id = ? AND state = 'queued'")
          .run(now, row.id).changes;
        if (consumed !== 1 || claimed !== 1) throw new Error('Approval transaction invariant failed');
        return { kind: 'claimed', operationId: row.id };
      });
    },
  };
}
