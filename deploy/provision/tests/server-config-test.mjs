// Unit test of the Worker security boundary (#182): the pure pieces of
// server-config.mjs, isolated from fetch. Proves each guard can go BOTH ways
// (reject AND accept), so none is a check that only ever fails or only ever
// passes.
process.env.CF_RETRY_BASE_S = '0'; // #2078: a stand-in that answers 5xx, 429 or 10002 is retried by cfFetch; no real pause between the tries
import { createHash } from 'node:crypto';
import {
  authorize, validateRequest, resolveBase, selectToken, deriveTarget, buildServerCfg, BadRequest, UpstreamError,
  refuseImpossibleOperatorPlan, parseOperatorApproachA, assertApproachAHyperdrive, tablePrefixForName,
} from '../server-config.mjs';

let pass = 0, fail = 0;
const ok = (n, c) => { if (c) { pass++; console.log('PASS', n); } else { fail++; console.log('FAIL', n); } };
const throwsWith = async (fn, re) => { try { await fn(); return false; } catch (e) { return re.test(e.message); } };

const BASES = JSON.stringify({ 'skyphusionwp.dev': { saasZoneId: 'Z1', workersSubdomain: 'skyphusionwp' } });
const reqWith = (auth) => new Request('https://p/', { method: 'POST', headers: auth == null ? {} : { authorization: auth } });

// authorize: constant-time bearer compare, fail closed.
ok('authorize: correct secret passes', (await authorize(reqWith('Bearer s3cr3t'), { PROVISION_AUTH: 's3cr3t' })) === true);
ok('authorize: wrong secret fails', (await authorize(reqWith('Bearer nope'), { PROVISION_AUTH: 's3cr3t' })) === false);
ok('authorize: a different-length secret fails (no length leak crash)', (await authorize(reqWith('Bearer short'), { PROVISION_AUTH: 'a-much-longer-secret-value' })) === false);
ok('authorize: no Authorization header fails', (await authorize(reqWith(null), { PROVISION_AUTH: 's3cr3t' })) === false);
ok('authorize: a non-Bearer scheme fails', (await authorize(reqWith('Basic s3cr3t'), { PROVISION_AUTH: 's3cr3t' })) === false);
ok('authorize: no configured secret fails CLOSED', (await authorize(reqWith('Bearer anything'), {})) === false);
ok('authorize: a non-string PROVISION_AUTH (a bound KV/R2/Secrets object) fails closed', (await authorize(reqWith('Bearer x'), { PROVISION_AUTH: { not: 'a string' } })) === false);

// validateRequest: only kind/name/domain survive; extras are dropped.
{
  const out = validateRequest({ kind: 'wp', name: 'blog', domain: 'skyphusionwp.dev', modules: [1], kvId: 'x', secrets: { a: 1 } });
  ok('validateRequest: returns ONLY kind/name/domain', JSON.stringify(Object.keys(out).sort()) === '["domain","kind","name"]');
  ok('validateRequest: rejects a bad name', await throwsWith(() => validateRequest({ kind: 'wp', name: 'Bad_Name', domain: 'skyphusionwp.dev' }), /name must be/));
  ok('validateRequest: rejects a bad kind', await throwsWith(() => validateRequest({ kind: 'x', name: 'blog', domain: 'skyphusionwp.dev' }), /kind must be/));
  ok('validateRequest: rejects the retired shop kind (#214)', await throwsWith(() => validateRequest({ kind: 'shop', name: 'blog', domain: 'skyphusionwp.dev' }), /retired/));
  const said = (kinds) => { try { validateRequest({ kind: 'store', name: 'blog', domain: 'skyphusionwp.dev' }, { kinds }); } catch (e) { return e.message; } return ''; };
  ok('4557: a caller limited to wp is not told to send kind a, and is told the b-dosql store is unsupported', !/kind "a"|use kind/.test(said(['wp'])) && /a store uses MySQL\. .*experimental and unsupported/.test(said(['wp'])));
  ok('4557: a caller that may send kind a is told to', /a store uses MySQL \(kind "a"\)/.test(said(['wp', 'a'])));
  ok('validateRequest: rejects a missing domain', await throwsWith(() => validateRequest({ kind: 'wp', name: 'blog' }), /domain is required/));
  ok('validateRequest: rejects a reserved name (www)', await throwsWith(() => validateRequest({ kind: 'wp', name: 'www', domain: 'skyphusionwp.dev' }), /reserved/));
  ok('validateRequest: rejects a demo-lane name (caller cannot pick the demo lane)', await throwsWith(() => validateRequest({ kind: 'wp', name: 'demo-abc123def45678', domain: 'skyphusionwp.dev' }), /reserved/));
  let isBadRequest = false;
  try { validateRequest({}); } catch (e) { isBadRequest = e instanceof BadRequest; }
  ok('validateRequest: errors are BadRequest (map to 400)', isBadRequest);
}

// resolveBase: an owned base resolves; an unowned one is a BadRequest.
ok('resolveBase: an owned base resolves to its zone', resolveBase({ WFP_BASES: BASES }, 'skyphusionwp.dev').saasZoneId === 'Z1');
ok('resolveBase: an unowned base is BadRequest', await throwsWith(() => resolveBase({ WFP_BASES: BASES }, 'evil.com'), /not an owned base/));
ok('resolveBase: a prototype key (__proto__) is not a base (Object.hasOwn)', await throwsWith(() => resolveBase({ WFP_BASES: BASES }, '__proto__'), /not an owned base/));

// selectToken: wp and a share the restricted token; shop is gone.
ok('selectToken: wp -> the restricted token', selectToken({ WP_PROVISION_TOKEN: 'WP', SHOP_PROVISION_TOKEN: 'SHOP' }, 'wp') === 'WP');
ok('selectToken: a -> the same restricted token (CLI / Worker parity)', selectToken({ WP_PROVISION_TOKEN: 'WP' }, 'a') === 'WP');
ok('selectToken: shop THROWS (c1 retired #214, one restricted token only)', await throwsWith(() => selectToken({ WP_PROVISION_TOKEN: 'WP' }, 'shop'), /only .wp. and .a.|unknown kind/));
ok('selectToken: a missing token throws', await throwsWith(() => selectToken({}, 'wp'), /WP_PROVISION_TOKEN/));
ok('selectToken: an unknown kind THROWS, never falls through to the elevated token', await throwsWith(() => selectToken({ WP_PROVISION_TOKEN: 'WP', SHOP_PROVISION_TOKEN: 'SHOP' }, 'evil'), /unknown kind/));

// deriveTarget: server-built routing, no caller input beyond name + base choice.
{
  const env = { WFP_BASES: BASES, WFP_KV_ID: 'KV', WFP_NAMESPACE: 'wp-wfp' };
  const wp = deriveTarget(env, { kind: 'wp', name: 'blog', domain: 'skyphusionwp.dev' });
  ok('deriveTarget wp: script, hostname, zone, kv from the server',
    wp.script === 'site-blog' && wp.hostname === 'blog.skyphusionwp.dev' && wp.saasZoneId === 'Z1' && wp.kvId === 'KV' && wp.namespace === 'wp-wfp');
  const shop = deriveTarget(env, { kind: 'shop', name: 'store', domain: 'skyphusionwp.dev' });
  ok('deriveTarget shop: workers.dev hostname off the base subdomain',
    shop.script === 'c1-store' && shop.hostname === 'c1-store.skyphusionwp.workers.dev');
}

// Kind 'a' (#431): default kinds stay wp-only; Path A passes kinds ['wp','a'].
{
  ok('validateRequest: the DEFAULT kinds still refuse kind a (Path A passes kinds explicitly)', await throwsWith(() => validateRequest({ kind: 'a', name: 'mystore', domain: 'skyphusionwp.dev' }), /kind must be "wp"/));
  const a = validateRequest({ kind: 'a', name: 'mystore', domain: 'skyphusionwp.dev', hyperdriveId: 'f'.repeat(32) }, { kinds: ['wp', 'a'] });
  ok('validateRequest: a caller that allows a gets it, and a hyperdriveId in the body is DROPPED', a.kind === 'a' && JSON.stringify(Object.keys(a).sort()) === '["domain","kind","name"]');
  ok('validateRequest: with kinds wp+a an unknown kind still fails', await throwsWith(() => validateRequest({ kind: 'x', name: 'mystore', domain: 'skyphusionwp.dev' }, { kinds: ['wp', 'a'] }), /kind must be one of "wp", "a"/));
}

// Operator Path A plan gates and approach A parse (#431 Worker slice).
{
  ok('tablePrefixForName: hyphens become underscores', tablePrefixForName('my-store') === 'wp_my_store_');
  ok('refuseImpossible: kind a + plan free is BLOCKED with the Free Fail cite', await throwsWith(() => refuseImpossibleOperatorPlan({ plan: 'free' }, 'a'), /BLOCKED.*Free.*2026-11-05|#431/));
  ok('refuseImpossible: surface free-single is BLOCKED for any kind', await throwsWith(() => refuseImpossibleOperatorPlan({ surface: 'free-single' }, 'wp'), /BLOCKED.*deploy\/deploy\.sh|#294|#328/));
  ok('refuseImpossible: paid plan with kind a is quiet', (() => { refuseImpossibleOperatorPlan({ plan: 'paid' }, 'a'); return true; })());

  const HD = 'a'.repeat(32);
  const opts = parseOperatorApproachA({ database: HD.toUpperCase(), placement: 'azure:westus2', store: true }, 'my-store');
  ok('parseOperatorApproachA: lowercases the id, sets prefix and placement and store',
    opts.hyperdriveId === HD && opts.tablePrefix === 'wp_my_store_'
    && JSON.stringify(opts.placement) === JSON.stringify({ mode: 'targeted', region: 'azure:westus2' }) && opts.store === true);
  ok('parseOperatorApproachA: placement none is null (CLI --placement none)', parseOperatorApproachA({ database: HD, placement: 'none' }, 'x').placement === null);
  ok('parseOperatorApproachA: missing database is 400', await throwsWith(() => parseOperatorApproachA({ placement: 'none' }, 'x'), /Hyperdrive config id|database/));
  ok('parseOperatorApproachA: missing placement is 400', await throwsWith(() => parseOperatorApproachA({ database: HD }, 'x'), /placement/));
}

{
  const HD = 'c'.repeat(32);
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method });
    if (/\/hyperdrive\/configs\//.test(url)) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, result: { id: HD, name: 'hd', origin: { scheme: 'mysql', host: 'h', database: 'd' }, caching: { disabled: true } } }) };
    }
    return { ok: false, status: 500, text: async () => '{}' };
  };
  const okHd = await assertApproachAHyperdrive({ acct: 'ACCT', token: 'TOK', fetchImpl }, HD);
  ok('assertApproachAHyperdrive: mysql + caching off passes', okHd.id === HD && calls.length === 1);

  const badCache = async (url) => ({ ok: true, status: 200, text: async () => JSON.stringify({ success: true, result: { id: HD, origin: { scheme: 'mysql' }, caching: { disabled: false } } }) });
  ok('assertApproachAHyperdrive: caching on is refused', await throwsWith(() => assertApproachAHyperdrive({ acct: 'ACCT', token: 'TOK', fetchImpl: badCache }, HD), /caches queries|caching/));

  const forbidden = async () => ({ ok: false, status: 403, text: async () => JSON.stringify({ success: false, errors: [] }) });
  ok('assertApproachAHyperdrive: 403 is BLOCKED Hyperdrive Read', await throwsWith(() => assertApproachAHyperdrive({ acct: 'ACCT', token: 'TOK', fetchImpl: forbidden }, HD), /BLOCKED.*Hyperdrive Read|#431/));

  const up5 = async () => ({ ok: false, status: 502, text: async () => JSON.stringify({ success: false, errors: [{ code: 10000 }] }) });
  let upErr;
  try { await assertApproachAHyperdrive({ acct: 'ACCT', token: 'TOK', fetchImpl: up5 }, HD); } catch (e) { upErr = e; }
  ok('assertApproachAHyperdrive: Cloudflare 5xx is UpstreamError not BadRequest', upErr instanceof UpstreamError && !(upErr instanceof BadRequest) && upErr.status === 502 && /HTTP 502/.test(upErr.message));

  const up429 = async () => ({ ok: false, status: 429, text: async () => JSON.stringify({ success: false, errors: [] }) });
  let rateErr;
  try { await assertApproachAHyperdrive({ acct: 'ACCT', token: 'TOK', fetchImpl: up429 }, HD); } catch (e) { rateErr = e; }
  ok('assertApproachAHyperdrive: Cloudflare 429 is UpstreamError status 503', rateErr instanceof UpstreamError && rateErr.status === 503 && /HTTP 429/.test(rateErr.message));
}
{
  const WD = JSON.stringify({ 'workers.dev': { workersDev: true, subdomain: 'acme' } });
  const files = new Map([['bundles/a/v1/index-a-lean.js', 'export default {}'], ['bundles/a/v1/x-site.zip', 'zip'], ['bundles/b-dosql/v1/index.js', 'export default {}']]);
  const BUNDLES = {
    list: async ({ prefix }) => ({ objects: [...files.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })) }),
    get: async (key) => (files.has(key) ? { text: async () => files.get(key), arrayBuffer: async () => new TextEncoder().encode(files.get(key)).buffer } : null),
  };
  const env = { WFP_BASES: WD, WFP_KV_ID: 'KV', WFP_NAMESPACE: 'pagefeather', BUNDLES, A_BUNDLE_PREFIX: 'bundles/a/v1/', WP_BUNDLE_PREFIX: 'bundles/b-dosql/v1/' };
  const HD = 'b'.repeat(32);
  const cfg = await buildServerCfg(env, { kind: 'a', name: 'mystore', domain: 'workers.dev', hyperdriveId: HD, tablePrefix: 'wp_mystore_' });
  const b = Object.fromEntries(cfg.resourceBindings.map((x) => [x.name, x]));
  ok('buildServerCfg a: kind a, main index-a-lean.js, the a bundle only', cfg.kind === 'a' && cfg.mainModule === 'index-a-lean.js' && cfg.modules.map((m) => m.name).sort().join(',') === 'index-a-lean.js,x-site.zip');
  ok('buildServerCfg a: the HYPERDRIVE binding is the given id', b.HYPERDRIVE && b.HYPERDRIVE.type === 'hyperdrive' && b.HYPERDRIVE.id === HD);
  ok('buildServerCfg a: the table prefix rides PHP_ENV', b.PHP_ENV && JSON.parse(b.PHP_ENV.text).WP_TABLE_PREFIX === 'wp_mystore_');
  ok('buildServerCfg a: no Durable Object and no SQLite migration', !cfg.resourceBindings.some((x) => x.type === 'durable_object_namespace') && Array.isArray(cfg.sqliteClasses) && cfg.sqliteClasses.length === 0);
  ok('buildServerCfg a: the OC_KV namespace is created by the core', JSON.stringify(cfg.kvNamespaces) === JSON.stringify([{ title: 'wp-wfp-mystore-oc', binding: 'OC_KV' }]) && b.OC_KV && b.OC_KV.type === 'kv_namespace');
  ok('buildServerCfg a: the workers.dev hostname and script, as a wp site', cfg.hostname === 'wp-mystore.acme.workers.dev' && b.SITE_ORIGIN.text === 'https://wp-mystore.acme.workers.dev');
  ok('buildServerCfg a: secrets WP_SALT and SPIKE_TOKEN, generated', typeof cfg.secrets.WP_SALT === 'string' && cfg.secrets.WP_SALT.length > 20 && typeof cfg.secrets.SPIKE_TOKEN === 'string');
  ok('buildServerCfg a: the default sql_mode (#4514)', b.HYPERDRIVE_SQL_MODE?.text === 'ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION');
  ok('buildServerCfg a: refuses a bad Hyperdrive id', await throwsWith(() => buildServerCfg(env, { kind: 'a', name: 'mystore', domain: 'workers.dev', hyperdriveId: 'not-an-id', tablePrefix: 'wp_mystore_' }), /Hyperdrive config id/));
  ok('buildServerCfg a: refuses a missing Hyperdrive id', await throwsWith(() => buildServerCfg(env, { kind: 'a', name: 'mystore', domain: 'workers.dev', tablePrefix: 'wp_mystore_' }), /Hyperdrive config id/));
  ok('buildServerCfg a: refuses a table prefix that does not end in _', await throwsWith(() => buildServerCfg(env, { kind: 'a', name: 'mystore', domain: 'workers.dev', hyperdriveId: HD, tablePrefix: 'wp_mystore' }), /table prefix/));
  // #1063: the placement region, next to the database.
  const placed = await buildServerCfg(env, { kind: 'a', name: 'mystore', domain: 'workers.dev', hyperdriveId: HD, tablePrefix: 'wp_mystore_', placementRegion: 'azure:westus2' });
  ok('#1063 buildServerCfg a: a placement region becomes placement {mode: targeted, region}', JSON.stringify(placed.placement) === JSON.stringify({ mode: 'targeted', region: 'azure:westus2' }));
  ok('#1063 buildServerCfg a: no region, no placement (the caller decides when it is required)', cfg.placement === undefined);
  ok('#1063 buildServerCfg a: refuses a bad placement region', await throwsWith(() => buildServerCfg(env, { kind: 'a', name: 'mystore', domain: 'workers.dev', hyperdriveId: HD, tablePrefix: 'wp_mystore_', placementRegion: 'westus2' }), /placement region/));
  ok('buildServerCfg a: refuses a table prefix with a quote', await throwsWith(() => buildServerCfg(env, { kind: 'a', name: 'mystore', domain: 'workers.dev', hyperdriveId: HD, tablePrefix: "wp_'x_" }), /table prefix/));
  ok('buildServerCfg a: refuses a demo', await throwsWith(() => buildServerCfg(env, { kind: 'a', name: 'mystore', domain: 'workers.dev', hyperdriveId: HD, tablePrefix: 'wp_mystore_', demo: true }), /demo/));
  const wp = await buildServerCfg(env, { kind: 'wp', name: 'blog', domain: 'workers.dev' });
  ok('control: a wp site still builds from the b-dosql bundle with its Durable Object', wp.kind === 'wp' && wp.mainModule === 'index.js' && wp.sqliteClasses.includes('PhpRuntime') && !wp.resourceBindings.some((x) => x.type === 'hyperdrive'));
}

// #1036: a manifest that names assetsIndexSha256 with no pack index must be refused.
// Copying only the modules (deploy/release/README.md) used to deploy empty zips and no ASSETS.
{
  const enc = new TextEncoder();
  const sha = (s) => createHash('sha256').update(s).digest('hex');
  const oc = enc.encode('oc');
  const index = JSON.stringify({
    schema: 1, buildId: 'bid', opcache: { id: 'bid' }, site: null,
    files: [{ asset: 'oc-0.zip', path: '/_pf/bid/oc-0.zip', size: oc.byteLength, sha256: sha(oc), hash: 'a'.repeat(32), kind: 'opcache' }],
  });
  const prefix = 'bundles/b-dosql/v1/';
  function bundles(entries) {
    const files = new Map(Object.entries(entries));
    return {
      list: async ({ prefix: p }) => ({ objects: [...files.keys()].filter((k) => k.startsWith(p)).map((key) => ({ key })) }),
      get: async (key) => (files.has(key) ? { text: async () => files.get(key), arrayBuffer: async () => enc.encode(files.get(key)).buffer } : null),
    };
  }
  const base = {
    WFP_BASES: JSON.stringify({ 'workers.dev': { workersDev: true, subdomain: 'acme' } }),
    WFP_KV_ID: 'KV', WFP_NAMESPACE: 'pagefeather', WP_BUNDLE_PREFIX: prefix,
  };
  const module = { [prefix + 'index.js']: 'export default {}' };
  async function built(entries) {
    const cfg = await buildServerCfg({ ...base, BUNDLES: bundles({ ...module, ...entries }) }, { kind: 'wp', name: 'blog', domain: 'workers.dev' });
    if (typeof cfg.attachRemotePacks === 'function') await cfg.attachRemotePacks();
    return cfg;
  }
  const plainVar = (cfg, name) => (cfg.resourceBindings || []).find((b) => b.type === 'plain_text' && b.name === name);
  let missing = '';
  try { await built({ [prefix + 'manifest.json']: JSON.stringify({ assetsIndexSha256: 'b'.repeat(64) }) }); }
  catch (e) { missing = e.message; }
  ok('manifest.json names assetsIndexSha256 and the index is missing: refused', /remote-packs-index.json is missing/.test(missing));
  const older = await built({ [prefix + 'manifest.json']: JSON.stringify({ schema: 1, modules: [] }) });
  ok('control: a manifest with no assetsIndexSha256 and no index still builds, with no packs', !older.assets && !plainVar(older, 'OPCACHE_REMOTE'));
  const full = await built({
    [prefix + 'manifest.json']: JSON.stringify({ assetsIndexSha256: 'c'.repeat(64) }),
    [prefix + 'remote-packs-index.json']: index,
    [prefix + 'assets/_pf/bid/oc-0.zip']: new TextDecoder().decode(oc),
  });
  ok('control: a manifest, the index and the pack attaches OPCACHE_REMOTE and the asset',
    full.assets && full.assets.files.length === 1 && full.assets.files[0].path === '/_pf/bid/oc-0.zip'
    && plainVar(full, 'OPCACHE_REMOTE') && plainVar(full, 'OPCACHE_REMOTE').text === 'on' && !plainVar(full, 'SITE_REMOTE'));
}

console.log(fail === 0 ? `all passed (${pass})` : `${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
