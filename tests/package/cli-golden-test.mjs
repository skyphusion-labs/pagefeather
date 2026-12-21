// The golden test of the npx command surface (pagefeather#3153, design docs/engineering/cli-unification.md step 1).
//
// It feeds a fixed corpus of argv through run() in bin/shell.mjs and compares the exit code and the out and err text of
// every case with the committed fixture tests/package/cli-golden.txt. Any difference fails the test. The corpus holds only
// argv that end BEFORE the first network call or spawn: a usage line or a refusal. Two guards prove that:
//   * globalThis.fetch is replaced by a function that records the call and throws, and
//   * every child_process entry point is replaced by one that records the call and throws.
// A case that reaches either one fails the test by name, so a corpus line cannot hide a live call. The environment of
// every case is empty (a temporary HOME, an empty PATH, no credential).
//
// An intended change to the surface: run `PF_GOLDEN_REGENERATE=1 node tests/package/cli-golden-test.mjs`, then READ the
// diff of tests/package/cli-golden.txt. A regenerated diff is a change of what users type; it must be reviewed.
//
// The bare site, setup and teardown aliases are recorded as they are today (REMOVE_IN is 0.6.0; pagefeather#2923 retires
// them and regenerates the fixture).
import { readFileSync, writeFileSync, mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { imp, repoRoot, pkgRoot, harness } from './lib.mjs';

const { ok, done } = harness();
const FIXTURE = join(repoRoot, 'tests', 'package', 'cli-golden.txt');
const HEADER = [
  '# Golden record of the npx pagefeather command surface (pagefeather#3153).',
  '# Written by tests/package/cli-golden-test.mjs; read back and compared byte for byte.',
  '# Do not edit by hand. To change it on purpose: PF_GOLDEN_REGENERATE=1 node tests/package/cli-golden-test.mjs',
  '# A regenerated diff is a change of what users type and read. Review every line of it before you commit it.',
  '# <VERSION>, <HOME> and <REPO> stand for the package version, the empty test HOME and the checkout.',
  '',
].join('\n');

// A word that a secret scan reads as a key is built here, so no tracked file holds it whole.
const KEYISH = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('');

// [argv]. Order is the order of the fixture. Group by command; each group ends before any network call or spawn.
const WORKER_USAGE_LINES = [
  ['worker'], ['worker', '--help'], ['worker', '-h'], ['worker', 'bogus'], ['worker', 'bogus', '--help'],
  ['worker', 'add'], ['worker', 'add', '--help'], ['worker', 'add', 'UPPER'], ['worker', 'add', '-bad'],
  ['worker', 'add', 'my-blog'], ['worker', 'add', 'my-blog', '--kind', 'wp'], ['worker', 'add', '--kind=a', 'my-blog'],
  ['worker', 'add', 'my-blog', '--unknown-flag'], ['worker', 'add', 'my-blog', '--hyperdrive'],
  ['worker', 'list'], ['worker', 'doctor'], ['worker', 'doctor', 'my-blog'], ['worker', 'update', 'my-blog'],
  ['worker', 'remove', 'my-blog'], ['worker', 'remove', 'my-blog', '--delete-data'], ['worker', 'remove', 'my-blog', '--keep-data'],
  ['worker', 'backup', 'my-blog', '--out', 'out-dir'], ['worker', 'restore', 'new-blog', '--from', 'out-dir'],
  ['worker', 'rollback', 'my-blog', '--version', 'abc', '--keep-data'],
  ['worker', '--profile'], ['worker', '--profile', 'bad name', 'list'],
];
export const CORPUS = [
  // top level
  [], ['--help'], ['-h'], ['help'], ['--version'], ['-v'], ['frobnicate'], ['-x'], ['', 'x'],
  ['worker', 'add', 'my-blog', '--token', KEYISH],
  ...WORKER_USAGE_LINES,
  // Missing Azion options, before checkout lookup or any installer.
  ['site', 'update', 'my-blog', '--edge', 'azion', '--json'],
  ['site', 'rollback', 'my-blog', '--edge', 'azion', '--json'],
  ['site', 'backup', 'my-blog', '--edge', 'azion', '--json'],
  ['site', 'check', 'my-blog', '--edge', 'azion', '--archive-dir', 'archive', '--json'],
  // auth: usage and refusals only; login and status spawn Wrangler
  ['auth'], ['auth', '--help'], ['auth', 'bogus'], ['auth', 'login', '--profile', 'bad name'],
  // wfp group
  ['wfp'], ['wfp', '--help'], ['wfp', 'bogus'],
  ['wfp', 'site'], ['wfp', 'site', '--help'], ['wfp', 'site', 'bogus'], ['wfp', 'site', 'add'], ['wfp', 'site', 'add', '--kind', 'wp', 'my-blog'],
  ['wfp', 'site', 'add', '--kind', 'a', 'my-blog'], ['wfp', 'site', 'add', '--kind=wp', 'my-blog'], ['wfp', 'site', 'add', '--kind', 'zz', 'my-blog'],
  ['wfp', 'site', 'list'], ['wfp', 'site', 'remove'], ['wfp', 'site', 'remove', 'my-blog'], ['wfp', 'site', 'remove', 'my-blog', '--delete-data', '--keep-database'],
  ['wfp', 'site', 'update'], ['wfp', 'site', 'update', 'my-blog'], ['wfp', 'site', 'hostname'], ['wfp', 'site', 'hostname', 'add'], ['wfp', 'site', 'hostname', 'status'],
  ['wfp', 'setup'], ['wfp', 'setup', '--help'], ['wfp', 'setup', '--zone-name'], ['wfp', 'setup', '--bogus'], ['wfp', 'teardown'], ['wfp', 'teardown', '--help'], ['wfp', 'teardown', '--yes'],
  // the bare spellings of wfp (alias until REMOVE_IN)
  ['site'], ['site', '--help'], ['site', 'add'], ['setup'], ['setup', '--help'], ['teardown'], ['teardown', '--help'],
  // onboard
  ['onboard'], ['onboard', '--help'], ['onboard', 'bogus'], ['onboard', 'vultr'], ['onboard', 'aws'], ['onboard', 'gcp'],
  ['onboard', 'azure'], ['onboard', 'external'], ['onboard', 'planetscale'], ['onboard', 'azure', '--help'],
  ['onboard', 'azure', '--name'], ['onboard', 'external', '--name', 'bad name'],
  // Site refusals by edge. For Azion verbs with a more specific missing-flag
  // diagnostic, force a positional refusal to pin the generic synopsis too.
  ...Object.entries({
    bunny: ['check', 'update', 'rollback', 'backup', 'remove'],
    fastedge: ['check', 'update', 'rollback', 'remove'],
    azion: ['add', 'update', 'rollback', 'backup', 'restore'],
    wasmer: ['update'],
  }).flatMap(([edge, verbs]) => verbs.map(verb => ['site', verb, 'demo', '--edge', edge,
    ...(verb === 'remove' ? ['--keep-data'] : []),
    ...(edge === 'azion' && ['update', 'rollback', 'backup'].includes(verb) ? ['extra'] : []), '--json'])),
  // bunny and bunny-jobs
  ['bunny'], ['bunny', '--help'], ['bunny', 'bogus'], ['bunny', 'add'], ['bunny', 'add', 'run-dir'], ['bunny', 'add', '--kind', 'sqlite', 'run-dir'],
  ['bunny', 'add', '--kind=sqlite', 'run-dir'], ['bunny', 'add', '--unknown-flag', 'run-dir'], ['bunny', 'remove'], ['bunny', 'remove', 'run-dir'],
  ['bunny', 'remove', 'run-dir', '--keep-data', '--delete-data'], ['bunny', 'backup', 'run-dir'],
  // with a key file, so the exactly-one refusal is reached (the case above stops earlier, at the missing key file)
  ['bunny', 'remove', 'run-dir', '--bunny-key-file', 'key', '--keep-data', '--delete-data'], ['bunny', 'remove', 'run-dir', '--bunny-key-file', 'key'],
  ['bunny-jobs'], ['bunny-jobs', '--help'], ['bunny-jobs', 'bogus'], ['bunny-jobs', 'start'], ['bunny-jobs', 'check'], ['bunny-jobs', 'stop'], ['bunny-jobs', 'start', '--ledger'],
  // azion
  ['azion'], ['azion', '--help'], ['azion', 'bogus'], ['azion', 'setup'], ['azion', 'setup', 'run-dir'], ['azion', 'build'], ['azion', 'backup'], ['azion', 'restore'],
  ['azion', 'check'], ['azion', 'rollback'], ['azion', 'remove'], ['azion', 'remove', 'run-dir'], ['azion', 'remove', 'run-dir', '--keep-data'],
  // fastedge
  ['fastedge'], ['fastedge', '--help'], ['fastedge', 'bogus'], ['fastedge', 'add'], ['fastedge', 'add', 'run-dir'], ['fastedge', 'check'], ['fastedge', 'rollback'], ['fastedge', 'remove'],
  // wasmer
  ['wasmer'], ['wasmer', '--help'], ['wasmer', 'bogus'], ['wasmer', 'add'], ['wasmer', 'add', 'run-dir'], ['wasmer', 'resume'], ['wasmer', 'backup'], ['wasmer', 'restore'],
  ['wasmer', 'remove'], ['wasmer', 'remove', 'run-dir'],
  // a repeated option, and an empty value: the repeat refusal
  ['wasmer', 'add', 'run-dir', '--owner', 'a', '--owner', 'b'], ['wasmer', 'add', 'run-dir', '--owner', ''],
  // remove (pagefeather#3156): the one rule on every edge. Each case ends in a refusal BEFORE the first request or spawn.
  ['worker', 'remove', 'my-blog', '--delete-data', '--confirm', 'other'], ['worker', 'remove', 'my-blog', '--keep-data', '--delete-data', '--confirm', 'my-blog'],
  ['worker', 'remove', 'my-blog', '--confirm', 'my-blog'], ['worker', 'remove', 'my-blog', '--keep-data', '--confirm', 'my-blog'],
  ['worker', 'preview', 'remove', 'my-blog', '--delete-data'],
  ['wfp', 'site', 'remove', 'my-blog', '--delete-data'], ['wfp', 'site', 'remove', 'my-blog', '--delete-data', '--confirm', 'other'],
  ['wfp', 'site', 'remove', 'my-blog', '--keep-data', '--delete-data', '--confirm', 'my-blog'], ['wfp', 'site', 'remove', 'my-blog', '--confirm', 'my-blog'],
  ['wfp', 'site', 'remove', 'my-blog', '--keep-database', '--delete-data'], ['wfp', 'site', 'remove', 'my-blog', '--keep-database', '--confirm', 'my-blog'],
  ['bunny', 'remove', 'run-dir', '--bunny-key-file', 'key', '--delete-data'], ['bunny', 'remove', 'run-dir', '--bunny-key-file', 'key', '--delete-data', '--confirm', 'other'],
  ['bunny', 'remove', 'run-dir', '--bunny-key-file', 'key', '--keep-data', '--confirm', 'run-dir'],
  ['azion', 'remove', 'run-dir', '--delete-data'], ['azion', 'remove', 'run-dir', '--keep-data', '--delete-data'], ['azion', 'remove', 'run-dir', '--keep-data', '--confirm', 'run-dir'],
  ['fastedge', 'remove', 'run-dir', '--delete-data'], ['fastedge', 'remove', 'run-dir', '--keep-data', '--delete-data'], ['fastedge', 'remove', 'run-dir', '--confirm', 'run-dir'],
  ['wasmer', 'remove', 'run-dir', '--delete-data'], ['wasmer', 'remove', 'run-dir', '--discard-database'], ['wasmer', 'remove', 'run-dir', '--keep-data'],
  ['wasmer', 'remove', 'run-dir', '--keep-data', '--delete-data', '--confirm', 'a/b'], ['wasmer', 'remove', 'run-dir', '--keep-data', '--discard-database', '--confirm', 'a/b'],
  ['wasmer', 'remove', 'run-dir', '--keep-data', '--discard-uploads', '--confirm', 'a/b'],
  ['fastedge', 'remove', 'run-dir'], ['fastedge', 'remove', 'run-dir', '--keep-data'], ['bunny', 'remove', '/', '--bunny-key-file', 'key', '--delete-data', '--confirm', 'x'],
  // preflight
  ['preflight'], ['preflight', '--help'], ['preflight', 'bogus'], ['preflight', 'worker'], ['preflight', 'worker', 'add', 'my-blog'],
  ['preflight', 'worker', 'list'], ['preflight', 'wfp', 'site', 'list'], ['preflight', 'wfp', 'setup'],
  // the new grammar (pagefeather#3157): usage, refusals and the exit codes of the machine contract
  ['site', 'bogus'], ['site', 'add', 'Bad_Name'], ['site', 'add', 'my-blog', '--edge', 'nowhere'],
  ['site', 'add', 'my-blog', '--db', 'mysql'], ['site', 'add', 'my-blog', '--db', 'mysql', '--attach', 'x', '--create', 'planetscale'],
  ['site', 'add', 'my-blog', '--kind', 'wp'], ['site', 'add', 'my-blog'], ['site', 'add', 'my-blog', '--json'], ['site', 'add', 'my-blog', '--edge', 'cloudflare-wfp'],
  ['site', 'add', 'my-blog', '--edge', 'bunny', '--preflight'], ['site', 'jobs', 'start', 'my-blog'], ['site', 'status', 'my-blog', '--edge', 'bunny'],
  ['site', 'list'], ['site', 'list', '--edge', 'bunny'], ['site', 'list', '--edge', 'bunny', '--json'], ['site', 'remove', 'my-blog', '--delete-data'],
  // pagefeather#3305: one help per verb, short errors, and a near miss
  ['site', 'add', '--help'], ['site', 'add', '--edge', 'cloudflare', '--help'], ['site', 'remove', '--help'], ['site', 'status', '--help'], ['site', 'check', '--help'],
  ['site', 'jobs', '--help'], ['site', 'add', '--bogus', 'x'], ['site', 'sit', 'x'], ['site', 'chek', 'x'], ['sit'], ['--bogus'],
  ['db'], ['db', '--help'], ['db', 'create', 'external'], ['db', 'attach', 'external', '--preflight'], ['db', 'create', 'planetscale'],
  ['edge'], ['edge', '--help'], ['edge', 'setup'], ['edge', 'setup', '--edge', 'azion'], ['edge', 'teardown', '--edge', 'bunny'], ['edge', 'setup', '--edge', 'cloudflare-wfp'],
  ['auth', 'cloudflare'], ['auth', 'cloudflare', 'bogus'], ['auth', 'azure', '--help'], ['auth', 'azure', 'status', '--profile', 'demo'], ['auth', 'cloudflare', 'status', '--profile', 'bad name'],
  ['setup', '--zone-name', 'z'], ['teardown', '--zone-name', 'z'],
  // every alias row (design section 4): the old spelling runs as the new one and prints one note
  ['worker', 'add', 'my-blog', '--kind', 'a', '--hyperdrive', 'hd', '--placement', 'aws:us-east-1'], ['worker', 'add', 'my-blog', '--kind', 'a', '--planetscale'],
  ['worker', 'remove', 'my-blog', '--delete-data', '--confirm', 'my-blog'],
  ['wfp', 'site', 'add', 'my-blog', '--kind', 'a', '--hyperdrive', 'hd'], ['wfp', 'site', 'remove', 'my-blog', '--keep-database'], ['wfp', 'setup', '--zone-name', 'z'],
  ['onboard', 'external', '--name', 'n'], ['onboard', 'planetscale', '--name', 'n'],
  ['bunny', 'add', '--kind', 'sqlite', 'my-blog', '--assets', 'a'], ['bunny-jobs', 'start', '--ledger', 'my-blog/run.json'],
  ['wasmer', 'remove', 'my-blog', '--confirm', 'o/a', '--discard-database'],
];

const tmpHome = mkdtempSync(join(tmpdir(), 'pf-golden-'));
const emptyPath = join(tmpHome, 'empty-path');
const env = { HOME: tmpHome, PATH: emptyPath };
const cwd0 = process.cwd();
process.chdir(tmpHome); // a record or a lock, if a case ever wrote one, lands here and not in the checkout

// The two guards. A call is recorded under the case that made it, then thrown, so the case also shows a refusal-shaped result.
let current = null;
const live = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (u) => { live.push(`${current}: fetch ${String(u).slice(0, 60)}`); throw new Error('network call refused by the golden test'); };
const realCp = { ...childProcess };
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  childProcess[name] = (...a) => { if (name === 'spawnSync' && a[0] === 'ps' && a[1]?.[0] === '-o' && a[1]?.[1] === 'lstart=' && a[1]?.[2] === '-p' && a[1]?.length === 4 && /^\d+$/.test(a[1][3])) return realCp.spawnSync(...a); /* the site lock reads a start time with ps (#3250); not an edge call */ live.push(`${current}: ${name} ${String(a[0]).slice(0, 60)}`); throw new Error('spawn refused by the golden test'); };
}
syncBuiltinESMExports();

process.env.CF_RETRY_BASE_S = '0';
const shell = await imp('bin/shell.mjs');
const version = shell.version();

const norm = (s) => s.split(realpathSync(tmpHome)).join('<HOME>').split(tmpHome).join('<HOME>').split(pkgRoot).join('<REPO>').split(repoRoot).join('<REPO>').split(KEYISH).join('<KEY-SHAPED>');
// Only the version display in top-level help and --version is variable.
// Fixed removal dates and version-shaped arguments remain part of the record.
const normOutput = (argv, text) => {
  const lines = text.split('\n');
  const cmd = argv[0];
  if ((cmd === undefined || ['--help', '-h', 'help'].includes(cmd)) && lines[0] === `pagefeather ${version}`) {
    lines[0] = 'pagefeather <VERSION>';
  } else if (['--version', '-v'].includes(cmd) && lines[0] === version) {
    lines[0] = '<VERSION>';
  }
  return norm(lines.join('\n'));
};
const cases = [];
let echoed = false;
for (const argv of CORPUS) {
  const o = [], e = [];
  current = JSON.stringify(argv);
  const realLog = console.log;
  console.log = (...a) => o.push(a.join(' '));
  let code;
  try { code = await shell.run(argv, env, { out: (m) => o.push(m), err: (m) => e.push(m) }); } finally { console.log = realLog; }
  if ((o.join('\n') + e.join('\n')).includes(KEYISH)) echoed = true;
  cases.push(`=== ${norm(current)}\ncode: ${code}\n--- out\n${normOutput(argv, o.join('\n'))}\n--- err\n${norm(e.join('\n'))}\n`);
}
current = null;
process.chdir(cwd0);
Object.assign(childProcess, realCp);
syncBuiltinESMExports();
globalThis.fetch = realFetch;
rmSync(tmpHome, { recursive: true, force: true });

const actual = HEADER + cases.join('\n');
ok('the corpus reaches no network call and no spawn', live.length === 0, live.join('; '));
ok('the corpus has no duplicate argv', new Set(CORPUS.map((a) => JSON.stringify(a))).size === CORPUS.length);
ok('the secret-shaped word is refused and never echoed', !echoed && /secret value is on the command line/.test(actual));
// pagefeather#3306: nothing a user reads holds an issue number, a sprint name or a repo-only path.
{
  const leaks = actual.split('\n').filter((l) => !l.startsWith('#') && /#\d{3,5}\b|\b[a-z]{2}\d{4}\b|\b(deploy|docs|tests|tools|research|management)\/[A-Za-z]|rockenhaus/.test(l));
  ok('the golden record holds no issue number, sprint name or repo-only path', leaks.length === 0, leaks.slice(0, 3).map((l) => l.slice(0, 300)).join(' | '));
}
if (process.env.PF_GOLDEN_REGENERATE) {
  writeFileSync(FIXTURE, actual);
  console.log(`regenerated ${FIXTURE} (${CORPUS.length} cases). Review the diff before you commit it.`);
} else {
  let want = '';
  try { want = readFileSync(FIXTURE, 'utf8'); } catch { /* reported below */ }
  const a = actual.split('\n'), w = want.split('\n');
  let first = -1;
  for (let i = 0; i < Math.max(a.length, w.length); i++) if (a[i] !== w[i]) { first = i; break; }
  ok('the command surface equals tests/package/cli-golden.txt', first === -1,
    `first difference at line ${first + 1}: want ${JSON.stringify(w[first])}, got ${JSON.stringify(a[first])}. Intended? PF_GOLDEN_REGENERATE=1, then review the diff.`);
}
done();
