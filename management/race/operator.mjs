// The operator command suite (../fixtures/operator-contract.mjs) on a live database. cli.mjs makes the database,
// with its run record, and removes it. The provider keys come from the environment.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CASE_NAMES, hostedTarget, localTarget, runSuite } from '../fixtures/operator-contract.mjs';
import { sqliteDriver } from '../sqlite.mjs';
import { rowsOf } from './connect.mjs';
import { clean } from './noreply.mjs';
import { Stop, SUITE_PREFIX } from './record.mjs';

export { SUITE_PREFIX };
// An offline run counts 659 written rows. The run stops before it can pass this limit.
export const SUITE_MAX_ROWS = 2000;

// The rows of one statement. A change of the schema writes rows of the SQLite schema table: count 2. A
// driver can report the changes of an earlier statement for it, so that number is not used.
const rowsFor = (sql, changes) => /^\s*(CREATE|DROP|ALTER)\b/i.test(sql) ? 2 : rowsOf(sql, changes);

// The rows of each batch, as an estimate with the index entries. A failed batch counts too.
function counted(usage, limit) {
  return driver => ({
    work: driver.work,
    read: statement => driver.read(statement),
    async atomic(statements) {
      const most = statements.reduce((sum, { sql }) => sum + rowsFor(sql, 1), 0);
      if (usage.written + most > limit) throw new Stop(`The run is at its limit of ${limit} written rows`);
      let results;
      try { results = await driver.atomic(statements); }
      catch (error) { usage.written += most; throw error; }
      results.forEach(({ changes }, i) => { usage.written += rowsFor(statements[i].sql, changes); });
      return results;
    },
  });
}

async function inDirectory(work) {
  const directory = mkdtempSync(join(tmpdir(), 'pf-operator-suite-'));
  try { return await work(directory); }
  finally { rmSync(directory, { recursive: true, force: true }); }
}

export const localSuiteCheck = (log = () => {}) => inDirectory(async directory => {
  const target = await localTarget({ directory, sqlite: { open: path => new DatabaseSync(path), driver: sqliteDriver } });
  try { return await runSuite(target, { log }); }
  finally { target.close(); }
});

export function operatorTest(env, { fetchImpl = fetch, pause, maxRows = SUITE_MAX_ROWS, cases } = {}) {
  const race = ({ kind, databaseId }, { log }) => inDirectory(async directory => {
    const provider = kind === 'd1' ? 'cloudflare' : 'bunny', usage = { written: 0 };
    const target = await hostedTarget({ provider, directory, databaseId, fetchImpl, wrap: counted(usage, maxRows),
      account: env.RACE_CF_ACCOUNT_ID, key: kind === 'd1' ? env.RACE_CF_API_TOKEN : env.RACE_BUNNY_API_KEY });
    // The keys that this run holds are removed by their exact value: a key need not have a form that clean() knows.
    const keys = [env.RACE_CF_API_TOKEN, env.RACE_BUNNY_API_KEY].filter(Boolean);
    const scrub = text => clean(keys.reduce((left, secret) => left.replaceAll(secret, '<secret>'), text));
    return { ...await runSuite(target, { log, scrub, ...(pause && { pause }), ...(cases && { cases }) }), usage };
  });
  return { race, check: localSuiteCheck, plan: { cases: CASE_NAMES }, maxRows,
    options: { prefix: SUITE_PREFIX, worker: false }, contract: null };
}
