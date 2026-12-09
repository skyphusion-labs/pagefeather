// The bin dispatcher (bin/shell.mjs), in process (pagefeather#2003; ernst TM-NP1209-17, -23, -24).
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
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
  ok('a main that returns 0, nothing or a non-number gives exit code 0', (await go(['zero'], {}, rc)).code === 0 && (await go(['none'], {}, rc)).code === 0 && (await go(['junk'], {}, rc)).code === 0);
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
      ok(`${label}: the block has account, zone, hostname, namespace and the site map id`, text.includes(`${ACCT} (Acme Account)`) && text.includes(`${ZONE} (acme-saas.example)`) && text.includes('wp-blog.acme.workers.dev') && text.includes('ns-prod') && text.includes(hex('c')), text);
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

done();
