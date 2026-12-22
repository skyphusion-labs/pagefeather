// Local SQLite implementation. The authority database must be shared by all cooperating writers.
// Remote stores require their own atomic adapter and are intentionally unsupported.
import { STATE_TABLES, canonical, transferError } from './state-snapshot.mjs';

const validId = v => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v);
const sync = value => {
  if (value && typeof value.then === 'function') transferError('authority');
  return value;
};
function transaction(db, fn, mode = 'IMMEDIATE', failure = 'authority') {
  try {
    db.exec('BEGIN ' + mode);
    try { const result = sync(fn()); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  } catch (error) {
    if (error?.code && typeof error.code === 'string' && !error.code.startsWith('ERR_SQLITE')) throw error;
    transferError(failure);
  }
}
const leaseMatches = (state, lease, phase) => state && lease &&
  state.storeId === lease.storeId && state.controllerId === lease.controllerId &&
  state.generation === lease.generation && state.phase === phase;

// This file reads and writes version 1 stores only. A version 2 store changes
// only through store.mjs.
const hasMarker = db => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_version'").get();
function versionOne(db) {
  const versions = hasMarker(db) ? db.prepare('SELECT version FROM schema_version').all() : [];
  if (versions.length !== 1 || versions[0].version !== 1) transferError('incompatible');
}

export function initializeAuthority(db, { storeId, controllerId }) {
  if (!validId(storeId) || !validId(controllerId)) transferError('authority');
  return transaction(db, () => {
    // The authority has its own database, without a version marker.
    if (hasMarker(db)) versionOne(db);
    db.exec(`CREATE TABLE IF NOT EXISTS controller_authority (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1), state TEXT NOT NULL
    )`);
    if (db.prepare('SELECT 1 FROM controller_authority').get()) transferError('authority');
    const state = { storeId, controllerId, generation: 1, phase: 'active', dirty: false, previous: null };
    db.prepare('INSERT INTO controller_authority VALUES (1, ?)').run(JSON.stringify(state));
    return state;
  });
}

// Every write and claim must run synchronously inside withWriter. Direct access to a store
// bypasses this fence. Do not activate a controller until all write paths use this adapter.
export function sqliteAuthority(db, { fixtureActivation = false } = {}) {
  let changing = false;
  const assertFixtureActivation = (...adapters) => {
    const memory = handle => handle.prepare('PRAGMA database_list').all().every(row => !row.file);
    if (!fixtureActivation || !memory(db) || adapters.some(a => {
      const handle = storeHandles.get(a);
      return !handle || !memory(handle.db);
    })) transferError('authority');
  };
  const validState = s => s && validId(s.storeId) && validId(s.controllerId) &&
    Number.isSafeInteger(s.generation) && s.generation >= 1 &&
    ['active', 'paused'].includes(s.phase) && typeof s.dirty === 'boolean' &&
    (s.previous === null || (validId(s.previous?.storeId) && validId(s.previous?.controllerId)));
  const read = () => {
    try {
      const row = db.prepare('SELECT state FROM controller_authority WHERE singleton = 1').get();
      if (!row) transferError('authority');
      const s = JSON.parse(row.state);
      if (!validState(s)) transferError('authority');
      return s;
    } catch { transferError('authority'); }
  };
  const save = state => {
    db.prepare('UPDATE controller_authority SET state = ? WHERE singleton = 1').run(JSON.stringify(state));
    return state;
  };
  return {
    status: read,
    assertFixtureActivation,
    assertChanging() { if (!changing) transferError('authority'); },
    change(lease, phase, fn) {
      assertFixtureActivation();
      return transaction(db, () => {
        const state = read();
        if (!leaseMatches(state, lease, phase)) transferError('authority');
        const before = structuredClone(state);
        changing = true;
        try {
          const next = sync(fn(state));
          const pause = validState(next) && before.phase === 'active' && next.phase === 'paused' &&
            next.generation === before.generation && next.storeId === before.storeId &&
            next.controllerId === before.controllerId;
          const advance = validState(next) && next.phase === 'active' && next.generation === before.generation + 1;
          if (!pause && !advance) transferError('authority');
          return save(next);
        } finally { changing = false; }
      });
    },
    inactive(storeId, fn) {
      return transaction(db, () => {
        if (!validId(storeId) || read().storeId === storeId) transferError('authority');
        return sync(fn());
      });
    },
    withWriter(lease, fn) {
      if (fn?.constructor?.name === 'AsyncFunction') transferError('authority');
      // Record intent first. A crash during the following write must make rollback conservative.
      transaction(db, () => {
        const state = read();
        if (!leaseMatches(state, lease, 'active')) transferError('authority');
        if (!state.dirty) save({ ...state, dirty: true });
      });
      return transaction(db, () => {
        const state = read();
        if (!leaseMatches(state, lease, 'active')) transferError('authority');
        return sync(fn());
      });
    },
  };
}

// Provision a distinct identity for each physical store before registering it with the authority.
export function initializeStoreIdentity(db, storeId) {
  if (!validId(storeId)) transferError('authority');
  return transaction(db, () => {
    versionOne(db);
    db.exec('CREATE TABLE IF NOT EXISTS controller_store_identity (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), store_id TEXT NOT NULL)');
    if (db.prepare('SELECT 1 FROM controller_store_identity').get()) transferError('authority');
    db.prepare('INSERT INTO controller_store_identity VALUES (1, ?)').run(storeId);
  });
}

const storeHandles = new WeakMap();
export function sqliteStateAdapter(db, { storeId, controllerId, authority }) {
  if (!validId(storeId) || !validId(controllerId) || !authority) transferError('authority');
  const tables = Object.entries(STATE_TABLES);
  const checkIdentity = () => {
    const row = db.prepare('SELECT store_id FROM controller_store_identity WHERE singleton = 1').get();
    if (row?.store_id !== storeId) transferError('authority');
  };
  const inspect = () => {
    checkIdentity();
    const actual = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'controller_store_identity'").all().map(r => r.name).sort();
    if (canonical(actual) !== canonical(tables.map(([name]) => name).sort())) transferError('incompatible');
    for (const [name, columns] of tables) {
      const actualColumns = db.prepare('PRAGMA table_info(' + name + ')').all().map(r => r.name).sort();
      if (canonical(actualColumns) !== canonical(Object.keys(columns).sort())) transferError('incompatible');
    }
  };
  const readTables = () => transaction(db, () => {
    inspect();
    return Object.fromEntries(tables.map(([name, columns]) => [
      name, db.prepare('SELECT ' + Object.keys(columns).join(', ') + ' FROM ' + name).all().map(row => ({ ...row })),
    ]));
  }, 'DEFERRED');
  const adapter = {
    controllerId,
    boundTo(candidate) { return candidate === authority; },
    sameStore(other) {
      const handle = storeHandles.get(other);
      return !!handle && handle.db === db && handle.storeId === storeId && handle.authority === authority;
    },
    identity() {
      checkIdentity();
      const state = authority.status();
      return { storeId, generation: state.storeId === storeId ? state.generation : 0 };
    },
    readTables,
    runWrite(lease, fn) {
      if (lease?.storeId !== storeId || lease.controllerId !== controllerId || typeof fn !== 'function' || fn.constructor?.name === 'AsyncFunction') transferError('authority');
      return authority.withWriter(lease, () => { checkIdentity(); versionOne(db); return fn(db); });
    },
    stageTables(data, { expectedStoreId }) {
      if (expectedStoreId !== storeId) transferError('authority');
      return authority.inactive(storeId, () => transaction(db, () => {
        inspect();
        for (const [name] of tables) {
          if (!['schema_version', 'grant_actions'].includes(name) &&
              db.prepare('SELECT 1 FROM ' + name + ' LIMIT 1').get()) transferError('stage');
        }
        const versions = db.prepare('SELECT version FROM schema_version').all().map(r => ({ ...r }));
        if (canonical(versions) !== canonical(data.schema_version)) transferError('incompatible');
        const actions = db.prepare('SELECT action FROM grant_actions ORDER BY action').all().map(r => ({ ...r }));
        const incoming = [...data.grant_actions].sort((a, b) => a.action < b.action ? -1 : a.action > b.action ? 1 : 0);
        if (actions.length && canonical(actions) !== canonical(incoming)) transferError('incompatible');
        for (const [name, columns] of tables) {
          if (name === 'schema_version' || (name === 'grant_actions' && actions.length)) continue;
          const keys = Object.keys(columns);
          const insert = db.prepare('INSERT INTO ' + name + ' (' + keys.join(', ') + ') VALUES (' + keys.map(() => '?').join(', ') + ')');
          for (const row of data[name]) insert.run(...keys.map(k => row[k]));
        }
        if (db.prepare('PRAGMA foreign_key_check').all().length) transferError('stage');
      }, 'IMMEDIATE', 'stage'));
    },
    revokeTokens(at) {
      authority.assertChanging();
      checkIdentity();
      if (!Number.isSafeInteger(at) || at < 0) transferError('authority');
      return transaction(db, () => {
        versionOne(db);
        return db.prepare('UPDATE tokens SET revoked_at = ? WHERE revoked_at IS NULL').run(at).changes;
      });
    },
  };
  storeHandles.set(adapter, { db, storeId, authority });
  return adapter;
}
