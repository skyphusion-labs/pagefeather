// Offline test of the release bundle fetch (pagefeather#2004; TM-NP1209-1..3): a fake fetch stands in for GitHub and a fake
// Cloudflare API records every call. Each bad case must stop the CLI before its FIRST Cloudflare call, and the bytes uploaded
// must be the bytes that were checked. No network. Run: node deploy/provision/tests/bundle-fetch-test.mjs
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, existsSync, statSync, chmodSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchReleaseBundle, parseSums, loadPin, packageVersion } from '../bundle-fetch.mjs';
import { addCommand, updateCommand, parseArgs } from '../cli.mjs';
import { buildManifest } from '../../release/bundle-manifest.mjs';
import { archivePackAssets } from '../../release/tests/pack-archive-fixture.mjs';
import { assetContentHash } from '../cf.mjs';
import { staticArchive } from './static-fixture.mjs';

let pass = 0, fail = 0;
const ok = (n, c) => { if (c) { pass++; console.log('PASS', n); } else { fail++; console.log('FAIL', n); } };
const rej = async (f) => { try { await f(); return null; } catch (e) { return e.message; } };
const sha = (b) => createHash('sha256').update(b).digest('hex');
const EMPTY_ZIP = Buffer.from([0x50, 0x4b, 0x05, 0x06, ...new Array(18).fill(0)]);
const TAG = 'v9.9.9';
const tmp = mkdtempSync(join(tmpdir(), 'bundle-fetch-test-'));
let seq = 0;

// ---- a fake release: the a.* assets of one build, as build-bundle.sh names them ----
async function makeRelease({ pad = 0, js = 'export default { fetch() { return new Response("a"); } }\n', extraSums = [], sumsText } = {}) {
  const modules = [
    { name: 'index-a-lean.js', bytes: Buffer.from(js) },
    { name: 'c0ffee-php_8_3.wasm', bytes: Buffer.alloc(3000, 7) },
    { name: 'b0b0-opcache.zip', bytes: EMPTY_ZIP },
    { name: 'b0b0-site.zip', bytes: EMPTY_ZIP },
  ];
  const oc = Buffer.from('opcache pack bytes'), st = Buffer.from('site pack bytes!!');
  const pf = [
    { asset: 'oc-1.zip', path: '/_pf/BID/oc-1.zip', size: oc.length, sha256: sha(oc), hash: await assetContentHash(oc, 'oc-1.zip'), kind: 'opcache', bytes: oc },
    { asset: 'st-1.zip', path: '/_pf/BID/st-1.zip', size: st.length, sha256: sha(st), hash: await assetContentHash(st, 'st-1.zip'), kind: 'site', bytes: st },
  ];
  const index = Buffer.from(JSON.stringify({ schema: 1, buildId: 'BID', opcache: { id: 'BID' }, site: { id: 'BID' }, files: pf.map(({ bytes, ...f }) => f), ...(pad ? { pad: 'x'.repeat(pad) } : {}) }) + '\n');
  const manifest = await buildManifest(modules, { version: '9.9.9', gitSha: 'g', buildId: 'BID', wrangler: '4', wordpress: '7', woocommerce: '11', compatibilityDate: '2026-07-01', mainModule: 'index-a-lean.js' });
  manifest.assetsIndexSha256 = sha(index);
  const files = new Map();
  for (const m of modules) files.set(`a.${m.name}`, m.bytes);
  for (const f of pf) files.set(`a.${f.asset}`, f.bytes);
  files.set('a.remote-packs-index.json', index);
  files.set('a.manifest.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n'));
  files.set('a.NOTICE', Buffer.from('notice'));
  files.set('a.wordpress-static.tar.gz', staticArchive());
  const lines = [...files.keys()].sort().map((n) => `${sha(files.get(n))}  ${n}`).concat(extraSums);
  files.set('a.SHA256SUMS', Buffer.from(sumsText ?? lines.join('\n') + '\n'));
  return files;
}

// A directory tree for one run: a package root with VERSION and a pin, and an empty XDG cache.
function makeWorld(files, { pin } = {}) {
  const dir = join(tmp, `w${++seq}`);
  mkdirSync(join(dir, 'root'), { recursive: true });
  mkdirSync(join(dir, 'xdg'), { recursive: true });
  writeFileSync(join(dir, 'root', 'VERSION'), '9.9.9\n');
  const pinPath = join(dir, 'root', 'bundle-pin.json');
  writeFileSync(pinPath, JSON.stringify(pin ?? { tag: TAG, sha256: sha(files.get('a.SHA256SUMS')) }));
  return { dir, root: join(dir, 'root'), pinPath, xdg: join(dir, 'xdg'), cache: join(dir, 'xdg', 'pagefeather', TAG), env: { XDG_CACHE_HOME: join(dir, 'xdg') } };
}

// GitHub: github.com answers 302 to the asset host, which answers the bytes. serve overrides the bytes of one asset;
// redirect(asset) overrides the Location. A HOST that is not GitHub's answers the GENUINE bytes, so a client that followed
// a foreign redirect would succeed here, and the test (which also reads calls) would catch it.
function fakeFetch(files, { serve = {}, redirect, hang } = {}) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    const u = new URL(url);
    const asset = u.pathname.split('/').pop();
    if (hang) return new Promise((_, rj) => init.signal.addEventListener('abort', () => rj(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
    if (u.hostname === 'github.com') {
      if (!files.has(asset)) return new Response('nf', { status: 404 });
      return new Response(null, { status: 302, headers: { location: redirect ? redirect(asset) : `https://release-assets.githubusercontent.com/obj/${asset}` } });
    }
    return new Response(serve[asset] ?? files.get(asset), { status: 200 });
  };
  return { impl, calls };
}
const run = (w, f, extra = {}) => fetchReleaseBundle({ env: w.env, fetchImpl: f.impl, root: w.root, pinPath: w.pinPath, log: () => {}, ...extra });

// ---- the fake Cloudflare API: every call is recorded ----
function cfApi() {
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
const addEnv = (w) => ({ ...w.env, WFP_KV_ID: 'a'.repeat(32), WFP_NAMESPACE: 'wp-wfp', WFP_SAAS_ZONE_ID: 'c'.repeat(32), WP_HOSTNAME: 'atest.skyphusionwp.dev', POST_CHECK: '0' });
const addParsed = { cmd: 'add', kind: 'a', name: 'atest', hyperdrive: 'HD', placement: 'none' };
async function viaAdd(w, f, extra = {}) {
  const api = cfApi();
  const errs = [];
  let threw = null, r = null;
  try {
    r = await addCommand({ acct: 'ACCT', token: 'CFTOK', fetchImpl: api.fetchImpl }, addParsed, addEnv(w),
      { out: () => {}, err: (s) => errs.push(s), provisionOverrides: { installRetries: 1, installIntervalMs: 0, installBudgetMs: 0 }, bundleOpts: { fetchImpl: f.impl, root: w.root, pinPath: w.pinPath }, ...extra });
  } catch (e) { threw = e.message; }
  return { api, r, threw, errs };
}
const uploaded = async (api, name) => {
  const c = api.calls.find((x) => x.method === 'PUT' && /\/scripts\/site-atest$/.test(x.url));
  return c ? Buffer.from(await c.body.get(name).arrayBuffer()) : null;
};

// ===== 1. a good fetch =====
{
  const files = await makeRelease();
  const w = makeWorld(files), f = fakeFetch(files);
  const got = await run(w, f);
  ok('good: the modules are the release bytes, and the main module is the manifest\'s', got.mainModule === 'index-a-lean.js' && got.modules.length === 4 && got.modules.every((m) => Buffer.compare(m.content, files.get(`a.${m.name}`)) === 0));
  ok('good: the packs are loaded and checked', got.packs && got.packs.files.length === 2 && got.packs.buildId === 'BID');
  const asked = f.calls.map((c) => new URL(c.url).pathname.split('/').pop());
  ok('good: only the files the site needs are fetched, the static tarball among them (no NOTICE)', asked.includes('a.wordpress-static.tar.gz') && !asked.includes('a.NOTICE') && asked.includes('a.SHA256SUMS') && asked.includes('a.manifest.json') && asked.includes('a.oc-1.zip'));
  ok('good: every request is https on github.com first, then the asset host, redirect manual, user-agent the ONLY header',
    f.calls.every((c) => c.init.redirect === 'manual' && Object.keys(c.init.headers).join() === 'user-agent') && f.calls.every((c) => /^https:\/\/(github\.com\/skyphusion-labs\/pagefeather\/releases\/download\/v9\.9\.9\/a\.|release-assets\.githubusercontent\.com\/)/.test(c.url)));
  ok('good: the cache folder is mode 0700', (statSync(w.cache).mode & 0o777) === 0o700);
  const n = f.calls.length;
  const again = await run(w, f);
  ok('good: a second run is from the cache, with no request, and the same bytes', f.calls.length === n && again.downloaded === 0 && again.cached > 0 && Buffer.compare(again.modules[0].content, got.modules[0].content) === 0);
}

// ===== 2. one flipped byte in a module: refused, cache gone =====
{
  const files = await makeRelease();
  const bad = Buffer.from(files.get('a.index-a-lean.js')); bad[3] ^= 1;
  const w = makeWorld(files), f = fakeFetch(files, { serve: { 'a.index-a-lean.js': bad } });
  const msg = await rej(() => run(w, f));
  ok('flipped byte: refused, naming the file', msg !== null && /a\.index-a-lean\.js does not match its checksum/.test(msg));
  ok('flipped byte: the partial cache is deleted', !existsSync(w.cache));
  const w2 = makeWorld(files), f2 = fakeFetch(files, { serve: { 'a.index-a-lean.js': bad } });
  const v = await viaAdd(w2, f2);
  ok('flipped byte: add makes ZERO Cloudflare calls', v.threw !== null && /does not match its checksum/.test(v.threw) && v.api.calls.length === 0);
}

// ===== 3. a swapped a.SHA256SUMS (a whole consistent release the pin does not name) =====
{
  const good = await makeRelease();
  const evil = await makeRelease({ js: 'export default { fetch() { return new Response("EVIL"); } }\n' });
  const w = makeWorld(good), f = fakeFetch(evil);
  const msg = await rej(() => run(w, f));
  ok('swapped sums: a consistent evil release is refused at the pin', msg !== null && /a\.SHA256SUMS does not match its checksum pinned in this package/.test(msg));
  ok('swapped sums: only the sums file was requested (nothing parsed or fetched past the pin)', f.calls.every((c) => /a\.SHA256SUMS$|\/obj\/a\.SHA256SUMS$/.test(c.url)));
  const w2 = makeWorld(good), f2 = fakeFetch(evil);
  const v = await viaAdd(w2, f2);
  ok('swapped sums: add makes ZERO Cloudflare calls', v.threw !== null && v.api.calls.length === 0);
}

// ===== 4. a truncated download, and one that is too long =====
{
  const files = await makeRelease();
  const w = makeWorld(files), f = fakeFetch(files, { serve: { 'a.c0ffee-php_8_3.wasm': files.get('a.c0ffee-php_8_3.wasm').subarray(0, 2990) } });
  const msg = await rej(() => run(w, f));
  ok('truncated: refused (bytes against the size the verified manifest gives)', msg !== null && /2990 bytes, expected 3000/.test(msg));
  const v = await viaAdd(makeWorld(files), fakeFetch(files, { serve: { 'a.c0ffee-php_8_3.wasm': files.get('a.c0ffee-php_8_3.wasm').subarray(0, 2990) } }));
  ok('truncated: add makes ZERO Cloudflare calls', v.threw !== null && v.api.calls.length === 0);
  const w3 = makeWorld(files);
  const long = await rej(() => run(w3, fakeFetch(files, { serve: { 'a.c0ffee-php_8_3.wasm': Buffer.alloc(3500, 7) } })));
  ok('too long: cut off at the size cap', long !== null && /larger than the 3000 bytes allowed/.test(long));
}

// ===== 5. a cache edited after it was written =====
{
  const files = await makeRelease();
  const w = makeWorld(files), f = fakeFetch(files);
  await run(w, f);
  const p = join(w.cache, 'a.index-a-lean.js');
  const edited = Buffer.from(readFileSync(p)); edited[0] ^= 1;
  writeFileSync(p, edited);
  const msg = await rej(() => run(w, f));
  ok('edited cache: refused as a changed cache copy', msg !== null && /a\.index-a-lean\.js does not match its checksum \(the cached copy was changed\)/.test(msg));
  ok('edited cache: the cache is deleted', !existsSync(w.cache));
  const f3 = fakeFetch(files);
  const w3 = makeWorld(files);
  await run(w3, f3);
  writeFileSync(join(w3.cache, 'a.manifest.json'), '{}');
  const va = await viaAdd(w3, f3);
  ok('edited cache: add makes ZERO Cloudflare calls', va.threw !== null && va.api.calls.length === 0);
  const again = await run(w, f);
  ok('edited cache: the run after the delete downloads and passes', again.downloaded > 0 && again.cached === 0);
}

// ===== 6. redirects: foreign host, plain http, a look-alike host, too many hops, a credential in the URL =====
for (const [label, to] of [
  ['a foreign host', 'https://evil.example/a.manifest.json'],
  ['plain http', 'http://release-assets.githubusercontent.com/obj/x'],
  ['a look-alike host', 'https://evilgithubusercontent.com/x'],
  ['a suffix trick', 'https://github.com.evil.example/x'],
  ['credentials in the URL', 'https://user:pw@release-assets.githubusercontent.com/x'],
  ['a port', 'https://release-assets.githubusercontent.com:8443/x'],
]) {
  const files = await makeRelease();
  const w = makeWorld(files), f = fakeFetch(files, { redirect: () => to });
  const msg = await rej(() => run(w, f));
  ok(`redirect to ${label}: refused and never requested`, msg !== null && /refusing to fetch/.test(msg) && f.calls.length === 1 && !f.calls.some((c) => /evil/.test(c.url)));
  const v = await viaAdd(makeWorld(files), fakeFetch(files, { redirect: () => to }));
  ok(`redirect to ${label}: add makes ZERO Cloudflare calls`, v.threw !== null && v.api.calls.length === 0);
}
{
  const files = await makeRelease();
  const w = makeWorld(files);
  let n = 0;
  const impl = async () => new Response(null, { status: 302, headers: { location: `https://github.com/skyphusion-labs/x/${++n}` } });
  const msg = await rej(() => run(w, { impl }));
  ok('redirect loop: stops at 3 hops', msg !== null && /more than 3 redirects/.test(msg) && n === 4);
}

// ===== 7. the pin: placeholder, missing, malformed, wrong tag =====
{
  const files = await makeRelease();
  for (const [label, pin] of [['placeholder', { tag: 'PLACEHOLDER', sha256: 'PLACEHOLDER' }], ['malformed hash', { tag: TAG, sha256: 'abc' }], ['a different tag', { tag: 'v1.0.0', sha256: sha(files.get('a.SHA256SUMS')) }], ['not an object', 7]]) {
    const w = makeWorld(files, { pin }), f = fakeFetch(files);
    const msg = await rej(() => run(w, f));
    ok(`pin ${label}: refused, nothing requested`, msg !== null && f.calls.length === 0 && /pin|pinned|placeholder/.test(msg));
    const v = await viaAdd(makeWorld(files, { pin }), fakeFetch(files));
    ok(`pin ${label}: add makes ZERO Cloudflare calls`, v.threw !== null && v.api.calls.length === 0);
  }
  const w = makeWorld(files); rmSync(w.pinPath);
  ok('pin missing: refused and says to set A_BUNDLE_DIR', /Set A_BUNDLE_DIR/.test((await rej(() => run(w, fakeFetch(files)))) || ''));
  ok('the committed pin is a placeholder that is refused', /placeholder or malformed/.test((await rej(() => loadPin(undefined, '0.3.0'))) || ''));
  ok('the version comes from package.json when it has one, else VERSION', await (async () => {
    const d = join(tmp, 'ver'); mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'VERSION'), '1.2.3\n');
    const a = await packageVersion(d);
    writeFileSync(join(d, 'package.json'), '{"version":"4.5.6"}');
    const b = await packageVersion(d);
    writeFileSync(join(d, 'package.json'), 'not json');
    return a === '1.2.3' && b === '4.5.6' && (await packageVersion(d)) === '1.2.3';
  })());
  const wm = makeWorld(files), fm = fakeFetch(files);
  ok('A_MAIN is refused on the fetched path', /A_MAIN is set/.test((await rej(() => run(wm, fm, { env: { ...wm.env, A_MAIN: 'x.js' } }))) || '') && fm.calls.length === 0);
  ok('A_PACKS_DIR is refused on the fetched path', /A_PACKS_DIR is set/.test((await rej(() => run(wm, fm, { env: { ...wm.env, A_PACKS_DIR: '/x' } }))) || '') && fm.calls.length === 0);
}

// ===== 8. the sums file is parsed strictly =====
{
  const h = 'a'.repeat(64);
  for (const [label, text, re] of [
    ['a path step', `${h}  a.../x\n${h}  a.x/../y\n`, /bad line/],
    ['a slash in a name', `${h}  a.sub/x\n`, /bad line/],
    ['a duplicate', `${h}  a.x\n${h}  a.x\n`, /twice/],
    ['one space', `${h} a.x\n`, /bad line/],
    ['upper-case hex', `${'A'.repeat(64)}  a.x\n`, /bad line/],
    ['a name without the a. prefix', `${h}  index.js\n`, /bad line/],
    ['a binary-mode star', `${h} *a.x\n`, /bad line/],
    ['no final newline', `${h}  a.x`, /newline/],
    ['a CR', `${h}  a.x\r\n`, /bad line/],
    ['empty', '\n', /bad line|empty/],
    ['itself', `${h}  a.SHA256SUMS\n`, /lists itself/],
  ]) ok(`sums parse refuses ${label}`, re.test((await rej(() => parseSums(Buffer.from(text)))) || ''));
  ok('sums parse accepts the real shape', parseSums(Buffer.from(`${h}  a.x\n${'b'.repeat(64)}  a.y-1.zip\n`)).size === 2);
  // through the whole path: a consistent release whose sums carry a path step is refused at the parse
  const files = await makeRelease({ extraSums: [`${h}  a.../x`] });
  const w = makeWorld(files), f = fakeFetch(files);
  ok('a sums file with ../x (pin matches it) is refused at the parse', /bad line/.test((await rej(() => run(w, f))) || ''));
  const files2 = await makeRelease({ extraSums: [`${h}  a.oc-1.zip`] });
  ok('a sums file with a duplicate name is refused', /twice/.test((await rej(() => run(makeWorld(files2), fakeFetch(files2)))) || ''));
}

// ===== 9. the cache folder: symbolic link, loose mode =====
{
  const files = await makeRelease();
  const w = makeWorld(files), f = fakeFetch(files);
  const elsewhere = join(w.dir, 'elsewhere');
  mkdirSync(elsewhere); writeFileSync(join(elsewhere, 'keep.txt'), 'x');
  mkdirSync(join(w.xdg, 'pagefeather'), { mode: 0o700 });
  symlinkSync(elsewhere, w.cache);
  const msg = await rej(() => run(w, f));
  ok('cache folder is a symbolic link: refused, nothing requested, the target untouched', msg !== null && /symbolic link/.test(msg) && f.calls.length === 0 && existsSync(join(elsewhere, 'keep.txt')));
  const w2 = makeWorld(files);
  mkdirSync(join(w2.xdg, 'pagefeather'), { mode: 0o700 });
  mkdirSync(w2.cache); chmodSync(w2.cache, 0o777);
  const f2 = fakeFetch(files);
  ok('cache folder writable by others: refused', /writable by group or other/.test((await rej(() => run(w2, f2))) || '') && f2.calls.length === 0);
  const w3 = makeWorld(files), f3 = fakeFetch(files);
  await run(w3, f3);
  rmSync(join(w3.cache, 'a.manifest.json'));
  symlinkSync(join(w.dir, 'root', 'VERSION'), join(w3.cache, 'a.manifest.json'));
  ok('a cache entry that is a symbolic link is refused (O_NOFOLLOW)', /could not be opened \(a symbolic link\)/.test((await rej(() => run(w3, f3))) || ''));
}

// ===== 9b. the cache BASE: owned by this user, closed to others (N1) =====
{
  const files = await makeRelease();
  const w = makeWorld(files), f = fakeFetch(files);
  chmodSync(w.xdg, 0o777);
  const msg = await rej(() => run(w, f));
  ok('cache base writable by others: refused, nothing requested, no folder made', msg !== null && /cache base .* writable by group or other/.test(msg) && f.calls.length === 0 && !existsSync(join(w.xdg, 'pagefeather')));
  const f2 = fakeFetch(files);
  const w2 = makeWorld(files);
  const msg2 = await rej(() => run(w2, f2, { env: { XDG_CACHE_HOME: '/usr' } }));
  ok('cache base owned by someone else: refused, nothing requested', msg2 !== null && /cache base \/usr is not owned by this user/.test(msg2) && f2.calls.length === 0);
}

// ===== 10b. an index over 1 MiB (the real v0.3.0 one is 1068109 bytes) (F1) =====
{
  const files = await makeRelease({ pad: 1200000 });
  ok('the fixture index is over 1 MiB', files.get('a.remote-packs-index.json').length > 1048576);
  const w = makeWorld(files), f = fakeFetch(files);
  const got = await rej(() => run(w, f));
  ok('an index over 1 MiB is fetched and verified (its own 8 MiB cap)', got === null);
  const big = await makeRelease({ pad: 9 * 1048576 });
  const m = await rej(() => run(makeWorld(big), fakeFetch(big)));
  ok('an index over 8 MiB is refused', m !== null && /larger than the 8388608 bytes allowed/.test(m));
  const sumsBig = await makeRelease();
  const w3 = makeWorld(sumsBig);
  const sm = await rej(() => run(w3, fakeFetch(sumsBig, { serve: { 'a.SHA256SUMS': Buffer.alloc(1048577, 97) } })));
  ok('the sums file keeps its 1 MiB cap', sm !== null && /a\.SHA256SUMS: larger than the 1048576 bytes allowed/.test(sm));
}

// ===== 10. timeout and total cap =====
{
  const files = await makeRelease();
  const t = await rej(() => run(makeWorld(files), fakeFetch(files, { hang: true }), { limits: { fileMs: 40 } }));
  ok('timeout: a hung download is cut off and refused', t !== null && /timeout/.test(t));
  const c = await rej(() => run(makeWorld(files), fakeFetch(files), { limits: { totalBytes: 2000 } }));
  ok('total cap: refused', c !== null && /larger than the total allowed/.test(c));
}

// ===== 11. the bytes uploaded are the bytes that were checked (no second read) =====
{
  const files = await makeRelease();
  const w = makeWorld(files), f = fakeFetch(files);
  const fetched = await run(w, f);
  // After the check, an attacker edits every file in the cache folder. The upload must still carry the checked bytes.
  for (const n of ['a.index-a-lean.js', 'a.c0ffee-php_8_3.wasm', 'a.oc-1.zip', 'a.manifest.json']) writeFileSync(join(w.cache, n), 'EVIL EVIL EVIL');
  const api = cfApi();
  const r = await addCommand({ acct: 'ACCT', token: 'CFTOK', fetchImpl: api.fetchImpl }, addParsed, addEnv(w),
    { out: () => {}, err: () => {}, provisionOverrides: { installRetries: 1, installIntervalMs: 0, installBudgetMs: 0 }, fetched });
  const js = await uploaded(api, 'index-a-lean.js');
  ok('upload: add with a fetched bundle exits 0', r.exitCode === 0);
  ok('upload: the Worker module is byte-for-byte the checked buffer, not the edited cache', js && Buffer.compare(js, files.get('a.index-a-lean.js')) === 0);
  const wasm = await uploaded(api, 'c0ffee-php_8_3.wasm');
  ok('upload: the wasm module is the checked buffer', wasm && Buffer.compare(wasm, files.get('a.c0ffee-php_8_3.wasm')) === 0);
  const sess = api.calls.find((c) => /assets-upload-session$/.test(c.url));
  ok('upload: the packs reached the asset session', sess && Object.keys(JSON.parse(sess.body).manifest).sort().join() === '/_pf/BID/oc-1.zip,/_pf/BID/st-1.zip,/wp-includes/css/dashicons.min.css,/wp-includes/images/w-logo-blue.png,/wp-includes/js/jquery/jquery.min.js');
  const w2 = makeWorld(files), f2 = fakeFetch(files);
  const good = await viaAdd(w2, f2);
  ok('add with no A_BUNDLE_DIR fetches, verifies and provisions (exit 0)', good.threw === null && good.r.exitCode === 0 && good.api.calls.length > 0 && f2.calls.length > 0);
  const notice = await (async () => {
    const errs = []; const a = cfApi();
    await addCommand({ acct: 'ACCT', token: 'CFTOK', fetchImpl: a.fetchImpl }, addParsed, { ...addEnv(w2), A_BUNDLE_DIR: join(w2.dir, 'nodir') }, { out: () => {}, err: (s) => errs.push(s) }).catch(() => {});
    return errs.join('\n');
  })();
  ok('A_BUNDLE_DIR set: the run says it is a local bundle, not verified against the pin', /local bundle, not verified against the pin/.test(notice));
}

// ===== 12. site update, kind a =====
{
  const LIVE = [
    { type: 'r2_bucket', name: 'MEDIA', bucket_name: 'wp-wfp-acme-media' },
    { type: 'kv_namespace', name: 'OC_KV', namespace_id: 'oc-1' },
    { type: 'plain_text', name: 'SITE_ORIGIN', text: 'https://acme.skyphusionwp.dev' },
    { type: 'secret_text', name: 'WP_SALT' },
  ];
  const okJ = (result) => ({ ok: true, status: 200, text: async () => JSON.stringify({ success: true, result }) });
  const account = (kind = 'a') => {
    const calls = []; let body = null;
    const fetchImpl = async (url, init) => {
      const p = url.split('/client/v4')[1]; const m = init.method;
      calls.push(`${m} ${p}`);
      if (m === 'GET' && /\/zones\/[^/?]+$/.test(p)) return okJ({ name: 'skyphusionwp.dev' });
      if (/\/storage\/kv\/namespaces\/MAP\/values\//.test(p) && m === 'GET') return { ok: true, status: 200, text: async () => JSON.stringify({ script: 'site-acme', kind }) };
      if (/scripts\/site-acme\/bindings$/.test(p)) return okJ(LIVE);
      if (/scripts\/site-acme$/.test(p) && m === 'GET') return okJ({ script: { id: 'site-acme', compatibility_date: '2026-07-01', compatibility_flags: ['nodejs_compat'] } });
      if (/scripts\/site-acme$/.test(p) && m === 'PUT') { body = init.body; return okJ({ id: 'site-acme' }); }
      if (/assets-upload-session$/.test(p) && m === 'POST') return okJ({ jwt: 'SESSIONJWT', buckets: [] });
      return okJ({});
    };
    return { calls, ctx: { acct: 'ACCT', token: 'tok', fetchImpl }, body: () => body };
  };
  const ENV = { WFP_SAAS_ZONE_ID: 'ZONE', WFP_KV_ID: 'MAP', WFP_NAMESPACE: 'NS', WP_HOSTNAME: 'acme.skyphusionwp.dev', PF_KV_WAIT_MS: '0', POST_CHECK: '0' };
  const args = parseArgs(['update', 'acme', '--placement', 'azure:westus2']);
  const files = await makeRelease();
  const bad = Buffer.from(files.get('a.index-a-lean.js')); bad[3] ^= 1;
  const WP = account('wp'); const wwp = makeWorld(files); const fwp = fakeFetch(files);
  const wmsg = await rej(() => updateCommand(WP.ctx, parseArgs(['update', 'acme']), { ...ENV, ...wwp.env }, { out: () => {}, err: () => {}, bundleOpts: { fetchImpl: fwp.impl, root: wwp.root, pinPath: wwp.pinPath } }));
  ok('update kind wp with no BDOSQL_BUNDLE_DIR: refused naming it, NOTHING fetched, only the registry read made', wmsg !== null && /BDOSQL_BUNDLE_DIR is not set/.test(wmsg) && fwp.calls.length === 0 && WP.calls.length === 2 && WP.calls.every((c) => c.startsWith('GET ')));
  const A = account(); const w = makeWorld(files);
  const msg = await rej(() => updateCommand(A.ctx, args, { ...ENV, ...w.env }, { out: () => {}, err: () => {}, bundleOpts: { fetchImpl: fakeFetch(files, { serve: { 'a.index-a-lean.js': bad } }).impl, root: w.root, pinPath: w.pinPath } }));
  ok('update kind a: a flipped byte is refused with NO write (only the zone-name read and the registry read that tells the kind)', msg !== null && /does not match its checksum/.test(msg) && A.calls.length === 2 && A.calls.every((c) => c.startsWith('GET ')));
  const B = account(); const w2 = makeWorld(files);
  const placeholder = await rej(() => updateCommand(B.ctx, args, { ...ENV, ...w2.env }, { out: () => {}, err: () => {}, bundleOpts: { fetchImpl: fakeFetch(files).impl, root: w2.root, pinPath: join(w2.dir, 'nope.json') } }));
  ok('update kind a: no pin is refused with no write', placeholder !== null && B.calls.every((c) => c.startsWith('GET ')));
  const C = account(); const w3 = makeWorld(files);
  await updateCommand(C.ctx, args, { ...ENV, ...w3.env }, { out: () => {}, err: () => {}, bundleOpts: { fetchImpl: fakeFetch(files).impl, root: w3.root, pinPath: w3.pinPath } });
  const js = C.body() && Buffer.from(await C.body().get('index-a-lean.js').arrayBuffer());
  ok('update kind a: the verified bundle is uploaded', js && Buffer.compare(js, files.get('a.index-a-lean.js')) === 0 && C.calls.some((c) => c.startsWith('PUT ')));
  const sent = C.body() && JSON.parse(await C.body().get('metadata').text());
  ok('update kind a: the fetched packs go up with it (pagefeather#4472)', sent?.assets?.jwt === 'SESSIONJWT' && sent.bindings.some((b) => b.name === 'ASSETS'));
}

// ===== 13. kind wp: the b-dosql bundle, unprefixed assets, its own pin digest (pagefeather#2244) =====
{
  // The same build with the a. prefix taken off every asset and its own SHA256SUMS, as build-bundle.sh writes the b-dosql set.
  const unprefix = (a, sumsText) => {
    const files = new Map();
    for (const [n, b] of a) if (n !== 'a.SHA256SUMS') files.set(n.replace(/^a\./, ''), b);
    const lines = [...files.keys()].sort().map((n) => `${sha(files.get(n))}  ${n}`);
    files.set('SHA256SUMS', Buffer.from(sumsText ?? lines.join('\n') + '\n'));
    return files;
  };
  const both = (a, wp) => ({ tag: TAG, sha256: sha(a.get('a.SHA256SUMS')), sha256Wp: sha(wp.get('SHA256SUMS')) });
  const base = async (js) => makeRelease(js ? { js } : {});
  const a = await base(), wp = unprefix(a);
  const asked = (f) => f.calls.map((c) => new URL(c.url).pathname.split('/').pop());
  const runWp = (w, f, extra = {}) => run(w, f, { kind: 'wp', ...extra });

  const w = makeWorld(a, { pin: both(a, wp) }), f = fakeFetch(wp);
  const got = await runWp(w, f).catch((e) => ({ err: e.message }));
  ok('wp good: the modules are the release bytes (unprefixed assets) and the kind is reported', got.kind === 'wp' && got.mainModule === 'index-a-lean.js' && got.modules?.length === 4 && got.modules.every((m) => Buffer.compare(m.content, wp.get(m.name)) === 0));
  ok('wp good: the packs are loaded and checked', got.packs && got.packs.files.length === 2 && got.packs.buildId === 'BID');
  ok('wp good: SHA256SUMS first, no a.* asset and no NOTICE requested, the static tarball is', asked(f)[0] === 'SHA256SUMS' && asked(f).every((n) => !n.startsWith('a.') && n !== 'NOTICE' ) && asked(f).includes('wordpress-static.tar.gz') && asked(f).includes('manifest.json') && asked(f).includes('oc-1.zip'));
  ok('wp good: every request is https on github.com first, redirect manual, user-agent the only header', f.calls.every((c) => c.init.redirect === 'manual' && Object.keys(c.init.headers).join() === 'user-agent'));

  // The approach-A path with the same two-digest pin: unchanged, and it never asks for an unprefixed asset.
  const wa = makeWorld(a, { pin: both(a, wp) }), fa = fakeFetch(a);
  const gotA = await run(wa, fa);
  ok('a with a two-digest pin: fetched from the a. assets only, kind a', gotA.kind === 'a' && asked(fa).every((n) => n.startsWith('a.')) && gotA.modules.length === 4);

  // A SHA256SUMS the pin does not name is refused BEFORE it is parsed or anything else is requested.
  const evilA = await base('export default { fetch() { return new Response("EVIL"); } }\n');
  const evil = unprefix(evilA);
  const we = makeWorld(a, { pin: both(a, wp) }), fe = fakeFetch(evil);
  const emsg = await rej(() => runWp(we, fe));
  ok('wp swapped SHA256SUMS: a consistent evil release is refused at the pin, before parse', emsg !== null && /SHA256SUMS does not match its checksum pinned in this package/.test(emsg) && !/a\.SHA256SUMS/.test(emsg));
  ok('wp swapped SHA256SUMS: only SHA256SUMS was requested (nothing parsed or fetched past the pin)', fe.calls.length > 0 && asked(fe).every((n) => n === 'SHA256SUMS'));
  // Not even a sums file that would fail the parse is parsed: garbage with the wrong digest dies at the pin, not at the parse.
  const wg = makeWorld(a, { pin: both(a, wp) }), fg = fakeFetch(wp, { serve: { SHA256SUMS: Buffer.from('not a sums file') } });
  ok('wp garbage SHA256SUMS: refused at the pin, not at the parse', /does not match its checksum pinned/.test((await rej(() => runWp(wg, fg))) || ''));
  // The approach-A digest cannot stand in for the b-dosql one.
  const wx = makeWorld(a, { pin: { tag: TAG, sha256: sha(a.get('a.SHA256SUMS')), sha256Wp: sha(a.get('a.SHA256SUMS')) } });
  ok('wp: the a.SHA256SUMS digest in the b-dosql slot does not verify the b-dosql set', /does not match its checksum pinned/.test((await rej(() => runWp(wx, fakeFetch(wp)))) || ''));

  // A pin with no b-dosql digest (a package published before #2244): refused by name, nothing requested.
  const wn = makeWorld(a), fn = fakeFetch(wp);
  const nmsg = await rej(() => runWp(wn, fn));
  ok('wp, pin has no b-dosql digest: refused by name, nothing requested', nmsg !== null && /no b-dosql digest \(sha256Wp\)/.test(nmsg) && fn.calls.length === 0);
  for (const [label, pin] of [['a malformed digest', { tag: TAG, sha256: sha(a.get('a.SHA256SUMS')), sha256Wp: 'abc' }], ['a null digest', { tag: TAG, sha256: sha(a.get('a.SHA256SUMS')), sha256Wp: null }], ['the placeholder', { tag: 'PLACEHOLDER', sha256: 'PLACEHOLDER' }]]) {
    const ww = makeWorld(a, { pin }), fw = fakeFetch(wp);
    const m = await rej(() => runWp(ww, fw));
    ok(`wp, pin with ${label}: refused, nothing requested`, m !== null && fw.calls.length === 0 && /pin|pinned|placeholder|b-dosql/.test(m));
  }
  ok('loadPin wp: the placeholder pin of the repository is refused', /placeholder or malformed/.test((await rej(() => loadPin(undefined, '0.3.0', 'wp'))) || ''));
  ok('loadPin wp: a pin with only the a digest is refused by name; the same pin still serves kind a', await (async () => {
    const wo = makeWorld(a);
    const m = await rej(() => loadPin(wo.pinPath, '9.9.9', 'wp'));
    const pa = await loadPin(wo.pinPath, '9.9.9', 'a');
    return /sha256Wp/.test(m || '') && pa.sha256 === sha(a.get('a.SHA256SUMS'));
  })());
  ok('loadPin wp: returns the b-dosql digest, never the a one', await (async () => {
    const wo = makeWorld(a, { pin: both(a, wp) });
    return (await loadPin(wo.pinPath, '9.9.9', 'wp')).sha256 === sha(wp.get('SHA256SUMS')) && (await loadPin(wo.pinPath, '9.9.9')).sha256 === sha(a.get('a.SHA256SUMS'));
  })());

  // One flipped byte in a module, and a cache edited after it was written.
  const bad = Buffer.from(wp.get('index-a-lean.js')); bad[3] ^= 1;
  const wb = makeWorld(a, { pin: both(a, wp) });
  const bmsg = await rej(() => runWp(wb, fakeFetch(wp, { serve: { 'index-a-lean.js': bad } })));
  ok('wp flipped byte: refused naming the file, the cache is deleted', bmsg !== null && /index-a-lean\.js does not match its checksum/.test(bmsg) && !existsSync(wb.cache));
  const wc = makeWorld(a, { pin: both(a, wp) }), fc = fakeFetch(wp);
  await runWp(wc, fc).catch(() => {});
  const pth = join(wc.cache, 'index-a-lean.js'); const ed = existsSync(pth) ? Buffer.from(readFileSync(pth)) : Buffer.alloc(1); ed[0] ^= 1; if (existsSync(pth)) writeFileSync(pth, ed);
  ok('wp edited cache: refused as a changed cache copy', /does not match its checksum \(the cached copy was changed\)/.test((await rej(() => runWp(wc, fc))) || ''));

  // The two sets cannot be mixed: an a. line in the b-dosql sums, and a plain line in the a sums.
  const h = 'a'.repeat(64);
  ok('parseSums wp refuses an a.-prefixed name', /bad line/.test((await rej(() => parseSums(Buffer.from(`${h}  a.x\n`), 'wp'))) || ''));
  ok('parseSums wp accepts the unprefixed shape and refuses a path', parseSums(Buffer.from(`${h}  index.js\n${'b'.repeat(64)}  oc-1.zip\n`), 'wp').size === 2 && /bad line/.test((await rej(() => parseSums(Buffer.from(`${h}  sub/x\n`), 'wp'))) || ''));
  ok('parseSums wp refuses itself', /lists itself/.test((await rej(() => parseSums(Buffer.from(`${h}  SHA256SUMS\n`), 'wp'))) || ''));
  ok('parseSums a still refuses an unprefixed name (default kind)', /bad line/.test((await rej(() => parseSums(Buffer.from(`${h}  index.js\n`)))) || ''));
  const mixed = unprefix(a, `${'c'.repeat(64)}  a.stray\n`);
  const wm2 = makeWorld(a, { pin: { tag: TAG, sha256: sha(a.get('a.SHA256SUMS')), sha256Wp: sha(mixed.get('SHA256SUMS')) } });
  ok('wp: a pinned SHA256SUMS that names an a. file is refused at the parse', /bad line/.test((await rej(() => runWp(wm2, fakeFetch(mixed)))) || ''));

  // #2250: the b-dosql name shape refuses `.`, `..` and a leading dot (it is the filename the asset is saved and requested under).
  for (const nm of ['.', '..', '.hidden']) ok(`parseSums wp refuses the name ${nm}`, /bad line/.test((await rej(() => parseSums(Buffer.from(`${h}  ${nm}\n`), 'wp'))) || ''));
  ok('parseSums wp still accepts a dot inside a name', parseSums(Buffer.from(`${h}  index-a-lean.js\n`), 'wp').size === 1);
  // #2250: a name the verified sums file lacks is refused naming THAT kind's sums file.
  {
    const noMan = (t) => t.split('\n').filter((l) => !/ (a\.)?manifest\.json$/.test(l)).join('\n');
    const aNo = await makeRelease({ sumsText: noMan(a.get('a.SHA256SUMS').toString()) });
    const wNo = unprefix(a, noMan(wp.get('SHA256SUMS').toString()));
    const mA = await rej(() => run(makeWorld(aNo), fakeFetch(aNo)));
    const mW = await rej(() => runWp(makeWorld(a, { pin: { tag: TAG, sha256: sha(a.get('a.SHA256SUMS')), sha256Wp: sha(wNo.get('SHA256SUMS')) } }), fakeFetch(wNo)));
    ok('kind a: a name missing from the sums names a.SHA256SUMS', /a\.manifest\.json is not in a\.SHA256SUMS/.test(mA || ''));
    ok('kind wp: a name missing from the sums names SHA256SUMS, not a.SHA256SUMS', /manifest\.json is not in SHA256SUMS/.test(mW || '') && !/a\.SHA256SUMS/.test(mW || ''));
  }

  // New releases: the pin covers the archive, and each entry still has its own hash in the index.
  const archived = await base();
  const archiveName = 'a.remote-packs.tar';
  const indexBytes = archivePackAssets(archived, 'a.');
  const manifest = JSON.parse(archived.get('a.manifest.json'));
  manifest.assetsIndexSha256 = sha(indexBytes);
  archived.set('a.manifest.json', Buffer.from(JSON.stringify(manifest)));
  const stamp = (assets) => {
    assets.delete('a.SHA256SUMS');
    assets.set('a.SHA256SUMS', Buffer.from([...assets].map(([name, bytes]) => `${sha(bytes)}  ${name}\n`).join('')));
  };
  stamp(archived);
  const archivedWp = unprefix(archived);
  for (const [kind, assets, prefix] of [['a', archived, 'a.'], ['wp', archivedWp, '']]) {
    const world = makeWorld(archived, { pin: both(archived, archivedWp) });
    const fetcher = fakeFetch(assets);
    const got = await run(world, fetcher, { kind });
    const requests = fetcher.calls.filter((c) => new URL(c.url).hostname === 'github.com');
    const names = requests.map((c) => c.url.split('/').pop());
    ok(`${kind}: requests exactly one archive and no individual packs`,
      names.filter((n) => n === prefix + 'remote-packs.tar').length === 1 &&
      !names.includes(prefix + 'oc-1.zip') && !names.includes(prefix + 'st-1.zip'));
    ok(`${kind}: returns the original verified pack bytes`,
      got.packs.files.every((f) => Buffer.compare(f.bytes, a.get('a.' + f.path.split('/').pop())) === 0));
    const warm = await run(world, fetcher, { kind });
    ok(`${kind}: the verified archive is reused from cache`, warm.downloaded === 0 && warm.packs.files.length === 2);
  }

  const corrupt = Buffer.from(archived.get(archiveName));
  corrupt[512] ^= 1;
  const mismatch = await viaAdd(makeWorld(archived), fakeFetch(archived, { serve: { [archiveName]: corrupt } }));
  ok('archive: sums reject changed bytes before a Cloudflare call',
    /remote-packs.tar does not match its checksum/.test(mismatch.threw || '') && mismatch.api.calls.length === 0);

  const badMember = new Map(archived).set(archiveName, corrupt);
  stamp(badMember);
  const badPack = await viaAdd(makeWorld(badMember), fakeFetch(badMember));
  ok('archive: the index still rejects changed pack bytes if the sums match',
    /sha256 does not match the pack index/.test(badPack.threw || '') && badPack.api.calls.length === 0);

  // An unknown kind is refused before any request.
  const wu = makeWorld(a, { pin: both(a, wp) }), fu = fakeFetch(wp);
  ok('an unknown kind is refused, nothing requested', /unknown bundle kind/.test((await rej(() => run(wu, fu, { kind: 'x' }))) || '') && fu.calls.length === 0);
  ok('a prototype-name kind is refused', /unknown bundle kind/.test((await rej(() => run(wu, fu, { kind: '__proto__' }))) || '') && fu.calls.length === 0);
  // A_MAIN is an approach A switch: it still stops kind a, and does not stop kind wp (it names nothing in a b-dosql bundle).
  const wam = makeWorld(a, { pin: both(a, wp) });
  ok('A_MAIN still refuses kind a', /A_MAIN is set/.test((await rej(() => run(wam, fakeFetch(a), { env: { ...wam.env, A_MAIN: 'x.js' } }))) || ''));
}

rmSync(tmp, { recursive: true, force: true });
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
