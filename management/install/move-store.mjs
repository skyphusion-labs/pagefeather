// "pagefeather manage move-store" (#3943): move the management state into a new store on the same host,
// with the same host name. state-move.mjs does the move. This file keeps the steps in the record and
// gives each provider its part: the target. A target has check, again, create, exists, side, point,
// publish and end.
//
// Each step is written in the record before its call. A repeat takes a done step from the store and not
// from the record. At each moment at most one of the two stores takes writes.
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { abandonCopy, activateMove, cancelMove, pauseSource, resumeSource, LOSS_WINDOW } from '../state-move.mjs';
import { readSnapshot, stageSnapshot, stagedGeneration, validateSnapshot } from '../state-snapshot.mjs';
import { SCHEMA_VERSION, storeObjects } from '../schema.mjs';
import { managementStore, newClaimId } from '../store.mjs';
import { deleteAll, locked, refuse, saveRecord } from './record.mjs';

export { OLD_MOVE } from './record.mjs';

export const snapshotPath = recordPath => `${recordPath}.move-snapshot`;
export function snapshotLeft(recordPath) {
  try { lstatSync(snapshotPath(recordPath)); return true; }
  catch (error) { return error.code !== 'ENOENT'; }
}
const partPath = recordPath => `${snapshotPath(recordPath)}.part`;
// A link is removed, and not the file that it names.
function drop(path) {
  try { unlinkSync(path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}
export function dropSnapshot(recordPath) {
  drop(partPath(recordPath));
  drop(snapshotPath(recordPath));
}
export const snapshotLine = (recordPath, quiet) =>
  `a snapshot file of a store move is left at ${snapshotPath(recordPath)}. It holds the store.` +
  (quiet ? '' : ' Run "move-store" or "move-store --cancel" to end the move.');

export const UNFINISHED = 'A store move is not finished. Run "move-store" or "move-store --cancel" first. Nothing was changed.';
// How a move ends: a cancel is possible until the record names the new store, and a cancel that began goes on.
export const moveEnd = ({ move }) => move.pointed ? '"move-store"' : move.cancelling ? '"move-store --cancel"' : '"move-store" or "move-store --cancel"';
// Why no command of this package ends the move, or null: an older package made it, or a delete of its stores began.
export function notOurMove(record, recordPath) {
  if (record.steps?.database?.state === 'deleted') {
    return `A store move is not finished, and the delete of its stores did not end. Run: ${deleteAll(record, recordPath)}`;
  }
  if (record.move.schema === SCHEMA_VERSION) return null;
  // The last step of a move needs the service, and "remove" can have deleted it.
  const lost = key => record.steps?.[key] && record.steps[key].state !== 'created';
  // A snapshot is for one host name. A new pull zone has a new one, so the older package can only cancel then.
  // A new store that is out of the record is not made again.
  const end = !record.move.pointed && (lost('pullzone') || record.steps?.[record.move.key]?.state === 'deleted') ? '"move-store --cancel"' : moveEnd(record);
  return `A store move of an older package is not finished. Finish or cancel it with that package: run its ${lost('script') || lost('pullzone') ? '"install --writes off", and then its ' : ''}${end}.`;
}
export const moveOpen = (record, recordPath) => notOurMove(record, recordPath) ?? `A store move is not finished. Run ${moveEnd(record)}.`;
// The move and its snapshot are the only way to open a paused store again. So they stay as long as a store can be there.
export const keptMove = (record, recordPath, way) =>
  `kept: the store move that is not finished${snapshotLeft(recordPath) ? `, and its snapshot file ${snapshotPath(recordPath)}` : ''}. ${way}`;

// The snapshot holds token digests and passkeys, so its content is never printed. The file is made new
// with mode 600: a file or a link that is there is not used. It gets its name only when it is whole, so a
// run that stops leaves no cut file under that name.
function writeSnapshot(recordPath, snapshot) {
  const bad = () => refuse(`The snapshot file ${snapshotPath(recordPath)} was not made new. Nothing was staged.`);
  if (snapshotLeft(recordPath)) bad();
  drop(partPath(recordPath));
  let fd;
  try {
    fd = openSync(partPath(recordPath),
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch { bad(); }
  try {
    writeFileSync(fd, JSON.stringify(snapshot));
    fsyncSync(fd);
  } finally { closeSync(fd); }
  renameSync(partPath(recordPath), snapshotPath(recordPath));
}

async function fileSnapshot(recordPath, digest) {
  const bad = () => refuse(`The snapshot file ${snapshotPath(recordPath)} is not the one of this move.`);
  if (!snapshotLeft(recordPath)) refuse(`The snapshot file ${snapshotPath(recordPath)} is gone.`);
  let fd, snapshot;
  try { fd = openSync(snapshotPath(recordPath), constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0)); }
  catch { bad(); }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 ||
      (typeof process.getuid === 'function' && stat.uid !== process.getuid())) bad();
    snapshot = await validateSnapshot(JSON.parse(readFileSync(fd, 'utf8')));
  } catch { bad(); } finally { closeSync(fd); }
  if (snapshot.digest !== digest) bad();
  return snapshot;
}

// The two cases with no way back. Only the snapshot file and the new database can end a move after the
// old store is retired.
const NO_SNAPSHOT = 'The old store is retired, and without this file the move cannot end and cannot be ' +
  'cancelled. The old store stays closed to writes.';
const newStoreGone = (record, recordPath) => `the new database is ${record.steps[record.move.key]?.state === 'abandoned' ? 'given up by you' : 'gone'}, ` +
  'and the old store is retired. The old store stays closed to writes, and no command opens it again. ' +
  `What is left: the old database${snapshotLeft(recordPath) ? ` and the snapshot file ${snapshotPath(recordPath)}` : ''}. They hold the data. To delete them, run: ${deleteAll(record, recordPath)}`;
// A move of an older package in the same state: this package takes no word for it, and it names no delete of the data.
export const olderNewStoreGone = recordPath => 'the new database is gone, and the old store is retired and closed to writes. This package has no proven way to end this move yet. ' +
  (snapshotLeft(recordPath) ? `The old database and the snapshot file ${snapshotPath(recordPath)} hold the data. Keep both.` : 'The old database holds the data. Keep it.');
// A local run makes the lost file again from the snapshot file.
const NEW_STORE_REMADE = 'not confirmed: the new database is gone, and the old store is retired. The old store ' +
  'stays closed to writes. Run "move-store" again: it makes the new file again and ends the move.';

export const newestEvent = async driver =>
  (await driver.read({ sql: 'SELECT event, digest FROM audit ORDER BY seq DESC LIMIT 1', params: [] })).rows[0];

export async function moveStore(target, { recordPath, options, out, actor, lossWindow = target.lossWindow ?? LOSS_WINDOW }) {
  return locked(recordPath, async () => {
    const record = target.load();
    const save = () => saveRecord(recordPath, record);
    if (!record.move && snapshotLeft(recordPath)) {
      dropSnapshot(recordPath);
      out('removed the snapshot file of a move that ended');
    }
    const settle = () => new Promise(done => setTimeout(done, lossWindow));
    const opened = [];
    // One of the two stores of the move, as state-move.mjs takes it.
    async function side(which, storeId) {
      const made = await target.side(record, which);
      opened.push(made);
      // The host name at the start of the move: the snapshot has it, and Bunny can give the service another one.
      return { driver: made.driver, storeId, host: record.move.host ?? new URL(record.origin).hostname, lossWindow };
    }
    const writerOf = async ({ driver, storeId }) => managementStore(driver, { storeId, generation: 1 }).writers.get();
    try { return options.cancel ? await cancel() : await forward(); }
    finally { for (const made of opened) made.close?.(); }

    async function forward() {
      if (!record.move) {
        // Step 0. Nothing is called at a provider before the plan is in the record.
        await target.check(record, options);
        record.move = { schema: SCHEMA_VERSION, host: new URL(record.origin).hostname, source: { storeId: record.storeId, generation: record.generation },
          destination: { storeId: crypto.randomUUID() },
          claims: Object.fromEntries(['pause', 'resume', 'stage', 'retire', 'open', 'abandon', 'reclaim', 'close']
            .map(name => [name, newClaimId()])) };
        save();
      } else {
        if (record.move.cancelling) refuse(await target.way?.(record) ?? 'This move is being cancelled. Run "move-store --cancel" again. Nothing was changed.');
        await target.again(record, options);
      }
      const move = record.move;
      if (!move.pointed) await activate(move);

      // Step 6: the service gets the new store, under the same host name.
      const unserved = target.unserved?.(record);
      const problems = unserved ? [] : await target.publish(record);
      // Step 7: the old credential ends. A repeat does it again.
      const left = await target.end(record, 'old');
      for (const problem of [...problems, ...(left ? [left] : [])]) out(`not confirmed: ${problem}`);
      if (problems.length || left) {
        out('The move is not finished. Run "move-store" again.');
        return 3;
      }
      dropSnapshot(recordPath);
      const { cancelled } = move;
      delete record.move;
      save();
      out(unserved ? 'moved: the new store is the store of this install.' : 'moved: the service uses the new store. The host name is the same.');
      out(`Work that was still queued at the pause is cancelled by the move (${cancelled} operation(s)).`);
      out('Every bearer token of the old store is revoked: run "rotate" for each principal that needs one.');
      out('Passkeys are off in the new store until "passkey enable" turns each one on.');
      if (record.steps?.[move.key]?.state !== 'deleted') out('The old database is kept and stays in the record. "remove --delete-store" deletes it.');
      return unrevoked(unserved);
    }

    // An earlier run can stop between a new token and its publish. The move ends, because only "upgrade"
    // ends that token, and "upgrade" is refused during a move.
    // unserved: the line of a move that ended without a service.
    function unrevoked(unserved) {
      const lines = [unserved, target.stale?.(record)].filter(Boolean);
      for (const line of lines) out(line);
      return lines.length ? 3 : 0;
    }

    async function activate(move) {
      await target.create(record);
      const source = await side('old', move.source.storeId);
      const destination = await side('new', move.destination.storeId);
      // Step 2. The snapshot is taken after it, so a recorded digest says that the source was paused.
      if (!move.digest) {
        await pauseSource({ source, generation: move.source.generation, claimId: move.claims.pause, actor });
        out('The old store is paused. It takes no write until the move ends or is cancelled.');
      }
      const load = async () => {
        try { return await fileSnapshot(recordPath, move.digest); }
        catch (error) {
          const retired = (await newestEvent(source.driver))?.event === 'writer.moved';
          return refuse(`${error.message} ` +
            (retired ? NO_SNAPSHOT : 'Nothing was staged. Run "move-store --cancel".'));
        }
      };
      // Step 3. The digest is in the record before the first stage call.
      let staged = await writerOf(destination);
      if (!move.digest || !staged && !snapshotLeft(recordPath)) {
        const read = await readSnapshot(source);
        move.digest = read.digest;
        save();
        writeSnapshot(recordPath, read);
      }
      let snapshot = await load();
      if (!staged || staged.phase === 'paused' && staged.generation === stagedGeneration(snapshot)) {
        await stageSnapshot(destination, snapshot, { expectedStoreId: destination.storeId, claimId: move.claims.stage, actor });
      }
      // Step 4. activateMove reads both stores for what is done, after the loss window.
      // Before the old store is retired: without these two, the move cannot end after that.
      out(`Keep ${snapshotPath(recordPath)} and the new database until this move ends.`);
      snapshot = await load();
      // The same service with the same host name serves every site, so each site is ready.
      const bindings = snapshot.tables.sites.map(row => ({ tenant: row.tenant, site: row.id, ready: true }));
      const result = await activateMove({ source, destination, snapshot, bindings, actor,
        claimIds: { retire: move.claims.retire, open: move.claims.open } });
      // Step 5: the record names the new store.
      move.cancelled = snapshot.tables.operations.filter(row => row.state === 'queued').length;
      move.pointed = true;
      target.point(record, result);
      save();
      out('The new store is active. The old store is retired.');
    }

    // Back to the old store. It is possible until the record names the new store.
    async function cancel() {
      const move = record.move ?? refuse('There is no move to cancel.');
      if (move.pointed) {
        refuse(await target.way?.(record) ?? 'The new store is active, so this move cannot be cancelled. Run "move-store" to finish it. ' +
          'Only a new move goes back. Nothing was changed.');
      }
      // The record says "cancelling" only when the cancel can go on: from then "move-store" does not go on.
      const going = () => { move.cancelling = true; save(); };
      await target.again(record, { ...options, newStoreMayBeGone: true });
      let made = await target.exists(record);
      const source = await side('old', move.source.storeId);
      await settle();
      let row = await writerOf(source);
      if (row.phase === 'paused' && (await newestEvent(source.driver))?.event === 'writer.moved') {
        // After a cancel started, "move-store" does not go on. So the cancel makes a lost local file again.
        const remake = target.remakes && move.cancelling;
        if (!made && !remake) {
          out(target.remakes ? NEW_STORE_REMADE : `not confirmed: ${newStoreGone(record, recordPath)}`);
          return 3;
        }
        let destination;
        try {
          const snapshot = await fileSnapshot(recordPath, move.digest);
          if (remake) { await target.create(record); made = true; }
          destination = await side('new', move.destination.storeId);
          // The new file can be empty or partly staged. A store that is given up is not staged again.
          const staged = remake && await writerOf(destination);
          if (remake && (!staged || staged.phase === 'paused' && staged.generation === stagedGeneration(snapshot) &&
            (await newestEvent(destination.driver))?.event !== 'writer.abandoned')) {
            await stageSnapshot(destination, snapshot,
              { expectedStoreId: destination.storeId, claimId: move.claims.stage, actor });
          }
          going();
          await cancelMove({ source, destination, snapshot, actor,
            claimIds: { abandon: move.claims.abandon, reclaim: move.claims.reclaim } });
        } catch (error) {
          out(`not confirmed: the old store was not opened again: ${error.message}`);
          if (!snapshotLeft(recordPath)) out(NO_SNAPSHOT);
          else {
            const open = destination && (await writerOf(destination).catch(() => null))?.phase === 'active';
            out(`${open ? 'The old store stays closed to writes. The new store is open.' : 'Both stores stay closed to writes.'} ` +
              'Run "move-store --cancel" again.');
          }
          return 3;
        }
      } else if (going(), row.phase === 'paused') {
        await resumeSource({ source, generation: row.generation, claimId: move.claims.resume, actor });
      }
      row = await writerOf(source);
      if (row.phase !== 'active') refuse('The old store is not active. Run "move-store --cancel" again.');
      record.generation = row.generation;
      save();
      // The old store has a new generation after a pause, so the service gets it. Without a pause, the service is read.
      const unserved = target.unserved?.(record);
      const same = record.generation === move.source.generation;
      const problems = unserved || same && (await target.uses?.(record) ?? true) ? [] : await target.publish(record);
      // The new store holds a copy of tokens and passkeys, so it is closed too.
      const left = made ? await close(move) : null;
      for (const problem of [...problems, ...(left ? [left] : [])]) out(`not confirmed: ${problem}`);
      if (problems.length || left) {
        out('The cancel is not finished. Run "move-store --cancel" again.');
        return 3;
      }
      dropSnapshot(recordPath);
      if (!made) target.forget?.(record);
      delete record.move;
      save();
      out(unserved ? 'cancelled: the old store is the store of this install.' : 'cancelled: the service uses the old store.');
      if (made) out('The new database stays in the record, and it takes no write. "remove --delete-store" deletes it.');
      return unrevoked(unserved);
    }

    // Give up the new store: it can never become active, and its credential ends.
    async function close(move) {
      try {
        const copy = await side('new', move.destination.storeId);
        // A database with no table has nothing to give up. A failed read does not say that.
        if ((await storeObjects(copy.driver)).length) {
          await abandonCopy({ copy, sourceStoreId: move.source.storeId, digest: move.digest, claimId: move.claims.close, actor });
        }
      } catch { return 'the new store did not record that it is given up'; }
      return target.end(record, 'new');
    }
  });
}
