import { DatabaseSync } from 'node:sqlite';
import { authStore } from './sql-store.mjs';

export function sqliteStore(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON');
  return {
    db,
    ...authStore((sql, parameters) => db.prepare(sql).all(...parameters)),
    close: () => db.close(),
  };
}
