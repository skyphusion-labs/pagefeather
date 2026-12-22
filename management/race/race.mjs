// The race test (N8). The same cases and the same judging code run on local
// SQLite, on the offline copies and on a live provider. A verdict comes from
// the stored rows. A reply can only make a verdict worse.
import { readFileSync } from 'node:fs';
import { actions } from '../actions.mjs';
import { issueToken } from '../auth.mjs';
import { migrateStore } from '../schema.mjs';
import { contractCases } from '../store-contract.mjs';
import { NOW } from '../store-driver.mjs';
import { managementStore, newClaimId as id } from '../store.mjs';
import { assumptions, emptyStore } from './assumptions.mjs';
import { connect } from './connect.mjs';
import { openPool } from './pool.mjs';

// With no fault in n rounds, a fault that shows in more than 1 - 0.05^(1/n) of
// the rounds is excluded with 95 percent confidence: 5 percent for 60 rounds,
// 7 percent for 40. More rounds cost time and find only rarer faults.
export const PLAN = Object.freeze({
  clients: 8, claimRounds: 60, challengeRounds: 40, revokeRounds: 40, staleRounds: 20,
  firstRounds: 5, controlRounds: 10,
});
// The least part of the rounds in which the requests of at least two clients were
// open at the same time as the request that won. With less, the case is not valid.
export const MIN_OVERLAP = 0.75;
export const MAX_ROWS = 20000;
// More than one round can write if every client writes or fails.
export const ROUND_RESERVE = 400;
// The wait of the broken store between its read and its write, in milliseconds.
export const CONTROL_PAUSE = 25;

// A slow provider ends a case early. A case with too few rounds is not valid.
export const CASE_TIME = 45000;
export const LEAST_ROUNDS = 0.5;

// Text for the terminal, with no host name.
const clean = text => String(text).replace(/[\w.-]+\.(workers\.dev|bunnydb\.net)/g, '<host>');

export class RunStopped extends Error {}
const schemaText = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
const N2 = 'N2: if the second statement fails, the first is not visible';
const identity = { storeId: 'race', generation: 1 };
const DIGEST = 'd'.repeat(64);
const HOUR = NOW.sql + ' + 3600000';
const scope = site => ({ tenant: 't', site });
const count = (list, test) => list.filter(test).length;

// Two requests overlap if each one starts before the other one ends.
const overlap = (a, b) => a.start < b.end && b.start < a.end;

// Judge the rounds of one case. rows are the claim rows of all rounds. Each
// round: { operationId, replies, expected: 1 | 0 | 'before', revoked }.
export function judge(rounds, { claims, operations, revocations = [] }) {
  const faults = [];
  let winners = 0, contested = 0, unavailable = 0, claimFirst = 0, revokeFirst = 0;
  const perClient = {};
  rounds.forEach((round, n) => {
    const fault = text => faults.push('round ' + (n + 1) + ': ' + text);
    const stored = claims.filter(row => row.subject === round.operationId);
    const operation = operations.find(row => row.id === round.operationId);
    const won = round.replies.filter(reply => reply.value.kind === 'won');
    winners += stored.length;
    unavailable += count(round.replies, reply => !['won', 'refused'].includes(reply.value.kind));
    if (stored.length > 1) fault(stored.length + ' claims are stored');
    if (round.expected === 1 && !stored.length) fault('no claim is stored');
    if (round.expected === 0 && stored.length) fault('a claim is stored after the change that must stop it');
    if (!operation) fault('the operation is missing');
    else if (stored.length === 1 ? operation.state !== 'running' || operation.run_claim !== stored[0].claim_id || operation.used_claim !== stored[0].claim_id
      : !stored.length && (operation.state !== 'queued' || operation.run_claim !== null || operation.used_claim !== null)) {
      fault('the operation does not agree with the claim');
    }
    for (const reply of won) if (!stored.some(row => row.claim_id === reply.value.claimId)) fault('a client won with no stored claim');
    if (won.length > 1) fault(won.length + ' clients were told that they won');
    if (round.expected === 'before') {
      const revoked = revocations.find(row => row.subject === round.revoked);
      if (!revoked) fault('the revocation is not stored');
      else if (stored.some(row => row.seq > revoked.seq)) fault('a claim is stored after the revocation');
      if (stored.length) claimFirst++; else revokeFirst++;
    }
    const lead = won[0] ?? round.revoker ?? round.replies[0];
    if (won[0]) perClient[won[0].client] = (perClient[won[0].client] ?? 0) + 1;
    if (count(round.replies, reply => reply !== lead && overlap(reply, lead)) >= 2) contested++;
  });
  return { rounds: rounds.length, winners, contested, otherReplies: unavailable, clientsThatWon: Object.keys(perClient).length,
    ...(rounds[0]?.expected === 'before' ? { claimFirst, revokeFirst } : {}), faults };
}

export async function runRace(target, { plan = PLAN, maxRows = MAX_ROWS, log: show = () => {}, plainRead = target.kind === 'bunny', adapt = driver => driver } = {}) {
  const main = connect(target);
  // Only a test of this file passes adapt, to put a fault in the driver.
  main.driver = adapt(main.driver);
  const log = text => show(clean(text));
  const report = { assumptions: [], cases: {}, stopped: null };
  let pool;
  const usage = () => {
    const a = main.usage(), b = pool?.usage() ?? { written: 0, requests: 0 };
    return { written: a.written + b.written, requests: a.requests + b.requests };
  };
  const budget = (rows = ROUND_RESERVE) => {
    if (usage().written + rows > maxRows) throw new RunStopped('The run stopped before the limit of written rows');
  };
  const read = async sql => (await main.driver.read({ sql, params: [] })).rows;
  const direct = list => main.driver.atomic(list.map(sql => ({ sql, params: [] })));
  const finish = (name, valid, result) => {
    report.cases[name] = { verdict: result.faults.length ? 'fail' : valid ? 'pass' : 'not valid', ...result };
    log(name + ': ' + report.cases[name].verdict + ' ' + JSON.stringify({ ...result, faults: result.faults.slice(0, 3) }));
  };
  const quote = value => value === null ? 'NULL' : typeof value === 'number' ? String(value) : "'" + value + "'";
  const values = list => list.map(row => '(' + row.map(v => v?.sql ?? quote(v)).join(', ') + ')').join(', ');
  const hour = { sql: HOUR };

  // Rows for n rounds. Each round has its own site, operation and requester token.
  let sites = 0;
  async function seed(n, purpose) {
    budget(n * 60);
    const list = Array.from({ length: n }, () => ({ site: 'site-' + ++sites, operationId: id(), approvalId: id(), token: issueToken(), challenge: issueToken().digest }));
    const packaged = purpose === 'challenge';
    const action = packaged ? actions.testChange : actions.write;
    const statements = [
      'INSERT INTO sites VALUES ' + values(list.map(r => ['t', r.site])),
      'INSERT INTO tokens VALUES ' + values(list.map(r => [r.token.digest, 't', 'dev', hour, null])),
      'INSERT INTO grants VALUES ' + values(list.flatMap(r => [['t', 'dev', r.site, action], ['t', 'lead', r.site, actions.approve]])),
    ];
    if (purpose !== 'token') {
      statements.push(`INSERT INTO operations (id, tenant, principal, site, key, digest, state, created, updated, request, required_action,
        requester_token, expires_at, change_id, enrollment_revision, policy_revision) VALUES ` +
        values(list.map(r => [r.operationId, 't', 'dev', r.site, r.site, DIGEST, 'queued', 1, 1, '{}', action, r.token.digest, hour,
          packaged ? 'change' : null, packaged ? 1 : null, packaged ? 1 : null])));
    }
    if (purpose === 'claim') {
      statements.push(`INSERT INTO approvals (id, approver, requester, tenant, site, operation_id, expires_at, digest, config_revision,
        action, requester_token, approver_token) VALUES ` + values(list.map(r => [r.approvalId, 'lead', 'dev', 't', r.site, r.operationId,
        hour, DIGEST, 'c1', action, r.token.digest, lead.digest])));
    }
    if (packaged) {
      statements.push("INSERT INTO enrollments VALUES " + values(list.map(r => ['t', r.site, 'https://wp.example', 1, 'active'])),
        'INSERT INTO policies VALUES ' + values(list.map(r => ['t', r.site, 1, 1])),
        'INSERT INTO passkeys VALUES ' + values(list.map(r => ['t', r.site, 'cred', 'dev', 'key', 0, 1, 0, 1, 1])),
        `INSERT INTO challenges (digest, tenant, site, purpose, operation_id, change_digest, enrollment_revision, policy_revision, expires_at) VALUES ` +
        values(list.map(r => [r.challenge, 't', r.site, 'confirm', r.operationId, DIGEST, 1, 1, hour])));
    }
    await direct(statements);
    return list;
  }
  const claimBody = (r, extra) => ({ method: 'operations.claim', identity, ...extra,
    input: { claimId: id(), ...scope(r.site), operationId: r.operationId, approvalId: r.approvalId, configRevision: 'c1' } });
  const confirmBody = (r, extra) => ({ method: 'challenges.confirm', identity, ...extra,
    input: { claimId: id(), ...scope(r.site), operationId: r.operationId, challengeDigest: r.challenge, credentialId: 'cred', signCount: 1, backupState: true } });
  const revokeBody = r => ({ method: 'tokens.revoke', identity, input: { claimId: id(), actor: 'race', tenant: 't', digest: r.token.digest } });
  const everyClient = body => Array.from({ length: plan.clients }, (_, client) => ({ client, body: body() }));
  async function verdict(rounds) {
    const own = new Set(rounds.map(r => r.operationId)), revoked = new Set(rounds.map(r => r.revoked));
    const claims = await read("SELECT seq, claim_id, subject FROM audit WHERE event IN ('operation.claim', 'operation.confirm')");
    const revocations = await read("SELECT seq, subject FROM audit WHERE event = 'token.revoke'");
    const operations = await read(`SELECT o.id, o.state, o.run_claim, COALESCE((SELECT consumed_claim FROM approvals WHERE operation_id = o.id),
      (SELECT used_claim FROM challenges WHERE operation_id = o.id)) AS used_claim FROM operations o`);
    return judge(rounds, { claims: claims.filter(r => own.has(r.subject)), operations, revocations: revocations.filter(r => revoked.has(r.subject)) });
  }
  const overlapped = (result, planned) => result.rounds >= planned * LEAST_ROUNDS && result.contested >= Math.ceil(result.rounds * MIN_OVERLAP);
  // Run one round for each seeded row, inside the limits of rows and time.
  async function each(list, round) {
    const end = Date.now() + CASE_TIME, done = [];
    for (const r of list) {
      if (Date.now() > end) break;
      budget();
      const result = await round(r);
      const odd = result.replies.find(reply => !['won', 'refused'].includes(reply.value.kind));
      if (odd && !done.some(d => d.odd)) log('a reply was ' + odd.value.kind + ': ' + (odd.value.message ?? 'no text'));
      done.push({ ...r, ...result, odd: !!odd });
    }
    return done;
  }

  async function sameTime(name, n, purpose, body) {
    const result = await verdict(await each(await seed(n, purpose),
      async r => ({ expected: 1, replies: await pool.run(everyClient(() => body(r))) })));
    finish(name, overlapped(result, n), result);
  }
  // Move the start of the revocation toward the point where both orders occur.
  async function revokeRace(n, extra) {
    let offset = 0, step = 8, last = null;
    return verdict(await each(await seed(n, 'claim'), async r => {
      const claims = Array.from({ length: plan.clients - 1 }, (_, client) => ({ client, delay: Math.max(0, -offset), body: claimBody(r, extra) }));
      const replies = await pool.run([...claims, { client: plan.clients - 1, delay: Math.max(0, offset), body: revokeBody(r) }]);
      const revoker = replies.pop();
      const claimWon = replies.some(reply => reply.value.kind === 'won');
      if (last !== null && last !== claimWon) step = Math.max(0.25, step / 2);
      last = claimWon;
      offset += claimWon ? -step : step;
      return { expected: 'before', revoked: r.token.digest, revoker, replies };
    }));
  }

  const lead = issueToken();
  try {
    for (const [name, run] of assumptions(schemaText, target.kind !== 'sqlite')) {
      budget(3000);
      try {
        const note = await run(main.driver);
        report.assumptions.push({ name, verdict: 'pass', ...(note ? { note } : {}) });
        log('assumption ' + report.assumptions.length + ' pass: ' + name + (note ? ' (' + note + ')' : ''));
      } catch (error) {
        report.assumptions.push({ name, verdict: 'fail' });
        log('assumption ' + report.assumptions.length + ' FAIL: ' + name + ': ' + error.message);
        throw new RunStopped('An assumption failed');
      }
    }
    const newStore = async () => { await emptyStore(main.driver); await migrateStore(main.driver, schemaText); };
    // The case of the contract suite, unchanged, before any race.
    {
      budget(3000);
      await newStore();
      const faults = [];
      try { await contractCases[N2]({ driver: main.driver, reopen: async () => main.driver, close() {} }, managementStore); }
      catch (error) { faults.push(String(error.message).slice(0, 200)); }
      finish('a later statement that fails leaves nothing behind', true, { faults });
      if (faults.length) throw new RunStopped('A transaction is not whole');
    }
    await newStore();
    const store = managementStore(main.driver, identity);
    await direct(["INSERT INTO tenants VALUES ('t')", "INSERT INTO principals VALUES ('t', 'dev'), ('t', 'lead')",
      `INSERT INTO tokens VALUES ('${lead.digest}', 't', 'lead', ${HOUR}, NULL)`,
      `INSERT INTO writer_authority VALUES (1, '${identity.storeId}', 1, 'active')`]);
    pool = await openPool(target, plan.clients);
    report.processes = new Set(pool.pids).size;
    // Open the connections before the first round.
    const [warm] = await seed(1, 'token');
    const check = r => ({ method: 'auth.check', identity, input: { token: r.token.token, scope: { ...scope(r.site), action: actions.write } } });
    await pool.run(everyClient(() => check(warm)), 200);

    await sameTime('many claimers of one operation', plan.claimRounds, 'claim', claimBody);
    await sameTime('many users of one challenge', plan.challengeRounds, 'challenge', confirmBody);
    {
      const result = await revokeRace(plan.revokeRounds);
      finish('a revocation races a claim', overlapped(result, plan.revokeRounds) && result.claimFirst > 0 && result.revokeFirst > 0, result);
    }

    // A change that commits first. The clients start when its reply arrives.
    const first = [
      ['a revocation commits first', 'claim', claimBody, r => store.tokens.revoke(revokeBody(r).input)],
      ['a suspension commits first', 'challenge', confirmBody, r => store.enrollments.set({ claimId: id(), actor: 'race', ...scope(r.site),
        adminOrigin: 'https://wp.example', state: 'suspended', expectedRevision: 1 })],
      ['a policy change commits first', 'challenge', confirmBody, r => store.policies.set({ claimId: id(), actor: 'race', ...scope(r.site),
        selfConfirm: true, expectedRevision: 1 })],
    ];
    for (const [name, purpose, body, change] of first) {
      const result = await verdict(await each(await seed(plan.firstRounds, purpose), async r => {
        if ((await change(r)).kind !== 'won') throw new RunStopped('A change of authority was not stored');
        return { expected: 0, replies: await pool.run(everyClient(() => body(r))) };
      }));
      finish(name, result.rounds >= plan.firstRounds * LEAST_ROUNDS, result);
    }

    // Revoke on this connection, then authorize at once on the others (N5).
    {
      const faults = [];
      let accepted = 0, stale = 0, checks = 0, rounds = 0;
      const end = Date.now() + CASE_TIME;
      for (const [n, r] of (await seed(plan.staleRounds, 'token')).entries()) {
        if (Date.now() > end) break;
        rounds++;
        budget();
        const before = await pool.run(everyClient(() => check(r)));
        if (!before.every(reply => reply.value.allowed === true)) faults.push('round ' + (n + 1) + ': a live token was refused');
        if ((await store.tokens.revoke(revokeBody(r).input)).kind !== 'won') throw new RunStopped('A change of authority was not stored');
        const plain = ['SELECT 1 FROM tokens WHERE digest = ? AND revoked_at IS NULL', r.token.digest];
        const after = await pool.run(everyClient(() => check(r)).map((task, client) =>
          plainRead && client % 2 ? { client, plain } : task), 0);
        for (const { client, value } of after) {
          if (plainRead && client % 2) { if (value > 0) stale++; continue; }
          checks++;
          if (value.allowed !== false || value.kind !== 'unauthenticated') { accepted++; faults.push('round ' + (n + 1) + ': a revoked token got ' + (value.kind ?? 'accepted')); }
        }
      }
      finish('no stale read of a revoked token', rounds >= plan.staleRounds * LEAST_ROUNDS, { rounds, checks, accepted,
        // A plain read that sees the old row shows that the test can see a stale replica.
        plainReadsThatWereStale: plainRead ? stale : 'not measured', faults });
    }

    // The reply of a claim is lost after the database stored it (N3).
    {
      const faults = [];
      const [r] = await seed(1, 'claim');
      const lost = { ...claimBody(r), lose: true };
      const reply = await main.call(lost);
      if (reply.kind !== 'unknown') faults.push('a lost reply gave ' + reply.kind);
      if ((await store.resolve(lost.input.claimId)).kind !== 'won') faults.push('the stored claim was not found');
      if ((await main.call(claimBody(r))).kind !== 'refused') faults.push('a second claim was not refused');
      if ((await store.resolve(id())).kind !== 'unknown') faults.push('a missing claim was not unknown');
      const result = await verdict([{ ...r, expected: 1, replies: [] }]);
      finish('a lost reply is found by its claim ID', true, { winners: result.winners, faults: [...faults, ...result.faults] });
    }

    // The control: the broken store must be red in the same run and by the same judge.
    {
      const extra = { racy: CONTROL_PAUSE };
      const claims = await verdict(await each(await seed(plan.controlRounds, 'claim'),
        async r => ({ expected: 1, replies: await pool.run(everyClient(() => claimBody(r, extra))) })));
      const revoked = await revokeRace(plan.controlRounds, extra);
      report.control = {
        verdict: claims.faults.length && revoked.faults.some(f => f.includes('after the revocation')) ? 'red, as expected' : 'NOT RED',
        claims: { rounds: claims.rounds, storedClaims: claims.winners, faults: claims.faults.length },
        revocation: { rounds: revoked.rounds, claimsAfterRevocation: count(revoked.faults, f => f.includes('after the revocation')) },
        examples: [...claims.faults.slice(0, 2), ...revoked.faults.filter(f => f.includes('after the revocation')).slice(0, 1)],
      };
      log('control: ' + JSON.stringify(report.control));
    }

    // Last, because it ends the authority of generation 1.
    {
      const list = await seed(plan.firstRounds, 'claim');
      if ((await store.writers.advance({ claimId: id(), actor: 'race', phase: 'active' })).kind !== 'won') throw new RunStopped('A change of authority was not stored');
      const claimAs = (expected, generation) => each(list, async r =>
        ({ expected, replies: await pool.run(everyClient(() => claimBody(r, { identity: { ...identity, generation } }))) }));
      const old = await verdict(await claimAs(0, 1)), current = await verdict(await claimAs(1, 2));
      finish('a new generation commits first', old.rounds >= plan.firstRounds * LEAST_ROUNDS && current.rounds > 0, { rounds: old.rounds, winners: old.winners,
        winnersOfTheNewGeneration: current.winners, faults: [...old.faults, ...current.faults] });
    }
  } catch (error) {
    report.stopped = error instanceof RunStopped ? error.message : 'The run failed';
    log(report.stopped + (error instanceof RunStopped ? '' : ': ' + error.message + ' ' + (error.cause?.message ?? '')));
  } finally {
    await pool?.close();
    main.close();
  }
  report.usage = usage();
  const verdicts = Object.values(report.cases).map(c => c.verdict);
  report.verdict = report.stopped ? 'stopped' : report.control?.verdict !== 'red, as expected' || verdicts.includes('fail') ? 'fail'
    : verdicts.includes('not valid') ? 'not valid' : 'pass';
  return report;
}
