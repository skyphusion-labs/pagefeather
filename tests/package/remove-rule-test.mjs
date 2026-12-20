// The one remove rule (pagefeather#3156, design docs/engineering/cli-unification.md section 3.2).
//
// Proves, for decideRemove and for every edge: exactly one of --keep-data or --delete-data; --delete-data needs --confirm
// <site> and the value must match; an old spelling is an alias that never adds --delete-data or --confirm; and every refusal
// happens BEFORE the first network request or spawn (a guard on fetch and child_process records any call, as the golden test does).
// tests/package/mutations-test.mjs turns each of these red by one edit to the rule or to an edge.
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { imp, harness } from './lib.mjs';

const { ok, done } = harness();
const { decideRemove } = await imp('deploy/provision/remove-rule.mjs');

// ---------- decideRemove, every branch
const refuse = (m) => { const e = new Error(m); e.exitCode = 2; throw e; };
const decide = (p) => { try { return { got: decideRemove({ label: 'L', site: 'blog', example: 'EX', refuse, ...p }) }; } catch (e) { return { err: e.message, code: e.exitCode }; } };
let d = decide({ keep: true });
ok('--keep-data alone keeps', d.got === 'keep', JSON.stringify(d));
d = decide({ del: true, confirm: 'blog' });
ok('--delete-data with the right --confirm deletes', d.got === 'delete', JSON.stringify(d));
d = decide({ keep: true, del: true, confirm: 'blog' });
ok('both flags are refused, exit 2', d.code === 2 && /opposites/.test(d.err), JSON.stringify(d));
d = decide({});
ok('neither flag is refused when the edge has no default', d.code === 2 && /requires exactly one of --keep-data or --delete-data/.test(d.err), JSON.stringify(d));
d = decide({ noFlag: 'keep' });
ok('neither flag keeps when the edge default is keep', d.got === 'keep', JSON.stringify(d));
d = decide({ canDelete: false });
ok('neither flag on an edge that cannot delete says --keep-data', d.code === 2 && /requires --keep-data: this edge cannot delete/.test(d.err), JSON.stringify(d));
d = decide({ del: true, canDelete: false, confirm: 'blog' });
ok('--delete-data on an edge that cannot delete is refused', d.code === 2 && /cannot delete its data/.test(d.err), JSON.stringify(d));
d = decide({ del: true });
ok('--delete-data without --confirm is refused and shows the new spelling', d.code === 2 && /also needs --confirm blog\. Use: EX/.test(d.err), JSON.stringify(d));
d = decide({ del: true, confirm: '' });
ok('--delete-data with an empty --confirm is refused', d.code === 2 && /also needs --confirm/.test(d.err), JSON.stringify(d));
d = decide({ del: true, confirm: 'other' });
ok('--confirm that names another site is refused', d.code === 2 && /names "other", but this site is "blog"/.test(d.err), JSON.stringify(d));
d = decide({ keep: true, confirm: 'blog' });
ok('--confirm with --keep-data is refused', d.code === 2 && /goes only with --delete-data/.test(d.err), JSON.stringify(d));
d = decide({ noFlag: 'keep', confirm: 'blog' });
ok('--confirm with no flag is refused', d.code === 2 && /goes only with --delete-data/.test(d.err), JSON.stringify(d));
d = decide({ site: null, del: true, confirm: 'a/b' });
ok('a null site skips the compare', d.got === 'delete', JSON.stringify(d));
d = decide({ site: null, keep: true, confirmAlways: true, confirm: 'a/b' });
ok('confirmAlways lets a keep carry --confirm', d.got === 'keep', JSON.stringify(d));
d = decide({ site: null, keep: true, confirmAlways: true, siteHint: '<owner/app>', keepExample: 'KEEPEX' });
ok('confirmAlways without --confirm is refused with the keep spelling', d.code === 2 && /needs --confirm <owner\/app>\. Use: KEEPEX/.test(d.err), JSON.stringify(d));

d = decide({ site: '', del: true, confirm: '' });
ok('an empty site name is refused by name', d.code === 2 && /site name is empty/.test(d.err), JSON.stringify(d));
let warned = 0;
d = decide({ noFlag: 'keep', warn: () => { warned++; } });
ok('no flag on a keeping edge calls warn once', d.got === 'keep' && warned === 1, JSON.stringify(d));
warned = 0; decide({ keep: true, noFlag: 'keep', warn: () => { warned++; } });
ok('--keep-data does not warn', warned === 0);

// ---------- every edge: guard fetch and spawn, run the shell, read the result
const tmp = mkdtempSync(join(tmpdir(), 'pf-remove-rule-'));
const live = [];
let current = null;
const realFetch = globalThis.fetch;
globalThis.fetch = async (u) => { live.push(`${current}: fetch ${String(u).slice(0, 60)}`); throw new Error('network call refused by the remove-rule test'); };
const realCp = { ...childProcess };
const guardCp = () => {
  for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
    childProcess[name] = (...a) => { if (name === 'spawnSync' && a[0] === 'ps' && a[1]?.[0] === '-o' && a[1]?.[1] === 'lstart=' && a[1]?.[2] === '-p' && a[1]?.length === 4 && /^\d+$/.test(a[1][3])) return realCp.spawnSync(...a); /* the lock reads a start time with ps (#3250); not an edge call */ live.push(`${current}: ${name} ${String(a[0]).slice(0, 60)}`); throw new Error('spawn refused by the remove-rule test'); };
  }
  syncBuiltinESMExports();
};
const unguardCp = () => { Object.assign(childProcess, realCp); syncBuiltinESMExports(); };
process.env.CF_RETRY_BASE_S = '0';
const shell = await imp('bin/shell.mjs');
const env = { HOME: tmp, PATH: join(tmp, 'empty-path') };
const keyFile = join(tmp, 'bunny.key');
writeFileSync(keyFile, 'k\n');
// A Bunny run dir: the site is the name in its ledger (run.json), never the last segment of the path. The path ends in "run"; the site is "prod-site".
const ledgerRun = join(tmp, 'prod', 'run');
mkdirSync(ledgerRun, { recursive: true });
writeFileSync(join(ledgerRun, 'run.json'), JSON.stringify({ name: 'prod-site' }) + '\n');
const nameless = join(tmp, 'nameless', 'run');
mkdirSync(nameless, { recursive: true });
writeFileSync(join(nameless, 'run.json'), '{}\n');

async function run(argv) {
  const o = [], e = [];
  current = argv.join(' ');
  const before = live.length;
  guardCp();
  let code;
  try { code = await shell.run(argv, env, { out: (m) => o.push(m), err: (m) => e.push(m) }); } finally { unguardCp(); }
  return { code, text: o.join('\n') + '\n' + e.join('\n'), calls: live.length - before };
}
const refused = async (name, argv, pattern) => {
  const r = await run(argv);
  ok(`${name}: refused, exit 2, no request and no spawn`, r.code === 2 && r.calls === 0 && pattern.test(r.text), `code=${r.code} calls=${r.calls} ${r.text.slice(0, 200)}`);
};

const NEW_DEL = /--delete-data also needs --confirm/;
await refused('worker --delete-data without --confirm', ['worker', 'remove', 'blog', '--delete-data'], NEW_DEL);
await refused('worker mismatched --confirm', ['worker', 'remove', 'blog', '--delete-data', '--confirm', 'other'], /names "other", but this site is "blog"/);
await refused('worker both flags', ['worker', 'remove', 'blog', '--keep-data', '--delete-data', '--confirm', 'blog'], /opposites/);
await refused('worker --confirm with no flag', ['worker', 'remove', 'blog', '--confirm', 'blog'], /requires exactly one of --keep-data or --delete-data/);
await refused('wfp --delete-data without --confirm', ['wfp', 'site', 'remove', 'blog', '--delete-data'], NEW_DEL);
await refused('wfp mismatched --confirm', ['wfp', 'site', 'remove', 'blog', '--delete-data', '--confirm', 'other'], /names "other"/);
await refused('wfp both flags', ['wfp', 'site', 'remove', 'blog', '--keep-data', '--delete-data', '--confirm', 'blog'], /opposites/);
await refused('wfp old --keep-database does not add --delete-data (it is only --keep-data), so --confirm is stray', ['wfp', 'site', 'remove', 'blog', '--keep-database', '--confirm', 'blog'], /goes only with --delete-data/);
await refused('wfp old --keep-database with --delete-data still needs --confirm', ['wfp', 'site', 'remove', 'blog', '--keep-database', '--delete-data'], NEW_DEL);
await refused('bunny --delete-data without --confirm', ['bunny', 'remove', ledgerRun, '--bunny-key-file', keyFile, '--delete-data'], /--delete-data also needs --confirm prod-site/);
await refused('bunny --confirm that names the path basename, not the ledger site', ['bunny', 'remove', ledgerRun, '--bunny-key-file', keyFile, '--delete-data', '--confirm', 'run'], /names "run", but this site is "prod-site"/);
await refused('bunny --delete-data with no run.json', ['bunny', 'remove', join(tmp, 'absent'), '--bunny-key-file', keyFile, '--delete-data', '--confirm', 'absent'], /no run\.json with a site name/);
await refused('bunny --delete-data with a run.json that has no name', ['bunny', 'remove', nameless, '--bunny-key-file', keyFile, '--delete-data', '--confirm', 'run'], /no run\.json with a site name/);
await refused('bunny --delete-data on run dir /', ['bunny', 'remove', '/', '--bunny-key-file', keyFile, '--delete-data', '--confirm', 'x'], /no run\.json with a site name/);
await refused('bunny both flags', ['bunny', 'remove', ledgerRun, '--bunny-key-file', keyFile, '--keep-data', '--delete-data', '--confirm', 'prod-site'], /opposites/);
await refused('bunny no flag', ['bunny', 'remove', ledgerRun, '--bunny-key-file', keyFile], /requires exactly one of --keep-data or --delete-data/);
await refused('worker a second name', ['worker', 'remove', 'blog', 'other', '--delete-data', '--confirm', 'other'], /second name/);
await refused('worker a repeated --confirm', ['worker', 'remove', 'blog', '--delete-data', '--confirm', 'other', '--confirm', 'blog'], /--confirm is given once/);
await refused('worker --confirm= (empty)', ['worker', 'remove', 'blog', '--delete-data', '--confirm='], /--confirm needs a value/);
await refused('wfp a second name', ['wfp', 'site', 'remove', 'aaa', '--delete-data', '--confirm', 'bbb', 'bbb'], /one site name only/);
await refused('wfp a repeated --confirm', ['wfp', 'site', 'remove', 'blog', '--delete-data', '--confirm', 'other', '--confirm', 'blog'], /--confirm is given once/);
await refused('wfp --confirm= (empty)', ['wfp', 'site', 'remove', 'blog', '--delete-data', '--confirm='], /--delete-data also needs --confirm blog/);
await refused('azion --delete-data', ['azion', 'remove', 'run', '--delete-data'], /also needs --confirm/);
await refused('azion no flag', ['azion', 'remove', 'run'], /requires exactly one of --keep-data or --delete-data/);
await refused('azion both flags', ['azion', 'remove', 'run', '--keep-data', '--delete-data'], /opposites/);
await refused('fastedge --delete-data', ['fastedge', 'remove', 'run', '--delete-data'], /cannot delete its data/);
await refused('fastedge both flags', ['fastedge', 'remove', 'run', '--keep-data', '--delete-data'], /opposites/);
await refused('wasmer --delete-data without --confirm', ['wasmer', 'remove', 'run', '--delete-data'], /--delete-data also needs --confirm/);
await refused('wasmer old --discard-database without --confirm is not turned into a delete', ['wasmer', 'remove', 'run', '--discard-database'], /--delete-data also needs --confirm/);
await refused('wasmer no flag', ['wasmer', 'remove', 'run'], /requires exactly one of --keep-data or --delete-data/);
await refused('wasmer both flags', ['wasmer', 'remove', 'run', '--keep-data', '--delete-data', '--confirm', 'a/b'], /opposites/);
ok('the guards saw no call across every refusal', live.length === 0, live.join('; '));

// ---------- positive: a clean remove passes the rule and reaches the spawn (bunny) or the request (wasmer), with the right arguments
const src = join(tmp, 'checkout');
mkdirSync(join(src, 'research', 'bunny-edge'), { recursive: true });
writeFileSync(join(src, 'research', 'bunny-edge', 'deploy-example.py'), '# stand-in installer\n');
const bin = join(tmp, 'fake-bin');
mkdirSync(bin);
const argLog = join(tmp, 'python3.args');
writeFileSync(join(bin, 'python3'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${argLog}'\nexit 0\n`);
chmodSync(join(bin, 'python3'), 0o755);
const runReal = async (argv) => {
  const o = [], e = [];
  let code;
  try { code = await shell.run(argv, { HOME: tmp, PATH: `${bin}:/usr/bin:/bin`, WASMER_TOKEN: 'stand-in' }, { out: (m) => o.push(m), err: (m) => e.push(m) }); } catch (x) { code = `threw: ${x.message}`; }
  return { code, text: o.join('\n') + '\n' + e.join('\n') };
};
const argsSeen = () => (existsSync(argLog) ? readFileSync(argLog, 'utf8').split('\n').filter(Boolean) : null);
let r = await runReal(['bunny', 'remove', ledgerRun, '--bunny-key-file', keyFile, '--keep-data', '--source', src]);
let args = argsSeen();
ok('bunny --keep-data reaches the installer, exit 0', r.code === 0 && args !== null, `${r.code} ${r.text}`);
ok('bunny --keep-data forwards --keep-data and never --delete-data or --confirm', args && args.includes('--keep-data') && !args.includes('--delete-data') && !args.includes('--confirm'), String(args));
rmSync(argLog, { force: true });
r = await runReal(['bunny', 'remove', ledgerRun, '--bunny-key-file', keyFile, '--delete-data', '--confirm', 'prod-site', '--source', src]);
args = argsSeen();
ok('bunny --delete-data --confirm <ledger site> reaches the installer, exit 0', r.code === 0 && args !== null, `${r.code} ${r.text}`);
ok('bunny delete does not forward --keep-data or --confirm', args && !args.includes('--keep-data') && !args.includes('--confirm'), String(args));
rmSync(argLog, { force: true });
r = await runReal(['bunny', 'remove', ledgerRun, '--bunny-key-file', keyFile, '--delete-data', '--source', src]);
ok('bunny delete without --confirm never runs the installer', r.code === 2 && argsSeen() === null, `${r.code} ${r.text}`);

// A valid private run lets the direct Wasmer command reach the package pin check.
const wasmerRun = join(tmp, 'wasmer-run');
mkdirSync(wasmerRun);
writeFileSync(join(wasmerRun, 'deployment.json'), JSON.stringify({ owner: 'a', name: 'b', managed_mysql: true }), { mode: 0o600 });
// Azion confirms the recorded site name, even when the directory has another name.
const azRun = join(tmp, 'azion-run');
mkdirSync(azRun);
writeFileSync(join(azRun, 'site.json'), JSON.stringify({ name: 'pf-azion-fixture' }));
mkdirSync(join(src, 'research', 'azion-edge'), { recursive: true });
writeFileSync(join(src, 'research', 'azion-edge', 'staging.py'), '# stand-in\n');
const azFlags = ['--source', src, '--azion-token-file', keyFile, '--cloudflare-token-file', keyFile];
r = await runReal(['azion', 'remove', azRun, ...azFlags, '--delete-data', '--confirm', 'azion-run']);
ok('azion refuses a directory name in place of the recorded site', r.code === 2 && argsSeen() === null, r.text);
r = await runReal(['azion', 'remove', azRun, ...azFlags, '--delete-data', '--confirm', 'pf-azion-fixture']);
args = argsSeen();
ok('azion forwards explicit deletion and the confirmed site', r.code === 0 && args?.includes('--delete-data') &&
  args.includes('--confirm') && args.includes('pf-azion-fixture') && !args.includes('--keep-data'), String(args));
rmSync(argLog, { force: true });

// wasmer: a pass gets PAST the rule to the next stage (a dev tree has no operator pin, so that stage refuses by name); a rule refusal never says that
// The alias note (stderr) names the new spelling and so carries the data flags; the rule's own text is what this looks for.
const pastRule = (r) => /no Wasmer operator pin/.test(r.text) && !/--keep-data|--delete-data|--confirm/.test(r.text.split('\n').filter((l) => !l.startsWith('note:')).join('\n'));
r = await runReal(['wasmer', 'remove', wasmerRun, '--discard-database', '--confirm', 'a/b']);
ok('wasmer old --discard-database WITH --confirm passes the rule', pastRule(r), `${r.code} ${r.text}`);
writeFileSync(join(wasmerRun, 'deployment.json'), JSON.stringify({ owner: 'a', name: 'b', external_mysql: true }));
r = await runReal(['wasmer', 'remove', wasmerRun, '--keep-data', '--confirm', 'a/b']);
ok('wasmer --keep-data --confirm passes the rule', pastRule(r), `${r.code} ${r.text}`);
writeFileSync(join(wasmerRun, 'deployment.json'), JSON.stringify({ owner: 'a', name: 'b', managed_mysql: true }));
r = await runReal(['wasmer', 'remove', wasmerRun, '--delete-data', '--confirm', 'a/b', '--discard-uploads']);
ok('wasmer --delete-data --confirm --discard-uploads passes the rule', pastRule(r), `${r.code} ${r.text}`);
// S1: an external-MySQL site with persistent uploads: --keep-data --discard-uploads is allowed and forwards --discard-uploads, never --discard-database
const wasmer = (await imp('deploy/wasmer/cli.mjs')).default;
// a refusal thrown by the check is returned as a marker, so the named check below fails by name instead of crashing the file
const wcheck = (flags) => { const values = { confirm: 'a/b', ...flags }; try { wasmer.verbs.remove.check(values); } catch (e) { return { refused: String(e && e.message) }; } return values; };
let wv = wcheck({ 'keep-data': true, 'discard-uploads': true });
ok('wasmer --keep-data --discard-uploads keeps --discard-uploads and sets no --discard-database', !wv.refused && wv['discard-uploads'] === true && !wv['discard-database'], JSON.stringify(wv));
writeFileSync(join(wasmerRun, 'deployment.json'), JSON.stringify({ owner: 'a', name: 'b', external_mysql: true }));
r = await runReal(['wasmer', 'remove', wasmerRun, '--keep-data', '--discard-uploads', '--confirm', 'a/b']);
ok('wasmer --keep-data --discard-uploads --confirm passes the rule', pastRule(r), `${r.code} ${r.text}`);
wv = wcheck({ 'keep-data': true });
ok('wasmer --keep-data sets no --discard-database', !wv.refused && !wv['discard-database'], JSON.stringify(wv));
wv = wcheck({ 'discard-database': true });
ok('wasmer old --discard-database with --confirm becomes --discard-database for the installer', wv['discard-database'] === true, JSON.stringify(wv));

const { checkRemovalData } = await imp('deploy/wasmer/cli.mjs');
const record = join(wasmerRun, 'deployment.json');
const expectRefusal = async (flags, pattern) => {
  try { await checkRemovalData(wasmerRun, flags); return false; }
  catch (e) { return e.exitCode === 2 && pattern.test(e.message); }
};
writeFileSync(record, JSON.stringify({ owner: 'a', name: 'b', managed_mysql: true }));
ok('managed MySQL cannot be kept before installer dispatch', await expectRefusal({ confirm: 'a/b' }, /cannot be kept.*--delete-data.*Nothing was changed/));
await checkRemovalData(wasmerRun, { confirm: 'a/b', 'discard-database': true });
r = await runReal(['wasmer', 'remove', wasmerRun, '--keep-data', '--confirm', 'a/b']);
ok('managed refusal exits 2 before package download or installer', r.code === 2 && /cannot be kept/.test(r.text), r.text);

writeFileSync(record, JSON.stringify({ owner: 'a', name: 'b', external_mysql: true }));
ok('external MySQL cannot be deleted', await expectRefusal({ confirm: 'a/b', 'discard-database': true }, /--keep-data/));
ok('wrong confirmation is refused before dispatch', await expectRefusal({ confirm: 'other/app' }, /--confirm a\/b/));
await checkRemovalData(wasmerRun, { confirm: 'a/b' });
writeFileSync(record, '{broken');
ok('invalid run record is refused', await expectRefusal({ confirm: 'a/b' }, /valid private deployment/));
writeFileSync(record, JSON.stringify({ owner: 'a', name: 'b' }));
// the inline --confirm=<name> and the no-flag note: past the rule means a request was reached (the stub refuses it), never a rule message
const fetched = [];
globalThis.fetch = async (u) => { fetched.push(String(u)); throw new Error('stop at the first request'); };
const NOTE = (await imp('deploy/provision/remove-rule.mjs')).NO_FLAG_NOTE; // the wording is asserted in messages-test.mjs; here only that it prints once
const cfEnv = { HOME: tmp, PATH: join(tmp, 'empty-path'), CLOUDFLARE_API_TOKEN: 'stand-in', CLOUDFLARE_ACCOUNT_ID: '0123456789abcdef0123456789abcdef', WFP_KV_ID: '0123456789abcdef0123456789abcdef', WFP_NAMESPACE: 'NS', WFP_SAAS_ZONE_ID: '0123456789abcdef0123456789abcdef', WP_HOSTNAME: 'blog.skyphusionwp.dev' };
const runCf = async (argv) => { const o = [], e = []; fetched.length = 0; let code; const realErr = console.error; console.error = () => {}; try { code = await shell.run(argv, cfEnv, { out: (m) => o.push(m), err: (m) => e.push(m) }); } catch (x) { code = `threw: ${x.message}`; } finally { console.error = realErr; } return { code, text: o.join('\n') + '\n' + e.join('\n'), fetched: fetched.length }; };
const ruleMsg = /--delete-data also needs|names "|opposites|goes only with|is given once/;
r = await runCf(['worker', 'remove', 'blog', '--delete-data', '--confirm=blog']);
ok('worker --confirm=<name> passes the rule and reaches a request', r.fetched > 0 && !ruleMsg.test(r.text), `${r.code} ${r.fetched} ${r.text.slice(0, 200)}`);
r = await runCf(['wfp', 'site', 'remove', 'blog', '--delete-data', '--confirm=blog']);
ok('wfp --confirm=<name> passes the rule and reaches a request', r.fetched > 0 && !ruleMsg.test(r.text), `${r.code} ${r.fetched} ${r.text.slice(0, 200)}`);
r = await runCf(['worker', 'remove', 'blog']);
ok('worker remove with no flag refuses before a request', r.code === 2 && r.fetched === 0 && /requires exactly one of --keep-data or --delete-data/.test(r.text) && !r.text.includes(NOTE), `${r.code} ${r.fetched} ${r.text.slice(0, 300)}`);
r = await runCf(['wfp', 'site', 'remove', 'blog']);
ok('wfp site remove with no flag is translated to --keep-data (pagefeather#3157), so the data is kept and #3159 cannot refuse it', r.text.includes('"pagefeather site remove blog --edge cloudflare-wfp --keep-data"') && !r.text.includes('--delete-data'), `${r.code} ${r.text.slice(0, 300)}`);
r = await runCf(['worker', 'remove', 'blog', '--keep-data']);
ok('worker --keep-data prints no note', !r.text.includes(NOTE) && r.fetched > 0, `${r.code} ${r.text.slice(0, 200)}`);
r = await runCf(['wfp', 'site', 'remove', 'blog', '--keep-data']);
ok('wfp --keep-data prints no note', !r.text.includes(NOTE), `${r.code} ${r.text.slice(0, 200)}`);

// The direct standalone entry still accepts a missing flag for MySQL.
{
  const standalone = await imp('deploy/provision/standalone.mjs');
  const out = [], err = [];
  await standalone.main(['remove', 'blog'], { HOME: tmp }, { out: m => out.push(m), err: m => err.push(m) });
  const text = err.join('\n');
  ok('direct worker: remove with no flag prints the no-flag note once', text.split(NOTE).length === 2, text);
}

// pagefeather#3250: the direct door of deploy/provision/cli.mjs (main). The shell rewrites the old spellings before cli.mjs sees
// them, so the shell tests never reach the old --keep-database handling or the no-flag note in cli.mjs; these call main itself.
const cliMain = (await imp('deploy/provision/cli.mjs')).main;
const runDirect = async (argv) => {
  const o = [], e = []; fetched.length = 0; let code = 0; const realErr = console.error; const realLog = console.log;
  console.error = () => {}; console.log = () => {};
  try { code = await cliMain(argv, cfEnv, { out: (m) => o.push(m), err: (m) => e.push(m) }); } catch (x) { e.push(String(x.message)); } finally { console.error = realErr; console.log = realLog; }
  return { code, fetched: fetched.length, text: `${o.join('\n')}\n${e.join('\n')}` };
};
r = await runDirect(['remove', 'blog', '--keep-database']);
ok('direct cli.mjs: the old --keep-database spelling keeps data and does not become --delete-data (no --confirm needed, a request is reached)', r.fetched > 0 && !ruleMsg.test(r.text), `${r.code} ${r.fetched} ${r.text.slice(0, 300)}`);
r = await runDirect(['remove', 'blog']);
ok('direct cli.mjs: remove with no flag prints the no-flag note exactly once', r.text.split(NOTE).length === 2 && r.fetched > 0, `${r.code} ${r.fetched} ${r.text.slice(0, 300)}`);
r = await runDirect(['remove', 'blog', '--keep-data']);
ok('direct cli.mjs: --keep-data prints no note', !r.text.includes(NOTE), r.text.slice(0, 200));
globalThis.fetch = realFetch;
rmSync(tmp, { recursive: true, force: true });
try { await import('./remove-choice-cases.mjs'); ok('site remove requires an explicit data choice before any edge runs', true); }
catch (e) { ok('site remove requires an explicit data choice before any edge runs', false, e.message); }
done();
