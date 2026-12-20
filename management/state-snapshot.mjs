// Portable logical controller state. Archives must provide confidentiality and authenticity separately.
import { publicResult } from './public-result.mjs';
export const SNAPSHOT_VERSION = 1;
export const SNAPSHOT_FORMAT = 'pagefeather.management.snapshot';

export class StateTransferError extends Error {
  constructor(code) { super('State transfer refused: ' + code); this.code = code; }
}
export const transferError = code => { throw new StateTransferError(code); };

// Types are text, integer, or nullable versions of either. Only these persisted columns can be transferred.
export const STATE_TABLES = Object.freeze({
  schema_version: { version: 'i' },
  tenants: { id: 's' },
  principals: { tenant: 's', id: 's' },
  tokens: { digest: 's', tenant: 's', principal: 's', expires_at: 'i', revoked_at: 'i?' },
  sites: { tenant: 's', id: 's' },
  grant_actions: { action: 's' },
  grants: { tenant: 's', principal: 's', site: 's?', action: 's' },
  operations: { id: 's', tenant: 's', principal: 's', site: 's', key: 's', digest: 's', state: 's',
    created: 'i', updated: 'i', request: 's', result: 's?', required_action: 's?', requester_token: 's?' },
  approvals: { id: 's', approver: 's', requester: 's', tenant: 's', site: 's', operation_id: 's',
    expires_at: 'i', consumed_at: 'i?', digest: 's', config_revision: 's', action: 's?',
    requester_token: 's?', approver_token: 's?' },
});

export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}
const hex = bytes => Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
async function digest(value) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical(value)))));
}
const exact = (o, keys) => o !== null && typeof o === 'object' && !Array.isArray(o) &&
  Object.keys(o).length === keys.length && keys.every(k => Object.hasOwn(o, k));
const id = v => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v);
const integer = v => Number.isSafeInteger(v) && v >= 0;
const validValue = (v, type) => (type.endsWith('?') && v === null) ||
  (type[0] === 's' ? typeof v === 'string' : integer(v));

function normalizeTables(tables) {
  const names = Object.keys(STATE_TABLES);
  if (!exact(tables, names)) transferError('incompatible');
  const result = {};
  for (const name of names) {
    const columns = STATE_TABLES[name];
    if (!Array.isArray(tables[name])) transferError('snapshot');
    result[name] = tables[name].map(row => {
      if (!exact(row, Object.keys(columns)) || !Object.entries(columns).every(([k, t]) => validValue(row[k], t))) {
        transferError('incompatible');
      }
      return Object.fromEntries(Object.keys(columns).map(k => [k, row[k]]));
    }).sort((a, b) => canonical(a) < canonical(b) ? -1 : canonical(a) > canonical(b) ? 1 : 0);
  }
  if (result.schema_version.length !== 1 || result.schema_version[0].version !== SNAPSHOT_VERSION) {
    transferError('incompatible');
  }
  // Payloads are never portable. Legacy result objects must match the public projection exactly.
  for (const row of result.operations) {
    if (row.request !== '' || !/^[a-f0-9]{64}$/.test(row.digest)) transferError('incompatible');
    if (row.result !== null) {
      let value;
      try { value = JSON.parse(row.result); } catch { transferError('incompatible'); }
      if (JSON.stringify(publicResult(value)) !== row.result) transferError('incompatible');
    }
  }
  const unique = (rows, key) => {
    const values = rows.map(r => canonical(key(r)));
    if (new Set(values).size !== values.length) transferError('incompatible');
    return new Set(values);
  };
  const tenants = unique(result.tenants, r => r.id);
  const principals = unique(result.principals, r => [r.tenant, r.id]);
  const sites = unique(result.sites, r => [r.tenant, r.id]);
  const actions = unique(result.grant_actions, r => r.action);
  unique(result.tokens, r => r.digest);
  unique(result.operations, r => r.id);
  unique(result.operations, r => [r.tenant, r.principal, r.key]);
  unique(result.approvals, r => r.id);
  const principal = (tenant, name) => principals.has(canonical([tenant, name]));
  const site = (tenant, name) => sites.has(canonical([tenant, name]));
  const operations = new Map(result.operations.map(r => [r.id, r]));
  if (result.principals.some(r => !tenants.has(canonical(r.tenant))) ||
      result.sites.some(r => !tenants.has(canonical(r.tenant))) ||
      result.tokens.some(r => !/^[a-f0-9]{64}$/.test(r.digest) || !principal(r.tenant, r.principal)) ||
      result.grants.some(r => !principal(r.tenant, r.principal) ||
        (r.site !== null && !site(r.tenant, r.site)) || !actions.has(canonical(r.action))) ||
      result.operations.some(r => !principal(r.tenant, r.principal) || !site(r.tenant, r.site) ||
        !['queued', 'running', 'completed', 'refused', 'failed', 'partial', 'unknown'].includes(r.state)) ||
      result.approvals.some(r => {
        const op = operations.get(r.operation_id);
        return !op || op.tenant !== r.tenant || op.site !== r.site || op.principal !== r.requester ||
          !principal(r.tenant, r.approver) || !principal(r.tenant, r.requester);
      })) transferError('incompatible');
  return result;
}
// Preserve retry identity and public outcomes without copying unreviewed request or result data.
export function portableTables(tables) {
  return { ...tables, operations: tables.operations.map(row => {
    let result = null;
    if (row.result !== null) {
      try {
        const projected = publicResult(JSON.parse(row.result));
        if (projected !== null) result = JSON.stringify(projected);
      } catch { /* Discard unreadable legacy output. */ }
    }
    return { ...row, request: '', result };
  }) };
}
const countsOf = tables => Object.fromEntries(Object.entries(tables).map(([k, rows]) => [k, rows.length]));
const payload = ({ format, version, storeId, cutoff, tables, counts }) => ({ format, version, storeId, cutoff, tables, counts });

export async function validateSnapshot(snapshot) {
  try {
    snapshot = structuredClone(snapshot);
    if (!exact(snapshot, ['format', 'version', 'storeId', 'cutoff', 'tables', 'counts', 'digest']) ||
        snapshot.format !== SNAPSHOT_FORMAT || snapshot.version !== SNAPSHOT_VERSION ||
        !id(snapshot.storeId) || !exact(snapshot.cutoff, ['generation', 'at']) ||
        !integer(snapshot.cutoff.generation) || !integer(snapshot.cutoff.at)) transferError('incompatible');
    const tables = normalizeTables(snapshot.tables);
    if (canonical(tables) !== canonical(snapshot.tables) ||
        canonical(countsOf(tables)) !== canonical(snapshot.counts) ||
        !/^[a-f0-9]{64}$/.test(snapshot.digest) || await digest(payload(snapshot)) !== snapshot.digest) {
      transferError('integrity');
    }
    return snapshot;
  } catch (e) {
    if (e instanceof StateTransferError) throw e;
    transferError('snapshot');
  }
}

export async function readSnapshot(adapter, { at = Date.now() } = {}) {
  try {
    const before = await adapter.identity();
    const tables = normalizeTables(portableTables(await adapter.readTables()));
    const after = await adapter.identity();
    if (!id(before.storeId) || !integer(before.generation) || !integer(at) ||
        canonical(before) !== canonical(after)) transferError('authority');
    const value = { format: SNAPSHOT_FORMAT, version: SNAPSHOT_VERSION, storeId: before.storeId,
      cutoff: { generation: before.generation, at }, tables, counts: countsOf(tables) };
    return { ...value, digest: await digest(value) };
  } catch (e) {
    if (e instanceof StateTransferError) throw e;
    transferError('snapshot');
  }
}

// Preserve credential references as history, but revoke every copied token before it can authorize a request.
export function stagingTables(snapshot) {
  return { ...snapshot.tables, tokens: snapshot.tables.tokens.map(row => ({
    ...row, revoked_at: row.revoked_at ?? snapshot.cutoff.at,
  })) };
}

export async function stageSnapshot(adapter, snapshot, options = {}) {
  snapshot = await validateSnapshot(snapshot);
  const { expectedStoreId } = options;
  try {
    const identity = await adapter.identity();
    if (!id(expectedStoreId) || identity.storeId !== expectedStoreId || identity.generation !== 0) transferError('authority');
    if (snapshot.tables.operations.some(row => row.state === 'running')) transferError('busy');
    const existing = await adapter.readTables();
    if (Object.entries(existing).some(([name, rows]) =>
      !['schema_version', 'grant_actions'].includes(name) && rows.length > 0)) transferError('stage');
    const tables = stagingTables(snapshot);
    await adapter.stageTables(tables, { expectedStoreId });
    const actual = normalizeTables(await adapter.readTables());
    if (canonical(actual) !== canonical(normalizeTables(tables))) transferError('integrity');
    return { storeId: expectedStoreId, sourceStoreId: snapshot.storeId, cutoff: snapshot.cutoff,
      counts: snapshot.counts, digest: snapshot.digest, reconciliationRequired: true,
      excluded: ['live sessions', 'host bindings', 'provider credentials'] };
  } catch (e) {
    if (e instanceof StateTransferError) throw e;
    transferError('stage');
  }
}
