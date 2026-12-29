// Every security check of the package shell is shown to fail (pagefeather#2003). For each check: a copy of the package, one
// edit that removes or breaks the check, and the test that guards it must turn RED (a FAIL line, exit 1). Each edit is asserted
// to have matched (so the mutation really loaded), and an unmutated copy of each test run must be GREEN (the instrument can
// say both). The real tree is never edited.
import { mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync, copyFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { copyPackage, repoRoot, harness } from './lib.mjs';
import { replaceUnique } from './mutation-anchor.mjs';

const { ok, done } = harness();
// PF_MUTANTS_STATIC=1 (set by tests/package/mutants-static-check.mjs): import this file to read the mutant list, run nothing, exit nothing.
const ANCHORS_ONLY = process.argv.includes('--anchors-only');
const STATIC = ANCHORS_ONLY || process.env.PF_MUTANTS_STATIC === '1';
export const mutants = [];
// --only=<words> runs the mutants whose label holds these words, with no control run. For a check by hand.
const ONLY = process.argv.find((word) => word.startsWith('--only='))?.slice('--only='.length);
let ran = 0;
const T = (f) => join(repoRoot, 'tests', 'package', f);
// site-add-kill-test.mjs uses node:test, with TAP output. Each mutant of it names the tests that run (killMutant).
const KILL = 'site-add-kill-test.mjs';
let killTests = 'each write step|#4350|#4459|#4460|#4464'; // the control runs all of these
// pagefeather#3829: the packed CLI test is a node:test file too. Its route tests run alone here.
const PACKED = 'packed-machine-test.mjs';
const nodeOptions = (file) => (file === KILL ? ['--test-reporter=tap', `--test-name-pattern=${killTests}`]
  : file === PACKED ? ['--test-reporter=tap', '--test-name-pattern=database route'] : []);
const testRun = (file, copy, args = []) => spawnSync(process.execPath, [...nodeOptions(file), T(file), ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, PKG_ROOT: copy, PACK_ROOT: copy } });
const failed = (file) => (file === KILL || file === PACKED ? /^not ok \d+ - /m : /^FAIL /m);

// edits: [[file, from, to]]. extra(copy): optional planted files.
function mutant(label, file, edits, extra, expectedFailures = []) {
  mutants.push({ label, file, edits });
  if (STATIC || (ONLY && !label.includes(ONLY))) return;
  ran += 1;
  const copy = mkdtempSync(join(tmpdir(), 'pf-mut-'));
  try {
    copyPackage(repoRoot, copy);
    for (const [f, from, to] of edits) {
      const p = join(copy, f); const s = readFileSync(p, 'utf8');
      const replacement = replaceUnique(s, from, to);
      if (replacement.count !== 1) { ok(`${label}: the edit matched once (the mutation loaded)`, false, `${f} has ${replacement.count} matches for ${JSON.stringify(from)}`); return; }
      writeFileSync(p, replacement.text);
    }
    if (extra) extra(copy);
    const r = testRun(file, copy, file === 'standalone-test.mjs' ? ['--fail-fast'] : []);
    ok(`${label}: ${file} goes RED`, r.status !== 0 && failed(file).test(r.stdout)
      && expectedFailures.every((name) => r.stdout.split('\n').some((line) => line.startsWith('FAIL ' + name + ' '))), `status ${r.status}; ${(r.stdout + r.stderr).slice(-300)}`);
  } finally { rmSync(copy, { recursive: true, force: true }); }
}
const plant = (rel, from = null) => (copy) => { mkdirSync(dirname(join(copy, rel)), { recursive: true }); if (from) copyFileSync(join(repoRoot, from), join(copy, rel)); else writeFileSync(join(copy, rel), 'PLANTED=1\n'); };
const addFile = (rel) => ['package.json', '    "bin/pagefeather.mjs",', `    "bin/pagefeather.mjs",\n    "${rel}",`];

// Controls: the unmutated copy is green for each test.
for (const f of STATIC || ONLY ? [] : ['static-rule-test.mjs', 'recorded-db-test.mjs', 'site-grammar-test.mjs', 'exit-gaps-test.mjs', 'bunny-jobs-shell-test.mjs', 'pack-files-test.mjs', 'shell-test.mjs', 'main-guard-test.mjs', 'standalone-test.mjs', 'cli-golden-test.mjs', 'cli-docs-test.mjs', 'edge-adapter-test.mjs', 'remove-rule-test.mjs', 'site-add-made-test.mjs', 'resume-static-test.mjs', KILL, PACKED]) {
  const copy = mkdtempSync(join(tmpdir(), 'pf-ctl-'));
  try { copyPackage(repoRoot, copy); const r = testRun(f, copy); ok(`control: ${f} is green on an unmutated copy`, r.status === 0, (r.stdout + r.stderr).slice(-300)); }
  finally { rmSync(copy, { recursive: true, force: true }); }
}

// pagefeather#3154: the shell reads the one provider table, and wfp site reads --flag=value
mutant('aws is no longer marked inPackage in provider-caps.mjs', 'shell-test.mjs', [['deploy/provision/provider-caps.mjs', "['aws', Object.freeze({ sqlMode: '', triggers: true, inPackage: true })]", "['aws', Object.freeze({ sqlMode: '', triggers: true, inPackage: false })]"]]);
mutant('vultr is marked inPackage', 'shell-test.mjs', [['deploy/provision/provider-caps.mjs', "['vultr', Object.freeze({ sqlMode: '', triggers: true, inPackage: false })]", "['vultr', Object.freeze({ sqlMode: '', triggers: true, inPackage: true })]"]]);
mutant('wfp site no longer splits --flag=value', 'shell-test.mjs', [['deploy/provision/cli.mjs', "const eq = a.startsWith('--') ? a.indexOf('=') : -1;\n  if (eq > 0) {\n    inline", "const eq = -1;\n  if (eq > 0) {\n    inline"]]);

// pagefeather#3153: the command surface is frozen by a golden record, and the docs command lines are read against the dispatch
mutant('a changed refusal text of the dispatcher (golden record)', 'cli-golden-test.mjs', [['bin/shell.mjs', 'unknown command ${JSON', 'unknown cmd ${JSON']]);
mutant('a dropped subcommand (golden record)', 'cli-golden-test.mjs', [['bin/shell.mjs', "  wasmer: edgeCommand(", "  wasmer2: edgeCommand("]]);
mutant('a renamed subcommand that the docs name (docs command lines)', 'cli-docs-test.mjs', [['bin/shell.mjs', "  edge: {\n    about:", "  edge2: {\n    about:"]]);

// ernst #2020: the bin hands setup and teardown scrubbed sinks
mutant('the bin passes raw sinks to setup and teardown', 'shell-test.mjs', [['bin/shell.mjs', 'out(scrubText(m, env)); }, err: (m) => err(scrubText(m, env)) };', 'out(m); }, err: (m) => err(m) };']]);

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
mutant('onboard.mjs run directly no longer scrubs', 'main-guard-test.mjs', [['deploy/onboard/onboard.mjs', "m.run(['onboard', ...process.argv.slice(2)], process.env, { subcommands: door })", "m.run(['onboard', ...process.argv.slice(2)], {}, { subcommands: door })"]]);
mutant('the scrub forgets the PlanetScale token id (and the pattern is off)', 'shell-test.mjs', [['deploy/provision/scrub.mjs', "'PLANETSCALE_SERVICE_TOKEN_ID',", ''], ['deploy/provision/scrub.mjs', 'export const CREDENTIAL_NAME_RE = /(TOKEN|PASSWORD|SECRET|_KEY|_PAT|CREDENTIAL)(_|$)/i;', 'export const CREDENTIAL_NAME_RE = /(?!)/;']]);

mutant('the bin drops a numeric return of a subcommand main', 'shell-test.mjs', [['bin/shell.mjs', 'return exitCodeOf(code);', 'return 0;']]);

// The class scrub: a credential-shaped NAME, not only the fixed list
mutant('the name pattern is dropped, the list kept', 'shell-test.mjs', [['deploy/provision/scrub.mjs', 'export const CREDENTIAL_NAME_RE = /(TOKEN|PASSWORD|SECRET|_KEY|_PAT|CREDENTIAL)(_|$)/i;', 'export const CREDENTIAL_NAME_RE = /(?!)/;']]);
mutant('MYSQL_PASSWORD is dropped from the list (and the pattern is off)', 'shell-test.mjs', [['deploy/provision/scrub.mjs', 'export const CREDENTIAL_NAME_RE = /(TOKEN|PASSWORD|SECRET|_KEY|_PAT|CREDENTIAL)(_|$)/i;', 'export const CREDENTIAL_NAME_RE = /(?!)/;'], ['deploy/provision/scrub.mjs', "'MYSQL_PASSWORD', ", '']]);
mutant('the URL password decode is not guarded (a bad escape throws)', 'shell-test.mjs', [['deploy/provision/scrub.mjs', 'try { add(decodeURIComponent(m[2]), classMinLen); } catch { /* a bad percent escape: the raw form is already added */ }', 'add(decodeURIComponent(m[2]), classMinLen);']]);
mutant('the password inside a URL with userinfo is not scrubbed', 'shell-test.mjs', [['deploy/provision/scrub.mjs', 'add(m[2], classMinLen); try { add(decodeURIComponent(m[2]), classMinLen); } catch { /* a bad percent escape: the raw form is already added */ }', '']]);
mutant('the pscale token shape is dropped from the argv guard', 'shell-test.mjs', [['bin/shell.mjs', '|pscale_(tkn|pw)_[A-Za-z0-9_.-]{20,}/;', '/;']]);
mutant('the argv guard runs after the unknown-command text', 'shell-test.mjs', [['bin/shell.mjs', '    if (secretOnArgv(argv, env)) throw Object.assign(new Error(SECRET_ARGV_MSG), { exitCode: 2, [JSON_REASON]: SECRET_ARGV_MSG }); // a refusal: nothing was run\n', ''], ['bin/shell.mjs', "    if (!sub) throw Object.assign(new Error(cmd.startsWith('-') ?", "    if (!sub && !secretOnArgv(argv, env)) throw Object.assign(new Error(cmd.startsWith('-') ?"]]);
mutant('exit codes outside 1 to 255 become 0 again', 'shell-test.mjs', [['bin/shell.mjs', 'Number.isInteger(v) && v >= 1 && v <= 255 ? v : 1', 'Number.isInteger(v) && v > 0 ? v : 0']]);
mutant('the Node 22 check is removed from the bin', 'shell-test.mjs', [['bin/pagefeather.mjs', 'if (!(major >= 22)) {', 'if (false) {']]);
mutant('the onboard block loses PS_DIRECT_HOST', 'shell-test.mjs', [['deploy/onboard/onboard.mjs', "'PS_DIRECT_HOST', ", '']]);
mutant('the site block loses A_MAIN', 'shell-test.mjs', [['deploy/provision/effective.mjs', "'A_MAIN', ", '']]);

mutant('the token shape check uses a polynomial regex for trailing whitespace', 'shell-test.mjs', [['deploy/provision/cf.mjs', 'const trimTrailingWs = (t) => { let end = t.length; while (end > 0 && isEdgeWs(t[end - 1])) end--; return t.slice(0, end); };', "const trimTrailingWs = (t) => t.replace(/[ \\t\\r\\n]+$/, '');"]]);

mutant('a failed name read fails the command', 'shell-test.mjs', [['deploy/provision/effective.mjs', '  } catch { return null; }', '  } catch (e) { throw e; }']]);

mutant('the account name read is fatal in main (printEffective throws when it is not read)', 'shell-test.mjs', [['deploy/provision/effective.mjs', "  const zoneId = env.WFP_SAAS_ZONE_ID || '';", "  if (ctx.acct && !acctName) throw new Error('account name not read');\n  const zoneId = env.WFP_SAAS_ZONE_ID || '';"]]);

// TM-NP1209-23: azure, external and planetscale only (#2306)

// TM-NP1209-24: the effective settings before the first write
mutant('site remove prints no effective settings', 'shell-test.mjs', [['deploy/provision/cli.mjs', "await effective(env); await removeCommand", 'await removeCommand']]);
mutant('site update prints no effective settings', 'shell-test.mjs', [['deploy/provision/cli.mjs', "await effective(env); const u = await updateCommand", 'const u = await updateCommand']]);
mutant('site hostname add prints no effective settings', 'shell-test.mjs', [['deploy/provision/cli.mjs', "await effective(env); } await hostnameCommand", '} await hostnameCommand']]);
const siteAddReport = '  await effective(env); // #1722, #1766\n';
const siteAddDeploy = '  const { exitCode } = await addCommand(ctx, parsed, env, { fetched });\n';
mutant('site add prints no effective settings', 'shell-test.mjs', [['deploy/provision/cli.mjs', siteAddReport, '']]);
mutant('site add prints them only AFTER the first write', 'shell-test.mjs', [['deploy/provision/cli.mjs', siteAddReport, ''],
  ['deploy/provision/cli.mjs', siteAddDeploy, siteAddDeploy + siteAddReport]]);
mutant('#4514: a bad sql_mode is not refused before the first create', 'standalone-test.mjs', [['deploy/provision/standalone.mjs', "if (a.kind === 'a' && mode !== undefined && !sqlModeOk(mode))", 'if (false)']]);
mutant('#4514: an empty sql_mode is not listed as set', 'shell-test.mjs', [['deploy/provision/effective.mjs', " || k === 'HYPERDRIVE_SQL_MODE'", '']]);
mutant('the block prints an override VALUE', 'shell-test.mjs', [['deploy/provision/effective.mjs', "overridesSet(env).join(' ')", "overridesSet(env).map((k) => `${k}=${env[k]}`).join(' ')"]]);

// pagefeather#4489: the rule of which static files may be public
const SR = 'static-rule-test.mjs';
const SP = 'deploy/provision/static-paths.mjs';
mutant('static files: any first folder is public', SR, [[SP, '!ROOTS.has(parts[0])', 'false']]);
mutant('static files: every folder of wp-content is public', SR, [[SP, '!(parts.length > 2 && CONTENT_DIRS.has(parts[1]))', 'false']]);
mutant('static files: a PHP file name is public', SR, [[SP, ' || phpName(p)', '']]);
mutant('static files: a dot file is public', SR, [[SP, "p.startsWith('.') || ", '']]);

// #1733 T2: the main guard
mutant('the old main guard (url equals file://argv1)', 'main-guard-test.mjs', [['deploy/provision/is-main.mjs', 'return realpathSync(argv1) === realpathSync(fileURLToPath(metaUrl));', 'return metaUrl === `file://${argv1}`;']]);

// pagefeather#2230: each gate of `pagefeather worker` has a test, and the test goes RED when the gate is removed.
const SA = 'standalone-test.mjs';
const SF = 'deploy/provision/standalone.mjs';
const WC = 'deploy/provision/wp-site-config.mjs';
mutant('worker: the name rule is not applied in parseArgs (R6)', SA, [[SF, "  checkName(o.name);\n  if (verb === 'add') {", "  if (verb === 'add') {"]]);
mutant('worker preview skips the R2 ownership read', SA, [[SF, "call(ctx, 'GET', `${accountPath}/r2/buckets/${bucket}`)", "Promise.resolve({ ok: false, status: 404, errors: [{ code: 10006 }] })"]]);
mutant('worker preview writes while checking R2', SA, [[SF, "call(ctx, 'GET', `${accountPath}/r2/buckets/${bucket}`)", "call(ctx, 'DELETE', `${accountPath}/r2/buckets/${bucket}`)"]]);
mutant("worker preview refuses an unreadable Hyperdrive config that add never reads (#2898)", SA, [[SF, "  if (!origin) return { ...db, configRead: 'unverified', readStatus: r.status };", "  if (!origin) refuse('worker preview: unreadable');"]]);
mutant("worker preview ignores the reservation this attempt saved (#2898)", SA, [[SF, "  if (!claimed) requireAbsent(await ownership(ctx, a.name), a);", "  requireAbsent(await ownership(ctx, a.name), a);"]]);
mutant("worker preview ignores the retry upload marker (#2898)", SA, [[SF, "  if (readOptionalRecord(`${path}.upload`)) {", "  if (false) {"]]);
mutant("worker add and preview adopt an existing bucket or namespace without a retry file", SA, [[SF, "  if (!exists || retry) return;", "  return;"]]);
mutant('worker add: writes over a Worker that exists (R2)', SA, [[SF, "  if (own.state !== 'absent') {\n    refuse(`worker \${a.verb === 'restore' ? 'restore' : 'add'}:", "  if (false) {\n    refuse(`worker add:"]]);
mutant('worker: any non-OK tags read counts as absent (absence is unproven)', SA, [[SF, "const isAbsentRead = (r) => r.status === 404 && !!r.json && Array.isArray(r.json.errors) && r.json.errors.some((e) => e?.code === 10007);", "const isAbsentRead = (r) => !r.ok;"]]);
mutant('worker wp loads the approach-A pin instead of its own', SA, [[SF, 'fetchReleaseBundle({ kind, env, fetchImpl:', 'fetchReleaseBundle({ env, fetchImpl:']]);
mutant('worker remove never follows the next inventory page', SA, [[SF, 'if (morePages) {', 'if (false) {']]);
mutant('worker remove ignores Pages R2 bindings', SA, [[SF, "bindings.push({ type: 'r2_bucket', bucket_name: bucket.name });", 'void bucket;']]);
mutant('worker resume ignores the saved immutable Worker ID', SA, [[SF,
  '(id && worker.id !== id)', 'false']]);
mutant('worker resume accepts another reservation', SA, [[SF,
  "!worker.tags.includes(retryTagPrefix + retry.nonce)", 'false']]);

mutant('worker retry rejects its own lost bucket response', SA, [[SF, "refuseAdoption('r2', bucket, b.created !== true, retry);", "refuseAdoption('r2', bucket, b.created !== true, null);"]]);
mutant('worker retry never records the Worker upload', SA, [[SF, '    retry?.beforeUpload();', '    void retry;']]);
mutant('worker status ignores unreadable ownership', SA, [[SF, "if (own.state !== 'ours') return report('unreadable', { reason: 'Worker ownership could not be verified.' }, EXIT_INCOMPLETE);", "if (false) return report('unreadable', { reason: 'Worker ownership could not be verified.' }, EXIT_INCOMPLETE);"]]);
mutant('worker status passes Cloudflare credentials to the homepage', SA, [[SF, 'await readHomepage(url, io) : null;', "await readHomepage(url, { ...io, siteFetchImpl: (url, init) => io.siteFetchImpl(url, { ...init, headers: { Authorization: ctx.token } }) }) : null;"]]);
mutant('worker doctor accepts a broken homepage', SA, [[SF, 'healthy = homepageStatus >= 200 && homepageStatus < 300;', 'healthy = true;']]);
mutant('worker add --kind wp: the OC_KV namespace id is not injected (pagefeather#2564, Cloudflare 10021)', SA, [[SF, "      ocKv.namespace_id = kv.id;\n", ""]]);
mutant('worker add: adopts a bucket that already exists', SA, [[SF, "refuseAdoption('r2', bucket, b.created !== true, retry);", "refuseAdoption('r2', bucket, false, retry);"]]);
mutant('worker remove: no ownership check at all (R1)', SA, [[SF, "requireOurs(own, 'remove', name);\n  const nonce", "\n  const nonce"], [SF, "  requireOurs(latest, 'remove', name);", "" ]]);
mutant('worker remove: the mark is not read again before the delete (R1)', SA, [[SF, "  requireOurs(latest, 'remove', name);", "" ]]);
mutant('worker update: no ownership check at all (R1)', SA, [[SF, "  requireOurs(own0, 'update', a.name);\n  const previous", "  const previous"], [SF, "  requireOurs(own1, 'update', a.name); // read again right before the write\n", ""]]);
// pagefeather#4868: the homepage check of `update` and the rollback line
mutant('worker update: a 500 homepage is not a failure (pagefeather#4868)', SA, [[SF, 'const bad = last().filter((x) => x >= 500).pop();', 'const bad = undefined;']]);
mutant('worker update: one good homepage answer is enough (pagefeather#4868)', SA, [[SF, 'export const HOMEPAGE_GOOD = 3;', 'export const HOMEPAGE_GOOD = 1;']]);
mutant('worker update: the old build can pass the check before it goes (pagefeather#4868)', SA, [[SF, 'export const HOMEPAGE_MIN_MS = 120000;', 'export const HOMEPAGE_MIN_MS = 0;']]);
mutant('worker update: the homepage read can be served from a cache (pagefeather#4868)', SA, [[SF, '`${origin}/?nocache=${randomInt(1e11, 1e12)}`', '`${origin}/`']]);
mutant('worker update: a homepage that can no longer be read ends 0 (pagefeather#4868)', SA, [[SF, 'before >= 200 && before < 300 ? EXIT_INCOMPLETE : 0;', 'before >= 200 && before < 300 ? 0 : 0;']]);
mutant('worker update: a version id that is not a UUID goes into the command (pagefeather#4868)', SA, [[SF, "const id = VERSION_ID.test(previous.id || '') ? previous.id : null;", 'const id = previous.id || null;']]);
mutant('worker update: a rollback that would be refused is printed (pagefeather#4868)', SA, [[SF, '  if (other) {\n    io.err(`worker update: the version before', '  if (false) {\n    io.err(`worker update: the version before']]);
mutant('worker update: an upload with no clear answer prints no rollback line (pagefeather#4868)', SA, [[SF, 'if (sent && !(up?.status >= 400', 'if (false && !(up?.status >= 400']]);
mutant('worker update: the mark is not read again before the upload (R1)', SA, [[SF, "  requireOurs(own1, 'update', a.name); // read again right before the write\n", ""]]);
mutant('worker remove: b-dosql remove without --delete-data goes ahead (R4)', SA, [[SF, "  if (kind === 'wp' && !a.deleteData) refuse(R4_TEXT(name));\n", ""]]);
mutant('worker remove: a bucket another script binds is deleted (R3)', SA, [[SF, "    if (others.bindings.some(pred)) return { keep: 'another script binds it' };", "    if (false) return { keep: 'another script binds it' };"]]);
mutant('worker remove: a bucket that is not the one made for this name is deleted (R3)', SA, [[SF, "const proof = id !== retryName(mediaBucketFor(name), nonce) ?", "const proof = false ?"]]);
mutant('worker remove: something left behind exits 0 (R7)', SA, [[SF, "return left.some((l) => !l.info) ? EXIT_INCOMPLETE : 0;", "return 0;"]]);
mutant('worker: the two account ids may differ (R5)', SA, [[SF, "  if (env.ACCOUNT_ID && env.CLOUDFLARE_ACCOUNT_ID && env.ACCOUNT_ID !== env.CLOUDFLARE_ACCOUNT_ID) {", "  if (false) {"], [SF, "  if (env.ACCOUNT_ID && env.ACCOUNT_ID !== acct.value) refuse(", "  if (false) refuse("]]);
mutant('worker: kindOf reads a Hyperdrive binding as approach A before the PhpRuntime class (R4, ernst F1)', SA, [[SF, "  return wp && a ? null : wp ? 'wp' : a ? 'a' : null;", "  return a ? 'a' : wp ? 'wp' : null;"]]);
mutant('worker add: the name is not read again before the upload (R2, ernst F2)', SA, [[SF, "if (again.state !== 'absent') refuse(", "if (false) refuse("]]);
mutant('worker add wp: the Free branch is dropped, the object cache stays on (pagefeather#3201)', SA, [[SF, "const cache = set('OBJECT_CACHE') ?? (paid ? undefined : 'off');", "const cache = set('OBJECT_CACHE');"]]);
mutant('worker add wp: L2 defaults on (pagefeather#2648)', SA, [[SF, "const l2 = set('OBJECT_CACHE_L2') ?? 'off';", "const l2 = set('OBJECT_CACHE_L2') ?? 'on';"]]);
mutant('worker add wp: an unknown plan defaults the object cache ON (pagefeather#3201)', SA, [[SF, "const paid = state === 'paid';", "const paid = state !== 'free';"]]);
mutant('worker add wp: the OBJECT_CACHE_L2 environment value is ignored (pagefeather#3201)', SA, [[SF, "const l2 = set('OBJECT_CACHE_L2') ?? 'off';", "const l2 = 'off';"]]);
mutant('worker update: a recorded L2 choice does not stop the default (pagefeather#2648)', SA, [[WC, "textOf(OC_L2_RECORD) === undefined && ", '']]);
mutant('worker update: a Redis site is turned off (pagefeather#2648)', SA, [[WC, "const turnOff = chosen === undefined && !redis && ", 'const turnOff = chosen === undefined && ']]);
mutant('worker update: OBJECT_CACHE_L2 in the environment is not recorded (pagefeather#2648)', SA, [[WC, "if (chosen) bindings.push({ type: 'plain_text', name: OC_L2_RECORD, text: chosen });", '']]);
mutant('worker update: the L2 rule is not applied (pagefeather#2648)', SA, [[SF, 'const { bindings } = splitLiveBindings(oc.bindings);', 'const { bindings } = splitLiveBindings(live);']]);
mutant('worker add wp: the L2 choice is not recorded (pagefeather#2648)', SA, [[SF, "if (l2Set) vars.push({ type: 'plain_text', name: OC_L2_RECORD, text: l2Set });", '']]);
mutant('worker add wp: the OBJECT_CACHE environment value is ignored (pagefeather#3201)', SA, [[SF, "set('OBJECT_CACHE') ?? (paid ? undefined : 'off')", "(paid ? undefined : 'off')"]]);
mutant('worker add wp: the OC_KV namespace is made when L2 is off (pagefeather#3201)', SA, [[SF, "if (ocDefaults.l2 === 'on') {", 'if (true) {']]);
mutant('worker add wp: the plan is not probed (pagefeather#3201)', SA, [[SF, "if (a.kind === 'wp') { // pagefeather#3201", "if (a.kind === 'wpx') { // pagefeather#3201"]]);
mutant('worker add wp: a value that is not on or off is accepted (pagefeather#3201)', SA, [[SF, '!CACHE_SWITCH.test(v)) refuse(`${name}', 'false) refuse(`${name}']]); // the OBJECT_CACHE guard, not the PACK_STORE one of packStoreDefault (the first match is mutated)
mutant('worker preview wp: a default add still lists the KV namespace (pagefeather#2648)', SA, [[SF, "const kvWanted = a.kind !== 'wp' || env.OBJECT_CACHE_L2 === 'on';", 'const kvWanted = true;']]);
mutant('worker preview wp: a bad OBJECT_CACHE value is not refused (pagefeather#3211)', SA, [[SF, "if (a.kind === 'wp') objectCacheDefaults('paid', env);\n  const kvWanted", 'const kvWanted']]);
mutant('worker update: no namespace is made for L2=on (pagefeather#2648)', SA, [[SF, "if (needsKv) { // #2648", 'if (false) { // #2648']]);
mutant('worker update: a namespace of that title is adopted (pagefeather#2648)', SA, [[SF, "if (kv.created !== true && !nonce) refuse(`worker update:", "if (false) refuse(`worker update:"]]);
mutant('worker update: a failed upload leaves the new namespace (pagefeather#2648)', SA, [[SF, "if (madeKv) await releaseUpdateKv(", "if (false) await releaseUpdateKv("]]);
mutant('worker update: an unknown upload result deletes the namespace (pagefeather#2648)', SA, [[SF, "if (!up || (up.status >= 400 && up.status < 500)) {", "if (true) {"]]);
mutant('worker update: OBJECT_CACHE=on is ignored (pagefeather#2648)', SA, [['deploy/provision/wp-site-config.mjs', "if (env.OBJECT_CACHE === 'on') {", "if (false) {"]]);
mutant('worker preview update: the namespace to create is not listed (pagefeather#2648)', SA, [[SF, "if (update.needsKv) resources.push(", 'if (false) resources.push(']]);
mutant('worker update: a secret Redis backend setting is not seen (pagefeather#2648)', SA, [[WC, "b.type === 'secret_text' || ", '']]);
mutant('worker update: an unrecorded on stays on (pagefeather#2648)', SA, [[WC, "const to = chosen ?? (turnOff ? 'off' : undefined);", 'const to = chosen;']]);
mutant('worker update: the turn-off line does not say how to keep the cache on (pagefeather#2648)', SA, [[WC, 'To keep it on, run: OBJECT_CACHE_L2=on ${command}', '']]);
mutant('worker remove: a dispatch list refused as entitlement is not read as no namespaces (pagefeather#3208)', SA, [[SF, "if (seen.size === 1 && !r.ok && noneWhen && noneWhen(r)) return [];", "if (false) return [];"]]);
mutant('worker remove: any 403 of the dispatch list reads as no namespaces (pagefeather#3208)', SA, [[SF, "r.status === 403 && Array.isArray(r.errors) && r.errors.some((e) => e.code === NO_WFP_CODE)", "r.status === 403"]]);
mutant('worker remove: any failure of the dispatch list reads as no namespaces (pagefeather#3208)', SA, [[SF, "r.status === 403 && Array.isArray(r.errors) && r.errors.some((e) => e.code === NO_WFP_CODE)", "true"]]);
mutant('worker remove: the entitlement code is not checked, only the status and an any-code match (pagefeather#3208)', SA, [[SF, "r.errors.some((e) => e.code === NO_WFP_CODE)", "r.errors.length >= 0"]]);
mutant('worker remove: the 10121 answer with another status reads as no namespaces (pagefeather#3208)', SA, [[SF, "r.status === 403 && Array.isArray(r.errors) &&", "Array.isArray(r.errors) &&"]]);
mutant('worker remove: the KV title proof is gone (R3)', SA, [[SF, "!own.length && title !== retryName(ocKvTitleFor(name), nonce) ?", "false ?"]]);
mutant('worker remove: an unreadable other script does not count as sharing (R3)', SA, [[SF, "return { keep: null, gaps };", "return { keep: null };"]]);
mutant('worker add --kind wp: an existing KV namespace is adopted (R2)', SA, [[SF, "        refuseAdoption('kv', title, kv.created !== true, retry);\n        made.push(`KV namespace ${title} (${kv.id})`);\n        const ocKv = bindings.find", "        refuseAdoption('kv', title, false, retry);\n        made.push(`KV namespace ${title} (${kv.id})`);\n        const ocKv = bindings.find"]]);
mutant('worker add --kind a: an existing KV namespace is adopted (R2)', SA, [[SF, "      refuseAdoption('kv', title, kv.created !== true, retry);\n      made.push(`KV namespace ${title} (${kv.id})`);\n      bindings = aBindings", "      refuseAdoption('kv', title, false, retry);\n      made.push(`KV namespace ${title} (${kv.id})`);\n      bindings = aBindings"]]);
mutant('worker: the mark read back after the settings PATCH is skipped (a PATCH that drops tags passes)', SA, [[SF, "    if (await poll(io, READBACK_BOUND_MS, has)) return;\n    throw new Error(`tagWorker(${name}): the mark did not read back", "    return;\n    throw new Error(`tagWorker(${name}): the mark did not read back"]]);
mutant('worker: the list filter disagreement is not a refusal (settings cross-check)', SA, [[SF, ".some((s) => s && s.id === name) !== tags.includes(TAG)) {", ".some((s) => s && s.id === name) !== tags.includes(TAG) && false) {"]]);
mutant('worker update: the other tags are dropped (ernst note 5)', SA, [[SF, "const keepTags = [...new Set([...own1.tags, TAG])];", "const keepTags = [TAG];"]]);
mutant('worker add: the token file of a refused add is left (ernst note 4)', SA, [[SF, "if (!uploadStarted && madeToken) { try { unlinkSync(a.tokenFile); }", "if (false) { try { unlinkSync(a.tokenFile); }"]]);
mutant('worker add: the finish hint is the site group text (ernst note 3)', SA, [[SF, ": siteFinishHint(a.name, `${a.name}.${sub}.workers.dev`, a.tokenFile);", ": siteFinishHint(a.name, `${a.name}.${sub}.workers.dev`, '');"]]);
mutant('worker: ownership asks the plain-script /tags route again', SA, [[SF, "const settingsPath = (ctx, name) => `/accounts/${ctx.acct}/workers/scripts/${name}/settings`;", "const settingsPath = (ctx, name) => `/accounts/${ctx.acct}/workers/scripts/${name}/tags`;"]]);
mutant('worker T1: any 404 of the settings read counts as absent', SA, [[SF, "const isAbsentRead = (r) => r.status === 404 && !!r.json && Array.isArray(r.json.errors) && r.json.errors.some((e) => e?.code === 10007);", "const isAbsentRead = (r) => r.status === 404;"]]);
mutant('worker T2: unlisted with an answering settings read counts as absent', SA, [[SF, "    if (set.ok) return { state: 'unknown', note: `${name} is not in the Worker list but", "    if (false) return { state: 'unknown', note: `${name} is not in the Worker list but"]]);
mutant('worker T3: listed with unreadable tags counts as absent', SA, [[SF, "  if (!tags) return { state: 'unknown', note: `${name} exists and its tags could not be read", "  if (!tags) return { state: 'absent', note: `${name} exists and its tags could not be read"]]);
mutant('worker T4: the read back after the Worker delete takes any state but ours as gone', SA, [[SF, "(await ownership(ctx, name)).state === 'absent');\n  if (!gone)", "(await ownership(ctx, name)).state !== 'ours');\n  if (!gone)"]]);
mutant('worker T5: the second add read refuses only ours and foreign', SA, [[SF, "    if (again.state !== 'absent') refuse(", "    if (again.state === 'ours' || again.state === 'foreign') refuse("]]);
mutant('worker add: the two absent reads are not 120 s apart', SA, [[SF, "export const ABSENT_GAP_MS = 120000;", "export const ABSENT_GAP_MS = 0;"]]);
mutant('worker remove: a Worker with a shared Durable Object class is deleted with force', SA, [[SF, "const del = await call(ctx, 'DELETE', `/accounts/${ctx.acct}/workers/scripts/${name}`);", "const del = await call(ctx, 'DELETE', `/accounts/${ctx.acct}/workers/scripts/${name}?force=true`);"]]);
mutant('worker remove: a 403 code 10064 is not a refusal', SA, [[SF, "if (del.status === 403 && (del.errors || []).some((e) => e.code === 10064)) refuse(", "if (false) refuse("]]);
mutant('worker list: the tag filter decides which Workers are read (trusted for omission)', SA, [[SF, "  for (const id of dedupe(ids)) {", "  for (const id of dedupe(filtered.ok && Array.isArray(filtered.result) ? filtered.result.map((s) => s && s.id).filter((x) => ids.includes(x)) : ids)) {"]]);
mutant('worker add --kind a: no plan probe before the first create (P1)', SA, [[SF, "  if (a.kind === 'a') { // P1: the first WRITE", "  if (false) { // P1: the first WRITE"]]);
mutant('worker add --kind a: an answer that is not Paid goes on (P2)', SA, [[SF, "    if (plan.state !== 'paid') throw new Error(", "    if (false) throw new Error("]]);
mutant('worker add --kind a: any 4xx reads as Free (P2)', SA, [[SF, "if (r.status >= 400 && r.status < 500 && codes.includes(FREE_CODE))", "if (r.status >= 400 && r.status < 500)"]]);
mutant('worker add --kind a: the probe Worker is not cleaned up', SA, [[SF, "    if (made) await cleanProbe(ctx, io, name, path);", "    if (false) await cleanProbe(ctx, io, name, path);"]]);
// pagefeather#1747: the one command (plan check, onboard, the site, the post-install check, the URL and the login)
mutant('worker add --kind a: onboard runs BEFORE the plan check (a Free account gets a billed database, then a refusal) (O2)', SA, [[SF, "  if (a.kind === 'a') { // P1: the first WRITE", "  if (a.kind === 'a' && !a.hyperdrive) await onboardFor(ctx, a, env, io, err);\n  if (a.kind === 'a') { // P1: the first WRITE"]]);
mutant('worker add --kind a: the plan check is skipped when onboard makes the database (O2)', SA, [[SF, "  if (a.kind === 'a') { // P1: the first WRITE", "  if (a.kind === 'a' && a.hyperdrive) { // P1: the first WRITE"]]);
mutant('worker add --kind a: onboard runs before the bundle is had (O2)', SA, [[SF, "  const bundle = await (io.loadBundle || defaultLoadBundle)(a.kind, env, io); // before onboard", "  if (a.kind === 'a' && !a.hyperdrive) await onboardFor(ctx, a, env, io, err);\n  const bundle = await (io.loadBundle || defaultLoadBundle)(a.kind, env, io); // before onboard"]]);
mutant('worker add --kind a: onboard is never run (O1)', SA, [[SF, "    if (a.kind === 'a' && a.planetscale) { // O2", "    if (false) { // O2"]]);
mutant('worker add --kind a: the Worker binds a config that is not the one onboard made (O1)', SA, [[SF, "      hyperdriveId = onboarded.hyperdrive_id; provider = 'planetscale';", "      provider = 'planetscale';"]]);
mutant('#4514: a new approach A site with no mode gets no mode', 'standalone-test.mjs', [['deploy/provision/wp-site-config.mjs', 'hyperdriveSqlMode ?? WP_SQL_MODE;', "hyperdriveSqlMode ?? (caps ? caps.sqlMode : '');"]]);
mutant('#4514: an explicit mode does not win over the onboard mode', 'standalone-test.mjs', [[SF, 'sqlMode = env.HYPERDRIVE_SQL_MODE ?? sqlMode;', '']]);
mutant('#4514: an explicit empty mode is read as not given', 'standalone-test.mjs', [[SF, 'let sqlMode = env.HYPERDRIVE_SQL_MODE;', 'let sqlMode = env.HYPERDRIVE_SQL_MODE || undefined;']]);
mutant('worker add --kind a: the PlanetScale provider and sql_mode are not passed on (O1)', SA, [[SF, "provider = 'planetscale'; sqlMode = onboarded.sql_mode || undefined;", "provider = undefined; sqlMode = undefined;"]]);
mutant('worker add --kind a: the placement onboard derived is not used (O1)', SA, [[SF, "      if (!placementText) placementText = PLACEMENT_REGION_RE.test(String(onboarded.placement || '')) ? onboarded.placement : 'none';", "      if (!placementText) placementText = 'none';"]]);
mutant('worker add --kind a: a stop after onboard does not name the Hyperdrive config left behind (O1)', SA, [[SF, "      made.push(`Hyperdrive config ${hyperdriveId}`);", "      void (`Hyperdrive config ${hyperdriveId}`);"]]);
mutant('worker add --kind a: onboard is called even with --hyperdrive (the config given is ignored) (O1)', SA, [[SF, "    if (a.kind === 'a' && a.planetscale) { // O2", "    if (a.kind === 'a') { // O2"]]);
mutant('worker add --kind a: neither --hyperdrive nor --planetscale is accepted (#2301)', SA, [[SF, "if (!o.hyperdrive && !o.planetscale) refuse", "if (false) refuse"]]);
mutant('onboard: a missing provider exits 1, not 2 (#2301)', 'shell-test.mjs', [['bin/shell.mjs', "{ exitCode: 2 }); // a refusal: nothing was run\n  }\n  return (await import", "{ exitCode: 1 }); // a refusal: nothing was run\n  }\n  return (await import"]]);
mutant('worker add --kind a: onboard preflight (#1742) is skipped', 'standalone-test.mjs', [['deploy/onboard/onboard.mjs', "if (provider === 'planetscale' && !psUpgrade && !io.skipPreflight) {", "if (false) {"]]);
mutant('worker add --kind a: onboard does not report the database the moment it is created (ernst 1a, 1b)', SA, [['deploy/onboard/onboard.mjs', "  if (io.onMade) io.onMade({ org, database: db });", "  if (false) io.onMade({ org, database: db });"], [SF, "  if (!named && r && r.ps_database) {", "  if (false) {"]]);
mutant('worker add --kind a: onboard returning no id does not name the database (ernst 1c)', SA, [[SF, "  if (!named && r && r.ps_database) {", "  if (false) {"]]);
mutant('worker add --kind a: the database line does not say it bills (ernst 1)', SA, [[SF, "it may exist and it BILLS until you delete it", "it may exist"]]);
mutant('worker add --kind a: the CI withhold of the first-failure text is not passed to the check (ernst 2)', SA, [[SF, "      withholdFirstFailure: Boolean(env.CI || env.GITHUB_ACTIONS), log: err,", "      log: err,"]]);
mutant('worker add --kind a: the check log is not passed (ernst 2)', SA, [[SF, "      withholdFirstFailure: Boolean(env.CI || env.GITHUB_ACTIONS), log: err,", "      withholdFirstFailure: Boolean(env.CI || env.GITHUB_ACTIONS),"]]);
mutant('worker add --kind a: the post-install check does not run (O3)', SA, [[SF, "  if (a.kind === 'a') {\n    check = await checkSite({", "  if (false) {\n    check = await checkSite({"]]);
mutant('worker add --kind a: a failed post-install check exits 0 (O3)', SA, [[SF, "A failed check is exit 1.`);\n    return 1;", "A failed check is exit 1.`);\n    return 0;"]]);
mutant('worker add --kind a: a site not yet reachable exits 0 (O3)', SA, [[SF, "    return EXIT_INCOMPLETE;\n  }\n  if (check && !check.ok) {", "    return 0;\n  }\n  if (check && !check.ok) {"]]);
mutant('worker add --kind a: the site URL and the login page are not printed (O4)', SA, [[SF, "  err(`Site: ${origin}   Log in at ${origin}/wp-login.php as admin.`);", "  err('Log in as admin.');"]]);
mutant('worker add: --sample-store is not named (it falls to the unknown flag)', SA, [[SF, "    else if (a === '--sample-store' && verb === 'add') refuse(", "    else if (false) refuse("]]);
mutant('worker add: the cache metadata is missing (#2285)', SA, [[SF, '      ...pageCacheMetadata(), // #2285: both kinds. b-dosql via wrangler has the Workers Cache config, so a standalone wp upload must too', '']]);
mutant('worker update: the cache metadata is missing (#2285)', SA, [[SF, '    ...pageCacheMetadata(), // #2285: both kinds; an upload replaces the script, so the cache config is sent again', '']]);
mutant('worker add: the cache metadata is sent for kind a only, a wp upload has none (#2285)', SA, [[SF, '      ...pageCacheMetadata(), // #2285: both kinds. b-dosql via wrangler has the Workers Cache config, so a standalone wp upload must too', "      ...(a.kind === 'a' ? pageCacheMetadata() : {}),"]]);
mutant('worker update: the cache metadata is sent for kind a only (#2285)', SA, [[SF, '    ...pageCacheMetadata(), // #2285: both kinds; an upload replaces the script, so the cache config is sent again', "    ...(kind === 'a' ? pageCacheMetadata() : {}),"]]);
mutant('worker: the mark repair drops the approach A Pages exports', SA, [[SF, "{ tags: [...new Set([...cur, ...expected])], exports }", "{ tags: [...new Set([...cur, ...expected])] }"]]);
mutant('worker update: the mark is not read back after upload', SA, [[SF, '  await ensureMark(ctx, io, a.name, metadata.exports, metadata.tags); // an upload that drops the tags would orphan the site from remove', '  // mutant skips the read-back']]);
mutant('worker update: a failed repair PATCH is accepted', SA, [[SF, '    if (!patch.ok) throw new Error(`tagWorker', '    if (!patch.ok) return; if (false) throw new Error(`tagWorker']]);
mutant('worker add: the mark is not read back after the upload', SA, [[SF, "    await ensureMark(ctx, io, a.name, metadata.exports, metadata.tags);\n    if (!a.recovery || a.kind === 'wp') {", "    if (!a.recovery || a.kind === 'wp') {"]]);
// the admin password never reaches stdout or stderr; it goes to a new 0600 file
mutant('worker add: the admin password is printed in the JSON on stdout', SA, [[SF, "admin: { user: 'admin', passwordFile: a.adminFile }", "admin: { user: 'admin', password: adminPassword, passwordFile: a.adminFile }"]]);
// pagefeather#2576: the admin login probe and the already-installed gate
mutant('worker add: the login probe follows redirects', SA, [[SF, "method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),", "method: 'POST', signal: AbortSignal.timeout(timeoutMs),"]]);
mutant('worker add: the login probe has no time bound', SA, [[SF, "method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),", "method: 'POST', redirect: 'manual',"]]);
mutant('worker add: a cleared login cookie counts as a login', SA, [[SF, "cookies.some(setsLoginCookie)", "cookies.some((c) => /wordpress_logged_in_/.test(c))"]]);
mutant('worker add: the login failure reason holds the password', SA, [[SF, "(HTTP ${res.status}, no login cookie). The admin file", "(HTTP ${res.status}, no login cookie, password ${password}). The admin file"]]);
mutant('worker add: a stuck admin file is reported as removed', SA, [[SF, "fileLeft ? a.adminFile : null", "null"]]);
mutant('worker add: the admin password is named in the stderr hint', SA, [[SF, "err(`The admin password is in ${a.adminFile} (mode 600), not printed.", "err(`The admin password is ${adminPassword} and in ${a.adminFile} (mode 600), not printed."]]);
mutant('worker add: the admin file is not mode 600', SA, [[SF, "fsConstants.O_NOFOLLOW || 0), 0o600)", "fsConstants.O_NOFOLLOW || 0), 0o644)"]]);
mutant('worker add: an existing admin file is written over (no O_EXCL, no O_NOFOLLOW)', SA, [[SF, "fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW || 0), 0o600)", "fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC, 0o600)"]]);
mutant('worker add: a symlink admin file is followed (O_EXCL and O_NOFOLLOW off, existing files still refused)', SA, [[SF, "fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW || 0), 0o600)", "fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | (existsSync(path) && !lstatSync(path).isSymbolicLink() ? fsConstants.O_EXCL : 0), 0o600)"]]);
mutant('worker add: the admin file is made only after the first request (not first)', SA, [[SF, "(retry) => {\n      const admin = adminPasswordFor(a, retry);", "async (retry) => {\n      await ownership(ctx, a.name);\n      const admin = adminPasswordFor(a, retry);"]]);
mutant('worker add: the path in the JSON is not the one given', SA, [[SF, "passwordFile: a.adminFile }", "passwordFile: resolve(a.name + '.admin.json') }"]]);
mutant('worker add: a before-install failure leaves its admin file', SA, [[SF, '    else if (ours) { try { unlinkSync(a.adminFile); } catch { /* it is gone */ } }', '    else { /* mutant leaves the unused file */ }']]);
mutant('worker add: an uncertain install deletes its admin file', SA, [[SF, "    if (installStarted) io.err(", "    if (false) io.err("]]);
// pagefeather#4024: the object cache warning is shown
mutant('worker add: the object cache warning is not printed', SA, [[SF, "  if (installed?.cacheNotDropped) err(", "  if (false) err("]]);
mutant('worker add: the report does not carry the object cache warning', SA, [[SF, "...(installed?.cacheNotDropped ? { cacheWarning: installCacheWarning(installed) } : {}),", ""]]);
mutant('worker add: the report drops why the last try got no answer', SA, [[SF, "{ cacheWarning: installCacheWarning(installed) }", "{ cacheWarning: installCacheWarning({ cacheNotDropped: true }) }"]]);
mutant('worker add: retry cleanup turns a successful install into a failed command', SA, [[SF, '          io.err(`worker add: the site is installed. Remove these retry files', "          throw new Error('cleanup failed');\n          io.err(`worker add: the site is installed. Remove these retry files"]]);
mutant('worker add: the default admin file is not ./<name>.admin.json', SA, [[SF, "o.adminFile || `${o.name}.admin.json`", "o.adminFile || `${o.name}.pw`"]]);

mutant('worker: the module starts a child process (T1 to T3)', SA, [[SF, "import { randomBytes, randomInt } from 'node:crypto';", "import { randomBytes, randomInt } from 'node:crypto';\nimport { spawn } from 'node:child_process';"]]);
mutant('worker: the secret-on-argv guard is off (T2)', SA, [['bin/shell.mjs', 'return argv.some(', 'return false && argv.some(']]);
mutant('worker: not in the one dispatcher (T5)', SA, [['bin/shell.mjs', '  worker: {\n    ...edgeCommand(', '  workerx: {\n    ...edgeCommand(']]);

mutant('CLI preflight does not refuse a zone in another account', 'shell-test.mjs', [['deploy/provision/preflight-command.mjs',
  "if (z?.account?.id && z.account.id !== account)", "if (false)"]]);
mutant('CLI preflight sends a write instead of checking the target', 'shell-test.mjs', [['deploy/provision/preflight-command.mjs',
  "cfFetch(ctx.token, 'GET', path", "cfFetch(ctx.token, 'POST', path"]]);

mutant('worker: kind wp reads no remote packs (pagefeather#394)', SA, [[SF, "kind === 'a' || kind === 'wp' ? withStaticFiles", "kind === 'a' ? withStaticFiles"]]);
mutant('worker: kind wp reads the a. prefixed packs (pagefeather#394, ernst 1)', SA, [[SF, "loadLocalPacks(packsEnv, [''])", "loadLocalPacks(packsEnv)"]]);
mutant('worker: the pack sha256 check is off (pagefeather#394, ernst 2)', SA, [['deploy/provision/remote-packs.mjs', 'if (h !== f.sha256)', 'if (false && h !== f.sha256)']]);

mutant('worker remove-status loses the provider sharing result', SA, [[SF,
  "state === 'present' ? shared ? 'shared'", "state === 'present' ? shared ? 'unverified'"]]);

mutant('worker remove-status accepts a report of another account (pagefeather#2929)', SA, [[SF,
  "report.account !== ctx.acct ||", "false ||"]]);
mutant('worker remove-status accepts an unknown part (pagefeather#2929)', SA, [[SF,
  "!Object.hasOwn(removalResourceTypes, item.part) ||", "false ||"]]);
mutant('worker remove-status accepts a bad resource id (pagefeather#2929)', SA, [[SF,
  "!/^[a-z0-9][a-z0-9-]{0,62}$/.test(item.id) ||", "false ||"]]);
mutant('worker remove-status accepts more than two resources (pagefeather#2929)', SA, [[SF,
  "report.resources.length > 2 ||", "false ||"]]);

mutant('worker remove-status says a gone Worker still holds the database (pagefeather#4670)', SA, [[SF,
  "absent: 'deleted with the Worker'", "absent: 'attached to the Worker'"]]);

// #2901: the restore checksum and resource ownership guards fail closed.
const recovery = 'deploy/provision/worker-recovery.mjs';
mutant('worker restore accepts media with a different digest', SA, [[recovery,
  'data.length !== info.bytes || sha(data) !== info.sha256', 'data.length !== info.bytes']]);
mutant('#4869: a backup does not ask the export for its counts', SA, [[recovery, "'/_dbexport?counts=1'", "'/_dbexport'"]]);
mutant('#4869: wrong counts of the same copy are accepted', SA, [[recovery, 'if (sameCopy && !(countsAreValid(end.counts) && sameCounts(counts, end.counts)))', 'if (false)']]);
mutant('#4869: an export with no counts is not checked against the site', SA, [[recovery, 'if (!sameCopy && !sameData(counts, await sqliteCounts(site, token, io)))', 'if (false)']]);
mutant('#4984: a restore asks a site for the rows of the request-frame tables', SA, [[recovery, 'if (!isDumpSkipped(name)) data[name] = rows;', 'data[name] = rows;']]);
mutant('worker rollback accepts a different resource binding', SA, [[recovery,
  'if (resourceBindings(candidate.result.resources.bindings) !== resourceBindings(active.bindings)) {', 'if (false) {']]);
mutant('worker restore accepts MySQL wildcard grants', SA, [['deploy/provision/recovery-mysql.mjs',
  'const scopes = new Set([literal]);', 'const scopes = new Set([literal, config.database]);']]);

const mysql = 'deploy/provision/recovery-mysql.mjs';
mutant('worker restore accepts a nonempty schema', SA, [[mysql,
  'if ((await listTables()).length)', 'if (false)']]);
mutant('worker restore skips its pre-provisioning target check', SA, [[SF,
  'await mysql.checkTarget(backup.manifest.database);', '']]);
mutant('worker restore ignores the Hyperdrive host', SA, [[mysql,
  'env.MYSQL_HOST?.toLowerCase() !== host.toLowerCase() || ', '']]);
mutant('worker restore ignores the Hyperdrive database', SA, [[mysql,
  ' || env.MYSQL_DATABASE !== database', '']]);
mutant('worker restore ignores the Hyperdrive port', SA, [[mysql,
  '|| String(env.MYSQL_PORT || DEFAULT_PORT) !== String(port)', '']]);
mutant('worker restore ignores a restored table count mismatch', SA, [[mysql,
  'if (!countsEqual(backup.counts, await count(await wpTables())))', 'if (false)']]);
mutant('worker rollback skips the active deployment poll', SA, [[recovery,
  'if (!(await readActive()))', 'if (false)']]);

// #2902 review: preview makes the same reservation reads as worker add, and refuses an existing --report path.
mutant('worker preview accepts a claim record of another attempt', SA, [[SF,
  "if (saved && (saved.nonce !== state.nonce", "if (false && (saved.nonce !== state.nonce"]]);
mutant('worker preview accepts a saved claim without reading the reserved Worker', SA, [[SF,
  'const claimed = found && requireClaim(found, retry);', 'const claimed = found || retry.workerId;']]);
mutant('worker preview ignores a missing reservation', SA, [[SF,
  "if (retry.workerId && !claimed) refuse('worker preview:", "if (false) refuse('worker preview:"]]);
mutant('worker preview accepts a reservation that already has a deployment', SA, [[SF,
  "if (claimed && !isEmptyReservation(", "if (false && !isEmptyReservation("]]);
mutant('worker preview ignores an existing --report path', SA, [[SF,
  "if (a.report) checkNewPath(resolve(a.report), '--report');", 'if (false) checkNewPath();']]);

// pagefeather#3155: the edge adapter contract and the one shell parser. Each edit removes one check; edge-adapter-test.mjs (or the golden record) goes red.
const EA = 'deploy/provision/edge-adapter.mjs';
const RR = 'deploy/provision/remove-rule.mjs';
mutant('an adapter with an unknown tier loads', 'edge-adapter-test.mjs', [[EA, 'if (!TIERS.includes(spec.tier)) bad(', 'if (false) bad(']]);
mutant('an adapter without needsCheckout loads', 'edge-adapter-test.mjs', [[EA, "if (typeof spec.needsCheckout !== 'boolean') bad(", 'if (false) bad(']]);
mutant('an adapter without credentials loads', 'edge-adapter-test.mjs', [[EA, 'if (!Array.isArray(spec.credentials)', 'if (false && !Array.isArray(spec.credentials)']]);
mutant('a verb without a run function loads', 'edge-adapter-test.mjs', [[EA, "if (typeof v.run !== 'function') bad(", 'if (false) bad(']]);
mutant('a verb without options loads', 'edge-adapter-test.mjs', [[EA, 'if (!isObject(v.options)) bad(', 'if (false) bad(']]);
mutant('exit codes 2 and 3 of a child collapse to 1', 'edge-adapter-test.mjs', [[EA, '(code === 0 || code === 2 || code === 3 ? code : 1)', '(code === 0 ? code : 1)']]);
mutant('a child killed by a signal reads as done', 'edge-adapter-test.mjs', [[EA, 'done(mapChildExit(code))', 'done(code ?? 0)']]);
mutant('an unknown verb reaches run', 'edge-adapter-test.mjs', [[EA, 'if (!Object.hasOwn(edge.verbs, verb)) return fail(await textOf(edge.usage));', '']]);
mutant('a repeated flag reaches run', 'edge-adapter-test.mjs', [[EA, 'if (flags.length !== new Set(flags).size ||', 'if (false ||']]);
mutant('an empty positional reaches run', 'edge-adapter-test.mjs', [[EA, "|| positionals.includes('')) return fail(usage);", ') return fail(usage);']]);
mutant('a missing installer is not refused', 'edge-adapter-test.mjs', [[EA, 'if (!found?.isFile()) refuse(edge.checkout.refusal);', '']]);
mutant('--help runs the verb', 'edge-adapter-test.mjs', [[EA, "if (args.length === 1 && ['--help', '-h'].includes(args[0])) { io.out(usage); return EXIT.DONE; }", '']]);
mutant('a refusal exits 1, not 2', 'edge-adapter-test.mjs', [[EA, '{ exitCode: EXIT.REFUSED }', '{ exitCode: EXIT.FAILED }']]);
mutant('the shell drops the verb the wfp group already consumed', 'cli-golden-test.mjs', [['bin/shell.mjs', 'verb === undefined ? argv : [verb, ...argv]', 'argv']]);
mutant('a changed remove refusal (golden record)', 'cli-golden-test.mjs', [[RR, '${label} requires exactly one of', '${label} wants one of']]);
mutant('a changed Wasmer repeat refusal (golden record)', 'cli-golden-test.mjs', [['deploy/wasmer/cli.mjs', 'Each Wasmer option takes one non-empty setting.', 'Each Wasmer option takes one setting.']]);

// pagefeather#3156: the one remove rule. Each edit removes one check or one edge's use of it; remove-rule-test.mjs (or the golden record) goes red.
const RR_T = 'remove-rule-test.mjs';
mutant('--delete-data needs no --confirm', RR_T, [[RR, "if (confirm === undefined || confirm === '') refuse(`${label}: --delete-data also", "if (false) refuse(`${label}: --delete-data also"]]);
mutant('--confirm may name another site', RR_T, [[RR, 'if (site !== null && confirm !== site) refuse(', 'if (false) refuse(']]);
mutant('both flags are accepted', RR_T, [[RR, 'if (keep && del) refuse(', 'if (false) refuse(']]);
mutant('an edge that cannot delete accepts --delete-data', RR_T, [[RR, 'if (del && !canDelete) refuse(', 'if (false) refuse(']]);
mutant('a stray --confirm is accepted', RR_T, [[RR, '} else if (confirm !== undefined && !confirmAlways) {', '} else if (false) {']]);
mutant('no flag is accepted where the edge has no default', RR_T, [[RR, "if (!keep && !del && noFlag === 'refuse') {", 'if (false) {']]);
mutant('the old --keep-database spelling adds --delete-data', RR_T, [['deploy/provision/grammar.mjs', "'--edge', 'cloudflare-wfp', '--keep-data', ...keep];", "'--edge', 'cloudflare-wfp', '--delete-data', ...keep];"]]);
mutant('the old --discard-database spelling is dropped', RR_T, [['deploy/wasmer/cli.mjs', "Boolean(values['delete-data'] || values['discard-database'])", "Boolean(values['delete-data'])"]]);
mutant('the Wasmer keep forwards the deletion flag', RR_T, [['deploy/wasmer/cli.mjs', "values['discard-database'] = mode === 'delete';", "values['discard-database'] = true;"]]);
mutant('worker remove checks the rule after the first request', RR_T, [['deploy/provision/standalone.mjs', "if (verb === 'remove') {\n    decideRemove(", "if (verb === 'remove-after-the-first-request') {\n    decideRemove("]]);
mutant('Bunny remove checks the rule after the installer is found', RR_T, [['deploy/bunny/cli.mjs', 'extend(values, installerArgs, resolve(positionals[0]));\n\n    const { root, script } = await site.requireCheckout();', 'const { root, script } = await site.requireCheckout();\n    extend(values, installerArgs, resolve(positionals[0]));']]);
mutant('FastEdge remove skips the rule', RR_T, [['deploy/fastedge/cli.mjs', "if (command === 'remove') {\n      // FastEdge", "if (command === 'remove-never') {\n      // FastEdge"]]);
mutant('Azion remove skips the rule', RR_T, [['deploy/azion/cli.mjs', "decideRemove({ label: 'Azion remove',", "void ({ label: 'Azion remove',"]]);
mutant('Bunny forwards --confirm to the installer', RR_T, [['deploy/bunny/cli.mjs', "installerArgs.push('--keep-data')", "installerArgs.push('--keep-data', '--confirm', 'x')"]]);
mutant('Bunny --confirm is compared to the path basename, not the ledger name', RR_T, [['deploy/bunny/cli.mjs', "site = JSON.parse(readFileSync(resolve(runDir, 'run.json'), 'utf8')).name;", "site = basename(runDir);"], ['deploy/bunny/cli.mjs', "import { resolve } from 'node:path';", "import { basename, resolve } from 'node:path';"]]);
mutant('Bunny delete with no ledger name goes on', RR_T, [['deploy/bunny/cli.mjs', "if (typeof site !== 'string' || site === '') refuse(", "if (false) refuse("]]);
mutant('Wasmer refuses --keep-data with --discard-uploads again', RR_T, [['deploy/wasmer/cli.mjs', "values['discard-database'] = mode === 'delete';", "if (mode === 'keep' && values['discard-uploads']) refuse('no');\n        values['discard-database'] = mode === 'delete';"]]);
mutant('worker remove takes the last --confirm', RR_T, [['deploy/provision/standalone.mjs', "if (a === '--confirm' && confirmSeen) refuse(", "if (false) refuse("]]);
mutant('wfp remove takes the last name', RR_T, [['deploy/provision/cli.mjs', "if (cmd === 'remove' && name !== undefined) throw", "if (false) throw"]]);
mutant('wfp remove takes the last --confirm', RR_T, [['deploy/provision/cli.mjs', "if (confirmSeen) throw Object.assign(", "if (false) throw Object.assign("]]);
mutant('the no-flag note is not printed by the worker', RR_T, [['deploy/provision/standalone.mjs', "if (a.noFlagNote) err(NO_FLAG_NOTE);", ""]]);
// wfp site remove with no data flag now runs as --keep-data through the alias (pagefeather#3157), so the legacy note in cli.mjs is not on the shell path.
mutant('a wfp site remove with no flag is not translated to --keep-data', RR_T, [['deploy/provision/grammar.mjs', "...(tail.includes('--delete-data') || tail.includes('--keep-data') ? [] : ['--keep-data']), ...tail];", "...tail];"]]);
mutant('the no-flag note is not printed by FastEdge', 'cli-golden-test.mjs', [['deploy/fastedge/cli.mjs', "warn: () => io.err(NO_FLAG_NOTE),", ""]]);
mutant('an empty site name is accepted', RR_T, [[RR, "if (del && site === '') refuse(", "if (false) refuse("]]);

// pagefeather#3212: the CLI PACK_STORE default (packStoreDefault in standalone.mjs).
mutant('worker add wp: Free and an unknown plan no longer default PACK_STORE on (pagefeather#3212)', SA, [[SF, "return { value: 'on', note: state === 'free'", "return { value: undefined, note: state === 'free'"]]);
mutant('worker add wp: Paid turns PACK_STORE on (pagefeather#3212)', SA, [[SF, "if (state === 'paid') return { value: undefined,", "if (state === 'paid') return { value: 'on',"]]);
mutant('worker add wp: the PACK_STORE environment value is ignored (pagefeather#3212)', SA, [[SF, "if (v === 'on' || v === 'off') return {", "if (false) return {"]]);
mutant('worker add wp: a bad PACK_STORE value is not refused (pagefeather#3212)', SA, [[SF, "if (v !== undefined && v !== '' && !CACHE_SWITCH.test(v)) refuse(`PACK_STORE", "if (false) refuse(`PACK_STORE"]]);
mutant('worker add wp: the PACK_STORE binding is never sent (pagefeather#3212)', SA, [[SF, "if (packStore) vars.push(", "if (false) vars.push("]]);
mutant('worker add wp: the PACK_STORE choice is not said in the notice (pagefeather#3212)', SA, [[SF, "line: `${line} ${ps.note}.` };", "line };"]]);

mutant('worker add wp: the early check is gone, so a bad PACK_STORE is refused only after the plan probe wrote (pagefeather#3258)', SA, [[SF, "objectCacheDefaults('paid', env); // a bad OBJECT_CACHE value is refused before the probe writes anything\n    const plan", "const plan"]]);
// pagefeather#3157: the site grammar, the record, the lock and the envelope. Each edit removes one check; site-grammar-test.mjs goes red.
const SG_T = 'site-grammar-test.mjs';
mutant('a recorded database is ignored before the adapter runs (pagefeather#3513)', 'recorded-db-test.mjs', [['deploy/provision/grammar.mjs', "if (verb !== 'add' && verb !== 'list' && db) {", 'if (false) {']]);
const SS = 'deploy/provision/site-state.mjs';
const SC = 'deploy/provision/site-command.mjs';
mutant('an azion record takes its engine from --db, not the run (pagefeather#4536)', 'recorded-db-test.mjs', [[SC, "const db = edge === 'azion' ? runBackend(runDir) : shell.db ?? DEFAULT_DB;", 'const db = shell.db ?? DEFAULT_DB;']]);
const GR = 'deploy/provision/grammar.mjs';
mutant('MySQL with no database choice gets a default', SG_T, [[GR, "if ((attach === undefined) === (create === undefined)) fail(", "if (false) fail("]]);
mutant('the record accepts a credential value', SG_T, [[SS, "if (!CREDENTIAL_REF.test(ref)) throw", "if (false) throw"]]);
mutant('the record file is world readable', SG_T, [[SS, "openSync(tmp, 'wx', 0o600);", "openSync(tmp, 'wx', 0o644);"]]);
mutant('the lock steals a live holder', SG_T, [[SS, "if (stole || !l || !isStale(l)) held(l);", "if (stole || !l) held(l);"], [SS, "again.pid === l.pid && isStale(again)) {", "again.pid === l.pid) {"]]);
mutant('a bad exit code is not a partial kind', SG_T, [[SS, "code === 3 ? 'partial' :", "false ? 'partial' :"]]);
mutant('the envelope drops its schema version', SG_T, [[SC, "JSON.stringify({ schema: 1, ok: code === 0,", "JSON.stringify({ schema: 2, ok: code === 0,"]]);
mutant('a token file with open permissions is accepted', SG_T, [[SC, "(st.mode & 0o077) !== 0", "false"]]);
mutant('wfp site remove with no data flag deletes data', SG_T, [[GR, "...(tail.includes('--delete-data') || tail.includes('--keep-data') ? [] : ['--keep-data']), ...tail];", "...(tail.includes('--delete-data') || tail.includes('--keep-data') ? [] : ['--delete-data']), ...tail];"]]);
mutant('the old --keep-database alias drops its meaning', SG_T, [[GR, "'--edge', 'cloudflare-wfp', '--keep-data', ...keep];", "'--edge', 'cloudflare-wfp', '--delete-data', ...keep];"]]);
mutant('a worker alias names no edge', SG_T, [[GR, "const base = ['site', 'add', n, '--edge', 'cloudflare'];", "const base = ['site', 'add', n];"]]);
mutant('the scrub uses the caller env, not the effective one', SG_T, [[SC, 'const eff = () => ctx.env ?? env;', 'const eff = () => env;']]);
mutant('an unreadable lock is stolen', SG_T, [[SS, "if (!Number.isInteger(l.pid)) return false;", "if (!Number.isInteger(l.pid)) return true;"], [SS, "again.pid === l.pid && isStale(again)", "(again.pid === l.pid || Number.isNaN(l.pid)) && isStale(again)"]]);
mutant('edge setup accepts --profile', SG_T, [[SC, "if (shell.profile !== undefined) fail('unsupported', `edge ${verb} does not use", "if (false) fail('unsupported', `edge ${verb} does not use"]]);
mutant('a record with an unknown edge loads', SG_T, [[SS, '!EDGES.includes(rec.edge)) {', "typeof rec.edge !== 'string') {"]]);
// lstat does not follow a link; on Linux a link also reads as mode 777, which a second guard refuses, so the mutant makes the check follow the link (stat).
mutant('a symlinked state dir is used', SG_T, [[SS, 'try { st = lstatSync(path); }', 'try { st = statSync(path); }']]);
mutant('a shell-level refusal under --json prints no envelope', SG_T, [['bin/shell.mjs', "if (argv.includes('--json') && !printedObject) {", 'if (false) {']]);
mutant('a thrown error without --json keeps the file token', SG_T, [[SC, "const out = Object.assign(new Error(scrubError(e, eff())), { exitCode: e?.exitCode });", "const out = e;"]]);
mutant('a thrown error under --json loses its own code and prints a second object', SG_T, [['bin/shell.mjs', "exitCodeOf(e && e.exitCode) || 1;\n    if (argv.includes('--json') && !printedObject)", "2;\n    if (argv.includes('--json'))"]]);

// pagefeather#3207: a usage or parse refusal of wfp site is exit 2, not 1. shell-test.mjs reads the exit code of the real site code.
mutant('a wfp parse refusal exits 1 again', 'shell-test.mjs', [['deploy/provision/cli.mjs', 'e.constructor === Error && e.exitCode === undefined) e.exitCode = 2;', 'e.constructor === Error && e.exitCode === undefined) e.exitCode = 1;']]);

mutant('a failed subdomain read is reported as unreachable', SA, [[SF, 'url ? undefined : subdomainFailure(response)', 'undefined']]);
mutant('a known URL with a failed homepage read is reported as unknown', SA, [[SF, "httpStatus === null ? 'unreachable'", "httpStatus === null ? 'unknown'"]]);

// pagefeather#3250: the review nits of #3241. Each edit removes one guard; the named test goes red.
mutant('a reused pid counts as the lock holder', SG_T, [[SS, 'return !Number.isNaN(now) && Math.abs(now - recorded) > SAME_START_MS;', 'return false;']]);
mutant('a start time that cannot be read counts as stale', SG_T, [[SS, 'return !Number.isNaN(now) && Math.abs(now - recorded) > SAME_START_MS;', 'return Number.isNaN(now) || Math.abs(now - recorded) > SAME_START_MS;']]);
mutant('the steal guard is ignored', SG_T, [[SS, "if (e.code === 'EEXIST') fail('locked',", "if (false) fail('locked',"]]);
mutant('a stale guard is cleared by age', SG_T, [[SS, "if (e.code === 'EEXIST') fail('locked',", "if (e.code === 'EEXIST') { unlinkSync(guard); continue; } if (false) fail('locked',"]]);
mutant('the stealer does not look at the lock again under the guard', SG_T, [[SS, 'if (again && again.token === l.token && again.pid === l.pid && isStale(again)) {', 'if (again) {']]);
mutant('the lock owner removes a lock it no longer holds', SG_T, [[SS, 'if (readLock(path)?.token === token) {', 'if (true) {']]);
mutant('a lock is created without atomic publication', SG_T, [[SS, "fail('refused', `The lock for ${site} cannot be made atomically", "openSync(path, 'wx', 0o600); return true; fail('refused', `The lock for ${site} cannot be made atomically"]]);
mutant('a connection string as --attach is accepted', SG_T, [[SC, 'if (looksLikeDsn(attach)) fail(', 'if (false) fail(']]);
mutant('a non-id --attach is recorded as db.ref', SG_T, [[SC, "if (looksLikeDsn(shell.attach) || (CLOUDFLARE_EDGES.includes(edge) && !/^[0-9a-f]{32}$/.test(shell.attach))) return undefined;", "if (false) return undefined;"]]);
mutant('--x-file=path is not read as the flag', SG_T, [[SC, "const name = eq > 0 ? rest[i].slice(0, eq) : rest[i];", "const name = rest[i];"]]);
mutant('site list writes a record without the lock', SG_T, [[SC, "await withLock(dir, m[1], async () => {", "await ((_d, _s, f) => f())(dir, m[1], async () => {"]]);
mutant('the token file mode is checked on a path, not the open file', SG_T, [[SC, 'const st = fsx.fstatSync(fd);', 'const st = { isFile: () => true, mode: 0o100600 };']]);
mutant('a state directory in the record path disguises a corrupt record (#3510)', SG_T, [[SC, "e.reason !== 'state-dir'", '!/state directory/.test(e.message)']]);
mutant('a run dir given as --state is refused as a state dir', SG_T, [[SC, "e.reason !== 'state-dir') throw e;", 'true) throw e;']]);
mutant('the run-dir refusal does not say to add --edge', SG_T, [[SC, ', add --edge <edge>. Nothing was run.`', '. Nothing was run.`']]);
mutant('an azion token file is not known to the scrub', SG_T, [[SC, 'ctx.env = { ...env, CLOUDFLARE_API_TOKEN: readTokenFile(shell.tokenFile) };', 'ctx.env = env;']]);
mutant('a shell-level refusal marker can be forged by a subcommand error', SG_T, [['bin/shell.mjs', "const REFUSAL = Symbol('pagefeather.refusal');", "const REFUSAL = 'refusal';"]]);
mutant('a line that only starts with a brace stops the envelope', SG_T, [['bin/shell.mjs', 'try { const v = JSON.parse(String(m));', 'try { const v = /^\\s*\\{/.test(String(m)) ? {} : null;']]);
mutant('a multi-line JSON object does not count as printed', SG_T, [['bin/shell.mjs', "return v !== null && typeof v === 'object' && !Array.isArray(v);", 'return false;']]);
mutant('a command name is looked up on the prototype', SG_T, [['bin/shell.mjs', 'let sub = Object.hasOwn(subcommands, cmd) ? subcommands[cmd] : undefined;', 'let sub = subcommands[cmd];']]);
mutant('a group subcommand name is looked up on the prototype', SG_T, [['bin/shell.mjs', 'const next = Object.hasOwn(sub.subcommands, g) ? sub.subcommands[g] : undefined;', 'const next = sub.subcommands[g];']]);
mutant('onboard.mjs run directly accepts --json', 'main-guard-test.mjs', [['deploy/onboard/onboard.mjs', "if (process.argv.slice(2).includes('--json')) {", 'if (false) {']]);
// The direct door of cli.mjs: the shell rewrites the old spellings first, so these are reached only by calling main.
mutant('the old --keep-database spelling adds --delete-data', RR_T, [['deploy/provision/cli.mjs', 'del: deleteData, confirm: confirmName,', 'del: deleteData || keepDatabase, confirm: confirmName,']]);
mutant('the no-flag note is not printed by wfp', RR_T, [['deploy/provision/cli.mjs', 'if (parsed.noFlagNote) (io.err || console.error)(NO_FLAG_NOTE);', '']]);

mutant('ps prints a start time in the system zone and it is read in the zone of the command', SG_T, [[SS, "LC_ALL: 'C', TZ: 'UTC' }", "LC_ALL: 'C' }"], [SS, "Date.parse(`${r.stdout.trim().replace(/\\s+/g, ' ')} UTC`)", "Date.parse(r.stdout.trim().replace(/\\s+/g, ' '))"]]);

mutant('worker status: the backup field is always unrecorded (pagefeather#2967)', SA, [[SF, 'backup: await backupRecord(ctx, a.name, kind, active.bindings),', "backup: { state: 'unrecorded' },"]]);
mutant('worker status: an unreadable backup record is reported as unrecorded (pagefeather#2967)', SA, [[SF, "catch { return { state: 'unreadable', reason: 'The backup record could not be read.'", "catch { return { state: 'unrecorded', reason: 'The backup record could not be read.'"]]);

mutant('worker remove: an unread list is not named in the message (pagefeather#3214)', SA, [[SF, "(badId ? `  ${g.what}.` : `  ${g.what}. ${g.fix}.`)", "''"]]);
mutant('worker remove: no refusal on an unread sharing read (pagefeather#4602)', SA, [[SF, "if (items.some((i) => i.badId || i.gaps?.length)) refuse(unprovenRemoval({ name, kind, acct: ctx.acct, items, live }));", ""]]);
mutant('worker remove: the refusal comes after the Worker delete (pagefeather#4602)', SA, [
  [SF, "if (items.some((i) => i.badId || i.gaps?.length)) refuse(unprovenRemoval({ name, kind, acct: ctx.acct, items, live }));", ""],
  [SF, "  const left = [];\n  for (const it of items) {", "  if (items.some((i) => i.gaps?.length)) refuse('unproven');\n  const left = [];\n  for (const it of items) {"],
]);
mutant('worker remove: a found binding does not win over an unread list (pagefeather#4602)', SA, [[SF, "if (others.bindings.some(pred)) return", "if (others.complete && others.bindings.some(pred)) return"]]);
mutant('worker remove: an unproven Pages history refuses like a failed read (pagefeather#4602)', SA, [[SF, "unproven.push('a Pages project", "unread.push('a Pages project"]]);
mutant('worker remove: a printed wrangler command names no account (pagefeather#4602)', SA, [[SF, "`CLOUDFLARE_ACCOUNT_ID=${acct} wrangler`", "`wrangler`"]]);
mutant('worker remove: the refusal does not list what stays (pagefeather#4602)', SA, [[SF, "const stays = judged.filter((i) => i.keep);", "const stays = [];"]]);
mutant('worker remove: the steps by hand skip a resource that is proven unused (pagefeather#4602)', SA, [[SF, "const goes = judged.filter((i) => !i.keep);", "const goes = blocked;"]]);
mutant('worker remove: the refusal of approach A has no MySQL notice (pagefeather#4602)', SA, [[SF, "...(kind === 'a' ? [retainedMysql(live, acct)] : []),", ""]]);
mutant('worker remove: --json cuts the start off a long refusal (pagefeather#4602)', SA, [['deploy/provision/site-command.mjs', "if (usage < 0 && block.length > limit && block.length <= 8000) return block;", ""]]);
mutant('worker remove: a Pages history that was not read is a fact (pagefeather#4626)', SA, [[SF, "if (!r.ok || r.json?.success !== true) return { failed: answerOf(r) };", "if (!r.ok || r.json?.success !== true) return false;"]]);
mutant('worker remove: a KV title that was not read is a fact (pagefeather#4626)', SA, [[SF, "const own = t.status !== 404 && typeof title !== 'string' ?", "const own = false ?"]]);
mutant('worker remove: the --delete-data refusal of approach A passes no account (pagefeather#4602)', SA, [[SF, "retainedMysql(live, ctx.acct)", "retainedMysql(live)"]]);
mutant('worker remove: --json shortens long progress to the last error alone (pagefeather#4602)', SA, [['deploy/provision/site-command.mjs', "block.length > limit && block.length <= 8000", "block && block.length <= 8000"]]);
mutant('worker remove: the history reads go on after a project that is not static (pagefeather#4602)', SA, [[SF, "if (history === false) { notStatic = true; break; }", "if (history === false) { notStatic = true; continue; }"]]);
mutant('worker remove: a gradual deployment gets the permission advice (pagefeather#4602)', SA, [[SF, "if (e?.gradual && script) split.push(script);", "if (false) split.push(script);"]]);
mutant('worker remove: a Worker name that cannot be shown is printed (pagefeather#4636)', SA, [[SF, "const shown = ids.filter((id) => WORKER_NAME_RE.test(id));", "const shown = ids.slice();"]]);
mutant('worker remove: a KV id that is not 32 hex is judged like any other (pagefeather#4636)', SA, [[SF, "if (kvB && !idShown('KV namespace', kvB.namespace_id)) {", "if (false) {"]]);
mutant('worker remove: a bad OC_KV id does not refuse the removal (pagefeather#4636)', SA, [[SF, "items.some((i) => i.badId || i.gaps?.length)", "items.some((i) => i.gaps?.length)"]]);
mutant('worker remove: the request path takes a KV id that is not 32 hex (pagefeather#4636)', SA, [[SF, "if (item.part === 'KV namespace' && !idShown(item.part, item.id)) throw", "if (false) throw"]]);
mutant('worker remove: an empty list counts with no success flag (pagefeather#4636)', SA, [['deploy/provision/ops.mjs', "dep.json?.success === true && ", ""]]);
mutant('worker remove: the advice for a Worker with no deployment says to delete it unchecked (pagefeather#4636)', SA, [[SF, "fix: 'Check each one first;", "fix: 'Deploy or delete each one;"]]);
mutant('worker remove: a Cloudflare code is not cut (pagefeather#4636)', SA, [[SF, "oneLine(codes.join(', ')).slice(0, 100)", "oneLine(codes.join(', '))"]]);
mutant('worker remove: the error of an unread script is not cut (pagefeather#4636)', SA, [[SF, "oneLine(e.message).slice(0, 200)", "oneLine(e.message)"]]);
mutant('worker remove: a delete failure is not cut (pagefeather#4636)', SA, [[SF, "oneLine((e && e.message) || 'error').slice(0, 300)", "oneLine((e && e.message) || 'error')"]]);
mutant('worker remove: the ownership refusal quotes the error text as it came (pagefeather#4636)', SA, [[SF, "const whyLine = (r) => oneLine(why(r)).slice(0, 300);", "const whyLine = why;"]]);
mutant('worker remove: a thrown Cloudflare error keeps its text as it came (pagefeather#4636)', SA, [[SF, "if (e?.errors) e.message =", "if (false) e.message ="]]);
mutant('worker remove: a Pages project name of any length is printed (pagefeather#4636)', SA, [[SF, "l.name.length <= PAGES_NAME_SHOWN ?", "true ?"]]);
mutant('worker remove: the account id is not checked before the first request (pagefeather#4636)', SA, [[SF, "  onAccount(ctx.acct); // pagefeather#4636", "  // pagefeather#4636"]]);
mutant('worker remove: the error text of an unread script is printed as it came (pagefeather#4636)', SA, [[SF, "broken.push(e && e.message ? oneLine(e.message)", "broken.push(e && e.message ? String(e.message)"]]);
mutant('worker remove: an empty deployment list is read as a failed read (pagefeather#4636)', SA, [['deploy/provision/ops.mjs', "dep.result.deployments.length === 0,", "false,"]]);
mutant('worker remove-status: a report KV id that is not 32 hex is taken (pagefeather#4682)', SA, [[SF, "(item.part === 'KV namespace' && !idShown(item.part, item.id)) ||", ""]]);
mutant('worker remove: the second bindings read throws its text as it came (pagefeather#4682)', SA, [[SF, "const again = await removalBindings(ctx, name);", "const again = await activeVersionBindings(ctx, name, 'worker remove');"]]);
mutant('worker remove: a cleaned error loses its status and errors (pagefeather#4682)', SA, [[SF, "e.message = oneLine(e.message).slice(0, 300); return e;", "return new Error(oneLine(e.message).slice(0, 300)); return e;"]]);
mutant('worker remove: the item with the bad id is judged with the others (pagefeather#4682)', SA, [[SF, "const judged = items.filter((i) => !i.badId);", "const judged = items;"]]);
mutant('worker remove: a bad OC_KV id that is bound elsewhere is not said (pagefeather#4682)', SA, [[SF, "...(badShared ? [BAD_KV_SHARED] : []),", ""]]);
mutant('worker remove: a bad OC_KV id that is bound elsewhere keeps the step that deletes it (pagefeather#4682)', SA, [[SF, "...(badId && !badShared ? ['", "...(badId ? ['"]]);
mutant('worker remove: a missing OC_KV id matches another missing id (pagefeather#4682)', SA, [[SF, "typeof id === 'string' && id !== '' && others.bindings", "others.bindings"]]);
mutant('a long reason with no error line keeps only its last 2000 characters (pagefeather#4683)', SA, [[SC, "if (usage < 0 && error < 0 && !block && !text.startsWith('usage:')) return keepEnds(text, 8000);", ""]]);
mutant('a long reason over the bound keeps only its end (pagefeather#4683)', 'json-envelope-test.mjs', [[SC, "return keepEnds(text, 8000);", "return text.slice(-8000);"]]);
mutant('a long reason says nothing about what was left out (pagefeather#4683)', 'json-envelope-test.mjs', [[SC, "out(lines.slice(head, tail).join('\\n').length), ", ""]]);
mutant('a line longer than the bound is cut with no word about it (pagefeather#4683)', 'json-envelope-test.mjs', [[SC, "\\n${cut(text.length - room)}", ""]]);
mutant('worker preview: the text prints a bucket name or KV id that fails its check (pagefeather#4684)', SA, [[SF, "? partText(r.type, r.id) :", "? `${r.type} ${r.id}` :"]]);
mutant('worker preview: the title of a new KV namespace is judged as an id (pagefeather#4684)', SA, [[SF, "&& r.action !== 'create' ? partText", "? partText"]]);
mutant('worker preview: the scheme is printed as it came (pagefeather#4684)', SA, [[SF, "points to ${oneLine(database.scheme).slice(0, 40)}", "points to ${database.scheme}"]]);
mutant('a last line that does not fit is dropped whole (pagefeather#4683)', 'json-envelope-test.mjs', [[SC, "if (used + cost(last) > room) {", "if (false) {"]]);
mutant('a last line that is cut says nothing about it (pagefeather#4683)', 'json-envelope-test.mjs', [[SC, "...(end.length < lines[last].length ? [cut(lines[last].length - end.length)] : []),", ""]]);
mutant('a text that starts with its usage is kept from both ends (pagefeather#4683)', 'json-envelope-test.mjs', [[SC, "!block && !text.startsWith('usage:')) return keepEnds", "!block) return keepEnds"]]);
mutant('worker remove-status: only the first KV item of a report is checked (pagefeather#4682)', SA, [[SF, "(item.part === 'KV namespace' && !idShown(item.part, item.id)) ||", "(item === report.resources[0] && item.part === 'KV namespace' && !idShown(item.part, item.id)) ||"]]);
mutant('worker remove: a shared bad OC_KV id still has the step that writes it down (pagefeather#4682)', SA, [[SF, "...(badId && !badShared ? [`", "...(badId ? [`"]]);
mutant('worker remove: a bad OC_KV id with unread bindings says nothing (pagefeather#4682)', SA, [[SF, "...(unsure.length ? [", "...(false ? ["]]);
mutant('worker remove: the reason given for the bucket is given again for the namespace (pagefeather#4682)', SA, [[SF, "unsaid.length ? `because: ${unsaid.join('; ')}.`", "unsure.length ? `because: ${unsure.join('; ')}.`"]]);
mutant('a last line that is cut keeps its start (pagefeather#4686)', 'json-envelope-test.mjs', [[SC, "lines[last].slice(-(share - start.length))", "lines[last].slice(0, share - start.length)"]]);
mutant('the lines after a cut first line are not counted (pagefeather#4686)', 'json-envelope-test.mjs', [[SC, "const from = long ? 1 : head;", "const from = head;"]]);
mutant('worker remove: a shared bad OC_KV id is also called unknown (pagefeather#4686)', SA, [[SF, "const unsure = badShared ? [] : [", "const unsure = ["]]);
mutant('worker remove: the unread list message drops the HTTP status and the Cloudflare code (pagefeather#3214)', SA, [[SF, "what: `${label} could not be read (${r ? answerOf(r) : note})`", "what: `${label} could not be read`"]]);
mutant('worker remove: the Pages list message names the wrong permission (pagefeather#3214)', SA, [[SF, "'Pages Read']", "'Workers Scripts Read']"]]);
mutant('worker remove: the Pages list failure is not recorded (pagefeather#3214)', SA, [[SF, "null, failed('pages')", "null, null"]]);

mutant('worker remove: the kind is not read again before the DELETE (pagefeather#3206)', SA, [[SF, 'if (kindNow !== kind) refuse(', 'if (false) refuse(']]);
mutant('worker remove: the second kind read only checks that it is some kind (pagefeather#3206)', SA, [[SF, 'if (kindNow !== kind) refuse(', 'if (!kindNow) refuse(']]);

// pagefeather#3304: --json is one truthful envelope on every command. Each edit removes one fix; json-envelope-test.mjs goes red.
const JE_T = 'json-envelope-test.mjs';
const SH = 'bin/shell.mjs';
mutant('a thrown error with no exit code is ok:true, code 0 under --json (pagefeather#3304)', JE_T, [[SC, "code = exitOf(e?.exitCode) || 1;", "code = exitOf(e?.exitCode);"]]);
mutant('a failed command carries only its exit code in error.message, not its reason (pagefeather#3304)', JE_T, [[SC, "message: reasonOf(errLines, code) };", "message: `the command ended with exit code ${code}` };"]]);
mutant('worker, onboard and the edge commands are not wrapped in an envelope under --json (pagefeather#3304)', JE_T, [[SH, "if (options.includes('--json') && sub.json !== 'own') {", "if (false && options.includes('--json') && sub.json !== 'own') {"]]);
mutant('worker preview is not wrapped in an envelope under --json (pagefeather#3304)', JE_T, [[SH, "if (options.includes('--json') && sub.json !== 'own') {", "if (options.includes('--json') && sub.json !== 'own' && !(cmd === 'worker' && rest[0] === 'preview')) {"]]);
mutant('worker preview loses --json from its argv, so it prints no report (pagefeather#3304)', JE_T, [[SH, "const keepJson = cmd === 'worker' && rest[0] === 'preview';", "const keepJson = false;"]]);
mutant('a printed report object is a text line, not result.report (pagefeather#3304)', JE_T, [[SC, "const at = lines.findIndex(", "const at = -1; void lines.findIndex("]]);
mutant('--json is not taken off the argv of a wrapped command (pagefeather#3304)', JE_T, [[SH, "!(a === '--json' && (endOfOptions === -1 || i < endOfOptions))", "true"]]);
mutant('a shell-level refusal under --json gives the placeholder, not its fixed reason (pagefeather#3304)', JE_T, [[SH, "message: (e && e[JSON_REASON]) || (code === 2", "message: (code === 2"]]);
mutant('a failed preflight says nothing on stderr, so its envelope has no reason (pagefeather#3304)', JE_T, [['deploy/provision/preflight-command.mjs', "    err(`preflight ${scope} ${operation}: ${state}", "    void (`preflight ${scope} ${operation}: ${state}"]]);
mutant('the help does not say --json belongs to each command (pagefeather#3304)', JE_T, [[SH, "'  --json     belongs to each command", "'  --json     goes with every command"]]);

// pagefeather#3305: per-verb help, short errors, a near miss, and a help that puts the supported path first.
mutant("every site verb prints the same help (pagefeather#3305)", "help-test.mjs", [["deploy/provision/grammar.mjs", "return Object.hasOwn(VERB_HELP, a) ? siteVerbUsage(a, edge) : SITE_USAGE;", "return SITE_USAGE;"]]);
mutant("the shell passes no argv to a command usage (pagefeather#3305)", "help-test.mjs", [["bin/shell.mjs", "out(await sub.usage(options)); return 0; }", "out(await sub.usage()); return 0; }"]]);
mutant("an unknown command prints the whole help again (pagefeather#3305)", "help-test.mjs", [["bin/shell.mjs", "Run pagefeather --help.`), { [REFUSAL]: true, [JSON_REASON]: UNKNOWN_COMMAND_MSG });", "Run pagefeather --help.\n${helpText(subcommands)}`), { [REFUSAL]: true });"]]);
mutant("an unknown group command prints the group help again (pagefeather#3305)", "help-test.mjs", [["bin/shell.mjs", "Run pagefeather ${cmd} --help.`), { [REFUSAL]: true, [JSON_REASON]: UNKNOWN_SUBCOMMAND_MSG });", "Run pagefeather ${cmd} --help.\n${groupHelpText(cmd, sub)}`), { [REFUSAL]: true });"]]);
mutant("a near miss is never offered (pagefeather#3305)", "help-test.mjs", [["bin/shell.mjs", "return c ? ` Did you mean", "return false ? ` Did you mean"]]);
mutant("two swapped letters cost two edits (pagefeather#3305)", "help-test.mjs", [["deploy/provision/grammar.mjs", "if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);", ""]]);
mutant("no near miss is allowed (pagefeather#3305)", "help-test.mjs", [["deploy/provision/grammar.mjs", "const limit = w.length <= 4 ? 1 : 2;", "const limit = 0;"]]);
mutant("an option in the command place is called an unknown command (pagefeather#3305)", "help-test.mjs", [["bin/shell.mjs", "cmd.startsWith('-') ? `unknown option", "false ? `unknown option"]]);
mutant("a flag in the name place of a site verb is read as the name (pagefeather#3305)", "help-test.mjs", [["deploy/provision/grammar.mjs", "if (tail[0].startsWith('-')) {", "if (false) {"]]);
mutant("a known flag before the site name is called unknown (pagefeather#3305)", "help-test.mjs", [["deploy/provision/grammar.mjs", "const known = Object.keys(SHELL_VALUE).includes(f) || Object.keys(SHELL_BOOL).includes(f) || VERB_HELP[verb].flags.some(([x]) => x.split(' ')[0] === f);", "const known = false;"]]);
mutant("a bad site verb prints the whole site usage again (pagefeather#3305)", "help-test.mjs", [["deploy/provision/grammar.mjs", ": ''} Run pagefeather site --help.`);", ": ''} Run pagefeather site --help.\\n${SITE_USAGE}`);"]]);
mutant("the Preview and Research edges are listed with the supported commands (pagefeather#3305)", "help-test.mjs", [["bin/shell.mjs", "const PREVIEW_EDGES = [...CAPABILITY_EDGES.filter(e => e !== 'cloudflare' && e !== 'cloudflare-wfp'), 'bunny-jobs'].sort();", "const PREVIEW_EDGES = [];"]]);
mutant("the old spellings are listed with the supported commands (pagefeather#3305)", "help-test.mjs", [["bin/shell.mjs", "const OLD_SPELLINGS = ['worker', 'onboard', 'wfp'];", "const OLD_SPELLINGS = [];"]]);
mutant("site is not the first command listed (pagefeather#3305)", "help-test.mjs", [["bin/shell.mjs", "const FIRST = ['site', 'db', 'auth', 'preflight', 'edge'];", "const FIRST = ['db', 'site', 'auth', 'preflight', 'edge'];"]]);
mutant("the help header does not say how to sign in (pagefeather#3305)", "help-test.mjs", [["bin/shell.mjs", "'Sign in first: pagefeather auth cloudflare login, or set CLOUDFLARE_API_TOKEN.',", "'',"]]);
mutant("worker is no longer marked as the old spelling of site (pagefeather#3305)", "help-test.mjs", [["bin/shell.mjs", "old spelling of \"site\" (one Worker per site", "add and remove sites (one Worker per site"]]);
mutant("onboard is no longer marked as the old spelling of db (pagefeather#3305)", "help-test.mjs", [["bin/shell.mjs", "old spelling of \"db create\" and \"db attach\"", "make a Hyperdrive config"]]);
mutant("a verb help has no example (pagefeather#3305)", "help-test.mjs", [["deploy/provision/grammar.mjs", "`example: ${h.example}`", "''"]]);
mutant("site add help forgets the 2 minute wait (pagefeather#3305)", "help-test.mjs", [["deploy/provision/grammar.mjs", "The first install takes about 2 minutes.", "The first install takes a while."]]);
mutant("site remove help forgets that there is no undo (pagefeather#3305)", "help-test.mjs", [["deploy/provision/grammar.mjs", "There is no undo.", ""]]);
mutant("site status help does not say it is read-only (pagefeather#3305)", "help-test.mjs", [["deploy/provision/grammar.mjs", "['Read-only. Say whether", "['Say whether"]]);
mutant("site add help lists a flag the parser does not have (pagefeather#3305)", "help-test.mjs", [["deploy/provision/grammar.mjs", "['--retry-file <path>',", "['--retry-flie <path>',"]]);
// pagefeather#3306: what a newcomer reads (tests/package/messages-test.mjs).
const MS_T = 'messages-test.mjs';
const CFM = 'deploy/provision/cf.mjs';
const OPS = 'deploy/provision/ops.mjs';
const PC = 'deploy/provision/preflight-command.mjs';
const CE = 'deploy/provision/cloudflare-edges.mjs';
mutant('add and preview lose --site-token-out from shared addOptions (#3730)', SA,
  [[CE, "placement: str, 'site-token-out': str, 'token-file': str", "placement: str, 'token-file': str"]]);
const SETUP = 'deploy/provision/setup.mjs';
const CLI = 'deploy/provision/cli.mjs';
mutant('a missing token no longer says what to do (pagefeather#3306)', MS_T, [[SF, 'if (!env.CLOUDFLARE_API_TOKEN) refuse(NO_CREDENTIAL);', "if (!env.CLOUDFLARE_API_TOKEN) refuse('a token is needed');"]]);
mutant('the missing-token text forgets the delete-data permission (pagefeather#3306)', MS_T, [[CFM, 'site remove --delete-data also needs Pages Read', 'site remove --delete-data needs nothing more']]);
mutant('the missing-token text does not offer auth cloudflare login (pagefeather#3306)', MS_T, [[CFM, "'no Cloudflare credential. Run pagefeather auth cloudflare login, or set CLOUDFLARE_API_TOKEN", "'no Cloudflare credential. Set CLOUDFLARE_API_TOKEN"]]);
mutant('a refusal has no error: prefix (pagefeather#3306)', MS_T, [[SF, '(/^usage:/.test(m) ? m : `error: ${m}`)', 'm']]);
mutant('the edge adapter prints a refusal without the error: prefix (pagefeather#3306)', MS_T, [[CE, 'io.err(standalone.refusalLine(error.message))', 'io.err(error.message)']]);
mutant('--token-file is not marked as the old name (pagefeather#3306)', MS_T, [[SF, "if (a === '--token-file' && (verb === 'add' || verb === 'restore')) o.tokenFileOldName = true;", '']]);
mutant('--site-token-out is not a field (pagefeather#3306)', MS_T, [[SF, "'--token-file': 'tokenFile', '--site-token-out': 'tokenFile',", "'--token-file': 'tokenFile',"]]);
mutant('restore does not take --site-token-out (pagefeather#3306)', MS_T, [[SF, "'--token-file', '--site-token-out', '--hyperdrive'", "'--token-file', '--hyperdrive'"]]);
mutant('an existing token file path is not refused early (pagefeather#3306)', MS_T, [[SF, '&& a.tokenFile) refuseExistingTokenOut(a.tokenFile);', '&& false) refuseExistingTokenOut(a.tokenFile);']]);
mutant('both token file flags are accepted (pagefeather#3306)', MS_T, [[SF, "o.tokenFileGiven && verb !== 'backup') refuse(", "false && verb !== 'backup') refuse("]]);
mutant('under site, a message still says worker (pagefeather#3306)', MS_T, [[SC, 'err: (m) => cio.err(asSiteWords(m))', 'err: (m) => cio.err(m)']]);
mutant('the no-flag note loses its note: prefix (pagefeather#3306)', MS_T, [[RR, "'note: you gave no data flag", "'you gave no data flag"]]);
mutant('a missing name reads as an invalid name (pagefeather#3306)', MS_T, [[SF, "if (name === undefined || name === '') refuse(", 'if (false) refuse(']]);
mutant('a long wait prints no progress (pagefeather#3306)', MS_T, [[SF, 'const step = Math.min(left, PROGRESS_MS);', 'const step = left;']]);
mutant('a 404 install try reads as a failure again (pagefeather#3306)', MS_T, [[OPS, "'the site is not ready yet (normal while a new site starts)'", "'not found (not the no-site answer)'"]]);
mutant('preflight prints no sentence for a missing credential (pagefeather#3306)', MS_T, [[PC, "{ err(`error: ${NO_CREDENTIAL}`); return finish('missing-credential'); }", "{ return finish('missing-credential'); }"]]);
mutant('preflight prints no sentence for a malformed credential (pagefeather#3306)', MS_T, [[PC, "{ err(`error: ${BAD_TOKEN_SHAPE}`); return finish('malformed-credential'); }", "{ return finish('malformed-credential'); }"]]);
mutant('edge setup help carries the run note again (pagefeather#3306)', MS_T, [[SETUP, 'measured upper bounds of the lag: fallback', 'measured upper bounds of the lag, np1209 run 1 on 0.4.1: fallback']]);
mutant('a no-zone refusal points at a repo script again (pagefeather#3306)', MS_T, [[CLI, "'For a site on workers.dev, use --edge cloudflare. Nothing was changed.'", "'See deploy/wfp/site. Nothing was changed.'"]]);

// pagefeather#3306 item 8: text mode prints a summary, --json prints what it printed before (standalone-test.mjs, cli-golden-test.mjs).
const ST_T = 'standalone-test.mjs';
const SHARED = 'deploy/provision/shared.mjs';
const SA3 = 'deploy/provision/standalone.mjs';
const PCM = 'deploy/provision/preflight-command.mjs';
mutant('the shell does not tell a command it is in text mode (json: false) (pagefeather#3306)', ST_T, [[SH, "const subIo = { json: false, out:", "const subIo = { out:"]]);
mutant('machine does not pass the json flag on to the command (pagefeather#3306)', ST_T, [[SC, "const cio = { json, out:", "const cio = { out:"]]);
mutant('worker status prints JSON in text mode (pagefeather#3306)', ST_T, [[SA3, "io.out(io.json === false ? humanLines(body).join('\\n') : JSON.stringify(body, null, 2));", "io.out(JSON.stringify(body, null, 2));"]]);
mutant('worker status prints the summary when the caller says nothing about json (pagefeather#3306)', ST_T, [[SA3, "io.out(io.json === false ? humanLines(body)", "io.out(io.json !== true ? humanLines(body)"]]);
mutant('worker status prints the summary under --json (pagefeather#3306)', ST_T, [[SA3, "io.out(io.json === false ? humanLines(body)", "io.out(true ? humanLines(body)"]]);
mutant('worker add prints JSON in text mode (pagefeather#3306)', ST_T, [[SA3, "out(io.json === false ? humanLines(addReport).join('\\n') : JSON.stringify(addReport, null, 2));", "out(JSON.stringify(addReport, null, 2));"]]);
mutant('worker add prints the summary under --json (pagefeather#3306)', ST_T, [[SA3, "out(io.json === false ? humanLines(addReport)", "out(true ? humanLines(addReport)"]]);
mutant('worker list has no header in text mode (pagefeather#3306)', ST_T, [[SA3, "if (human) io.out('NAME\\tKIND');", ""]]);
mutant('worker list keeps its count on stderr in text mode (pagefeather#3306)', ST_T, [[SA3, "(human ? io.out : io.err)(count);", "io.err(count);"]]);
mutant('worker list prints the header under --json (pagefeather#3306)', ST_T, [[SA3, "const human = io.json === false;", "const human = true;"]]);
mutant('preflight prints its summary when the caller did not ask for one (pagefeather#3306)', ST_T, [[PCM, "if (summary && json === false) out(", "if (json === false) out("]]);
mutant('preflight prints its summary under --json (pagefeather#3306)', ST_T, [[PCM, "if (summary && json === false) out(", "if (summary) out("]]);
mutant('site add --preflight prints the object in text mode (pagefeather#3306)', 'cli-golden-test.mjs', [[SC, "code = await pre.main([edge === 'cloudflare' ? 'worker' : 'wfp', ...legacy], cenv, { ...cio, summary: true });", "code = await pre.main([edge === 'cloudflare' ? 'worker' : 'wfp', ...legacy], cenv, cio);"]]);
mutant('the preflight summary does not explain what writes means (pagefeather#3306)', 'cli-golden-test.mjs', [[PCM, "'not checked (preflight only reads; it does not prove the token can write)'", "'unverified'"]]);
mutant('a null in a summary prints as the word null (pagefeather#3306)', ST_T, [[SHARED, "(v === null || v === undefined ? 'none' : String(v))", "String(v)"]]);
mutant('a list in a summary is not joined on one line (pagefeather#3306)', ST_T, [[SHARED, "lines.push(`${key}: ${v.map(show).join(', ')}`)", "lines.push(`${key}: ${v.length}`)"]]);
mutant('an empty list in a summary is not shown as none (pagefeather#3306)', ST_T, [[SHARED, "if (v.length === 0) lines.push(`${key}: none`);", "if (v.length === 0) continue;"]]);
mutant('a nested key in a summary loses its parent (pagefeather#3306)', ST_T, [[SHARED, "lines.push(...humanLines(v, key));", "lines.push(...humanLines(v, ''));"]]);
// pagefeather#3307: the exit-code gaps (tests/package/exit-gaps-test.mjs)
const XG = 'exit-gaps-test.mjs';
const BJ = 'deploy/provision/bunny-jobs.mjs';
mutant('bare pagefeather exits 1 again', XG, [['bin/shell.mjs', '{ out(helpText(subcommands)); return 0; }', '{ out(helpText(subcommands)); return 1; }']]);
mutant('an empty command word is read as no command', XG, [['bin/shell.mjs', "if (cmd === undefined || cmd === '--help'", "if (!cmd || cmd === '--help'"]]);
mutant('a group with no verb prints its usage on stdout and exits 1', XG, [['bin/shell.mjs', 'if (!g) throw Object.assign(new Error(groupHelpText(cmd, sub)), { [REFUSAL]: true });', 'if (!g) { out(groupHelpText(cmd, sub)); return 1; }']]);
mutant('a shell refusal is exit 2 only under --json', XG, [['bin/shell.mjs', 'const code = refused ? 2 : exitCodeOf(e && e.exitCode) || 1;', "const code = refused && argv.includes('--json') ? 2 : exitCodeOf(e && e.exitCode) || 1;"]]);
mutant('site list for a record edge ignores a stray flag', XG, [[SC, 'if (p.rest.length) fail(', 'if (false) fail(']]);
mutant('--json reports an error with no exit code as ok:true', XG, [[SC, 'code = exitOf(e?.exitCode) || 1;', 'code = exitOf(e?.exitCode);']]);
mutant('db create with no --name is exit 1 again', XG, [['deploy/onboard/onboard.mjs', "throw Object.assign(new Error('set --name <config-name> (or ONBOARD_NAME)'), { exitCode: 2 });", "throw new Error('set --name <config-name> (or ONBOARD_NAME)');"]]);
mutant('db create with a malformed --name is exit 1 again', XG, [['deploy/onboard/onboard.mjs', 'no leading or trailing hyphen`), { exitCode: 2 });', 'no leading or trailing hyphen`));']]);
mutant('wfp site list with no zone does not point to --zone-name', XG, [['deploy/provision/cli.mjs', "parsed.cmd === 'list' ? `${refusal} To make", "false ? `${refusal} To make"]]);
mutant('bunny-jobs: an unknown flag is exit 1', XG, [[BJ, '} catch (error) { throw refuse(error.message); }', '} catch (error) { throw error; }']]);
// The same edit must fail both public shell modes independently of the
// direct parser assertion and of other exit-gaps cases.
mutant('bunny-jobs: shell preserves unknown flag refusal', 'bunny-jobs-shell-test.mjs',
  [[BJ, '} catch (error) { throw refuse(error.message); }', '} catch (error) { throw error; }']],
  undefined, ['bunny-jobs unknown flag through shell text', 'bunny-jobs unknown flag through shell JSON']);
mutant('bunny-jobs: an unreadable ledger is exit 1', XG, [[BJ, 'throw refuse(`the ledger ${values.ledger}', 'throw new Error(`the ledger ${values.ledger}']]);
mutant('bunny-jobs: no usage line refusal for a missing --ledger', XG, [[BJ, "/^\\d{1,6}$/.test(values['max-age-seconds'])) throw refuse(USAGE);", "/^\\d{1,6}$/.test(values['max-age-seconds'])) throw new Error(USAGE);"]]);
mutant('bunny-jobs: no probe token is exit 1', XG, [[BJ, "throw refuse('Set BUNNY_PROBE_TOKEN", "throw new Error('Set BUNNY_PROBE_TOKEN"]]);
mutant('bunny-jobs: a missing QSTASH_TOKEN is exit 1', XG, [[BJ, "throw refuse('A Bunny fixture ledger, QSTASH_TOKEN, and supported region are required')", "throw new Error('A Bunny fixture ledger, QSTASH_TOKEN, and supported region are required')"]]);
mutant('bunny-jobs: a start that stopped after a create was sent is exit 1', XG, [[BJ, 'error.exitCode = 3;', 'error.exitCode = 1;']]);
mutant('bunny-jobs: the create is not marked as sent', XG, [[BJ, "sent = true;\n\t\t\tconst response = await request('POST'", "const response = await request('POST'"]]);
mutant('bunny-jobs: the delete is not marked as sent', XG, [[BJ, "sent = true;\n\t\t\t\tconst response = await request('DELETE'", "const response = await request('DELETE'"]]);
const SG_H = 'site-grammar-test.mjs';
mutant('site hostname <site> add is handed to the legacy parser with the site first (pagefeather#3399)', SG_H, [['deploy/provision/grammar.mjs', "return [rest[0], site, ...rest.slice(1)];", "return [site, ...rest];"]]);
mutant('site hostname add <site> (the old order) stops parsing (pagefeather#3399)', SG_H, [['deploy/provision/grammar.mjs', "if (HOSTNAME_ACTIONS.includes(site)) return [site, ...rest];", "if (false) return [site, ...rest];"]]);
mutant('site hostname <site> with no action is not refused (pagefeather#3399)', SG_H, [['deploy/provision/grammar.mjs', "return fail('usage', `site hostname needs add or status", "return [site, ...rest]; fail('usage', `site hostname needs add or status"]]);
mutant('the wfp hostname alias keeps the old order (pagefeather#3399)', SG_H, [['deploy/provision/grammar.mjs', "['site', 'hostname', tail[0], n, '--edge', 'cloudflare-wfp', ...tail.slice(1)]", "['site', 'hostname', n, tail[0], '--edge', 'cloudflare-wfp', ...tail.slice(1)]"]]);
mutant('the wfp hostname alias takes a flag for the site name (pagefeather#3399)', SG_H, [['deploy/provision/grammar.mjs', "HOSTNAME_ACTIONS.includes(n) && isSiteName(tail[0]) ?", "HOSTNAME_ACTIONS.includes(n) ?"]]);
mutant('the site hostname help example has no add or status (pagefeather#3399)', SG_H, [['deploy/provision/grammar.mjs', "example: 'pagefeather site hostname my-blog add --edge", "example: 'pagefeather site hostname my-blog --edge"]]);

// pagefeather#3402: a missing or malformed Azure server host is a refusal (2), not a failure (1)
const OB = 'deploy/onboard/onboard.mjs';
mutant('onboard azure with no host exits 1 again (pagefeather#3402)', XG, [[OB, "{ exitCode: 2 }); // a refusal: nothing was run (pagefeather#3402)", "{ exitCode: 1 }); // a refusal: nothing was run (pagefeather#3402)"]]);
mutant('onboard azure with a host that has the wrong suffix exits 1 again (pagefeather#3402)', XG, [[OB, "(exact suffix); refused'), { exitCode: 2 });", "(exact suffix); refused'), { exitCode: 1 });"]]);
mutant('the db create azure no-host envelope loses its usage kind (pagefeather#3402)', XG, [[OB, "{ exitCode: 2 }); // a refusal: nothing was run (pagefeather#3402)", "{ exitCode: 3 }); // a refusal: nothing was run (pagefeather#3402)"]]);

// pagefeather#4326: the made list of `site add`, and a rerun that takes over the files of a killed run (site-add-made-test.mjs).
const MD = 'site-add-made-test.mjs';
const SF4 = 'deploy/provision/standalone.mjs';
mutant('site add does not list the probe before its upload (pagefeather#4326)', MD, [[SF4, "  mayExist(io, 'probe');\n", '']]);
mutant('the probe name does not hold the nonce of the attempt (pagefeather#4326)', MD, [[SF4, '${nonce || randomBytes(6)', '${randomBytes(6)']]);
mutant('site add does not list the reservation before its request (pagefeather#4326)', MD, [[SF4, "        mayExist(io, 'reservation');\n", '']]);
mutant('site add does not list the bucket before its request (pagefeather#4326)', MD, [[SF4, "    mayExist(io, 'bucket');\n", '']]);
mutant('a parse refusal skips earlier resources (#4361)', MD, [['deploy/provision/site-command.mjs', "await noteEarlier(argv[1]?.startsWith('-') ? null : argv[1]);", '']]);
mutant('a leading flag skips earlier resources (#4361)', MD, [['deploy/provision/site-command.mjs', 'await noteEarlier(site);', '']]);
mutant('add overwrites a file filled since the read (#4361)', MD, [[SF4, 'fstatSync(fd).size !== 0', 'false']]);
mutant('a refused rerun does not list what an earlier run left (pagefeather#4326)', MD, [['deploy/provision/site-command.mjs', 'for (const path of retryFiles) noteEarlierRun(cio, path, name);', '']]);
mutant('a finished or started upload does not list the KV namespace (pagefeather#4358)', MD, [['deploy/provision/standalone.mjs', "const done = ['reservation', 'bucket', 'kv', ", "const done = ['reservation', 'bucket', "]]);
mutant('worker remove: a second Hyperdrive binding hides the retained ID (pagefeather#4363)', SA, [[SF, "const named = configs.filter(b => b.name === 'HYPERDRIVE');", 'const named = configs.length === 1 ? configs.filter(b => b.name === \'HYPERDRIVE\') : [];']]);
mutant('worker remove: the other Hyperdrive bindings are not named as retained (pagefeather#4363)', SA, [[SF, '...(distinct.length > 0 ? [', '...(distinct.length > 99 ? [']]);
mutant('worker remove: a binding of another name gives the deletion target (pagefeather#4363)', SA, [[SF, "const named = configs.filter(b => b.name === 'HYPERDRIVE');", 'const named = configs.slice(0, 1);']]);
mutant('a new retry record is written beside a private file that is already there (pagefeather#4326)', MD, [[SF4, 'open(file); // refuses', '; // refuses']]);
mutant('a rerun does not take over its empty admin file (pagefeather#4326)', MD, [[SF4, 'heldAdmin: () => (earlier && ', 'heldAdmin: () => (false && ']]);
mutant('a rerun does not take over its empty token file (pagefeather#4326)', MD, [[SF4, 'heldToken: () => (earlier && ', 'heldToken: () => (false && ']]);
mutant('a rerun takes over any secret at its token path (pagefeather#4326)', MD, [[SF4, 'const SITE_TOKEN = /^[0-9a-f]{48}$/;', 'const SITE_TOKEN = /^\\S{16,}$/;']]);
mutant('the made list is lost on the --profile path (pagefeather#4326)', MD, [['bin/cloudflare-auth.mjs', 'made: io.made, ', '']]);
mutant('the list of a claim file has no probe (pagefeather#4326)', MD, [[SF4, "mayExist(io, 'probe', 'reservation', 'bucket', 'kv', 'packs');", "mayExist(io, 'reservation', 'bucket', 'kv', 'packs');"]]);
mutant('a refused run deletes an admin file that it took over (pagefeather#4326)', MD, [[SF4, 'ours = admin.made;', 'ours = true;']]);
mutant('a refused run deletes a token file that it took over (pagefeather#4326)', MD, [[SF4, 'if (!uploadStarted && madeToken) {', 'if (!uploadStarted) {']]);
mutant('a taken over admin file is removed when WordPress was already there (pagefeather#4326)', MD, [[SF4, 'if (already && !adminMade) fileLeft = true;', 'if (false) fileLeft = true;']]);
mutant('an admin file of another site is taken over (pagefeather#4326)', MD, [[SF4, 'saved.site === name && ', '']]);
mutant('the site add envelope has no made list (pagefeather#4326)', MD, [['deploy/provision/site-command.mjs', 'const made = ctx.made ? { made: ctx.made } : {};', 'const made = {};']]);
// pagefeather#4421: the site lock, and a kill case for each step.
mutant('site add runs under a held site lock (pagefeather#4421)', MD, [['deploy/provision/site-command.mjs', '!shell.preflight ? withLock(dir, target, exec) : exec();', '!shell.preflight ? exec() : exec();']],
  undefined, ['a held site lock: exit 2, made [], no non-GET request, no secret file']);
// pagefeather#4692: the identity of a site is in the envelope only after the claim proof of this run.
mutant('the identity is set before the claim is read back (pagefeather#4692)', MD, [[SF4, "      requireClaim(await readClaim(ctx, a.name), retry, claimed.id);\n      // pagefeather#4692: the only proof of which Worker this add owns. No other path sets it.\n      if (io.proven) io.proven.identity = { workerId: claimed.id, nonce: retry.nonce };\n", "      if (io.proven) io.proven.identity = { workerId: claimed.id, nonce: retry.nonce };\n      requireClaim(await readClaim(ctx, a.name), retry, claimed.id);\n"]]);
mutant('the identity is set with no claim (pagefeather#4692)', MD, [[SF4, "    made.push(`Worker ${a.name}`);\n", "    made.push(`Worker ${a.name}`);\n    if (!claimed && retry && io.proven) io.proven.identity = { workerId: 'a'.repeat(32), nonce: retry.nonce };\n"]]);
mutant('the site add envelope has no identity (pagefeather#4692)', MD, [['deploy/provision/site-command.mjs', 'result, error, ...made, ...identity }', 'result, error, ...made }']]);
mutant('the identity is lost on the --profile path (pagefeather#4692)', MD, [['bin/cloudflare-auth.mjs', ', proven: io.proven });', ' });']]);
mutant('the CLI has a step with no kill case (pagefeather#4421)', KILL, [[SF4, "'route', 'install']);", "'route', 'install', 'queue']);"]]);

// pagefeather#4350: a record of an add is complete or absent. Each mutant runs only the tests that its pattern names.
function killMutant(label, pattern, from, to) {
  killTests = pattern;
  mutant(label, KILL, [[SF4, from, to]]);
}
// pagefeather#4537: a resumed `site add` checks the static files (resume-static-test.mjs).
const RS = 'resume-static-test.mjs';
mutant('a resumed add asks for no static file (pagefeather#4537)', RS, [[SF4, 'onInstallStart: () => {}, ...files });', 'onInstallStart: () => {} });']]);
mutant('a resumed add that checked no file is a success (pagefeather#4537)', RS, [[SF4, '  if (unchecked) {\n', '  if (false) {\n']]);
mutant('a release bundle that cannot load ends the resume (pagefeather#4537)', RS, [[SF4, 'return { unchecked: `the release bundle could not be loaded', 'throw e; return { unchecked: `the release bundle could not be loaded']]);
mutant('a bundle without static files counts as checked (pagefeather#4537)', RS, [[SF4, "return { unchecked: 'the release bundle holds none' };", 'return {};']]);
mutant('a resumed add does not name the release it compared with (pagefeather#4537)', RS, [[SF4, 'if (release && staticFault) err(', 'if (false) err(']]);
const ST = 'standalone-test.mjs';
mutant('a resumed kind a add drops the static files (pagefeather#4537)', ST, [[SF4, 'onInstallStart: () => {}, ...files });', "onInstallStart: () => {}, ...(a.kind === 'a' ? {} : files) });"]]);
mutant('a resumed kind a add that checked no file is a success (pagefeather#4537)', ST, [[SF4, '  if (unchecked) {\n', "  if (unchecked && a.kind !== 'a') {\n"]]);
mutant('a resumed kind a check gets no static file list (pagefeather#4537)', ST, [[SF4, 'staticFiles: statics?.samples, // pagefeather#4489', 'staticFiles: release ? undefined : statics?.samples, // pagefeather#4489']]);
mutant('a failed check of a resumed kind a add is not a failure (pagefeather#4537)', ST, [[SF4, '  if (check && !check.ok) {\n    // pagefeather#4537', "  if (check && !check.ok && !(a.kind === 'a' && a.resume)) {\n    // pagefeather#4537"]]);
mutant('any failed check advises an update (pagefeather#4537)', ST, [[SF4, "r.level === 'FAIL' && r.text.startsWith('static GET ')", "r.level === 'FAIL'"]]);
mutant('resume does not read the Worker again after the bundle load (pagefeather#4537)', ST, [[SF4, "  await requireAttempt();\n  if ((await activeWorkerVersion", "  if ((await activeWorkerVersion"]]);
mutant('resume does not compare the active version again after the bundle load (pagefeather#4537)', ST, [[SF4, "'worker resume')).id !== active.id) {", "'worker resume')).id !== active.id && false) {"]]);
mutant('a local bundle is called the release of this CLI (pagefeather#4537)', RS, [[SF4, ": 'your local bundle' };", ": 'your local bundle, the release of this CLI' };"]]);
mutant('the report of a resumed add does not say not checked (pagefeather#4537)', RS, [[SF4, "...(unchecked ? { staticFiles: 'not checked' } : {}),", '']]);

const F = '#4350 ';
killMutant('a record is written at its final name (pagefeather#4350)', F + 'killed at the partial step of retry.json:', "  let whole = true;\n", "  writeNewFile(path, text); return;\n  let whole = true;\n");
killMutant('a link writes over a name that is there (pagefeather#4350)', F + 'a link does not write over', 'try { linkSync(temp, path); }', 'try { unlinkRetryFile(path); linkSync(temp, path); }');
killMutant('any link error gives the direct write (pagefeather#4350)', F + 'another link error', '        if (!NO_HARD_LINK.has(e.code)) throw e;\n', '');
killMutant('EEXIST gives the direct write (pagefeather#4350)', F + 'another link error', "new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EISDIR'])", "new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EISDIR', 'EEXIST'])");
killMutant('EISDIR from a link gives no direct write (pagefeather#4350)', F + 'a folder with no hard link', "'ENOSYS', 'EISDIR'])", "'ENOSYS'])");
killMutant('a removed temporary file is not named (pagefeather#4350)', F + 'another link error', "      if (e.code === 'ENOENT') refuse(", '      if (false) refuse(');
killMutant('a folder with no hard link fails the add (pagefeather#4350)', F + 'a folder with no hard link', "        writeNewFile(path, text);\n      });", "        throw e;\n      });");
killMutant('a long retry file name fails the add (pagefeather#4350)', F + 'a folder with no hard link', "if (e.code !== 'ENAMETOOLONG') throw e;", 'throw e;');
killMutant('a temporary name that cannot be removed fails the add (pagefeather#4350)', F + 'a temporary name that cannot be removed', 'try { unlinkRetryFile(temp); } catch { /* the record is complete; the next run removes this */ }', 'unlinkRetryFile(temp);');
killMutant('a write error leaves the file (pagefeather#4350)', F + 'a write error', "    try { unlinkSync(path); } catch { /* the next run removes a temporary file, and the guide says what a record is */ }\n", '');
killMutant('the folder of a record is not synced (pagefeather#4350)', F + 'the folder of the upload record', '  try { syncFolder(path); }', '  try { }');
killMutant('a folder sync error is ignored (pagefeather#4350)', F + 'a folder that cannot be synced', "    if (!NO_FOLDER_SYNC.has(e.code) && !(e.code === 'EACCES' && fd === undefined)) throw e;\n", '');
killMutant('a folder that cannot be read fails the add (pagefeather#4350)', F + 'a folder that cannot be synced', " && !(e.code === 'EACCES' && fd === undefined)", '');
killMutant('a folder that cannot be synced fails the add (pagefeather#4350)', F + 'a folder that cannot be synced', "new Set(['EINVAL', 'ENOTSUP', 'EISDIR', 'EPERM'])", 'new Set([])');
killMutant('a record stays after its folder sync failed (pagefeather#4350)', F + 'a folder that cannot be synced', '    try { unlinkRetryFile(path); } catch { removed = false; }\n', '');
killMutant('a record that stays is reported as removed (pagefeather#4350)', F + 'a folder that cannot be synced', '${removed\n', '${true\n');
killMutant('a stale temporary file stays (pagefeather#4350)', F + 'a leftover temporary file', '    clearStaleTemps(path);\n', '');
killMutant('a stale temporary file of the lock stays (pagefeather#4350)', F + 'a leftover temporary file', '        unlinkRetryFile(join(dirname(path), name));\n', '');
killMutant('a temporary name that is not a regular file is removed (pagefeather#4350)', F + 'a temporary name that is a link', 'if (!found.isFile()) refuse(', 'if (false) refuse(');
killMutant('site add takes a credential path that the records use (pagefeather#4350)', F + 'an admin or token path', 'if (usesRetryName(a)) refuse(`worker add', 'if (false) refuse(`worker add');
killMutant('a temporary name is not among the record names (pagefeather#4350)', F + 'an admin or token path', '[retry + suffix, `${retry}${suffix}${RECORD_TEMP}`]', '[retry + suffix]');
killMutant('a lock temporary name is not among the record names (pagefeather#4350)', F + 'an admin or token path', ' || (file.startsWith(`${retry}.lock.`) && file.endsWith(RECORD_TEMP))', '');
killMutant('a linked folder hides a record name (pagefeather#4350)', F + 'an admin path that names', 'folder = realpathSync.native(folder);', '');
killMutant('another letter case hides a record name (pagefeather#4350)', F + 'an admin path that names', 'basename(path)).toLowerCase();', 'basename(path));');
killMutant('the admin file is sent to the record section of the guide (pagefeather#4350)', F + 'a damaged admin file', 'readRetryRecord(a.adminFile, false)', 'readRetryRecord(a.adminFile)');
killMutant('the files to remove by hand have no temporary names (pagefeather#4350)', F + 'the message about files', '      files.push(...files.map((file) => `${file}${RECORD_TEMP}`));\n', '');

// pagefeather#4459, #4460, #4461, #4464: the retry records, the credential files and a rerun of them.
const A = '#4459 ', B = '#4460 ', D = '#4464 ';
killMutant('the upload record is removed before the claim (pagefeather#4459)', A + 'killed after each', 'const files = [path, claim, submitted];', 'const files = [path, submitted, claim];');
killMutant('add writes a new retry file beside a mark of a finished install (pagefeather#4459)', A + 'a claim with no admin file', "    refuseFinished(path, 'worker add');", "    //");
killMutant('preview reads a mark with no retry file as a run to resume (pagefeather#4459)', A + 'the claim alone', "    refuseFinished(path, 'worker preview');\n", '');
killMutant('an absent retry file lists nothing from an earlier run (pagefeather#4459)', A + 'killed after each', "catch (e) { absent = e.code === 'ENOENT'; }", "catch (e) { if (e.code === 'ENOENT') return; }");
killMutant('with no record the list has no KV namespace (pagefeather#4459)', A + 'killed after each', "const done = ['reservation', 'bucket', 'kv', ", "const done = ['reservation', 'bucket', ");
killMutant('a claim alone lists no probe (pagefeather#4459)', A + 'a claim with no admin file', "else if (absent) mayExist(io, 'probe', ...done);", "else if (absent) mayExist(io, ...done);");
mutant('add writes the retry record before it checks the credential folders (pagefeather#4461)', 'standalone-test.mjs', [[SF4, "      checkFolder(a.adminFile, '--admin-file', 'worker add');\n      checkFolder(a.tokenFile, '--site-token-out', 'worker add');\n", '']]);
killMutant('the admin file is not synced before the upload record (pagefeather#4460)', B + 'the admin file, the token file', 'syncCredentials([a.adminFile, a.tokenFile]);', 'syncCredentials([a.tokenFile]);');
killMutant('the token file is not synced before the upload record (pagefeather#4460)', B + 'the admin file, the token file', 'syncCredentials([a.adminFile, a.tokenFile]);', 'syncCredentials([a.adminFile]);');
const FOLDERS = '    for (const file of files) {\n      at = `the folder of ${file}`;';
killMutant('the folder of the admin file is not synced (pagefeather#4460)', B + 'the folder of each', FOLDERS, FOLDERS.replace('of files)', 'of files.slice(1))'));
killMutant('the folder of the token file is not synced (pagefeather#4460)', B + 'the folder of each', FOLDERS, FOLDERS.replace('of files)', 'of files.slice(0, 1))'));
const EVERY = 'recorded.every(([key]) => state[key] === resolve(a[key]))';
mutant('a rerun may name another admin file (pagefeather#4461)', 'standalone-test.mjs', [[SF4, EVERY, "recorded.every(([key]) => key === 'adminFile' || state[key] === resolve(a[key]))"]]);
mutant('a rerun may name another token file (pagefeather#4461)', 'standalone-test.mjs', [[SF4, EVERY, "recorded.every(([key]) => key === 'tokenFile' || state[key] === resolve(a[key]))"]]);
mutant('preview accepts a recorded file whatever it holds (pagefeather#4461)', 'standalone-test.mjs', [[SF4, 'if (recorded && attemptFile(recorded, accepts) !== null) continue;', 'if (recorded && isThere(recorded)) continue;']]);
killMutant('a temporary name that is there is a raw error (pagefeather#4464)', D + 'a temporary file', "    if (e.code === 'EEXIST') refuse(`worker add: the temporary file", "    if (e.code === 'NONE') refuse(`worker add: the temporary file");
killMutant('a record that is there is a raw error (pagefeather#4464)', D + 'a record that is there', "if (e.code !== 'EEXIST' || !durable) throw e;", 'throw e;');
killMutant('a removed temporary lock is reported as a removed temporary file (pagefeather#4464)', D + 'the temporary lock', "if (e.code === 'ENOENT' && !durable) {", 'if (false) {');
killTests = 'each write step|#4350';
mutant('the removal report is sent to the record section of the guide (pagefeather#4350)', SA, [[SF4, 'readRetryRecord(resolve(a.report), false)', 'readRetryRecord(resolve(a.report))']]);
mutant('preview takes a credential path that the records use (pagefeather#4350)', SA, [[SF4, "|| usesRetryName(a)) refuse('worker preview", "|| false) refuse('worker preview"]]);

const PG = 'deploy/provision/grammar.mjs';
mutant('an edge gains a create route (pagefeather#3829)', PACKED, [['deploy/provision/cloudflare-edges.mjs', '  siteCreate: [],\n', "  siteCreate: ['planetscale'],\n"]]);
mutant('a refused --create runs (pagefeather#3829)', PACKED, [[PG, "  if (!databaseRouteFor(edge, db, 'create', create).allowed) return need(edge, `--create ${create}`);", '  if (!databaseRouteFor(edge, db, \'create\', create).allowed) return [];']]);
mutant('site add takes both database flags (pagefeather#3829)', PACKED, [[PG, 'if ((attach === undefined) === (create === undefined)) fail', 'if (attach === undefined && create === undefined) fail']]);
mutant('site add takes MySQL with no database flag (pagefeather#3829)', PACKED, [[PG, 'if ((attach === undefined) === (create === undefined)) fail', 'if (attach !== undefined && create !== undefined) fail']]);
mutant('SQLite takes a database flag (pagefeather#3829)', PACKED, [[PG, 'if (attach !== undefined || create !== undefined) fail', 'if (false) fail']]);
mutant('a refused route writes a file (pagefeather#3829)', PACKED, [[PG, 'const need = (edge, what) => fail(', "const need = (edge, what) => process.getBuiltinModule('node:fs').writeFileSync('pf-left', '') ?? fail("]]);

if (ANCHORS_ONLY) {
  const { checkAnchors, anchorsPassed, reportAnchors } = await import('./mutants-anchors.mjs');
  const result = checkAnchors(mutants, repoRoot);
  reportAnchors(result);
  process.exitCode = anchorsPassed(result) ? 0 : 1;
} else if (!STATIC) {
  if (ONLY) ok(`--only=${ONLY} names a mutant`, ran > 0);
  done();
}
