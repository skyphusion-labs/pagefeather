import { createHash, randomUUID } from 'node:crypto';
import { actions } from './actions.mjs';
import { publicResult } from './public-result.mjs';

// The transport validates the full request before submission. Map its command
// to authority here so approval cannot substitute a different action.
const commandActions = new Map([
  ['write', actions.write], ['restore', actions.restore],
  ['remove', actions.remove], ['delete_data', actions.deleteData],
]);
export function requiredAction(request) {
  try { return commandActions.get(JSON.parse(request)?.command) ?? null; }
  catch { return null; }
}

export function operationStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS operations (
      id TEXT PRIMARY KEY, tenant TEXT NOT NULL, principal TEXT NOT NULL,
      site TEXT NOT NULL, key TEXT NOT NULL, digest TEXT NOT NULL,
      state TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL, request TEXT NOT NULL,
      result TEXT, UNIQUE(tenant, principal, key)
    );
    CREATE INDEX IF NOT EXISTS operations_site ON operations(tenant, site, created);
  `);
  const columns = new Set(db.prepare('PRAGMA table_info(operations)').all().map(c => c.name));
  for (const column of ['required_action', 'requester_token']) {
    if (!columns.has(column)) db.exec('ALTER TABLE operations ADD COLUMN ' + column + ' TEXT');
  }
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
    historyPage(tenant, site, { limit = 50, cursor = null } = {}) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid limit');
      let position = null;
      if (cursor !== null) {
        if (typeof cursor !== 'string' || cursor.length > 256 || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
          throw new Error('Invalid cursor');
        }
        try { position = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')); }
        catch { throw new Error('Invalid cursor'); }
        if (!Array.isArray(position) || position.length !== 2 ||
            !Number.isSafeInteger(position[0]) || typeof position[1] !== 'string' ||
            !/^[a-f0-9-]{36}$/.test(position[1])) throw new Error('Invalid cursor');
      }
      const rows = position
        ? db.prepare('SELECT * FROM operations WHERE tenant = ? AND site = ? AND (created < ? OR (created = ? AND id > ?)) ORDER BY created DESC, id ASC LIMIT ?')
          .all(tenant, site, position[0], position[0], position[1], limit + 1)
        : db.prepare('SELECT * FROM operations WHERE tenant = ? AND site = ? ORDER BY created DESC, id ASC LIMIT ?')
          .all(tenant, site, limit + 1);
      const more = rows.length > limit;
      if (more) rows.pop();
      const last = rows.at(-1);
      return { operations: rows, nextCursor: more ? Buffer.from(JSON.stringify([last.created, last.id])).toString('base64url') : null };
    },
    history(tenant, site, limit = 50) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid limit');
      return db.prepare('SELECT * FROM operations WHERE tenant = ? AND site = ? ORDER BY created DESC, id LIMIT ?')
        .all(tenant, site, limit);
    },
  };
}
