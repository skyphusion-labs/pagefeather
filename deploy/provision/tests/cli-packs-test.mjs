// Offline test of the remote packs in `cli.mjs add --kind a` (pagefeather#1813): the CLI reads remote-packs-index.json and the
// packs from disk (the way the Worker door reads them from R2), checks them, sets the /_pf/ assets and the OPCACHE_REMOTE /
// SITE_REMOTE bindings, and the preflight refuses an empty-zip bundle with no index. The real provisionSite runs against a
// fake Cloudflare API; only the network is faked. Also the public-resolver (DoH) wait. No live call.
process.env.CF_RETRY_BASE_S = '0'; // #2078: a stand-in that answers 5xx, 429 or 10002 is retried by cfFetch; no real pause between the tries
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { writeStatic } from './static-fixture.mjs';
import { join } from 'node:path';
import { addCommand } from '../cli.mjs';
import { preflightAdd } from '../preflight.mjs';
import { loadLocalPacks, packsDirFor, packProblems, wpPackProblems } from '../local-packs.mjs';
import { waitForDns } from '../dns-wait.mjs';
import { assetContentHash } from '../cf.mjs';

let pass = 0, fail = 0;
const ok = (n, c) => { if (c) { pass++; console.log('PASS', n); } else { fail++; console.log('FAIL', n); } };
const rej = async (f) => { try { await f(); return null; } catch (e) { return e.message; } };
const sha = (b) => createHash('sha256').update(b).digest('hex');
const EMPTY_ZIP = Buffer.from([0x50, 0x4b, 0x05, 0x06, ...new Array(18).fill(0)]);

const root = mkdtempSync(join(tmpdir(), 'cli-packs-test-'));
// One bundle on disk the way build-bundle.sh lays it out: <out>/modules and <out>/release (names prefixed a.).
async function makeBundle(name, { packs = true, emptyZips = true, mutate, builtFor = 'BID' } = {}) {
  const out = join(root, name);
  mkdirSync(join(out, 'modules'), { recursive: true });
  mkdirSync(join(out, 'release'), { recursive: true });
  writeStatic(join(out, 'release'));
  const oc = Buffer.from('opcache pack bytes'), st = Buffer.from('site pack bytes!!');
  writeFileSync(join(out, 'modules', 'index-a-lean.js'), `var build_id_default = "${builtFor}"; var packs = ${JSON.stringify([sha(oc), sha(st)])}; export default {}`);
  if (emptyZips) { writeFileSync(join(out, 'modules', 'site.zip'), EMPTY_ZIP); writeFileSync(join(out, 'modules', 'opcache.zip'), EMPTY_ZIP); }
  if (packs) {
    const files = [
      { asset: 'oc-1.zip', path: '/_pf/BID/oc-1.zip', size: oc.length, sha256: sha(oc), hash: await assetContentHash(oc, 'oc-1.zip'), kind: 'opcache', bytes: oc },
      { asset: 'st-1.zip', path: '/_pf/BID/st-1.zip', size: st.length, sha256: sha(st), hash: await assetContentHash(st, 'st-1.zip'), kind: 'site', bytes: st },
    ];
    const index = { schema: 1, buildId: 'BID', opcache: { id: 'BID', packs: [{ sha256: sha(oc) }] }, site: { id: 'BID', packs: [{ sha256: sha(st) }], hot: { sha256: sha(st) } }, files: files.map(({ bytes, ...f }) => f) };
    if (mutate) mutate(index, files);
    for (const f of files) writeFileSync(join(out, 'release', `a.${f.asset}`), f.bytes);
    writeFileSync(join(out, 'release', 'a.remote-packs-index.json'), JSON.stringify(index) + '\n');
  }
  return { modules: join(out, 'modules'), release: join(out, 'release') };
}

function fakeApi() {
  const calls = [];
  const res = (body, status = 200) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || 'GET';
    calls.push({ url, method, body: init.body });
    if (method === 'GET' && /\/zones\/[^/?]+$/.test(url)) return res({ success: true, result: { name: 'skyphusionwp.dev' } });
    if (method === 'POST' && url.endsWith('/_install')) return res({ out: '{"installed":true,"user_id":1}' });
    if (method === 'POST' && /\/storage\/kv\/namespaces$/.test(url)) return res({ success: true, result: { id: 'OCKVID', title: 'oc' } });
    if (method === 'GET' && /\/storage\/kv\/namespaces\/[^/]+\/values\//.test(url)) return res({ success: false, errors: [{ code: 10009 }] }, 404);
    if (method === 'GET' && /\/scripts\/[^/]+$/.test(url)) return res({ success: false, errors: [{ code: 10090 }] }, 404);
    if (method === 'GET' && /\/hyperdrive\/configs\/[^/]+$/.test(url)) return res({ success: true, result: { id: 'HD', caching: { disabled: true } } });
    if (method === 'POST' && /assets-upload-session$/.test(url)) return res({ success: true, result: { jwt: 'SESSIONJWT', buckets: [] } });
    return res({ success: true, result: {} });
  };
  return { fetchImpl, calls };
}
const envFor = (b, extra = {}) => ({ WFP_KV_ID: 'k'.repeat(32).replace(/k/g, 'a'), WFP_NAMESPACE: 'wp-wfp', WFP_SAAS_ZONE_ID: 'c'.repeat(32), WP_HOSTNAME: 'atest.skyphusionwp.dev', A_BUNDLE_DIR: b.modules, POST_CHECK: '0', ...extra });
const parsed = { cmd: 'add', kind: 'a', name: 'atest', hyperdrive: 'HD', placement: 'none' };
async function add(b, extra) {
  const api = fakeApi();
  const errs = [];
  const r = await addCommand({ acct: 'ACCT', token: 'CFTOK', fetchImpl: api.fetchImpl }, parsed, envFor(b, extra),
    { out: () => {}, err: (s) => errs.push(s), provisionOverrides: { installRetries: 1, installIntervalMs: 0, installBudgetMs: 0 } });
  const deploy = api.calls.find((c) => c.method === 'PUT' && /\/scripts\/site-atest$/.test(c.url));
  const meta = deploy ? JSON.parse(await deploy.body.get('metadata').text()) : null;
  return { r, api, meta, errText: errs.join('\n') };
}
const names = (meta) => (meta ? meta.bindings.map((b) => b.name) : []);
const sessionFiles = (api) => {
  const s = api.calls.find((c) => /assets-upload-session$/.test(c.url));
  return s ? JSON.parse(s.body).manifest : null;
};

// pagefeather#4472: kind wp takes no remote-packs build, at the add and at its preflight.
{
  const b = await makeBundle('wp-empty', { packs: false });
  writeFileSync(join(b.modules, 'index.js'), 'export default {}');
  const env = envFor(b, { BDOSQL_BUNDLE_DIR: b.modules });
  const api = fakeApi();
  const msg = await rej(() => addCommand({ acct: 'ACCT', token: 'CFTOK', fetchImpl: api.fetchImpl }, { cmd: 'add', kind: 'wp', name: 'atest' }, env, { out: () => {}, err: () => {} }));
  ok('wp empty zips: add refused, nothing written', /does not upload the packs of a kind wp/.test(msg || '') && api.calls.every((c) => c.method === 'GET'));
  const pre = await rej(() => preflightAdd({ acct: 'ACCT', token: 'CFTOK', fetchImpl: fakeApi().fetchImpl }, { cmd: 'add', kind: 'wp', name: 'atest' }, env, { log: () => {} }));
  ok('wp empty zips: the preflight names it', /does not upload the packs of a kind wp/.test(pre || ''));
}

// packs bundle: assets uploaded, bindings on
{
  const b = await makeBundle('packs');
  ok('packs dir defaults to <A_BUNDLE_DIR>/../release', packsDirFor({ A_BUNDLE_DIR: b.modules }) === b.release);
  const { r, api, meta } = await add(b);
  const man = sessionFiles(api);
  ok('packs: exit 0', r.exitCode === 0);
  ok('packs: both packs are in the asset upload session under /_pf/, with the static files (#4489)', man && Object.keys(man).filter((f) => f.startsWith('/_pf/')).sort().join() === '/_pf/BID/oc-1.zip,/_pf/BID/st-1.zip' && Object.hasOwn(man, '/wp-includes/js/jquery/jquery.min.js'));
  ok('packs: the script upload carries the assets jwt and run_worker_first /_pf/*', meta.assets && meta.assets.jwt === 'SESSIONJWT' && JSON.stringify(meta.assets.config && meta.assets.config.run_worker_first) === '["/_pf/*"]');
  const oc = meta.bindings.find((x) => x.name === 'OPCACHE_REMOTE'), st = meta.bindings.find((x) => x.name === 'SITE_REMOTE');
  ok('packs: OPCACHE_REMOTE and SITE_REMOTE are on', oc && oc.text === 'on' && st && st.text === 'on');
  ok('packs: ASSETS is bound', names(meta).includes('ASSETS'));
}
// A_PACKS_DIR overrides the default
{
  const b = await makeBundle('elsewhere');
  const p = await loadLocalPacks({ A_BUNDLE_DIR: join(root, 'nowhere', 'modules'), A_PACKS_DIR: b.release });
  ok('A_PACKS_DIR is used when set', p && p.buildId === 'BID' && p.files.length === 2);
}
// no-packs bundle: as before
{
  const b = await makeBundle('nopacks', { packs: false, emptyZips: false });
  const { r, api, meta } = await add(b);
  ok('no packs: exit 0, only the static files go up, no remote bindings', r.exitCode === 0 && !Object.keys(sessionFiles(api)).some((f) => f.startsWith('/_pf/')) && Object.hasOwn(sessionFiles(api), '/wp-includes/css/dashicons.min.css') && !names(meta).some((n) => n === 'OPCACHE_REMOTE' || n === 'SITE_REMOTE') && names(meta).includes('ASSETS'));
}
// mismatches: refused before the Worker is uploaded
async function refused(label, mutate, re) {
  const b = await makeBundle(label.replace(/\W+/g, '-'), { mutate });
  const msg = await rej(() => add(b));
  ok(`${label}: refused`, msg !== null && re.test(msg));
  const pf = await rej(() => preflightAdd({ acct: 'ACCT', token: 'CFTOK', fetchImpl: preflightFetch }, parsed, envFor(b), { log: () => {} }));
  ok(`${label}: the preflight reports it, nothing made`, pf !== null && /preflight failed, nothing was made/.test(pf) && re.test(pf));
}
const preflightFetch = async (url) => {
  if (/\/zones\/[^/?]+$/.test(String(url))) return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, result: { name: 'skyphusionwp.dev' } }) };
  const body = /namespaces\?/.test(url) || /dns_records/.test(url) ? { success: true, result: [] } : { success: true, result: {} };
  return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
};
await refused('size mismatch', (idx) => { idx.files[0].size += 1; }, /size \d+, index says \d+/);
await refused('sha mismatch', (idx) => { idx.files[1].sha256 = '0'.repeat(64); }, /sha256 does not match the pack index/);
await refused('bad path', (idx) => { idx.files[0].path = '/_pf/../x.zip'; }, /bad path/);
await refused('bad asset name', (idx) => { idx.files[0].asset = '../oc-1.zip'; }, /bad asset name/);
// a missing pack file
{
  const b = await makeBundle('missingpack');
  rmSync(join(b.release, 'a.st-1.zip'));
  ok('missing pack: refused', /missing pack \/_pf\/BID\/st-1.zip/.test((await rej(() => loadLocalPacks({ A_BUNDLE_DIR: b.modules }))) || ''));
}
// pagefeather#4472: the packs of another build are refused: the add, the preflight and the loader every door reads.
{
  const b = await makeBundle('otherbuild', { builtFor: 'NEWER' });
  const api = fakeApi();
  const msg = await rej(() => addCommand({ acct: 'ACCT', token: 'CFTOK', fetchImpl: api.fetchImpl }, parsed, envFor(b), { out: () => {}, err: () => {} }));
  ok('packs of another build: add refused, nothing written', /are of build BID/.test(msg || '') && api.calls.every((c) => c.method === 'GET'));
  const pf = await rej(() => preflightAdd({ acct: 'ACCT', token: 'CFTOK', fetchImpl: preflightFetch }, parsed, envFor(b), { log: () => {} }));
  ok('packs of another build: the preflight reports it', /are of build BID/.test(pf || ''));
  ok('packs of another build: the pack loader refuses', /are of build BID/.test((await rej(() => loadLocalPacks({ A_BUNDLE_DIR: b.modules }))) || ''));
}
// OPCACHE_REMOTE=0 cannot turn the packs off
{
  const b = await makeBundle('knob');
  const msg = await rej(() => add(b, { OPCACHE_REMOTE: '0' }));
  ok('OPCACHE_REMOTE=0 with packs: refused as the Worker door refuses it', msg !== null && /cannot be turned off/.test(msg));
}
// empty zips and no index: the preflight refuses, before anything is created
{
  const b = await makeBundle('emptyzips', { packs: false });
  const msg = await rej(() => preflightAdd({ acct: 'ACCT', token: 'CFTOK', fetchImpl: preflightFetch }, parsed, envFor(b), { log: () => {} }));
  ok('empty zips, no index: preflight refuses and names A_PACKS_DIR', msg !== null && /empty pack zips/.test(msg) && /A_PACKS_DIR/.test(msg) && /nothing was made/.test(msg));
  const good = await makeBundle('goodpf');
  ok('a whole packs bundle passes the preflight', (await rej(() => preflightAdd({ acct: 'ACCT', token: 'CFTOK', fetchImpl: preflightFetch }, parsed, envFor(good), { log: () => {} }))) === null);
}

// pagefeather#4472: only an empty site zip makes a 503. An empty OPcache zip alone costs the precompiled OPcache.
{
  const both = await makeBundle('effect-both', { packs: false });
  const oc = await makeBundle('effect-opcache', { packs: false });
  writeFileSync(join(oc.modules, 'site.zip'), Buffer.alloc(100, 1));
  for (const [what, check] of [['the preflight', async (b) => (await packProblems(envFor(b)))[0]], ['kind wp', async (b) => (await wpPackProblems(b.modules))[0]]]) {
    ok(`${what}, empty site zip: says it would answer 503`, /would answer 503/.test(await check(both)));
    const m = await check(oc);
    // #4745: the message names folders under the temp path, whose random name can hold the digits 503. Judge the words only.
    const words = m.split(root).join('<tmp>');
    ok(`${what}, empty OPcache zip only: still refused, and says no 503`, /without its precompiled OPcache/.test(words) && !/503/.test(words));
  }
}

// ---- the public-resolver wait ----
function dohStub(answerAfter) {
  let n = 0;
  const f = async (url) => {
    const type = new URL(url).searchParams.get('type');
    if (type === 'A') n++;
    const has = n > answerAfter && type === 'A';
    const body = has ? { Status: 0, Answer: [{ type: 1, data: '104.16.0.1' }] } : { Status: 3 };
    return { ok: true, status: 200, json: async () => body };
  };
  f.polls = () => n;
  return f;
}
{
  let t = 0; const logs = [];
  const f = dohStub(3);
  const w = await waitForDns('x.example.dev', { fetchImpl: f, timeoutMs: 180000, intervalMs: 3000, log: (m) => logs.push(m), sleep: async (ms) => { t += ms; }, now: () => t });
  ok('DoH wait: answers after 3 empty polls, 4 polls in all', w.ok === true && w.polls === 4 && f.polls() === 4);
  ok('DoH wait: progress was logged for each wait', logs.length === 3 && /x\.example\.dev/.test(logs[0]));
}
{
  let t = 0;
  const f = dohStub(1e9);
  const w = await waitForDns('x.example.dev', { fetchImpl: f, timeoutMs: 15000, intervalMs: 3000, sleep: async (ms) => { t += ms; }, now: () => t });
  ok('DoH wait: times out when no answer comes', w.ok === false && w.waitedMs <= 15000 && w.polls >= 2);
}
for (const phase of ['headers', 'body']) {
  let t = 0;
  let started = false;
  let aborted = false;
  const empty = { ok: true, json: async () => ({ Status: 3 }) };
  const stall = (signal) => new Promise((resolve, reject) => {
    started = true;
    // Release the stub even if the request has no signal or gets a new budget.
    const watchdog = setTimeout(() => resolve(empty), 250);
    signal?.addEventListener('abort', () => {
      aborted = true;
      clearTimeout(watchdog);
      reject(signal.reason);
    }, { once: true });
  });
  const f = async (url, { signal } = {}) => {
    if (t === 0 || new URL(url).searchParams.get('type') === 'AAAA') return empty;
    if (phase === 'headers') return stall(signal);
    return { ok: true, json: () => stall(signal) };
  };
  const w = await waitForDns('x.example.dev', {
    fetchImpl: f, timeoutMs: 450, intervalMs: 400,
    sleep: async (ms) => { t += ms; }, now: () => t,
  });
  ok('DoH wait: the remaining budget cancels a stall in ' + phase, started && aborted && !w.ok && w.polls === 2);
}
{
  const signals = [];
  const w = await waitForDns('x.example.dev', {
    timeoutMs: 20,
    fetchImpl: async (url, { signal } = {}) => {
      signals.push(signal);
      const type = new URL(url).searchParams.get('type') === 'A' ? 1 : 28;
      return { ok: true, json: async () => ({ Status: 0, Answer: [{ type }] }) };
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  ok('DoH wait: a finished poll clears its timer', w.ok && w.polls === 1 && signals.length === 2 && signals.every((signal) => signal && !signal.aborted));
}
// in addCommand: the wait runs before the install; a timeout prints the cache-flush hint after the finish step
{
  const b = await makeBundle('dnswait');
  const order = [];
  const api = fakeApi();
  const inner = api.fetchImpl;
  const f = dohStub(2);
  const errs = [];
  await addCommand({ acct: 'ACCT', token: 'CFTOK', fetchImpl: async (u, i) => { if (i && i.method === 'POST' && u.endsWith('/_install')) order.push('install'); return inner(u, i); } },
    parsed, envFor(b), { out: () => {}, err: (s) => errs.push(s), dnsFetch: async (u, i) => { order.push('doh'); return f(u, i); }, dnsOpts: { sleep: async () => {}, intervalMs: 1 }, provisionOverrides: { installRetries: 1, installIntervalMs: 0, installBudgetMs: 0 } });
  const firstInstall = order.indexOf('install');
  ok('wait runs before the first install request, and it resolved', firstInstall > 0 && order.slice(0, firstInstall).every((x) => x === 'doh') && errs.some((e) => /resolves on a public resolver/.test(e)));
}
{
  const b = await makeBundle('dnstimeout');
  const api = fakeApi();
  const errs = [];
  const inst = api.fetchImpl;
  const r = await addCommand({ acct: 'ACCT', token: 'CFTOK', fetchImpl: async (u, i) => (i && i.method === 'POST' && u.endsWith('/_install') ? { ok: false, status: 503, json: async () => ({}), text: async () => 'no' } : inst(u, i)) },
    parsed, envFor(b, { DNS_WAIT_S: '1' }), { out: () => {}, err: (s) => errs.push(s), dnsFetch: dohStub(1e9), dnsOpts: { sleep: async () => {}, intervalMs: 1000, now: (() => { let t = 0; return () => (t += 600); })() }, provisionOverrides: { installRetries: 1, installIntervalMs: 0, installBudgetMs: 0 } });
  const text = errs.join('\n');
  ok('DNS timeout: exit 1, finish step and the cache-flush hint are both printed', r.exitCode === 1 && /Finish it by hand|cannot be finished by hand/.test(text) && /flush its resolver cache/.test(text));
}
{
  const bw = await makeBundle('badwait');
  const bad = await rej(() => addCommand({ acct: 'A', token: 'T', fetchImpl: fakeApi().fetchImpl }, parsed, envFor(bw, { DNS_WAIT_S: 'soon' }), { out: () => {}, err: () => {} }));
  ok('DNS_WAIT_S that is not a number is refused before anything is made', bad !== null && /DNS_WAIT_S/.test(bad));
}

rmSync(root, { recursive: true, force: true });
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
