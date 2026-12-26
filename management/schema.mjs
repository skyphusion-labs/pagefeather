import { StoreError } from './store-driver.mjs';
import { reservedActions } from './actions.mjs';

// The version that schema.sql creates and that the service accepts.
export const SCHEMA_VERSION = 4;
// schemaDigest of a store that schema.sql made. A test compares the two.
export const SCHEMA_DIGEST = '62b99ad30bc97c76d9f10ba4d53c28437aa663be9218e090b0cb388c42c37278';

// Each table, index and trigger, with one space for each run of white space. The
// filter looks at the table, so a trigger with any name on our tables is seen.
const spaces = ['char(9)', 'char(10)', 'char(13)'].reduce((text, code) => `replace(${text}, ${code}, ' ')`, 'sql');
const OURS = `FROM sqlite_master WHERE sql IS NOT NULL AND tbl_name NOT LIKE 'sqlite!_%' ESCAPE '!'
    AND tbl_name NOT LIKE '!_%' ESCAPE '!' AND tbl_name NOT LIKE 'libsql!_%' ESCAPE '!'`;
const OBJECTS = `SELECT type, name, tbl_name, trim(replace(replace(replace(${spaces}, ' ', char(1, 2)), char(2, 1), ''), char(1, 2), ' ')) AS sql ${OURS}`;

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

// The newest audit row and the writer row, as one text. Each write of the store makes an audit row.
const HEAD = `SELECT json_array((SELECT max(seq) FROM audit), (SELECT digest FROM audit ORDER BY seq DESC LIMIT 1),
  (SELECT json_group_array(json_array(store_id, generation, phase)) FROM writer_authority))`;
// Cancels a batch if the store has another head than this one.
export const headGuard = head => guard(HEAD, head);
export async function storeHead(driver) {
  return (await driver.read({ sql: `SELECT (${HEAD}) AS head`, params: [] })).rows[0].head;
}

// The grants that stop a move to version 4: each word that this package reserves, and each word
// that does not have the form of an action. A blob length sees a zero byte, and length() does not.
const STOPPED = `action IN (${reservedActions.map(word => `'${word}'`).join(', ')})
  OR length(CAST(action AS BLOB)) > 64 OR length(CAST(action AS BLOB)) <> length(action)
  OR action NOT GLOB '[a-z]*' OR action GLOB '*[^a-z0-9_.]*'`;
const STOPPED_LIST = `SELECT json_group_array(json_array(tenant, principal, site, action))
  FROM (SELECT tenant, principal, site, action FROM grants WHERE ${STOPPED} ORDER BY 1, 2, 3, 4)`;
// text is for the guard only: it can have a word that is not safe to print. A word of another form is a number.
export async function reservedGrants(driver) {
  const { rows } = await driver.read({ sql: "SELECT 1 AS n FROM sqlite_master WHERE type = 'table' AND name = 'grants'", params: [] });
  if (!rows.length) return { text: '[]', words: [], other: 0 };
  const text = (await driver.read({ sql: `SELECT (${STOPPED_LIST}) AS list`, params: [] })).rows[0].list;
  const all = JSON.parse(text), words = all.filter(row => reservedActions.includes(row[3]));
  return { text, words: words.map(([tenant, principal, site, action]) => ({ tenant, principal, site, action })), other: all.length - words.length };
}

const stop = (code, message) => Object.assign(new Error(message + ' The store was not changed.'), { code });
const guard = (test, value) => ({ sql: `INSERT INTO write_guard (ok) SELECT 0 WHERE (${test}) IS NOT ?`, params: [value] });

// Create a new store, or move a store of an older version to the current version, in
// one transaction. Only the operator calls this. The service never migrates.
//
// A move needs backup, from the tool that made and checked the copy (install/store-copy.mjs):
//   from, sha256   the version and the digest of the copy
//   head           storeHead of the source at the time of the copy, null for version 1
//   unchanged      version 1 has no audit: a function that compares the store with the copy again
//   reserved       the text of reservedGrants that the owner saw, if the owner said to delete them
//   writer         version 1 has no writer: the statements that give the store the one of its install record
export async function migrateStore(driver, schemaText, { backup } = {}) {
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
  if (!/^[0-9a-f]{64}$/.test(backup?.sha256) || backup.from !== from || (from === 1 ? backup.head !== null : typeof backup.head !== 'string')) {
    throw stop('no_copy', 'There is no checked copy of this store.');
  }
  if (backup.reserved === undefined && (await reservedGrants(driver)).text !== '[]') {
    throw stop('reserved_grants', 'The store has grants of words that this package reserves.');
  }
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
  // The value of the head is from the copy. It is not read again here, so a late write cannot pass.
  if (from !== 1) before.unshift(headGuard(backup.head));
  after.push(guard(STOPPED_LIST, backup.reserved ?? '[]'));
  if (backup.reserved !== undefined) after.push({ sql: 'DELETE FROM grants WHERE ' + STOPPED, params: [] });
  if (from === 1) after.push(...backup.writer ?? []);
  if (from === 1 && await backup.unchanged?.() !== true) throw stop('late_write', 'The store changed after the copy.');
  await driver.atomic([...before, ...statements, ...after,
    { sql: 'DELETE FROM schema_version WHERE version = ?', params: [from] }, sameObjects(statements)]);
  return { from, to: SCHEMA_VERSION };
}

// The same objects with their exact text, for a copy.
export async function storeObjects(driver) {
  return (await driver.read({ sql: `SELECT type, name, tbl_name, sql ${OURS} ORDER BY rowid`, params: [] })).rows;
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
