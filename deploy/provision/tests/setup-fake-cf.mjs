// A stateful stand-in for the parts of the Cloudflare API that setup.mjs and teardown use (#2005). In memory, no network.
// `calls` logs every request as "METHOD path"; `writes` keeps the ones that are not a GET.
// Knobs on the returned `st`: st.deny (a list of "METHOD /path-prefix" answered 403), st.fail (answered 500, with st.failOnce
// to fail only the first time, or st.failTimes: n to fail only the first n times), st.chMode ('on' | 'off' | 'auth'),
// st.subdomainSticky (workers.dev stays on after the POST). cfFetch retries a 5xx on a GET, PUT, DELETE or marked POST,
// so a fault that must stop a run has to last the helper's tries (CF_RETRY_TRIES, 4): failTimes: 4.
export const ACCT = 'a'.repeat(32);
export const ZONE = 'b'.repeat(32);
export const ZONE_NAME = 'saas.example';
export const FALLBACK = 'fallback.saas.example';
export const TOKEN = 'a-fake-test-token';

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) });
const okJ = (result, extra = {}) => res(200, { success: true, errors: [], messages: [], result, ...extra });
const nf = (code = 7003, message = 'not found') => res(404, { success: false, errors: [{ code, message }], result: null });

export function makeAccount(init = {}) {
  const st = {
    calls: [], writes: [], deny: [], fail: [], failOnce: false, failed: new Set(), chMode: 'on', subdomainSticky: false, foDelete1039: 0,
    zone: { id: ZONE, name: ZONE_NAME, account: { id: ACCT } },
    accounts: [{ id: ACCT, name: 'Test Account' }],
    hostnames: [], routes: [], dns: [], rulesets: {}, fo: null, ns: null, nsScripts: [], kv: [], kvKeys: {}, scripts: {}, seq: 1,
    ...init,
  };
  const id = (p) => `${p}${String(st.seq++).padStart(4, '0')}`.padEnd(32, '0').slice(0, 32).replace(/[^0-9a-f]/g, 'c');
  st.fetchImpl = async (url, init2) => {
    const full = String(url).split('/client/v4')[1];
    const method = init2.method || 'GET';
    const [path, query = ''] = full.split('?');
    const q = new URLSearchParams(query);
    const tag = `${method} ${full}`;
    st.calls.push(tag);
    if (method !== 'GET') st.writes.push(tag);
    if (st.deny.some((d) => tag.startsWith(d))) return res(403, { success: false, errors: [{ code: 10000, message: 'Authentication error' }] });
    const fk = st.fail.find((d) => tag.startsWith(d));
    const lim = st.failTimes ?? (st.failOnce ? 1 : Infinity); st.failsSeen = st.failsSeen || {};
    if (fk && (st.failsSeen[fk] || 0) < lim) { st.failed.add(fk); st.failsSeen[fk] = (st.failsSeen[fk] || 0) + 1; return res(500, { success: false, errors: [{ code: 10001, message: 'stand-in failure' }] }); }
    let m;
    // accounts
    if (method === 'GET' && path === '/accounts') return okJ(st.accounts, { result_info: { total_count: st.accounts.length } });
    if (method === 'GET' && path === `/accounts/${ACCT}`) return okJ({ id: ACCT, name: 'Test Account' });
    // zone
    if (method === 'GET' && path === `/zones/${ZONE}`) return okJ(st.zone);
    if (method === 'GET' && path === `/zones/${ZONE}/custom_hostnames`) {
      if (st.chMode === 'auth') return res(403, { success: false, errors: [{ code: 10000, message: 'Authentication error' }] });
      if (st.chMode === 'off') return res(400, { success: false, errors: [{ code: 1400, message: 'Cloudflare for SaaS custom hostnames are not enabled for this zone' }] });
      return okJ(st.hostnames, { result_info: { page: 1, per_page: 1, count: st.hostnames.length, total_count: st.hostnames.length } });
    }
    if (path === `/zones/${ZONE}/custom_hostnames/fallback_origin`) {
      if (method === 'GET') return st.fo ? okJ({ origin: st.fo, status: 'active' }) : nf(1551, 'no fallback origin');
      if (method === 'PUT') { st.fo = JSON.parse(init2.body).origin; return okJ({ origin: st.fo, status: 'pending_deployment' }); }
      if (method === 'DELETE') {
        if (st.foDelete1039 > 0) { st.foDelete1039--; return res(400, { success: false, errors: [{ code: 1039, message: 'cannot delete the fallback origin: it is in use' }] }); }
        st.fo = null; return okJ({});
      }
    }
    if (path === `/zones/${ZONE}/workers/routes`) {
      if (method === 'GET') return okJ(st.routes);
      if (method === 'POST') { const b = JSON.parse(init2.body); const r = { id: id('r'), ...b }; st.routes.push(r); return okJ(r); }
    }
    if ((m = path.match(/^\/zones\/[^/]+\/workers\/routes\/(\w+)$/)) && method === 'DELETE') { st.routes = st.routes.filter((r) => r.id !== m[1]); return okJ({ id: m[1] }); }
    if (path === `/zones/${ZONE}/dns_records`) {
      if (method === 'GET') {
        let l = st.dns;
        if (q.get('proxied') === 'true') l = l.filter((r) => r.proxied === true);
        if (q.get('name')) l = l.filter((r) => r.name === q.get('name'));
        return okJ(l);
      }
      if (method === 'POST') { const r = { id: id('d'), ...JSON.parse(init2.body) }; st.dns.push(r); return okJ(r); }
    }
    if ((m = path.match(/^\/zones\/[^/]+\/dns_records\/(\w+)$/)) && method === 'DELETE') { st.dns = st.dns.filter((r) => r.id !== m[1]); return okJ({ id: m[1] }); }
    if (path === `/zones/${ZONE}/rulesets` && method === 'GET') return okJ(Object.entries(st.rulesets).filter(([, r]) => !(st.hideEmptyFromList && r.rules.length === 0)).map(([ph, r]) => ({ id: r.id, phase: ph, kind: 'zone', name: r.name })));
    if ((m = path.match(/^\/zones\/[^/]+\/rulesets\/phases\/(\w+)\/entrypoint$/))) {
      const ph = m[1];
      if (method === 'GET') { const rs0 = st.rulesets[ph]; if (!rs0) return nf(10003, 'no ruleset'); if (st.omitEmptyRules && rs0.rules.length === 0) { const { rules, ...rest } = rs0; return okJ(rest); } return okJ(rs0); }
      if (method === 'PUT') {
        const b = JSON.parse(init2.body);
        if (st.rulesets[ph] && st.rulesets[ph].rules.length && !st.rulesets[ph].marked && st.putOverRulesRefused) return res(409, { success: false, errors: [{ code: 1, message: 'conflict' }] });
        st.rulesets[ph] = { id: `rs${ph}`.padEnd(32, '0').slice(0, 32), name: b.name, description: b.description, phase: ph, kind: 'zone', rules: st.putDropsRules ? [] : b.rules.map((r) => ({ id: id('u'), ...r })) };
        return okJ(st.rulesets[ph]);
      }
    }
    if ((m = path.match(/^\/zones\/[^/]+\/rulesets\/(\w+)\/rules\/(\w+)$/)) && method === 'DELETE') {
      const rs = Object.values(st.rulesets).find((r) => r.id === m[1]);
      if (!rs) return nf();
      rs.rules = rs.rules.filter((r) => r.id !== m[2]); return okJ(rs);
    }
    if ((m = path.match(/^\/zones\/[^/]+\/rulesets\/(\w+)$/)) && method === 'DELETE') {
      const k = Object.keys(st.rulesets).find((p2) => st.rulesets[p2].id === m[1]);
      if (!k) return nf(); delete st.rulesets[k]; return okJ({});
    }
    // dispatch namespace
    if (path === `/accounts/${ACCT}/workers/dispatch/namespaces` && method === 'POST') { st.ns = { namespace_name: JSON.parse(init2.body).name }; return okJ(st.ns); }
    if (path === `/accounts/${ACCT}/workers/dispatch/namespaces/wp-wfp`) {
      if (method === 'GET') return st.ns ? okJ(st.ns) : nf(100119, 'namespace not found');
      if (method === 'DELETE') { st.ns = null; st.nsScripts = []; return okJ({}); }
    }
    if (path === `/accounts/${ACCT}/workers/dispatch/namespaces/wp-wfp/scripts` && method === 'GET') return st.ns ? okJ(st.nsScripts.map((s) => ({ id: s }))) : nf(100119, 'namespace not found');
    // KV
    if (path === `/accounts/${ACCT}/storage/kv/namespaces`) {
      if (method === 'GET') { const per = Number(q.get('per_page') || 20); const pg = Number(q.get('page') || 1); return okJ(st.kv.slice((pg - 1) * per, pg * per).map(({ id: i, title }) => ({ id: i, title }))); }
      if (method === 'POST') { const k = { id: id('e'), title: JSON.parse(init2.body).title }; st.kv.push(k); st.kvKeys[k.id] = []; return okJ(k); }
    }
    if ((m = path.match(/^\/accounts\/[^/]+\/storage\/kv\/namespaces\/(\w+)\/keys$/)) && method === 'GET') return st.kvKeys[m[1]] ? okJ(st.kvKeys[m[1]].map((name) => ({ name }))) : nf();
    if ((m = path.match(/^\/accounts\/[^/]+\/storage\/kv\/namespaces\/(\w+)$/)) && method === 'DELETE') { st.kv = st.kv.filter((k) => k.id !== m[1]); return okJ({}); }
    // Workers
    if (path === `/accounts/${ACCT}/workers/scripts` && method === 'GET') return okJ(Object.keys(st.scripts).map((id2) => ({ id: id2 })));
    if ((m = path.match(/^\/accounts\/[^/]+\/workers\/scripts\/([\w-]+)$/))) {
      const n = m[1];
      if (method === 'PUT') {
        const meta = JSON.parse(await init2.body.get('metadata').text());
        const source = await init2.body.get('worker.js').text();
        st.scripts[n] = { meta, source, tags: meta.tags || [], sub: { enabled: true, previews_enabled: true } };
        if (st.dropUploadTags) st.scripts[n].tags = [];
        return okJ({ id: n });
      }
      if (method === 'DELETE') { if (!st.scripts[n]) return nf(); delete st.scripts[n]; return okJ({}); }
    }
    if ((m = path.match(/^\/accounts\/[^/]+\/workers\/scripts\/([\w-]+)\/tags$/))) {
      const s = st.scripts[m[1]];
      if (!s) return nf(10007, 'script not found');
      if (method === 'GET') return okJ(s.tags);
      if (method === 'PUT') { s.tags = JSON.parse(init2.body); return okJ(s.tags); }
    }
    if ((m = path.match(/^\/accounts\/[^/]+\/workers\/scripts\/([\w-]+)\/subdomain$/))) {
      const s = st.scripts[m[1]];
      if (!s) return nf();
      if (method === 'POST') { if (!st.subdomainSticky) s.sub = { enabled: JSON.parse(init2.body).enabled, previews_enabled: JSON.parse(init2.body).previews_enabled }; return okJ(s.sub); }
      if (method === 'GET') return okJ(s.sub);
    }
    if ((m = path.match(/^\/accounts\/[^/]+\/workers\/scripts\/([\w-]+)\/deployments$/)) && method === 'GET') {
      const s = st.scripts[m[1]]; if (!s) return nf();
      return okJ({ deployments: [{ created_on: '2026-12-08T00:00:00Z', versions: [{ version_id: `v-${m[1]}`, percentage: 100 }] }] });
    }
    if ((m = path.match(/^\/accounts\/[^/]+\/workers\/scripts\/([\w-]+)\/versions\/v-([\w-]+)$/)) && method === 'GET') {
      const s = st.scripts[m[2]]; if (!s) return nf();
      return okJ({ resources: { bindings: s.bindingsOverride || s.meta.bindings } });
    }
    return res(404, { success: false, errors: [] }); // an unknown path: an UNSTRUCTURED 404, which setup must not read as "absent"
  };
  return st;
}

export const env = (over = {}) => ({ CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCT, WFP_SAAS_ZONE_ID: ZONE, WFP_SAAS_FALLBACK: FALLBACK, ...over });
export const ARGS = ['--zone-name', ZONE_NAME];

// Run main with captured output.
export async function run(mod, st, argv, e = env(), extra = {}) {
  const out = []; const err = [];
  const code = await mod.main(argv, e, { out: (m) => out.push(m), err: (m) => err.push(m), fetchImpl: st.fetchImpl, sleep: async () => {}, ...extra });
  return { code, out: out.join('\n'), err: err.join('\n') };
}
