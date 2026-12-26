import { StoreError } from './store-driver.mjs';

// The version that schema.sql creates and that the service accepts.
export const SCHEMA_VERSION = 4;
// schemaDigest of a store that schema.sql made. A test compares the two.
export const SCHEMA_DIGEST = '62b99ad30bc97c76d9f10ba4d53c28437aa663be9218e090b0cb388c42c37278';

// Each table, index and trigger, with one space for each run of white space. The
// filter looks at the table, so a trigger with any name on our tables is seen.
const spaces = ['char(9)', 'char(10)', 'char(13)'].reduce((text, code) => `replace(${text}, ${code}, ' ')`, 'sql');
const OBJECTS = `SELECT type, name, tbl_name, trim(replace(replace(replace(${spaces}, ' ', char(1, 2)), char(2, 1), ''), char(1, 2), ' ')) AS sql
  FROM sqlite_master WHERE sql IS NOT NULL AND tbl_name NOT LIKE 'sqlite!_%' ESCAPE '!'
    AND tbl_name NOT LIKE '!_%' ESCAPE '!' AND tbl_name NOT LIKE 'libsql!_%' ESCAPE '!'`;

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

// The last statement of a migration. It fails, and so cancels the transaction, if
// the store does not have exactly the objects of the schema file.
function sameObjects(statements) {
  const expected = statements.filter(({ sql }) => sql.startsWith('CREATE ')).map(({ sql }) => {
    const text = sql.replace(' IF NOT EXISTS', '').replace(/[ \t\r\n]+/g, ' ');
    const [head, type, name] = /^CREATE (?:UNIQUE )?(TABLE|INDEX|TRIGGER) (\w+)/.exec(text);
    // The table of an index or a trigger is the first name after " ON " that comes after its own name.
    const table = type === 'TABLE' ? name : / ON (\w+)/.exec(text.slice(head.length))?.[1];
    return [type.toLowerCase(), name, table, text];
  });
  const wanted = "SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]') FROM json_each(?)";
  const list = JSON.stringify(expected);
  return { sql: `INSERT INTO write_guard (ok) SELECT 0 WHERE EXISTS (SELECT * FROM (${OBJECTS}) EXCEPT ${wanted})
    OR EXISTS (${wanted} EXCEPT SELECT * FROM (${OBJECTS}))`, params: [list, list] };
}

// Version 1 made these tables at run time, in more than one shape.
const rebuilt = {
  operations: ['id', 'tenant', 'principal', 'site', 'key', 'digest', 'state', 'created', 'updated',
    'request', 'result', 'required_action', 'requester_token'],
  approvals: ['id', 'approver', 'requester', 'tenant', 'site', 'operation_id', 'expires_at', 'consumed_at',
    'digest', 'config_revision', 'action', 'requester_token', 'approver_token'],
};

// Create a new store, or move a store of an older version to the current version, in
// one transaction. Only the operator calls this. The service never migrates.
export async function migrateStore(driver, schemaText) {
  const read = async (sql, params = []) => (await driver.read({ sql, params })).rows;
  const statements = schemaStatements(schemaText);
  const marked = (await read("SELECT 1 AS n FROM sqlite_master WHERE type = 'table' AND name = 'schema_version'")).length;
  const versions = marked ? (await read('SELECT version FROM schema_version')).map(row => row.version) : [];
  if (versions.length === 1 && versions[0] === SCHEMA_VERSION) {
    await verifySchema(driver);
    return { from: SCHEMA_VERSION, to: SCHEMA_VERSION };
  }
  if (!marked) {
    if ((await read("SELECT 1 AS n FROM sqlite_master WHERE name IN ('tenants', 'tokens', 'operations')")).length) {
      throw new Error('Unsupported management schema');
    }
    await driver.atomic([...statements, sameObjects(statements)]);
    return { from: 0, to: SCHEMA_VERSION };
  }
  if (versions.length !== 1 || ![1, 2, 3].includes(versions[0])) throw new Error('Unsupported management schema');
  const [from] = versions;
  // A second migration at the same time stops here on the primary key.
  const before = [{ sql: 'INSERT INTO schema_version VALUES (?)', params: [SCHEMA_VERSION] }], after = [];
  // Version 3 gave each site a state, and version 4 the state removed, its Worker and its add.
  // The sites of a version 1 or 2 store are active.
  // The table is not renamed, because other tables refer to it by name.
  const siteColumns = (await read('PRAGMA table_info(sites)')).map(row => row.name);
  const add = text => before.push({ sql: 'ALTER TABLE sites ADD COLUMN ' + text, params: [] });
  const state = "TEXT NOT NULL DEFAULT 'active' CHECK (NAME IN ('pending', 'active', 'removed'))";
  if (siteColumns.length) {
    if (!siteColumns.includes('state')) add('state ' + state.replace('NAME', 'state'));
    else {
      add('state_next ' + state.replace('NAME', 'state_next'));
      for (const sql of ['UPDATE sites SET state_next = state', 'ALTER TABLE sites DROP COLUMN state',
        'ALTER TABLE sites RENAME COLUMN state_next TO state']) before.push({ sql, params: [] });
    }
    for (const name of ['account_id', 'worker_name', 'worker_id', 'nonce', 'add_id']) add(name + ' TEXT');
  }
  for (const [table, names] of from === 1 ? Object.entries(rebuilt) : []) {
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
    { sql: 'DELETE FROM schema_version WHERE version = ?', params: [from] }, sameObjects(statements)]);
  return { from, to: SCHEMA_VERSION };
}

// One digest for the tables, indexes and triggers. Equal digests mean that two
// stores have the same rules. Provider tables are not part of it.
export async function schemaDigest(driver) {
  const { rows } = await driver.read({ sql: OBJECTS + ' ORDER BY type, name', params: [] });
  if (!rows.length) throw new StoreError('unavailable');
  const objects = rows.map(row => [row.type, row.name, row.tbl_name, row.sql]);
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(objects)));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

// The version marker of a store, or null if it has none or more than one.
export async function storedVersion(driver) {
  const { rows } = await driver.read({ sql: 'SELECT version FROM schema_version LIMIT 2', params: [] });
  return rows.length === 1 ? rows[0].version : null;
}

// Refuse a store that says the current version but does not have its rules.
export async function verifySchema(driver) {
  if (await schemaDigest(driver) !== SCHEMA_DIGEST) {
    throw new Error('Unsupported management schema. The tables, indexes or triggers are not those of version ' + SCHEMA_VERSION);
  }
}
