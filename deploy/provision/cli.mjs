#!/usr/bin/env node
// site CLI over the provisioning core (#154): site add --kind wp|a <name>.
// The c1 'shop' store path was retired (#214). A store uses kind 'a' (MySQL); WooCommerce on b-dosql is unsupported (#4557).
// kind 'a' is approach A (#218/#241): PHP-WASM in the WORKER with managed MySQL
// through a Hyperdrive binding (the config id comes from onboarding, passed as
// --hyperdrive). Thin: parse args, assemble config from env + the PRE-BUILT
// worker bundle on disk, generate per-site secrets, then call provisionSite. The
// orchestration is in provision.mjs, so the provisioning Worker shares it. The
// worker bundle is a prerequisite artifact built once (ENGINE=<kind> ./build.sh);
// the core never builds it at provision time.
//
// site hostname (#248): expose the already-built addCustomHostname (ops.mjs) to
// the operator. A tenant brings its own domain through Cloudflare for SaaS in two
// ownership modes: 'delegated' (the customer holds the domain, we write NOTHING
// to their DNS and PRINT the records they add, anti-hostage) and 'managed' (we
// control their zone and place the records). `site hostname status` polls the
// live custom-hostname state. The SaaS zone id and fallback origin come from env
// (WFP_SAAS_ZONE_ID, WFP_SAAS_FALLBACK), matching how the SaaS home is
// configured (zone skyphusionwp.dev, fallback.skyphusionwp.dev).
import { readFile, readdir } from 'node:fs/promises';
import { openSync, writeSync, closeSync, unlinkSync, constants as fsConstants } from 'node:fs';
import { join, resolve } from 'node:path';
import { provisionSite, removeNamespaceSite, searchIndexCleanupMessage, splitLiveBindings, updateNamespaceSite } from './provision.mjs';
import { SITE_NAME_RE, isCallerReservedName, genSecret } from './shared.mjs';
import { bDosqlBindings, bDosqlSecrets, bDosqlResourceCreateOps, aBindings, mediaBucketName, ocKvNamespaceName, objectCacheAtUpdate, OC_L2_RECORD, analyticsDatasetName, pageCacheInputs, pageCacheProductTtl, objectTimeInputs, aCacheInputs, dbQueryTimeoutInputs, lazyArenaInputs } from './wp-site-config.mjs';
import { freshKVNamespace, addCustomHostname, getCustomHostnameStatus, scriptExists, namespaceScriptBindings, namespaceScriptCompat, uploadDispatchAssets, versionsAtUpdate } from './ops.mjs';
import { updateSite, readSite, listSites } from './registry.mjs';
import { sqlModeOk, sqlModeRefusal, providerCaps, resolveProvider, PROVIDER_NAMES } from './provider-caps.mjs';
import { PLACEMENT_REGION_RE, assertApproachAHyperdrive } from './server-config.mjs';
import { placementFromHost } from '../onboard/derive.mjs';
import { versionsFlagOn } from './hyperdrive-gate.mjs';
import { checkSite, checkStaticFiles, formatCheck } from './site-check.mjs';
import { preflightAdd, resolveAccount, resolveSiteMap, bindSaasHost, DOMAIN_RE } from './preflight.mjs';
import { loadLocalPacks, packsDirFor, packProblems, packBuildProblems, wpPackProblems } from './local-packs.mjs';
import { loadLocalStatic, withStaticFiles } from './static-files.mjs';
import { fetchReleaseBundle, LOCAL_BUNDLE_NOTICE } from './bundle-fetch.mjs';
import { planDataTeardown, executeDataTeardown, plannedLeft, leftLines, leftWords } from './data-teardown.mjs';
import { remotePackConfig, applyRemotePackBindings } from './remote-packs.mjs';
import { waitForDns, DNS_FLUSH_HINT } from './dns-wait.mjs';
import { printEffective } from './effective.mjs';
import { isMain } from './is-main.mjs';
import { scrubError } from './scrub.mjs';
import { decideRemove, NO_FLAG_NOTE } from './remove-rule.mjs';

// genSecret lives in shared.mjs (the Worker uses it too); re-export so the CLI
// surface and cli-test are unchanged.
export { genSecret };

// A customer vanity domain is an FQDN: labels of letters/digits/hyphens (no
// leading or trailing hyphen), at least two labels, a letter-only TLD. It reaches
// the Cloudflare for SaaS create body and the DNS record names, so validate it
// before any API call (fail early on a typo, keep junk out of the request).
export { DOMAIN_RE };

// A compatibility date is the YYYY-MM-DD the Workers runtime stores. A rolled
// date such as 2025-02-31 matches the shape and is still refused.
const COMPAT_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
function assertCompatDate(s) {
  if (typeof s !== 'string' || !COMPAT_DATE_RE.test(s)) throw new Error('site update: --compat-date must be YYYY-MM-DD');
  const [y, m, d] = s.split('-').map((n) => Number(n));
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new Error('site update: --compat-date must be YYYY-MM-DD');
  }
  return s;
}
function assertCompatFlags(s) {
  if (typeof s !== 'string' || !s.trim()) throw new Error('site update: --compat-flags must be a comma-separated list of flag names');
  const flags = s.split(',').map((x) => x.trim()).filter((x) => x !== '');
  if (!flags.length || flags.some((f) => !/^[A-Za-z0-9_]+$/.test(f))) {
    throw new Error('site update: --compat-flags must be a comma-separated list of flag names');
  }
  return flags;
}
// #4408: without enable_request_signal a Worker never learns that its client left (#721). The flag is on by default from
// this compatibility date, so a Worker with this date or a later one needs nothing.
const REQUEST_SIGNAL_DEFAULT_DATE = '2026-11-17';
function compatLine(label, oldValue, newValue, changed) {
  const oldText = oldValue || '(none)';
  const newText = newValue || '(none)';
  if (changed) return `  ${label}: ${oldText} -> ${newText} (${changed})`;
  return `  ${label}: ${oldText} (from the live script)`;
}

// The site's own hostname: the site-map key the dispatcher routes and the key a
// custom hostname is folded onto. ONE helper so `site add` and `site hostname`
// cannot drift on what a site is keyed by. WP_HOSTNAME overrides (the SaaS home
// sets it to <name>.skyphusionwp.dev); the default is the workers.dev vanity.
export function siteHostname(name, env) {
  // #1781: with a SaaS zone there is no workers.dev default; a caller reaches here after bindSaasHost has set WP_HOSTNAME.
  if (!env.WP_HOSTNAME && env.WFP_SAAS_ZONE_ID) throw refused('the site host name is not set and was not derived from the SaaS zone name. Nothing was made.');
  return env.WP_HOSTNAME || `wp-${name}.${env.WFP_SUBDOMAIN}.workers.dev`;
}

// #1781: on the SaaS path the site host name is read from the zone before any write: WP_HOSTNAME must end with the zone name,
// and an unset one derives <name>.<zone name> (printed on stderr). Returns env with WP_HOSTNAME set. One call per command.
export async function withBoundHost(ctx, name, env, log = (m) => console.error(m)) {
  const b = await bindSaasHost(ctx, name, env);
  if (b.stop) throw stopped(b, `${b.stop}. Nothing was changed.`);
  if (b.derived) log(`derived: WP_HOSTNAME=${b.host} (<name>.<the SaaS zone name>)`);
  return { ...env, WP_HOSTNAME: b.host };
}

// One operator surface (#294, the lead's ruling): a site with no SaaS zone (the reference
// deployment: workers.dev in phase A, a Custom Domain in phase B) is made, listed, updated and
// removed by deploy/wfp/site,
// which keeps its secrets in a Terraform workspace. This core path makes a different site there
// (no static assets, no cache layer, no workspace, so no update, import or sample-store load;
// the parity table is on #294, convergence is #328). Without a SaaS zone this path also places
// no route: its site answered 404 (#294). So every command refuses that case and names the
// deploy/wfp command. A SaaS-zone site (WFP_SAAS_ZONE_ID) is the provisioning core's, unchanged.
// Returns the refusal text, or null when the core may make the site.
export function operatorSiteRefusal(cmd, name, env) {
  if (env.WFP_SAAS_ZONE_ID) return null;
  const host = env.WP_HOSTNAME || (name && env.WFP_SUBDOMAIN ? siteHostname(name, env) : null);
  const verb = cmd;
  const target = host ? `${host} has no SaaS zone` : 'no SaaS zone is set';
  return `site ${verb}: ${target}. `
    + 'This command acts only on a site in a SaaS zone: set WFP_SAAS_ZONE_ID to the ID of the Cloudflare zone that serves your sites. '
    + 'For a site on workers.dev, use --edge cloudflare. Nothing was changed.';
}

// Pure, so it is unit-tested without IO.
// pagefeather#3154: `--flag=value`, read as deploy/provision/standalone.mjs parseArgs reads it: split at the FIRST = of a `--` token.
// An empty value after = is a missing value (undefined), so the refusal downstream is the one a missing value gets. A switch
// (a flag that takes no value) given `=value` is refused here, never read as a name. Returns the flag, and a function that
// reads the flag's value: the inline one, else the next word.
const SWITCHES = new Set(['--delete-data', '--keep-data', '--no-entry', '--keep-database', '--read-only', '--dcv-delegation']);
function splitFlag(words, i) {
  let a = words[i];
  let inline;
  const eq = a.startsWith('--') ? a.indexOf('=') : -1;
  if (eq > 0) {
    inline = a.slice(eq + 1);
    a = a.slice(0, eq);
    if (SWITCHES.has(a)) throw new Error(`${a} does not take a value`);
  }
  return { a, value: (cursor) => (inline !== undefined ? (inline === '' ? undefined : inline) : words[++cursor.i]) };
}

// pagefeather#3207: the shell's exit codes are 0 done, 1 failed, 2 refused before any write, 3 partly done. A bad argument is a
// refusal that comes before any request, so every plain Error the parse throws leaves with exit code 2 (a Deno API reads it).
export function parseArgs(argv) {
  try { return parseArgsBody(argv); } catch (e) {
    if (e instanceof Error && e.constructor === Error && e.exitCode === undefined) e.exitCode = 2;
    throw e;
  }
}
// A refusal made after the parse but before the first write: exit 2.
const refused = (message) => Object.assign(new Error(message), { exitCode: 2 });
// A `stop` from preflight.mjs: a read that FAILED (stop.failed) is exit 1; every other stop is a refusal made before any write: exit 2.
const stopped = (b, message = b.stop) => (b.failed ? new Error(message) : refused(message));

function parseArgsBody(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === 'hostname') return parseHostnameArgs(rest);
  if (!['add', 'remove', 'list', 'update'].includes(cmd)) {
    throw new Error('usage: site add --kind wp|a <name> [--token-file <new file>] [--admin-file <new file>] ... | site list | site remove <name> --delete-data --confirm <name> [--keep-database] [--no-entry] | site update <name> [--placement <aws|gcp|azure>:<region>] [--compat-date <YYYY-MM-DD>] [--compat-flags <a,b>] | site hostname add <name> --domain <d> --mode delegated|managed [--dcv-delegation] [--cust-zone <id>] | site hostname status <name> [--read-only]');
  }
  if (cmd === 'list') {
    if (rest.length) throw new Error('usage: site list');
    return { cmd };
  }
  let kind, name, hyperdrive, hyperdriveSqlMode, provider, placement, deleteData = false, keepData = false, confirmName, confirmSeen = false, noFlagNote = false, noEntry = false, keepDatabase = false, compatDate, compatFlags, tokenFile, adminFile;
  for (let i = 0; i < rest.length; i++) {
    const cur = { i };
    const { a, value } = splitFlag(rest, i);
    const next = () => { const v = value(cur); i = cur.i; return v; };
    if (a === '--kind') kind = next();
    else if (a === '--hyperdrive') hyperdrive = next();
    else if (a === '--hyperdrive-sql-mode') hyperdriveSqlMode = next();
    else if (a === '--provider') provider = next();
    else if (a === '--placement') placement = next();
    else if (cmd === 'add' && a === '--token-file') tokenFile = next() ?? '';
    else if (cmd === 'add' && a === '--admin-file') adminFile = next() ?? '';
    else if (cmd === 'update' && a === '--compat-date') compatDate = next();
    else if (cmd === 'update' && a === '--compat-flags') compatFlags = next();
    else if (cmd === 'remove' && a === '--delete-data') deleteData = true;
    else if (cmd === 'remove' && a === '--keep-data') keepData = true;
    else if (cmd === 'remove' && a === '--confirm') {
      if (confirmSeen) throw Object.assign(new Error('site remove: --confirm is given once. Nothing was changed.'), { exitCode: 2 });
      confirmSeen = true;
      confirmName = next();
    }
    else if (cmd === 'remove' && a === '--no-entry') noEntry = true;
    else if (cmd === 'remove' && a === '--keep-database') keepDatabase = true; // #2053
    else if (!a.startsWith('--')) {
      if (cmd === 'remove' && name !== undefined) throw Object.assign(new Error(`site remove: one site name only, got "${name}" and "${a}". Nothing was changed.`), { exitCode: 2 });
      name = a;
    }
    else throw new Error(`unknown flag ${a}`);
  }
  if (cmd === 'add') {
    // c1 'shop' store path retired (#214). A store uses kind a; WooCommerce on b-dosql (kind wp) is unsupported (#4557).
    if (kind === 'shop' || kind === 'store') throw new Error('the c1 store path was retired (#214); for a store use --kind a (MySQL). --kind wp is b-dosql, where WooCommerce is experimental and unsupported');
    if (kind !== 'wp' && kind !== 'a') throw new Error('add needs --kind wp (b-dosql) or --kind a (approach A)');
    if (!name || !SITE_NAME_RE.test(name)) throw new Error('add needs a valid <name> (lower case, digits, hyphens, 1 to 30)');
    if (isCallerReservedName(name)) throw new Error('<name> is reserved (an infrastructure, service, or demo-lane label); pick another');
    // Approach A reaches MySQL through a Hyperdrive binding; its config id comes
    // from the onboarding step (Phase 1) and is REQUIRED.
    if (kind === 'a' && !hyperdrive) throw new Error('add --kind a needs --hyperdrive <HYPERDRIVE_ID> (the Hyperdrive config id from onboarding)');
    // HYPERDRIVE_SQL_MODE, when given, must be the charset index.js will emit
    // (a per-statement sql_mode relax for strict backends; fail early on a typo).
    if (hyperdriveSqlMode !== undefined && !sqlModeOk(hyperdriveSqlMode)) throw new Error(`--hyperdrive-sql-mode: ${sqlModeRefusal(hyperdriveSqlMode, 'the mode')} (e.g. ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION)`);
    // #1721: the database provider is one of a fixed set (provider-caps.mjs); it gives the sql_mode and the versions default.
    if (provider !== undefined && !providerCaps(provider)) throw new Error(`--provider must be one of: ${PROVIDER_NAMES.join(' ')}`);
    // #1063: where an approach A Worker runs, next to its database. REQUIRED for kind a ("none" places none on purpose), unless it
    // can be derived (#1766): a PlanetScale Hyperdrive origin host `<region>.connect.psdb.cloud` gives it from the region table.
    // That needs the Hyperdrive config's host, so the "required" refusal is in resolveCliKindA, before any create.
    if (placement !== undefined && placement !== 'none' && !PLACEMENT_REGION_RE.test(placement)) throw new Error('--placement must be <aws|gcp|azure>:<region> (for example aws:us-east-1) or none');
    if (kind !== 'a' && placement !== undefined) throw new Error('--placement is for --kind a only');
    // #1779: the site token goes to a file the operator names, never to argv or a log.
    if (tokenFile !== undefined && (!tokenFile || tokenFile.startsWith('-'))) throw new Error('--token-file needs a path that does not start with - (a new file; the site token is written to it, mode 600)');
    // #3040: site add saves the token by default, as worker add does: without it a failed install cannot be finished by hand.
    tokenFile ??= `${name}.token`;
    if (adminFile !== undefined && (!adminFile || adminFile.startsWith('-'))) throw new Error('--admin-file needs a path to a new private file');
  }
  if (cmd === 'remove') {
    if (!name || !SITE_NAME_RE.test(name)) throw new Error('remove needs a valid <name> (lower case, digits, hyphens, 1 to 30)');
    // pagefeather#3156: the one remove rule, before any request. --keep-database, alone, is the old spelling of --keep-data. Next to
    // --delete-data it stays what it was (#2053): delete the site, keep the Hyperdrive config and the database onboarding made.
    decideRemove({ label: `site remove ${name}`, site: name, keep: keepData || (keepDatabase && !deleteData), del: deleteData, confirm: confirmName,
      noFlag: 'keep', warn: () => { noFlagNote = true; }, example: `pagefeather site remove ${name} --edge cloudflare-wfp --delete-data --confirm ${name}`,
      refuse: (message) => { throw Object.assign(new Error(message), { exitCode: 2 }); } });
    return { cmd, name, deleteData, keepData, noEntry, keepDatabase, noFlagNote };
  }
  if (cmd === 'update') {
    if (!name || !SITE_NAME_RE.test(name)) throw new Error('update needs a valid <name> (lower case, digits, hyphens, 1 to 30)');
    if (placement !== undefined && placement !== 'none' && !PLACEMENT_REGION_RE.test(placement)) {
      throw new Error('--placement must be <aws|gcp|azure>:<region> (for example aws:us-east-1)');
    }
    if (compatDate !== undefined) compatDate = assertCompatDate(compatDate);
    if (compatFlags !== undefined) compatFlags = assertCompatFlags(compatFlags);
    return { cmd, name, placement, compatDate, compatFlags };
  }
  return { cmd, kind, name, hyperdrive, hyperdriveSqlMode, provider, placement, tokenFile, ...(adminFile !== undefined ? { adminFile } : {}) };
}

// site hostname add|status (#248). Pure arg parse; the ops call is in
// hostnameCommand.
//   add <name> --domain <d> --mode delegated|managed [--dcv-delegation] [--cust-zone <id>]
//   status <name>
// managed REQUIRES --cust-zone (the zone we control to place the records on);
// delegated REJECTS it (delegated touches no customer DNS, so a cust-zone would
// be a contradiction, fail loudly rather than silently ignore it).
export function parseHostnameArgs(rest) {
  const [sub, ...rr] = rest;
  if (sub !== 'add' && sub !== 'status') {
    throw new Error('usage: site hostname add <name> --domain <d> --mode delegated|managed [--dcv-delegation] [--cust-zone <id>] | site hostname status <name> [--read-only]');
  }
  let name, domain, mode, dcvDelegation = false, custZone, readOnly = false;
  for (let i = 0; i < rr.length; i++) {
    const cur = { i };
    const { a, value } = splitFlag(rr, i);
    const next = () => { const v = value(cur); i = cur.i; return v; };
    if (a === '--read-only' && sub === 'status') readOnly = true;
    else if (a === '--domain') domain = next();
    else if (a === '--mode') mode = next();
    else if (a === '--dcv-delegation') dcvDelegation = true;
    else if (a === '--cust-zone') custZone = next();
    else if (!a.startsWith('--')) name = a;
    else throw new Error(`unknown flag ${a}`);
  }
  if (!name || !SITE_NAME_RE.test(name)) throw new Error('site hostname needs a valid <name> (the tenant site, lower case, digits, hyphens, 1 to 30)');
  if (sub === 'add') {
    if (!domain) throw new Error('site hostname add needs --domain <d> (the customer vanity domain)');
    if (!DOMAIN_RE.test(domain)) throw new Error(`site hostname add: --domain ${JSON.stringify(domain)} is not a valid FQDN`);
    if (mode !== 'delegated' && mode !== 'managed') throw new Error('site hostname add needs --mode delegated|managed');
    if (mode === 'managed' && !custZone) throw new Error('site hostname add --mode managed needs --cust-zone <id> (the zone we control for the customer domain)');
    if (mode === 'delegated' && custZone) throw new Error('--cust-zone is only valid with --mode managed; delegated touches NO customer DNS (anti-hostage)');
  }
  return { cmd: 'hostname', sub, name, domain, mode, dcvDelegation, custZone, ...(readOnly ? { readOnly } : {}) };
}

// Load a PRE-BUILT bundle dir as module parts. A real bundle is not only JS:
// b-dosql and approach A both ship a PHP .wasm and .zip data blobs, which must
// upload with their own module type and as BINARY (reading them as utf8 corrupts
// them). Source maps and READMEs are not modules. (Loading only .js was a CLI
// gap, #158.)
function moduleType(f) {
  if (f.endsWith('.js') || f.endsWith('.mjs')) return 'application/javascript+module';
  if (f.endsWith('.wasm')) return 'application/wasm';
  return 'application/octet-stream';
}
export async function loadModules(dir) {
  if (!dir) throw refused('no bundle dir set (BDOSQL_BUNDLE_DIR for kind wp, A_BUNDLE_DIR for kind a)');
  const files = (await readdir(dir)).filter((f) => !f.endsWith('.map') && f !== 'README.md' && /\.(m?js|wasm|zip|bin|dat|data)$/.test(f));
  const mods = [];
  for (const f of files) {
    const type = moduleType(f);
    const text = type === 'application/javascript+module';
    mods.push({ name: f, content: await readFile(join(dir, f), text ? 'utf8' : undefined), type });
  }
  if (!mods.length) throw refused(`no module files in bundle dir ${dir}`);
  return mods;
}

// Opt-in b-dosql integrations (#201 Phase 1). Each metered / privacy-cost
// integration is a descriptor with default:false (see wp-site-config.mjs), turned
// on by its own env flag at provision time; unset leaves the site byte-identical
// to the always-on default set. PDF order invoices (#227): WP_PDF_INVOICE set and
// not 'off' provisions the Browser Rendering binding + the INVOICE_TOKEN secret,
// and index.js pdfInvoiceEnabled() then enables the feature with no further gate.
// pagefeather#2648: the persistent object cache of a b-dosql site is opt-in. OBJECT_CACHE_L2=on enables the descriptor (var,
// binding, namespace, record). OBJECT_CACHE_L2=off is recorded too, so a later change of the default leaves the site alone.
function objectCacheOffVars(env) {
  const v = env.OBJECT_CACHE_L2;
  if (v !== undefined && v !== '' && v !== 'on' && v !== 'off') throw refused(`OBJECT_CACHE_L2 must be on or off, not ${v}. Nothing was run.`);
  return v === 'off' ? ['OBJECT_CACHE_L2', OC_L2_RECORD].map((name) => ({ type: 'plain_text', name, text: 'off' })) : [];
}
function bDosqlEnabledIntegrations(env) {
  const enable = [];
  if (env.OBJECT_CACHE_L2 === 'on') enable.push('object-cache-l2');
  if (env.WP_PDF_INVOICE && env.WP_PDF_INVOICE !== 'off') enable.push('pdf-invoices');
  // Zone edge-cache purge-on-publish (#205/#256): default-OFF, turned ON only when
  // the site HAS a zone (WFP_SAAS_ZONE_ID, the zone it terminates on) AND the shared
  // platform purge token (WFP_PURGE_TOKEN) is configured. Both are required because
  // the runtime gate cachePurgeEnabled() needs BOTH PURGE_ZONE and PURGE_TOKEN; a
  // zone with no token (or a token with no zone) would wire dead weight. A zoneless
  // workers.dev site sets no WFP_SAAS_ZONE_ID, so this never enables and the site is
  // byte-identical. CACHE_PURGE=off is the off switch: it suppresses wiring entirely,
  // so the token is never placed on a site whose operator turned the feature off.
  if (env.WFP_SAAS_ZONE_ID && env.WFP_PURGE_TOKEN && env.CACHE_PURGE !== 'off') enable.push('zone-purge');
  // Durable async email via Queues (#190): OPT-IN. The per-site queue + DLQ + EMAIL_QUEUE
  // producer binding are wired, but default-on would divert order mail to a queue whose
  // push-consumer subscription is a Phase-2 post-deploy step; until that lands, enabling by
  // default would enqueue mail no consumer delivers. Opt in with WP_ASYNC_EMAIL_QUEUE (or
  // ASYNC_EMAIL_QUEUE) set and != off.
  const asyncEmail = env.WP_ASYNC_EMAIL_QUEUE || env.ASYNC_EMAIL_QUEUE;
  if (asyncEmail && asyncEmail !== 'off') enable.push('async-email-queue');
  // Workers AI auto alt-text (#203 / #201 Phase 2): OPT-IN (Workers AI is metered).
  // Provisioning the AI binding IS the whole switch: index.js defines SKYPHUSION_AI_ALT
  // when the AI binding is present and AI_ALT != off, the same shape as pdf-invoices'
  // BROWSER. Opt in with WP_AI_ALT_TEXT (or the runtime gate var AI_ALT) set and != off.
  const aiAlt = env.WP_AI_ALT_TEXT || env.AI_ALT;
  if (aiAlt && aiAlt !== 'off') enable.push('ai-alt-text');
  // Privacy-friendly pageview analytics via Analytics Engine (#201 Phase 2): OPT-IN
  // (a privacy implication, and the writes are metered). WP_ANALYTICS set and != off
  // provisions the ANALYTICS dataset binding + WP_ANALYTICS=on, and index.js
  // analyticsEnabled() then records one anonymized pageview per front-end request.
  // Unset leaves the site byte-identical to the default set.
  if (env.WP_ANALYTICS && env.WP_ANALYTICS !== 'off') enable.push('analytics-engine');
  // Semantic site search (#201 Phase 2): provisions the token-free Workers AI +
  // per-site Vectorize bindings the skyphusion-ai plugin consumes on a WfP site.
  // Opt-in (metered). WP_VECTORIZE_SEARCH set and != off turns it on.
  if (env.WP_VECTORIZE_SEARCH && env.WP_VECTORIZE_SEARCH !== 'off') enable.push('vectorize-search');
  return enable;
}

// A malformed JSON setting is refused with a fixed message. JSON.parse quotes the start of its input in its error
// ("Unexpected token 'S', \"S...\" is not valid JSON"), and WP_BINDINGS can hold a secret_text binding, so that text must
// never reach the `error:` line of main().
function parseJsonEnv(name, text) {
  try { return JSON.parse(text); } catch { throw new Error(`${name} is not valid JSON (the value is not shown)`); }
}

// #1779: the site host name reaches URLs and, in a hint, a shell line: refuse anything but an FQDN before anything is made.
function assertSiteHostname(h) {
  if (typeof h !== 'string' || !DOMAIN_RE.test(h)) throw refused(`the site host name ${JSON.stringify(String(h).slice(0, 80))} (WP_HOSTNAME) is not a valid FQDN. Nothing was made.`);
  return h;
}

// #1481: the site's SPIKE_TOKEN. Generated by default and never printed. A test harness that must write a known row
// into the site it adds (deploy/provision/tests/live-update-roundtrip.sh) sets PF_HARNESS_SPIKE_TOKEN to a token it made
// itself. The name is not PF_SPIKE_TOKEN: tests/load be-run.mjs reads that one for an existing site, so a leftover export
// would have given a new site a known shared token (ernst B2). It is honoured only in a throwaway namespace (pfthrow-),
// refused anywhere else, and a use says so on stderr (never the value).
export function spikeTokenFor(env, warn = (m) => console.error(m)) {
  const t = env.PF_HARNESS_SPIKE_TOKEN;
  if (t === undefined || t === '') return genSecret(24);
  if (!String(env.WFP_NAMESPACE || '').startsWith('pfthrow-')) {
    throw refused('PF_HARNESS_SPIKE_TOKEN is set, but WFP_NAMESPACE is not a pfthrow- throwaway namespace. It is for the round trip harness only. Unset it to add this site with a generated token.');
  }
  if (!/^[0-9a-f]{32,128}$/.test(t)) throw refused('PF_HARNESS_SPIKE_TOKEN must be 32 to 128 lower-case hex characters');
  warn('note: this site SPIKE_TOKEN comes from PF_HARNESS_SPIKE_TOKEN (the caller), not generated; the namespace is a pfthrow- throwaway.');
  return t;
}

// fetched: the verified release bundle (bundle-fetch.mjs) when A_BUNDLE_DIR is unset, else undefined. Its modules and packs are
// the buffers that were hashed, so nothing is read from a folder after the check (TM-NP1209-2).
// What an upload says it sends: the packs, and the static files when there are any.
function assetsLine(command, files) {
  const packs = files.filter((f) => f.path.startsWith('/_pf/')).length;
  const rest = files.length - packs;
  return `${command}: uploading ${packs} remote pack file(s) (/_pf/)${rest ? ` and ${rest} static file(s)` : ''} as Worker assets.`;
}

async function buildCfg(parsed, env, fetched) {
  // #706: refuse a bad TTL or a bad WOO_ACTIVE before the bundle is read.
  pageCacheProductTtl(pageCacheInputs(env));
  objectTimeInputs(env); // #715 review3 6: refused here too, before the bundle is read
  aCacheInputs(env); // #296: a bad cache value is refused before any IO too
  dbQueryTimeoutInputs(env); // #1364: a bad query bound is refused before any IO too
  lazyArenaInputs(env); // hb1202 #1607: and a bad LAZY_ARENA
  const { kind, name } = parsed;
  const namespace = env.WFP_NAMESPACE || 'wp-wfp';
  const kvId = env.WFP_KV_ID;
  const compatibilityDate = env.WFP_COMPAT || '2026-07-01';
  if (!kvId) throw refused('set WFP_KV_ID (the wp-wfp-sites map id)');
  const common = { name, namespace, kvId, compatibilityDate, compatibilityFlags: ['nodejs_compat', 'enable_request_signal'] }; // #721
  if (kind === 'wp') {
    const mediaBucket = mediaBucketName(name);
    const hostname = assertSiteHostname(siteHostname(name, env));
    // The b-dosql integration-descriptor opts (#201 Phase 1): ONE options object
    // feeds the descriptor reducer for bindings, generated secrets and the
    // provision-time resource ops, so an opt-in integration (PDF invoices today;
    // L2 KV, Queue, zone purge next) is turned on by naming its descriptor in
    // `enable`, never by editing an assembled array. WP_BINDINGS is the EXTRA-
    // bindings slot, appended after the standard set.
    const bdosqlOpts = {
      mediaBucket,
      siteOrigin: env.SITE_ORIGIN || `https://${hostname}`,
      siteName: name,
      siteTitle: env.SITE_TITLE || undefined,
      location: env.PHP_LOCATION || 'enam',
      cronIntervalMs: env.CRON_INTERVAL_MS,
      extra: parseJsonEnv('WP_BINDINGS', env.WP_BINDINGS || '[]'),
      // Zone edge-cache purge-on-publish (#205/#256): the zone the site terminates
      // on and the SHARED platform Zone.Cache Purge token (minted by the lead). Read
      // only by the zone-purge descriptor, which the enable gate turns on only when
      // both are present; undefined otherwise, so a zoneless site is untouched.
      purgeZone: env.WFP_SAAS_ZONE_ID || undefined,
      purgeToken: env.WFP_PURGE_TOKEN || undefined,
      // Pageview analytics (#201 Phase 2): the PER-SITE Analytics Engine dataset
      // name. Read only by the analytics-engine descriptor, which the enable gate
      // turns on only when WP_ANALYTICS is set; a site that never opts in is
      // untouched. Analytics Engine creates the dataset on first write, so there is
      // no resource-create step, only this binding field.
      analyticsDataset: analyticsDatasetName(name),
      enable: bDosqlEnabledIntegrations(env),
      ...pageCacheInputs(env),
      ...objectTimeInputs(env),
      ...lazyArenaInputs(env), // #1611: the opt-out reaches a b-dosql site, not only kind a
    };
    if (env.BDOSQL_BUNDLE_DIR) { // pagefeather#4472
      const problems = await wpPackProblems(env.BDOSQL_BUNDLE_DIR);
      if (problems.length) throw refused(`site add: ${problems.join('; ')}. Nothing was made.`);
    }
    return {
      ...common, kind: 'wp', mainModule: env.WP_MAIN || 'index.js',
      hostname,
      modules: await loadModules(env.BDOSQL_BUNDLE_DIR),
      // The FULL b-dosql binding + var set from the ONE shared source (the same
      // the provisioning Worker uses), so the CLI and the Worker cannot drift on
      // what a b-dosql site needs.
      resourceBindings: [...bDosqlBindings(bdosqlOpts), ...objectCacheOffVars(env)],
      // The b-dosql bundle defines the PhpRuntime SQLite DO; declaring it in a
      // migration is mandatory (API 10061 otherwise, #158).
      sqliteClasses: parseJsonEnv('WP_SQLITE_CLASSES', env.WP_SQLITE_CLASSES || '["PhpRuntime"]'),
      // Optional: the SaaS zone whose */* dispatcher serves the site. When set,
      // the core places the routing record so the site is reachable with no
      // operator step.
      saasZoneId: env.WFP_SAAS_ZONE_ID || undefined,
      // WP_SALT + SPIKE_TOKEN are always generated; a descriptor's generated
      // secret (PDF's INVOICE_TOKEN) is spread in from the table, so a new
      // integration secret appends here without editing the literal.
      secrets: { WP_SALT: genSecret(), SPIKE_TOKEN: spikeTokenFor(env), ...bDosqlSecrets(bdosqlOpts) },
      // Provision-time resource ops the enabled descriptors contribute (a KV
      // namespace or a queue for the next wave); empty for the default + PDF set.
      resourceCreateOps: bDosqlResourceCreateOps(bdosqlOpts),
      buckets: { media: mediaBucket },
    };
  }
  if (kind === 'a') {
    if (!fetched && env.A_BUNDLE_DIR) { // pagefeather#4472: packs of another build, before the first write
      const wrong = await packBuildProblems(env);
      if (wrong.length) throw refused(`site add: ${wrong[0]}. Nothing was made.`);
    }
    // pagefeather#4489: the static files, read before the first write. A local build with no archive is refused.
    let statics = fetched?.static;
    if (!fetched) {
      try { statics = await loadLocalStatic(packsDirFor(env), ['a.', '']); }
      catch (e) { throw refused(`site add: ${e.message}. Nothing was made.`); }
    }
    // Approach A (#218/#241): PHP-WASM in the WORKER, managed MySQL via a
    // Hyperdrive binding. The entry is index-a-lean.js (it imports index.js and
    // sets the lean MySQL client); the bundle is built with ENGINE=a WOO=1.
    const mediaBucket = mediaBucketName(name);
    const hostname = assertSiteHostname(siteHostname(name, env));
    const cfgA = {
      ...common, kind: 'a', mainModule: fetched ? fetched.mainModule : (env.A_MAIN || 'index-a-lean.js'),
      hostname,
      modules: fetched ? fetched.modules : await loadModules(env.A_BUNDLE_DIR),
      // The FULL approach-A binding + var set from the ONE shared source, so the
      // CLI and any Worker caller cannot drift. The Hyperdrive config id is the
      // one piece that comes from onboarding (--hyperdrive); the OC_KV namespace
      // id is injected by the core after it creates the namespace.
      resourceBindings: aBindings({
        mediaBucket,
        hyperdriveId: parsed.hyperdrive,
        siteOrigin: env.SITE_ORIGIN || `https://${hostname}`,
        siteName: name,
        siteTitle: env.SITE_TITLE || undefined,
        tablePrefix: env.WP_TABLE_PREFIX || 'wp_',
        hyperdriveSqlMode: parsed.hyperdriveSqlMode ?? env.HYPERDRIVE_SQL_MODE, // #4514: empty is explicit
        provider: parsed.provider || env.HYPERDRIVE_PROVIDER || undefined, // #1721
        mailFrom: env.WP_MAIL_FROM,
        mailFromName: env.WP_MAIL_FROM_NAME,
        extra: parseJsonEnv('WP_BINDINGS', env.WP_BINDINGS || '[]'),
        ...pageCacheInputs(env),
        ...objectTimeInputs(env),
        ...aCacheInputs(env), // #296: the escape hatch for the two cache defaults
        ...dbQueryTimeoutInputs(env), // #1364
        ...lazyArenaInputs(env), // hb1202 #1607
      }),
      // Approach A runs PHP in the WORKER: NO Durable Object, so NO SQLite
      // migration (an empty class list leaves the migration unset in ops).
      sqliteClasses: [],
      // #1063: next to the database; --placement none is an explicit null (the core refuses a missing one).
      placement: parsed.placement === 'none' ? null : { mode: 'targeted', region: parsed.placement },
      // The core CREATES this per-site OC_KV namespace (the object-cache L2) and
      // injects its id into the OC_KV binding by name.
      kvNamespaces: [{ title: ocKvNamespaceName(name), binding: 'OC_KV' }],
      saasZoneId: env.WFP_SAAS_ZONE_ID || undefined,
      secrets: { WP_SALT: genSecret(), SPIKE_TOKEN: spikeTokenFor(env) },
      buckets: { media: mediaBucket },
    };
    // #1813: the remote packs (the /_pf/ assets and the OPCACHE_REMOTE / SITE_REMOTE bindings), read from disk the way the
    // provisioning Worker reads them from R2 (server-config.mjs). Attached by provisionSite after the existing-site return,
    // so a re-add does not hash them. A bundle with no index gets no assets, as before.
    // `this`, not cfgA: addCommand hands provisionSite a COPY of the cfg ({...cfg, ...overrides}), and the packs must land on that.
    cfgA.attachRemotePacks = async function attachRemotePacks() {
      const got = remotePackConfig(env, fetched ? fetched.packs : await loadLocalPacks(env));
      const { assets } = withStaticFiles(got, statics);
      if (assets) this.assets = assets;
      this.resourceBindings = applyRemotePackBindings(this.resourceBindings, got);
    };
    cfgA.staticSamples = statics?.samples;
    return cfgA;
  }
  throw new Error(`buildCfg: only kind 'wp' (b-dosql) and 'a' (approach A) are supported (c1 'shop' store retired #214), got ${kind}`);
}

// Derive the registry state label from the live SaaS status: active only when
// both the hostname and its certificate are active, otherwise pending.
export function stateOf(status) {
  return status && status.active ? 'active' : 'pending';
}

// Print the delegated records a customer adds (to stderr, so stdout stays pure
// JSON for a script). printFn is injectable for tests.
function printDelegatedRecords(records, name, printFn) {
  printFn(`\nDelegated: the customer keeps their domain and adds these records (we place NOTHING, anti-hostage):`);
  for (const rec of records) {
    printFn(`  ${rec.kind.toUpperCase().padEnd(5)} ${rec.name}  ->  ${rec.value}    (${rec.note})`);
  }
  printFn(`\nThen: node cli.mjs hostname status ${name}  (until customHostnameState is active).`);
}

// site hostname add|status (#248). Attaches a custom hostname via the already-
// built addCustomHostname, folds the owner + hostname + state into the site's
// registry entry, and for delegated mode PRINTS the exact DNS records the
// customer adds. status polls the live state and persists it. The SaaS zone id +
// fallback origin come from env. Returns the structured result (also logged), so
// a test asserts on the value, not stdout. out/err are injectable for tests.
export async function hostnameCommand(ctx, parsed, env, { out = console.log, err = console.error } = {}) {
  const kvId = env.WFP_KV_ID;
  const saasZoneId = env.WFP_SAAS_ZONE_ID;
  if (!kvId) throw refused('set WFP_KV_ID (the wp-wfp-sites map id)');
  if (!saasZoneId) throw refused('set WFP_SAAS_ZONE_ID (the SaaS home zone, e.g. skyphusionwp.dev)');
  env = await withBoundHost(ctx, parsed.name, env, err);
  const siteKey = siteHostname(parsed.name, env);
  // #1781: the entry at siteKey must be THIS site's (script exactly site-<name>) before any write, add or status.
  const own = await readSite(ctx, { kvId, hostname: siteKey });
  if (!own || own.script !== `site-${parsed.name}`) {
    throw refused(`site hostname ${parsed.sub}: the registry entry ${siteKey} ${own ? `has script ${JSON.stringify(own.script)}, not site-${parsed.name}` : 'is absent'}. It is not this site's entry. Nothing was changed.`);
  }

  if (parsed.sub === 'add') {
    const fallbackHostname = env.WFP_SAAS_FALLBACK;
    if (!fallbackHostname) throw refused('set WFP_SAAS_FALLBACK (the SaaS fallback origin, e.g. fallback.skyphusionwp.dev)');
    const r = await addCustomHostname(ctx, {
      saasZoneId, hostname: parsed.domain, fallbackHostname,
      mode: parsed.mode, dcvDelegation: parsed.dcvDelegation, custZoneId: parsed.custZone,
    });
    const state = stateOf(r.status);
    const entry = await updateSite(ctx, { kvId, hostname: siteKey, patch: {
      domainOwner: parsed.mode === 'delegated' ? 'customer' : 'agency',
      customHostname: r.hostname,
      customHostnameId: r.id,
      customHostnameState: state,
    } });
    const result = {
      site: parsed.name, siteKey, mode: r.mode, domain: r.hostname,
      customHostnameId: r.id, customHostnameState: state,
      domainOwner: entry.domainOwner, dcvDelegation: r.dcvDelegation, records: r.records,
    };
    out(JSON.stringify(result, null, 2));
    if (parsed.mode === 'delegated') printDelegatedRecords(r.records, parsed.name, err);
    else err(`\nManaged: records placed on the zone we control (cust-zone ${parsed.custZone}). Poll: node cli.mjs hostname status ${parsed.name}.`);
    return result;
  }

  // status: read the recorded entry, poll the live state, persist and print.
  const cur = own;
  if (!cur.customHostnameId) {
    throw refused(`no custom hostname recorded for site ${parsed.name} (${siteKey}); run: site hostname add ${parsed.name} --domain <d> --mode delegated|managed`);
  }
  const status = await getCustomHostnameStatus(ctx, { saasZoneId, id: cur.customHostnameId });
  const state = stateOf(status);
  if (!parsed.readOnly && state !== cur.customHostnameState) {
    await printEffective(ctx, parsed, env, { hostname: siteKey, err, fetchImpl: ctx.fetchImpl });
    err('  site map write: refresh the recorded custom hostname state. Use --read-only to inspect without updating.');
    await updateSite(ctx, { kvId, hostname: siteKey, patch: { customHostnameState: state } });
  }
  const result = {
    site: parsed.name, siteKey, domain: cur.customHostname,
    customHostnameId: cur.customHostnameId, domainOwner: cur.domainOwner,
    customHostnameState: state, hostnameStatus: status.hostname, sslStatus: status.ssl, active: status.active,
    ...(parsed.readOnly ? { readOnly: true } : {}),
  };
  out(JSON.stringify(result, null, 2));
  return result;
}

// #1781 (the #1775 rule): an entry is acted on only when its script is exactly site-<name>. A stale WP_HOSTNAME that points at
// another site's entry stops here, before the first delete. A null entry is fine (--no-entry and a half-made site).
function assertEntryIsSite(verb, entry, name, hostname) {
  if (entry && entry.script !== `site-${name}`) {
    throw refused(`site ${verb}: the registry entry ${hostname} has script ${JSON.stringify(entry.script)}, not site-${name}. It is another site's entry (is WP_HOSTNAME left from another site?). Nothing was changed.`);
  }
}

// #1481: Cloudflare KV is eventually consistent (docs: "Cloudflare KV how it works": changes can take 60 seconds or more
// to show at other locations, and a missing key is cached too), so one read of the registry entry proves neither
// presence nor absence. Existence is judged from the strongly consistent script API instead, and the entry is
// read again, bounded, before the removal is called failed. PF_KV_WAIT_MS is the pause between tries (default 5000).
const kvPause = (env) => new Promise((r) => setTimeout(r, Number(env.PF_KV_WAIT_MS === undefined ? 5000 : env.PF_KV_WAIT_MS)));
// Still there after the delete? (#1806, TM-FR1208-ERNST 22.) Absence is judged from TWO reads that must agree in the same
// round: the value GET (answers 404) AND the key list (does not name the key). The site code is judged by the script API
// (a 404, or the 200 with script: null that a deleted name answers, is absent). A read that fails is "unknown", never gone.
// Read at most 18 rounds (about 90 s). Returns what is not yet gone, [] when everything reads gone.
async function stillThere(ctx, env, { kvId, hostname, script, ns }) {
  let left = [];
  for (let i = 0; i < 18; i++) {
    left = [];
    try {
      const value = await readSite(ctx, { kvId, hostname });
      const listed = (await listSites(ctx, { kvId, prefix: hostname })).includes(hostname);
      if (value || listed) left.push('the registry entry is still present');
    } catch { left.push('the registry entry could not be read'); }
    try { if (await scriptExists(ctx, { name: script, ns })) left.push(`the site code ${script} is still present`); }
    catch { left.push(`the site code ${script} could not be read`); }
    if (!left.length) return left;
    await kvPause(env);
  }
  return left;
}

// site remove <name> [--delete-data] [--no-entry] (#782): a SaaS-zone site, through the one removal
// (provision.mjs removeNamespaceSite) that the demo reaper and the one-click undo also use. A dry run unless
// --delete-data. After a real removal it reads back the entry and the script, and fails if either is still there.
// #1484: the exit code of a removal that finished every part but one it could not delete (a Vectorize index; it holds content).
export const REMOVE_PARTIAL_EXIT = 3;
// pagefeather#3207: the removal stopped on a step, and removeNamespaceSite says which parts it had already deleted (e.removeProgress).
// Something deleted is PARTLY done: exit 3, naming what is gone and what is left. Nothing deleted is a plain failure, exit 1.
function removalPartial(name, e, out) {
  const prog = e && e.removeProgress;
  if (!prog || !prog.done.length) return e;
  const words = (xs) => xs.map((x) => `${x.part} (${x.what})`).join(', ');
  for (const x of prog.done) out(`  deleted: ${x.part} (${x.what})`);
  for (const x of prog.left) out(`  LEFT BEHIND: ${x.part} (${x.what})`);
  const m = new Error(`site remove ${name}: PARTIAL. Deleted: ${words(prog.done)}. It stopped on ${prog.failed.part} (${prog.failed.what}): ${(e && e.message) || e}. Not deleted: ${words(prog.left)}. Rerun the same command to finish it (a step that is already gone counts as done).`);
  m.exitCode = REMOVE_PARTIAL_EXIT;
  return m;
}
export async function removeCommand(ctx, parsed, env, { out = console.log, psFetch, confirm, sleep } = {}) {
  if (!env.WFP_KV_ID || !env.WFP_NAMESPACE) throw refused('site remove: set WFP_KV_ID and WFP_NAMESPACE. Nothing was changed.');
  env = await withBoundHost(ctx, parsed.name, env, (m) => console.error(m)); // #1781, also for --no-entry
  const hostname = siteHostname(parsed.name, env);
  const kvId = env.WFP_KV_ID, ns = env.WFP_NAMESPACE;
  let entry = await readSite(ctx, { kvId, hostname });
  assertEntryIsSite('remove', entry, parsed.name, hostname);
  // A fresh entry can read absent for a minute (KV caches a missing key). The site code in the namespace is the
  // strongly consistent witness that the site is there: with it, remove by derived names and delete the key anyway
  // (a delete of a key that is not there is a success).
  let keyMayExist = false;
  if (!entry && !parsed.noEntry) {
    if (await scriptExists(ctx, { name: `site-${parsed.name}`, ns })) {
      // The entry names the custom hostname and a non-default media bucket; derived names cannot find either. So wait for
      // the entry to show (bounded, same pause as the read-back) and use it. If it never shows, refuse and change nothing:
      // never remove the site and report it checked while a custom hostname may stay live (ernst B1).
      for (let i = 0; i < 18 && !entry; i++) { await kvPause(env); entry = await readSite(ctx, { kvId, hostname }); }
      if (entry) assertEntryIsSite('remove', entry, parsed.name, hostname);
      if (!entry) throw refused(`site remove: the site code site-${parsed.name} is there but its registry entry ${hostname} still reads absent after about 90 s (KV lag). The entry names the custom hostname and the media bucket, so they cannot be found without it. Nothing was changed. Retry later; or, only if the site never had a custom hostname or a non-default media bucket, rerun with --delete-data --confirm ${parsed.name} --no-entry.`);
    }
    else throw refused(`site remove: ${hostname} has no registry entry and no site code. For a half-made site, rerun with --delete-data --confirm ${parsed.name} --no-entry to remove its parts by their derived names. Nothing was changed.`);
  }
  // #2053: the Hyperdrive config and the PlanetScale database onboarding made are PROVEN to be this site's before the first delete
  // of the whole remove (a refusal changes nothing), and deleted after the site code is gone. --keep-database leaves both alone.
  let dataPlan = null;
  if (parsed.deleteData && !parsed.keepDatabase) {
    dataPlan = await planDataTeardown(ctx, env, { ns, name: parsed.name, confirm, psFetch });
  }
  // A PARTIAL exit for what the data teardown left: names it, never silent about billing, exit 3.
  const dataPartial = (head, items) => { const e = new Error(`${head} ${leftWords(items)}. Finish it by hand (the commands are printed above).`); e.exitCode = REMOVE_PARTIAL_EXIT; return e; };
  let r;
  try {
    r = await removeNamespaceSite(ctx, { ns, kvId, hostname, name: parsed.name, entry, saasZoneId: env.WFP_SAAS_ZONE_ID, deleteData: parsed.deleteData, withEntry: !!entry || keyMayExist });
  } catch (e) {
    // The site code may be gone by now, and it was the only link to the config id. The plan in hand has both: name them (nothing of them is deleted on this path).
    const items = plannedLeft(dataPlan, 'the site removal stopped part way');
    // pagefeather#3207: with nothing of the database to name, a removal that already deleted a part is still PARTLY done (exit 3), not failed.
    if (!items.length) throw removalPartial(parsed.name, e, out);
    for (const l of leftLines(items)) out(l);
    throw dataPartial(`${(e && e.message) || e} ALSO:`, items);
  }
  out(`site remove ${parsed.name} (${hostname}):`);
  const notDeleted = new Set((r.leftBehind || []).map((x) => x.part));
  for (const x of r.plan) out(`  ${r.dryRun ? 'would delete' : (notDeleted.has(x.part) ? 'NOT deleted' : 'deleted or absent')}: ${x.part} (${x.what})`);
  out(`  ${r.dataLoss}`);
  if (r.dryRun) {
    // Stop before the first data-losing step. The dry run deletes nothing (the
    // landed behavior): the site code holds the database, and the media bucket
    // holds the uploads, so both stay. Exit non-zero and name them.
    const kept = r.plan.filter((x) => x.part === 'site code and database' || x.part === 'media bucket');
    for (const x of kept) out(`  kept: ${x.part} (${x.what})`);
    out('  kept: the Hyperdrive config and the PlanetScale database that onboarding made (a kind a site). --delete-data deletes them too, after it proves they are this site\'s and you confirm the database by name; --keep-database leaves them.');
    out(`  nothing was deleted. Rerun with --delete-data --confirm ${parsed.name} to remove the site and its data.`);
    const what = kept.map((x) => `${x.part} (${x.what})`).join('; ');
    // pagefeather#3207: a refusal before any write is exit 2. --keep-data cannot be honoured on this edge: the site code IS the database.
    if (parsed.keepData || (parsed.keepDatabase && !parsed.deleteData)) {
      throw refused(`site remove ${parsed.name}: --keep-data cannot remove a site and keep its data on this edge. The site code holds the database and the media bucket holds the uploads, so removing the site deletes both. Kept: ${what}. Nothing was deleted. To keep the data, leave the site as it is. To remove the site and its data run: pagefeather site remove ${parsed.name} --edge cloudflare-wfp --delete-data --confirm ${parsed.name}`);
    }
    throw refused(`site remove: stopped before deleting data. Kept: ${what}. Nothing was deleted. Rerun with --delete-data --confirm ${parsed.name} to remove the site and its data.`);
  }
  // #2053: after the site code, the Hyperdrive config, then the database; each read back gone. A step that fails is reported, not "done".
  let dataLeft = [];
  if (dataPlan) {
    for (const n of dataPlan.notes) out(`  kept: ${n}`);
    const t = await executeDataTeardown(ctx, env, dataPlan, { ns, name: parsed.name, psFetch, sleep });
    for (const d of t.done) out(`  deleted: ${d}`);
    dataLeft = [...dataPlan.preLeft, ...t.leftBehind];
    for (const l of leftLines(dataLeft)) out(l); // before any read-back that can throw: what is left is said first
  } else if (parsed.deleteData) {
    out('  kept by --keep-database: the Hyperdrive config and the PlanetScale database that onboarding made (if any). Delete them by hand; the database keeps billing until you do.');
  }
  const script = `site-${parsed.name}`;
  const still = await stillThere(ctx, env, { kvId, hostname, script, ns }); // it reports a failed read as 'could not be read', it does not throw
  // Every delete was sent. A rerun of --delete-data is not the way on: if the name was added again meanwhile, it deletes the new site.
  if (still.length) {
    const m = `site remove ${parsed.name}: not yet gone, read again. After about 90 s: ${still.join('; ')}. Every delete was sent; Cloudflare KV can take a minute or more to show it. Read the key and the script list again in a minute; do not rerun --delete-data.`;
    if (dataLeft.length) throw dataPartial(`${m} ALSO:`, dataLeft);
    throw new Error(m);
  }
  out('  checked: the registry entry and the site code are gone');
  if (dataLeft.length) {
    for (const x of r.leftBehind || []) out(`  LEFT BEHIND: ${x.part} (${x.what}): ${x.why}`);
    throw dataPartial(`site remove ${parsed.name}: PARTIAL. The site is gone, but`, dataLeft);
  }
  if ((r.leftBehind || []).length) {
    for (const x of r.leftBehind) out(`  LEFT BEHIND: ${x.part} (${x.what}): ${x.why}`);
    const cmds = r.leftBehind.filter((x) => x.part === 'search index').map((x) => `deploy/wr vectorize delete ${x.what} --force`);
    const e = new Error(`site remove ${parsed.name}: PARTIAL. Every other part is gone, but ${r.leftBehind.map((x) => `${x.part} ${x.what}`).join(', ')} may still be there (the token cannot tell whether it existed) and would hold the site's content. An operator with Vectorize write scope finishes it with: CLOUDFLARE_ACCOUNT_ID=<id> CLOUDFLARE_API_TOKEN=<token with Vectorize write> ${cmds.join(' && ')}`);
    e.exitCode = REMOVE_PARTIAL_EXIT;
    throw e;
  }
  return { ...r, checked: true };
}

// site update <name> [--placement <region>] [--compat-date <YYYY-MM-DD>]
// [--compat-flags <a,b>] (#782): re-upload the user Worker from the bundle on
// disk. The live bindings are read back and re-sent. Secrets are not re-sent;
// keep_bindings secret_text keeps them. No migrations block, so the Durable
// Object data stays. The live script must already exist.
// compatibility_date and compatibility_flags come from the live script details
// (namespaceScriptCompat). They are not taken from WFP_COMPAT or from a file in
// the bundle directory. --compat-date and --compat-flags change them on purpose.
// One flag is added to the live ones: enable_request_signal (#4408), which every new site has. It is not added to a
// --compat-flags list, nor beside disable_request_signal; the command warns then.
export async function updateCommand(ctx, parsed, env, { out = console.log, err = console.error, fetched, bundleOpts = {}, checkFetch, checkClock, ensureVersions, sleep } = {}) {
  if (!env.WFP_KV_ID || !env.WFP_NAMESPACE) throw refused('site update: set WFP_KV_ID and WFP_NAMESPACE. Nothing was uploaded.');
  env = await withBoundHost(ctx, parsed.name, env, (m) => console.error(m)); // #1781
  const hostname = siteHostname(parsed.name, env);
  const kvId = env.WFP_KV_ID, ns = env.WFP_NAMESPACE;
  const entry = await readSite(ctx, { kvId, hostname });
  if (!entry || typeof entry.script !== 'string') {
    throw refused(`site update: ${hostname} has no registry entry, so there is no site to update. Nothing was uploaded.`);
  }
  const kind = entry.kind;
  if (kind !== 'wp' && kind !== 'a') {
    throw refused(`site update: ${hostname} is kind ${JSON.stringify(kind)}, not wp or a. Nothing was uploaded.`);
  }
  // pagefeather#2004: a kind a site with no A_BUNDLE_DIR updates from the verified release bundle. The kind is known only from the
  // registry entry just read, so this is the earliest point if main() did not fetch it first; it is before every write.
  if (kind === 'wp' && !env.BDOSQL_BUNDLE_DIR) {
    throw refused('site update: BDOSQL_BUNDLE_DIR is not set (the folder of the built b-dosql bundle; only approach A sites are fetched). Nothing was uploaded.');
  }
  if (kind === 'a') {
    if (env.A_BUNDLE_DIR) err(LOCAL_BUNDLE_NOTICE);
    else if (!fetched) fetched = await fetchReleaseBundle({ env, log: err, ...bundleOpts });
  }
  const script = `site-${parsed.name}`;
  if (entry.script !== script) {
    throw refused(`site update: the registry script is ${entry.script}, not ${script}. Nothing was uploaded.`);
  }
  if (!await scriptExists(ctx, { name: script, ns })) {
    throw refused(`site update: ${script} is not in the namespace ${ns}. Nothing was uploaded.`);
  }
  if (parsed.placement === 'none') {
    throw refused('site update: --placement none is refused. An update that omits placement can clear a live placement, and that was not measured. Nothing was uploaded.');
  }
  let placement;
  if (kind === 'a') {
    const region = parsed.placement || (typeof entry.placementRegion === 'string' ? entry.placementRegion : '');
    if (!region || !PLACEMENT_REGION_RE.test(region)) {
      throw refused('site update: an approach A site needs --placement <aws|gcp|azure>:<region> (or a placementRegion on its registry entry) so the upload does not un-place the store (#1063). Nothing was uploaded.');
    }
    placement = { mode: 'targeted', region };
  } else if (parsed.placement) {
    throw refused('site update: --placement is for an approach A site only. Nothing was uploaded.');
  }
  let live;
  try { live = await namespaceScriptBindings(ctx, { ns, name: script }); }
  catch (e) {
    const status = e && e.status ? ` (HTTP ${e.status})` : '';
    throw new Error(`site update: the bindings of ${script} could not be read${status}. Nothing was uploaded.`);
  }
  if (!live) {
    throw new Error(`site update: the bindings of ${script} could not be read. Nothing was uploaded.`);
  }
  // pagefeather#4472: refused here, before any pack work: the remote-pack variables are added to this list further down, so
  // an empty one would no longer look empty at the upload, and the upload would drop every other binding.
  if (!Array.isArray(live) || live.length === 0) {
    throw refused(`site update: ${script} returned no bindings. Refusing to upload, which would drop them. Nothing was uploaded.`);
  }
  try { splitLiveBindings(live); }
  catch (e) { throw refused(`site update: the bindings of ${script} cannot be kept (${e.message}). Nothing was uploaded.`); }
  let compat;
  try { compat = await namespaceScriptCompat(ctx, { ns, name: script }); }
  catch (e) {
    const status = e && e.status ? ` (HTTP ${e.status})` : '';
    throw new Error(`site update: the compatibility date and flags of ${script} could not be read${status}. Nothing was uploaded.`);
  }
  if (!compat || typeof compat.compatibilityDate !== 'string' || !COMPAT_DATE_RE.test(compat.compatibilityDate)) {
    throw new Error(`site update: the compatibility_date of ${script} could not be read. Nothing was uploaded.`);
  }
  const liveFlags = compat.compatibilityFlags;
  if (!Array.isArray(liveFlags) || liveFlags.some((f) => typeof f !== 'string' || f === '')) {
    throw new Error(`site update: the compatibility_flags of ${script} could not be read. Nothing was uploaded.`);
  }
  // The calendar check matches --compat-date. A live value that is only the
  // right shape but not a real date is refused, the same as a missing one.
  let liveDate;
  try { liveDate = assertCompatDate(compat.compatibilityDate); }
  catch {
    throw new Error(`site update: the compatibility_date of ${script} could not be read. Nothing was uploaded.`);
  }
  const compatibilityDate = parsed.compatDate !== undefined ? parsed.compatDate : liveDate;
  const compatibilityFlags = parsed.compatFlags !== undefined ? parsed.compatFlags : liveFlags.slice();
  const disabled = compatibilityFlags.includes('disable_request_signal');
  const noSignal = !compatibilityFlags.includes('enable_request_signal') && (disabled || compatibilityDate < REQUEST_SIGNAL_DEFAULT_DATE);
  const addSignal = noSignal && !disabled && parsed.compatFlags === undefined;
  if (addSignal) compatibilityFlags.push('enable_request_signal');
  const useFetched = kind === 'a' && !env.A_BUNDLE_DIR && fetched;
  const dir = kind === 'wp' ? env.BDOSQL_BUNDLE_DIR : env.A_BUNDLE_DIR;
  const mainModule = useFetched ? fetched.mainModule : kind === 'wp' ? (env.WP_MAIN || 'index.js') : (env.A_MAIN || 'index-a-lean.js');
  const modules = useFetched ? fetched.modules : await loadModules(dir);
  // pagefeather#4472: a kind a bundle's remote packs are read and checked before the first write. The new Worker reads
  // /_pf/<its build id>/, so an upload without them leaves it with no WordPress files.
  let remote = null;
  let statics;
  // pagefeather#4472: the provisioning Worker attaches packs to kind wp sites too, and this command cannot send them again. An
  // upload would drop them from a site that works, with no rollback, so it is refused (pagefeather#4473).
  const packBound = kind === 'wp' ? live.filter((b) => b && ((b.type === 'assets' && b.name === 'ASSETS')
    || (b.type === 'plain_text' && (b.name === 'OPCACHE_REMOTE' || b.name === 'SITE_REMOTE') && b.text !== 'off'))).map((b) => b.name) : [];
  if (packBound.length) {
    throw refused(`site update: ${script} reads remote packs (${packBound.join(', ')}), and this command cannot carry packs for kind wp (pagefeather#4473), so the upload would drop them. No bundle, an OPCACHE_REMOTE=0 build included, can update this site with this command until then, and the site keeps its current build. Nothing was uploaded.`);
  }
  try {
    const problems = useFetched ? [] : await (kind === 'a' ? packProblems(env) : wpPackProblems(dir, { update: true }));
    if (problems.length) throw new Error(`${problems.join('; ')}.`);
    if (kind === 'a') {
      statics = useFetched ? fetched.static : await loadLocalStatic(packsDirFor(env), ['a.', '']); // pagefeather#4489
      remote = withStaticFiles(remotePackConfig(env, useFetched ? fetched.packs : await loadLocalPacks(env)), statics);
    }
  } catch (e) { throw refused(`site update: ${e.message} Nothing was uploaded.`); }
  const oc = kind === 'wp' // pagefeather#2648
    ? objectCacheAtUpdate(live, env, { command: `pagefeather site update ${parsed.name} --edge cloudflare-wfp`, fail: (m) => { throw refused(`site update: ${m}`); } })
    : { bindings: live };
  if (oc.line) err(`site update: ${oc.line}`);
  if (oc.needsKv) { // #2648: the live script binds no namespace, so one under this title is a leftover, as at site add.
    const title = ocKvNamespaceName(parsed.name);
    const kv = await freshKVNamespace(ctx, title);
    oc.bindings.find((b) => b.type === 'kv_namespace' && b.name === 'OC_KV').namespace_id = kv.id;
    err(`site update: KV namespace ${title} (${kv.id}) for the object cache.`);
  }
  // pagefeather#4472: the live ASSETS and remote-pack bindings belong to the build that is replaced. They are dropped, and
  // what this bundle carries is bound: a bundle with no packs gets none of them.
  const liveBindings = applyRemotePackBindings(oc.bindings.filter((b) => !(b && b.type === 'assets' && b.name === 'ASSETS')),
    remote || { opcacheRemote: false, siteRemote: false });
  let assets;
  if (remote && remote.assets) {
    err(assetsLine('site update', remote.assets.files));
    assets = await uploadDispatchAssets(ctx, { ns, name: script, ...remote.assets });
  }
  const r = await updateNamespaceSite(ctx, {
    ns, name: parsed.name, mainModule, modules,
    compatibilityDate, compatibilityFlags,
    liveBindings, placement, assets,
  });
  // #1480: keep the registry in step with the placement this upload applied (kind a only).
  let placementNote = '';
  if (placement && entry.placementRegion !== placement.region) {
    try { await updateSite(ctx, { kvId, hostname, patch: { placementRegion: placement.region } }); }
    catch { placementNote = `  warning: the registry entry could not record placementRegion ${placement.region}. The upload itself succeeded; rerun site update to record it.`; }
  }
  out(`site update ${parsed.name} (${hostname}): uploaded ${r.script}`);
  out(`  kept bindings: ${r.bindings.map((b) => b.name).join(' ')}`);
  out(`  kept secrets: ${r.secrets.join(' ')} (names only; the values were not sent)`);
  out(compatLine('compatibility_date', liveDate, compatibilityDate, parsed.compatDate !== undefined ? '--compat-date' : ''));
  const flagSource = parsed.compatFlags !== undefined ? '--compat-flags' : addSignal ? 'enable_request_signal added, #721' : '';
  out(compatLine('compatibility_flags', liveFlags.join(' '), compatibilityFlags.join(' '), flagSource));
  if (noSignal && !addSignal) out('  warning: without enable_request_signal this site never learns that a client left (#721).');
  if (placementNote) out(placementNote);
  const versionsOk = !versionsFlagOn(live) || await versionsAtUpdate({ // pagefeather#5067
    command: `site update ${parsed.name}`, hostname, spikeToken: env.SPIKE_TOKEN, err,
    ...(ensureVersions ? { ensure: ensureVersions } : {}), ...(sleep ? { sleep } : {}),
  });
  // pagefeather#4489: the upload replaced the static files, so ask the site for one of each.
  if (statics && env.POST_CHECK !== '0') {
    const check = await checkStaticFiles({
      origin: `https://${hostname}`, samples: statics.samples, waitMs: Number(env.POST_CHECK_WAIT_S || 90) * 1000, log: err,
      ...(checkFetch ? { fetchImpl: checkFetch, retryMs: 0 } : {}), ...(checkClock || {}),
    });
    err(formatCheck(check));
    if (!check.ok) err(`site update ${parsed.name}: UPDATED, but the static file check FAILED (read it above). Run the update again; if it fails again, the site has no working stylesheets, scripts or images.`);
    return { ...r, check, versionsOk };
  }
  return { ...r, versionsOk };
}

// #1722: the provider of a kind a site: --provider or HYPERDRIVE_PROVIDER, cross-checked with the Hyperdrive config's
// origin host (an exact .connect.psdb.cloud suffix is PlanetScale). A PlanetScale Hyperdrive then needs no
// --hyperdrive-sql-mode and gets the versions flag off, with no flag from the operator. A disagreement is refused.
export async function resolveCliProvider(ctx, parsed, env) {
  return (await readKindA(ctx, parsed, env)).provider;
}
async function readKindA(ctx, parsed, env) {
  const hd = await assertApproachAHyperdrive(ctx, parsed.hyperdrive);
  const stated = parsed.provider || env.HYPERDRIVE_PROVIDER || undefined;
  let provider;
  try { provider = resolveProvider(stated, hd.host); } catch (e) { throw refused(`add --kind a: ${e.message}`); }
  return { hd, stated, provider };
}

// #1722, #1766: what `add --kind a` works out from the Hyperdrive config (one read): the provider, and --placement when it was not
// given and the origin host is a PlanetScale direct host whose region is in the table (deploy/onboard/derive.mjs). Each derived
// value is told to `log` (stderr) before anything is created. A placement that cannot be derived stays REQUIRED, with the
// message it always had (the reason is added for a PlanetScale host whose region is not in the table). Returns { provider, placement }.
export async function resolveCliKindA(ctx, parsed, env, log = (m) => console.error(m)) {
  const { hd, stated, provider } = await readKindA(ctx, parsed, env);
  if (provider !== undefined && !stated) log(`derived: provider ${provider} (the Hyperdrive origin host is a ${provider} host)`);
  let placement = parsed.placement;
  if (placement === undefined) {
    const d = placementFromHost(hd.host);
    if (d.value) { placement = d.value; log(`derived: --placement ${placement} (the PlanetScale region of the Hyperdrive origin host)`); }
    else throw refused(`add --kind a needs --placement <aws|gcp|azure>:<region> (the database's region, for example aws:us-east-1), or --placement none to place none on purpose (#1063)${d.stop ? `; ${d.stop}` : ''}`);
  }
  return { provider, placement, databaseHost: hd.host };
}

// #1779: the site token (SPIKE_TOKEN) is a Worker secret that cannot be read back, and it authorizes /_install and
// the operator checks. `add --token-file <path>` saves it to a NEW file, mode 600. O_EXCL: an existing path
// (a file or a symlink) is refused, so the token is never written over or through anything. The token never goes on argv,
// into the JSON on stdout or into a log line.
export function openTokenFile(path) {
  try { return openSync(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600); }
  catch (e) {
    if (e && e.code === 'EEXIST') throw refused(`add: --token-file ${path} already exists. Name a new file; the site token is never written over an existing one. Nothing was made.`);
    throw new Error(`add: --token-file ${path} could not be created (${(e && e.code) || 'error'}). Nothing was made.`);
  }
}
function openAdminCredential(path) {
  try {
    return openSync(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW || 0), 0o600);
  } catch (e) {
    if (e.code === 'EEXIST') throw refused(`--admin-file ${path} already exists. Choose a new path. Nothing was made.`);
    throw new Error(`--admin-file ${path} could not be created (${e.code || 'error'}). Nothing was made.`);
  }
}
const shq = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;

// The one HTTP step that finishes an install by hand: the step provisionSite runs (installWordPress in ops.mjs); the cli
// has no install command. The password is read without echo, so it is not in shell history. The token is read from its
// file and both go out as RAW header lines through `curl -H @-` on stdin: on no argv, and not parsed by curl (a `curl -K`
// config value would rewrite a quote, a backslash or a tab, and the install would set a different password).
export function installFinishCommand(hostname, tokenFile) {
  return `IFS= read -rs ADMIN_PASSWORD ; printf 'x-spike-token: %s\\nx-admin-password: %s\\n' "$(cat ${shq(tokenFile)})" "$ADMIN_PASSWORD" | curl -sS -H @- -X POST ${shq(`https://${hostname}/_install`)}`;
}
export function installFinishHint(name, hostname, tokenFile) {
  if (!tokenFile) {
    return `The site token was not saved (no --token-file) and cannot be read back from the Worker, so the install cannot be finished by hand. `
      + `Remove the site and add it again with a token file: site remove ${name} --delete-data --confirm ${name}, then site add ... --token-file <new file>.`;
  }
  return `Finish it by hand. The cli has no install command; the step is POST https://${hostname}/_install with the headers x-spike-token (the token in ${tokenFile}) and x-admin-password (a password you choose, 12 or more characters). `
    + `Run this, then type the new password (it is not echoed or kept in history): ${installFinishCommand(hostname, tokenFile)} . `
    + `The answer holds installed. Then log in at https://${hostname}/wp-admin/ as admin with that password.`;
}

// site add (#1779): build the config, save the token, provision, then say what happened. stdout is JSON, and it carries the
// admin login location. A failed install exits 1 and names the way to finish.
// The result is returned too, so a test asserts on the value. out/err/provision are injectable.
// pagefeather#3207: one plain line per step a failed add had finished, for the `made:` list.
function madeList(steps, cfg, tokenFile) {
  const list = (Array.isArray(steps) ? steps : []).map((st) => {
    const [k, v] = Object.entries(st || {}).find(([, x]) => typeof x === 'string' || typeof x === 'number') || [Object.keys(st || {})[0] || 'step', ''];
    return v === '' ? String(k) : `${k} ${v}`;
  });
  list.push(`Worker upload started: site-${cfg.name}`);
  if (tokenFile) list.push(`token file ${tokenFile}`);
  return list;
}

export async function addCommand(ctx, parsed, env, { out = console.log, err = console.error, provisionOverrides = {}, checkFetch, checkClock, dnsFetch, dnsOpts = {}, fetched, bundleOpts = {} } = {}) {
  // POST_CHECK_WAIT_S is whole seconds (0 or more), checked before anything is made: "90s" would never end the wait (pagefeather#1784).
  if (env.POST_CHECK_WAIT_S !== undefined && env.POST_CHECK_WAIT_S !== '' && !/^[0-9]{1,5}$/.test(env.POST_CHECK_WAIT_S)) {
    throw refused(`POST_CHECK_WAIT_S must be a whole number of seconds (0 to 99999), not "${String(env.POST_CHECK_WAIT_S).slice(0, 20).replace(/[^\x20-\x7e]/g, '')}"; nothing was made`);
  }
  // pagefeather#2004: kind a with no A_BUNDLE_DIR runs the release bundle for this package version, fetched and verified against
  // the pin BEFORE the first Cloudflare call (main() does it earlier still, ahead of the account lookup and the preflight).
  if (parsed.kind === 'a') {
    if (env.A_BUNDLE_DIR) err(LOCAL_BUNDLE_NOTICE);
    else if (!fetched) fetched = await fetchReleaseBundle({ env, log: err, ...bundleOpts });
  }
  env = await withBoundHost(ctx, parsed.name, env, err); // #1781: inside the SaaS zone, or nothing is made and no site is called
  const cfg = await buildCfg(parsed, env, parsed.kind === 'a' && !env.A_BUNDLE_DIR ? fetched : undefined);
  // #1813: before the first request to the new host, wait for a public resolver (DoH) to answer for it, so this machine's
  // resolver does not cache NXDOMAIN. DNS_WAIT_S (default 180) bounds it; 0 skips it. A caller with a fake Cloudflare
  // fetch (ctx.fetchImpl, a test) gets no real DoH call unless it passes dnsFetch.
  let dnsTimedOut = false;
  const dnsWaitS = env.DNS_WAIT_S === undefined || env.DNS_WAIT_S === '' ? 180 : Number(env.DNS_WAIT_S);
  if (!Number.isFinite(dnsWaitS) || dnsWaitS < 0) throw refused('DNS_WAIT_S must be a number of seconds, 0 or more (0 skips the wait). Nothing was made.');
  const dohFetch = dnsFetch || (ctx.fetchImpl ? null : fetch);
  if (cfg.saasZoneId && dnsWaitS > 0 && dohFetch) {
    cfg.beforeInstall = async () => {
      const w = await waitForDns(cfg.hostname, { fetchImpl: dohFetch, timeoutMs: dnsWaitS * 1000, log: err, ...dnsOpts });
      if (w.ok) err(`dns: ${cfg.hostname} resolves on a public resolver (${w.polls} poll${w.polls === 1 ? '' : 's'}, ${Math.round(w.waitedMs / 1000)}s)`);
      else { dnsTimedOut = true; err(`dns: ${cfg.hostname} did not resolve on a public resolver within ${dnsWaitS}s. The install is tried anyway.`); }
    };
  }
  cfg.installLog = err; // #1815: one line per install try (status and a fixed reason only)
  const token = cfg.secrets && cfg.secrets.SPIKE_TOKEN;
  // Before anything is made: a token file that cannot be made stops here.
  const absTokenFile = parsed.tokenFile ? resolve(parsed.tokenFile) : undefined;
  const adminPath = parsed.adminFile ? resolve(parsed.adminFile) : undefined;
  const initialPassword = adminPath ? genSecret(16) : undefined;
  if (adminPath) {
    const fd = openAdminCredential(adminPath);
    try { try { writeSync(fd, `${JSON.stringify({ user: 'admin', password: initialPassword, site: parsed.name })}\n`); } finally { closeSync(fd); } }
    catch (e) { unlinkSync(adminPath); throw e; }
  }
  const removeAdmin = () => {
    if (!adminPath) return;
    try { unlinkSync(adminPath); } catch (e) { if (e.code !== 'ENOENT') err(`site add: delete the unused admin file ${adminPath} by hand.`); }
  };
  try {
    if (absTokenFile) {
      const fd = openTokenFile(absTokenFile);
      try { writeSync(fd, `${token}\n`); } finally { closeSync(fd); }
    }
  } catch (e) { removeAdmin(); throw e; }
  let tokenFile = absTokenFile;
  let r;
  // pagefeather#1802: the file is removed only when the script upload was never STARTED. The flag is set just before the upload goes
  // out, not "when the provision threw": an upload can succeed at Cloudflare while its answer is lost, and then this file is the only
  // copy of a live site's token.
  let uploadStarted = false;
  let installStarted = false;
  // After the provisionOverrides spread, so an override cannot replace the callback and leave the flag unset.
  try {
    r = await provisionSite(ctx, {
      ...cfg, ...provisionOverrides, initialPassword,
      onUploadStart: () => { uploadStarted = true; },
      onInstallStart: () => { installStarted = true; },
    });
  }
  catch (e) {
    const indexCleanup = searchIndexCleanupMessage(e);
    if (indexCleanup) err(indexCleanup);
    if (!installStarted) removeAdmin();
    else if (adminPath) err(`site add: keep ${adminPath}; WordPress may have received that password.`);
    if (tokenFile && !uploadStarted) {
      try { unlinkSync(tokenFile); } catch { /* already gone */ }
      err(`site add ${parsed.name}: the provision stopped before any Worker upload was started, so the token in ${tokenFile} was never deployed. The file was removed.${indexCleanup ? '' : ' Run the same command again.'}`);
    } else if (tokenFile) {
      err(`site add ${parsed.name}: the provision stopped after the Worker upload was started, so the site may exist with the token in ${tokenFile}. KEEP that file. Do not delete it.`);
    }
    // pagefeather#3207: once the upload started the site may exist, so this is PARTLY done (exit 3), with what was made.
    if (uploadStarted && e instanceof Error) {
      const made = madeList(e.provisionSteps, cfg, tokenFile);
      err('made:'); for (const m of made) err(`  ${m}`);
      const p = new Error(`site add ${parsed.name}: PARTIAL. ${cfg.hostname} may exist: the provision stopped after the Worker upload was started (${e.message}). Made so far: ${made.join('; ')}. Rerun the same command to finish it, or run site remove ${parsed.name} to take it away.`);
      p.exitCode = 3; p.cause = e;
      throw p;
    }
    throw e;
  }
  if (r.existing && tokenFile) {
    // The site was made before: this run's token was never deployed, so the file would hold a token that opens nothing.
    try { unlinkSync(tokenFile); } catch { /* already gone */ }
    err(`site add ${parsed.name}: the site already exists, so nothing was made and the token in ${tokenFile} was removed (it was never deployed).`);
    tokenFile = undefined;
  }
  if (r.existing) err(`site add ${parsed.name}: this run returned the EXISTING, complete site ${cfg.hostname} (script ${r.script}). It made, changed and installed nothing.`);
  const admin = r.admin ? { ...r.admin } : { url: `https://${cfg.hostname}/wp-admin/`, user: 'admin' };
  if (adminPath) {
    if (admin.password) admin.passwordFile = adminPath;
    else if (!installStarted || (r.alreadyInstalled && !r.earlierReplyUncertain)) removeAdmin();
    else err(`site add: keep ${adminPath}; WordPress may have received that password.`);
    delete admin.password;
    delete admin.unconfirmedPassword; // pagefeather#4031: the file holds it; it is never printed
  }
  const summary = {
    provisioned: r.kind, name: r.name, script: r.script, hostname: r.hostname,
    installed: Boolean(r.installed),
    ...(r.existing ? { existing: true } : {}),
    ...(r.installNote ? { installNote: r.installNote } : {}),
    ...(r.cacheWarning ? { cacheWarning: r.cacheWarning } : {}),
    admin,
    ...(admin.password ? { adminPasswordNote: 'Copy this password now. It is shown only once.' } : {}),
    ...(tokenFile ? { siteTokenFile: tokenFile } : {}),
  };
  // N7: a public Actions log must not print the password: mask it before the JSON that holds it.
  const printed = admin.password || admin.unconfirmedPassword;
  if (env.GITHUB_ACTIONS === 'true' && printed) out(`::add-mask::${printed}`);
  out(JSON.stringify(summary, null, 2));
  if (r.cacheWarning) err(`site add ${r.name}: ${r.cacheWarning}`); // pagefeather#4024
  if (!r.installed && r.existing) {
    err(`site add ${r.name}: the site ALREADY EXISTS, so nothing was made and no install ran. Its WordPress install did not finish on the earlier run.`);
    err(`Finish it with the token file you saved on that run (the token cannot be read back from the Worker). The command below is a template: replace <the earlier token file> with the path of that file before you run it; do not run it as printed: ${installFinishCommand(cfg.hostname, '<the earlier token file>')} . `
      + `If that file is lost, the site cannot be finished by hand; site remove ${r.name} (a dry run) lists what a remove would take.`);
    return { exitCode: 1, result: r, summary };
  }
  if (!r.installed) {
    err(`site add ${r.name}: ADDED, but the WordPress install FAILED or did not run (${r.installNote || 'not installed'}). The site is deployed and cannot be logged into yet.`);
    err(installFinishHint(r.name, cfg.hostname, tokenFile));
    if (dnsTimedOut) err(DNS_FLUSH_HINT);
    return { exitCode: 1, result: r, summary };
  }
  if (cfg.kind !== 'a') return { exitCode: 0, result: r, summary };
  // psi1205 (pagefeather#1723): judge a new approach A site as the operator and as a visitor before calling it done. The
  // report goes to stderr (stdout stays the JSON above); a red check exits 1 and leaves the site (a remove is the operator's call).
  if (env.POST_CHECK === '0') { err('site check: SKIPPED (POST_CHECK=0)'); return { exitCode: 0, result: r, summary }; }
  const ci = Boolean(env.CI || env.GITHUB_ACTIONS);
  const check = await checkSite({
    origin: `https://${cfg.hostname}`, token, kind: 'a',
    woo: env.WOO_ACTIVE === '1' ? true : env.WOO_ACTIVE === '0' ? false : undefined,
    versionsOn: versionsFlagOn(cfg.resourceBindings), waitMs: Number(env.POST_CHECK_WAIT_S || 90) * 1000, withholdFirstFailure: ci,
    staticFiles: cfg.staticSamples, // pagefeather#4489
    noSiteWaitMs: 75000, log: err, // pagefeather#1784: a 404 no-site is waited on at least 75 s (the larger of this and waitMs)
    ...(checkFetch ? { fetchImpl: checkFetch, settleMs: 0, retryMs: 0 } : {}),
    ...(checkClock || {}),
  });
  err(formatCheck(check));
  if (check.pending) {
    // Exit 3 (the doctor's "cannot see the site"): the site was not judged, so this is neither a pass (0) nor a FAILED check (1).
    err(`site add ${r.name}: ADDED, but the post-install check could not reach the site yet: its site map entry is still reaching this edge (read it above). The site stays and was not judged. Re-run the check in a minute: ${tokenFile ? `SPIKE_TOKEN="$(cat ${shq(tokenFile)})" deploy/doctor --check ${shq(`https://${cfg.hostname}`)}` : 'the site token was not saved (no --token-file), so the check cannot be rerun by hand'}. Exit status 3.`);
    return { exitCode: 3, result: r, summary, check };
  }
  if (!check.ok) {
    const how = tokenFile
      ? `fix the cause, then run: SPIKE_TOKEN="$(cat ${shq(tokenFile)})" deploy/doctor --check ${shq(`https://${cfg.hostname}`)}`
      : `the site token was not saved (no --token-file), so the check cannot be rerun by hand; fix the cause, or remove the site and add it again with --token-file <new file>`;
    err(`site add ${r.name}: ADDED, but the post-install check FAILED (read it above). The site stays; ${how}`);
    return { exitCode: 1, result: r, summary, check };
  }
  return { exitCode: 0, result: r, summary, check };
}

// The entry point. The bin (bin/shell.mjs) calls this directly; it never relies on the isMain guard below (#1733 T2).
export async function main(argv = process.argv.slice(2), processEnv = process.env, io = {}) {
  const parsed = parseArgs(argv);
  if (parsed.noFlagNote) (io.err || console.error)(NO_FLAG_NOTE);
  let env = processEnv;
  // pagefeather#2004: the release bundle is fetched and verified against the pin before ANY Cloudflare call (the account
  // lookup is one). add --kind a does it whenever A_BUNDLE_DIR is unset. update does not know the kind until it reads the
  // registry (one read), so it fetches in updateCommand, after that read and before every write.
  let fetched;
  if (parsed.cmd === 'add' && parsed.kind === 'a' && !env.A_BUNDLE_DIR) {
    fetched = await fetchReleaseBundle({ env });
  }
  // Before any API call: a reference-deployment site belongs to deploy/wfp/site (#294).
  if (parsed.cmd !== 'hostname') {
    const refusal = operatorSiteRefusal(parsed.cmd, parsed.name, env);
    if (refusal) throw refused(parsed.cmd === 'list' ? `${refusal} To make a SaaS zone, run: pagefeather edge setup --edge cloudflare-wfp --zone-name <zone>.` : refusal);
  }
  // #1777: the account is CLOUDFLARE_ACCOUNT_ID, else the one account the token sees (as `site add` does, #1745).
  const acct = await resolveAccount(env);
  if (acct.stop) throw stopped(acct);
  if (acct.derived) console.error(`derived: CLOUDFLARE_ACCOUNT_ID=${acct.value} (the only account this token sees)`);
  const ctx = { acct: acct.value, token: env.CLOUDFLARE_API_TOKEN };
  // TM-NP1209-24: where this will write, before the first write. The site host name is bound first (#1781: read from the SaaS zone,
  // a reads-only step), so the block shows the real hostname; each command binds again (the bound name is kept, no second log line).
  // `add` prints after its preflight, which binds the host and finds the site map id.
  const effective = (e) => printEffective(ctx, parsed, e, { hostname: parsed.name && e.WP_HOSTNAME ? siteHostname(parsed.name, e) : null });
  if (parsed.cmd === 'hostname') { if (parsed.sub === 'add') { env = await withBoundHost(ctx, parsed.name, env); await effective(env); } await hostnameCommand(ctx, parsed, env); return; }
  if (parsed.cmd === 'remove') { env = await withBoundHost(ctx, parsed.name, env); await effective(env); await removeCommand(ctx, parsed, env); return; }
  if (parsed.cmd === 'update') { env = await withBoundHost(ctx, parsed.name, env); await effective(env); const u = await updateCommand(ctx, parsed, env); if ((u.check && !u.check.ok) || u.versionsOk === false) process.exitCode = 1; return; }
  if (parsed.cmd === 'list') {
    const map = await resolveSiteMap(ctx, env);
    if (map.stop) throw stopped(map);
    const hosts = await listSites(ctx, { kvId: map.value });
    const names = [...new Set(hosts)].sort();
    const out = io.out ?? console.log;
    if (io.json) {
      for (const name of names) out(name);
    } else out(JSON.stringify(names));
    return;
  }
  // #1777: every missing setting is found, and every refusal made, before the first thing is created (#1776).
  env = (await preflightAdd(ctx, parsed, env, { bundle: fetched })).env;
  if (parsed.kind === 'a') {
    const k = await resolveCliKindA(ctx, parsed, env);
    parsed.provider = k.provider;
    parsed.placement = k.placement;
    parsed.databaseHost = k.databaseHost;
  }
  await effective(env); // #1722, #1766
  parsed.adminFile ??= `${parsed.name}.admin.json`;
  const { exitCode } = await addCommand(ctx, parsed, env, { fetched });
  if (exitCode) process.exitCode = exitCode;
}

// Run as `node deploy/provision/cli.mjs`. A real-path compare, so a spaced or symlinked path still runs (#1733 T2).
if (isMain(import.meta.url)) {
  main().catch((e) => { console.error('error:', scrubError(e, process.env)); process.exit(e.exitCode || 1); });
}
