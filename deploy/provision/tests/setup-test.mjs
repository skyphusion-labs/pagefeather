// setup.mjs and teardown (#2005), against a stateful fake Cloudflare API (setup-fake-cf.mjs).
// Run: node deploy/provision/tests/setup-test.mjs [path to a copy of setup.mjs]   (the mutation run passes a mutant copy)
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
  ok('the template has the same three bindings', /binding = "SITES"/.test(tpl) && /binding = "DISPATCHER"/.test(tpl) && /binding = "DISPATCHER_OUT"/.test(tpl) && /service = "wp-wfp-outbound", parameters = \["SITE"\]/.test(tpl));
  ok('the compatibility date is the runtime date lib.sh reads', d.meta.compatibility_date === /compatibility_date = "(.*?)"/.exec(read('../../../runtime/wrangler.toml'))[1]);
  ok('both Workers carry the setup mark', d.tags.includes('pagefeather-setup') && o.tags.includes('pagefeather-setup'));
  ok('no workers.dev address and no preview URL on either Worker (read back)', d.sub.enabled === false && d.sub.previews_enabled === false && o.sub.enabled === false && o.sub.previews_enabled === false, JSON.stringify([d.sub, o.sub]));
  const dns = st.dns[0];
  ok('the fallback record is AAAA 100:: proxied with the setup comment', dns && dns.type === 'AAAA' && dns.content === '100::' && dns.proxied === true && dns.name === FALLBACK && /^pagefeather-setup/.test(dns.comment), JSON.stringify(dns));
  ok('the zone fallback origin is the fallback hostname', st.fo === FALLBACK);
  // WAF: the Free table of waf.tf
  const waf = read('../../wfp/terraform/shared/waf.tf');
  const tfRules = [...waf.matchAll(/ref\s+= "(\w+)"[\s\S]*?expression\s+= "((?:[^"\\]|\\.)*)"/g)].map((m) => [m[1], m[2].replace(/\\"/g, '"')]);
  const want = ['block_wp_probe_paths', 'challenge_author_enumeration', 'block_xmlrpc', 'block_wp_login_burst'];
  const got = [...st.rulesets.http_request_firewall_custom.rules, ...st.rulesets.http_ratelimit.rules];
  ok('the four floor rules are made', JSON.stringify(got.map((x) => x.ref)) === JSON.stringify(want), JSON.stringify(got.map((x) => x.ref)));
  ok('each floor rule has the expression waf.tf has', want.every((ref) => { const t = tfRules.find((x) => x[0] === ref); const g = got.find((x) => x.ref === ref); return t && g && t[1] === g.expression; }));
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
  await refused('a route list that is not a list', shaped, SETUP, /could not be read as a list/);
  const unstructured = makeAccount(); const f2 = unstructured.fetchImpl;
  unstructured.fetchImpl = async (u, i) => (String(u).includes('/tags') ? { ok: false, status: 404, text: async () => '<html>Not Found</html>' } : f2(u, i));
  await refused('a bare 404 with no Cloudflare error body is not "absent"', unstructured, SETUP, /could not be read/);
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
  ok('the preflight gap list: one REFUSED line', (r.err.match(/REFUSED/g) || []).length === 1);
  ok('the preflight gap list: nothing written', st.writes.length === 0);
  ok('the preflight gap list: states the limit', /cannot prove a write permission/.test(r.err));
}

// ---- 4. a part-way setup: the route is not made, the rerun resumes, a completed one writes nothing
{
  const st = makeAccount({ fail: [`PUT /zones/${ZONE}/rulesets/phases/http_ratelimit`], failOnce: true });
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
  ok('teardown works on a partial set', r.code === 0 && !st.scripts['wp-wfp-outbound'] && st.ns === null, r.err + r.out);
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
console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
