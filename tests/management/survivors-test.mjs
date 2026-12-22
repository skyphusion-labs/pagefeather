// Run the runner part of each mutation script on a small store with seeded
// survivors and with seeded mutants that do not parse. The list of real mutants is replaced, the rest is the real script.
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

function run(script, start, mutants, files, args = []) {
  const scratch = mkdtempSync(join(tmpdir(), 'pf-survivors-'));
  try {
    const scripts = join(scratch, 'tests/management'), source = join(scratch, 'management');
    mkdirSync(scripts, { recursive: true });
    mkdirSync(source);
    for (const name of ['survivors.mjs', 'parses.mjs']) cpSync(join(here, name), join(scripts, name));
    const text = readFileSync(join(here, script), 'utf8');
    const imports = text.match(/^import .*$/gm).join('\n');
    assert.equal(text.split(start).length, 2, 'the start of the runner part');
    writeFileSync(join(scripts, script), imports + '\n' + mutants + '\n' + text.slice(text.indexOf(start)));
    for (const [name, content] of Object.entries(files)) writeFileSync(join(source, name), content);
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT; // Without this, the inner test runs report to the outer one.
    return spawnSync(process.execPath, [join(scripts, script), ...args], { encoding: 'utf8', env });
  } finally { rmSync(scratch, { recursive: true }); }
}

const change = name => [`${name} = 1`, `${name} = 2`];
const state = (storeMutants, mutants, raceMutants = [], args = []) => run('state-mutations.mjs', "const root = resolve(",
  `const mutants = ${JSON.stringify(mutants)};\nconst storeMutants = ${JSON.stringify(storeMutants)};
const raceMutants = ${JSON.stringify(raceMutants)};`, {
    'store.mjs': store, 'schema.sql': 'CREATE TABLE t (id INTEGER);', 'notes.txt': 'note', 'store-contract.mjs': '', 'store_test.mjs': checks([['a', 'sees a'], ['c', 'sees c']]),
    'race_test.mjs': checks([['b', 'race sees b']]),
    'state-guards_test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';
import { b } from './store.mjs';
test('guard 15: sees b', () => assert.equal(b, 1));
test('guard 16: blind', () => {});
`,
  }, args);
const red = [['S1', 'store.mjs', ...change('a'), 'sees a'], ['S3', 'store.mjs', ...change('c'), 'sees c']];
const guard = [15, 'store.mjs', ...change('b')];

test('state mutants: each survivor is named, and the mutants after it run', () => {
  const result = state([red[0], ['S2', 'store.mjs', ...change('b'), 'blind'], red[1]], [[16, 'store.mjs', ...change('b')], guard],
    [['R1', 'store.mjs', ...change('a'), 'blind'], ['R2', 'store.mjs', ...change('b'), 'race sees b']]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Error: Survivors: 3\nStore rule S2 did not fail its named test: blind\nStore rule R1 did not fail its named test: blind\nGuard 16 did not fail its named test: guard 16\n/);
  assert.deepEqual(result.stdout.trim().split('\n'), ['Parsed 7 mutants'].concat(['S1', 'S3', 'R2'].map(id => `Store rule ${id} failed as expected`),
    'Guard 15 failed as expected'));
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

test('a mutant that does not parse is named, and no test runs', () => {
  const broken = [['S2', 'store.mjs', 'a = 1', 'a = (1', 'sees a'], ['S4', 'schema.sql', 'INTEGER)', 'INTEGER', 'sees a'],
    ['S5', 'store.mjs', 'const c', 'const a', 'sees c']];
  for (const args of [['--check'], []]) {
    const result = state([red[0], ...broken], [guard, [16, 'store.mjs', 'b = 1;', 'b = ;']], [], args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp('Error: Mutants that do not parse: 4\nStore rule S2 does not parse: store.mjs: SyntaxError: .*\n' +
      'Store rule S4 does not parse: schema.sql: .*\nStore rule S5 does not parse: store.mjs: SyntaxError: .*\nGuard 16 does not parse: store.mjs: SyntaxError: '));
    assert.equal(result.stdout, '');
  }
});

test('the output names the mutants that have no full check', () => {
  const result = state([...red, ['S6', 'notes.txt', 'note', 'word', 'sees a'], ['S7', 'store.mjs', 'b = 1', "b = 'DELETE FROM t'", 'sees a']], [guard], [], ['--check']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n'), ['Parsed 4 mutants', 'Not checked, unknown file type: S6',
    'Parsed as JavaScript only, the SQL text in the file is not checked: S7', 'Verified 5 unique mutation anchors and named tests']);
});

const route = (mutants, args) => run('route-mutations.mjs', 'for (const [id, file, from, , tests, name] of mutants) {',
  `const source = resolve(import.meta.dirname, '../../management');
const read = file => readFileSync(join(source, file), 'utf8');
const mutants = ${JSON.stringify(mutants)};`, { 'store.mjs': store, 'store_test.mjs': checks([['a', 'sees a'], ['c', 'sees c']]) }, args);
test('route mutants: a mutant that does not parse is named, and no test runs', () => {
  for (const args of [['--check'], []]) {
    const result = route([['R1', 'store.mjs', 'a = 1', 'a = (1', 'store_test.mjs', 'sees a']], args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Error: Mutants that do not parse: 1\nRoute rule R1 does not parse: store\.mjs: SyntaxError: /);
    assert.equal(result.stdout, '');
  }
});

test('route mutants: each survivor is named, and the mutants after it run', () => {
  const mutants = [['R1', 'store.mjs', ...change('a'), 'store_test.mjs', 'sees a'], ['R2', 'store.mjs', ...change('b'), 'store_test.mjs', 'blind'],
    ['R3', 'store.mjs', ...change('c'), 'store_test.mjs', 'sees c'], ['R4', 'store.mjs', ...change('b'), 'store_test.mjs', 'blind']];
  const result = route(mutants);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Error: Survivors: 2\nRoute rule R2 did not fail its named test: blind\nRoute rule R4 did not fail its named test: blind\n/);
  assert.deepEqual(result.stdout.trim().split('\n'), ['Parsed 4 mutants', ...['R1', 'R3'].map(id => `Route rule ${id} failed as expected`)]);
});
