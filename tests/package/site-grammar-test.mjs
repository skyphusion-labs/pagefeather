// The new grammar, the site record, the lock, the --json envelope and every alias row (pagefeather#3157, #3203; design
// docs/engineering/cli-unification.md 3 and 4). Offline: the edges are stubbed, so this proves the decision path; the golden
// test (cli-golden-test.mjs) proves the real refusals. tests/package/mutations-test.mjs turns each check red.
import { utimesSync as importUtimes, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { harness, imp, pkgRoot } from './lib.mjs';

const { ok, done } = harness();
try { await import('./restore-token-cases.mjs'); ok('site restore token spelling matches help and refusal', true); }
catch (e) { ok('site restore token spelling matches help and refusal', false, e.message); }
try { await import('./explicit-state-cases.mjs'); ok('explicit state checks project run directories safely', true); }
catch (e) { ok('explicit state checks project run directories safely', false, e.message); }
const G = await imp('deploy/provision/grammar.mjs');
const S = await imp('deploy/provision/site-state.mjs');
const C = await imp('deploy/provision/site-command.mjs');
const shell = await imp('bin/shell.mjs');

// ---------- every alias row: old argv -> new argv, a pure function
const alias = (...argv) => G.rewriteAlias(argv)?.argv ?? null;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const rows = [
  ['worker add <n>', ['worker', 'add', 'blog'], ['site', 'add', 'blog', '--edge', 'cloudflare']],
  ['worker add --kind a <n> --hyperdrive --placement', ['worker', 'add', 'blog', '--kind', 'a', '--hyperdrive', 'hd', '--placement', 'aws:us-east-1'], ['site', 'add', 'blog', '--edge', 'cloudflare', '--db', 'mysql', '--attach', 'hd', '--placement', 'aws:us-east-1']],
  ['worker add --kind a <n> --planetscale', ['worker', 'add', 'blog', '--kind', 'a', '--planetscale'], ['site', 'add', 'blog', '--edge', 'cloudflare', '--db', 'mysql', '--create', 'planetscale']],
  ['worker remove <n> --delete-data (no --confirm added)', ['worker', 'remove', 'blog', '--delete-data'], ['site', 'remove', 'blog', '--edge', 'cloudflare', '--delete-data']],
  ['worker remove <n> --delete-data --confirm <n> (the user confirm is kept)', ['worker', 'remove', 'blog', '--delete-data', '--confirm', 'blog'], ['site', 'remove', 'blog', '--edge', 'cloudflare', '--delete-data', '--confirm', 'blog']],
  ['wfp site add --kind a <n> --hyperdrive', ['wfp', 'site', 'add', 'blog', '--kind', 'a', '--hyperdrive', 'hd'], ['site', 'add', 'blog', '--edge', 'cloudflare-wfp', '--db', 'mysql', '--attach', 'hd']],
  ['wfp site add --kind wp <n>', ['wfp', 'site', 'add', 'blog', '--kind', 'wp'], ['site', 'add', 'blog', '--edge', 'cloudflare-wfp']],
  ['wfp site remove <n> --keep-database', ['wfp', 'site', 'remove', 'blog', '--keep-database'], ['site', 'remove', 'blog', '--edge', 'cloudflare-wfp', '--keep-data']],
  ['wfp site remove <n> (no data flag keeps data)', ['wfp', 'site', 'remove', 'blog'], ['site', 'remove', 'blog', '--edge', 'cloudflare-wfp', '--keep-data']],
  ['wfp setup --zone-name', ['wfp', 'setup', '--zone-name', 'z.example'], ['edge', 'setup', '--edge', 'cloudflare-wfp', '--zone-name', 'z.example']],
  ['onboard planetscale', ['onboard', 'planetscale', '--name', 'n'], ['db', 'create', 'planetscale', '--name', 'n']],
  ['onboard external', ['onboard', 'external', '--name', 'n'], ['db', 'attach', 'external', '--name', 'n']],
  ['bunny add --kind sqlite <run-dir>', ['bunny', 'add', '--kind', 'sqlite', '/w/run/blog', '--assets', 'a'], ['site', 'add', 'blog', '--edge', 'bunny', '--state', '/w/run/blog', '--assets', 'a']],
  ['bunny add --kind mysql <run-dir> --mysql-config', ['bunny', 'add', '--kind', 'mysql', '/w/run/blog', '--mysql-config', 'm.json', '--mysql-ca', 'ca.pem'], ['site', 'add', 'blog', '--edge', 'bunny', '--state', '/w/run/blog', '--db', 'mysql', '--attach', 'm.json', '--mysql-ca', 'ca.pem']],
  ['bunny-jobs start --ledger F', ['bunny-jobs', 'start', '--ledger', '/w/run/blog/run.json'], ['site', 'jobs', 'start', 'blog', '--edge', 'bunny', '--state', '/w/run/blog']],
  ['wasmer remove <run-dir> --confirm --discard-database', ['wasmer', 'remove', '/w/run/blog', '--confirm', 'o/a', '--discard-database'], ['site', 'remove', 'blog', '--edge', 'wasmer', '--state', '/w/run/blog', '--delete-data', '--confirm', 'o/a']],
  ['preflight worker add', ['preflight', 'worker', 'add', 'blog'], ['site', 'add', 'blog', '--edge', 'cloudflare', '--preflight']],
  ['preflight wfp site add', ['preflight', 'wfp', 'site', 'add', 'blog', '--kind', 'wp'], ['site', 'add', 'blog', '--edge', 'cloudflare-wfp', '--preflight']],
];
for (const [name, from, want] of rows) ok(`alias: ${name}`, same(alias(...from), want), JSON.stringify(alias(...from)));
ok('every alias row prints one note naming the new spelling and the release it goes in', rows.every(([, from, want]) => {
  const n = G.rewriteAlias(from)?.note;
  return typeof n === 'string' && !n.includes('\n') && n.includes(`"pagefeather ${want.join(' ')}"`) && n.includes(G.ALIAS_REMOVE_IN);
}));
// B1: an alias always names the edge its old command ran on, so a local record for another edge cannot redirect it.
{
  const want = { worker: 'cloudflare', wfp: 'cloudflare-wfp', bunny: 'bunny', 'bunny-jobs': 'bunny', wasmer: 'wasmer' };
  for (const [name, from, to] of rows) {
    const old = from[0] === 'preflight' ? from[1] : from[0];
    if (!Object.hasOwn(want, old)) continue;
    const i = to.indexOf('--edge');
    ok(`B1 the alias names its edge: ${name}`, i > 0 && to[i + 1] === want[old], JSON.stringify(to));
  }
}
// An old spelling that cannot be translated faithfully is NOT rewritten: it runs as it did.
for (const [name, from] of [
  ['worker add with --kind wp and --hyperdrive (the old command refuses it)', ['worker', 'add', 'blog', '--kind', 'wp', '--hyperdrive', 'hd']],
  ['worker add --kind a with both --hyperdrive and --planetscale', ['worker', 'add', 'blog', '--kind', 'a', '--hyperdrive', 'hd', '--planetscale']],
  ['worker add --kind=a (the = form)', ['worker', 'add', 'blog', '--kind=a', '--hyperdrive', 'hd']],
  ['worker add with a name that is not a site name', ['worker', 'add', 'Bad_Name']],
  ['worker preview (no new verb)', ['worker', 'preview', 'add', 'blog']],
  ['wfp site remove with --keep-database and --delete-data', ['wfp', 'site', 'remove', 'blog', '--keep-database', '--delete-data']],
  ['bunny add whose run-dir is not a site name', ['bunny', 'add', '--kind', 'sqlite', '/w/Run_Dir']],
  ['bunny-jobs with a ledger that is not run.json', ['bunny-jobs', 'start', '--ledger', '/w/x.json']],
  ['wasmer remove with neither data flag', ['wasmer', 'remove', '/w/run/blog', '--confirm', 'o/a']],
  ['onboard vultr (not a package provider)', ['onboard', 'vultr']],
  ['a command with no alias', ['azion', 'add', 'x']],
]) ok(`no alias (the old spelling runs unchanged): ${name}`, alias(...from) === null);
ok('a run dir with a trailing slash names the site', alias('bunny', 'add', '--kind', 'sqlite', '/w/run/blog/')?.[2] === 'blog');
{ const t0 = Date.now(); const r = alias('bunny', 'add', '--kind', 'sqlite', `/w/run/blog${'/'.repeat(200000)}x`); ok('a long run of slashes is answered at once', Date.now() - t0 < 1000 && (r === null || Array.isArray(r))); }
ok('a long run of trailing slashes still names the site', alias('bunny', 'add', '--kind', 'sqlite', `/w/run/blog${'/'.repeat(200000)}`)?.[2] === 'blog');
// A round trip: the new argv gives the legacy argv the old command would have run.
const legacyOf = (argv) => { const p = G.parseSite(argv.slice(1)); return G.toLegacy({ edge: p.shell.edge ?? 'cloudflare', ...p }, p.shell.state)?.argv; };
// A throw from the parser is a named FAIL, never an uncaught crash: the mutation harness counts a mutant killed only on a FAIL line.
const legacyOk = (argv) => { try { return legacyOf(argv); } catch (e) { return `THROWN: ${e.message}`; } };
ok('round trip: worker add --kind a', same(legacyOf(alias('worker', 'add', 'blog', '--kind', 'a', '--hyperdrive', 'hd', '--placement', 'aws:us-east-1')), ['add', 'blog', '--kind', 'a', '--hyperdrive', 'hd', '--placement', 'aws:us-east-1']));
ok('round trip: worker add --kind a --planetscale', same(legacyOf(alias('worker', 'add', 'blog', '--kind', 'a', '--planetscale')), ['add', 'blog', '--kind', 'a', '--planetscale']));
ok('round trip: worker add (sqlite)', same(legacyOf(alias('worker', 'add', 'blog')), ['add', 'blog']));
ok('round trip: bunny add --kind sqlite', same(legacyOf(alias('bunny', 'add', '--kind', 'sqlite', '/w/run/blog', '--assets', 'a')), ['add', '/w/run/blog', '--kind', 'sqlite', '--assets', 'a']));

// ---------- the grammar
const SiteErrorOf = () => S.SiteError;
const refuses = (fn) => { try { fn(); return null; } catch (e) { return e; } };
let e = refuses(() => G.parseSite(['add', 'blog', '--edge', 'nowhere']));
ok('an unknown edge is a usage refusal, exit 2', e?.kind === 'usage' && e.exitCode === 2);
e = refuses(() => G.parseSite(['add', 'blog', '--edge', 'bunny', '--edge', 'azion']));
ok('a shell flag given twice is refused', e?.kind === 'usage');
e = refuses(() => G.parseSite(['add', 'blog', '--state']));
ok('a shell flag with no value is refused', e?.kind === 'usage');
e = refuses(() => G.parseSite(['frobnicate', 'blog']));
ok('an unknown site verb is refused', e?.kind === 'usage');
e = refuses(() => G.parseSite(['add']));
ok('site add with no site is refused', e?.kind === 'usage');
ok('--flag=value is read for a shell flag', G.parseSite(['add', 'blog', '--edge=bunny']).shell.edge === 'bunny');
ok('list takes no site', G.parseSite(['list']).site === undefined);
ok('jobs takes a sub-verb then the site', (() => { const p = G.parseSite(['jobs', 'start', 'blog']); return p.sub === 'start' && p.site === 'blog'; })());
e = refuses(() => G.parseSite(['jobs', 'bogus', 'blog']));
ok('a jobs sub-verb outside start, check, stop is refused', e?.kind === 'usage');
ok('every other flag passes through untouched, in order', same(G.parseSite(['add', 'blog', '--edge', 'bunny', '--assets', 'a', '--public']).rest, ['--assets', 'a', '--public']));
const L = (argv, runDir) => { const p = G.parseSite(argv); return G.toLegacy({ edge: p.shell.edge ?? 'cloudflare', ...p }, runDir); };
ok('default edge and db: cloudflare, SQLite, no --kind', same(L(['add', 'blog']).argv, ['add', 'blog']) && L(['add', 'blog']).command === 'cloudflare');
ok('cloudflare mysql attach is --kind a --hyperdrive', same(L(['add', 'b', '--db', 'mysql', '--attach', 'hd']).argv, ['add', 'b', '--kind', 'a', '--hyperdrive', 'hd']));
ok('cloudflare mysql create planetscale is --kind a --planetscale', same(L(['add', 'b', '--db', 'mysql', '--create', 'planetscale']).argv, ['add', 'b', '--kind', 'a', '--planetscale']));
e = refuses(() => L(['add', 'b', '--db', 'mysql']));
ok('MySQL with no --attach or --create is refused: there is no default (#2301)', e?.kind === 'usage' && /no default/.test(e.message));
e = refuses(() => L(['add', 'b', '--db', 'mysql', '--attach', 'x', '--create', 'planetscale']));
ok('MySQL with both --attach and --create is refused', e?.kind === 'usage');
e = refuses(() => L(['add', 'b', '--attach', 'x']));
ok('--attach with SQLite is refused', e?.kind === 'usage');
e = refuses(() => L(['add', 'b', '--db', 'mysql', '--create', 'aws']));
ok('an unsupported --create provider is kind unsupported', e?.kind === 'unsupported');
e = refuses(() => L(['status', 'b', '--db', 'sqlite']));
ok('--db on a verb other than add is refused', e?.kind === 'usage');
e = refuses(() => L(['add', 'b', '--kind', 'wp']));
ok('the old --kind on site add is refused and names the new flags', e?.kind === 'usage' && /--db/.test(e.message));
e = refuses(() => L(['jobs', 'start', 'b']));
ok('site jobs on cloudflare is unsupported', e?.kind === 'unsupported' && e.exitCode === 2);
e = refuses(() => L(['status', 'b', '--edge', 'bunny'], '/r'));
ok('a verb an edge lacks is unsupported', e?.kind === 'unsupported');
ok('wfp add sqlite is --kind wp, mysql attach is --kind a', same(L(['add', 'b', '--edge', 'cloudflare-wfp']).argv, ['site', 'add', 'b', '--kind', 'wp']) && same(L(['add', 'b', '--edge', 'cloudflare-wfp', '--db', 'mysql', '--attach', 'hd']).argv, ['site', 'add', 'b', '--kind', 'a', '--hyperdrive', 'hd']));
ok('bunny: sqlite is --kind sqlite, mysql attach is --mysql-config, the run dir comes first', same(L(['add', 'b', '--edge', 'bunny', '--assets', 'a'], '/r').argv, ['add', '/r', '--kind', 'sqlite', '--assets', 'a']) && same(L(['add', 'b', '--edge', 'bunny', '--db', 'mysql', '--attach', 'm.json'], '/r').argv, ['add', '/r', '--kind', 'mysql', '--mysql-config', 'm.json']));
ok('bunny jobs is bunny-jobs with the ledger in the run dir', same(L(['jobs', 'start', 'b', '--edge', 'bunny'], '/r'), { command: 'bunny-jobs', argv: ['start', '--ledger', '/r/run.json'] }));
ok('wasmer: managed MySQL is --managed-mysql; SQLite is unsupported', same(L(['add', 'b', '--edge', 'wasmer', '--db', 'mysql', '--create', 'wasmer'], '/r').argv, ['add', '/r', '--managed-mysql']) && refuses(() => L(['add', 'b', '--edge', 'wasmer'], '/r'))?.kind === 'unsupported');
ok('wasmer restore takes the bundle as a positional', same(L(['restore', 'b', '--edge', 'wasmer', '--from', 'bundle.tgz'], '/r').argv, ['restore', '/r', 'bundle.tgz']));
ok('fastedge mysql attach is --bridge-config', same(L(['add', 'b', '--edge', 'fastedge', '--db', 'mysql', '--attach', 'br.json'], '/r').argv, ['add', '/r', '--kind', 'mysql', '--bridge-config', 'br.json']));
ok('azion refuses a database at site add', refuses(() => L(['add', 'b', '--edge', 'azion', '--db', 'mysql', '--attach', 'm.json'], '/r'))?.kind === 'unsupported');
ok('cloudflare check is the legacy doctor', same(L(['check', 'blog']).argv, ['doctor', 'blog']));
ok('edge setup: wfp, azion (needs --state) and an unsupported edge', (() => {
  const t = (argv) => { const p = G.parseEdge(argv); return G.toLegacyEdge({ ...p, edge: p.shell.edge }); };
  return same(t(['setup', '--edge', 'cloudflare-wfp', '--zone-name', 'z']).argv, ['setup', '--zone-name', 'z'])
    && same(t(['setup', '--edge', 'azion', '--state', '/r', '--attach', 'm.json']).argv, ['setup', '/r', '--mysql-config', 'm.json'])
    && refuses(() => t(['setup', '--edge', 'azion']))?.kind === 'usage'
    && refuses(() => t(['setup', '--edge', 'bunny', '--state', '/r']))?.kind === 'unsupported';
})());
ok('db: create takes planetscale and azure, attach takes external, aws and gcp; the provider is required', refuses(() => G.parseDb(['create', 'external']))?.kind === 'usage' && refuses(() => G.parseDb(['attach']))?.kind === 'usage' && G.parseDb(['attach', 'gcp', '--name', 'n']).provider === 'gcp');

// ---------- the record, the lock and the commands, in a scratch directory
const tmp = mkdtempSync(join(tmpdir(), 'pf-site-grammar-'));
const cwd0 = process.cwd();
process.chdir(tmp);
try {
  const TOKEN = 'tok-cf-secret-value-7b1f9c';
  const env = { CLOUDFLARE_API_TOKEN: TOKEN, HOME: tmp };
  const calls = [];
  let code = 0;
  const load = async (command) => async (argv, cenv, io) => { calls.push({ command, argv, token: cenv.CLOUDFLARE_API_TOKEN }); io.out(`ran ${command} ${argv.join(' ')}`); io.err('stderr line'); return code; };
  const sink = () => { const out = []; const err = []; return { out: (m) => out.push(m), err: (m) => err.push(m), outL: out, errL: err }; };
  const site = async (argv, o = {}) => {
    const io = sink(); const before = calls.length;
    let r; let thrown = null;
    try { r = await C.siteMain(argv, o.env ?? env, io, { load }); } catch (x) { thrown = x; }
    return { r, thrown, io, ran: calls.length - before, last: calls.at(-1) };
  };
  for (const edge of ['cloudflare', 'cloudflare-wfp', 'azion', 'fastedge', 'wasmer', 'bunny']) {
    for (const verb of ['add', 'update']) {
      const help = G.siteUsageFor([verb, '--edge', edge, '--help']);
      ok(`${edge} ${verb} explains Redis availability`, help.includes('Upstash Redis') && help.includes('issues/3478'), help);
      for (const flag of ['--upstash', '--terraform-upstash', '--object-cache', '--object-cache=private-value', '--object-cache-backend=redis']) {
        if (verb === 'add' && edge === 'bunny' && flag === '--terraform-upstash') continue;
        const args = [verb, 'redischeck', '--edge', edge, '--json', flag];
        const result = await site(args);
        const error = JSON.parse(result.io.outL[0] ?? '{}').error;
        ok(`${edge} ${verb} refuses ${flag} before dispatch`, result.r === 2 && !result.ran &&
          error?.kind === 'usage' && error.message.includes(flag.split('=')[0]) &&
          error.message.includes(`usage: pagefeather site ${verb} `) && /Upstash Redis/.test(error.message) && /issues\/3478/.test(error.message) &&
          !JSON.stringify(result.io).includes('private-value'), result.io.errL.join(' '));
      }
    }
  }
  const managed = await site(['add', 'redisblog', '--edge', 'bunny', '--terraform-upstash', 'fixture']);
  ok('Bunny add still forwards the Terraform directory', managed.r === 0 && managed.ran === 1 &&
    managed.last.argv.includes('--terraform-upstash') && managed.last.argv.includes('fixture'), JSON.stringify(managed.last));
  const HD1 = "0123456789abcdef0123456789abcdef"; // a Hyperdrive config id
  const go2 = async (m) => m; // the message is what the shell prints after its own scrub
  const state = join(tmp, 'state');
  let s = await site(['add', 'blog', '--state', state]);
  ok('site add runs the edge once with the legacy argv', s.r === 0 && s.ran === 1 && s.last.command === 'cloudflare' && same(s.last.argv, ['add', 'blog']), JSON.stringify(s.last));
  const recPath = join(state, 'sites', 'blog.json');
  ok('site add writes the record', existsSync(recPath));
  const rec = JSON.parse(readFileSync(recPath, 'utf8'));
  ok('the record names the edge, the database and the credential reference', rec.schema === 1 && rec.site === 'blog' && rec.edge === 'cloudflare' && same(rec.db, { engine: 'sqlite' }) && rec.credentials.cloudflare === 'env:CLOUDFLARE_API_TOKEN', JSON.stringify(rec));
  ok('the record holds no credential VALUE', !readFileSync(recPath, 'utf8').includes(TOKEN));
  ok('the record file is mode 600 and its directories are mode 700', (statSync(recPath).mode & 0o777) === 0o600 && (statSync(join(state, 'sites')).mode & 0o777) === 0o700 && (statSync(state).mode & 0o777) === 0o700, (statSync(recPath).mode & 0o777).toString(8));
  ok('a record with a value in a credential slot is refused at write time', refuses(() => S.writeRecord(state, { schema: 1, site: 'x', edge: 'cloudflare', db: { engine: 'sqlite' }, credentials: { cloudflare: TOKEN } })) instanceof TypeError);
  ok('no lock file is left behind', !existsSync(join(state, 'sites', 'blog.lock')));

  s = await site(['add', 'shop', '--state', state, '--db', 'mysql', '--attach', HD1, '--placement', 'aws:us-east-1']);
  ok('MySQL attach records the engine, the mode and the reference', (() => { const r = JSON.parse(readFileSync(join(state, 'sites', 'shop.json'), 'utf8')); return r.db.engine === 'mysql' && r.db.mode === 'attach' && r.db.ref === HD1; })());
  s = await site(['add', 'bad', '--state', state, '--db', 'mysql']);
  ok('MySQL with no database choice: refused before the edge runs, no record', s.thrown?.kind === 'usage' && s.ran === 0 && !existsSync(join(state, 'sites', 'bad.json')));
  s = await site(['add', 'Bad_Name', '--state', state]);
  ok('a bad site name is refused before the edge runs', s.thrown?.kind === 'usage' && s.ran === 0);

  // an edge is read from the record; a mismatch is refused
  s = await site(['status', 'blog', '--state', state]);
  ok('after add, status needs no --edge: the record names it', s.r === 0 && s.last.command === 'cloudflare' && same(s.last.argv, ['status', 'blog']));
  s = await site(['status', 'blog', '--state', state, '--edge', 'cloudflare-wfp']);
  ok('--edge that disagrees with the record is refused', s.thrown?.kind === 'refused' && s.ran === 0);
  writeFileSync(recPath, '{not json');
  s = await site(['status', 'blog', '--state', state]);
  ok('a record that is not valid JSON is refused, not guessed', s.thrown?.kind === 'refused' && s.ran === 0);
  rmSync(recPath);

  // exit codes and the record
  code = 3; s = await site(['add', 'half', '--state', state]);
  ok('a partly done add (exit 3) keeps a record so the rest can be finished', s.r === 3 && existsSync(join(state, 'sites', 'half.json')));
  code = 1; s = await site(['add', 'failed', '--state', state]);
  ok('a failed add (exit 1) writes no record', s.r === 1 && !existsSync(join(state, 'sites', 'failed.json')));
  code = 0; s = await site(['add', 'dry', '--state', state, '--preflight']);
  ok('--preflight writes no record', !existsSync(join(state, 'sites', 'dry.json')));
  code = 2; s = await site(['remove', 'half', '--state', state, '--keep-data']);
  ok('a refused remove keeps the record', s.r === 2 && existsSync(join(state, 'sites', 'half.json')));
  code = 0; s = await site(['remove', 'half', '--state', state, '--keep-data']);
  ok('a done remove deletes the record', s.r === 0 && !existsSync(join(state, 'sites', 'half.json')));
  s = await site(['remove', 'shop', '--state', state, '--keep-data']);
  ok('a second done remove deletes its record too', !existsSync(join(state, 'sites', 'shop.json')));

  // Both hostname spellings must identify the same record and lock (#3489).
  {
    const dir = join(tmp, 'hostname-state');
    S.writeRecord(dir, { schema: 1, site: 'demo', edge: 'cloudflare-wfp', db: { engine: 'sqlite' }, credentials: {} });
    for (const action of ['add', 'status']) {
      const flags = action === 'add' ? ['--domain', 'shop.example.com', '--mode', 'delegated'] : ['--read-only'];
      for (const words of [['demo', action], [action, 'demo']]) {
        const argv = ['hostname', ...words, ...flags, '--state', dir, '--json'];
        const label = argv.slice(0, 3).join(' ');
        const free = await site(argv);
        ok(label + ' infers the target record and reports its site', free.r === 0 && free.ran === 1 &&
          free.last.command === 'cloudflare-wfp' && same(free.last.argv, ['site', 'hostname', action, 'demo', ...flags]) &&
          JSON.parse(free.io.outL[0]).site === 'demo');
        await S.withLock(dir, 'demo', async () => {
          const held = await site([...argv, '--edge', 'cloudflare-wfp']);
          const result = JSON.parse(held.io.outL[0]);
          ok(label + ' respects the target lock', held.r === 2 && held.ran === 0 && result.site === 'demo' && result.error?.kind === 'locked');
        });
      }
    }
  }

  // the lock
  await S.withLock(state, 'held', async () => {
    s = await site(['update', 'held', '--state', state]);
    ok('a site held by a live process is refused: exit 2, kind locked, the edge is not run', s.thrown?.kind === 'locked' && s.thrown.exitCode === 2 && s.ran === 0);
    s = await site(['update', 'held', '--state', state, '--json']);
    const env1 = JSON.parse(s.io.outL.join(''));
    ok('the lock refusal under --json is the envelope with error.kind locked and code 2', s.r === 2 && env1.error.kind === 'locked' && env1.code === 2 && env1.ok === false);
    s = await site(['status', 'held', '--state', state]);
    ok('a read-only verb does not take the lock', s.r === 0 && s.ran === 1);
  });
  mkdirSync(join(state, 'sites'), { recursive: true });
  writeFileSync(join(state, 'sites', 'stale.lock'), '2147483646\n');
  s = await site(['update', 'stale', '--state', state]);
  ok('a lock whose process is gone is stolen', s.r === 0 && s.ran === 1);
  ok('the lock is released after the run', !existsSync(join(state, 'sites', 'stale.lock')));

  // the envelope
  s = await site(['add', 'blog2', '--state', state, '--json']);
  ok('--json: stdout is ONE object with the versioned shape', s.io.outL.length === 1 && (() => { const j = JSON.parse(s.io.outL[0]); return j.schema === 1 && j.ok === true && j.code === 0 && j.command === 'site add' && j.site === 'blog2' && j.error === null && Array.isArray(j.result.output) && j.result.output[0].startsWith('ran cloudflare add blog2'); })(), s.io.outL.join('|'));
  ok('--json: the edge text is on stderr, never mixed into stdout', s.io.errL.includes('stderr line') && !s.io.outL[0].includes('stderr line'));
  s = await site(['jobs', 'start', 'blog2', '--state', state, '--json']);
  { const j = JSON.parse(s.io.outL[0]); ok('--json on a refusal: exit 2, kind unsupported, the human error on stderr', s.r === 2 && j.ok === false && j.code === 2 && j.error.kind === 'unsupported' && s.io.errL.some((l) => l.startsWith('error:')), s.io.outL[0]); }
  s = await site(['add', 'x', '--edge', 'nowhere', '--json']);
  { const j = JSON.parse(s.io.outL[0]); ok('--json on a usage error: exit 2, kind usage', s.r === 2 && j.error.kind === 'usage'); }
  code = 1; s = await site(['update', 'blog2', '--state', state, '--json']);
  { const j = JSON.parse(s.io.outL[0]); ok('--json on an edge failure (exit 1): kind provider', s.r === 1 && j.error.kind === 'provider' && j.code === 1); }
  code = 3; s = await site(['update', 'blog2', '--state', state, '--json']);
  { const j = JSON.parse(s.io.outL[0]); ok('--json on a partly done run (exit 3): kind partial', s.r === 3 && j.error.kind === 'partial' && j.ok === false); }
  code = 0;
  s = await site(['update', 'blog2', '--state', state]);
  ok('without --json the shell prints the edge output as before (stdout is the edge text)', s.io.outL[0].startsWith('ran cloudflare update blog2'));

  // credentials: env, a mode 600 file, or a profile; one source only
  const tf = join(tmp, 'token.txt');
  writeFileSync(tf, `${TOKEN}\n`, { mode: 0o600 });
  s = await site(['add', 'fromfile', '--state', state, '--cloudflare-token-file', tf], { env: { HOME: tmp } });
  ok('--cloudflare-token-file supplies the credential to the edge', s.r === 0 && s.last.token === TOKEN);
  ok('its record holds the file path, not the token', (() => { const t = readFileSync(join(state, 'sites', 'fromfile.json'), 'utf8'); return t.includes(`file:${tf}`) && !t.includes(TOKEN); })());
  s = await site(['add', 'both', '--state', state, '--cloudflare-token-file', tf]);
  ok('a token file AND CLOUDFLARE_API_TOKEN is refused: one source', s.thrown?.kind === 'usage' && s.ran === 0);
  chmodSync(tf, 0o644);
  s = await site(['add', 'open', '--state', state, '--cloudflare-token-file', tf], { env: { HOME: tmp } });
  ok('a token file that is not mode 600 is refused, kind auth, before the edge runs', s.thrown?.kind === 'auth' && s.ran === 0);
  s = await site(['add', 'nofile', '--state', state, '--cloudflare-token-file', join(tmp, 'nope')], { env: { HOME: tmp } });
  ok('a missing token file is refused, kind auth', s.thrown?.kind === 'auth' && s.ran === 0);
  s = await site(['add', 'prof', '--state', state, '--profile', 'work'], { env: { HOME: tmp } });
  ok('--profile reaches the edge as --profile <name> and records profile:<name>', s.r === 0 && same(s.last.argv, ['--profile', 'work', 'add', 'prof']) && JSON.parse(readFileSync(join(state, 'sites', 'prof.json'), 'utf8')).credentials.cloudflare === 'profile:work');
  s = await site(['add', 'prof2', '--edge', 'bunny', '--profile', 'work']);
  ok('--profile on an edge other than cloudflare is refused', s.thrown?.kind === 'unsupported' && s.ran === 0);
  s = await site(['add', 'pre', '--edge', 'bunny', '--preflight']);
  ok('--preflight on an edge with no preflight is refused as unsupported', s.thrown?.kind === 'unsupported' && s.ran === 0);

  // run-dir edges: the record is in ./.pagefeather, --state is the run dir
  s = await site(['add', 'rd', '--edge', 'bunny', '--state', join(tmp, 'run', 'rd'), '--assets', 'a', '--bunny-key-file', join(tmp, 'bk')]);
  ok('a run-dir edge: --state is the run dir the installer gets', s.last.command === 'bunny' && s.last.argv[0] === 'add' && s.last.argv[1] === join(tmp, 'run', 'rd'));
  ok('its record is in ./.pagefeather/sites and points at the run dir, with the key file by reference', (() => { const r = JSON.parse(readFileSync(join(tmp, '.pagefeather', 'sites', 'rd.json'), 'utf8')); return r.edge === 'bunny' && r.runDir === join(tmp, 'run', 'rd') && r.credentials.bunny === `file:${join(tmp, 'bk')}`; })());
  s = await site(['check', 'rd']);
  ok('a later verb finds the edge and the run dir in the record', s.last.command === 'bunny' && same(s.last.argv, ['check', join(tmp, 'run', 'rd')]));
  s = await site(['jobs', 'check', 'rd']);
  ok('site jobs on bunny runs bunny-jobs with the ledger in the run dir', s.last.command === 'bunny-jobs' && same(s.last.argv, ['check', '--ledger', join(tmp, 'run', 'rd', 'run.json')]));
  s = await site(['list', '--edge', 'bunny']);
  ok('site list on a run-dir edge lists its records', s.r === 0 && s.io.outL.join().startsWith('rd\t'), s.io.outL.join());
  chmodSync(tf, 0o600);
  s = await site(['add', 'azz', '--edge', 'azion', '--state', join(tmp, 'run', 'azz'), '--cloudflare-token-file', tf]);
  ok('azion keeps its own --cloudflare-token-file', s.last.argv.includes('--cloudflare-token-file'));
  s = await site(['add', 'bz', '--edge', 'bunny', '--cloudflare-token-file', tf]);
  ok('--cloudflare-token-file on an edge that does not take it is refused', s.thrown?.kind === 'usage');

  // cloudflare list rebuilds a missing record from the account, never overwrites one
  const listState = join(tmp, 'liststate');
  code = 0;
  const loadList = async () => async (argv, cenv, io) => { io.out('alpha\twp'); io.out('beta\ta'); io.out('gamma\t?'); return 0; };
  const io2 = sink();
  S.writeRecord(listState, { schema: 1, site: 'alpha', edge: 'cloudflare', db: { engine: 'sqlite', note: 'kept' }, credentials: {} });
  await C.siteMain(['list', '--edge', 'cloudflare', '--state', listState], env, io2, { load: loadList });
  ok('site list rebuilds a missing record (a is MySQL) and leaves an existing one alone, and skips a kind it cannot read',
    S.readRecord(listState, 'beta')?.db.engine === 'mysql' && S.readRecord(listState, 'alpha')?.db.note === 'kept' && S.readRecord(listState, 'gamma') === null);

  const { metadataDocument } = await imp('deploy/provision/discovery.mjs');
  const list = (await metadataDocument()).commands.find(command => command.id === 'site list');
  ok('Cloudflare list writes a local record and declares the effect',
    S.readRecord(listState, 'beta') && list.effect === 'local-write' && list.exposure === 'local');

  // Only the real list rebuilds records. The preflight describes its effect (#4266).
  for (const flags of [[], ['--json']]) {
    const io = sink();
    const savedFetch = globalThis.fetch;
    globalThis.fetch = async () => Response.json({ success: true, result: [] });
    const rc = await C.siteMain(['list', '--edge', 'cloudflare', '--state', listState, '--preflight', ...flags],
      { ...env, CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32) }, io).finally(() => { globalThis.fetch = savedFetch; });
    const text = io.outL.join('');
    ok('list preflight describes local writes ' + flags.join(' '), rc === 0 && (flags.length
      ? JSON.parse(text).result.report.writes === list.effect
      : text.includes('local records') && text.includes('no account writes')), text);
  }

  // db and edge
  const onboardCalls = [];
  const onboard = async (argv) => { onboardCalls.push(argv); return 0; };
  let ioD = sink();
  ok('db create planetscale --preflight is onboard --check', await C.dbMain(['create', 'planetscale', '--name', 'n', '--preflight'], env, ioD, { onboard }) === 0 && same(onboardCalls[0], ['planetscale', '--name', 'n', '--check']));
  ioD = sink();
  ok('db attach external --preflight is unsupported (no read-only check)', await C.dbMain(['attach', 'external', '--preflight', '--json'], env, ioD, { onboard }) === 2 && JSON.parse(ioD.outL[0]).error.kind === 'unsupported');
  ioD = sink();
  ok('db attach external runs onboard external', await C.dbMain(['attach', 'external', '--name', 'n'], env, ioD, { onboard }) === 0 && same(onboardCalls.at(-1), ['external', '--name', 'n']));
  ioD = sink();
  ok('edge setup --edge azion runs azion setup on the run dir', await C.edgeMain(['setup', '--edge', 'azion', '--state', '/r', '--source', '/s'], env, ioD, { load }) === 0 && same(calls.at(-1).argv, ['setup', '/r', '--source', '/s']) && calls.at(-1).command === 'azion');
  ok('edge setup --edge cloudflare-wfp runs the wfp setup', await C.edgeMain(['setup', '--edge', 'cloudflare-wfp', '--zone-name', 'z'], env, sink(), { load }) === 0 && same(calls.at(-1).argv, ['setup', '--zone-name', 'z']));
  ok('edge teardown on an edge without one is unsupported', (await C.edgeMain(['teardown', '--edge', 'azion', '--state', '/r', '--json'], env, (ioD = sink()), { load })) === 2 && JSON.parse(ioD.outL[0]).error.kind === 'unsupported');

  // B1: with a cloudflare-wfp record for the site, each worker alias still runs the worker edge, or is refused
  {
    const b1 = join(tmp, 'b1');
    S.writeRecord(b1, { schema: 1, site: 'blog', edge: 'cloudflare-wfp', db: { engine: 'sqlite' }, credentials: {} });
    for (const [name, from] of rows.filter(([, f]) => f[0] === 'worker' || (f[0] === 'preflight' && f[1] === 'worker'))) {
      const nv = G.rewriteAlias(from).argv.slice(1);
      const before = calls.length;
      const r = await site([...nv, '--state', b1]);
      const ran = calls.slice(before).map((c) => c.command);
      ok(`B1 a wfp record cannot redirect: ${name}`, !ran.includes('cloudflare-wfp') && (r.thrown?.kind === 'refused' || r.r === 2 || ran.every((c) => c === 'cloudflare')), `${ran} ${r.thrown?.message ?? ''}`);
    }
  }
  // S1: a token read from --cloudflare-token-file is scrubbed from stdout, stderr and the envelope
  {
    chmodSync(tf, 0o600);
    const echo = async () => async (a, cenv, io) => { io.out(`t:${cenv.CLOUDFLARE_API_TOKEN}`); io.err(`e:${cenv.CLOUDFLARE_API_TOKEN}`); throw new Error(`boom ${cenv.CLOUDFLARE_API_TOKEN}`); };
    for (const json of [true, false]) {
      const io = sink();
      let thrown = null;
      try { await C.siteMain(['update', 'blog', '--state', join(tmp, 's1'), '--cloudflare-token-file', tf, ...(json ? ['--json'] : [])], { HOME: tmp }, io, { load: echo }); } catch (x) { thrown = x; }
      const all = [...io.outL, ...io.errL].join('\n');
      ok(`S1 the file token never appears (json=${json})`, !all.includes(TOKEN) && (json ? all.includes('t:') && all.includes('e:') : true), all.slice(0, 200));
      if (!json) ok('S1 the thrown error is scrubbed by the caller env too (the lines printed are clean)', !io.outL.join('').includes(TOKEN));
    }
  }
  // S1b: a thrown error WITHOUT --json is scrubbed with the effective env too (no file token on stderr)
  {
    const thrower = async () => async (a, cenv) => { throw new Error(`fetch failed: Bearer ${cenv.CLOUDFLARE_API_TOKEN}`); };
    for (const [name, run] of [
      ['site status', (io) => C.siteMain(['status', 'blog', '--state', join(tmp, 's1b'), '--cloudflare-token-file', tf], { HOME: tmp }, io, { load: thrower })],
      ['edge setup', (io) => C.edgeMain(['setup', '--edge', 'cloudflare-wfp', '--cloudflare-token-file', tf, '--zone-name', 'z'], { HOME: tmp }, io, { load: thrower })],
    ]) {
      const io = sink(); let msg = '';
      try { await run(io); } catch (x) { msg = String(x.message); }
      const g = await go2(msg);
      ok(`S1b ${name}: the thrown message carries no file token`, msg.includes('fetch failed') && !msg.includes(TOKEN) && !g.includes(TOKEN), msg);
    }
  }
  // S2: the lock is never seen empty; an unreadable lock is held; only the owner releases
  {
    const s2 = join(tmp, 's2');
    mkdirSync(join(s2, 'sites'), { recursive: true, mode: 0o700 });
    for (const [what, text] of [['empty', ''], ['unparseable', 'garbage\n']]) {
      writeFileSync(join(s2, 'sites', 'x.lock'), text);
      s = await site(['update', 'x', '--state', s2]);
      ok(`S2 an ${what} lock is held, not stolen`, s.thrown?.kind === 'locked' && s.ran === 0 && existsSync(join(s2, 'sites', 'x.lock')));
      rmSync(join(s2, 'sites', 'x.lock'));
    }
    await S.withLock(s2, 'y', async () => { writeFileSync(join(s2, 'sites', 'y.lock'), '2147483646\n'); });
    ok('S2 a lock now held by another pid is not removed by the old owner', existsSync(join(s2, 'sites', 'y.lock')) && readFileSync(join(s2, 'sites', 'y.lock'), 'utf8').startsWith('2147483646'));
    rmSync(join(s2, 'sites', 'y.lock'));
    await S.withLock(s2, 'z', async () => {});
    ok('S2 no temp file is left behind', readdirSync(join(s2, 'sites')).length === 0);
  }
  // S3: --profile on edge setup is refused
  {
    const n0 = calls.length;
    const io = sink();
    const r = await C.edgeMain(['setup', '--edge', 'cloudflare-wfp', '--profile', 'work', '--zone-name', 'z', '--json'], env, io, { load });
    ok('S3 edge setup --profile is refused as unsupported and nothing runs', r === 2 && JSON.parse(io.outL[0]).error.kind === 'unsupported' && calls.length === n0);
  }
  // S4: records are validated
  {
    const s4 = join(tmp, 's4');
    mkdirSync(join(s4, 'sites'), { recursive: true, mode: 0o700 });
    writeFileSync(join(s4, 'sites', 'odd.json'), JSON.stringify({ schema: 1, site: 'odd', edge: 'nowhere', credentials: {} }));
    s = await site(['status', 'odd', '--state', s4]);
    ok('S4 an unknown edge in a record is a refusal, not a TypeError', s.thrown instanceof SiteErrorOf() && s.thrown.kind === 'refused' && s.ran === 0, String(s.thrown));
    writeFileSync(join(s4, 'sites', 'rel.json'), JSON.stringify({ schema: 1, site: 'rel', edge: 'bunny', runDir: 'relative/dir', credentials: {} }));
    s = await site(['status', 'rel', '--state', s4]);
    ok('S4 a relative runDir in a record is refused', s.thrown?.kind === 'refused' && s.ran === 0);
    writeFileSync(join(s4, 'sites', 'nodir.json'), JSON.stringify({ schema: 1, site: 'nodir', edge: 'wasmer', credentials: {} }));
    s = await site(['status', 'nodir', '--state', s4]);
    ok('S4 a run-dir edge record with no runDir is refused', s.thrown?.kind === 'refused' && s.ran === 0);
    s = await site(['status', 'rd', '--state', join(tmp, 'elsewhere')]);
    ok('S4 --state that disagrees with the recorded runDir is refused', s.thrown?.kind === 'refused' && /run directory/.test(s.thrown.message) && s.ran === 0, String(s.thrown?.message));
  }
  // An explicit account state miss must not inherit another project's edge (#3490).
  {
    const dir = join(tmp, 'account-state');
    const record = { schema: 1, site: 'isolated', edge: 'cloudflare-wfp', db: { engine: 'sqlite' }, credentials: {} };
    S.writeRecord(S.DEFAULT_STATE, record);
    s = await site(['status', record.site, '--state', dir, '--json']);
    ok('an explicit miss uses the default edge despite a project WfP record',
      s.r === 0 && s.ran === 1 && s.last.command === 'cloudflare' && JSON.parse(s.io.outL[0]).site === record.site);
    s = await site(['update', record.site]);
    ok('omitting --state still selects the project record', s.r === 0 && s.ran === 1 && s.last.command === record.edge);
    S.writeRecord(dir, record);
    S.writeRecord(S.DEFAULT_STATE, { ...record, edge: 'cloudflare' });
    s = await site(['update', record.site, '--state', dir]);
    ok('an explicit record still selects its own edge', s.r === 0 && s.ran === 1 && s.last.command === record.edge);
    chmodSync(dir, 0o775);
    s = await site(['status', record.site, '--state', dir]);
    ok('a project account record cannot hide an invalid state directory',
      s.thrown?.kind === 'refused' && /state directory/.test(s.thrown.message) && s.ran === 0);
    chmodSync(dir, 0o700);
  }
  // S5: the state dir must be ours, a real directory, and not writable by others
  {
    const real = join(tmp, 's5real'); mkdirSync(real, { mode: 0o700 });
    const link = join(tmp, 's5link');
    symlinkSync(real, link);
    s = await site(['add', 'a1', '--state', link]);
    ok('S5 a state dir that is a symlink is refused', s.thrown?.kind === 'refused' && s.ran === 0);
    const dir2 = join(tmp, 's5b'); mkdirSync(join(dir2, 'sites'), { recursive: true, mode: 0o700 });
    symlinkSync(real, join(dir2, 'sites2'));
    rmSync(join(dir2, 'sites'), { recursive: true }); symlinkSync(real, join(dir2, 'sites'));
    s = await site(['add', 'a2', '--state', dir2]);
    ok('S5 a sites dir that is a symlink is refused and nothing is written through it', s.thrown?.kind === 'refused' && s.ran === 0 && readdirSync(real).length === 0);
    const dir3 = join(tmp, 's5c'); mkdirSync(join(dir3, 'sites'), { recursive: true, mode: 0o700 }); chmodSync(dir3, 0o777);
    s = await site(['add', 'a3', '--state', dir3]);
    ok('S5 a world writable state dir is refused', s.thrown?.kind === 'refused' && s.ran === 0);
    ok('S5 the same on a read', refuses(() => S.listRecords(dir3))?.kind === 'refused' && refuses(() => S.readRecord(dir3, 'a3'))?.kind === 'refused');
    ok('S5 no temp record file is left in a good state dir', !readdirSync(join(state, 'sites')).some((f) => f.endsWith('.tmp')));
  }
  // the dispatcher: old spellings get ONE note; auth is per provider
  const go = async (argv, e = { HOME: tmp }) => { const o = []; const er = []; const code2 = await shell.run(argv, e, { out: (m) => o.push(m), err: (m) => er.push(m) }); return { code: code2, out: o.join('\n'), err: er.join('\n'), errL: er }; };
  for (const [verb, flag] of [['add', '--upstash'], ['add', '--terraform-upstash'], ['update', '--object-cache']]) {
    const refused = await go(['site', verb, 'redischeck', flag]);
    ok(`default edge ${verb} ${flag} exits 2 with Redis guidance`,
      refused.code === 2 && /Upstash Redis/.test(refused.err) && /issues\/3478/.test(refused.err), refused.err);
  }
  let g = await go(['bunny-jobs', 'check', '--ledger', join(tmp, 'run', 'nope', 'run.json')]);
  ok('an old spelling through the dispatcher prints exactly one note and runs the new command', g.errL.filter((l) => l.startsWith('note:')).length === 1 && g.errL[0].includes('"pagefeather site jobs check nope --edge bunny'), g.err.slice(0, 300));
  g = await go(['worker', 'add', 'Bad_Name']);
  ok('an old spelling with no faithful translation prints no note', !/^note:/m.test(g.err));
  g = await go(['auth', 'azure', 'status'], { HOME: tmp, PATH: tmp });
  ok('auth azure needs the installed CLI', g.code === 2 && /Install the Azure CLI/.test(g.err));
  g = await go(['auth', 'aws', 'status']);
  ok('auth aws is refused with the issue and where the credential comes from (no auth --edge)', g.code === 2 && g.err.includes('is not available yet'));
  g = await go(['auth', 'cloudflare', 'bogus']);
  ok('auth cloudflare with a bad verb prints the auth usage, exit 2', g.code === 2 && g.err.includes('usage: pagefeather auth cloudflare'));
  g = await go(['auth', 'login']);
  ok('auth login still works as an alias: one note, then the same command (no TTY: refused, nothing prompted)', g.errL[0].startsWith('note: "pagefeather auth login" is now "pagefeather auth cloudflare login"') && g.code === 2 && /interactive terminal/.test(g.err), g.err.slice(0, 300));
  g = await go(['auth', 'cloudflare', 'login', '--json']);
  ok('auth --json: the refusal is an envelope', g.code === 2 && JSON.parse(g.out).command === 'auth cloudflare login' && JSON.parse(g.out).ok === false);
  g = await go(['site', 'add', 'blog', '--edge', 'nowhere']);
  ok('site through the dispatcher: a usage refusal is exit 2', g.code === 2);
  g = await go(['setup', '--zone-name', 'z']);
  ok('bare setup is refused (exit 2) and names the new spelling', g.code === 2 && g.err.includes('pagefeather edge setup --edge cloudflare-wfp'));
  g = await go(['--json', 'frobnicate']);
  ok('S6 a shell-level refusal under --json is ONE envelope, exit 2, kind refused, no argv copied', g.code === 2 && (() => { let j; try { j = JSON.parse(g.out); } catch { return false; } return j.ok === false && j.code === 2 && j.error.kind === 'refused' && !g.out.includes('frobnicate'); })(), g.out);
  const KEY = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('');
  g = await go(['worker', 'add', 'x', '--token', KEY]);
  ok('S6 the secret-on-argv guard exits 2', g.code === 2 && !g.err.includes(KEY) && g.out === '');
  g = await go(['worker', 'add', 'x', '--token', KEY, '--json']);
  ok('S6 the secret-on-argv guard under --json is one envelope with no secret', g.code === 2 && JSON.parse(g.out).error.kind === 'refused' && !g.out.includes(KEY) && !g.err.includes(KEY));
  g = await go(['db', 'create', 'planetscale', '--name', 'n', '--dry-run', '--json']);
  ok('S6 db --json prints one object on stdout', (() => { try { const j = JSON.parse(g.out); return g.out.split('\n').length === 1 && j.schema === 1 && Array.isArray(j.result.output); } catch { return false; } })(), `${g.code} ${g.out.slice(0, 200)}`);
  // N-new-1: a thrown error keeps its own code under --json; a command that printed its own object gets no second one
  {
    const thrower = (code, printed) => ({ x: { about: "x", json: "own", usage: async () => "", run: async (a, e, io) => { if (printed) io.out(JSON.stringify({ own: true })); throw Object.assign(new Error('nope'), { exitCode: code }); } } });
    for (const code of [1, 3]) {
      const o = []; const c = await shell.run(['x', '--json'], { HOME: tmp }, { out: (m) => o.push(m), err: () => {}, subcommands: thrower(code, false) });
      const j = JSON.parse(o.join('\n'));
      ok(`N-new-1 a thrown exit ${code} under --json keeps its code and names its kind`, c === code && j.code === code && j.error.kind === (code === 3 ? 'partial' : 'provider') && !/refused before/.test(o.join('')), o.join('|'));
      const o2 = []; const c2 = await shell.run(['x', '--json'], { HOME: tmp }, { out: (m) => o2.push(m), err: () => {}, subcommands: thrower(code, true) });
      ok(`N-new-1 exit ${code} after the command printed its own object: no second object`, c2 === code && o2.length === 1 && JSON.parse(o2[0]).own === true, o2.join('|'));
    }
  }
  g = await go(['site', '--help']);
  ok('site --help prints the grammar and exits 0', g.code === 0 && g.out.includes('--edge') && g.out.includes('Exit codes'));
  g = await go(['worker', 'add', '--help']);
  ok('worker add --help keeps the old usage (no rewrite on --help)', g.code === 0 && g.out.includes('pagefeather worker add'));
  ok('the working directory has no stray .pagefeather beyond the run-dir record', readdirSync(join(tmp, '.pagefeather')).join() === 'sites');

  // ---------- pagefeather#3250: the review nits of #3241
  const TK = 'tok-3250-secret-value-5e2d'; // a token that must never reach an output
  const tf3 = join(tmp, 'token3250.txt');
  writeFileSync(tf3, `${TK}\n`, { mode: 0o600 });
  const throwsKind = async (fn) => { try { await fn(); return null; } catch (x) { return x; } };
  const mkLock = (dir, name, text) => { mkdirSync(join(dir, 'sites'), { recursive: true, mode: 0o700 }); writeFileSync(join(dir, 'sites', `${name}.lock`), text); return join(dir, 'sites', `${name}.lock`); };
  const startIso = (pid) => new Date(S.startOf(pid)).toISOString();
  if (process.getuid?.() !== 0) { // root can write through mode 0500
    for (const existing of [false, true]) {
      const dir = join(tmp, 'readonly-' + existing);
      const blocked = existing ? join(dir, 'sites') : dir;
      mkdirSync(blocked, { recursive: true, mode: 0o700 });
      chmodSync(blocked, 0o500);
      try {
        let ran = false;
        const x = await throwsKind(() => S.withLock(dir, 'a', async () => { ran = true; }));
        ok('4100 read-only state refuses before work, existing sites=' + existing,
          !ran && x?.reason === 'state-dir' && x.message.includes(dir) &&
          ['lock', 'site record', 'writable folder', '--state <dir>'].every(s => x.message.includes(s)));
      } finally { chmodSync(blocked, 0o700); }
    }
  }
  {
    // N1: a pid names a process only with its start time
    const d1 = join(tmp, 'l3250a');
    const lk = mkLock(d1, 'a', `${process.pid}\n2001-01-01T00:00:00.000Z\nold-token\n`);
    let ran = false;
    let x = await throwsKind(() => S.withLock(d1, 'a', async () => { ran = true; }));
    ok('3250 N1 a lock whose pid is live but whose recorded start time differs is stale (a reused pid) and is taken', x === null && ran);
    ok('3250 N1 the lock is gone after', !existsSync(lk));
    const d2 = join(tmp, 'l3250b');
    mkLock(d2, 'a', `${process.ppid}\n${startIso(process.ppid)}\nt\n`);
    x = await throwsKind(() => S.withLock(d2, 'a', async () => {}));
    ok('3250 N1 a live pid with the matching start time is held', x?.kind === 'locked' && existsSync(join(d2, 'sites', 'a.lock')));
    ok('3250 N1 the locked message names the lock path and how to clear it', /remove .*a\.lock/.test(x?.message ?? '') && x.message.includes(join(d2, 'sites', 'a.lock')), x?.message);
    const d3 = join(tmp, 'l3250c');
    mkLock(d3, 'a', `${process.ppid}\n`);
    x = await throwsKind(() => S.withLock(d3, 'a', async () => {}));
    ok('3250 N1 an older one-line lock (a pid only) on a live process is held', x?.kind === 'locked');
    const d3b = join(tmp, 'l3250c2');
    mkLock(d3b, 'a', `${process.ppid}\nnot-a-time\nt\n`);
    x = await throwsKind(() => S.withLock(d3b, 'a', async () => {}));
    ok('3250 N1 a start time that cannot be read counts as held', x?.kind === 'locked');
    let inside = '';
    const d4 = join(tmp, 'l3250d');
    await S.withLock(d4, 'a', async () => { inside = readFileSync(join(d4, 'sites', 'a.lock'), 'utf8'); });
    const [lp, ls, lt] = inside.split('\n');
    ok('3250 N1 the lock holds the pid, the start time and a token', Number(lp) === process.pid && !Number.isNaN(Date.parse(ls)) && /^[0-9a-f]{16}$/.test(lt), inside);
    const d8 = join(tmp, 'l3250h');
    let lk8;
    await S.withLock(d8, 'a', async () => { lk8 = join(d8, 'sites', 'a.lock'); writeFileSync(lk8, `${process.ppid}\n${startIso(process.ppid)}\nsomeone-else\n`); });
    ok('3250 N1 the owner never removes a lock that now carries another command token', existsSync(lk8) && readFileSync(lk8, 'utf8').endsWith('someone-else\n'));
    // B1 (ernst, #3300): start times are read in UTC whatever TZ the command runs under
    {
      const ref = S.startOf(process.pid);
      const realTz = process.env.TZ;
      const seen = [];
      try { for (const tz of ['Pacific/Kiritimati', 'Pacific/Pago_Pago', 'America/New_York', 'Asia/Tokyo']) { process.env.TZ = tz; seen.push(S.startOf(process.pid)); } } finally { if (realTz === undefined) delete process.env.TZ; else process.env.TZ = realTz; }
      ok('3250 B1 startOf of our own pid is the same instant under any TZ, and is a recent past instant', !Number.isNaN(ref) && seen.every((t) => t === ref) && ref <= Date.now() && Date.now() - ref < 86_400_000 * 3650, `${ref} ${seen}`);
      ok('3250 B1 the start we record for ourselves is the one startOf reads', Math.abs(Date.parse(S.ownStart()) - ref) <= 1000);
      const dh = join(tmp, 'l3250tz');
      const url = pathToFileURL(join(pkgRoot, 'deploy/provision/site-state.mjs')).href;
      let childKind = 'none';
      await S.withLock(dh, 'a', async () => {
        const r = spawnSync(process.execPath, ['--input-type=module', '-e', `import { withLock } from ${JSON.stringify(url)}; try { await withLock(${JSON.stringify(dh)}, 'a', async () => { console.log('ran'); }); } catch (e) { console.log(e.kind); }`], { encoding: 'utf8', env: { PATH: process.env.PATH, TZ: 'Pacific/Kiritimati' } });
        childKind = r.stdout.trim() || r.stderr.slice(0, 200);
      });
      ok('3250 B1 a second command under another TZ finds the first one live and does not steal its lock', childKind === 'locked', childKind);
    }
    // the steal race: one stealer at a time, and the lock is read again under the guard
    const d5 = join(tmp, 'l3250e');
    const lk5 = mkLock(d5, 'a', '2147483646\n\nold\n');
    writeFileSync(`${lk5}.steal`, '');
    x = await throwsKind(() => S.withLock(d5, 'a', async () => {}));
    ok('3250 race: a stale lock is not stolen while another command holds the steal guard', x?.kind === 'locked' && existsSync(lk5));
    const old = new Date(Date.now() - 120_000);
    importUtimes(`${lk5}.steal`, old, old);
    x = await throwsKind(() => S.withLock(d5, 'a', async () => {}));
    ok('3308 S1 an old guard is never cleared based on its timestamp', x?.kind === 'locked' && existsSync(`${lk5}.steal`) && existsSync(lk5), x?.message);
    const d6 = join(tmp, 'l3250f');
    const lk6 = mkLock(d6, 'a', '2147483646\n\nold\n');
    x = await throwsKind(() => S.withLock(d6, 'a', async () => {}, { between: () => { writeFileSync(lk6, `${process.ppid}\n${startIso(process.ppid)}\nnew\n`); } }));
    ok('3250 race: a lock made by another command between the look and the steal is NOT removed', x?.kind === 'locked' && readFileSync(lk6, 'utf8').endsWith('new\n') && !existsSync(`${lk6}.steal`), x?.message);
    // N-new-4: a file system that cannot link
    const d7 = join(tmp, 'l3250g');
    const eperm = () => { throw Object.assign(new Error('no links here'), { code: 'EPERM' }); };
    let held7 = '';
    x = await throwsKind(() => S.withLock(d7, 'a', async () => { held7 = readFileSync(join(d7, 'sites', 'a.lock'), 'utf8'); }, { link: eperm }));
    ok('3308 N3 unsupported atomic publication refuses without creating an empty lock', x?.kind === 'refused' && !existsSync(join(d7, 'sites', 'a.lock')), x?.message);
    mkLock(d7, 'b', `${process.ppid}\n${startIso(process.ppid)}\nt\n`);
    x = await throwsKind(() => S.withLock(d7, 'b', async () => {}, { link: eperm }));
    ok('3308 N3 unsupported publication refuses even with an existing lock', x?.kind === 'refused' && existsSync(join(d7, 'sites', 'b.lock')));
    x = await throwsKind(() => S.withLock(d7, 'c', async () => {}, { link: () => { throw Object.assign(new Error('disk'), { code: 'EIO' }); } }));
    ok('3250 N-new-4 any other link error is a refusal, not a raw error', x?.kind === 'refused' && !/disk/.test(x.message), x?.message);
    ok('3250 N-new-4 no temp file is left behind', readdirSync(join(d7, 'sites')).every((f) => f === 'b.lock'), readdirSync(join(d7, 'sites')).join());
  }
  {
    // N2: the shape of --attach
    const sa = join(tmp, 's3250a');
    s = await site(['add', 'dsn', '--state', sa, '--db', 'mysql', '--attach', 'mysql://user:pw@db.example.com/app']);
    ok('3250 N2 a connection string as --attach is refused before the edge runs, and nothing is recorded', s.thrown?.kind === 'usage' && s.ran === 0 && !existsSync(join(sa, 'sites', 'dsn.json')) && !/pw@/.test(s.thrown.message), s.thrown?.message);
    for (const attach of ['host=db.example user=demo password=sample', 'user:pa/ss@host', 'dbname=demo host=db.example', ' user:pw@host', 'x user:pw@host', '@tcp user:pw@h', 'Server=h;User=u;Password=p', 'Uid=u;Pwd=p']) {
      s = await site(['add', 'dsn3', '--state', sa, '--db', 'mysql', '--attach', attach]);
      ok('3308 N1 connection parameters are refused without echo', s.thrown?.kind === 'usage' && s.ran === 0 && !s.thrown.message.includes(attach));
    }
    s = await site(['add', 'dsn2', '--edge', 'fastedge', '--state', join(tmp, 'run', 'dsn2'), '--db', 'mysql', '--attach', 'https://u:p@host/cfg']);
    ok('3250 N2 the same on a run-dir edge', s.thrown?.kind === 'usage' && s.ran === 0);
    s = await site(['add', 'nothex', '--state', sa, '--db', 'mysql', '--attach', 'not-a-hyperdrive-id']);
    ok('3250 N2 an --attach that is not a Hyperdrive id is never written as db.ref', s.r === 0 && JSON.parse(readFileSync(join(sa, 'sites', 'nothex.json'), 'utf8')).db.ref === undefined);
    s = await site(['add', 'okhex', '--state', sa, '--db', 'mysql', '--attach', HD1]);
    ok('3250 N2 a Hyperdrive id is recorded', JSON.parse(readFileSync(join(sa, 'sites', 'okhex.json'), 'utf8')).db.ref === HD1);
  }
  {
    // N3: --x-file=path is the same flag as --x-file path
    s = await site(['add', 'eq1', '--edge', 'bunny', '--state', join(tmp, 'run', 'eq1'), '--assets', 'a', `--bunny-key-file=${join(tmp, 'bk3250')}`]);
    ok('3250 N3 --bunny-key-file=path is recorded by reference like the two-token form', s.r === 0 && JSON.parse(readFileSync(join(tmp, '.pagefeather', 'sites', 'eq1.json'), 'utf8')).credentials.bunny === `file:${join(tmp, 'bk3250')}`, s.thrown?.message);
  }
  {
    // N4: site list writes a record only under the site's lock
    const ls = join(tmp, 'liststate3250');
    const lister = async () => async (argv, cenv, io) => { io.out('beta\ta'); io.out('delta\twp'); return 0; };
    await S.withLock(ls, 'beta', async () => { await C.siteMain(['list', '--state', ls], env, sink(), { load: lister }); });
    ok('3250 N4 a site another command holds is not written by site list; the others are', S.readRecord(ls, 'beta') === null && S.readRecord(ls, 'delta')?.db.engine === 'sqlite');
    await C.siteMain(['list', '--state', ls], env, sink(), { load: lister });
    ok('3250 N4 once the lock is free the record is made', S.readRecord(ls, 'beta')?.db.engine === 'mysql' && !existsSync(join(ls, 'sites', 'beta.lock')));
  }
  {
    // N5: one open, checks and read on that one file
    const log = [];
    const fsx = { openSync: (p) => { log.push(['open', p]); return 41; }, fstatSync: (fd) => { log.push(['fstat', fd]); return { isFile: () => true, mode: 0o100600, uid: process.getuid() }; }, readFileSync: (fd) => { log.push(['read', fd]); return ' tok \n'; }, closeSync: (fd) => log.push(['close', fd]) };
    ok('3250 N5 readTokenFile opens once, checks the open file and reads it', typeof C.readTokenFile === 'function' && C.readTokenFile('/x/t', fsx) === 'tok' && same(log, [['open', '/x/t'], ['fstat', 41], ['read', 41], ['close', 41]]), JSON.stringify(log));
    const foreign = { ...fsx, fstatSync: () => ({ isFile: () => true, mode: 0o100600, uid: process.getuid() + 1 }) };
    ok('3308 N2 another user token file is refused', refuses(() => C.readTokenFile('/x/t', foreign))?.kind === 'auth');
    const token = join(tmp, 'token3308'); const link = join(tmp, 'token3308-link');
    writeFileSync(token, 'synthetic', { mode: 0o600 }); symlinkSync(token, link);
    ok('3308 N2 a token symlink is refused', refuses(() => C.readTokenFile(link))?.kind === 'auth');
    const fsx2 = { ...fsx, fstatSync: () => ({ isFile: () => true, mode: 0o100644 }) };
    ok('3250 N5 a mode 644 file is refused, and the descriptor is closed', refuses(() => C.readTokenFile('/x/t', fsx2))?.kind === 'auth');
  }
  {
    // N-new-2: --state that is a run dir, with no --edge
    const rd3 = join(tmp, 'run775'); mkdirSync(rd3, { recursive: true }); chmodSync(rd3, 0o775);
    S.writeRecord(join(tmp, '.pagefeather'), { schema: 1, site: 'rdx', edge: 'bunny', runDir: rd3, db: { engine: 'sqlite' }, credentials: {} });
    s = await site(['check', 'rdx', '--state', rd3]);
    ok('3250 N-new-2 --state naming a run dir (not a state dir) finds the recorded edge in the default dir', s.last?.command === 'bunny' && s.thrown === null, s.thrown?.message);
    s = await site(['check', 'nosuch3250', '--state', rd3]);
    ok('3250 N-new-2 and when there is no record the refusal says to add --edge', /--edge/.test(s.thrown?.message ?? '') && s.ran === 0, s.thrown?.message);
  }
  {
    // the azion token file: read for the scrub only
    const run = join(tmp, 'run', 'azq');
    const leaky = async () => async (a, cenv, io) => { io.out(`t:${TK}`); io.err(`e:${TK}`); throw new Error(`boom ${TK}`); };
    let io = sink(); let x = await throwsKind(() => C.siteMain(['add', 'azq', '--edge', 'azion', '--state', run, '--cloudflare-token-file', tf3], { HOME: tmp }, io, { load: leaky }));
    ok('3250 azion: a token read from --cloudflare-token-file is scrubbed from the lines the edge prints and from its error', !io.outL.concat(io.errL).join('\n').includes(TK) && x && !String(x.message).includes(TK), `${io.outL.join()} ${x?.message}`);
    let seen;
    await throwsKind(() => C.siteMain(['add', 'azq2', '--edge', 'azion', '--state', join(tmp, 'run', 'azq2'), '--cloudflare-token-file', tf3], { HOME: tmp }, sink(), { load: async () => async (a, cenv) => { seen = cenv; return 0; } }));
    ok('3250 azion: the token is not put in the environment given to azion', seen && !Object.values(seen).includes(TK));
  }
  {
    // N-a: whatever is thrown leaves scrubbed
    for (const [what, make] of [['a string', () => `bad ${TK}`], ['a plain object', () => ({ message: `bad ${TK}`, exitCode: 1 })], ['a frozen Error', () => Object.freeze(new Error(`bad ${TK}`))]]) {
      const x = await throwsKind(() => C.siteMain(['update', 'blog', '--state', join(tmp, 's1'), '--cloudflare-token-file', tf3], { HOME: tmp }, sink(), { load: async () => async () => { throw make(); } }));
      ok(`3250 N-a ${what} thrown by the edge is rethrown scrubbed`, x instanceof Error && !String(x.message).includes(TK) && !/[\s\S]*tok-3250/.test(String(x.message)), String(x?.message ?? x));
    }
  }
  {
    // N-b, N-c, N-d: the shell
    const run3 = async (argv, subcommands) => { const o = []; const e = []; const code2 = await shell.run(argv, { HOME: tmp }, { out: (m) => o.push(m), err: (m) => e.push(m), subcommands }); return { code: code2, out: o.join('\n'), err: e.join('\n') }; };
    const sc = (run) => ({ x: { about: "x", json: "own", usage: async () => 'x usage', run } });
    let r = await run3(['x', '--json'], sc(async () => { throw Object.assign(new Error('mine'), { refusal: true, exitCode: 1 }); }));
    ok('3250 N-b an error from a subcommand that carries refusal:true keeps its own code under --json', r.code === 1 && JSON.parse(r.out).code === 1, `${r.code} ${r.out}`);
    r = await run3(['x', '--json'], sc(async (a, e, io) => { io.out('{\n  "a": 1,\n  "b": 2\n}'); throw Object.assign(new Error('late'), { exitCode: 1 }); }));
    ok('3250 N-c a multi-line JSON object the command printed is not followed by a second envelope', r.code === 1 && r.out.trim().startsWith('{') && !r.out.includes('"schema"'), r.out);
    r = await run3(['x', '--json'], sc(async (a, e, io) => { io.out('{progress: started}'); throw Object.assign(new Error('late'), { exitCode: 1 }); }));
    ok('3250 N-c a line that only looks like an object does not stop the envelope', (() => { try { return JSON.parse(r.out.split('\n').at(-1)).ok === false; } catch { return false; } })(), r.out);
    for (const bad of ['__proto__', 'constructor', 'toString']) {
      r = await run3([bad, '--json']);
      ok(`3250 N-d "${bad}" is an unknown command, not a crash`, r.code === 2 && /unknown command/.test(r.err) && !/is not a function/.test(r.err), r.err);
    }
    r = await run3(['wfp', '__proto__']);
    ok('3250 N-d a group subcommand named __proto__ is unknown', r.code !== 0 && /unknown wfp command/.test(r.err) && !/is not a function/.test(r.err), r.err);
  }
} finally {
  process.chdir(cwd0);
  rmSync(tmp, { recursive: true, force: true });
}
// ---------- site hostname: the site name comes first, the action second (pagefeather#3399)
{
  const dom = ['--domain', 'shop.example.com', '--mode', 'delegated'];
  const want = ['site', 'hostname', 'add', 'demo', ...dom];
  ok('site hostname <site> add: the legacy parser gets add first', same(legacyOk(['site', 'hostname', 'demo', 'add', '--edge', 'cloudflare-wfp', ...dom]), want), JSON.stringify(legacyOk(['site', 'hostname', 'demo', 'add', '--edge', 'cloudflare-wfp', ...dom])));
  ok('site hostname <site> status: the legacy parser gets status first', same(legacyOk(['site', 'hostname', 'demo', 'status', '--edge', 'cloudflare-wfp', '--read-only']), ['site', 'hostname', 'status', 'demo', '--read-only']));
  ok('site hostname add <site> (the old order) still parses the same', same(legacyOk(['site', 'hostname', 'add', 'demo', '--edge', 'cloudflare-wfp', ...dom]), want));
  ok('site hostname status <site> (the old order) still parses the same', same(legacyOk(['site', 'hostname', 'status', 'demo', '--edge', 'cloudflare-wfp']), ['site', 'hostname', 'status', 'demo']));
  let msg = '';
  try { legacyOf(['site', 'hostname', 'demo', '--edge', 'cloudflare-wfp', ...dom]); } catch (e) { msg = e.message; }
  ok('site hostname <site> with no action is refused before anything runs, naming add|status', /needs add or status/.test(msg) && /Nothing was run/.test(msg), msg);
  ok('alias: wfp site hostname add <n> gives the new order', same(alias('wfp', 'site', 'hostname', 'add', 'demo', ...dom), ['site', 'hostname', 'demo', 'add', '--edge', 'cloudflare-wfp', ...dom]), JSON.stringify(alias('wfp', 'site', 'hostname', 'add', 'demo', ...dom)));
  ok('alias: wfp site hostname status <n> gives the new order', same(alias('wfp', 'site', 'hostname', 'status', 'demo', '--read-only'), ['site', 'hostname', 'demo', 'status', '--edge', 'cloudflare-wfp', '--read-only']));
  ok('no alias: wfp site hostname add with no site name runs unchanged', alias('wfp', 'site', 'hostname', 'add') === null && alias('wfp', 'site', 'hostname', 'add', '--domain', 'x') === null);
  { // the help example is a command that parses (pagefeather#3399)
    const h = spawnSync(process.execPath, [join(pkgRoot, 'bin/pagefeather.mjs'), 'site', 'hostname', '--help'], { encoding: 'utf8', timeout: 30000 });
    const ex = /^example: (pagefeather .+)$/m.exec(h.stdout)?.[1];
    const clean0 = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLOUDFLARE|CF_)/.test(k)));
    const r = ex ? spawnSync(process.execPath, [join(pkgRoot, 'bin/pagefeather.mjs'), ...ex.split(' ').slice(1), '--json'], { env: clean0, encoding: 'utf8', timeout: 30000 }) : { stdout: h.stdout, stderr: h.stderr };
    let env0 = {}; try { env0 = JSON.parse(r.stdout.trim().split('\n').pop()); } catch { /* reported below */ }
    ok('site hostname --help: its example parses and reaches the credential check', env0.error?.message === 'set CLOUDFLARE_API_TOKEN' && /add\|status/.test(h.stdout), `${ex}\n${r.stdout}${r.stderr}`);
  }
  // The real bin, with no credential: the refusal must come from the credential check, which is after the parse.
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLOUDFLARE|CF_)/.test(k)));
  for (const [label, argv] of [['add', ['demo', 'add', '--edge', 'cloudflare-wfp', ...dom]], ['status', ['demo', 'status', '--edge', 'cloudflare-wfp']]]) {
    const r = spawnSync(process.execPath, [join(pkgRoot, 'bin/pagefeather.mjs'), 'site', 'hostname', ...argv, '--json'], { env: clean, encoding: 'utf8', timeout: 30000 });
    let env = {}; try { env = JSON.parse(r.stdout.trim().split('\n').pop()); } catch { /* reported below */ }
    ok(`the real bin: site hostname <site> ${label} reaches the credential check, not a usage error`, env.error?.message === 'set CLOUDFLARE_API_TOKEN' && env.site === 'demo', r.stdout + r.stderr);
  }
}
// Unknown site options must never reach credentials, preflight or an adapter.
for (const verb of G.SITE_VERBS) {
  const args = verb === 'list' ? [] : verb === 'jobs' ? ['check', 'demo', '--edge', 'bunny']
    : verb === 'hostname' ? ['demo', 'status', '--edge', 'cloudflare-wfp'] : ['demo'];
  for (const flag of ['--object-cache', '--upstash', '--terraform-upstash=private']) {
    const lines = [];
    let loads = 0;
    const code = await C.siteMain([verb, ...args, flag, '--preflight', '--json'], {},
      { out: line => lines.push(line), err() {} }, { load() { loads++; throw Error('unexpected dispatch'); } });
    const result = JSON.parse(lines.join('\n'));
    ok('site ' + verb + ' identifies ' + flag + ' before dispatch', code === 2 && result.code === 2 &&
      result.error?.kind === 'usage' && result.error.message.includes(flag.split('=')[0]) &&
      result.error.message.includes('usage: pagefeather site ' + verb + ' ') &&
      !result.error.message.includes('private') && loads === 0, result.error?.message);
  }
}
try { await import('./state-error-cases.mjs'); ok('state directory refusals use their reason', true); }
catch (e) { ok('state directory refusals use their reason', false, e.message); }
done();
