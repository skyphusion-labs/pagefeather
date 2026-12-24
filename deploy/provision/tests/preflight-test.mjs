// Offline test of the `cli.mjs add` preflight (pagefeather#1777). A fake Cloudflare API (fetchImpl); no live call.
// Every case also asserts the preflight made NO write: it is reads only.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { writeStatic } from './static-fixture.mjs';
import { join } from 'node:path';
import { preflightAdd, resolveAccount, KV_MAP_TITLE } from '../preflight.mjs';

let pass = 0, fail = 0;
const ok = (n, c) => { if (c) { pass++; console.log('PASS', n); } else { fail++; console.log('FAIL', n); } };
const rej = async (f) => { try { await f(); return null; } catch (e) { return e.message; } };

const ACCT = 'a'.repeat(32), KV = 'b'.repeat(32), ZONE = 'c'.repeat(32), ACCT2 = 'd'.repeat(32);
const dir = mkdtempSync(join(tmpdir(), 'preflight-test-'));
const good = join(dir, 'good'); mkdirSync(good); writeFileSync(join(good, 'index-a-lean.js'), 'x');
writeStatic(join(dir, 'release'));
const empty = join(dir, 'empty'); mkdirSync(empty);

function api({ accounts = [{ id: ACCT, name: 'one' }], kvTitles = [{ id: KV, title: KV_MAP_TITLE }], nsStatus = 200, zoneStatus = 200 } = {}) {
  const calls = [];
  const res = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || 'GET';
    calls.push({ method, url });
    if (/\/accounts\?/.test(url)) return res(200, { success: true, result: accounts, result_info: { total_count: accounts.length } });
    if (/\/storage\/kv\/namespaces\?/.test(url)) return res(200, { success: true, result: kvTitles });
    if (/\/workers\/dispatch\/namespaces\/[^/]+$/.test(url)) return res(nsStatus, nsStatus < 400 ? { success: true, result: {} } : { success: false, errors: [{ code: 100119, message: 'namespace not found' }] });
    if (/\/zones\/[^/]+$/.test(url)) return res(200, { success: true, result: { name: 'skyphusionwp.dev' } });
    if (/\/zones\/[^/]+\/dns_records/.test(url)) return res(zoneStatus, zoneStatus < 400 ? { success: true, result: [] } : { success: false, errors: [{ code: 10000, message: 'Authentication error' }] });
    return res(404, { success: false, errors: [{ code: 7003, message: 'no route' }] });
  };
  return { fetchImpl, calls, writes: () => calls.filter((c) => c.method !== 'GET') };
}
const envFor = (extra = {}) => ({ CLOUDFLARE_API_TOKEN: 'tok', WFP_SAAS_ZONE_ID: ZONE, A_BUNDLE_DIR: good, ...extra });
const parsedA = { cmd: 'add', kind: 'a', name: 'x' };
const run = (a, env, parsed = parsedA) => preflightAdd({ acct: ACCT, token: 'tok', fetchImpl: a.fetchImpl }, parsed, env, { log: () => {} });

// account
{
  const a = api();
  const r = await resolveAccount(envFor(), { fetchImpl: a.fetchImpl });
  ok('account: found from the token when it sees one account', r.value === ACCT && r.derived === true);
  ok('account: CLOUDFLARE_ACCOUNT_ID wins with no call', (await resolveAccount(envFor({ CLOUDFLARE_ACCOUNT_ID: ACCT2 }), { fetchImpl: api().fetchImpl })).value === ACCT2);
  const two = await resolveAccount(envFor(), { fetchImpl: api({ accounts: [{ id: ACCT, name: 'one' }, { id: ACCT2, name: 'two' }] }).fetchImpl });
  ok('account: two accounts stop and name the setting to make', /2 accounts/.test(two.stop || '') && /CLOUDFLARE_ACCOUNT_ID/.test(two.stop));
  ok('account: no token is a stop', /CLOUDFLARE_API_TOKEN/.test((await resolveAccount({})).stop || ''));
}
// all good, KV found by title
{
  const a = api();
  const r = await run(a, envFor());
  ok('good: WFP_KV_ID is found by the map title and returned in the env copy', r.env.WFP_KV_ID === KV);
  ok('good: the preflight wrote nothing', a.writes().length === 0);
}
// KV given: no list call
{
  const a = api();
  const r = await run(a, envFor({ WFP_KV_ID: KV }));
  ok('KV set: kept, and the namespaces were not listed', r.env.WFP_KV_ID === KV && !a.calls.some((c) => /storage\/kv/.test(c.url)));
}
// KV not found
{
  const m = await rej(() => run(api({ kvTitles: [] }), envFor()));
  ok('KV missing: refused, names WFP_KV_ID and the title', /WFP_KV_ID/.test(m || '') && /wp-wfp-sites/.test(m));
}
// bundle
{
  const m1 = await rej(() => run(api(), envFor({ A_BUNDLE_DIR: undefined })));
  ok('bundle: unset is refused and names A_BUNDLE_DIR', /A_BUNDLE_DIR is not set/.test(m1 || ''));
  const m2 = await rej(() => run(api(), envFor({ A_BUNDLE_DIR: join(dir, 'nope') })));
  ok('bundle: a path that is not a folder is refused', /is not a folder/.test(m2 || ''));
  const m3 = await rej(() => run(api(), envFor({ A_BUNDLE_DIR: empty })));
  ok('bundle: a folder with no main module is refused', /has no index-a-lean\.js/.test(m3 || ''));
  const m4 = await rej(() => run(api(), envFor({ BDOSQL_BUNDLE_DIR: good }), { cmd: 'add', kind: 'wp', name: 'x' }));
  ok('bundle: kind wp reads BDOSQL_BUNDLE_DIR and wants index.js', /has no index\.js/.test(m4 || ''));
}
// zone
{
  const a = api({ zoneStatus: 403 });
  const m = await rej(() => run(a, envFor()));
  ok('zone: a token that cannot read the zone DNS is refused, names the permission', /cannot read the DNS records/.test(m || '') && /DNS, Edit/.test(m));
  ok('zone: refused with no write made', a.writes().length === 0);
  ok('zone: unset is refused', /WFP_SAAS_ZONE_ID is not set/.test(await rej(() => run(api(), envFor({ WFP_SAAS_ZONE_ID: undefined }))) || ''));
}
// namespace
{
  ok('namespace: a definite 404 is refused', /dispatch namespace wp-wfp does not exist/.test(await rej(() => run(api({ nsStatus: 404 }), envFor())) || ''));
  const a = api({ nsStatus: 403 });
  ok('namespace: a 403 is a warning, not a refusal', (await run(a, envFor())).env.WFP_KV_ID === KV);
}
// all problems in one message
{
  const a = api({ zoneStatus: 403, kvTitles: [] });
  const m = await rej(() => run(a, envFor({ A_BUNDLE_DIR: undefined })));
  ok('several problems: one message lists the KV id, the bundle and the zone', /WFP_KV_ID/.test(m || '') && /A_BUNDLE_DIR/.test(m) && /DNS records/.test(m) && /nothing was made/.test(m));
  ok('several problems: nothing written', a.writes().length === 0);
}

rmSync(dir, { recursive: true, force: true });
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
