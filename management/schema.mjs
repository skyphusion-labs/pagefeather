import { StoreError } from './store-driver.mjs';

// The version that schema.sql creates and that the service accepts.
export const SCHEMA_VERSION = 2;

// Split schema.sql with the layout rules that its header gives. PRAGMA lines are
// for the command line only: they have no effect in a transaction.
export function schemaStatements(text) {
  const statements = [];
  let current = '';
  for (const line of text.split('\n')) {
    if (/^\s*(--|$)/.test(line) || /^PRAGMA /.test(line)) continue;
    current += line + '\n';
    const trigger = /^CREATE TRIGGER /.test(current);
    if (trigger ? /END;$/.test(line) : /;$/.test(line)) {
      statements.push({ sql: current.trim().replace(/;$/, ''), params: [] });
      current = '';
    }
  }
  if (current || !statements.length) throw new Error('Invalid schema file');
  return statements;
}

// Version 1 made these tables at run time, in more than one shape.
const rebuilt = {
  operations: ['id', 'tenant', 'principal', 'site', 'key', 'digest', 'state', 'created', 'updated',
    'request', 'result', 'required_action', 'requester_token'],
  approvals: ['id', 'approver', 'requester', 'tenant', 'site', 'operation_id', 'expires_at', 'consumed_at',
    'digest', 'config_revision', 'action', 'requester_token', 'approver_token'],
};

// Create a new store, or move a version 1 store to version 2, in one
// transaction. Only the operator calls this. The service never migrates.
export async function migrateStore(driver, schemaText) {
  const read = async (sql, params = []) => (await driver.read({ sql, params })).rows;
  const statements = schemaStatements(schemaText);
  const marked = (await read("SELECT 1 AS n FROM sqlite_master WHERE type = 'table' AND name = 'schema_version'")).length;
  const versions = marked ? (await read('SELECT version FROM schema_version')).map(row => row.version) : [];
  if (versions.length === 1 && versions[0] === SCHEMA_VERSION) return { from: SCHEMA_VERSION, to: SCHEMA_VERSION };
  if (!marked) {
    if ((await read("SELECT 1 AS n FROM sqlite_master WHERE name IN ('tenants', 'tokens', 'operations')")).length) {
      throw new Error('Unsupported management schema');
    }
    await driver.atomic(statements);
    return { from: 0, to: SCHEMA_VERSION };
  }
  if (versions.length !== 1 || versions[0] !== 1) throw new Error('Unsupported management schema');
  // A second migration at the same time stops here on the primary key.
  const before = [{ sql: 'INSERT INTO schema_version VALUES (?)', params: [SCHEMA_VERSION] }], after = [];
  for (const [table, names] of Object.entries(rebuilt)) {
    const columns = (await read('PRAGMA table_info(' + table + ')')).map(row => row.name);
    if (!columns.length) continue;
    if (columns.some(name => !names.includes(name))) throw new Error('Unsupported management schema');
    const indexes = await read("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL", [table]);
    for (const { name } of indexes) before.push({ sql: 'DROP INDEX "' + name.replaceAll('"', '""') + '"', params: [] });
    before.push({ sql: 'ALTER TABLE ' + table + ' RENAME TO ' + table + '_v1', params: [] });
    after.push({ sql: 'INSERT INTO ' + table + ' (' + columns.join(', ') + ') SELECT ' + columns.join(', ') +
      ' FROM ' + table + '_v1', params: [] }, { sql: 'DROP TABLE ' + table + '_v1', params: [] });
  }
  await driver.atomic([...before, ...statements, ...after,
    { sql: 'DELETE FROM schema_version WHERE version = 1', params: [] }]);
  return { from: 1, to: SCHEMA_VERSION };
}

// One digest for the tables, indexes and triggers. Equal digests mean that two
// stores have the same rules. Provider tables are not part of it.
export async function schemaDigest(driver) {
  const { rows } = await driver.read({ sql: "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite!_%' ESCAPE '!' AND name NOT LIKE '!_%' ESCAPE '!' AND name NOT LIKE 'libsql!_%' ESCAPE '!' ORDER BY type, name", params: [] });
  if (!rows.length) throw new StoreError('unavailable');
  const objects = rows.map(row => [row.type, row.name, row.tbl_name, row.sql.replace(/\s+/g, ' ').trim()]);
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(objects)));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}
