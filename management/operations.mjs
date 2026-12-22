import { historyQuery } from './history.mjs';

// The synchronous reads that the local service uses. Each write goes through the
// contract in store.mjs.
export function operationStore(db) {
  const get = db.prepare('SELECT * FROM operations WHERE tenant = ? AND site = ? AND id = ?');
  return {
    get(tenant, site, id) { return get.get(tenant, site, id) ?? null; },
    historyPage(tenant, site, options) {
      const query = historyQuery(tenant, site, options);
      return query.page(db.prepare(query.sql).all(...query.params));
    },
  };
}
