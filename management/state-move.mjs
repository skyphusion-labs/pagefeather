// Move the management state to another store. The operator runs the steps in
// this order, from a computer that can reach both stores:
//   previewMove, pauseSource, readSnapshot, stageSnapshot, activateMove
// resumeSource ends a move before activateMove. cancelMove takes the authority
// back from a copy that has no write of its own. No HTTP route calls this file.
//
// source and destination are { driver, storeId, host, lossWindow }. A claim ID
// comes from the caller, who writes it down before the call.
import { canonical, isEmptyStore, readSnapshot, stagedGeneration, transferError, validateSnapshot, verifyStaged } from './state-snapshot.mjs';
import { managementStore, moveSteps } from './store.mjs';

// Bunny Database can lose a write that it reported as done, if its primary
// fails within 10 seconds. So each step waits, and then reads what is stored.
// Give a lossWindow of 0 only for a provider that does not lose such a write.
export const LOSS_WINDOW = 15000;
const settled = ({ lossWindow = LOSS_WINDOW }) => new Promise(done => setTimeout(done, lossWindow));
const notConfirmed = 'The step is not confirmed. Do not start a service. Run the same step again.';

const ownWrite = 'The copy has a write of its own. Move the state back into a new store.';

const storeOf = ({ driver, storeId }, generation) => managementStore(driver, { storeId, generation });
const stepsOf = ({ driver, storeId }, generation) => moveSteps(driver, { storeId, generation });
const missing = (sites, bindings) => {
  if (!Array.isArray(bindings)) transferError('bindings');
  const ready = new Set(bindings.filter(b => b?.ready === true).map(b => canonical([b.tenant, b.site])));
  // A pending site has no binding yet, and a removed site has none any more.
  return sites.filter(s => s.state === 'active' && !ready.has(canonical([s.tenant, s.id])));
};
// Wait for the loss window, and then expect this writer row on the primary.
async function confirm(side, generation, phase) {
  await settled(side);
  let row;
  try { row = await storeOf(side, generation).writers.get(); }
  catch { transferError('reconcile', notConfirmed); }
  if (row?.store_id !== side.storeId || row.generation !== generation || row.phase !== phase) transferError('reconcile', notConfirmed);
}
// The newest audit row, if it is this event about this move.
async function lastStep({ driver }, event, other, digest) {
  try {
    const { rows: [row] } = await driver.read({ sql: 'SELECT event, subject, digest FROM audit ORDER BY seq DESC LIMIT 1', params: [] });
    return row?.event === event && row.subject === JSON.stringify([other, digest]) ? row : null;
  } catch { transferError('reconcile', notConfirmed); }
}

// Read both stores and change nothing.
export async function previewMove({ source, destination, bindings = [] }) {
  const snapshot = await readSnapshot(source);
  const { tables, counts, cutoff, omitted } = snapshot;
  const states = name => tables.operations.filter(row => row.state === name).length;
  const ready = destination.storeId !== source.storeId && await isEmptyStore(destination.driver);
  const missingBindings = missing(tables.sites, bindings);
  return { source: { storeId: snapshot.storeId, generation: cutoff.generation, phase: cutoff.phase, schema: snapshot.version },
    destination: { storeId: destination.storeId, emptyWithSameSchema: ready },
    counts, running: states('running'), willBeCancelled: states('queued'), notKnown: states('unknown') + states('partial'),
    passkeysToEnableAgain: tables.passkeys.filter(row => row.enabled === 1).length, notCopied: omitted, missingBindings,
    canPause: ready && states('running') === 0 && missingBindings.length === 0 };
}

// Stop all writes of the source. It is refused while an operation runs. The
// result has the generation of the paused store.
export async function pauseSource({ source, generation, claimId, actor }) {
  const { kind } = await storeOf(source, generation).writers.advance({ claimId, actor, phase: 'paused', idle: true });
  if (kind === 'refused') {
    const row = await storeOf(source, generation).writers.get().catch(() => null);
    // The same step ran before.
    if (row?.generation !== generation + 1 || row.phase !== 'paused') {
      transferError('busy', 'An operation is running, or this generation is not the current one.');
    }
  } else if (kind === 'unavailable') transferError('reconcile', notConfirmed);
  await confirm(source, generation + 1, 'paused');
  return { storeId: source.storeId, generation: generation + 1 };
}

// Go on with the source. It is refused after activateMove retired the source.
export async function resumeSource({ source, generation, claimId, actor }) {
  const { kind } = await storeOf(source, generation).writers.advance({ claimId, actor, phase: 'active' });
  if (kind === 'refused') transferError('authority', 'The source was moved, or this generation is not the current one.');
  if (kind === 'unavailable') transferError('reconcile', notConfirmed);
  await confirm(source, generation + 1, 'active');
  return { storeId: source.storeId, generation: generation + 1 };
}

// End the authority of the source, and then let the copy take writes. At each
// moment at most one of the two stores takes writes. If a step is not confirmed,
// call this again with the same input: it finds the steps that are done.
export async function activateMove({ source, destination, snapshot, bindings, claimIds, actor }) {
  snapshot = await validateSnapshot(snapshot);
  if (snapshot.cutoff.phase !== 'paused') {
    transferError('reconcile', 'This snapshot is from a store that was not paused. An operation can have run after it, ' +
      'and activation could repeat that operation. You can inspect the copy, but it cannot become active.');
  }
  if (snapshot.storeId !== source.storeId || snapshot.host !== source.host) transferError('authority');
  if (missing(snapshot.tables.sites, bindings).length) transferError('bindings');
  const generation = stagedGeneration(snapshot);
  const result = { storeId: destination.storeId, generation: generation + 1 };
  if (await lastStep(destination, 'writer.open', source.storeId, snapshot.digest)) {
    await confirm(destination, generation + 1, 'active');
    return result;
  }
  // The copy must be complete after the time in which its provider can lose it.
  await settled(destination);
  const copy = await verifyStaged(destination, snapshot, { expectedStoreId: destination.storeId });
  if (!await lastStep(source, 'writer.moved', destination.storeId, snapshot.digest)) {
    // The digest of a snapshot has no key. So compare it with the source itself.
    const now = await readSnapshot(source);
    const content = ({ digest, cutoff: { at, ...cutoff }, ...rest }) => canonical({ ...rest, cutoff });
    if (content(now) !== content(snapshot)) transferError('reconcile', 'The source is not equal to the snapshot. Make a new snapshot.');
    const { kind } = await stepsOf(source, snapshot.cutoff.generation).retire({ claimId: claimIds.retire, actor,
      destination: destination.storeId, snapshot: snapshot.digest, last: snapshot.audit.last });
    if (kind === 'refused') transferError('reconcile', 'The source changed after the snapshot. Make a new snapshot.');
  }
  await confirm(source, generation, 'paused');
  if (!await lastStep(source, 'writer.moved', destination.storeId, snapshot.digest)) transferError('reconcile', notConfirmed);
  const { kind } = await stepsOf(destination, generation).open({ claimId: claimIds.open, actor,
    source: source.storeId, snapshot: snapshot.digest, last: copy.last });
  if (kind === 'refused') transferError('reconcile', 'The copy changed after it was checked.');
  await confirm(destination, generation + 1, 'active');
  return result;
}

// Give up a copy that did not become active, so that it never takes a write. A
// store with no staged copy has nothing to give up. It throws if this is not confirmed.
export async function abandonCopy({ copy, sourceStoreId, digest, claimId, actor }) {
  const newest = async () => (await copy.driver.read({ sql: 'SELECT event, digest FROM audit ORDER BY seq DESC LIMIT 1',
    params: [] })).rows[0];
  const row = await storeOf(copy, 1).writers.get();
  if (!row || (await newest())?.event === 'writer.abandoned') return;
  const { kind } = await stepsOf(copy, row.generation).abandon({ claimId, actor, source: sourceStoreId, snapshot: digest,
    last: (await newest()).digest, phase: 'paused' });
  await settled(copy);
  if (kind === 'refused' || (await newest())?.event !== 'writer.abandoned') transferError('reconcile', notConfirmed);
}

// Go back to the source after activateMove. This works only while the copy has
// no write of its own. After such a write, move the state back into a new store.
export async function cancelMove({ source, destination, snapshot, claimIds, actor }) {
  snapshot = await validateSnapshot(snapshot);
  const { digest } = snapshot, generation = stagedGeneration(snapshot);
  const moved = await lastStep(source, 'writer.moved', destination.storeId, digest);
  if (!moved && !await lastStep(source, 'writer.reclaimed', destination.storeId, digest)) {
    transferError('authority', 'The source did not move to this destination.');
  }
  if (moved) {
    let given = await lastStep(destination, 'writer.abandoned', source.storeId, digest);
    if (!given) {
      const open = await lastStep(destination, 'writer.open', source.storeId, digest);
      const row = await storeOf(destination, generation).writers.get().catch(() => transferError('reconcile', notConfirmed));
      if (!open && row?.generation !== generation) transferError('reconcile', ownWrite);
      const current = open ? generation + 1 : generation;
      const last = open?.digest ?? (await verifyStaged(destination, snapshot, { expectedStoreId: destination.storeId })).last;
      const { kind } = await stepsOf(destination, current).abandon({ claimId: claimIds.abandon, actor,
        source: source.storeId, snapshot: digest, last, phase: open ? 'active' : 'paused' });
      if (kind === 'refused') transferError('reconcile', ownWrite);
    }
    await settled(destination);
    given = await lastStep(destination, 'writer.abandoned', source.storeId, digest);
    if (!given) transferError('reconcile', notConfirmed);
    const { kind } = await stepsOf(source, generation).reclaim({ claimId: claimIds.reclaim, actor,
      destination: destination.storeId, snapshot: digest, last: moved.digest });
    if (kind === 'refused') transferError('reconcile', notConfirmed);
  }
  await confirm(source, generation + 1, 'active');
  return { storeId: source.storeId, generation: generation + 1 };
}
