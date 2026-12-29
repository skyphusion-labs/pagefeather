// Tests for the one-click site manager (#414). Offline: a stub Cloudflare API, a
// stub dispatch binding and a stub R2 bucket. No network, no account.
//   node deploy/oneclick/tests/admin-test.mjs
// Every refusal has a passing control next to it, so a guard that never fires
// cannot hide behind a green run.
process.env.CF_RETRY_BASE_S = '0'; // #2078: a stand-in that answers 5xx, 429 or 10002 is retried by cfFetch; no real pause between the tries
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { handle } from '../admin.mjs';
import { health } from '../sites.mjs';
import { shown } from '../errors.mjs';
import { reservedRule, JS, sitesScreen } from '../ui.mjs';
import { WP_SQL_MODE } from '../vendor/provision/provider-caps.mjs';
import { RESERVED_NAMES } from '../vendor/provision/shared.mjs';
import { deriveTarget } from '../vendor/provision/server-config.mjs';
import { buildManifest, sha256Hex } from '../vendor/release/bundle-manifest.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..', '..');
let failed = 0, run = 0;
async function ok(name, fn) {
  run++;
  try { await fn(); console.log(`  ok   ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}: ${e.stack || e.message}`); }
}
function assert(c, msg) { if (!c) throw new Error(msg); }

const ACCT = 'a'.repeat(32);
const OWNER = 'owner@example.com';
const DISPATCHER_SRC = await readFile(join(HERE, '..', 'vendor/wfp-dispatcher/worker.js'), 'utf8');

// ---- a small in-memory Cloudflare API -----------------------------------------
function fakeCloudflare({ foreignScripts = [], hyperdrive = {}, hyperdriveStatus = 0, failDispatchPut = false, failPlace = [], kvPage = 0 } = {}) {
  const calls = [];
  const kvNs = new Map();            // title -> id
  const kv = new Map();              // `${id}/${key}` -> string
  const plain = new Map(foreignScripts.map((n) => [n, { foreign: true }]));
  const nsScripts = new Map();
  const buckets = new Set();
  let nextId = 1;
  const ok = (result, status = 200) => new Response(JSON.stringify({ success: true, errors: [], result }), { status });
  const err = (status, code, message) => new Response(JSON.stringify({ success: false, errors: [{ code, message }], result: null }), { status });
  async function fetchImpl(url, init = {}) {
    const u = new URL(String(url));
    const method = (init.method || 'GET').toUpperCase();
    const p = u.pathname.replace('/client/v4', '');
    const call = { method, path: p, search: u.search };
    calls.push(call);
    if (method === 'GET' && p === '/accounts') return ok([{ id: ACCT, name: 'Owner' }]);
    const base = `/accounts/${ACCT}`;
    if (!p.startsWith(base)) return err(403, 9109, 'wrong account');
    const r = p.slice(base.length);
    if (method === 'GET' && r === '/workers/subdomain') return ok({ subdomain: 'acme' });
    if (method === 'POST' && r === '/storage/kv/namespaces') {
      const { title } = JSON.parse(init.body);
      if (kvNs.has(title)) return err(409, 10014, 'exists');
      const id = `kv${nextId++}`; kvNs.set(title, id); return ok({ id, title });
    }
    if (method === 'GET' && r === '/storage/kv/namespaces') return ok([...kvNs].map(([title, id]) => ({ id, title })));
    let m;
    if ((m = r.match(/^\/storage\/kv\/namespaces\/([^/]+)\/values\/(.+)$/))) {
      const k = `${m[1]}/${decodeURIComponent(m[2])}`;
      if (method === 'PUT') { kv.set(k, init.body); return ok(null); }
      if (method === 'GET') return kv.has(k) ? new Response(kv.get(k), { status: 200 }) : err(404, 10009, 'key not found');
    }
    if ((m = r.match(/^\/storage\/kv\/namespaces\/([^/]+)\/values\/(.+)$/)) && method === 'DELETE') {
      kv.delete(`${m[1]}/${decodeURIComponent(m[2])}`); return ok(null);
    }
    if ((m = r.match(/^\/storage\/kv\/namespaces\/([^/]+)\/keys$/)) && method === 'GET') {
      const prefix = m[1] + '/' + (u.searchParams.get('prefix') || '');
      const names = [...kv.keys()].filter((k) => k.startsWith(prefix)).map((k) => ({ name: k.slice(m[1].length + 1) }));
      if (!kvPage) return ok(names);
      // a paged answer (Cloudflare: 1000 keys by default, then a cursor): kvPage keys a page.
      const from = Number(u.searchParams.get('cursor') || 0);
      const next = from + kvPage;
      return new Response(JSON.stringify({ success: true, errors: [], result: names.slice(from, next), result_info: { count: Math.min(kvPage, names.length - from), cursor: next < names.length ? String(next) : '' } }), { status: 200 });
    }
    if ((m = r.match(/^\/storage\/kv\/namespaces\/([^/]+)$/)) && method === 'DELETE') {
      for (const [t, id] of kvNs) if (id === m[1]) kvNs.delete(t);
      return ok(null);
    }
    if ((m = r.match(/^\/hyperdrive\/configs\/([^/]+)$/)) && method === 'GET') {
      if (hyperdriveStatus) return err(hyperdriveStatus, 0, `refused ${SECRET_HD}`);
      return Object.hasOwn(hyperdrive, m[1]) ? ok(hyperdrive[m[1]]) : err(404, 0, 'not found');
    }
    if (r === '/hyperdrive/configs' && method === 'GET') return hyperdriveStatus ? err(hyperdriveStatus, 0, 'refused') : ok(Object.values(hyperdrive).slice(0, 1));
    if (method === 'POST' && r === '/r2/buckets') { buckets.add(JSON.parse(init.body).name); return ok({ name: JSON.parse(init.body).name }); }
    if ((m = r.match(/^\/r2\/buckets\/([^/]+)\/objects$/)) && method === 'GET') return buckets.has(m[1]) ? ok([]) : err(404, 10006, 'no bucket');
    if ((m = r.match(/^\/r2\/buckets\/([^/]+)$/)) && method === 'DELETE') { buckets.delete(m[1]); return ok(null); }
    if ((m = r.match(/^\/workers\/dispatch\/namespaces\/([^/]+)\/scripts\/([^/]+)$/))) {
      if (method === 'GET') return nsScripts.has(m[2]) ? ok({ script: { id: m[2] } }) : err(404, 10007, 'not found');
      if (method === 'PUT') {
        call.metadata = JSON.parse(await init.body.get('metadata').text());
        if (failDispatchPut) return err(500, 10000, `upload refused ${SECRET_HD}`);
        nsScripts.set(m[2], call.metadata); return ok({ id: m[2] });
      }
      if (method === 'DELETE') { nsScripts.delete(m[2]); return ok(null); }
    }
    // #1063: re-place a live namespace script (settings PATCH): echoes the placement, as Cloudflare answered live.
    if ((m = r.match(/^\/workers\/dispatch\/namespaces\/([^/]+)\/scripts\/([^/]+)\/settings$/)) && method === 'PATCH') {
      call.settings = JSON.parse(await init.body.get('settings').text());
      if (failPlace.includes(m[2])) return err(500, 10000, `settings refused ${SECRET_HD}`);
      if (!nsScripts.has(m[2])) return err(404, 10007, 'not found');
      return ok({ placement: call.settings.placement, bindings: [] });
    }
    if ((m = r.match(/^\/workers\/dispatch\/namespaces\/([^/]+)$/)) && method === 'GET') return ok({ namespace_name: m[1] });
    if ((m = r.match(/^\/workers\/scripts\/([^/]+)$/))) {
      if (method === 'GET') return plain.has(m[1]) ? ok({ id: m[1] }) : err(404, 10007, 'not found');
      if (method === 'DELETE') { plain.delete(m[1]); return ok(null); }
      if (method === 'PUT') {
        call.metadata = JSON.parse(await init.body.get('metadata').text());
        call.source = await init.body.get('worker.js').text();
        plain.set(m[1], call.metadata); return ok({ id: m[1] });
      }
    }
    if ((m = r.match(/^\/workers\/scripts\/([^/]+)\/subdomain$/)) && method === 'POST') return ok({ enabled: true });
    // #782: the one removal (removeNamespaceSite) also clears the email queues and the search index. This account
    // never makes either (the stub has no create route), so the list is empty and the index is absent.
    if (method === 'GET' && r === '/queues') return ok([]);
    if ((m = r.match(/^\/vectorize\/v2\/indexes\/([^/]+)$/)) && method === 'DELETE') return err(404, 3000, 'index not found');
    call.unknown = true;
    return err(599, 0, `stub has no route ${method} ${r}`);
  }
  return { fetchImpl, calls, kv, plain, nsScripts, kvNs, buckets, setHyperdrive: (id, c) => { hyperdrive[id] = c; } };
}
const SECRET_HD = 'hd-upstream-' + 'Xy7'.repeat(8);

function bucket(files = {}) {
  const store = new Map(Object.entries(files));
  return {
    store,
    list: async ({ prefix, limit }) => ({ objects: [...store.keys()].filter((k) => k.startsWith(prefix)).slice(0, limit || 1000).map((key) => ({ key })) }),
    get: async (key) => {
      if (!store.has(key)) return null;
      const v = store.get(key);
      const bytes = typeof v === 'string' ? new TextEncoder().encode(v) : v;
      return { text: async () => new TextDecoder().decode(bytes), arrayBuffer: async () => bytes.slice().buffer };
    },
    put: async (key, v) => { store.set(key, v); },
  };
}

function dispatcherStub() {
  const seen = [];
  return {
    seen,
    get: (script) => ({
      fetch: async (req) => {
        const u = new URL(req.url);
        seen.push({
          script, path: u.pathname, search: u.search, token: req.headers.get('x-spike-token'),
          siteName: req.headers.get('x-site-name'), siteTitle: req.headers.get('x-site-title'),
        });
        if (u.pathname === '/_install') return new Response(JSON.stringify({ out: '{"installed":true,"user_id":1}' }));
        // #661: /_activate answers installed beside active (a WooCommerce install that really completed).
        if (u.pathname === '/_activate') return new Response(JSON.stringify({ out: JSON.stringify({ active: true, error: null, exited: false, installed: true }) }));
        return new Response('no', { status: 404 });
      },
    }),
  };
}

function makeEnv(over = {}) {
  return {
    ADMIN_EMAIL: OWNER, PAGEFEATHER_KEY: 'test-key', CF_ACCOUNT_ID: ACCT,
    WFP_NAMESPACE: 'pagefeather', SITE_MAP_TITLE: 'pagefeather-sites', WFP_COMPAT: '2026-07-01',
    BUNDLE_VERSION: 'v0.1.0', BUNDLE_MANIFEST_SHA256: '',
    BUNDLES: bucket({ 'bundles/b-dosql/v0.1.0/index.js': 'export default { fetch(){} }', 'bundles/b-dosql/v0.1.0/php.wasm': new Uint8Array([0, 97, 115, 109]), 'bundles/b-dosql/v0.1.0/manifest.json': '{}' }),
    DISPATCHER: dispatcherStub(),
    ...over,
  };
}
const access = (email = OWNER, aud = 'aud-1') => ({ access: { aud, getIdentity: async () => (email === null ? {} : { email }) } });
const get = (path, headers = {}) => new Request(`https://pagefeather.acme.workers.dev${path}`, { headers });
const post = (path, body, headers = { 'content-type': 'application/json', 'x-pagefeather': '1', origin: 'https://pagefeather.acme.workers.dev' }) =>
  new Request(`https://pagefeather.acme.workers.dev${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
// pagefeather#1767: the post-install check reaches the new site through its OWN injected fetch (checkFetchImpl), never the
// Cloudflare API stub and never the network. Every case here runs against a fake site; scn: good | failures | nohit.
import { POST_CHECK } from '../sites.mjs';
POST_CHECK.waitMs = 0; POST_CHECK.settleMs = 0;
function siteWorld(scn = 'good') {
  const seen = { tokens: new Set(), urls: [] };
  const counts = new Map();
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const h = init.headers || {};
    seen.urls.push(String(url));
    const op = h['x-spike-token'] !== undefined;
    if (op) seen.tokens.add(h['x-spike-token']);
    if (u.pathname === '/_cron-build') return Response.json({ worker: 'abc-wooprimed' });
    if (u.pathname === '/_build') return Response.json({ build: 'abc-wooprimed' });
    if (u.pathname === '/wp-json/wc/store/v1/products') return Response.json([{ id: 1, permalink: `https://${u.host}/product/hat/` }]);
    if (u.pathname === '/_ocversions') return Response.json({ ok: true, table: true, complete: true });
    if (op) {
      const hdr = { 'x-d1-failures': scn === 'failures' ? '1' : '0' };
      if (scn === 'failures') hdr['x-d1-first-failure'] = "SELECT secret_row_data FROM wp_options WHERE x = 'PRIVATE-SITE-DATA'";
      return new Response('<html>', { status: 200, headers: hdr });
    }
    const n = (counts.get(u.pathname) || 0) + 1; counts.set(u.pathname, n);
    return new Response('<html>', { status: 200, headers: { 'cf-cache-status': scn !== 'nohit' && n >= 2 ? 'HIT' : 'MISS' } });
  };
  return { fetchImpl, seen };
}
const call = (req, env, ctx, cf, world = siteWorld()) => handle(req, env, ctx, { fetchImpl: cf.fetchImpl, dispatcherSource: DISPATCHER_SRC, checkFetchImpl: world.fetchImpl });

// ---- fail closed ---------------------------------------------------------------
await ok('no Access identity: every screen and API is refused, and the account is never touched', async () => {
  const cf = fakeCloudflare();
  for (const req of [get('/'), get('/add'), get('/health'), get('/import'), post('/api/sites', { name: 'blog' }), post('/api/bundle', {})]) {
    const res = await call(req, makeEnv(), {}, cf);
    assert(res.status === 403, `${req.method} ${new URL(req.url).pathname} answered ${res.status}`);
  }
  assert(cf.calls.length === 0, `the API was called ${cf.calls.length} times`);
});

await ok('a forged Access header, with no Access identity, is refused', async () => {
  const cf = fakeCloudflare();
  const forged = { 'cf-access-jwt-assertion': 'forged-header.not-signed-by-access.x', 'cf-access-authenticated-user-email': OWNER };
  const res = await call(get('/', forged), makeEnv(), {}, cf);
  assert(res.status === 403, `GET / answered ${res.status}`);
  const res2 = await call(post('/api/sites', { name: 'blog' }, { 'content-type': 'application/json', 'x-pagefeather': '1', ...forged }), makeEnv(), { access: undefined }, cf);
  assert(res2.status === 403, `POST answered ${res2.status}`);
  assert(cf.calls.length === 0, 'the API was called');
});

await ok('no ADMIN_EMAIL: refused (503) even with a valid Access identity', async () => {
  const cf = fakeCloudflare();
  const res = await call(get('/'), makeEnv({ ADMIN_EMAIL: '' }), access(), cf);
  assert(res.status === 503, `answered ${res.status}`);
  assert(cf.calls.length === 0, 'the API was called');
});

await ok('a signed-in person who is not the owner, a wrong audience, no email, a failing identity: all refused', async () => {
  const cf = fakeCloudflare();
  assert((await call(get('/'), makeEnv(), access('someone@else.com'), cf)).status === 403, 'not owner passed');
  assert((await call(get('/'), makeEnv({ ACCESS_AUD: 'aud-1' }), access(OWNER, 'aud-2'), cf)).status === 403, 'wrong aud passed');
  assert((await call(get('/'), makeEnv(), access(null), cf)).status === 403, 'no email passed');
  const throwing = { access: { aud: 'x', getIdentity: async () => { throw new Error('boom'); } } };
  assert((await call(get('/'), makeEnv(), throwing, cf)).status === 403, 'throwing identity passed');
  assert(cf.calls.length === 0, 'the API was called');
});

await ok('control: the owner (any letter case, right audience) opens Sites, and the page carries the security headers', async () => {
  const cf = fakeCloudflare();
  const res = await call(get('/'), makeEnv({ ACCESS_AUD: 'aud-1' }), access('Owner@Example.com', 'aud-1'), cf);
  assert(res.status === 200, `answered ${res.status}`);
  const body = await res.text();
  assert(body.includes('<h1>Sites') && body.includes('No sites yet'), 'not the Sites screen');
  assert((res.headers.get('content-security-policy') || '').includes("script-src 'self'"), 'no CSP');
  assert(res.headers.get('cache-control') === 'no-store', 'cacheable');
});

await ok('the CSS and the script are served without sign-in, and they hold no account data', async () => {
  const cf = fakeCloudflare();
  const css = await call(get('/admin.css'), makeEnv(), {}, cf);
  const js = await call(get('/admin.js'), makeEnv(), {}, cf);
  assert(css.status === 200 && js.status === 200, 'not served');
  assert(cf.calls.length === 0, 'the API was called');
});

// ---- writes come only from this page ------------------------------------------
await ok('a write without the page header, from another origin, or not JSON is refused before any change', async () => {
  const cf = fakeCloudflare();
  const env = makeEnv();
  const bad = [
    { 'content-type': 'application/json', origin: 'https://pagefeather.acme.workers.dev' },
    { 'content-type': 'application/json', 'x-pagefeather': '1', origin: 'https://evil.example' },
    { 'content-type': 'text/plain', 'x-pagefeather': '1' },
  ];
  for (const h of bad) assert((await call(post('/api/sites', { name: 'blog' }, h), env, access(), cf)).status === 403, `allowed ${JSON.stringify(h)}`);
  assert(!cf.calls.some((c) => c.method !== 'GET'), 'something was written');
});

// ---- the reserved names --------------------------------------------------------
await ok('the page gets the same reserved names as the server, "shop" among them', async () => {
  const rule = reservedRule();
  assert(JSON.stringify(rule.names) === JSON.stringify([...RESERVED_NAMES].sort()), 'names differ from shared.mjs');
  assert(rule.names.includes('shop') && rule.prefixes.includes('demo-') && rule.prefixes.includes('site-'), 'missing entries');
  const cf = fakeCloudflare();
  const body = await (await call(get('/add'), makeEnv(), access(), cf)).text();
  assert(body.includes('data-rule="') && body.includes('&quot;shop&quot;'), 'the add form has no reserved rule');
  assert(body.includes('data-subdomain="acme"'), 'no subdomain on the form');
});

await ok('the page script warns before submit: reserved, reserved prefix, bad format; a good name passes', async () => {
  const sandbox = { window: {}, document: { getElementById: () => null } };
  vm.runInNewContext(JS, sandbox);
  const problem = sandbox.window.pagefeatherNameProblem;
  const rule = reservedRule();
  assert(/reserved/.test(problem('shop', rule)), 'shop not warned');
  assert(/reserved/.test(problem('admin', rule)), 'admin not warned');
  assert(/cannot start with "site-"/.test(problem('site-x', rule)), 'site- not warned');
  assert(/cannot start with "demo-"/.test(problem('demo-1', rule)), 'demo- not warned');
  assert(/lower case/.test(problem('-bad', rule)), 'leading hyphen not warned');
  assert(problem('my-shop', rule) === '' && problem('blog2', rule) === '', 'a good name was warned');
});

await ok('the server refuses a reserved name (400) and makes nothing', async () => {
  for (const name of ['shop', 'demo-abc', 'site-x', 'Blog', '']) {
    const cf = fakeCloudflare();
    const res = await call(post('/api/sites', { name }), makeEnv(), access(), cf);
    assert(res.status === 400, `${JSON.stringify(name)} answered ${res.status}`);
    assert(!cf.calls.some((c) => c.method !== 'GET'), `${name}: something was written`);
  }
});

// ---- add a site ----------------------------------------------------------------
await ok('add a site: deploy/provision makes it locked, on workers.dev, with its own front door', async () => {
  const cf = fakeCloudflare();
  const env = makeEnv();
  const res = await call(post('/api/sites', { name: 'blog' }), env, access(), cf);
  const r = await res.json();
  assert(res.status === 200 && r.ok, `answered ${res.status} ${JSON.stringify(r)}`);
  assert(r.url === 'https://wp-blog.acme.workers.dev/' && r.loginUrl === 'https://wp-blog.acme.workers.dev/wp-login.php', `url ${r.url}`);
  assert(r.user === 'admin' && typeof r.password === 'string' && r.password.length >= 12, 'no admin credential');
  assert(!cf.calls.some((c) => c.unknown), `unknown API call: ${JSON.stringify(cf.calls.filter((c) => c.unknown))}`);
  const site = cf.calls.find((c) => c.method === 'PUT' && c.path.endsWith('/workers/dispatch/namespaces/pagefeather/scripts/site-blog'));
  assert(site, 'no namespace script upload');
  const vars = Object.fromEntries(site.metadata.bindings.filter((b) => b.type === 'plain_text').map((b) => [b.name, b.text]));
  assert(vars.CODE_LOCK === 'on', 'the site is not code-locked');
  assert(!('DEMO_LOCK' in vars), 'a one-click site is not a demo');
  assert(vars.SITE_ORIGIN === 'https://wp-blog.acme.workers.dev', `SITE_ORIGIN ${vars.SITE_ORIGIN}`);
  assert(vars.SITE_NAME === 'blog', `SITE_NAME ${vars.SITE_NAME}`);
  assert(!('SITE_TITLE' in vars), 'SITE_TITLE set when the form did not choose one');
  assert(!('MAIL_FROM' in vars), 'MAIL_FROM set on a workers.dev site');
  assert(!('PAGE_CACHE_PRODUCT_TTL' in vars), 'a non-store renders a product TTL');
  assert(!cf.calls.some((c) => c.path.includes('/zones/')), 'a DNS call was made');
  const door = cf.calls.find((c) => c.method === 'PUT' && c.path.endsWith('/workers/scripts/wp-blog'));
  assert(door, 'no front door');
  assert(door.source === DISPATCHER_SRC, 'the front door is not deploy/wfp/dispatcher/worker.js');
  const names = door.metadata.bindings.map((b) => `${b.type}:${b.name}`).sort().join(',');
  assert(names === 'dispatch_namespace:DISPATCHER,kv_namespace:SITES', `front door bindings ${names}`);
  assert(cf.calls.some((c) => c.method === 'POST' && c.path.endsWith('/workers/scripts/wp-blog/subdomain')), 'workers.dev route not turned on');
  const entry = JSON.parse([...cf.kv].find(([k]) => k.endsWith('/wp-blog.acme.workers.dev'))[1]);
  assert(entry.script === 'site-blog' && entry.outbound === false && entry.installed === true, `entry ${JSON.stringify(entry)}`);
  const inst = env.DISPATCHER.seen.find((s) => s.path === '/_install');
  assert(inst && inst.siteName === 'blog' && !inst.siteTitle, `install headers ${JSON.stringify(inst)}`);
  assert(!env.DISPATCHER.seen.some((s) => s.path === '/_activate'), 'WooCommerce turned on for a non-store');
  assert(!JSON.stringify(r).includes('test-key'), 'the key is in the response');
});

// pagefeather#4024: /_install answers 503 installed when the object cache entries could not be dropped. The password is still
// returned, and the reply carries the one warning line.
await ok('an install that stays 503 returns the password and the object cache warning', async () => {
  const d = dispatcherStub();
  const inner = d.get;
  let n = 0;
  d.get = (script) => ({ fetch: async (req) => (new URL(req.url).pathname === '/_install'
    ? new Response(JSON.stringify({ out: n++ === 0 ? '{"installed":true,"user_id":1}' : '{"installed":"already"}' }), { status: 503 })
    : inner(script).fetch(req)) });
  const r = await (await call(post('/api/sites', { name: 'blog' }), makeEnv({ DISPATCHER: d }), access(), fakeCloudflare())).json();
  assert(r.ok && r.installed === true && typeof r.password === 'string' && r.password.length >= 12, JSON.stringify(r));
  assert(r.cacheWarning === 'WordPress is installed, but old object cache entries could not be dropped. You do not need to do anything: the old entries expire on their own in at most 24 hours.', JSON.stringify(r));
  assert(JS.includes('note.push(r.cacheWarning)'), 'the page does not show the warning');
});

const addWp = async (answers) => {
  const d = dispatcherStub();
  const inner = d.get;
  let n = 0;
  d.get = (script) => ({ fetch: async (req) => {
    if (new URL(req.url).pathname !== '/_install') return inner(script).fetch(req);
    const a = answers[Math.min(n, answers.length - 1)]; n++;
    if (a === 'lost') throw new Error('lost');
    return new Response(JSON.stringify({ out: a }));
  } });
  const { value } = await capture(() => call(post('/api/sites', { name: 'blog' }), makeEnv({ DISPATCHER: d }), access(), fakeCloudflare()));
  return value.json();
};

await ok('4029, 4032: a site that was already installed is not told that the install did not finish', async () => {
  for (const out of ['{"installed":"already"}', '{"installed":true,"password_set":false}']) {
    const r = await addWp([out]);
    assert(r.ok && r.installed === true && r.password === undefined && r.unconfirmedPassword === undefined, JSON.stringify(r));
    assert(!/did not finish/.test(r.note || '') && /did not set a password/.test(r.note || ''), JSON.stringify(r));
  }
});

await ok('4031: an unconfirmed password is shown as unconfirmed, with the words that say so', async () => {
  const r = await addWp(['lost', '{"installed":"already"}']);
  assert(r.ok && r.password === undefined && typeof r.unconfirmedPassword === 'string' && /not known if this password was set/.test(r.passwordNote || '') && r.note === undefined, JSON.stringify(r));
  const line = /document\.getElementById\('s-pass'\)\.textContent = (.+);\n/.exec(JS);
  assert(line, 'the screen shows the password');
  const shownAs = new Function('r', `return ${line[1]};`);
  assert(shownAs(r) === `${r.unconfirmedPassword} (not confirmed: it may not work)`, shownAs(r));
  assert(shownAs({ existing: false }) === '(not set by this request)' && /already existed/.test(shownAs({ existing: true })), 'the no-password texts');
  assert(JS.includes('note.push(r.passwordNote)'), 'the page does not show the note');
});

await ok('4516: a failed install that may have set the password shows it, without a sign-in suggestion', async () => {
  const r = await addWp(['{"installed":false,"new_install":true,"error":"tables"}']);
  assert(r.ok && r.installed === false && typeof r.unconfirmedPassword === 'string' && /may already be set/.test(r.passwordNote || '') && !/sign in/i.test(r.passwordNote), JSON.stringify(r));
});

await ok('a store: WooCommerce is turned on through the site itself', async () => {
  const cf = fakeCloudflare();
  const env = makeEnv();
  const r = await (await call(post('/api/sites', { name: 'myshop', store: true }), env, access(), cf)).json();
  assert(r.ok && r.store === true && r.woo && r.woo.activated === true, JSON.stringify(r));
  const up = cf.calls.find((c) => c.method === 'PUT' && c.path.endsWith('/scripts/site-myshop'));
  assert(up, 'no namespace script upload');
  const upVars = Object.fromEntries(up.metadata.bindings.filter((b) => b.type === 'plain_text').map((b) => [b.name, b.text]));
  assert(upVars.PAGE_CACHE_PRODUCT_TTL === '30', `store ttl ${upVars.PAGE_CACHE_PRODUCT_TTL}`);
  const act = env.DISPATCHER.seen.find((s) => s.path === '/_activate');
  assert(act && act.script === 'site-myshop' && act.search.includes('woocommerce%2Fwoocommerce.php') && act.token, 'no activation');
});

await ok('a store whose activation does not report active: the result says so (control for the line above)', async () => {
  const cf = fakeCloudflare();
  const d = dispatcherStub();
  const inner = d.get;
  d.get = (script) => ({ fetch: async (req) => (new URL(req.url).pathname === '/_activate'
    ? new Response(JSON.stringify({ out: JSON.stringify({ active: false, error: 'x' }) }))
    : inner(script).fetch(req)) });
  const r = await (await call(post('/api/sites', { name: 'myshop', store: true }), makeEnv({ DISPATCHER: d }), access(), cf)).json();
  assert(r.ok && r.woo && r.woo.activated === false, JSON.stringify(r.woo));
});

await ok('a store whose activation answers active but NOT installed (#661: a skipped install) is not activated', async () => {
  // A first attempt that died mid-install leaves WooCommerce's install lock; the next activation then skips the
  // install while WordPress still saves the plugin as active. /_activate answers installed false; that is a failure.
  const cf = fakeCloudflare();
  const d = dispatcherStub();
  const inner = d.get;
  d.get = (script) => ({ fetch: async (req) => (new URL(req.url).pathname === '/_activate'
    ? new Response(JSON.stringify({ out: JSON.stringify({ active: true, error: null, exited: false, installed: false, install: { version: null, lock: 1 } }) }))
    : inner(script).fetch(req)) });
  const r = await (await call(post('/api/sites', { name: 'myshop', store: true }), makeEnv({ DISPATCHER: d }), access(), cf)).json();
  assert(r.ok && r.woo && r.woo.activated === false, JSON.stringify(r.woo));
});

await ok('a store whose activation answers active with no installed field (a site from before #661) is not activated', async () => {
  const cf = fakeCloudflare();
  const d = dispatcherStub();
  const inner = d.get;
  d.get = (script) => ({ fetch: async (req) => (new URL(req.url).pathname === '/_activate'
    ? new Response(JSON.stringify({ out: JSON.stringify({ active: true, error: null, exited: false }) }))
    : inner(script).fetch(req)) });
  const r = await (await call(post('/api/sites', { name: 'myshop', store: true }), makeEnv({ DISPATCHER: d }), access(), cf)).json();
  assert(r.ok && r.woo && r.woo.activated === false, JSON.stringify(r.woo));
});

await ok('a Worker named wp-<name> that is not ours: refused before anything is made', async () => {
  const cf = fakeCloudflare({ foreignScripts: ['wp-blog'] });
  const res = await call(post('/api/sites', { name: 'blog' }), makeEnv(), access(), cf);
  const r = await res.json();
  assert(res.status === 400 && /already exists/.test(r.error), `answered ${res.status} ${r.error}`);
  assert(!cf.calls.some((c) => c.method === 'PUT' || (c.method === 'POST' && c.path.endsWith('/r2/buckets'))), 'something was made');
});

await ok('adding the same site again returns it, with no second upload and no new password', async () => {
  const cf = fakeCloudflare();
  const env = makeEnv();
  await call(post('/api/sites', { name: 'blog' }), env, access(), cf);
  const before = cf.calls.filter((c) => c.method === 'PUT' && c.path.includes('/dispatch/')).length;
  const r = await (await call(post('/api/sites', { name: 'blog' }), env, access(), cf)).json();
  const after = cf.calls.filter((c) => c.method === 'PUT' && c.path.includes('/dispatch/')).length;
  assert(r.ok && r.existing === true && !r.password, JSON.stringify(r));
  assert(before === after, 'the site was uploaded again');
});

await ok('the Sites screen lists a made site, escaped', async () => {
  const cf = fakeCloudflare();
  const env = makeEnv();
  await call(post('/api/sites', { name: 'blog' }), env, access(), cf);
  const body = await (await call(get('/'), env, access(), cf)).text();
  assert(body.includes('wp-blog.acme.workers.dev') && body.includes('<b>blog</b>'), 'site not listed');
  const html = sitesScreen([{ name: '<x>', hostname: 'h"', installed: true, adminUrl: 'javascript:"' }]);
  assert(!html.includes('<x>') && html.includes('&lt;x&gt;') && !html.includes('h"'), 'not escaped');
});

await ok('Site Health checks the key, the plan, the address name and the files live', async () => {
  const cf = fakeCloudflare();
  const body = await (await call(get('/health'), makeEnv(), access(), cf)).text();
  assert((body.match(/badge ok/g) || []).length >= 4 && !body.includes('badge todo'), 'not all four checks are done');
  const empty = await (await call(get('/health'), makeEnv({ BUNDLES: bucket() }), access(), cf)).text();
  assert(empty.includes('Get WordPress files') && (empty.match(/badge todo/g) || []).length === 1, 'missing files not shown as to do');
  const noKey = await (await call(get('/health'), makeEnv({ PAGEFEATHER_KEY: '' }), access(), cf)).text();
  assert((noKey.match(/badge todo/g) || []).length >= 3, 'a missing key did not fail its checks');
});

await ok('#4554: a version that was already downloaded stays ready; modules with no manifest.json are not ready', async () => {
  const cf = fakeCloudflare();
  const done = await health(makeEnv(), { fetchImpl: cf.fetchImpl });
  assert(done.find((c) => c.id === 'files').ok, 'a downloaded version is not ready');
  const part = await health(makeEnv({ BUNDLES: bucket({ 'bundles/b-dosql/v0.1.0/index.js': 'x' }) }), { fetchImpl: cf.fetchImpl });
  assert(!part.find((c) => c.id === 'files').ok, 'modules alone read as ready');
});

// ---- the WordPress files -------------------------------------------------------
async function release() {
  const files = [
    { name: 'index.js', bytes: new TextEncoder().encode('export default {};') },
    { name: 'ab-php.wasm', bytes: new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]) },
  ];
  const meta = { version: '0.1.0', gitSha: 'f'.repeat(40), buildId: 'x-wooprimed', wrangler: '4.107.0', wordpress: '7.1.4', woocommerce: '11.2.1', compatibilityDate: '2026-07-01', mainModule: 'index.js' };
  const manifestBytes = new TextEncoder().encode(JSON.stringify(await buildManifest(files, meta)));
  const assets = new Map([['manifest.json', manifestBytes], ...files.map((f) => [f.name, f.bytes])]);
  return { assets, pin: await sha256Hex(manifestBytes) };
}
function releaseFetch(assets, cf) {
  return async (url, init) => {
    const s = String(url);
    const m = s.match(/\/releases\/download\/v0\.1\.0\/(.+)$/);
    if (m) return assets.has(m[1]) ? new Response(assets.get(m[1])) : new Response('nf', { status: 404 });
    return cf.fetchImpl(url, init);
  };
}

await ok('Get WordPress files: with no pin, nothing is downloaded', async () => {
  const cf = fakeCloudflare();
  const r = await (await handle(post('/api/bundle', {}), makeEnv({ BUNDLES: bucket() }), access(), { fetchImpl: cf.fetchImpl, dispatcherSource: DISPATCHER_SRC })).json();
  assert(!r.ok && /not available yet/.test(r.error), JSON.stringify(r));
});

await ok('Get WordPress files: a pinned, matching release is written to the bucket', async () => {
  const { assets, pin } = await release();
  const cf = fakeCloudflare();
  const b = bucket();
  const r = await (await handle(post('/api/bundle', {}), makeEnv({ BUNDLES: b, BUNDLE_MANIFEST_SHA256: pin }), access(), { fetchImpl: releaseFetch(assets, cf), dispatcherSource: DISPATCHER_SRC })).json();
  assert(r.ok && r.modules === 2, JSON.stringify(r));
  assert(b.store.has('bundles/b-dosql/v0.1.0/index.js') && b.store.has('bundles/b-dosql/v0.1.0/ab-php.wasm'), 'not written');
});

await ok('Get WordPress files: a changed module or a manifest that is not the pinned one writes nothing', async () => {
  const { assets, pin } = await release();
  const cf = fakeCloudflare();
  const tampered = new Map(assets); tampered.set('index.js', new TextEncoder().encode('export default {x:1};'));
  let b = bucket();
  let r = await (await handle(post('/api/bundle', {}), makeEnv({ BUNDLES: b, BUNDLE_MANIFEST_SHA256: pin }), access(), { fetchImpl: releaseFetch(tampered, cf), dispatcherSource: DISPATCHER_SRC })).json();
  assert(!r.ok && /does not match its manifest/.test(r.error) && b.store.size === 0, `tampered: ${JSON.stringify(r)}`);
  b = bucket();
  r = await (await handle(post('/api/bundle', {}), makeEnv({ BUNDLES: b, BUNDLE_MANIFEST_SHA256: '0'.repeat(64) }), access(), { fetchImpl: releaseFetch(assets, cf), dispatcherSource: DISPATCHER_SRC })).json();
  assert(!r.ok && /not the pinned/.test(r.error) && b.store.size === 0, `wrong pin: ${JSON.stringify(r)}`);
});

// ---- what an error may show (CodeQL js/stack-trace-exposure) -------------------
const SECRET = 'cfat_' + 'Zq9'.repeat(12);
async function capture(fn) {
  const orig = console.error; const lines = [];
  console.error = (...a) => lines.push(a.map((x) => String(x && x.stack ? x.stack : x)).join(' '));
  try { return { value: await fn(), lines }; } finally { console.error = orig; }
}
const leakyFetch = async () => { throw new Error(`upstream said Authorization: Bearer ${SECRET}`); };

await ok('an unexpected error with a secret-looking string never reaches the response; it is logged with a reference', async () => {
  for (const req of [post('/api/sites', { name: 'blog' }), get('/'), get('/health'), post('/api/bundle', {})]) {
    const env = makeEnv({ BUNDLE_MANIFEST_SHA256: 'a'.repeat(64) });
    const { value: res, lines } = await capture(() => handle(req, env, access(), { fetchImpl: leakyFetch, dispatcherSource: DISPATCHER_SRC }));
    const body = await res.text();
    const where = `${req.method} ${new URL(req.url).pathname}`;
    const viaCf = where !== 'POST /api/bundle';
    assert(!body.includes(SECRET) && !body.includes('upstream said'), `${where}: the error text is in the body`);
    const ref = (body.match(/reference ([0-9a-f]{12})/) || [])[1];
    assert(ref, `${where}: no reference in the body: ${body.slice(0, 200)}`);
    // Every path logs the reference. A path whose error goes through cfFetch logs only its safe message, never the secret.
    // The release download (/api/bundle) is not a Cloudflare call, so its real error is still logged.
    assert(lines.some((l) => l.includes(ref)), `${where}: the log does not carry the reference`);
    if (viaCf) {
      assert(!lines.some((l) => l.includes(SECRET)), `${where}: the secret reached the log`);
      assert(lines.some((l) => l.includes(ref) && l.includes('Cloudflare request failed')), `${where}: the log does not carry the reference and the safe error`);
    } else {
      assert(lines.some((l) => l.includes(ref) && l.includes(SECRET)), `${where}: the log does not carry the reference and the real error`);
    }
  }
});

await ok('a cleanup failure names the search index and keeps the upstream error behind a reference', async () => {
  const index = 'wp-wfp-blog-search';
  const error = Object.assign(new Error(SECRET_HD), { indexLeftBehind: [index] });
  const { value } = await capture(async () => shown(error, 'add site'));
  assert(value.status === 500 && value.message.includes(index), value.message);
  assert(!value.message.includes(SECRET_HD) && /reference [0-9a-f]{12}/.test(value.message), value.message);
});

await ok('control: a BadRequest message is shown as it is', async () => {
  const cf = fakeCloudflare();
  const r = await (await call(post('/api/sites', { name: 'shop' }), makeEnv(), access(), cf)).json();
  assert(!r.ok && /name is reserved/.test(r.error), JSON.stringify(r));
  const b = await (await call(post('/api/bundle', {}), makeEnv({ BUNDLES: bucket() }), access(), cf)).json();
  assert(/not available yet/.test(b.error), JSON.stringify(b));
});

await ok('a failed WooCommerce activation and a failed install show a reference, never the upstream text', async () => {
  const cf = fakeCloudflare();
  const d = dispatcherStub();
  d.get = (script) => ({ fetch: async (req) => {
    const p = new URL(req.url).pathname;
    if (p === '/_install') return new Response(JSON.stringify({ out: JSON.stringify({ error: `db said ${SECRET}` }) }));
    throw new Error(`activate blew up ${SECRET}`);
  } });
  const { value: res } = await capture(() => call(post('/api/sites', { name: 'myshop', store: true }), makeEnv({ DISPATCHER: d }), access(), cf));
  const body = await res.text();
  assert(!body.includes(SECRET), 'the upstream text is in the body');
  const r = JSON.parse(body);
  assert(r.ok && /reference [0-9a-f]{12}/.test(r.note || '') && r.woo && r.woo.activated === false && /^[0-9a-f]{12}$/.test(r.woo.ref), JSON.stringify(r));
});

// ---- the Hyperdrive store (#431) -----------------------------------------------
const HD = 'f'.repeat(31) + '1';
const HD2 = 'e'.repeat(31) + '2';
// What the Cloudflare API returns for a config: never a password (write-only).
// A planted field stands in for any extra the API might add: it must not be stored.
const hdConfig = (over = {}) => ({ id: HD, name: 'shopdb', origin: { scheme: 'mysql', host: 'db.example.mysql.database.azure.com', port: 3306, database: 'wp', user: 'wpuser', planted: SECRET_HD }, caching: { disabled: true }, ...over });
const aBundle = () => ({
  'bundles/b-dosql/v0.1.0/index.js': 'export default { fetch(){} }',
  'bundles/a/v0.1.0/index-a-lean.js': 'export default { fetch(){} }',
  'bundles/b-dosql/v0.1.0/manifest.json': '{}', 'bundles/a/v0.1.0/manifest.json': '{}',
  'bundles/a/v0.1.0/php.wasm': new Uint8Array([0, 97, 115, 109]),
});
// psi1205 #1709: a PlanetScale origin: the direct host, which ends in .connect.psdb.cloud.
const PS_HOST = 'us-east.connect.psdb.cloud';
const psConfig = (over = {}) => hdConfig({ origin: { scheme: 'mysql', host: PS_HOST, port: 3306, database: 'shop', user: 'u', planted: SECRET_HD }, ...over });
const connect = (env, cf, body) => call(post('/api/databases', body), env, access(), cf);

await ok('connect a database: refused for a bad ID, an unknown ID, a key that cannot read, a non-MySQL origin, caching on, no provider; nothing is stored', async () => {
  const cases = [
    [{ hyperdriveId: 'not-an-id', provider: 'azure' }, {}, 0, /not a Hyperdrive configuration ID/],
    [{ hyperdriveId: HD2, provider: 'azure' }, { [HD]: hdConfig() }, 0, /No Hyperdrive configuration has that ID/],
    [{ hyperdriveId: HD, provider: 'azure' }, { [HD]: hdConfig() }, 403, /cannot read Hyperdrive/],
    [{ hyperdriveId: HD, provider: 'azure' }, { [HD]: hdConfig({ origin: { scheme: 'postgres', host: 'h', database: 'd' } }) }, 0, /postgres, not MySQL/],
    [{ hyperdriveId: HD, provider: 'azure' }, { [HD]: hdConfig({ caching: { disabled: false } }) }, 0, /Caching is on/],
    [{ hyperdriveId: HD, provider: 'azure' }, { [HD]: hdConfig({ caching: undefined }) }, 0, /Caching is on/],
    [{ hyperdriveId: HD }, { [HD]: hdConfig() }, 0, /Choose where the database runs/], // #2301: no provider is refused, never defaulted
    [{ hyperdriveId: HD, provider: '' }, { [HD]: hdConfig() }, 0, /Choose where the database runs/],
    [{ hyperdriveId: HD, provider: 'oracle' }, { [HD]: hdConfig() }, 0, /Choose where the database runs/],
    [{ hyperdriveId: HD, provider: 'constructor' }, { [HD]: hdConfig() }, 0, /Choose where the database runs/],
    [{ hyperdriveId: HD, provider: '__proto__' }, { [HD]: hdConfig() }, 0, /Choose where the database runs/],
    [{ hyperdriveId: HD, provider: ['azure'] }, { [HD]: hdConfig() }, 0, /Choose where the database runs/],
    [{ hyperdriveId: HD, provider: 'planetscale' }, { [HD]: hdConfig() }, 0, /does not match the database server name/],
    [{ hyperdriveId: HD, provider: 'azure' }, { [HD]: psConfig() }, 0, /does not match the database server name/],
    [{ hyperdriveId: HD, provider: 'mysql' }, { [HD]: psConfig() }, 0, /does not match the database server name/],
  ];
  for (const [body, hyperdrive, hyperdriveStatus, re] of cases) {
    const cf = fakeCloudflare({ hyperdrive, hyperdriveStatus });
    const res = await connect(makeEnv(), cf, body);
    const t = await res.text();
    assert(res.status === 400 && re.test(t), `${JSON.stringify(body)} answered ${res.status} ${t}`);
    assert(!t.includes(SECRET_HD), 'upstream text shown');
    assert(![...cf.kv.keys()].some((k) => k.includes('/_db/')), `${JSON.stringify(body)}: a database was stored`);
  }
});

await ok('control: a MySQL config with caching off connects; only id, name, host, database, provider are stored; it lists on Databases', async () => {
  const cf = fakeCloudflare({ hyperdrive: { [HD]: hdConfig() } });
  const env = makeEnv();
  const r = await (await connect(env, cf, { hyperdriveId: HD.toUpperCase(), provider: 'azure' })).json();
  assert(r.ok && r.database.id === HD, JSON.stringify(r));
  const stored = [...cf.kv].find(([k]) => k.endsWith(`/_db/${HD}`));
  assert(stored, 'not stored under _db/');
  const e = JSON.parse(stored[1]);
  assert(JSON.stringify(Object.keys(e).sort()) === JSON.stringify(['connectedAt', 'database', 'host', 'id', 'name', 'provider']), `stored keys ${Object.keys(e)}`);
  assert(!stored[1].includes(SECRET_HD) && !stored[1].includes('wpuser'), 'a field beyond the allowed ones was stored');
  const page = await (await call(get('/databases'), env, access(), cf)).text();
  assert(page.includes('shopdb') && /<td>db\.example\.mysql\.database\.azure\.com \/ wp<\/td>/.test(page) && page.includes('Azure Database for MySQL'), 'not listed');
  assert(!/type="password"/.test(page), 'the Databases page has a password field');
  // A database entry is not a site.
  const sites = await (await call(get('/'), env, access(), cf)).text();
  assert(sites.includes('No sites yet'), 'the database shows as a site');
});

async function connectedEnv(over = {}, { region = 'azure:westus2' } = {}) {
  const cf = fakeCloudflare({ hyperdrive: { [HD]: hdConfig() }, ...over });
  const env = makeEnv({ BUNDLES: bucket(aBundle()) });
  const c = await (await connect(env, cf, { hyperdriveId: HD, provider: 'azure', ...(region ? { region } : {}) })).json();
  assert(c.ok, `connect: ${JSON.stringify(c)}`);
  return { cf, env };
}

await ok('add a Hyperdrive store on a stale KV (a read right after the write answers 404): the entry keeps script AND the placement fields (pagefeather#1782)', async () => {
  const { cf, env } = await connectedEnv();
  const written = new Set();
  const real = cf.fetchImpl;
  const stale = async (url, init = {}) => {
    const m = String(url).match(/\/storage\/kv\/namespaces\/[^/]+\/values\/([^?]+)/);
    const key = m && decodeURIComponent(m[1]);
    if (m && init.method === 'PUT') written.add(key);
    if (m && (!init.method || init.method === 'GET') && written.has(key) && !key.startsWith('_db/')) return new Response(JSON.stringify({ success: false, errors: [{ code: 10009, message: 'key not found' }] }), { status: 404 });
    return real(url, init);
  };
  const res = await call(post('/api/sites', { name: 'stalestore', tier: 'a', database: HD }), env, access(), { ...cf, fetchImpl: stale });
  const r = await res.json();
  assert(res.status === 200 && r.ok, JSON.stringify(r));
  const entry = JSON.parse([...cf.kv].find(([k]) => k.endsWith('/wp-stalestore.acme.workers.dev'))[1]);
  assert(typeof entry.script === 'string' && entry.script === 'site-stalestore', `no script in the entry: ${JSON.stringify(entry)}`);
  assert(entry.database === HD && entry.tablePrefix === 'wp_stalestore_' && entry.placementRegion === 'azure:westus2', `placement fields: ${JSON.stringify(entry)}`);
});

await ok('add a Hyperdrive store: approach-A code, the connected Hyperdrive ID, a table prefix from the name, no SQLite class, its own cache, WooCommerce on', async () => {
  const { cf, env } = await connectedEnv();
  const res = await call(post('/api/sites', { name: 'big-shop', tier: 'a', database: HD, hyperdriveId: HD2 }), env, access(), cf);
  const r = await res.json();
  assert(res.status === 200 && r.ok && r.tier === 'a' && r.store === true && r.tablePrefix === 'wp_big_shop_', JSON.stringify(r));
  assert(r.woo && r.woo.activated === true, 'WooCommerce not turned on');
  assert(!cf.calls.some((c) => c.unknown), `unknown API call: ${JSON.stringify(cf.calls.filter((c) => c.unknown))}`);
  const site = cf.calls.find((c) => c.method === 'PUT' && c.path.endsWith('/workers/dispatch/namespaces/pagefeather/scripts/site-big-shop'));
  assert(site, 'no namespace script upload');
  assert(site.metadata.main_module === 'index-a-lean.js', `main ${site.metadata.main_module}`);
  const hd = site.metadata.bindings.filter((b) => b.type === 'hyperdrive');
  assert(hd.length === 1 && hd[0].id === HD, `hyperdrive binding ${JSON.stringify(hd)} (the body's hyperdriveId must be ignored)`);
  const vars = Object.fromEntries(site.metadata.bindings.filter((b) => b.type === 'plain_text').map((b) => [b.name, b.text]));
  assert(JSON.parse(vars.PHP_ENV).WP_TABLE_PREFIX === 'wp_big_shop_', `vars ${JSON.stringify(vars)}`);
  assert(vars.PAGE_CACHE_PRODUCT_TTL === '30', `hyperdrive store ttl ${vars.PAGE_CACHE_PRODUCT_TTL}`);
  // The code lock (#461): on for every site by default; the render carries NO
  // CODE_LOCK, and the runtime's own rule gives this env the full lock defines.
  assert(!site.metadata.bindings.some((b) => b.name === 'CODE_LOCK'), 'the a-store render carries CODE_LOCK');
  const { lockDefines } = await import(join(ROOT, 'runtime/site-lock.mjs'));
  const defs = lockDefines(vars);
  for (const d of ["define('DISALLOW_FILE_MODS', true);", "define('DISALLOW_FILE_EDIT', true);", "define('SKYPHUSION_CODE_LOCK', true);"]) assert(defs.includes(d), `the a-store env does not lock: ${JSON.stringify(defs)}`);
  assert(!(site.metadata.migrations && site.metadata.migrations.new_sqlite_classes || []).length, 'a SQLite class was declared');
  const oc = site.metadata.bindings.find((b) => b.type === 'kv_namespace' && b.name === 'OC_KV');
  assert(oc && oc.namespace_id && cf.kvNs.get('wp-wfp-big-shop-oc') === oc.namespace_id, 'no own object cache');
  const entry = JSON.parse([...cf.kv].find(([k]) => k.endsWith('/wp-big-shop.acme.workers.dev'))[1]);
  assert(entry.kind === 'a' && entry.database === HD && entry.tablePrefix === 'wp_big_shop_', `entry ${JSON.stringify(entry)}`);
  const list = await (await call(get('/'), env, access(), cf)).text();
  assert(list.includes('Hyperdrive store'), 'the site list does not show the store type');
});

await ok('a Hyperdrive store is refused (400, nothing made) for no database, an unconnected database, and a config that changed since connect', async () => {
  for (const [label, body, mutate] of [
    ['no database', { name: 'bigshop', tier: 'a' }, null],
    ['not connected', { name: 'bigshop', tier: 'a', database: HD2 }, null],
    ['caching turned on since', { name: 'bigshop', tier: 'a', database: HD }, (cfg) => { cfg.caching.disabled = false; }],
  ]) {
    const hyperdrive = { [HD]: hdConfig() };
    const { cf, env } = await connectedEnv({ hyperdrive });
    if (mutate) mutate(hyperdrive[HD]);
    const before = cf.calls.length;
    const res = await call(post('/api/sites', body), env, access(), cf);
    assert(res.status === 400, `${label} answered ${res.status}`);
    // The site-map ensure POSTs and gets 409 (it exists); that makes nothing.
    const writes = cf.calls.slice(before).filter((c) => c.method !== 'GET' && !(c.method === 'POST' && c.path.endsWith('/storage/kv/namespaces')));
    assert(!writes.length, `${label}: something was made ${JSON.stringify(writes.map((c) => c.method + c.path))}`);
  }
});

// ---- #1063: a Hyperdrive store runs next to its database -------------------------------------------------
// Measured 2026-11-20 (#1054): with the Worker across the country from its database, pages were 2 to 5 times
// slower; a dispatched namespace user Worker with placement runs in that region (#1063, live probe).
await ok('#1063 connect: a region is stored lower case; a bad region is refused and nothing is stored', async () => {
  const cf = fakeCloudflare({ hyperdrive: { [HD]: hdConfig() } });
  const env = makeEnv();
  for (const bad of ['westus2', 'azure:', 'oracle:us-1', 'azure:west us 2']) {
    const res = await connect(env, cf, { hyperdriveId: HD, provider: 'azure', region: bad });
    const t = await res.text();
    assert(res.status === 400 && /for example azure:westus2/.test(t), `${bad} answered ${res.status} ${t}`);
    assert(![...cf.kv.keys()].some((k) => k.includes('/_db/')), `${bad}: a database was stored`);
  }
  const r = await (await connect(env, cf, { hyperdriveId: HD, provider: 'azure', region: 'Azure:WestUS2' })).json();
  assert(r.ok && r.database.region === 'azure:westus2', JSON.stringify(r));
});

await ok('#1063 a NEW Hyperdrive store on a database with no region is refused, naming the region; nothing is made', async () => {
  const { cf, env } = await connectedEnv({}, { region: '' });
  const before = cf.calls.length;
  const res = await call(post('/api/sites', { name: 'bigshop', tier: 'a', database: HD }), env, access(), cf);
  const t = await res.text();
  assert(res.status === 400 && /Set this database's region first/.test(t) && /azure:westus2/.test(t), `answered ${res.status} ${t}`);
  const writes = cf.calls.slice(before).filter((c) => c.method !== 'GET' && !(c.method === 'POST' && c.path.endsWith('/storage/kv/namespaces')));
  assert(!writes.length, `something was made ${JSON.stringify(writes.map((c) => c.method + c.path))}`);
});

await ok('#1063 a new store on a database with a region uploads placement {mode: targeted, region}', async () => {
  const { cf, env } = await connectedEnv();
  const res = await call(post('/api/sites', { name: 'bigshop', tier: 'a', database: HD }), env, access(), cf);
  assert(res.status === 200, `answered ${res.status} ${await res.text()}`);
  const site = cf.calls.find((c) => c.method === 'PUT' && c.path.endsWith('/scripts/site-bigshop'));
  assert(site && JSON.stringify(site.metadata.placement) === JSON.stringify({ mode: 'targeted', region: 'azure:westus2' }), `placement ${JSON.stringify(site && site.metadata.placement)}`);
  const entry = JSON.parse([...cf.kv].find(([k]) => k.endsWith('/wp-bigshop.acme.workers.dev'))[1]);
  assert(entry.placementRegion === 'azure:westus2', `the entry does not record the placement: ${JSON.stringify(entry)}`);
});

await ok('#1063 control: a STANDARD site uploads no placement', async () => {
  const cf = fakeCloudflare();
  await call(post('/api/sites', { name: 'blog' }), makeEnv(), access(), cf);
  const site = cf.calls.find((c) => c.method === 'PUT' && c.path.endsWith('/scripts/site-blog'));
  assert(site && site.metadata.placement === undefined, `placement ${JSON.stringify(site && site.metadata.placement)}`);
});

await ok('#1063 an EXISTING store on a database with no region is not refused: adding it again returns it as it is', async () => {
  const { cf, env } = await connectedEnv({}, { region: '' });
  // A store made before #1063: its database has no region. Make it the way it was made then (a region, then drop it).
  const kvKey = [...cf.kv.keys()].find((k) => k.endsWith(`/_db/${HD}`));
  const rec = JSON.parse(cf.kv.get(kvKey));
  cf.kv.set(kvKey, JSON.stringify({ ...rec, region: 'azure:westus2' }));
  assert((await call(post('/api/sites', { name: 'bigshop', tier: 'a', database: HD }), env, access(), cf)).status === 200, 'setup store not made');
  cf.kv.set(kvKey, JSON.stringify(rec));
  const puts = cf.calls.filter((c) => c.method === 'PUT' && c.path.includes('/dispatch/')).length;
  const res = await call(post('/api/sites', { name: 'bigshop', tier: 'a', database: HD }), env, access(), cf);
  const r = await res.json();
  assert(res.status === 200 && r.ok && r.existing === true, `existing store refused: ${res.status} ${JSON.stringify(r)}`);
  assert(cf.calls.filter((c) => c.method === 'PUT' && c.path.includes('/dispatch/')).length === puts, 'the existing store was uploaded again');
  const page = await (await call(get('/databases'), env, access(), cf)).text();
  assert(page.includes('Set your database region for faster pages') && page.includes('db-region-set'), 'no notice for the database with no region');
});

await ok('#1063 setting a database region re-places every store on it in place (settings PATCH), and the notice goes', async () => {
  const { cf, env } = await connectedEnv({}, { region: 'azure:eastus' });
  assert((await call(post('/api/sites', { name: 'shop-one', tier: 'a', database: HD }), env, access(), cf)).status === 200, 'shop-one');
  assert((await call(post('/api/sites', { name: 'shop-two', tier: 'a', database: HD }), env, access(), cf)).status === 200, 'shop-two');
  const uploadsBefore = cf.calls.filter((c) => c.method === 'PUT' && c.path.includes('/dispatch/')).length;
  const res = await call(post('/api/databases/region', { id: HD, region: 'azure:westus2' }), env, access(), cf);
  const r = await res.json();
  assert(res.status === 200 && r.ok && r.region === 'azure:westus2' && r.placed.length === 2 && !r.failed.length, JSON.stringify(r));
  assert(cf.calls.filter((c) => c.method === 'PUT' && c.path.includes('/dispatch/')).length === uploadsBefore, 'a store was uploaded again: re-placing must be in place');
  const patches = cf.calls.filter((c) => c.method === 'PATCH');
  assert(patches.length === 2 && patches.every((c) => c.path.includes('/dispatch/namespaces/pagefeather/scripts/site-shop-') && c.settings.placement.region === 'azure:westus2' && c.settings.placement.mode === 'targeted'), JSON.stringify(patches));
  const stored = JSON.parse([...cf.kv].find(([k]) => k.endsWith(`/_db/${HD}`))[1]);
  assert(stored.region === 'azure:westus2', `stored ${JSON.stringify(stored)}`);
  // #1063 (the lead): a later upload must not un-place a store, so each store's entry records its placement.
  for (const n of ['shop-one', 'shop-two']) {
    const e = JSON.parse([...cf.kv].find(([k]) => k.endsWith(`/wp-${n}.acme.workers.dev`))[1]);
    assert(e.placementRegion === 'azure:westus2', `${n} entry ${JSON.stringify(e)}`);
  }
  const page = await (await call(get('/databases'), env, access(), cf)).text();
  assert(!page.includes('Set your database region for faster pages') && page.includes('azure:westus2'), 'the notice is still shown');
});

await ok('#1063 setting a region: a bad region and an unknown database are refused; a store that fails to re-place is named, the rest go on', async () => {
  const { cf, env } = await connectedEnv({ failPlace: ['site-shop-one'] }, { region: 'azure:eastus' });
  assert((await call(post('/api/sites', { name: 'shop-one', tier: 'a', database: HD }), env, access(), cf)).status === 200, 'shop-one');
  assert((await call(post('/api/sites', { name: 'shop-two', tier: 'a', database: HD }), env, access(), cf)).status === 200, 'shop-two');
  for (const [body, re] of [[{ id: HD, region: 'westus2' }, /for example azure:westus2/], [{ id: HD, region: '' }, /Enter the database region/], [{ id: HD2, region: 'azure:westus2' }, /not a connected database/]]) {
    const res = await call(post('/api/databases/region', body), env, access(), cf);
    assert(res.status === 400 && re.test(await res.text()), `${JSON.stringify(body)} answered ${res.status}`);
  }
  const { value: res } = await capture(() => call(post('/api/databases/region', { id: HD, region: 'azure:westus2' }), env, access(), cf));
  const r = await res.json();
  assert(r.ok === false && r.placed.length === 1 && r.placed[0].includes('shop-two') && r.failed.length === 1 && r.failed[0].site.includes('shop-one') && /^[0-9a-f]{12}$/.test(r.failed[0].reference), JSON.stringify(r));
  assert(!JSON.stringify(r).includes(SECRET_HD), 'upstream text shown');
});

await ok('a Hyperdrive store that fails part way is undone: front door, entry, code, cache, bucket gone; the database record stays', async () => {
  const { cf, env } = await connectedEnv({ failDispatchPut: true });
  const { value: res } = await capture(() => call(post('/api/sites', { name: 'bigshop', tier: 'a', database: HD }), env, access(), cf));
  const r = await res.json();
  assert(res.status === 400 && /was not made \(reference [0-9a-f]{12}\)/.test(r.error) && /Everything it had made in Cloudflare was removed/.test(r.error) && r.error.includes('wp_bigshop_'), r.error);
  assert(!JSON.stringify(r).includes(SECRET_HD), 'upstream text shown');
  assert(!cf.buckets.size, `buckets left: ${[...cf.buckets]}`);
  assert(!cf.kvNs.has('wp-wfp-bigshop-oc'), 'the object cache namespace is left');
  assert(![...cf.kv.keys()].some((k) => k.endsWith('/wp-bigshop.acme.workers.dev')), 'the site entry is left');
  assert(!cf.plain.has('wp-bigshop') && !cf.nsScripts.has('site-bigshop'), 'code is left');
  assert([...cf.kv.keys()].some((k) => k.endsWith(`/_db/${HD}`)), 'the database record was removed');
  assert(!cf.calls.some((c) => c.path.includes('/hyperdrive/') && c.method !== 'GET'), 'the Hyperdrive config was changed');
});

await ok('control for the undo: a failed install is undone too; a STANDARD store with a failed install is kept (unchanged behaviour)', async () => {
  const d = dispatcherStub();
  d.get = () => ({ fetch: async () => new Response(JSON.stringify({ out: JSON.stringify({ error: 'cannot reach the database' }) })) });
  const { cf, env } = await connectedEnv();
  env.DISPATCHER = d;
  const { value: res } = await capture(() => call(post('/api/sites', { name: 'bigshop', tier: 'a', database: HD }), env, access(), cf));
  assert(res.status === 400, `answered ${res.status}`);
  assert(!cf.nsScripts.has('site-bigshop') && !cf.buckets.size, 'not undone');
  const cf2 = fakeCloudflare();
  const { value: res2 } = await capture(() => call(post('/api/sites', { name: 'myshop', store: true }), makeEnv({ DISPATCHER: d }), access(), cf2));
  const r2 = await res2.json();
  assert(res2.status === 200 && r2.ok && cf2.nsScripts.has('site-myshop'), `standard store ${res2.status} ${JSON.stringify(r2)}`);
});

for (const lost of [false, true]) await ok(`a taken prefix is undone and explains table ownership (lost reply: ${lost})`, async () => {
  const d = dispatcherStub();
  const inner = d.get;
  let attempts = 0;
  d.get = (script) => ({ fetch: async (req) => (new URL(req.url).pathname === '/_install'
    ? lost && attempts++ === 0 ? Promise.reject(new Error('lost')) : new Response(JSON.stringify({ out: '{"installed":"already"}' }))
    : inner(script).fetch(req)) });
  const { cf, env } = await connectedEnv();
  env.DISPATCHER = d;
  const { value: res } = await capture(() => call(post('/api/sites', { name: 'bigshop', tier: 'a', database: HD }), env, access(), cf));
  const r = await res.json();
  assert(res.status === 400 && /already holds a WordPress site under the table prefix wp_bigshop_/.test(r.error) && /separate database per store/.test(r.error) && /remove those tables first/.test(r.error), `${res.status} ${r.error}`);
  assert(/earlier try of this request may have made the tables/i.test(r.error) === lost, r.error);
  assert(/did not change those tables/.test(r.error) === !lost, r.error);
  assert(!r.password && !JSON.stringify(r).includes('"password"'), 'a password was shown');
  assert(!cf.plain.has('wp-bigshop') && !cf.nsScripts.has('site-bigshop') && !cf.buckets.size && !cf.kvNs.has('wp-wfp-bigshop-oc'), 'not undone');
  assert(![...cf.kv.keys()].some((k) => k.endsWith('/wp-bigshop.acme.workers.dev')), 'the site entry is left');
  assert(!cf.calls.some((c) => c.method === 'PUT' && c.path.endsWith('/workers/scripts/wp-bigshop')), 'a front door was made for a taken prefix');
});

await ok('disconnect: refused while a site uses the database; allowed when none does', async () => {
  const { cf, env } = await connectedEnv();
  const r = await (await call(post('/api/sites', { name: 'bigshop', tier: 'a', database: HD }), env, access(), cf)).json();
  assert(r.ok, JSON.stringify(r));
  const res = await call(post('/api/databases/remove', { id: HD }), env, access(), cf);
  const t = await res.json();
  assert(res.status === 400 && /used by a site \(wp-bigshop\.acme\.workers\.dev\)/.test(t.error), `${res.status} ${t.error}`);
  assert([...cf.kv.keys()].some((k) => k.endsWith(`/_db/${HD}`)), 'removed while in use');
  const cf2 = fakeCloudflare({ hyperdrive: { [HD]: hdConfig() } });
  const env2 = makeEnv();
  await connect(env2, cf2, { hyperdriveId: HD, provider: 'mysql' });
  const ok2 = await (await call(post('/api/databases/remove', { id: HD }), env2, access(), cf2)).json();
  assert(ok2.ok && ![...cf2.kv.keys()].some((k) => k.includes('/_db/')), JSON.stringify(ok2));
});

await ok('the add form: the store type, and the database select; no password field', async () => {
  const { cf, env } = await connectedEnv();
  const body = await (await call(get('/add'), env, access(), cf)).text();
  for (const s of ['name="tier" value="a" checked', `<option value="${HD}">shopdb`]) assert(body.includes(s), `missing ${s}`);
  assert(!/type="password"/.test(body), 'a password field');
  const cf2 = fakeCloudflare();
  const empty = await (await call(get('/add'), makeEnv(), access(), cf2)).text();
  assert(empty.includes('No database is connected yet') && !empty.includes('<select id="database"'), 'no-database text missing');
});

await ok('Site Health: the Hyperdrive rows are optional, so a blog-only owner still reads Everything is ready', async () => {
  const cf = fakeCloudflare({ hyperdriveStatus: 403 });
  const body = await (await call(get('/health'), makeEnv(), access(), cf)).text();
  assert(body.includes('For a store</span>') && body.includes('You can add a blog. Before you add a store') && !/optional/i.test(body.replace(/badge optional|\.badge\.optional/g, '')), 'store rows block a blog, or read as optional');
  const cf2 = fakeCloudflare({ hyperdrive: { [HD]: hdConfig() } });
  const body2 = await (await call(get('/health'), makeEnv({ BUNDLES: bucket(aBundle()) }), access(), cf2)).text();
  assert(!body2.includes('For a store</span>') && body2.includes('Everything is ready'), 'rows not done when they should be');
});

await ok('the bundle download: the a. bundle is fetched only with its pin, checked, and written under bundles/a/<version>/', async () => {
  const mk = async (prefix) => {
    const mods = [{ name: 'index-a-lean.js', bytes: new TextEncoder().encode('export default {}') }];
    const manifest = await buildManifest(mods.map((m) => ({ name: m.name, bytes: m.bytes })), { version: '0.1.0', gitSha: 'c'.repeat(40), buildId: 'x-a-wooprimed', wrangler: '4', wordpress: '6', woocommerce: '9', compatibilityDate: '2026-07-01', mainModule: 'index-a-lean.js' });
    return { mods, bytes: new TextEncoder().encode(JSON.stringify(manifest)) };
  };
  const b = await mk(''); const a = await mk('a.');
  const files = new Map([['manifest.json', b.bytes], ['index-a-lean.js', b.mods[0].bytes], ['a.manifest.json', a.bytes], ['a.index-a-lean.js', a.mods[0].bytes]]);
  const fetchImpl = async (url) => { const n = String(url).split('/').pop(); return files.has(n) ? new Response(files.get(n)) : new Response('no', { status: 404 }); };
  const { installBundle } = await import('../bundle.mjs');
  const env = makeEnv({ BUNDLES: bucket(), BUNDLE_MANIFEST_SHA256: await sha256Hex(b.bytes) });
  const r1 = await installBundle(env, { fetchImpl });
  assert(r1.ok && !r1.storeModules && ![...env.BUNDLES.store.keys()].some((k) => k.startsWith('bundles/a/')), 'a bundle fetched with no pin');
  const env2 = makeEnv({ BUNDLES: bucket(), BUNDLE_MANIFEST_SHA256: await sha256Hex(b.bytes), A_BUNDLE_MANIFEST_SHA256: await sha256Hex(a.bytes) });
  const r2 = await installBundle(env2, { fetchImpl });
  assert(r2.storeModules === 1 && env2.BUNDLES.store.has('bundles/a/v0.1.0/index-a-lean.js') && env2.BUNDLES.store.has('bundles/a/v0.1.0/manifest.json'), JSON.stringify(r2));
  const env3 = makeEnv({ BUNDLES: bucket(), BUNDLE_MANIFEST_SHA256: await sha256Hex(b.bytes), A_BUNDLE_MANIFEST_SHA256: 'b'.repeat(64) });
  let msg = '';
  try { await installBundle(env3, { fetchImpl }); } catch (e) { msg = e.message; }
  assert(/a\.manifest\.json sha256 .* not the pinned/.test(msg) && !env3.BUNDLES.store.size, `wrong pin: ${msg} ${env3.BUNDLES.store.size}`);
});

await ok('#4548 the add form recommends and preselects the MySQL store; the built-in database is never preselected for a store', async () => {
  const cf = fakeCloudflare();
  const body = await (await call(get('/add'), makeEnv(), access(), cf)).text();
  const radios = [...body.matchAll(/<input type="radio" name="tier" value="(\w+)"( checked)?>([^<]*)<\/label>\s*<p class="([^"]*)">([\s\S]*?)<\/p>/g)]
    .map((m) => ({ value: m[1], checked: !!m[2], label: m[3], help: m[5] }));
  const mysql = radios.find((r) => r.value === 'a'); const builtIn = radios.find((r) => r.value === 'wp');
  assert(mysql && builtIn && radios.length === 2, `tier radios: ${JSON.stringify(radios)}`);
  assert(mysql.checked && !builtIn.checked, 'the built-in database is preselected for a store');
  assert(/recommended/.test(mysql.label) && !/recommended/.test(builtIn.label), 'the recommendation is on the wrong store type');
  assert(/Experimental and unsupported for a store/.test(builtIn.help) && /second order and a second payment/.test(builtIn.help) && /docs\/guide\/limits\.md/.test(builtIn.help), `built-in warning: ${builtIn.help}`);
  assert(!/name="busy"|Good for most stores|A standard store is right|Start with a standard store/.test(body + JS), 'old advice is still on the page');
});

// Runs the page script with a small form, so the request it sends is read from the script itself.
function addFormRun({ store, tier, database }) {
  const nodes = new Map();
  const node = () => ({ value: '', checked: false, hidden: false, disabled: false, textContent: '', listeners: {}, p: { textContent: '' },
    addEventListener(type, fn) { this.listeners[type] = fn; }, setAttribute() {}, getAttribute: () => null, querySelector() { return this.p; } });
  const el = (id) => { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); };
  const posted = [];
  el('add-site').getAttribute = (a) => (a === 'data-rule' ? JSON.stringify(reservedRule()) : a === 'data-subdomain' ? 'acme' : null);
  el('add-site').querySelector = () => ({ value: tier });
  el('add-site').querySelectorAll = () => [];
  el('name').value = 'myshop'; el('store').checked = store;
  if (database) el('database').value = database;
  vm.runInNewContext(JS, { window: {}, fetch: (url, init) => { posted.push(JSON.parse(init.body)); return new Promise(() => {}); },
    document: { getElementById: (id) => (id === 'database' && !database ? null : id === 'db-connect' || id === 'get-files' ? null : el(id)) } });
  el('add-site').listeners.submit({ preventDefault() {} });
  return { posted, error: el('error').p.textContent, el };
}

await ok('#4548 the page script always sends the tier, and a MySQL store with no database makes nothing', async () => {
  const none = addFormRun({ store: true, tier: 'a' });
  assert(!none.posted.length && /Connect a database/.test(none.error) && none.el('row-db').hidden === false, `no database: ${JSON.stringify(none.posted)} ${none.error}`);
  const sent = (o) => JSON.stringify(addFormRun(o).posted);
  assert(sent({ store: true, tier: 'a', database: HD }) === JSON.stringify([{ name: 'myshop', store: true, tier: 'a', database: HD }]), sent({ store: true, tier: 'a', database: HD }));
  assert(sent({ store: true, tier: 'wp' }) === JSON.stringify([{ name: 'myshop', store: true, tier: 'wp' }]), sent({ store: true, tier: 'wp' }));
  assert(sent({ store: false, tier: 'a' }) === JSON.stringify([{ name: 'myshop', store: false, tier: 'wp' }]), sent({ store: false, tier: 'a' }));
});

await ok('#4551 a MySQL store with no store files is refused before anything is made; with them it goes through; a blog does not need them', async () => {
  const noStoreFiles = { 'bundles/b-dosql/v0.1.0/index.js': 'export default { fetch(){} }', 'bundles/b-dosql/v0.1.0/manifest.json': '{}' };
  for (const [pin, want] of [['', /set A_BUNDLE_MANIFEST_SHA256/], ['a'.repeat(64), /select Get WordPress files/]]) {
    const { cf, env } = await connectedEnv();
    env.BUNDLES = bucket(noStoreFiles); env.A_BUNDLE_MANIFEST_SHA256 = pin;
    const before = cf.calls.length;
    const res = await call(post('/api/sites', { name: 'myshop', store: true, tier: 'a', database: HD }), env, access(), cf);
    const r = await res.json();
    assert(res.status === 400 && /nothing was made/.test(r.error) && want.test(r.error), `pin ${pin.length}: ${res.status} ${r.error}`);
    const writes = cf.calls.slice(before).filter((c) => c.method !== 'GET' && !(c.method === 'POST' && c.path.endsWith('/storage/kv/namespaces')));
    assert(!writes.length && !cf.nsScripts.has('site-myshop'), `something was made: ${JSON.stringify(writes)}`);
    const blog = await call(post('/api/sites', { name: 'blog', store: false, tier: 'wp' }), env, access(), cf);
    assert(blog.status === 200 && (await blog.json()).ok, `blog ${blog.status}`);
  }
  const { cf, env } = await connectedEnv();
  const res = await call(post('/api/sites', { name: 'myshop', store: true, tier: 'a', database: HD }), env, access(), cf);
  const r = await res.json();
  assert(res.status === 200 && r.ok && r.tier === 'a', `with files: ${res.status} ${JSON.stringify(r)}`);
});

await ok('#4556 Site Health allows a pinned download to be repeated after a legacy partial download', async () => {
  const cf = fakeCloudflare();
  const env = makeEnv({ BUNDLE_MANIFEST_SHA256: 'a'.repeat(64) });
  const page = await (await call(get('/health'), env, access(), cf)).text();
  assert(page.includes('Get WordPress files again') && page.split('id="get-files"').length === 2, 'no single retry action');
  env.A_BUNDLE_MANIFEST_SHA256 = 'b'.repeat(64);
  const missing = await (await call(get('/health'), env, access(), cf)).text();
  assert(missing.split('id="get-files"').length === 2, 'duplicate download buttons');
});

await ok('#4551 Site Health offers Get WordPress files when only the store files are missing', async () => {
  const cf = fakeCloudflare();
  // #4554: with no store pin a download gets no store files, so that row has no button and names the setting.
  const none = await (await call(get('/health'), makeEnv(), access(), cf)).text();
  assert(!none.includes('id="get-files"') && none.includes('A_BUNDLE_MANIFEST_SHA256 is not set'), 'a button with no pin, or the setting is not named');
  const pinned = await (await call(get('/health'), makeEnv({ A_BUNDLE_MANIFEST_SHA256: 'a'.repeat(64) }), access(), cf)).text();
  assert((pinned.match(/id="get-files"/g) || []).length === 1, 'no button for the missing store files');
});

// ---- the core change: a workers.dev base ---------------------------------------
await ok('deriveTarget: a workers.dev base gives wp-<name>.<sub>.workers.dev and no zone; a bad subdomain throws', async () => {
  const env = { WFP_KV_ID: 'kv', WFP_BASES: JSON.stringify({ 'workers.dev': { workersDev: true, subdomain: 'acme' } }) };
  const t = deriveTarget(env, { kind: 'wp', name: 'blog', domain: 'workers.dev' });
  assert(t.hostname === 'wp-blog.acme.workers.dev' && t.workersDev === true && !t.saasZoneId && t.script === 'site-blog', JSON.stringify(t));
  let threw = false;
  try { deriveTarget({ ...env, WFP_BASES: JSON.stringify({ 'workers.dev': { workersDev: true, subdomain: 'a.b' } }) }, { kind: 'wp', name: 'blog', domain: 'workers.dev' }); } catch { threw = true; }
  assert(threw, 'a dotted subdomain was accepted');
});

// ---- psi1205 #1709: PlanetScale is a provider; the mode is derived on the server ---------------------------
const siteVars = (cf, script) => {
  const site = cf.calls.find((c) => c.method === 'PUT' && c.path.endsWith(`/scripts/${script}`));
  assert(site, `no upload of ${script}`);
  return Object.fromEntries(site.metadata.bindings.filter((b) => b.type === 'plain_text').map((b) => [b.name, b.text]));
};
const psOrigin = (host, database) => ({ scheme: 'mysql', host, port: 3306, database, user: 'u', planted: SECRET_HD });
// second: a second PlanetScale database (another database name). secondOf: a second Hyperdrive configuration for the
// SAME database, with the given host spelling (default: the same host).
async function psEnv({ second = false, secondOf = '', over = {} } = {}) {
  const hyperdrive = { [HD]: psConfig(), ...(second ? { [HD2]: psConfig({ id: HD2, name: 'shopdb2', origin: psOrigin(PS_HOST, 'shop2') }) } : {}), ...(secondOf ? { [HD2]: psConfig({ id: HD2, name: 'shopdb2', origin: psOrigin(secondOf, 'shop') }) } : {}) };
  const cf = fakeCloudflare({ hyperdrive, ...over });
  const env = makeEnv({ BUNDLES: bucket(aBundle()) });
  for (const id of second || secondOf ? [HD, HD2] : [HD]) {
    const c = await (await connect(env, cf, { hyperdriveId: id, provider: 'planetscale', region: 'aws:us-east-1' })).json();
    assert(c.ok && c.database.provider === 'planetscale', `connect: ${JSON.stringify(c)}`);
  }
  return { cf, env };
}

await ok('#1709 a PlanetScale store gets HYPERDRIVE_SQL_MODE from the stored provider and the versions flag OFF; a body that types a mode or a provider changes nothing', async () => {
  const { cf, env } = await psEnv();
  const res = await call(post('/api/sites', { name: 'psshop', tier: 'a', database: HD, hyperdriveSqlMode: 'ANSI', provider: 'azure', sqlMode: 'ANSI_QUOTES', HYPERDRIVE_SQL_MODE: 'ANSI' }), env, access(), cf);
  const r = await res.json();
  assert(res.status === 200 && r.ok, `${res.status} ${JSON.stringify(r)}`);
  const vars = siteVars(cf, 'site-psshop');
  assert(vars.HYPERDRIVE_SQL_MODE === WP_SQL_MODE && WP_SQL_MODE === 'ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION', `mode ${vars.HYPERDRIVE_SQL_MODE}`);
  assert(!('OBJECT_CACHE_VERSIONS' in vars), `versions flag present: ${vars.OBJECT_CACHE_VERSIONS}`);
  assert(JSON.stringify(vars).indexOf('ANSI') === -1, 'a typed mode reached the site');
});

await ok('#1709 control: an Azure store gets the default sql_mode (#4514) and the versions flag on; the page has no sql_mode field', async () => {
  const { cf, env } = await connectedEnv();
  const res = await call(post('/api/sites', { name: 'azshop', tier: 'a', database: HD }), env, access(), cf);
  assert(res.status === 200, `${res.status}`);
  const vars = siteVars(cf, 'site-azshop');
  assert(vars.HYPERDRIVE_SQL_MODE === WP_SQL_MODE && vars.OBJECT_CACHE_VERSIONS === 'on', JSON.stringify(vars));
  for (const path of ['/add', '/databases']) {
    const page = await (await call(get(path), env, access(), cf)).text();
    assert(!/<(input|select|textarea)[^>]*(sql_?mode|HYPERDRIVE_SQL)/i.test(page), `${path} has a sql_mode field`);
    assert(!/<(input|select|textarea)[^>]*name="(mode|sqlMode)"/i.test(page), `${path} has a mode field`);
  }
});

await ok('#1709 a SECOND store on a PlanetScale database is refused, nothing is made; a re-add of the same store, a second PlanetScale database, and a second store on Azure still work', async () => {
  const { cf, env } = await psEnv({ second: true });
  const first = await call(post('/api/sites', { name: 'one', tier: 'a', database: HD }), env, access(), cf);
  assert(first.status === 200, `first ${first.status}`);
  const before = cf.calls.length;
  const res = await call(post('/api/sites', { name: 'two', tier: 'a', database: HD }), env, access(), cf);
  const t = await res.json();
  assert(res.status === 400 && /already holds a store \(wp-one\.acme\.workers\.dev\)/.test(t.error) && /read each other's tables/.test(t.error), `${res.status} ${t.error}`);
  const writes = cf.calls.slice(before).filter((c) => c.method !== 'GET' && !(c.method === 'POST' && c.path.endsWith('/storage/kv/namespaces')));
  assert(!writes.length, `something was made ${JSON.stringify(writes.map((c) => c.method + c.path))}`);
  const again = await call(post('/api/sites', { name: 'one', tier: 'a', database: HD }), env, access(), cf);
  assert(again.status === 200 && (await again.json()).existing === true, 're-add of the same store was refused');
  const other = await call(post('/api/sites', { name: 'two', tier: 'a', database: HD2 }), env, access(), cf);
  assert(other.status === 200, `second database ${other.status}`);
  const az = await connectedEnv();
  assert((await call(post('/api/sites', { name: 'a1', tier: 'a', database: HD }), az.env, access(), az.cf)).status === 200, 'azure a1');
  assert((await call(post('/api/sites', { name: 'a2', tier: 'a', database: HD }), az.env, access(), az.cf)).status === 200, 'azure shares one database');
});

await ok('#1709 a stored provider that is not in the fixed set is refused at add (never defaulted), and a stored PlanetScale record whose host is not PlanetScale is refused', async () => {
  for (const [label, patch, re] of [
    ['constructor', { provider: 'constructor' }, /Connect this database again/],
    ['__proto__', { provider: '__proto__' }, /Connect this database again/],
    ['array', { provider: ['azure'] }, /Connect this database again/],
    ['missing', { provider: undefined }, /Connect this database again/],
    ['planetscale on a non-PlanetScale host', { provider: 'planetscale' }, /does not match the database server name/],
  ]) {
    const { cf, env } = await connectedEnv();
    const key = [...cf.kv.keys()].find((k) => k.endsWith(`/_db/${HD}`));
    cf.kv.set(key, JSON.stringify({ ...JSON.parse(cf.kv.get(key)), ...patch }));
    const before = cf.calls.length;
    const res = await call(post('/api/sites', { name: 'bad', tier: 'a', database: HD }), env, access(), cf);
    const t = await res.json();
    assert(res.status === 400 && re.test(t.error), `${label}: ${res.status} ${t.error}`);
    const writes = cf.calls.slice(before).filter((c) => c.method !== 'GET' && !(c.method === 'POST' && c.path.endsWith('/storage/kv/namespaces')));
    assert(!writes.length, `${label}: something was made`);
  }
});

await ok('#1709 the screens: no provider is pre-checked or recommended, PlanetScale is labelled with its trade-off, and the direct host and region are shown; the label is escaped; no password field', async () => {
  const { cf, env } = await psEnv();
  const key = [...cf.kv.keys()].find((k) => k.endsWith(`/_db/${HD}`));
  const rec = JSON.parse(cf.kv.get(key));
  const page = await (await call(get('/databases'), env, access(), cf)).text();
  assert(!/name="provider"[^>]*\schecked/.test(page), 'a provider radio is pre-checked (#2301)');
  assert(!/name="provider"[^>]*>[^<]*recommended/i.test(page), 'a provider label says recommended (#2301)');
  assert(!/recommend\w*[^.]{0,80}PlanetScale/i.test(page), 'the help recommends PlanetScale (#2301)');
  assert((page.match(/name="provider"[^>]*\srequired/g) || []).length === 3, 'the provider field is not required on all three radios');
  assert(/value="planetscale"[^>]*> PlanetScale \(one Cloudflare bill, but slower\)/.test(page), 'the PlanetScale label does not carry the trade-off');
  assert(/about twice the queries/.test(page) && /#2083/.test(page), 'the help does not name the PlanetScale cause');
  assert(!/prov \? prov.value : 'planetscale'/.test(page), 'the form script still defaults to PlanetScale');
  for (const s of ['us-east.connect.psdb.cloud', 'aws:us-east-1', 'one database for each store']) assert(page.includes(s), `missing ${s}`);
  assert(/<td class="hide-sm">PlanetScale<\/td>/.test(page), 'the list does not say PlanetScale');
  assert(!/type="password"/.test(page), 'a password field');
  // A hostile stored host and provider are escaped or fall back to a fixed label.
  cf.kv.set(key, JSON.stringify({ ...rec, host: '<img src=x onerror=alert(1)>', provider: '<b>x</b>' }));
  const bad = await (await call(get('/databases'), env, access(), cf)).text();
  assert(!bad.includes('<img src=x') && bad.includes('&lt;img src=x') && !bad.includes('<b>x</b>') && bad.includes('Another MySQL 8'), 'unescaped or unfixed label');
});

// ---- psi1205 #1709 review: host spelling, the second-store rule by database, paging, esc, key sets -----------
const noWrites = (cf, before) => cf.calls.slice(before).filter((c) => c.method !== 'GET' && !(c.method === 'POST' && c.path.endsWith('/storage/kv/namespaces')));
const SPELLINGS = ['US-EAST.CONNECT.PSDB.CLOUD', 'us-east.connect.PSDB.cloud', 'us-east.connect.psdb.cloud.', 'us-east.connect.psdb.cloud ', ' us-east.connect.psdb.cloud'];
const MALFORMED = ['ｕs-east.connect.psdb.cloud', 'us-east.connect.psdb.cloud..', 'us-east .connect.psdb.cloud', 'us-east.connect.psdb.cloud:3306', 'https://us-east.connect.psdb.cloud', 'us-east.connect.psdb.cloud​', 'us_east.connect.psdb.cloud'];

await ok('#1753 connect: a PlanetScale host in another spelling (capitals, trailing dot, space) is PlanetScale: azure and mysql are refused, planetscale is stored; nothing leaks', async () => {
  for (const h of SPELLINGS) {
    for (const provider of ['azure', 'mysql']) {
      const cf = fakeCloudflare({ hyperdrive: { [HD]: psConfig({ origin: psOrigin(h, 'shop') }) } });
      const env = makeEnv({ BUNDLES: bucket(aBundle()) });
      const before = cf.calls.length;
      const res = await connect(env, cf, { hyperdriveId: HD, provider, region: 'aws:us-east-1' });
      const t = await res.json();
      assert(res.status === 400 && /does not match the database server name/.test(t.error), `${JSON.stringify(h)} ${provider}: ${res.status} ${t.error}`);
      assert(!noWrites(cf, before).length && ![...cf.kv.keys()].some((k) => k.includes('/_db/')), `${JSON.stringify(h)} ${provider}: stored`);
    }
    const cf = fakeCloudflare({ hyperdrive: { [HD]: psConfig({ origin: psOrigin(h, 'shop') }) } });
    const env = makeEnv({ BUNDLES: bucket(aBundle()) });
    const res = await connect(env, cf, { hyperdriveId: HD, provider: 'planetscale', region: 'aws:us-east-1' });
    assert(res.status === 200, `${JSON.stringify(h)} planetscale: ${res.status}`);
  }
});

await ok('#1753 connect and add: a malformed host is a refusal in plain words (400, no host echoed, nothing stored), for every provider', async () => {
  for (const h of MALFORMED) {
    for (const provider of ['planetscale', 'azure', 'mysql']) {
      const cf = fakeCloudflare({ hyperdrive: { [HD]: psConfig({ origin: psOrigin(h, 'shop') }) } });
      const env = makeEnv({ BUNDLES: bucket(aBundle()) });
      const res = await connect(env, cf, { hyperdriveId: HD, provider, region: 'aws:us-east-1' });
      const raw = await res.text();
      assert(res.status === 400 && /not in a plain form/.test(raw), `${JSON.stringify(h)} ${provider}: ${res.status} ${raw}`);
      assert(!raw.includes('psdb') && !raw.includes('us-east') && !/stack|TypeError|Error:/.test(raw), `${JSON.stringify(h)}: host or internals echoed ${raw}`);
      assert(![...cf.kv.keys()].some((k) => k.includes('/_db/')), `${JSON.stringify(h)} ${provider}: stored`);
    }
  }
  // At add: the record was connected on a plain host, then the configuration changed to a malformed one.
  const { cf, env } = await psEnv();
  for (const h of MALFORMED) {
    const key = [...cf.kv.keys()].find((k) => k.endsWith(`/_db/${HD}`));
    const rec = JSON.parse(cf.kv.get(key));
    cf.setHyperdrive(HD, psConfig({ origin: psOrigin(h, 'shop') }));
    const before = cf.calls.length;
    const res = await call(post('/api/sites', { name: 'drift', tier: 'a', database: HD }), env, access(), cf);
    const raw = await res.text();
    assert(res.status === 400 && /not in a plain form/.test(raw), `${JSON.stringify(h)} at add: ${res.status} ${raw}`);
    assert(!raw.includes('psdb') && !raw.includes('us-east'), `${JSON.stringify(h)}: host echoed`);
    assert(!noWrites(cf, before).length, `${JSON.stringify(h)}: something was made`);
    cf.kv.set(key, JSON.stringify(rec));
  }
});

await ok('#1753 add: a stored azure or mysql record whose host is now a PlanetScale spelling is refused at add with zero writes', async () => {
  for (const h of SPELLINGS) {
    for (const provider of ['azure', 'mysql']) {
      const { cf, env } = await connectedEnv();
      const key = [...cf.kv.keys()].find((k) => k.endsWith(`/_db/${HD}`));
      cf.kv.set(key, JSON.stringify({ ...JSON.parse(cf.kv.get(key)), provider, host: h }));
      cf.setHyperdrive(HD, hdConfig({ origin: psOrigin(h, 'wp') }));
      const before = cf.calls.length;
      const res = await call(post('/api/sites', { name: 'spell', tier: 'a', database: HD }), env, access(), cf);
      const t = await res.json();
      assert(res.status === 400 && /does not match the database server name/.test(t.error), `${JSON.stringify(h)} ${provider}: ${res.status} ${t.error}`);
      assert(!noWrites(cf, before).length, `${JSON.stringify(h)} ${provider}: something was made`);
    }
  }
});

await ok('#1709 the second-store rule is by database: two Hyperdrive ids on one host and database name are refused (any host spelling); the same host with another database name is allowed', async () => {
  for (const spelling of [PS_HOST, 'US-EAST.connect.psdb.cloud.']) {
    const { cf, env } = await psEnv({ secondOf: spelling });
    const first = await call(post('/api/sites', { name: 'one', tier: 'a', database: HD }), env, access(), cf);
    assert(first.status === 200, `first ${first.status}`);
    const before = cf.calls.length;
    const res = await call(post('/api/sites', { name: 'two', tier: 'a', database: HD2 }), env, access(), cf);
    const t = await res.json();
    assert(res.status === 400 && /already holds a store \(wp-one\.acme\.workers\.dev\)/.test(t.error), `${JSON.stringify(spelling)}: ${res.status} ${t.error}`);
    assert(!noWrites(cf, before).length, 'something was made');
    assert(!t.error.includes(HD) && !t.error.includes(HD2) && !t.error.includes('shop'), 'ids or database name in the text');
  }
  const { cf, env } = await psEnv({ second: true });
  assert((await call(post('/api/sites', { name: 'one', tier: 'a', database: HD }), env, access(), cf)).status === 200, 'first');
  assert((await call(post('/api/sites', { name: 'two', tier: 'a', database: HD2 }), env, access(), cf)).status === 200, 'same host, another database name was refused');
});

await ok('#1709 the second-store rule and the lists read every KV page (a store past the first page is still counted)', async () => {
  const { cf, env } = await psEnv({ second: true, over: { kvPage: 1 } });
  assert((await call(post('/api/sites', { name: 'one', tier: 'a', database: HD }), env, access(), cf)).status === 200, 'first');
  // Many unrelated sites, so the store is past page one.
  const kvId = [...cf.kv.keys()][0].split('/')[0];
  for (let i = 0; i < 5; i++) cf.kv.set(`${kvId}/aaa-${i}.example.com`, JSON.stringify({ script: `x${i}` }));
  const res = await call(post('/api/sites', { name: 'again', tier: 'a', database: HD }), env, access(), cf);
  const t = await res.json();
  assert(res.status === 400 && /already holds a store/.test(t.error), `${res.status} ${t.error}`);
  const page = await (await call(get('/databases'), env, access(), cf)).text();
  assert(page.includes(HD) && page.includes(HD2), 'a paged database list lost a record');
});

await ok('#1709 databasesScreen escapes the provider label and the host (a direct call, no fallback in front of it)', async () => {
  const { databasesScreen } = await import('../ui.mjs');
  const html = databasesScreen([{ id: HD, name: 'n', host: '<i>h</i>', database: 'd', provider: '<b>x</b>', region: '' }], {});
  assert(!html.includes('<b>x</b>') && !html.includes('<i>h</i>') && html.includes('&lt;i&gt;h'), 'unescaped');
  const html2 = databasesScreen([{ id: HD, name: 'n', host: 'h', database: 'd', provider: 'planetscale', region: '' }], {});
  assert(html2.includes('>PlanetScale<'), 'label missing');
});

await ok('PROVIDERS and CAPS_PROVIDER name the same providers, and each maps to a provider the caps table knows', async () => {
  const { PROVIDERS, CAPS_PROVIDER } = await import('../sites.mjs');
  const { providerCaps } = await import('../vendor/provision/provider-caps.mjs');
  assert(JSON.stringify(Object.keys(PROVIDERS).sort()) === JSON.stringify(Object.keys(CAPS_PROVIDER).sort()), 'key sets differ');
  for (const v of Object.values(CAPS_PROVIDER)) assert(providerCaps(v), `${v} not in the caps table`);
});

// ---- pagefeather#1767: the post-install check on the Add Site result ----------------
await ok('1767: a store (standard) passes the check: reply has check, the check is WooCommerce-aware, no token in the reply', async () => {
  const cf = fakeCloudflare(); const w = siteWorld('good');
  const r = await (await call(post('/api/sites', { name: 'myshop', store: true }), makeEnv(), access(), cf, w)).json();
  assert(r.ok && r.check && r.check.passed === true, JSON.stringify(r.check));
  assert(r.check.items.every((i) => Object.keys(i).sort().join() === 'detail,status'), 'item shape');
  assert(w.seen.urls.every((u) => u.startsWith('https://wp-myshop.acme.workers.dev/')), `urls ${w.seen.urls}`);
  assert(w.seen.urls.some((u) => u.includes('/shop/')) && w.seen.urls.some((u) => u.includes('/product/hat/')), 'no /shop/ or product request for a store');
  const tok = [...w.seen.tokens][0];
  assert(w.seen.tokens.size === 1 && tok.length >= 16 && !JSON.stringify(r).includes(tok), 'token in the reply');
});
await ok('1767: a blog is checked without the WooCommerce probes', async () => {
  const cf = fakeCloudflare(); const w = siteWorld('good');
  const r = await (await call(post('/api/sites', { name: 'blog' }), makeEnv(), access(), cf, w)).json();
  assert(r.ok && r.check && r.check.passed === true, JSON.stringify(r.check));
  assert(!w.seen.urls.some((u) => u.includes('wc/store') || u.includes('/shop/')), 'a blog was probed as a store');
});
await ok('1767: a failing world (x-d1-failures 1): FAILED, the site STAYS, no first-failure SQL or token in the reply', async () => {
  const cf = fakeCloudflare(); const w = siteWorld('failures');
  const res = await call(post('/api/sites', { name: 'blog' }), makeEnv(), access(), cf, w);
  const r = await res.json(); const text = JSON.stringify(r);
  assert(res.status === 200 && r.ok === true && r.installed === true, 'the add did not stand');
  assert(r.check.passed === false && r.check.items.some((i) => i.status === 'FAIL' && /x-d1-failures is 1/.test(i.detail)), JSON.stringify(r.check));
  assert(!text.includes('PRIVATE-SITE-DATA') && !text.includes('secret_row_data') && !text.includes([...w.seen.tokens][0]), 'withheld text or token leaked');
  assert([...cf.kv].some(([k]) => k.endsWith('/wp-blog.acme.workers.dev')), 'the site entry was removed');
  assert(!cf.calls.some((c) => c.method === 'DELETE'), 'a failed check undid something');
});
await ok('1767: no cache HIT is FAILED, still 200', async () => {
  const cf = fakeCloudflare();
  const r = await (await call(post('/api/sites', { name: 'blog' }), makeEnv(), access(), cf, siteWorld('nohit'))).json();
  assert(r.ok && r.check.passed === false && r.check.items.some((i) => /not a HIT/.test(i.detail)), JSON.stringify(r.check));
});
await ok('1784: the manager add: no-site for 45 s then 200 passes; no-site past the bound is check.pending, never FAILED; the site stays', async () => {
  const realNow = Date.now; let clock = realNow(); const slept = [];
  const saved = { waitMs: POST_CHECK.waitMs, sleep: POST_CHECK.sleep };
  const mk = (ms) => {
    const t0 = clock; const w = siteWorld('good');
    return { seen: w.seen, fetchImpl: async (url, init) => (clock - t0 < ms ? new Response('No site at this address.', { status: 404, headers: { 'x-wfp-error': 'no-site' } }) : w.fetchImpl(url, init)) };
  };
  Date.now = () => clock; POST_CHECK.waitMs = 30000; POST_CHECK.sleep = async (ms) => { slept.push(ms); clock += ms; };
  try {
    const cf = fakeCloudflare();
    const r = await (await call(post('/api/sites', { name: 'blog' }), makeEnv(), access(), cf, mk(45000))).json();
    assert(r.ok && r.check.passed === true && !r.check.pending && slept.length >= 15, JSON.stringify(r.check));
    slept.length = 0;
    const cf2 = fakeCloudflare(); const w2 = mk(10 ** 9);
    const r2 = await (await call(post('/api/sites', { name: 'blog' }), makeEnv(), access(), cf2, w2)).json();
    assert(r2.ok && r2.installed === true && r2.check.passed === false && r2.check.pending === true && r2.check.items.every((i) => i.status === 'PENDING'), JSON.stringify(r2.check));
    assert(slept.reduce((a, b) => a + b, 0) >= 75000 && w2.seen.tokens.size === 0, 'bound or token');
    assert([...cf2.kv].some(([k]) => k.endsWith('/wp-blog.acme.workers.dev')) && !cf2.calls.some((c) => c.method === 'DELETE'), 'the site did not stay');
  } finally { Date.now = realNow; POST_CHECK.waitMs = saved.waitMs; if (saved.sleep) POST_CHECK.sleep = saved.sleep; else delete POST_CHECK.sleep; }
});
await ok('1784: the manager add, the 1042 refusal: check.notChecked, no wait, no token sent, the site stays', async () => {
  const cf = fakeCloudflare(); const seen = { urls: [], tokens: 0 };
  const w = { fetchImpl: async (url, init = {}) => { seen.urls.push(String(url)); if ((init.headers || {})['x-spike-token'] !== undefined) seen.tokens++; return new Response('error code: 1042\n', { status: 404 }); } };
  const r = await (await call(post('/api/sites', { name: 'blog' }), makeEnv(), access(), cf, w)).json();
  assert(r.ok && r.installed === true && r.check.passed === false && r.check.notChecked === true && r.check.items.length === 1 && r.check.items[0].status === 'NOTCHECKED', JSON.stringify(r.check));
  assert(seen.urls.length === 1 && seen.tokens === 0, 'a second probe or the token went out');
  assert([...cf.kv].some(([k]) => k.endsWith('/wp-blog.acme.workers.dev')) && !cf.calls.some((c) => c.method === 'DELETE'), 'the site did not stay');
});
await ok('1784: the Add Site screen script has its own text for a pending check (not FAILED)', async () => {
  assert(JS.includes('r.check.notChecked') && JS.includes('Site check: not checked'), 'ui text missing');
  assert(JS.includes('r.check.pending') && JS.includes('Site check: not reachable yet'), 'ui text missing');
});
await ok('1767: a re-add of an existing site is not checked (no token to judge it with)', async () => {
  const cf = fakeCloudflare(); const env = makeEnv();
  await call(post('/api/sites', { name: 'blog' }), env, access(), cf);
  const w = siteWorld('good');
  const r = await (await call(post('/api/sites', { name: 'blog' }), env, access(), cf, w)).json();
  assert(r.ok && r.existing === true && !('check' in r) && w.seen.urls.length === 0, JSON.stringify(r));
});
await ok('1767: the Hyperdrive store passes the check (approach A: /_ocversions read), and a failing world is FAILED with the store kept', async () => {
  const { cf, env } = await connectedEnv(); const w = siteWorld('good');
  const r = await (await call(post('/api/sites', { name: 'big-shop', tier: 'a', database: HD }), env, access(), cf, w)).json();
  assert(r.ok && r.tier === 'a' && r.check && r.check.passed === true, JSON.stringify(r));
  assert(w.seen.urls.some((u) => u.endsWith('/_ocversions')), 'no /_ocversions read for approach A');
  const c2 = await connectedEnv(); const w2 = siteWorld('failures');
  const r2 = await (await call(post('/api/sites', { name: 'big-shop', tier: 'a', database: HD }), c2.env, access(), c2.cf, w2)).json();
  assert(r2.ok && r2.check.passed === false && !JSON.stringify(r2).includes([...w2.seen.tokens][0]) && !JSON.stringify(r2).includes('PRIVATE-SITE-DATA'), JSON.stringify(r2.check));
  assert([...c2.cf.kv].some(([k]) => k.endsWith('/wp-big-shop.acme.workers.dev')), 'the failed-check store was undone');
});
await ok('1767: the Add Site screen script shows the check line, FAILED or passed', async () => {
  // Run the screen's own expression for each check and read which string each branch shows.
  const m = /line\.textContent = ([^\n]*);\n/.exec(JS);
  assert(m, 'the check line expression is not in the script');
  assert(!/\bline\s*\.\s*innerHTML\b/.test(JS), 'the check line must render as text');
  const show = (check) => new Function('r', `return (${m[1]});`)({ check });
  const passedT = show({ passed: true, items: [] }), ncT = show({ passed: false, notChecked: true, items: [] }), pendT = show({ passed: false, pending: true, items: [] }), failT = show({ passed: false, items: [] });
  assert(/^Site check: passed\.$/.test(passedT), `passed shows [${passedT}]`);
  assert(/^Site check: not checked\./.test(ncT) && !/FAILED|not reachable yet|passed/.test(ncT), `notChecked shows [${ncT}]`);
  assert(/^Site check: not reachable yet\./.test(pendT) && !/FAILED|not checked|passed/.test(pendT), `pending shows [${pendT}]`);
  assert(/^Site check: FAILED\./.test(failT) && !/not checked|not reachable|passed/.test(failT), `failed shows [${failT}]`);
  assert(JS.includes('s-check') && JS.includes('Site check: FAILED') && JS.includes('Site check: passed'), 'ui text missing');
});

await ok('1734: Add Site shows each post-install check as text', async () => {
  const block = /if \(r\.check\) \{\n([\s\S]+?)\n        \}\n        if \(note\.length\)/.exec(JS);
  assert(block, 'the screen renders the post-install result');
  const summary = { hidden: true };
  const details = { hidden: true, children: [], replaceChildren() { this.children = []; }, append(item) { this.children.push(item); } };
  const document = {
    getElementById(id) { return { 's-check': summary, 's-check-items': details }[id]; },
    createElement(tag) {
      assert(tag === 'li', 'a check goes in a list item');
      return { set innerHTML(value) { throw new Error('check detail must be rendered as text'); } };
    },
  };
  const show = new Function('r', 'document', block[1]);
  show({ check: { passed: false, items: [
    { status: 'PASS', detail: 'Home page answered' },
    { status: 'FAIL', detail: '<b>Store was not ready</b>' },
  ] } }, document);
  assert(!summary.hidden && /^Site check: FAILED\./.test(summary.textContent), summary.textContent);
  assert(!details.hidden && details.children.map((li) => li.textContent).join('\n') === 'PASS Home page answered\nFAIL <b>Store was not ready</b>', JSON.stringify(details));
  show({ check: { passed: true, items: [] } }, document);
  assert(details.hidden && details.children.length === 0, 'a new result clears old check details');
});

console.log(`cases_run=${run} failed=${failed}`);
process.exit(failed ? 1 : 0);
