// `pagefeather worker add|remove|update|preview|list|doctor` (pagefeather#2230, epic #1751, design #2183): one site as its OWN Worker on the
// caller's account. No dispatch namespace, no site map, no clone, no child process (so no token ever reaches a child, ernst T1 to T3).
//
// WORKER OWNERSHIP LIVES ON THE ACCOUNT (#2183 question 3). The ownership record is a Worker tag, `pagefeather-standalone`,
// written in the upload metadata and READ BACK before add returns. It is read from the Worker's SETTINGS (GET .../scripts/{name}/settings,
// the `tags` field) and written with PATCH .../settings. The plain-script `.../tags` route is not in the published API (it exists only
// under dispatch namespaces), so this module never calls it. `remove` and `update` act only on a Worker whose tag list is
// read, at that moment, and holds the mark. No local file decides anything. A bare name is never enough (ernst R1).
//
// The gates (threat model #1751 c7625351166, gates comment #2230 c7625373171), each with a test that turns red when the check is removed
// (tests/package/standalone-test.mjs, tests/package/mutations-test.mjs):
//   R6  the name rule runs in parseArgs, before the first request, for every verb.
//   R2  add refuses unless the account answers "absent" for the name, from the Worker list AND the settings read; add reads it again right before the script PUT. An answer that is
//       not a clean absence (a 5xx, a disagreement, an unmarked or a marked Worker) is a refusal, never a write.
//   R1  remove and update read the tags first; no mark, no write and no delete.
//   R4  on b-dosql the database is the Worker's Durable Object. remove refuses without --delete-data (and --confirm <name>) and names them.
//   R3  the ids of the bucket and the KV namespace come from the Worker's own bindings, and each is proven (the name Pagefeather
//       made for this site, and no other script binds it) before it is deleted. Anything not proven is left and reported.
//   R5  one account id per run: CLOUDFLARE_ACCOUNT_ID and ACCOUNT_ID must agree.
//   R7  the order is: every read and proof, the Worker delete, a read back, then the data. A piece not read back gone is reported
//       with its id and the exit code is 3.
//   P1-P3  approach A: the plan probe is the first write of add, before any bucket, namespace or script (port of
//       deploy/lib/plan-check.sh, #2197). Only an HTTP 200 with success is Paid; only a 4xx with code 100328 is Free.
//   O1-O4  approach A, one command (pagefeather#1747): with --planetscale (explicit; #2301 requires --hyperdrive or --planetscale), add runs `onboard planetscale` (its own preflight, #1742) AFTER
//       the plan probe and BEFORE the first create, so a Workers Free account never gets a billed PlanetScale database and then a refusal.
//       After the install, the post-install check (#1723, site-check.mjs) judges the site as operator and as visitor; a red check exits 1
//       and a site not yet reachable exits 3. The site URL and the way to log in are printed last. No sample store is loaded (it is a
//       maintainer fixture, #2173): --sample-store is refused by name.
//
// MEASURED 2026-12-11 (free test account, raw curl, strummer, pagefeather#2252 comment 7628074561): a settings read of a missing Worker is 404 code
// 10007; result.tags is an array; a settings PATCH of only tags changes nothing else but makes a new version and deployment; every read and the
// ?tags= filter flap for ~2 minutes after an upload or a PATCH; DELETE of a Worker with a Durable Object class succeeds without force unless
// another Worker binds the class (403 code 10064). NOT measured: a Paid account, GET /workers/subdomain.
// Node builtins and the package's own modules only. main(argv, env, io) returns the exit code: 0 done, 2 refused, 3 something left
// behind. Any other failure throws, for the bin's one exit door to scrub.
import { randomBytes, randomInt } from 'node:crypto';
import { openSync, writeSync, writeFileSync, closeSync, linkSync, readdirSync, unlinkSync, readFileSync, fstatSync, statSync, lstatSync, existsSync, accessSync, fsyncSync, realpathSync, constants as fsConstants } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { cfFetch, opError, safeErrCode, NO_CREDENTIAL } from './cf.mjs';
import { resolveAccount } from './preflight.mjs';
import { SITE_NAME_RE, isReservedName, isCallerReservedName, genSecret, humanLines } from './shared.mjs';
import { activeVersionBindings, activeWorkerVersion, namespaceScriptBindings, uploadDispatchAssets, assetsMetadata, ASSETS_BINDING, createR2Bucket, deleteR2Bucket, ensureKVNamespace, enableWorkersDevSubdomain, installWordPress, ensureCacheVersions, versionsAtUpdate, installCacheWarning, buildScriptForm } from './ops.mjs';
import { bDosqlBindings, aBindings, objectCacheAtUpdate, OC_L2_RECORD } from './wp-site-config.mjs';
import { splitLiveBindings, UPDATE_KEEP_BINDINGS } from './provision.mjs';
import { loadModules, openTokenFile, installFinishHint as siteFinishHint } from './cli.mjs';
import { BundleError, fetchReleaseBundle, LOCAL_BUNDLE_NOTICE } from './bundle-fetch.mjs';
import { loadLocalPacks, packsDirFor, emptyZipModules, emptyZipEffect } from './local-packs.mjs';
import { loadLocalStatic, withStaticFiles } from './static-files.mjs';
import { remotePackConfig, applyRemotePackBindings } from './remote-packs.mjs';
import { askUntilReady, checkSite, checkStaticFiles, formatCheck } from './site-check.mjs';
import { providerFromHost, sqlModeOk, sqlModeRefusal } from './provider-caps.mjs';
import { mysqlTransport } from './mysql-transport.mjs';
import { versionsFlagOn } from './hyperdrive-gate.mjs';
import { COMPAT } from './setup.mjs';
import { PLACEMENT_REGION_RE } from './server-config.mjs';
import { pageCacheMetadata } from './ops.mjs';
import { VERSION_ID, inspectWorkerBackup, resourceBindings, restoreWorkerData, rollbackWorker, withRestoreBackup, workerBackup } from './worker-recovery.mjs';
import { withRecoveryMysql } from './recovery-mysql.mjs';
import { overridesSet } from './effective.mjs';
import { decideRemove, NO_FLAG_NOTE } from './remove-rule.mjs';

export const TAG = 'pagefeather-standalone';
export const PROBE_PREFIX = 'pf-plancheck-';
export const PLAN_CPU_MS = 30000; // the cpu_ms deploy/render-conf.sh writes for variant a; a test keeps them equal
export const FREE_CODE = 100328;
export const EXIT_REFUSED = 2;
export const EXIT_INCOMPLETE = 3;
export const READBACK_BOUND_MS = 180000;
const VERSIONS_STATUS_RETRIES = 30;
// Measured 2026-12-11 (free test account, raw curl): after an upload or a settings PATCH, the script, settings and list reads and the
// ?tags= filter flap between present and absent for about 2 minutes. One "absent" is not proof; add needs two, this far apart.
export const ABSENT_GAP_MS = 120000;
const LAG_HINT = 'A write to this Worker in the last 2 minutes (an upload or a settings PATCH) can cause this: the account answers inconsistently for about 2 minutes after a write. Wait 3 minutes and run it again.';
const POLL_MS = 2000;
const HYPERDRIVE_ID_RE = /^[0-9a-f]{32}$/;
// pagefeather#4636: a value from Cloudflare is checked before it is printed. Account and KV namespace ids are 32 hex characters.
const ID32_RE = /^[0-9a-f]{32}$/;
// R2 bucket names: developers.cloudflare.com/r2/buckets/create-buckets/ (read 2026-12-25).
const R2_BUCKET_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
// Worker names: letters, digits and dashes, up to 255 characters (developers.cloudflare.com/workers/wrangler/configuration/,
// read 2026-12-25). The underscore is let through too: the API name pattern of the deployments route accepts it.
const WORKER_NAME_RE = /^[A-Za-z0-9_-]{1,255}$/;
const FLAGS = ['nodejs_compat', 'enable_request_signal']; // as cli.mjs buildCfg
export const mediaBucketFor = (name) => `pf-sa-${name}-media`;
export const ocKvTitleFor = (name) => `pf-sa-${name}-oc`;

export class Refusal extends Error {}
const refuse = (m) => { throw new Refusal(m); };
// One error style: a refusal reads `error: <reason>`; the usage text is not an error line and stays as it is.
export const refusalLine = (m) => (/^usage:/.test(m) ? m : `error: ${m}`);

export const USAGE = 'usage: pagefeather worker add <name>   (built-in SQLite with a saved site token)\n'
  + '       pagefeather worker add --kind wp|a <name> [--hyperdrive <id> --placement <aws|gcp|azure>:<region>|none | --planetscale] [--site-token-out <new file>] [--admin-file <new file>] [--retry-file <path>]\n'
  + '       pagefeather worker update <name> [--placement <aws|gcp|azure>:<region>|none]\n'
  + '       pagefeather worker remove <name> [--keep-data | --delete-data --confirm <name>] [--report <new file>]\n'
  + '       pagefeather worker remove-status <name> --report <file>\n'
  + '       pagefeather worker preview <add|update|remove> [operation arguments] [--json]\n'
  + '       pagefeather worker list\n'
  + '       pagefeather worker status <name>\n'
  + '       pagefeather worker doctor [<name>] [--kind wp|a] [--backup]\n'
  + '       pagefeather worker backup <name> --out <new directory> --writes-paused [--token-file <file>]\n'
  + '       pagefeather worker restore <new name> --from <directory> --keep-source --site-token-out <new file> [--hyperdrive <id> --placement <region|none>]\n'
  + '       pagefeather worker rollback <name> --version <id> --keep-data\n'
  + 'A site is one Worker on your account, marked with the tag pagefeather-standalone. remove and update act only on a marked Worker.\n'
  + 'add saves the site token to ./<name>.token (mode 600), or to the new file --site-token-out names (the old name --token-file still works). Keep it: it is the only copy.\n'
  + 'To finish an interrupted install, repeat the original add with its retry, token and admin files and append --resume.\n'
  + 'A new MySQL site (--kind a, Workers Paid) needs one explicit choice for its database:\n'
  + '  --hyperdrive <id> --placement <aws|gcp|azure>:<region>|none   use a Hyperdrive config you already have (pagefeather onboard external, onboard azure, or by hand)\n'
  + '  --planetscale   add makes a PlanetScale database and the Hyperdrive config first (pagefeather onboard planetscale, with its own checks). A supported option: one Cloudflare bill, but slower (no triggers, so a page runs about twice the queries).\n'
  + '  With neither flag, or both, add exits 2 before it makes anything. It checks the plan (Free is refused before anything is billed), makes the site, runs the post-install check, then prints the site URL and how to log in.\n'
  + 'remove of a --kind wp site needs --delete-data --confirm <name>: its database is inside the Worker and is deleted with it (there is no undo).\n'
  + 'env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID (when the token sees more than one account); BDOSQL_BUNDLE_DIR or A_BUNDLE_DIR for a local bundle.';

export const FREE_TEXT = 'this account is on Workers Free. Approach A (MySQL through Hyperdrive) needs Workers Paid: Cloudflare refuses its Worker upload with code 100328 (CPU limits are not supported for the Free plan), and without that limit PHP stops at the 10 ms CPU limit.\n'
  + 'Nothing was made.\n'
  + 'On Workers Free use:  pagefeather worker add --kind wp <name>   (PHP and the database in one Durable Object, no MySQL)';

// The name goes into API paths: the one rule (shared.mjs) before the first request (ernst R6). Reserved names are refused too.
export function checkName(name) {
  if (name === undefined || name === '') refuse('this command needs a <name>, the name of the site. Nothing was run.');
  if (typeof name !== 'string' || !SITE_NAME_RE.test(name)) refuse(`${JSON.stringify(String(name).slice(0, 40))} is not a valid <name> (lower case letters, digits and hyphens, 1 to 30, no hyphen at either end). Nothing was run.`);
  if (isReservedName(name) || isCallerReservedName(name)) refuse(`<name> ${name} is reserved (an infrastructure, service or demo label). Pick another. Nothing was run.`);
  return name;
}

export function parseArgs(argv) {
  const rest = Array.isArray(argv) ? argv.map(String) : [];
  const preview = rest[0] === 'preview';
  if (preview) rest.shift();
  const verb = rest.shift();
  const verbs = preview ? ['add', 'update', 'remove'] : ['add', 'remove', 'update', 'list', 'status', 'doctor', 'remove-status', 'backup', 'restore', 'rollback'];
  if (!verbs.includes(verb)) refuse(USAGE);
  const o = { verb, preview, json: false, name: '', kind: '', hyperdrive: '', placement: '', deleteData: false, tokenFile: '', adminFile: '', planetscale: false };
  const switches = { backup: ['--writes-paused'], restore: ['--keep-source'], rollback: ['--keep-data'], doctor: ['--backup'] }[verb] || [];
  const fields = { '--token-file': 'tokenFile', '--site-token-out': 'tokenFile', '--out': 'backupOut', '--from': 'backupFrom', '--version': 'version',
    '--kind': 'kind', '--hyperdrive': 'hyperdrive', '--placement': 'placement', '--admin-file': 'adminFile', '--retry-file': 'retryFile', '--report': 'report', '--confirm': 'confirm' };
  const takes = { add: ['--kind', '--hyperdrive', '--placement', '--token-file', '--site-token-out', '--admin-file', '--retry-file'], update: ['--placement'], remove: ['--report', '--confirm'], 'remove-status': ['--report'], list: [], status: [], doctor: ['--kind'], backup: ['--out', '--token-file'],
    restore: ['--from', '--token-file', '--site-token-out', '--hyperdrive', '--placement'], rollback: ['--version'] }[verb];
  let confirmSeen = false;
  for (let i = 0; i < rest.length; i++) {
    let a = rest[i]; let val;
    const eq = a.startsWith('--') ? a.indexOf('=') : -1;
    if (eq > 0) { val = a.slice(eq + 1); a = a.slice(0, eq); }
    if (a === '--json' && preview && val === undefined) o.json = true;
    else if (a === '--resume' && verb === 'add' && val === undefined && !o.resume) o.resume = true;
    else if (switches.includes(a) && val === undefined) o[a] = true;
    else if (a === '--delete-data' && verb === 'remove' && val === undefined) o.deleteData = true;
    else if (a === '--keep-data' && verb === 'remove' && val === undefined) o.keepData = true;
    else if (a === '--planetscale' && verb === 'add' && val === undefined) o.planetscale = true;
    else if (a === '--sample-store' && verb === 'add') refuse('--sample-store is not available through the package: the sample store is a maintainer fixture that a clone cannot fetch (#2173). The command never loads it. Nothing was run.');
    else if (takes.includes(a)) {
      if (a === '--confirm' && confirmSeen) refuse('--confirm is given once. Nothing was run.');
      if (a === '--confirm') confirmSeen = true;
      if (a === '--token-file' && (verb === 'add' || verb === 'restore')) o.tokenFileOldName = true;
      if ((a === '--token-file' || a === '--site-token-out') && o.tokenFileGiven && verb !== 'backup') refuse('give the new site token file once: --site-token-out <new file> (--token-file is its old name). Nothing was run.');
      if (a === '--token-file' || a === '--site-token-out') o.tokenFileGiven = true;
      if (val === undefined) val = rest[++i];
      if (val === undefined || val === '' || String(val).startsWith('--')) refuse(`${a} needs a value.\n${USAGE}`);
      o[fields[a]] = String(val);
    } else if (!a.startsWith('--') && verb !== 'list' && !o.name) o.name = a;
    else refuse(`an argument is not understood (an unknown flag, or a second name).\n${USAGE}`);
  }
  if (verb === 'list') return o;
  if (verb === 'doctor') {
    if (o.name || o['--backup']) checkName(o.name);
    if (o.kind && !['wp', 'a'].includes(o.kind)) refuse('worker doctor --kind must be wp or a');
    return o;
  }
  checkName(o.name);
  if (verb === 'add') {
    if (!o.kind) {
      if (o.hyperdrive || o.planetscale || o.placement) refuse('To use MySQL, add --kind a. Nothing was run.');
      o.kind = 'wp';
    }
    if (o.kind !== 'wp' && o.kind !== 'a') refuse(`add needs --kind wp (b-dosql, Free or Paid) or --kind a (approach A, Paid).\n${USAGE}`);
    // #3037, #3040: every add saves the site token, to <name>.token unless --token-file names another new file. Without it a failed
    // install cannot be finished by hand and the post-install check cannot be rerun, so from here on add always has a token file.
    o.tokenFile ||= `${o.name}.token`;
    if (o.resume && !o.retryFile) refuse('--resume needs the original --retry-file and --token-file. Pass the original --admin-file if you set one.');
    if (o.retryFile) {
      if (o.planetscale) refuse('--retry-file requires an existing Hyperdrive config for kind a. PlanetScale creation has its own recovery.');
      o.retryFile = resolve(o.retryFile);
    }
    o.adminFile = resolve(o.adminFile || `${o.name}.admin.json`); // the admin password goes here, never to stdout or stderr
    if (o.kind === 'a') {
      // #2301: PlanetScale is not the default. Approach A needs ONE explicit choice, made before any request:
      // --hyperdrive <id> (your own config, placement required) or --planetscale (add makes the database, then takes the placement from it).
      if (o.hyperdrive && o.planetscale) refuse(`add --kind a: --hyperdrive and --planetscale are two different choices. Give one. Nothing was run.\n${USAGE}`);
      if (!o.hyperdrive && !o.planetscale) refuse(`add --kind a needs one explicit choice for the database. Nothing was run.\n  --hyperdrive <id>   use a Hyperdrive config you already have (from pagefeather onboard external, onboard azure, or by hand)\n  --planetscale       make a PlanetScale database: one Cloudflare bill, but slower (about twice the queries a page)\n${USAGE}`);
      if (o.hyperdrive) {
        if (!HYPERDRIVE_ID_RE.test(o.hyperdrive)) refuse('add --kind a: --hyperdrive is the Hyperdrive config id (32 hex characters) from `pagefeather onboard`.');
        placementOf(o.placement, 'add --kind a');
      } else if (o.placement) placementOf(o.placement, 'add --kind a');
    } else if (o.hyperdrive || o.placement || o.planetscale) refuse('--hyperdrive, --planetscale and --placement are for --kind a only.');
  }
  // pagefeather#3156: the one remove rule, before any request. A site on MySQL (kind a) keeps its data when no flag is given;
  // a wp site (its database is inside the Worker) is refused later, once its kind is read, unless --delete-data is confirmed.
  if (verb === 'remove') {
    decideRemove({ label: `worker remove ${o.name}`, site: o.name, keep: Boolean(o.keepData), del: o.deleteData, confirm: o.confirm, noFlag: 'keep', warn: () => { o.noFlagNote = true; },
      example: `pagefeather site remove ${o.name} --delete-data --confirm ${o.name}`, refuse });
  }
  if (verb === 'remove-status' && !o.report) refuse('worker remove-status needs the original --report <file>.');
  if (verb === 'backup' && (!o.backupOut || !o['--writes-paused'])) refuse('worker backup requires --out <new directory> and --writes-paused.');
  if (verb === 'restore' && (!o.backupFrom || !o.tokenFile || !o['--keep-source'])) refuse('worker restore requires --from <directory>, --site-token-out <new file> and --keep-source.');
  if (verb === 'rollback' && (!VERSION_ID.test(o.version || '') || !o['--keep-data'])) refuse('worker rollback requires --version <version UUID> and --keep-data.');
  if (preview && o.planetscale) refuse('worker preview add supports SQLite and an existing Hyperdrive config. Use --hyperdrive with an explicit --placement.');
  if (verb === 'update' && o.placement) placementOf(o.placement, 'update');
  return o;
}

function placementOf(p, who) {
  if (p === 'none') return null;
  if (!PLACEMENT_REGION_RE.test(p || '')) refuse(`${who} needs --placement <aws|gcp|azure>:<region> (for example aws:us-east-1), or none: the Worker runs next to its database.`);
  return { mode: 'targeted', region: p };
}

// ---------------------------------------------------------------- the account

const why = (r) => (r.errors && r.errors.length ? r.errors.map((e) => `${e.code} ${e.message}`).join('; ') : `HTTP ${r.status}`);
// pagefeather#4636: the same, on one line and bounded, for a refusal that quotes it.
const whyLine = (r) => oneLine(why(r)).slice(0, 300);
async function call(ctx, method, path, body, idempotent = false) {
  try { return await cfFetch(ctx.token, method, path, { body, fetchImpl: ctx.fetchImpl, idempotent }); }
  catch (e) { return { status: 0, ok: false, result: null, json: null, raw: '', errors: [{ code: 0, message: `the request failed (${safeErrCode(e)})` }] }; }
}
// Follow only pagination parameters from the response. Every request keeps the original account path and filter.
// `noneWhen(r)` (optional) names ONE failed first answer that means "this list is empty" (pagefeather#3208). Every other failure is null.
// `onFail(r, note)` (optional, pagefeather#3214) is told the failed response, or a note for a list that read but did not add up.
export async function listInventory(ctx, path, noneWhen = null, onFail = null) {
  const [base, query] = path.split('?');
  const params = new URLSearchParams(query);
  const seen = new Set();
  const values = [];
  for (;;) {
    const key = params.toString();
    if (seen.has(key) || seen.size >= 1000) { onFail?.(null, 'its pages did not end'); return null; }
    seen.add(key);
    const r = await call(ctx, 'GET', seen.size === 1 ? path : `${base}?${key}`);
    if (seen.size === 1 && !r.ok && noneWhen && noneWhen(r)) return [];
    if (!r.ok || !Array.isArray(r.result)) { onFail?.(r, r.ok ? 'the answer was not a list' : null); return null; }
    values.push(...r.result);
    const info = r.json?.result_info;
    if (!info) return values;
    if (typeof info.cursor === 'string' && info.cursor) {
      params.set('cursor', info.cursor);
      continue;
    }
    const page = Number(params.get('page') || 1);
    if (info.page !== undefined && info.page !== page) { onFail?.(null, 'a page came back out of order'); return null; }
    const morePages = Number.isInteger(info.total_pages)
      ? page < info.total_pages
      : Number.isInteger(info.total_count) && Number.isInteger(info.page) && values.length < info.total_count;
    if (morePages && !Number.isInteger(info.total_pages) && r.result.length === 0) { onFail?.(null, 'a page came back empty before the count was reached'); return null; }
    if (morePages) {
      params.set('page', String(page + 1));
      continue;
    }
    if (Number.isInteger(info.total_count) && values.length !== info.total_count) { onFail?.(null, 'the count did not match the items read'); return null; }
    return values;
  }
}

const isAbsentRead = (r) => r.status === 404 && !!r.json && Array.isArray(r.json.errors) && r.json.errors.some((e) => e?.code === 10007);
// pagefeather#3306: a long wait says so about every 15 s on stderr, so a newcomer can tell a wait from a hang.
export const PROGRESS_MS = 15000;
export async function sleepWithProgress(io, ms, err) {
  for (let left = ms; left > 0;) {
    const step = Math.min(left, PROGRESS_MS);
    await sleepOf(io)(step);
    left -= step;
    if (left > 0) err(`worker add: still waiting, ${Math.ceil(left / 1000)} s left.`);
  }
}
const sleepOf = (io) => io.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
async function poll(io, boundMs, fn) { // true when fn() was true within the bound; fn is read again after each wait
  for (let waited = 0; ; waited += POLL_MS) {
    if (await fn()) return true;
    if (waited >= boundMs) return false;
    await sleepOf(io)(POLL_MS);
  }
}

async function inputs(a, env, io) {
  // R5: one account id per run. Both names are read in the wild; they must agree.
  if (env.ACCOUNT_ID && env.CLOUDFLARE_ACCOUNT_ID && env.ACCOUNT_ID !== env.CLOUDFLARE_ACCOUNT_ID) {
    refuse('CLOUDFLARE_ACCOUNT_ID and ACCOUNT_ID are both set and differ. A run acts on ONE account: unset one of them. Nothing was run.');
  }
  if (!env.CLOUDFLARE_API_TOKEN) refuse(NO_CREDENTIAL);
  const acct = await resolveAccount(env, { fetchImpl: io.fetchImpl });
  if (acct.stop) refuse(acct.stop);
  if (env.ACCOUNT_ID && env.ACCOUNT_ID !== acct.value) refuse('ACCOUNT_ID differs from the account this run resolved. A run acts on ONE account: unset one of them. Nothing was run.');
  return { acct: acct.value, token: env.CLOUDFLARE_API_TOKEN, fetchImpl: io.fetchImpl };
}

// ---------------------------------------------------------------- the ownership record

// 'absent' | 'ours' | 'foreign' | 'unknown'. Absent only when the Worker list omits the name AND the tags read is the 404 of a
// Worker that is not there (code 10007). Any other answer is not absence (ernst R2; the card: absence is unproven).
// The tags of a Worker: GET /accounts/{acct}/workers/scripts/{name}/settings, result.tags (an array of strings), or not readable.
const settingsPath = (ctx, name) => `/accounts/${ctx.acct}/workers/scripts/${name}/settings`;
const tagsOf = (r) => (r.ok && r.result && Array.isArray(r.result.tags) && r.result.tags.every((t) => typeof t === 'string') ? r.result.tags : null);
export async function ownership(ctx, name) {
  const base = `/accounts/${ctx.acct}/workers/scripts`;
  const list = await listInventory(ctx, base);
  const set = await call(ctx, 'GET', settingsPath(ctx, name));
  if (!list) return { state: 'unknown', note: 'the complete Worker list could not be read' };
  const listed = list.some((s) => s && s.id === name);
  if (!listed) {
    if (set.ok) return { state: 'unknown', note: `${name} is not in the Worker list but its settings read answered: the two reads disagree. ${LAG_HINT}` };
    if (isEmptyReservation(set)) return { state: 'unknown', emptyReservation: true, note: 'no deployment reported' };
    return isAbsentRead(set) ? { state: 'absent' } : { state: 'unknown', note: `${name} is not in the Worker list and its settings read did not confirm that (${whyLine(set)})` };
  }
  const tags = tagsOf(set);
  if (!tags) return { state: 'unknown', note: `${name} exists and its tags could not be read from its settings (${whyLine(set)})` };
  // The cross-check: the list filter must agree with the settings read. A filter that answers and disagrees is a refusal; a filter
  // that is not answered does not decide anything (the settings read is the record).
  const filt = await listInventory(ctx, `${base}?tags=${TAG}:yes`);
  if (filt && filt.some((s) => s && s.id === name) !== tags.includes(TAG)) {
    return { state: 'unknown', note: `the settings read and the tag filter of the Worker list disagree about the ${TAG} mark on ${name}. ${LAG_HINT}` };
  }
  return tags.includes(TAG) ? { state: 'ours', tags } : { state: 'foreign', tags, note: `${name} exists and does not carry the ${TAG} mark` };
}
function requireOurs(own, verb, name) {
  if (own.state === 'ours') return;
  refuse(`worker ${verb}: ${own.state === 'absent' ? `no Worker named ${name} on this account` : own.state === 'foreign' ? `the Worker ${name} was not made by pagefeather worker add (it has no ${TAG} mark)` : `the Worker ${name} could not be judged (${own.note})`}. Nothing was changed.`);
}

function resumeCommand(a) {
  const quote = (path) => "'" + String(path).replaceAll("'", "'\\''") + "'";
  const database = a.kind === 'a' ? ` --hyperdrive ${a.hyperdrive} --placement ${a.placement}` : '';
  return `pagefeather worker add --kind ${a.kind} ${a.name}${database} --retry-file ${quote(a.retryFile)} --site-token-out ${quote(a.tokenFile)} --admin-file ${quote(a.adminFile)} --resume`;
}

// R4 keys on the PhpRuntime Durable Object: a Worker that holds one holds its database inside it. A Worker with the class AND a
// Hyperdrive binding is neither kind `add` makes, so it is null (remove and update refuse); it is never read as approach A.
export const kindOf = (bindings) => {
  const wp = bindings.some((b) => b.type === 'durable_object_namespace' && b.class_name === 'PhpRuntime');
  const a = bindings.some((b) => b.type === 'hyperdrive');
  const hasSelector = bindings.some(b => b.name === 'MYSQL_TRANSPORT' || b.name?.startsWith('MYSQL_DIRECT_'));
  if (hasSelector) return !wp && mysqlTransport(bindings) ? 'a' : null;
  return wp && a ? null : wp ? 'wp' : a ? 'a' : null;
};

// ---------------------------------------------------------------- the made list (pagefeather#4326)

// The steps of `site add` that can leave something in the account or on the site. A word goes into io.made BEFORE its
// request is sent, because a lost reply may mean the thing was made. It comes out only when the command has proof that
// nothing is there. The --json envelope of `site add` on cloudflare carries the list as `made` (site-command.mjs).
export const MADE_STEPS = Object.freeze(['probe', 'reservation', 'database', 'bucket', 'kv', 'packs', 'script', 'route', 'install']);
function mayExist(io, ...words) {
  if (io.made) for (const word of words) if (!io.made.includes(word)) io.made.push(word);
}
function isGone(io, word) {
  const at = io.made ? io.made.indexOf(word) : -1;
  if (at >= 0) io.made.splice(at, 1);
}

// ---------------------------------------------------------------- the plan probe (port of deploy/lib/plan-check.sh, #2197)

// { state: 'free' | 'paid' | 'unknown', detail }. The probe Worker is treated as MADE from before the PUT; only code 100328 on a
// 4xx clears that. Whenever it may exist it is deleted and read back 404, or the error names it for a hand delete.
// With a retry file the name holds the nonce of the attempt, so a probe that a killed run left is the one the rerun deletes.
export async function planProbe(ctx, io, say, nonce) {
  const name = `${PROBE_PREFIX}${nonce || randomBytes(6).toString('hex')}`;
  const path = `/accounts/${ctx.acct}/workers/scripts/${name}`;
  const metadata = { main_module: 'worker.mjs', compatibility_date: COMPAT, limits: { cpu_ms: PLAN_CPU_MS } };
  const form = buildScriptForm(metadata, [{ name: 'worker.mjs', content: 'export default { fetch () { return new Response("plan check"); } };\n' }]);
  say(`plan check (#2197): is this account on Workers Paid? One probe upload, ${name}. Workers Free refuses it; on Workers Paid it is made and deleted at once.`);
  let made = true;
  let result;
  mayExist(io, 'probe');
  try {
    const r = await call(ctx, 'PUT', path, form);
    const codes = (r.errors || []).map((e) => e.code);
    if (r.status >= 400 && r.status < 500 && codes.includes(FREE_CODE)) { made = false; result = { state: 'free' }; }
    else if (r.ok && r.status === 200 && r.json && r.json.success === true) result = { state: 'paid' };
    else result = { state: 'unknown', detail: `HTTP ${r.status || 'none'}, Cloudflare error code(s) ${codes.join(',') || 'none'}` };
  } finally {
    if (made) await cleanProbe(ctx, io, name, path);
    isGone(io, 'probe');
  }
  return result;
}
async function cleanProbe(ctx, io, name, path) {
  const hand = `Remove the Worker script ${name} from account ${ctx.acct} by hand before you go on.`;
  const d = await call(ctx, 'DELETE', path);
  if (!(d.ok || d.status === 404)) throw new Error(`plan check: the probe Worker ${name} could NOT be deleted (${why(d)}). ${hand}`);
  const gone = await poll(io, READBACK_BOUND_MS, async () => (await call(ctx, 'GET', path)).status === 404);
  if (!gone) throw new Error(`plan check: the probe Worker ${name} did not read back 404 after the delete. ${hand}`);
}

// ---------------------------------------------------------------- the bundle (the one seam of the build side)

// Both kinds load a local override or the pinned release bundle, with its remote packs when present and its static files
// (pagefeather#4489): a bundle without the static archive is refused, before any write.
const localStatic = (env, prefixes) => loadLocalStatic(packsDirFor(env), prefixes).catch((e) => refuse(`${e.message}. Nothing was made.`));
export async function defaultLoadBundle(kind, env, io) {
  if (kind === 'wp' && env.BDOSQL_BUNDLE_DIR) {
    io.err(LOCAL_BUNDLE_NOTICE.replace('A_BUNDLE_DIR', 'BDOSQL_BUNDLE_DIR'));
    // pagefeather#394: the b-dosql bundle is built with the remote packs ON by default (build-bundle.sh, remote_pack_defaults), so its
    // site.zip and opcache.zip modules are EMPTY and the packs sit in <bundle>/../release (BDOSQL_PACKS_DIR names another folder). A
    // site made without them either answers 503 (empty zips, no packs) or, when the zips ride in the Worker, holds about 44 MiB of
    // bundle in the isolate and is reset between requests (#394, #598). So the packs go up with the Worker, as kind a's do (#2280).
    const packsEnv = { A_BUNDLE_DIR: env.BDOSQL_BUNDLE_DIR, ...(env.BDOSQL_PACKS_DIR ? { A_PACKS_DIR: env.BDOSQL_PACKS_DIR } : {}) };
    const packs = await loadLocalPacks(packsEnv, ['']); // no a. prefix: a folder holding both engines must not give approach A's packs to this site
    if (!packs) {
      const empty = await emptyZipModules(env.BDOSQL_BUNDLE_DIR);
      if (empty.length) refuse(`${env.BDOSQL_BUNDLE_DIR} holds empty pack zips (${empty.join(', ')}), so the bundle is a remote-packs build, but no remote-packs-index.json was found next to it (<bundle>/../release, or BDOSQL_PACKS_DIR). The site ${emptyZipEffect(empty).replace('503', '503 no-assets')}. Point BDOSQL_PACKS_DIR at the release folder of the same build, or rebuild with OPCACHE_REMOTE=0. Nothing was made.`);
    }
    return { mainModule: env.WP_MAIN || 'index.js', modules: await loadModules(env.BDOSQL_BUNDLE_DIR), packs, static: await localStatic(packsEnv, ['']) };
  }
  if (kind === 'a' && env.A_BUNDLE_DIR) {
    io.err(LOCAL_BUNDLE_NOTICE);
    return { mainModule: env.A_MAIN || 'index-a-lean.js', modules: await loadModules(env.A_BUNDLE_DIR), packs: await loadLocalPacks(env), static: await localStatic(env, ['a.', '']) };
  }
  if (kind === 'wp' && (env.WP_MAIN || env.BDOSQL_PACKS_DIR)) {
    refuse('WP_MAIN and BDOSQL_PACKS_DIR require BDOSQL_BUNDLE_DIR. The pinned release supplies its own main module and packs.');
  }
  try {
    const f = await fetchReleaseBundle({ kind, env, fetchImpl: io.bundleFetchImpl || globalThis.fetch, log: io.err, cache: !io.preview });
    return { mainModule: f.mainModule, modules: f.modules, packs: f.packs || null, static: f.static, tag: f.tag };
  } catch (e) {
    if (kind === 'wp' && e instanceof BundleError) refuse(e.message);
    throw e;
  }
}

// ---------------------------------------------------------------- shared pieces

async function lookupSubdomain(ctx) {
  const r = await call(ctx, 'GET', `/accounts/${ctx.acct}/workers/subdomain`);
  const sub = r.ok && r.result && typeof r.result.subdomain === 'string' ? r.result.subdomain : '';
  return { response: r, subdomain: /^[a-z0-9][a-z0-9-]{0,62}$/.test(sub) ? sub : null };
}

async function readSubdomain(ctx) {
  const { response: r, subdomain: sub } = await lookupSubdomain(ctx);
  if (!sub) refuse(`${subdomainFailure(r)} Check the subdomain in the Cloudflare dashboard (Workers and Pages) and run again. Nothing was made.`);
  return sub;
}

// The mark must read back. The upload metadata sets it; if the settings read shows it missing, PATCH the whole tag list (what was
// there plus the mark) and read again. A PATCH that did not keep the mark is an error that names the Worker, never a silent success.
// Bounded polls: right after a script PUT the settings read can answer 10007 for a while (read-after-write lag).
async function ensureMark(ctx, io, name, exports, expected = [TAG]) {
  let last = null;
  const read = async () => { last = await call(ctx, 'GET', settingsPath(ctx, name)); return tagsOf(last); };
  const has = async () => { const t = await read(); return !!t && expected.every((tag) => t.includes(tag)); };
  if (await poll(io, READBACK_BOUND_MS, async () => !!(await read()))) {
    const cur = tagsOf(last);
    if (expected.every((tag) => cur.includes(tag))) return;
    const form = new FormData();
    form.append('settings', new Blob([JSON.stringify({ tags: [...new Set([...cur, ...expected])], exports })], { type: 'application/json' }));
    const patch = await call(ctx, 'PATCH', settingsPath(ctx, name), form);
    if (!patch.ok) throw new Error(`tagWorker(${name}): ${why(patch)}; the Worker is uploaded WITHOUT the ${TAG} mark, so remove and update refuse it. Delete ${name} by hand.`);
    if (await poll(io, READBACK_BOUND_MS, has)) return;
    throw new Error(`tagWorker(${name}): the mark did not read back; the Worker is uploaded WITHOUT it, so remove and update refuse it. Delete ${name} by hand.`);
  }
  throw new Error(`tagWorker(${name}): the tags could not be read back, so it is not known whether the Worker carries the mark. Run worker list; delete ${name} by hand if it is not listed.`);
}

// #2280: the remote packs of a kind a bundle, as cli.mjs does for the dispatch path: remotePackConfig, then the assets upload session
// on the account script, then the ASSETS binding and OPCACHE_REMOTE / SITE_REMOTE. A bundle with no packs gets none of it.
const packConfigOf = (kind, bundle, env) => (kind === 'a' || kind === 'wp' ? withStaticFiles(remotePackConfig(env, bundle.packs, Refusal), bundle.static) : null); // wp too since pagefeather#394
// pagefeather#4489: one stylesheet, one script and one image of the site. env.CI and the clock as for the post-install check.
const checkStatic = (origin, samples, env, io) => checkStaticFiles({
  origin, samples, waitMs: io.checkWaitMs ?? 90000, log: io.err, sleep: sleepOf(io),
  ...(io.checkFetch ? { fetchImpl: io.checkFetch, retryMs: 0 } : {}),
});
async function applyPacks(ctx, name, remote, metadata, io, err) {
  if (!remote || !remote.assets) return;
  const packs = remote.assets.files.filter((f) => f.path.startsWith('/_pf/')).length;
  const rest = remote.assets.files.length - packs;
  err(`worker ${name}: uploading ${packs} remote pack file(s) (/_pf/)${rest ? ` and ${rest} static file(s)` : ''} as Worker assets.`);
  const assets = await uploadDispatchAssets(ctx, { name, ...remote.assets });
  metadata.assets = assetsMetadata(assets);
  metadata.bindings = [...applyRemotePackBindings(metadata.bindings.filter((b) => !(b && b.type === 'assets' && b.name === 'ASSETS')), remote), ASSETS_BINDING];
}

const secretBindingsOf = (secrets) => Object.entries(secrets).map(([n, text]) => ({ type: 'secret_text', name: n, text }));
const dedupe = (a) => [...new Set(a)];

// ---------------------------------------------------------------- add

// The admin password is never printed (CodeQL: clear-text logging). It goes to a NEW file, mode 600: O_EXCL refuses an existing path,
// O_NOFOLLOW and O_EXCL together refuse a symlink. The file is made and written FIRST, before the first request, so a path that cannot
// be written stops the add before any change it could not report. Keep the file if the install request might have set the password.
export function openAdminFile(path) {
  try { return openSync(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW || 0), 0o600); }
  catch (e) {
    if (e && e.code === 'EEXIST') throw new Refusal(`worker add: --admin-file ${path} already exists. Name a new file; the admin password is never written over an existing one (or through a symlink). Nothing was made.`);
    throw new Refusal(`worker add: --admin-file ${path} could not be created (${(e && e.code) || 'error'}). The admin password has nowhere to go, so nothing was made.`);
  }
}

// O1: the database for a new site (pagefeather#1747): `onboard planetscale` in process, named after the site. It runs its own preflight
// (#1742) before it creates anything. Returns the contract { hyperdrive_id, sql_mode, placement, ps_org, ps_database }. Every pscale call,
// the two creates included, gets the filtered environment pscaleEnv (deploy/onboard/derive.mjs; onboard.mjs since #2248).
// onMade is called by onboard the moment `pscale database create` succeeds, so a later stop can name the database. onboardSkipPreflight: tests only.
async function defaultOnboard({ name, env, acct, token, fetchImpl, log, run, onMade, skipPreflight }) {
  const m = await import('../onboard/onboard.mjs');
  return m.onboard('planetscale', { env, run: run || m.makeRunner(), fetchImpl: fetchImpl || globalThis.fetch, log, acct, token, name, dryRun: false, check: false, onMade, skipPreflight });
}
const printable = (s) => String(s).replace(/[^\x20-\x7e]/g, '');
const dbLeft = (org, db) => `PlanetScale database ${printable(db)}${org ? ` in organization ${printable(org)}` : ''}: it may exist and it BILLS until you delete it (look with: pscale database list${org ? ` --org ${printable(org)}` : ''})`;
// #4514: a set sql_mode goes into the site, so it is checked before anything is made. Empty is allowed (no mode).
function refuseBadSqlMode(a, env) {
  const mode = env.HYPERDRIVE_SQL_MODE;
  if (a.kind === 'a' && mode !== undefined && !sqlModeOk(mode)) refuse(`worker add: ${sqlModeRefusal(mode)}. Nothing was made.`);
}

async function onboardFor(ctx, a, env, io, err, made) {
  err(`worker add: --planetscale was given, so the database is made first (pagefeather onboard planetscale --name ${a.name}): a PlanetScale database billed through Cloudflare.`);
  let named = false; // O1: recorded the moment the create succeeds, not when onboard returns
  const onMade = ({ org, database }) => { named = true; made.push(dbLeft(org, database)); };
  const r = await (io.onboard || defaultOnboard)({ name: a.name, env, acct: ctx.acct, token: ctx.token, fetchImpl: ctx.fetchImpl, log: err, run: io.onboardRun, onMade, skipPreflight: io.onboardSkipPreflight });
  if (!named && r && r.ps_database) { named = true; made.push(dbLeft(r.ps_org, r.ps_database)); }
  if (!r || !HYPERDRIVE_ID_RE.test(String(r.hyperdrive_id))) throw new Error('onboard did not return a Hyperdrive config id (32 hex characters). Nothing was made for the site; look at the account for a config named ' + a.name + '.');
  return r;
}

// A new private file. The exclusive create refuses a name that is there, a link included.
function writeNewFile(path, text) {
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
  } catch (e) {
    try { unlinkSync(path); } catch { /* the next run removes a temporary file, and the guide says what a record is */ }
    throw e;
  } finally { closeSync(fd); }
}

// Errors of a folder that cannot be synced at all. Windows gives EPERM for the sync of a folder.
const NO_FOLDER_SYNC = new Set(['EINVAL', 'ENOTSUP', 'EISDIR', 'EPERM']);
// Errors of a link that mean the folder cannot hold a hard link. libuv is expected to give EISDIR for a hard link on
// exFAT and FAT32 on Windows (not measured). The direct write is exclusive, so it cannot write over a file.
const NO_HARD_LINK = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EISDIR']);

function syncFolder(path) {
  let fd;
  try {
    fd = openSync(dirname(path), fsConstants.O_RDONLY);
    fsyncSync(fd);
  } catch (e) {
    // A folder that the user can write and not read gives EACCES on the open, and an add works there.
    if (!NO_FOLDER_SYNC.has(e.code) && !(e.code === 'EACCES' && fd === undefined)) throw e;
  }
  finally { if (fd !== undefined) closeSync(fd); }
}

// A record of an add is complete or absent (pagefeather#4350): the full text goes to a temporary name in the same folder,
// is synced, and is then linked to the final name. A final name that is there gives EEXIST: nothing is written over.
// A folder that cannot hold a hard link, or a name too long for the suffix, keeps the direct exclusive write.
// durable is false for the lock: it means nothing after the system stops.
const RECORD_TEMP = '.pagefeather-new';
function newRetryRecord(path, value, { temp = `${path}${RECORD_TEMP}`, durable = true } = {}) {
  const text = JSON.stringify(value) + '\n';
  // A final name that is there: the caller of the lock reads the code. Another record is named here (#4464).
  const atFinal = (write) => {
    try { write(); }
    catch (e) {
      if (e.code !== 'EEXIST' || !durable) throw e;
      refuse(`worker add: the record ${path} is already there (EEXIST), so it was not written over. Make sure that only one command uses this retry file, then run again.`);
    }
  };
  let whole = true;
  try { writeNewFile(temp, text); } // a temporary file that a stopped write leaves is removed by the next run
  catch (e) {
    if (e.code === 'EEXIST') refuse(`worker add: the temporary file ${temp} is already there, so ${path} was not written. Make sure that no other command uses this retry file, delete ${temp}, then run again.`);
    if (e.code !== 'ENAMETOOLONG') throw e;
    whole = false;
    atFinal(() => writeNewFile(path, text));
  }
  if (whole) {
    try { linkSync(temp, path); }
    catch (e) {
      // The holder of the lock removes the temporary lock file of a second run (#4464).
      if (e.code === 'ENOENT' && !durable) {
        if (isThere(path)) throw Object.assign(new Error('the lock is there'), { code: 'EEXIST' });
        refuse(`worker add: another run used the lock ${path} while this run made it, and that lock is gone. Run the same command again.`);
      }
      if (e.code === 'ENOENT') refuse(`worker add: another run removed ${temp}, so ${path} was not written. Make sure that only one command uses this retry file, then run again.`);
      atFinal(() => {
        if (!NO_HARD_LINK.has(e.code)) throw e;
        writeNewFile(path, text);
      });
    } finally {
      try { unlinkRetryFile(temp); } catch { /* the record is complete; the next run removes this */ }
    }
  }
  if (!durable) return;
  try { syncFolder(path); }
  catch (e) {
    let removed = true;
    try { unlinkRetryFile(path); } catch { removed = false; }
    refuse(`worker add: the folder of ${path} could not be synced (${e.code}), ${removed
      ? 'so the record was removed.' : `and the record could not be removed. Delete ${path} before the next run.`}`);
  }
}

// The form of a path for the comparison below: the real path of its folder, in lower case. A linked folder, and another
// letter case on a file system that ignores case, name the same file.
function nameKey(file) {
  const path = resolve(file);
  let folder = dirname(path);
  try { folder = realpathSync.native(folder); } catch { /* a folder that is not there has only its text */ }
  return join(folder, basename(path)).toLowerCase();
}

// Whether the admin or the token path is a name that the retry records use. A run removes some of these names, and a
// credential file there could be the only copy of a password.
function usesRetryName(a) {
  if (!a.retryFile) return false;
  const retry = nameKey(a.retryFile);
  const names = ['', '.lock', '.claim', '.upload'].flatMap((suffix) => [retry + suffix, `${retry}${suffix}${RECORD_TEMP}`]);
  return [a.adminFile, a.tokenFile].filter(Boolean).map(nameKey)
    .some((file) => names.includes(file) || (file.startsWith(`${retry}.lock.`) && file.endsWith(RECORD_TEMP)));
}

// What a killed run left under the temporary names. Only called with the retry lock held. A temporary file is never read.
function clearStaleTemps(path) {
  for (const record of [path, `${path}.claim`, `${path}.upload`]) {
    const temp = `${record}${RECORD_TEMP}`;
    let found;
    try { found = lstatSync(temp); }
    catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENAMETOOLONG') continue;
      throw e;
    }
    if (!found.isFile()) refuse(`worker add: ${temp} is a name that the retry records use, and it is not a regular file, so it is not a leftover of a killed run. Move it, then run again.`);
    unlinkRetryFile(temp);
  }
  // The lock is written before it is held, so each run uses its own temporary name for it. Best effort.
  const prefix = `${basename(path)}.lock.`;
  try {
    for (const name of readdirSync(dirname(path))) {
      if (name.startsWith(prefix) && /^\d+\.[0-9a-f]{12}\.pagefeather-new$/.test(name.slice(prefix.length))) {
        unlinkRetryFile(join(dirname(path), name));
      }
    }
  } catch { /* a leftover lock temporary is never read */ }
}

function readPrivateRetryFile(path) {
  const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | fsConstants.O_NOFOLLOW);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || (file.mode & 0o077) || file.size > 1024) refuse('Expected a small private regular retry or credential file.');
    return readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
}

// guide is false for the admin file and the removal report: the section of the guide does not cover them.
function readRetryRecord(path, guide = true) {
  const text = readPrivateRetryFile(path);
  try { return JSON.parse(text); }
  catch {
    refuse(guide
      ? `The record file ${path} is empty or not valid JSON. Its contents were withheld. See "Files of an add that stopped" in docs/guide/operator.md.`
      : `The file ${path} is empty or not valid JSON. Its contents were withheld.`);
  }
}

const retryNonce = /^[a-f0-9]{20}$/;
const retryTagPrefix = 'pagefeather-add-';
const retryNonceOf = (tags) => {
  const found = tags.filter((tag) => tag.startsWith(retryTagPrefix));
  const nonce = found.length === 1 ? found[0].slice(retryTagPrefix.length) : '';
  return retryNonce.test(nonce) ? nonce : null;
};
const retryName = (name, nonce) => nonce ? `${name}-${nonce}` : name;

function unlinkRetryFile(path) {
  try { unlinkSync(path); } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ENAMETOOLONG') throw e; }
}

const retryTarget = (ctx, a) => ({ account: ctx.acct, name: a.name, kind: a.kind, hyperdrive: a.hyperdrive, placement: a.placement });

function checkRetryTarget(ctx, a, state) {
  if (!state || !retryNonce.test(state.nonce) || Object.entries(retryTarget(ctx, a)).some(([name, value]) => state[name] !== value)) {
    refuse(`Retry file ${a.retryFile} belongs to a different site, account or configuration, or could not be verified.`);
  }
}

// A name that is there, a link included. Nothing is read.
function isThere(path) {
  try { lstatSync(path); return true; }
  catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENAMETOOLONG') return false;
    throw e;
  }
}

// A good add removes the retry file first. So a mark without it is what a finished install left (#4459).
function refuseFinished(path, command) {
  if (isThere(path)) return;
  const marks = [`${path}.claim`, `${path}.upload`].filter(isThere);
  if (!marks.length) return;
  const named = marks.join(' and ');
  refuse(`${command}: the retry file ${path} is not there, and ${named} ${marks.length > 1 ? 'are' : 'is'}. An earlier run finished the install and stopped while it removed its records, or the retry file was removed by hand. Do not add with this retry file again. Check whether the site is there. If it is, remove ${named}. If there is no site, keep ${named} and follow "Cancel an empty reservation" in docs/guide/operator.md. Nothing was changed.`);
}

// A run of this attempt uses the credential files that the retry record names (#4461). A record from before
// #3040 may name none: a field that the record does not have is not compared.
function refuseOtherPaths(a, state, command) {
  const recorded = [['adminFile', 'the admin file'], ['tokenFile', 'the token file']].filter(([key]) => state[key] !== undefined);
  if (recorded.some(([key]) => typeof state[key] !== 'string')) {
    refuse(`${command}: the retry file ${a.retryFile} has an invalid credential path. Nothing was changed.`);
  }
  if (recorded.every(([key]) => state[key] === resolve(a[key]))) return;
  const gone = [...new Set(recorded.map(([key]) => dirname(state[key])).filter((folder) => !existsSync(folder)))];
  refuse(`${command}: the retry file ${a.retryFile} records other credential file paths than this run names. It records ${recorded.map(([key, what]) => `${what} ${state[key]}`).join(' and ')}. Run the same command with these paths. A default path depends on the current folder.${gone.length ? ` First make the folder ${gone.join(' and ')}: it is not there.` : ''} Nothing was changed.`);
}

// What an earlier run of this attempt can have left, read from its files. Nothing is written or sent, and it never
// throws. site-command.mjs calls it before anything can stop the run. name is null when the words do not say it.
// With a claim file each run that is not --resume sends the probe again. A run writes the upload marker only after its
// own probe read back gone, and no run sends a probe after that.
export function noteEarlierRun(io, path, name) {
  let record = null; let absent = false;
  try { record = readRetryRecord(path); }
  catch (e) { absent = e.code === 'ENOENT'; } // a record that cannot be read proves nothing: the markers below decide
  if (record && name && record.name !== name) return;
  const [lock, claim, upload] = ['.lock', '.claim', '.upload'].map((suffix) => {
    try { return isThere(`${path}${suffix}`); } catch { return null; }
  });
  if (absent && [lock, claim, upload].every(mark => mark === false)) return;
  // The list always names the KV namespace (#4358): a wp site makes one only with OBJECT_CACHE_L2=on, and no file says
  // whether the earlier run had it. The list may name too much, never too little.
  // Without the retry file, a mark or a lock can be what a finished install left (#4459). Only the upload mark shows
  // that the probe read back gone.
  const done = ['reservation', 'bucket', 'kv', 'packs', 'script', 'route', 'install'];
  if ([lock, claim, upload].includes(null)) mayExist(io, 'probe', ...done);
  else if (upload) mayExist(io, ...done);
  else if (absent) mayExist(io, 'probe', ...done);
  else if (claim) mayExist(io, 'probe', 'reservation', 'bucket', 'kv', 'packs');
  else mayExist(io, 'probe', 'reservation');
}

// What add accepts from a credential file that the retry record names. Preview uses the same function (#4461).
// null: the file is not there. '': an empty file. Another file that is not accepted is refused, never written over.
function attemptFile(path, accepts) {
  const notOurs = () => refuse(`worker add: ${path} is not what this add wrote, and it is not written over. Move it away, then run the same command again.`);
  let text;
  try { text = readPrivateRetryFile(path); }
  catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    if (e instanceof Refusal || e.code === 'ELOOP') notOurs();
    throw e;
  }
  if (text !== '' && !accepts(text)) notOurs();
  return text;
}
const savedAdmin = (name) => (text) => {
  let saved;
  try { saved = JSON.parse(text); } catch { return false; }
  return saved?.user === 'admin' && saved.site === name && ADMIN_PASSWORD.test(saved.password);
};
const savedToken = (text) => SITE_TOKEN.test(text.trim());

// The credential files are on disk before the upload mark is (#4460). The mark stays after a power loss, and the run
// then needs both files. A killed run may not have synced a file that it wrote or left empty.
function syncCredentials(files) {
  let at;
  try {
    for (const file of files) {
      at = file;
      const fd = openSync(file, fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0));
      try {
        if (!fstatSync(fd).isFile()) throw Object.assign(new Error('not a file'), { code: 'not a regular file' });
        fsyncSync(fd);
      } finally { closeSync(fd); }
    }
    for (const file of files) {
      at = `the folder of ${file}`;
      syncFolder(resolve(file));
    }
  } catch (e) {
    refuse(`worker add: ${at} could not be synced to disk (${e.code || 'error'}), so no upload was sent. Correct the disk or the file, then run the same command again.`);
  }
}

// An empty file is from a stop between its create and its write. It is filled where it is: this run did not make it, so
// this run does not delete it.
function fillEmptyFile(path, text) {
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW);
  try {
    if (fstatSync(fd).size !== 0) refuse(`worker add: ${path} changed while it was read. It is not written over.`);
    writeSync(fd, text);
  } finally { closeSync(fd); }
}

// Exactly what genSecret(16) and genSecret(24) write. Another kind of secret in a recorded path is never taken over.
const ADMIN_PASSWORD = /^[0-9a-f]{32}$/;
const SITE_TOKEN = /^[0-9a-f]{48}$/;

async function withRetryFile(ctx, a, io, fn) {
  if (!a.retryFile) return fn(null);
  const path = a.retryFile;
  const lock = `${path}.lock`, submitted = `${path}.upload`, claim = `${path}.claim`;
  if (usesRetryName(a)) refuse(`worker add: use separate paths for the admin, token and retry files. The retry records use ${path} and names that begin with it.`);
  const lockTemp = `${lock}.${process.pid}.${randomBytes(6).toString('hex')}${RECORD_TEMP}`;
  try { newRetryRecord(lock, { pid: process.pid }, { temp: lockTemp, durable: false }); }
  catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const bare = ![path, claim, submitted].some(isThere);
    refuse(`Retry file ${path} is locked. Check that the recorded process has stopped before clearing ${lock}.${bare ? ' No record file is beside the lock: its run stopped before it made anything, or after it finished and removed its records, or the retry file was removed by hand. Check whether the site exists before you clear the lock.' : ''} For an empty lock file, see "Files of an add that stopped" in docs/guide/operator.md.`);
  }
  try {
    clearStaleTemps(path);
    refuseFinished(path, 'worker add'); // first: the refusals below name a step that this state cannot take
    let marker;
    try { marker = readRetryRecord(submitted); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    let state; let earlier = true;
    const target = retryTarget(ctx, a);
    try { state = readRetryRecord(path); }
    catch (e) {
      if (e.code !== 'ENOENT') throw e;
      earlier = false;
    }
    if (earlier) {
      checkRetryTarget(ctx, a, state);
      refuseOtherPaths(a, state, 'worker add'); // before the answer for the mark: --resume needs these paths too
    }
    if (marker && !a.resume) refuse(`Retry file ${path} already reached the Worker upload. Run the same worker add command with --resume to inspect and finish a saved install.`);
    if (earlier && !a.resume) { // before any request: a later refusal would come after the plan probe
      for (const [file, accepts, flag] of [[state.adminFile, savedAdmin(a.name), '--admin-file'], [state.tokenFile, savedToken, '--site-token-out']]) {
        if (file && attemptFile(file, accepts) === null) checkFolder(file, flag, 'worker add');
      }
    }
    if (!earlier) {
      if (a.resume) refuse('Resume needs the original retry file. No Worker was changed.');
      // Before the record: it would hold a path that no run can use, and another path is then refused.
      checkFolder(a.adminFile, '--admin-file', 'worker add');
      checkFolder(a.tokenFile, '--site-token-out', 'worker add');
      // The record is written only when neither private file is there. So a later run can trust that a file at a
      // recorded path is from this attempt, and take it over.
      for (const [file, open] of [[a.adminFile, openAdminFile], [a.tokenFile, openTokenFile]]) {
        if (lstatSync(resolve(file), { throwIfNoEntry: false })) open(file); // refuses
      }
      state = { ...target, nonce: randomBytes(10).toString('hex'),
        adminFile: resolve(a.adminFile), tokenFile: resolve(a.tokenFile) };
      newRetryRecord(path, state);
    }

    if (a.resume && (marker?.nonce !== state.nonce || state.adminFile !== resolve(a.adminFile)
        || state.tokenFile !== resolve(a.tokenFile))) {
      refuse('Resume needs the original upload record and credential file paths. No Worker was changed.');
    }
    let workerId;
    try {
      const saved = readRetryRecord(claim);
      if (saved?.nonce !== state.nonce || !HYPERDRIVE_ID_RE.test(saved.id || '')) refuse('The saved Worker reservation could not be verified.');
      workerId = saved.id;
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const code = await fn({
      nonce: state.nonce, workerId,
      // The files of an earlier run of this attempt. null: write a new one.
      heldAdmin: () => (earlier && state.adminFile ? attemptFile(state.adminFile, savedAdmin(a.name)) : null),
      heldToken: () => (earlier && state.tokenFile ? attemptFile(state.tokenFile, savedToken) : null),
      reserve: Boolean(state.tokenFile), // a retry record from before #3040 may have no token file: it keeps the path without a reservation
      saveClaim: (id) => newRetryRecord(claim, { id, nonce: state.nonce }),
      beforeUpload: () => {
        syncCredentials([a.adminFile, a.tokenFile]);
        newRetryRecord(submitted, { nonce: state.nonce });
      },
    });
    if (code === 0) {
      // The retry file goes first and the upload mark last (#4459).
      const files = [path, claim, submitted];
      files.push(...files.map((file) => `${file}${RECORD_TEMP}`));
      for (const [index, file] of files.entries()) {
        try { unlinkRetryFile(file); }
        catch {
          io.err(`worker add: the site is installed. Remove these retry files by hand: ${files.slice(index).join(', ')}.`);
          break;
        }
      }
    }
    return code;
  } finally {
    try { unlinkSync(lock); } catch { io.err(`worker add: remove the finished retry lock ${lock} by hand.`); }
  }
}

// The admin password of this add: the one an earlier, killed run of the same attempt saved, or a new one. made says
// that this run made the file with the exclusive create, and only such a file may this run delete.
function adminPasswordFor(a, retry) {
  const held = retry?.heldAdmin() ?? null;
  if (held) return { password: JSON.parse(held).password, made: false };
  const adminPassword = genSecret(16);
  const line = `${JSON.stringify({ user: 'admin', password: adminPassword, site: a.name })}\n`;
  if (held === '') { fillEmptyFile(a.adminFile, line); return { password: adminPassword, made: false }; }
  const fd = openAdminFile(a.adminFile); // a file that is there and was not accepted above is refused here
  try { writeSync(fd, line); }
  catch (e) {
    try { closeSync(fd); } catch { /* closed or never usable */ }
    try { unlinkSync(a.adminFile); } catch { /* it is gone */ }
    throw new Refusal(`worker add: the admin password could not be written to ${a.adminFile} (${(e && e.code) || 'error'}). Nothing was made.`);
  }
  closeSync(fd);
  return { password: adminPassword, made: true };
}

async function addCmd(ctx, a, env, io) {
  if (a.resume) return withRetryFile(ctx, a, io, (retry) => resumeInstall(ctx, a, env, io, retry));
  let installStarted = false;
  let ours = false; // this run made the admin file, so a refusal may remove it
  const onInstallStart = () => { installStarted = true; };
  try {
    return await withRetryFile(ctx, a, io, (retry) => {
      const admin = adminPasswordFor(a, retry);
      ours = admin.made;
      return addRun(ctx, a, env, io, admin, retry, onInstallStart);
    });
  } catch (e) {
    if (installStarted) io.err(`worker add: keep ${a.adminFile}; the saved attempt or WordPress may need that password.`);
    else if (ours) { try { unlinkSync(a.adminFile); } catch { /* it is gone */ } }
    throw e;
  }
}

function requireClaim(worker, retry, id = retry.workerId) {
  if (!worker || !HYPERDRIVE_ID_RE.test(worker.id || '') || (id && worker.id !== id) ||
      !Array.isArray(worker.tags) || !worker.tags.includes(retryTagPrefix + retry.nonce)) {
    refuse('The Worker name is reserved by another attempt or the reservation could not be verified.');
  }
  return worker;
}

async function readClaim(ctx, name) {
  // The provider can return other Workers even when a name is supplied.
  // Complete the inventory before using an exact name as an ownership proof.
  const rows = await listInventory(ctx, `/accounts/${ctx.acct}/workers/workers?per_page=100`);
  const matches = rows?.filter((worker) => worker?.name === name);
  if (!matches || matches.length > 1) refuse('Cloudflare could not confirm the exact Worker reservation.');
  return matches[0];
}

// The only settings answer that shows a reserved name with no deployment. "manage add remove" uses it too (pagefeather#4505).
export function isEmptyReservation(settings) {
  return settings.status === 404 && settings.errors.some((e) => e.code === 10222);
}

async function requireEmptyClaim(ctx, a, retry, id) {
  const worker = requireClaim(await readClaim(ctx, a.name), retry, id);
  const settings = await call(ctx, 'GET', settingsPath(ctx, a.name));
  if (!isEmptyReservation(settings)) {
    refuse('Cloudflare could not confirm that the reserved Worker still has no deployment.');
  }
  return worker;
}

// One adoption rule for add and preview (#2898): an R2 bucket or KV namespace that already exists is adopted only by a retry
// attempt, whose names carry its own nonce. Without a retry file, an existing one may hold another site's data, so add refuses.
function refuseAdoption(type, id, exists, retry) {
  if (!exists || retry) return;
  refuse(type === 'r2'
    ? `an R2 bucket named ${id} already exists, so it is not adopted (it may hold another site's files). Delete it if it is yours, or pick another <name>. Nothing else was made.`
    : `a KV namespace titled ${id} already exists, so it is not adopted. Delete it if it is yours, or pick another <name>.`);
}

export function requireAbsent(own, a) {
  if (own.state === 'ours' && a.verb === 'restore') {
    refuse(`worker restore: ${a.name} already exists and is a Pagefeather site. Restore into a new name with worker restore <new name> and the original backup. Nothing was made.`);
  }
  if (own.state !== 'absent') {
    refuse(`worker ${a.verb === 'restore' ? 'restore' : 'add'}: ${own.state === 'ours' ? `${a.name} already exists and is a Pagefeather site (use worker update, or worker remove first)` : own.state === 'foreign' ? `a Worker named ${a.name} already exists and was not made by pagefeather worker add (no ${TAG} mark). It is never overwritten. Pick another <name>` : `the account could not confirm that no Worker named ${a.name} exists (${own.note}). Add never writes on an answer that is not a clean absence`}. Nothing was made.${own.emptyReservation ? ' See "Cancel an empty reservation" in docs/guide/operator.md.' : ''}`);
  }
}

// pagefeather#3201: the object cache default by plan. Workers Free caps KV at 1,000 PUTs and 1,000 DELETEs a day, and the L2 object cache
// spends them, so on Free (or an unknown plan, the safe side of the cap) both switches default OFF. Since pagefeather#2648 the L2
// is off by default on Paid too; only OBJECT_CACHE_L2=on makes an OC_KV namespace. OBJECT_CACHE and OBJECT_CACHE_L2 in the environment win over the default, each on its own; there is no new flag.
const CACHE_SWITCH = /^(on|off)$/;
// pagefeather#3212: the PACK_STORE default by plan, the CLI copy of deploy/deploy.sh's rule (deploy/lib/pack-store.sh; the message below is
// that file's, word for word). Free or an unknown plan: on (the store is what lets WooCommerce activate under the fetch cap of 50, #3196).
// Paid: not sent, as today (off). PACK_STORE in the environment, on or off, always wins. It rides the object cache notice; no new flag.
export function packStoreDefault(state, env = {}) {
  const v = env.PACK_STORE;
  if (v !== undefined && v !== '' && !CACHE_SWITCH.test(v)) refuse(`PACK_STORE must be on, off or unset, not ${v}`);
  if (v === 'on' || v === 'off') return { value: v, note: `PACK_STORE=${v} (from your environment)` };
  if (state === 'paid') return { value: undefined, note: 'PACK_STORE is unchanged (off) on Workers Paid; PACK_STORE=on turns the pack store on and bills its storage' };
  return { value: 'on', note: state === 'free'
    ? 'PACK_STORE defaults on (the pack store lets WooCommerce activate under the Free fetch cap of 50; this does not make Workers Free a place for a store, see docs/guide/limits.md; PACK_STORE=off turns it off)'
    : 'PACK_STORE defaults on because the plan could not be read (the Free side, which can bill a Paid account for the stored packs; PACK_STORE=off turns it off)' };
}
export function objectCacheDefaults(state, env = {}) {
  for (const name of ['OBJECT_CACHE', 'OBJECT_CACHE_L2']) {
    const v = env[name];
    if (v !== undefined && v !== '' && !CACHE_SWITCH.test(v)) refuse(`${name} must be on or off, not ${v}. Nothing was run.`);
  }
  const set = (name) => (env[name] === 'on' || env[name] === 'off' ? env[name] : undefined);
  const paid = state === 'paid';
  const cache = set('OBJECT_CACHE') ?? (paid ? undefined : 'off'); // undefined: the var is not sent, as today
  const l2 = set('OBJECT_CACHE_L2') ?? 'off';
  const chose = (name, value, fromEnv) => (fromEnv ? `${name}=${value} (from your environment)` : `${name}=${value}`);
  const line = `worker add: object cache ${chose('OBJECT_CACHE', cache ?? 'on', set('OBJECT_CACHE') !== undefined)}, ${chose('OBJECT_CACHE_L2', l2, set('OBJECT_CACHE_L2') !== undefined)}. `
    + (state === 'paid' ? 'The plan read is Workers Paid: the persistent object cache (OBJECT_CACHE_L2) is off by default (docs/guide/start-here.md).'
      : state === 'free' ? 'The plan read is Workers Free, whose KV allows 1,000 writes and 1,000 deletes a day and the object cache spends them, so it defaults off here (docs/guide/start-here.md).'
        : 'The plan could not be read, so the object cache defaults off, the safe side of the KV daily cap.');
  const ps = packStoreDefault(state, env);
  return { cache, l2, l2Set: set('OBJECT_CACHE_L2'), packStore: ps.value, line: `${line} ${ps.note}.` };
}

// Applies the switches to a b-dosql binding set: the L2 var and the optional OBJECT_CACHE var. OC_KV is there only with L2 on.
export function applyObjectCache(bindings, { cache, l2, l2Set, packStore }) {
  let out = bindings.filter((b) => !(b.type === 'plain_text' && (b.name === 'OBJECT_CACHE' || b.name === 'OBJECT_CACHE_L2' || b.name === OC_L2_RECORD || b.name === 'PACK_STORE')));
  const vars = [{ type: 'plain_text', name: 'OBJECT_CACHE_L2', text: l2 }];
  if (cache) vars.unshift({ type: 'plain_text', name: 'OBJECT_CACHE', text: cache });
  if (l2Set) vars.push({ type: 'plain_text', name: OC_L2_RECORD, text: l2Set });
  if (packStore) vars.push({ type: 'plain_text', name: 'PACK_STORE', text: packStore }); // #3212
  const at = out.findIndex((b) => b.type !== 'plain_text');
  out.splice(at < 0 ? out.length : at, 0, ...vars);
  return out;
}

async function addRun(ctx, a, env, io, admin, retry, onInstallStart) {
  const adminPassword = admin?.password ?? null; // a restore passes no admin file
  const out = io.out; const err = io.err;
  const nowOf = io.now || Date.now;
  const own = await ownership(ctx, a.name);
  const firstRead = nowOf();
  let claimed = retry?.reserve ? await readClaim(ctx, a.name) : undefined;
  if (claimed) claimed = requireClaim(claimed, retry);
  if (retry?.workerId && !claimed) refuse('The original Worker reservation is missing. No Worker was changed.');
  if (claimed) mayExist(io, 'reservation');
  else if (retry?.reserve) isGone(io, 'reservation'); // the complete list has no reservation, and no saved Worker ID says there was one
  if (!claimed) requireAbsent(own, a);
  refuseBadSqlMode(a, env); // #4514: here, before the first create (a billed database with --planetscale)
  let provider = env.HYPERDRIVE_PROVIDER || undefined;
  if (a.kind === 'a' && a.hyperdrive) {
    // An attached PlanetScale config needs the same Vitess defaults as a new one.
    const { origin } = await readHyperdriveOrigin(ctx, a.hyperdrive);
    if (typeof origin?.host !== 'string' || !origin.host.trim() || (origin.scheme && origin.scheme !== 'mysql')) {
      refuse('Cannot confirm the Hyperdrive MySQL origin. Check the config ID, account and Hyperdrive read access before adding the site.');
    }
    if (providerFromHost(origin.host) === 'planetscale') {
      if (provider && provider !== 'planetscale') refuse('HYPERDRIVE_PROVIDER conflicts with the PlanetScale Hyperdrive origin.');
      provider = 'planetscale';
    }
  }
  if (a.kind === 'a') { // P1: the first WRITE of the command, before any bucket, namespace or script
    const plan = await planProbe(ctx, io, err, retry?.nonce);
    if (plan.state === 'free') refuse(FREE_TEXT);
    if (plan.state !== 'paid') throw new Error(`could not tell Free from Paid: ${plan.detail}. Nothing else was started.`);
  }
  const sub = await readSubdomain(ctx);
  const origin = `https://${a.name}.${sub}.workers.dev`;
  const bundle = await (io.loadBundle || defaultLoadBundle)(a.kind, env, io); // before onboard: a bundle that cannot be had must not cost a database
  const remote = packConfigOf(a.kind, bundle, env); // also before onboard: a refusal must not cost a database
  let ocDefaults = null;
  if (a.kind === 'wp') { // pagefeather#3201: the plan is read before the first create (after the refusals that make no write), as for kind a; Free is allowed here
    objectCacheDefaults('paid', env); // a bad OBJECT_CACHE value is refused before the probe writes anything
    const plan = await planProbe(ctx, io, err, retry?.nonce);
    ocDefaults = objectCacheDefaults(plan.state, env);
    err(ocDefaults.line);
  }
  let onboarded = null; let versionsOn = false;
  const held = retry?.heldToken() ?? null;
  let spike = held?.trim();
  let madeToken = false; // as for the admin file: only a file that this run made may this run delete
  if (!spike) {
    spike = genSecret(24);
    if (held === '') fillEmptyFile(a.tokenFile, `${spike}\n`);
    else {
      const fd = openTokenFile(a.tokenFile); // a file that is there and was not accepted above is refused here
      madeToken = true;
      try { writeSync(fd, `${spike}\n`); } finally { closeSync(fd); }
    }
  }
  const made = [];
  let uploadStarted = false;
  let hyperdriveId = a.hyperdrive; let sqlMode = env.HYPERDRIVE_SQL_MODE; let placementText = a.placement;
  try {
    if (a.kind === 'a' && a.planetscale) { // O2: after the plan probe above, before the first create
      mayExist(io, 'database');
      onboarded = await onboardFor(ctx, a, env, io, err, made);
      hyperdriveId = onboarded.hyperdrive_id; provider = 'planetscale'; sqlMode = onboarded.sql_mode || undefined;
      sqlMode = env.HYPERDRIVE_SQL_MODE ?? sqlMode; // #4514: an explicit mode wins over the onboard one, an empty one too
      if (!placementText) placementText = PLACEMENT_REGION_RE.test(String(onboarded.placement || '')) ? onboarded.placement : 'none';
      made.push(`Hyperdrive config ${hyperdriveId}`);
    }
    if (retry?.reserve) {
      if (!claimed) {
        mayExist(io, 'reservation');
        const created = await call(ctx, 'POST', `/accounts/${ctx.acct}/workers/workers`, {
          name: a.name, tags: [retryTagPrefix + retry.nonce],
        });
        // The reply may be lost after Cloudflare accepts the reservation.
        // Read the exact name and require the attempt tag before making storage.
        claimed = await requireEmptyClaim(ctx, a, retry, created.ok ? created.result?.id : undefined);
      } else {
        await requireEmptyClaim(ctx, a, retry, claimed.id);
      }
      if (!retry.workerId) retry.saveClaim(claimed.id);
      made.push(`reserved Worker ${a.name}`);
    }
    const bucket = retryName(mediaBucketFor(a.name), retry?.nonce);
    mayExist(io, 'bucket');
    const b = await createR2Bucket(ctx, bucket);
    if (b.created !== true && !retry) isGone(io, 'bucket'); // it was there before this run; the refusal below names it
    refuseAdoption('r2', bucket, b.created !== true, retry);
    if (!b.created) {
      const readback = await call(ctx, 'GET', `/accounts/${ctx.acct}/r2/buckets/${bucket}`);
      if (!readback.ok || readback.result?.name !== bucket) refuse(`Retry bucket ${bucket} could not be verified.`);
    }
    made.push(`R2 bucket ${bucket}`);
    let bindings; let placement; let limits;
    if (a.kind === 'wp') {
      bindings = bDosqlBindings({ mediaBucket: bucket, siteOrigin: origin, siteName: a.name, siteTitle: env.SITE_TITLE || undefined, location: env.PHP_LOCATION || 'enam', enable: ocDefaults.l2 === 'on' ? ['object-cache-l2'] : [] });
      // pagefeather#2564: the default b-dosql set binds OC_KV (the object-cache L2) with no id, because an id exists only after the namespace is
      // made. Cloudflare refuses the upload without it (10021). Make the namespace now, as kind a does, and inject its id into the binding by name.
      bindings = applyObjectCache(bindings, ocDefaults);
      if (ocDefaults.l2 === 'on') {
        const title = retryName(ocKvTitleFor(a.name), retry?.nonce);
        mayExist(io, 'kv');
        const kv = await ensureKVNamespace(ctx, title);
        if (kv.created !== true && !retry) isGone(io, 'kv');
        refuseAdoption('kv', title, kv.created !== true, retry);
        made.push(`KV namespace ${title} (${kv.id})`);
        const ocKv = bindings.find((x) => x.type === 'kv_namespace' && x.name === 'OC_KV');
        if (!ocKv) throw new Error('worker add: the b-dosql bindings have no OC_KV kv_namespace binding to inject the namespace id into');
        ocKv.namespace_id = kv.id;
      }
    } else {
      const title = retryName(ocKvTitleFor(a.name), retry?.nonce);
      mayExist(io, 'kv');
      const kv = await ensureKVNamespace(ctx, title);
      if (kv.created !== true && !retry) isGone(io, 'kv');
      refuseAdoption('kv', title, kv.created !== true, retry);
      made.push(`KV namespace ${title} (${kv.id})`);
      bindings = aBindings({ mediaBucket: bucket, hyperdriveId, siteOrigin: origin, siteName: a.name, siteTitle: env.SITE_TITLE || undefined, ocKvNamespaceId: kv.id, provider, hyperdriveSqlMode: sqlMode });
      placement = placementOf(placementText, 'add --kind a');
      versionsOn = versionsFlagOn(bindings);
      limits = { cpu_ms: PLAN_CPU_MS };
    }
    const metadata = {
      ...pageCacheMetadata(), // #2285: both kinds. b-dosql via wrangler has the Workers Cache config, so a standalone wp upload must too
      main_module: bundle.mainModule, compatibility_date: COMPAT, compatibility_flags: FLAGS,
      bindings: [...bindings, ...secretBindingsOf({ WP_SALT: genSecret(), SPIKE_TOKEN: spike })],
      tags: retry ? [TAG, retryTagPrefix + retry.nonce] : [TAG],
    };
    if (a.kind === 'wp') metadata.migrations = { new_tag: 'v1', new_sqlite_classes: ['PhpRuntime'] };
    if (placement) metadata.placement = placement;
    if (limits) metadata.limits = limits;
    // R2: absence is proven only by two "absent" reads at least ABSENT_GAP_MS apart (the account flaps for ~2 minutes after a write
    // and one 404 proves nothing). The second read is right before the write; if the work above took less than the gap, wait it out.
    if (claimed) {
      await requireEmptyClaim(ctx, a, retry, claimed.id);
    } else {
      const wait = ABSENT_GAP_MS - (nowOf() - firstRead);
      if (wait > 0) { err(`worker add: waiting ${Math.ceil(wait / 1000)} s so that "no Worker named ${a.name}" is read twice, ${ABSENT_GAP_MS / 1000} s apart (the account answers inconsistently for about 2 minutes after a write).`); await sleepWithProgress(io, wait, err); }
      const again = await ownership(ctx, a.name);
      if (again.state !== 'absent') refuse(`worker add: a Worker named ${a.name} appeared (or could not be confirmed absent: ${again.state}) while the add was running (${again.note || 'second read'}). It is never overwritten. Pick another <name>.`);
      err(`worker add: ${a.name} read absent twice, ${Math.round((nowOf() - firstRead) / 1000)} s apart.`);
    }
    if (remote?.assets) mayExist(io, 'packs');
    await applyPacks(ctx, a.name, remote, metadata, io, err);
    if (claimed) await requireEmptyClaim(ctx, a, retry, claimed.id);
    retry?.beforeUpload();
    if (retry) onInstallStart(); // the uploaded token and intended password must survive a lost reply.
    uploadStarted = true;
    mayExist(io, 'script');
    const up = await call(ctx, 'PUT', `/accounts/${ctx.acct}/workers/scripts/${a.name}`, buildScriptForm(metadata, bundle.modules));
    if (!up.ok) throw opError('worker add upload', a.name, up);
    made.push(`Worker ${a.name}`);
    if (claimed) {
      requireClaim(await readClaim(ctx, a.name), retry, claimed.id);
      // pagefeather#4692: the only proof of which Worker this add owns. No other path sets it.
      if (io.proven) io.proven.identity = { workerId: claimed.id, nonce: retry.nonce };
    }
    await ensureMark(ctx, io, a.name, metadata.exports, metadata.tags);
    if (!a.recovery || a.kind === 'wp') {
      mayExist(io, 'route');
      await enableWorkersDevSubdomain(ctx, a.name);
    }
  } catch (e) {
    // A token file is removed only when the upload never started: after that it is the only copy of a live site's token (as in site add, #1802).
    if (!uploadStarted && madeToken) { try { unlinkSync(a.tokenFile); } catch { /* it is gone or was never made */ } }
    if (e instanceof Refusal && made.length === 0) throw e;
    const next = claimed && !uploadStarted
      ? ' Rerun the same add command with the original retry file to continue.'
      : claimed
        ? ' Rerun the same command with --resume to check the deployment and finish it.'
        : ` worker remove ${a.name} deletes a marked Worker; the rest by hand.`;
    const left = made.length ? ` Made before the stop: ${made.join(', ')}.${next}` : '';
    if (e instanceof Refusal) throw new Refusal(`${e.message}${left}`);
    e.message = `${e.message}${left}`;
    throw e;
  }
  if (a.recovery) {
    try {
      const site = { name: a.name, origin, kind: a.kind, bucket: mediaBucketFor(a.name) };
      const result = await restoreWorkerData(ctx, a.recovery, site, spike, io, a.mysql);
      if (a.kind === 'a') await enableWorkersDevSubdomain(ctx, a.name);
      if (a.kind === 'a' && versionsOn) {
        const versionTable = await (io.ensureVersions || ensureCacheVersions)({ scriptName: a.name, hostname: new URL(origin).hostname,
          spikeToken: spike, fetchImpl: io.siteFetchImpl || globalThis.fetch, statusRetries: VERSIONS_STATUS_RETRIES, sleep: sleepOf(io), now: io.now });
        if (!versionTable.complete) throw new Error(`The cache versions table did not verify. ${versionTable.reason || ''}`.trim());
      }
      out(JSON.stringify({ name: a.name, url: origin, tokenFile: resolve(a.tokenFile), ...result }, null, 2));
      return 0;
    } catch (e) {
      const disabled = await call(ctx, 'POST', `/accounts/${ctx.acct}/workers/scripts/${a.name}/subdomain`, { enabled: false }, true);
      const cleanup = a.kind === 'a'
        ? `To discard the partial target, run pagefeather worker remove ${a.name}. Check for leftover R2 and KV resources. Use a fresh, empty MySQL database for the next restore. Remove the partial schema separately only after confirming it is safe to discard.`
        : `To discard the partial target and its SQLite data, run pagefeather worker remove ${a.name} --delete-data --confirm ${a.name}. Check for leftover R2 objects.`;
      throw new Error(`Restore to ${a.name} stopped. ${disabled.ok ? 'Cloudflare accepted disabling the workers.dev route.' : 'Check the workers.dev route before using the site.'} Inspect the partial target. ${cleanup} ${e.message}`);
    }
  }
  return finishAdd(a, env, io, { sub, origin, spike, adminPassword, adminMade: admin?.made, versionsOn, onboarded, onInstallStart, statics: bundle.static });
}

async function resumeInstall(ctx, a, env, io, retry) {
  const requireAttempt = async () => {
    if (!retry.workerId) refuse('Resume needs the saved Worker ID. No Worker was changed.');
    const worker = requireClaim(await readClaim(ctx, a.name), retry);
    const own = await ownership(ctx, a.name);
    if (own.emptyReservation && worker.tags.length === 1) {
      refuse('Cloudflare reports no deployment for this reservation. Keep all files and retry --resume after 3 minutes. To abandon an empty reservation, follow docs/guide/operator.md#cancel-an-empty-reservation. No Worker was changed.');
    }
    if (own.state !== 'ours' || !own.tags.includes(retryTagPrefix + retry.nonce)) {
      refuse('Resume could not verify the uploaded Worker belongs to this attempt. No Worker was changed.');
    }
  };
  await requireAttempt();
  const active = await activeWorkerVersion(ctx, a.name, 'worker resume');
  const bucket = retryName(mediaBucketFor(a.name), retry.nonce);
  const kvTitle = retryName(ocKvTitleFor(a.name), retry.nonce);
  const bindings = active.bindings;
  const kv = bindings.find((b) => b.name === 'OC_KV' && b.type === 'kv_namespace');
  // pagefeather#3201: a wp site made on Free has no OC_KV binding by design; kind a always has one
  if (kindOf(bindings) !== a.kind ||
      !bindings.some((b) => b.name === 'MEDIA' && b.type === 'r2_bucket' && b.bucket_name === bucket) ||
      (a.kind === 'a' && !kv?.namespace_id) || (a.kind === 'a' &&
      !bindings.some((b) => b.name === 'HYPERDRIVE' && b.type === 'hyperdrive' && b.id === a.hyperdrive))) {
    refuse('Resume refused because the active Worker bindings do not match the saved target.');
  }
  const media = await call(ctx, 'GET', `/accounts/${ctx.acct}/r2/buckets/${bucket}`);
  const cache = kv ? await call(ctx, 'GET', `/accounts/${ctx.acct}/storage/kv/namespaces/${encodeURIComponent(kv.namespace_id)}`) : { ok: true, result: { title: kvTitle } };
  if (!media.ok || media.result?.name !== bucket || !cache.ok || cache.result?.title !== kvTitle) {
    refuse('Resume could not verify the original media bucket and cache namespace.');
  }
  const admin = readRetryRecord(a.adminFile, false);
  const spike = readPrivateRetryFile(a.tokenFile).trim();
  if (admin?.user !== 'admin' || admin.site !== a.name || typeof admin.password !== 'string' ||
      !/^[A-Za-z0-9_-]{12,128}$/.test(admin.password) || !/^[A-Za-z0-9_-]{16,128}$/.test(spike)) {
    refuse('Resume needs the original private token and admin files.');
  }
  const sub = await readSubdomain(ctx);
  const origin = `https://${a.name}.${sub}.workers.dev`;
  const files = await resumeStatics(a, env, io); // before the last checks: a download takes time
  await requireAttempt();
  if ((await activeWorkerVersion(ctx, a.name, 'worker resume')).id !== active.id) {
    refuse('The active version changed while the retry was being checked. No Worker was changed.');
  }
  mayExist(io, 'route');
  await enableWorkersDevSubdomain(ctx, a.name);
  return finishAdd(a, env, io, { sub, origin, spike, adminPassword: admin.password,
    versionsOn: versionsFlagOn(bindings), onInstallStart: () => {}, ...files });
}

// pagefeather#4537: a resumed run uploads nothing, so it compares the site with the static files of the release of this
// CLI. No file records the release that made the site. A match shows that the site serves these files.
async function resumeStatics(a, env, io) {
  try {
    const bundle = await (io.loadBundle || defaultLoadBundle)(a.kind, env, io);
    if (bundle.static?.samples?.length) return { statics: bundle.static, release: bundle.tag ? `${bundle.tag}, the release of this CLI` : 'your local bundle' };
    return { unchecked: 'the release bundle holds none' };
  } catch (e) {
    return { unchecked: `the release bundle could not be loaded (${String(e?.message).replace(/ ?Nothing was made\.$/, '')})` };
  }
}

// statics: the static files to ask the site for: those this run uploaded, or for a resumed run those of release.
// unchecked: why a resumed run has none. Such a run is not a success.
async function finishAdd(a, env, io, { sub, origin, spike, adminPassword, adminMade, versionsOn, onboarded, onInstallStart, statics, release, unchecked }) {
  const { out, err } = io;
  let installed = null;
  try {
    onInstallStart();
    mayExist(io, 'install');
    installed = await (io.install || installWordPress)({ hostname: `${a.name}.${sub}.workers.dev`, scriptName: a.name, spikeToken: spike, adminPassword, siteName: a.name, title: env.SITE_TITLE || undefined, fetchImpl: io.siteFetchImpl || globalThis.fetch, log: err });
  } catch (e) {
    const hint = a.retryFile ? `Verify and finish the saved install with: ${resumeCommand(a)}`
      : siteFinishHint(a.name, `${a.name}.${sub}.workers.dev`, a.tokenFile);
    throw new Error(`the site ${origin} was made and marked, but the WordPress install did not finish (${e && e.message}). ${hint}`);
  }
  // pagefeather#4024: said here, before any early return below.
  if (installed?.cacheNotDropped) err(`worker add ${a.name}: ${installCacheWarning(installed)}`);
  // pagefeather#2366: an approach-A site with OBJECT_CACHE_VERSIONS=on gets its versions table here, as provision.mjs does (#734). Before this
  // the standalone door never made it, and the check below only WARNed on "no table", so the summary said passed on an Azure site with no table.
  // A failure here is logged, not thrown: the check judges the site next, and with versionsRequired a missing table is red (exit 1).
  if (a.kind === 'a' && versionsOn) {
    try {
      const ocv = await (io.ensureVersions || ensureCacheVersions)({ scriptName: a.name, hostname: `${a.name}.${sub}.workers.dev`,
        spikeToken: spike, fetchImpl: io.siteFetchImpl || globalThis.fetch, statusRetries: VERSIONS_STATUS_RETRIES, sleep: sleepOf(io), now: io.now });
      err(ocv.complete ? `worker add: the object cache versions table is complete${ocv.installed ? ' (installed)' : ''}.` : `worker add: the object cache versions table is NOT complete (${ocv.reason || 'the read-back is not complete'}).`);
    } catch (e) { err(`worker add: the object cache versions table could not be made (${e && e.message}).`); }
  }
  // O3: the post-install check (#1723), approach A only: judge the new site as the operator and as a visitor before calling it done. The site
  // token is the one generated above (in memory; the check sends it only in the x-spike-token header of a request to this site's own origin).
  // pagefeather#2576: "already installed" means the database held WordPress before this run, so the password generated above was never set.
  // The file that holds it is removed (a password that is not the site's must not sit there), and the run ends non-zero below.
  // pagefeather#4501: a login right after the upload waits for a new Worker that is not ready, as the check does.
  const loginWait = { waitMs: io.checkWaitMs ?? 90000, sleep: sleepOf(io), log: err, ...(io.checkFetch ? { retryMs: 0 } : {}) };
  if (a.resume && installed?.already) {
    const login = await verifyAdminLogin({ origin, password: adminPassword, fetchImpl: io.loginFetch || io.checkFetch || globalThis.fetch, ...loginWait });
    if (!login.ok) refuse('WordPress is already installed. Resume could not verify the saved admin login, so the retry and credential files were kept.');
  }
  let already = Boolean(installed && installed.already && !a.resume);
  let login;
  if (already && installed.earlierReplyUncertain) {
    login = await verifyAdminLogin({ origin, password: adminPassword, fetchImpl: io.loginFetch || io.checkFetch || globalThis.fetch, ...loginWait });
    if (login.ok) {
      already = false;
      err('worker add: verified the saved admin login after an uncertain install response.');
    } else if (!login.rejected) {
      err(`worker add ${a.name}: WordPress is installed at ${origin}, but this run could not verify its admin login. Keep ${a.adminFile} until you can verify the password. Exit status ${EXIT_INCOMPLETE}.`);
      return EXIT_INCOMPLETE;
    }
  }
  // #2576: a clean "already" or a rejected login means the original password still applies.
  let fileLeft = false; // the admin file still holds a password that does not work (the removal failed)
  if (already && !adminMade) fileLeft = true; // an earlier run wrote this file: it stays
  else if (already) { try { (io.removeFile || unlinkSync)(a.adminFile); } catch (e) { if (!e || e.code !== 'ENOENT') fileLeft = true; } }
  let check = null;
  if (a.kind === 'a') {
    check = await checkSite({
      origin, token: spike, kind: 'a', versionsOn, versionsRequired: true,
      waitMs: io.checkWaitMs ?? 90000, noSiteWaitMs: io.checkWaitMs ?? 75000, // checkWaitMs: tests only
      staticFiles: statics?.samples, // pagefeather#4489
      withholdFirstFailure: Boolean(env.CI || env.GITHUB_ACTIONS), log: err,
      sleep: sleepOf(io),
      ...(io.checkFetch ? { fetchImpl: io.checkFetch, settleMs: 0, retryMs: 0 } : {}),
    });
    // pagefeather#2576: "passed" also means the admin file's password logs in. Not run when the site was not judged, or was already installed.
    if (!already && !check.pending && !check.notChecked) {
      login ??= await verifyAdminLogin({ origin, password: adminPassword, fetchImpl: io.loginFetch || io.checkFetch || globalThis.fetch, ...loginWait });
      if (!login.ok) check = { ...check, ok: false, results: [...check.results, { level: 'FAIL', text: login.reason }] };
      else check = { ...check, results: [...check.results, { level: 'OK', text: 'admin login: the password in the admin file logs in' }] };
    }
    err(formatCheck(check));
  } else if (statics) { // pagefeather#4489
    check = await checkStatic(origin, statics.samples, env, io);
    err(formatCheck(check));
  }
  const checkState = check === null ? 'not run' : check.ok ? 'passed' : check.pending ? 'pending' : 'failed';
  const addReport = {
    name: a.name, kind: a.kind, url: origin, admin: { user: 'admin', passwordFile: a.adminFile }, ...(already ? { admin: { user: 'admin', passwordFile: fileLeft ? a.adminFile : null }, alreadyInstalled: true, ...(fileLeft ? { adminFileHoldsWrongPassword: true } : {}) } : {}), tokenFile: a.tokenFile,
    ...(installed?.cacheNotDropped ? { cacheWarning: installCacheWarning(installed) } : {}),
    ...(check ? { check: checkState } : {}),
    ...(unchecked ? { staticFiles: 'not checked' } : {}),
    ...(onboarded ? { database: { hyperdriveId: onboarded.hyperdrive_id, provider: 'planetscale', org: onboarded.ps_org || null, name: onboarded.ps_database || null, madeBy: 'worker add' } } : {}),
  };
  out(io.json === false ? humanLines(addReport).join('\n') : JSON.stringify(addReport, null, 2)); // text: a summary; --json: the object (pagefeather#3306)
  // O4: the site URL and the way in, last.
  if (already) {
    err(`worker add ${a.name}: ADDED, but the database already held WordPress. The install changed nothing: the old admin login still applies, and no working password was written (${fileLeft ? `${a.adminFile} ${adminMade ? 'could NOT be removed' : 'is kept, because an earlier run wrote it,'} and holds a password that does NOT work: delete it by hand` : `${a.adminFile} was removed`}). Log in at ${origin}/wp-login.php with the password the database had before. If it is lost, use "Lost your password?" on that page (needs site mail), or reset it in the database. For a clean site, use an empty database. Exit status 1.`);
    return 1;
  }
  err(`Site: ${origin}   Log in at ${origin}/wp-login.php as admin.`);
  err(`The admin password is in ${a.adminFile} (mode 600), not printed. Log in as admin, change it, then delete that file. The site token is in ${a.tokenFile} (mode 600).`);
  if (check && check.pending) {
    err(`worker add ${a.name}: ADDED, but the post-install check could not reach the site yet (read it above). The site stays and was not judged. Run the check again in a minute: ${siteFinishCheck(origin, a.tokenFile)}. Exit status ${EXIT_INCOMPLETE}.`);
    return EXIT_INCOMPLETE;
  }
  if (check && !check.ok) {
    // pagefeather#4537: an update uploads the static files of this release. The next --resume then compares with them.
    const staticFault = check.results.some((r) => r.level === 'FAIL' && r.text.startsWith('static GET '));
    const update = `pagefeather worker update ${a.name}${a.kind === 'a' ? ` --placement ${a.placement || '<aws|gcp|azure>:<region> or none'}` : ''}`;
    if (release && staticFault) err(`worker add ${a.name}: a resumed run compared the site with the static files of ${release}. To repair, run: ${update} (it updates the site to that release and uploads its static files). Then run this add again with --resume.`);
    err(`worker add ${a.name}: ADDED, but the post-install check FAILED (read it above). The site stays; fix the cause, then run: ${a.kind === 'a' ? `${staticFault ? `${update}, then ` : ''}${siteFinishCheck(origin, a.tokenFile)}` : `pagefeather worker update ${a.name}`}. A failed check is exit 1.`);
    return 1;
  }
  if (unchecked) {
    err(`worker add ${a.name}: ADDED, but the static files were NOT checked, because ${unchecked}. Open ${origin} and see that its stylesheets and images load, or run the same command again. Exit status ${EXIT_INCOMPLETE}.`);
    return EXIT_INCOMPLETE;
  }
  return 0;
}
// A Set-Cookie that SETS a wordpress_logged_in_ cookie: a non-empty value, and not already expired (WordPress clears the cookie with an empty
// value, Max-Age=0 or a past Expires, and a failed login can carry that).
function setsLoginCookie(line) {
  const m = /(?:^|[\s,;])wordpress_logged_in_[^=;\s]*=([^;]*)((?:;.*)?)/.exec(String(line));
  if (!m) return false;
  let v = m[1];
  try { v = decodeURIComponent(v); } catch { /* keep the raw value */ }
  if (v.trim() === '') return false;
  const attrs = m[2];
  const age = /;\s*max-age\s*=\s*(-?\d+)/i.exec(attrs);
  if (age && Number(age[1]) <= 0) return false;
  const exp = /;\s*expires\s*=\s*([^;]+)/i.exec(attrs);
  if (exp) { const t = Date.parse(exp[1]); if (Number.isFinite(t) && t <= Date.now()) return false; }
  return true;
}
// pagefeather#2576: log in as admin with the password the admin file holds. Success is a 302 that sets a wordpress_logged_in_ cookie; a wrong
// password answers 200 with the login form and an error. Anything else, or no answer, fails (fail closed). The password goes only to this origin
// and no redirect is followed. The reason never holds the password. waitMs above 0 asks again while a new Worker is not ready
// (pagefeather#4501, notReadyAnswer in site-check.mjs).
export async function verifyAdminLogin({ origin, password, fetchImpl = globalThis.fetch, timeoutMs = 30000, waitMs = 0, retryMs = 3000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {} }) {
  const post = async () => {
    const res = await fetchImpl(`${origin}/wp-login.php`, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: 'wordpress_test_cookie=WP%20Cookie%20check', 'user-agent': 'pagefeather-site-check/1' },
      body: new URLSearchParams({ log: 'admin', pwd: password, 'wp-submit': 'Log In', redirect_to: `${origin}/wp-admin/`, testcookie: '1' }).toString(),
    });
    const text = await res.text();
    return { status: res.status, h: res.headers, text };
  };
  let res;
  try {
    const r = await askUntilReady(post, { label: 'admin login: wp-login.php', budget: { left: waitMs }, retryMs, sleep, log });
    res = { status: r.status, headers: r.h };
  } catch { return { ok: false, reason: 'admin login: no answer from wp-login.php, so the password in the admin file was not proven' }; }
  const cookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie') || ''];
  if (res.status >= 300 && res.status < 400 && cookies.some(setsLoginCookie)) return { ok: true };
  if (res.status !== 200) return { ok: false, reason: `admin login: wp-login.php returned HTTP ${res.status} without confirming the login. The password in the admin file was not proven` };
  return { ok: false, rejected: true, reason: `admin login: wp-login.php did not accept the password in the admin file (HTTP ${res.status}, no login cookie). The admin file is not the site's password` };
}
const siteFinishCheck = (origin, tokenFile) => `SPIKE_TOKEN="$(cat '${String(tokenFile).replace(/'/g, "'\\''")}')" deploy/doctor --check '${origin}' (from a clone of the repository: the npm package does not ship deploy/doctor)`;

// ---------------------------------------------------------------- update

async function readUpdate(ctx, a, env, io) {
  const own0 = await ownership(ctx, a.name);
  requireOurs(own0, 'update', a.name);
  const previous = await activeWorkerVersion(ctx, a.name, 'worker update');
  const live = previous.bindings;
  if (!Array.isArray(live) || live.length === 0) refuse(`worker update: ${a.name} returned no bindings. Refusing to upload, which would drop them. Nothing was uploaded.`);
  const kind = kindOf(live);
  if (kind === 'a' && !mysqlTransport(live)) refuse('worker update: ambiguous MySQL transport. Nothing was uploaded.');
  if (!kind) refuse(`worker update: the kind of ${a.name} could not be told from its bindings. Nothing was uploaded.`);
  let placement;
  if (kind === 'a') {
    if (!a.placement) refuse('worker update of an approach A site needs --placement <aws|gcp|azure>:<region> or none: an upload without it would drop the placement. Nothing was uploaded.');
    placement = placementOf(a.placement, 'update');
  } else if (a.placement) refuse('--placement is for an approach A site only.');
  const oc = kind === 'wp' // pagefeather#2648
    ? objectCacheAtUpdate(live, env, { command: `pagefeather worker update ${a.name}`, fail: (m) => refuse(`worker update: ${m}`) })
    : { bindings: live };
  if (oc.line) io.err(`worker update: ${oc.line}`);
  const { bindings } = splitLiveBindings(oc.bindings);
  const bundle = await (io.loadBundle || defaultLoadBundle)(kind, env, io);
  const remote = packConfigOf(kind, bundle, env);
  return { kind, placement, bindings, bundle, remote, needsKv: oc.needsKv === true, previous };
}

async function updateCmd(ctx, a, env, io) {
  const { kind, placement, bindings, bundle, remote, needsKv, previous } = await readUpdate(ctx, a, env, io);
  const own1 = await ownership(ctx, a.name);
  requireOurs(own1, 'update', a.name); // read again right before the write
  const keepTags = [...new Set([...own1.tags, TAG])]; // an upload replaces the tag list: the user's other tags are sent back
  const metadata = {
    ...pageCacheMetadata(), // #2285: both kinds; an upload replaces the script, so the cache config is sent again
    main_module: bundle.mainModule, compatibility_date: COMPAT, compatibility_flags: FLAGS,
    bindings, keep_bindings: UPDATE_KEEP_BINDINGS, tags: keepTags,
  };
  if (placement) metadata.placement = placement;
  if (kind === 'a') metadata.limits = { cpu_ms: PLAN_CPU_MS };
  let madeKv = null; // the namespace THIS run created: the only one a failure here may delete
  if (needsKv) { // #2648: the title `worker remove` expects, and the adoption rule of add: only a retry-file title is reused.
    const nonce = retryNonceOf(own1.tags);
    const title = retryName(ocKvTitleFor(a.name), nonce);
    const kv = await ensureKVNamespace(ctx, title);
    if (kv.created !== true && !nonce) refuse(`worker update: a KV namespace titled ${title} already exists, so it is not adopted. Delete it if it is yours, then run the update again. Nothing was uploaded.`);
    bindings.find((b) => b.type === 'kv_namespace' && b.name === 'OC_KV').namespace_id = kv.id;
    io.err(`worker update: KV namespace ${title} (${kv.id}) for the object cache.`);
    if (kv.created === true) madeKv = { id: kv.id, title };
  }
  // pagefeather#4868: read the homepage before the upload, so that a later answer can be compared with it.
  const { subdomain } = await lookupSubdomain(ctx);
  const origin = subdomain ? `https://${a.name}.${subdomain}.workers.dev` : null;
  const before = origin ? await readHomepage(freshUrl(origin), io) : null;
  let up;
  let uploadedAt;
  let back = null; // how to go back: { previousVersionId, rollback }
  let sent = false;
  try {
    await applyPacks(ctx, a.name, remote, metadata, io, io.err);
    sent = true;
    up = await call(ctx, 'PUT', `/accounts/${ctx.acct}/workers/scripts/${a.name}`, buildScriptForm(metadata, bundle.modules));
    if (!up.ok) throw opError('worker update upload', a.name, up);
    uploadedAt = (io.now || Date.now)();
  } catch (e) {
    if (sent && !(up?.status >= 400 && up.status < 500)) await rollbackHint(ctx, a.name, previous, needsKv, io); // the upload may have landed
    if (madeKv) await releaseUpdateKv(ctx, a.name, madeKv, up, io);
    throw e;
  }
  back = await rollbackHint(ctx, a.name, previous, needsKv, io); // before anything else can stop the command
  await ensureMark(ctx, io, a.name, metadata.exports, metadata.tags); // an upload that drops the tags would orphan the site from remove
  // pagefeather#4489: the upload replaced the static files, so ask the site for one of each.
  let check = null;
  if (bundle.static) {
    if (origin) {
      check = await checkStatic(origin, bundle.static.samples, env, io);
      io.err(formatCheck(check));
    } else io.err('worker update: the static files were not checked, because the workers.dev subdomain could not be read. Open the site and see that its stylesheets and images load.');
  }
  const home = origin ? await checkHomepage(origin, before, uploadedAt, io) : { state: 'not-checked', status: null };
  // pagefeather#5067: after the homepage check, so the new build has had time to take over.
  let versionsOk = true;
  if (versionsFlagOn(previous.bindings)) {
    versionsOk = await versionsAtUpdate({ command: `worker update ${a.name}`, hostname: origin ? new URL(origin).hostname : `${a.name}.<subdomain>.workers.dev`,
      spikeToken: origin ? env.SPIKE_TOKEN : undefined, err: io.err, ...(io.ensureVersions ? { ensure: io.ensureVersions } : {}),
      fetchImpl: io.siteFetchImpl || globalThis.fetch, sleep: sleepOf(io), now: io.now });
  }
  const failed = home.state === 'failed' || Boolean(check && !check.ok) || !versionsOk;
  const result = failed ? 'failed' : home.state; // passed only when the homepage answered well
  io.out(JSON.stringify({ name: a.name, kind, updated: true, check: result, homepage: { state: home.state, httpStatusBefore: before, httpStatus: home.status }, ...back }, null, 2));
  if (check && !check.ok) {
    io.err(`worker update ${a.name}: UPDATED, but the static file check FAILED (read it above). Run the update again; if it fails again, the site has no working stylesheets, scripts or images.`);
  }
  if (home.state === 'passed') {
    io.err(`worker update ${a.name}: the homepage answered 2xx up to ${HOMEPAGE_MIN_MS / 1000} seconds or more after the upload. The check does not read which build answered, so it cannot prove that the new build did.`);
  }
  if (home.state === 'failed') {
    io.err(`worker update ${a.name}: UPDATED, but the homepage check FAILED: the homepage answered HTTP ${home.status}.`
      + (before >= 500 ? ` It answered HTTP ${before} before the update too, so this check does not show that the update is the cause.` : ''));
  } else if (home.state === 'not-checked') {
    io.err(`worker update ${a.name}: UPDATED, homepage NOT CHECKED (${!origin ? 'the workers.dev subdomain could not be read' : home.status === null ? 'no answer' : `HTTP ${home.status}; a redirect or a sign-in page is not followed`}). Open the site and see that it works.`);
  }
  if (failed) return 1;
  // It answered well before and cannot be confirmed now: incomplete. A site that could not be read before either (workers.dev off, Access) ends 0.
  return home.state === 'not-checked' && before >= 200 && before < 300 ? EXIT_INCOMPLETE : 0;
}

// pagefeather#4868: the version to go back to, on stderr and for the JSON. Only fixed text, the checked name and a UUID are printed.
// The command is left out when `rollback` would refuse it (other resource bindings). No rollback runs by itself.
async function rollbackHint(ctx, name, previous, needsKv, io) {
  const id = VERSION_ID.test(previous.id || '') ? previous.id : null;
  const note = 'A rollback of the code does not roll back the database, and this command took no copy of the database.';
  if (!id) {
    io.err(`worker update: the previous version could not be named, so no rollback command is printed. See the deployments of the Worker ${name} in the Cloudflare dashboard. ${note}`);
    return { previousVersionId: null, rollback: null };
  }
  let other = needsKv;
  if (!other) {
    try {
      const now = await activeWorkerVersion(ctx, name, 'worker update');
      other = now.id !== previous.id && resourceBindings(now.bindings) !== resourceBindings(previous.bindings);
    } catch { /* not known: `rollback` checks the bindings itself */ }
  }
  if (other) {
    io.err(`worker update: the version before this update was ${id}. This update changed the resource bindings, so \`site rollback\` refuses that version and no command is printed. ${note}`);
    return { previousVersionId: id, rollback: null };
  }
  const rollback = `pagefeather site rollback ${name} --version ${id} --keep-data`;
  io.err(`worker update: the version before this update was ${id}. To go back to it, with the same account and token, run:\n  ${rollback}\n${note}`);
  return { previousVersionId: id, rollback };
}

// #2648: a failed update must not leave a namespace that stops the next run. A refused upload (4xx), or none, cannot have bound it: it is
// deleted. After a timeout or a 5xx the upload may have landed, so nothing is deleted: the live bindings are read and the next step is named.
async function releaseUpdateKv(ctx, name, kv, up, io) {
  const what = `KV namespace ${kv.title} (${kv.id}), made by this run`;
  if (!up || (up.status >= 400 && up.status < 500)) {
    const d = await call(ctx, 'DELETE', `/accounts/${ctx.acct}/storage/kv/namespaces/${kv.id}`);
    io.err(d.ok || d.status === 404 ? `worker update: deleted ${what}. Run the update again.`
      : `worker update: ${what}, could not be deleted (HTTP ${d.status}). Delete it, then run the update again.`);
    return;
  }
  let bound = null;
  try { bound = (await activeWorkerVersion(ctx, name, 'worker update')).bindings.some((b) => b.namespace_id === kv.id); } catch { /* unknown */ }
  io.err(bound ? `worker update: the upload failed to report, but the live Worker binds ${what}. It stays.`
    : `worker update: the upload result is unknown, so ${what}, stays. Run the update again. If it says the namespace exists, delete it first.`);
}

// Do not copy provider messages or fetch exceptions into the public report.
function subdomainFailure(r) {
  if (r.status === 401 || r.status === 403) return 'workers.dev subdomain lookup: access denied.';
  if (r.status === 0) return 'workers.dev subdomain lookup failed due to a network error.';
  if (isAbsentRead(r) || (r.ok && (r.result?.subdomain === null || r.result?.subdomain === ''))) return 'This account has no workers.dev subdomain configured.';
  return 'The workers.dev subdomain lookup failed.';
}

// pagefeather#4868: a query that no cache holds, so that the answer comes from the Worker.
const freshUrl = (origin) => `${origin}/?nocache=${randomInt(1e11, 1e12)}`;

export const HOMEPAGE_GOOD = 3; // good answers in a row
// The old version can answer for some time after an upload, so passed needs good answers up to this long after it. Measured
// 2026-12-29 (PR 4889: Workers Free, workers.dev, 12 updates of a warm site): the old build answered up to 72 s after the
// upload, and past 60 s in one update of the 12. That is not a limit that Cloudflare states. The check does not read which
// build answered.
export const HOMEPAGE_MIN_MS = 120000;
export const HOMEPAGE_GAP_MS = 5000;
export const HOMEPAGE_BOUND_MS = 150000;

// { state: passed | failed | not-checked, status }. passed: HOMEPAGE_GOOD answers 2xx in a row, HOMEPAGE_MIN_MS or more after
// the upload. failed: a 5xx among the last answers.
// Anything else (no answer, a redirect, 401, 403, 404) says nothing about the page, so it is not-checked. No redirect is followed.
async function checkHomepage(origin, before, uploadedAt, io) {
  const sleep = io.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = io.now || Date.now;
  const end = now() + HOMEPAGE_BOUND_MS;
  const seen = [];
  const last = () => seen.slice(-HOMEPAGE_GOOD);
  io.err('worker update: checking the homepage.');
  do {
    await sleep(HOMEPAGE_GAP_MS);
    const status = await readHomepage(freshUrl(origin), io);
    seen.push(status);
    if (seen.length >= HOMEPAGE_GOOD && now() - uploadedAt >= HOMEPAGE_MIN_MS && last().every((x) => x >= 200 && x < 300)) return { state: 'passed', status };
    // The same answer as before the upload, when it was neither good nor a 5xx: a site behind Access, or workers.dev off. More reads say no more.
    if (seen.length >= HOMEPAGE_GOOD && now() - uploadedAt >= HOMEPAGE_MIN_MS && !(before >= 200 && before < 300) && !(before >= 500) && last().every((x) => x === before)) break;
  } while (now() < end);
  const bad = last().filter((x) => x >= 500).pop();
  return bad === undefined ? { state: 'not-checked', status: seen.at(-1) } : { state: 'failed', status: bad };
}

async function readHomepage(url, io) {
  try {
    const response = await (io.siteFetchImpl || globalThis.fetch)(url, {
      redirect: 'manual', signal: AbortSignal.timeout(15000),
    });
    await response.body?.cancel();
    return response.status;
  } catch { return null; }
}

// pagefeather#2967: the backup field of `worker status`. It is the record `doctor --backup` reads (inspectWorkerBackup), never a second parser.
// verified (with its time), unrecorded (no record in the site bucket), or unreadable (with the reason). A read that fails never fails status.
async function backupRecord(ctx, name, kind, bindings) {
  const bucket = bindings.find((b) => b.type === 'r2_bucket' && b.name === 'MEDIA')?.bucket_name;
  if (typeof bucket !== 'string' || !bucket) return { state: 'unreadable', reason: 'The active bindings have no MEDIA bucket, so the backup record cannot be read.' };
  try { return (await inspectWorkerBackup(ctx, { name, bucket, kind })).backup; }
  catch { return { state: 'unreadable', reason: 'The backup record could not be read.' }; }
}

async function statusCmd(ctx, a, io) {
  const site = { accountId: ctx.acct, name: a.name };
  const report = (state, details, code) => {
    const body = { state, site, ...details };
    io.out(io.json === false ? humanLines(body).join('\n') : JSON.stringify(body, null, 2)); // text: a summary; --json: the object (pagefeather#3306)
    return code;
  };
  const own = await ownership(ctx, a.name);
  if (own.state === 'absent') {
    io.err(`No site named ${a.name} on this account.`);
    return report('absent', {}, EXIT_REFUSED);
  }
  if (own.state === 'foreign') return report('unowned', {}, EXIT_REFUSED);
  if (own.state !== 'ours') return report('unreadable', { reason: 'Worker ownership could not be verified.' }, EXIT_INCOMPLETE);

  let active;
  try { active = await activeWorkerVersion(ctx, a.name, 'worker status'); }
  catch { return report('unreadable', { reason: 'The active Worker version could not be read.' }, EXIT_INCOMPLETE); }
  const kind = active.bindings.every((b) => typeof b?.type === 'string') ? kindOf(active.bindings) : null;
  if (!kind || (kind === 'a' && !mysqlTransport(active.bindings))) return report('unreadable', { reason: 'The active bindings do not identify a standalone database.' }, EXIT_INCOMPLETE);
  const database = kind === 'wp'
    ? { type: 'durable-object-sqlite', className: 'PhpRuntime',
      namespaceId: active.bindings.find((b) => b.type === 'durable_object_namespace' && b.class_name === 'PhpRuntime').namespace_id || null }
    : mysqlTransport(active.bindings) === 'direct' ? { type: 'mysql-direct', transport: 'direct' }
    : { type: 'mysql-hyperdrive', transport: 'hyperdrive', hyperdriveId: liveHyperdrive(active.bindings, kind) || null };
  const deployment = { id: active.deploymentId, versionId: active.id, createdAt: active.deployedAt };
  const { response, subdomain } = await lookupSubdomain(ctx);
  const url = subdomain ? `https://${a.name}.${subdomain}.workers.dev/` : null;
  const subdomainReason = url ? undefined : subdomainFailure(response);
  const httpStatus = url ? await readHomepage(url, io) : null;
  const health = { check: 'public-homepage', state: subdomainReason ? 'unknown' : httpStatus === null ? 'unreachable' : httpStatus >= 200 && httpStatus < 300 ? 'healthy' : 'unhealthy', httpStatus, ...(subdomainReason ? { reason: subdomainReason } : {}) };
  return report('present', {
    edge: { provider: 'cloudflare', url }, database, deployment, health, backup: await backupRecord(ctx, a.name, kind, active.bindings),
  }, health.state === 'healthy' ? 0 : ['unknown', 'unreachable'].includes(health.state) ? EXIT_INCOMPLETE : 1);
}

// Doctor uses the same account and bundle readers as the write commands. It only contacts the public homepage.
async function doctorCmd(ctx, a, env, io) {
  const subdomain = await readSubdomain(ctx);
  let kind = a.kind || 'wp';
  let site;
  let healthy = true;
  if (a.name) {
    requireOurs(await ownership(ctx, a.name), 'doctor', a.name);
    const version = await activeWorkerVersion(ctx, a.name, 'worker doctor');
    kind = kindOf(version.bindings);
    if (!kind || (a.kind && a.kind !== kind)) refuse('worker doctor: the deployed bindings do not match the requested site kind.');
    const url = `https://${a.name}.${subdomain}.workers.dev/`;
    const homepageStatus = await readHomepage(url, io);
    healthy = homepageStatus >= 200 && homepageStatus < 300;
    io.err('This checks the public homepage only. It does not run the post-install checks for database errors, cache versions or admin login.');
    site = {
      url, version: version.id, homepageStatus,
      checkScope: 'public-homepage', postInstallCheck: 'not-run',
      bindings: version.bindings.map(({ name, type }) => ({ name, type })),
    };
  }
  let bundle;
  try {
    const loaded = await (io.loadBundle || defaultLoadBundle)(kind, env, io);
    bundle = { kind, tag: loaded.tag || null, verified: Boolean(loaded.tag) };
  } catch (e) {
    if (!(e instanceof Refusal || e instanceof BundleError)) throw e;
    io.err(e.message);
    bundle = { kind, verified: false, unavailable: true };
    healthy = false;
  }
  io.out(JSON.stringify({ account: ctx.acct, subdomain, bundle, ...(site && { site }) }, null, 2));
  return healthy ? 0 : 1;
}

// ---------------------------------------------------------------- list

async function listCmd(ctx, io) {
  const base = `/accounts/${ctx.acct}/workers/scripts`;
  const all = await listInventory(ctx, base);
  if (!all) throw new Error('worker list: the complete Worker inventory could not be read');
  const ids = all.map((s) => s && s.id).filter((x) => typeof x === 'string');
  // The settings read of EVERY Worker is the record. The tag filter is a hint only: it is never trusted for what it omits (measured
  // 2026-12-11: it flaps for ~2 minutes after a write), so a disagreement is a note, not a verdict.
  const filtered = await listInventory(ctx, `${base}?tags=${TAG}:yes`);
  const mine = [];
  for (const id of dedupe(ids)) {
    const settings = await call(ctx, 'GET', settingsPath(ctx, encodeURIComponent(id)));
    if (settings.ok && settings.json?.success !== false && settings.result && typeof settings.result === 'object'
        && !Array.isArray(settings.result) && settings.result.tags == null) continue;
    const tags = settings.json?.success === false ? null : tagsOf(settings);
    if (!tags) throw new Error(`worker list: could not read ${id}'s tags from its settings (${why(settings)})`);
    if (tags.includes(TAG)) mine.push(id);
  }
  const human = io.json === false; // text mode: a header and the count on stdout (pagefeather#3306). site list's rebuild reads only rows of the form <name><TAB><wp|a>, so the header is ignored there
  if (human) io.out('NAME\tKIND');
  for (const id of mine) {
    let kind = '?';
    try { kind = kindOf(await activeVersionBindings(ctx, id, 'worker list')) || '?'; } catch { /* the kind column only */ }
    io.out(`${id}\t${kind}`);
  }
  const count = `${ids.length} Worker(s) on the account, ${mine.length} carry the ${TAG} mark (every Worker's settings were read; the tag filter is a hint only).`;
  (human ? io.out : io.err)(count);
  if (filtered) {
    const hint = filtered.map((s) => s && s.id).filter((x) => typeof x === 'string').sort().join();
    if (hint !== [...mine].sort().join()) io.err(`note: the tag filter lists a different set than the settings reads. ${LAG_HINT}`);
  }
  return 0;
}

// ---------------------------------------------------------------- remove

export const R4_TEXT = (name) => `worker remove ${name}: this is a b-dosql site. Its database lives inside the Worker's Durable Object, so removing the Worker DELETES all its content (posts, users, orders). There is no undo. Run it again with --delete-data --confirm ${name} to do that on purpose. Nothing was deleted.`;

// pagefeather#3208: an account without Workers for Platforms answers the dispatch namespaces list with HTTP 403 and Cloudflare code
// 10121 ("You do not have access to dispatch namespaces. You can purchase it within the Cloudflare dashboard", recorded in
// pagefeather#2182; measured again 2026-12-19 on a Free account). No namespace can exist there, so no user Worker can bind the bucket
// or the KV namespace. It must be BOTH the status 403 AND the code 10121: any other 403 code, a 5xx and a network error stay unread.
const NO_WFP_CODE = 10121;
const noDispatchEntitlement = (r) => r.status === 403 && Array.isArray(r.errors) && r.errors.some((e) => e.code === NO_WFP_CODE);

// pagefeather#3214: each unread list is named with its HTTP status, its Cloudflare code and the token permission that would let it be read.
const UNREAD_LISTS = {
  workers: ['the Workers scripts list', 'Workers Scripts Read'],
  namespaces: ['the Workers for Platforms dispatch namespaces list', 'Workers Scripts Read'],
  pages: ['the Pages projects list', 'Pages Read'],
};
// pagefeather#4602: an unread item is what was not read, and how to let it be read. A refusal says both. A resource that another
// fact already keeps says only the first, since the Worker is gone by then and there is nothing to run again.
// Error text from Cloudflare: printable ASCII on one line.
const oneLine = (s) => printable(String(s).replace(/\s+/g, ' '));
// The first three names that can be shown. The others are counted, so a name that cannot be shown is still reported.
const workerList = (ids) => {
  const shown = ids.filter((id) => WORKER_NAME_RE.test(id));
  const parts = shown.slice(0, 3);
  if (shown.length > 3) parts.push(`and ${shown.length - 3} more`);
  const hidden = ids.length - shown.length;
  if (hidden) parts.push(`${parts.length ? 'and ' : ''}${hidden} with a name that cannot be shown`);
  return parts.join(', ');
};
const answerOf = (r) => {
  const codes = Array.isArray(r.errors) ? r.errors.map((e) => e && e.code).filter((c) => c !== undefined && c !== null) : [];
  return `HTTP ${r.status}${codes.length ? `, Cloudflare code ${oneLine(codes.join(', ')).slice(0, 100)}` : ''}${r.status === 0 ? ' (no answer)' : ''}`;
};
const unreadText = (key, r, note) => {
  const [label, grant] = UNREAD_LISTS[key];
  return { what: `${label} could not be read (${r ? answerOf(r) : note})`, fix: `If the token lacks the permission, give it "${grant}" and run again` };
};

// #3799: a static Pages deployment cannot run a Function with an old binding.
// Require the complete history across production and preview, including both
// deployment pointers from the project. A missing flag is not evidence.
// pagefeather#4626: true is proven static. false is "not proven": a row with Functions or no flag, or a deployment pointer that is
// not in the history (a pointer can move between the two reads, so a later run can answer differently). `{ failed }` is a history
// that was not read or whose shape or paging cannot be used.
async function staticPagesHistory(ctx, project) {
  if (typeof project.name !== 'string' || !/^[a-z0-9-]+$/.test(project.name)) return false;
  const path = `/accounts/${ctx.acct}/pages/projects/${project.name}/deployments`;
  const ids = new Set();
  let total, size;
  for (let page = 1; page <= 1000; page++) {
    const r = await call(ctx, 'GET', `${path}?page=${page}&per_page=25`);
    if (!r.ok || r.json?.success !== true) return { failed: answerOf(r) };
    const unusable = { failed: `HTTP ${r.status}, an answer whose list or paging cannot be used` };
    const info = r.json.result_info;
    if (!Array.isArray(r.result) || !r.result.length ||
        info?.page !== page || info.count !== r.result.length || !Number.isSafeInteger(info.total_count) ||
        !Number.isSafeInteger(info.total_pages) || info.total_pages < page || info.cursor) return unusable;
    if (page === 1) {
      total = info.total_count;
      size = info.per_page;
    }
    if (!Number.isSafeInteger(size) || size < 1 || info.per_page !== size || info.total_count !== total ||
        info.total_pages !== Math.ceil(total / size) || info.count !== Math.min(size, total - ids.size)) return unusable;
    for (const row of r.result) {
      if (row?.uses_functions !== false) return false;
      if (typeof row.id !== 'string' || !row.id || ids.has(row.id)) return unusable;
      ids.add(row.id);
    }
    if (page === info.total_pages) {
      if (ids.size !== total) return unusable;
      return [project.latest_deployment, project.canonical_deployment].every((ref) => ref == null || ids.has(ref.id));
    }
    if (ids.size >= total) return unusable;
  }
  return false;
}

// pagefeather#4636: a Pages project name is also a label of <name>.pages.dev, and a DNS label has at most 63 characters.
const PAGES_NAME_SHOWN = 63;

// pagefeather#4602: two kinds of gap, never told apart by their text. `unread` is a read that failed, so a later run can answer
// it: removal refuses before its first delete. `unproven` is a fact that a later run cannot change: removal keeps the resource.
// Every list and script that did read is still looked at, so a binding that was found counts even when another read failed.
async function bindingsOfOthers(ctx, name) {
  const base = `/accounts/${ctx.acct}`;
  const unread = [];
  const unproven = [];
  const bindings = [];
  const failed = (key) => (r, note) => unread.push(unreadText(key, r, note));
  const [workers, namespaces, pages] = await Promise.all([
    listInventory(ctx, `${base}/workers/scripts`, null, failed('workers')),
    listInventory(ctx, `${base}/workers/dispatch/namespaces`, noDispatchEntitlement, failed('namespaces')),
    listInventory(ctx, `${base}/pages/projects?per_page=10`, null, failed('pages')),
  ]);
  const broken = [];
  const split = []; // Workers in a gradual deployment: more permission would not help
  const bare = []; // Workers with an empty deployment list, which is an answer and not a failed read (pagefeather#4636)
  const read = async (fn, script) => {
    try { await fn(); } catch (e) {
      if (e?.gradual && script) split.push(script);
      else if (e?.noDeployment && script) bare.push(script);
      else broken.push(e && e.message ? oneLine(e.message).slice(0, 200) : '');
    }
  };
  for (const worker of workers || []) {
    await read(async () => {
      if (typeof worker?.id !== 'string') throw new Error();
      if (worker.id === name) return;
      const live = await activeVersionBindings(ctx, encodeURIComponent(worker.id), 'worker remove');
      if (!Array.isArray(live)) throw new Error();
      bindings.push(...live);
    }, worker?.id);
  }
  for (const ns of namespaces || []) {
    await read(async () => {
      const nsName = ns?.namespace_name;
      if (typeof nsName !== 'string' || !nsName) throw new Error();
      const encoded = encodeURIComponent(nsName);
      const scripts = await listInventory(ctx, `${base}/workers/dispatch/namespaces/${encoded}/scripts`);
      if (!scripts || (Number.isInteger(ns.script_count) && scripts.length !== ns.script_count)) throw new Error();
      for (const worker of scripts) {
        await read(async () => {
          const id = worker?.id;
          if (typeof id !== 'string' || !id) throw new Error();
          const live = await namespaceScriptBindings(ctx, { ns: encoded, name: encodeURIComponent(id) });
          if (!Array.isArray(live)) throw new Error();
          bindings.push(...live);
        });
      }
    });
  }
  for (const project of pages || []) {
    await read(async () => {
      if (!project?.deployment_configs || typeof project.deployment_configs !== 'object' || Array.isArray(project.deployment_configs)) throw new Error();
      for (const cfg of Object.values(project.deployment_configs)) {
        for (const bucket of Object.values(cfg?.r2_buckets || {})) {
          if (typeof bucket?.name !== 'string') throw new Error();
          bindings.push({ type: 'r2_bucket', bucket_name: bucket.name });
        }
        for (const kv of Object.values(cfg?.kv_namespaces || {})) {
          if (typeof kv?.namespace_id !== 'string') throw new Error();
          bindings.push({ type: 'kv_namespace', namespace_id: kv.namespace_id });
        }
      }
    });
  }
  if (broken.length) {
    const named = [...new Set(broken.filter(Boolean))];
    const more = named.length > 3 ? `, and ${named.length - 3} more` : '';
    unread.push({ what: `a script or project in those lists could not be read${named.length ? ` (${named.slice(0, 3).join(', ')}${more})` : ''}`, fix: 'Give the token Workers Scripts Read and Pages Read, and run again' });
  }
  if (split.length) unread.push({ what: `these Workers are in a gradual deployment (no version at 100%), so what they bind cannot be read: ${workerList(split)}`, fix: 'Finish or roll back the gradual deployment of each, and run again' });
  if (bare.length) unread.push({ what: `these Workers have no deployment, so what they bind cannot be read: ${workerList(bare)}`, fix: 'Check each one first; it can be a Worker that is being made now, so wait and run again. If it is not, deploy it, or delete it only if you own it and do not need it' });
  const lost = [];
  let notStatic = false;
  for (const project of pages || []) {
    if (!project?.latest_deployment && !project?.canonical_deployment) continue;
    const history = await staticPagesHistory(ctx, project);
    if (history === false) { notStatic = true; break; } // nothing later can prove sharing absent
    if (history !== true) lost.push({ name: project.name, got: history.failed });
  }
  if (notStatic) unproven.push('a Pages project has deployments whose history could not be verified as entirely static');
  if (lost.length) {
    const more = lost.length > 3 ? `, and ${lost.length - 3} more` : '';
    unread.push({ what: `the deployment history of these Pages projects could not be read: ${lost.slice(0, 3).map((l) => `${l.name.length <= PAGES_NAME_SHOWN ? l.name : 'a project whose name cannot be shown'} (${l.got})`).join(', ')}${more}`, fix: 'If the token lacks the permission, give it "Pages Read" and run again' });
  }
  return { complete: !unread.length && !unproven.length, bindings, unread, unproven };
}

// pagefeather#4602: wrangler has its own login, which can reach another account with a Worker of the same name, so each printed
// command names the account. In wrangler 4.107.0 an `account_id` in a configuration file wins over the variable.
const onAccount = (acct) => {
  if (typeof acct !== 'string' || !ID32_RE.test(acct)) refuse('worker remove: Nothing was deleted. The Cloudflare account id is not a 32 character hex id, so no command can name the account.');
  return `CLOUDFLARE_ACCOUNT_ID=${acct} wrangler`;
};
const NO_CONFIG = 'in a folder with no Wrangler configuration file (an account_id in such a file wins over CLOUDFLARE_ACCOUNT_ID)';

// Cloudflare refuses to delete a bucket that holds objects
// (developers.cloudflare.com/r2/buckets/delete-buckets/, read 2026-12-25), so the hand step empties it first.
const idShown = (part, id) => typeof id === 'string' && (part === 'R2 bucket' ? R2_BUCKET_RE : ID32_RE).test(id);
const partText = (part, id) => (idShown(part, id) ? `${part} ${id}` : `${part} (its ${part === 'R2 bucket' ? 'name' : 'id'} cannot be shown)`);
// A value that fails its check gets no command.
const handDelete = (part, id, acct) => {
  if (!idShown(part, id)) return part === 'R2 bucket'
    ? `check the buckets on the R2 object storage page of the Cloudflare dashboard of account ${acct}. The bucket name that Cloudflare gave is not a valid R2 bucket name, so no command is printed`
    : `check the namespaces on the Workers KV page of the Cloudflare dashboard of account ${acct}. The id that Cloudflare gave is not 32 hex characters, so no command is printed`;
  return part === 'R2 bucket'
    ? `empty the bucket ${id} (Cloudflare dashboard of account ${acct}: R2 object storage, the bucket, Settings, Empty Bucket; this deletes every object in it, with no undo, and Cloudflare refuses to delete a bucket that holds objects), then run: ${onAccount(acct)} r2 bucket delete ${id}`
    : `run: ${onAccount(acct)} kv namespace delete --namespace-id ${id}`;
};

// Said while the Worker is still there, so "run again" works. A read that fails each time must not trap the operator, so it also
// says how to remove the site by hand, without the proof, and what stays: after the Worker is gone nothing else names it.
// pagefeather#4636: an OC_KV id that is not 32 hex (badId) goes into no request, so the namespace can be neither judged nor deleted
// here, and a later run reads the same id.
const BAD_KV_ID = 'Cloudflare gave an id for the OC_KV namespace that is not 32 hex characters, so this command sends no request for that namespace and cannot remove the site. Running it again cannot change this.';
const BAD_KV_SHARED = 'Another Worker or Pages project binds the same id as OC_KV, so do not delete that namespace.';
function unprovenRemoval({ name, kind, acct, items, live }) {
  const badId = items.some((i) => i.badId);
  const badShared = items.some((i) => i.badShared);
  const judged = items.filter((i) => !i.badId);
  const blocked = judged.filter((i) => i.gaps?.length);
  const stays = judged.filter((i) => i.keep);
  const goes = judged.filter((i) => !i.keep);
  const gaps = [...new Set(blocked.flatMap((i) => i.gaps))];
  // pagefeather#4682: for a bad OC_KV id, the reads of the other bindings that did not succeed. A reason that this text
  // already gives for the bucket is not given again.
  const unsure = items.find((i) => i.badId)?.unsure || [];
  const unsaid = unsure.filter((what) => !gaps.some((g) => g.what === what) && !stays.some((i) => i.keep.includes(what)));
  return [
    `worker remove ${name}: Nothing was deleted.`,
    ...(badId ? [BAD_KV_ID] : []),
    ...(badShared ? [BAD_KV_SHARED] : []),
    ...(unsure.length ? [`It is not known if another Worker or Pages project uses that namespace, ${unsaid.length ? `because: ${unsaid.join('; ')}.` : 'for the reason that this text gives for the R2 bucket.'}`] : []),
    ...(blocked.length ? [`It is not proven that ${blocked.map((i) => partText(i.part, i.id)).join(' and ')} can be deleted, because:`,
      ...gaps.map((g) => (badId ? `  ${g.what}.` : `  ${g.what}. ${g.fix}.`))] : []),
    `${badId ? 'You can remove the site by hand' : 'If the same read fails each time, you can remove the site by hand, without this proof,'} on Cloudflare account ${acct}. First verify yourself that what you delete belongs to this site and that no other Worker or Pages project uses it. Run each wrangler command ${NO_CONFIG}.`,
    ...(badId && !badShared ? [`  Before you delete the Worker, open the Cloudflare dashboard of account ${acct}: Workers & Pages, the Worker ${name}, Settings, Bindings. Write down the namespace that OC_KV is bound to.`] : []),
    `  Delete the Worker${kind === 'wp' ? ' (this DELETES its database with all its content; there is no undo)' : ''}, run: ${onAccount(acct)} delete --name ${name}`,
    ...goes.map((i) => `  Then ${handDelete(i.part, i.id, acct)}`),
    ...(badId && !badShared ? ['  Then, on the Workers KV page of that dashboard, delete exactly the namespace that you wrote down, and only after you checked that no other Worker or Pages project uses it.'] : []),
    ...(stays.length ? ['These are not part of those steps. Note them before the Worker is gone:', ...stays.map((i) => `  ${partText(i.part, i.id)}: ${i.keep}`)] : []),
    ...(kind === 'a' ? [retainedMysql(live, acct)] : []),
  ].join('\n');
}

const removalResourceTypes = { 'R2 bucket': 'r2_bucket', 'KV namespace': 'kv_namespace' };

export function removalResourcePath(ctx, item) {
  // pagefeather#4636: a KV id that is not 32 hex goes into no request.
  if (item.part === 'KV namespace' && !idShown(item.part, item.id)) throw new Error('the KV namespace id is not 32 hex characters, so no request is sent for it');
  const id = encodeURIComponent(item.id);
  return item.part === 'R2 bucket'
    ? `/accounts/${ctx.acct}/r2/buckets/${id}`
    : `/accounts/${ctx.acct}/storage/kv/namespaces/${id}`;
}

async function removeStatus(ctx, a, io) {
  const report = readRetryRecord(resolve(a.report), false);
  if (report?.version !== 1 || report.account !== ctx.acct || report.name !== a.name ||
      !['wp', 'a'].includes(report.kind) || !Array.isArray(report.resources) || report.resources.length > 2 ||
      report.resources.some((item) => !item || !Object.hasOwn(removalResourceTypes, item.part) ||
        typeof item.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(item.id) ||
        (item.part === 'KV namespace' && !idShown(item.part, item.id)) || // pagefeather#4682: no request can be made for it
        typeof item.retained !== 'boolean')) {
    refuse('The removal report is invalid or belongs to another Worker or account.');
  }
  const own = await ownership(ctx, a.name);
  const worker = own.state === 'absent' ? 'absent' : own.state === 'unknown' ? 'unverified' : 'present';
  const others = worker === 'absent' ? await bindingsOfOthers(ctx, a.name) : { bindings: [], complete: false };
  const resources = [];
  for (const item of report.resources) {
    const r = await call(ctx, 'GET', removalResourcePath(ctx, item));
    const state = r.status === 404 ? 'absent' : r.ok ? 'present' : 'unverified';
    const type = removalResourceTypes[item.part];
    const shared = others.bindings.some((b) => b.type === type && (b.bucket_name || b.namespace_id) === item.id);
    const sharing = state === 'present' ? shared ? 'shared' : others.complete ? 'none found' : 'unverified' : null;
    resources.push({ ...item, state, sharing });
  }
  io.out(JSON.stringify({ account: ctx.acct, name: a.name, worker, resources,
    database: report.kind === 'a' ? 'retained' : { present: 'attached to the Worker', absent: 'deleted with the Worker', unverified: 'unverified' }[worker] }, null, 2));
  return worker !== 'absent' || resources.some((item) => item.state === 'unverified' || (!item.retained && item.state !== 'absent'))
    ? EXIT_INCOMPLETE : 0;
}

// A binding identifies a connection, not who owns its database or who else uses it.
// Never build a delete command from the site name, environment or provider output.
function retainedMysql(bindings, acct) {
  const configs = bindings.filter(b => b.type === 'hyperdrive');
  const warning = 'The Hyperdrive config and the MySQL database are retained. A PlanetScale database keeps billing until deleted.';
  const named = configs.filter(b => b.name === 'HYPERDRIVE');
  const id = named[0]?.id;
  if (named.length !== 1 || typeof id !== 'string' || !HYPERDRIVE_ID_RE.test(id)) {
    return warning + ' The binding does not identify one valid Hyperdrive ID. Stop and verify ownership and sharing before cleanup.';
  }
  const distinct = configs.filter(b => b.id !== id);
  return [
    warning,
    ...(configs.some(b => b !== named[0] && b.id === id) ? [
      'Another Hyperdrive binding uses the same config as HYPERDRIVE. Deleting that config affects all bindings that use it. Check all bindings before cleanup.',
    ] : []),
    ...(distinct.length > 0 ? [
      `This Worker has ${distinct.length} other Hyperdrive binding(s). The config and database behind each one are retained too. The steps below are for the binding named HYPERDRIVE only.`,
    ] : []),
    `Bound Hyperdrive ID ${id}. Verify the Cloudflare account, ownership and backups. Stop if shared or uncertain.`,
    'For PlanetScale only, verify the exact organization and database from the original create record and the config origin. Never infer them from the site name.',
    'After the Worker is gone, if retiring these resources, set HD_TO_REMOVE to the verified ID and PS_DATABASE and PS_ORG to the verified names.',
    'Confirm GET /accounts/<account-id>/hyperdrive/configs/<id> returns 200 for the expected config.',
    'For PlanetScale, confirm pscale database show "$PS_DATABASE" --org "$PS_ORG" shows that database.',
    `Run ${onAccount(acct)} hyperdrive delete "$HD_TO_REMOVE" ${NO_CONFIG}, and verify GET /accounts/<account-id>/hyperdrive/configs/<id> returns 404 before continuing.`,
    'For PlanetScale only, run pscale database delete "$PS_DATABASE" --org "$PS_ORG" and confirm interactively.',
    'For PlanetScale, repeat pscale database show "$PS_DATABASE" --org "$PS_ORG" and verify not found. Access errors do not prove deletion.',
  ].join('\n');
}

// pagefeather#4636: an opError (cf.mjs) holds Cloudflare's error text as it came. On the remove path it is made one line and bounded.
// It is done here and not in cf.mjs, so that no other command changes its text.
const cleanError = (e) => { if (e?.errors) e.message = oneLine(e.message).slice(0, 300); return e; };
const removalBindings = (ctx, name) => activeVersionBindings(ctx, name, 'worker remove').catch((e) => { throw cleanError(e); });

export async function readRemoval(ctx, a) {
  const name = a.name;
  onAccount(ctx.acct); // pagefeather#4636: before the first request, because every printed command names the account
  const own = await ownership(ctx, name);
  requireOurs(own, 'remove', name);
  const nonce = retryNonceOf(own.tags);
  const live = await removalBindings(ctx, name);
  const kind = kindOf(live);
  if (!kind) refuse(`worker remove: the kind of ${name} could not be told from its bindings. Nothing was deleted.`);
  if (kind === 'wp' && !a.deleteData) refuse(R4_TEXT(name));
  if (kind === 'a' && a.deleteData) refuse(`worker remove ${name} --delete-data: this command cannot delete MySQL data. Nothing was deleted. To remove only the Worker and its cache, use pagefeather worker remove ${name} --keep-data.\n${retainedMysql(live, ctx.acct)}`);
  // The proofs (R3): ids from the Worker's own bindings, the name Pagefeather made, and no other script binds them.
  const others = await bindingsOfOthers(ctx, name);
  // `own` is a failed read of this resource alone.
  const shared = (pred, own = []) => {
    if (others.bindings.some(pred)) return { keep: 'another script binds it' };
    const gaps = [...others.unread, ...own];
    if (others.unproven.length) return { keep: `another script could not be read, so sharing is not ruled out: ${[...others.unproven, ...gaps.map((g) => g.what)].join('; ')}` };
    return { keep: null, gaps };
  };
  const items = []; // { part, id, keep (why not), gaps (the failed reads, when only they stop the proof) }
  const bucketB = live.find((b) => b.type === 'r2_bucket' && b.name === 'MEDIA');
  if (bucketB && kind === 'wp') {
    const id = bucketB.bucket_name;
    const proof = id !== retryName(mediaBucketFor(name), nonce) ? { keep: `the binding names a bucket that is not the one pagefeather made for this site (${mediaBucketFor(name)})` }
      : shared((b) => b.type === 'r2_bucket' && b.bucket_name === id);
    items.push({ part: 'R2 bucket', id, ...proof });
  } else if (bucketB) items.push({ part: 'R2 bucket', id: bucketB.bucket_name, keep: 'media files are data, kept unless --delete-data (not available for approach A)', info: true });
  const kvB = live.find((b) => b.type === 'kv_namespace' && b.name === 'OC_KV');
  if (kvB && !idShown('KV namespace', kvB.namespace_id)) {
    const id = kvB.namespace_id;
    // pagefeather#4682: a missing id is not the same id as another missing id.
    const badShared = typeof id === 'string' && id !== '' && others.bindings.some((b) => b.type === 'kv_namespace' && b.namespace_id === id);
    const unsure = badShared ? [] : [...others.unproven, ...others.unread.map((g) => g.what)];
    items.push({ part: 'KV namespace', id, badId: true, badShared, unsure }); // pagefeather#4636: refused below, with no request for it
  } else if (kvB) {
    const id = kvB.namespace_id;
    const t = await call(ctx, 'GET', removalResourcePath(ctx, { part: 'KV namespace', id }));
    const title = t.ok ? t.result?.title : undefined;
    const bound = (b) => b.type === 'kv_namespace' && b.namespace_id === id;
    // pagefeather#4626: a title that was not read is a failed read. A 404 and another title are facts.
    const own = t.status !== 404 && typeof title !== 'string' ? [{ what: `the title of KV namespace ${id} could not be read (${answerOf(t)})`, fix: 'If the token lacks the permission, give it "Workers KV Storage Read" or "Workers KV Storage Edit" and run again' }] : [];
    const proof = !own.length && title !== retryName(ocKvTitleFor(name), nonce) ? { keep: `its title is not the one pagefeather made for this site (${ocKvTitleFor(name)}), or the namespace was not found` }
      : shared(bound, own);
    items.push({ part: 'KV namespace', id, ...proof });
  }
  // pagefeather#4602: refused here, before the report file and the first DELETE. After the Worker is gone a second run cannot finish.
  if (items.some((i) => i.badId || i.gaps?.length)) refuse(unprovenRemoval({ name, kind, acct: ctx.acct, items, live }));
  return { kind, live, items, nonce };
}

async function removeCmd(ctx, a, io) {
  const name = a.name;
  const { kind, items, nonce } = await readRemoval(ctx, a);
  // Read the mark again right before the delete: the last read before the first DELETE.
  const latest = await ownership(ctx, name);
  requireOurs(latest, 'remove', name);
  if (nonce && !latest.tags.includes(retryTagPrefix + nonce)) refuse('The Worker retry tag changed during removal. Nothing was deleted.');
  // pagefeather#3206: read the kind again. A Worker replaced or edited since the first read may now hold its database in the Durable Object.
  const again = await removalBindings(ctx, name);
  const kindNow = Array.isArray(again) ? kindOf(again) : null;
  if (kindNow !== kind) refuse(`worker remove: ${name} changed while this command ran. It was kind ${kind}; its bindings now read as ${kindNow ? `kind ${kindNow}` : 'a kind that cannot be told'}. Nothing was deleted. Check the Worker (pagefeather worker status ${name}), then run worker remove again.`);
  if (a.report) {
    try {
      writeNewFile(resolve(a.report), `${JSON.stringify({ version: 1, account: ctx.acct, name, kind,
        resources: items.map(({ part, id, info }) => ({ part, id, retained: Boolean(info) })) })}\n`);
    } catch (e) {
      refuse(`Could not create a new private removal report (${e.code || 'write failed'}). Nothing was deleted.`);
    }
    const quoted = "'" + resolve(a.report).replaceAll("'", "'\\''") + "'";
    io.err(`Inspect this removal later with: pagefeather worker remove-status ${name} --report ${quoted}`);
  }
  // DELETE without force (measured 2026-12-11: it succeeds when no other Worker binds the Durable Object class, so R4 lives only in
  // this code). A 403 with code 10064 means another Worker binds the class: refuse and name it. Force is never sent.
  const del = await call(ctx, 'DELETE', `/accounts/${ctx.acct}/workers/scripts/${name}`);
  if (del.status === 403 && (del.errors || []).some((e) => e.code === 10064)) refuse(`worker remove: Cloudflare refused to delete ${name} (403, code 10064): another Worker binds its Durable Object class (a shared namespace). Deleting it would break that Worker, so this command never forces it. Nothing was deleted. Remove or change the other Worker first.`);
  if (del.status === 404) throw Object.assign(new Error(`worker remove: DELETE for ${name} answered HTTP 404. Its data was NOT touched. Check the Worker before retrying.`), { exitCode: EXIT_INCOMPLETE });
  if (!del.ok) throw cleanError(opError('worker remove', name, del));
  const gone = await poll(io, READBACK_BOUND_MS, async () => (await ownership(ctx, name)).state === 'absent');
  if (!gone) throw Object.assign(new Error(`worker remove: the Worker ${name} did not read back gone after the delete. Its data was NOT touched. Run worker remove again, or delete ${name} by hand.`), { exitCode: EXIT_INCOMPLETE });
  io.out(`deleted the Worker ${name} (read back gone)${kind === 'wp' ? '; its database went with it' : ''}`);
  const left = [];
  for (const it of items) {
    if (it.keep) { left.push({ ...it }); continue; }
    try {
      if (it.part === 'R2 bucket') {
        await deleteR2Bucket(ctx, it.id);
        if (!await poll(io, READBACK_BOUND_MS, async () => (await call(ctx, 'GET', `/accounts/${ctx.acct}/r2/buckets/${it.id}`)).status === 404)) throw new Error('it did not read back gone');
      } else {
        const d = await call(ctx, 'DELETE', removalResourcePath(ctx, it));
        if (!d.ok && d.status !== 404) throw new Error(why(d));
        if (!await poll(io, READBACK_BOUND_MS, async () => (await call(ctx, 'GET', removalResourcePath(ctx, it))).status === 404)) throw new Error('it did not read back gone');
      }
      io.out(`deleted the ${partText(it.part, it.id)} (read back gone)`);
    } catch (e) { left.push({ ...it, keep: `the delete failed (${oneLine((e && e.message) || 'error').slice(0, 300)})` }); }
  }
  for (const l of left) {
    if (l.info) { io.err(`  kept: ${partText(l.part, l.id)}: ${l.keep}`); continue; }
    const where = idShown(l.part, l.id) ? `, ${NO_CONFIG}` : '';
    io.err(`  LEFT BEHIND: ${partText(l.part, l.id)}: ${l.keep}. Verify nothing else uses it, then by hand${where}: ${handDelete(l.part, l.id, ctx.acct)}`);
  }
  if (kind === 'a') {
    const notice = retainedMysql(again, ctx.acct);
    io.err(notice);
    if (io.json) io.out(notice);
  }
  return left.some((l) => !l.info) ? EXIT_INCOMPLETE : 0;
}

// ---------------------------------------------------------------- recovery

async function recoverySite(ctx, a, active) {
  const kind = kindOf(active.bindings);
  const bucket = active.bindings.find((b) => b.type === 'r2_bucket' && b.name === 'MEDIA')?.bucket_name;
  if (!kind || typeof bucket !== 'string' || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)) {
    refuse('Recovery needs a supported standalone database and a readable MEDIA bucket binding.');
  }
  const hyperdrive = active.bindings.find((b) => b.type === 'hyperdrive' && b.name === 'HYPERDRIVE')?.id;
  if (kind === 'a' && !HYPERDRIVE_ID_RE.test(hyperdrive || '')) refuse('Recovery needs the active Hyperdrive configuration ID.');
  const sub = await readSubdomain(ctx);
  return { name: a.name, kind, bucket, hyperdrive, origin: `https://${a.name}.${sub}.workers.dev` };
}

async function recoverCmd(ctx, a, env, io) {
  if (a.verb === 'restore') {
    return withRestoreBackup(a, async (backup) => {
      a.kind = backup.manifest.database.kind;
      a.recovery = backup;
      for (const table of backup.sqlite?.rounded ?? []) {
        (io.err || console.error)(`warning: table ${JSON.stringify(table)}: this backup is older than the exact integer format, and a whole number above 2^53 in it may be rounded. Check the table after the restore.`);
      }
      if (a.kind === 'wp') {
        if (a.hyperdrive || a.placement) refuse('A SQLite backup restores to a new SQLite Worker. Omit --hyperdrive and --placement.');
        return addRun(ctx, a, env, io, null, null, null);
      }
      if (!HYPERDRIVE_ID_RE.test(a.hyperdrive || '')) refuse('A MySQL backup needs an existing empty target --hyperdrive <id>.');
      placementOf(a.placement, 'worker restore');
      return withRecoveryMysql(ctx, a.hyperdrive, env, async (mysql) => {
        await mysql.checkTarget(backup.manifest.database);
        a.mysql = mysql;
        return addRun(ctx, a, env, io, null, null, null);
      });
    });
  }
  const verifyMark = async () => requireOurs(await ownership(ctx, a.name), a.verb, a.name);
  await verifyMark();
  const active = await activeWorkerVersion(ctx, a.name, 'worker recovery');
  if (a.verb === 'rollback') {
    const assertCurrent = async () => {
      await verifyMark();
      if ((await activeWorkerVersion(ctx, a.name, 'worker rollback')).id !== active.id) {
        refuse('The active version changed during rollback checks. Inspect deployments and try again.');
      }
    };
    const readActive = () => poll(io, READBACK_BOUND_MS, async () => {
      try { return (await activeWorkerVersion(ctx, a.name, 'worker rollback')).id === a.version; }
      catch { return false; }
    });
    io.out(JSON.stringify(await rollbackWorker(ctx, a, active, assertCurrent, readActive), null, 2));
    return 0;
  }
  const site = await recoverySite(ctx, a, active);
  if (a['--backup']) {
    io.out(JSON.stringify({ name: a.name, accountId: ctx.acct, ...await inspectWorkerBackup(ctx, site) }, null, 2));
    return 0;
  }
  if (site.kind === 'wp') return workerBackup(ctx, a, site, io);
  return withRecoveryMysql(ctx, site.hyperdrive, env, (mysql) => workerBackup(ctx, a, site, io, mysql));
}

// ---------------------------------------------------------------- read-only preview

// --site-token-out names a file that does not exist yet. A path that exists is refused before any request, and the message names
// the likely mix-up (the Cloudflare token goes in with --cloudflare-token-file). The file is not read: it may hold a secret.
function refuseExistingTokenOut(path) {
  let there = true;
  try { lstatSync(path); } catch (e) { if (e.code === 'ENOENT') there = false; else throw e; }
  if (there) refuse(`--site-token-out ${path} already exists. It names the NEW file that receives the site token, and an existing file is never written over. Name a new file. To give your Cloudflare token, use --cloudflare-token-file or CLOUDFLARE_API_TOKEN. Nothing was run.`);
}

// The folder of a new credential file is there and takes a new file. add and preview use this check.
function checkFolder(path, flag, command) {
  const folder = dirname(resolve(path));
  try {
    if (!statSync(folder).isDirectory()) throw new Error('not a directory');
    accessSync(folder, fsConstants.W_OK | fsConstants.X_OK);
  } catch { refuse(`${command}: the directory for ${flag} must exist and be writable (${folder}). Nothing was changed.`); }
}

function checkNewPath(path, flag) {
  try {
    lstatSync(path);
    refuse(`worker preview: ${flag} already exists. Choose a new file.`);
  } catch (e) {
    if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
  }
  checkFolder(path, flag, 'worker preview');
}

// Reads the retry records the way withRetryFile does (#2928), without taking the lock or writing anything.
function readOptionalRecord(path) {
  try { return readRetryRecord(path); }
  catch (e) { if (e.code !== 'ENOENT') throw e; return null; }
}

// A file that the retry record names is accepted when add accepts it. Another path must be free for a new file.
function previewCredentials(a, state) {
  for (const [file, flag, recorded, accepts] of [
    [a.adminFile, '--admin-file', state?.adminFile, savedAdmin(a.name)],
    [resolve(a.tokenFile), '--site-token-out', state?.tokenFile, savedToken],
  ]) {
    if (recorded && attemptFile(recorded, accepts) !== null) continue;
    checkNewPath(file, flag);
  }
}

async function previewRetry(ctx, a) {
  const path = a.retryFile;
  let state = null;
  if (path) {
    if (existsSync(`${path}.lock`)) refuse(`worker preview: retry file ${path} is locked. Check that the recorded process has stopped before clearing ${path}.lock.`);
    refuseFinished(path, 'worker preview');
    state = readOptionalRecord(path);
    if (state) {
      checkRetryTarget(ctx, a, state);
      refuseOtherPaths(a, state, 'worker preview');
    }
    if (readOptionalRecord(`${path}.upload`)) {
      refuse(`worker preview: retry file ${path} already reached the Worker upload. Run the same worker add command with --resume to inspect and finish a saved install.`);
    }
  }
  previewCredentials(a, state);
  if (!state) return { nonce: null, claimed: false };
  // A saved reservation of this attempt: add reuses it only after the same reads as withRetryFile and addRun
  // (the claim record, then the Worker inventory), so the name is not required to be absent. All reads, no writes.
  const saved = readOptionalRecord(`${path}.claim`);
  if (saved && (saved.nonce !== state.nonce || !HYPERDRIVE_ID_RE.test(saved.id || ''))) refuse('The saved Worker reservation could not be verified.');
  const retry = { nonce: state.nonce, workerId: saved?.id, reserve: Boolean(state.tokenFile) };
  const found = retry.reserve ? await readClaim(ctx, a.name) : undefined;
  const claimed = found && requireClaim(found, retry);
  if (claimed && !isEmptyReservation(await call(ctx, 'GET', settingsPath(ctx, a.name)))) {
    refuse('worker preview: Cloudflare could not confirm that the reserved Worker still has no deployment.');
  }
  if (retry.workerId && !claimed) refuse('worker preview: the original Worker reservation is missing. No Worker was changed.');
  return { nonce: state.nonce, claimed: Boolean(claimed) };
}

async function previewAdd(ctx, a, env, io) {
  refuseBadSqlMode(a, env);
  if (a.resume) {
    refuse('worker preview: --resume is not previewed. Run the same worker add command with --resume: it verifies the saved Worker, files and records before it changes anything.');
  }
  const paths = [a.adminFile, a.tokenFile].filter(Boolean).map((file) => resolve(file));
  if (new Set(paths).size !== paths.length || usesRetryName(a)) refuse('worker preview: use separate paths for the admin, token and retry files.');
  // pagefeather#3211: a preview writes nothing. For kind wp the KV namespace (OC_KV, the L2 object cache) is made only with
  // OBJECT_CACHE_L2=on (pagefeather#2648), on every plan; a bad value is refused, as add refuses it.
  if (a.kind === 'wp') objectCacheDefaults('paid', env);
  const kvWanted = a.kind !== 'wp' || env.OBJECT_CACHE_L2 === 'on';
  const { nonce, claimed } = await previewRetry(ctx, a);
  if (!claimed) requireAbsent(await ownership(ctx, a.name), a);
  const accountPath = `/accounts/${ctx.acct}`;
  const suffix = a.retryFile && !nonce ? '-<retry-id>' : '';
  const bucket = retryName(mediaBucketFor(a.name), nonce);
  const title = retryName(ocKvTitleFor(a.name), nonce);
  const [r2, kv] = await Promise.all([
    call(ctx, 'GET', `${accountPath}/r2/buckets/${bucket}`),
    kvWanted ? listInventory(ctx, `${accountPath}/storage/kv/namespaces?per_page=100`) : [],
  ]);
  const hasBucket = r2.ok && r2.result?.name === bucket;
  if (!hasBucket && !(r2.status === 404 && r2.errors.some((e) => e.code === 10006))) {
    refuse(`worker preview: could not check R2 bucket ${bucket} (HTTP ${r2.status}). Check account access and R2 setup.`);
  }
  if (!kv || kv.some((n) => typeof n?.id !== 'string' || typeof n.title !== 'string')) {
    refuse('worker preview: the KV namespace inventory could not be read. Check the account and KV read access.');
  }
  const hasKv = kv.some((n) => n.title === title);
  refuseAdoption('r2', bucket, hasBucket, a.retryFile);
  if (kvWanted) refuseAdoption('kv', title, hasKv, a.retryFile);
  const kvRow = { type: 'KV cache namespace', id: title + suffix, action: nonce && hasKv ? 'reuse' : 'create' };
  const resources = [
    { type: 'R2 media bucket', id: bucket + suffix, action: nonce && hasBucket ? 'reuse' : 'create' },
    ...(kvWanted ? [kvRow] : []),
  ];
  const database = await previewDatabase(ctx, a.name, a.kind, a.hyperdrive, a.kind === 'wp' ? 'create' : 'reuse');
  const bundle = await (io.loadBundle || defaultLoadBundle)(a.kind, env, io);
  return { kind: a.kind, database, resources, bundle, remote: packConfigOf(a.kind, bundle, env) };
}

function liveHyperdrive(live, kind) {
  return kind === 'a' ? live.find((b) => b.name === 'HYPERDRIVE' && b.type === 'hyperdrive')?.id : null;
}

async function readHyperdriveOrigin(ctx, id) {
  const r = await call(ctx, 'GET', `/accounts/${ctx.acct}/hyperdrive/configs/${id}`);
  const origin = r.ok && r.json?.success !== false && r.result?.id === id ? r.result.origin : null;
  return { origin, status: r.status };
}

async function previewDatabase(ctx, name, kind, id, action) {
  if (kind === 'wp') return { type: 'Durable Object SQLite', id: `${name}/PhpRuntime`, action };
  if (!HYPERDRIVE_ID_RE.test(id || '')) refuse('worker preview: the site has no readable Hyperdrive config ID.');
  const db = { type: 'MySQL through Hyperdrive', id, action };
  const r = await readHyperdriveOrigin(ctx, id);
  const { origin } = r;
  if (!origin) return { ...db, configRead: 'unverified', readStatus: r.status };
  const scheme = typeof origin.scheme === 'string' ? origin.scheme : null;
  // Use only the host field. The origin can also include database and credential fields.
  const host = typeof origin.host === 'string' && /^[a-z0-9.:-]{1,253}$/i.test(origin.host) ? origin.host : null;
  return { ...db, host, scheme, configRead: 'verified' };
}

const retainedStorage = (bindings) => bindings.flatMap((b) => {
  if (b.type === 'r2_bucket') return [{ type: 'R2 bucket', id: b.bucket_name, action: 'retain' }];
  if (b.type === 'kv_namespace') return [{ type: 'KV namespace', id: b.namespace_id, action: 'retain' }];
  return [];
});

const PREVIEW_OVERRIDES = [
  'A_BUNDLE_DIR', 'A_MAIN', 'A_PACKS_DIR', 'BDOSQL_BUNDLE_DIR', 'WP_MAIN', 'BDOSQL_PACKS_DIR',
  'OPCACHE_REMOTE', 'SITE_REMOTE', 'SITE_TITLE', 'PHP_LOCATION', 'HYPERDRIVE_PROVIDER', 'HYPERDRIVE_SQL_MODE',
];

async function previewCmd(ctx, a, env, io) {
  let plan;
  if (a.verb === 'add') {
    plan = await previewAdd(ctx, a, env, io);
  } else if (a.verb === 'update') {
    const update = await readUpdate(ctx, a, env, io);
    const database = await previewDatabase(ctx, a.name, update.kind, liveHyperdrive(update.bindings, update.kind), 'retain');
    const resources = retainedStorage(update.needsKv ? update.bindings.filter((b) => b.name !== 'OC_KV') : update.bindings);
    if (update.needsKv) resources.push({ type: 'KV namespace', id: ocKvTitleFor(a.name), action: 'create' });
    plan = { ...update, database, resources };
  } else {
    if (a.report) checkNewPath(resolve(a.report), '--report'); // remove refuses an existing report path before it deletes
    const { live, kind, items } = await readRemoval(ctx, a);
    const database = await previewDatabase(ctx, a.name, kind, liveHyperdrive(live, kind), kind === 'wp' ? 'delete' : 'retain');
    const resources = items.map(({ part: type, id, keep }) => ({ type, id, action: keep ? 'retain' : 'delete', ...(keep ? { reason: keep } : {}) }));
    plan = { kind, database, resources };
  }
  const subdomain = await readSubdomain(ctx);
  const { kind, database, resources, bundle, remote } = plan;
  resources.unshift({ type: 'Worker', id: a.name, action: { add: 'create', update: 'replace code', remove: 'delete' }[a.verb] });
  if (a.verb === 'add' && kind === 'a') {
    resources.unshift({ type: 'Workers Paid probe', id: PROBE_PREFIX + '<id>', action: 'create and delete' });
  }
  if (remote?.assets?.files.some((f) => f.path.startsWith('/_pf/'))) resources.push({ type: 'Worker pack assets', id: a.name, action: 'upload' });
  if (bundle?.static) resources.push({ type: 'Worker static files', id: a.name, action: 'upload' });
  const report = {
    operation: a.verb, kind,
    edge: { provider: 'cloudflare', accountId: ctx.acct, workersDevUrl: `https://${a.name}.${subdomain}.workers.dev` },
    database,
    ...(a.placement ? { placement: a.placement } : {}),
    ...(bundle ? { bundle: bundle.tag || 'local', overrides: overridesSet(env, PREVIEW_OVERRIDES) } : {}),
    resources,
    checks: { writePermissions: 'unverified', ...(a.verb === 'add' && kind === 'a' ? { workersPaid: 'unverified', databaseConnection: 'unverified' } : {}) },
  };
  if (a.json) io.out(JSON.stringify(report, null, 2));
  else {
    io.out(`Preview worker ${a.verb} ${a.name} on Cloudflare account ${ctx.acct} (${report.edge.workersDevUrl})`);
    if (report.placement) io.out(`  Placement ${report.placement}`);
    if (bundle) io.out(`  Bundle ${report.bundle}. Overrides set: ${report.overrides.join(', ') || 'none'}.`);
    for (const r of [database, ...resources]) {
      // pagefeather#4684: a bucket name or KV id that was read from a binding is printed only when it passes its check.
      // A KV namespace that update creates has a title made here, not an id. --json keeps every value, because JSON escapes it.
      const shown = Object.hasOwn(removalResourceTypes, r.type) && r.action !== 'create' ? partText(r.type, r.id) : `${r.type} ${r.id}`;
      io.out(`  ${r.action} ${shown}${r.host ? ` (host ${r.host})` : ''}${r.reason ? ` (${r.reason})` : ''}`);
    }
    if (database.configRead === 'unverified') io.out(`  Hyperdrive config ${database.id} could not be read (HTTP ${database.readStatus}). Check the ID, account and read access before adding the site.`);
    if (database.scheme && database.scheme !== 'mysql') io.out(`  Warning: Hyperdrive config ${database.id} points to ${oneLine(database.scheme).slice(0, 40)}, not MySQL. WordPress approach A needs MySQL.`);
    io.out(`  Write permissions are unverified.${report.checks.workersPaid ? ' Workers Paid and the MySQL connection are unverified.' : ''}`);
  }
  return 0;
}

// ---------------------------------------------------------------- the entry

// io: { out, err, fetchImpl, sleep, loadBundle, install, siteFetchImpl, bundleFetchImpl } (all but out and err optional; tests inject).
export async function main(argv, env = process.env, io = {}) {
  const out = io.out || ((m) => console.log(m)); const err = io.err || ((m) => console.error(m));
  const full = { ...io, out, err };
  try {
    const a = parseArgs(argv);
    if (a.noFlagNote) err(NO_FLAG_NOTE);
    if (a.tokenFileOldName) err('note: --token-file is now --site-token-out: it names the NEW file that receives the site token. It is not your Cloudflare token (that is --cloudflare-token-file). The old name works for one more minor release.');
    if ((a.verb === 'add' || a.verb === 'restore') && !a.preview && !a.resume && !a.retryFile && a.tokenFile) refuseExistingTokenOut(a.tokenFile);
    const ctx = await inputs(a, env, full);
    if (a.preview) return await previewCmd(ctx, a, env, { ...full, preview: true });
    if (a.verb === 'add') return await addCmd(ctx, a, env, full);
    if (a.verb === 'update') return await updateCmd(ctx, a, env, full);
    if (a.verb === 'remove') return await removeCmd(ctx, a, full);
    if (a.verb === 'remove-status') return await removeStatus(ctx, a, full);
    if (a.verb === 'status') return await statusCmd(ctx, a, full);
    if (a['--backup'] || ['backup', 'restore', 'rollback'].includes(a.verb)) return await recoverCmd(ctx, a, env, full);
    if (a.verb === 'doctor') return await doctorCmd(ctx, a, env, full);
    return await listCmd(ctx, full);
  } catch (e) {
    if (e instanceof Refusal) { err(refusalLine(e.message)); return EXIT_REFUSED; }
    throw e;
  }
}
