// The race test of the management store. See docs/engineering/management-race.md.
//   check                                    the local proof that a broken store is red
//   rehearse d1 --wrangler <package.json>    offline, with the D1 of Miniflare: the race and the contract suite
//   rehearse bunny --sqld <file>             the same, with a local libSQL server
//   run d1|bunny --record <file> --result <file> [--expect-d1 n] [--expect-workers n]
// Add --test move to check, rehearse or run for the test of a state move, or
// --test passkeys for the test of the passkey flow. --test operator runs the operator command suite
// (check, run and down): see operator.mjs.
//   down --record <file>
// Keys come from the environment and are never printed.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import process from 'node:process';
import { MAX_ROWS, PLAN, runRace } from './race.mjs';
import { FLOW_PLAN, runFlow } from './flow.mjs';
import { MOVE_PLAN, runMove, runMoveContract } from './move.mjs';
import { bunny, cloudflare } from './providers.mjs';
import { operatorTest } from './operator.mjs';
import { clean, errorType, reason } from './noreply.mjs';
import { loadRecord, newRecord, NotRun, outside, Stop, teardown } from './record.mjs';
import { localBunny, localD1, localSqlite, runContract } from './rehearse.mjs';

const print = line => process.stdout.write(line + '\n');

async function local(target, options, race = runRace) {
  try { return await race(target.target, options); } finally { await target.close(); }
}
// The gate of each live run: the same harness and judge must be red for the
// broken store, and green for the real one, on local SQLite.
const SMALL = Object.freeze({ clients: 8, claimRounds: 10, challengeRounds: 10, revokeRounds: 20, staleRounds: 5, firstRounds: 2, copyRounds: 2, controlRounds: 10 });
export const localCheck = (log = () => {}) => local(localSqlite(), { plan: SMALL, log });
export const localMoveCheck = (log = () => {}) => local(localSqlite(), { log }, runMove);
// Local rows cost nothing, and their count is an estimate that is too high.
export const localFlowCheck = (log = () => {}) => local(localSqlite(), { log, maxRows: Infinity }, runFlow);
const tests = {
  race: { race: runRace, check: localCheck, contract: runContract, plan: PLAN },
  move: { race: runMove, check: localMoveCheck, contract: runMoveContract, plan: MOVE_PLAN },
  // The run has every case, so an offline run needs no second part.
  passkeys: { race: runFlow, check: localFlowCheck, contract: null, plan: FLOW_PLAN },
};

export function providerFor(name, env, options = {}) {
  if (name === 'd1') return cloudflare({ account: env.RACE_CF_ACCOUNT_ID, token: env.RACE_CF_API_TOKEN, ...options });
  if (name === 'bunny') return bunny({ key: env.RACE_BUNNY_API_KEY, ...options });
  throw new Stop('Use d1 or bunny');
}

const shown = ({ type, state, proof, list }) => ({ type, state, readings: { before: proof.before ?? null, after: proof.after ?? null, keyAfterThat: proof.control ?? null }, list });
export function printTeardown(down, log) {
  for (const { type, name, state, proof, list } of down.result) {
    log(`${type} ${name}: ${state}. Read by id: ${proof.before ?? '-'} before, ${proof.after ?? '-'} after, ${proof.control ?? '-'} with the same key. List: ${list}`);
    if (state === 'unknown') log('Possible leftover, not confirmed. A person must look for this name in the dashboard: ' + name);
  }
  log('The test secret after the teardown: ' + down.witness.outcome + (down.witness.status === undefined ? '' : ', status ' + down.witness.status));
  log(down.gone ? 'Everything in the record is gone. Resources outside the record are not visible to this command.'
    : down.unknown.length ? 'NOT everything in the record is confirmed as gone. Read the dashboard for each possible leftover.'
      : 'NOT everything in the record is gone. Run down again.');
}

export async function live(name, provider, { recordPath, revision, date, wait, race = runRace, check = localCheck, plan = PLAN, maxRows = MAX_ROWS, log = print }) {
  const started = Date.now();
  const gate = await check();
  log('local check: ' + gate.verdict + ', control ' + (gate.control?.verdict ?? 'not run'));
  // A loaded computer can make a local case 'not valid', because SQLite is so
  // fast that requests may not overlap. The two checks that matter are these.
  if (!['pass', 'not valid'].includes(gate.verdict) || gate.control?.verdict !== 'red, as expected') throw new Stop('The local check did not pass. Nothing was created');
  // The teardown proves each delete with this same call. If it does not work now,
  // no delete could be proven, so nothing may be created.
  const control = await provider.control();
  if (control !== 200) throw new Stop('The control call of the teardown does not work with this key, status ' + control + '. Nothing was created');
  let checked;
  try { checked = await provider.preflight?.({ rows: maxRows }); }
  catch (error) {
    if (!(error instanceof NotRun)) throw error;
    log('not run: ' + error.message);
    return { provider: provider.name, live: true, date, revision, limitOfWrittenRows: maxRows, verdict: 'not run', cause: error.message };
  }
  const record = newRecord(recordPath, { provider: name, resources: provider.plan().map(r => ({ id: null, ...r, state: 'planned' })) });
  provider.use(record);
  const result = { provider: provider.name, live: true, date, revision, limitOfWrittenRows: maxRows, ...checked, plan, regions: null, race: null, cause: null };
  let failure = null;
  try {
    const { target, regions, tokenEndShown } = await provider.up();
    Object.assign(result, { regions, tokenEndShown });
    result.race = await race(target, { log });
    result.cause = result.race.cause ?? null;
  } catch (error) {
    failure = error instanceof Stop ? error.message : 'The run failed';
    log(failure);
    result.cause = { in: 'the setup or the race', what: error instanceof Stop ? clean(failure) : errorType(error), sinceStart: Date.now() - started };
    result.stopped = record.data.resources.some(r => r.state === 'unknown') ? 'possible leftover, not confirmed' : 'the setup or the race stopped';
  }
  const down = await teardown(record, provider, wait);
  printTeardown(down, log);
  result.teardown = { method: 'Each resource was read by its recorded id before and after its delete, and then the same key was used again. No unproven list was used.',
    resources: down.result.map(shown), testSecret: down.witness.outcome, testSecretStatus: down.witness.status ?? null, everythingInTheRecordIsGone: down.gone, notConfirmed: down.unknown.length };
  // The lost replies of the provider calls. result.race has those of the database calls.
  result.providerNoReplies = { count: provider.lost.length, list: provider.lost.slice(0, 50).map(({ cause, when }) => ({ cause, sinceStart: when - started })) };
  for (const row of result.providerNoReplies.list) log('no reply of a provider call: ' + JSON.stringify(row));
  result.verdict = !failure && result.race?.verdict === 'pass' && down.gone ? 'pass' : 'fail';
  return result;
}

export async function main(args = process.argv.slice(2)) {
  const { positionals: [command, name], values } = parseArgs({ args, allowPositionals: true, options: Object.fromEntries(
    ['record', 'result', 'wrangler', 'sqld', 'expect-d1', 'expect-workers', 'test'].map(key => [key, { type: 'string' }])) });
  const all = { ...tests, operator: operatorTest(process.env) };
  const test = Object.hasOwn(all, values.test ?? 'race') ? all[values.test ?? 'race'] : null;
  if (!test) throw new Stop('Use --test race, --test move, --test passkeys or --test operator');
  if (command === 'check') { const { verdict } = await test.check(print); print('local ' + verdict); return verdict === 'pass'; }
  if (command === 'rehearse') {
    if (values.test === 'operator') throw new Stop('The operator suite has no rehearsal. Use check');
    if (name === 'd1' ? !values.wrangler : name !== 'bunny' || !values.sqld) throw new Stop('Give rehearse d1 --wrangler or rehearse bunny --sqld');
    const target = () => name === 'd1' ? localD1(values.wrangler) : localBunny(values.sqld);
    // The server log helps only if the run did not pass.
    const showLog = ({ logEnd }) => { if (logEnd) print('the end of the server log:\n' + logEnd()); };
    const first = await target();
    const report = await local(first, { log: print }, test.race);
    if (report.verdict !== 'pass') showLog(first);
    // The contract closes the second server. Without a contract nothing would, so do not start one.
    if (test.contract) {
      const second = await target();
      // A server that fails between two cases must not hide the result and the log.
      const contract = await test.contract(second, print).catch(error => { print('the contract stopped: ' + reason(error)); return { failed: 1 }; });
      if (contract.failed) { report.verdict = 'fail'; showLog(second); }
    }
    print('offline ' + report.verdict + ' ' + JSON.stringify(report.usage) + '. This is not a live result.' + (first.setting ? ' ' + first.setting : ''));
    return report.verdict === 'pass';
  }
  if (command === 'down') {
    const record = loadRecord(values.record ?? '');
    const provider = providerFor(record.data.provider, process.env, test.options);
    provider.use(record);
    const down = await teardown(record, provider);
    printTeardown(down, print);
    return down.gone;
  }
  if (command !== 'run' || !values.record || !values.result) throw new Stop('Use check, rehearse, run or down');
  const resultPath = outside(values.result);
  const git = (...args) => execFileSync('git', args, { cwd: new URL('.', import.meta.url), encoding: 'utf8' }).trim();
  if (git('status', '--porcelain', '--', '..')) throw new Stop('The management directory has changes that are not committed');
  const provider = providerFor(name, process.env, { ...test.options, ...(name === 'd1'
    ? { expected: { d1: Number(values['expect-d1'] ?? 0), worker: Number(values['expect-workers'] ?? 0) } } : {}) });
  const result = await live(name, provider, { recordPath: values.record, revision: git('rev-parse', 'HEAD'), date: new Date().toISOString(),
    race: test.race, check: test.check, plan: test.plan, maxRows: test.maxRows });
  writeFileSync(resultPath, JSON.stringify(result, null, 2) + '\n');
  print('verdict: ' + result.verdict);
  return result.verdict === 'pass';
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try { process.exitCode = await main() ? 0 : 1; }
  catch (error) {
    // An unexpected error can hold an address, so only its type is printed.
    process.stderr.write((error instanceof Stop ? error.message : 'Failed: ' + error.name) + '\n');
    process.exitCode = 1;
  }
}
