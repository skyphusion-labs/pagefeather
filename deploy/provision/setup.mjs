// `pagefeather setup` and `pagefeather teardown` (#2005, epic #2002): the SaaS-zone shared pieces through the Cloudflare
// API, in node, with the names of deploy/wfp/terraform/shared and deploy/wfp/dispatcher/wrangler.template.toml:
//   dispatch namespace wp-wfp, KV site map wp-wfp-sites, Worker wp-wfp-outbound, Worker wp-dispatch (deploy/wfp/dispatcher),
//   the floor WAF (the Free table of waf.tf), the fallback AAAA record, the zone fallback origin, and the */* route.
// Order (up.sh SaaS staging, #1976 and #1907): outbound Worker, namespace, site map, dispatcher, the two WAF rulesets, the
// fallback record and origin, and the route LAST. A zone never gets a route that has no WAF, and a Worker binding target
// exists before the Worker that binds it.
//
// Two phases. Phase 1 is reads only: it reads every piece, judges each one (absent, ours, foreign) and refuses (exit 2,
// nothing written) on anything foreign. Phase 2 writes, and reads each write back. A run that fails part way leaves pieces
// that carry setup's mark (a tag on the two Workers, a comment on the DNS record, the ruleset description); a rerun
// continues over them, and `teardown` removes them. A piece without the mark is never adopted, overwritten or deleted.
//
// NOT IN TERRAFORM STATE. These pieces are not in the state of deploy/wfp/terraform/shared. Never mix this with
// deploy/wfp/up.sh on one account (README.md of this folder).
//
// FROM DOCS, LIVE CHECK PENDING (the sprint's exit run measures them): the Worker tags endpoint, the per-Worker
// subdomain endpoint, the fallback origin endpoint, and a rate limit rule on the entrypoint PUT.
//
// Node builtins only. main(argv, env, io): argv is ['setup'|'teardown', ...flags]. It returns the exit code (0 done or dry
// run, 2 refused); any other failure throws, for the bin's one exit door (TM-NP1209-17) to scrub.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { cfFetch, opError, safeErrCode } from './cf.mjs';
import { resolveAccount, KV_MAP_TITLE } from './preflight.mjs';
import { activeVersionBindings } from './ops.mjs';

export const NAMESPACE = 'wp-wfp';
export const KV_TITLE = KV_MAP_TITLE; // wp-wfp-sites
export const OUTBOUND = 'wp-wfp-outbound';
export const DISPATCHER = 'wp-dispatch';
export const ROUTE_PATTERN = '*/*';
export const COMPAT = '2026-07-01'; // runtime/wrangler.toml (lib.sh compat_date); a test keeps them equal
export const DISPATCHER_FLAGS = ['enable_request_signal']; // the template: #721 / #807
export const TAG = 'pagefeather-setup'; // the mark: a Worker tag, a DNS comment, a ruleset description prefix
const MARK_TEXT = `${TAG} v1`;
const PHASE_CUSTOM = 'http_request_firewall_custom';
const PHASE_RATE = 'http_ratelimit';

// The floor WAF: the Free table of deploy/wfp/terraform/shared/waf.tf, valid on every plan (TM-NP1209-12). A test reads
// waf.tf and checks each ref and expression here against it.
export const FLOOR_RULESETS = [
  {
    phase: PHASE_CUSTOM, name: 'WFP SaaS home custom WAF',
    rules: [
      {
        ref: 'block_wp_probe_paths', action: 'block', enabled: true,
        description: 'Block requests for files no legitimate client ever fetches.',
        expression: '(http.request.uri.path contains "wp-config.php") or (http.request.uri.path eq "/wp-content/debug.log") or (http.request.uri.path eq "/.env") or (starts_with(http.request.uri.path, "/.git/")) or (http.request.uri.path contains "/wp-content/uploads/" and ends_with(http.request.uri.path, ".php"))',
      },
      {
        ref: 'challenge_author_enumeration', action: 'managed_challenge', enabled: true,
        description: 'Challenge author enumeration via /?author=N on the site root.',
        expression: 'http.request.uri.path eq "/" and http.request.uri.query contains "author="',
      },
      {
        ref: 'block_xmlrpc', action: 'block', enabled: true,
        description: 'Block xmlrpc.php outright (the floor has no xmlrpc flood limit). A site that set XMLRPC=on loses it.',
        expression: 'http.request.uri.path eq "/xmlrpc.php"',
      },
    ],
  },
  {
    phase: PHASE_RATE, name: 'WFP SaaS home rate limits',
    rules: [
      {
        ref: 'block_wp_login_burst', action: 'block', enabled: true,
        description: 'Block wp-login.php above a human rate: over 5 requests per IP in 10s (GET and POST both count), blocked 10s.',
        expression: 'http.request.uri.path eq "/wp-login.php"',
        ratelimit: { characteristics: ['ip.src', 'cf.colo.id'], period: 10, requests_per_period: 5, mitigation_timeout: 10 },
      },
    ],
  },
];
const OUR_REFS = new Set(FLOOR_RULESETS.flatMap((s) => s.rules.map((r) => r.ref)));
const rulesetDescription = (s) => `${MARK_TEXT}: floor WAF, ${s.phase}`;

// Exit codes of main: 0 done (or a dry run), 2 refused, 3 teardown --yes ran but left the namespace or site map behind.
export const EXIT_INCOMPLETE = 3;
export class Refusal extends Error {}
const refuse = (m) => { throw new Refusal(m); };

const ID_RE = /^[0-9a-f]{32}$/;
const DNS_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/; // waf.tf / saas-home.tf
export const USAGE = 'usage: setup --zone-name <the SaaS zone name> | teardown --zone-name <the SaaS zone name> [--yes]\n'
  + 'env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID (when the token sees more than one account), WFP_SAAS_ZONE_ID, WFP_SAAS_FALLBACK\n'
  + 'optional env: PF_READBACK_S, how long each read-back after a write or a delete is polled: a whole number of seconds, 10 to 900, default 180\n'
  + '  (PF_TEARDOWN_READBACK_S, the name of 0.4.2, is still read when PF_READBACK_S is not set)\n'
  + '  (measured upper bounds of the lag, np1209 run 1 on 0.4.1: fallback origin ~80 s, rate-limit rules ~25 s, custom rules ~25 s)';

const why = (r) => (r.errors && r.errors.length ? r.errors.map((e) => `${e.code} ${e.message}`).join('; ') : `HTTP ${r.status}`);
const list = (a, n = 10) => a.slice(0, n).join(', ') + (a.length > n ? `, ... (${a.length} in all)` : '');

function parseArgs(argv) {
  const [cmd, ...rest] = Array.isArray(argv) ? argv : [];
  if (cmd !== 'setup' && cmd !== 'teardown') refuse(USAGE);
  let zoneName = ''; let yes = false;
  for (let i = 0; i < rest.length; i++) {
    const a = String(rest[i]);
    if (a === '--yes' && cmd === 'teardown') yes = true;
    else if (a === '--zone-name') zoneName = String(rest[++i] || '');
    else if (a.startsWith('--zone-name=')) zoneName = a.slice('--zone-name='.length);
    else refuse(`an argument is not understood (positional values and unknown flags are refused).\n${USAGE}`);
  }
  if (!zoneName) refuse(`--zone-name is required: the SaaS zone's NAME, which must equal the name WFP_SAAS_ZONE_ID resolves to (an id alone is not accepted).\n${USAGE}`);
  if (!DNS_RE.test(zoneName)) refuse('--zone-name is not a lower-case DNS name');
  return { cmd, zoneName, yes };
}

// One API call; a failed request is a status 0 answer, never a throw that could carry a header.
// idempotent (#2078): true only for a POST or PATCH that sets the same values each time; every GET, PUT and DELETE retries anyway.
async function call(ctx, method, path, body, idempotent = false) {
  try { return await cfFetch(ctx.token, method, path, { body, fetchImpl: ctx.fetchImpl, idempotent }); }
  catch (e) {
    return { status: 0, ok: false, result: null, json: null, raw: '', errors: [{ code: 0, message: `the request failed (${safeErrCode(e)})` }] };
  }
}
async function must(ctx, op, subject, method, path, body, idempotent = false) {
  const r = await call(ctx, method, path, body, idempotent);
  if (!r.ok) throw opError(op, subject, r);
  return r;
}
// Absence is judged per piece, on the code that piece answers (ernst #2020 MUST 3). A 404 with any other code, or none, is a wrong
// path or a proxy and is never "absent" (never 7000 or 7003). FROM DOCS / #1983, LIVE CHECK PENDING: an unknown code is a refusal.
// A Worker is judged by the account script list instead (a positive read), the rulesets by the zone ruleset list.
const ABSENT = { ns: [100119], ruleset: [10003], fo: [1551], worker: [10007] };
const isAbsent = (r, codes) => r.status === 404 && !!r.json && Array.isArray(r.json.errors) && r.json.errors.some((e) => codes.includes(e.code));
const authGap = (r) => r.status === 401 || r.status === 403 || (r.errors || []).some((e) => e.code === 10000 || e.code === 9109);

async function listKv(ctx) {
  const all = [];
  for (let page = 1; page <= 50; page++) {
    const r = await call(ctx, 'GET', `/accounts/${ctx.acct}/storage/kv/namespaces?per_page=100&page=${page}`);
    if (!r.ok || !Array.isArray(r.result)) return r.ok ? { ...r, ok: false, errors: [{ code: 0, message: 'not the documented list shape' }] } : r;
    all.push(...r.result);
    if (r.result.length < 100) return { ...r, result: all };
  }
  return { status: 200, ok: false, result: null, json: null, raw: '', errors: [{ code: 0, message: 'more than 50 pages of KV namespaces' }] };
}

// Phase 1 reads, all at once. TM-NP1209-15: every permission gap is listed in ONE message. A read cannot prove a write
// permission (stated limit), so the Edit permissions are named for the writes the reads stand for.
function specs(ctx, z, fallback) {
  const a = `/accounts/${ctx.acct}`;
  const ZR = 'Zone: Zone Read'; const DNS = 'Zone: DNS Edit'; const RT = 'Zone: Workers Routes Edit';
  const SSL = 'Zone: SSL and Certificates Edit'; const WAF = 'Zone: Zone WAF Edit';
  const WS = 'Account: Workers Scripts Edit'; const KVP = 'Account: Workers KV Storage Edit';
  return [
    { key: 'zone', perm: ZR, what: 'the zone', path: `/zones/${z}` },
    { key: 'acct', perm: null, what: 'the account', path: a, soft: true }, // its name only; not needed
    { key: 'ch', perm: SSL, what: 'the custom hostnames (Cloudflare for SaaS)', path: `/zones/${z}/custom_hostnames?per_page=1`, soft: true },
    { key: 'fo', perm: SSL, what: 'the zone fallback origin', path: `/zones/${z}/custom_hostnames/fallback_origin`, absent: ABSENT.fo },
    { key: 'routes', list: true, perm: RT, what: 'the Worker routes', path: `/zones/${z}/workers/routes` },
    { key: 'dnsProxied', list: true, perm: DNS, what: 'the proxied DNS records', path: `/zones/${z}/dns_records?proxied=true&per_page=100` },
    { key: 'dnsName', list: true, perm: DNS, what: 'the fallback DNS name', path: `/zones/${z}/dns_records?name=${encodeURIComponent(fallback)}&per_page=100` },
    { key: 'rsList', list: true, perm: WAF, what: 'the zone rulesets', path: `/zones/${z}/rulesets` },
    { key: 'rsCustom', perm: WAF, what: `the ${PHASE_CUSTOM} ruleset`, path: `/zones/${z}/rulesets/phases/${PHASE_CUSTOM}/entrypoint`, soft: true }, // judged only when the list holds it
    { key: 'rsRate', perm: WAF, what: `the ${PHASE_RATE} ruleset`, path: `/zones/${z}/rulesets/phases/${PHASE_RATE}/entrypoint`, soft: true },
    { key: 'ns', perm: WS, what: `the dispatch namespace ${NAMESPACE}`, path: `${a}/workers/dispatch/namespaces/${NAMESPACE}`, absent: ABSENT.ns },
    { key: 'kv', list: true, perm: KVP, what: 'the KV namespaces', run: () => listKv(ctx) },
    { key: 'scripts', list: true, perm: WS, what: 'the account Worker list', path: `${a}/workers/scripts` },
    { key: 'outbound', perm: WS, what: `the tags of ${OUTBOUND}`, path: `${a}/workers/scripts/${OUTBOUND}/tags`, soft: true }, // the mark only; existence is the list
    { key: 'dispatcher', perm: WS, what: `the tags of ${DISPATCHER}`, path: `${a}/workers/scripts/${DISPATCHER}/tags`, soft: true },
  ];
}

async function gather(ctx, z, fallback) {
  const sp = specs(ctx, z, fallback);
  const res = await Promise.all(sp.map((s) => (s.run ? s.run() : call(ctx, 'GET', s.path))));
  const reads = {}; const gaps = new Map(); const bad = [];
  sp.forEach((s, i) => {
    const r = res[i]; reads[s.key] = r;
    if (r.ok) { if (s.list && !Array.isArray(r.result)) bad.push(`${s.what} did not answer a list`); return; }
    if (authGap(r) && s.perm) { gaps.set(s.perm, [...(gaps.get(s.perm) || []), s.what]); return; }
    if (s.soft || (s.absent && isAbsent(r, s.absent))) return;
    bad.push(`${s.what} could not be read (${why(r)})`);
  });
  if (gaps.size || bad.length) {
    const lines = [];
    if (gaps.size) {
      lines.push('the token is missing permission for:');
      for (const [perm, what] of gaps) lines.push(`  - ${perm} (read denied: ${list([...new Set(what)])})`);
      lines.push('Scope each zone permission to the one SaaS zone and each account permission to the one account. A read cannot prove a write permission, so a token that passes here can still fail at a write; the permission list is in the README.');
    }
    for (const b of bad) lines.push(`  - ${b}`);
    refuse(lines.join('\n'));
  }
  return reads;
}

const state = (s, note, data) => ({ state: s, note, ...(data ? { data } : {}) });

// Existence from the account Worker list (positive); the tags read judges the mark only.
function workerState(listRes, tagsRes, name) {
  const listed = Array.isArray(listRes.result) && listRes.result.some((s) => s && s.id === name);
  if (!listed) {
    if (tagsRes.ok) return state('foreign', `${name} is not in the account Worker list but its tags read answered: the two reads disagree, so it is not treated as absent`);
    // Absent only when the list omits it AND the confirming read is the 404 of a Worker that is not there (never an error, never another code).
    return isAbsent(tagsRes, ABSENT.worker) ? state('absent') : state('foreign', `${name} is not in the account Worker list but its tags read did not confirm it is absent (${why(tagsRes)})`);
  }
  if (!tagsRes.ok || !Array.isArray(tagsRes.result)) return state('foreign', `${name} exists and its tags could not be read`);
  return tagsRes.result.includes(TAG) ? state('ours') : state('foreign', `${name} exists and has no setup mark (made by Terraform, by hand or by another tool)`);
}

// A floor rule is "done" only when the rule read equals the table on every field that matters.
function ruleEq(want, got) {
  if (!got || got.action !== want.action || got.expression !== want.expression || (got.enabled !== false) !== want.enabled) return false;
  if (want.ratelimit) return !!got.ratelimit && Object.entries(want.ratelimit).every(([k, v]) => JSON.stringify(got.ratelimit[k]) === JSON.stringify(v));
  return true;
}
function rulesComplete(spec, rules) {
  return spec.rules.every((w) => rules.filter((x) => x && x.ref === w.ref).length === 1 && ruleEq(w, rules.find((x) => x.ref === w.ref)));
}
const isDone = (st) => st.state === 'ours' && st.complete === true;

// The rules of a ruleset read: an empty ruleset may come back with no `rules` field (read as none), a non-list is not the shape (null).
const rulesOf = (rs) => (!rs || typeof rs !== 'object' ? null : rs.rules === undefined || rs.rules === null ? [] : Array.isArray(rs.rules) ? rs.rules : null);
const isMarked = (rs) => !!rs && typeof rs.description === 'string' && rs.description.startsWith(MARK_TEXT);
function rulesetState(listRes, entryRes, spec) {
  const listed = Array.isArray(listRes.result) && listRes.result.some((x) => x && x.phase === spec.phase && x.kind === 'zone');
  // #2065: setup's own EMPTY container (marked, no rules) is ours to remove even when the list does not show it: it holds nothing of anyone's.
  if (!listed && entryRes.ok && isMarked(entryRes.result) && rulesOf(entryRes.result) && rulesOf(entryRes.result).length === 0) {
    return { ...state('ours', undefined, { ...entryRes.result, rules: [] }), marked: true, complete: false };
  }
  if (!listed) {
    if (entryRes.ok) return state('foreign', `the zone ruleset list does not hold the ${spec.phase} ruleset but its entrypoint read answered: the two reads disagree, so it is not treated as absent`);
    return isAbsent(entryRes, ABSENT.ruleset) ? state('absent') : state('foreign', `the ${spec.phase} ruleset is not in the zone ruleset list but its entrypoint read did not confirm it is absent (${why(entryRes)})`);
  }
  if (!entryRes.ok) return state('foreign', `the ${spec.phase} ruleset exists and could not be read (${why(entryRes)})`);
  const got = rulesOf(entryRes.result);
  if (!got) return state('foreign', `the ${spec.phase} ruleset is not the documented shape`);
  const rs = { ...entryRes.result, rules: got };
  const marked = isMarked(rs);
  if (marked && rs.rules.every((x) => x && OUR_REFS.has(x.ref))) return { ...state('ours', undefined, rs), marked, complete: rulesComplete(spec, rs.rules) };
  if (!marked && rs.rules.length === 0) return { ...state('empty', undefined, rs), marked };
  return { ...state('foreign', `the ${spec.phase} ruleset already holds ${rs.rules.length} rule(s) that setup did not make (never overwritten)`, rs), marked };
}

// What makes the zone "in use" (TM-NP1209-11). Used in phase 1 and again right before the route.
function inUse(reads, fallback) {
  const used = [];
  if (!Array.isArray(reads.routes.result)) used.push('the Worker routes could not be read as a list');
  else {
    const others = reads.routes.result.filter((x) => !(x.pattern === ROUTE_PATTERN && x.script === DISPATCHER));
    if (others.length) used.push(`${others.length} Worker route(s): ${list(others.map((x) => `${x.pattern} -> ${x.script || '(none)'}`))}`);
  }
  if (!Array.isArray(reads.dnsProxied.result)) used.push('the proxied DNS records could not be read as a list');
  else {
    const prox = reads.dnsProxied.result.filter((x) => x.proxied === true && !(x.type === 'AAAA' && x.name === fallback && typeof x.comment === 'string' && x.comment.startsWith(MARK_TEXT)));
    if (prox.length) used.push(`${prox.length} proxied DNS record(s): ${list(prox.map((x) => `${x.type} ${x.name}`))}`);
  }
  const ch = reads.ch.result;
  if (!reads.ch.ok) used.push(`the custom hostnames could not be read (${why(reads.ch)})`);
  else if (Array.isArray(ch) && ch.length) used.push(`custom hostname(s): ${list(ch.map((x) => x.hostname))}`);
  else if (reads.ch.json && reads.ch.json.result_info && Number(reads.ch.json.result_info.total_count) > 0) used.push(`${reads.ch.json.result_info.total_count} custom hostname(s)`);
  return used;
}

// Judge every piece. mode 'setup' also applies the zone-in-use rule (TM-NP1209-11).
function classify(reads, { mode, fallback }) {
  const p = {};
  p.outbound = workerState(reads.scripts, reads.outbound, OUTBOUND);
  p.dispatcher = workerState(reads.scripts, reads.dispatcher, DISPATCHER);
  const resumed = p.outbound.state === 'ours' || p.dispatcher.state === 'ours'; // setup started here: the anchor
  const needAnchor = (what, present) => (present ? (resumed ? state('ours') : state('foreign', `${what} exists and no marked setup Worker shows that setup made it`)) : state('absent'));
  p.ns = needAnchor(`the dispatch namespace ${NAMESPACE}`, reads.ns.ok);
  const kvs = (reads.kv.result || []).filter((n) => n && n.title === KV_TITLE);
  p.kv = kvs.length > 1 ? state('foreign', `${kvs.length} KV namespaces are titled ${KV_TITLE}`)
    : kvs.length === 1 ? { ...needAnchor(`the KV namespace ${KV_TITLE}`, true), id: kvs[0].id } : state('absent');
  // the record
  const named = Array.isArray(reads.dnsName.result) ? reads.dnsName.result : [];
  if (!Array.isArray(reads.dnsName.result)) p.record = state('foreign', 'the fallback name could not be read as a list');
  else if (named.length === 0) p.record = state('absent');
  else {
    const m = named[0];
    const ours = named.length === 1 && m.type === 'AAAA' && m.content === '100::' && m.proxied === true && typeof m.comment === 'string' && m.comment.startsWith(MARK_TEXT);
    p.record = ours ? state('ours', undefined, m) : state('foreign', `${fallback} already has ${named.length} DNS record(s) that setup did not make (${list(named.map((x) => `${x.type} ${x.name}`))})`);
  }
  // the fallback origin
  const fo = reads.fo;
  if (!fo.ok) p.fo = state('absent');
  else if (!fo.result || !fo.result.origin) p.fo = state('absent');
  else p.fo = fo.result.origin === fallback && p.record.state === 'ours' ? state('ours') : state('foreign', `the zone fallback origin is already ${fo.result.origin}`);
  p.custom = rulesetState(reads.rsList, reads.rsCustom, FLOOR_RULESETS[0]);
  p.rate = rulesetState(reads.rsList, reads.rsRate, FLOOR_RULESETS[1]);
  // the route
  const routes = Array.isArray(reads.routes.result) ? reads.routes.result : null;
  if (!routes) p.route = state('foreign', 'the Worker routes could not be read as a list');
  else {
    const mine = routes.filter((x) => x.pattern === ROUTE_PATTERN && x.script === DISPATCHER);
    const others = routes.filter((x) => !(x.pattern === ROUTE_PATTERN && x.script === DISPATCHER));
    if (mine.length === 1 && p.dispatcher.state === 'ours') p.route = state('ours', undefined, mine[0]);
    else if (mine.length) p.route = state('foreign', `the zone has a ${ROUTE_PATTERN} route to ${DISPATCHER} and no marked ${DISPATCHER} Worker shows that setup made it`);
    else p.route = state('absent');
    p.otherRoutes = others;
  }
  if (mode === 'setup') p.zoneInUse = inUse(reads, fallback);
  p.resumed = resumed;
  return p;
}

function zoneChecks(reads, { z, zoneName, fallback, acct }) {
  const zr = reads.zone;
  const res = zr.json && zr.json.success === true ? zr.result : null;
  if (!res || typeof res !== 'object' || typeof res.name !== 'string' || !res.account) refuse(`the zone ${z} could not be read in the documented shape`);
  if (res.id !== z) refuse(`the zone read answered id ${res.id}, not ${z}`);
  if (res.account.id !== acct) refuse(`the zone ${z} belongs to account ${res.account.id}, not the resolved account ${acct} (set CLOUDFLARE_ACCOUNT_ID to the account that holds the zone)`);
  if (res.name !== zoneName) refuse(`--zone-name is ${zoneName} but WFP_SAAS_ZONE_ID ${z} is the zone ${res.name}`);
  if (!fallback.endsWith(`.${zoneName}`)) refuse(`WFP_SAAS_FALLBACK ${fallback} is not inside the zone ${zoneName}`);
  const a = reads.acct;
  return { accountName: a.ok && a.result && typeof a.result.name === 'string' ? a.result.name.replace(/[\r\n]+/g, ' ').slice(0, 60) : '(name not readable)' };
}

function saasOn(r) {
  const ok = r.ok && r.json && r.json.success === true && Array.isArray(r.result) && r.json.result_info && typeof r.json.result_info === 'object';
  if (!ok) refuse(`Cloudflare for SaaS is not on for this zone, or could not be confirmed (${why(r)}). Turn it on for the zone first (the route is refused without it).`);
}

async function inputs(argv, env, io) {
  const a = parseArgs(argv);
  a.readbackMs = readbackBoundMs(env); // setup and teardown both: refused by name before any API call
  const z = env.WFP_SAAS_ZONE_ID || ''; const fallback = env.WFP_SAAS_FALLBACK || '';
  if (!ID_RE.test(z)) refuse('set WFP_SAAS_ZONE_ID (the SaaS zone id, 32 lower-case hex characters)');
  if (!DNS_RE.test(fallback)) refuse('set WFP_SAAS_FALLBACK (the fallback hostname, a lower-case DNS name inside the SaaS zone)');
  const acct = await resolveAccount(env, { fetchImpl: io.fetchImpl });
  if (acct.stop) refuse(acct.stop);
  return { ...a, z, fallback, ctx: { acct: acct.value, token: env.CLOUDFLARE_API_TOKEN, fetchImpl: io.fetchImpl, sleep: io.sleep, bound: a.readbackMs } };
}

// ---------------------------------------------------------------- setup

async function readSource(rel) { return readFile(fileURLToPath(new URL(rel, import.meta.url)), 'utf8'); }

// readAfterCreate (pagefeather#2093): the poll for a read right AFTER a create. It is NOT the transport retry of cf.mjs (#2078): that one
// retries 5xx, 10002 and 429 inside one call and never a 4xx. This one sits above it, is used only right after a create, and waits for
// read-after-write lag with settle(), the bounded poll teardown already uses (#2065). A create read-back is polled like a delete read-back (setup: the outbound tag read hit 10007 right after the script PUT on a fresh
// box). Lag looks like "not there yet" (a 404, or an answer that is not yet equal) and is polled for the bound, through ctx.sleep. Any
// other failure (401, 403, 400, 5xx, a request that failed) is not lag: it throws at once, with no second read. Past the bound it
// returns null, and the caller throws its own error. `get` returns one call answer; `equal` judges an ok answer.
async function readAfterCreate(ctx, op, subject, get, equal) {
  let last = null; let hard = null;
  const settled = await settle(ctx.sleep, async () => {
    last = await get();
    if (last.ok) return equal(last);
    if (last.status === 404) return false;
    hard = last; return true;
  }, ctx.bound === undefined ? READBACK_BOUND_MS : ctx.bound);
  if (hard) throw opError(op, subject, hard);
  return settled ? last : null;
}

// The workers.dev and preview URLs of a Worker: off, read back (TM-NP1209-14).
async function forceOff(ctx, name) {
  const sub = `/accounts/${ctx.acct}/workers/scripts/${name}/subdomain`;
  await must(ctx, 'workersDevOff', name, 'POST', sub, { enabled: false, previews_enabled: false }, true); // #2078: marked, sets the same values and the next line reads them back
  const back = await readAfterCreate(ctx, 'workersDevOff readback', name, () => call(ctx, 'GET', sub), (r) => !!r.result && r.result.enabled === false && r.result.previews_enabled === false);
  if (!back) throw new Error(`workersDevOff(${name}): workers.dev or preview URLs did not read back off`);
}
// A marked Worker on every run (a resume included): read it, and turn it off when either is on (ernst #2020 MUST 2).
async function ensureOff(ctx, name) {
  const r = await must(ctx, 'workersDevRead', name, 'GET', `/accounts/${ctx.acct}/workers/scripts/${name}/subdomain`);
  if (r.result && r.result.enabled === false && r.result.previews_enabled === false) return false;
  await forceOff(ctx, name);
  return true;
}

async function uploadWorker(ctx, { name, source, bindings, flags }) {
  const metadata = { main_module: 'worker.js', compatibility_date: COMPAT, compatibility_flags: flags, bindings, tags: [TAG] };
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  form.append('worker.js', new Blob([source], { type: 'application/javascript+module' }), 'worker.js');
  await must(ctx, 'uploadWorker', name, 'PUT', `/accounts/${ctx.acct}/workers/scripts/${name}`, form);
  // The mark must read back; if the upload metadata did not keep it, set it, then read again. Both reads are polled: right after the
  // script PUT the tags read can answer 10007 for a while (read-after-write lag). `mark` is what the LAST tags read showed:
  // 'absent' only for an answered list without the mark, 'unknown' when no read answered. Only 'absent' may say "delete by hand".
  const tagsPath = `/accounts/${ctx.acct}/workers/scripts/${name}/tags`;
  const getTags = () => call(ctx, 'GET', tagsPath);
  const has = (r) => Array.isArray(r.result) && r.result.includes(TAG);
  let mark = 'unknown';
  try {
    const first = await readAfterCreate(ctx, 'tagWorker read', name, getTags, (r) => { if (!Array.isArray(r.result)) return false; mark = has(r) ? 'present' : 'absent'; return true; });
    if (!first) throw new Error(`tagWorker(${name}): the tags could not be read within the read-back bound`);
    if (mark === 'absent') {
      await must(ctx, 'tagWorker', name, 'PUT', tagsPath, [TAG]);
      mark = 'unknown'; // the PUT was accepted; what it did is judged by the read below
      const back = await readAfterCreate(ctx, 'tagWorker readback', name, getTags, (r) => { if (!Array.isArray(r.result)) return false; mark = has(r) ? 'present' : 'absent'; return mark === 'present'; });
      if (!back) throw new Error(`tagWorker(${name}): the mark did not read back`);
    }
  } catch (e) {
    e.message = mark === 'absent'
      ? `${e.message}; the Worker ${name} is uploaded WITHOUT the setup mark (its tags read back without it), so setup and teardown both refuse it: delete ${name} by hand, then run setup again`
      : `${e.message}; the mark on ${name} could not be read back, so it is not known whether the Worker carries it. Run setup again: a Worker that carries the mark is resumed`;
    throw e;
  }
  await forceOff(ctx, name);
}

function dispatcherBindings(kvId) {
  return [
    { type: 'kv_namespace', name: 'SITES', namespace_id: kvId },
    { type: 'dispatch_namespace', name: 'DISPATCHER', namespace: NAMESPACE },
    { type: 'dispatch_namespace', name: 'DISPATCHER_OUT', namespace: NAMESPACE, outbound: { worker: { service: OUTBOUND }, params: [{ name: 'SITE' }] } },
  ];
}

async function putRuleset(ctx, z, spec) {
  const path = `/zones/${z}/rulesets/phases/${spec.phase}/entrypoint`;
  await must(ctx, 'putRuleset', spec.phase, 'PUT', path, { name: spec.name, description: rulesetDescription(spec), rules: spec.rules });
  const back = await readAfterCreate(ctx, 'putRuleset readback', spec.phase, () => call(ctx, 'GET', path), (r) => rulesComplete(spec, (r.result && r.result.rules) || []));
  if (!back) throw new Error(`putRuleset(${spec.phase}): the rules did not read back equal to the floor table`);
}

// Read the routes, proxied records and custom hostnames again right before the route (ernst #2020 item 5).
async function recheckInUse(ctx, z, fallback, zoneName) {
  const [routes, dnsProxied, ch] = await Promise.all([
    call(ctx, 'GET', `/zones/${z}/workers/routes`),
    call(ctx, 'GET', `/zones/${z}/dns_records?proxied=true&per_page=100`),
    call(ctx, 'GET', `/zones/${z}/custom_hostnames?per_page=1`),
  ]);
  const used = inUse({ routes, dnsProxied, ch }, fallback);
  if (used.length) throw new Refusal(`the zone ${zoneName} came into use while setup ran, so the route is NOT made: ${used.join('; ')}`);
}

export async function setup({ ctx, z, zoneName, fallback }, io) {
  const out = io.out;
  const reads = await gather(ctx, z, fallback);
  const zc = zoneChecks(reads, { z, zoneName, fallback, acct: ctx.acct });
  saasOn(reads.ch);
  const p = classify(reads, { mode: 'setup', fallback });
  // The dispatcher of a resumed run must bind THIS site map.
  if (p.dispatcher.state === 'ours' && p.kv.state !== 'absent') {
    const b = await activeVersionBindings(ctx, DISPATCHER, 'setup').catch(() => null);
    const sites = Array.isArray(b) ? b.find((x) => x.type === 'kv_namespace' && x.name === 'SITES') : null;
    if (!sites || sites.namespace_id !== p.kv.id) p.dispatcher = state('foreign', `${DISPATCHER} is marked but its SITES binding does not name the site map ${p.kv.id}`);
  }
  const allOurs = ['outbound', 'dispatcher', 'ns', 'kv', 'record', 'fo', 'route'].every((k) => p[k].state === 'ours') && isDone(p.custom) && isDone(p.rate);
  const problems = [];
  for (const v of Object.values(p)) if (v && v.state === 'foreign') problems.push(v.note);
  // A finished deployment with sites is in use by design: that is "already complete", not a refusal (ernst #2020 item 7).
  if (!allOurs && p.zoneInUse.length) problems.push(`the zone ${zoneName} is in use, and the ${ROUTE_PATTERN} route would send every proxied host on it to the dispatcher (a 404 for any host it does not know): ${p.zoneInUse.join('; ')}. Use a zone made for this.`);
  if (problems.length) refuse(`${problems.map((x) => `- ${x}`).join('\n')}\nSetup never adopts or overwrites a piece it did not mark. Run teardown to remove what setup itself made.`);

  out(`account ${ctx.acct} (${zc.accountName}), zone ${zoneName} (${z}), fallback ${fallback}`);
  const todo = [];
  if (p.outbound.state !== 'ours') todo.push('outbound');
  if (p.ns.state !== 'ours') todo.push('namespace');
  if (p.kv.state !== 'ours') todo.push('kv');
  if (p.dispatcher.state !== 'ours') todo.push('dispatcher');
  if (!isDone(p.custom)) todo.push('custom'); // a marked ruleset counts only when its rules equal the floor table (ernst #2020 MUST 1)
  if (!isDone(p.rate)) todo.push('rate');
  if (p.record.state !== 'ours') todo.push('record');
  if (p.fo.state !== 'ours') todo.push('fo');
  if (p.route.state !== 'ours') todo.push('route');
  const PARTIAL = 'setup stopped part way. Run setup again to continue over the pieces it made, or run teardown to remove them';
  try {
    // Every marked Worker, on every run: workers.dev and preview URLs off (ernst #2020 MUST 2).
    for (const [name, k] of [[OUTBOUND, 'outbound'], [DISPATCHER, 'dispatcher']]) {
      if (p[k].state === 'ours' && await ensureOff(ctx, name)) out(`${name}: workers.dev or preview URLs were on; turned off and read back`);
    }
  } catch (e) { e.message = `${e.message}; ${PARTIAL}`; throw e; }
  if (!todo.length) { out('setup is already complete: every piece exists and carries the setup mark. Nothing was written.'); return 0; }
  if (p.resumed) out(`resuming: continuing over the marked pieces; still to make: ${todo.join(', ')}`);

  let kvId = p.kv.id;
  try {
    if (todo.includes('outbound')) { out(`outbound Worker ${OUTBOUND}`); await uploadWorker(ctx, { name: OUTBOUND, source: await readSource('../wfp/outbound/worker.js'), bindings: [], flags: [] }); }
    if (todo.includes('namespace')) {
      out(`dispatch namespace ${NAMESPACE}`);
      await must(ctx, 'createNamespace', NAMESPACE, 'POST', `/accounts/${ctx.acct}/workers/dispatch/namespaces`, { name: NAMESPACE });
      const nsBack = await readAfterCreate(ctx, 'createNamespace readback', NAMESPACE, () => call(ctx, 'GET', `/accounts/${ctx.acct}/workers/dispatch/namespaces/${NAMESPACE}`), () => true);
      if (!nsBack) throw new Error('createNamespace: the namespace did not read back');
    }
    if (todo.includes('kv')) {
      out(`site map ${KV_TITLE}`);
      const c = await must(ctx, 'createKV', KV_TITLE, 'POST', `/accounts/${ctx.acct}/storage/kv/namespaces`, { title: KV_TITLE });
      kvId = c.result && c.result.id;
      if (!ID_RE.test(String(kvId))) throw new Error('createKV: the answer holds no namespace id');
      const back = await readAfterCreate(ctx, 'createKV readback', KV_TITLE, () => listKv(ctx), (r) => r.result.some((n) => n.id === kvId && n.title === KV_TITLE));
      if (!back) throw new Error('createKV: the site map did not read back');
    }
    if (todo.includes('dispatcher')) { out(`dispatcher Worker ${DISPATCHER}`); await uploadWorker(ctx, { name: DISPATCHER, source: await readSource('../wfp/dispatcher/worker.js'), bindings: dispatcherBindings(kvId), flags: DISPATCHER_FLAGS }); }
    // The WAF before the route: a ruleset that is refused stops the run here (#1907).
    if (todo.includes('custom')) { out(`WAF ${PHASE_CUSTOM}`); await putRuleset(ctx, z, FLOOR_RULESETS[0]); }
    if (todo.includes('rate')) { out(`WAF ${PHASE_RATE}`); await putRuleset(ctx, z, FLOOR_RULESETS[1]); }
    if (todo.includes('record')) {
      out(`fallback record AAAA ${fallback}`);
      await must(ctx, 'createRecord', fallback, 'POST', `/zones/${z}/dns_records`, { type: 'AAAA', name: fallback, content: '100::', proxied: true, ttl: 1, comment: MARK_TEXT });
      const b = await readAfterCreate(ctx, 'createRecord readback', fallback, () => call(ctx, 'GET', `/zones/${z}/dns_records?name=${encodeURIComponent(fallback)}&per_page=100`), (r) => Array.isArray(r.result) && r.result.some((x) => x.type === 'AAAA' && x.proxied === true && x.comment === MARK_TEXT));
      if (!b) throw new Error('createRecord: the fallback record did not read back');
    }
    if (todo.includes('fo')) {
      out(`zone fallback origin ${fallback}`);
      await must(ctx, 'setFallbackOrigin', fallback, 'PUT', `/zones/${z}/custom_hostnames/fallback_origin`, { origin: fallback });
      const b = await readAfterCreate(ctx, 'setFallbackOrigin readback', fallback, () => call(ctx, 'GET', `/zones/${z}/custom_hostnames/fallback_origin`), (r) => !!r.result && r.result.origin === fallback);
      if (!b) throw new Error('setFallbackOrigin: the origin did not read back');
    }
    if (todo.includes('route')) {
      await recheckInUse(ctx, z, fallback, zoneName);
      out(`route ${ROUTE_PATTERN} -> ${DISPATCHER} (last)`);
      await must(ctx, 'createRoute', ROUTE_PATTERN, 'POST', `/zones/${z}/workers/routes`, { pattern: ROUTE_PATTERN, script: DISPATCHER });
      const b = await readAfterCreate(ctx, 'createRoute readback', ROUTE_PATTERN, () => call(ctx, 'GET', `/zones/${z}/workers/routes`), (r) => Array.isArray(r.result) && r.result.some((x) => x.pattern === ROUTE_PATTERN && x.script === DISPATCHER));
      if (!b) throw new Error('createRoute: the route did not read back');
    }
  } catch (e) {
    e.message = `${e.message}; ${PARTIAL}`;
    throw e;
  }
  out(`setup done. WFP_KV_ID=${kvId}`);
  out('WAF: the floor only (the Free table: probe paths, author enumeration, xmlrpc block, a wp-login burst limit). The Cloudflare Managed Ruleset and the xmlrpc flood limit of a Pro zone are not installed by setup (deploy/wfp/up.sh installs them).');
  return 0;
}

// ---------------------------------------------------------------- teardown

async function noSites(ctx, nsPresent, kvId) {
  const found = [];
  if (nsPresent) {
    const r = await call(ctx, 'GET', `/accounts/${ctx.acct}/workers/dispatch/namespaces/${NAMESPACE}/scripts`);
    if (!r.ok || !Array.isArray(r.result)) refuse(`the script list of the dispatch namespace ${NAMESPACE} could not be read (${why(r)}); a failed read is a refusal`);
    found.push(...r.result.map((s) => `script ${s.id || s.script_name || s.name || '(unnamed)'}`));
  }
  if (kvId) {
    const r = await call(ctx, 'GET', `/accounts/${ctx.acct}/storage/kv/namespaces/${kvId}/keys?limit=100`);
    if (!r.ok || !Array.isArray(r.result)) refuse(`the site map key list could not be read (${why(r)}); a failed read is a refusal`);
    found.push(...r.result.map((k) => `site ${k.name}`));
  }
  if (found.length) refuse(`the namespace or the site map still lists ${found.length} site entr${found.length === 1 ? 'y' : 'ies'}: ${list(found)}. Remove every site first (deleting the namespace deletes its scripts and their databases). The script list and the site map must both be empty.`);
}

// pagefeather#2065: Cloudflare's lists are eventually consistent for seconds, so a read right after an accepted DELETE can still show
// the piece (and a read right after an accepted write can still miss it: setup uses the same poll for its create read-backs). A read-back is polled, bounded (about 60 s of pauses: 1, 2, 4, then 8 s each), through io.sleep so tests stay fast. Past the
// bound the error is the same one a single read gave.
// The budget is 180 s by default (PF_READBACK_S, a whole number from 10 to 900, overrides it; PF_TEARDOWN_READBACK_S, the name of 0.4.2, is the alias): the fallback origin has been
// measured at up to ~80 s to read gone, the rate-limit and custom rules at up to ~25 s each (upper bounds, np1209 run 1 on 0.4.1),
// and a 1039 refusal on the fallback origin has taken over a minute (#1983). The pauses grow (1, 2, 4, 8, then 15 s each).
export const READBACK_DEFAULT_S = 180;
export const READBACK_MIN_S = 10;
export const READBACK_MAX_S = 900;
export const READBACK_BOUND_MS = READBACK_DEFAULT_S * 1000;
export const READBACK_ENV = 'PF_READBACK_S';
export const READBACK_ENV_OLD = 'PF_TEARDOWN_READBACK_S'; // 0.4.2 name; still read, PF_READBACK_S wins; both are judged
function boundOf(env, name) {
  const v = env[name];
  if (v === undefined) return undefined;
  const n = /^[0-9]{1,4}$/.test(String(v)) ? Number(v) : NaN;
  if (!(n >= READBACK_MIN_S && n <= READBACK_MAX_S)) refuse(`${name} must be a whole number of seconds from ${READBACK_MIN_S} to ${READBACK_MAX_S} (default ${READBACK_DEFAULT_S}); it is ${JSON.stringify(String(v).slice(0, 40))}`);
  return n * 1000;
}
export function readbackBoundMs(env = {}) {
  const a = boundOf(env, READBACK_ENV); const b = boundOf(env, READBACK_ENV_OLD);
  return a !== undefined ? a : b !== undefined ? b : READBACK_BOUND_MS;
}
async function settle(sleep, check, boundMs = READBACK_BOUND_MS) {
  let waited = 0;
  for (let i = 0; ; i++) {
    if (await check()) return true;
    if (waited >= boundMs) return false;
    const pause = Math.min(1000 * 2 ** Math.min(i, 4), 15000);
    await sleep(pause);
    waited += pause;
  }
}
async function gone(ctx, sleep, bound, what, method, path, isGone) {
  if (!(await settle(sleep, async () => isGone(await call(ctx, method, path)), bound))) throw new Error(`teardown: ${what} was deleted but does not read back gone`);
}

export async function teardown({ ctx, z, zoneName, fallback, yes, readbackMs }, io) {
  const out = io.out; const sleep = io.sleep;
  const bound = readbackMs === undefined ? READBACK_BOUND_MS : readbackMs;
  const reads = await gather(ctx, z, fallback);
  const zc = zoneChecks(reads, { z, zoneName, fallback, acct: ctx.acct });
  const p = classify(reads, { mode: 'teardown', fallback });
  const problems = [];
  for (const k of ['outbound', 'dispatcher', 'ns', 'kv', 'record', 'fo', 'route']) if (p[k].state === 'foreign') problems.push(p[k].note);
  // The namespace and the site map carry no mark of their own. They are deleted only when a MARKED wp-dispatch binds them
  // (ernst #2020 item 4); without one they are left alone and named.
  const kvId = p.kv.id;
  let nsOk = false; let kvOk = false;
  if (p.dispatcher.state === 'ours') {
    const b = await activeVersionBindings(ctx, DISPATCHER, 'teardown').catch(() => null);
    if (!Array.isArray(b)) problems.push(`${DISPATCHER} is marked but its bindings could not be read`);
    else {
      const sites = b.find((x) => x.type === 'kv_namespace' && x.name === 'SITES');
      const nsb = b.find((x) => x.type === 'dispatch_namespace' && x.name === 'DISPATCHER' && x.namespace === NAMESPACE);
      if (p.kv.state === 'ours') {
        if (sites && sites.namespace_id === kvId) kvOk = true;
        else problems.push(`${DISPATCHER} is marked but its SITES binding does not name the site map ${kvId}; the site map is not deleted by guess`);
      }
      nsOk = p.ns.state === 'ours' && !!nsb;
    }
  }
  if (problems.length) refuse(`${problems.map((x) => `- ${x}`).join('\n')}\nTeardown deletes only pieces that carry the setup mark, by exact name or id.`);
  await noSites(ctx, nsOk, kvOk ? kvId : null);

  const steps = [];
  if (p.route.state === 'ours') steps.push(['route', `route ${ROUTE_PATTERN} -> ${DISPATCHER} on zone ${zoneName}`]);
  if (p.fo.state === 'ours') steps.push(['fo', `zone fallback origin ${fallback}`]);
  if (p.record.state === 'ours') steps.push(['record', `DNS record AAAA ${fallback}`]);
  for (const [k, spec] of [['rate', FLOOR_RULESETS[1]], ['custom', FLOOR_RULESETS[0]]]) {
    if (p[k].marked) steps.push([k, `${spec.phase} rules ${spec.rules.map((x) => x.ref).join(', ')}`]);
  }
  if (p.dispatcher.state === 'ours') steps.push(['dispatcher', `Worker ${DISPATCHER}`]);
  if (kvOk) steps.push(['kv', `KV namespace ${KV_TITLE} (${kvId})`]);
  if (nsOk) steps.push(['ns', `dispatch namespace ${NAMESPACE}`]);
  // ernst #2020 B: the marked outbound Worker is the anchor that lets setup and teardown find a namespace or map left behind.
  const leftBehind = (p.ns.state === 'ours' && !nsOk) || (p.kv.state === 'ours' && !kvOk);
  if (p.outbound.state === 'ours' && !leftBehind) steps.push(['outbound', `Worker ${OUTBOUND}`]);
  out(`account ${ctx.acct} (${zc.accountName}), zone ${zoneName} (${z})`);
  for (const [k, spec] of [['custom', FLOOR_RULESETS[0]], ['rate', FLOOR_RULESETS[1]]]) if (p[k].state === 'foreign' && !p[k].marked) out(`left alone: ${spec.phase} holds rules that are not setup's (no setup mark)`);
  if (p.kv.state === 'ours' && !kvOk) out(`left alone: KV namespace ${KV_TITLE}: no marked ${DISPATCHER} names it. If it is empty, run setup again to finish and then teardown, or delete it by hand.`);
  if (p.ns.state === 'ours' && !nsOk) out(`left alone: dispatch namespace ${NAMESPACE}: no marked ${DISPATCHER} binds it. If it is empty, run setup again to finish and then teardown, or delete it by hand.`);
  if (leftBehind && p.outbound.state === 'ours') out(`kept: Worker ${OUTBOUND}, the mark that lets setup and teardown find what is left behind`);
  if (!steps.length) { out(leftBehind ? 'teardown has nothing it may delete. It is NOT complete: see "left alone" above.' : 'nothing carrying the setup mark was found: nothing to tear down.'); return leftBehind && yes ? EXIT_INCOMPLETE : 0; }
  out(yes ? 'teardown will delete, in this order:' : 'DRY RUN. teardown would delete, in this order:');
  for (const [, t] of steps) out(`  - ${t}`);
  if (!yes) { out('Nothing was changed. Run again with --yes to delete these.'); return 0; }

  const rm = async (op, subject, path) => { const r = await call(ctx, 'DELETE', path); if (!r.ok && r.status !== 404) throw opError(op, subject, r); return r; }; // the read back judges
  const has = (k) => steps.some((s) => s[0] === k);
  try {
    if (has('route')) {
      await rm('deleteRoute', ROUTE_PATTERN, `/zones/${z}/workers/routes/${p.route.data.id}`);
      await gone(ctx, sleep, bound, 'the route', 'GET', `/zones/${z}/workers/routes`, (r) => r.ok && Array.isArray(r.result) && !r.result.some((x) => x.pattern === ROUTE_PATTERN && x.script === DISPATCHER));
    }
    if (has('fo')) {
      for (let i = 1; ; i++) {
        const r = await call(ctx, 'DELETE', `/zones/${z}/custom_hostnames/fallback_origin`);
        if (r.ok || isAbsent(r, ABSENT.fo)) break;
        const refused1039 = (r.errors || []).some((e) => e.code === 1039);
        if (!refused1039 || i >= 5) throw opError('deleteFallbackOrigin', fallback, r);
        await sleep(2000 * i);
      }
      await gone(ctx, sleep, bound, 'the fallback origin', 'GET', `/zones/${z}/custom_hostnames/fallback_origin`, (r) => isAbsent(r, ABSENT.fo) || (r.ok && (!r.result || !r.result.origin)));
    }
    if (has('record')) {
      await rm('deleteRecord', fallback, `/zones/${z}/dns_records/${p.record.data.id}`);
      await gone(ctx, sleep, bound, 'the fallback record', 'GET', `/zones/${z}/dns_records?name=${encodeURIComponent(fallback)}&per_page=100`, (r) => r.ok && Array.isArray(r.result) && r.result.length === 0);
    }
    for (const [k, spec] of [['rate', FLOOR_RULESETS[1]], ['custom', FLOOR_RULESETS[0]]]) {
      if (!has(k)) continue;
      const rs = p[k].data;
      for (const rule of rs.rules) { // one by one, by ref; never the whole entrypoint
        if (!OUR_REFS.has(rule.ref)) continue;
        await rm('deleteRule', rule.ref, `/zones/${z}/rulesets/${rs.id}/rules/${rule.id}`);
      }
      // #2065: the rules are read back with the same bounded poll as every other piece; absent, or no rule of ours, is settled.
      let after = null, left = null;
      const rulesSettled = await settle(sleep, async () => {
        after = await call(ctx, 'GET', `/zones/${z}/rulesets/phases/${spec.phase}/entrypoint`);
        if (isAbsent(after, ABSENT.ruleset)) return true;
        left = after.ok ? rulesOf(after.result) : null;
        return Boolean(left) && !left.some((x) => x && OUR_REFS.has(x.ref)); // a null entry is not ours: it counts as a foreign rule
      }, bound);
      if (!rulesSettled) throw new Error(`teardown: the ${spec.phase} rules were deleted but do not read back gone`);
      if (isAbsent(after, ABSENT.ruleset)) continue;
      // The container is deleted only when the LAST read still shows the ruleset the plan took: the same id, still carrying the setup mark.
      const same = !!after.result && after.result.id === rs.id && isMarked(after.result);
      if (left.length === 0 && same) { // our empty container, marked by its description: remove it
        await rm('deleteRuleset', spec.phase, `/zones/${z}/rulesets/${rs.id}`);
        await gone(ctx, sleep, bound, `the ${spec.phase} ruleset`, 'GET', `/zones/${z}/rulesets/phases/${spec.phase}/entrypoint`, (r) => isAbsent(r, ABSENT.ruleset));
      } else if (!same) {
        out(`left: ${spec.phase} is no longer the ruleset setup planned to remove (its id or its setup mark changed since the plan), so it was not deleted${left.length ? ` and its ${left.length} rule(s) were not touched` : ''}.`);
      } else {
        out(`left: ${spec.phase} still holds ${left.length} rule(s) of yours, so it keeps the setup mark in its description. Setup will refuse this zone until you clear that description or delete the ruleset by hand.`);
      }
    }
    const a = `/accounts/${ctx.acct}`;
    const scriptGone = (name) => (r) => r.ok && Array.isArray(r.result) && !r.result.some((s) => s && s.id === name);
    if (has('dispatcher')) {
      await rm('deleteWorker', DISPATCHER, `${a}/workers/scripts/${DISPATCHER}`);
      await gone(ctx, sleep, bound, DISPATCHER, 'GET', `${a}/workers/scripts`, scriptGone(DISPATCHER));
    }
    if (has('kv')) {
      await noSites(ctx, nsOk, kvId); // read again right before the delete
      await rm('deleteKV', KV_TITLE, `${a}/storage/kv/namespaces/${kvId}`);
      const kvSettled = await settle(sleep, async () => { // every page, not the first (#2065: and polled, like every read-back)
        const back = await listKv(ctx);
        return back.ok && Array.isArray(back.result) && !back.result.some((n) => n.id === kvId);
      }, bound);
      if (!kvSettled) throw new Error('teardown: the site map was deleted but does not read back gone');
    }
    if (has('ns')) {
      await noSites(ctx, true, null);
      await rm('deleteNamespace', NAMESPACE, `${a}/workers/dispatch/namespaces/${NAMESPACE}`);
      // A gone namespace means gone scripts (#1983): the namespace read is the check.
      await gone(ctx, sleep, bound, `the namespace ${NAMESPACE}`, 'GET', `${a}/workers/dispatch/namespaces/${NAMESPACE}`, (r) => isAbsent(r, ABSENT.ns));
    }
    if (has('outbound')) {
      await rm('deleteWorker', OUTBOUND, `${a}/workers/scripts/${OUTBOUND}`);
      await gone(ctx, sleep, bound, OUTBOUND, 'GET', `${a}/workers/scripts`, scriptGone(OUTBOUND));
    }
  } catch (e) {
    e.message = `${e.message}; teardown stopped part way. Run it again: it works on a partial set`;
    throw e;
  }
  if (leftBehind) { out('teardown is NOT complete: what it was allowed to delete is gone and read back gone; see "left alone" above. The namespace or site map is still there.'); return EXIT_INCOMPLETE; }
  out('teardown done: every piece was deleted and read back gone.');
  return 0;
}

export async function main(argv, env = {}, io = {}) {
  const sink = { out: io.out || ((m) => console.log(m)), err: io.err || ((m) => console.error(m)), sleep: io.sleep || ((ms) => new Promise((r) => setTimeout(r, ms))), fetchImpl: io.fetchImpl };
  try {
    const a = await inputs(argv, env, sink);
    return a.cmd === 'setup' ? await setup(a, sink) : await teardown(a, sink);
  } catch (e) {
    if (e instanceof Refusal) { sink.err(`REFUSED: ${e.message}${/stopped part way/.test(e.message) ? '' : '\nNothing was changed.'}`); return 2; }
    throw e;
  }
}
