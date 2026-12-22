// The one seam between the store contract and a database provider.
//
// A driver has two methods and one limit:
//   atomic(statements)  runs [{ sql, params }] in order as one provider
//                       transaction in one request, and resolves to one
//                       { rows, changes } for each statement.
//   read({ sql, params })  reads from the primary and resolves to
//                       { rows, changes: 0 }. Give it only a statement that
//                       reads. A hosted driver refuses each other statement.
//   work                the operations that the store may queue and start here,
//                       a value of WORK. With no value or another one, the
//                       store takes none. Say WORK.any only if the provider
//                       keeps each write that it confirmed (N9).
// A parameter is a string, a safe integer or null. A row is a plain object.
// A driver rejects with StoreError. Use 'unavailable' only when this request is
// known to have stored nothing. Use 'unknown' for each other failure. A driver
// sees one request. If the network delivered it twice, 'unavailable' can be the
// answer to the second copy while the first one is stored.
export const WORK = Object.freeze({ any: 'any', testChange: 'test-change' });

export class StoreError extends Error {
  constructor(kind, options) {
    if (!['unavailable', 'unknown'].includes(kind)) throw new Error('Invalid store error kind');
    super('Store ' + kind, options);
    this.name = 'StoreError';
    this.kind = kind;
  }
}

export function checkStatement(statement) {
  if (typeof statement?.sql !== 'string' || !Array.isArray(statement.params) ||
      !statement.params.every(value => value === null || typeof value === 'string' || Number.isSafeInteger(value))) {
    throw new StoreError('unavailable', { cause: new Error('Invalid statement') });
  }
  return statement;
}

// Build { sql, params }. A nested fragment joins the text. Each other value
// becomes a bound parameter, so no caller value can become SQL.
const fragments = new WeakSet();
export function sql(strings, ...values) {
  let text = strings[0];
  const params = [];
  values.forEach((value, i) => {
    if (value !== null && typeof value === 'object') {
      if (!fragments.has(value)) throw new Error('Invalid SQL value');
      text += value.sql;
      params.push(...value.params);
    } else {
      text += '?';
      params.push(value);
    }
    text += strings[i + 1];
  });
  const fragment = Object.freeze({ sql: text, params: Object.freeze(params) });
  fragments.add(fragment);
  return fragment;
}

// Unix milliseconds from the clock of the database, never from a host.
export const NOW = sql`CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)`;

// Refuse a statement that is not one plain read. This is a check of the text:
// SELECT, WITH or PRAGMA table_info, with no word that writes, no second
// statement and no comment. A quoted text is not SQL, so it is left out first.
// SQLite reads $a(...) as one parameter name, also with a quote mark in it, and
// then this check and SQLite do not agree where a text starts. So a named
// parameter ($, @, # or :) is refused. The store uses only ? parameters.
// A name in brackets holds no bracket: an open bracket stays in the text and the statement is refused. So the
// time of this check grows only with the length of the text.
const quoted = /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\[\]]*\]/g;
export function checkRead(statement) {
  const text = checkStatement(statement).sql.replace(quoted, ' x ');
  if (!/^\s*(?:SELECT\b|WITH\b|PRAGMA\s+table_info\s*\()/i.test(text) || /;|--|\/\*|['"`[]/.test(text) || /[$@#:]/.test(text) ||
      /\b(?:INSERT|UPDATE|DELETE|REPLACE\s+INTO)\b/i.test(text)) {
    throw new StoreError('unavailable', { cause: new Error('This statement is not a read') });
  }
  return statement;
}

// The gate of each hosted driver. atomic takes writes only if the constant of
// the adapter is true. read takes only reads, whatever the constant is. Both
// refuse before the provider gets a request. The object is frozen, so a host
// cannot widen the limit that the driver declares.
export function gated(driver, enabled) {
  return Object.freeze({
    work: driver.work,
    read: async statement => driver.read(checkRead(statement)),
    atomic: async statements => {
      if (enabled !== true) throw new StoreError('unavailable', { cause: new Error('Hosted writes are off') });
      return driver.atomic(statements);
    },
  });
}

// A driver that can only read. It takes no switch, so no caller can turn writes on with it.
export const closed = driver => gated(driver, false);

// The kind for an error text that the database gave for a statement. A failed
// constraint cancels the whole transaction, so this request stored nothing. The
// store finds out if an earlier copy of the request did.
export const failureKind = message => /constraint/i.test(message) ? 'unavailable' : 'unknown';
