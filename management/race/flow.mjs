// The test of the passkey flow (#3865). Each case of
// fixtures/passkeys-contract.mjs runs with the store in the target. The flow and
// the software authenticator run in this process. See
// docs/engineering/management-race.md.
import { passkeyCases, liftedCases, limitCases } from '../fixtures/passkeys-contract.mjs';
import { migrateStore } from '../schema.mjs';
import { schemaText } from '../store-contract.mjs';
import { WORK } from '../store-driver.mjs';
import { emptyStore } from './assumptions.mjs';
import { connect } from './connect.mjs';
import { clean, failureList, lostBy, oneTry, reason, sleep, waitBefore, watched } from './noreply.mjs';
import { CHECK_AGAIN, MAX_ROWS, RunStopped } from './race.mjs';

// The control: a store with one rule less must make its case red, at the check of
// that rule. [rule, case, SQL of the rule, SQL without it, start of the failure]
export const DEFECTS = Object.freeze([
  ['a used challenge is refused', 'a challenge works once and only for its lifetime',
    ' AND c.used_claim IS NULL', '', 'replay with no counter: '],
  ['an expired challenge is refused', 'a challenge works once and only for its lifetime',
    ' AND c.expires_at > ', ' AND c.expires_at <> ', 'expired: '],
  ['a disabled passkey is refused', 'a passkey, grant or policy that ends before the last write stops the work',
    ' AND k.enabled = 1', '', 'passkey disabled: '],
  ['the person needs the grant', 'a passkey confirms only for a person with the grant on this site',
    ' AND g.site = k.site', '', 'away: '],
  ['the policy decides if one person confirms', 'a policy for two people refuses a confirmation and permits a refusal',
    ' AND p.self_confirm = 1)', ')', 'store: '],
]);
export const FLOW_PLAN = Object.freeze({ cases: Object.keys(passkeyCases).length, limitCases: Object.keys(limitCases).length,
  casesWithTheLimitLifted: liftedCases, controlRules: DEFECTS.length });
const CASE_ROWS = 1500;

const without = (driver, from, to) => ({ ...driver, atomic: list =>
  driver.atomic(list.map(({ sql, params }) => ({ sql: sql.replaceAll(from, to), params }))) });

export async function runFlow(target, { maxRows = MAX_ROWS, log: show = () => {}, adapt = driver => driver, pause = sleep } = {}) {
  const started = Date.now(), main = connect(target);
  const log = text => show(clean(text));
  const report = { test: 'passkeys', cases: {}, control: null, stopped: null, cause: null, tablesNotRead: null, noReplies: { count: 0, list: [] } };
  const under = failureList(started);
  let phase = 'the start';
  const hosted = watched(adapt(main.driver), found => {
    const { lost, why, ms, when } = found;
    under.add(found);
    const row = { in: phase, cause: clean(why), requestTime: ms, sinceStart: when - started };
    if (!lost) { log('an error: ' + JSON.stringify(row)); return; }
    report.noReplies.count++;
    if (report.noReplies.list.length < 50) report.noReplies.list.push(row);
    log('no reply: ' + JSON.stringify(row));
  });
  const limited = hosted.work !== WORK.any;
  // A reader of a result must see which cases did not have the limit of the provider.
  report.work = { declared: hosted.work ?? 'no limit is declared', liftedFor: limited ? liftedCases : [] };
  log('work limit: ' + JSON.stringify(report.work));
  const leftOut = names => {
    report.tablesNotRead = names;
    show('tables of the provider that the dump does not read: ' + (names.join(', ') || 'none'));
  };
  // Run one case on an empty store. After a lost reply it runs again from its
  // start. A wrong answer never does.
  async function once(name, run, change = driver => driver) {
    phase = name;
    const before = main.usage(), at = Date.now();
    let error = null, count = 0;
    for (;; count++) {
      if (main.usage().written + CASE_ROWS > maxRows) throw new RunStopped('The run stopped before the limit of written rows');
      const one = oneTry(hosted);
      const work = async () => {
        await emptyStore(one.driver);
        await migrateStore(one.driver, schemaText);
        const driver = change(liftedCases.includes(name) ? { ...one.driver, work: WORK.any } : one.driver);
        await run({ driver, reopen: async () => driver, close() {}, leftOut });
      };
      try { await Promise.race([work(), one.lost]); break; }
      catch (caught) {
        // Wait for the open requests, so that their failures are under this case.
        await one.settled();
        if (!lostBy(caught)) { error = caught; break; }
        if (count >= CHECK_AGAIN) throw new RunStopped('A case got no reply', { cause: caught });
        if (waitBefore(caught)) await pause(waitBefore(caught));
      }
    }
    const after = main.usage();
    return { error, count: { triedAgain: count, requests: after.requests - before.requests, written: after.written - before.written, ms: Date.now() - at }, failures: under.take() };
  }
  try {
    for (const [name, run] of [...Object.entries(passkeyCases), ...(limited ? Object.entries(limitCases) : [])]) {
      const { error, count, failures } = await once(name, run);
      report.cases[name] = { verdict: error ? 'fail' : 'pass', ...count, limitLifted: limited && liftedCases.includes(name), faults: error ? [reason(error)] : [], failures };
      log(name + ': ' + JSON.stringify(report.cases[name]));
    }
    const red = [], notRed = [], failures = {};
    for (const [rule, name, from, to, failure] of DEFECTS) {
      const { error, failures: found } = await once(name, passkeyCases[name], driver => without(driver, from, to));
      if (found.count) failures[rule] = found;
      (String(error?.message).startsWith(failure) ? red : notRed).push(rule);
    }
    report.control = { verdict: notRed.length ? 'NOT RED' : 'red, as expected', red, notRed, failures };
    log('control: ' + JSON.stringify(report.control));
  } catch (error) {
    report.stopped = error instanceof RunStopped ? error.message : 'The run failed';
    report.cause = { in: phase, what: reason(error instanceof RunStopped ? error.cause ?? error : error), sinceStart: Date.now() - started, failures: under.take() };
    log(report.stopped + ': ' + JSON.stringify(report.cause));
  } finally { main.close(); }
  report.usage = main.usage();
  report.seconds = Math.round((Date.now() - started) / 1000);
  const verdicts = Object.values(report.cases).map(c => c.verdict);
  report.passed = verdicts.filter(verdict => verdict === 'pass').length;
  report.failed = verdicts.length - report.passed;
  log(`passkey flow: ${report.passed} cases passed, ${report.failed} failed`);
  report.verdict = report.failed ? 'fail' : report.stopped ? 'stopped' : report.control.verdict === 'red, as expected' ? 'pass' : 'fail';
  return report;
}
