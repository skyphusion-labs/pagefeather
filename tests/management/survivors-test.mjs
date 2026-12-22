// Run the runner part of each mutation script on a small store with seeded
// survivors. The list of real mutants is replaced, the rest is the real script.
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const here = import.meta.dirname;
const store = `export const a = 1;\nexport const b = 1;\nexport const c = 1;\n`;
const checks = names => `import test from 'node:test';
import assert from 'node:assert/strict';
import { ${names.map(([name]) => name).join(', ')} } from './store.mjs';
${names.map(([name, title]) => `test('${title}', () => assert.equal(${name}, 1));`).join('\n')}
test('blind', () => {});
`;

function run(script, start, mutants, files) {
  const scratch = mkdtempSync(join(tmpdir(), 'pf-survivors-'));
  try {
    const scripts = join(scratch, 'tests/management'), source = join(scratch, 'management');
    mkdirSync(scripts, { recursive: true });
    mkdirSync(source);
    cpSync(join(here, 'survivors.mjs'), join(scripts, 'survivors.mjs'));
    const text = readFileSync(join(here, script), 'utf8');
    const imports = text.match(/^import .*$/gm).join('\n');
    assert.equal(text.split(start).length, 2, 'the start of the runner part');
    writeFileSync(join(scripts, script), imports + '\n' + mutants + '\n' + text.slice(text.indexOf(start)));
    for (const [name, content] of Object.entries(files)) writeFileSync(join(source, name), content);
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT; // Without this, the inner test runs report to the outer one.
    return spawnSync(process.execPath, [join(scripts, script)], { encoding: 'utf8', env });
  } finally { rmSync(scratch, { recursive: true }); }
}

const change = name => [`${name} = 1`, `${name} = 2`];
const state = (storeMutants, mutants, raceMutants = []) => run('state-mutations.mjs', "const root = resolve(",
  `const mutants = ${JSON.stringify(mutants)};\nconst storeMutants = ${JSON.stringify(storeMutants)};
const raceMutants = ${JSON.stringify(raceMutants)};`, {
    'store.mjs': store, 'store-contract.mjs': '', 'store_test.mjs': checks([['a', 'sees a'], ['c', 'sees c']]),
    'race_test.mjs': checks([['b', 'race sees b']]),
    'state-guards_test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';
import { b } from './store.mjs';
test('guard 15: sees b', () => assert.equal(b, 1));
test('guard 16: blind', () => {});
`,
  });
const red = [['S1', 'store.mjs', ...change('a'), 'sees a'], ['S3', 'store.mjs', ...change('c'), 'sees c']];
const guard = [15, 'store.mjs', ...change('b')];

test('state mutants: each survivor is named, and the mutants after it run', () => {
  const result = state([red[0], ['S2', 'store.mjs', ...change('b'), 'blind'], red[1]], [[16, 'store.mjs', ...change('b')], guard],
    [['R1', 'store.mjs', ...change('a'), 'blind'], ['R2', 'store.mjs', ...change('b'), 'race sees b']]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Error: Survivors: 3\nStore rule S2 did not fail its named test: blind\nStore rule R1 did not fail its named test: blind\nGuard 16 did not fail its named test: guard 16\n/);
  assert.deepEqual(result.stdout.trim().split('\n'), ['S1', 'S3', 'R2'].map(id => `Store rule ${id} failed as expected`)
    .concat('Guard 15 failed as expected'));
});

test('state mutants: with no survivor the exit status is 0', () => {
  const result = state(red, [guard]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
});

test('state mutants: a bad anchor stops the script before a mutant runs', () => {
  const result = state([['S1', 'store.mjs', 'not there', '', 'sees a']], [guard]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Invalid mutation anchor or test: S1/);
  assert.equal(result.stdout, '');
});

test('route mutants: each survivor is named, and the mutants after it run', () => {
  const mutants = [['R1', 'store.mjs', ...change('a'), 'store_test.mjs', 'sees a'], ['R2', 'store.mjs', ...change('b'), 'store_test.mjs', 'blind'],
    ['R3', 'store.mjs', ...change('c'), 'store_test.mjs', 'sees c'], ['R4', 'store.mjs', ...change('b'), 'store_test.mjs', 'blind']];
  const result = run('route-mutations.mjs', 'for (const [id, file, from, , tests, name] of mutants) {',
    `const source = resolve(import.meta.dirname, '../../management');
const read = file => readFileSync(join(source, file), 'utf8');
const mutants = ${JSON.stringify(mutants)};`, { 'store.mjs': store, 'store_test.mjs': checks([['a', 'sees a'], ['c', 'sees c']]) });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Error: Survivors: 2\nRoute rule R2 did not fail its named test: blind\nRoute rule R4 did not fail its named test: blind\n/);
  assert.deepEqual(result.stdout.trim().split('\n'), ['R1', 'R3'].map(id => `Route rule ${id} failed as expected`));
});
