// The bin dispatcher (bin/shell.mjs), in process (pagefeather#2003; ernst TM-NP1209-17, -23, -24).
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { imp, pkgRoot, snapshot, harness } from './lib.mjs';

const { ok, done } = harness();
const shell = await imp('bin/shell.mjs');
const cli = await imp('deploy/provision/cli.mjs');
const TOKEN = 'tok_' + 'Q7x'.repeat(14);
const PSTOK = 'pscale_tkn_' + 'Zk9'.repeat(8);
const PSID = 'psid-' + 'm4Rw'.repeat(4);
const env0 = { CLOUDFLARE_API_TOKEN: TOKEN, PLANETSCALE_SERVICE_TOKEN: PSTOK, PLANETSCALE_SERVICE_TOKEN_ID: PSID };

const go = async (argv, env = {}, subcommands) => {
  const o = [], e = [];
  const realLog = console.log;
  console.log = (...a) => o.push(a.join(' ')); // the subcommand mains print their result with console.log
  let code;
  try { code = await shell.run(argv, env, { out: (m) => o.push(m), err: (m) => e.push(m), ...(subcommands ? { subcommands } : {}) }); } finally { console.log = realLog; }
  return { code, out: o.join('\n'), err: e.join('\n') };
};

// --version, --help, unknown
{
  const v = await go(['--version']);
  ok('--version prints the version in package.json, which equals VERSION', v.code === 0 && v.out === readFileSync(join(pkgRoot, 'VERSION'), 'utf8').trim(), v.out);
  const h = await go(['--help']);
  ok('--help lists site and onboard and exits 0', h.code === 0 && /\bsite\b/.test(h.out) && /\bonboard\b/.test(h.out));
  ok('no arguments prints the help and exits 1', (await go([])).code === 1);
  const u = await go(['frobnicate']);
  ok('an unknown command exits 1 and names the commands', u.code === 1 && /unknown command/.test(u.err) && /onboard/.test(u.err));
  const sh = await go(['site', '--help']);
  ok('site --help prints the site usage and exits 0', sh.code === 0 && /site add/.test(sh.out), sh.out);
  const oh = await go(['onboard', '--help']);
  ok('onboard --help names planetscale and external, not azure or vultr, as providers', oh.code === 0 && /<planetscale\|external>/.test(oh.out) && !/<azure|vultr>/.test(oh.out), oh.out);
}

// TM-NP1209-23: onboard takes planetscale and external only
{
  for (const p of ['azure', 'vultr']) {
    const r = await go(['onboard', p, '--name', 'x', '--dry-run'], {});
    ok(`onboard ${p} is refused by name, exit 1, and no plan is printed`, r.code === 1 && new RegExp(`onboard ${p} is not available`).test(r.err) && r.out === '', `${r.code} ${r.err} ${r.out}`);
  }
  const bad = await go(['onboard', 'mystery', '--dry-run'], {});
  ok('onboard with an unknown provider exits 1 with the usage', bad.code === 1 && /usage: pagefeather onboard/.test(bad.err));
  const none = await go(['onboard'], {});
  ok('onboard with no provider exits 1 with the usage', none.code === 1 && /usage: pagefeather onboard/.test(none.err));
  const ps = await go(['onboard', 'planetscale', '--name', 'shop-db', '--dry-run'], {});
  ok('onboard planetscale --dry-run runs the real main and prints a plan (no network)', ps.code === 0 && /"dryRun": true/.test(ps.out) && /planetscale/.test(ps.out), `${ps.code} ${ps.err}`);
  const ex = await go(['onboard', 'external', '--name', 'shop-db', '--dry-run'], {});
  ok('onboard external --dry-run runs the real main', ex.code === 0 && /"dryRun": true/.test(ex.out), `${ex.code} ${ex.err}`);
}

// TM-NP1209-17: one catch, with the scrub, for every subcommand
{
  const boom = (m, code) => ({ about: 'x', usage: async () => '', run: async () => { const e = new Error(m); if (code) e.exitCode = code; throw e; } });
  const subs = { site: boom(`failed with ${TOKEN} and ${PSTOK} then ${PSID}`), onboard: boom(`line one ${TOKEN}\nline two ${PSID}`), third: boom('plain', 3) };
  for (const name of ['site', 'onboard']) {
    const r = await go([name, 'x'], env0, subs);
    ok(`the one catch scrubs every secret value out of a ${name} error`, r.code === 1 && !r.err.includes(TOKEN) && !r.err.includes(PSTOK) && !r.err.includes(PSID) && /\[hidden\]/.test(r.err), r.err);
  }
  const multi = await go(['site', 'x'], { CLOUDFLARE_API_TOKEN: 'AAAA1111\nBBBB2222-secret' }, { site: boom('piece BBBB2222-secret leaked') });
  ok('each line of a multi-line secret is scrubbed', !multi.err.includes('BBBB2222-secret'), multi.err);
  const ret = (v) => ({ about: 'x', usage: async () => '', run: async () => v });
  const rc = { two: ret(2), zero: ret(0), none: ret(undefined), junk: ret('2') };
  ok('a subcommand main that returns 2 gives exit code 2', (await go(['two'], {}, rc)).code === 2);
  ok('a main that returns 0 or nothing gives exit code 0', (await go(['zero'], {}, rc)).code === 0 && (await go(['none'], {}, rc)).code === 0);
  for (const [label, v, want] of [['a string', '2', 1], ['-1', -1, 1], ['256 (not a modulo of 256)', 256, 1], ['null', null, 1], ['1.5', 1.5, 1], ['255', 255, 255], ['2', 2, 2]]) {
    ok(`a main that returns ${label} gives exit code ${want}`, (await go(['v'], {}, { v: ret(v) })).code === want);
  }
  const thrown = (c) => ({ about: 'x', usage: async () => '', run: async () => { const e = new Error('x'); e.exitCode = c; throw e; } });
  ok('a thrown exitCode of 256, 0 or a string is exit code 1; 3 is 3', (await go(['t'], {}, { t: thrown(256) })).code === 1 && (await go(['t'], {}, { t: thrown(0) })).code === 1 && (await go(['t'], {}, { t: thrown('2') })).code === 1 && (await go(['t'], {}, { t: thrown(3) })).code === 3);
  const ex = await go(['third'], env0, subs);
  ok('an error exitCode is the bin exit code', ex.code === 3 && /error: plain/.test(ex.err));
  // The real cli.mjs path: an unknown flag that is the token text is echoed by parseArgs; the scrub removes it.
  const real = await go(['site', 'add', '--kind', 'wp', 'x', '--tokval'], { CLOUDFLARE_API_TOKEN: 'tokval' });
  ok('through the real site code, a parse error that echoes the token is scrubbed', real.code === 1 && /unknown flag/.test(real.err) && !/--tokval/.test(real.err) && /\[hidden\]/.test(real.err), real.err);
}

// TM-NP1209-17: no secret on argv
{
  let called = 0;
  const spy = { site: { about: 'x', usage: async () => '', run: async () => { called++; } } };
  const shapes = ['cfut_' + 'a'.repeat(30), 'ghp_' + 'b'.repeat(36), 'AKIA' + 'C'.repeat(16)];
  for (const s of shapes) {
    const r = await go(['site', 'add', s], {}, spy);
    ok(`a key shaped argument (${s.slice(0, 4)}...) is refused, never echoed, nothing run`, r.code === 1 && called === 0 && !r.err.includes(s) && /secret value is on the command line/.test(r.err), r.err);
  }
  const eq = await go(['site', 'add', TOKEN], env0, spy);
  ok('an argument equal to a secret in the environment is refused, never echoed', eq.code === 1 && called === 0 && !eq.err.includes(TOKEN));
  const flag = await go(['site', 'add', `--x=${PSTOK}`], env0, spy);
  ok('a flag value that carries a secret is refused', flag.code === 1 && called === 0);
  const fine = await go(['site', 'add', '--kind', 'wp', 'blog', '--token-file', '/tmp/site.token'], env0, spy);
  ok('an ordinary argument list, with a token FILE path, is not refused', fine.code === 0 && called === 1);
}

// Nothing is written inside the package folder
{
  const before = snapshot(pkgRoot);
  await go(['--version']); await go(['--help']); await go(['site', '--help']); await go(['onboard', 'azure']);
  await go(['onboard', 'planetscale', '--name', 'shop-db', '--dry-run'], {});
  await go(['site', 'add', '--kind', 'wp', 'x', '--bad'], env0);
  const bin = spawnSync(process.execPath, [join(pkgRoot, 'bin', 'pagefeather.mjs'), 'site', '--help'], { encoding: 'utf8' });
  ok('the bin as a process: site --help exits 0', bin.status === 0 && /site add/.test(bin.stdout), bin.stderr);
  ok('the package folder is byte for byte as it was after the commands ran', snapshot(pkgRoot) === before);
}

// TM-NP1209-24: the effective settings are printed, from stderr, before the first request that is not a name read
{
  const hex = (c) => c.repeat(32);
  const ACCT = hex('a'), ZONE = hex('b');
  const SECRET = 'harness-secret-value-0123456789';
  const env = {
    CLOUDFLARE_API_TOKEN: 'cf' + 'T'.repeat(38), CLOUDFLARE_ACCOUNT_ID: ACCT, WFP_SAAS_ZONE_ID: ZONE, WFP_NAMESPACE: 'ns-prod', WFP_KV_ID: hex('c'),
    WFP_SUBDOMAIN: 'acme', A_BUNDLE_DIR: '/somewhere', PF_HARNESS_SPIKE_TOKEN: SECRET, WP_TABLE_PREFIX: 'wpx_',
  };
  const bundle = mkdtempSync(join(tmpdir(), 'pf-bundle-'));
  writeFileSync(join(bundle, 'index.js'), 'export default {};\n');
  env.BDOSQL_BUNDLE_DIR = bundle;
  const argvs = [['add', '--kind', 'wp', 'blog'], ['remove', 'blog', '--delete-data'], ['update', 'blog'], ['hostname', 'add', 'blog', '--domain', 'shop.example.com', '--mode', 'delegated']];
  const realFetch = globalThis.fetch, realErr = console.error;
  try {
    for (const argv of argvs) {
      const log = [];
      globalThis.fetch = async (url, init = {}) => {
        const u = String(url);
        log.push(`fetch ${init.method || 'GET'} ${u}`);
        if (u.endsWith(`/accounts/${ACCT}`)) return new Response(JSON.stringify({ success: true, result: { name: 'Acme Account' } }), { status: 200 });
        if (u.endsWith(`/zones/${ZONE}`)) return new Response(JSON.stringify({ success: true, result: { name: 'acme-saas.example' } }), { status: 200 });
        // `add` reads a good deal in its preflight (reads write nothing): answer those, and stop at the first write.
        if (argv[0] === 'add' && (init.method || 'GET') === 'GET') return new Response(JSON.stringify({ success: true, result: [], result_info: { total_count: 0 } }), { status: 200 });
        throw new Error('stop: first request after the effective settings');
      };
      console.error = (...a) => log.push(`err ${a.join(' ')}`);
      try { await cli.main(argv, env); } catch { /* the stub stops it after the block */ }
      console.error = realErr;
      const text = log.join('\n');
      const iBlock = log.findIndex((l) => /^err .*effective settings/.test(l));
      const iFirst = log.findIndex((l) => l.startsWith('fetch ') && !/\/(accounts|zones)\/[a-f0-9]{32}$/.test(l) && (argv[0] !== 'add' || !l.startsWith('fetch GET')));
      const label = `site ${argv[0]}${argv[0] === 'hostname' ? ' add' : ''}`;
      ok(`${label}: the effective settings are printed, before any request but the two name reads`, iBlock >= 0 && (iFirst === -1 || iFirst > iBlock), text);
      ok(`${label}: the block has account, zone, hostname, namespace and the site map id`, text.includes(`${ACCT} (Acme Account)`) && text.includes(`${ZONE} (acme-saas.example)`) && text.includes('blog.acme-saas.example') && text.includes('ns-prod') && text.includes(hex('c')), text);
      ok(`${label}: it names the overrides that are set and never their values`, /overrides set \(names only\):.*A_BUNDLE_DIR/.test(text) && /overrides set.*PF_HARNESS_SPIKE_TOKEN/.test(text) && /overrides set.*WP_TABLE_PREFIX/.test(text) && !text.includes(SECRET) && !text.includes('/somewhere') && !text.includes('wpx_'), text);
    }
    // `hostname status` and `list` write nothing: no block
    const log = [];
    globalThis.fetch = async (url) => { log.push(`fetch ${url}`); throw new Error('stop'); };
    console.error = (...a) => log.push(`err ${a.join(' ')}`);
    try { await cli.main(['hostname', 'status', 'blog'], env); } catch { /* the stub stops it */ }
    console.error = realErr;
    ok('site hostname status (a read) prints no effective block', !log.some((l) => /effective settings/.test(l)), log.join('\n'));
  } finally { globalThis.fetch = realFetch; console.error = realErr; rmSync(bundle, { recursive: true, force: true }); }
}

// M1: the secrets of the external, azure and vultr providers are scrubbed, and one per name
{
  for (const name of ['MYSQL_PASSWORD', 'MYSQL_ACCESS_CLIENT_SECRET', 'AZ_MYSQL_PASSWORD', 'VULTR_API_KEY']) {
    const v = `pw-${name.length}-Zq8!x/Vt`;
    const boom = { x: { about: 'x', usage: async () => '', run: async () => { throw new Error(`Cloudflare said: origin password ${v} rejected`); } } };
    const r = await go(['x'], { [name]: v }, boom);
    ok(`${name} is scrubbed out of an error`, !r.err.includes(v) && /\[hidden\]/.test(r.err), r.err);
    const a = await go(['site', 'add', v], { [name]: v });
    ok(`${name} equal to an argument is refused, and the argument is never echoed`, a.code === 1 && !a.err.includes(v) && /secret value is on the command line/.test(a.err), a.err);
  }
}

// M2: PlanetScale token shapes, with the token NOT in the environment; the guard runs before any echo of argv
{
  const tk = ['pscale_tkn_' + 'AbC9'.repeat(8), 'pscale_pw_' + 'xY7_'.repeat(8)];
  for (const t of tk) {
    const tag = t.slice(0, 10);
    for (const [label, argv] of [['--flag=value', ['onboard', 'planetscale', `--service-token=${t}`]], ['a bare positional', ['onboard', 'planetscale', '--name', t]], ['an unknown first word', [t]], ['a first word with a flag', [t, '--help']]]) {
      const r = await go(argv, {});
      ok(`${tag}... as ${label}: refused, and the token is in no output`, r.code === 1 && !r.err.includes(t) && !r.out.includes(t) && /secret value is on the command line/.test(r.err), `${r.code} ${r.err}`);
    }
  }
  const cf = 'cfut_' + 'k'.repeat(30);
  const r = await go([cf], {});
  ok('a key shaped unknown first word is in no output (the guard is before the unknown-command text)', r.code === 1 && !r.err.includes(cf.slice(0, 20)) && !/unknown command/.test(r.err), r.err);
}

// The class: every credential input the shipped code reads, planted with a random value, is absent from every output
{
  const { CREDENTIAL_NAME_RE, SECRET_ENV_NAMES } = await imp('deploy/provision/scrub.mjs');
  const files = readFileSync(join(pkgRoot, 'package.json'), 'utf8') && JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')).files.filter((f) => f.endsWith('.mjs'));
  const found = new Set();
  for (const f of files) {
    const src = readFileSync(join(pkgRoot, f), 'utf8');
    for (const re of [/\benv\.([A-Z][A-Z0-9_]*)/g, /\[\s*['"]([A-Z][A-Z0-9_]+)['"]\s*\]/g, /['"]([A-Z][A-Z0-9]*_[A-Z0-9_]+)['"]/g]) for (const m of src.matchAll(re)) found.add(m[1]);
  }
  const inputs = [...new Set([...[...found].filter((n) => CREDENTIAL_NAME_RE.test(n)), ...SECRET_ENV_NAMES])].sort();
  ok('the credential inputs the code reads were found (the grep can say yes)', ['CLOUDFLARE_API_TOKEN', 'MYSQL_PASSWORD', 'VULTR_API_KEY', 'PLANETSCALE_SERVICE_TOKEN'].every((n) => inputs.includes(n)) && inputs.length >= 10, inputs.join(' '));
  ok('some of them are credential-shaped names that are not in the fixed list (the class does work)', inputs.some((n) => !SECRET_ENV_NAMES.includes(n)), inputs.join(' '));
  const rnd = () => 'Rv' + randomBytes(10).toString('hex');
  const env = {}; for (const n of inputs) env[n] = rnd();
  const pw = rnd(); env.DATABASE_URL = `mysql://app:${pw}@db.example.com:3306/wp`; env.STORE_DSN = `postgres://u:${pw}x@h/db`;
  const secrets = [...Object.values(env), pw, pw + 'x'];
  const boom = { x: { about: 'x', usage: async () => '', run: async () => { throw new Error(`forced error echoing ${Object.entries(env).map(([k, v]) => `${k}=${v}`).join(' ; ')}`); } } };
  const r = await go(['x'], env, boom);
  const leaked = secrets.filter((v) => r.err.includes(v) || r.out.includes(v));
  ok(`a random value planted in each of ${inputs.length} credential inputs and 2 URLs with a password is absent from stdout and stderr after a forced error`, r.code === 1 && leaked.length === 0 && /\[hidden\]/.test(r.err), `LEAKED: ${leaked.join(' ')}`);
  const spy = { x: { about: 'x', usage: async () => '', run: async () => { throw new Error('ran'); } } };
  const bad = [];
  for (const [k, v] of Object.entries(env)) { const a = await go(['x', `--opt=${v}`], env, spy); if (!(a.code === 1 && /secret value/.test(a.err) && !a.err.includes(v))) bad.push(k); }
  ok('each of them on the command line is refused and never echoed', bad.length === 0, bad.join(' '));
  const urlArg = await go(['x', `--db=${pw}`], env, spy);
  ok('the password inside a URL with userinfo, on the command line, is refused', urlArg.code === 1 && /secret value/.test(urlArg.err));
}

// N1: a bad percent escape in a URL value must not crash the bin; the raw and the decoded forms are scrubbed
{
  const badEnv = { DATABASE_URL: 'mysql://u:p%zzDummy1@h/db' };
  const v = await go(['--version'], badEnv).catch((x) => ({ code: -1, out: '', err: String(x) }));
  ok('a DATABASE_URL with a bad percent escape does not break --version', v.code === 0 && /^\d+\.\d+\.\d+/.test(v.out), `${v.code} ${v.err}`);
  const boom = { x: { about: 'x', usage: async () => '', run: async () => { throw new Error('origin said p%zzDummy1 and also pDummy1'); } } };
  const e = await go(['x'], { DATABASE_URL: 'mysql://u:p%zzDummy1@h/db' }, boom).catch((x) => ({ code: -1, err: String(x) }));
  ok('the raw form of the undecodable password is scrubbed', e.code === 1 && !e.err.includes('p%zzDummy1'), e.err);
  const e2 = await go(['x'], { DATABASE_URL: 'mysql://u:p%41Dummy1@h/db' }, { x: { about: 'x', usage: async () => '', run: async () => { throw new Error('saw pADummy1 and p%41Dummy1'); } } }).catch((x) => ({ code: -1, err: String(x) }));
  ok('a decodable password is scrubbed in both forms', !e2.err.includes('pADummy1') && !e2.err.includes('p%41Dummy1'), e2.err);
}

// A name read that fails (403 for a token without Account Settings Read, a thrown fetch) never fails the command
{
  const eff = await imp('deploy/provision/effective.mjs');
  const ctx = { acct: 'a'.repeat(32), token: 'cf' + 'T'.repeat(38) };
  const env = { WFP_SAAS_ZONE_ID: 'b'.repeat(32), WFP_NAMESPACE: 'ns' };
  const f403 = async () => new Response(JSON.stringify({ success: false, errors: [{ code: 9109, message: 'no' }] }), { status: 403 });
  const fThrow = async () => { throw new Error('network down'); };
  for (const [label, fetchImpl] of [['a 403', f403], ['a thrown fetch', fThrow]]) {
    let lines = null, threw = null;
    try { lines = await eff.printEffective(ctx, { cmd: 'remove', name: 'x' }, env, { err: () => {}, fetchImpl, hostname: 'x.example.com' }); } catch (e) { threw = e; }
    ok(`the account and zone name reads failing with ${label} do not fail the command; the block says "name not read"`, !threw && lines && lines.filter((l) => /name not read/.test(l)).length === 2, String(threw || (lines || []).join('\n')));
  }
}

// S4: the effective block names what moves a write
{
  const eff = await imp('deploy/provision/effective.mjs');
  ok('the site block names A_MAIN, A_PACKS_DIR, WP_MAIN, DISPATCHER, PLUGINS, IMPORT_PLUGINS', ['A_MAIN', 'A_PACKS_DIR', 'WP_MAIN', 'DISPATCHER', 'PLUGINS', 'IMPORT_PLUGINS'].every((n) => eff.OVERRIDE_NAMES.includes(n)));
  const onb = await imp('deploy/onboard/onboard.mjs');
  const log = [];
  const realFetch = globalThis.fetch, realErr = console.error;
  globalThis.fetch = async (u) => { log.push(`fetch ${u}`); throw new Error('stop'); };
  console.error = (...a) => log.push(`err ${a.join(' ')}`);
  const SECRETV = 'dbpw-' + randomBytes(8).toString('hex'); // a random dummy, built at run time
  try {
    await onb.main(['external', '--name', 'shop-db'], { CLOUDFLARE_API_TOKEN: 'cf' + 'T'.repeat(38), CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32), MYSQL_HOST: 'db.example.com', MYSQL_USER: 'app', MYSQL_DATABASE: 'wp', MYSQL_PASSWORD: SECRETV, PS_DIRECT_HOST: 'x.example', PS_CLUSTER_SIZE: 'PS-10' });
  } catch { /* the stub stops it */ } finally { globalThis.fetch = realFetch; console.error = realErr; }
  const text = log.join('\n');
  const iB = log.findIndex((l) => /effective settings for onboard external/.test(l)); const iF = log.findIndex((l) => l.startsWith('fetch '));
  ok('onboard external prints its block before any request, with the target host', iB >= 0 && (iF === -1 || iB < iF) && /target:\s+db\.example\.com/.test(text), text);
  ok('the onboard block names MYSQL_PASSWORD, MYSQL_USER, PS_DIRECT_HOST, PS_CLUSTER_SIZE and prints no secret value', ['MYSQL_PASSWORD', 'MYSQL_USER', 'PS_DIRECT_HOST', 'PS_CLUSTER_SIZE'].every((n) => text.includes(n)) && !text.includes(SECRETV), text);
}

// The Node version check is first, in the bin
{
  const old = spawnSync(process.execPath, ['--import', "data:text/javascript,Object.defineProperty(process.versions,'node',{value:'20.18.0'})", join(pkgRoot, 'bin', 'pagefeather.mjs'), '--version'], { encoding: 'utf8' });
  ok('on Node 20 the bin exits 1 with a plain message and runs nothing', old.status === 1 && /needs Node 22 or later; this is Node 20\.18\.0/.test(old.stderr) && old.stdout === '', `${old.status} ${old.stderr}`);
  const cur = spawnSync(process.execPath, [join(pkgRoot, 'bin', 'pagefeather.mjs'), '--version'], { encoding: 'utf8' });
  ok('on this Node the same bin runs (the control)', cur.status === 0 && /^\d+\.\d+\.\d+/.test(cur.stdout));
}

// CodeQL js/polynomial-redos: the token shape check is linear, and accepts what it accepted before
{
  const { cfTokenShapeOk } = await imp('deploy/provision/cf.mjs');
  const t0 = Date.now();
  const heavy = [cfTokenShapeOk('a' + '\t'.repeat(50000) + 'b'), cfTokenShapeOk('\t'.repeat(50000)), cfTokenShapeOk('x' + ' '.repeat(50000) + '\n' + 'y'), cfTokenShapeOk('\t'.repeat(50000) + 'tok' + '\t'.repeat(50000))];
  const ms = Date.now() - t0;
  ok('a run of tabs, in four shapes, is judged fast (linear)', ms < 300, `${ms} ms`);
  ok('the long-tab inputs are judged right: tabs inside or alone are false, edge tabs around a token are true', heavy.join() === 'false,false,false,true', heavy.join());
  ok('the accepted set is unchanged: edge space, tab, CR, LF trimmed; inner space, form feed, NBSP, empty refused', cfTokenShapeOk(' tok\r\n') && cfTokenShapeOk('\ttok') && !cfTokenShapeOk('a b') && !cfTokenShapeOk('\ftok') && !cfTokenShapeOk('\u00a0tok') && !cfTokenShapeOk('') && !cfTokenShapeOk(' \t ') && !cfTokenShapeOk('to\nk') && !cfTokenShapeOk(null));
}

done();
