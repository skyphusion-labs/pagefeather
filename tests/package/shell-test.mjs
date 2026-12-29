// The bin dispatcher (bin/shell.mjs), in process (pagefeather#2003; ernst TM-NP1209-17, -23, -24).
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { imp, pkgRoot, snapshot, harness, repoRoot, copyPackage } from './lib.mjs';

const { ok, done } = harness();
// #2078: the stubs answer 5xx and throw on purpose; the retry's 2, 4, 8 s waits would only slow the suite. No case here checks a wait.
process.env.CF_RETRY_BASE_S = '0';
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

// #3514: an implicit profile must not shadow the environment token.
{
  const realFetch = globalThis.fetch;
  const id = '1'.repeat(32), home = mkdtempSync(join(tmpdir(), 'pf-auth-'));
  const env = { HOME: home, PATH: home, CLOUDFLARE_API_TOKEN: TOKEN };
  const status = ['auth', 'cloudflare', 'status', '--json'];
  const calls = [];
  let deny = false, redirect = false;
  const marker = 'private-redirect-target';
  try {
    globalThis.fetch = async (url, init) => {
      calls.push([url, init.method, init.redirect, init.headers.authorization === 'Bearer ' + TOKEN]);
      if (redirect) return new Response(TOKEN, { status: 307, headers: { Location: 'https://redirect.invalid/' + marker } });
      if (deny) return Response.json({ success: false, errors: [{ code: 10000, message: TOKEN }] }, { status: 403 });
      return Response.json({ success: true, result: url.endsWith('/' + id) ? { id } : [{ id }] });
    };
    const r = await go(status, env);
    const report = JSON.parse(r.out).result?.report;
    ok('auth status confirms an environment token without Wrangler', r.code === 0 && report?.accountId === id &&
      report.provider === 'cloudflare' && report.source === 'environment' && !('profile' in report) && !(r.out + r.err).includes(TOKEN));
    const expected = ['?per_page=50', '/' + id].map(s => ['https://api.cloudflare.com/client/v4/accounts' + s, 'GET', 'manual', true]);
    ok('auth status derives then verifies the account with scoped reads', JSON.stringify(calls) === JSON.stringify(expected));
    calls.length = 0;
    const selected = await go(['auth', 'status'], { ...env, ACCOUNT_ID: id });
    ok('auth status alias verifies only the selected account', selected.code === 0 && JSON.parse(selected.out).accountId === id &&
      JSON.stringify(calls) === JSON.stringify(expected.slice(1)));
    calls.length = 0;
    redirect = true;
    const refused = await go(status, { ...env, ACCOUNT_ID: id });
    ok('auth status refuses a redirect once without exposing the destination or token',
      refused.code === 1 && JSON.parse(refused.out).error.message.includes('redirect (refused)') &&
      JSON.stringify(calls) === JSON.stringify(expected.slice(1)) &&
      !(refused.out + refused.err).includes(marker) && !(refused.out + refused.err).includes(TOKEN));
    redirect = false;
    deny = true;
    for (const extra of [{}, { CLOUDFLARE_ACCOUNT_ID: id }]) {
      const bad = await go(status, { ...env, ...extra });
      const body = JSON.parse(bad.out);
      ok('denied token exits 1 and stays private', bad.code === 1 && !body.ok && body.code === 1 &&
        body.error.message.includes('CLOUDFLARE_API_TOKEN') && !(bad.out + bad.err).includes(TOKEN));
    }
    calls.length = 0;
    const malformed = await go(status, { ...env, CLOUDFLARE_API_TOKEN: 'invalid token' });
    ok('malformed token is an auth failure before fetch', malformed.code === 1 && !calls.length);
    for (const [args, extra] of [[[...status, '--profile', 'pagefeather'], {}], [status, { CLOUDFLARE_API_KEY: 'other' }],
      [status, { ACCOUNT_ID: id, CLOUDFLARE_ACCOUNT_ID: '2'.repeat(32) }], [['auth', 'cloudflare', 'login', '--json'], {}]]) {
      const conflict = await go(args, { ...env, ...extra });
      ok('conflicting credentials or accounts fail before fetch', conflict.code === 2 && !calls.length);
    }
  } finally {
    globalThis.fetch = realFetch;
    rmSync(home, { recursive: true, force: true });
  }
}

// First-run help is handled before a configured command is allowed to run.
{
  const bad = { about: 'fixture', usage: async () => 'usage: fixture', run: () => { throw new Error('must not dispatch'); } };
  const r = await go(['fixture', 'add', 'blog', '--help'], {}, { fixture: bad });
  ok('help after operation arguments prints usage without dispatch', r.code === 0 && r.out === 'usage: fixture' && r.err === '');
  const paths = [
    ['worker', 'add'], ['worker', 'update'], ['worker', 'remove'], ['worker', 'doctor'], ['worker', 'list'],
    ['wfp', 'setup'], ['wfp', 'teardown'],
    ...['add', 'list', 'remove', 'update', 'hostname add', 'hostname status'].map((op) => ['wfp', 'site', ...op.split(' ')]),
    ...['aws', 'azure', 'external', 'gcp', 'planetscale'].map((op) => ['onboard', op]),
    ...['add', 'check', 'update', 'rollback', 'remove'].map((op) => ['fastedge', op]),
    ...['add', 'remove'].map((op) => ['bunny', op]),
    ...['start', 'check', 'stop'].map((op) => ['bunny-jobs', op]),
    ...['setup', 'build', 'backup', 'restore', 'check', 'rollback', 'remove'].map((op) => ['azion', op]),
  ];
  for (const path of paths) {
    const help = await go([...path, '--help']);
    ok(`help succeeds without credentials for ${path.join(' ')}`, help.code === 0 && /usage:/i.test(help.out));
  }
  const help = await go(['--help']);
  ok('top-level help shows the single-site command', help.out.includes('npx pagefeather site add my-blog'));
}

// These are the first failures a new npm operator sees in an empty shell.
{
  const standalone = await go(['worker', 'add', 'my-blog']);
  ok('worker add with no token explains how to obtain and set one', standalone.code === 2 &&
    /error: no Cloudflare credential\./.test(standalone.err) && standalone.err.includes('pagefeather auth cloudflare login') && standalone.err.includes('CLOUDFLARE_API_TOKEN') && standalone.err.includes('Workers Scripts Edit') && standalone.err.includes('Pages Read'));
  const wfp = await go(['wfp', 'site', 'add', '--kind', 'wp', 'my-blog']);
  ok('WfP site add with no zone names the setting without fabricating a hostname', wfp.code === 2 &&
    wfp.err.includes('WFP_SAAS_ZONE_ID') && !wfp.err.includes('undefined.workers.dev'));
  // pagefeather#3154: wfp site reads --flag=value, as worker does. Same refusal, at the same place, for both spellings.
  const wfpEq = await go(['wfp', 'site', 'add', '--kind=wp', 'my-blog']);
  ok('wfp site add --kind=wp reaches the same refusal as --kind wp (--flag=value is accepted)', wfpEq.code === wfp.code && wfpEq.err === wfp.err && wfpEq.out === wfp.out, wfpEq.err);
}

// --version, --help, unknown
{
  const v = await go(['--version']);
  ok('--version prints the version in package.json, which equals VERSION', v.code === 0 && v.out === readFileSync(join(pkgRoot, 'VERSION'), 'utf8').trim(), v.out);
  const h = await go(['--help']);
  ok('--help lists site and onboard and exits 0', h.code === 0 && /\bsite\b/.test(h.out) && /\bonboard\b/.test(h.out));
  ok('no arguments prints the help and is done, exit 0 like --help (pagefeather#3307)', (await go([])).code === 0);
  const u = await go(['frobnicate']);
  ok('an unknown command is refused, exit 2, in at most 3 lines and does not print the command table (pagefeather#3305, #3307)', u.code === 2 && /unknown command/.test(u.err) && u.err.split('\n').length <= 3 && !/onboard/.test(u.err), u.err);
  const sh = await go(['wfp', 'site', '--help']);
  ok('site --help prints the site usage and exits 0', sh.code === 0 && /site add/.test(sh.out), sh.out);
  const oh = await go(['onboard', '--help']);
  ok('onboard --help names aws, azure, external, gcp and planetscale as providers, not vultr', oh.code === 0 && /<aws\|azure\|external\|gcp\|planetscale>/.test(oh.out) && !/vultr\|/.test(oh.out) && !/\|vultr/.test(oh.out), oh.out);
  ok('npm Azure help names the actual no-clone prerequisites', oh.code === 0 &&
    oh.out.includes('MySQL client') && oh.out.includes('AZ_MYSQL_HOST') &&
    oh.out.includes('--placement azure:<region>') && !/real run needs a clone/i.test(oh.out), oh.out);
}

{
  const h = await go(['fastedge', '--help']);
  ok('FastEdge help lists the fixture lifecycle', h.code === 0 && /check\|rollback\|remove/.test(h.out));
  const unknown = await go(['fastedge', 'publish']);
  ok('FastEdge rejects unknown operations', unknown.code === 2);

  const checkout = mkdtempSync(join(tmpdir(), 'pf-fastedge-package-'));
  try {
    const source = join(checkout, 'research/wasi-edge');
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, 'site-deploy.py'), 'import json, os, sys; print(json.dumps({"argv": sys.argv[1:], "inherited": os.getenv("GCORE_PERMANENT_TOKEN")}))');
    const tokenFile = join(checkout, 'key');
    const run = join(checkout, 'site-run');
    const args = ['fastedge', 'check', run, '--source', checkout, '--gcore-token-file', tokenFile];
    const r = await go(args, { ...env0, PATH: process.env.PATH, GCORE_PERMANENT_TOKEN: 'fixture-host-token' });
    const forwarded = r.code === 0 ? JSON.parse(r.out) : {};
    ok('FastEdge invokes the trusted checkout with paths and filters ambient provider credentials',
      r.code === 0 && !forwarded.inherited && forwarded.argv.join('|') === ['check', run, '--gcore-token-file', tokenFile].join('|'), r.err);
    const duplicate = await go([...args, '--source', checkout]);
    ok('FastEdge rejects duplicate options before running the checkout', duplicate.code === 2 && duplicate.out === '');
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
}

{
  const help = await go(['azion', '--help']);
  ok('Azion help lists setup, restore, rollback and data retention', help.code === 0 &&
    /setup/.test(help.out) && /restore/.test(help.out) && /rollback/.test(help.out) && /--keep-data/.test(help.out));
  const checkout = mkdtempSync(join(tmpdir(), 'pf-azion-package-'));
  try {
    const source = join(checkout, 'research/azion-edge');
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, 'staging.py'),
      'import json, os, sys; print(json.dumps({"args": sys.argv[1:], "azion": os.getenv("AZION_API_TOKEN"), "cf": os.getenv("CLOUDFLARE_API_TOKEN"), "isolated": sys.flags.isolated}))');
    const run = join(checkout, 'run');
    const base = ['azion', 'remove', run, '--source', checkout, '--azion-token-file', join(checkout, 'azion-key'),
      '--cloudflare-token-file', join(checkout, 'cf-key')];
    const env = { ...env0, PATH: process.env.PATH, AZION_API_TOKEN: 'fixture-host-token' };
    const refused = await go(base, env);
    ok('Azion remove refuses before running without data retention', refused.code === 2 && refused.out === '');
    const accepted = await go([...base, '--keep-data'], env);
    const payload = accepted.code === 0 ? JSON.parse(accepted.out) : {};
    ok('Azion runs Python in isolation with credential file paths and a filtered environment',
      accepted.code === 0 && payload.isolated === 1 && !payload.azion && !payload.cf &&
      payload.args.join('|') === ['remove', run, '--token-file', join(checkout, 'azion-key'),
        '--cloudflare-token-file', join(checkout, 'cf-key'), '--keep-data'].join('|'), accepted.err);
    const withSource = (command, args) => go(['azion', command, run, '--source', checkout, ...args], env);
    const wordpress = join(checkout, 'wordpress.zip');
    const bundle = join(checkout, 'build.mjs');
    const image = join(checkout, 'backup.sqlite');
    const login = join(checkout, 'login.json');
    const archive = join(checkout, 'archive');
    const direct = 'https://assets.example.com/wordpress.zip';
    const cases = [
      ['setup', ['--wordpress-archive', wordpress, '--site-url', direct],
        ['setup', run, '--wordpress-archive', wordpress, `--site-url=${direct}`]],
      ['build', ['--wordpress-archive', wordpress, '--out', bundle],
        ['build', run, '--output', bundle, '--wordpress-archive', wordpress]],
      ['restore', ['--wordpress-archive', wordpress, '--snapshot', image, '--login-file', login],
        ['setup', run, '--wordpress-archive', wordpress, '--snapshot', image, '--login-file', login]],
      ['backup', ['--archive-dir', archive], ['backup-sqlite', run, '--archive-dir', archive]],
      ['check', ['--archive-dir', archive, '--backup-max-age-hours', '2.5'],
        ['verify', run, '--archive-dir', archive, '--backup-max-age-hours=2.5']],
    ];
    for (const [command, args, expected] of cases) {
      const r = await withSource(command, args);
      ok(`Azion ${command} forwards lifecycle inputs`, r.code === 0 &&
        JSON.stringify(JSON.parse(r.out).args) === JSON.stringify(expected), r.err);
    }
    for (const [command, args] of [
      ['restore', ['--wordpress-archive', wordpress, '--snapshot', image]],
      ['backup', ['--out', image, '--archive-dir', archive]],
      ['check', ['--archive-dir', archive]],
    ]) {
      const r = await withSource(command, args);
      ok(`Azion ${command} rejects incomplete or conflicting inputs before spawning`, r.code === 2 && r.out === '');
    }
    const inlineValue = await withSource('check', ['--archive-dir', archive, '--backup-max-age-hours=--keep-data']);
    ok('Azion forwards option-like values as one Python arg', inlineValue.code === 0 &&
      JSON.parse(inlineValue.out).args.at(-1) === '--backup-max-age-hours=--keep-data', inlineValue.err);
    const duplicate = await go([...base, '--keep-data', '--keep-data'], env);
    ok('Azion rejects duplicate flags before spawning', duplicate.code === 2 && duplicate.out === '');
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
}

// TM-NP1209-23: onboard takes every provider that runs from the package (provider-caps.mjs inPackage); vultr is refused by name (#2306 adds azure, pagefeather#3154 aws and gcp)
{
  for (const p of ['vultr']) {
    const r = await go(['onboard', p, '--name', 'x', '--dry-run'], {});
    ok(`onboard ${p} is refused by name, exit 2, and no plan is printed`, r.code === 2 && new RegExp(`onboard ${p} is not available`).test(r.err) && r.out === '', `${r.code} ${r.err} ${r.out}`);
  }
  const noHost = await go(['onboard', 'azure', '--name', 'shop-db', '--dry-run'], {});
  ok('onboard azure with no host exits 2 (a refusal) and says there is no default server; no plan is printed', noHost.code === 2 && /needs the server host/.test(noHost.err) && noHost.out === '', `${noHost.code} ${noHost.err}`);
  const az = await go(['onboard', 'azure', '--name', 'shop-db', '--host', 'srv1.mysql.database.azure.com', '--placement', 'azure:eastus', '--dry-run'], {});
  ok('onboard azure --host --dry-run runs the real main and prints a plan (no network, no admin value)', az.code === 0 && /"dryRun": true/.test(az.out) && /"database": "shopdb"/.test(az.out) && /site_db\.py create/.test(az.out) && /azure:eastus/.test(az.out), `${az.code} ${az.err}`);
  const bad = await go(['onboard', 'mystery', '--dry-run'], {});
  ok('onboard with an unknown provider exits 2 with the usage', bad.code === 2 && /usage: pagefeather onboard/.test(bad.err));
  const none = await go(['onboard'], {});
  ok('onboard with no provider exits 2 with the usage and names no default', none.code === 2 && /usage: pagefeather onboard/.test(none.err) && /no default/.test(none.err));
  const ps = await go(['onboard', 'planetscale', '--name', 'shop-db', '--dry-run'], {});
  ok('onboard planetscale --dry-run runs the real main and prints a plan (no network)', ps.code === 0 && /"dryRun": true/.test(ps.out) && /planetscale/.test(ps.out), `${ps.code} ${ps.err}`);
  // pagefeather#3154: aws and gcp ran from onboard.mjs but the shell refused them (a list written before they existed).
  for (const p of ['aws', 'gcp']) {
    const r = await go(['onboard', p, '--name', 'shop-db', '--dry-run'], {});
    ok(`onboard ${p} --dry-run runs the real main and prints a plan (no network)`, r.code === 0 && /"dryRun": true/.test(r.out) && new RegExp(`"provider": "${p}"`).test(r.out) && !/is not available/.test(r.err), `${r.code} ${r.err} ${r.out.slice(0, 200)}`);
  }
  // The shell reads the one table: the providers it accepts are exactly the names in provider-caps.mjs with inPackage set.
  const caps = await imp('deploy/provision/provider-caps.mjs');
  const inPkg = caps.PROVIDER_NAMES.filter((n) => caps.providerCaps(n).inPackage === true).sort().join('|');
  ok('the shell accepts the providers that provider-caps.mjs marks inPackage, and only vultr is not', inPkg === 'aws|azure|external|gcp|planetscale' && caps.providerCaps('vultr').inPackage === false, inPkg);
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
  const real = await go(['wfp', 'site', 'add', '--kind', 'wp', 'x', '--tokval'], { CLOUDFLARE_API_TOKEN: 'tokval' });
  ok('through the real site code, a parse error that echoes the token is scrubbed', real.code === 2 && /unknown flag/.test(real.err) && !/--tokval/.test(real.err) && /\[hidden\]/.test(real.err), real.err);
}

// TM-NP1209-17: no secret on argv
{
  let called = 0;
  const spy = { site: { about: 'x', usage: async () => '', run: async () => { called++; } } };
  const shapes = ['cfut_' + 'a'.repeat(30), 'ghp_' + 'b'.repeat(36), 'AKIA' + 'C'.repeat(16)];
  for (const s of shapes) {
    const r = await go(['site', 'add', s], {}, spy);
    ok(`a key shaped argument (${s.slice(0, 4)}...) is refused, never echoed, nothing run`, r.code === 2 && called === 0 && !r.err.includes(s) && /secret value is on the command line/.test(r.err), r.err);
  }
  const eq = await go(['site', 'add', TOKEN], env0, spy);
  ok('an argument equal to a secret in the environment is refused, never echoed', eq.code === 2 && called === 0 && !eq.err.includes(TOKEN));
  const flag = await go(['site', 'add', `--x=${PSTOK}`], env0, spy);
  ok('a flag value that carries a secret is refused', flag.code === 2 && called === 0);
  const fine = await go(['site', 'add', '--kind', 'wp', 'blog', '--token-file', '/tmp/site.token'], env0, spy);
  ok('an ordinary argument list, with a token FILE path, is not refused', fine.code === 0 && called === 1);
}

// Nothing is written inside the package folder
{
  const before = snapshot(pkgRoot);
  await go(['--version']); await go(['--help']); await go(['wfp', 'site', '--help']); await go(['onboard', 'azure']);
  await go(['onboard', 'planetscale', '--name', 'shop-db', '--dry-run'], {});
  await go(['wfp', 'site', 'add', '--kind', 'wp', 'x', '--bad'], env0);
  const bin = spawnSync(process.execPath, [join(pkgRoot, 'bin', 'pagefeather.mjs'), 'wfp', 'site', '--help'], { encoding: 'utf8' });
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
  const argvs = [['add', '--kind', 'wp', 'blog'], ['remove', 'blog', '--delete-data', '--confirm', 'blog'], ['update', 'blog'], ['hostname', 'add', 'blog', '--domain', 'shop.example.com', '--mode', 'delegated']];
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
    ok(`${name} equal to an argument is refused, and the argument is never echoed`, a.code === 2 && !a.err.includes(v) && /secret value is on the command line/.test(a.err), a.err);
  }
}

// setup and teardown (pagefeather#2005)
{
  const h = await go(['--help']);
  ok('--help lists setup and teardown', /\bsetup\b/.test(h.out) && /\bteardown\b/.test(h.out), h.out);
  for (const c of ['setup', 'teardown']) {
    const u = await go(['wfp', c, '--help']);
    ok(`${c} --help prints the usage, exit 0`, u.code === 0 && /--zone-name/.test(u.out) && /WFP_SAAS_ZONE_ID/.test(u.out), u.out);
  }
  const errs = []; const realErr = console.error; console.error = (...a) => errs.push(a.join(' '));
  let r; try { r = await go(['wfp', 'setup', '--zone-name', 'saas.example'], { CLOUDFLARE_API_TOKEN: TOKEN }); } finally { console.error = realErr; }
  ok('a refusal of setup maps through as exit code 2, and the token is in no output', r.code === 2 && !(r.err + errs.join('\n')).includes(TOKEN) && /error: /.test(r.err), `${r.code} ${r.err}`);
  const t = await go(['wfp', 'teardown'], { CLOUDFLARE_API_TOKEN: TOKEN }).catch((e) => ({ code: 99, err: String(e) }));
  ok('teardown with no --zone-name is a refusal, exit 2', t.code === 2, `${t.code} ${t.err}`);
  for (const c of ['setup', 'teardown']) {
    const g = await go([c, '--zone-name', TOKEN], { CLOUDFLARE_API_TOKEN: TOKEN });
    ok(`${c}: a secret on the command line is refused before anything runs (exit 2), and is in no output`, g.code === 2 && /secret value is on the command line/.test(g.err) && !g.err.includes(TOKEN) && !g.out.includes(TOKEN), g.err);
    const k = 'cfut_' + 'k'.repeat(30);
    const g2 = await go([c, '--zone-name', k], {});
    ok(`${c}: a key shaped value on argv is refused`, g2.code === 2 && !g2.err.includes(k), g2.err);
  }
  const boom = (m) => ({ about: 'x', usage: async () => '', run: async () => { throw new Error(m); } });
  for (const c of ['setup', 'teardown']) {
    const s = await go([c, 'x'], env0, { [c]: boom(`failed with ${TOKEN} then ${PSID}`) });
    ok(`the one catch scrubs a ${c} error`, s.code === 1 && !s.err.includes(TOKEN) && !s.err.includes(PSID) && /\[hidden\]/.test(s.err), s.err);
  }
  const tc = await go(['wfp', 'setup', '--zone-name', 'saas.example'], { CLOUDFLARE_API_TOKEN: 'a bad token' }).catch((e) => ({ code: 99, err: String(e) }));
  ok('a malformed token through the real setup is a refusal (exit 2), not a crash', tc.code === 2, `${tc.code} ${tc.err}`);
}

// ernst #2020: every line setup and teardown print is scrubbed, a refusal and a success line included (the REAL setup.mjs)
{
  const { makeAccount, ACCT, ZONE, FALLBACK } = await import(join(repoRoot, 'deploy/provision/tests/setup-fake-cf.mjs'));
  const tok = randomBytes(24).toString('hex');
  const env = { CLOUDFLARE_API_TOKEN: tok, CLOUDFLARE_ACCOUNT_ID: ACCT, WFP_SAAS_ZONE_ID: ZONE, WFP_SAAS_FALLBACK: FALLBACK };
  const reply = (status, body) => ({ ok: status < 300, status, text: async () => JSON.stringify(body) });
  const leak = (match, method = 'GET') => (st) => { const f = st.fetchImpl; st.fetchImpl = async (u, i) => ((i.method || 'GET') === method && match.test(String(u)) ? reply(500, { success: false, errors: [{ code: 10001, message: `upstream said ${tok}` }] }) : f(u, i)); };
  const via = async (argv, st, plant) => {
    if (plant) plant(st);
    const realFetch = globalThis.fetch; const realErr = console.error; const errs = [];
    globalThis.fetch = (u, i) => st.fetchImpl(u, i); console.error = (...a) => errs.push(a.join(' '));
    try { const r = await go(['wfp', ...argv], env); return { ...r, all: [r.out, r.err, errs.join('\n')].join('\n') }; } finally { globalThis.fetch = realFetch; console.error = realErr; }
  };
  const Z = ['--zone-name', 'saas.example'];
  const a = await via(['setup', ...Z], makeAccount(), leak(/\/workers\/routes$/));
  ok('a refusal that echoes the token (a list read) exits 2 and the token is in no output', a.code === 2 && !a.all.includes(tok) && /\[hidden\]/.test(a.all) && /error: /.test(a.all), a.code + ' ' + a.all);
  const b = await via(['setup', ...Z], makeAccount(), leak(/\/workers\/scripts\/wp-wfp-outbound$/, 'PUT'));
  ok('a write that fails with the token in the message exits 1 and the token is in no output', b.code === 1 && !b.all.includes(tok) && /\[hidden\]/.test(b.all), b.code + ' ' + b.all);
  const c = await via(['setup', ...Z], makeAccount(), (st) => { const f = st.fetchImpl; st.fetchImpl = async (u, i) => (String(u).endsWith('/accounts/' + ACCT) ? reply(200, { success: true, errors: [], result: { id: ACCT, name: 'acct ' + tok } }) : f(u, i)); });
  ok('a success line that holds the token (the account name) is scrubbed', c.code === 0 && !c.all.includes(tok) && /\[hidden\]/.test(c.all), c.code + ' ' + c.all);
  const d = await via(['teardown', ...Z, '--yes'], makeAccount(), leak(/kv\/namespaces\?/));
  ok('a teardown refusal that echoes the token is scrubbed', d.code === 2 && !d.all.includes(tok), d.code + ' ' + d.all);
  const mkLeft = (st) => { st.ns = { namespace_name: 'wp-wfp' }; st.kv = [{ id: 'e'.repeat(32), title: 'wp-wfp-sites' }]; st.kvKeys = { ['e'.repeat(32)]: [] }; st.scripts = { 'wp-wfp-outbound': { tags: ['pagefeather-setup'], meta: {}, sub: {} } }; };
  const e3 = await via(['teardown', ...Z, '--yes'], makeAccount(), mkLeft);
  ok('teardown --yes that leaves the namespace behind: exit 3 through the bin', e3.code === 3 && !/teardown done/.test(e3.all), e3.code + ' ' + e3.all);
  const e0 = await via(['teardown', ...Z], makeAccount(), mkLeft);
  ok('the dry run of the same state: exit 0', e0.code === 0, e0.code + ' ' + e0.all);
}

// M2: PlanetScale token shapes, with the token NOT in the environment; the guard runs before any echo of argv
{
  const tk = ['pscale_tkn_' + 'AbC9'.repeat(8), 'pscale_pw_' + 'xY7_'.repeat(8)];
  for (const t of tk) {
    const tag = t.slice(0, 10);
    for (const [label, argv] of [['--flag=value', ['onboard', 'planetscale', `--service-token=${t}`]], ['a bare positional', ['onboard', 'planetscale', '--name', t]], ['an unknown first word', [t]], ['a first word with a flag', [t, '--help']]]) {
      const r = await go(argv, {});
      ok(`${tag}... as ${label}: refused, and the token is in no output`, r.code === 2 && !r.err.includes(t) && !r.out.includes(t) && /secret value is on the command line/.test(r.err), `${r.code} ${r.err}`);
    }
  }
  const cf = 'cfut_' + 'k'.repeat(30);
  const r = await go([cf], {});
  ok('a key shaped unknown first word is in no output (the guard is before the unknown-command text)', r.code === 2 && !r.err.includes(cf.slice(0, 20)) && !/unknown command/.test(r.err), r.err);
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
  for (const [k, v] of Object.entries(env)) { const a = await go(['x', `--opt=${v}`], env, spy); if (!(a.code === 2 && /secret value/.test(a.err) && !a.err.includes(v))) bad.push(k); }
  ok('each of them on the command line is refused and never echoed', bad.length === 0, bad.join(' '));
  const urlArg = await go(['x', `--db=${pw}`], env, spy);
  ok('the password inside a URL with userinfo, on the command line, is refused', urlArg.code === 2 && /secret value/.test(urlArg.err));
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

// Command level (the real entry, cli.mjs main): a failing account name read changes nothing the command does
{
  const ACCT = 'a'.repeat(32);
  const resp = (status, body) => new Response(JSON.stringify(body), { status });
  const okJ = (result) => resp(200, { success: true, result });
  const ENTRY = { script: 'site-acme', kind: 'wp', customHostnameId: 'CH1' };
  const LIVE = [
    { type: 'r2_bucket', name: 'MEDIA', bucket_name: 'wp-wfp-acme-media' },
    { type: 'durable_object_namespace', name: 'PHP_RUNTIME', class_name: 'PhpRuntime' },
    { type: 'plain_text', name: 'SITE_ORIGIN', text: 'https://acme.skyphusionwp.dev' },
    { type: 'secret_text', name: 'SPIKE_TOKEN' },
  ];
  // A stand-in account: the happy path for every other call; acctMode sets what GET /accounts/<id> answers.
  const standIn = (acctMode) => {
    const st = { entry: JSON.stringify(ENTRY), script: true }; const calls = []; let scriptGets = 0;
    const fn = async (url, init = {}) => {
      const p = String(url).split('/client/v4')[1]; const m = init.method || 'GET';
      calls.push(`${m} ${p}`);
      if (m === 'GET' && p === `/accounts/${ACCT}`) {
        if (acctMode === 'throw') throw new Error('network down');
        if (acctMode === '403') return resp(403, { success: false, errors: [{ code: 9109, message: 'Account Settings Read is missing' }] });
        return okJ({ name: 'Acme Account' });
      }
      if (m === 'GET' && /\/zones\/[^/?]+$/.test(p)) return okJ({ name: 'skyphusionwp.dev' });
      if (m === 'GET' && /\/storage\/kv\/namespaces\/MAP\/keys/.test(p)) return okJ(st.entry ? [{ name: 'acme.skyphusionwp.dev' }] : []);
      if (/\/storage\/kv\/namespaces\/MAP\/values\//.test(p)) {
        if (m === 'GET') return st.entry ? { ok: true, status: 200, text: async () => st.entry } : resp(404, { success: false, errors: [{ code: 10009, message: 'key not found' }] });
        if (m === 'DELETE') { st.entry = null; return okJ({}); }
        if (m === 'PUT') { st.entry = init.body; return okJ({}); }
      }
      if (/\/dispatch\/namespaces\/NS\/scripts\/site-acme\/bindings$/.test(p) && m === 'GET') return okJ(LIVE);
      if (/\/dispatch\/namespaces\/NS\/scripts\/site-acme$/.test(p)) {
        if (m === 'GET') { if (!st.script) return resp(404, { success: false, errors: [{ code: 10007, message: 'not found' }] }); scriptGets++; return okJ({ script: { id: 'site-acme', compatibility_date: '2024-03-01', compatibility_flags: [] } }); }
        if (m === 'PUT') return okJ({ id: 'site-acme' });
        if (m === 'DELETE') { st.script = false; return okJ({}); }
      }
      if (m === 'POST' && /\/zones\/ZONE\/custom_hostnames$/.test(p)) return okJ({ id: 'CHID', status: 'pending', ssl: { status: 'pending_validation', validation_records: [{ txt_name: '_acme._cf.host', txt_value: 'DCVVAL' }] }, ownership_verification: { type: 'txt', name: '_cf-ownership.host', value: 'OWNVAL' } });
      if (m === 'GET' && /\/custom_hostnames\/CHID/.test(p)) return okJ({ id: 'CHID', status: 'active', ssl: { status: 'active' } });
      if (m === 'GET' && /\/dns_records\?/.test(p)) return okJ([{ id: 'DNS1', type: 'AAAA', name: 'acme.skyphusionwp.dev', content: '100::', proxied: true }]);
      if (m === 'GET' && /\/storage\/kv\/namespaces\?/.test(p)) return okJ([{ id: 'OC1', title: 'wp-wfp-acme-oc' }]);
      if (m === 'GET' && /\/queues\?/.test(p)) return okJ([{ queue_id: 'Q1', queue_name: 'wp-wfp-acme-email' }]);
      if (m === 'GET' && /\/r2\/buckets\/[^/]+\/objects/.test(p)) return okJ({ objects: [] });
      return okJ({});
    };
    return { fn, calls };
  };
  const dir = mkdtempSync(join(tmpdir(), 'pf-cmd-bundle-'));
  writeFileSync(join(dir, 'index.js'), 'export default { fetch() { return new Response("new"); } }\n');
  const env = { CLOUDFLARE_API_TOKEN: 'cf' + 'T'.repeat(38), CLOUDFLARE_ACCOUNT_ID: ACCT, WFP_SAAS_ZONE_ID: 'ZONE', WFP_KV_ID: 'MAP', WFP_NAMESPACE: 'NS', WP_HOSTNAME: 'acme.skyphusionwp.dev', WFP_COMPAT: '2026-07-01', PF_KV_WAIT_MS: '0', WFP_SAAS_FALLBACK: 'fallback.skyphusionwp.dev', BDOSQL_BUNDLE_DIR: dir };
  const run = async (argv, acctMode) => {
    const S = standIn(acctMode); const log = [];
    const realFetch = globalThis.fetch, realLog = console.log, realErr = console.error;
    globalThis.fetch = S.fn; console.log = () => {}; console.error = (...a) => log.push(a.join(' '));
    process.exitCode = undefined;
    let outcome = 'ok';
    try { await cli.main(argv, env); } catch (e) { outcome = `threw: ${e.message}`; } finally { globalThis.fetch = realFetch; console.log = realLog; console.error = realErr; }
    const code = process.exitCode ?? 0; process.exitCode = undefined;
    return { outcome, code, writes: S.calls.filter((c) => !c.startsWith('GET')).join('\n'), text: log.join('\n') };
  };
  const cases = [
    ['site remove (dry run)', ['remove', 'acme'], (w, o) => o.startsWith('threw: site remove: stopped before deleting data') && w === ''],
    ['site remove --delete-data', ['remove', 'acme', '--delete-data', '--confirm', 'acme'], (w, o) => /DELETE .*scripts\/site-acme/.test(w) && o === 'ok'],
    ['site update', ['update', 'acme'], (w, o) => /PUT .*scripts\/site-acme/.test(w) && o === 'ok'],
    ['site hostname add --domain', ['hostname', 'add', 'acme', '--domain', 'shop.customer.com', '--mode', 'delegated'], (w, o) => /POST .*custom_hostnames/.test(w) && o === 'ok'],
  ];
  try {
    for (const [label, argv, reachedEnd] of cases) {
      const base = await run(argv, '200');
      ok(`${label}: with the account name read answering 200 it reaches its normal end (the control), and the block names the account`, reachedEnd(base.writes, base.outcome) && /\(Acme Account\)/.test(base.text), `${base.outcome}\n${base.writes}\n${base.text}`);
      for (const mode of ['403', 'throw']) {
        const r = await run(argv, mode);
        ok(`${label}: with the account name read ${mode === '403' ? 'a 403 (code 9109)' : 'throwing'} it ends the same way: same outcome, exit code and writes`, r.outcome === base.outcome && r.code === base.code && r.writes === base.writes, `${r.outcome} vs ${base.outcome}; ${r.code} vs ${base.code}\n${r.writes}\n---\n${base.writes}`);
        ok(`${label}: with the account name read ${mode === '403' ? 'a 403' : 'throwing'} the block prints "name not read"`, /account:.*\(name not read\)/.test(r.text) && !/Acme Account/.test(r.text), r.text);
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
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

// #2830: report the public database target and relevant override names only.
{
  const { printEffective } = await imp('deploy/provision/effective.mjs');
  const secretOverride = 'do-not-print-this-value';
  const lines = await printEffective({ acct: 'a'.repeat(32), token: TOKEN },
    { cmd: 'add', kind: 'a', databaseHost: 'database.example.com' },
    { A_BUNDLE_DIR: secretOverride, IMPORT_PLUGINS: secretOverride },
    { err: () => {}, fetchImpl: async () => Response.json({ success: true, result: { name: 'Fixture Account' } }) });
  const report = lines.join('\n');
  ok('effective settings print the public database host and selected bundle source',
    lines.includes('  database host: database.example.com') && report.includes('local build'));
  ok('effective settings name bundle and plugin overrides without their values',
    report.includes('A_BUNDLE_DIR') && report.includes('IMPORT_PLUGINS') && !report.includes(secretOverride));
  const empty = await printEffective({ acct: 'a'.repeat(32), token: TOKEN }, { cmd: 'add', kind: 'a' },
    { HYPERDRIVE_SQL_MODE: '', A_BUNDLE_DIR: '' },
    { err: () => {}, fetchImpl: async () => Response.json({ success: true, result: { name: 'Fixture Account' } }) });
  ok('#4514 effective settings name an empty HYPERDRIVE_SQL_MODE, which turns the default off, and no other empty one',
    empty.includes('  overrides set (names only): HYPERDRIVE_SQL_MODE'), empty.join('\n'));
}

// The Node version check is first, in the bin
{
  const old = spawnSync(process.execPath, ['--import', "data:text/javascript,Object.defineProperty(process.versions,'node',{value:'20.18.0'})", join(pkgRoot, 'bin', 'pagefeather.mjs'), '--version'], { encoding: 'utf8' });
  ok('on Node 20 the bin exits 1 with a plain message and runs nothing', old.status === 1 && /needs Node 22 or later; this is Node 20\.18\.0/.test(old.stderr) && old.stdout === '', `${old.status} ${old.stderr}`);
  const cur = spawnSync(process.execPath, [join(pkgRoot, 'bin', 'pagefeather.mjs'), '--version'], { encoding: 'utf8' });
  ok('on this Node the same bin runs (the control)', cur.status === 0 && /^\d+\.\d+\.\d+/.test(cur.stdout));
}

// #2890: the normal npm dispatcher exposes a strictly read-only preflight.
{
  const realFetch = globalThis.fetch;
  const account = 'a'.repeat(32);
  const env = { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: account };
  // Text mode prints a summary (pagefeather#3306 item 8, tests/package/text-summary-test.mjs); these checks read the report, so they ask for --json
  // and take it out of the envelope. The exit code is the envelope's.
  const runPreflight = async (args, fixtureEnv = env) => {
    const r = await go(['preflight', ...args, '--json'], fixtureEnv);
    let report = null; try { report = JSON.parse(r.out).result?.report ?? null; } catch { /* the check below reports it */ }
    return { ...r, out: report ? JSON.stringify(report) : r.out };
  };
  const commands = ['worker', 'add', '--kind', 'wp', 'my-blog'];
  const requests = [];
  try {
    globalThis.fetch = async (url, init) => {
      requests.push({ url: String(url), method: init.method });
      return Response.json({ success: true, result: { subdomain: 'sample' } });
    };
    const pass = await runPreflight(commands);
    const detail = pass.out ? JSON.parse(pass.out) : {};
    ok('preflight reports the read-verified standalone target and leaves write permission unverified',
      pass.code === 0 && detail.account === account && detail.target?.hostname === 'my-blog.sample.workers.dev' &&
      detail.writes === 'unverified' && requests.length > 0 &&
      requests.every((request) => request.method === 'GET') && !pass.out.includes(TOKEN));
    requests.length = 0;
    const missing = await runPreflight(commands, {});
    ok('preflight explains missing credentials before a provider request',
      missing.code === 2 && (missing.out + missing.err).includes('missing-credential') && requests.length === 0);
    const mismatch = await runPreflight(commands, { ...env, ACCOUNT_ID: 'b'.repeat(32) });
    ok('preflight refuses mismatched accounts before a provider request',
      mismatch.code === 2 && (mismatch.out + mismatch.err).includes('account-mismatch') && requests.length === 0);
    const zone = 'e'.repeat(32), map = 'c'.repeat(32);
    const wfpEnv = { ...env, WFP_SAAS_ZONE_ID: zone, WFP_NAMESPACE: 'wps', WFP_KV_ID: map };
    let zoneOwner = account;
    globalThis.fetch = async (url, init) => {
      requests.push({ url: String(url), method: init.method });
      const { pathname: path, searchParams } = new URL(url);
      if (path.endsWith('/keys') && Number(searchParams.get('limit')) < 10) {
        return Response.json({ success: false, errors: [{ code: 10028, message: 'limit argument must be at least 10' }] }, { status: 400 });
      }
      const result = path === `/client/v4/zones/${zone}` ? { name: 'sample.example', account: { id: zoneOwner } }
        : path.endsWith('/namespaces/wps') ? { namespace_name: 'wps' }
          : [];
      return Response.json({ success: true, result });
    };
    const missingZone = await runPreflight(['wfp', 'site', 'list'], { ...env, WFP_KV_ID: map });
    ok('WfP site list reports its missing SaaS zone before reading the site map',
      missingZone.code === 2 && JSON.parse(missingZone.out).checks.some((check) =>
        check.check === 'SaaS zone' && check.state.includes('WFP_SAAS_ZONE_ID')) && requests.length === 0);
    requests.length = 0;
    const listed = await runPreflight(['wfp', 'site', 'list'], wfpEnv);
    ok('WfP site list preflight verifies the selected zone and site map without reading DNS',
      listed.code === 0 && JSON.parse(listed.out).target.zone === zone && requests.length === 2 &&
      requests.every((r) => r.method === 'GET' && !r.url.includes('/dns_records')));
    requests.length = 0;
    const wfp = await runPreflight(['wfp', 'site', 'hostname', 'status', 'my-blog'], wfpEnv);
    ok('WfP hostname status preflight reads the zone, namespace and site map without a write',
      wfp.code === 0 && JSON.parse(wfp.out).target.hostname === 'my-blog.sample.example' &&
      JSON.parse(wfp.out).writes === 'unverified' && requests.length === 4 && requests.every((r) => r.method === 'GET'));
    requests.length = 0;
    zoneOwner = 'b'.repeat(32);
    const badZone = await runPreflight(['wfp', 'site', 'hostname', 'status', 'my-blog'], wfpEnv);
    ok('WfP preflight rejects a zone from a different account before reading site resources',
      badZone.code === 2 && JSON.parse(badZone.out).state === 'account-mismatch' && requests.length === 1);
    for (const [status, state] of [[401, 'authentication-rejected'], [403, 'permission-denied']]) {
      globalThis.fetch = async () => Response.json({ success: false, errors: [{ code: 10000, message: TOKEN }] }, { status });
      const failed = await runPreflight(commands);
      ok(`preflight reports HTTP ${status} without echoing the provider error text`,
        failed.code === 2 && failed.out.includes(state) && !failed.out.includes(TOKEN));
    }
  } finally { globalThis.fetch = realFetch; }
}

// CodeQL js/polynomial-redos: the token shape check is linear.
{
  const { cfTokenShapeOk } = await imp('deploy/provision/cf.mjs');
  const t0 = Date.now();
  const heavy = [cfTokenShapeOk('a' + '\t'.repeat(50000) + 'b'), cfTokenShapeOk('\t'.repeat(50000)), cfTokenShapeOk('x' + ' '.repeat(50000) + '\n' + 'y'), cfTokenShapeOk('\t'.repeat(50000) + 'tok' + '\t'.repeat(50000)), cfTokenShapeOk('tok' + '\t'.repeat(50000))];
  const ms = Date.now() - t0;
  ok('long whitespace runs are judged fast (linear)', ms < 300, `${ms} ms`);
  ok('long whitespace runs are accepted only after a token', heavy.join() === 'false,false,false,false,true', heavy.join());
  ok('trailing space, tab, CR and LF are accepted', cfTokenShapeOk('tok \t\r\n'));
  ok('leading or embedded whitespace, non-ASCII and empty tokens are refused', !cfTokenShapeOk(' tok\r\n') && !cfTokenShapeOk('\ttok') && !cfTokenShapeOk('a b') && !cfTokenShapeOk('\ftok') && !cfTokenShapeOk('\u00a0tok') && !cfTokenShapeOk('') && !cfTokenShapeOk(' \t ') && !cfTokenShapeOk('to\nk') && !cfTokenShapeOk(null));
}

// The same bin reads the release version from its own package manifest.
{
  const checkout = mkdtempSync(join(tmpdir(), 'pf-wfp-alias-release-'));
  try {
    copyPackage(pkgRoot, checkout);
    const manifestPath = join(checkout, 'package.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, version: '0.6.0' }));
    const run = (...args) => spawnSync(process.execPath, [join(checkout, 'bin/pagefeather.mjs'), ...args], { encoding: 'utf8' });
    const top = run('--help');
    ok('0.6.0 help lists wfp and the new site, and omits the retired bare setup and teardown', top.status === 0 &&
      /^\s+wfp\s/m.test(top.stdout) && /^\s+site\s/m.test(top.stdout) && !/^\s+(setup|teardown)\s/m.test(top.stdout));
    const site = run('site', '--help');
    ok('0.6.0 bare site is the new command (pagefeather#3157), not a refusal', site.status === 0 && site.stdout.includes('usage: pagefeather site'));
    for (const name of ['setup', 'teardown']) {
      const old = run(name, '--help');
      const current = run('wfp', name, '--help');
      ok(`0.6.0 refuses bare ${name} (exit 2) and shows the replacement command`, old.status === 2 &&
        old.stdout === '' && old.stderr.includes(`pagefeather edge ${name} --edge cloudflare-wfp`) && current.status === 0);
    }
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
}

// pagefeather#2234 (design #2183): the WfP commands live under `wfp`; the bare 0.4.x spelling is an alias for one MINOR
if (/^0\.[0-5]\./.test(shell.version())) {
  const calls = [];
  const spy = async (argv, env, io) => { calls.push(argv.join(' ')); io.out('ran ' + argv.join(' ')); return 0; };
  const saved = Object.fromEntries(Object.entries(shell.WFP_SUBCOMMANDS).map(([k, v]) => [k, v.run]));
  for (const v of Object.values(shell.WFP_SUBCOMMANDS)) v.run = spy;
  try {
    const NOTE = (k) => `note: "pagefeather ${k}" is now "pagefeather wfp ${k}"; the bare form is removed in 0.6.0`;
    for (const k of ['site', 'setup', 'teardown']) {
      calls.length = 0;
      const bare = await go([k, 'list'], {});
      const nested = await go(['wfp', k, 'list'], {});
      ok(`wfp ${k} runs the same function as bare ${k} (one call each, same argv)`, calls.length === 2 && calls[0] === `list` && calls[1] === `list`, calls.join('|'));
      ok(`bare ${k}: the notice is one stderr line, exactly the design text`, bare.err === NOTE(k), bare.err);
      ok(`bare ${k}: stdout and exit code equal the wfp spelling`, bare.out === nested.out && bare.out === 'ran list' && bare.code === nested.code && bare.code === 0, `${bare.out} | ${nested.out}`);
      ok(`wfp ${k} prints no notice`, nested.err === '', nested.err);
    }
    const bareHelp = await go(['site', '--help']);
    ok('bare site --help prints the usage with no notice', bareHelp.code === 0 && bareHelp.err === '' && /site add/.test(bareHelp.out), bareHelp.err);
    const nestedHelp = await go(['wfp', 'site', '--help']);
    ok('wfp site --help prints the same usage as site --help', nestedHelp.code === 0 && nestedHelp.out === bareHelp.out && nestedHelp.err === '');
    // The notice goes through the scrub: a secret in the environment that equals a piece of the note is hidden there too.
    const sc = await go(['site', 'list'], { CLOUDFLARE_API_TOKEN: 'is now "pagefeather wfp site"' });
    ok('the alias notice goes through the scrub (the same io.err as every line)', /\[hidden\]/.test(sc.err) && !sc.err.includes('is now "pagefeather wfp site"'), sc.err);
    // The argv guard is first, before the group is looked at, so a key never reaches the unknown-command echo or the spy.
    calls.length = 0;
    const KEY = 'cfut_' + 'A1b2C3d4E5'.repeat(3);
    for (const argv of [['wfp', 'site', 'add', '--token', KEY], ['wfp', KEY], ['site', 'add', '--token', KEY], ['wfp', '--help', KEY]]) {
      const r = await go(argv, {});
      ok(`the argv guard fires first for: ${argv[0]} ${argv[1] === KEY ? '<key>' : argv[1]}`, r.code === 2 && /a secret value is on the command line/.test(r.err) && !r.err.includes(KEY) && r.out === '' && calls.length === 0, `${r.code} ${r.err}`);
    }
  } finally { for (const [k, v] of Object.entries(saved)) shell.WFP_SUBCOMMANDS[k].run = v; }
  const top = await go(['--help']);
  ok('--help lists the wfp group first and marks the bare commands as aliases removed in 0.6.0', top.code === 0 && /^\s+wfp\s/m.test(top.out) && (top.out.match(/alias of "wfp (site|setup|teardown)", removed in 0\.6\.0/g) || []).length === 3, top.out);
  const gh = await go(['wfp', '--help']);
  ok('wfp --help lists site, setup and teardown and exits 0', gh.code === 0 && /^\s+site\s/m.test(gh.out) && /^\s+setup\s/m.test(gh.out) && /^\s+teardown\s/m.test(gh.out) && /usage: pagefeather wfp/.test(gh.out), gh.out);
  const g0 = await go(['wfp']);
  ok('wfp with no command puts the group help on stderr and exits 2 (pagefeather#3307)', g0.code === 2 && /usage: pagefeather wfp/.test(g0.err) && g0.out === '');
  const gb = await go(['wfp', 'frobnicate']);
  ok('wfp with an unknown command exits 2 and points at wfp --help in at most 3 lines (pagefeather#3305, #3307)', gb.code === 2 && /unknown wfp command/.test(gb.err) && /pagefeather wfp --help/.test(gb.err) && gb.err.split('\n').length <= 3, gb.err);
}

// ernst #2020: the sinks the bin hands a subcommand scrub every line themselves (the edge commands scrub a second time, so only a
// subcommand that prints raw shows it): a stand-in that writes the token and a secret-shaped value to both sinks.
{
  const leaky = { about: 'fixture', usage: async () => 'usage: leaky', run: async (_argv, _env, io) => { io.out(`out says ${TOKEN}`); io.err(`err says ${TOKEN}`); return 0; } };
  const g = await go(['leaky'], { CLOUDFLARE_API_TOKEN: TOKEN }, { leaky });
  ok('a subcommand that prints the token to either sink is scrubbed by the bin', g.code === 0 && !(g.out + g.err).includes(TOKEN) && /out says \[hidden\]/.test(g.out) && /err says \[hidden\]/.test(g.err), `${g.code} ${g.out} ${g.err}`);
}

done();
