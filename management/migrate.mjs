// Operator command: node management/migrate.mjs /absolute/path/to/auth.db
// Stop the service and make a backup first. The change is one transaction.
import { existsSync, readFileSync } from 'node:fs';
import process from 'node:process';
import { sqliteDriver, sqliteStore } from './sqlite.mjs';
import { migrateStore } from './schema.mjs';

const path = process.argv[2];
if (!path || !existsSync(path)) throw new Error('Give the path of an existing management database');
const store = sqliteStore(path);
try {
  const { from, to } = await migrateStore(sqliteDriver(store.db),
    readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  console.log(from === to ? 'The store already has version ' + to : 'Migrated the store from version ' + from + ' to ' + to);
} finally { store.close(); }
