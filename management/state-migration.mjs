// Operator-controlled local migration. No HTTP entry point or automatic activation is provided.
import { canonical, portableTables, readSnapshot, stagingTables, transferError, validateSnapshot } from './state-snapshot.mjs';

const validId = v => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v);
const same = (a, b) => canonical(a) === canonical(b);
const sameRows = (a, b) => {
  const sorted = rows => Object.fromEntries(Object.entries(rows).map(([k, values]) =>
    [k, values.map(canonical).sort()]));
  return same(sorted(a), sorted(b));
};
function sourceMatches(source, lease, authority) {
  if (!source?.boundTo?.(authority) || source.controllerId !== lease?.controllerId) transferError('authority');
  const identity = source.identity();
  if (!lease || identity.storeId !== lease.storeId || identity.generation !== lease.generation) transferError('authority');
}
function drained(tables) {
  if (tables.operations.some(row => row.state === 'running')) transferError('busy');
}
function bindingsFor(tables, bindings) {
  if (!Array.isArray(bindings)) transferError('bindings');
  const ready = new Set(bindings.filter(b => b?.ready === true && typeof b.tenant === 'string' &&
    typeof b.site === 'string').map(b => canonical([b.tenant, b.site])));
  return tables.sites.filter(s => !ready.has(canonical([s.tenant, s.id])));
}

export async function previewMigration({ authority, source, destination, lease, bindings = [], at = Date.now() }) {
  sourceMatches(source, lease, authority);
  const state = authority.status();
  if (state.storeId !== lease.storeId || state.controllerId !== lease.controllerId ||
      state.generation !== lease.generation) transferError('authority');
  const snapshot = await readSnapshot(source, { at });
  if (!destination?.boundTo?.(authority)) transferError('authority');
  const target = destination.identity();
  const copyRequired = target.storeId !== snapshot.storeId;
  if (!copyRequired && !source.sameStore(destination)) transferError('authority');
  const targetTables = await destination.readTables();
  const occupied = Object.entries(targetTables).some(([name, rows]) =>
    !['schema_version', 'grant_actions'].includes(name) && rows.length > 0);
  const outstanding = snapshot.tables.operations.filter(r => r.state === 'running').length;
  const missingBindings = bindingsFor(snapshot.tables, bindings);
  return { source: { storeId: snapshot.storeId, controllerId: lease.controllerId, generation: lease.generation },
    destination: { storeId: target.storeId }, copyRequired, occupied: copyRequired && occupied,
    counts: snapshot.counts, cutoff: snapshot.cutoff, digest: snapshot.digest, outstanding,
    missingBindings, canPause: outstanding === 0 && (!copyRequired || !occupied) && missingBindings.length === 0 };
}

export function pauseMigration({ authority, source, lease }) {
  authority.assertFixtureActivation(source);
  sourceMatches(source, lease, authority);
  return authority.change(lease, 'active', state => {
    drained(source.readTables());
    return { ...state, phase: 'paused' };
  });
}

// A paused source stays paused if export fails. The operator can resume it with a new generation.
export async function pausedSnapshot({ authority, source, lease, at = Date.now() }) {
  sourceMatches(source, lease, authority);
  const state = authority.status();
  if (state.phase !== 'paused' || state.controllerId !== lease.controllerId) transferError('authority');
  const snapshot = await readSnapshot(source, { at });
  drained(snapshot.tables);
  if (snapshot.cutoff.generation !== lease.generation) transferError('authority');
  return snapshot;
}

export async function activateMigration({ authority, source, destination, lease, snapshot, controllerId, bindings, at = Date.now() }) {
  snapshot = await validateSnapshot(snapshot);
  authority.assertFixtureActivation(source, destination);
  if (!validId(controllerId) || !Number.isSafeInteger(at) || at < 0 ||
      !destination?.boundTo?.(authority) || destination.controllerId !== controllerId) transferError('authority');
  if (bindingsFor(snapshot.tables, bindings).length) transferError('bindings');
  drained(snapshot.tables);
  return authority.change(lease, 'paused', state => {
    sourceMatches(source, lease, authority);
    if (snapshot.storeId !== lease.storeId || snapshot.cutoff.generation !== lease.generation ||
        !sameRows(portableTables(source.readTables()), snapshot.tables)) transferError('reconcile');
    const target = destination.identity();
    if (target.storeId === lease.storeId) {
      if (!source.sameStore(destination)) transferError('authority');
    } else {
      if (!sameRows(destination.readTables(), stagingTables(snapshot))) transferError('integrity');
    }
    // The old controller can still read its store after a cross-store handoff.
    source.revokeTokens(at);
    return { storeId: target.storeId, controllerId, generation: state.generation + 1,
      phase: 'active', dirty: false, previous: { storeId: state.storeId, controllerId: state.controllerId } };
  });
}

export function resumeSource({ authority, source, lease, at = Date.now() }) {
  authority.assertFixtureActivation(source);
  return authority.change(lease, 'paused', state => {
    sourceMatches(source, lease, authority);
    source.revokeTokens(at);
    return { ...state, generation: state.generation + 1, phase: 'active' };
  });
}

// Once any destination write was attempted, the operator must perform a verified reverse move.
export function rollbackMigration({ authority, previousStore, lease, at = Date.now() }) {
  authority.assertFixtureActivation(previousStore);
  return authority.change(lease, 'active', state => {
    if (!previousStore?.boundTo?.(authority) || state.dirty || !state.previous ||
        previousStore.controllerId !== state.previous.controllerId || previousStore.identity().storeId !== state.previous.storeId) {
      transferError('reconcile');
    }
    previousStore.revokeTokens(at);
    return { ...state.previous, generation: state.generation + 1, phase: 'active', dirty: false, previous: null };
  });
}
