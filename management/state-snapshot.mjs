// The portable copy of a version 4 store, and the staging of it in an empty
// store. It uses only a driver (store-driver.mjs), so each provider can be the
// source or the destination. state-move.mjs uses it to move the authority.
// An archive of a snapshot must give confidentiality and authenticity itself.
import { actions } from './actions.mjs';
import { publicAddResult, publicResult } from './public-result.mjs';
import { SCHEMA_VERSION, verifySchema } from './schema.mjs';
import { EMPTY_CHAIN, MOVE_EVENTS, auditDigest, hostName, newClaimId, nextLink } from './store.mjs';
import { NOW, StoreError, sql } from './store-driver.mjs';

export const SNAPSHOT_VERSION = 4;
export const SNAPSHOT_FORMAT = 'pagefeather.management.snapshot';

// detail is a fixed text of this code. It never holds data of a row.
export class StateTransferError extends Error {
  constructor(code, detail) {
    super('State transfer refused: ' + code + (detail ? '. ' + detail : ''));
    this.name = 'StateTransferError';
    this.code = code;
  }
}
export const transferError = (code, detail) => { throw new StateTransferError(code, detail); };

// The closed list of the tables and columns that a snapshot holds, in an order
// that satisfies the foreign keys. s is a text and i an integer that is not
// negative. ? also allows null. verifySchema refuses a store with other tables.
export const STATE_TABLES = Object.freeze({
  schema_version: { version: 'i' },
  grant_actions: { action: 's' },
  tenants: { id: 's' },
  principals: { tenant: 's', id: 's' },
  tokens: { digest: 's', tenant: 's', principal: 's', expires_at: 'i', revoked_at: 'i?' },
  sites: { tenant: 's', id: 's', state: 's', account_id: 's?', worker_name: 's?', worker_id: 's?', nonce: 's?', add_id: 's?' },
  grants: { tenant: 's', principal: 's', site: 's?', action: 's' },
  operations: { id: 's', tenant: 's', principal: 's', site: 's', key: 's', digest: 's', state: 's',
    created: 'i', updated: 'i', request: 's', result: 's?', required_action: 's?', requester_token: 's?',
    expires_at: 'i?', change_id: 's?', enrollment_revision: 'i?', policy_revision: 'i?', run_claim: 's?' },
  approvals: { id: 's', approver: 's', requester: 's', tenant: 's', site: 's', operation_id: 's',
    expires_at: 'i', consumed_at: 'i?', digest: 's', config_revision: 's', action: 's?',
    requester_token: 's?', approver_token: 's?', consumed_claim: 's?' },
  enrollments: { tenant: 's', site: 's', admin_origin: 's', revision: 'i', state: 's' },
  policies: { tenant: 's', site: 's', revision: 'i', self_confirm: 'i' },
  passkeys: { tenant: 's', site: 's', credential_id: 's', principal: 's', public_key: 's', sign_count: 'i',
    backup_eligible: 'i', backup_state: 'i', enabled: 'i', created: 'i' },
  audit: { seq: 'i', claim_id: 's', tenant: 's?', site: 's?', event: 's', subject: 's', actor: 's', at: 'i',
    digest: 's', previous: 's?' },
});
// A snapshot has only the number of rows of these tables. Their rows are open
// ways to get authority, so they end with the store that made them.
export const COUNTED_TABLES = Object.freeze(['challenges', 'registration_links', 'pending_registrations']);
// The copy gets its own writer row. write_guard never has a row.
export const LOCAL_TABLES = Object.freeze(['writer_authority', 'write_guard']);
// schema.sql gives a new store these rows. They must be equal, and are not copied.
const seeded = ['schema_version', 'grant_actions'];
const copied = Object.keys(STATE_TABLES).filter(name => !seeded.includes(name));

const PAGE = 500;
// The limits of one staging request, in rows and in characters.
export const CHUNK_ROWS = 200;
export const CHUNK_TEXT = 100000;
const TRIES = 3;

export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}
async function digest(value) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical(value)));
  return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('');
}
const exact = (o, keys) => o !== null && typeof o === 'object' && !Array.isArray(o) &&
  Object.keys(o).length === keys.length && keys.every(k => Object.hasOwn(o, k));
const storeName = v => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v);
const hex = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const integer = v => Number.isSafeInteger(v) && v >= 0;
const validValue = (v, type) => (type.endsWith('?') && v === null) ||
  (type[0] === 's' ? typeof v === 'string' : integer(v));

// The public part of the result of an operation. A site add has its own form.
const projected = (row, value) => (row.required_action === actions.siteAdd && value !== null
  ? publicAddResult(value) : publicResult(value));

const known = new Set(Object.values(actions));
const siteName = /^[a-z0-9]([a-z0-9-]{0,28}[a-z0-9])?$/;
// The Worker of a site: nothing is known, or account, name and id are all known.
const identityFits = r => r.account_id === null && r.worker_name === null && r.worker_id === null ? r.nonce === null
  // A regex reads NULL as the text "null", and that is a valid name. So the type is first.
  : [r.account_id, r.worker_name, r.worker_id].every(v => typeof v === 'string') &&
    /^[a-f0-9]{32}$/.test(r.account_id) && siteName.test(r.worker_name) && /^[a-f0-9]{32}$/.test(r.worker_id) &&
    (r.nonce === null || /^[a-f0-9]{20}$/.test(r.nonce));

// Sort the rows and check each one. The result is the same for equal stores.
function normalizeTables(tables) {
  if (!exact(tables, Object.keys(STATE_TABLES))) transferError('incompatible');
  const result = {};
  for (const [name, columns] of Object.entries(STATE_TABLES)) {
    if (!Array.isArray(tables[name])) transferError('snapshot');
    const keyed = tables[name].map(row => {
      if (!exact(row, Object.keys(columns)) || !Object.entries(columns).every(([k, t]) => validValue(row[k], t))) {
        transferError('incompatible');
      }
      const copy = Object.fromEntries(Object.keys(columns).map(k => [k, row[k]]));
      return { copy, key: canonical(copy) };
    });
    keyed.sort(name === 'audit' ? (a, b) => a.copy.seq - b.copy.seq : (a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    result[name] = keyed.map(({ copy }) => copy);
  }
  if (result.schema_version.length !== 1 || result.schema_version[0].version !== SCHEMA_VERSION) transferError('incompatible');
  // A request is never portable, and a result has only its public fields.
  for (const row of result.operations) {
    if (row.request !== '' || !hex(row.digest)) transferError('incompatible');
    if (row.result !== null) {
      let value;
      try { value = JSON.parse(row.result); } catch { transferError('incompatible'); }
      if (JSON.stringify(projected(row, value)) !== row.result) transferError('incompatible');
    }
  }
  const unique = (rows, key) => {
    const values = new Set(rows.map(r => canonical(key(r))));
    if (values.size !== rows.length) transferError('incompatible');
    return values;
  };
  const tenants = unique(result.tenants, r => r.id);
  const principals = unique(result.principals, r => [r.tenant, r.id]);
  const sites = unique(result.sites, r => [r.tenant, r.id]);
  const grantActions = unique(result.grant_actions, r => r.action);
  unique(result.tokens, r => r.digest);
  unique(result.operations, r => r.id);
  unique(result.operations, r => [r.tenant, r.principal, r.key]);
  unique(result.approvals, r => r.id);
  unique(result.enrollments, r => [r.tenant, r.site]);
  unique(result.policies, r => [r.tenant, r.site]);
  unique(result.passkeys, r => [r.tenant, r.site, r.credential_id]);
  unique(result.audit, r => r.claim_id);
  unique(result.audit, r => r.seq);
  const principal = (tenant, name) => principals.has(canonical([tenant, name]));
  const site = (tenant, name) => sites.has(canonical([tenant, name]));
  const operations = new Map(result.operations.map(r => [r.id, r]));
  const live = result.sites.filter(r => r.state !== 'removed' && r.account_id !== null);
  unique(live, r => [r.account_id, r.worker_id]);
  unique(live, r => [r.account_id, r.worker_name]);
  // A removed site has history, and nothing that can act on it.
  const removed = new Set(result.sites.filter(r => r.state === 'removed').map(r => canonical([r.tenant, r.id])));
  const ofRemoved = r => removed.has(canonical([r.tenant, r.site]));
  if (result.principals.some(r => !tenants.has(canonical(r.tenant))) ||
      result.sites.some(r => !tenants.has(canonical(r.tenant))) ||
      result.tokens.some(r => !hex(r.digest) || !principal(r.tenant, r.principal)) ||
      result.grants.some(r => !principal(r.tenant, r.principal) ||
        (r.site !== null && !site(r.tenant, r.site)) || !grantActions.has(canonical(r.action)) || !known.has(r.action)) ||
      result.sites.some(r => {
        const add = operations.get(r.add_id);
        return !['pending', 'active', 'removed'].includes(r.state) || !identityFits(r) ||
          (r.add_id !== null && (add?.required_action !== actions.siteAdd || add.tenant !== r.tenant || add.site !== r.id));
      }) ||
      result.grants.some(r => r.action !== actions.operationsRead && ofRemoved(r)) ||
      result.passkeys.some(r => r.enabled === 1 && ofRemoved(r)) ||
      result.enrollments.some(r => r.state === 'active' && ofRemoved(r)) ||
      result.operations.some(r => ['queued', 'running'].includes(r.state) && ofRemoved(r)) ||
      // A site add that was cancelled, expired or released has no site row.
      result.operations.some(r => !principal(r.tenant, r.principal) ||
        (r.required_action !== actions.siteAdd && !site(r.tenant, r.site)) ||
        !['queued', 'running', 'completed', 'refused', 'failed', 'partial', 'unknown', 'cancelled', 'expired'].includes(r.state)) ||
      result.approvals.some(r => {
        const op = operations.get(r.operation_id);
        return !op || op.tenant !== r.tenant || op.site !== r.site || op.principal !== r.requester ||
          !principal(r.tenant, r.approver) || !principal(r.tenant, r.requester);
      }) ||
      [...result.enrollments, ...result.policies].some(r => !site(r.tenant, r.site)) ||
      result.passkeys.some(r => !site(r.tenant, r.site) || !principal(r.tenant, r.principal))) transferError('incompatible');
  return result;
}

// Read a statement of the caller. A driver error has no place in the message.
async function rowsOf(driver, statement, code) {
  try { return (await driver.read(statement)).rows; }
  catch (error) { if (error instanceof StoreError) transferError(code, 'The store did not answer.'); throw error; }
}
const count = name => sql([`(SELECT count(*) FROM ${name})`]);
const head = sql`(SELECT digest FROM audit ORDER BY seq DESC LIMIT 1)`;
const position = sql`SELECT ${NOW} AS at, ${head} AS head, ${count('challenges')} AS challenges,
  ${count('registration_links')} AS registration_links, ${count('pending_registrations')} AS pending_registrations,
  (SELECT store_id FROM writer_authority) AS store_id, (SELECT generation FROM writer_authority) AS generation,
  (SELECT phase FROM writer_authority) AS phase`;

// Read all tables of one store in pages. Each write of the store contract adds
// an audit row, so an equal writer row and an equal last audit row before and
// after mean that no write came between two pages.
async function readStore(driver, code, { requests = false } = {}) {
  try { await verifySchema(driver); }
  catch (error) { transferError(error instanceof StoreError ? code : 'incompatible'); }
  const [before] = await rowsOf(driver, position, code);
  const tables = {};
  for (const [name, columns] of Object.entries(STATE_TABLES)) {
    // The request of an operation can hold private input, so it stays here.
    const list = Object.keys(columns).map(column => column === 'request' && !requests ? "'' AS request" : column).join(', ');
    tables[name] = [];
    for (let last = -1; ;) {
      const page = await rowsOf(driver, { sql: `SELECT rowid AS row_number, ${list} FROM ${name} WHERE rowid > ? ORDER BY rowid LIMIT ${PAGE}`,
        params: [last] }, code);
      for (const { row_number: number, ...row } of page) { tables[name].push(row); last = number; }
      if (page.length < PAGE) break;
    }
  }
  const [after] = await rowsOf(driver, position, code);
  const { at, ...same } = before, { at: later, ...now } = after;
  if (canonical(same) !== canonical(now) || !integer(at) || !integer(later)) {
    transferError('busy', 'The store changed while it was read. Read it again.');
  }
  return { ...before, tables };
}

// The chain of the audit rows, checked from the first row.
async function chainOf(rows, onLink = () => {}) {
  let chain = EMPTY_CHAIN;
  for (const row of rows) {
    chain = await nextLink(chain, row);
    if (chain.reason) transferError('integrity', 'The audit log is damaged.');
    onLink(chain);
  }
  return chain;
}
// The last event that decides if this store can have an active writer.
const parked = rows => MOVE_EVENTS[rows.findLast(row => Object.hasOwn(MOVE_EVENTS, row.event))?.event] === true;

const publicFields = row => {
  let result = null;
  if (row.result !== null) {
    try {
      const value = projected(row, JSON.parse(row.result));
      if (value !== null) result = JSON.stringify(value);
    } catch { /* A result that is not JSON has no public part. */ }
  }
  return { ...row, result };
};
const countsOf = tables => Object.fromEntries(Object.entries(tables).map(([k, rows]) => [k, rows.length]));
const fields = ['format', 'version', 'storeId', 'host', 'cutoff', 'audit', 'omitted', 'tables', 'counts'];

// source is { driver, storeId, host }. storeId and host come from the
// configuration of the source service, never from the store. The snapshot of an
// active store is for a backup or an inspection. Only the snapshot of a paused
// store can become active in another place.
export async function readSnapshot(source) {
  if (!storeName(source?.storeId) || !hostName(source.host)) transferError('authority', 'Give the store ID and the host name of the source.');
  const read = await readStore(source.driver, 'snapshot');
  if (read.store_id !== source.storeId || !integer(read.generation)) transferError('authority', 'The store has another ID, or no writer.');
  const tables = normalizeTables({ ...read.tables, operations: read.tables.operations.map(publicFields) });
  const audit = await chainOf(tables.audit);
  if (parked(tables.audit)) transferError('authority', 'This store was moved, or it is a copy that is not open.');
  const value = { format: SNAPSHOT_FORMAT, version: SNAPSHOT_VERSION, storeId: read.store_id, host: source.host,
    cutoff: { generation: read.generation, phase: read.phase, at: read.at }, audit,
    omitted: Object.fromEntries(COUNTED_TABLES.map(name => [name, read[name]])), tables, counts: countsOf(tables) };
  return { ...value, digest: await digest(value) };
}

// Check a snapshot that comes from outside. The digest finds damage, and a cut
// or changed audit log. It cannot find a change by a party who also makes a new
// digest, so an archive must have its own protection, and activation compares
// the snapshot with the source.
export async function validateSnapshot(snapshot) {
  try {
    snapshot = structuredClone(snapshot);
    if (!exact(snapshot, [...fields, 'digest']) || snapshot.format !== SNAPSHOT_FORMAT ||
        snapshot.version !== SNAPSHOT_VERSION || !storeName(snapshot.storeId) || !hostName(snapshot.host) ||
        !exact(snapshot.cutoff, ['generation', 'phase', 'at']) || !integer(snapshot.cutoff.generation) ||
        snapshot.cutoff.generation < 1 || !['active', 'paused'].includes(snapshot.cutoff.phase) || !integer(snapshot.cutoff.at) ||
        !exact(snapshot.audit, ['count', 'last', 'full']) || !exact(snapshot.omitted, COUNTED_TABLES) ||
        !Object.values(snapshot.omitted).every(integer)) transferError('incompatible');
    const { digest: claimed, ...value } = snapshot;
    const tables = normalizeTables(snapshot.tables);
    if (canonical(tables) !== canonical(snapshot.tables) || canonical(countsOf(tables)) !== canonical(snapshot.counts) ||
        !hex(claimed) || await digest(value) !== claimed) transferError('integrity', 'The snapshot was changed or cut.');
    if (canonical(await chainOf(tables.audit)) !== canonical(snapshot.audit) || !snapshot.audit.count) {
      transferError('integrity', 'The audit log of the snapshot was changed or cut.');
    }
    if (parked(tables.audit)) transferError('authority', 'This store was moved, or it is a copy that is not open.');
    return snapshot;
  } catch (error) {
    if (error instanceof StateTransferError) throw error;
    transferError('snapshot');
  }
}

// The rows of the copy. History stays, and nothing of it can give authority.
export function stagingTables({ tables, cutoff: { at } }) {
  // A queued add is cancelled below. It did not run, so its name is free.
  const freed = new Set(tables.operations.filter(row => row.state === 'queued' && row.required_action === actions.siteAdd &&
    row.run_claim === null).map(row => canonical([row.tenant, row.site])));
  return { ...tables,
    sites: tables.sites.filter(row => row.state !== 'pending' || !freed.has(canonical([row.tenant, row.id]))),
    tokens: tables.tokens.map(row => ({ ...row, revoked_at: row.revoked_at ?? at })),
    // Queued work needs a new request and a new authorization.
    operations: tables.operations.map(row => row.state === 'queued' ? { ...row, state: 'cancelled', updated: at } : row),
    // 0 and not the time of the snapshot, because the clock of the copy can be slow.
    approvals: tables.approvals.map(row => row.consumed_at === null ? { ...row, expires_at: 0 } : row),
    enrollments: tables.enrollments.map(row => ({ ...row, revision: row.revision + 1 })),
    policies: tables.policies.map(row => ({ ...row, revision: row.revision + 1 })),
    passkeys: tables.passkeys.map(row => ({ ...row, enabled: 0 })),
  };
}

// The generation of the copy while it is staged. The source has the same one
// after it gave up its authority. The open copy has the next one.
export const stagedGeneration = snapshot => snapshot.cutoff.generation + 1;
// passkeys.enable reads the host name from this text.
const restoreSubject = snapshot => JSON.stringify([snapshot.storeId, snapshot.cutoff.generation, snapshot.host, snapshot.digest]);

// The staging of one snapshot in the store expectedStoreId: which audit row
// began it, and if it is complete. Returns null for an empty store.
async function stagedState(driver, snapshot, expectedStoreId) {
  const [row] = await rowsOf(driver, sql`SELECT w.store_id, w.generation, w.phase, a.seq, a.claim_id, a.event, a.subject, a.actor, a.at,
      a.tenant, a.site, a.digest, a.previous FROM (SELECT 1) LEFT JOIN writer_authority w ON 1 = 1
      LEFT JOIN audit a ON a.seq = ${snapshot.tables.audit.at(-1).seq + 1}`, 'stage');
  const { store_id: storeId, generation, phase, ...restore } = row;
  if (storeId === null && restore.seq === null) return null;
  if (storeId !== expectedStoreId || generation !== stagedGeneration(snapshot) || phase !== 'paused' ||
      restore.event !== 'store.restore' || restore.subject !== restoreSubject(snapshot)) {
    transferError('stage', 'The destination is not empty.');
  }
  return restore;
}

// Compare the whole copy with the snapshot, and check its audit log from the
// first row. Resolves to the state of the copy for the next step.
export async function verifyStaged(destination, snapshot, { expectedStoreId }) {
  const restore = await stagedState(destination.driver, snapshot, expectedStoreId);
  if (!restore) transferError('stage', 'The destination has no copy.');
  const read = await readStore(destination.driver, 'stage', { requests: true });
  const staged = stagingTables(snapshot);
  const expected = normalizeTables({ ...staged, audit: [...staged.audit, restore] });
  let full = null;
  const chain = await chainOf(read.tables.audit, link => { if (link.count === snapshot.audit.count) full = link.full; });
  if (full !== snapshot.audit.full || canonical(normalizeTables(read.tables)) !== canonical(expected) ||
      COUNTED_TABLES.some(name => read[name] !== 0)) transferError('integrity', 'The copy is not equal to the snapshot.');
  return { storeId: expectedStoreId, generation: read.generation, last: chain.last };
}

function* chunksOf(rows, columns) {
  let chunk = [], size = 0;
  for (const row of rows) {
    const values = columns.map(column => row[column]);
    const length = JSON.stringify(values).length;
    if (chunk.length && (chunk.length === CHUNK_ROWS || size + length > CHUNK_TEXT)) { yield chunk; chunk = []; size = 0; }
    chunk.push(values);
    size += length;
  }
  if (chunk.length) yield chunk;
}

// Copy a snapshot into a new store that has schema.sql and no other row. The
// copy is paused and parked, so nothing can use it. An interrupted staging can
// run again with the same snapshot and the same store ID, and then goes on.
export async function stageSnapshot(destination, snapshot, { expectedStoreId, claimId = newClaimId(), actor = 'restore' } = {}) {
  snapshot = await validateSnapshot(snapshot);
  const { driver } = destination ?? {};
  if (!storeName(expectedStoreId) || expectedStoreId === snapshot.storeId) transferError('authority', 'The copy needs a store ID of its own.');
  if (snapshot.tables.operations.some(row => row.state === 'running')) transferError('busy', 'An operation was running.');
  try { await verifySchema(driver); }
  catch (error) { transferError(error instanceof StoreError ? 'stage' : 'incompatible'); }
  const generation = stagedGeneration(snapshot);
  const send = async statements => {
    try { return await driver.atomic(statements); }
    // The reply says too little here. The next read shows what is stored.
    catch (error) { if (error instanceof StoreError) return null; throw error; }
  };

  // The first request takes the empty store for this snapshot. A second staging
  // with another snapshot finds the writer row and is refused.
  if (!await stagedState(driver, snapshot, expectedStoreId)) {
    const empty = [...copied, ...COUNTED_TABLES, ...LOCAL_TABLES].map(name => `NOT EXISTS (SELECT 1 FROM ${name})`).join(' AND ');
    const row = { claim_id: claimId, event: 'store.restore', tenant: null, site: null,
      subject: restoreSubject(snapshot), actor: 'operator:' + actor };
    await send([
      sql`INSERT INTO writer_authority (singleton, store_id, generation, phase)
        SELECT 1, ${expectedStoreId}, ${generation}, 'paused' WHERE ${sql([empty])}`,
      sql`INSERT INTO audit (seq, claim_id, event, subject, actor, at, digest, previous)
        SELECT ${snapshot.tables.audit.at(-1).seq + 1}, ${claimId}, ${row.event}, ${row.subject}, ${row.actor}, ${NOW},
          ${await auditDigest(row)}, ${snapshot.audit.last} WHERE changes() = 1`,
    ]);
    if (!await stagedState(driver, snapshot, expectedStoreId)) transferError('stage', 'The destination is not empty, or it takes no writes.');
  }

  const staged = stagingTables(snapshot);
  for (const name of copied) {
    const columns = Object.keys(STATE_TABLES[name]);
    const first = name === 'audit' ? 1 : 0;
    const stored = async () => (await rowsOf(driver, sql`SELECT ${count(name)} AS n`, 'stage'))[0].n - first;
    let done = await stored(), offset = 0;
    for (const chunk of chunksOf(staged[name], columns)) {
      const end = offset + chunk.length;
      // The number of rows is the position. So a request that arrives two times
      // finds another number and adds nothing. A grant has no key that stops it.
      // The copy takes rows only while it is paused, so a late one adds none.
      for (let i = 0; done < end; i++) {
        if (i === TRIES || done !== offset) transferError('stage', 'The copy is not complete. Run it again with the same snapshot.');
        const [reply] = await send([sql`INSERT INTO ${sql([`${name} (${columns.join(', ')})`])}
          SELECT ${sql([columns.map((_, n) => `json_extract(value, '$[${n}]')`).join(', ')])} FROM json_each(${JSON.stringify(chunk)})
          WHERE ${count(name)} = ${offset + first} AND EXISTS (SELECT 1 FROM writer_authority
            WHERE store_id = ${expectedStoreId} AND generation = ${generation} AND phase = 'paused')`]) ?? [];
        done = reply?.changes === chunk.length ? end : await stored();
      }
      offset = end;
    }
  }
  const { storeId } = await verifyStaged(destination, snapshot, { expectedStoreId });
  return { storeId, sourceStoreId: snapshot.storeId, cutoff: snapshot.cutoff, counts: snapshot.counts, digest: snapshot.digest,
    reconciliationRequired: true, excluded: ['live sessions', 'host bindings', 'provider credentials'] };
}

// True if the store has the rules of this version and no row of its own.
export async function isEmptyStore(driver) {
  try { await verifySchema(driver); }
  catch (error) { if (error instanceof StoreError) transferError('stage', 'The store did not answer.'); return false; }
  const [{ n }] = await rowsOf(driver, sql`SELECT ${[...copied, ...COUNTED_TABLES, ...LOCAL_TABLES].map(count)
    .reduce((left, right) => sql`${left} + ${right}`)} AS n`, 'stage');
  return n === 0;
}
