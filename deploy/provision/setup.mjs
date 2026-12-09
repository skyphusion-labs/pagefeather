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

export class Refusal extends Error {}
const refuse = (m) => { throw new Refusal(m); };

const ID_RE = /^[0-9a-f]{32}$/;
const DNS_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/; // waf.tf / saas-home.tf
const USAGE = 'usage: setup --zone-name <the SaaS zone name> | teardown --zone-name <the SaaS zone name> [--yes]\n'
  + 'env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID (when the token sees more than one account), WFP_SAAS_ZONE_ID, WFP_SAAS_FALLBACK';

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
async function call(ctx, method, path, body) {
  try { return await cfFetch(ctx.token, method, path, { body, fetchImpl: ctx.fetchImpl }); }
  catch (e) {
    return { status: 0, ok: false, result: null, json: null, raw: '', errors: [{ code: 0, message: `the request failed (${safeErrCode(e)})` }] };
  }
}
async function must(ctx, op, subject, method, path, body) {
  const r = await call(ctx, method, path, body);
  if (!r.ok) throw opError(op, subject, r);
  return r;
}
// A structured Cloudflare "not found". A 404 with no JSON error list is a wrong path or a proxy, never "absent".
const isAbsent = (r) => r.status === 404 && !!r.json && Array.isArray(r.json.errors) && r.json.errors.length > 0;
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
    { key: 'fo', perm: SSL, what: 'the zone fallback origin', path: `/zones/${z}/custom_hostnames/fallback_origin`, allow404: true },
    { key: 'routes', perm: RT, what: 'the Worker routes', path: `/zones/${z}/workers/routes` },
    { key: 'dnsProxied', perm: DNS, what: 'the proxied DNS records', path: `/zones/${z}/dns_records?proxied=true&per_page=100` },
    { key: 'dnsName', perm: DNS, what: 'the fallback DNS name', path: `/zones/${z}/dns_records?name=${encodeURIComponent(fallback)}&per_page=100` },
    { key: 'rsCustom', perm: WAF, what: `the ${PHASE_CUSTOM} ruleset`, path: `/zones/${z}/rulesets/phases/${PHASE_CUSTOM}/entrypoint`, allow404: true },
    { key: 'rsRate', perm: WAF, what: `the ${PHASE_RATE} ruleset`, path: `/zones/${z}/rulesets/phases/${PHASE_RATE}/entrypoint`, allow404: true },
    { key: 'ns', perm: WS, what: `the dispatch namespace ${NAMESPACE}`, path: `${a}/workers/dispatch/namespaces/${NAMESPACE}`, allow404: true },
    { key: 'kv', perm: KVP, what: 'the KV namespaces', run: () => listKv(ctx) },
    { key: 'outbound', perm: WS, what: `the Worker ${OUTBOUND}`, path: `${a}/workers/scripts/${OUTBOUND}/tags`, allow404: true },
    { key: 'dispatcher', perm: WS, what: `the Worker ${DISPATCHER}`, path: `${a}/workers/scripts/${DISPATCHER}/tags`, allow404: true },
  ];
}

async function gather(ctx, z, fallback) {
  const sp = specs(ctx, z, fallback);
  const res = await Promise.all(sp.map((s) => (s.run ? s.run() : call(ctx, 'GET', s.path))));
  const reads = {}; const gaps = new Map(); const bad = [];
  sp.forEach((s, i) => {
    const r = res[i]; reads[s.key] = r;
    if (r.ok) return;
    if (authGap(r) && s.perm) { gaps.set(s.perm, [...(gaps.get(s.perm) || []), s.what]); return; }
    if (s.soft || (s.allow404 && isAbsent(r))) return;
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

function workerState(r, name) {
  if (!r.ok) return state('absent');
  if (!Array.isArray(r.result)) return state('foreign', `${name} exists and its tags could not be read`);
  return r.result.includes(TAG) ? state('ours') : state('foreign', `${name} exists and has no setup mark (made by Terraform, by hand or by another tool)`);
}

function rulesetState(r, name, spec) {
  if (!r.ok) return state('absent');
  const rs = r.result;
  if (!rs || typeof rs !== 'object' || !Array.isArray(rs.rules)) return state('foreign', `the ${spec.phase} ruleset is not the documented shape`);
  const marked = typeof rs.description === 'string' && rs.description.startsWith(MARK_TEXT);
  if (marked && rs.rules.every((x) => x && OUR_REFS.has(x.ref))) return { ...state('ours', undefined, rs), marked };
  if (!marked && rs.rules.length === 0) return { ...state('empty', undefined, rs), marked };
  return { ...state('foreign', `the ${spec.phase} ruleset already holds ${rs.rules.length} rule(s) that setup did not make (never overwritten)`, rs), marked };
}

// Judge every piece. mode 'setup' also applies the zone-in-use rule (TM-NP1209-11).
function classify(reads, { mode, fallback }) {
  const p = {};
  p.outbound = workerState(reads.outbound, OUTBOUND);
  p.dispatcher = workerState(reads.dispatcher, DISPATCHER);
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
  p.custom = rulesetState(reads.rsCustom, 'custom', FLOOR_RULESETS[0]);
  p.rate = rulesetState(reads.rsRate, 'rate', FLOOR_RULESETS[1]);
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
  if (mode === 'setup') {
    const used = [];
    if (p.otherRoutes && p.otherRoutes.length) used.push(`${p.otherRoutes.length} Worker route(s): ${list(p.otherRoutes.map((x) => `${x.pattern} -> ${x.script || '(none)'}`))}`);
    const prox = (Array.isArray(reads.dnsProxied.result) ? reads.dnsProxied.result : []).filter((x) => x.proxied === true && !(p.record.state === 'ours' && p.record.data && x.id === p.record.data.id));
    if (!Array.isArray(reads.dnsProxied.result)) used.push('the proxied DNS records could not be read as a list');
    if (prox.length) used.push(`${prox.length} proxied DNS record(s): ${list(prox.map((x) => `${x.type} ${x.name}`))}`);
    const ch = reads.ch.result;
    if (Array.isArray(ch) && ch.length) used.push(`custom hostname(s): ${list(ch.map((x) => x.hostname))}`);
    else if (reads.ch.json && reads.ch.json.result_info && Number(reads.ch.json.result_info.total_count) > 0) used.push(`${reads.ch.json.result_info.total_count} custom hostname(s)`);
    p.zoneInUse = used;
  }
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
  const z = env.WFP_SAAS_ZONE_ID || ''; const fallback = env.WFP_SAAS_FALLBACK || '';
  if (!ID_RE.test(z)) refuse('set WFP_SAAS_ZONE_ID (the SaaS zone id, 32 lower-case hex characters)');
  if (!DNS_RE.test(fallback)) refuse('set WFP_SAAS_FALLBACK (the fallback hostname, a lower-case DNS name inside the SaaS zone)');
  const acct = await resolveAccount(env, { fetchImpl: io.fetchImpl });
  if (acct.stop) refuse(acct.stop);
  return { ...a, z, fallback, ctx: { acct: acct.value, token: env.CLOUDFLARE_API_TOKEN, fetchImpl: io.fetchImpl } };
}

// ---------------------------------------------------------------- setup

async function readSource(rel) { return readFile(fileURLToPath(new URL(rel, import.meta.url)), 'utf8'); }

async function uploadWorker(ctx, { name, source, bindings, flags }) {
  const metadata = { main_module: 'worker.js', compatibility_date: COMPAT, compatibility_flags: flags, bindings, tags: [TAG] };
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  form.append('worker.js', new Blob([source], { type: 'application/javascript+module' }), 'worker.js');
  await must(ctx, 'uploadWorker', name, 'PUT', `/accounts/${ctx.acct}/workers/scripts/${name}`, form);
  // The mark must read back; if the upload metadata did not keep it, set it, then read again.
  const tagsPath = `/accounts/${ctx.acct}/workers/scripts/${name}/tags`;
  let t = await call(ctx, 'GET', tagsPath);
  if (!(t.ok && Array.isArray(t.result) && t.result.includes(TAG))) {
    await must(ctx, 'tagWorker', name, 'PUT', tagsPath, [TAG]);
    t = await must(ctx, 'tagWorker readback', name, 'GET', tagsPath);
    if (!(Array.isArray(t.result) && t.result.includes(TAG))) throw new Error(`tagWorker(${name}): the mark did not read back`);
  }
  // TM-NP1209-14: no workers.dev address and no preview URL (a second public door that skips the zone WAF).
  const sub = `/accounts/${ctx.acct}/workers/scripts/${name}/subdomain`;
  await must(ctx, 'workersDevOff', name, 'POST', sub, { enabled: false, previews_enabled: false });
  const back = await must(ctx, 'workersDevOff readback', name, 'GET', sub);
  if (!back.result || back.result.enabled !== false || back.result.previews_enabled !== false) throw new Error(`workersDevOff(${name}): workers.dev or preview URLs did not read back off`);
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
  const back = await must(ctx, 'putRuleset readback', spec.phase, 'GET', path);
  const refs = ((back.result && back.result.rules) || []).map((x) => x.ref);
  if (!spec.rules.every((x) => refs.includes(x.ref))) throw new Error(`putRuleset(${spec.phase}): the rules did not read back`);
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
  const problems = [];
  for (const v of Object.values(p)) if (v && v.state === 'foreign') problems.push(v.note);
  if (p.zoneInUse.length) problems.push(`the zone ${zoneName} is in use, and the ${ROUTE_PATTERN} route would send every proxied host on it to the dispatcher (a 404 for any host it does not know): ${p.zoneInUse.join('; ')}. Use a zone made for this.`);
  if (problems.length) refuse(`${problems.map((x) => `- ${x}`).join('\n')}\nSetup never adopts or overwrites a piece it did not mark. Run teardown to remove what setup itself made.`);

  out(`account ${ctx.acct} (${zc.accountName}), zone ${zoneName} (${z}), fallback ${fallback}`);
  const todo = [];
  if (p.outbound.state !== 'ours') todo.push('outbound');
  if (p.ns.state !== 'ours') todo.push('namespace');
  if (p.kv.state !== 'ours') todo.push('kv');
  if (p.dispatcher.state !== 'ours') todo.push('dispatcher');
  if (p.custom.state !== 'ours') todo.push('custom');
  if (p.rate.state !== 'ours') todo.push('rate');
  if (p.record.state !== 'ours') todo.push('record');
  if (p.fo.state !== 'ours') todo.push('fo');
  if (p.route.state !== 'ours') todo.push('route');
  if (!todo.length) { out('setup is already complete: every piece exists and carries the setup mark. Nothing was written.'); return 0; }
  if (p.resumed) out(`resuming: continuing over the marked pieces; still to make: ${todo.join(', ')}`);

  let kvId = p.kv.id;
  try {
    if (todo.includes('outbound')) { out(`outbound Worker ${OUTBOUND}`); await uploadWorker(ctx, { name: OUTBOUND, source: await readSource('../wfp/outbound/worker.js'), bindings: [], flags: [] }); }
    if (todo.includes('namespace')) {
      out(`dispatch namespace ${NAMESPACE}`);
      await must(ctx, 'createNamespace', NAMESPACE, 'POST', `/accounts/${ctx.acct}/workers/dispatch/namespaces`, { name: NAMESPACE });
      await must(ctx, 'createNamespace readback', NAMESPACE, 'GET', `/accounts/${ctx.acct}/workers/dispatch/namespaces/${NAMESPACE}`);
    }
    if (todo.includes('kv')) {
      out(`site map ${KV_TITLE}`);
      const c = await must(ctx, 'createKV', KV_TITLE, 'POST', `/accounts/${ctx.acct}/storage/kv/namespaces`, { title: KV_TITLE });
      kvId = c.result && c.result.id;
      if (!ID_RE.test(String(kvId))) throw new Error('createKV: the answer holds no namespace id');
      const back = await listKv(ctx);
      if (!(back.ok && back.result.some((n) => n.id === kvId && n.title === KV_TITLE))) throw new Error('createKV: the site map did not read back');
    }
    if (todo.includes('dispatcher')) { out(`dispatcher Worker ${DISPATCHER}`); await uploadWorker(ctx, { name: DISPATCHER, source: await readSource('../wfp/dispatcher/worker.js'), bindings: dispatcherBindings(kvId), flags: DISPATCHER_FLAGS }); }
    // The WAF before the route: a ruleset that is refused stops the run here (#1907).
    if (todo.includes('custom')) { out(`WAF ${PHASE_CUSTOM}`); await putRuleset(ctx, z, FLOOR_RULESETS[0]); }
    if (todo.includes('rate')) { out(`WAF ${PHASE_RATE}`); await putRuleset(ctx, z, FLOOR_RULESETS[1]); }
    if (todo.includes('record')) {
      out(`fallback record AAAA ${fallback}`);
      await must(ctx, 'createRecord', fallback, 'POST', `/zones/${z}/dns_records`, { type: 'AAAA', name: fallback, content: '100::', proxied: true, ttl: 1, comment: MARK_TEXT });
      const b = await must(ctx, 'createRecord readback', fallback, 'GET', `/zones/${z}/dns_records?name=${encodeURIComponent(fallback)}&per_page=100`);
      if (!(Array.isArray(b.result) && b.result.some((x) => x.type === 'AAAA' && x.proxied === true && x.comment === MARK_TEXT))) throw new Error('createRecord: the fallback record did not read back');
    }
    if (todo.includes('fo')) {
      out(`zone fallback origin ${fallback}`);
      await must(ctx, 'setFallbackOrigin', fallback, 'PUT', `/zones/${z}/custom_hostnames/fallback_origin`, { origin: fallback });
      const b = await must(ctx, 'setFallbackOrigin readback', fallback, 'GET', `/zones/${z}/custom_hostnames/fallback_origin`);
      if (!b.result || b.result.origin !== fallback) throw new Error('setFallbackOrigin: the origin did not read back');
    }
    if (todo.includes('route')) {
      out(`route ${ROUTE_PATTERN} -> ${DISPATCHER} (last)`);
      await must(ctx, 'createRoute', ROUTE_PATTERN, 'POST', `/zones/${z}/workers/routes`, { pattern: ROUTE_PATTERN, script: DISPATCHER });
      const b = await must(ctx, 'createRoute readback', ROUTE_PATTERN, 'GET', `/zones/${z}/workers/routes`);
      if (!(Array.isArray(b.result) && b.result.some((x) => x.pattern === ROUTE_PATTERN && x.script === DISPATCHER))) throw new Error('createRoute: the route did not read back');
    }
  } catch (e) {
    e.message = `${e.message}; setup stopped part way. Run setup again to continue over the pieces it made, or run teardown to remove them`;
    throw e;
  }
  out(`setup done. WFP_KV_ID=${kvId}`);
  out('WAF: the floor only (the Free table: probe paths, author enumeration, xmlrpc block, a wp-login burst limit). The Cloudflare Managed Ruleset and the xmlrpc flood limit of a Pro zone are not installed by setup (deploy/wfp/up.sh installs them).');
  return 0;
}

// ---------------------------------------------------------------- teardown

async function noSites(ctx, p, kvId) {
  const found = [];
  if (p.ns.state !== 'absent') {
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

async function gone(ctx, what, method, path, isGone) {
  const r = await call(ctx, method, path);
  if (!isGone(r)) throw new Error(`teardown: ${what} was deleted but does not read back gone`);
}

export async function teardown({ ctx, z, zoneName, fallback, yes }, io) {
  const out = io.out; const sleep = io.sleep;
  const reads = await gather(ctx, z, fallback);
  const zc = zoneChecks(reads, { z, zoneName, fallback, acct: ctx.acct });
  const p = classify(reads, { mode: 'teardown', fallback });
  const problems = [];
  for (const k of ['outbound', 'dispatcher', 'ns', 'kv', 'record', 'fo', 'route']) if (p[k].state === 'foreign') problems.push(p[k].note);
  // dispatcher marked: its binding must name the map we would delete
  let kvId = p.kv.id;
  if (p.dispatcher.state === 'ours' && p.kv.state !== 'absent') {
    const b = await activeVersionBindings(ctx, DISPATCHER, 'teardown').catch(() => null);
    const sites = Array.isArray(b) ? b.find((x) => x.type === 'kv_namespace' && x.name === 'SITES') : null;
    if (!sites || sites.namespace_id !== kvId) problems.push(`${DISPATCHER} is marked but its SITES binding does not name the site map ${kvId}; the site map is not deleted by id guess`);
  }
  if (problems.length) refuse(`${problems.map((x) => `- ${x}`).join('\n')}\nTeardown deletes only pieces that carry the setup mark, by exact name or id.`);
  await noSites(ctx, p, p.kv.state === 'absent' ? null : kvId);

  const steps = [];
  if (p.route.state === 'ours') steps.push(['route', `route ${ROUTE_PATTERN} -> ${DISPATCHER} on zone ${zoneName}`]);
  if (p.fo.state === 'ours') steps.push(['fo', `zone fallback origin ${fallback}`]);
  if (p.record.state === 'ours') steps.push(['record', `DNS record AAAA ${fallback}`]);
  for (const [k, spec] of [['rate', FLOOR_RULESETS[1]], ['custom', FLOOR_RULESETS[0]]]) {
    if (p[k].marked) steps.push([k, `${spec.phase} rules ${spec.rules.map((x) => x.ref).join(', ')}`]);
  }
  if (p.dispatcher.state === 'ours') steps.push(['dispatcher', `Worker ${DISPATCHER}`]);
  if (p.kv.state === 'ours') steps.push(['kv', `KV namespace ${KV_TITLE} (${kvId})`]);
  if (p.ns.state === 'ours') steps.push(['ns', `dispatch namespace ${NAMESPACE}`]);
  if (p.outbound.state === 'ours') steps.push(['outbound', `Worker ${OUTBOUND}`]);
  out(`account ${ctx.acct} (${zc.accountName}), zone ${zoneName} (${z})`);
  for (const [k, spec] of [['custom', FLOOR_RULESETS[0]], ['rate', FLOOR_RULESETS[1]]]) if (p[k].state === 'foreign' && !p[k].marked) out(`left alone: ${spec.phase} holds rules that are not setup's (no setup mark)`);
  if (!steps.length) { out('nothing carrying the setup mark was found: nothing to tear down.'); return 0; }
  out(yes ? 'teardown will delete, in this order:' : 'DRY RUN. teardown would delete, in this order:');
  for (const [, t] of steps) out(`  - ${t}`);
  if (!yes) { out('Nothing was changed. Run again with --yes to delete these.'); return 0; }

  const rm = async (op, subject, path) => { const r = await call(ctx, 'DELETE', path); if (!r.ok && !isAbsent(r)) throw opError(op, subject, r); return r; };
  const has = (k) => steps.some((s) => s[0] === k);
  try {
    if (has('route')) {
      await rm('deleteRoute', ROUTE_PATTERN, `/zones/${z}/workers/routes/${p.route.data.id}`);
      await gone(ctx, 'the route', 'GET', `/zones/${z}/workers/routes`, (r) => r.ok && Array.isArray(r.result) && !r.result.some((x) => x.pattern === ROUTE_PATTERN && x.script === DISPATCHER));
    }
    if (has('fo')) {
      for (let i = 1; ; i++) {
        const r = await call(ctx, 'DELETE', `/zones/${z}/custom_hostnames/fallback_origin`);
        if (r.ok || isAbsent(r)) break;
        const refused1039 = (r.errors || []).some((e) => e.code === 1039);
        if (!refused1039 || i >= 5) throw opError('deleteFallbackOrigin', fallback, r);
        await sleep(2000 * i);
      }
      await gone(ctx, 'the fallback origin', 'GET', `/zones/${z}/custom_hostnames/fallback_origin`, (r) => isAbsent(r) || (r.ok && (!r.result || !r.result.origin)));
    }
    if (has('record')) {
      await rm('deleteRecord', fallback, `/zones/${z}/dns_records/${p.record.data.id}`);
      await gone(ctx, 'the fallback record', 'GET', `/zones/${z}/dns_records?name=${encodeURIComponent(fallback)}&per_page=100`, (r) => r.ok && Array.isArray(r.result) && r.result.length === 0);
    }
    for (const [k, spec] of [['rate', FLOOR_RULESETS[1]], ['custom', FLOOR_RULESETS[0]]]) {
      if (!has(k)) continue;
      const rs = p[k].data;
      for (const rule of rs.rules) { // one by one, by ref; never the whole entrypoint
        if (!OUR_REFS.has(rule.ref)) continue;
        await rm('deleteRule', rule.ref, `/zones/${z}/rulesets/${rs.id}/rules/${rule.id}`);
      }
      const path = `/zones/${z}/rulesets/phases/${spec.phase}/entrypoint`;
      const after = await call(ctx, 'GET', path);
      const left = after.ok && after.result && Array.isArray(after.result.rules) ? after.result.rules : null;
      if (isAbsent(after)) continue;
      if (!left || left.some((x) => OUR_REFS.has(x.ref))) throw new Error(`teardown: the ${spec.phase} rules were deleted but do not read back gone`);
      if (left.length === 0) { // our empty container, marked by its description: remove it
        await rm('deleteRuleset', spec.phase, `/zones/${z}/rulesets/${rs.id}`);
      }
    }
    const a = `/accounts/${ctx.acct}`;
    if (has('dispatcher')) {
      await rm('deleteWorker', DISPATCHER, `${a}/workers/scripts/${DISPATCHER}`);
      await gone(ctx, DISPATCHER, 'GET', `${a}/workers/scripts/${DISPATCHER}/tags`, isAbsent);
    }
    if (has('kv')) {
      await noSites(ctx, p, kvId); // read again right before the delete
      await rm('deleteKV', KV_TITLE, `${a}/storage/kv/namespaces/${kvId}`);
      await gone(ctx, 'the site map', 'GET', `${a}/storage/kv/namespaces?per_page=100`, (r) => r.ok && Array.isArray(r.result) && !r.result.some((n) => n.id === kvId));
    }
    if (has('ns')) {
      await noSites(ctx, p, null);
      await rm('deleteNamespace', NAMESPACE, `${a}/workers/dispatch/namespaces/${NAMESPACE}`);
      // A gone namespace means gone scripts (#1983): the namespace read is the check.
      await gone(ctx, `the namespace ${NAMESPACE}`, 'GET', `${a}/workers/dispatch/namespaces/${NAMESPACE}`, isAbsent);
    }
    if (has('outbound')) {
      await rm('deleteWorker', OUTBOUND, `${a}/workers/scripts/${OUTBOUND}`);
      await gone(ctx, OUTBOUND, 'GET', `${a}/workers/scripts/${OUTBOUND}/tags`, isAbsent);
    }
  } catch (e) {
    e.message = `${e.message}; teardown stopped part way. Run it again: it works on a partial set`;
    throw e;
  }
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
