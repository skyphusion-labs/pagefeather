// The operator command suite (#3867), offline: each case of fixtures/operator-contract.mjs on local SQLite, and
// on the shipped D1 and Bunny Database drivers with SQLite behind a simulated HTTP API. This is no
// result for a live provider.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fakeHostedFetch } from './fixtures/hosted-databases.mjs';
import { CASE_NAMES, CASES, hostedTarget, localTarget, runSuite } from './fixtures/operator-contract.mjs';
import { sqliteDriver } from './sqlite.mjs';

const ACCOUNT = 'a'.repeat(32), KEY = 'fixture-key';
const sqlite = { open: path => new DatabaseSync(path), driver: sqliteDriver };
const none = async () => {};

async function targetFor(provider, directory, calls = []) {
  if (provider === 'local') return localTarget({ directory, sqlite });
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const target = await hostedTarget({ provider, directory, databaseId: 'database-1', account: ACCOUNT, key: KEY,
    fetchImpl: fakeHostedFetch(db, calls) });
  target.close = () => db.close();
  return target;
}

async function suite(provider, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'pf-operator-suite-test-')), calls = [], lines = [];
  const target = await targetFor(provider, directory, calls);
  try {
    const report = await runSuite(target, { log: line => lines.push(line), pause: none, ...options });
    return { report, calls, lines };
  } finally {
    target.close();
    rmSync(directory, { recursive: true });
  }
}

const passed = ({ report, lines }) => {
  assert.equal(report.verdict, 'pass', lines.join('\n'));
  assert.deepEqual(report.cases.map(({ name, result }) => [name, result]), CASE_NAMES.map(name => [name, 'pass']));
  assert.equal(report.control.verdict, 'red, as expected');
};

test('the case list', () => assert.deepEqual(CASE_NAMES, [
  'tenant, principal and site add', 'site list', 'enroll', 'policy', 'suspend', 'resume', 'grant add', 'grant remove',
  'token issue', 'token rotate', 'token revoke', 'passkey link', 'passkey pending', 'passkey accept', 'passkey revoke',
  'suspension stops a queued change', 'a refusal writes nothing', 'the audit row is in the same transaction as the change',
  'a removal that the store lost is "not confirmed" on Bunny Database']));

test('operator suite on local SQLite', async () => passed(await suite('local')));

test('operator suite on the D1 driver, simulated D1 API', async () => {
  const run = await suite('cloudflare');
  passed(run);
  assert.ok(run.calls.includes('POST api.cloudflare.com query'));
});

test('operator suite on the Bunny Database driver, simulated Bunny API', async () => {
  const run = await suite('bunny');
  passed(run);
  assert.ok(run.calls.includes('PUT api.bunny.net generate') && run.calls.includes('POST fixture.lite.bunnydb.net pipeline'));
});

test('a run is not valid if the seeded failure is not red, and fails if a case is left out', async () => {
  const green = await suite('local', { seeded: ['seeded: nothing is lost', async () => {}] });
  assert.equal(green.report.verdict, 'not valid');
  // A failure for another reason is not the seeded failure.
  const other = await suite('local', { seeded: ['seeded: another error', async () => { throw new Error('x'); }] });
  assert.equal(other.report.verdict, 'not valid');
  const short = await suite('local', { cases: CASES.slice(0, -1) });
  assert.equal(short.report.verdict, 'fail');
  assert.equal(short.report.executed, CASE_NAMES.length - 1);
});
