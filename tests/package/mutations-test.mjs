// Every security check of the package shell is shown to fail (pagefeather#2003). For each check: a copy of the package, one
// edit that removes or breaks the check, and the test that guards it must turn RED (a FAIL line, exit 1). Each edit is asserted
// to have matched (so the mutation really loaded), and an unmutated copy of each test run must be GREEN (the instrument can
// say both). The real tree is never edited.
import { mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync, copyFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { copyPackage, repoRoot, harness } from './lib.mjs';

const { ok, done } = harness();
const T = (f) => join(repoRoot, 'tests', 'package', f);
const testRun = (file, copy) => spawnSync(process.execPath, [T(file)], { encoding: 'utf8', env: { PATH: process.env.PATH, PKG_ROOT: copy, PACK_ROOT: copy } });

// edits: [[file, from, to]]. extra(copy): optional planted files.
function mutant(label, file, edits, extra) {
  const copy = mkdtempSync(join(tmpdir(), 'pf-mut-'));
  try {
    copyPackage(repoRoot, copy);
    for (const [f, from, to] of edits) {
      const p = join(copy, f); const s = readFileSync(p, 'utf8');
      if (!s.includes(from)) { ok(`${label}: the edit matched (the mutation loaded)`, false, `${f} has no ${JSON.stringify(from)}`); return; }
      writeFileSync(p, s.replace(from, to));
    }
    if (extra) extra(copy);
    const r = testRun(file, copy);
    ok(`${label}: ${file} goes RED`, r.status !== 0 && /^FAIL /m.test(r.stdout), `status ${r.status}; ${(r.stdout + r.stderr).slice(-300)}`);
  } finally { rmSync(copy, { recursive: true, force: true }); }
}
const plant = (rel, from = null) => (copy) => { mkdirSync(dirname(join(copy, rel)), { recursive: true }); if (from) copyFileSync(join(repoRoot, from), join(copy, rel)); else writeFileSync(join(copy, rel), 'PLANTED=1\n'); };
const addFile = (rel) => ['package.json', '    "bin/pagefeather.mjs",', `    "bin/pagefeather.mjs",\n    "${rel}",`];

// Controls: the unmutated copy is green for each test.
for (const f of ['pack-files-test.mjs', 'shell-test.mjs', 'main-guard-test.mjs']) {
  const copy = mkdtempSync(join(tmpdir(), 'pf-ctl-'));
  try { copyPackage(repoRoot, copy); const r = testRun(f, copy); ok(`control: ${f} is green on an unmutated copy`, r.status === 0, (r.stdout + r.stderr).slice(-300)); }
  finally { rmSync(copy, { recursive: true, force: true }); }
}

// ernst #2020: the bin hands setup and teardown scrubbed sinks
mutant('the bin passes raw sinks to setup and teardown', 'shell-test.mjs', [['bin/shell.mjs', 'out: (m) => out(scrubText(m, env)), err: (m) => err(scrubText(m, env))', 'out, err']]);

// TM-NP1209-8: the exact list
mutant('an injected .env', 'pack-files-test.mjs', [addFile('.env')], plant('.env'));
mutant('an injected deploy/provision/wrangler.toml (the reference account ids)', 'pack-files-test.mjs', [addFile('deploy/provision/wrangler.toml')], plant('deploy/provision/wrangler.toml', 'deploy/provision/wrangler.toml'));
mutant('an injected deploy/provision/wrangler.demo.toml', 'pack-files-test.mjs', [addFile('deploy/provision/wrangler.demo.toml')], plant('deploy/provision/wrangler.demo.toml', 'deploy/provision/wrangler.demo.toml'));
mutant('an injected tests/ file', 'pack-files-test.mjs', [addFile('tests/x-test.mjs')], plant('tests/x-test.mjs'));
// #2078: a shipped module that imports a file the package does not ship (the retry helpers of deploy/lib do not ship).
mutant('a shipped module imports an unshipped deploy/lib file', 'pack-files-test.mjs', [['deploy/provision/cf.mjs', "export const CF_API = ", "import { x } from '../lib/cf-retry.mjs';\nexport const CF_API = "]]);
mutant('an injected harmless-named file (not on the golden list)', 'pack-files-test.mjs', [addFile('deploy/provision/extra.mjs')], plant('deploy/provision/extra.mjs'));
mutant('a folder entry in files (ships what is under it)', 'pack-files-test.mjs', [['package.json', '    "bin/pagefeather.mjs",', '    "bin/pagefeather.mjs",\n    "deploy/onboard",']]);
mutant('a file dropped from files', 'pack-files-test.mjs', [['package.json', '    "deploy/provision/scrub.mjs",\n', '']]);
mutant('a postinstall script', 'pack-files-test.mjs', [['package.json', '  "type": "module",', '  "type": "module",\n  "scripts": { "postinstall": "node x.mjs" },']]);
mutant('a dependency', 'pack-files-test.mjs', [['package.json', '  "type": "module",', '  "type": "module",\n  "dependencies": { "left-pad": "1.3.0" },']]);
mutant('a version that differs from VERSION', 'pack-files-test.mjs', [['package.json', /"version": "([^"]+)"/.exec(readFileSync(join(repoRoot, 'package.json'), 'utf8'))[0], '"version": "9.9.9"']]);

// TM-NP1209-17: the one catch with the scrub; no secret on argv
mutant('the bin catch no longer scrubs', 'shell-test.mjs', [['bin/shell.mjs', 'err(`error: ${scrubError(e, env)}`)', 'err(`error: ${e && e.message}`)']]);
mutant('the secret-on-argv guard is off', 'shell-test.mjs', [['bin/shell.mjs', 'return argv.some(', 'return false && argv.some(']]);
mutant('cli.mjs run directly no longer scrubs', 'main-guard-test.mjs', [['deploy/provision/cli.mjs', "scrubError(e, process.env)", 'e.message']]);
mutant('onboard.mjs run directly no longer scrubs', 'main-guard-test.mjs', [['deploy/onboard/onboard.mjs', 'export const describeError = scrubError;', 'export const describeError = (e) => String((e && e.message) || e);']]);
mutant('the scrub forgets the PlanetScale token id (and the pattern is off)', 'shell-test.mjs', [['deploy/provision/scrub.mjs', "'PLANETSCALE_SERVICE_TOKEN_ID',", ''], ['deploy/provision/scrub.mjs', 'export const CREDENTIAL_NAME_RE = /(TOKEN|PASSWORD|SECRET|_KEY|_PAT|CREDENTIAL)(_|$)/i;', 'export const CREDENTIAL_NAME_RE = /(?!)/;']]);

mutant('the bin drops a numeric return of a subcommand main', 'shell-test.mjs', [['bin/shell.mjs', 'return exitCodeOf(code);', 'return 0;']]);

// The class scrub: a credential-shaped NAME, not only the fixed list
mutant('the name pattern is dropped, the list kept', 'shell-test.mjs', [['deploy/provision/scrub.mjs', 'export const CREDENTIAL_NAME_RE = /(TOKEN|PASSWORD|SECRET|_KEY|_PAT|CREDENTIAL)(_|$)/i;', 'export const CREDENTIAL_NAME_RE = /(?!)/;']]);
mutant('MYSQL_PASSWORD is dropped from the list (and the pattern is off)', 'shell-test.mjs', [['deploy/provision/scrub.mjs', 'export const CREDENTIAL_NAME_RE = /(TOKEN|PASSWORD|SECRET|_KEY|_PAT|CREDENTIAL)(_|$)/i;', 'export const CREDENTIAL_NAME_RE = /(?!)/;'], ['deploy/provision/scrub.mjs', "'MYSQL_PASSWORD', ", '']]);
mutant('the URL password decode is not guarded (a bad escape throws)', 'shell-test.mjs', [['deploy/provision/scrub.mjs', 'try { add(decodeURIComponent(m[2]), classMinLen); } catch { /* a bad percent escape: the raw form is already added */ }', 'add(decodeURIComponent(m[2]), classMinLen);']]);
mutant('the password inside a URL with userinfo is not scrubbed', 'shell-test.mjs', [['deploy/provision/scrub.mjs', 'add(m[2], classMinLen); try { add(decodeURIComponent(m[2]), classMinLen); } catch { /* a bad percent escape: the raw form is already added */ }', '']]);
mutant('the pscale token shape is dropped from the argv guard', 'shell-test.mjs', [['bin/shell.mjs', '|pscale_(tkn|pw)_[A-Za-z0-9_.-]{20,}/;', '/;']]);
mutant('the argv guard runs after the unknown-command text', 'shell-test.mjs', [['bin/shell.mjs', '    if (secretOnArgv(argv, env)) throw new Error(SECRET_ARGV_MSG);\n', ''], ['bin/shell.mjs', '    if (!sub) throw new Error(', '    if (!sub && !secretOnArgv(argv, env)) throw new Error(']]);
mutant('exit codes outside 1 to 255 become 0 again', 'shell-test.mjs', [['bin/shell.mjs', 'Number.isInteger(v) && v >= 1 && v <= 255 ? v : 1', 'Number.isInteger(v) && v > 0 ? v : 0']]);
mutant('the Node 22 check is removed from the bin', 'shell-test.mjs', [['bin/pagefeather.mjs', 'if (!(major >= 22)) {', 'if (false) {']]);
mutant('the onboard block loses PS_DIRECT_HOST', 'shell-test.mjs', [['deploy/onboard/onboard.mjs', "'PS_DIRECT_HOST', ", '']]);
mutant('the site block loses A_MAIN', 'shell-test.mjs', [['deploy/provision/effective.mjs', "'A_MAIN', ", '']]);

mutant('the token shape check goes back to the polynomial regex trim', 'shell-test.mjs', [['deploy/provision/cf.mjs', 'const isEdgeWs =', 'const trimOld = (t) => t.replace(/^[ \\t\\r\\n]+|[ \\t\\r\\n]+$/g, \'\');\nconst isEdgeWs ='], ['deploy/provision/cf.mjs', '/^[\\x21-\\x7e]+$/.test(trimEdgeWs(t))', '/^[\\x21-\\x7e]+$/.test(trimOld(t))']]);

mutant('a failed name read fails the command', 'shell-test.mjs', [['deploy/provision/effective.mjs', '  } catch { return null; }', '  } catch (e) { throw e; }']]);

mutant('the account name read is fatal in main (printEffective throws when it is not read)', 'shell-test.mjs', [['deploy/provision/effective.mjs', "  const zoneId = env.WFP_SAAS_ZONE_ID || '';", "  if (ctx.acct && !acctName) throw new Error('account name not read');\n  const zoneId = env.WFP_SAAS_ZONE_ID || '';"]]);

// TM-NP1209-23: planetscale and external only
mutant('onboard accepts azure and vultr through the bin', 'shell-test.mjs', [['bin/shell.mjs', "['planetscale', 'external'];", "['planetscale', 'external', 'azure', 'vultr'];"]]);

// TM-NP1209-24: the effective settings before the first write
mutant('site remove prints no effective settings', 'shell-test.mjs', [['deploy/provision/cli.mjs', "await effective(env); await removeCommand", 'await removeCommand']]);
mutant('site update prints no effective settings', 'shell-test.mjs', [['deploy/provision/cli.mjs', "await effective(env); await updateCommand", 'await updateCommand']]);
mutant('site hostname add prints no effective settings', 'shell-test.mjs', [['deploy/provision/cli.mjs', "await effective(env); } await hostnameCommand", '} await hostnameCommand']]);
mutant('site add prints no effective settings', 'shell-test.mjs', [['deploy/provision/cli.mjs', "  await effective(env);\n  if (parsed.kind", '  if (parsed.kind']]);
mutant('site add prints them only AFTER the first write', 'shell-test.mjs', [['deploy/provision/cli.mjs', "  await effective(env);\n  if (parsed.kind === 'a') { const k = await resolveCliKindA(ctx, parsed, env); parsed.provider = k.provider; parsed.placement = k.placement; } // #1722, #1766\n  const { exitCode } = await addCommand(ctx, parsed, env, { fetched });", "  if (parsed.kind === 'a') { const k = await resolveCliKindA(ctx, parsed, env); parsed.provider = k.provider; parsed.placement = k.placement; } // #1722, #1766\n  const { exitCode } = await addCommand(ctx, parsed, env, { fetched });\n  await effective(env);"]]);
mutant('the block prints an override VALUE', 'shell-test.mjs', [['deploy/provision/effective.mjs', "overridesSet(env).join(' ')", "overridesSet(env).map((k) => `${k}=${env[k]}`).join(' ')"]]);

// #1733 T2: the main guard
mutant('the old main guard (url equals file://argv1)', 'main-guard-test.mjs', [['deploy/provision/is-main.mjs', 'return realpathSync(argv1) === realpathSync(fileURLToPath(metaUrl));', 'return metaUrl === `file://${argv1}`;']]);

done();
