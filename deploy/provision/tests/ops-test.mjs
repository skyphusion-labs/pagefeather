// Offline test of the provisioning core (#154). No network: fetchImpl is a stub
// that records each call and returns a canned response. Proves the ops build the
// right Cloudflare API calls, that the R2 secret is SHA-256(value) with NO
// trailing newline (the fresh-store finding), and that the shop deploy
// references a pushed image DIGEST (no build, the hinge).
process.env.CF_RETRY_BASE_S = '0'; // #2078: a stand-in that answers 5xx, 429 or 10002 is retried by cfFetch; no real pause between the tries
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { INSTALL } from '../../../runtime/install-wordpress.mjs';
import { createHash } from 'node:crypto';
import { sha256Hex, r2BucketResource } from '../cf.mjs';
import {
  createR2Bucket, mintScopedR2Token, putSecret, writeKVMapEntry,
  deployNamespaceScript, updateNamespaceScript, deployContainerWorkerFromDigest, activeVersionBindings, scriptExists, installWordPress, installCacheWarning, INSTALL_CACHE_WARNING, ensureCacheVersions, ensureKVNamespace,
  createKvNamespace, createQueue, createVectorizeIndex, placeNamespaceScript,
} from '../ops.mjs';
import { upsertSite, readSite, listSites, removeSite } from '../registry.mjs';

const ACCT = 'fabcb25d9c7eb087110ec474a03e50d2';
let pass = 0, fail = 0;
const ok = (n, c) => { if (c) { pass++; console.log('PASS', n); } else { fail++; console.log('FAIL', n); } };

// A stub fetch: records calls, returns the next canned response (or a default 200).
function stub(responses = []) {
  const calls = [];
  let i = 0;
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body });
    const res = responses[i++] || { status: 200, body: '{"success":true,"result":{}}' };
    return { ok: res.status < 400, status: res.status, text: async () => res.body ?? '' };
  };
  return { fetchImpl, calls };
}
const ctxOf = (s) => ({ acct: ACCT, token: 'T', fetchImpl: s.fetchImpl });

// 1. sha256Hex: no trailing newline, and 'x' vs 'x\n' differ (the #154 guard).
{
  const want = createHash('sha256').update('abc').digest('hex');
  assert.equal(await sha256Hex('abc'), want);
  ok('sha256Hex matches a known hash (no newline added)', (await sha256Hex('abc')) === want);
  ok('sha256Hex("abc") != sha256Hex("abc\\n") (the newline trap)', (await sha256Hex('abc')) !== (await sha256Hex('abc\n')));
}

// 2. createR2Bucket: POST, and an existing bucket is idempotent success.
{
  const s = stub([{ status: 200, body: '{"success":true,"result":{}}' }]);
  const r = await createR2Bucket(ctxOf(s), 'wp-woo-c1b-db');
  ok('createR2Bucket POSTs the buckets endpoint', s.calls[0].method === 'POST' && s.calls[0].url.endsWith(`/accounts/${ACCT}/r2/buckets`));
  ok('createR2Bucket sends {name}', JSON.parse(s.calls[0].body).name === 'wp-woo-c1b-db' && r.created === true);
  const s2 = stub([{ status: 409, body: '{"success":false,"errors":[{"code":10004,"message":"exists"}]}' }]);
  const r2 = await createR2Bucket(ctxOf(s2), 'dup');
  ok('createR2Bucket treats an existing bucket as success', r2.existed === true);
}

// 3. mintScopedR2Token: idempotent by name. With no existing token it LISTS
// (empty) then CREATES, with the two groups + bucket resource; secret =
// SHA-256(value), no newline.
{
  const s = stub([
    { status: 200, body: '{"success":true,"result":[]}' }, // GET /tokens list: none
    { status: 200, body: '{"success":true,"result":{"id":"KID","value":"TOKVAL"}}' }, // POST create
  ]);
  const r = await mintScopedR2Token(ctxOf(s), { name: 'wp-woo-c1b-litestream', bucket: 'wp-woo-c1b-db' });
  ok('mint LISTS tokens first (idempotency by name)', s.calls[0].method === 'GET' && s.calls[0].url.endsWith(`/accounts/${ACCT}/tokens`));
  const create = s.calls[1];
  const body = JSON.parse(create.body);
  const groups = body.policies[0].permission_groups.map((g) => g.id).sort();
  ok('mintScopedR2Token POSTs /tokens to create when none exists', create.method === 'POST' && create.url.endsWith(`/accounts/${ACCT}/tokens`));
  ok('mint uses R2 item read+write groups', groups[0] === '2efd5506f9c8494dacb1fa10a3e7d5b6' && groups[1] === '6a018a9f2fc74eb6b293b0c548f38b39');
  ok('mint scopes to exactly the one bucket', Object.keys(body.policies[0].resources)[0] === r2BucketResource(ACCT, 'wp-woo-c1b-db'));
  ok('secret = SHA-256(value) with NO newline', r.secretAccessKey === createHash('sha256').update('TOKVAL').digest('hex'));
  ok('secret is NOT SHA-256(value + newline)', r.secretAccessKey !== createHash('sha256').update('TOKVAL\n').digest('hex'));
  ok('accessKeyId = token id', r.accessKeyId === 'KID');
}

// 3b. mint reuse-or-roll (#182 grok residual 4): an existing token with the name
// is ROLLED (same id) and reused, never a second create (no zombie).
{
  const s = stub([
    { status: 200, body: '{"success":true,"result":[{"id":"OLDID","name":"wp-woo-c1b-litestream"}]}' }, // GET list: exists
    { status: 200, body: '{"success":true,"result":{"value":"ROLLEDVAL"}}' }, // PUT roll value
  ]);
  const r = await mintScopedR2Token(ctxOf(s), { name: 'wp-woo-c1b-litestream', bucket: 'wp-woo-c1b-db' });
  ok('mint reuse: NO create POST when a token with the name exists', !s.calls.some((c) => c.method === 'POST'));
  ok('mint reuse: rolls PUT .../OLDID/value and reuses the id',
    s.calls.some((c) => c.method === 'PUT' && c.url.endsWith('/tokens/OLDID/value')) && r.tokenId === 'OLDID');
  ok('mint reuse: secret = SHA-256(rolled value)', r.secretAccessKey === createHash('sha256').update('ROLLEDVAL').digest('hex'));
}

// 3c. scriptExists (#182 grok residual 2): 404 is absent, 200 is present.
{
  const s404 = stub([{ status: 404, body: '{"success":false,"errors":[{"code":10090}]}' }]);
  ok('scriptExists is false on 404 (standalone path)', (await scriptExists(ctxOf(s404), { name: 'c1-none' })) === false && s404.calls[0].url.endsWith('/workers/scripts/c1-none'));
  const s200 = stub([{ status: 200, body: '{"success":true,"result":{"id":"x"}}' }]);
  ok('scriptExists is true on 200 (namespace path)',
    (await scriptExists(ctxOf(s200), { name: 'site-x', ns: 'wp-wfp' })) === true && s200.calls[0].url.includes('/dispatch/namespaces/wp-wfp/scripts/site-x'));
}

// 4. putSecret: namespace vs standalone path, type secret_text.
{
  const s = stub();
  await putSecret(ctxOf(s), { ns: 'wp-wfp', script: 'site-blog', name: 'WP_SALT', text: 'x' });
  ok('putSecret (namespace) targets the dispatch script secrets', s.calls[0].url.endsWith(`/workers/dispatch/namespaces/wp-wfp/scripts/site-blog/secrets`) && JSON.parse(s.calls[0].body).type === 'secret_text');
  const s2 = stub();
  await putSecret(ctxOf(s2), { script: 'c1-shop', name: 'WP_SALT', text: 'x' });
  ok('putSecret (standalone) targets the worker secrets', s2.calls[0].url.endsWith(`/workers/scripts/c1-shop/secrets`));
}

// 5. writeKVMapEntry: raw JSON string value (not double-encoded).
{
  const s = stub();
  await writeKVMapEntry(ctxOf(s), { kvId: 'KV', key: 'blog.example.com', value: { script: 'site-blog', kind: 'wp' } });
  ok('writeKVMapEntry PUTs the value endpoint', s.calls[0].method === 'PUT' && s.calls[0].url.endsWith('/storage/kv/namespaces/KV/values/blog.example.com'));
  ok('KV value is the verbatim JSON string', s.calls[0].body === JSON.stringify({ script: 'site-blog', kind: 'wp' }));
}

// 6. deployContainerWorkerFromDigest: PUTs the script with the migration, then
// CREATES the container application against the class's DO namespace with the
// digest image. The app-create is the step a raw PUT omits (the #158 500).
{
  const NSID = 'ns0123456789abcdef0123456789abcd';
  const s = stub([
    { status: 200, body: '{"success":true,"result":{}}' }, // PUT script
    // #1063: the ACTIVE version's bindings, never /settings (it can answer an older version's bindings after a deploy).
    { status: 200, body: JSON.stringify({ success: true, result: { deployments: [{ created_on: '2026-11-20T19:56:59Z', versions: [{ version_id: 'VID-NEW', percentage: 100 }] }] } }) }, // GET deployments
    { status: 200, body: JSON.stringify({ success: true, result: { id: 'VID-NEW', resources: { bindings: [{ type: 'durable_object_namespace', class_name: 'Store', name: 'STORE', namespace_id: NSID }] } } }) }, // GET versions/VID-NEW
    { status: 200, body: '{"success":true,"result":[]}' }, // GET apps (none -> create)
    { status: 200, body: '{"success":true,"result":{"id":"app-123"}}' }, // POST app
  ]);
  const ref = `registry.cloudflare.com/${ACCT}/wp-woo-c1@sha256:${'8'.repeat(64)}`;
  const r = await deployContainerWorkerFromDigest(ctxOf(s), {
    name: 'c1-shop', mainModule: 'worker.js', modules: [{ name: 'worker.js', content: 'export default {}' }],
    bindings: [], compatibilityDate: '2026-07-01', containerClass: 'Store', imageRef: ref, instanceType: 'basic',
  });
  const meta = JSON.parse(await s.calls[0].body.get('metadata').text());
  ok('shop deploy PUTs a standalone worker', s.calls[0].method === 'PUT' && s.calls[0].url.endsWith(`/accounts/${ACCT}/workers/scripts/c1-shop`));
  ok('migration declares the SQLite DO class', meta.migrations.new_sqlite_classes[0] === 'Store');
  ok('script metadata CONTAINER-ENABLES the DO class (avoids 1607)', meta.containers && meta.containers[0].class_name === 'Store' && meta.containers[0].image === ref);
  ok('#1063 resolves the DO namespace from the ACTIVE deployment (GET deployments)', s.calls[1].method === 'GET' && s.calls[1].url.endsWith('/workers/scripts/c1-shop/deployments'));
  ok('#1063 then from that version (GET versions/<id>), never from /settings', s.calls[2].method === 'GET' && s.calls[2].url.endsWith('/workers/scripts/c1-shop/versions/VID-NEW') && !s.calls.some((c) => c.url.endsWith('/settings')));
  const appCall = s.calls.find((c) => c.method === 'POST' && c.url.endsWith('/containers/applications'));
  ok('CREATES the container application (the step a raw PUT omits, #158)', !!appCall);
  const appBody = JSON.parse(appCall.body);
  ok('app binds the class DO namespace + the pushed DIGEST image', appBody.durable_objects.namespace_id === NSID && appBody.configuration.image === ref);
  ok('app sets instance_type + tier constraints + instances 0 (wrangler shape)', appBody.configuration.instance_type === 'basic' && appBody.constraints.tiers.join(',') === '1,2' && appBody.instances === 0);
  ok('deploy returns the application name + namespace', r.application === 'c1-shop-store' && r.namespaceId === NSID);
  let threw = false;
  try { await deployContainerWorkerFromDigest(ctxOf(stub()), { name: 'x', mainModule: 'w.js', modules: [], containerClass: 'Store', imageRef: './container/Dockerfile' }); } catch { threw = true; }
  ok('shop deploy REJECTS a Dockerfile image (must be a pushed digest)', threw);
}
// 6b. an EXISTING application is updated (PATCH), not recreated (idempotent).
{
  const NSID = 'ns0123456789abcdef0123456789abcd';
  const s = stub([
    { status: 200, body: '{"success":true,"result":{}}' },
    { status: 200, body: JSON.stringify({ success: true, result: { deployments: [{ created_on: '2026-11-20T19:56:59Z', versions: [{ version_id: 'VID2', percentage: 100 }] }] } }) }, // #1063 GET deployments
    { status: 200, body: JSON.stringify({ success: true, result: { id: 'VID2', resources: { bindings: [{ type: 'durable_object_namespace', class_name: 'Store', namespace_id: NSID }] } } }) }, // #1063 GET versions/VID2
    { status: 200, body: '{"success":true,"result":[{"id":"app-existing","name":"c1-shop-store"}]}' }, // app exists
    { status: 200, body: '{"success":true,"result":{"id":"app-existing"}}' }, // PATCH
  ]);
  const ref = `registry.cloudflare.com/${ACCT}/wp-woo-c1@sha256:${'7'.repeat(64)}`;
  await deployContainerWorkerFromDigest(ctxOf(s), {
    name: 'c1-shop', mainModule: 'worker.js', modules: [{ name: 'worker.js', content: 'export default {}' }],
    compatibilityDate: '2026-07-01', containerClass: 'Store', imageRef: ref,
  });
  const patch = s.calls.find((c) => c.method === 'PATCH' && /\/containers\/applications\/app-existing$/.test(c.url));
  ok('an existing application is PATCHed to roll the image, not recreated', !!patch && JSON.parse(patch.body).configuration.image === ref);
}

// 6c. #1063 (the lead's review): the ACTIVE version is the deployment with the greatest created_on, never the list's
// first. The API is not trusted to sort: this fixture answers OLDEST first, so taking [0] reads the stale version.
{
  const s = stub([
    { status: 200, body: JSON.stringify({ success: true, result: { deployments: [
      { created_on: '2026-11-20T19:44:07.92125Z', versions: [{ version_id: 'VID-OLD', percentage: 100 }] },
      { created_on: '2026-11-20T19:56:59.786013Z', versions: [{ version_id: 'VID-NEW', percentage: 100 }] },
      { created_on: '2026-11-20T19:56:54.683323Z', versions: [{ version_id: 'VID-MID', percentage: 100 }] },
    ] } }) },
    { status: 200, body: JSON.stringify({ success: true, result: { id: 'VID-NEW', resources: { bindings: [{ name: 'X', type: 'plain_text', text: 'new' }] } } }) },
  ]);
  const b = await activeVersionBindings(ctxOf(s), 'c1-shop');
  ok('#1063 activeVersionBindings reads the NEWEST deployment by created_on, not the first listed', s.calls[1].url.endsWith('/workers/scripts/c1-shop/versions/VID-NEW') && b[0].text === 'new');
  const s2 = stub([{ status: 200, body: JSON.stringify({ success: true, result: { deployments: [
    { created_on: '2026-11-20T19:56:59Z', versions: [{ version_id: 'A', percentage: 60 }, { version_id: 'B', percentage: 40 }] },
  ] } }) }]);
  let threw = false; try { await activeVersionBindings(ctxOf(s2), 'c1-shop'); } catch { threw = true; }
  ok('#1063 a split rollout (no version at 100%) is refused, not guessed', threw && s2.calls.length === 1);
}

// 7. deployNamespaceScript: dispatch-namespace path + metadata main_module.
{
  const s = stub();
  await deployNamespaceScript(ctxOf(s), {
    ns: 'wp-wfp', name: 'site-blog', mainModule: 'index.js',
    modules: [{ name: 'index.js', content: 'export default {}' }],
    bindings: [{ type: 'kv_namespace', name: 'SITES', namespace_id: 'KV' }], compatibilityDate: '2026-07-01',
    migrations: { new_sqlite_classes: ['PhpRuntime'] },
  });
  const meta = JSON.parse(await s.calls[0].body.get('metadata').text());
  ok('wp deploy PUTs the namespace script', s.calls[0].url.endsWith(`/workers/dispatch/namespaces/wp-wfp/scripts/site-blog`));
  ok('wp metadata carries main_module + bindings', meta.main_module === 'index.js' && meta.bindings[0].name === 'SITES');
  // A SQLite DO binding without a migration is API 10061 (measured #158).
  ok('wp metadata carries the SQLite migration', meta.migrations && meta.migrations.new_tag === 'v1' && meta.migrations.new_sqlite_classes[0] === 'PhpRuntime');
}
// 7b. deployNamespaceScript with no SQLite classes omits migrations entirely.
{
  const s = stub();
  await deployNamespaceScript(ctxOf(s), {
    ns: 'wp-wfp', name: 'site-plain', mainModule: 'index.js',
    modules: [{ name: 'index.js', content: 'export default {}' }], compatibilityDate: '2026-07-01',
  });
  const meta = JSON.parse(await s.calls[0].body.get('metadata').text());
  ok('a site with no DO class sends no migrations key', !('migrations' in meta));
}

// 7c. ensureKVNamespace (#241): approach A binds a per-site OC_KV namespace. The
// create POSTs {title} and returns the assigned id; an already-existing title is
// idempotent (found in the list by title, reused, never a duplicate).
{
  const s = stub([{ status: 200, body: '{"success":true,"result":{"id":"OCKVID","title":"wp-wfp-blog-oc"}}' }]);
  const r = await ensureKVNamespace(ctxOf(s), 'wp-wfp-blog-oc');
  ok('ensureKVNamespace POSTs the namespaces endpoint with {title}',
    s.calls[0].method === 'POST' && s.calls[0].url.endsWith('/storage/kv/namespaces') && JSON.parse(s.calls[0].body).title === 'wp-wfp-blog-oc');
  ok('ensureKVNamespace returns the assigned id (created)', r.id === 'OCKVID' && r.created === true);
  // Idempotent by title: a 10014 "already exists" falls back to the list + reuse.
  const s2 = stub([
    { status: 409, body: '{"success":false,"errors":[{"code":10014,"message":"namespace already exists"}]}' },
    { status: 200, body: '{"success":true,"result":[{"id":"OTHER","title":"wp-wfp-other-oc"},{"id":"OCKVID","title":"wp-wfp-blog-oc"}]}' },
  ]);
  const r2 = await ensureKVNamespace(ctxOf(s2), 'wp-wfp-blog-oc');
  ok('ensureKVNamespace reuses an existing namespace by title (idempotent, no duplicate POST)',
    r2.id === 'OCKVID' && r2.existed === true && !s2.calls.slice(1).some((c) => c.method === 'POST'));
}

// 8. registry: upsert (PUT), list (keys), read (value), remove (DELETE).
{
  const s = stub();
  await upsertSite(ctxOf(s), { kvId: 'KV', hostname: 'shop.example.com', entry: { script: 'c1-shop', kind: 'shop' } });
  ok('upsertSite writes the map entry', s.calls[0].method === 'PUT');
  const s2 = stub([{ status: 200, body: '{"success":true,"result":[{"name":"a"},{"name":"b"}]}' }]);
  const names = await listSites(ctxOf(s2), { kvId: 'KV' });
  ok('listSites returns the hostnames', names.join(',') === 'a,b' && s2.calls[0].url.endsWith('/storage/kv/namespaces/KV/keys'));
  const s3 = stub([{ status: 200, body: '{"script":"c1-shop","kind":"shop"}' }]);
  const site = await readSite(ctxOf(s3), { kvId: 'KV', hostname: 'shop.example.com' });
  ok('readSite parses the entry', site && site.kind === 'shop');
  const s4 = stub([{ status: 404, body: '{"success":false,"errors":[{"code":10009}]}' }]);
  ok('readSite returns null for a missing key', (await readSite(ctxOf(s4), { kvId: 'KV', hostname: 'nope' })) === null);
  const s5 = stub();
  await removeSite(ctxOf(s5), { kvId: 'KV', hostname: 'shop.example.com' });
  ok('removeSite DELETEs the value', s5.calls[0].method === 'DELETE');
}

// 8b. listSites paging (#2960): a two-page success and each refusal, fast and offline.
{
  const page = (names, cursor) => ({ status: 200, body: JSON.stringify({ success: true, result: names.map((name) => ({ name })), result_info: cursor === undefined ? {} : { cursor } }) });
  const refuses = async (responses, re) => { try { await listSites(ctxOf(stub(responses)), { kvId: 'KV' }); return false; } catch (e) { return re.test(e.message); } };
  const s = stub([page(['a', 'b'], 'C1'), page(['c'], '')]);
  const names = await listSites(ctxOf(s), { kvId: 'KV' });
  ok('listSites follows the cursor across two pages and joins the names', names.join(',') === 'a,b,c' && s.calls.length === 2);
  ok('listSites sends the cursor of page one on the second request', !s.calls[0].url.includes('cursor') && s.calls[1].url.includes('cursor=C1'));
  ok('listSites refuses a repeated cursor', await refuses([page(['a'], 'C1'), page(['b'], 'C1')], /repeated cursor/));
  ok('listSites refuses a non-array result', await refuses([{ status: 200, body: '{"success":true,"result":{"name":"a"}}' }], /invalid key list/));
  ok('listSites refuses a key whose name is not a string', await refuses([{ status: 200, body: '{"success":true,"result":[{"name":7}]}' }], /invalid key list/));
  ok('listSites refuses a cursor that is not a string', await refuses([{ status: 200, body: '{"success":true,"result":[{"name":"a"}],"result_info":{"cursor":5}}' }], /invalid cursor/));
  ok('listSites refuses success:false', await refuses([{ status: 200, body: '{"success":false,"errors":[{"code":1,"message":"boom"}]}' }], /listSites\(\*\) failed/));
}


// 9. installWordPress (#215): HTTP install against the site, idempotent server-side.
{
  let n = 0;
  const f = async (url, init) => { n++; return { ok: true, status: 200, json: async () => ({ out: '{"installed":true,"user_id":7}' }) }; };
  const r = await installWordPress({ hostname: 'x.dev', spikeToken: 'tok', adminPassword: 'abcdefghijkl', fetchImpl: f });
  ok('installWordPress: success parses installed:true + user id, one call', r.installed === true && r.userId === 7 && n === 1);
  const r2 = await installWordPress({ hostname: 'x.dev', spikeToken: 'tok', adminPassword: 'abcdefghijkl', fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ out: '{"installed":"already"}' }) }) });
  ok('installWordPress: already-installed is idempotent success', r2.installed === true && r2.already === true);
  let threw = false; try { await installWordPress({ hostname: 'x.dev', adminPassword: 'abcdefghijkl', fetchImpl: async () => ({}) }); } catch { threw = true; }
  ok('installWordPress: no SPIKE_TOKEN throws (needs the site secret to authorize)', threw);
  threw = false; try { await installWordPress({ hostname: 'x.dev', spikeToken: 'tok', adminPassword: 'short', fetchImpl: async () => ({}) }); } catch { threw = true; }
  ok('installWordPress: an admin password under 12 chars throws', threw);
  let m = 0; const retryF = async () => { m++; if (m < 2) return { ok: false, status: 503, json: async () => ({}) }; return { ok: true, status: 200, json: async () => ({ out: '{"installed":true}' }) }; };
  const r3 = await installWordPress({ hostname: 'x.dev', spikeToken: 'tok', adminPassword: 'abcdefghijkl', fetchImpl: retryF, retries: 3, intervalMs: 1 });
  ok('installWordPress: retries a transient failure then succeeds', r3.installed === true && m === 2);
  // the dispatch-binding path routes via env.DISPATCHER.get(scriptName).fetch(), no public HTTP
  let got = null;
  const dispatcher = { get: (name) => { got = name; return { fetch: async (req) => { const h = req.headers.get('x-spike-token'); return { ok: true, status: 200, json: async () => ({ out: h === 'tok' ? '{"installed":true,"user_id":9}' : '{"installed":false,"error":"forbidden"}' }) }; } }; } };
  const rd = await installWordPress({ dispatcher, scriptName: 'site-blog', spikeToken: 'tok', adminPassword: 'abcdefghijkl' });
  ok('installWordPress: dispatch binding routes to site-<name> with x-spike-token (no public HTTP)', rd.installed === true && rd.userId === 9 && rd.via === 'dispatch' && got === 'site-blog');
}

// pagefeather#4514: the failure text of the try that ran the install is the one shown, whole, also after PHP error HTML.
{
  const clock = { t: 0, now() { return this.t; }, async sleep(ms) { this.t += ms; } };
  const fresh = `fresh ${'x'.repeat(286)} END`;
  const failure = (error, newInstall) => '<div id="error">WordPress database error</div>' + JSON.stringify({ installed: false, new_install: newInstall, error });
  let n = 0, threw = null;
  try {
    await installWordPress({ hostname: 'x.dev', spikeToken: 'tok', adminPassword: 'abcdefghijkl', intervalMs: 2000, clock,
      fetchImpl: async () => Response.json({ out: ++n === 1 ? failure(fresh, true) : JSON.stringify({ installed: false, new_install: false, error: 'repeat text' }) }) });
  } catch (e) { threw = e; }
  ok('4514: the new install failure is shown whole, not the later answer', threw !== null && n > 1 && threw.message.endsWith(`: ${fresh}`) && !threw.message.includes('repeat text'));
  let lone = null;
  try {
    await installWordPress({ hostname: 'x.dev', spikeToken: 'tok', adminPassword: 'abcdefghijkl', intervalMs: 2000, clock,
      fetchImpl: async () => Response.json({ out: failure('repeat text', false), errors: 'other' }) });
  } catch (e) { lone = e; }
  ok('4514: a failure after PHP error HTML shows the installer text', lone !== null && /: repeat text( \(still failing|$)/.test(lone.message));
  let warned = null;
  try {
    await installWordPress({ hostname: 'x.dev', spikeToken: 'tok', adminPassword: 'abcdefghijkl', intervalMs: 2000, clock,
      fetchImpl: async () => Response.json({ out: '<b>Warning</b>' + JSON.stringify({ installed: true, user_id: 1 }) }) });
  } catch (e) { warned = e; }
  ok('4514: success still needs the output to be the answer alone', warned !== null);
}

// pagefeather#4517: this path and site_said in deploy/install.sh clean the same input to the same text.
{
  const script = readFileSync(new URL('../../install.sh', import.meta.url), 'utf8');
  const fn = /^def site_said\(buf\):\n(?:[ \t].*\n|\n)+?(?=^def )/m.exec(script);
  assert.ok(fn, 'site_said is not in deploy/install.sh');
  const redact = /^def redact\(s\):\n(?:[ \t].*\n|\n)+?(?=^def )/m.exec(script);
  assert.ok(redact, 'redact is not in deploy/install.sh');
  const token = 'spike-token-4567', password = 'admin-password-4567';
  const said = '  a\u0000b\u001fc\u007fd\u0080e\u009ff\u00a0g\u00adh\u200bi\u202ej\u2028k\u2029l\u3000m\ufeffn\ue000o\ud800p\u{e0001}q\u00e9 ' + `T=${token} P=${password} ${token} ` + '\u{1F600}'.repeat(300);
  const out = JSON.stringify({ installed: false, new_install: true, error: said });
  const py = spawnSync('python3', ['-c', `import json, sys\ntoken, password, api_token = ${JSON.stringify(token)}, ${JSON.stringify(password)}, ""\n${redact[0]}\n${fn[0]}\nsys.stdout.buffer.write(site_said(sys.stdin.buffer.read()).encode("utf-8"))\n`], { input: JSON.stringify({ out }), encoding: 'utf8' });
  assert.equal(py.status, 0, py.stderr);
  let t = 0, threw = null;
  try {
    await installWordPress({ hostname: 'x.dev', spikeToken: token, adminPassword: password, intervalMs: 2000, clock: { now: () => t, sleep: async (ms) => { t += ms; } },
      fetchImpl: async () => Response.json({ out }) });
  } catch (e) { threw = e; }
  const node = threw.message.replace(/^.*?: (?=a )/, '').replace(/ \(still failing after the \d+ s install budget\)$/, '');
  ok('4517: the comparison saw the whole capped text', Array.from(py.stdout).length === 300);
  ok('4517: the Node path cleans the site text as install.sh does', node === py.stdout);
}

// pagefeather#4567: the site's error text never holds the token or the password, also across the 300 character cut.
{
  const v = { token: 'spike-token-4567', password: 'admin-password-4567' };
  for (const [what, error] of [['token', `bad ${v.token}!`], ['password', `bad ${v.password}!`],
    ['token across the cut', `${'x'.repeat(295)}${v.token}`], ['password across the cut', `${'x'.repeat(295)}${v.password}`]]) {
    let t = 0, threw = null;
    try {
      await installWordPress({ hostname: 'x.dev', spikeToken: v.token, adminPassword: v.password, intervalMs: 2000, clock: { now: () => t, sleep: async (ms) => { t += ms; } },
        fetchImpl: async () => Response.json({ out: JSON.stringify({ installed: false, new_install: true, error }) }) });
    } catch (e) { threw = e; }
    ok(`4567: no ${what} in the error`, threw !== null && !/spike|admin-pa|token-4567|password-4567/.test(threw.message) && /bad \[redacted\]!|x{295}\[reda/.test(threw.message));
  }
  // pagefeather#4516: the two refusals that ops.mjs knows are sent by the installer before wp_install.
  const before = INSTALL.slice(0, INSTALL.indexOf('wp_install( $title'));
  ok('4516: both refusals come before wp_install in the installer', ['admin password missing or shorter than 12', 'site title missing'].every((why) => before.includes(`'error' => '${why}'`)));
}

// pagefeather#1815 (TM-FR1208-ERNST 20, 21): the HTTP install waits at least 90 s ONLY for the dispatcher's own no-site 404 (its exact
// body and x-wfp-error), because KV caches a miss for about 60 s. 401, 403, another 404 and 5xx keep the short budget. The per-try
// log line holds the status and a fixed reason, never a header, a body or the token.
{
  const NOSITE = () => new Response('No site at this address.\n', { status: 404, headers: { 'x-wfp-error': 'no-site', 'content-type': 'text/plain' } });
  const GOOD = () => Response.json({ out: '{"installed":true,"user_id":3}' });
  const mkClock = () => { const c = { t: 1_000_000, slept: [] }; c.now = () => c.t; c.sleep = async (ms) => { c.slept.push(ms); c.t += ms; }; return c; };
  const args = { hostname: 'x.dev', spikeToken: 'SECRETTOKEN123', adminPassword: 'SECRETPASSWORD123', intervalMs: 2000 };
  // no-site for 80 s, then the site answers: installed on a first run
  {
    const clock = mkClock(); const t0 = clock.t; let n = 0; const logs = [];
    const r = await installWordPress({ ...args, retries: 6, clock, log: (l) => logs.push(l), fetchImpl: async () => (clock.t - t0 < 80_000 ? (n++, NOSITE()) : GOOD()) });
    ok('1815: no-site for 80 s, then 200: installed (far more than 6 tries)', r.installed === true && n > 6 && clock.t - t0 >= 80_000);
    ok('1815: each try logs the status and a fixed reason, nothing else', logs.length === n && logs.every((l) => /HTTP 404/.test(l) && /site map entry has not reached this edge/.test(l)));
  }
  // no-site forever: stops at 90 s, not before
  {
    const clock = mkClock(); const t0 = clock.t; let threw = null;
    try { await installWordPress({ ...args, retries: 6, clock, fetchImpl: async () => NOSITE() }); } catch (e) { threw = e; }
    const el = clock.t - t0;
    ok('1815: no-site forever: fails after at least 90 s and under 95 s', threw !== null && el >= 90_000 && el < 95_000);
  }
  // #2572: 401 and 403 fail on try 1 (a wrong token never waits); 404 and 5xx are waited out for the 120 s budget.
  const leak = (logs) => !logs.join('\n').match(/SECRETBODY|SECRETTOKEN|SECRETPASSWORD|x-spike-token|x-admin-password/);
  for (const [label, make] of [['401', () => new Response('Unauthorized SECRETBODY', { status: 401 })], ['403', () => new Response('Forbidden SECRETBODY', { status: 403 })]]) {
    const clock = mkClock(); const t0 = clock.t; let n = 0; const logs = []; let threw = null;
    try { await installWordPress({ ...args, retries: 6, clock, log: (l) => logs.push(l), fetchImpl: async () => (n++, make()) }); } catch (e) { threw = e; }
    ok(`2572: ${label} fails on try 1, no wait`, threw !== null && n === 1 && clock.t === t0 && /after 1 tries/.test(threw.message));
    ok(`2572: ${label}: the log has the status and no header, body or token`, logs.length === 1 && leak(logs) && /HTTP \d{3}/.test(logs[0]));
  }
  const waited = [
    ['503', () => new Response('SECRETBODY', { status: 503 })],
    ['404 with another body', () => new Response('SECRETBODY', { status: 404, headers: { 'x-wfp-error': 'no-site' } })],
    ['404 with no x-wfp-error', () => new Response('No site at this address.\n', { status: 404 })],
    ['404 with another x-wfp-error', () => new Response('No site at this address.\n', { status: 404, headers: { 'x-wfp-error': 'bad-entry' } })],
  ];
  for (const [label, make] of waited) {
    const clock = mkClock(); const t0 = clock.t; let n = 0; const logs = []; let threw = null;
    try { await installWordPress({ ...args, retries: 6, clock, log: (l) => logs.push(l), fetchImpl: async () => (n++, make()) }); } catch (e) { threw = e; }
    const el = clock.t - t0;
    ok(`2572: ${label} past the budget: fails after 100 s and within 120 s, naming the budget`, threw !== null && el >= 100_000 && el <= 120_000 && n > 6 && /120 s install budget/.test(threw.message));
    ok(`2572: ${label}: the log has the status and no header, body or token`, logs.length === n && leak(logs) && /HTTP \d{3}/.test(logs[0]));
    ok(`2572: ${label}: the wait grows from 2 s and stops at 10 s`, clock.slept[0] === 2000 && clock.slept[1] === 4000 && clock.slept[2] === 8000 && Math.max(...clock.slept) === 10_000);
  }
  // the w4 sequence (box run 2026-12-15): 404, 500, 500, 503, 503, 404, then 200
  {
    const clock = mkClock(); const seq = [404, 500, 500, 503, 503, 404]; let n = 0;
    const r = await installWordPress({ ...args, retries: 6, clock, fetchImpl: async () => (n < seq.length ? new Response('x', { status: seq[n++] }) : (n++, GOOD())) });
    ok('2572: the w4 sequence (404, 500, 500, 503, 503, 404, then 200) installs', r.installed === true && n === 7);
  }
  // a redirect is never followed and never waited on
  {
    const clock = mkClock(); let n = 0; let threw = null;
    try { await installWordPress({ ...args, clock, fetchImpl: async () => (n++, new Response('', { status: 302, headers: { location: 'https://other.example/' } })) }); } catch (e) { threw = e; }
    ok('2572: a redirect fails on try 1', threw !== null && n === 1 && /redirect/.test(threw.message));
  }
  // a different answer after no-site: the 503 is waited out on the budget, counted from the first try
  {
    const clock = mkClock(); const t0 = clock.t; let n = 0; let threw = null;
    try { await installWordPress({ ...args, clock, fetchImpl: async () => (n++ < 10 ? NOSITE() : new Response('x', { status: 503 })) }); } catch (e) { threw = e; }
    ok('2572: after no-site, a 503 is waited out on the budget from the first try', threw !== null && n > 10 && clock.t - t0 <= 120_000);
  }
  // finding 21: body.errors is cleaned and capped in the thrown message
  {
    const clock = mkClock(); let threw = null;
    const errs = [{ code: 1, message: 'bad\u0000thing ' + 'x'.repeat(5000) }];
    try { await installWordPress({ ...args, retries: 1, clock, fetchImpl: async () => Response.json({ errors: errs }) }); } catch (e) { threw = e; }
    ok('1815 F21: body.errors is capped at 300 characters and has no control character', threw !== null && threw.message.includes('x'.repeat(280)) && !threw.message.includes('x'.repeat(300)) && threw.message.length < 450 && !/[\u0000-\u001f]/.test(threw.message));
  }
}

// 7d. createKvNamespace (#201 Phase 1): the stable op name the next wave's b-dosql
// L2 KV descriptor reaches; it is the ensureKVNamespace implementation (one source).
{
  ok('createKvNamespace is the ensureKVNamespace op (alias, no second implementation)', createKvNamespace === ensureKVNamespace);
  const s = stub([{ status: 200, body: '{"success":true,"result":{"id":"L2KVID","title":"wp-wfp-blog-l2"}}' }]);
  const r = await createKvNamespace(ctxOf(s), 'wp-wfp-blog-l2');
  ok('createKvNamespace POSTs the namespaces endpoint and returns the id', s.calls[0].method === 'POST' && s.calls[0].url.endsWith(`/accounts/${ACCT}/storage/kv/namespaces`) && r.id === 'L2KVID');
}

// 7e. createQueue (#201 Phase 1): a Cloudflare Queue for the next wave's durable
// async-email descriptor (#190). POST, idempotent by name on a create conflict.
{
  const s = stub([{ status: 200, body: '{"success":true,"result":{"queue_id":"QID","queue_name":"b2-email"}}' }]);
  const r = await createQueue(ctxOf(s), 'b2-email');
  ok('createQueue POSTs /queues with {queue_name}', s.calls[0].method === 'POST' && s.calls[0].url.endsWith(`/accounts/${ACCT}/queues`) && JSON.parse(s.calls[0].body).queue_name === 'b2-email');
  ok('createQueue returns the created id', r.id === 'QID' && r.created === true);
  // A create conflict (409) falls back to a name lookup and reuses the queue.
  const s2 = stub([
    { status: 409, body: '{"success":false,"errors":[{"code":10019,"message":"queue already exists"}]}' },
    { status: 200, body: '{"success":true,"result":[{"queue_id":"EXIST","queue_name":"b2-email"}]}' },
  ]);
  const r2 = await createQueue(ctxOf(s2), 'b2-email');
  ok('createQueue treats an existing queue as idempotent success (found by name)', r2.id === 'EXIST' && r2.existed === true && s2.calls[1].method === 'GET');
  // A hard failure with no matching queue throws (the instrument can fail).
  const s3 = stub([
    { status: 403, body: '{"success":false,"errors":[{"code":9109,"message":"forbidden"}]}' },
  ]);
  let threw = false; try { await createQueue(ctxOf(s3), 'b2-email'); } catch { threw = true; }
  ok('createQueue throws on a non-conflict error', threw);
}

// 7f. createVectorizeIndex (#201 Phase 2): a per-site Vectorize index for the
// semantic-search descriptor. POST /vectorize/v2/indexes with the model preset,
// refuses an index it did not make (#1915), throws on any other error.
{
  const s = stub([{ status: 200, body: '{"success":true,"result":{"name":"wp-wfp-blog-search"}}' }]);
  const r = await createVectorizeIndex(ctxOf(s), 'wp-wfp-blog-search', { preset: '@cf/baai/bge-large-en-v1.5' });
  ok('createVectorizeIndex POSTs /vectorize/v2/indexes with {name, config.preset}',
    s.calls[0].method === 'POST' && s.calls[0].url.endsWith(`/accounts/${ACCT}/vectorize/v2/indexes`) &&
    JSON.parse(s.calls[0].body).name === 'wp-wfp-blog-search' &&
    JSON.parse(s.calls[0].body).config.preset === '@cf/baai/bge-large-en-v1.5');
  ok('createVectorizeIndex returns created on a fresh index', r.created === true && r.name === 'wp-wfp-blog-search');
  // #1915 (TM-FI1211-21, 22, 24, 28): a 409 or "exists" is a REFUSAL, never a reuse. The name is not proof.
  const exists = '{"success":false,"errors":[{"code":1000,"message":"index already exists"}]}';
  const s2 = stub([
    { status: 409, body: exists },
    { status: 200, body: '{"success":true,"result":[{"name":"wp-wfp-blog-search","description":"someone else"}]}' },
  ]);
  let e2 = null; try { await createVectorizeIndex(ctxOf(s2), 'wp-wfp-blog-search', { preset: '@cf/baai/bge-large-en-v1.5' }); } catch (e) { e2 = e; }
  ok('createVectorizeIndex REFUSES an existing index it cannot show it made (409), names it, and binds nothing (#1915)',
    e2 && e2.refused === true && /wp-wfp-blog-search/.test(e2.message) && /refused/.test(e2.message));
  ok('createVectorizeIndex makes no write after the refusal: one POST, one read, no DELETE (the index may be another site\'s)',
    s2.calls.length === 2 && s2.calls[0].method === 'POST' && s2.calls[1].method === 'GET');
  const s2b = stub([{ status: 400, body: '{"success":false,"errors":[{"code":3002,"message":"vectorize.index.already_exists"}]}' }, { status: 200, body: '{"success":true,"result":[{"name":"wp-wfp-blog-search"}]}' }]);
  let e2b = null; try { await createVectorizeIndex(ctxOf(s2b), 'wp-wfp-blog-search', { preset: '@cf/baai/bge-large-en-v1.5' }); } catch (e) { e2b = e; }
  ok('createVectorizeIndex REFUSES an "exists" error that is not a 409, and an index with no description (a pre-fix or hand-made one)', e2b && e2b.refused === true);
  const s2c = stub([{ status: 409, body: exists }, { status: 403, body: '{"success":false,"errors":[{"code":10000,"message":"forbidden"}]}' }]);
  let e2c = null; try { await createVectorizeIndex(ctxOf(s2c), 'wp-wfp-blog-search', { preset: '@cf/baai/bge-large-en-v1.5' }); } catch (e) { e2c = e; }
  ok('createVectorizeIndex REFUSES when the existing index cannot be read (an unreadable index is not an owned one)', e2c && e2c.refused === true);
  // A retry after a lost success: the create made the index, its answer was lost, the retry answers 409. The index carries THIS call's description.
  const calls3 = [];
  const lost = async (url, init) => {
    calls3.push({ url, method: init.method, body: init.body });
    if (init.method === 'POST') return { ok: false, status: 409, text: async () => exists };
    const d = JSON.parse(calls3[0].body).description;
    return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, result: [{ name: 'wp-wfp-blog-search', description: d }] }) };
  };
  const r3 = await createVectorizeIndex({ acct: ACCT, token: 'T', fetchImpl: lost }, 'wp-wfp-blog-search', { preset: '@cf/baai/bge-large-en-v1.5' });
  ok('createVectorizeIndex accepts an index that carries THIS call\'s own description (a retry after a lost success)', r3.created === true);
  ok('createVectorizeIndex sends a description in the create call itself, a fresh one each call',
    /^pagefeather-add:/.test(JSON.parse(calls3[0].body).description));
  const s3 = stub([{ status: 403, body: '{"success":false,"errors":[{"code":9109,"message":"forbidden"}]}' }]);
  let threw = false; try { await createVectorizeIndex(ctxOf(s3), 'wp-wfp-blog-search', { preset: '@cf/baai/bge-large-en-v1.5' }); } catch { threw = true; }
  ok('createVectorizeIndex throws on a non-conflict error', threw);
}

// #1063: placement. deployNamespaceScript sends it in the metadata only when given; placeNamespaceScript PATCHes
// the settings and trusts the ANSWER (a GET of the settings read {} while traffic was placed, live 2026-11-20).
{
  const s = stub();
  await deployNamespaceScript(ctxOf(s), { ns: 'n', name: 'site-x', mainModule: 'index.js', modules: [], compatibilityDate: '2026-07-01', placement: { mode: 'targeted', region: 'azure:westus2' } });
  const md = JSON.parse(await s.calls[0].body.get('metadata').text());
  ok('#1063 deployNamespaceScript sends placement in the metadata', JSON.stringify(md.placement) === JSON.stringify({ mode: 'targeted', region: 'azure:westus2' }));
  const s2 = stub();
  await deployNamespaceScript(ctxOf(s2), { ns: 'n', name: 'site-y', mainModule: 'index.js', modules: [], compatibilityDate: '2026-07-01' });
  ok('#1063 control: no placement given, none sent', JSON.parse(await s2.calls[0].body.get('metadata').text()).placement === undefined);
  const s3 = stub([{ status: 200, body: '{"success":true,"result":{"placement":{"mode":"targeted","region":"azure:westus2"}}}' }]);
  const r = await placeNamespaceScript(ctxOf(s3), { ns: 'n', name: 'site-x', placement: { mode: 'targeted', region: 'azure:westus2' } });
  const c = s3.calls[0];
  ok('#1063 placeNamespaceScript PATCHes the namespace script settings', c.method === 'PATCH' && c.url.endsWith('/workers/dispatch/namespaces/n/scripts/site-x/settings') && JSON.parse(await c.body.get('settings').text()).placement.region === 'azure:westus2' && r.placement.region === 'azure:westus2');
  const s4 = stub([{ status: 200, body: '{"success":true,"result":{"placement":{}}}' }]);
  let threw = false;
  try { await placeNamespaceScript(ctxOf(s4), { ns: 'n', name: 'site-x', placement: { mode: 'targeted', region: 'azure:westus2' } }); } catch (e) { threw = /did not echo the placement/.test(e.message); }
  ok('#1063 placeNamespaceScript fails when the answer does not echo the placement', threw);
}

// #1778: the Workers Cache config in the upload metadata, as wrangler 4.107.0 sends it for
// [cache] enabled = true + [exports.default.cache] false + [exports.Pages.cache] true.
{
  const WANT = { cache_options: { enabled: true }, exports: { default: { type: 'worker', cache: { enabled: false } }, Pages: { type: 'worker', cache: { enabled: true } } } };
  const s = stub();
  await deployNamespaceScript(ctxOf(s), { ns: 'n', name: 'site-c', mainModule: 'index.js', modules: [], compatibilityDate: '2026-07-01', pageCache: true });
  const m = JSON.parse(await s.calls[0].body.get('metadata').text());
  ok('#1778 deployNamespaceScript pageCache sends cache_options enabled', JSON.stringify(m.cache_options) === JSON.stringify(WANT.cache_options));
  ok('#1778 deployNamespaceScript pageCache sends exports: default uncached, Pages cached', JSON.stringify(m.exports) === JSON.stringify(WANT.exports));
  const s2 = stub();
  await deployNamespaceScript(ctxOf(s2), { ns: 'n', name: 'site-c', mainModule: 'index.js', modules: [], compatibilityDate: '2026-07-01' });
  const m2 = JSON.parse(await s2.calls[0].body.get('metadata').text());
  ok('#1778 control: pageCache not asked, no cache_options and no exports', m2.cache_options === undefined && m2.exports === undefined);
  const s3 = stub();
  await updateNamespaceScript(ctxOf(s3), { ns: 'n', name: 'site-c', mainModule: 'index.js', modules: [], compatibilityDate: '2026-07-01', pageCache: true });
  const m3 = JSON.parse(await s3.calls[0].body.get('metadata').text());
  ok('#1778 updateNamespaceScript pageCache sends the same cache_options and exports', JSON.stringify(m3.cache_options) === JSON.stringify(WANT.cache_options) && JSON.stringify(m3.exports) === JSON.stringify(WANT.exports));
}

// 7c. #1481: R2 blocks re-creating a bucket name for 60 s after its delete: HTTP 409, code 10073 (measured 2026-11-28). That is
// NOT "already exists". It was swallowed as existed, and the script upload then failed with 10085 "bucket not found".
{
  const blocked = { status: 409, body: JSON.stringify({ success: false, errors: [{ code: 10073, message: 'Bucket was deleted at T; same-name recreation is blocked until T+60s' }] }) };
  let threw = null;
  try { await createR2Bucket(ctxOf(stub([blocked])), 'wp-wfp-late-media'); } catch (e) { threw = e; }
  ok('#1481 a 409 with code 10073 (recently deleted name) is an error, not "existed"', threw !== null && /10073/.test(threw.message) && /blocked until/.test(threw.message));
  const exists = { status: 409, body: JSON.stringify({ success: false, errors: [{ code: 10004, message: 'The bucket you tried to create already exists' }] }) };
  const r = await createR2Bucket(ctxOf(stub([exists])), 'wp-wfp-there-media');
  ok('#1481 a 409 with code 10004 is still "existed"', r.existed === true && r.created === false);
  const bare = await createR2Bucket(ctxOf(stub([{ status: 409, body: JSON.stringify({ success: false, errors: [] }) }])), 'wp-wfp-bare-media');
  ok('#1481 a bare 409 is still "existed" (as before)', bare.existed === true);
}

// #2901: a new workers.dev route can answer 404 or 500 while becoming ready.
{
  const responses = [
    new Response(null, { status: 404 }), new Response(null, { status: 500 }),
    Response.json({ complete: false }), Response.json({ versioned: true }), Response.json({ complete: true }),
  ];
  const calls = [], waits = [];
  const result = await ensureCacheVersions({
    hostname: 'fresh.example.test', spikeToken: 'fixture-token', statusRetries: 2,
    sleep: async (ms) => waits.push(ms),
    fetchImpl: async (url, init) => {
      calls.push(init.method + ' ' + new URL(url).searchParams.get('op'));
      return responses.shift();
    },
  }).catch((e) => e);
  ok('a new route retries cache status before installing the table',
    result.complete && result.installed && waits.length === 2
    && calls.join(',') === 'GET status,GET status,GET status,POST install,GET status');

  const methods = [];
  const failure = await ensureCacheVersions({
    hostname: 'fresh.example.test', spikeToken: 'fixture-token', statusRetries: 2,
    sleep: async () => {},
    fetchImpl: async (_url, init) => {
      methods.push(init.method);
      return init.method === 'GET' ? Response.json({ complete: false }) : new Response(null, { status: 500 });
    },
  }).catch((e) => e);
  ok('a failed cache install is never sent again',
    methods.join(',') === 'GET,POST' && /op=install: HTTP 500/.test(failure.message));
}

// pagefeather#4024: a 5xx answer that says installed or already is not a clean success: /_install could not change the object cache
// token. The install is asked again, on both paths; a password this call set is never reported as "already".
{
  const reply = (status, out) => new Response(JSON.stringify({ out, errors: [] }), { status, headers: { 'content-type': 'application/json' } });
  const TRUE = (status = 200) => reply(status, '{"installed":true,"user_id":7}');
  const ALREADY = (status = 200) => reply(status, '{"installed":"already"}');
  const NONE = () => reply(503, '');
  const mkClock = () => { const c = { t: 1_000_000 }; c.now = () => c.t; c.sleep = async (ms) => { c.t += ms; }; return c; };
  for (const via of ['http', 'dispatch']) {
    const run = async (answers) => {
      let n = 0;
      const next = async () => { const a = answers[Math.min(n, answers.length - 1)]; n++; return a(); };
      const how = via === 'http' ? { hostname: 'x.dev', fetchImpl: next } : { scriptName: 'site-x', dispatcher: { get: () => ({ fetch: next }) } };
      let r, error;
      try { r = await installWordPress({ spikeToken: 'tok', adminPassword: 'abcdefghijkl', retries: 3, intervalMs: 2000, budgetMs: 20000, clock: mkClock(), ...how }); }
      catch (e) { error = (e && e.message) || String(e); }
      return { r: r || {}, error, n };
    };
    const a = await run([() => TRUE(503), () => ALREADY()]);
    ok(`4024 ${via}: 503 installed, then 200 already: asked again, and this call set the password`, a.n === 2 && a.r.installed === true && a.r.already === false && a.r.userId === 7 && a.r.cacheNotDropped === undefined && a.r.earlierReplyUncertain === undefined);
    const b = await run([() => TRUE(503), () => ALREADY(503)]);
    ok(`4024 ${via}: 503 until the tries run out after an install: no throw, installed here, and flagged`, b.n > 1 && !b.error && b.r.installed === true && b.r.already === false && b.r.userId === 7 && b.r.cacheNotDropped === true);
    const b2 = await run([() => TRUE(503), NONE]);
    ok(`4024 ${via}: 503 installed, then only 503 with no install result: the install is still reported, flagged`, b2.n > 1 && !b2.error && b2.r.installed === true && b2.r.already === false && b2.r.cacheNotDropped === true);
    const c = await run([() => ALREADY(503), () => ALREADY()]);
    ok(`4024 ${via}: 503 already, then 200 already: asked again, stays already, no flag, nothing uncertain`, c.n === 2 && c.r.already === true && c.r.cacheNotDropped === undefined && c.r.earlierReplyUncertain === undefined);
    const c2 = await run([() => ALREADY(503)]);
    ok(`4024 ${via}: only 503 already until the tries run out: stays already, and flagged`, c2.n > 1 && c2.r.installed === true && c2.r.already === true && c2.r.cacheNotDropped === true && c2.r.earlierReplyUncertain === undefined);
    const d = await run([NONE]);
    ok(`4024 ${via}: 503 with no install result still fails after the tries`, d.n > 1 && /HTTP 503/.test(d.error || ''));
  }
  // a lost first answer, then 503 already: the lost answer may have set the password, so that stays uncertain
  {
    let n = 0;
    const r = await installWordPress({ hostname: 'x.dev', spikeToken: 'tok', adminPassword: 'abcdefghijkl', intervalMs: 2000, budgetMs: 20000, clock: mkClock(),
      fetchImpl: async () => { if (n++ === 0) throw new Error('lost'); return ALREADY(503); } });
    ok('4024: a lost answer, then 503 already until the tries run out: already, uncertain and flagged', r.already === true && r.earlierReplyUncertain === true && r.cacheNotDropped === true);
  }
}

// pagefeather#4029 to #4032: what the operator is told after an install.
{
  const reply = (status, out) => new Response(JSON.stringify({ out, errors: [] }), { status, headers: { 'content-type': 'application/json' } });
  const mkClock = () => { const c = { t: 1_000_000 }; c.now = () => c.t; c.sleep = async (ms) => { c.t += ms; }; return c; };
  const run = async (via, answers) => {
    let n = 0;
    const next = async () => { const a = answers[Math.min(n, answers.length - 1)]; n++; return a(); };
    const how = via === 'http' ? { hostname: 'x.dev', fetchImpl: next } : { scriptName: 'site-x', dispatcher: { get: () => ({ fetch: next }) } };
    let r = {}, error;
    try { r = await installWordPress({ spikeToken: 'tok', adminPassword: 'abcdefghijkl', retries: 3, intervalMs: 2000, budgetMs: 20000, clock: mkClock(), ...how }); }
    catch (e) { error = e; }
    return { r, error, n };
  };
  const LOST = () => { throw new Error('lost'); };
  const ALREADY = () => reply(200, '{"installed":"already"}');
  for (const via of ['http', 'dispatch']) {
    const a = await run(via, [LOST, ALREADY]);
    ok(`4031 ${via}: a lost answer, then already: uncertain`, a.r.already === true && a.r.earlierReplyUncertain === true);
    const b = await run(via, [() => reply(500, ''), ALREADY]);
    ok(`4031 ${via}: a 500 with no install result, then already: uncertain`, b.r.already === true && b.r.earlierReplyUncertain === true);
    const c = await run(via, [LOST]);
    ok(`4031 ${via}: every answer lost: the error says the password may be set`, c.error && c.error.earlierReplyUncertain === true);
    const c2 = await run(via, [() => reply(401, '')]);
    ok(`4031 ${via}: only refusals: nothing is uncertain`, c2.error && c2.error.earlierReplyUncertain === false);
    const d = await run(via, [() => reply(200, '{"installed":true,"password_set":false,"user_id":1}')]);
    ok(`4032 ${via}: installed with password_set false is "already", not a password this call set`, d.r.installed === true && d.r.already === true && d.r.earlierReplyUncertain === undefined);
    const d2 = await run(via, [LOST, () => reply(200, '{"installed":true,"password_set":false,"user_id":1}')]);
    ok(`4032 ${via}: password_set false after a lost answer: the password is known not to work`, d2.r.already === true && d2.r.earlierReplyUncertain === undefined);
    const e = await run(via, [() => reply(200, '{"installed":true,"password_set":true,"user_id":1}')]);
    ok(`4032 ${via}: installed with password_set true is a password this call set`, e.r.already === false);
  }
  const why = { 401: 'the site refused the token', 302: 'the site answered with a redirect, which is not followed' };
  for (const [status, text] of Object.entries(why)) {
    const r = (await run('http', [() => reply(503, '{"installed":true,"user_id":7}'), () => new Response(null, { status: Number(status) })])).r;
    ok(`4030: 503 installed, then ${status}: the warning names it`, r.installed === true && r.cacheNotDroppedReason === text && installCacheWarning(r) === `${INSTALL_CACHE_WARNING} The last try got no install answer: ${text}.`);
  }
  const plain = (await run('http', [() => reply(503, '{"installed":true,"user_id":7}')])).r;
  ok('4030: 503 to the end: the plain warning, no reason', plain.cacheNotDropped === true && plain.cacheNotDroppedReason === undefined && installCacheWarning(plain) === INSTALL_CACHE_WARNING);
  ok('4029: the warning asks for no step and says when the entries expire', !/run the install/.test(INSTALL_CACHE_WARNING) && /do not need to do anything/.test(INSTALL_CACHE_WARNING) && /24 hours/.test(INSTALL_CACHE_WARNING));
  ok('4029: no warning without cacheNotDropped', installCacheWarning({ installed: true }) === null && installCacheWarning(null) === null);
}

console.log(fail === 0 ? `all passed (${pass})` : `${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
