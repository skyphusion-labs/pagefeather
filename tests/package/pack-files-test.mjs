// The tarball is an exact file list (np1209, ernst TM-NP1209-8; pagefeather#2003).
//
// `npm pack --dry-run --json` is compared to tests/package/golden-files.txt, path for path. A deny list alone is not the
// gate: a `files` entry that names a folder would ship its tests and configs. Both run: the exact list, and a deny
// pattern over every path (so a wrong golden edit still fails on a name that must never ship).
// package.json must have no lifecycle script and no dependency of any kind.
//
// PACK_ROOT (default: the repository root) is the package folder to check. tests/package/mutations-test.mjs points it at a
// copy with a planted file, to prove this test goes red.
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(process.env.PACK_ROOT || join(here, '..', '..'));
const golden = readFileSync(join(here, 'golden-files.txt'), 'utf8').split('\n').filter(Boolean);

// Names that must never ship, whatever the golden list says.
export const DENY = [
  [/tfstate/i, 'tfstate'], [/(^|\/)\.env/i, '.env'], [/\.token$/i, '*.token'], [/credentials/i, 'credentials'],
  [/results/i, 'results'], [/research/i, 'research'], [/spikes/i, 'spikes'], [/live-sites/i, 'live-sites'],
  [/(^|\/)tests?\//i, 'tests'], [/-test\.m?js$/i, 'a test file'], [/wrangler(\.demo)?\.toml$/i, 'wrangler.toml'],
  [/demo-sites/i, 'demo-sites'], [/\.(pem|key)$/i, 'a key file'],
];
const LIFECYCLE = ['preinstall', 'install', 'postinstall', 'prepare', 'prepack', 'postpack', 'prepublish', 'prepublishOnly', 'publish', 'postpublish'];
const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'bundledDependencies', 'bundleDependencies'];

let pass = 0, fail = 0;
const ok = (n, c, why = '') => { if (c) { pass++; console.log('PASS', n); } else { fail++; console.log('FAIL', n, why); } };

const raw = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const paths = JSON.parse(raw)[0].files.map((f) => f.path).sort();

const extra = paths.filter((p) => !golden.includes(p));
const missing = golden.filter((p) => !paths.includes(p));
ok('the tarball holds exactly the golden file list: nothing extra', extra.length === 0, `NOT IN THE GOLDEN LIST: ${extra.join(' ')}`);
ok('the tarball holds exactly the golden file list: nothing missing', missing.length === 0, `MISSING FROM THE TARBALL: ${missing.join(' ')}`);
for (const [re, label] of DENY) {
  const hit = paths.filter((p) => re.test(p));
  ok(`no shipped path matches ${label}`, hit.length === 0, `MATCHED: ${hit.join(' ')}`);
}
ok('the golden list itself names none of the denied names', golden.every((p) => DENY.every(([re]) => !re.test(p))));
ok('the golden list is sorted and has no duplicate', golden.every((p, i) => i === 0 || golden[i - 1] < p));

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const lifecycle = Object.keys(pkg.scripts || {}).filter((k) => LIFECYCLE.includes(k) || /^(pre|post)/.test(k));
ok('package.json has no install, prepare, prepack or postpack script', lifecycle.length === 0, lifecycle.join(' '));
ok('package.json has no script at all', pkg.scripts === undefined);
const deps = DEP_FIELDS.filter((k) => pkg[k] !== undefined);
ok('package.json has no dependency of any kind', deps.length === 0, deps.join(' '));
ok('files is an exact list: no folder, no glob, no negation', Array.isArray(pkg.files) && pkg.files.length > 0 && pkg.files.every((f) => /^[A-Za-z0-9_./-]+\.[a-z]+$/.test(f) && !f.includes('..') && !f.startsWith('!')), JSON.stringify(pkg.files));
ok('every files entry is in the tarball', (pkg.files || []).every((f) => paths.includes(f)));
ok('the version equals VERSION', pkg.version === readFileSync(join(root, 'VERSION'), 'utf8').trim(), `${pkg.version} vs VERSION`);
ok('bin is pagefeather -> bin/pagefeather.mjs, shipped', pkg.bin && pkg.bin.pagefeather === 'bin/pagefeather.mjs' && pkg.bin['pagefeather-metadata'] === 'bin/command-metadata.mjs' && Object.keys(pkg.bin).length === 2 && paths.includes('bin/command-metadata.mjs') && paths.includes('bin/pagefeather.mjs'));
ok('engines.node is >=22, module type, GPL-2.0-or-later', pkg.engines && pkg.engines.node === '>=22' && pkg.type === 'module' && pkg.license === 'GPL-2.0-or-later');
ok('name is pagefeather', pkg.name === 'pagefeather' && !pkg.private);

// #2078: every relative import of a shipped module is itself shipped. The deploy scripts call the Cloudflare API through
// helpers in deploy/lib that the package does not ship; a shipped file that reached for one (or for any file outside the
// list) would pass the exact-list check and fail only on a user's npx run.
const REL = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|new URL\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g;
const reach = [];
for (const p of paths.filter((x) => /\.(m?js|cjs)$/.test(x))) {
  const src = readFileSync(join(root, p), 'utf8');
  for (const m of src.matchAll(REL)) {
    const target = join(dirname(p), m[1]).split('\\').join('/');
    if (m[1].endsWith('/')) continue; // a folder URL (bundle-fetch.mjs: the package root) is not a file import
    if (!paths.includes(target)) reach.push(`${p} -> ${m[1]}`);
  }
}
ok('every relative import of a shipped module is shipped (no reach into deploy/lib or any unshipped file)', reach.length === 0, `UNSHIPPED: ${reach.join(' ')}`);
ok('no shell or Python file ships (they need deploy/lib, which does not ship)', paths.every((x) => !/\.(sh|py)$/.test(x)), paths.filter((x) => /\.(sh|py)$/.test(x)).join(' '));

console.log(fail === 0 ? `all passed (${pass})` : `${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
