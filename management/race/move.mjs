// The live test of a state move (#3543). One side of each move is the target,
// and the other side is SQLite in this process. See
// docs/engineering/management-race.md.
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { actions } from '../actions.mjs';
import { migrateStore } from '../schema.mjs';
import { sqliteDriver } from '../sqlite.mjs';
import { LOSS_WINDOW, activateMove, pauseSource } from '../state-move.mjs';
import { WRITE_KINDS, activation, freshNames, moveCases, oldWriterWins, sideOf, usedStore } from '../state-move-contract.mjs';
import { readSnapshot, stageSnapshot } from '../state-snapshot.mjs';
import { WORK } from '../store-driver.mjs';
import { managementStore, newClaimId as id } from '../store.mjs';
import { emptyStore } from './assumptions.mjs';
import { withoutWriterRow } from './call.mjs';
import { connect } from './connect.mjs';
import { clean, failureList, lostBy, oneTry, reason, sleep, waitBefore, watched } from './noreply.mjs';
import { openPool } from './pool.mjs';
import { CHECK_AGAIN, MAX_ROWS, RunStopped } from './race.mjs';

export const MOVE_PLAN = Object.freeze({ clients: 8, pauses: 12, controlPauses: 4 });
// The part of the pauses with a write stored before and a write refused after,
// both sent at the time of the pause. With less, the case is not valid.
export const MIN_BOTH = 0.5;
// [the side that the target is, the case of state-move-contract.mjs]
export const LIVE_CASES = Object.freeze([
  ['copy', 'the copy keeps the history, and repeats nothing'],
  ['copy', 'a passkey of the source is refused after the move, until the operator enables it'],
  ['copy', 'after a write of the copy, only a move into a new store goes back'],
  ['source', 'after the move no kind of write from the old writer changes a store'],
]);
const schemaText = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
// The cases use each kind of work. A driver can declare a limit on the work that
// its store may start, so the test lifts it. A host cannot.
const lifted = driver => ({ ...driver, work: WORK.any });
const newStore = async driver => { await emptyStore(driver); await migrateStore(driver, schemaText); return { driver }; };

// Run one case with the target on one side.
async function moveCase(driver, side, name) {
  const databases = [];
  try {
    await moveCases[name](async role => {
      if (role === side) return newStore(driver);
      const db = new DatabaseSync(':memory:');
      databases.push(db);
      return newStore(sqliteDriver(db));
    });
  } finally { for (const db of databases) db.close(); }
}

// Judge the stored audit rows, in their order. Between a pause and the next
// active generation there is no write of a client. stale is the claim IDs of a
// client that kept generation 1. replies are all replies: { claimId, kind }.
export function judgePauses(rows, replies, stale = new Set()) {
  const faults = [], stored = new Set();
  let paused = false, writes = 0;
  for (const { event, claim_id: claim } of rows) {
    if (event.startsWith('writer.')) { paused = event !== 'writer.active'; continue; }
    if (event !== 'grant.add') continue;
    stored.add(claim);
    writes++;
    if (paused) faults.push('a write is stored after the pause');
    if (stale.has(claim)) faults.push('a write of generation 1 is stored');
  }
  for (const { claimId, kind } of replies) {
    if (kind === 'won' && !stored.has(claimId)) faults.push('a client won with no stored write');
    if (kind === 'refused' && stored.has(claimId)) faults.push('a refused write is stored');
  }
  return { writes, faults };
}

export async function runMove(target, { plan = MOVE_PLAN, maxRows = MAX_ROWS, log: show = () => {}, adapt = driver => driver, pause = sleep,
  // The wait between two waves of writes during the whole move. An offline test makes it short.
  waveWait = 1500,
  // Only Bunny Database can lose a write that it confirmed.
  lossWindow = target.kind === 'bunny' && !target.local ? LOSS_WINDOW : 0 } = {}) {
  const started = Date.now(), main = connect(target);
  const log = text => show(clean(text));
  const report = { test: 'move', cases: {}, control: null, stopped: null, cause: null, lossWindow, noReplies: { count: 0, list: [] } };
  const under = failureList(started);
  let phase = 'the start', pool;
  const note = found => {
    const { lost, why, ms, when } = found;
    under.add(found);
    const row = { in: phase, cause: clean(why), requestTime: ms, sinceStart: when - started };
    if (!lost) { log('an error: ' + JSON.stringify(row)); return; }
    report.noReplies.count++;
    if (report.noReplies.list.length < 50) report.noReplies.list.push(row);
    log('no reply: ' + JSON.stringify(row));
  };
  const given = adapt(main.driver), hosted = lifted(watched(given, note));
  // A reader of a result must see that the limit of the provider was not on (#3945).
  report.work = { declared: given.work ?? 'no limit is declared', used: hosted.work, liftedFor: 'each store method that the test process calls' };
  log('work limit: ' + JSON.stringify(report.work));
  const usage = () => {
    const a = main.usage(), b = pool?.usage() ?? { written: 0, requests: 0 };
    return { written: a.written + b.written, requests: a.requests + b.requests };
  };
  const budget = rows => { if (usage().written + rows > maxRows) throw new RunStopped('The run stopped before the limit of written rows'); };
  const finish = (name, valid, result) => {
    report.cases[name] = { verdict: result.faults.length ? 'fail' : valid ? 'pass' : 'not valid', ...result, faults: [...new Set(result.faults)], failures: under.take() };
    log(name + ': ' + JSON.stringify(report.cases[name]));
  };
  const databases = [];
  try {
    // After a lost reply a case runs again from its start. A wrong answer never does.
    const tries = async (rows, run) => {
      for (let count = 0;; count++) {
        budget(rows);
        const one = oneTry(hosted);
        try { return { count, value: await Promise.race([run(one.driver), one.lost]) }; }
        catch (error) {
          // Wait for the open requests, so that their failures are under this case.
          await one.settled();
          if (!lostBy(error)) return { count, error };
          if (count >= CHECK_AGAIN) throw new RunStopped('A case got no reply', { cause: error });
          if (waitBefore(error)) await pause(waitBefore(error));
        }
      }
    };
    for (const [side, name] of LIVE_CASES) {
      phase = name;
      const at = Date.now();
      const { count, error } = await tries(3000, driver => moveCase(driver, side, name));
      finish(name, true, { targetIs: side, triedAgain: count, ms: Date.now() - at, faults: error ? [reason(error)] : [] });
    }

    // Clients write while the operator pauses the store, again and again.
    phase = 'the setup of the pauses';
    budget(3000);
    const f = await usedStore(await newStore(hosted));
    const writersAt = generation => managementStore(hosted, { storeId: 'store-1', generation }).writers;
    const total = (plan.pauses + plan.controlPauses) * 2 * plan.clients + 40 * plan.clients;
    await hosted.atomic([{ sql: `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${total})
      INSERT INTO principals SELECT 't', 'c' || i FROM n`, params: [] }]);
    pool = await openPool(target, plan.clients);
    report.processes = new Set(pool.pids).size;
    let generation = 1, person = 0;
    // One write of each client. Client 0 keeps generation 1.
    const wave = async ({ delay = 0, stale, noWriterRow, lead }) => {
      if (person + plan.clients > total) throw new RunStopped('The test has no more rows for its clients');
      const tasks = Array.from({ length: plan.clients }, (_, client) => ({ client, delay: delay + client * 2, body: { method: 'grants.add', noWriterRow,
        identity: { storeId: 'store-1', generation: client ? generation : 1 },
        input: { claimId: id(), actor: 'race', tenant: 't', site: 's', principal: 'c' + ++person, action: actions.siteRead } } }));
      if (generation > 1) stale.add(tasks[0].body.input.claimId);
      const replies = await pool.run(tasks, lead);
      for (const reply of replies) reply.failures.forEach(note);
      return replies.map(({ client, value }) => ({ client, claimId: tasks[client].body.input.claimId, kind: value.kind }));
    };
    await wave({ stale: new Set(), lead: 200 }); // Open the connections.
    const audit = async after => (await hosted.read({ sql: 'SELECT seq, claim_id, event FROM audit WHERE seq > ? ORDER BY seq', params: [after] })).rows;
    const lastSeq = async () => (await hosted.read({ sql: 'SELECT max(seq) AS n FROM audit', params: [] })).rows[0].n;
    const advance = async to => {
      const claimId = id(), store = writersAt(generation);
      let { kind } = await store.advance({ claimId, actor: 'race', phase: to });
      if (kind === 'unknown') ({ kind } = await managementStore(hosted, { storeId: 'store-1', generation }).resolve(claimId));
      if (kind !== 'won') throw new RunStopped('A change of authority was not stored');
    };
    let offset = 0;
    const pauses = async (rounds, noWriterRow) => {
      const from = await lastSeq(), stale = new Set(), replies = [], lead = 60;
      let both = 0, step = 8, last = null;
      for (let n = 0; n < rounds; n++) {
        budget(400);
        // Move the pause toward the time at which some clients win and some do not.
        const [first] = await Promise.all([wave({ delay: Math.max(0, -offset), stale, noWriterRow, lead }),
          sleep(lead + Math.max(0, offset)).then(() => advance('paused'))]);
        const own = first.filter(reply => reply.client), won = own.filter(reply => reply.kind === 'won').length;
        if (won && own.some(reply => reply.kind === 'refused')) both++;
        const later = won === 0;
        if (last !== null && last !== later) step = Math.max(1, step / 2);
        last = later;
        if (won === 0) offset += step; else if (won === own.length) offset -= step;
        // The pause is stored. No later write of any client may be.
        replies.push(...first, ...await wave({ stale, noWriterRow }));
        generation++;
        await advance('active');
        generation++;
      }
      return { rounds, bothOrders: both, refused: replies.filter(r => r.kind === 'refused').length,
        otherReplies: replies.filter(r => !['won', 'refused'].includes(r.kind)).length, ...judgePauses(await audit(from), replies, stale) };
    };
    phase = 'a pause while clients write';
    under.take(); // noReplies has the lost replies of the setup.
    {
      const result = await pauses(plan.pauses);
      finish(phase, result.bothOrders >= Math.ceil(plan.pauses * MIN_BOTH), result);
    }
    phase = 'the control';
    const broken = await pauses(plan.controlPauses, true), underPauses = under.take();

    // The whole move, with the clients still at work and the wait of the provider.
    phase = 'a whole move while clients write';
    {
      budget(3000);
      const db = new DatabaseSync(':memory:');
      databases.push(db);
      const copy = await newStore(sqliteDriver(db));
      const source = sideOf(f, 'store-1', lossWindow), destination = sideOf(copy, 'store-2');
      const from = await lastSeq(), stale = new Set(), replies = [], faults = [];
      // The operator does a step again if a reply was lost. That is safe with the same input.
      const again = async run => {
        for (let n = 0;; n++) {
          const before = report.noReplies.count;
          try { return await run(); } catch (error) {
            if (report.noReplies.count === before || n >= CHECK_AGAIN) throw error;
          }
        }
      };
      const paused = generation;
      let done = false;
      const writing = (async () => {
        for (let n = 0; !done && n < 36; n++) {
          replies.push(...await wave({ stale }));
          if (n > 3) await sleep(waveWait);
        }
      })();
      writing.catch(() => {});
      let snapshot, opened;
      try {
        await sleep(200);
        const claimId = id(), claimIds = { retire: id(), open: id() };
        await again(() => pauseSource({ source, generation: paused, claimId, actor: 'race' }));
        snapshot = await again(() => readSnapshot(source));
        await stageSnapshot(destination, snapshot, { expectedStoreId: 'store-2' });
        opened = await again(() => activateMove(activation(source, destination, snapshot, claimIds)));
      } finally { done = true; await writing.catch(() => {}); }
      await writing;
      replies.push(...await wave({ stale }));
      const { writes, faults: found } = judgePauses(await audit(from), replies, stale);
      faults.push(...found);
      const store = managementStore(copy.driver, opened);
      const moved = new Set((await copy.driver.read({ sql: 'SELECT claim_id FROM audit', params: [] })).rows.map(row => row.claim_id));
      if (replies.some(reply => reply.kind === 'won' && !moved.has(reply.claimId))) faults.push('a write that won is not in the copy');
      const chain = await store.audit.verify({ count: snapshot.audit.count });
      if (!chain.ok || chain.full !== snapshot.audit.full || !(await store.audit.verify()).ok) faults.push('the audit record of the copy is different');
      if ((await store.tenants.add({ claimId: id(), actor: 'race', tenant: 'new' })).kind !== 'won') faults.push('the copy takes no write');
      const kinds = replies.filter(reply => reply.client).map(reply => reply.kind);
      finish(phase, writes > 0 && kinds.includes('refused'), { writes, refused: kinds.filter(kind => kind === 'refused').length, auditRows: snapshot.audit.count, faults });
    }

    // The control: a store that does not look at the writer row must be red here,
    // for each kind of write.
    phase = 'the control';
    {
      const at = Date.now();
      const { count, value, error } = await tries(1000, async driver => oldWriterWins(await freshNames({ ...f, driver }), 'store-1', 1,
        (inner, identity) => managementStore(withoutWriterRow(inner), identity)));
      if (error) throw error;
      const after = broken.faults.filter(text => text === 'a write is stored after the pause').length;
      report.control = { verdict: after && value.red.length === WRITE_KINDS ? 'red, as expected' : 'NOT RED',
        writesAfterThePause: after, redKinds: value.red.length, notRed: value.notRed, triedAgain: count, ms: Date.now() - at,
        failures: { pauses: underPauses, kinds: under.take() } };
      log('control: ' + JSON.stringify(report.control));
    }
  } catch (error) {
    report.stopped = error instanceof RunStopped ? error.message : 'The run failed';
    report.cause = { in: phase, what: reason(error instanceof RunStopped ? error.cause ?? error : error), sinceStart: Date.now() - started, failures: under.take() };
    log(report.stopped + ': ' + JSON.stringify(report.cause));
  } finally {
    await pool?.close();
    for (const db of databases) db.close();
    main.close();
  }
  report.usage = usage();
  report.seconds = Math.round((Date.now() - started) / 1000);
  const verdicts = Object.values(report.cases).map(c => c.verdict);
  report.verdict = verdicts.includes('fail') ? 'fail' : report.stopped ? 'stopped' : report.control?.verdict !== 'red, as expected' ? 'fail'
    : verdicts.includes('not valid') ? 'not valid' : 'pass';
  return report;
}

// Offline only: each case, with the target on each side in turn.
export async function runMoveContract({ target, close }, log) {
  const { driver: declared, close: disconnect } = connect(target), driver = lifted(declared);
  let passed = 0, failed = 0;
  try {
    for (const side of ['source', 'copy', 'third']) for (const name of Object.keys(moveCases)) {
      try { await moveCase(driver, side, name); passed++; }
      catch (error) { failed++; log('move FAIL: the target is ' + side + ': ' + name + ': ' + error.message); }
    }
  } finally { disconnect(); await close(); }
  log(`move contract: ${passed} cases passed, ${failed} failed`);
  return { passed, failed };
}
