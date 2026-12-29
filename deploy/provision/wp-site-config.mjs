// The ONE source for what a b-dosql WordPress site must bind (#182 config gap).
// deploy/wfp/lib.sh render_user is the authoritative generator for a b-dosql
// namespace site; provisionSite deploys the SAME kind of site, so it must carry
// the SAME bindings and vars or a minted site does not run. Before this, the
// provisioning path deployed resourceBindings:[] and no vars, so a site was
// missing MEDIA, IMAGES, PHP_RUNTIME, EMAIL and every runtime var.
//
// This module emits the FACTS (the API bindings array) so the Worker and the
// CLI consume one source and cannot drift from each other. The var VALUES and
// the binding set are asserted against lib.sh's render_user and against
// deploy/wfp/bindings.py's allowlist in wp-site-config-test.mjs, so a change to
// the authoritative generator that is not mirrored here fails CI without a deploy.
//
// NOT emitted here (not bindings, so not script-metadata): [assets]
// (build/public static files, uploaded via the assets API), and [cache] /
// [exports.Pages.cache] (the page-cache feature). Those are a separate deploy
// concern tracked for the box-gate; see HARDENING.md.

import { genSecret } from './shared.mjs';
import { WP_SQL_MODE, providerCaps, sqlModeOk, sqlModeRefusal } from './provider-caps.mjs';
import { freshKVNamespace, createQueue, createVectorizeIndex } from './ops.mjs';

// PAGE_CACHE_PRODUCT_TTL (#706). The same rule as deploy/wfp lib.sh page_cache_product_var.
// A store renders "30" when the override is unset. A site that is not a store renders nothing
// (product pages keep 120 s). An override is an integer from 5 to 600. A leading zero is decimal.
// Anything else throws, before the caller reads a bundle or makes an API call.
// A store: an explicit WOO_ACTIVE of 0 or 1 wins (0 is not a store, even over the store flag and
// over a plugin list). Else the one-click store flag. Else the token woocommerce in IMPORT_PLUGINS
// or PLUGINS. A bad WOO_ACTIVE throws, and is never read as "not a store".
export function pageCacheInputs(env = {}, { store = false } = {}) {
  return {
    wooActive: env.WOO_ACTIVE,
    importPlugins: env.IMPORT_PLUGINS,
    plugins: env.PLUGINS,
    pageCacheProductTtl: env.PAGE_CACHE_PRODUCT_TTL,
    store: store === true,
  };
}
function wooActiveValue({ wooActive, importPlugins, plugins, store }) {
  if (wooActive === undefined || wooActive === null || wooActive === '') {
    if (store === true) return 1;
    const tokens = `${importPlugins || ''} ${plugins || ''}`.split(/\s+/);
    return tokens.includes('woocommerce') ? 1 : 0;
  }
  const w = String(wooActive);
  if (w !== '0' && w !== '1') throw new Error(`WOO_ACTIVE must be 0 or 1, not ${w}`);
  return w === '1' ? 1 : 0;
}
export function pageCacheProductTtl(opts = {}) {
  const woo = wooActiveValue(opts);
  let raw = opts.pageCacheProductTtl;
  if (raw === undefined || raw === null || raw === '') {
    if (woo !== 1) return null;
    raw = '30';
  }
  const s = String(raw);
  if (!/^[0-9]{1,3}$/.test(s)) throw new Error(`PAGE_CACHE_PRODUCT_TTL must be an integer from 5 to 600, not ${s}`);
  const n = Number(s);
  if (n < 5 || n > 600) throw new Error(`PAGE_CACHE_PRODUCT_TTL must be an integer from 5 to 600, not ${s}`);
  return String(n);
}
// OPCACHE_MC (#610): a STORE renders "64" (the runtime's OPcache shared memory, runtime/opcache-size.mjs);
// every other site renders nothing and keeps 48. The same store rule as PAGE_CACHE_PRODUCT_TTL (wooActiveValue). Measured on
// #610: the sample store's peak heap 113 to 110 MiB and its file-cache fallbacks 810 to 196 at 64; plain WordPress would
// pay +14 MiB of peak at 64 for nothing. b-dosql only (approach A's PHP runs in the Worker; not measured).
export function opcacheStoreMc(opts = {}) {
  return wooActiveValue(opts) === 1 ? '64' : null;
}
function assignPageCacheProduct(vars, opts) {
  const text = pageCacheProductTtl(opts);
  if (text !== null) vars.PAGE_CACHE_PRODUCT_TTL = text;
}

// OBJECT_CALL_DEADLINE_S and OBJECT_START_BY_S (#703, #708; #715 review3 6): the same rule as deploy/object-time.sh,
// so a one-click site has the #708 escape hatch (OBJECT_START_BY_S=off) as IaC. Each is off, or seconds from 1 to 600;
// an explicit start-by is at most the deadline minus the run allowance (60 at the default 90). Unset adds no var (the
// code default). Anything else throws, so the callers refuse it before a bundle is read or an API call is made.
function objectTimeValue(name, raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const s = String(raw);
  if (s === 'off') return s;
  const n = Number(s);
  if (!/^[0-9]+(\.[0-9]+)?$/.test(s) || !(n >= 1 && n <= 600)) throw new Error(`${name} must be off or seconds from 1 to 600, not ${s}`);
  return s;
}
// #296: the escape hatch for approach A's two cache defaults on the one-click path (as OBJECT_START_BY_S=off for #715).
// The same values as deploy/a-settings.sh: OBJECT_CACHE_VERSIONS 1 or 0, WOO_HPOS_CACHE on or off. Unset is ON. An
// explicit 0 or off wins. Anything else throws, so the callers refuse it before a bundle is read or an API call is made.
export function aCacheInputs(env = {}) {
  const v = env.OBJECT_CACHE_VERSIONS, h = env.WOO_HPOS_CACHE;
  if (!(v === undefined || v === null || v === '' || v === '0' || v === '1')) throw new Error(`OBJECT_CACHE_VERSIONS must be 0 or 1, not ${v}`);
  if (!(h === undefined || h === null || h === '' || h === 'on' || h === 'off')) throw new Error(`WOO_HPOS_CACHE must be on or off, not ${h}`);
  // #1721: unset is undefined, not true: aVars derives it from the provider (a backend with no triggers is off), and is
  // on when there is no provider (the #296 default). An explicit 0 or 1 is passed as a boolean.
  return { objectCacheVersions: v === '0' ? false : v === '1' ? true : undefined, wooHposCache: h !== 'off' };
}

export function objectTimeInputs(env = {}) {
  const objectCallDeadlineS = objectTimeValue('OBJECT_CALL_DEADLINE_S', env.OBJECT_CALL_DEADLINE_S);
  const objectStartByS = objectTimeValue('OBJECT_START_BY_S', env.OBJECT_START_BY_S);
  const dl = objectCallDeadlineS === undefined ? '90' : objectCallDeadlineS;
  if (objectStartByS !== undefined && objectStartByS !== 'off' && dl !== 'off') {
    const ms = Number(dl) * 1000;
    const cap = (ms - Math.min(30000, Math.floor(ms / 3))) / 1000;
    if (Number(objectStartByS) > cap) throw new Error(`OBJECT_START_BY_S must be at most ${cap} with a ${dl} s deadline (the deadline minus the run allowance), not ${objectStartByS}`);
  }
  // #721: the disconnect shed's off switch. on or off; unset adds no var (the code default, on).
  const ds = env.OBJECT_DISCONNECT_SHED;
  if (!(ds === undefined || ds === null || ds === '' || ds === 'on' || ds === 'off')) throw new Error(`OBJECT_DISCONNECT_SHED must be on or off, not ${ds}`);
  const objectDisconnectShed = ds === 'on' || ds === 'off' ? ds : undefined;
  return { objectCallDeadlineS, objectStartByS, objectDisconnectShed };
}
function assignObjectTime(vars, { objectCallDeadlineS, objectStartByS, objectDisconnectShed }) {
  const v = objectTimeInputs({ OBJECT_CALL_DEADLINE_S: objectCallDeadlineS, OBJECT_START_BY_S: objectStartByS, OBJECT_DISCONNECT_SHED: objectDisconnectShed });
  if (v.objectCallDeadlineS !== undefined) vars.OBJECT_CALL_DEADLINE_S = v.objectCallDeadlineS;
  if (v.objectStartByS !== undefined) vars.OBJECT_START_BY_S = v.objectStartByS;
  if (v.objectDisconnectShed !== undefined) vars.OBJECT_DISCONNECT_SHED = v.objectDisconnectShed;
}

// LAZY_ARENA (hb1202 #1607): the inflate arena is ON by default in the Worker; the only scripted setting is the opt-out.
// "on" or "off"; unset or empty adds no var (the default, on). Any other value throws, so a callers refuses it before IO.
// Returns { lazyArena } or {}.
export function lazyArenaInputs(env = {}) {
  const raw = env.LAZY_ARENA;
  if (raw === undefined || raw === null || raw === '') return {};
  if (raw !== 'on' && raw !== 'off') throw new Error(`LAZY_ARENA must be on, off or unset, not ${raw}`);
  return { lazyArena: raw };
}

// DB_QUERY_TIMEOUT_MS (#1364, #1359): how long one MySQL query may take, in ms.
// Digits only, 1 to 600000. Unset adds no var (the engine default, 30 s). A bad
// value throws, so the callers refuse before a bundle is read or an API call is
// made. The same bounds as queryTimeoutMs, but a bad value is refused here, not
// clamped. Returns { dbQueryTimeoutMs } or {}.
export function dbQueryTimeoutInputs(env = {}) {
  const raw = env.DB_QUERY_TIMEOUT_MS;
  if (raw === undefined || raw === null || raw === '') return {};
  const s = String(raw);
  if (!/^[0-9]+$/.test(s)) throw new Error(`DB_QUERY_TIMEOUT_MS must be an integer from 1 to 600000, not ${s}`);
  let n;
  try { n = BigInt(s); }
  catch { throw new Error(`DB_QUERY_TIMEOUT_MS must be an integer from 1 to 600000, not ${s}`); }
  if (n < 1n || n > 600000n) throw new Error(`DB_QUERY_TIMEOUT_MS must be an integer from 1 to 600000, not ${s}`);
  return { dbQueryTimeoutMs: n.toString() };
}

// ---- b-dosql integration-descriptor table (#201 Phase 1) --------------------
// The provisioning core builds a b-dosql site's bindings, vars and generated
// secrets from a TABLE of integration descriptors, not a hand-edited inline
// array. The proven Cloudflare integrations (#201) each land as a binding,
// secret or backing resource added to the SAME b-dosql site, so one inline array
// is a merge chokepoint: every integration edits the one list. A descriptor
// isolates each integration to its own table entry and a reducer assembles the
// final set, so parallel integrations compose without colliding.
//
// A descriptor:
//   name              stable id; also the key used to opt a non-default one in.
//   default           true  = always on for every b-dosql site.
//                     false = opt-in; included only when opts.enable names it.
//   vars(opts)        -> an ORDERED { NAME: text } of plain_text vars (or none).
//                        Insertion order is preserved into the emitted array, so
//                        the default site stays byte-identical to the old inline
//                        order (asserted in descriptor-table-test / wp-site-config-test).
//   bindings(opts)    -> an array of non-var bindings (images/r2/do/..., or none).
//   secretGenerators  { NAME: () => value } per-site generated secrets. The
//                     reducer collects the generators; the CLI evaluates them
//                     into the secrets literal, so a new secret appends cleanly
//                     instead of editing one hand-written object.
//   secrets(opts)     -> { NAME: value } SUPPLIED (externally minted) secrets, for
//                        a credential that is NOT random: the shared platform purge
//                        token (zone-purge). Unlike secretGenerators (per-site
//                        random), the value comes from opts and the descriptor only
//                        DECLARES it; the lead mints the token, provisioning wires
//                        it in. Called only when the descriptor is enabled.
//   resourceCreateOp(ctx, { cfg, bindings })
//                     optional async op run at provision time BEFORE the script
//                     deploys, for an integration that needs a backing resource
//                     (a KV namespace, a queue). It may inject the created id into
//                     its own binding in bindings, exactly as the OC_KV namespace
//                     injection does. No default descriptor has one; the L2 KV
//                     (#218) and Queue (#190) waves add theirs here.

// The always-on b-dosql runtime vars, in the EXACT order lib.sh render_user
// emits them so bDosqlVars stays byte-identical:
//   PHP_ENV      the PHP allocator setting (USE_ZEND_ALLOC off)
//   SITE_ORIGIN  the site's own origin (issue #33): WP_HOME and every link
//   PHP_IN_DO    PHP runs in the Durable Object
//   PHP_LOCATION the object's location hint
//   PHP_DO_POOL  the object pool size
//   DB_IN_DO     the database is the object's own SQLite (b-dosql)
//   REQUEST_FRAMES  the request frame on the undo log (#352), on by default since #589 part 1
//                (render_user renders the same); opts.requestFrames 'off' is the escape hatch
// PHP_IN_DO=on + DB_IN_DO=on + the MEDIA binding are also the PRECONDITIONS that
// turn on the default-on gates in index.js (object cache, route cache, theme.json
// cache, async email, bootstrap trim, media-write trim): index.js enables each
// unless its var is "off", so the site gets them with no gate var set.
// #1098: a site name or an explicit title stored as a plain var. Empty is absent.
// A control character or a value over 200 characters is refused.
function plainTitle(label, value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') throw new Error(`${label} must be a string`);
  const t = value.trim();
  if (!t || t.length > 200 || /[\u0000-\u001F\u007F]/.test(t)) {
    throw new Error(`${label} must be one line of 1 to 200 characters`);
  }
  return t;
}

function bDosqlRuntimeVars({ siteOrigin, location = 'enam', cronIntervalMs, mailFrom, mailFromName, demo, codeLock, wooActive, importPlugins, plugins, pageCacheProductTtl, store, objectCallDeadlineS, objectStartByS, objectDisconnectShed, requestFrames, siteName, siteTitle, opcacheRemote, siteRemote, lazyArena } = {}) {
  if (!siteOrigin) throw new Error('bDosqlVars: siteOrigin is required (the site WP_HOME origin, issue #33)');
  if (requestFrames !== undefined && requestFrames !== 'on' && requestFrames !== 'off') {
    throw new Error(`bDosqlVars: requestFrames must be 'on', 'off' or unset, not ${JSON.stringify(requestFrames)}`);
  }
  const vars = {
    PHP_ENV: '{"USE_ZEND_ALLOC":"0"}',
    SITE_ORIGIN: siteOrigin,
    PHP_IN_DO: 'on',
    PHP_LOCATION: location,
    PHP_DO_POOL: '1',
    DB_IN_DO: 'on',
    REQUEST_FRAMES: requestFrames || 'on',
  };
  // #1098: the site add name, and an optional title. Omitted on a caller that
  // does not pass them, so the frozen default binding set stays as it was.
  const nameLine = plainTitle('siteName', siteName);
  if (nameLine) vars.SITE_NAME = nameLine;
  const titleLine = plainTitle('siteTitle', siteTitle);
  if (titleLine) vars.SITE_TITLE = titleLine;
  // Optional, matching deploy.sh's optional emit (the DO alarm cadence, #185);
  // omitted by default, exactly as render_user omits it (index.js defaults 60000).
  if (cronIntervalMs !== undefined && cronIntervalMs !== null && cronIntervalMs !== '') {
    vars.CRON_INTERVAL_MS = String(cronIntervalMs);
  }
  // MAIL_FROM (#186): a SaaS site at <name>.<base> must send from the onboarded
  // BASE domain (wordpress@<base>), NOT its own subdomain, which is not onboarded
  // for Cloudflare Email Sending and would be rejected. The site name is the
  // display name so each store is distinguishable. Unset -> the site's
  // mail-from.mjs falls back to its own host (which only sends if that host is
  // itself onboarded, e.g. a bring-your-own-domain tenant).
  if (mailFrom) {
    vars.MAIL_FROM = mailFrom;
    if (mailFromName) vars.MAIL_FROM_NAME = mailFromName;
  }
  // A public demo site (opts.demo) runs locked: no mail, and no plugin or theme
  // installs or edits (runtime/site-lock.mjs). Unset on every other site.
  if (demo === true) vars.DEMO_LOCK = 'on';
  // A one-click site (opts.codeLock, #406) locks plugin and theme code but keeps
  // mail. A demo site already locks code through DEMO_LOCK, so it stays byte-identical.
  else if (codeLock === true) vars.CODE_LOCK = 'on';
  // #706: after the always-on six, so a non-store stays byte-identical.
  assignPageCacheProduct(vars, { wooActive, importPlugins, plugins, pageCacheProductTtl, store });
  const opcacheMc = opcacheStoreMc({ wooActive, importPlugins, plugins, store }); // #610: b-dosql only
  if (opcacheMc) vars.OPCACHE_MC = opcacheMc;
  assignObjectTime(vars, { objectCallDeadlineS, objectStartByS, objectDisconnectShed });
  assignRemotePacks(vars, { opcacheRemote, siteRemote });
  // #1611: the LAZY_ARENA opt-out reaches a b-dosql site too (lib.sh render_user and render-conf.sh render it for this kind); on, off, or a throw.
  if (lazyArena !== undefined && lazyArena !== null && lazyArena !== '') vars.LAZY_ARENA = lazyArenaInputs({ LAZY_ARENA: lazyArena }).lazyArena;
  return vars;
}

// #1036: the remote packs, the same vars deploy.sh renders. Off unless the caller says the bundle
// carries them (an older bundle, or one built with OPCACHE_REMOTE=0, passes false and the site
// stays as before). Site-add cannot turn the knobs off once the bundle carries the index.
function assignRemotePacks(vars, { opcacheRemote, siteRemote }) {
  if (siteRemote === true && opcacheRemote !== true) throw new Error('SITE_REMOTE needs OPCACHE_REMOTE');
  if (opcacheRemote === true) vars.OPCACHE_REMOTE = 'on';
  if (siteRemote === true) vars.SITE_REMOTE = 'on';
}

// The b-dosql descriptor table. The five always-on entries ARE the old inline
// set (the runtime vars, IMAGES, the site MEDIA bucket, the PHP_RUNTIME DO, and
// EMAIL), in the order the old bDosqlBindings emitted them, so the default site
// is byte-identical. PDF invoices is the reference OPT-IN entry.
export const B_DOSQL_DESCRIPTORS = [
  { name: 'runtime', default: true, vars: bDosqlRuntimeVars },
  { name: 'images', default: true, bindings: () => [{ type: 'images', name: 'IMAGES' }] },
  { name: 'media', default: true, bindings: ({ mediaBucket }) => [{ type: 'r2_bucket', name: 'MEDIA', bucket_name: mediaBucket }] },
  { name: 'php-runtime', default: true, bindings: () => [{ type: 'durable_object_namespace', name: 'PHP_RUNTIME', class_name: 'PhpRuntime' }] },
  // Not on a public demo site: it is built with no send_email binding (omitWhen).
  { name: 'email', default: true, omitWhen: (opts) => opts.demo === true, bindings: () => [{ type: 'send_email', name: 'EMAIL' }] },
  // PDF order invoices (#227/#228), the reference OPT-IN descriptor: the Browser
  // Rendering binding plus the INVOICE_TOKEN download-signing secret. index.js
  // pdfInvoiceEnabled() turns the feature on whenever env.BROWSER is present (and
  // PDF_INVOICE != off), so provisioning the binding IS the whole switch: no gate
  // var and no drop-in change. Opt-in (metered), so default:false keeps every
  // other site byte-identical. deploy/wfp (PDF_INVOICE=on, lib.sh render_user) and
  // deploy/deploy.sh (deploy/pdf-invoice.sh) bind the same pair (#765).
  {
    name: 'pdf-invoices', default: false,
    bindings: () => [{ type: 'browser', name: 'BROWSER' }],
    secretGenerators: { INVOICE_TOKEN: () => genSecret(24) },
  },
  // Zone edge-cache purge-on-publish (#205/#256, the #201 Phase 1 "Edge / zone
  // cache + purge-on-publish" default). Wires the two bindings the zone purge path
  // needs on a ZONED site: PURGE_ZONE (a plain_text var, the zone id the site
  // terminates on) and PURGE_TOKEN (a secret_text, a SHARED platform Cloudflare
  // token scoped to Zone.Cache Purge on the SaaS zone, minted by the lead and
  // SUPPLIED from opts, NOT generated per site). index.js cachePurgeEnabled() turns
  // the feature on when PHP_IN_DO/DB_IN_DO are on and BOTH PURGE_ZONE and
  // PURGE_TOKEN are present (CACHE_PURGE=off turns it off), so provisioning these
  // two bindings IS the whole switch: no drop-in change. Default-OFF: only a site
  // with a zone has a PURGE_ZONE, so the CLI enables this (and supplies
  // purgeZone/purgeToken) only when a zone and the shared token are configured; a
  // zoneless workers.dev site never enables it and stays byte-identical. The guards
  // throw if enabled without either input, so a misconfigured enable fails loudly
  // instead of wiring PURGE_ZONE=undefined.
  {
    name: 'zone-purge', default: false,
    vars: ({ purgeZone }) => {
      if (!purgeZone) throw new Error('zone-purge: purgeZone is required when enabled (the zone id the site terminates on)');
      return { PURGE_ZONE: purgeZone };
    },
    secrets: ({ purgeToken }) => {
      if (!purgeToken) throw new Error('zone-purge: purgeToken is required when enabled (the shared platform Zone.Cache Purge token)');
      return { PURGE_TOKEN: purgeToken };
    },
  },
  // Object-cache L2 (#218), OPT-IN since pagefeather#2648: a per-site KV namespace behind the in-isolate object cache.
  // It was default-on; a measurement on Workers Free made every page class slower with it (docs/results.md). index.js
  // ocL2On() turns L2 on from OBJECT_CACHE_L2=on plus the OC_KV binding (the base object cache is already on via
  // PHP_IN_DO + DB_IN_DO), so a default site has no var and no namespace. PER-SITE, not a shared platform namespace. The
  // PHP pkey (object-cache-js.php) carries no tenant id, but since pagefeather#3357 the runtime key (ocL2Key) carries the
  // site namespace SITE_NAME@host; one namespace per site is still the default (a token that reads one site reads only
  // that site). This mirrors approach A's per-site OC_KV (wp-wfp-<name>-oc). The resourceCreateOp creates the namespace
  // (idempotent by title) and injects its assigned id into the OC_KV binding, as approach A's kvNamespaces injection does.
  // Enabling it is the operator's choice, so it is recorded (OC_L2_RECORD) and `site update` keeps it.
  {
    name: 'object-cache-l2', default: false,
    vars: () => ({ OBJECT_CACHE_L2: 'on', [OC_L2_RECORD]: 'on' }),
    bindings: () => [{ type: 'kv_namespace', name: 'OC_KV' }],
    resourceCreateOp: async (ctx, { cfg, bindings }) => {
      const title = ocKvNamespaceName(cfg.name);
      // Fresh, never reused: resourceCreateOps run only on the fresh-provision path.
      const ns = await freshKVNamespace(ctx, title);
      const binding = bindings.find((b) => b.type === 'kv_namespace' && b.name === 'OC_KV');
      if (!binding) throw new Error('object-cache-l2: no OC_KV kv_namespace binding to inject');
      binding.namespace_id = ns.id;
      return { kvNamespace: title, id: ns.id, created: ns.created === true, ...(ns.replaced ? { replaced: true } : {}) };
    },
  },
  // Durable async email (#190), OPT-IN (default:false). The per-site queue + DLQ and
  // the EMAIL_QUEUE producer binding are fully wired, but turning the durable path on
  // by default would be a mail-delivery REGRESSION: index.js emailQueueEnabled() routes
  // mail to the queue whenever EMAIL_QUEUE is bound and ASYNC_EMAIL_QUEUE != off, and the
  // push-CONSUMER subscription (queue -> site-<name>, max_retries, dead_letter_queue) is a
  // POST-deploy step this pre-deploy descriptor seam does not perform. So a default-on
  // queue would divert every store's order mail to a queue with NO consumer (enqueued,
  // never delivered), worse than the working v1 DO-alarm path. Default-on is a Phase-2
  // follow-up gated on wiring that consumer (same shape as zone-purge's lead-supplied
  // token). Opt in with WP_ASYNC_EMAIL_QUEUE / ASYNC_EMAIL_QUEUE (cli bDosqlEnabledIntegrations).
  // PER-SITE, not shared: a queue has ONE consumer that delivers through the consuming
  // site's own env.EMAIL / MAIL_FROM identity, so a shared queue cannot route each
  // tenant's mail to the right sender. The resourceCreateOp ensures the per-site queue
  // AND its dead-letter queue (both idempotent by name) and injects queue_name.
  {
    name: 'async-email-queue', default: false,
    vars: () => ({ ASYNC_EMAIL_QUEUE: 'on' }),
    bindings: () => [{ type: 'queue', name: 'EMAIL_QUEUE' }],
    resourceCreateOp: async (ctx, { cfg, bindings }) => {
      const name = emailQueueName(cfg.name);
      const q = await createQueue(ctx, name);
      const dlq = emailDlqName(cfg.name);
      await createQueue(ctx, dlq); // the dead-letter queue the consumer routes to
      const binding = bindings.find((b) => b.type === 'queue' && b.name === 'EMAIL_QUEUE');
      if (!binding) throw new Error('async-email-queue: no EMAIL_QUEUE queue binding to inject');
      binding.queue_name = name;
      return { queue: name, dlq, id: q.id, created: q.created === true };
    },
  },
  // Workers AI auto alt-text (#203 / #201 Phase 2), an OPT-IN metered descriptor:
  // the Workers AI binding (type 'ai', name 'AI'). The mu-plugin php/ai-alt-text.php
  // captions a freshly uploaded image that has no alt text by calling env.AI through
  // the aiAlt op bridge in index.js, which defines SKYPHUSION_AI_ALT whenever the AI
  // binding is present (with PHP_IN_DO/DB_IN_DO on and the MEDIA bucket) and
  // AI_ALT != off. So provisioning the AI binding IS the whole switch: no gate var and
  // no secret, the same shape as pdf-invoices' BROWSER. Opt-in (Workers AI is metered),
  // so default:false keeps every other site byte-identical. The AI binding is
  // account-level Workers AI with no per-site resource, so there is no resourceCreateOp.
  // Box-tested on a live b-dosql deploy in #203 (@cf/llava-hf/llava-1.5-7b-hf). Opt in
  // with WP_AI_ALT_TEXT (or the runtime gate var AI_ALT) via cli bDosqlEnabledIntegrations.
  {
    name: 'ai-alt-text', default: false,
    bindings: () => [{ type: 'ai', name: 'AI' }],
  },
  // Privacy-friendly pageview analytics (#201 Phase 2), OPT-IN (default:false, a
  // privacy implication). Binds the Analytics Engine dataset (ANALYTICS) and sets
  // WP_ANALYTICS=on, the opt-in signal index.js analyticsEnabled() requires.
  // index.js records one anonymized pageview per front-end request (host, path,
  // status, country; no cookie, no IP, no PII); the index is the site HOST, never
  // a visitor. PER-SITE dataset (analyticsDatasetName -> wp-wfp-<name>-analytics,
  // the wp-wfp- reserved prefix so a tenant can never mint a colliding name), so
  // one site's pageviews never mix with another's and the operator reads only its
  // own. Analytics Engine creates the dataset on first write, so there is NO
  // resourceCreateOp (unlike the L2-KV / Queue waves). The guard throws if enabled
  // without analyticsDataset, so a misconfigured enable fails loudly instead of
  // binding dataset=undefined. Metered, so default:false keeps every other site
  // byte-identical. Opt in with WP_ANALYTICS (cli bDosqlEnabledIntegrations).
  {
    name: 'analytics-engine', default: false,
    vars: () => ({ WP_ANALYTICS: 'on' }),
    bindings: ({ analyticsDataset }) => {
      if (!analyticsDataset) throw new Error('analytics-engine: analyticsDataset is required when enabled (the per-site Analytics Engine dataset name)');
      return [{ type: 'analytics_engine', name: 'ANALYTICS', dataset: analyticsDataset }];
    },
  },
  // Semantic site search (#201 Phase 2), OPT-IN (default:false; Workers AI and
  // Vectorize are metered). This descriptor does NOT build search in WfP; it
  // provisions the token-free Cloudflare BINDINGS the skyphusion-ai plugin
  // (WP.org, GPL-2.0) consumes on a WfP site: the account-level Workers AI
  // binding (env.AI) for @cf/baai/bge-large-en-v1.5 embeddings, and a per-site
  // Vectorize index (env.SEARCH_INDEX) for the vectors. The plugin otherwise
  // reaches both over the REST API with a stored Cloudflare token; on WfP it
  // reaches them through the index.js op bridge with NO token in the site (the
  // aiAlt op precedent). The engine (embeddings-on-save, query, ranking) stays in
  // skyphusion-ai, so there is no duplicate search implementation here: WfP
  // supplies the bindings and references the plugin. The plugin-side change that
  // makes it prefer the bridge when present is tracked as skyphusion-ai#193; the
  // repos are not coupled here. Opt in with WP_VECTORIZE_SEARCH.
  //
  // The AI binding is account-level (no per-site resource); the Vectorize index
  // is a per-site resource, so the resourceCreateOp creates it idempotently and
  // injects index_name, exactly as async-email-queue does for its queue. The
  // index is created with the embedding model as a Vectorize v2 preset (1024
  // dims, cosine for bge-large), the same shape skyphusion-ai creates, so a
  // provisioned index is a drop-in. PER-SITE, not shared: a tenant's vectors must
  // never surface in another tenant's search, and the per-account Vectorize index
  // count is the scale ceiling to watch (one index per opted-in site;
  // shared-index-with-namespace is the migration path if that ceiling binds, see
  // docs/guide/vectorize-search.md).
  //
  // SHARED AI BINDING: ai-alt-text above also emits the account {type:'ai',
  // name:'AI'} binding. assembleBDosql dedups the assembled set by (type,name) in
  // enable order, so co-enabling both descriptors binds env.AI exactly ONCE (first
  // emitter wins, order preserved) instead of double-binding and breaking deploy.
  {
    name: 'vectorize-search', default: false,
    bindings: () => [
      { type: 'ai', name: 'AI' },
      { type: 'vectorize', name: 'SEARCH_INDEX' },
    ],
    resourceCreateOp: async (ctx, { cfg, bindings }) => {
      const index = searchIndexName(cfg.name);
      const r = await createVectorizeIndex(ctx, index, { preset: SEARCH_EMBED_PRESET });
      const binding = bindings.find((b) => b.type === 'vectorize' && b.name === 'SEARCH_INDEX');
      if (!binding) throw new Error('vectorize-search: no SEARCH_INDEX vectorize binding to inject');
      binding.index_name = index;
      return { index, created: r.created === true };
    },
  },
];

// Is a descriptor included for this site? Always-on (default) ones always; an
// opt-in one only when opts.enable lists its name. A descriptor with omitWhen is
// left out when omitWhen(opts) is true (the email binding on a demo site).
function bDosqlDescriptorEnabled(d, opts) {
  if (typeof d.omitWhen === 'function' && d.omitWhen(opts) === true) return false;
  const enable = opts.enable;
  return d.default === true || (Array.isArray(enable) && enable.includes(d.name));
}

// The reducer. Walk the enabled descriptors once and gather the parts: vars
// first (descriptor order, then each descriptor's insertion order) then bindings
// (descriptor order), matching the old inline emit; plus the secret generators
// and the provision-time resource ops the enabled descriptors contribute. This
// is the ONE place the table becomes a binding/var/secret set, so an integration
// is added by adding a table entry, never by editing an assembled array.
// Order-preserving dedup of the assembled binding set by (type, name): when two
// enabled descriptors emit the SAME account-level binding (e.g. ai-alt-text and
// vectorize-search both emit {type:'ai',name:'AI'}), it is bound ONCE, first
// emitter wins. Without this a co-enable double-binds and the deploy is rejected.
// The default set has no (type,name) collision, so this is a no-op there and the
// byte-equivalence baseline is unchanged. General by (type,name), so any future
// shared binding is covered.
function dedupeBindings(list) {
  const seen = new Set();
  const out = [];
  for (const b of list) {
    const key = b.type + '\u0000' + b.name;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(b);
  }
  return out;
}

export function assembleBDosql(opts = {}) {
  const vars = {};
  const bindings = [];
  const secretGenerators = {};
  const suppliedSecrets = {};
  const resourceCreateOps = [];
  for (const d of B_DOSQL_DESCRIPTORS) {
    if (!bDosqlDescriptorEnabled(d, opts)) continue;
    if (d.vars) Object.assign(vars, d.vars(opts) || {});
    if (d.bindings) bindings.push(...(d.bindings(opts) || []));
    if (d.secretGenerators) Object.assign(secretGenerators, d.secretGenerators);
    if (d.secrets) Object.assign(suppliedSecrets, d.secrets(opts) || {});
    if (d.resourceCreateOp) resourceCreateOps.push({ name: d.name, op: d.resourceCreateOp });
  }
  return {
    vars: Object.entries(vars).map(([name, text]) => ({ type: 'plain_text', name, text })),
    bindings: dedupeBindings(bindings),
    secretGenerators,
    suppliedSecrets,
    resourceCreateOps,
  };
}

// The runtime vars a b-dosql site needs, as API plain_text bindings. Values are
// kept byte-identical to lib.sh render_user (the runtime descriptor is the one
// source). bDosqlVars is kept as a named export because the drift guard and the
// CLI consume the var subset on its own.
export function bDosqlVars(opts = {}) {
  return Object.entries(bDosqlRuntimeVars(opts)).map(([name, text]) => ({ type: 'plain_text', name, text }));
}

// The full binding set for a b-dosql namespace site, assembled from the table:
// the runtime vars plus the enabled descriptors' bindings (IMAGES, the site's own
// MEDIA bucket, the PHP_RUNTIME Durable Object, EMAIL, and any opted-in
// integration's bindings). The PhpRuntime migration is declared by provisionSite
// (sqliteClasses), not here. Secrets (WP_SALT, SPIKE_TOKEN, and any descriptor's
// generated secret) are added by the CLI / provisionSite as secret_text bindings.
//
// extra: caller-supplied EXTRA bindings appended after the standard set (the
// CLI's WP_BINDINGS slot). The Worker passes none; the standard set is never
// caller-controlled. enable: opt-in descriptor names (default none), so the
// default set is byte-identical to the old hard-coded array.
// #724 (#603): PHP_MEMORY_REUSE and BOOT_GATE reach a one-click site only as caller-supplied extra bindings
// (cli.mjs WP_BINDINGS). The same rule as deploy/lib/memory-reuse.sh, which render_user and deploy.sh source: each is
// "on" or absent, the gate alone is refused, the boot race test seam is refused. Approach A refuses them all until
// measured (the drain and the offer run in timers of the recycling Worker request; b-dosql, one object, is the target).
const MEMORY_REUSE_NAMES = ['PHP_MEMORY_REUSE', 'BOOT_GATE', 'BOOT_TEST_DELAY_MS', 'BOOT_TEST_DELAY_AT'];
export function memoryReuseExtraCheck(extra, variant) {
  const get = (n) => { const b = (extra || []).find((x) => x && x.name === n); return b ? String(b.text ?? '') : null; };
  const set = MEMORY_REUSE_NAMES.filter((n) => get(n) !== null);
  if (!set.length) return;
  if (variant === 'a') throw new Error(`${set[0]} is not supported on approach A yet (#724): provision the site as b-dosql`);
  for (const n of ['PHP_MEMORY_REUSE', 'BOOT_GATE']) {
    const v = get(n);
    if (v !== null && v !== 'on') throw new Error(`${n} must be on or unset, not ${v}`);
  }
  if (get('BOOT_GATE') === 'on' && get('PHP_MEMORY_REUSE') !== 'on') {
    throw new Error('BOOT_GATE=on needs PHP_MEMORY_REUSE=on: without reuse every runtime reboot is refused until V8 collects the retired memory, which locally did not happen within 660 s (#598, #603)');
  }
  if (get('BOOT_TEST_DELAY_MS') !== null || get('BOOT_TEST_DELAY_AT') !== null) {
    throw new Error('BOOT_TEST_DELAY_MS is a local test seam (tests/boot-race-e2e.sh) and is never rendered for a site');
  }
}

export function bDosqlBindings(opts = {}) {
  if (!opts.mediaBucket) throw new Error('bDosqlBindings: mediaBucket is required');
  const { extra = [] } = opts;
  memoryReuseExtraCheck(extra, 'b-dosql');
  const { vars, bindings } = assembleBDosql(opts);
  return [...vars, ...bindings, ...extra];
}

// The secrets the enabled descriptors contribute, as { NAME: value }: the
// GENERATED ones EVALUATED (each generator called once) plus the SUPPLIED ones
// (values passed through opts, e.g. zone-purge's shared PURGE_TOKEN). The CLI
// spreads these into the secrets literal next to WP_SALT / SPIKE_TOKEN, so an
// opt-in integration's secret (PDF's generated INVOICE_TOKEN, zone-purge's
// supplied PURGE_TOKEN) is added by adding a descriptor, not by editing the
// literal. No DEFAULT descriptor contributes a secret, so the default site's
// secrets are unchanged.
export function bDosqlSecrets(opts = {}) {
  const { secretGenerators, suppliedSecrets } = assembleBDosql(opts);
  const out = {};
  for (const [name, gen] of Object.entries(secretGenerators)) out[name] = gen();
  // SUPPLIED secrets (the shared platform PURGE_TOKEN) are values already, not
  // generators: a descriptor DECLARES them, the lead mints them, the CLI passes
  // them in via opts. They overlay after the generated ones (disjoint names).
  Object.assign(out, suppliedSecrets);
  return out;
}

// The provision-time resource-create ops the enabled descriptors contribute, as
// [{ name, op }]. provisionSite runs each before the script deploys (and lets an
// op inject a created id into its binding). No default descriptor has one today;
// this is the seam the L2 KV (#218) and Queue (#190) waves bind through.
export function bDosqlResourceCreateOps(opts = {}) {
  return assembleBDosql(opts).resourceCreateOps;
}

// #328 PR 1: the ONE table of derived resource names for a site. deploy/wfp/lib.sh
// helpers, terraform/site locals, and bindings.py ownership checks must agree with
// these strings. Emitters and teardown read this table; they do not re-spell names.
export function siteNames(name) {
  if (typeof name !== 'string' || !name) throw new Error('siteNames: name is required');
  return {
    script: `site-${name}`,
    dispatcher: `wp-${name}`,
    mediaBucket: `wp-wfp-${name}-media`,
    ocKv: `wp-wfp-${name}-oc`,
    emailQueue: `wp-wfp-${name}-email`,
    emailDlq: `wp-wfp-${name}-email-dlq`,
    analyticsDataset: `wp-wfp-${name}-analytics`,
    searchIndex: `wp-wfp-${name}-search`,
    hyperdriveConfig: `wp-wfp-${name}`,
  };
}

// The media bucket name for a site, the one name both the binding and the
// bucket-create must agree on (wp-wfp-<name>-media, per bindings.py).
export function mediaBucketName(name) {
  return siteNames(name).mediaBucket;
}


// ---- Approach A (#218): PHP-WASM in the WORKER, MySQL via Hyperdrive ---------
// The ONE source for what an "approach A" site must bind, mirroring bDosqlVars /
// bDosqlBindings so the CLI and any Worker caller consume one source and cannot
// drift. The authoritative generator for approach A is the b2-wordpress spike's
// wrangler.toml [env.a-paid-lean] (lean MySQL client + object cache L2 + lazy
// nodes + opcache); a-site-config-test.mjs asserts these emits against it.
//
// What makes approach A DIFFERENT from b-dosql, and why the binding set differs:
//   - PHP runs in the WORKER isolate, NOT a Durable Object. So there is NO
//     PHP_RUNTIME durable_object_namespace binding and NO SQLite migration
//     (provisionSite declares none for kind 'a').
//   - The database is EXTERNAL managed MySQL reached through a HYPERDRIVE
//     binding (the config id comes from onboarding). DB_IN_DO / PHP_IN_DO are
//     NOT set (the object's SQLite is not the database here).
//   - The object cache has an L2 in a per-site OC_KV namespace, so a cold
//     isolate reads KV instead of crossing the Hyperdrive hop to MySQL.
// The lean MySQL client (mysql-lean.js) is in the uploaded bundle, set by the
// index-a-lean.js entry; it is code, not a binding.
export function aVars({
  siteOrigin, tablePrefix = 'wp_', hyperdriveSqlMode, siteName, siteTitle,
  // #491: options never persist across isolates on A (php/object-cache-js.php drops them even when named).
  objectCacheGroups = 'theme_json', objectCacheTtl = '10', lazyCacheMb = '4',
  mailFrom, mailFromName,
  // #296 (2) / #643: options and transients across isolates under exact versions. Off by default. provisionSite
  // refuses it when the site's Hyperdrive config caches queries (#650, hyperdrive-gate.mjs).
  // #296 step 3 (the lead's ruling): ON by default, with #697 below. false turns it off; anything but a boolean throws.
  // #1721: unset (undefined) is derived from `provider`: on, unless the provider cannot make the versions triggers
  // (PlanetScale), where it is off, because with the flag on every request reads a table that cannot exist and the page
  // cache never stores. An explicit true on such a provider throws.
  objectCacheVersions,
  // #697: WooCommerce HPOS Data Caching (per request on A). Off by default; only a real true turns it on.
  wooHposCache = true,
  // #1078: the object cache's KV L2 on approach A. OFF by default. Measured on cf759hl (Hyperdrive, westus2): a KV miss is
  // about 95 to 125 ms (a cold or absent key at KV's central store), a hit about 6 to 8 ms, a Hyperdrive query about 12 ms.
  // Any options write renames every options key, so after a write each isolate pays a cold KV read per key: a WooCommerce
  // list page took 14 to 17 s with L2 on and 3.9 to 4.9 s with it off. true turns it on; anything but a boolean throws.
  objectCacheL2 = false,
  // #706: the same store rule as b-dosql. Unset on a non-store adds no var.
  wooActive, importPlugins, plugins, pageCacheProductTtl, store,
  // #715 review3 6: the PHP-object time bounds (the overflow pool), objectTimeInputs.
  objectCallDeadlineS, objectStartByS, objectDisconnectShed,
  // #1036: on only when the bundle carries the packs.
  opcacheRemote, siteRemote,
  // #1364: the per-query bound. Unset adds no var.
  dbQueryTimeoutMs,
  // hb1202 #1607: 'off' is the opt-out of the arena default. Unset adds no var.
  lazyArena,
  // #1721: the database provider, from the fixed set in provider-caps.mjs. It gives the sql_mode and the versions default.
  provider,
} = {}) {
  if (!siteOrigin) throw new Error('aVars: siteOrigin is required (the site WP_HOME origin, issue #33)');
  let caps = null;
  if (provider !== undefined && provider !== null && provider !== '') {
    caps = providerCaps(provider);
    if (!caps) throw new Error(`aVars: provider must be one of the fixed set (got ${JSON.stringify(String(provider).slice(0, 40))})`);
  }
  if (objectCacheVersions === undefined || objectCacheVersions === null) objectCacheVersions = caps ? caps.triggers : true;
  else if (caps && !caps.triggers && objectCacheVersions === true) {
    throw new Error(`aVars: OBJECT_CACHE_VERSIONS cannot be on for provider ${provider}: it cannot make the versions triggers, and with the flag on no page is edge-cached`);
  }
  const vars = {
    // PHP_ENV carries BOTH the allocator setting and the WP table prefix (the
    // approach-A install shares the MySQL schema by prefix, #218).
    PHP_ENV: JSON.stringify({ USE_ZEND_ALLOC: '0', WP_TABLE_PREFIX: tablePrefix }),
    SITE_ORIGIN: siteOrigin,
    OBJECT_CACHE: 'on',
    OBJECT_CACHE_GROUPS: objectCacheGroups,
    OBJECT_CACHE_TTL: String(objectCacheTtl),
    OBJECT_CACHE_L2: objectCacheL2 ? 'on' : 'off', // #1078 (checked below)
    LAZY_NODES: 'on',
    LAZY_CACHE_MB: String(lazyCacheMb),
  };
  // #1098: same rule as b-dosql. Absent when the caller does not pass them.
  const nameLine = plainTitle('siteName', siteName);
  if (nameLine) vars.SITE_NAME = nameLine;
  const titleLine = plainTitle('siteTitle', siteTitle);
  if (titleLine) vars.SITE_TITLE = titleLine;
  for (const [k, v] of [['objectCacheVersions', objectCacheVersions], ['wooHposCache', wooHposCache], ['objectCacheL2', objectCacheL2]]) {
    if (typeof v !== 'boolean') throw new Error(`aVars: ${k} must be true or false (got ${JSON.stringify(v)})`);
  }
  if (objectCacheVersions) vars.OBJECT_CACHE_VERSIONS = 'on';
  if (wooHposCache) vars.WOO_HPOS_CACHE = 'on';
  // HYPERDRIVE_SQL_MODE (#218): a per-statement sql_mode relax, REQUIRED only for
  // strict backends (PlanetScale/Vitess, e.g.
  // ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION). index.js emits it into
  // wp-config only when it matches /^[A-Za-z_,]*$/, so reject anything else here
  // rather than ship a value the site will silently drop.
  // #1721: a comma list of mode NAMES from the one allowlist (provider-caps.mjs), not a character class.
  // #4514: unset (undefined or null) is WP_SQL_MODE, for every provider and for none: the MySQL 8 default sql_mode
  // refuses the WordPress tables. An explicit mode wins, and an explicit empty one gives no binding. This is the set of
  // a NEW site; an update keeps the bindings that the live site has.
  const sqlMode = hyperdriveSqlMode ?? WP_SQL_MODE;
  if (sqlMode !== '') {
    if (!sqlModeOk(sqlMode)) throw new Error(`aVars: ${sqlModeRefusal(sqlMode)}`);
    vars.HYPERDRIVE_SQL_MODE = sqlMode;
  }
  // MAIL_FROM: same rule as b-dosql (#186); a SaaS site sends from the onboarded
  // base domain, not its own subdomain. Optional.
  if (mailFrom) {
    vars.MAIL_FROM = mailFrom;
    if (mailFromName) vars.MAIL_FROM_NAME = mailFromName;
  }
  assignPageCacheProduct(vars, { wooActive, importPlugins, plugins, pageCacheProductTtl, store });
  assignObjectTime(vars, { objectCallDeadlineS, objectStartByS, objectDisconnectShed });
  assignRemotePacks(vars, { opcacheRemote, siteRemote });
  // #1364: canonical digits, or a throw that names the setting.
  if (dbQueryTimeoutMs !== undefined && dbQueryTimeoutMs !== null && dbQueryTimeoutMs !== '') {
    vars.DB_QUERY_TIMEOUT_MS = dbQueryTimeoutInputs({ DB_QUERY_TIMEOUT_MS: dbQueryTimeoutMs }).dbQueryTimeoutMs;
  }
  if (lazyArena !== undefined && lazyArena !== null && lazyArena !== '') vars.LAZY_ARENA = lazyArenaInputs({ LAZY_ARENA: lazyArena }).lazyArena;
  return Object.entries(vars).map(([name, text]) => ({ type: 'plain_text', name, text }));
}

// The full binding set for an approach-A namespace site: the vars above plus
// IMAGES, the site's own MEDIA bucket, the HYPERDRIVE binding to the given
// config id, the OC_KV object-cache L2 namespace, and the EMAIL send_email
// binding. NO PHP_RUNTIME durable object (PHP runs in the Worker), so NO SQLite
// migration. Secrets (WP_SALT, SPIKE_TOKEN) are added by provisionSite.
//
// ocKvNamespaceId: the per-site OC_KV namespace is CREATED at provision time, so
// its id is not known when the caller builds this set. provisionSite creates the
// namespace (cfg.kvNamespaces) and INJECTS the id into this binding by name, so
// the caller may leave it undefined (the default). mediaBucket and hyperdriveId
// ARE known upfront (the bucket name is derived; the config id comes from
// onboarding), so they are required.
export function aBindings({
  mediaBucket, hyperdriveId, siteOrigin, tablePrefix, hyperdriveSqlMode, objectCacheVersions, wooHposCache,
  objectCacheGroups, objectCacheTtl, lazyCacheMb, ocKvNamespaceId, ocKvBinding = 'OC_KV',
  mailFrom, mailFromName, extra = [],
  wooActive, importPlugins, plugins, pageCacheProductTtl, store,
  objectCallDeadlineS, objectStartByS, objectDisconnectShed,
  dbQueryTimeoutMs, lazyArena,
  siteName, siteTitle,
  opcacheRemote, siteRemote,
  provider,
} = {}) {
  if (!mediaBucket) throw new Error('aBindings: mediaBucket is required');
  if (!hyperdriveId) throw new Error('aBindings: hyperdriveId is required (the Hyperdrive config id from onboarding)');
  memoryReuseExtraCheck(extra, 'a');
  const ocKv = { type: 'kv_namespace', name: ocKvBinding };
  // The id is injected by provisionSite after the namespace is created; carry it
  // only if the caller already knows it (e.g. a re-provision passing the id).
  if (ocKvNamespaceId) ocKv.namespace_id = ocKvNamespaceId;
  return [
    ...aVars({ siteOrigin, tablePrefix, hyperdriveSqlMode, objectCacheGroups, objectCacheTtl, lazyCacheMb, mailFrom, mailFromName, objectCacheVersions, wooHposCache, wooActive, importPlugins, plugins, pageCacheProductTtl, store, objectCallDeadlineS, objectStartByS, objectDisconnectShed, dbQueryTimeoutMs, lazyArena, siteName, siteTitle, opcacheRemote, siteRemote, provider }),
    { type: 'images', name: 'IMAGES' },
    { type: 'r2_bucket', name: 'MEDIA', bucket_name: mediaBucket },
    { type: 'hyperdrive', name: 'HYPERDRIVE', id: hyperdriveId },
    ocKv,
    { type: 'send_email', name: 'EMAIL' },
    ...extra,
  ];
}

// pagefeather#2648: the persistent object cache (L2) is off by default on b-dosql. OC_L2_RECORD keeps what the operator
// set. A live OBJECT_CACHE_L2 alone proves nothing: add wrote `on` for every b-dosql site.
export const OC_L2_RECORD = 'OBJECT_CACHE_L2_SET';

// What an update of a b-dosql site does with its L2 switch. `live` is the live binding list, secrets included.
// OBJECT_CACHE_L2 in the environment sets the switch and is recorded. Else a recorded choice stays as it is live. Else a
// site set up for Redis stays as it is (that is a choice too). Else a live `on` goes to off. A live `off` never turns on
// by itself. The OC_KV binding is never removed here: `worker remove` finds the namespace by it, and the operator can turn
// the cache on again. `command` is the update the operator ran, for the line that says how to keep the cache on.
export function objectCacheAtUpdate(live, env = {}, { command, fail }) {
  const v = env.OBJECT_CACHE_L2;
  if (v !== undefined && v !== '' && v !== 'on' && v !== 'off') fail(`OBJECT_CACHE_L2 must be on or off, not ${v}. Nothing was uploaded.`);
  const chosen = v === 'on' || v === 'off' ? v : undefined;
  const textOf = (name) => live.find((b) => b.type === 'plain_text' && b.name === name)?.text;
  // Read only: no deploy path writes this name (N9). A secret value cannot be read, so a secret counts as Redis.
  const redis = live.some((b) => b.name === 'OBJECT_CACHE_BACKEND' && (b.type === 'secret_text' || (b.type === 'plain_text' && b.text === 'redis')));
  // A site added with L2 off has no namespace: the caller makes it and sets namespace_id before the upload, as add does.
  const needsKv = chosen === 'on' && !redis && !live.some((b) => b.type === 'kv_namespace' && b.name === 'OC_KV');
  const turnOff = chosen === undefined && !redis && textOf(OC_L2_RECORD) === undefined && textOf('OBJECT_CACHE_L2') === 'on';
  const to = chosen ?? (turnOff ? 'off' : undefined);
  if (to === undefined) return { bindings: live };
  const bindings = live.filter((b) => !(b.type === 'plain_text' && (b.name === 'OBJECT_CACHE_L2' || (chosen && b.name === OC_L2_RECORD))));
  bindings.push({ type: 'plain_text', name: 'OBJECT_CACHE_L2', text: to });
  if (chosen) bindings.push({ type: 'plain_text', name: OC_L2_RECORD, text: chosen });
  if (needsKv) bindings.push({ type: 'kv_namespace', name: 'OC_KV' });
  let line = chosen ? `OBJECT_CACHE_L2=${to} (from your environment).`
    : `This update turns the persistent object cache off (the new default). To keep it on, run: OBJECT_CACHE_L2=on ${command}`;
  // A site added on Workers Free has OBJECT_CACHE=off, and the persistent cache is not used while it is.
  if (chosen === 'on' && textOf('OBJECT_CACHE') === 'off') {
    if (env.OBJECT_CACHE === 'on') {
      bindings.splice(bindings.findIndex((b) => b.type === 'plain_text' && b.name === 'OBJECT_CACHE'), 1, { type: 'plain_text', name: 'OBJECT_CACHE', text: 'on' });
      line += ' OBJECT_CACHE=on (from your environment).';
    } else line += ` The object cache is off on this site (OBJECT_CACHE=off), so the persistent cache is not used. To use it, run: OBJECT_CACHE=on OBJECT_CACHE_L2=on ${command}`;
  }
  return { bindings, line, needsKv };
}

// The OC_KV object-cache L2 namespace title for a site, the one name both the
// create and the id lookup agree on (wp-wfp-<name>-oc; the wp-wfp- prefix is in
// RESERVED_PREFIXES so a tenant can never mint a colliding name).
export function ocKvNamespaceName(name) {
  return siteNames(name).ocKv;
}

// The per-site durable-email queue name (#190) and its dead-letter queue. Both
// carry the wp-wfp- reserved prefix (RESERVED_PREFIXES) so a tenant can never mint
// a colliding name, the same guarantee as ocKvNamespaceName / mediaBucketName.
export function emailQueueName(name) {
  return siteNames(name).emailQueue;
}
export function emailDlqName(name) {
  return siteNames(name).emailDlq;
}

// The per-site Analytics Engine dataset name (#201 Phase 2). Carries the wp-wfp-
// reserved prefix (RESERVED_PREFIXES) so a tenant can never mint a colliding name,
// the same guarantee as mediaBucketName / ocKvNamespaceName / emailQueueName.
// Analytics Engine creates the dataset on first write, so there is no create step;
// the name is only the binding's dataset field and the SQL table the operator
// queries. It is NOT a plain SQL identifier (it has hyphens), so the operator read
// query double-quotes it (docs/guide/operator.md).
export function analyticsDatasetName(name) {
  return siteNames(name).analyticsDataset;
}

// The per-site Vectorize index name (#201 Phase 2) for semantic search. Carries
// the wp-wfp- reserved prefix (RESERVED_PREFIXES) so a tenant can never mint a
// colliding name, the same guarantee as ocKvNamespaceName / emailQueueName.
export function searchIndexName(name) {
  return siteNames(name).searchIndex;
}

// The embedding model the search index is sized for, passed to Vectorize v2 as a
// `preset` (fixes dimensions and metric). It matches the skyphusion-ai plugin's
// default embeddings model, so a WfP-provisioned index is a drop-in for it.
export const SEARCH_EMBED_PRESET = '@cf/baai/bge-large-en-v1.5';
