// cli.mjs and onboard.mjs run when started as the program, from a path with a space and through a symlink
// (pagefeather#1733 T2). The old test, import.meta.url === `file://${argv[1]}`, made both do nothing and exit 0 there.
// Run as the bin the way npx lays it out too (node_modules/.bin/pagefeather is a symlink).
import { mkdtempSync, mkdirSync, symlinkSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { copyPackage, pkgRoot, repoRoot, harness } from './lib.mjs';

const { ok, done } = harness();
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'pf-guard-')));
try {
  // Layouts: where the program file is, as the operator types it.
  const plain = join(tmp, 'plain'); copyPackage(pkgRoot, plain);
  const spaced = join(tmp, 'sp ace', 'my pagefeather'); copyPackage(pkgRoot, spaced);
  const real = join(tmp, 'real'); copyPackage(pkgRoot, real);
  symlinkSync(real, join(tmp, 'linkdir'));
  mkdirSync(join(tmp, 'a b'));
  const fileLinks = {};
  for (const [name, rel] of [['cli', 'deploy/provision/cli.mjs'], ['onboard', 'deploy/onboard/onboard.mjs']]) {
    symlinkSync(join(real, rel), join(tmp, `link-${name}.mjs`));
    symlinkSync(join(real, rel), join(tmp, 'a b', `link ${name}.mjs`));
    fileLinks[name] = { file: join(tmp, `link-${name}.mjs`), spacedFile: join(tmp, 'a b', `link ${name}.mjs`) };
  }
  const layouts = (name, rel) => [
    ['a plain path', join(plain, rel)],
    ['a path with a space', join(spaced, rel)],
    ['a symlink to the file', fileLinks[name].file],
    ['a symlink to the folder', join(tmp, 'linkdir', rel)],
    ['a spaced path to a symlink', fileLinks[name].spacedFile],
  ];
  const run = (file, args, env = {}) => spawnSync(process.execPath, [file, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });

  for (const [name, rel, usage] of [['cli.mjs', 'deploy/provision/cli.mjs', /usage: site add/], ['onboard.mjs', 'deploy/onboard/onboard.mjs', /usage: onboard/]]) {
    for (const [label, file] of layouts(name.replace('.mjs', ''), rel)) {
      const r = run(file, []);
      ok(`${name} from ${label} runs: usage on stderr, exit 2 (a usage refusal, pagefeather#3207) for site add and for onboard (a refusal, #2301) (it did nothing and exited 0 before)`, r.status === 2 && usage.test(r.stderr), `status ${r.status} stderr ${r.stderr}`);
    }
  }
  // The error door of each entry point scrubs a token it is handed back (a flag that echoes it).
  const c = run(join(spaced, 'deploy/provision/cli.mjs'), ['add', '--kind', 'wp', 'x', '--tokval'], { CLOUDFLARE_API_TOKEN: 'tokval' });
  ok('cli.mjs run directly scrubs the token out of its error', c.status === 2 && /unknown flag/.test(c.stderr) && !c.stderr.includes('tokval') && /\[hidden\]/.test(c.stderr), c.stderr);
  const o = run(join(spaced, 'deploy/onboard/onboard.mjs'), ['planetscale', '--tokval'], { CLOUDFLARE_API_TOKEN: 'tokval' });
  ok('onboard.mjs run directly scrubs the token out of its error', o.status === 1 && /unknown option/.test(o.stderr) && !o.stderr.includes('tokval'), o.stderr);

  // pagefeather#3250 D-3: onboard has no --json; the program door refuses it, it does not answer with an envelope.
  const oj = run(join(spaced, 'deploy/onboard/onboard.mjs'), ['azure', '--json']);
  ok('onboard.mjs run directly refuses --json: exit 2, a plain message on stderr, nothing on stdout', oj.status === 2 && /no --json/.test(oj.stderr) && /Nothing was run/.test(oj.stderr) && oj.stdout === '', `${oj.status} ${oj.stderr} ${oj.stdout}`);

  // The bin, laid out as npx lays it out: node_modules/.bin/pagefeather is a symlink to the package's bin file.
  const proj = join(tmp, 'npx dir', 'node_modules');
  copyPackage(pkgRoot, join(proj, 'pagefeather'));
  mkdirSync(join(proj, '.bin'));
  symlinkSync('../pagefeather/bin/pagefeather.mjs', join(proj, '.bin', 'pagefeather'));
  const viaNode = run(join(proj, '.bin', 'pagefeather'), ['--version']);
  ok('the bin through the .bin symlink, in a spaced path, prints the version', viaNode.status === 0 && /^\d+\.\d+\.\d+/.test(viaNode.stdout), viaNode.stderr);
  const viaSite = run(join(proj, '.bin', 'pagefeather'), ['wfp', 'site']);
  ok('the bin through the .bin symlink: `wfp site` prints the usage and exits 2, never silence with exit 0', viaSite.status === 2 && /usage: site add/.test(viaSite.stderr), `${viaSite.status} ${viaSite.stderr}`);
  const direct = spawnSync(join(proj, '.bin', 'pagefeather'), ['wfp', 'site', '--help'], { encoding: 'utf8' });
  ok('the bin run as a program (its shebang) through the symlink works', direct.status === 0 && /site add/.test(direct.stdout), `${direct.status} ${direct.stderr}`);

  // #5269: other entry points, started through a linked checkout. Each one must say what it says on the plain path.
  // No arguments and an environment with only PATH, so each stops at its usage or its first refusal.
  const checkout = join(tmp, 'checkout');
  symlinkSync(repoRoot, checkout);
  for (const rel of ['deploy/provision/wrangler-toml.mjs', 'deploy/release/oneclick-pins.mjs', 'deploy/oneclick-live/live.mjs',
    'deploy/oneclick/scripts/ensure-namespace.mjs', 'management/race/cli.mjs', 'tools/mysql-l3/build.mjs',
    'engine/tools/gd-freetype-smoke.mjs', 'tests/package/mutants-static-check.mjs']) {
    const plainRun = run(join(repoRoot, rel), []);
    const linked = run(join(checkout, rel), []);
    const said = (r) => r.stdout.length + r.stderr.length > 0;
    ok(`${rel} through a linked checkout runs as it does on the plain path`,
      said(plainRun) && said(linked) && linked.status === plainRun.status, `plain ${plainRun.status}, linked ${linked.status} stderr ${linked.stderr}`);
  }

  // The two scripts that compare the paths themselves: a link kept by node, and an argv[1] that is not a file.
  for (const rel of ['deploy/oneclick/scripts/ensure-namespace.mjs', 'engine/tools/gd-freetype-smoke.mjs']) {
    const plainRun = run(join(repoRoot, rel), []);
    const kept = spawnSync(process.execPath, ['--preserve-symlinks-main', join(checkout, rel)], { encoding: 'utf8', env: { PATH: process.env.PATH } });
    ok(`${rel} through a linked checkout with --preserve-symlinks-main runs as on the plain path`,
      kept.stderr.length + kept.stdout.length > 0 && kept.status === plainRun.status, `plain ${plainRun.status}, kept ${kept.status} stderr ${kept.stderr}`);
    const imported = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(join(repoRoot, rel)).href)});`, 'word'], { encoding: 'utf8', env: { PATH: process.env.PATH } });
    ok(`${rel} imported while argv[1] is not a file: no throw, nothing run`, imported.status === 0 && imported.stdout + imported.stderr === '', `${imported.status} ${imported.stderr}`);
  }
} finally { rmSync(tmp, { recursive: true, force: true }); }
done();
