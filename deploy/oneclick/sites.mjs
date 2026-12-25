// The site manager's work (#414): every site is made through deploy/provision
// (buildServerCfg, then provisionSite), the one provisioning path. This file adds
// only what a workers.dev deployment needs around it: the account and its
// workers.dev subdomain, the site map namespace, and each site's front door (a
// small plain Worker, wp-<name>, that runs deploy/wfp/dispatcher/worker.js).
import { cfFetch, opError } from './vendor/provision/cf.mjs';
import { ensureKVNamespace, scriptExists, enableWorkersDevSubdomain, placeNamespaceScript, PASSWORD_UNCONFIRMED_NOTE, PASSWORD_MAY_BE_STORED_NOTE } from './vendor/provision/ops.mjs';
import { provisionSite, removeNamespaceSite } from './vendor/provision/provision.mjs';
import { readSite, upsertSite, removeSite, updateSite } from './vendor/provision/registry.mjs';
import { validateRequest, buildServerCfg, BadRequest, HYPERDRIVE_ID_RE, TABLE_PREFIX_RE, PLACEMENT_REGION_RE } from './vendor/provision/server-config.mjs';
import { MALFORMED_HYPERDRIVE_HOST, resolveProvider, normalizeHost } from './vendor/provision/provider-caps.mjs';
import { postInstallCheck } from './vendor/provision/site-check.mjs';
import { versionsFlagOn } from './vendor/provision/hyperdrive-gate.mjs';
import { shown, logged } from './errors.mjs';

export const SITE_MAP_TITLE_DEFAULT = 'pagefeather-sites';
export const NAMESPACE_DEFAULT = 'pagefeather';
export const WOO_PLUGIN = 'woocommerce/woocommerce.php';

// The post-install check's timing (pagefeather#1767). A test seam only: nothing a request carries reaches it.
// noSiteWaitMs (pagefeather#1784): see deploy/provision/worker.mjs; a 404 no-site is waited on up to 75 s, then check.pending.
export const POST_CHECK = { timeoutMs: 15000, waitMs: 30000, retryMs: 3000, settleMs: 2000, noSiteWaitMs: 75000 };

const frontDoorName = (name) => `wp-${name}`;

// ---- Databases for the Hyperdrive store (#431) ---------------------------------
// A connected database is a Hyperdrive configuration the OWNER made in the
// Cloudflare dashboard, where Cloudflare takes the database password. The manager
// stores only its ID and the non-secret fields below, in the site map under keys
// that start with DB_KEY_PREFIX (no hostname starts with "_", so a site lookup and
// the front door never read one). It never asks for, sees or stores a password:
// reading a configuration back never returns it (Cloudflare API reference,
// "Get Hyperdrive Configuration": the password is write-only).
export const DB_KEY_PREFIX = '_db/';
// The providers the store choice offers: a FIXED set, read with Object.hasOwn (a plain lookup answers for
// `constructor` and `__proto__`). No provider is the default and none is pre-chosen (#2301): the owner chooses, and an add with no provider is
// refused. PlanetScale is a supported option, one Cloudflare bill but slower (pagefeather#2083); it is offered again
// (psi1205, #1709; it was left out under #431 ruling 2). Each is mapped to a name in the capabilities table (deploy/provision/provider-caps.mjs), which gives
// the per-statement sql_mode and whether the versions table is on. The mode is NEVER typed: addSite derives it from
// the stored provider, on the server.
export const PROVIDERS = { planetscale: 'PlanetScale', azure: 'Azure Database for MySQL', mysql: 'Another MySQL 8' };
export const CAPS_PROVIDER = { planetscale: 'planetscale', azure: 'azure', mysql: 'external' };

// The provider must agree with the server name Hyperdrive holds: a PlanetScale host only for PlanetScale, and
// PlanetScale only on a PlanetScale host (resolveProvider, #1722). The text holds no host and no value.
function checkProviderHost(provider, host) {
  try { resolveProvider(CAPS_PROVIDER[provider], host); }
  catch (e) {
    // #1753: a host that is not in plain form is a refusal of its own; the text holds no host.
    if (e?.code === MALFORMED_HYPERDRIVE_HOST) throw new BadRequest('The database server name in this Hyperdrive configuration is not in a plain form (letters, numbers, hyphens and single dots only), so it was refused. Check the host in Cloudflare.');
    throw new BadRequest('The provider does not match the database server name. A PlanetScale database connects through a host that ends in .connect.psdb.cloud (for example us-east.connect.psdb.cloud); choose the provider that matches your database.');
  }
}

// Every key under a prefix, following the KV cursor (listSites reads one page, 1000 keys by default). A page cap
// stops a cursor that never ends.
async function listAllKeys(ctx, kvId, prefix) {
  const out = [];
  let cursor = '';
  for (let page = 0; page < 1000; page++) {
    const q = `?${prefix ? `prefix=${encodeURIComponent(prefix)}&` : ''}${cursor ? `cursor=${encodeURIComponent(cursor)}` : ''}`;
    const r = await cfFetch(ctx.token, 'GET', `/accounts/${ctx.acct}/storage/kv/namespaces/${kvId}/keys${q}`, { fetchImpl: ctx.fetchImpl });
    if (!r.ok) throw opError('listSites', prefix || '*', r);
    for (const k of r.result || []) out.push(k.name);
    cursor = r.json && r.json.result_info && typeof r.json.result_info.cursor === 'string' ? r.json.result_info.cursor : '';
    if (!cursor) return out;
  }
  throw new Error('the site map has too many keys to read');
}

// Read one Hyperdrive configuration and check it is a MySQL origin with caching off.
// Returns ONLY { id, name, host, database }; nothing else from the answer is kept.
export async function readHyperdrive(ctx, id) {
  if (typeof id !== 'string' || !HYPERDRIVE_ID_RE.test(id)) throw new BadRequest('That is not a Hyperdrive configuration ID. Copy the ID (32 letters and numbers) from Cloudflare.');
  const r = await cfFetch(ctx.token, 'GET', `/accounts/${ctx.acct}/hyperdrive/configs/${id}`, { fetchImpl: ctx.fetchImpl });
  if (r.status === 404) throw new BadRequest('No Hyperdrive configuration has that ID in this account.');
  if (r.status === 401 || r.status === 403) throw new BadRequest('The key cannot read Hyperdrive configurations. Add Hyperdrive Read to the key (see Site Health).');
  if (!r.ok) throw opError('readHyperdrive', id, r);
  const c = r.result || {};
  const o = c.origin || {};
  if (o.scheme !== 'mysql') throw new BadRequest(`This configuration is for ${typeof o.scheme === 'string' && o.scheme ? o.scheme : 'an unknown database'}, not MySQL. A store needs MySQL.`);
  if (!(c.caching && c.caching.disabled === true)) throw new BadRequest('Caching is on for this configuration. Turn caching off for it in Cloudflare, then connect it again. With caching on, a store can show old prices and stock.');
  return { id, name: String(c.name || ''), host: String(o.host || ''), database: String(o.database || '') };
}

// #1063: the database's region, where its store's Worker runs. Measured 2026-11-20 (#1054): a store whose Worker
// ran across the country from its database was 2 to 5 times slower. "" or missing means not set yet.
export const REGION_EXAMPLE = 'azure:westus2';
export function databaseRegion(raw) {
  const r = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!r) return '';
  if (!PLACEMENT_REGION_RE.test(r)) throw new BadRequest(`The database region must be the cloud and the region, for example ${REGION_EXAMPLE} (Azure West US 2) or aws:us-east-1.`);
  return r;
}

// Connect a database: body { hyperdriveId, provider, region? }.
export async function connectDatabase(env, { body, fetchImpl }) {
  if (!body || typeof body !== 'object') throw new BadRequest('body must be a JSON object');
  if (typeof body.provider !== 'string' || !Object.hasOwn(PROVIDERS, body.provider)) throw new BadRequest('Choose where the database runs.');
  const region = databaseRegion(body.region);
  const ctx = await context(env, fetchImpl);
  const kvId = await siteMap(ctx, env);
  const hd = await readHyperdrive(ctx, typeof body.hyperdriveId === 'string' ? body.hyperdriveId.trim().toLowerCase() : '');
  checkProviderHost(body.provider, hd.host);
  const entry = { ...hd, provider: body.provider, ...(region ? { region } : {}), connectedAt: new Date().toISOString() };
  await upsertSite(ctx, { kvId, hostname: DB_KEY_PREFIX + hd.id, entry });
  return { ok: true, database: entry };
}

// The connected databases, and which sites use each.
export async function databaseList(env, { fetchImpl, max = 50 }) {
  const ctx = await context(env, fetchImpl);
  const kvId = await siteMap(ctx, env);
  const keys = (await listAllKeys(ctx, kvId, DB_KEY_PREFIX)).slice(0, max);
  const out = [];
  for (const k of keys) {
    const e = await readSite(ctx, { kvId, hostname: k });
    if (!e || typeof e.id !== 'string' || !HYPERDRIVE_ID_RE.test(e.id)) continue;
    out.push({ id: e.id, name: e.name || '', host: e.host || '', database: e.database || '', provider: typeof e.provider === 'string' && Object.hasOwn(PROVIDERS, e.provider) ? e.provider : 'mysql', region: typeof e.region === 'string' && PLACEMENT_REGION_RE.test(e.region) ? e.region : '' });
  }
  return out;
}

// The sites that use any of these Hyperdrive ids (ids is a Set).
async function sitesUsing(ctx, kvId, ids) {
  const set = ids instanceof Set ? ids : new Set([ids]);
  const keys = (await listAllKeys(ctx, kvId, '')).filter((k) => !k.startsWith(DB_KEY_PREFIX));
  const users = [];
  for (const k of keys) {
    const e = await readSite(ctx, { kvId, hostname: k });
    if (e && set.has(e.database)) users.push(k);
  }
  return users;
}

// #1709: the same PlanetScale database under another Hyperdrive configuration is still the same database. A database is
// its server name in plain form plus its database name; the ids of every connected record that names it (the one given
// included) come back, so the second-store rule cannot be passed by connecting a database twice.
async function idsOfDatabase(ctx, kvId, host, database) {
  const want = normalizeHost(host);
  const ids = new Set();
  if (want === null || !database) return ids;
  for (const k of await listAllKeys(ctx, kvId, DB_KEY_PREFIX)) {
    const e = await readSite(ctx, { kvId, hostname: k });
    if (!e || typeof e.id !== 'string' || !HYPERDRIVE_ID_RE.test(e.id)) continue;
    if (typeof e.host === 'string' && typeof e.database === 'string' && normalizeHost(e.host) === want && e.database === database) ids.add(e.id);
  }
  return ids;
}

// Set a connected database's region (#1063): body { id, region }. Every store on that database is then re-placed
// next to it, in place: a settings PATCH, no re-upload (measured live, #1063). The record is written first, so a
// store that fails to re-place keeps serving where it was and is named in the answer, to try again.
export async function setDatabaseRegion(env, { body, fetchImpl }) {
  const id = body && typeof body.id === 'string' ? body.id : '';
  if (!HYPERDRIVE_ID_RE.test(id)) throw new BadRequest('That is not a connected database.');
  const region = databaseRegion(body && body.region);
  if (!region) throw new BadRequest(`Enter the database region, for example ${REGION_EXAMPLE}.`);
  const ctx = await context(env, fetchImpl);
  const kvId = await siteMap(ctx, env);
  const db = await readSite(ctx, { kvId, hostname: DB_KEY_PREFIX + id });
  if (!db || db.id !== id) throw new BadRequest('That is not a connected database.');
  await upsertSite(ctx, { kvId, hostname: DB_KEY_PREFIX + id, entry: { ...db, region } });
  const namespace = provisionEnv(env, { kvId, subdomain: await workersSubdomain(ctx) }).WFP_NAMESPACE;
  const placed = []; const failed = [];
  for (const hostname of await sitesUsing(ctx, kvId, id)) {
    const e = await readSite(ctx, { kvId, hostname });
    if (!e || typeof e.script !== 'string') continue;
    try {
      await placeNamespaceScript(ctx, { ns: namespace, name: e.script, placement: { mode: 'targeted', region } });
      await updateSite(ctx, { kvId, hostname, patch: { placementRegion: region } }); // #1063: a later upload reads it
      placed.push(hostname);
    }
    catch (err) { failed.push({ site: hostname, reference: logged('place store', (err && err.stack) || err) }); }
  }
  return { ok: !failed.length, id, region, placed, failed };
}

// Disconnect a database: refused while any site uses it. The configuration itself
// stays in Cloudflare (the owner made it); only the manager's record goes.
export async function disconnectDatabase(env, { body, fetchImpl }) {
  const id = body && typeof body.id === 'string' ? body.id : '';
  if (!HYPERDRIVE_ID_RE.test(id)) throw new BadRequest('That is not a connected database.');
  const ctx = await context(env, fetchImpl);
  const kvId = await siteMap(ctx, env);
  const users = await sitesUsing(ctx, kvId, id);
  if (users.length) throw new BadRequest(`This database is used by ${users.length === 1 ? 'a site' : `${users.length} sites`} (${users.join(', ')}). Remove ${users.length === 1 ? 'it' : 'them'} first.`);
  await removeSite(ctx, { kvId, hostname: DB_KEY_PREFIX + id });
  return { ok: true, id };
}

// The table prefix for a Hyperdrive store: from the site name, so several stores
// share one database without touching each other's tables.
export function tablePrefixFor(name) {
  const p = `wp_${String(name).replace(/-/g, '_')}_`;
  if (!TABLE_PREFIX_RE.test(p)) throw new BadRequest('This site name cannot be used for a Hyperdrive store. Pick a shorter name.');
  return p;
}

// The account id: ADMIN config CF_ACCOUNT_ID when set, else the ONE account the key
// reaches (an account API token reaches one). More than one, or none: refuse.
export async function accountId(env, fetchImpl) {
  if (typeof env.CF_ACCOUNT_ID === 'string' && /^[0-9a-f]{32}$/.test(env.CF_ACCOUNT_ID)) return env.CF_ACCOUNT_ID;
  const r = await cfFetch(env.PAGEFEATHER_KEY, 'GET', '/accounts?per_page=5', { fetchImpl });
  if (!r.ok) throw opError('accountId', 'accounts', r);
  const list = Array.isArray(r.result) ? r.result : [];
  if (list.length !== 1) throw new BadRequest(`the key reaches ${list.length} accounts; set CF_ACCOUNT_ID to the one to use`);
  return list[0].id;
}

// The account's workers.dev subdomain (<sub> in <worker>.<sub>.workers.dev).
export async function workersSubdomain(ctx) {
  const r = await cfFetch(ctx.token, 'GET', `/accounts/${ctx.acct}/workers/subdomain`, { fetchImpl: ctx.fetchImpl });
  if (!r.ok) throw opError('workersSubdomain', ctx.acct, r);
  const sub = r.result && r.result.subdomain;
  if (typeof sub !== 'string' || !sub) throw new BadRequest('this account has no workers.dev subdomain yet');
  return sub;
}

// Everything a request needs, resolved once per request. The key is a secret on
// this Worker; it never leaves it and is never written into a response.
export async function context(env, fetchImpl) {
  if (typeof env.PAGEFEATHER_KEY !== 'string' || !env.PAGEFEATHER_KEY) throw new BadRequest('the key is not set');
  const acct = await accountId(env, fetchImpl);
  const ctx = { acct, token: env.PAGEFEATHER_KEY, dispatcher: env.DISPATCHER, fetchImpl };
  return ctx;
}

async function siteMap(ctx, env) {
  return (await ensureKVNamespace(ctx, env.SITE_MAP_TITLE || SITE_MAP_TITLE_DEFAULT)).id;
}

// The env that buildServerCfg reads, built here from this Worker's own config and
// the live account, never from the request. The base is the workers.dev base.
function provisionEnv(env, { kvId, subdomain }) {
  return {
    ...env,
    WFP_KV_ID: kvId,
    WFP_NAMESPACE: env.WFP_NAMESPACE || NAMESPACE_DEFAULT,
    WFP_BASES: JSON.stringify({ 'workers.dev': { workersDev: true, subdomain } }),
    WP_BUNDLE_PREFIX: bundlePrefix(env),
    A_BUNDLE_PREFIX: aBundlePrefix(env),
  };
}

// Undo a Hyperdrive store that failed part way (#431): the front door first, then the
// site's parts through removeNamespaceSite (#782), each step on its own, so one failure does not stop the rest. It never touches the database or
// the Hyperdrive configuration (the owner made both). Only called for a site that
// did not exist before this request (the anti-clobber check above it proved the
// front door was not someone else's Worker). Returns what could not be removed.
export async function undoStore(ctx, { name, kvId, namespace, hostname }) {
  const left = [];
  const step = async (what, fn) => { try { await fn(); } catch (e) { left.push(`${what} (reference ${logged(`undo ${what}`, (e && e.stack) || e)})`); } };
  await step('the front door', async () => {
    const r = await cfFetch(ctx.token, 'DELETE', `/accounts/${ctx.acct}/workers/scripts/${frontDoorName(name)}`, { fetchImpl: ctx.fetchImpl });
    if (!r.ok && r.status !== 404) throw opError('undo frontDoor', name, r);
  });
  // The site's own parts: the one removal every core-path site uses (#782), every step tried (keepGoing), the
  // site entry last. A workers.dev site has no SaaS zone, so there is no hostname or DNS step.
  const r = await removeNamespaceSite(ctx, { ns: namespace, kvId, hostname, name, deleteData: true, keepGoing: true });
  for (const l of r.left) left.push(`the ${l.part} (reference ${logged(`undo ${l.part}`, l.error)})`);
  // #1484: a part the token could not delete (the search index) is not in left; without this the undo would say everything was removed.
  for (const l of r.leftBehind || []) left.push(`the ${l.part} ${l.what} (${l.why})`);
  return left;
}

// The site's front door: a plain Worker with the shared dispatcher code, bound to
// the site map and the namespace, on its own workers.dev route. outbound is off in
// the site entry, so DISPATCHER_OUT is not bound.
export async function deployFrontDoor(ctx, { name, kvId, namespace, source, compatibilityDate }) {
  const script = frontDoorName(name);
  const metadata = {
    main_module: 'worker.js',
    compatibility_date: compatibilityDate,
    bindings: [
      { type: 'kv_namespace', name: 'SITES', namespace_id: kvId },
      { type: 'dispatch_namespace', name: 'DISPATCHER', namespace },
    ],
  };
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  form.append('worker.js', new Blob([source], { type: 'application/javascript+module' }), 'worker.js');
  const r = await cfFetch(ctx.token, 'PUT', `/accounts/${ctx.acct}/workers/scripts/${script}`, { body: form, fetchImpl: ctx.fetchImpl });
  if (!r.ok) throw opError('deployFrontDoor', script, r);
  await enableWorkersDevSubdomain(ctx, script);
  return { frontDoor: script };
}

// Turn on WooCommerce through the site's own /_activate, reached through the
// dispatch binding (no public DNS race), authorized by the site's SPIKE_TOKEN.
export async function activateWoo(ctx, { script, spikeToken }) {
  if (!ctx.dispatcher || typeof ctx.dispatcher.get !== 'function') return { activated: false, ref: logged('WooCommerce activation', 'no dispatch binding') };
  try {
    const res = await ctx.dispatcher.get(script).fetch(new Request(`https://internal/_activate?plugin=${encodeURIComponent(WOO_PLUGIN)}`, {
      method: 'POST', headers: { 'x-spike-token': spikeToken },
    }));
    // /_activate answers { out: <PHP output> }, and the PHP output ends with
    // json_encode(['active' => is_plugin_active(...), ..., 'installed' => ...]) (runtime/index.js).
    // #661: active alone is not enough, the same rule deploy.sh follows. An earlier attempt that died mid-install
    // leaves WooCommerce's install lock; the next activation then skips the install while WordPress still saves the
    // plugin as active (no version, no roles, every REST write 403). installed is true only for a real install.
    let out = '';
    try { const body = await res.json(); out = typeof body.out === 'string' ? body.out : ''; } catch { out = ''; }
    const activated = res.ok && /"active":true/.test(out) && /"installed":true/.test(out);
    if (activated) return { activated: true };
    return { activated: false, ref: logged('WooCommerce activation', `HTTP ${res.status}: ${out.slice(-500)}`) };
  } catch (e) { return { activated: false, ref: logged('WooCommerce activation', (e && e.stack) || e) }; }
}

// #1767: the post-install check of a NEW site, as the operator (with the SPIKE_TOKEN just minted, which stays in cfg) and as a
// visitor. The answer is { passed, items: [{ status, detail }] }: no token, and the first-failure SQL is withheld. It never
// throws and a red check undoes nothing: the site stays and the screen says FAILED. An existing site is not checked (its token
// is not known here). A store is checked as WooCommerce (the /shop/ and a product page); a blog is not.
async function siteCheck(cfg, { hostname, store, fetchImpl }) {
  return postInstallCheck({
    hostname, token: cfg.secrets && cfg.secrets.SPIKE_TOKEN, kind: cfg.kind, woo: store === true,
    versionsOn: versionsFlagOn(cfg.resourceBindings), fetchImpl, ...POST_CHECK,
  });
}

// Add a site. body: { name, store, tier, database }. Returns what the success screen
// shows. The request chooses a name, a checkbox, the store kind and (for a
// Hyperdrive store) one of the manager's own connected databases by ID; it
// configures nothing else. The Hyperdrive ID that reaches the site comes from the
// manager's checked record, read again here, never straight from the body.
export async function addSite(env, { body, fetchImpl, dispatcherSource, checkFetchImpl }) {
  if (!body || typeof body !== 'object') throw new BadRequest('body must be a JSON object');
  const kind = body.tier === 'a' ? 'a' : 'wp';
  // A Hyperdrive store is always a store.
  const store = kind === 'a' ? true : body.store === true;
  // The same validation the operator Worker uses: the name rule and the caller-reserved names.
  const req = validateRequest({ kind, name: body.name, domain: 'workers.dev' }, { kinds: ['wp', 'a'] });
  const ctx = await context(env, fetchImpl);
  const kvId = await siteMap(ctx, env);
  const subdomain = await workersSubdomain(ctx);
  const penv = provisionEnv(env, { kvId, subdomain });
  const namespace = penv.WFP_NAMESPACE;
  const hostname = `wp-${req.name}.${subdomain}.workers.dev`;

  // Anti-clobber: a wp-<name> Worker that exists and is not in our site map is the
  // owner's own Worker. Refuse BEFORE anything is made.
  const existing = await readSite(ctx, { kvId, hostname });
  const ours = existing && typeof existing.script === 'string';
  if (!ours && await scriptExists(ctx, { name: frontDoorName(req.name) })) {
    throw new BadRequest(`a Worker named ${frontDoorName(req.name)} already exists in this account; pick another site name`);
  }

  // #4554: a blog, or a store on the built-in database, needs a complete WordPress download too.
  if (!ours && kind !== 'a' && !(await filesReady(env, bundlePrefix(env)))) throw new BadRequest('The WordPress files are not here yet, so nothing was made. In Site Health, select Get WordPress files. Then add the site again.');

  let aOpts = {};
  let db = null;
  if (kind === 'a') {
    const id = typeof body.database === 'string' ? body.database : '';
    // #4551: without the store files the add fails part way. Refuse before anything is made; never fall back to the built-in database.
    if (!ours && !(await storeFilesReady(env))) throw new BadRequest(env.A_BUNDLE_MANIFEST_SHA256
      ? 'The files for a Hyperdrive store are not here yet, so nothing was made. In Site Health, select Get WordPress files. Then add the store again.'
      : 'The files for a Hyperdrive store are not set up, so nothing was made. In wrangler.toml, set A_BUNDLE_MANIFEST_SHA256 for your release and deploy again. Then, in Site Health, select Get WordPress files. The steps are in the site manager README, under "Get the WordPress files".');
    db = HYPERDRIVE_ID_RE.test(id) ? await readSite(ctx, { kvId, hostname: DB_KEY_PREFIX + id }) : null;
    if (!db || db.id !== id) throw new BadRequest('Choose a connected database. Connect one in Databases first.');
    // #1063: a NEW store needs its database's region, so its Worker runs next to the database. An existing store
    // (ours) is never refused for it: it keeps serving as it is, and Databases offers the region.
    const region = typeof db.region === 'string' && PLACEMENT_REGION_RE.test(db.region) ? db.region : '';
    if (!region && !ours) throw new BadRequest(`Set this database's region first: in Databases, enter where it runs (for example ${REGION_EXAMPLE}). The store then runs next to its database; without it, pages were 2 to 5 times slower.`);
    // psi1205 #1709: the provider is the STORED one, never the request's; an unknown stored value is refused, not defaulted.
    if (typeof db.provider !== 'string' || !Object.hasOwn(PROVIDERS, db.provider)) throw new BadRequest('Connect this database again, and choose where it runs.');
    // Read it again now: the configuration may have changed since it was connected.
    const fresh = await readHyperdrive(ctx, db.id);
    checkProviderHost(db.provider, fresh.host);
    // PlanetScale: every store on one database shares one login, so a store can read another's tables. One database
    // per store: a SECOND store on this database is refused, whichever Hyperdrive configuration names it (the same
    // server name in plain form and the same database name). A re-add of the same site is not (ours).
    if (db.provider === 'planetscale') {
      const ids = await idsOfDatabase(ctx, kvId, fresh.host, fresh.database);
      ids.add(db.id);
      const others = (await sitesUsing(ctx, kvId, ids)).filter((h) => h !== hostname);
      if (others.length) throw new BadRequest(`This PlanetScale database already holds a store (${others.join(', ')}). Stores on one database share one login and can read each other's tables, so use one PlanetScale database for each store. Make another database, connect it in Databases, then choose it here. (A database is the server name and the database name together, so a second Hyperdrive configuration for the same database counts as the same database.)`);
    }
    aOpts = { hyperdriveId: db.id, tablePrefix: tablePrefixFor(req.name), provider: CAPS_PROVIDER[db.provider], ...(region ? { placementRegion: region } : {}) };
  }
  const cfg = await buildServerCfg(penv, { kind, name: req.name, domain: 'workers.dev', codeLock: true, ...aOpts, store });
  cfg.outbound = false;
  // #1063: the entry records the store's placement, so any later upload of it (an update) carries the same one.
  // pagefeather#1782: it goes in provisionSite's own write; the entry is never read back to add it.
  const placementFields = kind === 'a' ? { database: db.id, tablePrefix: aOpts.tablePrefix, ...(aOpts.placementRegion ? { placementRegion: aOpts.placementRegion } : {}) } : null;
  if (placementFields) cfg.entryFields = placementFields;

  if (kind === 'wp') {
    const r = await provisionSite(ctx, cfg);
    await deployFrontDoor(ctx, { name: req.name, kvId, namespace, source: dispatcherSource, compatibilityDate: cfg.compatibilityDate });
    let woo = null;
    if (store && !r.existing) woo = await activateWoo(ctx, { script: r.script, spikeToken: cfg.secrets.SPIKE_TOKEN });
    const check = r.existing ? undefined : await siteCheck(cfg, { hostname, store, fetchImpl: checkFetchImpl });
    return {
      ok: true, name: req.name, existing: !!r.existing, installed: !!r.installed,
      url: `https://${hostname}/`, loginUrl: `https://${hostname}/wp-login.php`,
      user: r.admin && r.admin.user, password: r.admin && r.admin.password,
      ...(r.admin && r.admin.unconfirmedPassword ? { unconfirmedPassword: r.admin.unconfirmedPassword, passwordNote: r.passwordMayBeStored ? PASSWORD_MAY_BE_STORED_NOTE : PASSWORD_UNCONFIRMED_NOTE } : {}),
      store, woo, tier: 'wp', ...(check ? { check } : {}),
      ...(r.cacheWarning ? { cacheWarning: r.cacheWarning } : {}), // pagefeather#4024
      // The install note can carry an upstream message, so it is logged, not shown.
      // pagefeather#4029: "did not finish" only when it did not. An installed site that was already there says that instead.
      ...(!r.installNote ? {}
        : !r.installed ? { note: `WordPress did not finish installing. Open the site to finish it (reference ${logged('install', r.installNote)}).` }
          : r.earlierReplyUncertain ? {}
            : { note: 'WordPress was already installed, so this request did not set a password. Sign in with the password the site already had.' }),
    };
  }

  // The Hyperdrive store. Any failure before it is installed undoes what this
  // request made (undoStore); a failed install counts, because for a store it
  // almost always means WordPress could not reach the database.
  // A prefix that already holds WordPress is REFUSED (lead ruling on #483): using
  // it would bind the new store to another site's data and admin. The manager
  // cannot query the database itself (it has no Hyperdrive binding), so the check
  // is the site's own install answer ("already"), read before the front door
  // exists; the store is then undone like any other failure.
  // A lost reply leaves ownership of the tables uncertain even after Cloudflare cleanup.
  let r;
  let taken = false;
  try {
    r = await provisionSite(ctx, cfg);
    if (!r.existing && r.alreadyInstalled) { taken = true; throw new Error(`table prefix ${aOpts.tablePrefix} already holds WordPress`); }
    if (!r.existing && !r.installed) throw new Error(`install: ${r.installNote || 'not installed'}`);
    await deployFrontDoor(ctx, { name: req.name, kvId, namespace, source: dispatcherSource, compatibilityDate: cfg.compatibilityDate });
    // An existing store is returned as found (no write by provisionSite): fold the fields into that entry in hand.
    if (r.existing) await upsertSite(ctx, { kvId, hostname, entry: { ...r.entry, ...placementFields } });
  } catch (e) {
    if (ours) throw e;
    const ref = logged('add Hyperdrive store', (e && e.stack) || e);
    const left = await undoStore(ctx, { name: req.name, kvId, namespace, hostname });
    const leftText = left.length ? `These could not be removed, remove them in Cloudflare: ${left.join('; ')}.` : 'Everything it had made in Cloudflare was removed.';
    if (taken) {
      throw new BadRequest(`The store was not made: the database already holds a WordPress site under the table prefix ${aOpts.tablePrefix}. Choose a database with no WordPress tables under that prefix (a separate database per store is best), or pick another site name, or remove those tables first. ${r.earlierReplyUncertain ? "An earlier try of this request may have made the tables." : "The site manager did not change those tables."} ${leftText} (reference ${ref})`);
    }
    throw new BadRequest(`The store was not made (reference ${ref}). ${left.length ? `These could not be removed, remove them in Cloudflare: ${left.join('; ')}.` : 'Everything it had made in Cloudflare was removed.'} Your database was not changed by the removal; tables WordPress already wrote stay in it under the prefix ${aOpts.tablePrefix}.`);
  }
  const woo = r.existing ? null : await activateWoo(ctx, { script: r.script, spikeToken: cfg.secrets.SPIKE_TOKEN });
  const check = r.existing ? undefined : await siteCheck(cfg, { hostname, store: true, fetchImpl: checkFetchImpl });
  return {
    ok: true, name: req.name, existing: !!r.existing, installed: !!r.installed,
    url: `https://${hostname}/`, loginUrl: `https://${hostname}/wp-login.php`,
    user: r.admin && r.admin.user, password: r.admin && r.admin.password,
    store: true, woo, tier: 'a', tablePrefix: aOpts.tablePrefix, ...(check ? { check } : {}),
    ...(r.cacheWarning ? { cacheWarning: r.cacheWarning } : {}), // pagefeather#4024
  };
}

// The site list, from the site map. Bounded, so a large map cannot run away.
export async function siteList(env, { fetchImpl, max = 100 }) {
  const ctx = await context(env, fetchImpl);
  const kvId = await siteMap(ctx, env);
  const keys = (await listAllKeys(ctx, kvId, '')).filter((k) => !k.startsWith(DB_KEY_PREFIX)).slice(0, max);
  const out = [];
  for (const hostname of keys) {
    const e = await readSite(ctx, { kvId, hostname });
    if (!e || typeof e.script !== 'string') continue;
    out.push({ hostname, name: e.script.replace(/^site-/, ''), installed: !!e.installed, adminUrl: e.adminUrl || `https://${hostname}/wp-admin/`, tier: e.kind === 'a' ? 'a' : 'wp' });
  }
  return out;
}

// Site Health: each setup step, checked live. A check that cannot be made reads
// "todo", never "done".
export async function health(env, { fetchImpl }) {
  const checks = [];
  const add = (id, ok, detail) => checks.push({ id, ok: ok === true, detail: detail || '' });
  let ctx = null;
  try { ctx = await context(env, fetchImpl); add('key', true); } catch (e) { add('key', false, shown(e, 'health key').message); }
  if (ctx) {
    const ns = env.WFP_NAMESPACE || NAMESPACE_DEFAULT;
    const r = await cfFetch(ctx.token, 'GET', `/accounts/${ctx.acct}/workers/dispatch/namespaces/${ns}`, { fetchImpl });
    add('platforms', r.ok, r.ok ? '' : `HTTP ${r.status}`);
    try { add('subdomain', true, await workersSubdomain(ctx)); } catch (e) { add('subdomain', false, shown(e, 'health subdomain').message); }
  } else {
    add('platforms', false, 'the key is needed first');
    add('subdomain', false, 'the key is needed first');
  }
  checks.push({ id: 'files', ok: await filesReady(env, bundlePrefix(env)), canRepeat: !!env.BUNDLE_MANIFEST_SHA256 });
  // Hyperdrive store rows (#431): optional, so a blog-only owner is not told to do them.
  if (ctx) {
    const r = await cfFetch(ctx.token, 'GET', `/accounts/${ctx.acct}/hyperdrive/configs?per_page=1`, { fetchImpl });
    checks.push({ id: 'hyperdrive', ok: r.ok, detail: r.ok ? '' : `HTTP ${r.status}`, optional: true });
  } else {
    checks.push({ id: 'hyperdrive', ok: false, detail: 'the key is needed first', optional: true });
  }
  const filesA = await storeFilesReady(env);
  checks.push({ id: 'filesA', ok: filesA, detail: filesA || env.A_BUNDLE_MANIFEST_SHA256 ? '' : 'A_BUNDLE_MANIFEST_SHA256 is not set', optional: true, noDownload: !env.A_BUNDLE_MANIFEST_SHA256 });
  return checks;
}

export function bundlePrefix(env) {
  return env.WP_BUNDLE_PREFIX || `bundles/b-dosql/${env.BUNDLE_VERSION || 'current'}/`;
}

// #4554: a download writes manifest.json LAST (bundle.mjs writeBundle), so the files are complete
// only when it is there. A download that stopped part way reads as not ready.
async function filesReady(env, prefix) {
  const key = prefix + 'manifest.json';
  try { const l = env.BUNDLES ? await env.BUNDLES.list({ prefix: key, limit: 1 }) : null; return !!(l && l.objects && l.objects.some((o) => o.key === key)); } catch { return false; }
}

const storeFilesReady = (env) => filesReady(env, aBundlePrefix(env));

// The approach-A bundle for the Hyperdrive store (#431), beside the b-dosql one.
export function aBundlePrefix(env) {
  return env.A_BUNDLE_PREFIX || `bundles/a/${env.BUNDLE_VERSION || 'current'}/`;
}
