import { DatabaseSync } from 'node:sqlite';
import { authStore } from './sql-store.mjs';
import { StoreError, WORK, checkStatement } from './store-driver.mjs';

export function sqliteStore(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON');
  return {
    db,
    ...authStore((sql, parameters) => db.prepare(sql).all(...parameters)),
    close: () => db.close(),
  };
}

// The local driver. Each method runs to its end without a pause, so two calls
// on one connection cannot mix. Other connections wait for the write lock.
export function sqliteDriver(db) {
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000');
  function run(statement) {
    const { sql, params } = checkStatement(statement);
    const prepared = db.prepare(sql);
    if (prepared.columns().length) return { rows: prepared.all(...params).map(row => ({ ...row })), changes: 0 };
    return { rows: [], changes: Number(prepared.run(...params).changes) };
  }
  return {
    work: WORK.any,
    async atomic(statements) {
      if (!Array.isArray(statements) || !statements.length || db.isTransaction) throw new StoreError('unavailable');
      let committing = false;
      try {
        db.exec('BEGIN IMMEDIATE');
        const results = statements.map(run);
        committing = true;
        db.exec('COMMIT');
        return results;
      } catch (cause) {
        // A rollback proves that nothing was stored. A failed COMMIT that left no
        // open transaction proves nothing.
        const open = db.isTransaction;
        try { if (open) db.exec('ROLLBACK'); }
        catch { throw new StoreError('unknown', { cause }); }
        throw new StoreError(committing && !open ? 'unknown' : 'unavailable', { cause });
      }
    },
    async read(statement) {
      try { return { rows: run(statement).rows, changes: 0 }; }
      catch (cause) { throw new StoreError('unavailable', { cause }); }
    },
  };
}
