// Provisioning core, the orchestration (#154). provisionSite sequences the
// idempotent ops per kind. It is the ONE place both callers use: the CLI
// (node) and the provisioning Worker both call provisionSite with the same
// ctx { acct, token, fetchImpl? }. Secrets are deployed atomically as
// secret_text bindings in the script upload (matching deploy/variants/c1.sh's
// --secrets-file), so a site never runs a request without its secrets.
import {
  createR2Bucket, deployNamespaceScript, uploadDispatchAssets, ensureProxiedHostname, scriptExists,
  installWordPress, installCacheWarning, PASSWORD_UNCONFIRMED_NOTE, PASSWORD_MAY_BE_STORED_NOTE, freshKVNamespace,
  ensureCacheVersions,
  deleteNamespaceScript, deleteR2Bucket, deleteProxiedHostname, deleteCustomHostname,
  deleteKVNamespaceByTitle, deleteQueueByName, deleteVectorizeIndex,
  updateNamespaceScript,
} from './ops.mjs';
import { upsertSite, readSite, removeSite } from './registry.mjs';
import { mediaBucketName, ocKvNamespaceName, emailQueueName, emailDlqName, searchIndexName } from './wp-site-config.mjs';
import { assertValidName, genSecret } from './shared.mjs';
// #650: OBJECT_CACHE_VERSIONS needs a non-caching Hyperdrive config.
import { versionsGate, versionsFlagOn } from './hyperdrive-gate.mjs';


// cfg:
//   kind: 'wp' (b-dosql, PHP+SQLite in a Durable Object) or
//         'a'  (approach A, #218: PHP-WASM in the WORKER, MySQL via Hyperdrive)
//   name: site name (script is site-<name>)
//   namespace, kvId, hostname
//   compatibilityDate, compatibilityFlags
//   modules: [{ name, content }]  (the pre-built worker bundle for the kind)
//   resourceBindings: [...]       (kv/r2/do/hyperdrive/vars, NOT secrets)
//   sqliteClasses: [...]          (the SQLite DO classes to declare in a migration;
//                                  ['PhpRuntime'] for 'wp', [] for 'a' -> no migration)
//   kvNamespaces: [{ title, binding }]  (KV namespaces to CREATE then inject the id
//                                  of into the matching resourceBinding by name; the
//                                  OC_KV object-cache L2 store for approach A)
//   secrets: { NAME: value, ... } (becomes secret_text bindings)
//   buckets: { media }
// Returns a step log and the registry entry written.
//
// SECURITY (#182): both callers reach the account token through this core, so
// the name is validated HERE, not only in the CLI. name is interpolated into
// script names, bucket names and a hostname label, all of which become URL
// paths and resource ids; assertValidName is the one allowlist that bounds
// them. The trusted Worker (worker.mjs) builds the rest of the cfg itself and
// never lets a caller supply modules, bindings, a namespace, a kv id or a zone.
//
// ONE code path for both kinds (#241): 'wp' and 'a' are the SAME idempotent
// sequence (bucket, optional KV namespaces, namespace script, registry entry,
// routing record, WordPress install). The only differences are DATA, not a
// separate code path: the binding/var set the caller builds (bDosqlBindings vs
// aBindings), whether a SQLite migration is declared (sqliteClasses), and
// whether a KV namespace is created (kvNamespaces). The c1 container store
// ('shop') was retired (#214) and is not a kind.
export async function provisionSite(ctx, cfg) {
  if (cfg.kind === 'wp' || cfg.kind === 'a') return provisionNamespaceSite(ctx, cfg);
  // The c1 container store ('shop') was retired (#214): a store is not
  // a separate provisioning kind (a store uses kind 'a'; WooCommerce on b-dosql is unsupported, #4557). So this core mints
  // only namespace WordPress sites, and never touches account-token minting or
  // Containers.
  throw new Error(`provisionSite: only kind 'wp' (b-dosql) and 'a' (approach A, #218) are supported; the c1 'shop' store path was retired (#214)`);
}

function secretBindings(secrets = {}) {
  return Object.entries(secrets).map(([name, text]) => ({ type: 'secret_text', name, text }));
}

// Idempotency (#182): a hostname already in the registry is returned as-is, with
// no second create and no overwrite. A registry read that returns an entry with
// a `script` field and NO mark is a real, previously-provisioned site; anything else (null,
// or a bare API envelope with no script) means "not provisioned", so we build.
//
// pagefeather#1776: the half-made mark. The site map entry is written before the hostname and the install, so a run
// that fails after it leaves an entry. The first write carries `provisioning: { runId, startedAt }`; the last write
// (the finished entry) drops it. An entry with NO mark is COMPLETE: every live site has none, and `installed: false`
// is not a mark (a complete site can be not installed). A marked entry is half-made.
export const HALF_MADE_TAKEOVER_MS = 10 * 60 * 1000; // a second add may take a marked entry over only after this age
export const isHalfMade = (entry) => Boolean(entry && typeof entry === 'object' && entry.provisioning !== undefined);
async function existingSite(ctx, { kvId, hostname }) {
  if (!kvId || !hostname) return null;
  const entry = await readSite(ctx, { kvId, hostname });
  return entry && typeof entry.script === 'string' ? entry : null;
}
// The proof a retry needs before it may overwrite a marked entry (#1776, TM-FR1208-ERNST 10, 11): the entry was READ
// (not a stale absent), has a well-formed mark, names script site-<name>, and has the same kind. A mark younger than
// the takeover age is another run that may still be going: refuse, never upload two sets of secrets over each other.
function halfMadeProof(found, cfg, script, takeoverMs, now) {
  const m = found.provisioning;
  const started = m && typeof m === 'object' && typeof m.startedAt === 'string' ? Date.parse(m.startedAt) : NaN;
  if (!m || typeof m !== 'object' || typeof m.runId !== 'string' || !Number.isFinite(started)) {
    throw new Error(`provisionNamespaceSite: the site map entry for ${cfg.hostname} has an unreadable half-made mark; refusing to overwrite it. Nothing was changed.`);
  }
  if (found.script !== script || found.kind !== cfg.kind) {
    throw new Error(`provisionNamespaceSite: the half-made entry for ${cfg.hostname} names script ${found.script} and kind ${found.kind}, not ${script} and ${cfg.kind}; refusing to overwrite it. Nothing was changed.`);
  }
  // A mark with failedAt: the run that wrote it caught its own failure and ended, so a retry may take over at once.
  const failed = typeof m.failedAt === 'string' && Number.isFinite(Date.parse(m.failedAt));
  const ageMs = now - started;
  if (!failed && ageMs < takeoverMs) {
    const waitMin = Math.ceil((takeoverMs - ageMs) / 60000);
    throw new Error(`provisionNamespaceSite: ${cfg.hostname} is half-made: an add of it began at ${m.startedAt} (run ${m.runId}) and did not finish. It may still be running. A new add takes it over only when that run is ${Math.round(takeoverMs / 60000)} minutes old; wait about ${waitMin} minute${waitMin === 1 ? '' : 's'}, then run the same add command again. Nothing was changed.`);
  }
  return { runId: m.runId, startedAt: m.startedAt };
}

// Only locally generated index names belong in operator-facing cleanup messages.
export function searchIndexCleanupMessage(error) {
  const names = Array.isArray(error?.indexLeftBehind)
    ? error.indexLeftBehind.filter((name) => typeof name === 'string' && /^wp-wfp-[a-z0-9-]+-search$/.test(name))
    : [];
  return names.length
    ? `Cleanup could not remove the search index: ${names.join(', ')}. Check ownership in Cloudflare and remove the leftover index before retrying.`
    : '';
}

// #1915 (TM-FI1211-26): a Vectorize index THIS run made (the op answered created === true) is removed when the provision then
// fails, so the plain retry ("run the same command again") finds no leftover and is not refused. Only an index this run made is
// ever deleted: a refused create throws before it is in `made`, so nothing is deleted on a refusal. A delete that fails is said on
// the error (`indexLeftBehind`), never hidden.
async function provisionNamespaceSite(ctx, cfg) {
  const made = [];
  const steps = [];
  try {
    return await provisionNamespaceSiteRun(ctx, cfg, made, steps);
  } catch (e) {
    // pagefeather#3207: what the run had made when it stopped, so the CLI can say it (exit 3) instead of hiding it.
    if (e && typeof e === 'object') e.provisionSteps = steps;
    const left = [];
    for (const name of made) {
      try { await deleteVectorizeIndex(ctx, name); } catch { left.push(name); }
    }
    if (e && typeof e === 'object' && left.length) e.indexLeftBehind = left;
    throw e;
  }
}

async function provisionNamespaceSiteRun(ctx, cfg, made, steps = []) {
  assertValidName(cfg.name);
  // #650: before ANY read or write of the site, an approach-A site with OBJECT_CACHE_VERSIONS=on must be bound to
  // a Hyperdrive config that does not cache queries (hyperdrive-gate.mjs; fail closed). Nothing is created first.
  if (cfg.kind === 'a') {
    const hd = (cfg.resourceBindings || []).find((b) => b && b.type === 'hyperdrive');
    await versionsGate(ctx, { hyperdriveId: hd && hd.id, flagOn: versionsFlagOn(cfg.resourceBindings) });
  }
  const script = `site-${cfg.name}`;
  const found = await existingSite(ctx, { kvId: cfg.kvId, hostname: cfg.hostname });
  let takenOver = null;
  if (found && isHalfMade(found)) {
    takenOver = halfMadeProof(found, cfg, script, cfg.halfMadeTakeoverMs ?? HALF_MADE_TAKEOVER_MS, Date.now());
  } else if (found) {
    const admin = found.adminUrl ? { url: found.adminUrl, user: found.adminUser || 'admin' } : undefined;
    return { kind: found.kind || cfg.kind, name: cfg.name, script: found.script, hostname: cfg.hostname, entry: found, existing: true, installed: !!found.installed, admin, steps };
  }
  // #1063: an approach A UPLOAD must say where it runs. A config with no placement field is refused before anything
  // is made, so a caller (a future update path, #782) cannot silently un-place a store. placement: null places
  // none, on purpose. An existing site returned above is never uploaded, so it is never refused here.
  if (cfg.kind === 'a' && !Object.hasOwn(cfg, 'placement')) {
    throw new Error(`provisionNamespaceSite: an approach A upload needs placement ({mode: 'targeted', region: '<aws|gcp|azure>:<region>'}, next to its database), or placement: null to place none on purpose (#1063)`);
  }
  // #1036: the pack index and the pack bytes. After the return above, so a re-add does not hash
  // them and a bad index does not fail a site that is already registered.
  if (typeof cfg.attachRemotePacks === 'function') await cfg.attachRemotePacks();
  // Anti-clobber (#182, grok residual 2): the hostname is not ours (idempotency
  // returned above if it were), so a script already named site-<name> in the
  // namespace is a foreign or orphaned site. Refuse rather than overwrite it.
  // A verified half-made entry of this site is the proof that the script is ours (#1776): the check is skipped only then.
  if (!takenOver && await scriptExists(ctx, { name: script, ns: cfg.namespace })) {
    throw new Error(`provisionNamespaceSite: a namespace script named ${script} already exists and is not registered for ${cfg.hostname}; refusing to clobber it`);
  }
  steps.push(await createR2Bucket(ctx, cfg.buckets.media));
  // KV namespaces (#241): approach A binds a per-site OC_KV (the object-cache L2).
  // A KV namespace id is assigned at create time, so it cannot be in the binding
  // the caller built; create each namespace now and INJECT its id into the
  // matching resourceBinding by name. Clone the bindings so cfg is not mutated.
  const bindings = [...(cfg.resourceBindings || [])];
  for (const spec of cfg.kvNamespaces || []) {
    // Fresh, never reused: this path runs only for a site that is not registered,
    // so a namespace already under this title is a leftover (see freshKVNamespace).
    const ns = await freshKVNamespace(ctx, spec.title);
    const binding = bindings.find((b) => b.type === 'kv_namespace' && b.name === spec.binding);
    if (!binding) throw new Error(`provisionNamespaceSite: kvNamespaces asked to bind ${spec.binding} but no kv_namespace binding named ${spec.binding} is in resourceBindings`);
    binding.namespace_id = ns.id;
    steps.push({ kvNamespace: spec.title, binding: spec.binding, id: ns.id, created: ns.created === true, ...(ns.replaced ? { replaced: true } : {}) });
  }

  // Descriptor resource-create ops (#201 Phase 1): an integration descriptor may
  // need a backing resource created BEFORE the script deploys (a KV namespace, a
  // queue) and may inject the created id into its own binding. Run each here, on
  // the SAME cloned `bindings` the OC_KV injection above uses, so a descriptor
  // that adds a resource composes with the rest. No default descriptor (and not
  // PDF) has one today; this is the seam the L2 KV (#218) and Queue (#190) waves
  // bind through. A step the op returns is recorded under its descriptor name.
  for (const spec of cfg.resourceCreateOps || []) {
    const step = await spec.op(ctx, { cfg, bindings });
    if (step && step.created === true && typeof step.index === 'string') made.push(step.index); // #1915: this run made it
    steps.push({ resource: spec.name, ...(step || {}) });
  }
  // sqliteClasses: the SQLite Durable Object classes the bundle defines. For
  // b-dosql that is ['PhpRuntime'], which MUST be declared in a migration or the
  // DO binding is rejected (API 10061, measured #158). Approach A runs PHP in the
  // WORKER (no DO), so it declares NO classes and NO migration. Default by kind
  // when the caller leaves it unset.
  const sqliteClasses = cfg.sqliteClasses !== undefined ? cfg.sqliteClasses : (cfg.kind === 'wp' ? ['PhpRuntime'] : []);
  // #1036: upload the /_pf/ packs before the script, and attach the completion token to that version.
  let assets;
  if (cfg.assets && cfg.assets.files && cfg.assets.files.length) {
    assets = await uploadDispatchAssets(ctx, {
      ns: cfg.namespace, name: script, ...cfg.assets,
    });
  }
  // pagefeather#1802: tell the caller the script upload is STARTED, before the first byte goes out. An upload can succeed at
  // Cloudflare while its answer is lost, so a caller keeps the site token from this point on, whatever the call throws.
  if (typeof cfg.onUploadStart === 'function') cfg.onUploadStart();
  await deployNamespaceScript(ctx, {
    ns: cfg.namespace,
    name: script,
    mainModule: cfg.mainModule || 'index.js',
    modules: cfg.modules,
    bindings: [...bindings, ...secretBindings(cfg.secrets)],
    compatibilityDate: cfg.compatibilityDate,
    compatibilityFlags: cfg.compatibilityFlags || [],
    migrations: { new_tag: cfg.migrationTag || 'v1', new_sqlite_classes: sqliteClasses },
    placement: cfg.placement || undefined, // #1063: approach A only, next to its database (null: none, on purpose)
    assets,
    pageCache: true, // #1778: kind wp and a both export Pages
  });
  steps.push({ deployed: script, ns: cfg.namespace, sqliteClasses });
  const entry = {
    // outbound: false (the one-click admin, #414) routes the site without an
    // outbound Worker, which that deployment does not have. Default: through it.
    script, kind: cfg.kind, outbound: cfg.outbound !== false, ...(cfg.limits || {}),
    // Demo lane (#182 Path B): stamp everything the reaper needs to tear this
    // site down fully (script, bucket, zone) plus the expiry it reaps on.
    // pagefeather#1782: fields the caller wants in the FIRST write (the store's database and placement), so no
    // later read-modify-write is needed.
    ...(cfg.entryFields || {}),
    // #1480: record the region an approach A site was placed in, so `site update` can fall back to it.
    ...(cfg.kind === 'a' && cfg.placement && typeof cfg.placement.region === 'string' ? { placementRegion: cfg.placement.region } : {}),
    ...(cfg.demo ? { demo: true, expiresAt: cfg.expiresAt, name: cfg.name, mediaBucket: cfg.buckets.media, saasZoneId: cfg.saasZoneId } : {}),
  };
  // Routing FIRST: write the site-map entry so the dispatcher can route by Host,
  // including to the /_install request below. (installed is folded in after the
  // install so a re-provision can tell a ready site from a bare one.)
  // The first write carries the half-made mark; the write after the install drops it. It is never deleted on a failure:
  // the demo reaper reads this entry to find the script and the bucket (#1776, TM-FR1208-ERNST 12).
  const marked = { ...entry, provisioning: { runId: globalThis.crypto.randomUUID(), startedAt: new Date().toISOString() } };
  await upsertSite(ctx, { kvId: cfg.kvId, hostname: cfg.hostname, entry: marked });
  // A failure after this write: say so in the mark (same run id, best effort) so a retry need not wait the age (#1776).
  const markFailed = async () => {
    try {
      // Re-read just before the write: only an entry that still carries THIS run's runId is rewritten; if another run took over, leave it.
      const cur = await readSite(ctx, { kvId: cfg.kvId, hostname: cfg.hostname });
      if (!cur || !cur.provisioning || cur.provisioning.runId !== marked.provisioning.runId) return;
      await upsertSite(ctx, { kvId: cfg.kvId, hostname: cfg.hostname, entry: { ...cur, provisioning: { ...cur.provisioning, failedAt: new Date().toISOString() } } });
    } catch { /* the plain mark stays */ }
  };
  // A namespace site is reached through the SaaS zone's */* dispatcher (wp-dispatch).
  // For the hostname to enter the zone it needs a proxied originless record; when
  // saasZoneId is set the core places it. Idempotent: an existing record is success.
  if (cfg.saasZoneId) {
    try {
      steps.push(await ensureProxiedHostname(ctx, { zoneId: cfg.saasZoneId, hostname: cfg.hostname }));
      // #1813: the CLI waits here for a public resolver to answer, so its first request is not cached as NXDOMAIN.
      if (typeof cfg.beforeInstall === 'function') await cfg.beforeInstall();
    } catch (e) { await markFailed(); throw e; }
  }
  // Install (#215): the site serves but lands at /wp-admin/install.php until the
  // WP install runs. Trigger it over HTTP against the site itself (authorized by
  // its own SPIKE_TOKEN secret, so NO new token scope), seeding the 'admin' user
  // with a fresh strong password. Idempotent server-side (already-installed is ok).
  // Approach A installs over the SAME /_install + x-spike-token path (index.js
  // handles the spike endpoints whether PHP runs in the Worker or a DO).
  const adminPassword = cfg.initialPassword ?? genSecret(16);
  const adminUrl = `https://${cfg.hostname}/wp-admin/`;
  // PRIMARY: install via the dispatch-namespace binding (ctx.dispatcher), which
  // routes straight to site-<name> and avoids the KV->dispatcher propagation 530
  // right after a deploy (#215 deploy-gate). The node CLI has no binding, so it
  // falls back to public HTTP with retries. BEST-EFFORT: a failed install does NOT
  // fail the provision; a deployed-but-uninstalled site beats a hard failure.
  let install = null, installError = null, lostReply = false, mayBeStored = false;
  try {
    cfg.onInstallStart?.();
    install = await installWordPress({
      dispatcher: ctx.dispatcher, scriptName: script,
      hostname: cfg.hostname, spikeToken: cfg.secrets && cfg.secrets.SPIKE_TOKEN,
      adminPassword, fetchImpl: ctx.fetchImpl,
      retries: cfg.installRetries, intervalMs: cfg.installIntervalMs,
      // #1815: the CLI logs each try and waits out the dispatcher's no-site 404; tests inject a clock.
      ...(cfg.installLog ? { log: cfg.installLog } : {}), ...(cfg.installNoSiteWaitMs !== undefined ? { noSiteWaitMs: cfg.installNoSiteWaitMs } : {}), ...(cfg.installBudgetMs !== undefined ? { budgetMs: cfg.installBudgetMs } : {}), ...(cfg.installClock ? { clock: cfg.installClock } : {}),
      siteName: cfg.name, title: cfg.siteTitle,
    });
  } catch (e) { installError = (e && e.message) || String(e); lostReply = Boolean(e && e.earlierReplyUncertain); mayBeStored = Boolean(e && e.passwordMayBeStored); }
  const installed = Boolean(install && install.installed);
  const cacheWarning = installCacheWarning(install); // pagefeather#4024
  const uncertain = Boolean(install && install.already && install.earlierReplyUncertain);
  // pagefeather#4031: a password that may be set is returned under its own name, so no caller shows it as a good one.
  const unconfirmed = uncertain || mayBeStored;
  // pagefeather#4516: a lost reply suggests a sign-in; a failure that the site answered only says to keep the password.
  const passwordNote = lostReply ? PASSWORD_UNCONFIRMED_NOTE : mayBeStored ? PASSWORD_MAY_BE_STORED_NOTE : '';
  steps.push(installed ? { installed: true, already: install.already, via: install.via, ...(cacheWarning ? { cacheWarning } : {}) } : { installed: false, error: installError });
  // #734: an approach-A site with OBJECT_CACHE_VERSIONS=on gets its versions table now, checked. Best-effort like the
  // install (a provision never fails on it), but never hidden: a table that is not complete is surfaced in the result.
  let ocVersionsNote = null;
  if (installed && cfg.kind === 'a' && versionsFlagOn(cfg.resourceBindings)) {
    let ocv;
    try {
      ocv = await ensureCacheVersions({ dispatcher: ctx.dispatcher, scriptName: script, hostname: cfg.hostname, spikeToken: cfg.secrets && cfg.secrets.SPIKE_TOKEN, fetchImpl: ctx.fetchImpl });
    } catch (e) { ocv = { complete: false, installed: false, error: (e && e.message) || String(e) }; }
    steps.push({ ocVersions: ocv });
    if (ocv.versioned === false) ocVersionsNote = `OBJECT_CACHE_VERSIONS is on but INERT on this site (${ocv.reason}): options stay per request. Finish with POST /_ocversions?op=install`;
    else if (!ocv.complete) ocVersionsNote = `The state of the OBJECT_CACHE_VERSIONS triggers on this site is not known (${ocv.error || 'the read-back is not complete'}). Send POST /_ocversions?op=install, then read GET /_ocversions?op=status`;
  }
  // Record install state + the admin URL/user (NEVER the password) so a re-provision
  // returns the site without re-installing.
  const finalEntry = { ...entry, installed, adminUrl, adminUser: 'admin' };
  try { await upsertSite(ctx, { kvId: cfg.kvId, hostname: cfg.hostname, entry: finalEntry }); } catch (e) { await markFailed(); throw e; }
  return {
    kind: cfg.kind, name: cfg.name, script, hostname: cfg.hostname, entry: finalEntry, steps,
    installed, alreadyInstalled: Boolean(install && install.already),
    // The admin password is surfaced ONLY when THIS install set it (#1566): an "already" answer means WordPress was
    // installed before and this run's password was never set, so showing it would hand over one that does not work.
    // A deferred install returns the url + user and a note.
    admin: installed && !(install && install.already)
      ? { url: adminUrl, user: 'admin', password: adminPassword }
      : { url: adminUrl, user: 'admin', ...(unconfirmed ? { unconfirmedPassword: adminPassword } : {}) },
    // pagefeather#4024: an earlier try with no clear answer may have set this run's password, so "unchanged" is not claimed then.
    ...(installed && install && install.already ? { installNote: uncertain ? `already installed; an earlier try had no clear answer. ${PASSWORD_UNCONFIRMED_NOTE}` : 'already installed, password unchanged' } : {}),
    ...(uncertain ? { earlierReplyUncertain: true } : {}),
    ...(cacheWarning ? { cacheWarning } : {}),
    ...(installError ? { installNote: `install deferred (finish via /_install): ${installError}${passwordNote ? `. ${passwordNote}` : ''}` } : {}),
    ...(mayBeStored && !lostReply ? { passwordMayBeStored: true } : {}),
    ...(ocVersionsNote ? { ocVersionsNote } : {}),
  };
}

// #782: remove a core-path site (and, through it, a demo site and a failed one-click store): ONE removal, so the
// demo reaper, the one-click undo and the operator CLI cannot drift on what a site is made of. The lead's ruling
// (2026-11-17): traffic first (the custom hostname, then the proxied DNS record), then the script and its
// resources, and the registry entry LAST, so a run that fails part way leaves the entry for the retry. Each step
// treats "not there" as done (the ops answer 404 as done), so a rerun is safe.
// deleteData false (the default) is a dry run: no API call, only the plan. A b-dosql site keeps its whole
// database in its PhpRuntime Durable Object, so deleting the script deletes the database, not only the code.
// keepGoing (a rollback) tries every step and returns the failed ones in left instead of throwing.
// withEntry false removes a half-made site that has no registry entry: the parts are found by their derived names.
// Not removable here: the Analytics Engine dataset, which has no delete (it is created on first write).
export const REMOVE_DATA_LOSS = 'Deleting the site code deletes the site database (it lives in the site script\'s Durable Object), and its media bucket. There is no undo.';
export async function removeNamespaceSite(ctx, { ns, kvId, hostname, name, entry = null, saasZoneId, deleteData = false, withEntry = true, keepGoing = false }) {
  assertValidName(name);
  const e = entry || {};
  // pagefeather#1781: an entry that is not this site's own is never acted on (the rule of #1775). Checked before any plan or call.
  if (entry && entry.script !== `site-${name}`) throw new Error(`removeNamespaceSite: the registry entry ${hostname} has script ${JSON.stringify(entry.script)}, not site-${name}. It belongs to another site. Nothing was deleted.`);
  const script = `site-${name}`;
  const zone = saasZoneId || e.saasZoneId;
  const steps = [];
  if (zone && e.customHostnameId) steps.push({ part: 'custom hostname', what: e.customHostnameId, run: () => deleteCustomHostname(ctx, { saasZoneId: zone, id: e.customHostnameId }) });
  if (zone) steps.push({ part: 'DNS record', what: hostname, run: () => deleteProxiedHostname(ctx, { zoneId: zone, hostname }) });
  steps.push({ part: 'site code and database', what: script, run: () => deleteNamespaceScript(ctx, { ns, name: script }) });
  steps.push({ part: 'object cache', what: ocKvNamespaceName(name), run: () => deleteKVNamespaceByTitle(ctx, ocKvNamespaceName(name)) });
  steps.push({ part: 'email queues', what: `${emailQueueName(name)}, ${emailDlqName(name)}`,
    run: async () => [await deleteQueueByName(ctx, emailQueueName(name)), await deleteQueueByName(ctx, emailDlqName(name))] });
  // #1484: wp-provision-restricted has no Vectorize scope, so this step can answer 10000 (authentication). That one error
  // is reported by name as left behind (tolerateAuth) and the removal goes on; every other error still stops it.
  steps.push({ part: 'search index', what: searchIndexName(name), tolerateAuth: true, run: () => deleteVectorizeIndex(ctx, searchIndexName(name)) });
  const bucket = typeof e.mediaBucket === 'string' ? e.mediaBucket : mediaBucketName(name);
  steps.push({ part: 'media bucket', what: bucket, run: () => deleteR2Bucket(ctx, bucket) });
  if (withEntry) steps.push({ part: 'site entry', what: hostname, run: () => removeSite(ctx, { kvId, hostname }) });
  const plan = steps.map(({ part, what }) => ({ part, what }));
  if (!deleteData) return { dryRun: true, plan, done: [], left: [], dataLoss: REMOVE_DATA_LOSS };
  const done = [], left = [], leftBehind = [];
  for (const st of steps) {
    try { done.push({ part: st.part, what: st.what, result: await st.run() }); }
    catch (err) {
      if (st.tolerateAuth && err && Array.isArray(err.errors) && err.errors.some((x) => x.code === 10000)) {
        leftBehind.push({ part: st.part, what: st.what, why: 'the token cannot delete it (Cloudflare 10000, no Vectorize write scope)' });
        continue;
      }
      if (!keepGoing) {
        // pagefeather#3207: say what this run had already deleted, so a caller can tell a failed remove (nothing gone) from a partly done one.
        if (err && typeof err === 'object') {
          const gone = new Set([...done.map((d) => d.part), ...leftBehind.map((d) => d.part)]);
          err.removeProgress = {
            done: done.map(({ part, what }) => ({ part, what })),
            failed: { part: st.part, what: st.what },
            left: steps.filter((x) => !gone.has(x.part)).map(({ part, what }) => ({ part, what })),
          };
        }
        throw err;
      }
      left.push({ part: st.part, what: st.what, error: (err && err.message) || String(err) });
    }
  }
  return { dryRun: false, plan, done, left, leftBehind, dataLoss: REMOVE_DATA_LOSS };
}

// #782: split a bindings read into the non-secret bindings (re-sent as read) and the
// secret names (kept by keep_bindings, never re-sent, and never copied into a log).
// A secret_text entry is dropped whole, including any text the read happened to carry.
export function splitLiveBindings(live) {
  if (!Array.isArray(live)) throw new Error('updateNamespaceSite: the live bindings are not a list');
  const bindings = [];
  const secrets = [];
  for (const b of live) {
    if (!b || typeof b !== 'object' || typeof b.type !== 'string' || typeof b.name !== 'string' || !b.name) {
      throw new Error('updateNamespaceSite: a live binding has no type or name, so it cannot be kept');
    }
    if (b.type === 'secret_text') { secrets.push(b.name); continue; }
    bindings.push(JSON.parse(JSON.stringify(b)));
  }
  return { bindings, secrets };
}

// Re-upload one core-path user Worker from a new bundle. Bindings come from the live
// script, not from a fresh render, so a live binding cannot be dropped and a plain_text
// value cannot be rewritten. Secrets are not in the upload. No migrations block.
export const UPDATE_KEEP_BINDINGS = ['secret_text'];
export async function updateNamespaceSite(ctx, {
  ns, name, mainModule, modules, compatibilityDate, compatibilityFlags = [],
  liveBindings, placement, assets,
}) {
  assertValidName(name);
  if (!Array.isArray(liveBindings) || liveBindings.length === 0) {
    throw new Error(`updateNamespaceSite: site-${name} returned no bindings. Refusing to upload, which would drop them. Nothing was uploaded.`);
  }
  const { bindings, secrets } = splitLiveBindings(liveBindings);
  const script = `site-${name}`;
  await updateNamespaceScript(ctx, {
    ns, name: script, mainModule, modules, bindings,
    compatibilityDate, compatibilityFlags,
    keepBindings: UPDATE_KEEP_BINDINGS,
    placement: placement || undefined,
    assets, // pagefeather#4472
    pageCache: true, // #1778: a re-upload replaces the script, so it must carry the cache config again
  });
  return { script, bindings, secrets, keepBindings: UPDATE_KEEP_BINDINGS };
}
