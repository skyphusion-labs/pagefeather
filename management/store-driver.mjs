// The one seam between the store contract and a database provider.
//
// A driver has two methods:
//   atomic(statements)  runs [{ sql, params }] in order as one provider
//                       transaction in one request, and resolves to one
//                       { rows, changes } for each statement.
//   read({ sql, params })  reads from the primary and resolves to
//                       { rows, changes: 0 }.
// A parameter is a string, a safe integer or null. A row is a plain object.
// A driver rejects with StoreError. Use 'unavailable' only when the change is
// known not to be committed. Use 'unknown' for each other failure.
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

// A hosted driver takes writes only if the constant of its adapter is true.
export function gated(driver, enabled) {
  return Object.freeze({
    read: statement => driver.read(statement),
    atomic: async statements => {
      if (enabled !== true) throw new StoreError('unavailable', { cause: new Error('Hosted writes are off') });
      return driver.atomic(statements);
    },
  });
}

// The kind for an error text that the database gave for a statement. A failed
// constraint cancels the whole transaction, so nothing is stored. There is one
// exception: if a provider sends a request twice, the second one can fail on
// the claim ID that the first one stored.
export const failureKind = message => /constraint/i.test(message) && !/audit\.claim_id/.test(message)
  ? 'unavailable' : 'unknown';
