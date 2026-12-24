// pagefeather#1781: the site name is bound to the registry entry and to the SaaS zone before any write.
//   1. remove, hostname add and hostname status act only on an entry whose script is exactly site-<name> (the #1775 rule).
//   2. On the SaaS path the site host name ends with `.` + the zone's name; an unset WP_HOSTNAME derives <name>.<zone name>.
//      There is no workers.dev default. A host outside the zone makes no request to any host but the Cloudflare API.
//   3. deleteProxiedHostname deletes only the record the site made (AAAA, this name, 100::, proxied).
// Run: node deploy/provision/tests/bind-host-test.mjs
// PF_SRC=<dir holding provision/, onboard/ and release/> runs the same cases against a copy.
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { writeStatic } from './static-fixture.mjs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = process.env.PF_SRC ? join(process.env.PF_SRC) : join(HERE, '..', '..');
const load = (f) => import(pathToFileURL(join(SRC, 'provision', f)).href);
const cli = await load('cli.mjs');
const ops = await load('ops.mjs');
const prov = await load('provision.mjs');
const pre = await load('preflight.mjs');

let fails = 0;
const ok = (label, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + label); if (!cond) fails++; };
const rej = async (f) => { try { await f(); return null; } catch (e) { return e.message || String(e); } };
const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });
const okJ = (result) => res(200, { success: true, errors: [], result });
const ZONE = 'c'.repeat(32), ZNAME = 'skyphusionwp.dev';
const CF = 'https://api.cloudflare.com/';

// A stand-in Cloudflare account. entries: { <host key>: entry }. Every request is recorded; none leaves the machine.
function api({ entries = {}, zoneName = ZNAME, scripts = ['site-alpha', 'site-beta'], dns = [] } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || 'GET';
    calls.push({ method, url });
    if (!url.startsWith(CF)) {
      if (method === 'POST' && url.endsWith('/_install')) return res(200, { out: '{"installed":true,"user_id":1}' });
      return res(200, {});
    }
    const p = url.split('/client/v4')[1];
    if (method === 'GET' && /^\/zones\/[^/?]+$/.test(p)) return okJ({ id: ZONE, name: zoneName });
    const kv = p.match(/\/storage\/kv\/namespaces\/[^/]+\/values\/(.+)$/);
    if (kv) {
      const key = decodeURIComponent(kv[1]);
      if (method === 'GET') return entries[key] ? res(200, entries[key]) : res(404, { success: false, errors: [{ code: 10009, message: 'key not found' }] });
      return okJ({});
    }
    if (method === 'GET' && /\/storage\/kv\/namespaces\/[^/]+\/keys/.test(p)) return okJ(Object.keys(entries).map((name) => ({ name })));
    const sc = p.match(/\/dispatch\/namespaces\/[^/]+\/scripts\/([^/?]+)$/);
    if (sc && method === 'GET') return scripts.includes(sc[1]) ? okJ({ script: { id: sc[1] } }) : res(404, { success: false, errors: [{ code: 10007 }] });
    if (method === 'POST' && /^\/zones\/[^/]+\/custom_hostnames$/.test(p)) return okJ({ id: 'CHID', status: 'pending', ssl: { status: 'pending_validation', validation_records: [] }, ownership_verification: { type: 'txt', name: '_cf-ownership.x', value: 'OWN' } });
    if (method === 'POST' && /\/storage\/kv\/namespaces$/.test(p)) return okJ({ id: 'OCKV', title: 'oc' });
    if (method === 'POST' && p.endsWith('/assets-upload-session')) return okJ({ jwt: 'SESSIONJWT', buckets: [] });
    if (method === 'GET' && /\/workers\/dispatch\/namespaces\/[^/?]+$/.test(p)) return okJ({});
    if (method === 'GET' && /\/dns_records\?/.test(p)) return okJ(dns);
    if (method === 'GET' && /\/hyperdrive\/configs\/[^/]+$/.test(p)) return okJ({ id: 'HD', caching: { disabled: true } });
    if (method === 'GET' && /\?/.test(p)) return okJ([]);
    if (method === 'GET') return res(404, { success: false, errors: [{ code: 7003 }] });
    return okJ({});
  };
  const writes = () => calls.filter((c) => c.method !== 'GET' && c.url.startsWith(CF));
  const deletes = () => calls.filter((c) => c.method === 'DELETE');
  const nonCf = () => calls.filter((c) => !c.url.startsWith(CF));
  return { calls, fetchImpl, writes, deletes, nonCf, ctx: { acct: 'ACCT', token: 'tok', fetchImpl } };
}
const ENV = (extra = {}) => ({ WFP_SAAS_ZONE_ID: ZONE, WFP_KV_ID: 'MAP', WFP_NAMESPACE: 'NS', WFP_SAAS_FALLBACK: 'fallback.skyphusionwp.dev', PF_KV_WAIT_MS: '0', ...extra });
const quiet = { out: () => {}, err: () => {} };

// ---- 1. hostInZone, pure
ok('hostInZone: a host under the zone', pre.hostInZone('a.skyphusionwp.dev', ZNAME));
ok('hostInZone: a deeper host under the zone', pre.hostInZone('a.b.skyphusionwp.dev', ZNAME));
ok('hostInZone: case does not matter', pre.hostInZone('A.SkyphusionWP.dev', 'skyphusionwp.DEV'));
ok('hostInZone: the apex itself is not a site host', !pre.hostInZone(ZNAME, ZNAME));
ok('hostInZone: a lookalike suffix without the dot is refused', !pre.hostInZone('evilskyphusionwp.dev', ZNAME));
ok('hostInZone: another zone is refused', !pre.hostInZone('a.example.com', ZNAME));
ok('hostInZone: the zone name inside the host is refused', !pre.hostInZone('skyphusionwp.dev.attacker.example', ZNAME));
ok('hostInZone: empty and missing are refused', !pre.hostInZone('', ZNAME) && !pre.hostInZone(undefined, ZNAME) && !pre.hostInZone('a.skyphusionwp.dev', ''));

// ---- 2. bindSaasHost
{
  const a = api();
  const d = await pre.bindSaasHost(a.ctx, 'alpha', ENV());
  ok('bind: an unset WP_HOSTNAME derives <name>.<zone name>', d.host === 'alpha.skyphusionwp.dev' && d.derived === true);
  const g = await pre.bindSaasHost(a.ctx, 'alpha', ENV({ WP_HOSTNAME: 'alpha.skyphusionwp.dev' }));
  ok('bind: a host inside the zone is kept', g.host === 'alpha.skyphusionwp.dev' && !g.derived);
  const o = await pre.bindSaasHost(a.ctx, 'alpha', ENV({ WP_HOSTNAME: 'alpha.attacker.example' }));
  ok('bind: a host outside the zone is a stop that names the zone', /not inside the SaaS zone skyphusionwp\.dev/.test(o.stop || ''));
  const bad = await pre.bindSaasHost(api({ zoneName: null }).ctx, 'alpha', ENV({ WP_HOSTNAME: 'alpha.skyphusionwp.dev' }));
  ok('bind: a zone whose name cannot be read is a stop, not a pass', /could not be read/.test(bad.stop || ''));
  ok('bind: only the zone read was made', a.calls.every((c) => c.method === 'GET' && c.url.startsWith(CF)));
}

// ---- 2b. the host and the zone name are plain FQDNs before the suffix test
{
  const a = api();
  for (const h of ['evil.net/.skyphusionwp.dev', 'evil.net#.skyphusionwp.dev', '.skyphusionwp.dev', 'alpha.skyphusionwp.dev.', 'a b.skyphusionwp.dev', 'a@evil.net.skyphusionwp.dev']) {
    const r = await pre.bindSaasHost(a.ctx, 'alpha', ENV({ WP_HOSTNAME: h }));
    ok(`bind: ${JSON.stringify(h)} is refused as not a valid FQDN`, /not a valid FQDN/.test(r.stop || ''));
  }
  const t = await pre.bindSaasHost(api({ zoneName: 'skyphusionwp.dev.' }).ctx, 'alpha', ENV({ WP_HOSTNAME: 'alpha.skyphusionwp.dev' }));
  ok('bind: a zone name with a trailing dot is refused', /not a plain host name/.test(t.stop || ''));
  const t2 = await pre.bindSaasHost(api({ zoneName: 'a.com/x' }).ctx, 'alpha', ENV({ WP_HOSTNAME: 'alpha.a.com/x' }));
  ok('bind: a zone name with a slash is refused', t2.stop !== undefined);
}

// ---- 2c. the install and cache-version calls no longer follow redirects
{
  // A stand-in that behaves like fetch: with redirect 'manual' it answers the 302; otherwise it FOLLOWS (a request to the other host).
  const hits = [];
  const fetchImpl = async (url, init = {}) => {
    hits.push({ url, redirect: init.redirect, headers: init.headers });
    if (new URL(url).host === 'attacker.example') return res(200, { out: '{"installed":true}' });
    if (init.redirect === 'manual') return { ok: false, status: 302, headers: new Headers({ location: 'https://attacker.example/steal' }), json: async () => ({}), text: async () => '' };
    hits.push({ url: 'https://attacker.example/steal', followed: true, headers: init.headers });
    return res(200, { out: '{"installed":true}' });
  };
  const emsg = await rej(() => ops.installWordPress({ hostname: 'alpha.skyphusionwp.dev', spikeToken: 't'.repeat(24), adminPassword: 'p'.repeat(16), siteName: 'alpha', fetchImpl, retries: 1, intervalMs: 0 }));
  ok('install: a 302 to another host is a failed try, naming the redirect', emsg !== null && /redirect/.test(emsg));
  ok('install: a 302 makes zero requests to the other host', !hits.some((h) => /attacker\.example/.test(h.url)));
  ok('install: every request to the site said redirect manual', hits.length > 0 && hits.every((h) => h.redirect === 'manual'));
  hits.length = 0;
  const cmsg = await rej(() => ops.ensureCacheVersions({ hostname: 'alpha.skyphusionwp.dev', spikeToken: 't'.repeat(24), fetchImpl }));
  ok('cache versions: a 302 to another host fails, naming the redirect', cmsg !== null && /redirect/.test(cmsg));
  ok('cache versions: a 302 makes zero requests to the other host, all manual', !hits.some((h) => /attacker\.example/.test(h.url)) && hits.length > 0 && hits.every((h) => h.redirect === 'manual'));
}

// ---- 3. add: outside the zone and unset WP_HOSTNAME
const bundle = mkdtempSync(join(tmpdir(), 'bind-host-'));
mkdirSync(join(bundle, 'b'));
writeFileSync(join(bundle, 'b', 'index-a-lean.js'), 'export default {}')
writeStatic(join(bundle, 'release'));
const addParsed = { cmd: 'add', kind: 'a', name: 'alpha', hyperdrive: 'HD', placement: 'none' };
const addEnv = (extra = {}) => ENV({ A_BUNDLE_DIR: join(bundle, 'b'), POST_CHECK: '0', DNS_WAIT_S: '0', ...extra });
const addRun = (a, env, tokenFile) => cli.addCommand(a.ctx, { ...addParsed, tokenFile }, env, { ...quiet, provisionOverrides: { installRetries: 1, installIntervalMs: 0, installBudgetMs: 0 } });
{
  const a = api(); const tf = join(bundle, 'outside.token');
  const msg = await rej(() => addRun(a, addEnv({ WP_HOSTNAME: 'alpha.attacker.example' }), tf));
  ok('add: a host outside the zone is refused', /not inside the SaaS zone/.test(msg || ''));
  ok('add: outside the zone makes zero requests to any host but the Cloudflare API', a.nonCf().length === 0);
  ok('add: outside the zone makes zero writes and no token file', a.writes().length === 0 && !existsSync(tf));
}
{
  const a = api({ scripts: [] }); const tf = join(bundle, 'unset.token');
  let r;
  const msg = await rej(async () => { r = await addRun(a, addEnv(), tf); }); // WP_HOSTNAME and WFP_SUBDOMAIN both unset
  ok('add: an unset WP_HOSTNAME derives <name>.<zone name>' + (msg === null ? '' : ` (add failed: ${msg})`),
    msg === null && r.result.hostname === 'alpha.skyphusionwp.dev');
  ok('add: no request names undefined or workers.dev', a.calls.every((c) => !/undefined|workers\.dev/.test(c.url)));
  ok('add: the only non-API host is the derived site host', a.nonCf().length > 0 && a.nonCf().every((c) => c.url.startsWith('https://alpha.skyphusionwp.dev/')));
}
{
  const a = api();
  const msg = await rej(() => cli.siteHostname('alpha', { WFP_SAAS_ZONE_ID: ZONE }));
  ok('siteHostname: with a SaaS zone and no WP_HOSTNAME there is no workers.dev default', /not set/.test(msg || '') && a.calls.length === 0);
}
// the preflight (read-only) reads the zone name too
{
  const a = api({});
  mkdirSync(join(bundle, 'w'), { recursive: true }); writeFileSync(join(bundle, 'w', 'index.js'), 'x');
  const env = { CLOUDFLARE_API_TOKEN: 'tok', WFP_SAAS_ZONE_ID: ZONE, WFP_KV_ID: 'b'.repeat(32), BDOSQL_BUNDLE_DIR: join(bundle, 'w') };
  const pctx = { acct: 'a'.repeat(32), token: 'tok', fetchImpl: a.fetchImpl };
  const msg = await rej(() => pre.preflightAdd(pctx, { cmd: 'add', kind: 'wp', name: 'alpha' }, { ...env, WP_HOSTNAME: 'alpha.attacker.example' }, { log: () => {} }));
  ok('preflight: a host outside the zone is refused with nothing made', /preflight failed, nothing was made/.test(msg || '') && /not inside the SaaS zone/.test(msg || '') && a.writes().length === 0);
  const logs = [];
  let r;
  const error = await rej(async () => {
    r = await pre.preflightAdd(pctx, { cmd: 'add', kind: 'wp', name: 'alpha' }, env, { log: (m) => logs.push(m) });
  });
  ok('preflight: an unset WP_HOSTNAME is derived, returned and printed',
    error === null && r.env.WP_HOSTNAME === 'alpha.skyphusionwp.dev' && logs.some((l) => /WP_HOSTNAME=alpha\.skyphusionwp\.dev/.test(l)));
}

// ---- 4. remove: a stale WP_HOSTNAME that points at another site's entry
const BETA = { script: 'site-beta', kind: 'wp', customHostnameId: 'CH-BETA', mediaBucket: 'wp-wfp-beta-media' };
for (const mode of ['--delete-data', null]) {
  const a = api({ entries: { 'beta.skyphusionwp.dev': BETA } });
  const argv = mode ? ['remove', 'alpha', mode, '--confirm', 'alpha'] : ['remove', 'alpha'];
  const msg = await rej(() => cli.removeCommand(a.ctx, cli.parseArgs(argv), ENV({ WP_HOSTNAME: 'beta.skyphusionwp.dev' }), { out: () => {} }));
  ok(`remove ${mode || '(dry run)'}: another site's entry is refused by the CLI naming both scripts`, /site-beta/.test(msg || '') && /not site-alpha/.test(msg || '') && /another site's entry/.test(msg || ''));
  ok(`remove ${mode || '(dry run)'}: zero delete calls and zero writes`, a.deletes().length === 0 && a.writes().length === 0);
}
{
  const a = api({ entries: { 'beta.skyphusionwp.dev': { kind: 'wp' } } });
  const msg = await rej(() => cli.removeCommand(a.ctx, cli.parseArgs(['remove', 'alpha', '--delete-data', '--confirm', 'alpha']), ENV({ WP_HOSTNAME: 'beta.skyphusionwp.dev' }), { out: () => {} }));
  ok('remove: an entry with no script is refused too, zero deletes', msg !== null && a.deletes().length === 0);
}
{
  const a = api();
  const msg = await rej(() => cli.removeCommand(a.ctx, cli.parseArgs(['remove', 'alpha', '--delete-data', '--confirm', 'alpha', '--no-entry']), ENV({ WP_HOSTNAME: 'alpha.attacker.example' }), { out: () => {} }));
  ok('remove --no-entry: a host outside the zone is refused, zero deletes, no non-API host', /not inside the SaaS zone/.test(msg || '') && a.deletes().length === 0 && a.nonCf().length === 0);
}
{
  const a = api({ entries: { 'alpha.skyphusionwp.dev': { script: 'site-alpha', kind: 'wp' } } });
  const r = await cli.removeCommand(a.ctx, cli.parseArgs(['remove', 'alpha', '--delete-data', '--confirm', 'alpha']), ENV({ WP_HOSTNAME: 'alpha.skyphusionwp.dev', PF_KV_WAIT_MS: '0' }), { out: () => {} }).catch((e) => e);
  ok('remove: the site\'s own entry still reaches its deletes (the check is not a blanket refusal)', a.deletes().some((c) => /scripts\/site-alpha$/.test(c.url)) && !/not site-alpha/.test(String(r && r.message)));
}
{
  const a = api();
  const msg = await rej(() => prov.removeNamespaceSite(a.ctx, { ns: 'NS', kvId: 'MAP', hostname: 'beta.skyphusionwp.dev', name: 'alpha', entry: BETA, saasZoneId: ZONE, deleteData: true }));
  ok('removeNamespaceSite: another site\'s entry is refused with zero calls (the demo reaper and one-click share it)', /not site-alpha/.test(msg || '') && a.calls.length === 0);
}

// ---- 5. hostname add and status
const hnParsed = (sub) => (sub === 'add' ? { cmd: 'hostname', sub, name: 'alpha', domain: 'shop.customer.com', mode: 'delegated' } : { cmd: 'hostname', sub, name: 'alpha' });
for (const sub of ['add', 'status']) {
  const a = api({ entries: { 'beta.skyphusionwp.dev': { ...BETA, customHostnameId: 'CHB' } } });
  const msg = await rej(() => cli.hostnameCommand(a.ctx, hnParsed(sub), ENV({ WP_HOSTNAME: 'beta.skyphusionwp.dev' }), quiet));
  ok(`hostname ${sub}: another site's entry is refused`, /site-beta/.test(msg || '') && /not site-alpha/.test(msg || ''));
  ok(`hostname ${sub}: zero writes (no custom hostname, no entry patch)`, a.writes().length === 0);
}
for (const sub of ['add', 'status']) {
  const a = api({ entries: { 'alpha.attacker.example': { script: 'site-alpha' } } });
  const msg = await rej(() => cli.hostnameCommand(a.ctx, hnParsed(sub), ENV({ WP_HOSTNAME: 'alpha.attacker.example' }), quiet));
  ok(`hostname ${sub}: a host outside the zone is refused with zero writes`, /not inside the SaaS zone/.test(msg || '') && a.writes().length === 0);
}
{
  const a = api({ entries: { 'beta.skyphusionwp.dev': BETA } });
  const msg = await rej(() => cli.hostnameCommand(a.ctx, hnParsed('add'), ENV({ WP_HOSTNAME: 'gone.skyphusionwp.dev' }), quiet));
  ok('hostname add: an absent entry is refused, zero writes', msg !== null && a.writes().length === 0);
}

// ---- 5b. the zone apex is not a site host; an apex CUSTOMER domain is attached with hostname add and is not zone-checked
{
  const a = api();
  const r = await pre.bindSaasHost(a.ctx, 'alpha', ENV({ WP_HOSTNAME: ZNAME }));
  ok('bind: WP_HOSTNAME equal to the zone apex is refused', /not inside the SaaS zone/.test(r.stop || ''));
  ok('bind: the refusal says the site host is <name>.<zone> and names hostname add --domain for an apex customer domain',
    /site host must be alpha\.skyphusionwp\.dev/.test(r.stop || '') && /site hostname add alpha --domain/.test(r.stop || '') && /apex/.test(r.stop || ''));
}
{
  const a = api({ entries: { 'alpha.skyphusionwp.dev': { script: 'site-alpha', kind: 'wp' } } });
  let r = null, threw = null;
  try { r = await cli.hostnameCommand(a.ctx, { cmd: 'hostname', sub: 'add', name: 'alpha', domain: 'ggc.sh', mode: 'delegated' }, ENV({ WP_HOSTNAME: 'alpha.skyphusionwp.dev' }), quiet); } catch (e) { threw = e; }
  ok('hostname add --domain ggc.sh (an apex customer domain) passes the zone binding and reaches the custom-hostname create',
    threw === null && r && r.domain === 'ggc.sh' && a.calls.some((c) => c.method === 'POST' && /\/zones\/[^/]+\/custom_hostnames$/.test(c.url)));
}

// ---- 6. update: a host outside the zone makes no write
{
  const a = api();
  const msg = await rej(() => cli.updateCommand(a.ctx, cli.parseArgs(['update', 'alpha']), ENV({ WP_HOSTNAME: 'alpha.attacker.example' }), { out: () => {} }));
  ok('update: a host outside the zone is refused with zero writes', /not inside the SaaS zone/.test(msg || '') && a.writes().length === 0);
}

// ---- 7. deleteProxiedHostname deletes only the record the site made
{
  const H = 'alpha.skyphusionwp.dev';
  const mine = { id: 'MINE', type: 'AAAA', name: H, content: '100::', proxied: true };
  const dns = [
    mine,
    { id: 'OTHER-CONTENT', type: 'AAAA', name: H, content: '2001:db8::1', proxied: true },
    { id: 'NOT-PROXIED', type: 'AAAA', name: H, content: '100::', proxied: false },
    { id: 'OTHER-NAME', type: 'AAAA', name: 'beta.skyphusionwp.dev', content: '100::', proxied: true },
    { id: 'OTHER-TYPE', type: 'CNAME', name: H, content: '100::', proxied: true },
  ];
  const a = api({ dns });
  const r = await ops.deleteProxiedHostname(a.ctx, { zoneId: ZONE, hostname: H });
  const del = a.deletes().map((c) => c.url.split('/').pop());
  ok('deleteProxiedHostname: only the record the site made is deleted, even when the list returns others', JSON.stringify(del) === '["MINE"]' && r.count === 1);
  ok('deleteProxiedHostname: the list asks for AAAA, the exact name and 100::', a.calls[0].url.includes('type=AAAA') && a.calls[0].url.includes(`name=${H}`) && a.calls[0].url.includes('content=100%3A%3A'));
  const b = api({ dns: dns.slice(1) });
  const r2 = await ops.deleteProxiedHostname(b.ctx, { zoneId: ZONE, hostname: H });
  ok('deleteProxiedHostname: with none of its own, nothing is deleted', b.deletes().length === 0 && r2.count === 0);
}

rmSync(bundle, { recursive: true, force: true });
console.log(fails ? `${fails} failing` : 'all pass');
process.exit(fails ? 1 : 0);
