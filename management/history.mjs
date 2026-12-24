// The history query and its cursor, shared by the local and portable stores.
export function historyQuery(tenant, site, { limit = 50, cursor = null } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid limit');
  let position = null;
  if (cursor !== null) {
    if (typeof cursor !== 'string' || cursor.length > 256 || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
      throw new Error('Invalid cursor');
    }
    try { position = JSON.parse(atob(cursor.replaceAll('-', '+').replaceAll('_', '/'))); }
    catch { throw new Error('Invalid cursor'); }
    if (!Array.isArray(position) || position.length !== 2 ||
        !Number.isSafeInteger(position[0]) || typeof position[1] !== 'string' ||
        !/^[a-f0-9-]{36}$/.test(position[1])) throw new Error('Invalid cursor');
  }
  return {
    sql: 'SELECT * FROM operations WHERE tenant = ? AND site = ?' +
      (position ? ' AND (created < ? OR (created = ? AND id > ?))' : '') +
      ' ORDER BY created DESC, id ASC LIMIT ?',
    params: [tenant, site, ...(position ? [position[0], position[0], position[1]] : []), limit + 1],
    page(rows) {
      const operations = rows.slice(0, limit);
      const last = operations.at(-1);
      return { operations, nextCursor: rows.length <= limit ? null :
        btoa(JSON.stringify([last.created, last.id])).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '') };
    },
  };
}
