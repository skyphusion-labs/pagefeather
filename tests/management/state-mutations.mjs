// Hosted only. The static mode checks edit anchors without running any mutant.
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const snapshot = 'state-snapshot.mjs';
const sqlite = 'state-sqlite.mjs';
const migration = 'state-migration.mjs';
// Each edit must occur exactly once. Each named test must independently fail.
const mutants = [
  ['01', snapshot, 'canonical(countsOf(tables)) !== canonical(snapshot.counts) ||', 'false ||'],
  ['02', snapshot, 'canonical(before) !== canonical(after)', 'false'],
  ['03', snapshot, 'identity.storeId !== expectedStoreId || ', ''],
  ['04', snapshot, "if (snapshot.tables.operations.some(row => row.state === 'running')) transferError('busy');", ''],
  ['05', snapshot, "if (canonical(actual) !== canonical(normalizeTables(tables))) transferError('integrity');", ''],
  ['06', snapshot, 'op.tenant !== r.tenant || op.site !== r.site || op.principal !== r.requester ||', 'false ||'],
  ['07', snapshot, "result.tokens.some(r => !/^[a-f0-9]{64}$/.test(r.digest) || !principal(r.tenant, r.principal))", 'result.tokens.some(r => false)'],
  ['08', sqlite, 'if (!validId(storeId) || read().storeId === storeId)', 'if (!validId(storeId))'],
  ['09', sqlite, "if (!leaseMatches(state, lease, 'active')) transferError('authority');\n        return sync(fn());", 'return sync(fn());'],
  ['10', migration, 'source.revokeTokens(at);\n    return { storeId: target.storeId', 'if (target.storeId !== lease.storeId) source.revokeTokens(at);\n    return { storeId: target.storeId'],
  ['11', migration, "if (!sameRows(destination.readTables(), stagingTables(snapshot))) transferError('integrity');", ''],
  ['12', migration, '!sameRows(portableTables(source.readTables()), snapshot.tables)', 'false'],
  ['13', migration, 'source.revokeTokens(at);\n    return { ...state', 'return { ...state'],
  ['14', migration, 'previousStore.revokeTokens(at);', ''],
  ['15', sqlite, "if (!['schema_version', 'grant_actions'].includes(name) &&\n              db.prepare('SELECT 1 FROM ' + name + ' LIMIT 1').get())", "if (false && !['schema_version', 'grant_actions'].includes(name) &&\n              db.prepare('SELECT 1 FROM ' + name + ' LIMIT 1').get())"],
];

const root = resolve(import.meta.dirname, '../..');
const source = join(root, 'management');
const read = file => readFileSync(join(source, file), 'utf8');
const tests = read('state-guards_test.mjs');
for (const [number, file, from] of mutants) {
  if (read(file).split(from).length !== 2 || !tests.includes("test('guard " + number + ':')) {
    throw new Error('Invalid mutation anchor or test: ' + number);
  }
}
if (process.argv.includes('--check')) {
  console.log('Verified ' + mutants.length + ' unique mutation anchors and named tests');
} else {
  function run(directory, number) {
    const args = ['--test', '--test-reporter=tap'];
    if (number) args.push('--test-name-pattern=^guard ' + number + ':');
    args.push(join(directory, 'state-guards_test.mjs'));
    return spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60000 });
  }
  const baseline = run(source);
  if (baseline.status !== 0 || !/^ok \d+ - guard 15:/m.test(baseline.stdout)) {
    throw new Error('Unmodified guard tests failed: ' + baseline.stderr + baseline.stdout.slice(-1000));
  }
  for (const [number, file, from, to] of mutants) {
    const scratch = mkdtempSync(join(tmpdir(), 'pf-state-mutant-'));
    try {
      const directory = join(scratch, 'management');
      cpSync(source, directory, { recursive: true });
      writeFileSync(join(directory, file), read(file).replace(from, to));
      const result = run(directory, number);
      if (result.status !== 1 || !new RegExp('^not ok \\d+ - guard ' + number + ':', 'm').test(result.stdout)) {
        throw new Error('Guard ' + number + ' did not fail its named test: ' + result.stderr + result.stdout.slice(-1000));
      }
      console.log('Guard ' + number + ' failed as expected');
    } finally { rmSync(scratch, { recursive: true }); }
  }
}
