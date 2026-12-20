// setup.mjs and teardown (#2005), against a stateful fake Cloudflare API (setup-fake-cf.mjs).
// Run: node deploy/provision/tests/setup-test.mjs [path to a copy of setup.mjs]   (the mutation run passes a mutant copy)
process.env.CF_RETRY_BASE_S = '0'; // #2078: a stand-in that answers 5xx, 429 or 10002 is retried by cfFetch; no real pause between the tries
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeAccount, run, env, ARGS, ACCT, ZONE, ZONE_NAME, FALLBACK, TOKEN } from './setup-fake-cf.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const mod = await import(pathToFileURL(resolve(process.argv[2] || `${HERE}/../setup.mjs`)).href);
const read = (p) => readFileSync(resolve(HERE, p), 'utf8');

let fails = 0;
// A crash is a failing check, never a silent exit: the mutation run counts FAIL lines.
process.on('uncaughtException', (e) => { console.log('FAIL crash: ' + String(e && e.message).slice(0, 300)); process.exit(1); });
function ok(label, cond, extra) { console.log((cond ? 'PASS ' : 'FAIL ') + label); if (!cond) { fails++; if (extra) console.log('     ' + String(extra).slice(0, 400)); } }
const idx = (calls, prefix) => calls.findIndex((c) => c.startsWith(prefix));
const lastIdx = (calls, prefix) => { let r = -1; calls.forEach((c, i) => { if (c.startsWith(prefix)) r = i; }); return r; };
const SETUP = ['setup', ...ARGS];
const TEARDOWN = ['teardown', ...ARGS];
const done = async (st0) => { const st = st0 || makeAccount(); const r = await run(mod, st, SETUP); if (r.code !== 0) throw new Error('setup did not finish: ' + r.err + r.out); return st; };

async function refused(label, st, argv, re, e = env()) {
  const before = st.writes.length;
  let r; try { r = await run(mod, st, argv, e); } catch (x) { ok(`${label}: refused instead of throwing`, false, x.message); return null; }
  ok(`${label}: exit 2`, r.code === 2, `${r.code} ${r.err}`);
  ok(`${label}: names the cause`, re.test(r.err), r.err);
  ok(`${label}: nothing written`, st.writes.length === before, st.writes.slice(before).join(' | '));
  return r;
}

// ---- 1. the happy path: order, content, no second door
{
  const st = makeAccount();
  const r = await run(mod, st, SETUP);
  ok('setup on an empty zone: exit 0', r.code === 0, r.err + r.out);
  const w = st.writes;
  const i = {
    outbound: idx(w, 'PUT /accounts/' + ACCT + '/workers/scripts/wp-wfp-outbound'), ns: idx(w, 'POST /accounts/' + ACCT + '/workers/dispatch/namespaces'),
    kv: idx(w, 'POST /accounts/' + ACCT + '/storage/kv/namespaces'), disp: idx(w, 'PUT /accounts/' + ACCT + '/workers/scripts/wp-dispatch'),
    custom: idx(w, `PUT /zones/${ZONE}/rulesets/phases/http_request_firewall_custom/entrypoint`), rate: idx(w, `PUT /zones/${ZONE}/rulesets/phases/http_ratelimit/entrypoint`),
    dns: idx(w, `POST /zones/${ZONE}/dns_records`), fo: idx(w, `PUT /zones/${ZONE}/custom_hostnames/fallback_origin`), route: idx(w, `POST /zones/${ZONE}/workers/routes`),
  };
  ok('order: the outbound Worker, the namespace and the map, then the dispatcher', i.outbound >= 0 && i.outbound < i.ns && i.ns < i.kv && i.kv < i.disp, JSON.stringify(i));
  ok('order: the dispatcher is uploaded after the outbound Worker it binds', i.outbound < i.disp);
  ok('order: both WAF rulesets are made before the route', i.custom >= 0 && i.rate >= 0 && i.custom < i.route && i.rate < i.route, JSON.stringify(i));
  ok('order: the route is the LAST write', i.route === w.length - 1 && i.route > i.dns && i.route > i.fo, JSON.stringify(i));
  ok('order: the record and the fallback origin come after the dispatcher', i.disp < i.dns && i.dns < i.fo);
  ok('the Worker routes are written once', w.filter((c) => c.startsWith(`POST /zones/${ZONE}/workers/routes`)).length === 1);
  const route = st.routes[0];
  ok('the route is */* to wp-dispatch', route && route.pattern === '*/*' && route.script === 'wp-dispatch', JSON.stringify(route));
  const d = st.scripts['wp-dispatch']; const o = st.scripts['wp-wfp-outbound'];
  ok('the dispatcher source is deploy/wfp/dispatcher/worker.js, byte for byte', d && d.source === read('../../wfp/dispatcher/worker.js'));
  ok('the outbound source is deploy/wfp/outbound/worker.js, byte for byte', o && o.source === read('../../wfp/outbound/worker.js'));
  // mirror of the template
  const tpl = read('../../wfp/dispatcher/wrangler.template.toml');
  const flags = /compatibility_flags = \[(.*?)\]/.exec(tpl)[1].replace(/"/g, '').split(',').map((x) => x.trim());
  ok('the dispatcher flags are the template flags', JSON.stringify(d.meta.compatibility_flags) === JSON.stringify(flags), JSON.stringify(d.meta.compatibility_flags));
  ok('the dispatcher binds SITES to the site map id', d.meta.bindings.some((b) => b.type === 'kv_namespace' && b.name === 'SITES' && b.namespace_id === st.kv[0].id));
  ok('the dispatcher binds DISPATCHER and DISPATCHER_OUT to wp-wfp, the latter through wp-wfp-outbound with parameter SITE',
    JSON.stringify(d.meta.bindings.filter((b) => b.type === 'dispatch_namespace')) === JSON.stringify([
      { type: 'dispatch_namespace', name: 'DISPATCHER', namespace: 'wp-wfp' },
      { type: 'dispatch_namespace', name: 'DISPATCHER_OUT', namespace: 'wp-wfp', outbound: { worker: { service: 'wp-wfp-outbound' }, params: [{ name: 'SITE' }] } }]));
  ok('the template has the same three bindings', /binding = "SITES"/.test(tpl) && /binding = "DISPATCHER"/.test(tpl) && /binding = "DISPATCHER_OUT"/.test(tpl) && /service = "@OUTBOUND@", parameters = \["SITE"\]/.test(tpl));
  ok('the compatibility date is the runtime date lib.sh reads', d.meta.compatibility_date === /compatibility_date = "(.*?)"/.exec(read('../../../runtime/wrangler.toml'))[1]);
  ok('both Workers carry the setup mark', d.tags.includes('pagefeather-setup') && o.tags.includes('pagefeather-setup'));
  ok('no workers.dev address and no preview URL on either Worker (read back)', d.sub.enabled === false && d.sub.previews_enabled === false && o.sub.enabled === false && o.sub.previews_enabled === false, JSON.stringify([d.sub, o.sub]));
  const dns = st.dns[0];
  ok('the fallback record is AAAA 100:: proxied with the setup comment', dns && dns.type === 'AAAA' && dns.content === '100::' && dns.proxied === true && dns.name === FALLBACK && /^pagefeather-setup/.test(dns.comment), JSON.stringify(dns));
  ok('the zone fallback origin is the fallback hostname', st.fo === FALLBACK);
  // WAF: the Free table of waf.tf
  const waf = read('../../wfp/terraform/shared/waf.tf');
  const tfRules = [...waf.matchAll(/ref\s+= "(\w+)"\s+action\s+= "(\w+)"\s+enabled\s+= (\w+)[\s\S]*?expression\s+= "((?:[^"\\]|\\.)*)"/g)].map((m) => [m[1], m[4].replace(/\\"/g, '"'), m[2], m[3] === 'true']);
  const want = ['block_wp_probe_paths', 'challenge_author_enumeration', 'block_xmlrpc', 'block_wp_login_burst'];
  const got = [...st.rulesets.http_request_firewall_custom.rules, ...st.rulesets.http_ratelimit.rules];
  ok('the four floor rules are made', JSON.stringify(got.map((x) => x.ref)) === JSON.stringify(want), JSON.stringify(got.map((x) => x.ref)));
  ok('each floor rule has the expression waf.tf has', want.every((ref) => { const t = tfRules.find((x) => x[0] === ref); const g = got.find((x) => x.ref === ref); return t && g && t[1] === g.expression && t[2] === g.action && t[3] === g.enabled; }));
  const rl = st.rulesets.http_ratelimit.rules[0];
  ok('the rate limit is 5 per 10s, blocked 10s, per ip and colo', rl.ratelimit.period === 10 && rl.ratelimit.mitigation_timeout === 10 && rl.ratelimit.requests_per_period === 5 && JSON.stringify(rl.ratelimit.characteristics) === '["ip.src","cf.colo.id"]');
  ok('both rulesets carry the setup mark in the description', Object.values(st.rulesets).every((x) => /^pagefeather-setup/.test(x.description)));
  ok('the token is in no output', !(r.out + r.err).includes(TOKEN));
  ok('the output says the WAF is the floor only', /floor only/.test(r.out));
  ok('setup prints the map id for WFP_KV_ID', r.out.includes('WFP_KV_ID=' + st.kv[0].id));
}

// ---- 2. every refusal: exit 2, nothing written
{
  const noName = makeAccount(); await refused('no --zone-name (an id alone)', noName, ['setup'], /--zone-name is required/);
  await refused('a zone name that is not the id\'s name', makeAccount(), ['setup', '--zone-name', 'other.example'], /is the zone saas\.example/);
  await refused('a zone of another account', makeAccount({ zone: { id: ZONE, name: ZONE_NAME, account: { id: 'c'.repeat(32) } } }), SETUP, /belongs to account/);
  await refused('a fallback outside the zone', makeAccount(), SETUP, /not inside the zone/, env({ WFP_SAAS_FALLBACK: 'fallback.other.example' }));
  await refused('Cloudflare for SaaS off', makeAccount({ chMode: 'off' }), SETUP, /Cloudflare for SaaS is not on/);
  await refused('Cloudflare for SaaS unreadable (no permission)', makeAccount({ chMode: 'auth' }), SETUP, /SSL and Certificates Edit/);
  await refused('a zone with a Worker route', makeAccount({ routes: [{ id: 'r1', pattern: 'www.saas.example/*', script: 'site' }] }), SETUP, /zone saas\.example is in use.*www\.saas\.example\/\*/);
  await refused('a zone with a proxied DNS record', makeAccount({ dns: [{ id: 'd1', type: 'A', name: 'www.saas.example', content: '192.0.2.1', proxied: true }] }), SETUP, /zone saas\.example is in use.*proxied DNS record/);
  await refused('a zone with a custom hostname', makeAccount({ hostnames: [{ id: 'h1', hostname: 'shop.example.org' }] }), SETUP, /custom hostname.*shop\.example\.org/);
  await refused('an existing dispatch namespace', makeAccount({ ns: { namespace_name: 'wp-wfp' } }), SETUP, /dispatch namespace wp-wfp exists/);
  await refused('an existing site map', makeAccount({ kv: [{ id: 'e'.repeat(32), title: 'wp-wfp-sites' }], kvKeys: { ['e'.repeat(32)]: [] } }), SETUP, /KV namespace wp-wfp-sites exists/);
  await refused('an outbound Worker with no mark', makeAccount({ scripts: { 'wp-wfp-outbound': { tags: [], meta: {}, sub: {} } } }), SETUP, /wp-wfp-outbound exists and has no setup mark/);
  await refused('a dispatcher with no mark', makeAccount({ scripts: { 'wp-dispatch': { tags: ['other'], meta: {}, sub: {} } } }), SETUP, /wp-dispatch exists and has no setup mark/);
  const rule = { id: 'x', ref: 'user_rule', action: 'block', expression: 'true' };
  await refused('a custom ruleset that already holds a rule', makeAccount({ rulesets: { http_request_firewall_custom: { id: 'rs1', description: '', rules: [rule] } } }), SETUP, /http_request_firewall_custom ruleset already holds 1 rule/);
  await refused('a rate-limit ruleset that already holds a rule', makeAccount({ rulesets: { http_ratelimit: { id: 'rs2', description: '', rules: [rule] } } }), SETUP, /http_ratelimit ruleset already holds 1 rule/);
  await refused('a ruleset with the mark and a rule of the user', makeAccount({ rulesets: { http_ratelimit: { id: 'rs2', description: 'pagefeather-setup v1: x', rules: [rule] } } }), SETUP, /http_ratelimit ruleset already holds/);
  await refused('a record at the fallback name with no mark', makeAccount({ dns: [{ id: 'd1', type: 'AAAA', name: FALLBACK, content: '100::', proxied: true }] }), SETUP, /already has 1 DNS record/);
  await refused('a fallback origin that is already set', makeAccount({ fo: 'somewhere.saas.example' }), SETUP, /fallback origin is already somewhere/);
  await refused('a route */* to wp-dispatch made by another tool', makeAccount({ routes: [{ id: 'r1', pattern: '*/*', script: 'wp-dispatch' }] }), SETUP, /no marked wp-dispatch Worker shows that setup made it/);
  await refused('a read that fails (never read as none)', makeAccount({ fail: ['GET /zones/' + ZONE + '/workers/routes'] }), SETUP, /Worker routes could not be read/);
  await refused('a namespace read that fails is not "no namespace"', makeAccount({ fail: ['GET /accounts/' + ACCT + '/workers/dispatch/namespaces/wp-wfp'] }), SETUP, /dispatch namespace wp-wfp could not be read/);
  // an answer that is not the documented shape
  const shaped = makeAccount(); const f = shaped.fetchImpl;
  shaped.fetchImpl = async (u, i) => (String(u).includes('/workers/routes') && (i.method || 'GET') === 'GET' ? { ok: true, status: 200, text: async () => JSON.stringify({ success: true, errors: [], result: 'none' }) } : f(u, i));
  await refused('a route list that is not a list', shaped, SETUP, /did not answer a list/);
  const unstructured = makeAccount({ scripts: { 'wp-wfp-outbound': { tags: [], meta: {}, sub: {} } } }); const f2 = unstructured.fetchImpl;
  unstructured.fetchImpl = async (u, i) => (String(u).includes('/tags') ? { ok: false, status: 404, text: async () => '<html>Not Found</html>' } : f2(u, i));
  await refused('an existing Worker whose tags read is a bare 404 is refused, not overwritten', unstructured, SETUP, /exists and its tags could not be read/);
  // MUST 3: a 404 with codes that are not the piece's own (7003, 7000) never reads as absent, and existence comes from the Worker list
  const wrong = makeAccount({ scripts: { 'wp-wfp-outbound': { tags: [], meta: {}, sub: {}, source: 'USER' } } }); const f3 = wrong.fetchImpl;
  wrong.fetchImpl = async (u, i) => (String(u).includes('/tags') ? { ok: false, status: 404, text: async () => JSON.stringify({ success: false, errors: [{ code: 7003, message: 'no route' }, { code: 7000, message: 'no route' }] }) } : f3(u, i));
  await refused('a Worker that the list holds, whose tags path answers 404 with 7003 and 7000, is refused (never overwritten)', wrong, SETUP, /exists and its tags could not be read/);
  ok('that Worker keeps the user source', wrong.scripts['wp-wfp-outbound'].source === 'USER');
  const wrongNs = makeAccount(); const f4 = wrongNs.fetchImpl;
  wrongNs.fetchImpl = async (u, i) => (String(u).endsWith('/dispatch/namespaces/wp-wfp') && (i.method || 'GET') === 'GET' ? { ok: false, status: 404, text: async () => JSON.stringify({ success: false, errors: [{ code: 7003, message: 'no route' }] }) } : f4(u, i));
  await refused('a namespace read that answers 404 with 7003 is not "no namespace"', wrongNs, SETUP, /dispatch namespace wp-wfp could not be read/);
  await refused('a zone id that is not 32 hex', makeAccount(), SETUP, /WFP_SAAS_ZONE_ID/, env({ WFP_SAAS_ZONE_ID: 'nope' }));
  await refused('a token that sees two accounts and no account named', makeAccount({ accounts: [{ id: ACCT, name: 'a' }, { id: 'c'.repeat(32), name: 'c' }] }), SETUP, /2 accounts/, env({ CLOUDFLARE_ACCOUNT_ID: '' }));
  await refused('an unknown flag', makeAccount(), [...SETUP, '--accept-routes'], /not understood/);
  await refused('--yes on setup', makeAccount(), [...SETUP, '--yes'], /not understood/);
}

// ---- 3. the preflight lists EVERY permission gap in one message (TM-NP1209-15)
{
  const st = makeAccount({ deny: [`GET /zones/${ZONE}/workers/routes`, `GET /zones/${ZONE}/dns_records`, `GET /accounts/${ACCT}/storage/kv/namespaces`, `GET /zones/${ZONE}/rulesets`] });
  const r = await run(mod, st, SETUP);
  ok('the preflight gap list: exit 2', r.code === 2);
  ok('the preflight gap list: ONE message names all four permissions', ['Workers Routes Edit', 'DNS Edit', 'Workers KV Storage Edit', 'Zone WAF Edit'].every((p) => r.err.includes(p)), r.err);
  ok('the preflight gap list: one error line', (r.err.match(/^error: /gm) || []).length === 1 && !/REFUSED/.test(r.err), r.err);
  ok('the preflight gap list: nothing written', st.writes.length === 0);
  ok('the preflight gap list: states the limit', /cannot prove a write permission/.test(r.err));
}

// ---- 4. a part-way setup: the route is not made, the rerun resumes, a completed one writes nothing
{
  const st = makeAccount({ fail: [`PUT /zones/${ZONE}/rulesets/phases/http_ratelimit`], failTimes: 4 }); // 4 = the helper's tries: the PUT is idempotent, so one 500 would be absorbed by the retry
  let threw = null;
  try { await run(mod, st, SETUP); } catch (e) { threw = e; }
  ok('a refused ruleset stops the run (it throws)', !!threw && /stopped part way/.test(threw.message), threw && threw.message);
  ok('a refused ruleset: NO route was made', !st.writes.some((c) => c.startsWith(`POST /zones/${ZONE}/workers/routes`)) && st.routes.length === 0);
  ok('the part-way message names both ways out', /[Rr]un setup again/.test(threw.message) && /teardown/.test(threw.message));
  const r = await run(mod, st, SETUP);
  ok('the rerun resumes over the marked pieces: exit 0', r.code === 0, r.err + r.out);
  ok('the rerun says it is resuming', /resuming/.test(r.out));
  ok('the rerun made the route', st.routes.length === 1);
  const n = (p) => st.writes.filter((c) => c.startsWith(p)).length;
  ok('the rerun did not upload the outbound Worker, the namespace or the map twice', n('PUT /accounts/' + ACCT + '/workers/scripts/wp-wfp-outbound') === 1 && n('POST /accounts/' + ACCT + '/workers/dispatch/namespaces') === 1 && n('POST /accounts/' + ACCT + '/storage/kv/namespaces') === 1);
  const before = st.writes.length;
  const r2 = await run(mod, st, SETUP);
  ok('a third run: exit 0, "already complete"', r2.code === 0 && /already complete/.test(r2.out), r2.err + r2.out);
  ok('a third run writes nothing', st.writes.length === before);
}
{
  // a dispatcher that is marked but binds ANOTHER site map: the resume is refused
  const st = await done();
  st.scripts['wp-dispatch'].bindingsOverride = [{ type: 'kv_namespace', name: 'SITES', namespace_id: 'f'.repeat(32) }];
  await refused('a marked dispatcher whose SITES binding names another map', st, SETUP, /SITES binding does not name the site map/);
}

// ---- 5. TM-NP1209-14: the second public door
{
  const st = makeAccount({ subdomainSticky: true });
  let threw = null; try { await run(mod, st, SETUP); } catch (e) { threw = e; }
  ok('workers.dev left on after the POST: setup fails, never reports done', !!threw && /workers\.dev or preview URLs did not read back off/.test(threw.message), threw && threw.message);
  ok('workers.dev left on: no route was made', st.routes.length === 0);
  const st2 = makeAccount({ dropUploadTags: true });
  const r = await run(mod, st2, SETUP);
  ok('a Worker upload that dropped the tag: the tag is set and read back', r.code === 0 && st2.scripts['wp-dispatch'].tags.includes('pagefeather-setup'), r.err);
}

// ---- 6. teardown
{
  const st = await done();
  const snap = JSON.stringify([Object.keys(st.scripts), st.ns, st.kv, st.dns, st.routes, st.fo, st.rulesets]);
  const w0 = st.writes.length; const c0 = st.calls.length;
  const r = await run(mod, st, TEARDOWN);
  ok('teardown without --yes is a dry run: exit 0', r.code === 0, r.err);
  ok('the dry run makes ZERO writes', st.writes.length === w0 && st.calls.length > c0 && st.calls.slice(c0).every((c) => c.startsWith('GET')), st.calls.slice(-5).join(' | '));
  ok('the dry run changed nothing', snap === JSON.stringify([Object.keys(st.scripts), st.ns, st.kv, st.dns, st.routes, st.fo, st.rulesets]));
  ok('the dry run prints the account name and the zone name', /Test Account/.test(r.out) && /saas\.example/.test(r.out) && /DRY RUN/.test(r.out) && /--yes/.test(r.out), r.out);
}
{
  const st = await done(); const w0 = st.writes.length;
  st.nsScripts = ['site-acme'];
  const r = await run(mod, st, [...TEARDOWN, '--yes']);
  ok('a live site in the namespace script list: teardown refuses (exit 2)', r.code === 2 && /site-acme/.test(r.err), r.err);
  ok('a live site in the script list: nothing deleted', !st.calls.some((c) => c.startsWith('DELETE')));
  const st2 = await done();
  st2.kvKeys[st2.kv[0].id] = ['acme.saas.example'];
  const r2 = await run(mod, st2, [...TEARDOWN, '--yes']);
  ok('a site in the site map only (the script list is empty): teardown refuses', r2.code === 2 && /acme\.saas\.example/.test(r2.err), r2.err);
  ok('a site in the site map only: nothing deleted', !st2.calls.some((c) => c.startsWith('DELETE')));
  const st3 = await done(); st3.fail = [`GET /accounts/${ACCT}/workers/dispatch/namespaces/wp-wfp/scripts`];
  const r3 = await run(mod, st3, [...TEARDOWN, '--yes']);
  ok('a failed script-list read is a refusal, not "no sites"', r3.code === 2 && /could not be read/.test(r3.err) && !st3.calls.some((c) => c.startsWith('DELETE')), r3.err);
  const st4 = await done(); st4.fail = [`GET /accounts/${ACCT}/storage/kv/namespaces/${st4.kv[0].id}/keys`];
  const r4 = await run(mod, st4, [...TEARDOWN, '--yes']);
  ok('a failed site-map key read is a refusal, not "no sites"', r4.code === 2 && /could not be read/.test(r4.err) && !st4.calls.some((c) => c.startsWith('DELETE')), r4.err);
  void w0;
}
{
  const st = await done();
  st.rulesets.http_ratelimit.rules.push({ id: 'userrule', ref: 'user_rule', action: 'block', expression: 'true' });
  st.routes.push({ id: 'other', pattern: 'x.example/*', script: 'other-worker' });
  st.routes.push({ id: 'samescript', pattern: 'y.example/*', script: 'wp-dispatch' });
  st.routes.push({ id: 'samepattern', pattern: '*/*', script: 'other-worker' });
  st.dns.push({ id: 'keep', type: 'A', name: 'keep.saas.example', content: '192.0.2.9', proxied: false });
  const mark = st.writes.length;
  const r = await run(mod, st, [...TEARDOWN, '--yes']);
  ok('teardown --yes: exit 0', r.code === 0, r.err + r.out);
  const d = st.writes.slice(mark).filter((c) => c.startsWith('DELETE'));
  const order = ['/workers/routes/', '/custom_hostnames/fallback_origin', '/dns_records/', '/rules/', '/workers/scripts/wp-dispatch', '/storage/kv/namespaces/', '/workers/dispatch/namespaces/wp-wfp', '/workers/scripts/wp-wfp-outbound'].map((p) => d.findIndex((c) => c.includes(p)));
  ok('teardown deletes in reverse order (route, origin, record, rules, dispatcher, map, namespace, outbound)', order.every((x) => x >= 0) && order.every((x, k) => k === 0 || x > order[k - 1]), JSON.stringify(order) + ' ' + d.join(' | '));
  ok('teardown: every piece is gone', !st.scripts['wp-dispatch'] && !st.scripts['wp-wfp-outbound'] && st.ns === null && st.kv.length === 0 && st.fo === null && !st.dns.some((x) => x.name === FALLBACK) && !st.routes.some((x) => x.pattern === '*/*' && x.script === 'wp-dispatch'));
  ok('teardown: a rule of the user in our marked ruleset stays, ours go (by ref, one by one)', st.rulesets.http_ratelimit && st.rulesets.http_ratelimit.rules.length === 1 && st.rulesets.http_ratelimit.rules[0].ref === 'user_rule' && !st.rulesets.http_request_firewall_custom);
  ok('teardown never deletes the whole entrypoint ruleset that still holds a user rule', !d.some((c) => /\/rulesets\/rshttp_ratelimit0*$/.test(c)));
  ok('teardown: another route and another record stay', st.routes.some((x) => x.id === 'other') && st.dns.some((x) => x.id === 'keep'));
  ok('teardown: a route to wp-dispatch on another pattern, and a */* route to another Worker, stay (exact match)', st.routes.some((x) => x.id === 'samescript') && st.routes.some((x) => x.id === 'samepattern') && st.routes.length === 3, JSON.stringify(st.routes));
  ok('teardown deletes the route by its id, not by pattern', d[0].endsWith('/workers/routes/' + 'r' ) === false && /\/workers\/routes\/\w+$/.test(d[0]));
}
{
  // unmarked pieces: an up.sh (Terraform) deployment is never torn down by npx
  const up = makeAccount({
    ns: { namespace_name: 'wp-wfp' }, kv: [{ id: 'e'.repeat(32), title: 'wp-wfp-sites' }], kvKeys: { ['e'.repeat(32)]: [] },
    scripts: { 'wp-dispatch': { tags: [], meta: { bindings: [] }, sub: {} }, 'wp-wfp-outbound': { tags: [], meta: {}, sub: {} } },
    routes: [{ id: 'r1', pattern: '*/*', script: 'wp-dispatch' }], dns: [{ id: 'd1', type: 'AAAA', name: FALLBACK, content: '100::', proxied: true }], fo: FALLBACK,
  });
  const r = await run(mod, up, [...TEARDOWN, '--yes']);
  ok('an up.sh deployment (no setup mark): teardown refuses, exit 2', r.code === 2, r.err);
  ok('an up.sh deployment: every unmarked piece is named', /wp-dispatch exists and has no setup mark/.test(r.err) && /wp-wfp-outbound exists/.test(r.err) && /dispatch namespace wp-wfp exists/.test(r.err) && /KV namespace wp-wfp-sites exists/.test(r.err) && /already has 1 DNS record/.test(r.err) && /fallback origin is already/.test(r.err) && /\*\/\* route/.test(r.err), r.err);
  ok('an up.sh deployment: nothing deleted', !up.calls.some((c) => c.startsWith('DELETE')));
  const a = await run(mod, makeAccount(), [...TEARDOWN, '--yes']);
  ok('teardown of an empty account: exit 0, nothing to do', a.code === 0 && /nothing to tear down/.test(a.out));
}
{
  // the fallback record is deleted only when it is exactly AAAA 100:: proxied with the mark
  const st = await done(); st.dns[0].content = '2001:db8::1';
  const r = await run(mod, st, [...TEARDOWN, '--yes']);
  ok('teardown: a marked record that is not AAAA 100:: is refused', r.code === 2 && /already has 1 DNS record/.test(r.err) && !st.calls.some((c) => c.startsWith('DELETE')), r.err);
  const st2 = await done();
  const r2 = await run(mod, st2, ['teardown', '--zone-name', 'other.example', '--yes']);
  ok('teardown: a zone name that is not the id name is refused', r2.code === 2 && !st2.calls.some((c) => c.startsWith('DELETE')), r2.err);
}
{
  // a site added while teardown runs: the namespace and the map are read AGAIN right before their deletes
  const st = await done(); const f = st.fetchImpl;
  st.fetchImpl = async (u, i) => { const r = await f(u, i); if (i.method === 'DELETE' && String(u).endsWith('/workers/scripts/wp-dispatch')) st.nsScripts = ['site-late']; return r; };
  const r = await run(mod, st, [...TEARDOWN, '--yes']);
  ok('a site that appears during teardown stops it before the map and the namespace are deleted', r.code === 2 && /site-late/.test(r.err) && st.ns !== null && st.kv.length === 1 && !!st.scripts['wp-wfp-outbound'], r.err);
}
{
  // a dispatcher marked, but its binding names another map: the map is not deleted by guess
  const st = await done();
  st.scripts['wp-dispatch'].bindingsOverride = [{ type: 'kv_namespace', name: 'SITES', namespace_id: 'f'.repeat(32) }];
  const r = await run(mod, st, [...TEARDOWN, '--yes']);
  ok('teardown: a dispatcher binding that names another map is refused', r.code === 2 && /does not name the site map/.test(r.err) && !st.calls.some((c) => c.startsWith('DELETE')), r.err);
}
{
  // a partial set (the run stopped after the namespace) is removable
  const st = makeAccount({ fail: [`POST /accounts/${ACCT}/storage/kv/namespaces`] });
  try { await run(mod, st, SETUP); } catch { /* expected */ }
  st.fail = [];
  const r = await run(mod, st, [...TEARDOWN, '--yes']);
  ok('teardown on a partial set: the unbound namespace is left and named, the outbound anchor is KEPT, and no done line', r.code === 3 && !!st.scripts['wp-wfp-outbound'] && st.ns !== null && /left alone: dispatch namespace/.test(r.out) && /kept: Worker wp-wfp-outbound/.test(r.out) && !/teardown done/.test(r.out) && /NOT complete/.test(r.out), r.err + r.out);
  const again = await run(mod, st, SETUP);
  ok('the kept anchor lets setup resume and finish after a partial teardown', again.code === 0 && st.routes.length === 1 && /resuming/.test(again.out), again.err + again.out);
}
{
  const st = await done(); st.foDelete1039 = 2; let sleeps = 0;
  const r = await run(mod, st, [...TEARDOWN, '--yes'], env(), { sleep: async () => { sleeps++; } });
  ok('the fallback origin refusal 1039 is retried, with a bound', r.code === 0 && sleeps === 2 && st.fo === null, r.err);
  const st2 = await done(); st2.foDelete1039 = 99;
  let threw = null; try { await run(mod, st2, [...TEARDOWN, '--yes']); } catch (e) { threw = e; }
  ok('the 1039 retry stops at its bound and fails', !!threw && /1039/.test(threw.message), threw && threw.message);
}
{
  // a delete that answers OK but leaves the piece: not read back gone
  const st = await done(); const f = st.fetchImpl;
  st.fetchImpl = async (u, i) => (i.method === 'DELETE' && String(u).endsWith('/dispatch/namespaces/wp-wfp') ? { ok: true, status: 200, text: async () => JSON.stringify({ success: true, errors: [], result: {} }) } : f(u, i));
  let threw = null; try { await run(mod, st, [...TEARDOWN, '--yes']); } catch (e) { threw = e; }
  ok('a namespace delete that does not read back gone is an error', !!threw && /does not read back gone/.test(threw.message), threw && threw.message);
}
{
  // every request goes to the Cloudflare API, nothing else, and the token is in no output
  const st = makeAccount(); const urls = []; const f = st.fetchImpl;
  st.fetchImpl = async (u, i) => { urls.push(String(u)); return f(u, i); };
  await run(mod, st, SETUP);
  ok('every request goes to api.cloudflare.com/client/v4', urls.length > 20 && urls.every((u) => u.startsWith('https://api.cloudflare.com/client/v4/')));
}
void ZONE_NAME;

// ---- 7. ernst #2020 review fixes
const setupWithoutRoute = async () => { const st = await done(); st.routes = []; return st; };
const routeAfter = (st, ph) => lastIdx(st.writes, `PUT /zones/${ZONE}/rulesets/phases/${ph}`) < lastIdx(st.writes, `POST /zones/${ZONE}/workers/routes`);
{
  // MUST 1: a marked ruleset counts as done only when its rules equal the floor table
  const a = await setupWithoutRoute(); a.rulesets.http_ratelimit.rules = []; // what a stopped teardown leaves
  const r = await run(mod, a, SETUP);
  ok('a marked ruleset with ZERO rules is made again', r.code === 0 && a.rulesets.http_ratelimit.rules.length === 1, r.err);
  ok('the rules exist BEFORE the route is made', a.routes.length === 1 && routeAfter(a, 'http_ratelimit'));
  const b = await done(); b.rulesets.http_request_firewall_custom.rules = [];
  const rb = await run(mod, b, SETUP);
  ok('a complete setup whose custom rules were removed is not "already complete"', rb.code === 0 && b.rulesets.http_request_firewall_custom.rules.length === 3 && !/already complete/.test(rb.out), rb.out);
  const c = await done(); c.rulesets.http_request_firewall_custom.rules.find((x) => x.ref === 'block_xmlrpc').enabled = false;
  await run(mod, c, SETUP);
  ok('a floor rule switched off is made again', c.rulesets.http_request_firewall_custom.rules.find((x) => x.ref === 'block_xmlrpc').enabled === true);
  const d = await done(); d.rulesets.http_request_firewall_custom.rules.find((x) => x.ref === 'challenge_author_enumeration').action = 'log';
  await run(mod, d, SETUP);
  ok('a floor rule with another action is made again', d.rulesets.http_request_firewall_custom.rules.find((x) => x.ref === 'challenge_author_enumeration').action === 'managed_challenge');
  const e1 = await done(); e1.rulesets.http_request_firewall_custom.rules.find((x) => x.ref === 'block_wp_probe_paths').expression = 'true';
  await run(mod, e1, SETUP);
  ok('a floor rule with another expression is made again', e1.rulesets.http_request_firewall_custom.rules.find((x) => x.ref === 'block_wp_probe_paths').expression !== 'true');
  const f = await done(); f.rulesets.http_ratelimit.rules[0].ratelimit.period = 600;
  await run(mod, f, SETUP);
  ok('a rate limit with another period is made again', f.rulesets.http_ratelimit.rules[0].ratelimit.period === 10);
  const g = await done(); g.rulesets.http_ratelimit.rules.push({ id: 'dup', ...g.rulesets.http_ratelimit.rules[0] });
  await run(mod, g, SETUP);
  ok('a duplicated floor rule is made right again', g.rulesets.http_ratelimit.rules.length === 1);
  // item 9: an EMPTY unmarked entrypoint gets the floor rules
  const h = makeAccount({ rulesets: { http_request_firewall_custom: { id: 'e1', description: '', rules: [] } } });
  const rh = await run(mod, h, SETUP);
  ok('an empty unmarked entrypoint is filled with the floor rules (never refused)', rh.code === 0 && h.rulesets.http_request_firewall_custom.rules.length === 3 && /^pagefeather-setup/.test(h.rulesets.http_request_firewall_custom.description), rh.err);
}
{
  // MUST 2: a marked Worker is read on every run and turned off when on
  const st = makeAccount({ fail: [`POST /accounts/${ACCT}/workers/scripts/wp-wfp-outbound/subdomain`], failTimes: 4 }); // 4 = the helper's tries (the POST is marked idempotent)
  let threw = null; try { await run(mod, st, SETUP); } catch (e) { threw = e; }
  ok('a subdomain POST that fails stops the first run', !!threw);
  const r = await run(mod, st, SETUP);
  ok('the rerun turns workers.dev and previews off on the marked Worker', r.code === 0 && st.scripts['wp-wfp-outbound'].sub.enabled === false && st.scripts['wp-wfp-outbound'].sub.previews_enabled === false, r.err + JSON.stringify(st.scripts['wp-wfp-outbound'].sub));
  const c = await done(); c.scripts['wp-dispatch'].sub = { enabled: true, previews_enabled: false }; const w = c.writes.length;
  const rc = await run(mod, c, SETUP);
  ok('a COMPLETE setup with workers.dev on is turned off (one write)', rc.code === 0 && c.scripts['wp-dispatch'].sub.enabled === false && c.writes.length === w + 1, rc.err + (c.writes.length - w));
  const q = await done(); const w2 = q.writes.length; await run(mod, q, SETUP);
  ok('a complete setup with both off writes nothing', q.writes.length === w2);
}
{
  // item 5: the zone is read again right before the route
  const st = makeAccount(); const f = st.fetchImpl;
  st.fetchImpl = async (u, i) => { const r = await f(u, i); if (i.method === 'PUT' && String(u).endsWith('/custom_hostnames/fallback_origin')) st.routes.push({ id: 'late', pattern: 'www.saas.example/*', script: 'site' }); return r; };
  const r = await run(mod, st, SETUP);
  ok('a route that appears while setup runs stops it before the route is made', r.code === 2 && /came into use/.test(r.err) && !st.writes.some((c) => c.startsWith(`POST /zones/${ZONE}/workers/routes`)), r.err);
}
{
  // item 6: the "map is gone" read covers every page
  const st = makeAccount({ kv: Array.from({ length: 120 }, (_, k) => ({ id: String(k).padStart(32, '9'), title: 'other-' + k })) });
  await done(st);
  const f = st.fetchImpl;
  st.fetchImpl = async (u, i) => (i.method === 'DELETE' && /\/storage\/kv\/namespaces\/[0-9a-f]{32}$/.test(String(u)) ? { ok: true, status: 200, text: async () => JSON.stringify({ success: true, errors: [], result: {} }) } : f(u, i));
  let threw = null; try { await run(mod, st, [...TEARDOWN, '--yes']); } catch (e) { threw = e; }
  ok('a site map that is still on page 2 does not read back gone', !!threw && /site map was deleted but does not read back gone/.test(threw.message), threw && threw.message);
}
{
  // item 7: a finished deployment that has sites is "already complete", not "in use"
  const st = await done();
  st.dns.push({ id: 'site1', type: 'AAAA', name: 'acme.saas.example', content: '100::', proxied: true });
  st.hostnames.push({ id: 'h', hostname: 'shop.example.org' });
  const r = await run(mod, st, SETUP);
  ok('a complete deployment with a site: "already complete", exit 0', r.code === 0 && /already complete/.test(r.out), r.err + r.out);
}
{
  // item 4: the namespace and the map are deleted only when a marked wp-dispatch names them
  const st = makeAccount({ ns: { namespace_name: 'wp-wfp' }, kv: [{ id: 'e'.repeat(32), title: 'wp-wfp-sites' }], kvKeys: { ['e'.repeat(32)]: [] }, scripts: { 'wp-wfp-outbound': { tags: ['pagefeather-setup'], meta: {}, sub: {} } } });
  const r = await run(mod, st, [...TEARDOWN, '--yes']);
  ok('with only a marked outbound Worker, an empty namespace and map are NOT deleted', r.code === 3 && st.ns !== null && st.kv.length === 1 && !!st.scripts['wp-wfp-outbound'] && !/teardown done/.test(r.out), r.err + r.out);
  ok('and they are named as left alone', /left alone: KV namespace wp-wfp-sites/.test(r.out) && /left alone: dispatch namespace wp-wfp/.test(r.out));
}
{
  // item 8: a user rule in a marked ruleset: say so
  const st = await done(); st.rulesets.http_ratelimit.rules.push({ id: 'ur', ref: 'user_rule', action: 'block', expression: 'true' });
  const r = await run(mod, st, [...TEARDOWN, '--yes']);
  ok('a ruleset that keeps a rule of the user is named, with what to do', r.code === 0 && /http_ratelimit still holds 1 rule\(s\) of yours/.test(r.out), r.out);
}
{
  // item 10: a Worker uploaded but not markable is named
  const st = makeAccount({ dropUploadTags: true, fail: [`PUT /accounts/${ACCT}/workers/scripts/wp-wfp-outbound/tags`] });
  let threw = null; try { await run(mod, st, SETUP); } catch (e) { threw = e; }
  ok('a Worker that could not be marked is named, with "delete it by hand"', !!threw && /delete wp-wfp-outbound by hand/.test(threw.message), threw && threw.message);
}
{
  // the reads must agree: a Worker or a ruleset that one read shows and the list does not is never "absent"
  const st = makeAccount({ scripts: { 'wp-wfp-outbound': { tags: [], meta: {}, sub: {}, source: 'USER' } } }); const f = st.fetchImpl;
  st.fetchImpl = async (u, i) => (String(u).endsWith('/workers/scripts') ? { ok: true, status: 200, text: async () => JSON.stringify({ success: true, errors: [], result: [] }) } : f(u, i));
  await refused('a Worker that the list omits but the tags read shows is refused', st, SETUP, /the two reads disagree/);
  const st2 = makeAccount({ rulesets: { http_ratelimit: { id: 'rs2', description: '', rules: [{ id: 'x', ref: 'user_rule', action: 'block', expression: 'true' }] } } }); const f2 = st2.fetchImpl;
  st2.fetchImpl = async (u, i) => (String(u).endsWith(`/zones/${ZONE}/rulesets`) ? { ok: true, status: 200, text: async () => JSON.stringify({ success: true, errors: [], result: [] }) } : f2(u, i));
  await refused('a ruleset that the list omits but its entrypoint read shows is refused (never PUT over)', st2, SETUP, /the two reads disagree/);
  const st3 = makeAccount({ putDropsRules: true });
  let threw = null; try { await run(mod, st3, SETUP); } catch (e) { threw = e; }
  ok('a ruleset PUT whose rules do not read back equal fails the run, before the route', !!threw && /did not read back equal/.test(threw.message) && st3.routes.length === 0, threw && threw.message);
  const st4 = await done(); st4.scripts['wp-wfp-outbound'].sub = { enabled: false, previews_enabled: true };
  await run(mod, st4, SETUP);
  ok('preview URLs on (workers.dev off) on a marked Worker are turned off too', st4.scripts['wp-wfp-outbound'].sub.previews_enabled === false);
  const st5 = await done(); st5.scripts['wp-dispatch'].bindingsOverride = [{ type: 'kv_namespace', name: 'SITES', namespace_id: st5.kv[0].id }];
  const r5 = await run(mod, st5, [...TEARDOWN, '--yes']);
  ok('a marked dispatcher that does not bind the namespace: the namespace is left alone, the map goes', r5.code === 3 && st5.ns !== null && st5.kv.length === 0 && /left alone: dispatch namespace/.test(r5.out), r5.err + r5.out);
  ok('and then there is no done line, the outbound Worker is kept as the anchor, and it says NOT complete', !/teardown done/.test(r5.out) && /NOT complete/.test(r5.out) && !!st5.scripts['wp-wfp-outbound'], r5.out);
}
{
  // A: every list is an array before use; "absent" only on the 404 of the confirming read
  const asList = (needle, result) => { const st = makeAccount(); const f = st.fetchImpl; st.fetchImpl = async (u, i) => ((i.method || 'GET') === 'GET' && needle(String(u)) ? { ok: true, status: 200, text: async () => JSON.stringify({ success: true, errors: [], result }) } : f(u, i)); return st; };
  await refused('an account Worker list that is not a list', asList((u) => u.endsWith('/workers/scripts'), { id: 'x' }), SETUP, /account Worker list did not answer a list/);
  await refused('a zone ruleset list that is not a list', asList((u) => u.endsWith('/rulesets'), 'none'), SETUP, /zone rulesets did not answer a list/);
  await refused('a KV list that is not a list', asList((u) => /kv\/namespaces\?/.test(u), null), SETUP, /KV namespaces/);
  await refused('a proxied DNS list that is not a list', asList((u) => /proxied=true/.test(u), {}), SETUP, /proxied DNS records did not answer a list/);
  await refused('a name DNS list that is not a list', asList((u) => /dns_records\?name=/.test(u), {}), SETUP, /fallback DNS name did not answer a list/);
  const wk = (status, body) => { const st = makeAccount(); const f = st.fetchImpl; st.fetchImpl = async (u, i) => (String(u).endsWith('/wp-dispatch/tags') ? { ok: false, status, text: async () => JSON.stringify(body) } : f(u, i)); return st; };
  await refused('a Worker absent from the list whose confirming read is a 500 is NOT absent', wk(500, { success: false, errors: [{ code: 10001, message: 'x' }] }), SETUP, /did not confirm it is absent/);
  await refused('a Worker absent from the list whose confirming 404 has another code is NOT absent', wk(404, { success: false, errors: [{ code: 7003, message: 'x' }] }), SETUP, /did not confirm it is absent/);
  const rsx = (status, body) => { const st = makeAccount(); const f = st.fetchImpl; st.fetchImpl = async (u, i) => (String(u).endsWith('/http_ratelimit/entrypoint') && (i.method || 'GET') === 'GET' ? { ok: false, status, text: async () => JSON.stringify(body) } : f(u, i)); return st; };
  await refused('a ruleset absent from the list whose confirming read is a 500 is NOT absent', rsx(500, { success: false, errors: [{ code: 10001, message: 'x' }] }), SETUP, /did not confirm it is absent/);
  await refused('a ruleset absent from the list whose confirming 404 has another code is NOT absent', rsx(404, { success: false, errors: [{ code: 7003, message: 'x' }] }), SETUP, /did not confirm it is absent/);
}
{
  // exit 3 only for a --yes run that left something; a dry run of the same state stays 0
  const mk = () => makeAccount({ ns: { namespace_name: 'wp-wfp' }, kv: [{ id: 'e'.repeat(32), title: 'wp-wfp-sites' }], kvKeys: { ['e'.repeat(32)]: [] }, scripts: { 'wp-wfp-outbound': { tags: ['pagefeather-setup'], meta: {}, sub: {} } } });
  const dry = await run(mod, mk(), TEARDOWN);
  ok('a dry run that would leave the namespace behind exits 0', dry.code === 0, dry.err + dry.out);
  const real = await run(mod, mk(), [...TEARDOWN, '--yes']);
  ok('teardown --yes that leaves the namespace or map behind exits 3 (not 0, not 2)', real.code === 3 && mod.EXIT_INCOMPLETE === 3, real.err + real.out);
  const clean = await done(); const okc = await run(mod, clean, [...TEARDOWN, '--yes']);
  ok('a complete teardown exits 0', okc.code === 0);
  // the ruleset container delete is read back
  const rs = await done(); const f = rs.fetchImpl;
  rs.fetchImpl = async (u, i) => (i.method === 'DELETE' && /\/zones\/[^/]+\/rulesets\/[^/]+$/.test(String(u)) ? { ok: true, status: 200, text: async () => JSON.stringify({ success: true, errors: [], result: {} }) } : f(u, i));
  let threw = null; try { await run(mod, rs, [...TEARDOWN, '--yes']); } catch (e) { threw = e; }
  ok('a ruleset container delete that does not read back gone is an error', !!threw && /ruleset was deleted but does not read back gone/.test(threw.message), threw && threw.message);
}
// ---- pagefeather#2065: read-backs are polled (bounded, growing pause, through io.sleep), not read once ----
// lag(): after the DELETE that matches `del`, the next `n` GETs of the path `read(deleteUrl)` answer what that path held BEFORE the delete.
function lag(st, { del, read, n }) {
  const f = st.fetchImpl; let stale = null, left = 0, target = null;
  st.fetchImpl = async (u, i) => {
    const full = String(u).split('/client/v4')[1]; const m = i.method || 'GET';
    if (m === 'DELETE' && del.test(full)) {
      target = read(full);
      const pre = await f(`https://x/client/v4${target}`, { method: 'GET' }); stale = { ok: pre.ok, status: pre.status, txt: await pre.text() };
      const r = await f(u, i); left = n; return r;
    }
    if (m === 'GET' && stale && left > 0 && full.split('?')[0] === target) { left--; return { ok: stale.ok, status: stale.status, text: async () => stale.txt }; }
    return f(u, i);
  };
}
const sleeper = () => { const ms = []; return { ms, sleep: async (x) => { ms.push(x); }, total: () => ms.reduce((a, b) => a + b, 0) }; };
const phaseOfRule = (st) => (u) => { const id = u.match(/\/rulesets\/(\w+)\/rules\//)[1]; const ph = Object.keys(st.rulesets).find((k) => st.rulesets[k].id === id); return `/zones/${ZONE}/rulesets/phases/${ph}/entrypoint`; };
const LAGS = [
  ['the fallback origin', (st) => ({ del: /custom_hostnames\/fallback_origin$/, read: (u) => u }), /the fallback origin was deleted but does not read back gone/],
  ['the http_ratelimit rules', (st) => ({ del: new RegExp(`/rulesets/${st.rulesets.http_ratelimit.id}/rules/`), read: phaseOfRule(st) }), /the http_ratelimit rules were deleted but do not read back gone/],
  ['the custom rules', (st) => ({ del: new RegExp(`/rulesets/${st.rulesets.http_request_firewall_custom.id}/rules/`), read: phaseOfRule(st) }), /the http_request_firewall_custom rules were deleted but do not read back gone/],
  ['the site map (KV)', (st) => ({ del: /\/storage\/kv\/namespaces\/\w+$/, read: () => `/accounts/${ACCT}/storage/kv/namespaces` }), /the site map was deleted but does not read back gone/],
  ['the fallback record', (st) => ({ del: /\/dns_records\/\w+$/, read: () => `/zones/${ZONE}/dns_records` }), /the fallback record was deleted but does not read back gone/],
];
for (const [what, mk, re] of LAGS) {
  const st = await done(); lag(st, { ...mk(st), n: 4 }); const sl = sleeper();
  const r = await run(mod, st, [...TEARDOWN, '--yes'], env(), { sleep: sl.sleep });
  ok(`lag: ${what} reads present 4 times, then gone: teardown finishes in one run`, r.code === 0 && /teardown done/.test(r.out) && sl.ms.length >= 4, r.err + r.out);
  ok(`lag: ${what}: the pauses grow and each is at most 15 s`, sl.ms[1] > sl.ms[0] && sl.ms.every((x) => x <= 15000), JSON.stringify(sl.ms));
  const st2 = await done(); lag(st2, { ...mk(st2), n: 1000 }); const s2 = sleeper();
  let threw = null; try { await run(mod, st2, [...TEARDOWN, '--yes'], env(), { sleep: s2.sleep }); } catch (e) { threw = e; }
  ok(`lag: ${what} still present past the bound: the same error as before`, !!threw && re.test(threw.message), threw && threw.message);
  ok(`lag: ${what}: the default bound is 180 s of pauses, each at most 15 s`, s2.total() >= 180000 && s2.total() <= 195000 && s2.ms.every((x) => x <= 15000) && s2.ms.includes(15000), s2.total());
}

// ---- pagefeather#2065 repro, #2078: ONE transient 500 on a teardown read-back is absorbed by cfFetch's retry, not by the per-call poll ----
// The first read-back GET of the fallback origin after its DELETE answers HTTP 500, then the real answer. Measured: the requests of that
// read, the retry lines cfFetch logged (console.error is its default log), and the pauses of settle() (io.sleep). With the helper's
// retry the read is two requests, one retry line, and settle never pauses. The control turns off the helper retry
// only for the teardown, so setup still runs with its normal retries. Both teardowns must remove the site.
async function readbackFault500Once({ withoutRetry = false } = {}) {
  const st = await done(); const f = st.fetchImpl; let armed = false, faulted = false, reads = 0;
  const re = /custom_hostnames\/fallback_origin$/;
  st.fetchImpl = async (u, i) => {
    const m = i.method || 'GET'; const full = String(u).split('/client/v4')[1];
    if (m === 'DELETE' && re.test(full)) armed = true;
    if (armed && m === 'GET' && re.test(full)) {
      reads++;
      if (!faulted) { faulted = true; return { ok: false, status: 500, text: async () => JSON.stringify({ success: false, errors: [{ code: 10001, message: 'stand-in transient failure' }] }) }; }
    }
    return f(u, i);
  };
  const sl = sleeper(); const lines = []; const realErr = console.error;
  console.error = (m) => { lines.push(String(m)); };
  let r;
  const prev = process.env.CF_RETRY_TRIES;
  if (withoutRetry) process.env.CF_RETRY_TRIES = '1';
  try {
    r = await run(mod, st, [...TEARDOWN, '--yes'], env(), { sleep: sl.sleep });
  } finally {
    console.error = realErr;
    if (prev === undefined) delete process.env.CF_RETRY_TRIES;
    else process.env.CF_RETRY_TRIES = prev;
  }
  const retries = lines.filter((l) => /^cf api: GET \/zones\/<?\w*>?\/custom_hostnames\/fallback_origin answered HTTP 500 on try 1 of \d+; retrying/.test(l)).length;
  return { r, reads, retries, pauses: sl.ms.length, faulted };
}
{
  const doneAfterFault = ({ faulted, r }) => faulted && r.code === 0 && /teardown done/.test(r.out);
  const helperRetried = ({ reads, retries }) => reads === 2 && retries === 1;
  const noPollPause = ({ pauses }) => pauses === 0;
  const x = await readbackFault500Once();
  ok('2065 repro: a read-back that answers 500 once: teardown finishes in the one run', doneAfterFault(x), x.r.err + x.r.out);
  ok('2065 repro: the helper retried it (2 requests, 1 retry line)', helperRetried(x), JSON.stringify({ reads: x.reads, retries: x.retries }));
  ok('2065 repro: the per-call poll never paused', noPollPause(x), String(x.pauses));

  const c = await readbackFault500Once({ withoutRetry: true });
  ok('2065 control: the same fault fired and teardown still finished', doneAfterFault(c), c.r.err + c.r.out);
  ok('2065 control: disabling the helper retry breaks the retry assertion', !helperRetried(c) && c.reads === 2 && c.retries === 0, JSON.stringify({ reads: c.reads, retries: c.retries }));
  ok('2065 control: disabling the helper retry breaks the no-pause assertion', !noPollPause(c) && c.pauses === 1, String(c.pauses));
}

// ---- pagefeather#2065: setup's EMPTY marked container is removed by teardown, read back gone, in the one run ----
const emptyBoth = (st) => { for (const k of Object.keys(st.rulesets)) st.rulesets[k].rules = []; };
for (const [label, knobs] of [['rules listed as []', {}], ['the rules field omitted when empty', { omitEmptyRules: true }], ['the empty container missing from the zone list', { omitEmptyRules: true, hideEmptyFromList: true }]]) {
  const st = await done(); emptyBoth(st); Object.assign(st, knobs); const sl = sleeper();
  const r = await run(mod, st, [...TEARDOWN, '--yes'], env(), { sleep: sl.sleep });
  ok(`container: a partial state (${label}) ends "teardown done" with both containers deleted`, r.code === 0 && /teardown done/.test(r.out) && Object.keys(st.rulesets).length === 0, r.err + r.out);
  ok(`container: (${label}) the delete is of the ruleset by id`, st.writes.filter((w) => /^DELETE \/zones\/[^/]+\/rulesets\/rs\w+$/.test(w)).length === 2, st.writes.join(' | '));
}
{
  const st = await done(); emptyBoth(st); for (const k of Object.keys(st.rulesets)) st.rulesets[k].description = 'somebody else made this';
  const r = await run(mod, st, [...TEARDOWN, '--yes']);
  ok('container: an empty container with NO setup mark is kept', Object.keys(st.rulesets).length === 2 && !st.writes.some((w) => /\/rulesets\/rs/.test(w)), r.err + r.out);
}
{
  const st = await done(); emptyBoth(st); st.hideEmptyFromList = true; for (const k of Object.keys(st.rulesets)) st.rulesets[k].description = 'somebody else made this';
  const r = await run(mod, st, [...TEARDOWN, '--yes']);
  ok('container: an unmarked empty container that the list does not show is kept', Object.keys(st.rulesets).length === 2 && !st.writes.some((w) => /\/rulesets\/rs/.test(w)), r.err + r.out);
}
{
  const st = await done(); emptyBoth(st); const foreign = { id: 'f'.repeat(32), ref: 'someone-elses-rule', action: 'block', expression: 'false', enabled: true };
  st.rulesets.http_ratelimit.rules = [foreign];
  const r = await run(mod, st, [...TEARDOWN, '--yes']);
  ok('container: a container holding a foreign rule is kept, with its rule', Object.keys(st.rulesets).includes('http_ratelimit') && st.rulesets.http_ratelimit.rules.length === 1 && !st.writes.some((w) => w.includes(`/rulesets/${st.rulesets.http_ratelimit.id}`)), r.err + r.out);
}
{
  const st = await done(); emptyBoth(st); st.hideEmptyFromList = true; st.rulesets.http_ratelimit.rules = [{ id: 'f'.repeat(32), ref: 'someone-elses-rule', action: 'block', expression: 'false', enabled: true }];
  const r = await run(mod, st, [...TEARDOWN, '--yes']);
  ok('container: a marked container with a foreign rule, even with the list hiding it, is not deleted', st.rulesets.http_ratelimit && st.rulesets.http_ratelimit.rules.length === 1, r.err + r.out);
}
{
  const st = await done(); emptyBoth(st); lag(st, { del: /\/rulesets\/rs\w+$/, read: () => `/zones/${ZONE}/rulesets/phases/http_ratelimit/entrypoint`, n: 3 }); const sl = sleeper();
  const r = await run(mod, st, [...TEARDOWN, '--yes'], env(), { sleep: sl.sleep });
  ok('container: its delete is read back gone with the bounded poll', r.code === 0 && /teardown done/.test(r.out) && sl.ms.length >= 3, r.err + r.out);
}

// ---- pagefeather#2066: the read-back budget, PF_TEARDOWN_READBACK_S (default 180, 10 to 900, anything else refused by name) ----
{
  // a lag of ~100 s (above the old 60 s budget; the box measured up to ~80 s) passes inside the default
  const st = await done(); lag(st, { del: /custom_hostnames\/fallback_origin$/, read: (u) => u, n: 12 }); const sl = sleeper();
  const r = await run(mod, st, [...TEARDOWN, '--yes'], env(), { sleep: sl.sleep });
  ok('budget: a fallback origin that takes ~100 s to read gone finishes inside the default 180 s', r.code === 0 && /teardown done/.test(r.out) && sl.total() > 60000 && sl.total() < 180000, r.err + r.out + sl.total());
}
{
  const st = await done(); lag(st, { del: /custom_hostnames\/fallback_origin$/, read: (u) => u, n: 1000 }); const sl = sleeper();
  let threw = null; try { await run(mod, st, [...TEARDOWN, '--yes'], env({ PF_TEARDOWN_READBACK_S: '30' }), { sleep: sl.sleep }); } catch (e) { threw = e; }
  ok('budget: PF_TEARDOWN_READBACK_S=30 sets the bound (30 to 45 s of pauses), same error after it', !!threw && /does not read back gone/.test(threw.message) && sl.total() >= 30000 && sl.total() <= 45000, sl.total() + ' ' + (threw && threw.message));
  const st2 = await done(); lag(st2, { del: /custom_hostnames\/fallback_origin$/, read: (u) => u, n: 1000 }); const s2 = sleeper();
  try { await run(mod, st2, [...TEARDOWN, '--yes'], env({ PF_TEARDOWN_READBACK_S: '900' }), { sleep: s2.sleep }); } catch { /* expected */ }
  ok('budget: 900 is accepted (the top of the range)', s2.total() >= 900000 && s2.total() <= 915000, s2.total());
  const st3 = await done(); lag(st3, { del: /custom_hostnames\/fallback_origin$/, read: (u) => u, n: 1000 }); const s3 = sleeper();
  try { await run(mod, st3, [...TEARDOWN, '--yes'], env({ PF_TEARDOWN_READBACK_S: '10' }), { sleep: s3.sleep }); } catch { /* expected */ }
  ok('budget: 10 is accepted (the bottom of the range)', s3.total() >= 10000 && s3.total() <= 25000, s3.total());
}
// pagefeather#2093: ONE budget for setup and teardown. PF_READBACK_S is the name; PF_TEARDOWN_READBACK_S (0.4.2) is still read.
for (const name of ['PF_READBACK_S', 'PF_TEARDOWN_READBACK_S']) {
  for (const bad of ['9', '901', '0', '-30', '60.5', '1e2', 'abc', '', ' 60', '+60', '0x20', '99999']) {
    for (const cmd of [[...TEARDOWN, '--yes'], SETUP]) {
      const st = makeAccount(); const r = await run(mod, st, cmd, env({ [name]: bad, CLOUDFLARE_ACCOUNT_ID: undefined })); // no account id: the account lookup would be the first call
      ok(`budget: ${cmd[0]} with ${name}=${JSON.stringify(bad)} is refused by name, nothing called`, r.code === 2 && new RegExp(`${name} must be a whole number of seconds from 10 to 900`).test(r.err) && st.calls.length === 0, r.err);
    }
  }
}
{
  const st = await done(); const r = await run(mod, st, SETUP, env({ PF_READBACK_S: '60' }));
  ok('budget: setup accepts PF_READBACK_S', r.code === 0, r.err);
  ok('budget: the usage text states the variable, the alias, the range, the default and the measured bounds', /PF_READBACK_S, how long/.test(mod.USAGE) && /PF_TEARDOWN_READBACK_S/.test(mod.USAGE) && /10 to 900/.test(mod.USAGE) && /default 180/.test(mod.USAGE) && /~80 s/.test(mod.USAGE) && /~25 s/.test(mod.USAGE));
  ok('budget: the readme states them too', /PF_READBACK_S/.test(read('../README.md')) && /180/.test(read('../README.md')) && /~80 s/.test(read('../README.md')));
  ok('budget: the readback bound reads the name, the alias, and the name wins', mod.readbackBoundMs({ PF_READBACK_S: '20' }) === 20000 && mod.readbackBoundMs({ PF_TEARDOWN_READBACK_S: '30' }) === 30000 && mod.readbackBoundMs({ PF_READBACK_S: '20', PF_TEARDOWN_READBACK_S: '30' }) === 20000 && mod.readbackBoundMs({}) === 180000);
}
for (const cmd of [SETUP, [...TEARDOWN, '--yes']]) {
  const st = makeAccount();
  const r = await run(mod, st, cmd, env({ PF_READBACK_S: '60', PF_TEARDOWN_READBACK_S: 'bad', CLOUDFLARE_ACCOUNT_ID: undefined }));
  ok(`budget: ${cmd[0]} validates the alias even when the primary name is set`,
    r.code === 2 && /PF_TEARDOWN_READBACK_S must be a whole number/.test(r.err) && st.calls.length === 0, r.err);
}
{
  // the bound reaches setup: a tag read that never answers is polled for the bound, no longer
  const st = makeAccount(); const sl = sleeper();
  lagAfter(st, { arm: /^PUT .*\/scripts\/wp-wfp-outbound$/, read: /^GET .*\/wp-wfp-outbound\/tags$/, stale: gone(10007), n: 1e6 });
  let threw = null; try { await run(mod, st, SETUP, env({ PF_READBACK_S: '30' }), { sleep: sl.sleep }); } catch (e) { threw = e; }
  ok('budget: PF_READBACK_S=30 bounds the setup read-back (30 to 45 s of pauses)', !!threw && sl.total() >= 30000 && sl.total() <= 45000, sl.total() + ' ' + (threw && threw.message));
  const st2 = makeAccount(); const s2 = sleeper();
  lagAfter(st2, { arm: /^PUT .*\/scripts\/wp-wfp-outbound$/, read: /^GET .*\/wp-wfp-outbound\/tags$/, stale: gone(10007), n: 1e6 });
  try { await run(mod, st2, SETUP, env(), { sleep: s2.sleep }); } catch { /* expected */ }
  ok('budget: the default bounds the setup read-back at 180 s', s2.total() >= 180000 && s2.total() <= 200000, s2.total());
}

// ---- pagefeather#2066 review: the container is deleted only when the last read is still the planned, marked, empty ruleset ----
// changeAfterRules(): once the rule deletes of http_ratelimit have run, `fn(st)` changes the container, as another job would.
function changeAfterRules(st, fn) {
  const f = st.fetchImpl; const id = st.rulesets.http_ratelimit.id; let n = st.rulesets.http_ratelimit.rules.length, fired = false;
  st.fetchImpl = async (u, i) => {
    const r = await f(u, i);
    if ((i.method || 'GET') === 'DELETE' && String(u).includes(`/rulesets/${id}/rules/`) && --n === 0 && !fired) { fired = true; fn(st); }
    return r;
  };
}
{
  const st = await done(); changeAfterRules(st, (s2) => { s2.rulesets.http_ratelimit.description = 'claimed by the owner'; });
  const r = await run(mod, st, [...TEARDOWN, '--yes']);
  ok('review 1: the setup mark cleared after the plan: the container is NOT deleted', !!st.rulesets.http_ratelimit && !st.writes.some((w) => w.endsWith(`/rulesets/${st.rulesets.http_ratelimit.id}`)) && /no longer the ruleset setup planned/.test(r.out), r.err + r.out);
}
{
  const st = await done(); changeAfterRules(st, (s2) => { s2.rulesets.http_ratelimit.id = 'e'.repeat(32); });
  const r = await run(mod, st, [...TEARDOWN, '--yes']);
  ok('review 1: the container replaced by another id after the plan: NOT deleted', !!st.rulesets.http_ratelimit && !st.writes.some((w) => w.endsWith(`/rulesets/${'e'.repeat(32)}`)) && /no longer the ruleset setup planned/.test(r.out), r.err + r.out);
}
{
  const st = await done(); changeAfterRules(st, (s2) => { Object.assign(s2.rulesets.http_ratelimit, { id: 'e'.repeat(32), description: 'someone else', rules: [{ id: 'f'.repeat(32), ref: 'theirs', action: 'block', expression: 'false', enabled: true }] }); });
  const r = await run(mod, st, [...TEARDOWN, '--yes']);
  ok('review 2: a replaced container is named as changed, never "of yours" or "keeps the setup mark"', /left: http_ratelimit is no longer the ruleset setup planned/.test(r.out) && !/rule\(s\) of yours/.test(r.out.split('\n').filter((l) => /http_ratelimit/.test(l)).join('\n')) && !/keeps the setup mark/.test(r.out.split('\n').filter((l) => /http_ratelimit/.test(l)).join('\n')) && st.rulesets.http_ratelimit.rules.length === 1, r.err + r.out);
}
{
  const st = await done(); changeAfterRules(st, (s2) => { s2.rulesets.http_ratelimit.rules = [null]; });
  let r, threw = null; try { r = await run(mod, st, [...TEARDOWN, '--yes']); } catch (e) { threw = e; }
  ok('review 3: a null rule entry does not throw; it is foreign and the container is kept', threw === null && !!st.rulesets.http_ratelimit && st.rulesets.http_ratelimit.rules.length === 1, threw ? threw.message : r.err + r.out);
}

// ---- pagefeather#2093: every create read-back in setup is polled (read-after-write lag), never a single read ----
// lagAfter(): once a write matching `arm` has run, the next `n` GETs matching `read` answer `stale()` instead of the truth.
// Returns { reads }, the count of those GETs seen after the arm (a read that is not retried counts 1).
function lagAfter(st, { arm, read, stale, n }) {
  const f = st.fetchImpl; let armed = false, left = n; const seen = { reads: 0 };
  st.fetchImpl = async (u, i) => {
    const full = String(u).split('/client/v4')[1]; const tag = `${i.method || 'GET'} ${full}`;
    const r = await f(u, i);
    if (arm.test(tag)) armed = true;
    else if (armed && read.test(tag)) { seen.reads++; if (left > 0) { left--; return stale(); } }
    return r;
  };
  return seen;
}
function json(status, body) { return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) }; }
function gone(code) { return () => json(404, { success: false, errors: [{ code, message: 'not found' }], result: null }); }
function answers(result) { return () => json(200, { success: true, errors: [], result }); }
function denied() { return () => json(403, { success: false, errors: [{ code: 10000, message: 'Authentication error' }] }); }
const OUTBOUND_UPLOAD = /^PUT .*\/scripts\/wp-wfp-outbound$/;
const OUTBOUND_TAG_READ = /^GET .*\/wp-wfp-outbound\/tags$/;
const A = `/accounts/${ACCT}`; const Z = `/zones/${ZONE}`;
const READBACKS = [
  // [name, arm, read, a stale "not yet" answer, the error after the bound]
  ['the outbound Worker mark (10007)', /^PUT .*\/scripts\/wp-wfp-outbound$/, /^GET .*\/wp-wfp-outbound\/tags$/, gone(10007), /the mark on wp-wfp-outbound could not be read back/],
  ['the dispatcher Worker mark (10007)', /^PUT .*\/scripts\/wp-dispatch$/, /^GET .*\/wp-dispatch\/tags$/, gone(10007), /the mark on wp-dispatch could not be read back/],
  ['the workers.dev switch', /^POST .*\/wp-wfp-outbound\/subdomain$/, /^GET .*\/wp-wfp-outbound\/subdomain$/, gone(10007), /workers\.dev or preview URLs did not read back off/],
  ['the dispatch namespace', new RegExp(`^POST ${A}/workers/dispatch/namespaces$`), new RegExp(`^GET ${A}/workers/dispatch/namespaces/wp-wfp$`), gone(100119), /createNamespace: the namespace did not read back/],
  ['the site map (KV)', new RegExp(`^POST ${A}/storage/kv/namespaces$`), new RegExp(`^GET ${A}/storage/kv/namespaces\\?`), answers([]), /createKV: the site map did not read back/],
  ['the custom ruleset', new RegExp(`^PUT ${Z}/rulesets/phases/http_request_firewall_custom/entrypoint$`), new RegExp(`^GET ${Z}/rulesets/phases/http_request_firewall_custom/entrypoint$`), gone(10003), /putRuleset\(http_request_firewall_custom\): the rules did not read back/],
  ['the rate-limit ruleset', new RegExp(`^PUT ${Z}/rulesets/phases/http_ratelimit/entrypoint$`), new RegExp(`^GET ${Z}/rulesets/phases/http_ratelimit/entrypoint$`), gone(10003), /putRuleset\(http_ratelimit\): the rules did not read back/],
  ['the fallback record', new RegExp(`^POST ${Z}/dns_records$`), new RegExp(`^GET ${Z}/dns_records\\?name=`), answers([]), /createRecord: the fallback record did not read back/],
  ['the fallback origin', new RegExp(`^PUT ${Z}/custom_hostnames/fallback_origin$`), new RegExp(`^GET ${Z}/custom_hostnames/fallback_origin$`), gone(1551), /setFallbackOrigin: the origin did not read back/],
  ['the route', new RegExp(`^POST ${Z}/workers/routes$`), new RegExp(`^GET ${Z}/workers/routes$`), answers([]), /createRoute: the route did not read back/],
];
for (const [what, arm, read, stale, never] of READBACKS) {
  // (a) lag: three "not yet" answers, then the truth: setup passes in one run, and waited
  { const st = makeAccount(); const sl = sleeper(); const seen = lagAfter(st, { arm, read, stale, n: 3 });
    const r = await run(mod, st, SETUP, env(), { sleep: sl.sleep });
    ok(`lag: ${what} reads "not yet" 3 times, then true: setup finishes`, r.code === 0 && /setup done/.test(r.out) && seen.reads === 4 && sl.ms.length >= 3, `${r.err}${r.out} reads=${seen.reads}`);
    ok(`lag: ${what}: the pauses grow and each is at most 15 s`, sl.ms[1] > sl.ms[0] && sl.ms.every((x) => x <= 15000), JSON.stringify(sl.ms)); }
  // (b) never within the bound: the plain error, after about the bound
  { const st = makeAccount(); const sl = sleeper(); lagAfter(st, { arm, read, stale, n: 1e6 });
    let threw = null; try { await run(mod, st, SETUP, env(), { sleep: sl.sleep }); } catch (e) { threw = e; }
    ok(`lag: ${what} never reads true within the bound: setup stops with the true message`, !!threw && never.test(threw.message) && /Run setup again/.test(threw.message) && sl.total() >= 180000 && sl.total() <= 200000, `${sl.total()} ${threw && threw.message}`);
    if (what !== "the route") ok(`lag: ${what}: the route is not made after a read-back that failed`, st.routes.length === 0); }
  // (c) a 403 on the read-back is not lag: it fails at once, one read, no pause
  { const st = makeAccount(); const sl = sleeper(); const seen = lagAfter(st, { arm, read, stale: denied(), n: 1e6 });
    let threw = null; try { await run(mod, st, SETUP, env(), { sleep: sl.sleep }); } catch (e) { threw = e; }
    ok(`lag: ${what} answers 403 on the read-back: it fails at once, one read, no pause`, !!threw && /readback|tagWorker read|403|10000/.test(threw.message) && /10000 Authentication error/.test(threw.message) && seen.reads === 1 && sl.ms.length === 0, `reads=${seen.reads} pauses=${sl.ms.length} ${threw && threw.message}`); }
}
for (const [status, stale, attempts, message] of [
  [0, () => { throw new Error('fake transport failure'); }, 4, /the request failed/],
  [500, () => json(500, { success: false }), 4, /HTTP 500/],
  [401, () => json(401, { success: false }), 1, /HTTP 401/],
  [400, () => json(400, { success: false }), 1, /HTTP 400/],
]) {
  const st = makeAccount();
  const sl = sleeper();
  const seen = lagAfter(st, { arm: OUTBOUND_UPLOAD, read: OUTBOUND_TAG_READ, stale, n: attempts });
  let threw;
  try { await run(mod, st, SETUP, env(), { sleep: sl.sleep }); } catch (e) { threw = e; }
  ok(`read-back: status ${status} stops after transport attempts with no read-back pause`,
    threw && message.test(threw.message) && seen.reads === attempts && sl.ms.length === 0,
    `reads=${seen.reads} pauses=${sl.ms.length} ${threw?.message}`);
}

for (const [what, mismatch, result] of [
  ['the site map (KV)', 'a different ID', () => [{ id: '0'.repeat(32), title: mod.KV_TITLE }]],
  ['the site map (KV)', 'a different title', (st) => [{ id: st.kv[0].id, title: 'another-map' }]],
  ['the fallback record', 'a different mark', () => [{ type: 'AAAA', proxied: true, name: FALLBACK, comment: 'another mark' }]],
  ['the fallback origin', 'a different origin', () => ({ origin: `other.${ZONE_NAME}` })],
  ['the route', 'a different script', () => [{ pattern: mod.ROUTE_PATTERN, script: 'other-worker' }]],
]) {
  const [, arm, read] = READBACKS.find(([name]) => name === what);
  const st = makeAccount();
  const sl = sleeper();
  const seen = lagAfter(st, { arm, read, stale: () => answers(result(st))(), n: 1 });
  const r = await run(mod, st, SETUP, env(), { sleep: sl.sleep });
  ok(`read-back: ${what} waits for the matching answer after ${mismatch}`,
    r.code === 0 && /setup done/.test(r.out) && seen.reads === 2 && sl.ms.length === 1, `reads=${seen.reads} pauses=${sl.ms.length} ${r.err}`);
}

for (const [label, next] of [['404', gone(10007)], ['403', denied()], ['malformed tag list', answers(null)]]) {
  const st = makeAccount({ dropUploadTags: true });
  let reads = 0;
  lagAfter(st, {
    arm: /^PUT .*\/wp-wfp-outbound\/tags$/,
    read: OUTBOUND_TAG_READ,
    stale: () => ++reads === 1 ? answers([])() : next(),
    n: 1e6,
  });
  let threw;
  try { await run(mod, st, SETUP, env({ PF_READBACK_S: '10' })); } catch (e) { threw = e; }
  ok(`mark message: an absent mark followed by ${label} gives no manual deletion advice`,
    reads > 1 && threw && /could not be read back/.test(threw.message) && !/by hand|WITHOUT/.test(threw.message), threw?.message);
}
{
  // the Worker mark, the three truths of the message
  // 1. lag: the mark was never READ: the message says so and never claims the Worker is unmarked
  const st = makeAccount(); lagAfter(st, { arm: /^PUT .*\/scripts\/wp-wfp-outbound$/, read: /^GET .*\/wp-wfp-outbound\/tags$/, stale: gone(10007), n: 1e6 });
  let threw = null; try { await run(mod, st, SETUP, env()); } catch (e) { threw = e; }
  ok('mark message: unread mark says "could not be read back" and that setup can run again', !!threw && /the mark on wp-wfp-outbound could not be read back/.test(threw.message) && /Run setup again: a Worker that carries the mark is resumed/.test(threw.message), threw && threw.message);
  ok('mark message: unread mark does NOT say "WITHOUT the setup mark" or "delete by hand"', !!threw && !/WITHOUT/.test(threw.message) && !/by hand/.test(threw.message), threw && threw.message);
  ok('mark message: the Worker really carries the mark (the lag was only in the read)', st.scripts['wp-wfp-outbound'].tags.includes('pagefeather-setup'));
  // 2. the tags read answers 200 WITHOUT the mark all the way to the bound: absent, so "delete by hand" is true
  const st2 = makeAccount({ dropUploadTags: true }); const sl = sleeper();
  lagAfter(st2, { arm: /^PUT .*\/scripts\/wp-wfp-outbound$/, read: /^GET .*\/wp-wfp-outbound\/tags$/, stale: answers([]), n: 1e6 });
  let threw2 = null; try { await run(mod, st2, SETUP, env(), { sleep: sl.sleep }); } catch (e) { threw2 = e; }
  ok('mark message: a mark that reads back ABSENT after the bound keeps "delete wp-wfp-outbound by hand"', !!threw2 && /WITHOUT the setup mark/.test(threw2.message) && /delete wp-wfp-outbound by hand/.test(threw2.message) && sl.total() >= 180000, threw2 && threw2.message);
  // 3. a mark that shows after some lag is not an error at all, and it is PUT only when the upload dropped it
  const st3 = makeAccount({ dropUploadTags: true }); const s3 = sleeper();
  lagAfter(st3, { arm: /^PUT .*\/scripts\/wp-wfp-outbound$/, read: /^GET .*\/wp-wfp-outbound\/tags$/, stale: gone(10007), n: 2 });
  const r3 = await run(mod, st3, SETUP, env(), { sleep: s3.sleep });
  ok('mark message: lag, then a read that shows an upload without the mark: the mark is set and read back', r3.code === 0 && st3.scripts['wp-wfp-outbound'].tags.includes('pagefeather-setup') && st3.writes.some((w) => w.endsWith('/wp-wfp-outbound/tags')), r3.err);
  // 4. the tags PUT was accepted but every read after it is lag: the mark is NOT known to be absent
  const st5 = makeAccount({ dropUploadTags: true });
  lagAfter(st5, { arm: /^PUT .*\/wp-wfp-outbound\/tags$/, read: /^GET .*\/wp-wfp-outbound\/tags$/, stale: gone(10007), n: 1e6 });
  let threw5 = null; try { await run(mod, st5, SETUP, env()); } catch (e) { threw5 = e; }
  ok('mark message: the tags PUT was accepted and every read after it is lag: "could not be read back", never "by hand"', !!threw5 && /the mark on wp-wfp-outbound could not be read back/.test(threw5.message) && !/by hand/.test(threw5.message) && !/WITHOUT/.test(threw5.message), threw5 && threw5.message);
  const st4 = makeAccount(); const r4 = await run(mod, st4, SETUP, env());
  ok('mark message: an upload that kept the mark needs no tags PUT', r4.code === 0 && !st4.writes.some((w) => w.endsWith('/tags')), r4.err);
}
{
  // a hard error on the FIRST tag read (a 403) is not lag either
  const st = makeAccount(); const sl = sleeper(); const seen = lagAfter(st, { arm: /^PUT .*\/scripts\/wp-wfp-outbound$/, read: /^GET .*\/wp-wfp-outbound\/tags$/, stale: denied(), n: 1e6 });
  let threw = null; try { await run(mod, st, SETUP, env(), { sleep: sl.sleep }); } catch (e) { threw = e; }
  ok('hard error: a 403 on the first tag read: one read, no pause, the message says the mark could not be read', !!threw && seen.reads === 1 && sl.ms.length === 0 && /could not be read back/.test(threw.message) && !/by hand/.test(threw.message), `${seen.reads} ${threw && threw.message}`);
}

console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
