// "pagefeather manage move-store" (#3943): move the management state into a new store on the same host,
// with the same host name. state-move.mjs does the move. This file keeps the steps in the record and
// gives each provider its part: the target. A target has check, again, create, exists, side, point,
// publish and end.
//
// Each step is written in the record before its call. A repeat takes a done step from the store and not
// from the record. At each moment at most one of the two stores takes writes.
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { activateMove, cancelMove, pauseSource, resumeSource, LOSS_WINDOW } from '../state-move.mjs';
import { readSnapshot, stageSnapshot, stagedGeneration, validateSnapshot } from '../state-snapshot.mjs';
import { managementStore, moveSteps, newClaimId } from '../store.mjs';
import { locked, refuse, saveRecord } from './record.mjs';

export const snapshotPath = recordPath => `${recordPath}.move-snapshot`;
export function snapshotLeft(recordPath) {
  try { lstatSync(snapshotPath(recordPath)); return true; }
  catch (error) { return error.code !== 'ENOENT'; }
}
// A link is removed, and not the file that it names.
export function dropSnapshot(recordPath) {
  try { unlinkSync(snapshotPath(recordPath)); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}
export const snapshotLine = recordPath =>
  `a snapshot file of a store move is left at ${snapshotPath(recordPath)}. It holds the store. ` +
  'Run "move-store" or "move-store --cancel" to end the move.';

// The snapshot holds token digests and passkeys, so its content is never printed. The file is made new
// with mode 600: a file or a link that is there is not used.
function writeSnapshot(recordPath, snapshot) {
  let fd;
  try {
    fd = openSync(snapshotPath(recordPath),
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch { refuse(`The snapshot file ${snapshotPath(recordPath)} was not made new. Nothing was staged.`); }
  try {
    writeFileSync(fd, JSON.stringify(snapshot));
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

async function fileSnapshot(recordPath, digest) {
  const bad = () => refuse(`The snapshot file ${snapshotPath(recordPath)} is not the one of this move. ` +
    'Nothing was staged. Run "move-store --cancel".');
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

const newestEvent = async driver =>
  (await driver.read({ sql: 'SELECT event, digest FROM audit ORDER BY seq DESC LIMIT 1', params: [] })).rows[0];

export async function moveStore(target, { recordPath, options, out, actor, lossWindow = target.lossWindow ?? LOSS_WINDOW }) {
  return locked(recordPath, async () => {
    const record = target.load();
    const save = () => saveRecord(recordPath, record);
    if (!record.move && snapshotLeft(recordPath)) {
      dropSnapshot(recordPath);
      out('removed the snapshot file of a move that ended');
    }
    const host = new URL(record.origin).hostname;
    const settle = () => new Promise(done => setTimeout(done, lossWindow));
    const opened = [];
    // One of the two stores of the move, as state-move.mjs takes it.
    async function side(which, storeId) {
      const made = await target.side(record, which);
      opened.push(made);
      return { driver: made.driver, storeId, host, lossWindow };
    }
    const writerOf = async ({ driver, storeId }) => managementStore(driver, { storeId, generation: 1 }).writers.get();
    try { return options.cancel ? await cancel() : await forward(); }
    finally { for (const made of opened) made.close?.(); }

    async function forward() {
      if (!record.move) {
        // Step 0. Nothing is called at a provider before the plan is in the record.
        await target.check(record, options);
        record.move = { source: { storeId: record.storeId, generation: record.generation },
          destination: { storeId: crypto.randomUUID() },
          claims: Object.fromEntries(['pause', 'resume', 'stage', 'retire', 'open', 'abandon', 'reclaim', 'close']
            .map(name => [name, newClaimId()])) };
        save();
      } else {
        if (record.move.cancelling) refuse('This move is being cancelled. Run "move-store --cancel" again. Nothing was changed.');
        await target.again(record, options);
      }
      const move = record.move;
      if (!move.pointed) await activate(move);

      // Step 6: the service gets the new store, under the same host name.
      const problems = await target.publish(record);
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
      out('moved: the service uses the new store. The host name is the same.');
      out(`Work that was still queued at the pause is cancelled by the move (${cancelled} operation(s)).`);
      out('Every bearer token of the old store is revoked: run "rotate" for each principal that needs one.');
      out('Passkeys are off in the new store until "passkey enable" turns each one on.');
      out('The old database is kept and stays in the record. "remove --delete-store" deletes it.');
      return 0;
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
      // Step 3. The digest is in the record before the first stage call.
      let staged = await writerOf(destination);
      if (!move.digest || !staged && !snapshotLeft(recordPath)) {
        const read = await readSnapshot(source);
        move.digest = read.digest;
        save();
        writeSnapshot(recordPath, read);
      }
      let snapshot = await fileSnapshot(recordPath, move.digest);
      if (!staged || staged.phase === 'paused' && staged.generation === stagedGeneration(snapshot)) {
        await stageSnapshot(destination, snapshot, { expectedStoreId: destination.storeId, claimId: move.claims.stage, actor });
      }
      // Step 4. activateMove reads both stores for what is done, after the loss window.
      snapshot = await fileSnapshot(recordPath, move.digest);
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
        refuse('The new store is active, so this move cannot be cancelled. Run "move-store" to finish it. ' +
          'Only a new move goes back. Nothing was changed.');
      }
      move.cancelling = true;
      save();
      await target.again(record, options);
      const made = await target.exists(record);
      const source = await side('old', move.source.storeId);
      await settle();
      let row = await writerOf(source);
      if (row.phase === 'paused' && (await newestEvent(source.driver))?.event === 'writer.moved') {
        try {
          const destination = await side('new', move.destination.storeId);
          await cancelMove({ source, destination, snapshot: await fileSnapshot(recordPath, move.digest), actor,
            claimIds: { abandon: move.claims.abandon, reclaim: move.claims.reclaim } });
        } catch {
          out('not confirmed: the new store did not record that it is given up. Both stores stay closed to writes. ' +
            'Run "move-store --cancel" again.');
          return 3;
        }
      } else if (row.phase === 'paused') {
        await resumeSource({ source, generation: row.generation, claimId: move.claims.resume, actor });
      }
      row = await writerOf(source);
      if (row.phase !== 'active') refuse('The old store is not active. Run "move-store --cancel" again.');
      record.generation = row.generation;
      save();
      // The old store has a new generation after a pause, so the service gets it.
      const problems = record.generation === move.source.generation ? [] : await target.publish(record);
      // The new store holds a copy of tokens and passkeys, so it is closed too.
      const left = made ? await close(move) : null;
      for (const problem of [...problems, ...(left ? [left] : [])]) out(`not confirmed: ${problem}`);
      if (problems.length || left) {
        out('The cancel is not finished. Run "move-store --cancel" again.');
        return 3;
      }
      dropSnapshot(recordPath);
      delete record.move;
      save();
      out('cancelled: the service uses the old store.');
      if (made) out('The new database stays in the record, and it takes no write. "remove --delete-store" deletes it.');
      return 0;
    }

    // Give up the new store: it can never become active, and its credential ends.
    async function close(move) {
      try {
        const destination = await side('new', move.destination.storeId);
        const row = await writerOf(destination);
        if (row && (await newestEvent(destination.driver))?.event !== 'writer.abandoned') {
          const { digest: last } = await newestEvent(destination.driver);
          const { kind } = await moveSteps(destination.driver, { storeId: destination.storeId, generation: row.generation })
            .abandon({ claimId: move.claims.close, actor, source: move.source.storeId, snapshot: move.digest,
              last, phase: 'paused' });
          await settle();
          if (kind === 'refused' || (await newestEvent(destination.driver))?.event !== 'writer.abandoned') throw new Error('not_abandoned');
        }
      } catch { return 'the new store did not record that it is given up'; }
      return target.end(record, 'new');
    }
  });
}
