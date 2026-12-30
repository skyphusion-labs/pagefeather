// Run the runner part of each mutation script on a small store with seeded
// survivors and with seeded mutants that do not parse. The list of real mutants
// is replaced, the rest is the real script.
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

function run(script, start, mutants, files, args = [], extra = {}) {
  const scratch = mkdtempSync(join(tmpdir(), 'pf-survivors-'));
  try {
    const scripts = join(scratch, 'tests/management'), source = join(scratch, 'management');
    mkdirSync(scripts, { recursive: true });
    mkdirSync(join(source, 'fixtures'), { recursive: true });
    // The state script copies these two beside the management folder of each mutant.
    mkdirSync(join(scratch, 'deploy'));
    mkdirSync(join(scratch, 'bin')); // The command script also copies this one.
    writeFileSync(join(scratch, 'package.json'), '{}');
    for (const name of ['survivors.mjs', 'parses.mjs']) cpSync(join(here, name), join(scripts, name));
    const text = readFileSync(join(here, script), 'utf8');
    const imports = text.match(/^import .*$/gm).join('\n');
    assert.equal(text.split(start).length, 2, 'the start of the runner part');
    writeFileSync(join(scripts, script), imports + '\n' + mutants + '\n' + text.slice(text.indexOf(start)));
    for (const [name, content] of Object.entries(files)) writeFileSync(join(source, name), content);
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT; // Without this, the inner test runs report to the outer one.
    delete env.GITHUB_ACTIONS; // In CI a script refuses --only.
    Object.assign(env, extra);
    return spawnSync(process.execPath, [join(scripts, script), ...args], { encoding: 'utf8', env });
  } finally { rmSync(scratch, { recursive: true }); }
}

const change = name => [`${name} = 1`, `${name} = 2`];
// The lists of the script that these cases give no mutant, and the test file that each one reads.
const unused = { copy: 'store-copy', upgrade: 'store-upgrade', remove: 'store-remove', removeState: 'store-remove-states', removeGone: 'store-remove-gone', fence: 'service-fence', verb: 'move-store', host: 'bunny-names', install: 'new-key', zone: 'pull-zone', revoke: 'revoke',
  quiet: 'quiet', fresh: 'fresh-read', switch: 'write-switch', operator: 'operator-commands', engine: 'engine-guards', suite: 'operator-suite' };
const state = (storeMutants, moveMutants, raceMutants = [], args = [], extra = {}) => run('state-mutations.mjs', "const root = resolve(",
  `const moveMutants = ${JSON.stringify(moveMutants)};\nconst storeMutants = ${JSON.stringify(storeMutants)};
const raceMutants = ${JSON.stringify(raceMutants)};
${Object.keys(unused).map(list => `const ${list}Mutants = [];`).join('\n')}`, {
    ...Object.fromEntries(Object.values(unused).map(name => [name + '_test.mjs', ''])),
    'store.mjs': store, 'schema.sql': 'CREATE TABLE t (id INTEGER);', 'notes.txt': 'note', 'store-contract.mjs': '', 'store_test.mjs': checks([['a', 'sees a'], ['c', 'sees c']]),
    'race_test.mjs': checks([['b', 'race sees b']]), 'state-move_test.mjs': checks([['b', 'move: sees b']]),
    'state-move-contract.mjs': "// 'sees b'",
  }, args, extra);
const red = [['S1', 'store.mjs', ...change('a'), 'sees a'], ['S3', 'store.mjs', ...change('c'), 'sees c']];
const move = ['M1', 'store.mjs', ...change('b'), 'sees b'];

test('state mutants: each survivor is named, and the mutants after it run', () => {
  const result = state([red[0], ['S2', 'store.mjs', ...change('b'), 'blind'], red[1]], [['M2', 'store.mjs', ...change('b'), 'blind'], move],
    [['R1', 'store.mjs', ...change('a'), 'blind'], ['R2', 'store.mjs', ...change('b'), 'race sees b']]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Error: Survivors: 3\nStore rule S2 did not fail its named test: blind\nStore rule R1 did not fail its named test: blind\nStore rule M2 did not fail its named test: blind\n/);
  assert.deepEqual(result.stdout.trim().split('\n'), ['Parsed 7 mutants', ...['S1', 'S3', 'R2', 'M1'].map(id => `Store rule ${id} failed as expected`)]);
});

test('state mutants: with no survivor the exit status is 0', () => {
  const result = state(red, [move]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
});

test('state mutants: a bad anchor stops the script before a mutant runs', () => {
  const result = state([['S1', 'store.mjs', 'not there', '', 'sees a']], [move]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Invalid mutation anchor or test: S1/);
  assert.equal(result.stdout, '');
});

test('state mutants: a mutant that does not parse is named, and no test runs', () => {
  const broken = [['S2', 'store.mjs', 'a = 1', 'a = (1', 'sees a'], ['S4', 'schema.sql', 'INTEGER)', 'INTEGER', 'sees a'],
    ['S5', 'store.mjs', 'const c', 'const a', 'sees c']];
  for (const args of [['--check'], []]) {
    const result = state([red[0], ...broken], [move, ['M2', 'store.mjs', 'b = 1;', 'b = ;', 'sees b']], [], args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp('Error: Mutants that do not parse: 4\nStore rule S2 does not parse: store.mjs: SyntaxError: .*\n' +
      'Store rule S4 does not parse: schema.sql: .*\nStore rule S5 does not parse: store.mjs: SyntaxError: .*\nStore rule M2 does not parse: store.mjs: SyntaxError: '));
    assert.equal(result.stdout, '');
  }
});

test('the output names the mutants that have no full check', () => {
  const result = state([...red, ['S6', 'notes.txt', 'note', 'word', 'sees a'], ['S7', 'store.mjs', 'b = 1', "b = 'DELETE FROM t'", 'sees a']], [move], [], ['--check']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n'), ['Parsed 4 mutants', 'Not checked, unknown file type: S6',
    'Parsed as JavaScript only, the SQL text in the file is not checked: S7', 'Verified 5 unique mutation anchors and named tests']);
});

// #4062. The second mutant is a survivor, so a run of the full list does not pass.
function refusesOtherArguments(part, [red, survivor], line) {
  const one = part(['--only=' + red]);
  assert.equal(one.status, 0, one.stderr);
  assert.deepEqual(one.stdout.trim().split('\n'), ['Parsed 1 mutants', `${line} ${red} failed as expected`]);
  assert.match(part(['--only=' + survivor]).stderr, new RegExp(`Error: Survivors: 1\n${line} ${survivor} did not fail`));
  for (const [args, message, extra] of [[['--only=Z9'], 'No mutant has the ID Z9'], [['--only='], 'No mutant has the ID '],
    [['--only', red], 'Give one argument at most'], [['--check', '--only=' + red], 'Give one argument at most'],
    [[''], 'Unknown argument: '], [['--onyl=' + red], 'Unknown argument: --onyl=' + red], [[red], 'Unknown argument: ' + red],
    [['--only=' + red], '--only is not a full run, so CI refuses it', { GITHUB_ACTIONS: 'true' }]]) {
    const result = part(args, extra);
    assert.equal(result.status, 1, args.join(' '));
    assert.ok(result.stderr.includes('Error: ' + message), result.stderr);
    assert.equal(result.stdout, '');
  }
}

test('state mutants: --only runs one mutant, and each other argument is refused', () => {
  refusesOtherArguments((args, extra) => state(red, [move], [['R1', 'store.mjs', ...change('a'), 'blind']], args, extra), ['M1', 'R1'], 'Store rule');
});

test('CI runs the full list of each script', () => {
  const lines = readFileSync(join(here, '../../.github/workflows/ci.yml'), 'utf8').split('\n').map(line => line.trim())
    .filter(line => /tests\/management\/\w+-mutations\.mjs/.test(line));
  assert.deepEqual(lines, ['state', 'route', 'command', 'passkey', 'page'].flatMap(name =>
    [`node tests/management/${name}-mutations.mjs --check`, `node tests/management/${name}-mutations.mjs`]));
});

// The other four scripts run their tests in Deno. Each entry gives the start of the
// runner part, the form of one mutant, the test files that the script reads and, where
// the script has other names than these, the lines before its list.
const seen = checks([['a', 'sees a'], ['c', 'sees c']]);
const byName = (id, edit, name) => [id, 'store.mjs', ...edit, name];
const scripts = {
  Route: ['route-mutations.mjs', 'for (const [id, file, from, , tests, name] of mutants) {', (id, edit, name) => [id, 'store.mjs', ...edit, 'store_test.mjs', name],
    { 'store_test.mjs': seen, 'fixtures/mount.mjs': '' }],
  Passkey: ['passkey-mutations.mjs', 'const tests = ', byName, { 'webauthn_test.mjs': seen, 'passkeys_test.mjs': '', 'fixtures/passkeys-contract.mjs': '' }],
  Page: ['page-mutations.mjs', 'const files = ', byName, { 'pages_test.mjs': seen, 'pages_browser_test.mjs': '' }],
  // Its paths start at the root of the repository, and one of its test files runs in Node.
  Command: ['command-mutations.mjs', 'for (const [id, file, from, , tests, name] of mutants) {',
    (id, edit, name) => [id, 'management/store.mjs', ...edit, 'management/store_test.mjs', name], { 'store_test.mjs': seen },
    `const source = resolve(import.meta.dirname, '../..'), meta = 'deploy/provision/command-metadata_test.mjs';`],
};
const inManagement = `const headers = '', source = resolve(import.meta.dirname, '../../management');`;
const list = (mutants, before = inManagement) => `${before}
const read = file => readFileSync(join(source, file), 'utf8');
const mutants = ${JSON.stringify(mutants)};`;
for (const [label, [script, start, form, files, before]] of Object.entries(scripts)) {
  const part = (mutants, args, extra) => run(script, start, list(mutants, before), { 'store.mjs': store, ...files }, args, extra);

  test(label + ' mutants: each survivor is named, and the mutants after it run', () => {
    const result = part([form('X1', change('a'), 'sees a'), form('X2', change('b'), 'blind'), form('X3', change('c'), 'sees c'), form('X4', change('b'), 'blind')]);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, new RegExp(`Error: Survivors: 2\n${label} rule X2 did not fail its named test: blind\n${label} rule X4 did not fail its named test: blind\n`));
    assert.deepEqual(result.stdout.trim().split('\n'), ['Parsed 4 mutants', ...['X1', 'X3'].map(id => `${label} rule ${id} failed as expected`)]);
  });

  test(label + ' mutants: a mutant that does not parse is named, and no test runs', () => {
    for (const args of [['--check'], []]) {
      const result = part([form('X1', ['a = 1', 'a = (1'], 'sees a'), form('X3', change('c'), 'sees c')], args);
      assert.equal(result.status, 1);
      assert.match(result.stderr, new RegExp(`Error: Mutants that do not parse: 1\n${label} rule X1 does not parse: (management/)?store\\.mjs: SyntaxError: `));
      assert.equal(result.stdout, '');
    }
  });

  test(label + ' mutants: --only runs one mutant, and each other argument is refused', () => {
    refusesOtherArguments((args, extra) => part([form('X1', change('a'), 'sees a'), form('X2', change('b'), 'blind')], args, extra), ['X1', 'X2'], label + ' rule');
  });
}

// #4087. The first case fails, and the cases after it write much more than the end that was shown before.
const early = `import test from 'node:test';
const secret = 'Zx9'.repeat(12);
test('fails early', () => { throw new Error('the seeded reason in /home/person/work/case.mjs with ' + secret + ' and ....//person/../up.mjs in /srv/person/ and https://person.example/a'); });
test('fails too', () => { throw new Error('the second reason ' + 'word '.repeat(2000)); });
for (let i = 0; i < 100; i++) test('a case that passes, with a long name, number ' + i, () => {});
`;
const many = `import test from 'node:test';
for (let i = 0; i < 25; i++) test('case ' + i, () => { throw new Error('reason'); });
`;
const baselines = {
  State: content => run('state-mutations.mjs', 'const root = resolve(', ['move', 'race', ...Object.keys(unused)]
    .map(list => `const ${list}Mutants = [];`).join('\n') + `\nconst storeMutants = ${JSON.stringify(red)};`, {
    ...Object.fromEntries(Object.values(unused).map(name => [name + '_test.mjs', ''])), 'store.mjs': store, 'schema.sql': '',
    'store-contract.mjs': '', 'store_test.mjs': content, 'race_test.mjs': '', 'state-move_test.mjs': '', 'state-move-contract.mjs': '' }),
  ...Object.fromEntries(Object.entries(scripts).map(([label, [script, start, form, files, before]]) => [label, content =>
    run(script, start, list([form('X1', change('a'), 'sees a')], before),
      { 'store.mjs': store, ...files, [Object.keys(files)[0]]: content })])),
};
for (const [label, baseline] of Object.entries(baselines)) {
  test(label + ' mutants: each failed case of the unmodified tests is named with its message', () => {
    // The check of the list reads the name of the test in the file.
    const names = "// 'sees a' 'sees c'\n";
    const result = baseline(names + early);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /Error: Unmodified tests failed: \S+ \(exit 1\), failed cases: 2\nnot ok: fails early\n/);
    assert.match(result.stderr, /the seeded reason in \[path\]\/case\.mjs with \[id\] and \[path\]\/up\.mjs in \[path\]\/ and \[path\]\/a'?\n/);
    assert.match(result.stderr, /\nnot ok: fails too\n[^]*the second reason [^]* \[cut\]\n/);
    assert.doesNotMatch(result.stderr, /Zx9|person|a case that passes/);
    assert.ok(result.stderr.length < 4000, String(result.stderr.length));
    assert.doesNotMatch(result.stdout, /as expected/);

    const long = baseline(names + many);
    assert.equal(long.status, 1);
    assert.equal(long.stderr.match(/^not ok: /gm).length, 20);
    assert.match(long.stderr, /failed cases: 25\n[^]*\nand 5 more failed cases\n/);

    // The file does not load, so there is no case to name. With TAP output, Deno does not write the reason.
    const stopped = baseline(names + "throw new Error('stopped at the start');");
    assert.equal(stopped.status, 1);
    assert.match(stopped.stderr, label === 'State' ? /Error: stopped at the start/ : /\(exit 1\), failed cases: 0\nerror: Test failed\n/);
    assert.doesNotMatch(stopped.stderr, /^#.*pf-survivors/m);
  });
}

// precheck.sh runs some cases of this file by name (#4251). A name that no case has would run nothing and pass.
test('each case that precheck.sh names is a case of this file', () => {
  const pattern = /--test-name-pattern='\^\((.*)\)\$' tests\/management\/survivors-test\.mjs/
    .exec(readFileSync(join(here, '../../deploy/tests/precheck.sh'), 'utf8'));
  const own = readFileSync(join(here, 'survivors-test.mjs'), 'utf8');
  assert.ok(pattern, 'the line of precheck.sh');
  for (const name of pattern[1].split('|')) assert.ok(own.includes(`\ntest('${name}', `), name);
});

test('#4098 a missing baseline program reports the launch error', async () => {
  const { refuseFailedBaseline } = await import('./survivors.mjs');
  const result = spawnSync(join(here, 'missing-test-program'), [], { encoding: 'utf8' });
  assert.equal(result.error.code, 'ENOENT');
  assert.throws(() => refuseFailedBaseline('fixture', result),
    /Unmodified tests failed: fixture \(exit ENOENT\)/);
});

test('a mutant that timed out is a survivor, and its line says so', () => {
  const code = `const { refuseSurvivors, survived } = await import(${JSON.stringify(new URL('survivors.mjs', import.meta.url))});
import { spawnSync } from 'node:child_process';
survived('Route rule X1', 'slow', spawnSync(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { encoding: 'utf8', timeout: 300 }));
refuseSurvivors();`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Error: Survivors: 1\nRoute rule X1 timed out in its named test: slow\n/);
});

// The real lists, read with --check. In the changed copy the last mutant takes the id of the first one. In the
// state script these two are in different lists.
for (const script of ['state', 'route', 'command', 'passkey', 'page'].map(name => name + '-mutations.mjs')) {
  test(`${script}: --check refuses a repeated id`, () => {
    const scratch = mkdtempSync(join(tmpdir(), 'pf-ids-'));
    try {
      const scripts = join(scratch, 'tests/management');
      // The route list also reads the harness files beside it.
      cpSync(here, scripts, { recursive: true });
      // The command list also reads files in deploy.
      for (const folder of ['management', 'deploy']) symlinkSync(join(here, '../..', folder), join(scratch, folder));
      // And the stand-in files of the site add client.
      symlinkSync(join(here, '../integration'), join(scratch, 'tests/integration'));
      const text = readFileSync(join(here, script), 'utf8');
      const check = source => {
        writeFileSync(join(scripts, script), source);
        return spawnSync(process.execPath, [join(scripts, script), '--check'], { encoding: 'utf8' });
      };
      // The control: the list as it is.
      const whole = check(text);
      assert.equal(whole.status, 0, whole.stderr);
      const rows = [...text.matchAll(/^  \['([A-Z]+\d+)', /gm)];
      const first = rows[0][1], last = rows.at(-1);
      assert.notEqual(last[1], first);
      const changed = check(text.slice(0, last.index) + `  ['${first}', ` + text.slice(last.index + last[0].length));
      assert.equal(changed.status, 1, changed.stdout);
      assert.match(changed.stderr, new RegExp(`Error: Repeated mutant id: ${first}\n`));
      assert.equal(changed.stdout, '');
    } finally { rmSync(scratch, { recursive: true }); }
  });
}

test('#4097 survivor output filters both streams before truncation', () => {
  const code = `const { survived } = await import(${JSON.stringify(new URL('survivors.mjs', import.meta.url))});
const id = 'Zx9'.repeat(16);
survived('X1', 'fixture', { status: 0, stderr: 'reason /home/person/a.js ' + id + '\\n',
  stdout: 'detail /srv/private/b.js ' + id });`;
  const result = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /reason .*a\.js \[id\]/);
  assert.match(result.stderr, /detail .*b\.js \[id\]/);
  assert.doesNotMatch(result.stderr, /person|private|Zx9/);
});

test('#4099 mark hidden paths without changing status pairs, ratios, media types or case names', async () => {
  const { refuseFailedBaseline } = await import('./survivors.mjs');
  const move = 'a move that lands during decision/finish changes no row of the two stores, and the next request gets 503';
  const stdout = `not ok 1 - the version 2 API has no auth/invalidate
  ---
  error: 401/403 and 3/5 application/json text/html /home/person/file.mjs /api/v1/tenants/t1
  ...
not ok 2 - ${move}
  ---
  error: private/folder
  ...
`;
  assert.throws(() => refuseFailedBaseline('fixture', { status: 1, stdout }), error => {
    assert.ok(error.message.includes('the version 2 API has no auth/invalidate'));
    assert.ok(error.message.includes(move));
    assert.ok(error.message.includes('[path]/folder'));
    assert.doesNotMatch(error.message, /private/);
    assert.ok(error.message.includes('401/403 and 3/5 application/json text/html [path]/file.mjs [path]/t1'));
    assert.doesNotMatch(error.message, /person|tenants/);
    return true;
  });
});

test('state mutants: refuse an empty list before checking anchors', () => {
  const script = 'state-mutations.mjs';
  const source = readFileSync(join(here, script), 'utf8');
  const lists = [...source.matchAll(/^const (\w+Mutants) = \[$/gm)].map(m => m[1]);
  assert.ok(lists.includes('storeMutants'));
  const fixture = lists.map(name => 'const ' + name + ' = ' + (name === 'storeMutants' ? '[]' : '[["' + name + '"]]') + ';').join('\n');
  const result = run(script, '// Check the complete lists', fixture, {}, ['--check']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Empty mutation list: storeMutants/);
});

test('CI runs route mutants after a state survivor and fails the job', () => {
  const ci = readFileSync(join(here, '../../.github/workflows/ci.yml'), 'utf8');
  const scratch = mkdtempSync(join(tmpdir(), 'pf-steps-'));
  try {
    const survivor = state([['S2', 'store.mjs', ...change('b'), 'blind']], [move]);
    assert.match(survivor.stderr, /Survivors: 1/);
    const step = (name, status) => {
      const block = ci.split('      - name: ' + name)[1].split('\n      - ')[0].split('run: |\n')[1];
      // Pass the seeded runner status into the actual step shell. Record each invocation.
      const stub = 'node() { echo "$*"; if [ "$1" = tests/management/state-mutations.mjs ] && [ "$#" = 1 ]; then return ' + status + '; fi; }\n';
      return spawnSync('bash', ['-e', '-c', stub + block], { encoding: 'utf8', env: { ...process.env, RUNNER_TEMP: scratch } });
    };
    for (const status of [0, survivor.status]) {
      const first = step('Controller state transfer guards', status);
      assert.equal(first.status, 0, first.stderr);
      const second = step('Management write routes', status);
      assert.match(second.stdout, /^tests\/management\/route-mutations\.mjs$/m);
      assert.equal(second.status, status);
    }
  } finally { rmSync(scratch, { recursive: true }); }
});
