// Operator command: node management/migrate.mjs /absolute/path/to/auth.db
// Stop the service and make a backup first. The change is one transaction.
import { existsSync, readFileSync } from 'node:fs';
import process from 'node:process';
import { sqliteDriver, sqliteStore } from './sqlite.mjs';
import { migrateStore } from './schema.mjs';
import { StoreError } from './store-driver.mjs';

const path = process.argv[2];
if (!path || !existsSync(path)) throw new Error('Give the path of an existing management database');
const store = sqliteStore(path);
try {
  const { from, to } = await migrateStore(sqliteDriver(store.db),
    readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  console.log(from === to ? 'The store already has version ' + to : 'Migrated the store from version ' + from + ' to ' + to);
} catch (cause) {
  if (!(cause instanceof StoreError) || cause.kind !== 'unavailable') throw cause;
  throw new Error('The store was not changed. A site can have more than one running or unknown operation, or a ' +
    'table, index or trigger is not one that version 1 made. See docs/engineering/management-state.md', { cause });
} finally { store.close(); }
