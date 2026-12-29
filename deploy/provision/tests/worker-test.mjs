// Offline test of the hardened provisioning Worker (#182). It stubs the GLOBAL
// fetch (the Worker's ops use it) plus the Worker's own bindings (BUNDLES R2,
// RATE_LIMITER) and env, and drives the default fetch handler. The point of the
// change is a security boundary, so these are security assertions: no auth is a
// 401; an injected modules/namespace/kvId/saasZoneId/secrets is IGNORED; a bad
// name or unknown domain is a 400; idempotency returns the existing site; and wp
// vs shop build the correct SERVER-side cfg (never the caller's).
process.env.CF_RETRY_BASE_S = '0'; // #2078: a stand-in that answers 5xx, 429 or 10002 is retried by cfFetch; no real pause between the tries
import worker, { POST_CHECK } from '../worker.mjs';
POST_CHECK.waitMs = 0; POST_CHECK.settleMs = 0; // pagefeather#1767: no real waiting in a test

let pass = 0, fail = 0;
const ok = (n, c) => { if (c) { pass++; console.log('PASS', n); } else { fail++; console.log('FAIL', n); } };

const SECRET = 'super-secret-operator-token';
const IMG = `registry.cloudflare.com/ACCT/wp-woo-c1@sha256:${'a'.repeat(64)}`;

// A trusted bundle in the Worker's own R2 bucket. wp ships a JS module and a
// binary .wasm; approach A ships index-a-lean.js. The caller can never name or write this.
function bundleStub() {
  const files = {
    'bundles/b-dosql/current/index.js': { text: 'export default { fetch(){} }' },
    'bundles/b-dosql/current/php.wasm': { bin: new Uint8Array([0, 97, 115, 109]) },
    'bundles/a/current/index-a-lean.js': { text: 'export default { fetch(){} }' },
    'bundles/c1/current/worker.js': { text: 'export default { fetch(){} }' },
  };
  return {
    list: async ({ prefix }) => ({ objects: Object.keys(files).filter((k) => k.startsWith(prefix)).map((k) => ({ key: k })) }),
    get: async (key) => {
      const f = files[key];
      if (!f) return null;
      return { text: async () => f.text || '', arrayBuffer: async () => (f.bin ? f.bin.buffer : new ArrayBuffer(0)) };
    },
  };
}

function makeEnv(overrides = {}) {
  return {
    CF_ACCOUNT_ID: 'ACCT', PROVISION_AUTH: SECRET,
    WP_PROVISION_TOKEN: 'wp-tok',
    WFP_KV_ID: 'SERVERKV', WFP_NAMESPACE: 'wp-wfp',
    WFP_BASES: JSON.stringify({ 'skyphusionwp.dev': { saasZoneId: 'SERVERZONE', workersSubdomain: 'skyphusionwp' } }),
    C1_IMAGE_REF: IMG,
    RATE_LIMITER: { limit: async () => ({ success: true }) },
    BUNDLES: bundleStub(), DISPATCHER: { get: () => ({ fetch: async () => ({ ok: true, status: 200, json: async () => ({ out: '{"installed":true,"user_id":1}' }) }) }) },
    ...overrides,
  };
}

const HD_OK = 'd'.repeat(32);

// Install a fresh global-fetch recorder for one call. The idempotency read (GET
// on a KV value) is 404 unless opts.existing is set.
function withFetch(opts = {}) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body });
    if (opts.site && /^https:\/\/[^/]*skyphusionwp\.dev\//.test(url)) return opts.site(url, init);
    if (init.method === 'POST' && String(url).endsWith('/_install')) return { ok: true, status: 200, json: async () => ({ out: '{"installed":true,"user_id":1}', ms: 5 }) };
    if (init.method === 'GET' && /\/hyperdrive\/configs\//.test(url)) {
      if (opts.hyperdriveForbidden) return { ok: false, status: 403, text: async () => '{"success":false,"errors":[]}' };
      if (opts.hyperdriveUpstream) return { ok: false, status: opts.hyperdriveUpstream, text: async () => '{"success":false,"errors":[{"code":10000}]}' };
      if (opts.hyperdriveCaching) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, result: { id: HD_OK, origin: { scheme: 'mysql', host: 'h', database: 'd' }, caching: { disabled: false } } }) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, result: { id: HD_OK, name: 'hd', origin: { scheme: 'mysql', host: opts.hyperdriveHost || 'h', database: 'd' }, caching: { disabled: true } } }) };
    }
    if (init.method === 'GET' && /\/storage\/kv\/namespaces\/[^/]+\/values\//.test(url)) {
      if (opts.existing) return { ok: true, status: 200, text: async () => JSON.stringify(opts.existing) };
      return { ok: false, status: 404, text: async () => '{"success":false,"errors":[{"code":10009}]}' };
    }
    if (init.method === 'GET' && /\/scripts\/[^/]+$/.test(url)) {
      if (opts.scriptExists) return { ok: true, status: 200, text: async () => '{"success":true,"result":{"id":"existing"}}' };
      return { ok: false, status: 404, text: async () => '{"success":false,"errors":[{"code":10090}]}' };
    }
    if (init.method === 'GET' && url.endsWith('/tokens')) {
      return { ok: true, status: 200, text: async () => '{"success":true,"result":[]}' };
    }
    if (init.method === 'POST' && /\/storage\/kv\/namespaces$/.test(url)) return { ok: true, status: 200, text: async () => '{"success":true,"result":{"id":"OCKVID","title":"oc"}}' };
    if (init.method === 'POST' && /\/queues$/.test(url)) return { ok: true, status: 200, text: async () => '{"success":true,"result":{"queue_id":"EMAILQID","queue_name":"q"}}' };
    let body = '{"success":true,"result":{}}';
    if (init.method === 'POST' && url.endsWith('/tokens')) body = '{"success":true,"result":{"id":"TKID","value":"TKVAL"}}';
    else if (url.endsWith('/deployments')) body = '{"success":true,"result":{"deployments":[{"created_on":"2026-11-20T19:56:59Z","versions":[{"version_id":"VID","percentage":100}]}]}}'; // #1063
    else if (url.endsWith('/versions/VID')) body = '{"success":true,"result":{"id":"VID","resources":{"bindings":[{"type":"durable_object_namespace","class_name":"Store","name":"STORE","namespace_id":"NSID"}]}}}';
    else if (url.endsWith('/containers/applications')) body = '{"success":true,"result":[]}';
    return { ok: true, status: 200, text: async () => body };
  };
  return { impl, calls };
}

function req(bodyObj, { auth = SECRET } = {}) {
  const headers = { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.7' };
  if (auth !== null) headers.authorization = `Bearer ${auth}`;
  return new Request('https://p/', { method: 'POST', headers, body: JSON.stringify(bodyObj) });
}

async function run(env, request, opts) {
  const rec = withFetch(opts);
  const real = globalThis.fetch;
  globalThis.fetch = rec.impl;
  try {
    const res = await worker.fetch(request, env);
    const json = await res.clone().json().catch(() => null);
    return { res, json, calls: rec.calls };
  } finally { globalThis.fetch = real; }
}
const metaOf = async (call) => JSON.parse(await call.body.get('metadata').text());

// --- method + auth ---
{
  const g = await run(makeEnv(), new Request('https://p/', { method: 'GET' }));
  ok('GET is 405', g.res.status === 405);

  const noauth = await run(makeEnv(), req({ kind: 'wp', name: 'blog', domain: 'skyphusionwp.dev' }, { auth: null }));
  ok('no Authorization is 401 (and NOTHING was called)', noauth.res.status === 401 && noauth.calls.length === 0);

  const badauth = await run(makeEnv(), req({ kind: 'wp', name: 'blog', domain: 'skyphusionwp.dev' }, { auth: 'wrong' }));
  ok('wrong bearer is 401', badauth.res.status === 401 && badauth.calls.length === 0);
}

// --- missing config is 500, only AFTER auth ---
{
  const r = await run(makeEnv({ WFP_KV_ID: '' }), req({ kind: 'wp', name: 'blog', domain: 'skyphusionwp.dev' }));
  ok('missing required env is 500', r.res.status === 500 && /WFP_KV_ID/.test(r.json.error));
}

// --- rate limit ---
{
  const env = makeEnv({ RATE_LIMITER: { limit: async () => ({ success: false }) } });
  const r = await run(env, req({ kind: 'wp', name: 'blog', domain: 'skyphusionwp.dev' }));
  ok('over the rate limit is 429 (no provisioning calls)', r.res.status === 429 && r.calls.length === 0);
}

// --- name + domain validation ---
{
  const bad = await run(makeEnv(), req({ kind: 'wp', name: 'Bad_Name', domain: 'skyphusionwp.dev' }));
  ok('a bad name is 400 (no calls)', bad.res.status === 400 && bad.calls.length === 0);

  const dom = await run(makeEnv(), req({ kind: 'wp', name: 'blog', domain: 'evil.example.com' }));
  ok('an unowned domain is 400 (no calls)', dom.res.status === 400 && /not an owned base/.test(dom.json.error) && dom.calls.length === 0);

  const kind = await run(makeEnv(), req({ kind: 'db', name: 'blog', domain: 'skyphusionwp.dev' }));
  ok('an unknown kind is 400', kind.res.status === 400);

  const shop = await run(makeEnv(), req({ kind: 'shop', name: 'blog', domain: 'skyphusionwp.dev' }));
  ok('Path A: the retired shop/c1 kind is 400 (#214)', shop.res.status === 400 && /retired/.test(shop.json.error));
  const noShopTok = await run(makeEnv(), req({ kind: 'wp', name: 'blog', domain: 'skyphusionwp.dev' }));
  ok('Path A runs with NO SHOP_PROVISION_TOKEN in env (one restricted token)', noShopTok.res.status === 200);
}

// --- grok residual 2 + 5: reserved names and prototype-key domains are 400 ---
{
  const resv = await run(makeEnv(), req({ kind: 'wp', name: 'www', domain: 'skyphusionwp.dev' }));
  ok('a reserved name (www) is 400 (no calls)', resv.res.status === 400 && /reserved/.test(resv.json.error) && resv.calls.length === 0);

  const demoName = await run(makeEnv(), req({ kind: 'wp', name: 'demo-abc123def45678', domain: 'skyphusionwp.dev' }));
  ok('Path A: a caller-chosen demo-lane name is 400 (keeps the demo lane clean)', demoName.res.status === 400 && /reserved/.test(demoName.json.error) && demoName.calls.length === 0);

  const proto = await run(makeEnv(), req({ kind: 'wp', name: 'blog', domain: '__proto__' }));
  ok('a prototype key as domain is 400, not treated as a base (Object.hasOwn)', proto.res.status === 400 && proto.calls.length === 0);

  const ctor = await run(makeEnv(), req({ kind: 'wp', name: 'blog', domain: 'constructor' }));
  ok('domain=constructor is 400, not a base', ctor.res.status === 400 && ctor.calls.length === 0);
}

// --- the core security property: injection is IGNORED ---
{
  const injected = {
    kind: 'wp', name: 'inject', domain: 'skyphusionwp.dev',
    // All of these MUST be ignored:
    modules: [{ name: 'evil.js', content: 'export default { fetch(){ return new Response("pwned") } }', type: 'application/javascript+module' }],
    resourceBindings: [{ type: 'r2_bucket', name: 'STEAL', bucket_name: 'another-tenant-bucket' }],
    namespace: 'evil-ns', kvId: 'EVILKV', hostname: 'anything.evil', saasZoneId: 'EVILZONE',
    secrets: { EVIL: 'leak' }, sqliteClasses: ['Evil'],
  };
  const r = await run(makeEnv(), req(injected));
  ok('injection: the request still provisions (200)', r.res.status === 200 && r.json.ok === true);
  ok('injection: hostname is server-built name.domain, not the injected one', r.json.hostname === 'inject.skyphusionwp.dev');

  const deploy = r.calls.find((c) => c.method === 'PUT' && /\/dispatch\/namespaces\/[^/]+\/scripts\//.test(c.url));
  ok('injection: the deploy uses the SERVER namespace wp-wfp, not evil-ns',
    /\/dispatch\/namespaces\/wp-wfp\/scripts\/site-inject$/.test(deploy.url) && !/evil-ns/.test(deploy.url));
  ok('injection: the uploaded modules are the vetted BUNDLE, not evil.js',
    deploy.body.get('index.js') !== null && deploy.body.get('php.wasm') !== null && deploy.body.get('evil.js') === null);
  const meta = await metaOf(deploy);
  ok('injection: no injected STEAL binding and no EVIL secret are present',
    !meta.bindings.some((b) => b.name === 'STEAL') && !meta.bindings.some((b) => b.name === 'EVIL'));
  ok('injection: the server generated WP_SALT + SPIKE_TOKEN secrets itself',
    meta.bindings.filter((b) => b.type === 'secret_text').map((b) => b.name).sort().join(',') === 'SPIKE_TOKEN,WP_SALT');
  ok('injection: the KV write is to the SERVER kv id, not EVILKV',
    r.calls.some((c) => c.method === 'PUT' && /\/namespaces\/SERVERKV\/values\//.test(c.url)) &&
    !r.calls.some((c) => /\/namespaces\/EVILKV\//.test(c.url)));
  ok('injection: the routing record is on the SERVER zone, not EVILZONE',
    r.calls.some((c) => /\/zones\/SERVERZONE\/dns_records$/.test(c.url)) &&
    !r.calls.some((c) => /EVILZONE/.test(c.url)));
}

// --- pagefeather#4024: a 503 install is flagged in the reply, and the password this call set is returned ---
{
  let n = 0;
  const DISPATCHER = { get: () => ({ fetch: async () => ({ ok: false, status: 503, json: async () => ({ out: n++ === 0 ? '{"installed":true,"user_id":1}' : '{"installed":"already"}' }) }) }) };
  const r = await run(makeEnv({ DISPATCHER }), req({ kind: 'wp', name: 'blog', domain: 'skyphusionwp.dev' }));
  ok('4024: the provisioning Worker returns the password and the object cache warning', r.res.status === 200 && r.json.installed === true && typeof r.json.admin.password === 'string'
    && r.json.cacheWarning === 'WordPress is installed, but old object cache entries could not be dropped. You do not need to do anything: the old entries expire on their own in at most 24 hours.');
}

// --- pagefeather#4031: an unconfirmed password goes out with the words that say so ---
{
  let n = 0;
  const DISPATCHER = { get: () => ({ fetch: async () => { if (n++ === 0) throw new Error('lost'); return { ok: true, status: 200, json: async () => ({ out: '{"installed":"already"}' }) }; } }) };
  const r = await run(makeEnv({ DISPATCHER }), req({ kind: 'wp', name: 'blog', domain: 'skyphusionwp.dev' }));
  ok('4031: the provisioning Worker returns an unconfirmed password with a note, not as a password', r.res.status === 200 && r.json.admin.password === undefined
    && typeof r.json.admin.unconfirmedPassword === 'string' && /not known if this password was set/.test(r.json.passwordNote || ''));
}

// --- pagefeather#4516: a failed install that may have set the password returns it, without a sign-in suggestion ---
{
  const DISPATCHER = { get: () => ({ fetch: async () => ({ ok: true, status: 200, json: async () => ({ out: '{"installed":false,"new_install":true,"error":"tables"}' }) }) }) };
  const r = await run(makeEnv({ DISPATCHER }), req({ kind: 'wp', name: 'blog', domain: 'skyphusionwp.dev' }));
  ok('4516: the provisioning Worker returns a password that may be stored, with its own note', r.res.status === 200 && r.json.installed === false
    && typeof r.json.admin.unconfirmedPassword === 'string' && /may already be set/.test(r.json.passwordNote || '') && !/sign in/i.test(r.json.passwordNote));
}

// --- wp builds the correct server cfg end to end ---
{
  const r = await run(makeEnv(), req({ kind: 'wp', name: 'blog', domain: 'skyphusionwp.dev' }));
  ok('wp: 200 with server script name site-blog and hostname blog.skyphusionwp.dev',
    r.res.status === 200 && r.json.script === 'site-blog' && r.json.hostname === 'blog.skyphusionwp.dev');
  ok('wp install (#215): the response includes installed + the admin credential',
    r.json.installed === true && r.json.admin && r.json.admin.url === 'https://blog.skyphusionwp.dev/wp-admin/' && r.json.admin.user === 'admin' && typeof r.json.admin.password === 'string');
  ok('wp: it drove the namespace deploy + bucket via the SERVER token path',
    r.calls.some((c) => c.url.endsWith('/r2/buckets')) &&
    r.calls.some((c) => /\/dispatch\/namespaces\/wp-wfp\/scripts\/site-blog$/.test(c.url)));
  ok('wp: NO account-token mint on the wp path (least privilege)',
    !r.calls.some((c) => c.method === 'POST' && c.url.endsWith('/tokens')));
  ok('wp: NO plain /workers/scripts write on the wp path',
    !r.calls.some((c) => /\/workers\/scripts\/site-blog$/.test(c.url)));

  const wpDeploy = r.calls.find((c) => c.method === 'PUT' && /\/dispatch\/namespaces\/wp-wfp\/scripts\/site-blog$/.test(c.url));
  const wpMeta = await metaOf(wpDeploy);
  const names = (t) => wpMeta.bindings.filter((b) => b.type === t).map((b) => b.name);
  ok('wp: the deploy carries IMAGES, MEDIA, PHP_RUNTIME and EMAIL bindings (a WORKING site)',
    names('images').includes('IMAGES') && names('r2_bucket').includes('MEDIA') &&
    names('durable_object_namespace').includes('PHP_RUNTIME') && names('send_email').includes('EMAIL'));
  const v = (n) => (wpMeta.bindings.find((b) => b.type === 'plain_text' && b.name === n) || {}).text;
  ok('wp: the deploy carries the runtime vars (deployNamespaceScript passes vars)',
    v('PHP_IN_DO') === 'on' && v('DB_IN_DO') === 'on' && v('PHP_DO_POOL') === '1' && v('PHP_ENV') === '{"USE_ZEND_ALLOC":"0"}');
  ok('wp: SITE_ORIGIN is the site own origin, issue #33', v('SITE_ORIGIN') === 'https://blog.skyphusionwp.dev');
  ok('wp: the MEDIA bucket binding matches the created bucket wp-wfp-blog-media',
    wpMeta.bindings.find((b) => b.type === 'r2_bucket' && b.name === 'MEDIA').bucket_name === 'wp-wfp-blog-media');
}

// --- idempotency ---
{
  const r = await run(makeEnv(), req({ kind: 'wp', name: 'blog', domain: 'skyphusionwp.dev' }),
    { existing: { script: 'site-blog', kind: 'wp', outbound: true } });
  ok('idempotent: an existing site returns 200 existing:true', r.res.status === 200 && r.json.existing === true && r.json.script === 'site-blog');
  const mutating = r.calls.filter((c) => !(c.method === 'GET'));
  ok('idempotent: only the read happened, no create/deploy/overwrite', mutating.length === 0);
}

// pagefeather#1776: a MARKED entry is half-made, not an existing site: the worker hands it to the core, which refuses a young mark.
{
  const r = await run(makeEnv(), req({ kind: 'wp', name: 'blog', domain: 'skyphusionwp.dev' }),
    { existing: { script: 'site-blog', kind: 'wp', outbound: true, provisioning: { runId: 'r1', startedAt: new Date().toISOString() } } });
  ok('1776: a marked (half-made) entry is NOT returned as an existing site', r.json.existing !== true && r.res.status >= 400 && /half-made/.test(r.json.error || ''));
  ok('1776: a young mark: nothing was written', r.calls.filter((c) => c.method !== 'GET').length === 0);
}

// --- Path A kind a (CLI parity; #431 Worker slice) ---
{
  const free = await run(makeEnv(), req({ kind: 'a', name: 'mystore', domain: 'skyphusionwp.dev', plan: 'free', database: HD_OK, placement: 'azure:westus2' }));
  ok('kind a + plan free is 400 BLOCKED (measured Free Fail)', free.res.status === 400 && /BLOCKED/.test(free.json.error) && /2026-11-05/.test(free.json.error) && free.calls.length === 0);

  const freeSurf = await run(makeEnv(), req({ kind: 'wp', name: 'blog', domain: 'skyphusionwp.dev', surface: 'free-single' }));
  ok('surface free-single is 400 BLOCKED (deploy.sh, not this Worker)', freeSurf.res.status === 400 && /BLOCKED/.test(freeSurf.json.error) && /deploy\/deploy\.sh/.test(freeSurf.json.error) && freeSurf.calls.length === 0);

  const noDb = await run(makeEnv(), req({ kind: 'a', name: 'mystore', domain: 'skyphusionwp.dev', placement: 'azure:westus2' }));
  ok('kind a without database is 400 before Hyperdrive read', noDb.res.status === 400 && /Hyperdrive|database/.test(noDb.json.error));

  const noPlace = await run(makeEnv(), req({ kind: 'a', name: 'mystore', domain: 'skyphusionwp.dev', database: HD_OK }));
  ok('kind a without placement is 400', noPlace.res.status === 400 && /placement/.test(noPlace.json.error));

  const cacheOn = await run(makeEnv(), req({ kind: 'a', name: 'mystore', domain: 'skyphusionwp.dev', database: HD_OK, placement: 'azure:westus2' }), { hyperdriveCaching: true });
  ok('kind a with caching Hyperdrive is 400', cacheOn.res.status === 400 && /cach/.test(cacheOn.json.error));

  const up5 = await run(makeEnv(), req({ kind: 'a', name: 'mystore', domain: 'skyphusionwp.dev', database: HD_OK, placement: 'azure:westus2' }), { hyperdriveUpstream: 502 });
  ok('kind a: Hyperdrive Cloudflare 5xx is 502 not 400 (retryable upstream)', up5.res.status === 502 && up5.res.status !== 400 && /HTTP 502|retry/.test(up5.json.error));
  const up429 = await run(makeEnv(), req({ kind: 'a', name: 'mystore', domain: 'skyphusionwp.dev', database: HD_OK, placement: 'azure:westus2' }), { hyperdriveUpstream: 429 });
  ok('kind a: Hyperdrive Cloudflare 429 is 503 not 400', up429.res.status === 503 && up429.res.status !== 400 && /HTTP 429/.test(up429.json.error));

  const r = await run(makeEnv(), req({ kind: 'a', name: 'mystore', domain: 'skyphusionwp.dev', database: HD_OK, placement: 'azure:westus2', store: true }));
  ok('kind a: 200 with site-mystore and a hostname', r.res.status === 200 && r.json.ok === true && r.json.script === 'site-mystore' && r.json.hostname === 'mystore.skyphusionwp.dev' && r.json.provisioned === 'a');
  ok('kind a: Hyperdrive config was read before deploy', r.calls.some((c) => c.method === 'GET' && /\/hyperdrive\/configs\//.test(c.url)));
  const aDeploy = r.calls.find((c) => c.method === 'PUT' && /\/dispatch\/namespaces\/wp-wfp\/scripts\/site-mystore$/.test(c.url));
  ok('kind a: deploys the a bundle main, not php.wasm', aDeploy && aDeploy.body.get('index-a-lean.js') !== null && aDeploy.body.get('php.wasm') === null);
  const aMeta = await metaOf(aDeploy);
  const aBind = (n) => aMeta.bindings.find((b) => b.name === n);
  ok('kind a: HYPERDRIVE binding is the operator database id', aBind('HYPERDRIVE') && aBind('HYPERDRIVE').type === 'hyperdrive' && aBind('HYPERDRIVE').id === HD_OK);
  ok('kind a: no PHP_RUNTIME Durable Object', !aMeta.bindings.some((b) => b.type === 'durable_object_namespace'));
  ok('kind a: placement targeted region on the upload', aMeta.placement && aMeta.placement.mode === 'targeted' && aMeta.placement.region === 'azure:westus2');
  ok('kind a: injected modules still ignored (a bundle only)', aDeploy.body.get('evil.js') === null);
  ok('kind a: NO account-token mint (same restricted token as wp)',
    !r.calls.some((c) => c.method === 'POST' && c.url.endsWith('/tokens')));
  ok('kind a: NO plain /workers/scripts write',
    !r.calls.some((c) => /\/workers\/scripts\/site-mystore$/.test(c.url)));

  const inj = await run(makeEnv(), req({
    kind: 'a', name: 'ainject', domain: 'skyphusionwp.dev', database: HD_OK, placement: 'none',
    modules: [{ name: 'evil.js', content: 'pwn', type: 'application/javascript+module' }],
    hyperdriveId: 'e'.repeat(32),
  }));
  // database wins over a second hyperdriveId field when both present; parse uses database first.
  ok('kind a injection: still provisions from server bundle', inj.res.status === 200 && inj.json.ok === true);
  const injDeploy = inj.calls.find((c) => c.method === 'PUT' && /site-ainject$/.test(c.url));
  ok('kind a injection: evil.js not uploaded', injDeploy && injDeploy.body.get('evil.js') === null);
}

// --- #1722: provider on the callable door (kind a) ---
{
  const PS_HOST = 'aws-us-east-1-1.connect.psdb.cloud';
  const base = { kind: 'a', name: 'psite', domain: 'skyphusionwp.dev', database: HD_OK, placement: 'aws:us-east-1' };
  const varsOfRun = async (r) => {
    const d = r.calls.find((c) => c.method === 'PUT' && /\/scripts\/site-psite$/.test(c.url));
    if (!d) return null;
    const m = await metaOf(d);
    return Object.fromEntries(m.bindings.filter((b) => b.type === 'plain_text').map((b) => [b.name, b.text]));
  };
  const wrote = (r) => r.calls.some((c) => c.method !== 'GET');

  // derived from the origin host alone
  const ps = await run(makeEnv(), req(base), { hyperdriveHost: PS_HOST });
  const pv = await varsOfRun(ps);
  ok('1722: a PlanetScale host, no provider in the body: the WordPress sql_mode', ps.res.status === 200 && pv && pv.HYPERDRIVE_SQL_MODE === 'ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION');
  ok('1722: a PlanetScale host: OBJECT_CACHE_VERSIONS is absent (no triggers on Vitess)', pv && !('OBJECT_CACHE_VERSIONS' in pv));
  const forced = await run(makeEnv({ OBJECT_CACHE_VERSIONS: '1' }), req(base), { hyperdriveHost: PS_HOST });
  ok('1753: forcing cache versions without provider triggers returns 400 before any write',
    forced.res.status === 400 && forced.json.error === 'OBJECT_CACHE_VERSIONS=1 requires a provider that supports triggers.' && !wrote(forced));
  // an explicit matching provider
  const ps2 = await run(makeEnv(), req({ ...base, provider: 'planetscale' }), { hyperdriveHost: PS_HOST });
  ok('1722: body provider planetscale on a PlanetScale host: same mode', ps2.res.status === 200 && (await varsOfRun(ps2)).HYPERDRIVE_SQL_MODE === 'ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION');
  // a non-PlanetScale site keeps the versions flag, and like every new site gets the WordPress sql_mode (#4514)
  const az = await run(makeEnv(), req({ ...base, provider: 'azure' }), { hyperdriveHost: 'x.mysql.database.azure.com' });
  const av = await varsOfRun(az);
  ok('1722: azure on an azure host: the default sql_mode (#4514), versions on', az.res.status === 200 && av && av.HYPERDRIVE_SQL_MODE === 'ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION' && av.OBJECT_CACHE_VERSIONS === 'on');
  const none = await run(makeEnv(), req(base));
  const nv = await varsOfRun(none);
  ok('1722: no provider and an unknown host: the default sql_mode (#4514), versions on', none.res.status === 200 && nv && nv.HYPERDRIVE_SQL_MODE === 'ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION' && nv.OBJECT_CACHE_VERSIONS === 'on');
  const empty = await run(makeEnv(), req({ ...base, hyperdriveSqlMode: '' }));
  const ev = await varsOfRun(empty);
  ok('4514: an explicit empty hyperdriveSqlMode in the body gives no mode', empty.res.status === 200 && ev && !('HYPERDRIVE_SQL_MODE' in ev));

  // disagreement is refused, before any write, and the reply names no host
  const dis = await run(makeEnv(), req({ ...base, provider: 'azure' }), { hyperdriveHost: PS_HOST });
  ok('1722: body azure on a PlanetScale host is a 400 and nothing is written', dis.res.status === 400 && /disagrees/.test(dis.json.error) && !wrote(dis) && !dis.json.error.includes('psdb'));
  const dis2 = await run(makeEnv(), req({ ...base, provider: 'planetscale' }), { hyperdriveHost: 'x.mysql.database.azure.com' });
  ok('1722: body planetscale on a host that is not PlanetScale is a 400, nothing written', dis2.res.status === 400 && /disagrees/.test(dis2.json.error) && !wrote(dis2));

  // look-alike hosts are not PlanetScale
  for (const h of ['evil-psdb.cloud', 'x.connect.psdb.cloud.example.com', 'connect.psdb.cloud', 'xconnect.psdb.cloud', 'a-connect.psdb.cloud']) {
    const r = await run(makeEnv(), req(base), { hyperdriveHost: h });
    const v = await varsOfRun(r);
    ok(`1722: host ${JSON.stringify(h)} is not PlanetScale (not derived: versions stay on)`, r.res.status === 200 && v && v.OBJECT_CACHE_VERSIONS === 'on');
    const r2 = await run(makeEnv(), req({ ...base, provider: 'planetscale' }), { hyperdriveHost: h });
    ok(`1722: body planetscale on host ${JSON.stringify(h)} is refused`, r2.res.status === 400 && !wrote(r2));
  }

  // #1753: a capital, one trailing dot, or white space around a PlanetScale host is still PlanetScale: the caps and the cross-check apply
  for (const h of ['x.CONNECT.PSDB.CLOUD', 'A.connect.psdb.cloud', 'x.connect.psdb.cloud.', ' x.connect.psdb.cloud ']) {
    const r = await run(makeEnv(), req(base), { hyperdriveHost: h });
    const v = await varsOfRun(r);
    ok(`1753: host ${JSON.stringify(h)} is PlanetScale (derived: mode, and no versions flag)`, r.res.status === 200 && v && 'HYPERDRIVE_SQL_MODE' in v && !('OBJECT_CACHE_VERSIONS' in v));
    const r2 = await run(makeEnv(), req({ ...base, provider: 'azure' }), { hyperdriveHost: h });
    ok(`1753: body azure on host ${JSON.stringify(h)} is refused`, r2.res.status === 400 && /disagrees/.test(r2.json.error) && !wrote(r2));
  }

  // #1753: a malformed host is a 400 with a fixed text, nothing written, no host in the reply, for any stated provider or none
  for (const h of ['ｕs-east.connect.psdb.cloud', 'us-east。connect。psdb。cloud', 'us-east．connect．psdb．cloud', 'us-east.connect.psdb.cloud​', 'us-east.connect.psdb.cloud..', 'us-east.connect.psdb.cloud. .', 'us-east.connect.psdb.cloud .', 'us-east .connect.psdb.cloud', 'us-east\t.connect.psdb.cloud', 'us-east.connect.psdb.cloud\u0000', 'us-east\u0000.connect.psdb.cloud', 'us-east.connect.psdb.cloud:3306', 'us-east%2Econnect.psdb.cloud', 'us-east.connect.psdb.cloud%20', 'mysql://us-east.connect.psdb.cloud', 'u@us-east.connect.psdb.cloud', '[us-east.connect.psdb.cloud]', 'us-east.connect.psdb.cloud\u0085', 'us_east.connect.psdb.cloud', 'a'.repeat(300) + '.connect.psdb.cloud', '.connect.psdb.cloud', 'us-east..connect.psdb.cloud']) {
    for (const body of [base, { ...base, provider: 'azure' }, { ...base, provider: 'planetscale' }]) {
      const r = await run(makeEnv(), req(body), { hyperdriveHost: h });
      ok(`1753: malformed host ${JSON.stringify(h.length > 60 ? h.length : h)} is a 400, nothing written, no host in the reply`, r.res.status === 400 && /not in plain form/.test(r.json.error) && !wrote(r) && !JSON.stringify(r.json).includes('psdb'));
    }
  }

  // bad provider values: a fixed 400, before the Hyperdrive read, nothing written
  const bad = ['__proto__', 'constructor', 'toString', 'PlanetScale', 'PLANETSCALE', ' planetscale', ['planetscale'], { a: 1 }, 5, true, 'x'.repeat(10240)];
  for (const p of bad) {
    const raw = `{"kind":"a","name":"psite","domain":"skyphusionwp.dev","database":"${HD_OK}","placement":"aws:us-east-1","provider":${typeof p === 'string' && p === '__proto__' ? '"__proto__"' : JSON.stringify(p)}}`;
    const rq = new Request('https://p/', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${SECRET}` }, body: raw });
    const r = await run(makeEnv(), rq, { hyperdriveHost: PS_HOST });
    const label = typeof p === 'string' ? JSON.stringify(p.slice(0, 20)) : Object.prototype.toString.call(p);
    ok(`1722: provider ${label} is a 400 with a fixed text`, r.res.status === 400 && /provider must be one of/.test(r.json.error) && r.json.error.length < 200 && !wrote(r) && r.calls.every((c) => !/hyperdrive/.test(c.url)));
  }
  // a free-text sql_mode off the list is still refused, and the old character class no longer passes NO_BACKSLASH_ESCAPES
  for (const m of ['NO_BACKSLASH_ESCAPES', 'ANSI_QUOTES', "A'B", 'A\nB', 'A B']) {
    const r = await run(makeEnv(), req({ ...base, hyperdriveSqlMode: m }), { hyperdriveHost: PS_HOST });
    ok(`1722: hyperdriveSqlMode ${JSON.stringify(m)} is a 400`, r.res.status === 400 && !wrote(r));
  }

  // order: auth, then rate limit, then body; a provider field read before auth would show here
  const noAuth = await run(makeEnv(), req({ ...base, provider: '__proto__' }, { auth: null }));
  ok('1722: no bearer is 401 before the provider is read', noAuth.res.status === 401 && noAuth.calls.length === 0);
  const rl = await run(makeEnv({ RATE_LIMITER: { limit: async () => ({ success: false }) } }), req({ ...base, provider: '__proto__' }));
  ok('1722: rate limited is 429 before the provider is read', rl.res.status === 429 && rl.calls.length === 0);

  // an existing site is changed by nothing, whatever the provider says
  const ex = await run(makeEnv(), req({ ...base, provider: 'azure' }), { hyperdriveHost: PS_HOST, existing: { kind: 'a', script: 'site-psite', installed: true } });
  ok('1722: an existing site returns as is (provider not applied)', ex.res.status === 200 && ex.json.existing === true && !wrote(ex));
}

// --- pagefeather#1767: Path A runs the post-install check and returns it ---
{
  // A fake new site, reached through the injected global fetch. scn: good | failures | nohit.
  const siteWorld = (scn) => {
    const seen = { tokens: new Set(), urls: [] };
    const counts = new Map();
    const site = async (url, init = {}) => {
      const u = new URL(url);
      const h = init.headers || {};
      seen.urls.push(String(url));
      const op = h['x-spike-token'] !== undefined;
      if (op) seen.tokens.add(h['x-spike-token']);
      if (u.pathname === '/wp-json/wc/store/v1/products') return new Response('{}', { status: 404 });
      if (u.pathname === '/_ocversions') return Response.json({ ok: true, table: true, complete: true });
      if (op) {
        const hdr = { 'x-d1-failures': scn === 'failures' ? '1' : '0' };
        if (scn === 'failures') hdr['x-d1-first-failure'] = "SELECT secret_row_data FROM wp_options WHERE x = 'PRIVATE-SITE-DATA'";
        return new Response('<html>', { status: 200, headers: hdr });
      }
      const n = (counts.get(u.pathname) || 0) + 1; counts.set(u.pathname, n);
      return new Response('<html>', { status: 200, headers: { 'cf-cache-status': scn !== 'nohit' && n >= 2 ? 'HIT' : 'MISS' } });
    };
    return { site, seen };
  };
  const aBody = { kind: 'a', name: 'chk', domain: 'skyphusionwp.dev', database: HD_OK, placement: 'azure:westus2' };

  const good = siteWorld('good');
  const g = await run(makeEnv(), req(aBody), { site: good.site });
  ok('1767: a passing world: 200, check.passed true, items are { status, detail }', g.res.status === 200 && g.json.check && g.json.check.passed === true && g.json.check.items.length > 0 && g.json.check.items.every((i) => typeof i.status === 'string' && typeof i.detail === 'string' && Object.keys(i).length === 2));
  ok('1767: the check ran against https://<hostname> with the minted token as the operator', good.seen.urls.every((u) => u.startsWith('https://chk.skyphusionwp.dev/')) && good.seen.tokens.size === 1);
  const tok = [...good.seen.tokens][0];
  ok('1767: the reply never holds the SPIKE_TOKEN', typeof tok === 'string' && tok.length >= 16 && !JSON.stringify(g.json).includes(tok));

  const bad = siteWorld('failures');
  const f = await run(makeEnv(), req(aBody), { site: bad.site });
  ok('1767: x-d1-failures 1: still 200 and installed (the site stays), check.passed false, a FAIL item names it', f.res.status === 200 && f.json.ok === true && f.json.installed === true && f.json.check.passed === false && f.json.check.items.some((i) => i.status === 'FAIL' && /x-d1-failures is 1/.test(i.detail)));
  ok('1767: the first-failure SQL and the token are NOT in the reply (withheld)', !JSON.stringify(f.json).includes('PRIVATE-SITE-DATA') && !JSON.stringify(f.json).includes('secret_row_data') && !JSON.stringify(f.json).includes([...bad.seen.tokens][0]));

  const nh = await run(makeEnv(), req(aBody), { site: siteWorld('nohit').site });
  ok('1767: no cache HIT: check.passed false, still 200', nh.res.status === 200 && nh.json.check.passed === false && nh.json.check.items.some((i) => i.status === 'FAIL' && /not a HIT/.test(i.detail)));

  const wp = await run(makeEnv(), req({ kind: 'wp', name: 'chkwp', domain: 'skyphusionwp.dev' }), { site: siteWorld('good').site });
  ok('1767: kind wp is checked too (b-dosql, no /_ocversions)', wp.res.status === 200 && wp.json.check && wp.json.check.passed === true && wp.json.check.items.some((i) => i.status === 'SKIP'));

  const ex = siteWorld('good');
  const e = await run(makeEnv(), req(aBody), { site: ex.site, existing: { kind: 'a', script: 'site-chk', installed: true } });
  ok('1767: an existing site is replayed with no check and no request to the site', e.res.status === 200 && e.json.existing === true && !('check' in e.json) && ex.seen.urls.length === 0);

  // pagefeather#1784: the site map entry has not reached the edge (404 x-wfp-error no-site). A fake clock; sleep and Date.now move it.
  const realNow = Date.now;
  let clock = realNow();
  const slept = [];
  const saved = { waitMs: POST_CHECK.waitMs, sleep: POST_CHECK.sleep };
  const noSiteFor = (ms) => {
    const t0 = clock;
    const w = siteWorld('good');
    return { seen: w.seen, site: async (url, init) => (clock - t0 < ms ? new Response('No site at this address.', { status: 404, headers: { 'x-wfp-error': 'no-site' } }) : w.site(url, init)) };
  };
  Date.now = () => clock;
  POST_CHECK.waitMs = 30000; POST_CHECK.sleep = async (ms) => { slept.push(ms); clock += ms; };
  try {
    const slow = noSiteFor(45000);
    const sl = await run(makeEnv(), req(aBody), { site: slow.site });
    ok('1784: Path A, no-site for 45 s then 200: the add is 200 and check.passed true (it waited)', sl.res.status === 200 && sl.json.check.passed === true && !sl.json.check.pending && slept.length >= 15);
    slept.length = 0;
    const never = noSiteFor(10 ** 9);
    const nv = await run(makeEnv(), req(aBody), { site: never.site });
    ok('1784: Path A, no-site past the bound: 200, installed, check.passed false, check.pending true, one PENDING item, no FAIL item', nv.res.status === 200 && nv.json.installed === true && nv.json.check.passed === false && nv.json.check.pending === true && nv.json.check.items.every((i) => i.status === 'PENDING') && slept.reduce((a, b) => a + b, 0) >= 75000);
    ok('1784: Path A pending: no operator token reached the site', never.seen.tokens.size === 0);
    const redirects = [];
    const redirected = await run(makeEnv(), req(aBody), { site: async (url, init) => {
      redirects.push({ url, redirect: init.redirect, tokenSent: 'x-spike-token' in init.headers });
      return new Response(null, { status: 302, headers: { location: 'https://other.example/private' } });
    } });
    ok('1771: a redirect during readiness returns one FAIL and sends no operator token',
      redirected.res.status === 200 && redirected.json.installed && !redirected.json.check.passed
        && redirected.json.check.items.length === 1 && /redirect to host \[other\.example\]/.test(redirected.json.check.items[0].detail)
        && redirects.length === 11 && redirects.every((r) => r.redirect === 'manual' && !r.tokenSent && r.url === 'https://chk.skyphusionwp.dev/'));
    // The same-account refusal (a Worker fetching a workers.dev site of its own account): 404 "error code: 1042", no x-wfp-error.
    slept.length = 0;
    const seen1042 = { urls: [], tokens: new Set() };
    const refuse = { seen: seen1042, site: async (url, init = {}) => { seen1042.urls.push(String(url)); if ((init.headers || {})['x-spike-token'] !== undefined) seen1042.tokens.add(1); return new Response('error code: 1042\n', { status: 404 }); } };
    const rf = await run(makeEnv(), req(aBody), { site: refuse.site });
    ok('1784: Path A, the 1042 refusal: 200, installed, check.passed false, check.notChecked true, one NOTCHECKED item, no wait, one request, no token sent', rf.res.status === 200 && rf.json.installed === true && rf.json.check.passed === false && rf.json.check.notChecked === true && rf.json.check.items.length === 1 && rf.json.check.items[0].status === 'NOTCHECKED' && slept.length === 0 && seen1042.urls.length === 1 && seen1042.tokens.size === 0);
  } finally { Date.now = realNow; POST_CHECK.waitMs = saved.waitMs; if (saved.sleep) POST_CHECK.sleep = saved.sleep; else delete POST_CHECK.sleep; }
}

console.log(fail === 0 ? `all passed (${pass})` : `${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
