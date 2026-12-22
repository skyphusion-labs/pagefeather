import { createHash, randomUUID } from 'node:crypto';
import { requiredAction } from './actions.mjs';
import { historyQuery } from './history.mjs';
import { publicResult } from './public-result.mjs';

export { requiredAction };

// Synchronous local store. It serves the read routes and the version 1 transfer
// tests. New writes use the contract in store.mjs. schema.sql owns the tables.
export function operationStore(db) {
  const find = db.prepare('SELECT * FROM operations WHERE tenant = ? AND principal = ? AND key = ?');
  const get = db.prepare('SELECT * FROM operations WHERE tenant = ? AND site = ? AND id = ?');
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
    get(tenant, site, id) { return get.get(tenant, site, id) ?? null; },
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
    historyPage(tenant, site, options) {
      const query = historyQuery(tenant, site, options);
      return query.page(db.prepare(query.sql).all(...query.params));
    },
    history(tenant, site, limit = 50) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid limit');
      return db.prepare('SELECT * FROM operations WHERE tenant = ? AND site = ? ORDER BY created DESC, id LIMIT ?')
        .all(tenant, site, limit);
    },
  };
}
