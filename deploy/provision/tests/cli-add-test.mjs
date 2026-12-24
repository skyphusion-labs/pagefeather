// Offline test of `site add` output and the site token file (pagefeather#1779). The REAL provisionSite and installWordPress
// run against a fake Cloudflare API (fetchImpl); only the network is faked. No live call.
process.env.CF_RETRY_BASE_S = '0'; // #2078: a stand-in that answers 5xx, 429 or 10002 is retried by cfFetch; no real pause between the tries
import { mkdtempSync, writeFileSync, readFileSync, statSync, existsSync, rmSync, chmodSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { writeStatic, staticResponse } from './static-fixture.mjs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
// PF_SRC=<dir holding provision/ and onboard/> runs this suite against a copy (token-file-mutations.sh breaks one check in it).
const SRC = process.env.PF_SRC || join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const { addCommand, main, parseArgs, installFinishHint, installFinishCommand } = await import(pathToFileURL(join(SRC, 'provision', 'cli.mjs')).href);

let pass = 0, fail = 0;
const ok = (n, c) => { if (c) { pass++; console.log('PASS', n); } else { fail++; console.log('FAIL', n); } };
const rej = async (f) => { try { await f(); return null; } catch (e) { return e.message; } };

const dir = mkdtempSync(join(tmpdir(), 'cli-add-test-'));
const bundle = join(dir, 'bundle');
const { mkdirSync } = await import('node:fs');
mkdirSync(bundle);
writeFileSync(join(bundle, 'index-a-lean.js'), 'export default {}')
writeStatic(join(bundle, '..', 'release'));

function fakeApi({ installFails = false, existing = null } = {}) {
  const calls = [];
  const res = (body, status = 200) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || 'GET';
    calls.push({ url, method, body: init.body, headers: init.headers });
    if (method === 'POST' && /assets-upload-session$/.test(url)) return res({ success: true, result: { jwt: 'SESSIONJWT', buckets: [] } });
    if (method === 'GET' && /\/zones\/[^/?]+$/.test(url)) return res({ success: true, result: { name: 'skyphusionwp.dev' } });
    if (method === 'POST' && url.endsWith('/_install')) {
      return installFails ? res({}, 503) : res({ out: '{"installed":true,"user_id":1}' });
    }
    if (method === 'POST' && /\/storage\/kv\/namespaces$/.test(url)) return res({ success: true, result: { id: 'OCKVID', title: 'oc' } });
    if (method === 'GET' && /\/storage\/kv\/namespaces\/[^/]+\/values\//.test(url)) return existing ? res(existing) : res({ success: false, errors: [{ code: 10009 }] }, 404);
    if (method === 'GET' && /\/scripts\/[^/]+$/.test(url)) return res({ success: false, errors: [{ code: 10090 }] }, 404);
    if (method === 'GET' && /\/hyperdrive\/configs\/[^/]+$/.test(url)) return res({ success: true, result: { id: 'HD', origin: { scheme: 'mysql', host: 'sql.example.dev' }, caching: { disabled: true } } });
    return res({ success: true, result: {} });
  };
  return { fetchImpl, calls, mutating: () => calls.filter((c) => c.method !== 'GET') };
}
const env = (extra = {}) => ({ WFP_KV_ID: 'KV', WFP_NAMESPACE: 'wp-wfp', WFP_SAAS_ZONE_ID: 'ZONE', WP_HOSTNAME: 'atest.skyphusionwp.dev', A_BUNDLE_DIR: bundle, POST_CHECK: '0', ...extra });
const parsedFor = (tokenFile) => ({ cmd: 'add', kind: 'a', name: 'atest', hyperdrive: 'HD', placement: 'none', tokenFile });
async function run(api, tokenFile, extraEnv, overrides = {}) {
  const outs = [], errs = [];
  const r = await addCommand({ acct: 'ACCT', token: 'CFTOK', fetchImpl: api.fetchImpl }, parsedFor(tokenFile), env(extraEnv),
    { out: (s) => outs.push(s), err: (s) => errs.push(s), provisionOverrides: { installRetries: 1, installIntervalMs: 0, installBudgetMs: 0, ...overrides } });
  return { r, outText: outs.join('\n'), errText: errs.join('\n') };
}
const count = (hay, needle) => hay.split(needle).length - 1;

// parse
ok('--token-file parses on add', parseArgs(['add', '--kind', 'a', 'x', '--hyperdrive', 'h', '--placement', 'none', '--token-file', '/tmp/t']).tokenFile === '/tmp/t');
ok('--token-file with no path is refused', await rej(() => parseArgs(['add', '--kind', 'a', 'x', '--hyperdrive', 'h', '--token-file'])) !== null);
ok('--token-file is refused on remove (an unknown flag)', await rej(() => parseArgs(['remove', 'x', '--token-file', '/tmp/t'])) !== null);

// A failed upload and denied cleanup must name the index on stderr.
{
  const api = fakeApi();
  const index = 'wp-wfp-atest-search';
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || 'GET';
    if ((method === 'DELETE' && url.endsWith('/vectorize/v2/indexes/' + index))
        || (method === 'PUT' && url.endsWith('/scripts/site-atest'))) {
      return { ok: false, status: 403, text: async () => '{"success":false}' };
    }
    return api.fetchImpl(url, init);
  };
  const errors = [];
  const failure = await rej(() => addCommand({ acct: 'ACCT', token: 'CFTOK', fetchImpl }, parsedFor(), env(), {
    out: () => {}, err: (line) => errors.push(line),
    provisionOverrides: { resourceCreateOps: [{ name: 'vectorize-search', op: async () => ({ index, created: true }) }] },
  }));
  ok('failed site add names the index that cleanup left behind', failure && errors.some((line) => line.includes(index)));
}

// good install
{
  const api = fakeApi();
  const tf = join(dir, 'good.token');
  const { r, outText, errText } = await run(api, tf);
  const s = JSON.parse(outText);
  const pw = s.admin && s.admin.password;
  const tokenInFile = readFileSync(tf, 'utf8').trim();
  const deploy = api.calls.find((c) => c.method === 'PUT' && /\/scripts\/site-atest$/.test(c.url));
  const meta = JSON.parse(await deploy.body.get('metadata').text());
  const deployedToken = meta.bindings.find((b) => b.type === 'secret_text' && b.name === 'SPIKE_TOKEN').text;
  ok('good: exit code 0 and installed true', r.exitCode === 0 && s.installed === true);
  ok('good: stdout carries the admin URL, user and a password of 12 or more characters', s.admin.url === 'https://atest.skyphusionwp.dev/wp-admin/' && s.admin.user === 'admin' && typeof pw === 'string' && pw.length >= 12);
  ok('good: the password appears exactly once in all output, with the shown-once note', count(outText + '\n' + errText, pw) === 1 && /shown only once/.test(s.adminPasswordNote));
  ok('good: the token file is mode 0600', (statSync(tf).mode & 0o777) === 0o600);
  ok('good: the token file holds the token that was deployed as SPIKE_TOKEN', /^[0-9a-f]{48}$/.test(tokenInFile) && tokenInFile === deployedToken);
  ok('good: the token is in neither stdout nor stderr nor any request URL', !(outText + errText).includes(tokenInFile) && !api.calls.some((c) => c.url.includes(tokenInFile)));
  ok('good: stdout names the token file (path only)', s.siteTokenFile === tf);
}

// The package writes the initial login to a private file even in CI.
{
  const api = fakeApi();
  const af = join(dir, 'wfp.admin.json');
  const outs = [], errs = [];
  const parsed = { ...parsedFor(undefined), adminFile: af };
  const ctx = { acct: 'ACCT', token: 'CFTOK', fetchImpl: api.fetchImpl };
  const result = await addCommand(ctx, parsed, env({ GITHUB_ACTIONS: 'true' }), {
    out: (line) => outs.push(line), err: (line) => errs.push(line),
  });
  const saved = existsSync(af) ? JSON.parse(readFileSync(af, 'utf8')) : {};
  const sent = api.calls.find((call) => call.url.endsWith('/_install'))?.headers?.['x-admin-password'];
  ok('private admin file has the password used to install and mode 0600',
    typeof sent === 'string' && saved.password === sent && (statSync(af).mode & 0o777) === 0o600);
  ok('private admin file: stdout is JSON only and both streams omit the password',
    result.summary.admin.passwordFile === af && !('password' in result.summary.admin)
    && outs.length === 1 && typeof sent === 'string' && ![...outs, ...errs].join('\n').includes(sent));
  const occupied = fakeApi();
  const msg = await rej(() => addCommand({ ...ctx, fetchImpl: occupied.fetchImpl }, parsed, env(), { err: () => {} }));
  ok('private admin file: an occupied path is refused before any write', /already exists/.test(msg || '') && occupied.mutating().length === 0);
}

// Run the same main entry point the npm bin uses, with no credential-file flag.
{
  const api = fakeApi();
  const savedFetch = globalThis.fetch, savedOut = console.log, savedErr = console.error;
  const pwd = process.cwd();
  const outs = [], errs = [];
  let error;
  try {
    process.chdir(dir);
    globalThis.fetch = api.fetchImpl;
    console.log = (line) => outs.push(line);
    console.error = (line) => errs.push(line);
    await main(['add', '--kind', 'a', 'atest', '--hyperdrive', 'd'.repeat(32), '--placement', 'none'], env({
      CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32), CLOUDFLARE_API_TOKEN: 'localfixture',
      WFP_KV_ID: 'b'.repeat(32), WFP_SAAS_ZONE_ID: 'c'.repeat(32), DNS_WAIT_S: '0',
      WFP_SAAS_FALLBACK: 'fallback.skyphusionwp.dev',
    }));
  } catch (e) { error = e; }
  finally {
    process.chdir(pwd);
    globalThis.fetch = savedFetch; console.log = savedOut; console.error = savedErr;
  }
  const af = join(dir, 'atest.admin.json');
  const saved = existsSync(af) ? JSON.parse(readFileSync(af, 'utf8')) : {};
  const output = outs.length === 1 ? JSON.parse(outs[0]) : {};
  ok('WfP CLI main defaults to a private admin file and sends only its path to stdout',
    !error && existsSync(af) && output.admin?.passwordFile === realpathSync(af) && typeof saved.password === 'string'
    && ![...outs, ...errs].join('\n').includes(saved.password));
  if (error) console.error(error.message);
}

// failed install
{
  const api = fakeApi({ installFails: true });
  const tf = join(dir, 'bad.token');
  const { r, outText, errText } = await run(api, tf);
  const s = JSON.parse(outText);
  const tokenInFile = readFileSync(tf, 'utf8').trim();
  ok('failed install: exit code is non-zero', r.exitCode !== 0);
  ok('failed install: stdout says installed false and prints NO password', s.installed === false && s.admin.password === undefined && !outText.includes('"password"'));
  ok('failed install: stderr says the install FAILED', /install FAILED/.test(errText));
  ok('failed install: stderr names the HTTP step, the host and the token file', /POST https:\/\/atest\.skyphusionwp\.dev\/_install/.test(errText) && errText.includes(tf));
  ok('failed install: the token is not in any output, and the hint reads it from its file', !(outText + errText).includes(tokenInFile) && /\$\(cat '/.test(errText));
  ok('failed install: the token file is still 0600 (the way to finish needs it)', (statSync(tf).mode & 0o777) === 0o600);
}
// failed install with no token file: the hint says the token is gone and how to get one
{
  const api = fakeApi({ installFails: true });
  const { r, errText } = await run(api, undefined);
  ok('no token file + failed install: non-zero and names site remove and --token-file', r.exitCode !== 0 && /site remove atest --delete-data/.test(errText) && /--token-file/.test(errText));
}
// an existing token file is refused before anything is made
{
  const api = fakeApi();
  const tf = join(dir, 'exists.token');
  writeFileSync(tf, 'keep me');
  const msg = await rej(() => run(api, tf));
  ok('existing token file: refused, nothing mutated, file untouched', /already exists/.test(msg || '') && api.mutating().length === 0 && readFileSync(tf, 'utf8') === 'keep me');
}
ok('installFinishHint quotes a path with a space', installFinishHint('x', 'h.example', "/a b/t").includes("'/a b/t'"));

// B1: the hint's command sends the password byte for byte. Run its real text under bash with a stub curl that dumps stdin and args.
{
  const bin = join(dir, 'bin'); mkdirSync(bin);
  writeFileSync(join(bin, 'curl'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$DUMP_ARGS"\ncat > "$DUMP_STDIN"\n');
  chmodSync(join(bin, 'curl'), 0o755);
  const tf = join(dir, "tok en's.file"); writeFileSync(tf, 'TOKEN123abc\n');
  for (const pw of ['plainpassword1234', 'quote"inside12345', 'back\\slash1234567', 'tab\there12345678', "sq'uote$(x)`y`12"]) {
    const dumpIn = join(dir, 'in.txt'), dumpArgs = join(dir, 'args.txt');
    const r = spawnSync('bash', ['-c', installFinishCommand('atest.skyphusionwp.dev', tf)], { input: pw + '\n', encoding: 'utf8', env: { PATH: `${bin}:${process.env.PATH}`, DUMP_STDIN: dumpIn, DUMP_ARGS: dumpArgs } });
    const got = readFileSync(dumpIn, 'utf8');
    const args = readFileSync(dumpArgs, 'utf8');
    ok(`B1: password ${JSON.stringify(pw)} arrives byte-identical as a raw header line`, r.status === 0 && got === `x-spike-token: TOKEN123abc\nx-admin-password: ${pw}\n`);
    ok(`B1: neither secret is on curl's argv (${JSON.stringify(pw).slice(0, 12)})`, !args.includes(pw) && !args.includes('TOKEN123abc') && /-H\n@-\n/.test(args) && args.includes('https://atest.skyphusionwp.dev/_install'));
  }
}
// N1: a hostile WP_HOSTNAME is refused before anything is made; the URL is single-quoted in the hint
{
  const api = fakeApi();
  const tf = join(dir, 'host.token');
  const msg = await rej(() => run(api, tf, { WP_HOSTNAME: 'a.dev/$(touch INJECTED)' }));
  ok('N1: a WP_HOSTNAME that is not an FQDN is refused, nothing made, no token file', /not a valid FQDN/.test(msg || '') && api.mutating().length === 0 && !existsSync(tf));
  ok('N1: the hint quotes the URL', installFinishCommand('h.example.dev', '/t').includes("'https://h.example.dev/_install'"));
}
// N6: a token file value starting with - is refused
ok('N6: --token-file -x is refused', await rej(() => parseArgs(['add', '--kind', 'a', 'x', '--hyperdrive', 'h', '--token-file', '-x'])) !== null);
ok('N6: --token-file - is refused', await rej(() => parseArgs(['add', '--kind', 'a', 'x', '--hyperdrive', 'h', '--token-file', '-'])) !== null);
// N7: in GitHub Actions the password is masked before the JSON that holds it
{
  const outs = [];
  const api = fakeApi();
  const r = await addCommand({ acct: 'ACCT', token: 'CFTOK', fetchImpl: api.fetchImpl }, parsedFor(undefined), env({ GITHUB_ACTIONS: 'true', CI: 'true' }),
    { out: (x) => outs.push(x), err: () => {}, provisionOverrides: { installRetries: 1, installIntervalMs: 0, installBudgetMs: 0 } });
  ok('N7: ::add-mask:: of the password is the first stdout line, before the JSON', outs.length === 2 && outs[0] === `::add-mask::${r.summary.admin.password}` && outs[1].startsWith('{'));
  for (const actions of [undefined, 'false', '1']) {
    const quiet = [];
    await addCommand({ acct: 'ACCT', token: 'CFTOK', fetchImpl: fakeApi().fetchImpl }, parsedFor(undefined), env({ GITHUB_ACTIONS: actions }),
      { out: (x) => quiet.push(x), err: () => {}, provisionOverrides: { installRetries: 1, installIntervalMs: 0, installBudgetMs: 0 } });
    ok(`N7: GITHUB_ACTIONS=${actions} emits JSON without a mask line`, quiet.length === 1 && quiet[0].startsWith('{'));
  }
}
// N3, N4: an existing site that is not installed
{
  const entry = { script: 'site-atest', kind: 'a', installed: false, adminUrl: 'https://atest.skyphusionwp.dev/wp-admin/', adminUser: 'admin' };
  const api = fakeApi({ existing: entry });
  const tf = join(dir, 'existing.token');
  const { r, outText, errText } = await run(api, tf);
  const s = JSON.parse(outText);
  ok('N4: existing site: the token file made for this run is removed', !existsSync(tf) && s.siteTokenFile === undefined);
  ok('N3: existing site, not installed: exit 1, says it already exists and nothing was made', r.exitCode === 1 && /ALREADY EXISTS/.test(errText) && /nothing was made/.test(errText));
  ok('N3: it does not say ADDED, does not steer to --delete-data, names the earlier token file', !/ADDED/.test(errText) && !/--delete-data/.test(errText) && /earlier token file/.test(errText));
  ok('N3: existing site: no write was made and no password printed', api.mutating().length === 0 && s.admin.password === undefined);
  const api2 = fakeApi({ existing: { ...entry, installed: true } });
  const tf2 = join(dir, 'existing2.token');
  const x = await run(api2, tf2);
  ok('N4: existing installed site: exit 0, file removed', x.r.exitCode === 0 && !existsSync(tf2));
}
// CodeQL 44/45: a malformed WP_BINDINGS (it can hold a secret_text value) is refused with a fixed message, not JSON.parse's
// own text, which quotes the start of the input.
{
  const api = fakeApi();
  const msg = await rej(() => run(api, undefined, { WP_BINDINGS: '[{"type":"secret_text","name":"X","text":SECRETTEXT123}]' }));
  ok('WP_BINDINGS that is not JSON: refused, the value is not in the message, nothing made', /WP_BINDINGS is not valid JSON/.test(msg || '') && !/SECRETTEXT123|secret_text/.test(msg || '') && api.mutating().length === 0);
}
// pagefeather#1784: the post-install check waits on a 404 no-site; past the bound the exit status is 3 (not 0, not 1).
{
  const realNow = Date.now; let clock = realNow(); const slept = []; const logged = [];
  const sleep = async (ms) => { slept.push(ms); clock += ms; };
  const siteFetch = (ms) => {
    const t0 = clock;
    return async (url, init = {}) => {
      if (clock - t0 < ms) return new Response('No site at this address.', { status: 404, headers: { 'x-wfp-error': 'no-site' } });
      const u = new URL(url); const op = (init.headers || {})['x-spike-token'] !== undefined;
      const file = staticResponse(url); if (file) return file;
      if (u.pathname === '/wp-json/wc/store/v1/products') return new Response('{}', { status: 404 });
      if (u.pathname === '/_ocversions') return Response.json({ ok: true, table: true, complete: true });
      if (op) return new Response('<html>', { status: 200, headers: { 'x-d1-failures': '0' } });
      return new Response('<html>', { status: 200, headers: { 'cf-cache-status': 'HIT' } });
    };
  };
  Date.now = () => clock;
  const runCheck = async (checkFetch, tag) => {
    const outs = [], errs = [];
    const r = await addCommand({ acct: 'ACCT', token: 'CFTOK', fetchImpl: fakeApi().fetchImpl }, parsedFor(join(dir, `${tag}.token`)), env({ POST_CHECK: '1', WOO_ACTIVE: '0' }),
      { out: (x) => outs.push(x), err: (x) => errs.push(x), provisionOverrides: { installRetries: 1, installIntervalMs: 0, installBudgetMs: 0 }, checkFetch, checkClock: { sleep, retryMs: 3000 } });
    return { r, errText: errs.join('\n') };
  };
  try {
    const a = await runCheck(siteFetch(45000), 'ns45');
    ok('1784 CLI: no-site for 45 s then 200: exit 0, the check passed, each retry logged to stderr', a.r.exitCode === 0 && a.r.check.ok === true && /site check: GET \/ after \d+s: HTTP 404, x-wfp-error no-site/.test(a.errText) && slept.length >= 15);
    slept.length = 0;
    const b = await runCheck(siteFetch(10 ** 9), 'nsforever');
    ok('1784 CLI: no-site past the bound: exit 3, NOT REACHABLE YET, never FAILED, the site stays', b.r.exitCode === 3 && b.r.check.pending === true && /site check: NOT REACHABLE YET/.test(b.errText) && !/FAILED/.test(b.errText) && /Exit status 3/.test(b.errText));
    const d = await runCheck(async () => new Response('error code: 1042\n', { status: 404 }), 'ns1042');
    ok('1784 CLI: the 1042 body from the CLI (outside) is an ordinary 404: FAILED, exit 1, never notChecked', d.r.exitCode === 1 && !d.r.check.notChecked && /post-install check FAILED/.test(d.errText) && !/NOT CHECKED/.test(d.errText));
    const c = await runCheck(async () => new Response('x', { status: 500 }), 'ns500');
    ok('1784 CLI: a 500 is FAILED, exit 1, not pending', c.r.exitCode === 1 && !c.r.check.pending && /post-install check FAILED/.test(c.errText));
  } finally { Date.now = realNow; }
}

// pagefeather#1784: POST_CHECK_WAIT_S is whole seconds; anything else is refused before anything is made.
for (const bad of ['90s', '-1', '1.5', 'abc', '1e3', ' 90']) {
  const api = fakeApi();
  const m = await rej(() => run(api, join(dir, 'w.token'), { POST_CHECK: '1', POST_CHECK_WAIT_S: bad }));
  ok(`POST_CHECK_WAIT_S [${bad}] is refused with a plain message before anything is made`, m !== null && /POST_CHECK_WAIT_S must be a whole number of seconds/.test(m) && api.mutating().length === 0 && !existsSync(join(dir, 'w.token')));
}
{
  const api = fakeApi();
  const m = await rej(() => run(api, join(dir, 'w2.token'), { POST_CHECK: '1', POST_CHECK_WAIT_S: '0', WOO_ACTIVE: '0' }));
  ok('POST_CHECK_WAIT_S 0 is accepted (no wait)', m === null || !/POST_CHECK_WAIT_S/.test(m));
}
// pagefeather#1815: through the CLI, the first run waits out the dispatcher no-site 404 (fake clock) and installs.
{
  const clock = { t: 5_000_000, now: () => clock.t, sleep: async (ms) => { clock.t += ms; } };
  const t0 = clock.t; let n = 0;
  const api = fakeApi();
  const inner = api.fetchImpl;
  api.fetchImpl = async (url, init = {}) => {
    if ((init.method || 'GET') === 'POST' && url.endsWith('/_install') && clock.t - t0 < 70_000) { n++; return new Response('No site at this address.\n', { status: 404, headers: { 'x-wfp-error': 'no-site' } }); }
    return inner(url, init);
  };
  const { r, errText } = await run(api, undefined, undefined, { installIntervalMs: 2000, installClock: clock, installRetries: 6 });
  ok('1815 CLI: no-site for 70 s then 200: the first add installs, exit 0', r.exitCode === 0 && r.summary.installed === true && n > 6);
  ok('1815 CLI: each try is one stderr line with the status and a fixed reason', (errText.match(/install: try \d+: HTTP 404, the site map entry has not reached this edge yet/g) || []).length === n);
}
// pagefeather#1776: a stateful fake (the KV map, the namespace scripts, the DNS record), so a retry reads what the first run wrote.
function statefulApi({ dnsFailsOnce = true, seed = {}, seedScripts = [], kvStale = false, kvPutFailsFrom = 0, onDnsFail = null } = {}) {
  let kvPuts = 0;
  const calls = [];
  const kv = new Map(Object.entries(seed));
  const scripts = new Set(seedScripts);
  let dnsFails = dnsFailsOnce ? 1 : 0, dnsPlaced = 0;
  const res = (body, status = 200) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || 'GET';
    calls.push({ url, method, body: init.body });
    if (method === 'POST' && /assets-upload-session$/.test(url)) return res({ success: true, result: { jwt: 'SESSIONJWT', buckets: [] } });
    if (method === 'GET' && /\/zones\/[^/?]+$/.test(url)) return res({ success: true, result: { name: 'skyphusionwp.dev' } });
    let m;
    if (method === 'POST' && url.endsWith('/_install')) return res({ out: '{"installed":true,"user_id":1}' });
    if (method === 'POST' && /\/dns_records$/.test(url)) {
      if (dnsFails > 0) { dnsFails--; if (onDnsFail) onDnsFail(kv); return res({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }, 403); }
      dnsPlaced++; return res({ success: true, result: {} });
    }
    if (method === 'POST' && /\/storage\/kv\/namespaces$/.test(url)) return res({ success: true, result: { id: 'OCKVID', title: 'oc' } });
    if ((m = url.match(/\/storage\/kv\/namespaces\/[^/]+\/values\/([^/?]+)$/))) {
      const key = decodeURIComponent(m[1]);
      if (method === 'PUT') { kvPuts++; if (kvPutFailsFrom && kvPuts >= kvPutFailsFrom) return res({ success: false, errors: [{ code: 10000, message: 'stand-in' }] }, 500); kv.set(key, init.body); return res({ success: true, result: {} }); }
      if (method === 'DELETE') { kv.delete(key); return res({ success: true, result: {} }); }
      if (method === 'GET') return kv.has(key) && !kvStale ? { ok: true, status: 200, json: async () => JSON.parse(kv.get(key)), text: async () => kv.get(key) } : res({ success: false, errors: [{ code: 10009 }] }, 404);
    }
    if ((m = url.match(/\/scripts\/([^/]+)$/))) {
      if (method === 'PUT') { scripts.add(m[1]); return res({ success: true, result: {} }); }
      if (method === 'GET') return scripts.has(m[1]) ? res({ success: true, result: { script: { id: m[1] } } }) : res({ success: false, errors: [{ code: 10090 }] }, 404);
    }
    if (method === 'GET' && /\/hyperdrive\/configs\/[^/]+$/.test(url)) return res({ success: true, result: { id: 'HD', caching: { disabled: true } } });
    return res({ success: true, result: {} });
  };
  return { fetchImpl, calls, kv, scripts, dnsPlaced: () => dnsPlaced, mutating: () => calls.filter((c) => c.method !== 'GET'),
    puts: (re) => calls.filter((c) => c.method === 'PUT' && re.test(c.url)) };
}
const HOSTKEY = 'atest.skyphusionwp.dev';
const markedEntry = (extra = {}, startedAt = new Date(Date.now() - 3600e3).toISOString()) => JSON.stringify({ script: 'site-atest', kind: 'a', outbound: true, provisioning: { runId: 'oldrun', startedAt }, ...extra });
async function runWith(api, tf, over = {}) {
  const outs = [], errs = [];
  const r = await addCommand({ acct: 'ACCT', token: 'CFTOK', fetchImpl: api.fetchImpl }, parsedFor(tf), env(),
    { out: (s) => outs.push(s), err: (s) => errs.push(s), provisionOverrides: { installRetries: 1, installIntervalMs: 0, installBudgetMs: 0, ...over } });
  return { r, outText: outs.join('\n'), errText: errs.join('\n') };
}
{
  // Run 1: the hostname step fails once, after the script upload and the site map write.
  const api = statefulApi();
  const tf1 = join(dir, 'hm1.token');
  const e1 = await rej(() => runWith(api, tf1));
  const entry1 = JSON.parse(api.kv.get(HOSTKEY) || 'null');
  ok('1776 run 1: the hostname step fails, the add throws', /ensureProxiedHostname/.test(e1 || ''));
  ok('1776 run 1: the script was uploaded and the entry is KEPT with the mark (run id and start time)', api.scripts.has('site-atest') && entry1 && entry1.script === "site-atest" && entry1.provisioning && typeof entry1.provisioning.runId === 'string' && entry1.provisioning.runId.length >= 8 && Number.isFinite(Date.parse(entry1.provisioning.startedAt)));
  ok('1776 run 1: the entry is never deleted on failure', !api.calls.some((c) => c.method === 'DELETE' && /\/values\//.test(c.url)));
  ok('1776 run 1: the failed run rewrote its OWN mark with failedAt (same run id)', entry1.provisioning.failedAt && Number.isFinite(Date.parse(entry1.provisioning.failedAt)));
  // Run 2, AT ONCE, no clock advance: the mark says run 1 ended, so the retry finishes the site.
  // The retry uploads, places the record and installs.
  const tf3 = join(dir, 'hm3.token');
  const { r, outText, errText } = await runWith(api, tf3);
  const s = JSON.parse(outText);
  const up = api.puts(/\/scripts\/site-atest$/);
  const meta = JSON.parse(await up[up.length - 1].body.get('metadata').text());
  const deployed = meta.bindings.find((b) => b.type === 'secret_text' && b.name === 'SPIKE_TOKEN').text;
  const entry3 = JSON.parse(api.kv.get(HOSTKEY));
  ok('1776 retry: uploads again, places the DNS record, installs, exit 0', r.exitCode === 0 && up.length === 2 && api.dnsPlaced() === 1 && s.installed === true);
  ok('1776 retry: the final entry has NO mark and is installed', entry3.provisioning === undefined && entry3.installed === true && entry3.script === 'site-atest');
  ok('1776 retry: the token file holds the token that is deployed, and was not removed', existsSync(tf3) && readFileSync(tf3, 'utf8').trim() === deployed && s.siteTokenFile === tf3);
  ok('1776 retry: the password is printed once (this run set it)', typeof s.admin.password === 'string' && count(outText + errText, s.admin.password) === 1);
  ok('1776 retry: not reported as an existing site', !/already exists/i.test(errText));
  // Run 4: now the site is complete: an existing site is returned, said plainly, nothing written.
  const tf4 = join(dir, 'hm4.token');
  const n = api.mutating().length;
  const four = await runWith(api, tf4);
  ok('1776 complete site: returned as existing, said plainly, nothing written, token file removed, no password', four.r.exitCode === 0 && api.mutating().length === n && /returned the EXISTING, complete site/.test(four.errText) && !existsSync(tf4) && JSON.parse(four.outText).admin.password === undefined);
}
{
  // A mark WITHOUT failedAt (a run still going, or killed hard) keeps the age: refused when young, names the wait and the command.
  const api = statefulApi({ dnsFailsOnce: false, seed: { [HOSTKEY]: markedEntry({}, new Date().toISOString()) }, seedScripts: ['site-atest'] });
  const m = await rej(() => runWith(api, undefined));
  ok('1776 young mark with no failedAt: refused, names the minutes to wait and the command to run again, nothing written', /minute/.test(m || '') && /run the same add command again/.test(m || '') && api.mutating().length === 0);
  // The failed-run rewrite is best effort: when it fails the plain mark stays and an immediate retry is refused.
  const api2 = statefulApi({ kvPutFailsFrom: 2 });
  const e = await rej(() => runWith(api2, undefined));
  const kept = JSON.parse(api2.kv.get(HOSTKEY));
  ok('1776 the failedAt rewrite fails: the add still throws the hostname error, the plain mark stays', /ensureProxiedHostname/.test(e || '') && kept.provisioning && kept.provisioning.failedAt === undefined);
  const n = api2.mutating().length;
  const again = await rej(() => runWith(api2, undefined));
  ok('1776 ... and an immediate retry is refused (the 10 min age applies)', /minute/.test(again || '') && api2.mutating().length === n);
  // ernst: markFailed writes only when the entry it re-reads still carries THIS run's runId. Another run took over in between: no write.
  const api4 = statefulApi({ onDnsFail: (kv) => { const e = JSON.parse(kv.get(HOSTKEY)); e.provisioning = { runId: 'takeover-run', startedAt: new Date().toISOString() }; kv.set(HOSTKEY, JSON.stringify(e)); } });
  const e4 = await rej(() => runWith(api4, undefined));
  const after4 = JSON.parse(api4.kv.get(HOSTKEY));
  ok('1776 another run took the mark over before the rewrite: this run leaves it alone (no failedAt, no write)', /ensureProxiedHostname/.test(e4 || '') && after4.provisioning.runId === 'takeover-run' && after4.provisioning.failedAt === undefined && api4.puts(/\/values\/atest/).length === 1);
  // failedAt still needs the proof: another script is refused at once.
  const api3 = statefulApi({ dnsFailsOnce: false, seed: { [HOSTKEY]: markedEntry({ script: 'site-other', provisioning: { runId: 'x', startedAt: new Date().toISOString(), failedAt: new Date().toISOString() } }) }, seedScripts: ['site-atest'] });
  const m3 = await rej(() => runWith(api3, undefined));
  ok('1776 failedAt on another script: refused, nothing written', m3 !== null && api3.mutating().length === 0);
}
{
  // An old mark (an hour) takes over with no override.
  const api = statefulApi({ dnsFailsOnce: false, seed: { [HOSTKEY]: markedEntry() }, seedScripts: ['site-atest'] });
  const { r } = await runWith(api, undefined);
  ok('1776 old mark (1 h) with a script present: takes over by default, no refusal to clobber', r.exitCode === 0 && api.puts(/\/scripts\/site-atest$/).length === 1);
}
{
  // The proof is strict: script and kind must match, else a refusal and nothing is written.
  for (const [label, extra] of [['another script', { script: 'site-other' }], ['another kind', { kind: 'wp' }]]) {
    const api = statefulApi({ dnsFailsOnce: false, seed: { [HOSTKEY]: markedEntry(extra) }, seedScripts: ['site-atest'] });
    const msg = await rej(() => runWith(api, undefined, { halfMadeTakeoverMs: 0 }));
    ok(`1776 mark with ${label}: refused, nothing written`, msg !== null && api.mutating().length === 0);
  }
  // Stale-absent read of a live site: the entry reads absent while the script exists: stays a refusal.
  const api2 = statefulApi({ dnsFailsOnce: false, seed: { [HOSTKEY]: markedEntry() }, seedScripts: ['site-atest'], kvStale: true });
  const m2 = await rej(() => runWith(api2, undefined, { halfMadeTakeoverMs: 0 }));
  ok('1776 entry reads absent while the script exists: refusal to clobber, nothing written', /refusing to clobber/.test(m2 || '') && api2.mutating().length === 0);
  // An entry with no mark is complete, installed false or not.
  const api3 = statefulApi({ dnsFailsOnce: false, seed: { [HOSTKEY]: JSON.stringify({ script: 'site-atest', kind: 'a', installed: false }) }, seedScripts: ['site-atest'] });
  const x = await runWith(api3, undefined);
  ok('1776 an entry with no mark is complete: returned as existing, nothing written', api3.mutating().length === 0 && /EXISTING|ALREADY EXISTS/.test(x.errText));
}
// pagefeather#1802 item 1: the token file is removed only when the script upload was never STARTED (TM-NP1209-19).
{
  const failing = (api, pred, how) => { const inner = api.fetchImpl; api.fetchImpl = async (url, init = {}) => (pred(url, init.method || 'GET') ? how() : inner(url, init)); return api; };
  const runCap = async (api, tf) => {
    const outs = [], errs = [];
    let msg = null; let code;
    try { await addCommand({ acct: 'ACCT', token: 'CFTOK', fetchImpl: api.fetchImpl }, parsedFor(tf), env(), { out: (x) => outs.push(x), err: (x) => errs.push(x), provisionOverrides: { installRetries: 1, installIntervalMs: 0, installBudgetMs: 0 } }); }
    catch (e) { msg = e.message; code = e.exitCode; }
    return { msg, code, errText: errs.join('\n') };
  };
  const is500 = () => res500();
  const res500 = () => ({ ok: false, status: 500, json: async () => ({ success: false, errors: [{ code: 1, message: 'stand-in' }] }), text: async () => JSON.stringify({ success: false, errors: [{ code: 1, message: 'stand-in' }] }) });
  // before the upload: the bucket create fails. The file is removed, the name is free, and a rerun with the same path works.
  const tf = join(dir, 'early.token');
  const early = await runCap(failing(fakeApi(), (u, m) => m === 'POST' && /\/r2\/buckets$/.test(u), is500), tf);
  ok('1802 before the upload: the provision fails', early.msg !== null);
  ok('3207 before the upload nothing was made: a plain failure, not exit 3', early.code !== 3 && !/made:/.test(early.errText));
  ok('1802 before the upload: the token file is removed and the message says so', !existsSync(tf) && /before any Worker upload was started/.test(early.errText) && /was removed/.test(early.errText));
  const again = await runCap(fakeApi(), tf);
  ok('1802 before the upload: a rerun with the same --token-file path works (no EEXIST)', again.msg === null && existsSync(tf));
  // after the upload started: the PUT answers 500, and the PUT's answer is lost (a thrown network error). Both keep the file and name it.
  for (const [label, how] of [['the upload answers 500', is500], ['the upload answer is lost', () => { throw new Error('network lost'); }]]) {
    const tf2 = join(dir, `late-${label.replace(/ /g, '-')}.token`);
    const late = await runCap(failing(fakeApi(), (u, m) => m === 'PUT' && /\/scripts\/site-atest$/.test(u), how), tf2);
    ok(`1802 ${label}: the provision fails`, late.msg !== null);
    ok(`3207 ${label}: the site may exist, so it is PARTLY done: exit 3 and a made: list`, late.code === 3 && /made:/.test(late.errText) && /PARTIAL/.test(late.msg));
    ok(`1802 ${label}: the token file is KEPT, mode 600, and the message names it`, existsSync(tf2) && (statSync(tf2).mode & 0o777) === 0o600 && late.errText.includes(`so the site may exist with the token in ${tf2}. KEEP that file.`));
    ok(`1802 ${label}: the message does not say the file was removed`, !/was removed/.test(late.errText));
  }
}
// an override passed with the provision cannot replace the upload-start signal (the flag is set after the spread)
{
  const tf3 = join(dir, 'override.token');
  const api = fakeApi(); const inner = api.fetchImpl;
  api.fetchImpl = async (url, init = {}) => ((init.method || 'GET') === 'PUT' && /\/scripts\/site-atest$/.test(url) ? { ok: false, status: 500, json: async () => ({ success: false, errors: [{ code: 1 }] }), text: async () => '{"success":false,"errors":[{"code":1}]}' } : inner(url, init));
  let m = null;
  try { await addCommand({ acct: 'ACCT', token: 'CFTOK', fetchImpl: api.fetchImpl }, parsedFor(tf3), env(), { out: () => {}, err: () => {}, provisionOverrides: { installRetries: 1, installIntervalMs: 0, installBudgetMs: 0, onUploadStart: () => {} } }); } catch (e) { m = e; }
  ok('1802 an override of onUploadStart does not hide the upload start: the file is kept', m !== null && existsSync(tf3));
}
// pagefeather#1802 item 4: the already-exists hint says the placeholder is to be replaced, not run.
{
  const entry = { script: 'site-atest', kind: 'a', installed: false, adminUrl: 'https://atest.skyphusionwp.dev/wp-admin/', adminUser: 'admin' };
  const { errText } = await run(fakeApi({ existing: entry }), join(dir, 'hint.token'));
  ok('1802 hint: it says to replace <the earlier token file> and not to run the command as printed', /replace <the earlier token file> with the path of that file/.test(errText) && /do not run it as printed/.test(errText));
}
// pagefeather#4024: a 503 that says installed is not a clean success. The CLI shows the password and, when the object cache
// entries could not be dropped, one plain warning in the JSON and in the text.
{
  const WARN = 'WordPress is installed, but old object cache entries could not be dropped. You do not need to do anything: the old entries expire on their own in at most 24 hours.';
  const answering = (answers) => {
    const api = fakeApi(); const inner = api.fetchImpl; let n = 0;
    api.fetchImpl = async (url, init = {}) => {
      if ((init.method || 'GET') === 'POST' && url.endsWith('/_install')) {
        const a = answers[Math.min(n, answers.length - 1)]; n++;
        if (a === 'lost') throw new Error('lost');
        const [status, installed] = a;
        return { ok: status < 400, status, json: async () => ({ out: JSON.stringify({ installed }) }) };
      }
      return inner(url, init);
    };
    return api;
  };
  const go = async (answers, tag) => {
    const outs = [], errs = [];
    const adminFile = join(dir, `${tag}.admin.json`);
    let t = 0; const installClock = { now: () => t, sleep: async (ms) => { t += ms; } };
    const r = await addCommand({ acct: 'ACCT', token: 'CFTOK', fetchImpl: answering(answers).fetchImpl }, { ...parsedFor(undefined), adminFile }, env(),
      { out: (s) => outs.push(s), err: (s) => errs.push(s), provisionOverrides: { installIntervalMs: 1000, installBudgetMs: 3000, installClock } });
    return { r, json: JSON.parse(outs.join('\n')), errText: errs.join('\n'), adminFile };
  };
  const a = await go([[503, true], [200, 'already']], 'c4024a');
  ok('4024 cli: 503 installed, then already: the admin file is kept and named, no warning', a.r.exitCode === 0 && a.json.admin.passwordFile === a.adminFile && existsSync(a.adminFile) && a.json.installNote === undefined && a.json.cacheWarning === undefined);
  const b = await go([[503, true], [503, 'already']], 'c4024b');
  ok('4024 cli: the tries run out: exit 0, the password file is kept, the JSON and the text both warn', b.r.exitCode === 0 && b.json.installed === true && existsSync(b.adminFile) && b.json.admin.passwordFile === b.adminFile && b.json.cacheWarning === WARN && count(b.errText, WARN) === 1);
  const c = await go([[503, 'already']], 'c4024c');
  ok('4024 cli: only 503 already: warned, and the unused password file is removed', c.json.cacheWarning === WARN && c.errText.includes(WARN) && !existsSync(c.adminFile) && c.json.admin.passwordFile === undefined);
  const d = await go(['lost', [200, 'already']], 'c4024d');
  ok('4024 cli: a lost answer, then already: the password file may be the only copy, so it is kept', existsSync(d.adminFile) && /keep /.test(d.errText) && !/password unchanged/.test(d.json.installNote || ''));
  const held = JSON.parse(readFileSync(d.adminFile, 'utf8')).password;
  ok('4031 cli: an unconfirmed password stays in the file and is not printed', d.json.admin.unconfirmedPassword === undefined && typeof held === 'string' && !JSON.stringify(d.json).includes(held) && !d.errText.includes(held));
}

// pagefeather#1802 item 2 (TM-NP1209-19): the post-install check ON and failing. The token is in no output and no check URL, the
// password appears once, the exit code is 1. This is the one test of the path that holds both secrets and prints real output.
{
  const api = fakeApi();
  const tf = join(dir, 'postcheck.token');
  const seen = [];
  const checkFetch = async (url, init = {}) => {
    const headers = init.headers || {};
    seen.push({ url, headers });
    // Readiness succeeds so the failure comes from the request that carries the token.
    return headers['x-spike-token']
      ? new Response('boom', { status: 500 })
      : new Response('ready', { status: 200 });
  };
  const outs = [], errs = [];
  const r = await addCommand({ acct: 'ACCT', token: 'CFTOK', fetchImpl: api.fetchImpl }, parsedFor(tf), env({ POST_CHECK: undefined, POST_CHECK_WAIT_S: '0', WOO_ACTIVE: '0' }),
    { out: (x) => outs.push(x), err: (x) => errs.push(x), provisionOverrides: { installRetries: 1, installIntervalMs: 0, installBudgetMs: 0 }, checkFetch, checkClock: { sleep: async () => {}, retryMs: 0 } });
  const outText = outs.join('\n'), errText = errs.join('\n'), all = `${outText}\n${errText}`;
  const token = readFileSync(tf, 'utf8').trim();
  const pw = JSON.parse(outText).admin.password;
  ok('1802 check on and failing: the check ran, and it ran with the token (the instrument can see it)', seen.length > 0 && seen.some((c) => c.headers['x-spike-token'] === token));
  ok('1802 check on and failing: exit code 1 and the output says the check FAILED', r.exitCode === 1 && /post-install check FAILED/.test(errText));
  ok('1802 check on and failing: the token is in no output and in no check URL or request URL', !all.includes(token) && !seen.some((c) => c.url.includes(token)) && !api.calls.some((c) => c.url.includes(token)));
  ok('1802 check on and failing: the password appears exactly once in all output', typeof pw === 'string' && pw.length >= 12 && count(all, pw) === 1);
  ok('1802 check on and failing: the hint reads the token from its file', /SPIKE_TOKEN="\$\(cat '/.test(errText) && errText.includes(tf));
}
// #2827: the CLI's authenticated post-install probe must stay on the site host.
{
  const api = fakeApi();
  const tf = join(dir, 'redirect.token');
  const requested = [];
  const target = 'https://unrelated.example/landing';
  const checkFetch = async (url, init = {}) => {
    requested.push({ url, headers: new Headers(init.headers) });
    if (!new Headers(init.headers).has('x-spike-token')) return new Response('ready');
    // Model fetch following Location when the caller does not explicitly stop it.
    if (init.redirect !== 'manual') {
      requested.push({ url: target, headers: new Headers(init.headers) });
      return new Response('redirect destination', { headers: { 'x-d1-failures': '0' } });
    }
    return new Response(null, { status: 302, headers: { location: target } });
  };
  const output = [];
  const r = await addCommand({ acct: 'ACCT', token: 'CFTOK', fetchImpl: api.fetchImpl }, parsedFor(tf), env({ POST_CHECK: '1', POST_CHECK_WAIT_S: '0', WOO_ACTIVE: '0' }),
    { out: () => {}, err: (m) => output.push(m), provisionOverrides: { installRetries: 1, installIntervalMs: 0, installBudgetMs: 0 }, checkFetch, checkClock: { sleep: async () => {}, retryMs: 0 } });
  const token = readFileSync(tf, 'utf8').trim();
  const operator = requested.filter((q) => q.headers.get('x-spike-token') === token);
  ok('2827 CLI: the authenticated probe stays on the installed site host', operator.length > 0 &&
    requested.every((q) => new URL(q.url).hostname === 'atest.skyphusionwp.dev'));
  const log = output.join('\n');
  ok('2827 CLI: a cross-host redirect fails the check and identifies its host without printing the token',
    r.exitCode === 1 && r.check.ok === false && !r.check.pending &&
    /post-install check FAILED/.test(log) && log.includes('unrelated.example') && !log.includes(token));
}
rmSync(dir, { recursive: true, force: true });
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
