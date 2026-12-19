// pagefeather#2053: `site remove <name> --delete-data` in the npm CLI deletes the Hyperdrive config and the PlanetScale database
// that onboarding made, after proving they are this site's, and reads both back gone. Stand-in Cloudflare and PlanetScale APIs; no
// live account is touched.
// Run: node deploy/provision/tests/data-teardown-test.mjs
// PF_SRC=<dir holding provision/ and onboard/> runs the same cases against a copy (data-teardown-mutations.sh breaks one check each).
process.env.CF_RETRY_BASE_S = '0'; // #2078: a stand-in that answers 5xx, 429 or 10002 is retried by cfFetch; no real pause between the tries
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = process.env.PF_SRC ? join(process.env.PF_SRC) : join(HERE, '..', '..');
const load = (f) => import(pathToFileURL(join(SRC, 'provision', f)).href);
const cli = await load('cli.mjs');
const dt = await load('data-teardown.mjs');

let fails = 0;
const ok = (label, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + label); if (!cond) fails++; };
const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });
const okJ = (result, extra = {}) => res(200, { success: true, errors: [], result, ...extra });
const notFound = () => res(404, { success: false, errors: [{ code: 10000, message: 'not found' }] });

const HD = 'a'.repeat(32), HD2 = 'b'.repeat(32);
const TOKEN = ['stand', 'in', 'ps', 'token', 'value'].join('-'), TOKEN_ID = ['stand', 'in', 'ps', 'id', 'value'].join('-'); // made up, built from parts
const cfgOf = (id, over = {}) => ({ id, name: 'acme', origin: { scheme: 'mysql', host: 'us-east.connect.psdb.cloud', database: 'acme', user: 'pwuser', port: 3306 }, caching: { disabled: true }, ...over });
const pwOf = (over = {}) => ({ name: 'hyperdrive', username: 'pwuser', deleted_at: null, expired: false, ...over });

// The world: Cloudflare (namespace scripts, registry map, Hyperdrive configs) and PlanetScale (databases, passwords).
function world(o = {}) {
  const st = {
    scripts: { 'site-acme': o.bindings || [{ type: 'r2_bucket', name: 'MEDIA' }, { type: 'hyperdrive', name: 'HYPERDRIVE', id: o.selfId || HD }], ...(o.otherScripts || {}) },
    entries: { 'acme.skyphusionwp.dev': { script: 'site-acme', kind: 'a' }, ...(o.otherEntries || {}) },
    configs: { [o.selfId || HD]: cfgOf(o.selfId || HD, o.cfg || {}), ...(o.otherConfigs || {}) },
    dbs: o.noDb ? {} : { acme: true },
    pws: o.pws || [pwOf()],
    psGone: false, hdDeleted: false, dbGets404After: false,
  };
  const calls = [], ps = [];
  const fetchImpl = async (url, init) => {
    const p = url.split('/client/v4')[1]; const m = init.method; calls.push(`${m} ${p}`);
    if (m === 'GET' && /\/zones\/[^/?]+$/.test(p)) return okJ({ name: 'skyphusionwp.dev' });
    if (m === 'GET' && /\/storage\/kv\/namespaces\/MAP\/keys/.test(p)) return o.mapListFails ? res(500, { success: false, errors: [] }) : okJ(Object.keys(st.entries).map((name) => ({ name })));
    if (/\/storage\/kv\/namespaces\/MAP\/values\//.test(p)) {
      const key = decodeURIComponent(p.split('/values/')[1]);
      if (m === 'GET') return st.entries[key] ? { ok: true, status: 200, text: async () => JSON.stringify(st.entries[key]) } : notFound();
      if (m === 'DELETE') { if (!o.kvStale) delete st.entries[key]; return okJ({}); }
    }
    if (m === 'GET' && /\/dispatch\/namespaces\/NS\/scripts\?/.test(p)) {
      if (o.scriptListFails) return res(500, { success: false, errors: [] });
      const query = new URLSearchParams(p.split('?')[1]);
      const perPage = Number(query.get('per_page') || 100), page = Number(query.get('page') || 1);
      return okJ(Object.keys(st.scripts).slice((page - 1) * perPage, page * perPage).map((id) => ({ id })));
    }
    if (o.r2Fails && /\/r2\/buckets\//.test(p)) return m === 'GET' ? okJ({ objects: [] }) : res(500, { success: false, errors: [{ code: 1, message: 'stand-in r2' }] });
    let mm = /\/dispatch\/namespaces\/NS\/scripts\/([^/]+)\/bindings$/.exec(p);
    if (mm && m === 'GET') { if (o.bindingsFail && mm[1] === 'site-acme') return res(500, { success: false, errors: [] }); return st.scripts[mm[1]] ? okJ(st.scripts[mm[1]]) : notFound(); }
    mm = /\/dispatch\/namespaces\/NS\/scripts\/([^/]+)$/.exec(p);
    if (mm) {
      if (m === 'GET') return st.scripts[mm[1]] || (o.scriptStays && mm[1] === 'site-acme') ? okJ({ script: { id: mm[1] } }) : notFound();
      if (m === 'DELETE') { delete st.scripts[mm[1]]; return okJ({}); }
    }
    if (m === 'GET' && /\/hyperdrive\/configs$/.test(p)) return o.hdListFails ? res(500, { success: false, errors: [] }) : okJ(Object.values(st.configs).map((c) => (o.listNoOrigin ? { id: c.id, name: c.name } : c)), o.listPages ? { result_info: { total_pages: o.listPages } } : {});
    mm = /\/hyperdrive\/configs\/([0-9a-z]{32})$/.exec(p);
    if (mm) {
      if (m === 'GET') { if (o.cfgReadFails && mm[1] === HD) return res(500, { success: false, errors: [] }); return st.configs[mm[1]] ? okJ(st.configs[mm[1]]) : notFound(); }
      if (m === 'DELETE') { if (o.hdDeleteFails) return res(500, { success: false, errors: [{ code: 1, message: 'stand-in' }] }); if (!o.hdLingers) delete st.configs[mm[1]]; st.hdDeleted = true; return okJ({}); }
    }
    if (m === 'GET' && /\?/.test(p)) return okJ([]);
    if (m === 'GET' && /\/objects/.test(p)) return notFound();
    if (m === 'DELETE') return notFound();
    return okJ({});
  };
  const psFetch = async (url, init) => {
    const p = url.replace('https://api.planetscale.com/v1/', ''); const m = init.method;
    ps.push({ m, p, auth: init.headers && init.headers.authorization, redirect: init.redirect });
    if (ps.length > 500) throw new Error('runaway: more than 500 PlanetScale calls');
    if (o.psThrowsOnDelete && m === 'DELETE') throw new Error(`socket hang up, authorization ${TOKEN_ID}:${TOKEN}`);
    if (m === 'GET' && /^organizations\/[^/]+\/databases\/acme$/.test(p)) {
      if (o.readDenied) return res(404, { code: 'not_found' });
      if (o.psThrowsAfterDelete && !st.dbs.acme) throw new Error('socket hang up, authorization ' + TOKEN_ID + ':' + TOKEN);
      const nth = ps.filter((x) => x.m === 'GET' && x.p.endsWith('databases/acme')).length;
      if (o.vanishAfterPlan && nth > 1) return res(404, { code: 'not_found' });
      if (st.dbs.acme) return res(200, { name: 'acme', cloudflare_billed: true, ...(o.noDbId ? {} : { id: o.idChangesAfterPlan && nth > 1 ? 'dbid-2' : 'dbid-1' }) });
      return res(404, { code: 'not_found' });
    }
    if (m === 'GET' && /\/branches\/main\/passwords/.test(p)) { const n = ps.filter((x) => x.m === 'GET' && /passwords/.test(x.p)).length; return o.pwListFails ? res(500, {}) : res(200, { data: o.pwsGoneAfterPlan && n > 1 ? [] : st.pws, total_pages: 1 }); }
    if (m === 'DELETE' && /^organizations\/[^/]+\/databases\/acme$/.test(p)) { if (o.psDeleteFails) return res(500, {}); if (!o.dbLingers) delete st.dbs.acme; return res(204, null); }
    return res(404, { code: 'not_found' });
  };
  return { st, calls, ps, ctx: { acct: 'ACCT', token: 'cftok', fetchImpl }, psFetch };
}
const ENV = (over = {}) => ({ WFP_SAAS_ZONE_ID: 'ZONE', WFP_KV_ID: 'MAP', WFP_NAMESPACE: 'NS', WP_HOSTNAME: 'acme.skyphusionwp.dev', PF_KV_WAIT_MS: '0', PS_GONE_POLL_S: '0', PS_GONE_TRIES: '3',
  PLANETSCALE_SERVICE_TOKEN_ID: TOKEN_ID, PLANETSCALE_SERVICE_TOKEN: TOKEN, PSCALE_ORG: 'myorg', DELETE_DATABASE: 'acme', ...over });
async function run(w, argv, env, extra = {}) {
  const lines = []; let threw = null, r = null;
  try { r = await cli.removeCommand(w.ctx, cli.parseArgs(argv), env, { out: (x) => lines.push(String(x)), psFetch: w.psFetch, ...extra }); } catch (e) { threw = e; }
  return { r, threw, lines, text: lines.join('\n') + '\n' + (threw ? threw.message : '') };
}
const DEL = ['remove', 'acme', '--delete-data', '--confirm', 'acme'];
const cfDeletes = (w) => w.calls.filter((c) => c.startsWith('DELETE'));
const idx = (arr, f) => arr.findIndex(f);

// ---- 1. the happy path: the failing test on main (main sends no Hyperdrive DELETE and makes no PlanetScale call) ----
{
  const w = world(); const x = await run(w, DEL, ENV());
  ok('1 delete: the site remove succeeds and reads back', x.threw === null && x.r && x.r.checked === true);
  ok('1 delete: the Hyperdrive config is deleted (DELETE /hyperdrive/configs/<id>)', w.calls.includes(`DELETE /accounts/ACCT/hyperdrive/configs/${HD}`));
  ok('1 delete: the Hyperdrive config is read back 404 after its delete', w.calls.lastIndexOf(`GET /accounts/ACCT/hyperdrive/configs/${HD}`) > w.calls.indexOf(`DELETE /accounts/ACCT/hyperdrive/configs/${HD}`) && !w.st.configs[HD]);
  ok('1 delete: the PlanetScale database is deleted over the API', w.ps.some((c) => c.m === 'DELETE' && c.p === 'organizations/myorg/databases/acme') && !w.st.dbs.acme);
  const iScript = w.calls.indexOf('DELETE /accounts/ACCT/workers/dispatch/namespaces/NS/scripts/site-acme');
  const iHd = w.calls.indexOf(`DELETE /accounts/ACCT/hyperdrive/configs/${HD}`);
  ok('1 order: the script first, then the Hyperdrive config', iScript >= 0 && iHd > iScript);
  const gets = w.ps.filter((c) => c.m === 'GET' && c.p === 'organizations/myorg/databases/acme');
  const iDel = w.ps.findIndex((c) => c.m === 'DELETE');
  ok('1 order: the database is read (positive control) before its delete and read back after it', gets.length >= 2 && w.ps.findIndex((c) => c.m === 'GET' && c.p.endsWith('databases/acme')) < iDel && w.ps.slice(iDel).some((c) => c.m === 'GET' && c.p.endsWith('databases/acme')));
  ok('1 the service token goes in the Authorization header only, redirects are never followed', w.ps.every((c) => c.auth === `${TOKEN_ID}:${TOKEN}` && c.redirect === 'manual'));
  ok('1 the output says both are gone and holds no token', /deleted: Hyperdrive config/.test(x.text) && /deleted: PlanetScale database acme/.test(x.text) && !x.text.includes(TOKEN) && !x.text.includes(TOKEN_ID));
}

// ---- 2. no token: never silent. The database is KEPT, named, with the hand command; the exit is 3 (PARTIAL) ----
for (const drop of [['PLANETSCALE_SERVICE_TOKEN'], ['PLANETSCALE_SERVICE_TOKEN_ID'], ['PSCALE_ORG'], ['PLANETSCALE_SERVICE_TOKEN', 'PLANETSCALE_SERVICE_TOKEN_ID', 'PSCALE_ORG']]) {
  const w = world(); const env = ENV(); for (const k of drop) delete env[k];
  const x = await run(w, DEL, env);
  ok(`2 no ${drop.join('+')}: no PlanetScale call at all`, w.ps.length === 0);
  ok(`2 no ${drop.join('+')}: the site and the Hyperdrive config are removed`, !w.st.scripts['site-acme'] && !w.st.configs[HD]);
  ok(`2 no ${drop.join('+')}: PARTIAL, exit 3, KEEPS BILLING and the hand command`, x.threw && x.threw.exitCode === 3 && /PARTIAL/.test(x.text) && /KEEPS BILLING/.test(x.text) && /pscale database delete acme --org/.test(x.text) && /not set/.test(x.text));
}
// not confirmed: kept the same way
{
  const w = world(); const x = await run(w, DEL, ENV({ DELETE_DATABASE: undefined }), { confirm: async () => false });
  ok('2 not confirmed: the database is kept, named, exit 3, nothing deleted at PlanetScale', w.ps.every((c) => c.m === 'GET') && w.st.dbs.acme && x.threw && x.threw.exitCode === 3 && /not confirmed/.test(x.text));
}

// ---- 3. the confirmation by name ----
{
  const env = (v) => ({ DELETE_DATABASE: v });
  ok('3 DELETE_DATABASE equal to the name confirms', await dt.confirmByName(env('acme'), 'myorg', 'acme') === true);
  ok('3 DELETE_DATABASE of another value does not (and "1" is not the name)', await dt.confirmByName(env('1'), 'myorg', 'acme') === false && await dt.confirmByName(env('other'), 'myorg', 'acme') === false);
  const d = mkdtempSync(join(tmpdir(), 'dt-tty-'));
  writeFileSync(join(d, 'yes'), 'acme\n'); writeFileSync(join(d, 'no'), 'nope\n');
  const q = { say: () => {} };
  ok('3 the name typed on the terminal confirms', await dt.confirmByName({}, 'myorg', 'acme', { ttyPath: join(d, 'yes'), ...q }) === true);
  ok('3 another typed name keeps the database', await dt.confirmByName({}, 'myorg', 'acme', { ttyPath: join(d, 'no'), ...q }) === false);
  ok('3 no terminal and no variable keeps the database', await dt.confirmByName({}, 'myorg', 'acme', { ttyPath: join(d, 'absent'), ...q }) === false);
  rmSync(d, { recursive: true, force: true });
}

// ---- 4. ownership refusals: nothing deleted (zero DELETE on Cloudflare, zero on PlanetScale), a clear message ----
async function refused(label, o, env = ENV(), re = /REFUSED/) {
  const w = world(o); const x = await run(w, DEL, env);
  ok(`4 ${label}: refused with a clear message`, x.threw instanceof Error && re.test(x.threw.message) && /Nothing was deleted/.test(x.threw.message) && /--keep-database/.test(x.threw.message));
  ok(`4 ${label}: zero deletes at Cloudflare and at PlanetScale (the site code is still there)`, cfDeletes(w).length === 0 && !w.ps.some((c) => c.m === 'DELETE') && !!w.st.scripts['site-acme'] && Object.keys(w.st.configs).length > 0 && !!w.st.dbs.acme);
  ok(`4 ${label}: no secret in the message`, !x.text.includes(TOKEN) && !x.text.includes(TOKEN_ID));
}
await refused('config name is not the site name', { cfg: { name: 'someone-elses' } }, ENV(), /named "someone-elses", not "acme"/);
await refused('config database is not the site name', { cfg: { origin: { scheme: 'mysql', host: 'us-east.connect.psdb.cloud', database: 'prod-db', user: 'pwuser' } } }, ENV(), /"prod-db", not "acme"/);
await refused('config is not MySQL (everything else about it is right)', { cfg: { origin: { scheme: 'postgres', host: 'us-east.connect.psdb.cloud', database: 'acme', user: 'pwuser' } } }, ENV(), /not a MySQL config/);
await refused('two Hyperdrive bindings', { bindings: [{ type: 'hyperdrive', name: 'A', id: HD }, { type: 'hyperdrive', name: 'B', id: HD2 }] }, ENV(), /2 Hyperdrive bindings/);
await refused('binding id is not 32 hex (the config itself is fine)', { selfId: 'g'.repeat(32) }, ENV(), /no 32 hex config id/);
await refused('the bindings cannot be read', { bindingsFail: true }, ENV(), /bindings of site-acme cannot be read/);
await refused('the Hyperdrive config cannot be read', { cfgReadFails: true });
await refused('another Hyperdrive config uses the same PlanetScale database', { otherConfigs: { [HD2]: cfgOf(HD2, { name: 'twin', origin: { scheme: 'mysql', host: 'aws.connect.psdb.cloud', database: 'acme', user: 'u2' } }) } }, ENV(), /also used by the Hyperdrive config b+/);
await refused('another config, listed without its origin, is read and uses the database', { listNoOrigin: true, otherConfigs: { [HD2]: cfgOf(HD2, { name: 'twin' }) } }, ENV(), /also used by/);
await refused('the Hyperdrive list cannot be read', { hdListFails: true });
await refused('the Hyperdrive list has more pages', { listPages: 2 });
await refused('another site binds the same Hyperdrive config', { otherScripts: { 'site-other': [{ type: 'hyperdrive', name: 'HYPERDRIVE', id: HD }] }, otherEntries: { 'other.skyphusionwp.dev': { script: 'site-other', kind: 'a' } } }, ENV(), /also bound by site-other/);
await refused('a half-made site code with NO map entry binds the same config (the script list is the source)', { otherScripts: { 'site-halfmade': [{ type: 'hyperdrive', name: 'HYPERDRIVE', id: HD }] } }, ENV(), /also bound by site-halfmade/);
await refused('six full pages cannot prove the binding is unshared', {
  otherScripts: Object.fromEntries(Array.from({ length: 599 }, (_, i) => [`site-fixture-${i}`, []])),
}, ENV(), /scripts of the namespace cannot be listed/);
const twin = (database, user, host = 'us-east.connect.psdb.cloud') => ({ [HD2]: cfgOf(HD2, { name: 'twin', origin: { scheme: 'mysql', host, database, user } }) });
await refused('another config on acme@replica', { otherConfigs: twin('acme@replica', 'u2') }, ENV(), /also used by the Hyperdrive config b+/);
await refused('another config on acme@primary', { otherConfigs: twin('acme@primary', 'u2') }, ENV(), /also used by the Hyperdrive config b+/);
await refused('another config on ACME (case)', { otherConfigs: twin('ACME', 'u2') }, ENV(), /also used by the Hyperdrive config b+/);
await refused('another config whose login is a password of this database (any database field, any host)', { pws: [pwOf(), pwOf({ name: 'reader', username: 'readeruser' })], otherConfigs: twin('unrelated', 'ReaderUser', 'db.example.com') }, ENV(), /login that is a password of the database acme/);
await refused('the PlanetScale token is malformed (a line break inside)', {}, ENV({ PLANETSCALE_SERVICE_TOKEN: 'abc\ndef' }), /PLANETSCALE_SERVICE_TOKEN is malformed/);
await refused('the namespace scripts cannot be listed', { scriptListFails: true });
await refused('the config login is not a password of the database', { pws: [pwOf({ username: 'someone' })] }, ENV(), /not a live password named "hyperdrive"/);
await refused('the password has another name (not the onboard mark)', { pws: [pwOf({ name: 'my-own-login' })] }, ENV(), /not a live password named "hyperdrive"/);
await refused('the password is deleted', { pws: [pwOf({ deleted_at: '2026-12-01T00:00:00Z' })] }, ENV(), /not a live password/);
await refused('the password is expired', { pws: [pwOf({ expired: true })] }, ENV(), /not a live password/);
await refused('the password list cannot be read', { pwListFails: true }, ENV(), /password list of acme cannot be read/);
await refused('the database cannot be read (a token with only delete_databases reads 404)', { readDenied: true }, ENV(), /cannot be read \(HTTP 404\)/);
await refused('the organization is not a plain name', {}, ENV({ PSCALE_ORG: '../x' }), /plain PlanetScale organization/);
{
  const w = world({ pws: [pwOf({ name: 'custom-pw' })] }); const x = await run(w, DEL, ENV({ PS_PASSWORD_NAME: 'custom-pw' }));
  ok('4 a PS_PASSWORD_NAME that onboarding was given is the mark that is checked', x.threw === null && !w.st.dbs.acme);
}

// ---- 5. not ours to delete, but not a refusal: a config that is not on PlanetScale is kept and said so ----
{
  const w = world({ cfg: { origin: { scheme: 'mysql', host: 'db.example.com', database: 'acme', user: 'u' } } }); const x = await run(w, DEL, ENV());
  ok('5 a non-PlanetScale host: the config and the database are kept, said so, the site is removed', x.threw === null && /kept: the Hyperdrive config a+ is not on PlanetScale/.test(x.text) && !!w.st.configs[HD] && w.ps.length === 0 && !w.st.scripts['site-acme']);
}
{
  const w = world({ bindings: [{ type: 'r2_bucket', name: 'MEDIA' }] }); const x = await run(w, DEL, ENV());
  ok('5 a site with no Hyperdrive binding (b-dosql): no Hyperdrive or PlanetScale call', x.threw === null && w.ps.length === 0 && !w.calls.some((c) => /hyperdrive/.test(c)));
}
{
  const w = world(); const x = await run(w, [...DEL, '--keep-database'], ENV());
  ok('5 --keep-database: the site is removed, no Hyperdrive or PlanetScale call, and it says what was left', x.threw === null && !w.calls.some((c) => /hyperdrive/.test(c)) && w.ps.length === 0 && /kept by --keep-database/.test(x.text) && !!w.st.configs[HD] && !!w.st.dbs.acme);
}
{
  const w = world(); const x = await run(w, ['remove', 'acme'], ENV());
  ok('5 a dry run: no Hyperdrive or PlanetScale call, names what is kept', !w.calls.some((c) => /hyperdrive/.test(c)) && w.ps.length === 0 && /kept: the Hyperdrive config and the PlanetScale database/.test(x.text) && cfDeletes(w).length === 0);
}
ok('5 parseArgs: --keep-database parses on remove only', cli.parseArgs(['remove', 'acme', '--delete-data', '--confirm', 'acme', '--keep-database']).keepDatabase === true && cli.parseArgs(['remove', 'acme']).keepDatabase === false && (() => { try { cli.parseArgs(['update', 'acme', '--keep-database']); return false; } catch { return true; } })());

// ---- 6. read-back failures: reported, never "done", exit 3 ----
{
  const w = world({ hdLingers: true }); const x = await run(w, DEL, ENV());
  ok('6 a Hyperdrive config that still reads present is LEFT BEHIND, and the database is not touched', x.threw && x.threw.exitCode === 3 && /LEFT BEHIND: Hyperdrive config/.test(x.text) && !/deleted: Hyperdrive/.test(x.text) && !w.ps.some((c) => c.m === 'DELETE') && /KEEPS BILLING/.test(x.text));
}
{
  const w = world({ hdDeleteFails: true }); const x = await run(w, DEL, ENV());
  ok('6 a failed Hyperdrive delete is reported with the hand command, the database is kept', x.threw && x.threw.exitCode === 3 && /could not be deleted/.test(x.text) && /deploy\/wr hyperdrive delete a+/.test(x.text) && !w.ps.some((c) => c.m === 'DELETE'));
}
{
  const w = world({ dbLingers: true }); const x = await run(w, DEL, ENV());
  ok('6 a database that never reads 404 is LEFT BEHIND, not "gone"', x.threw && x.threw.exitCode === 3 && /could not be read back gone/.test(x.text) && !/deleted: PlanetScale/.test(x.text) && /pscale database delete acme --org myorg/.test(x.text));
}
{
  const w = world({ psDeleteFails: true }); const x = await run(w, DEL, ENV());
  ok('6 a PlanetScale delete that answers 500 is reported, the database is kept', x.threw && x.threw.exitCode === 3 && /answered HTTP 500/.test(x.text) && !!w.st.dbs.acme);
}
{
  const w = world({ vanishAfterPlan: true }); const x = await run(w, DEL, ENV());
  ok('6 no positive control (200 just before the delete) means no delete', x.threw && x.threw.exitCode === 3 && /could not check it before the delete/.test(x.text) && !w.ps.some((c) => c.m === 'DELETE'));
}
{
  const w = world({ psThrowsOnDelete: true }); const x = await run(w, DEL, ENV());
  ok('6 a PlanetScale network error never carries the token into the output', x.threw && /PlanetScale request failed/.test(x.text) && !x.text.includes(TOKEN) && !x.text.includes(TOKEN_ID));
  ok('6 a delete without an HTTP answer reports uncertainty and billing', /DELETE outcome UNKNOWN/.test(x.text) && /may still be billing/.test(x.text) && /pscale database delete acme --org/.test(x.text) && !/KEPT|delete was SENT/.test(x.text));
}
{
  // the site code is still there: the Hyperdrive config is not deleted (script first, then Hyperdrive)
  const w = world({ scriptStays: true });
  const plan = { hyperdrive: { id: HD, name: 'acme' }, database: { org: 'myorg', name: 'acme', action: 'delete' }, notes: [] };
  const t = await dt.executeDataTeardown(w.ctx, ENV(), plan, { ns: 'NS', name: 'acme', psFetch: w.psFetch, sleep: async () => {} });
  ok('6 the site code still present: no Hyperdrive DELETE and no database call', !w.calls.some((c) => c.startsWith('DELETE') && /hyperdrive/.test(c)) && w.ps.length === 0 && t.leftBehind.length === 2);
}
{
  const w = world({ hdDeleteFails: true });
  w.st.scripts = {};
  const plan = { hyperdrive: { id: HD, name: 'acme' }, database: { org: 'myorg', name: 'acme', action: 'delete' }, notes: [] };
  const t = await dt.executeDataTeardown(w.ctx, ENV(), plan, { ns: 'NS', name: 'acme', psFetch: w.psFetch, sleep: async () => {} });
  ok('6 the database is deleted only after the Hyperdrive config is gone', !w.ps.some((c) => c.m === 'DELETE') && t.leftBehind.some((x) => x.part === 'PlanetScale database'));
}
// a half-made site: no site code, so nothing can be tied to it
{
  const w = world(); w.st.scripts = {}; const x = await run(w, [...DEL, '--no-entry'], ENV());
  ok('6 no site code: no Hyperdrive or PlanetScale delete, and it says so', !w.calls.some((c) => c.startsWith('DELETE') && /hyperdrive/.test(c)) && !w.ps.some((c) => c.m === 'DELETE') && /no site code site-acme is there/.test(x.text));
}


// ---- 7. the report of what is left, on EVERY path (ernst MUST 1, 2) ----
const hand = (x) => /KEPT and KEEPS BILLING/.test(x.text) && /pscale database delete acme --org/.test(x.text);
{
  const env = ENV(); delete env.PLANETSCALE_SERVICE_TOKEN;
  const w = world({ kvStale: true }); const x = await run(w, DEL, env);
  ok('7 KV still shows the entry + no token: the kept database, the billing words, the hand command, exit 3', x.threw && x.threw.exitCode === 3 && /not yet gone/.test(x.threw.message) && hand(x) && /KEEPS BILLING/.test(x.threw.message));
}
{
  const w = world({ kvStale: true, psDeleteFails: true }); const x = await run(w, DEL, ENV());
  ok('7 KV still shows the entry + a PlanetScale DELETE that answers 500: reported, exit 3', x.threw && x.threw.exitCode === 3 && /not yet gone/.test(x.threw.message) && /answered HTTP 500/.test(x.text) && hand(x));
}
{
  const w = world({ r2Fails: true }); const x = await run(w, DEL, ENV());
  ok('7 the site removal throws part way: the config id and the database are named with their commands, exit 3', x.threw && x.threw.exitCode === 3 && /deleteR2Bucket/.test(x.threw.message) && x.text.includes(`deploy/wr hyperdrive delete ${HD}`) && /pscale database delete acme --org myorg/.test(x.text) && /KEEPS BILLING/.test(x.threw.message));
  ok('7 ... and on that path neither the config nor the database is deleted', !!w.st.configs[HD] && !!w.st.dbs.acme && !w.ps.some((c) => c.m === 'DELETE'));
}
{
  const w = world({ r2Fails: true, bindings: [{ type: 'r2_bucket', name: 'MEDIA' }] }); const x = await run(w, DEL, ENV());
  ok('7 a removal that throws part way with nothing of the database to name (b-dosql): PARTIAL, exit 3 (pagefeather#3207), no ALSO', x.threw && x.threw.exitCode === 3 && !/ALSO/.test(x.threw.message) && /PARTIAL/.test(x.threw.message) && /deleteR2Bucket/.test(x.threw.message));
}

// ---- 8. the database that is deleted is the one that was proven (ernst MUST 4) ----
{
  const w = world({ idChangesAfterPlan: true }); const x = await run(w, DEL, ENV());
  ok('8 the database id changed after the proof: no DELETE, kept, exit 3', x.threw && x.threw.exitCode === 3 && /not the database that was proven/.test(x.text) && !w.ps.some((c) => c.m === 'DELETE'));
}
{
  const w = world({ pwsGoneAfterPlan: true }); const x = await run(w, DEL, ENV());
  ok('8 the hyperdrive login is gone from the password list just before the delete: no DELETE, kept, exit 3', x.threw && x.threw.exitCode === 3 && /no longer a live password/.test(x.text) && !w.ps.some((c) => c.m === 'DELETE'));
}
{
  const w = world({ noDbId: true }); const x = await run(w, DEL, ENV());
  ok('8 a database read with no id is kept, never deleted', x.threw && x.threw.exitCode === 3 && /no database id/.test(x.text) && !w.ps.some((c) => c.m === 'DELETE'));
}

// ---- 9. the nits ----
{
  const w = world({ dbLingers: true }); const x = await run(w, DEL, ENV({ PS_GONE_TRIES: 'abc' }));
  const reads = w.ps.filter((c) => c.m === 'GET' && c.p.endsWith('databases/acme')).length;
  ok('9 a PS_GONE_TRIES that is not a number falls back to the default and ends (bounded polls)', x.threw && reads <= 20 && w.ps.some((c) => c.m === 'DELETE'));
  ok('9 an accepted delete that is not read back says SENT, not "KEPT and KEEPS BILLING"', /delete was SENT/.test(x.text) && !/KEPT and KEEPS BILLING/.test(x.text) && /may still bill/.test(x.threw.message));
  const w2 = world({ dbLingers: true }); await run(w2, DEL, ENV({ PS_GONE_TRIES: '2' }));
  ok('9 PS_GONE_TRIES=2 is honoured', w2.ps.filter((c) => c.m === 'GET' && c.p.endsWith('databases/acme')).length === 1 + 1 + 2);
}
{
  const w = world(); w.st.configs = {}; const x = await run(w, DEL, ENV());
  ok('9 a Hyperdrive config that is already gone: the database of unknown state is reported, exit 3', x.threw && x.threw.exitCode === 3 && /UNKNOWN/.test(x.text) && /pscale database delete acme --org myorg/.test(x.text) && !w.ps.some((c) => c.m === 'DELETE'));
}
{
  const w = world({ cfg: { origin: { scheme: 'mysql', host: 'x'.repeat(200) + '.example.com', database: 'acme', user: 'u' } } }); const x = await run(w, DEL, ENV());
  ok('9 a long host in a note is quoted and cut', x.threw === null && !x.text.includes('x'.repeat(100)) && /host "x+/.test(x.text));
}
{
  const said = []; await dt.confirmByName({}, 'myorg', 'acme', { ttyPath: '/nonexistent/tty', say: (m) => said.push(m) });
  const d = mkdtempSync(join(tmpdir(), 'dt-tty-')); writeFileSync(join(d, 'no'), 'x\n');
  await dt.confirmByName({}, 'myorg', 'acme', { ttyPath: join(d, 'no'), say: (m) => said.push(m) }); rmSync(d, { recursive: true, force: true });
  ok('9 the prompt says the site itself is still removed', said.some((m) => /site itself is still removed/.test(m)));
}

// ---- pagefeather#2057: report what is known after failure and check the next script page ----
{
  const w = world({ psThrowsAfterDelete: true }); const x = await run(w, DEL, ENV());
  const deleteAt = w.ps.findIndex((c) => c.m === 'DELETE');
  ok('2057 a network failure after an accepted delete reports SENT, exit 3 and possible billing',
    x.threw?.exitCode === 3 && /delete was SENT \(HTTP 204\)/.test(x.text) && /PlanetScale request failed/.test(x.text)
    && !/KEPT and KEEPS BILLING/.test(x.text) && /may still bill/.test(x.threw.message));
  ok('2057 the read-back failed after a single database delete, with no credential in the output',
    deleteAt >= 0 && w.ps.slice(deleteAt + 1).some((c) => c.m === 'GET' && c.p.endsWith('databases/acme'))
    && w.ps.filter((c) => c.m === 'DELETE').length === 1 && !x.text.includes(TOKEN) && !x.text.includes(TOKEN_ID));
}
{
  const w = world({ r2Fails: true }); w.st.configs = {};
  const x = await run(w, DEL, ENV());
  ok('2057 a failed site removal after the config was already gone reports the database as unknown, exit 3',
    x.threw?.exitCode === 3 && /deleteR2Bucket/.test(x.threw.message) && /PlanetScale database \(acme\): its state is UNKNOWN/.test(x.text)
    && /pscale database delete acme --org myorg/.test(x.text));
  ok('2057 the already-gone config is not deleted again and no database call is made',
    !cfDeletes(w).some((c) => c.includes('/hyperdrive/configs/')) && w.ps.length === 0);
}
{
  const otherScripts = Object.fromEntries(Array.from({ length: 99 }, (_, i) => ['site-fixture-' + i, []]));
  otherScripts['site-shared'] = [{ type: 'hyperdrive', name: 'HYPERDRIVE', id: HD }];
  const w = world({ otherScripts }); const x = await run(w, DEL, ENV());
  ok('2057 a shared binding on the second page refuses removal before any delete',
    w.calls.some((c) => c.endsWith('/scripts?per_page=100&page=2')) && /also bound by site-shared/.test(x.threw?.message)
    && cfDeletes(w).length === 0 && w.ps.length === 0);
}

// ---- 10. pagefeather#3207: the exit codes of a remove. 0 done, 1 failed, 2 refused before any write, 3 partly done ----
{
  const w = world({ r2Fails: true }); const x = await run(w, [...DEL, '--keep-database'], ENV());
  ok('10 --keep-database --delete-data that fails part way: exit 3 (it removed the site code first)', x.threw && x.threw.exitCode === 3);
  ok('10 ... it says PARTIAL, what was removed, and what is left (the media bucket and the entry)', /PARTIAL/.test(x.text) && /site code and database/.test(x.text) && /media bucket/.test(x.text) && /site entry/.test(x.text));
  ok('10 ... the Hyperdrive config and the database are untouched (--keep-database)', !!w.st.configs[HD] && !!w.st.dbs.acme && w.ps.length === 0);
}
{
  const w = world({ bindings: [{ type: 'r2_bucket', name: 'MEDIA' }] });
  const f = w.ctx.fetchImpl;
  w.ctx.fetchImpl = async (url, init) => (/\/dns_records/.test(url) ? res(500, { success: false, errors: [{ code: 1, message: 'stand-in' }] }) : f(url, init));
  const x = await run(w, DEL, ENV());
  ok('10 a remove that fails on its first step, before it deleted anything, is a plain failure: exit 1, not 3', x.threw && x.threw.exitCode === undefined && !!w.st.scripts['site-acme'] && cfDeletes(w).length === 0);
}
for (const flags of [['--keep-data'], [], ['--keep-database']]) {
  const w = world(); const x = await run(w, ['remove', 'acme', ...flags], ENV());
  ok(`10 remove ${flags.join(' ') || '(no flag)'}: a refusal, exit 2, nothing deleted`, x.threw && x.threw.exitCode === 2 && cfDeletes(w).length === 0 && w.ps.length === 0);
  ok(`10 remove ${flags.join(' ') || '(no flag)'}: the message says what to run instead`, /--delete-data --confirm acme/.test(x.threw ? x.threw.message : ''));
}
{
  const w = world(); const x = await run(w, ['remove', 'acme', '--keep-data'], ENV());
  ok('10 --keep-data says why: the site code holds the database, so a site cannot be removed and its data kept', /cannot remove a site and keep its data/.test(x.threw ? x.threw.message : '') && /Durable Object|site code/.test(x.threw ? x.threw.message : ''));
}
for (const miss of ['WFP_KV_ID', 'WFP_NAMESPACE']) {
  const w = world(); const x = await run(w, DEL, ENV({ [miss]: '' }));
  ok(`10 a missing ${miss} is a refusal, exit 2, no request`, x.threw && x.threw.exitCode === 2 && w.calls.length === 0);
}
{
  const w = world({ otherEntries: {} }); w.st.entries['acme.skyphusionwp.dev'] = { script: 'site-other', kind: 'a' };
  const x = await run(w, DEL, ENV());
  ok('10 a registry entry that is another site: a refusal, exit 2, nothing deleted', x.threw && x.threw.exitCode === 2 && cfDeletes(w).length === 0);
}
{
  const w = world(); delete w.st.entries['acme.skyphusionwp.dev']; delete w.st.scripts['site-acme'];
  const x = await run(w, DEL, ENV());
  ok('10 a site with no entry and no code: a refusal, exit 2, nothing deleted', x.threw && x.threw.exitCode === 2 && cfDeletes(w).length === 0);
}

console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
process.exit(fails ? 1 : 0);
