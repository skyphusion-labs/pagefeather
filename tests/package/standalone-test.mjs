// `pagefeather worker` (pagefeather#2230): the gates of the adopt1211 threat model, in process, against a stateful stand-in for the
// Cloudflare API. No network, no account. Every gate has a mutation in mutations-test.mjs that turns the test of it RED.
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import fs, { mkdtempSync, mkdirSync, readFileSync, statSync, rmSync, existsSync, writeFileSync, symlinkSync, lstatSync, chmodSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { copyPackage, imp, pkgRoot, harness } from './lib.mjs';

const { ok: check, done } = harness();
// A killed mutant needs no more native client launches. Controls and the
// regular suite still run every assertion.
function ok(name, condition, why) {
  check(name, condition, why);
  if (!condition && process.argv.includes('--fail-fast')) done();
}
// A command whose output is not JSON is a FAIL line (a mutant must go red on a named check), then the run stops.
const jp = (text, what) => { try { return JSON.parse(text); } catch (e) { ok(`${what} prints one JSON object`, false, String(text).slice(0, 80)); throw e; } };
process.env.CF_RETRY_BASE_S = '0'; // the stand-in answers 5xx on purpose; the retry waits would only slow the suite
const sa = await imp('deploy/provision/standalone.mjs');
const { objectCacheAtUpdate, OC_L2_RECORD } = await imp('deploy/provision/wp-site-config.mjs');
const shell = await imp('bin/shell.mjs');
const ACCT = 'a'.repeat(32);
const TOKEN = 'tok_' + 'Q7x'.repeat(14);
const HD = 'h'.repeat(0) + 'c'.repeat(32);
const API = 'https://api.cloudflare.com/client/v4';
const baseEnv = { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCT };
const { writeStatic, staticResponse, staticArchive } = await import('../../deploy/provision/tests/static-fixture.mjs');
const work = mkdtempSync(join(tmpdir(), 'pf-standalone-test-'));
process.on('exit', () => rmSync(work, { recursive: true, force: true })); // also on a crash (the mutations run this test red on purpose)

const clock = { t: 0 }; // a fake clock: the io sleep advances it, so the 120 s wait costs nothing and its length can be asserted
const res = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) });
const okJ = (result) => res(200, { success: true, errors: [], messages: [], result });
const nf = (code) => res(404, { success: false, errors: [{ code, message: 'not found' }], result: null });
const bad = (status, code, message = 'stand-in') => res(status, { success: false, errors: [{ code, message }], result: null });

// scripts: name -> { tags, bindings, meta }. Knobs on st: missCode (the code of a settings 404), listHides (names the plain list omits), tagsNull (names whose settings answer tags null), breakOnDelete (a deleted Worker's settings read answers 500), doShared (names whose DELETE without force is 403 code 10064), plan ('paid'|'free'|'weird'), listFail, tagsFail (the settings read), dropTags (an upload drops the tags), tagStuck (a PATCH is ignored), patchDrops (a PATCH empties the tags), filterOmits (the list filter hides marked Workers), filterAll (the list filter shows every Worker),
// deleteStuck, probeDeleteFail, untag { name, afterReads }, subdomain.
function makeCf(init = {}) {
  const st = { hyperdrive: { id: HD, origin: { scheme: 'mysql', host: 'db.example.test' } }, calls: [], scripts: new Map(), reservations: new Map(), buckets: new Set(), kvs: new Map(), plan: 'paid', subdomain: 'acme', seq: 1, tagReads: {}, ...init };
  st.writes = () => st.calls.filter((c) => !c.startsWith('GET '));
  st.fetchImpl = async (url, init2 = {}) => {
    st.urls = (st.urls || []).concat(String(url));
    st.headers = (st.headers || []).concat([init2.headers || {}]);
    const full = String(url).split('/client/v4')[1];
    const method = init2.method || 'GET';
    const [path, query = ''] = full.split('?');
    st.calls.push(`${method} ${full}`);
    const A = `/accounts/${ACCT}`;
    let m;
    if (path === `${A}/workers/workers`) {
      if (method === 'GET') {
        return okJ([{ name: 'some-other-worker', id: 'e'.repeat(32), tags: [] }, ...st.reservations.values()]);
      }
      if (method === 'POST') {
        const { name, tags } = JSON.parse(init2.body);
        if (st.reservations.has(name) || st.scripts.has(name)) return bad(409, 10040);
        const worker = { name, tags, id: 'a'.repeat(32) };
        st.reservations.set(name, worker);
        return st.loseClaimResponse ? bad(500, 10000) : okJ(worker);
      }
    }
    if (path === `${A}/workers/scripts` && method === 'GET') {
      // pagefeather#3214: scriptsListDeniedOnce answers the first plain list read after a version read with 403 code 10000 (the others-read of worker remove).
      if (st.scriptsListDeniedOnce && !query && st.calls.some((c) => c.includes('/versions/'))) { st.scriptsListDeniedOnce = false; return bad(403, 10000); }
      if (st.listFail && !query) return bad(500, 10001);
      if (st.filterFail && query) return bad(500, 10001);
      const want = /tags=([^:]+):yes/.exec(query);
      if (want && st.filterOmits) return okJ([]);
      if (!want && st.listPages) {
        const page = Number(new URLSearchParams(query).get('page') || 1);
        const values = (st.listPages[page - 1] || []).filter((id) => st.scripts.has(id));
        return res(200, { success: true, errors: [], result: values.map((id) => ({ id })),
          result_info: { page, total_pages: st.listPages.length } });
      }
      if (!want && st.listHides) return okJ([...st.scripts.keys()].filter((id) => !st.listHides.includes(id)).map((id) => ({ id })));
      return okJ([...st.scripts.entries()].filter(([, s]) => !want || st.filterAll || s.tags.includes(want[1])).map(([id]) => ({ id })));
    }
    if (method === 'GET' && path === `${A}/pages/projects/docs/deployments`) {
      const page = Number(new URLSearchParams(query).get('page') || 1);
      if (st.historyFail === 'network') throw new TypeError('fetch failed');
      if (st.historyFail) return bad(st.historyFail, 10000);
      if (!st.history.length) return bad(403, 10000);
      const total = st.history.length;
      const result_info = st.noInfo ? undefined : { page, count: 1, total_pages: total, per_page: 1,
        total_count: total + (st.drift && page > 1 ? 1 : 0) };
      return res(200, { success: true, errors: [], result: [st.history[page - 1]], result_info });
    }
    if (method === 'GET' && path === `${A}/pages/projects`) return st.pagesDenied ? bad(403, st.pagesCode ?? 10000) : okJ(st.pages || []);
    if (method === 'GET' && path === `${A}/workers/dispatch/namespaces`) {
      if (st.dispatchAnswer === 'network') throw new TypeError('fetch failed');
      if (st.dispatchAnswer) return bad(st.dispatchAnswer.status, st.dispatchAnswer.code); // pagefeather#3208: a refused list
      return okJ(st.dispatch ? [{ namespace_name: 'namespace', script_count: 1 }] : []);
    }
    if (method === 'GET' && path === `${A}/workers/dispatch/namespaces/namespace/scripts`) return okJ([{ id: 'foreign', etag: 'e', created_on: '2026-12-20T00:00:00Z', has_modules: true }]);
    if (method === 'GET' && path === `${A}/workers/dispatch/namespaces/namespace/scripts/foreign/bindings`) return okJ(st.dispatch);
    // The settings route, as the published API describes it: GET result.tags; PATCH is multipart with ONE part, `settings` (JSON).
    // The plain-script /tags route is NOT in the API: asking for it is a 404 with a code that is not 10007.
    if ((m = new RegExp(`^${A}/workers/scripts/([^/]+)/tags$`).exec(path))) return bad(404, 7003);
    if ((m = new RegExp(`^${A}/workers/scripts/([^/]+)/settings$`).exec(path))) {
      const n = m[1]; const s = st.scripts.get(n);
      if (method === 'GET') {
        if (st.tagsFail || (st.brokenSettings && st.brokenSettings.has(n))) return bad(500, 10001);
        if (st.settingsText) return bad(500, 10001, st.settingsText);
        (st.setTimes = st.setTimes || {})[n] = (st.setTimes[n] || []).concat(clock.t);
        if (!s) return nf(st.reservations.has(n) ? 10222 : st.missCode || 10007);
        if (st.tagsNull && st.tagsNull.includes(n)) return okJ({ tags: null });
        if (st.tagsMissing?.includes(n)) return okJ({ compatibility_date: '2026-01-01' });
        if (st.tagsMalformed?.includes(n)) return okJ({ tags: 'malformed' });
        st.tagReads[n] = (st.tagReads[n] || 0) + 1;
        if (st.untag && st.untag.name === n && st.tagReads[n] > st.untag.afterReads) s.tags = s.tags.filter((t) => t !== sa.TAG);
        return okJ({ tags: s.tags, compatibility_date: '2026-01-01' });
      }
      if (method === 'PATCH') {
        if (!s) return nf(10007);
        if (st.failTagRepair) return bad(400, 10000);
        const parts = [...init2.body.keys()];
        const settings = JSON.parse(await init2.body.get('settings').text());
        (st.patches = st.patches || []).push({ path, parts, settings, type: init2.body.get('settings').type });
        if (st.patchDrops) s.tags = [];
        else if (!st.tagStuck) s.tags = settings.tags;
        return okJ({ tags: s.tags });
      }
    }
    if ((m = new RegExp(`^${A}/workers/scripts/([^/]+)/assets-upload-session$`).exec(path)) && method === 'POST') {
      (st.sessions = st.sessions || []).push({ name: m[1], manifest: JSON.parse(init2.body).manifest });
      return okJ({ jwt: 'SESSION-JWT', buckets: [] }); // no bucket: Cloudflare already has every file, the session jwt is the completion token
    }
    if ((m = new RegExp(`^${A}/workers/scripts/([^/]+)/subdomain$`).exec(path))) return okJ({ enabled: true });
    if ((m = new RegExp(`^${A}/workers/scripts/([^/]+)/deployments$`).exec(path))) {
      const script = decodeURIComponent(m[1]); // the path holds the encoded name
      if (!st.scripts.has(script)) return nf(10007);
      if (st.afterPutVersionId && st.calls.some((c) => c === `PUT ${A}/workers/scripts/${script}`)) return okJ({ deployments: [{ id: 'deployment-2', created_on: '2026-12-11T00:00:01Z', versions: [{ version_id: st.afterPutVersionId, percentage: 100 }] }] });
      const versions = st.gradual?.includes(script) ? [{ version_id: 'v1', percentage: 90 }, { version_id: 'v2', percentage: 10 }] : [{ version_id: st.versionId || 'v1', percentage: 100 }];
      if (st.noDeployments?.includes(script)) return okJ({ deployments: [] });
      if (st.noSuccess?.includes(script)) return res(200, { errors: [], result: { deployments: [] } });
      if (st.deployFail?.name === script) return bad(500, 10001, st.deployFail.text);
      if (st.noDeploymentList?.includes(script)) return okJ({});
      return okJ({ deployments: [{ id: 'deployment-1', created_on: '2026-12-11T00:00:00Z', versions }] });
    }
    if ((m = new RegExp(`^${A}/workers/scripts/([^/]+)/versions/(?:v[12]|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$`).exec(path))) {
      if (st.unreadable && st.unreadable.includes(m[1])) return bad(500, 10001, st.unreadableText);
      // pagefeather#4682: failAfter { name, reads, text } fails the version read once the name was read that many times.
      if (st.failAfter?.name === m[1] && (st.verReads?.[m[1]] ?? 0) >= st.failAfter.reads) return bad(500, 10001, st.failAfter.text);
      const s = st.scripts.get(m[1]);
      // pagefeather#3206: swapAfter { name, reads, bindings } answers other bindings once the name was read that many times.
      st.verReads = st.verReads || {}; st.verReads[m[1]] = (st.verReads[m[1]] || 0) + 1;
      if (st.swapAfter && st.swapAfter.name === m[1] && st.verReads[m[1]] > st.swapAfter.reads) return okJ({ resources: { bindings: st.swapAfter.bindings } });
      return okJ({ resources: { bindings: s.bindings || [] } });
    }
    if ((m = new RegExp(`^${A}/workers/scripts/([^/]+)$`).exec(path))) {
      const n = m[1]; const s = st.scripts.get(n);
      if (method === 'GET') return s ? okJ({ id: n }) : nf(10007);
      if (method === 'DELETE') {
        if (n.startsWith('pf-plancheck-') && st.probeDeleteFail) return bad(403, 10000);
        if (st.workerDeleteText) return bad(500, 10000, st.workerDeleteText);
        if (st.doShared && st.doShared.includes(n) && !query.includes('force=true')) return bad(403, 10064);
        if (st.breakOnDelete) (st.brokenSettings = st.brokenSettings || new Set()).add(n);
        // A reserved Worker (POST /workers/workers) and its script are one Worker: the script DELETE removes both.
        if (!st.deleteStuck || n.startsWith('pf-plancheck-')) { st.scripts.delete(n); st.reservations.delete(n); }
        if (st.delete404) return nf(10007);
        return okJ({});
      }
      if (method === 'PUT') {
        if (st.failUpload && !n.startsWith('pf-plancheck-')) return bad(st.failUpload === 'unknown' ? 502 : 403, 10000);
        const meta = JSON.parse(await init2.body.get('metadata').text());
        if (n.startsWith('pf-plancheck-')) {
          if (st.plan === 'free') return bad(400, 100328);
          if (st.plan === 'weird') return bad(403, 10000);
        }
        // Cloudflare refuses a kv_namespace binding with no namespace_id (measured: 10021, box run w3 of sprint mr1214, pagefeather#2564)
        const kvBad = (meta.bindings || []).find((b) => b.type === 'kv_namespace' && !b.namespace_id);
        if (kvBad) return bad(400, 10021, `binding ${kvBad.name} of type kv_namespace must have a namespace_id specified`);
        const mods = [...init2.body.keys()].filter((k) => k !== 'metadata');
        st.scripts.set(n, { tags: st.dropTags ? [] : (meta.tags || []), bindings: (meta.bindings || []).map((b) => (b.type === 'secret_text' ? { type: 'secret_text', name: b.name } : b)), meta, mods, zipBytes: mods.filter((k) => k.endsWith('.zip')).reduce((a, k) => a + init2.body.get(k).size, 0) });
        return okJ({ id: n });
      }
    }
    // pagefeather#3103: a planetscale onboard reuses or uploads the ISRG Root X1 CA before it makes the database.
    if (path === `${A}/mtls_certificates`) return okJ(method === 'GET' ? [] : { id: 'c'.repeat(32), ca: true });
    if (path === `${A}/hyperdrive/integrationsOperations/planetScale/createDatabaseSignature` && method === 'POST') return okJ({ account_id: ACCT, timestamp: 1, signature: 'SIG' });
    if (path === `${A}/hyperdrive/configs` && method === 'POST') { if (st.hdFail) return bad(500, 10001); return okJ({ id: 'e'.repeat(32), name: 'x' }); }
    if (path === `${A}/hyperdrive/configs/${HD}` && method === 'GET') {
      return st.hyperdrive ? okJ(st.hyperdrive) : nf(10100);
    }
    if (path === `${A}/workers/subdomain`) return st.subdomain ? okJ({ subdomain: st.subdomain }) : nf(10007);
    if (path === `${A}/r2/buckets` && method === 'POST') {
      const n = JSON.parse(init2.body).name;
      if (st.buckets.has(n)) return bad(409, 10004);
      st.buckets.add(n);
      if (st.loseBucketResponse) { st.loseBucketResponse = false; return bad(503, 10000); }
      return okJ({ name: n });
    }
    if ((m = new RegExp(`^${A}/r2/buckets/([^/]+)/objects$`).exec(path))) return okJ({ objects: [] });
    if ((m = new RegExp(`^${A}/r2/buckets/([^/]+)$`).exec(path))) {
      const n = m[1];
      if (method === 'GET') return st.buckets.has(n) ? okJ({ name: n }) : nf(10006);
      if (method === 'DELETE') { st.buckets.delete(n); return okJ({}); }
    }
    if (path === `${A}/storage/kv/namespaces` && method === 'POST') {
      const t = JSON.parse(init2.body).title;
      if (st.kvCreateDenied) return bad(403, 10000);
      if ([...st.kvs.values()].includes(t)) return bad(409, 10014);
      const id = String(st.seq++).padStart(32, '0');
      st.kvs.set(id, t); return okJ({ id, title: t });
    }
    if (path === `${A}/storage/kv/namespaces` && method === 'GET') return okJ([...st.kvs.entries()].map(([id, title]) => ({ id, title })));
    if ((m = new RegExp(`^${A}/storage/kv/namespaces/([^/]+)$`).exec(path))) {
      const id = m[1];
      if (method === 'GET' && st.titleFail === 'network') throw new TypeError('fetch failed');
      if (method === 'GET' && st.titleFail) return bad(st.titleFail, 10000);
      if (method === 'GET') return st.kvs.has(id) ? okJ({ id, title: st.kvs.get(id) }) : nf(10013);
      if (method === 'DELETE' && st.kvDeleteText) return bad(500, 10000, st.kvDeleteText);
      if (method === 'DELETE') { st.kvs.delete(id); return okJ({}); }
    }
    return bad(404, 7000);
  };
  return st;
}

const WP = [{ type: 'durable_object_namespace', name: 'PHP_RUNTIME', class_name: 'PhpRuntime' }, { type: 'r2_bucket', name: 'MEDIA', bucket_name: 'pf-sa-blog-media' }, { type: 'secret_text', name: 'SPIKE_TOKEN' }];
const A = [{ type: 'hyperdrive', name: 'HYPERDRIVE', id: HD }, { type: 'r2_bucket', name: 'MEDIA', bucket_name: 'pf-sa-mystore-media' }, { type: 'kv_namespace', name: 'OC_KV', namespace_id: '1'.padStart(32, '0') }, { type: 'secret_text', name: 'SPIKE_TOKEN' }];
const seed = (st, name, tags, bindings) => st.scripts.set(name, { tags, bindings, meta: {}, mods: [] });
const bundle = async () => ({ mainModule: 'index.js', modules: [{ name: 'index.js', content: 'export default {}' }] });
const { staticSet } = await imp('deploy/provision/static-files.mjs');
// #4537: a resumed install compares the site with the static files of the release bundle.
const filesBundle = async () => ({ ...(await bundle()), static: staticSet(staticArchive()) });

// The site the post-install check (#1723) talks to: a stand-in that answers as a healthy approach A site (operator reads x-d1-failures 0, the second
// guest read is a HIT, /_ocversions complete). Knobs: failures (the x-d1-failures value), noSite (every answer is the 404 of a site map entry not yet
// at the edge). It records every request, so a test can say what the check sent and to where.
function makeSite(knobs = {}) {
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url); const h = init.headers || {};
    seen.push({ host: u.host, path: u.pathname + u.search, token: h['x-spike-token'] });
    if (knobs.noSite) return new Response('x', { status: 404, headers: { 'x-wfp-error': 'no-site' } });
    // wp-login.php (#2576): a right password is a 302 that sets the login cookie, a wrong one is a 200 with the form. knobs.loginPwd is the site's password (unset: any is right).
    if (u.pathname === '/wp-login.php' && init.method === 'POST') {
      const pwd = new URLSearchParams(String(init.body)).get('pwd');
      seen[seen.length - 1].pwd = pwd;
      if (knobs.loginPwd === undefined || pwd === knobs.loginPwd) return new Response('', { status: 302, headers: { 'set-cookie': 'wordpress_logged_in_abc=x; path=/', location: '/wp-admin/' } });
      return new Response('<div id="login_error">The password you entered is incorrect.</div>', { status: 200 });
    }
    if (u.pathname === '/wp-json/wc/store/v1/products') return new Response('{}', { status: 404 });
    if (u.pathname === '/_ocversions') return new Response(JSON.stringify({ ok: true, table: true, complete: true }), { status: 200 });
    const file = staticResponse(url); if (file) return file; // pagefeather#4489
    return new Response('<html>', { status: 200, headers: { 'x-d1-failures': String(knobs.failures ?? 0), 'cf-cache-status': 'HIT' } });
  };
  return { seen, fetchImpl };
}

const retryCwds = new Map();
const retryAdmins = new Map(); // the runs of one --retry-file name one admin file (#4461)
let adminSeq = 0; // every add gets its own admin file in the work folder (the default is the current folder, which a test must not fill)
async function go(args0, st, { env = baseEnv, extra = {}, main = sa.main } = {}) {
  const at = args0.indexOf('--retry-file'); const of = at >= 0 ? String(args0[at + 1]) : null;
  const freshAdmin = () => join(work, `admin-${++adminSeq}.json`);
  if (of && !retryAdmins.has(of)) retryAdmins.set(of, freshAdmin());
  const args = args0[0] === 'add' && !args0.some((x) => String(x).startsWith('--admin-file')) ? [...args0, '--admin-file', of ? retryAdmins.get(of) : freshAdmin()] : args0;
  const o = []; const e = []; const installs = [];
  const site = makeSite();
  const io = { checkFetch: site.fetchImpl, out: (m) => o.push(m), err: (m) => e.push(m), fetchImpl: st.fetchImpl, now: () => clock.t, sleep: async (ms) => { clock.t += ms; }, siteFetchImpl: makeSite().fetchImpl, loadBundle: bundle, install: async (x) => { installs.push(x); return { installed: true }; }, ...extra };
  // A kind wp add saves <name>.token in the current folder by default, so every call runs in a fresh folder of its own.
  // The runs of one --retry-file share a folder, as an operator re-runs one add from the same place.
  const ri = args.findIndex((x) => x === '--retry-file'); const retryKey = ri >= 0 ? String(args[ri + 1]) : null;
  if (retryKey && !retryCwds.has(retryKey)) retryCwds.set(retryKey, mkdtempSync(join(work, 'cwd-')));
  const cwd = retryKey ? retryCwds.get(retryKey) : mkdtempSync(join(work, 'cwd-')); const prev = process.cwd();
  let code; let thrown = null;
  process.chdir(cwd);
  try { code = await main(args, env, io); } catch (x) { thrown = x; } finally { process.chdir(prev); }
  return { code, thrown, cwd, out: o.join('\n'), err: e.join('\n'), installs, checks: (extra.checkFetch ? [] : site.seen) };
}
const deletes = (st) => st.calls.filter((c) => c.startsWith('DELETE '));
// pagefeather#4602: a printed wrangler command without the account would run on whatever account wrangler is logged in to.
// A text with no command at all does not pass.
const everyCommandNamesTheAccount = (text) => / wrangler (?:delete|r2 bucket|kv namespace|hyperdrive)/.test(text) && [...text.matchAll(/(\S*) wrangler (?:delete|r2 bucket delete|kv namespace delete|hyperdrive delete)/g)].every((m) => m[1] === `CLOUDFLARE_ACCOUNT_ID=${ACCT}`);
const putsOf = (st) => st.calls.filter((c) => c.startsWith('PUT ') || c.startsWith('POST '));

// #3711: the advertised output path must pass through the worker adapter.
{
  const { runCloudflare: main } = await imp('deploy/provision/cloudflare-edges.mjs');
  const { adapterInputMetadata } = await imp('deploy/provision/adapter-input-metadata.mjs');
  ok('the Cloudflare site token output stays secret', adapterInputMetadata.cloudflare.secret.includes('site-token-out'));
  const path = join(work, 'preview-site.token');
  const args = ['add', 'my-blog', '--site-token-out', path];
  const st = makeCf();
  const preview = await go(['preview', ...args], st, { main });
  ok('preview add accepts --site-token-out without writing or issuing an alias note',
    preview.code === 0 && !existsSync(path) && st.writes().length === 0 && !preview.err.includes('--token-file is now'), preview.err);
  const add = await go(args, st, { main });
  ok('add writes the previewed site token to the chosen new file with mode 600',
    add.code === 0 && existsSync(path) && (statSync(path).mode & 0o777) === 0o600 &&
    readFileSync(path, 'utf8').trim() === add.installs[0]?.spikeToken, add.err);
}
// End #3711.

{
  const args = sa.parseArgs(['add', 'my-blog', '--token-file', join(work, 'default-test.token')]);
  ok('a one-line add selects built-in SQLite and keeps the chosen token path', args.kind === 'wp' && args.tokenFile.endsWith('default-test.token'));
  const simple = sa.parseArgs(['add', 'my-blog']);
  ok('a one-line add saves the operator token for later management', simple.tokenFile === 'my-blog.token');
  const explicit = sa.parseArgs(['add', '--kind', 'wp', 'my-blog']);
  ok('an explicit --kind wp add saves the token to the same default file as the short form', explicit.kind === 'wp' && explicit.tokenFile === 'my-blog.token');
  const explicitChosen = sa.parseArgs(['add', '--kind', 'wp', 'my-blog', '--token-file', join(work, 'explicit.token')]);
  ok('an explicit --kind wp add keeps a chosen token path', explicitChosen.tokenFile.endsWith('explicit.token'));
  const kindA = sa.parseArgs(['add', '--kind', 'a', 'my-shop', '--hyperdrive', HD, '--placement', 'none']);
  ok('a --kind a add saves the token to the same default file (#3040)', kindA.tokenFile === 'my-shop.token');
  let refused = false;
  try { sa.parseArgs(['add', 'my-blog', '--hyperdrive', HD]); } catch (e) { refused = e.message.includes('--kind a'); }
  ok('a MySQL target never silently selects SQLite', refused);
}

// ---- #2898: preview uses the operation's checks without any provider or local writes.
{
  const secret = 'preview-credential-must-stay-hidden';
  const hyperdrive = { id: HD, origin: { scheme: 'mysql', host: 'db.example.test', password: secret, user: 'hidden-user' } };
  const st = makeCf({ hyperdrive });
  const adminFile = join(work, 'preview.admin.json');
  const retryFile = join(work, 'preview.retry.json');
  const add = await go(['preview', 'add', '--kind', 'a', 'mystore', '--hyperdrive', HD, '--placement', 'none',
    '--admin-file', adminFile, '--retry-file', retryFile, '--json'], st, { env: { ...baseEnv, MYSQL_PASSWORD: secret } });
  const plan = add.out ? JSON.parse(add.out) : {};
  ok('preview add verifies existing MySQL and marks Paid and write permissions unverified',
    add.code === 0 && plan.edge.accountId === ACCT && plan.database.id === HD && plan.database.host === 'db.example.test'
      && plan.checks.workersPaid === 'unverified' && plan.checks.writePermissions === 'unverified'
      && st.calls.some((c) => c.endsWith('/hyperdrive/configs/' + HD)) && st.writes().length === 0, add.err);
  ok('preview keeps credentials out of output and creates no local files',
    add.code === 0 && ![secret, TOKEN, 'hidden-user'].some((v) => (add.out + add.err).includes(v))
      && !existsSync(adminFile) && !existsSync(retryFile) && !existsSync(retryFile + '.lock'));

  const emptyMode = await go(['preview', 'add', '--kind', 'a', 'mystore', '--hyperdrive', HD, '--placement', 'none', '--json'], st, { env: { ...baseEnv, HYPERDRIVE_SQL_MODE: '' } });
  ok('#4514 preview add lists an empty HYPERDRIVE_SQL_MODE, which turns the default off', emptyMode.code === 0 && JSON.parse(emptyMode.out).overrides.includes('HYPERDRIVE_SQL_MODE'), `${emptyMode.err} ${emptyMode.out}`);
  const wp = await go(['preview', 'add', '--kind', 'wp', 'blog'], st);
  ok('human preview identifies the SQLite database and R2',
    wp.code === 0 && ['SQLite', 'pf-sa-blog-media'].every((v) => wp.out.includes(v))
      && st.writes().length === 0, wp.err);
  // pagefeather#3211: the preview stays write-free (no probe); the L2 KV namespace is listed only with OBJECT_CACHE_L2=on (pagefeather#2648)
  ok('preview of kind wp lists no KV namespace by default, reads no KV inventory, and writes nothing',
    !/KV cache namespace/.test(wp.out) && !st.calls.some((c) => c.includes('pf-plancheck-')) && st.writes().length === 0, wp.out);
  const pOn = makeCf(); const pOnR = await go(['preview', 'add', '--kind', 'wp', 'blog'], pOn, { env: { ...baseEnv, OBJECT_CACHE_L2: 'on' } });
  ok('preview with OBJECT_CACHE_L2=on lists the KV namespace as a plain create', pOnR.code === 0 && /create KV cache namespace pf-sa-blog-oc/.test(pOnR.out) && !/Workers Paid only/.test(pOnR.out) && pOn.writes().length === 0, pOnR.out + pOnR.err);
  const pOff = makeCf(); const pOffR = await go(['preview', 'add', '--kind', 'wp', 'blog', '--json'], pOff, { env: { ...baseEnv, OBJECT_CACHE_L2: 'off' } });
  ok('preview with OBJECT_CACHE_L2=off lists no KV namespace, reads no KV inventory, and an existing namespace of that title is not refused',
    pOffR.code === 0 && !JSON.parse(pOffR.out).resources.some((r) => r.type === 'KV cache namespace') && !pOff.calls.some((c) => c.includes('/storage/kv/')) && pOff.writes().length === 0, pOffR.out + pOffR.err);
  const pBad = makeCf(); const pBadR = await go(['preview', 'add', '--kind', 'wp', 'blog'], pBad, { env: { ...baseEnv, OBJECT_CACHE: 'maybe' } });
  ok('preview refuses a value that is not on or off, as add does, before any request', pBadR.code === 2 && /OBJECT_CACHE must be on or off/.test(pBadR.err) && pBad.calls.length === 0, pBadR.err);
  const pA = makeCf(); const pAR = await go(['preview', 'add', '--kind', 'a', 'mystore', '--hyperdrive', HD, '--placement', 'none'], pA, { env: { ...baseEnv, OBJECT_CACHE_L2: 'off' } });
  ok('preview of kind a is unchanged by OBJECT_CACHE_L2: its KV namespace is still created', pAR.code === 0 && /create KV cache namespace pf-sa-mystore-oc/.test(pAR.out) && !/Workers Paid only/.test(pAR.out), pAR.out + pAR.err);
  const occupied = makeCf({ buckets: new Set(['pf-sa-blog-media']) });
  const collision = await go(['preview', 'add', '--kind', 'wp', 'blog', '--json'], occupied);
  ok('preview refuses an existing bucket and makes no writes', collision.code === 2 && /already exists/.test(collision.err)
    && occupied.writes().length === 0, collision.err);
  // Preview still reports missing prerequisites without making changes.
  const missingCf = makeCf({ hyperdrive: null });
  const missing = await go(['preview', 'add', '--kind', 'a', 'mystore', '--hyperdrive', HD, '--placement', 'none', '--json'], missingCf);
  const missingPlan = missing.out ? JSON.parse(missing.out) : {};
  ok('preview reports an unreadable Hyperdrive configuration as unverified without writing',
    missing.code === 0 && missingPlan.database?.configRead === 'unverified' && missingCf.writes().length === 0, missing.err);
  const human = await go(['preview', 'add', '--kind', 'a', 'mystore', '--hyperdrive', HD, '--placement', 'none'], missingCf);
  ok('human preview names the unread Hyperdrive config', human.code === 0 && /could not be read/.test(human.out), human.err);
  const postgres = await go(['preview', 'add', '--kind', 'a', 'mystore', '--hyperdrive', HD, '--placement', 'none'],
    makeCf({ hyperdrive: { id: HD, origin: { scheme: 'postgres' } } }));
  ok('preview warns about a PostgreSQL Hyperdrive config without refusing', postgres.code === 0 && /not MySQL/.test(postgres.out), postgres.err);

  // #2898 review: preview reads the retry records as add does (#2928): upload marker, reservation claim and --resume.
  const nonce = 'c'.repeat(20);
  const saved = (name, file) => { writeFileSync(file, JSON.stringify({ account: ACCT, name, kind: 'wp', hyperdrive: '', placement: '', nonce }) + '\n', { mode: 0o600 }); };
  const markedRetry = join(work, 'preview-marked.retry.json'); saved('blog', markedRetry);
  writeFileSync(markedRetry + '.upload', JSON.stringify({ nonce }) + '\n', { mode: 0o600 });
  const marked = await go(['preview', 'add', '--kind', 'wp', 'blog', '--retry-file', markedRetry, '--admin-file', join(work, 'preview-marked.admin.json')], makeCf());
  ok('preview of a retry that reached the upload points to --resume', marked.code === 2 && /--resume/.test(marked.err) && !/Choose a new file/.test(marked.err), marked.err);
  const resumed = await go(['preview', 'add', '--kind', 'wp', 'blog', '--retry-file', markedRetry, '--admin-file', join(work, 'preview-marked.admin.json'),
    '--token-file', join(work, 'preview-marked.token'), '--resume'], makeCf());
  ok('preview names --resume as not previewed', resumed.code === 2 && /--resume is not previewed/.test(resumed.err), resumed.err);
  const apart = join(work, 'preview-apart.retry.json');
  const clash = await go(['preview', 'add', '--kind', 'wp', 'blog', '--retry-file', apart, '--admin-file', apart + '.claim'], makeCf());
  ok('preview refuses an admin file at a name of the retry records (#4350)', clash.code === 2 && /use separate paths/.test(clash.err), clash.err);
  const claimRetry = join(work, 'preview-claim.retry.json'); saved('resv', claimRetry);
  const reserved = makeCf(); seed(reserved, 'resv', ['pagefeather-add-' + nonce], WP);
  const unclaimed = await go(['preview', 'add', '--kind', 'wp', 'resv', '--retry-file', claimRetry, '--admin-file', join(work, 'preview-claim.admin.json')], reserved);
  ok('preview without a saved claim refuses an existing Worker name', unclaimed.code === 2 && /already exists/.test(unclaimed.err), unclaimed.err);
  writeFileSync(claimRetry + '.claim', JSON.stringify({ id: 'd'.repeat(32), nonce }) + '\n', { mode: 0o600 });
  const noToken = await go(['preview', 'add', '--kind', 'wp', 'resv', '--retry-file', claimRetry, '--admin-file', join(work, 'preview-claim.admin.json')], reserved);
  ok('preview refuses a saved claim without the token file, as add does', noToken.code === 2 && /reservation is missing/.test(noToken.err), noToken.err);
  // A reservation of this attempt: the retry state names the token file, the claim names the Worker, the Worker carries the attempt tag.
  const tokenRetry = join(work, 'preview-token.retry.json');
  const tokenFile = join(work, 'preview-token.token');
  writeFileSync(tokenRetry, JSON.stringify({ account: ACCT, name: 'resv', kind: 'wp', hyperdrive: '', placement: '', nonce, tokenFile }) + '\n', { mode: 0o600 });
  writeFileSync(tokenRetry + '.claim', JSON.stringify({ id: 'd'.repeat(32), nonce }) + '\n', { mode: 0o600 });
  const held = makeCf();
  held.reservations.set('resv', { name: 'resv', id: 'd'.repeat(32), tags: ['pagefeather-add-' + nonce] });
  const claimArgs = ['preview', 'add', '--kind', 'wp', 'resv', '--retry-file', tokenRetry, '--token-file', tokenFile, '--admin-file', join(work, 'preview-token.admin.json'), '--json'];
  const claimed = await go(claimArgs, held);
  ok('preview accepts the reservation this attempt saved, as add does, and makes no writes',
    claimed.code === 0 && JSON.parse(claimed.out || '{}').resources?.some((r) => r.id === `pf-sa-resv-media-${nonce}`) && held.writes().length === 0, claimed.err);
  held.scripts.set('resv', { tags: ['pagefeather-add-' + nonce], bindings: [] });
  const deployed = await go(claimArgs, held);
  ok('preview refuses a reservation that already has a deployment, as add does', deployed.code === 2 && /no deployment/.test(deployed.err), deployed.err);
  held.scripts.delete('resv');
  held.reservations.get('resv').tags = [];
  const untagged = await go(claimArgs, held);
  ok('preview refuses a saved claim whose Worker lacks this attempt tag', untagged.code === 2 && /could not be verified/.test(untagged.err), untagged.err);
  held.reservations.delete('resv');
  const gone = await go(claimArgs, held);
  ok('preview refuses a saved claim whose Worker is gone', gone.code === 2 && /reservation is missing/.test(gone.err), gone.err);
  writeFileSync(tokenRetry + '.claim', JSON.stringify({ id: 'd'.repeat(32), nonce: 'f'.repeat(20) }) + '\n', { mode: 0o600 });
  const otherNonce = await go(claimArgs, held);
  ok('preview refuses a claim record of another attempt', otherNonce.code === 2 && /reservation could not be verified/.test(otherNonce.err), otherNonce.err);
  const unsupported = await go(['preview', 'add', '--kind', 'a', 'mystore', '--planetscale'], st);
  ok('preview refuses automatic PlanetScale provisioning', unsupported.code === 2 && /existing Hyperdrive/.test(unsupported.err), unsupported.err);

  seed(st, 'mystore', [sa.TAG], A);
  seed(st, 'blog', [sa.TAG], WP);
  const update = await go(['preview', 'update', 'mystore', '--placement', 'azure:westus2', '--json'], st);
  const updated = update.out ? JSON.parse(update.out) : {};
  ok('preview update keeps the existing Hyperdrive and reports placement and media',
    update.code === 0 && updated.placement === 'azure:westus2' && updated.database.id === HD
      && updated.resources.some((r) => r.id === 'pf-sa-mystore-media' && r.action === 'retain'), update.err);

  seed(st, 'other', [], WP);
  const remove = await go(['preview', 'remove', 'blog', '--delete-data', '--confirm', 'blog', '--json'], st);
  const removed = remove.out ? JSON.parse(remove.out) : {};
  ok('preview remove reports deletion of SQLite and retains shared media',
    remove.code === 0 && removed.database.action === 'delete'
      && removed.resources.some((r) => r.id === 'pf-sa-blog-media' && r.action === 'retain'), remove.err);
  const retained = await go(['preview', 'remove', 'mystore', '--json'], st);
  ok('preview remove of Approach A retains MySQL, Hyperdrive and media',
    retained.code === 0 && JSON.parse(retained.out).database.action === 'retain'
      && JSON.parse(retained.out).resources.some((r) => r.id === 'pf-sa-mystore-media' && r.action === 'retain'), retained.err);
  const reportFile = join(work, 'preview-existing-report.json'); writeFileSync(reportFile, '{}\n');
  const reportTaken = await go(['preview', 'remove', 'blog', '--delete-data', '--confirm', 'blog', '--report', reportFile], st);
  ok('preview remove refuses an existing --report path, as remove does', reportTaken.code === 2 && /--report already exists/.test(reportTaken.err), reportTaken.err);
  const refused = await go(['preview', 'remove', 'blog'], st);
  ok('preview remove requires --delete-data for SQLite', refused.code === 2 && /--delete-data/.test(refused.err), refused.err);
  seed(st, 'unowned', [], WP);
  const foreign = await go(['preview', 'update', 'unowned'], st);
  const unreadable = makeCf({ tagsFail: true });
  seed(unreadable, 'blog', [sa.TAG], WP);
  const cannotRead = await go(['preview', 'remove', 'blog', '--delete-data', '--confirm', 'blog'], unreadable);
  ok('preview rejects foreign or unreadable ownership and makes no writes',
    foreign.code === 2 && cannotRead.code === 2 && st.writes().length === 0 && unreadable.writes().length === 0);
}


// ---- #2899: resolve a site from account records and read visitor health without credentials.
{
  const st = makeCf();
  seed(st, 'blog', [sa.TAG], [{ ...WP[0], namespace_id: 'sqlite-namespace' }, ...WP.slice(1)]);
  seed(st, 'store', [sa.TAG], A);
  seed(st, 'blog-other', [], WP);
  const observed = [];
  const extra = { siteFetchImpl: async (url, init) => {
    observed.push({ url, init });
    return new Response('homepage', { status: url.includes('blog.') ? 200 : 503 });
  } };
  const wp = await go(['status', 'blog'], st, { extra });
  const a = await go(['status', 'store'], st, { extra });
  const blog = wp.out ? jp(wp.out, 'status blog') : {};
  const store = a.out ? jp(a.out, 'status store') : {};
  ok('3748 existing sites report hyperdrive', store.database?.transport === 'hyperdrive');
  const direct = [{ name: 'MYSQL_TRANSPORT', type: 'plain_text', text: 'direct' },
    ...['HOST', 'USER', 'DATABASE', 'PASSWORD'].map(k => ({ name: 'MYSQL_DIRECT_' + k, type: 'secret_text' }))];
  for (const [bindings, expected] of [[direct, 'direct'], [[...direct, A[0]], null], [direct.slice(1), null]]) {
    const cf = makeCf();
    seed(cf, 'directsite', [sa.TAG], bindings);
    const reply = await go(['status', 'directsite'], cf, { extra: { siteFetchImpl: async () => new Response('ok') } });
    const details = jp(reply.out, 'status directsite');
    ok('3748 database selector ' + (expected || 'refusal'), expected
      ? details.database?.transport === expected && !details.database.hyperdriveId
      : reply.code === 3 && details.state === 'unreadable', reply.out);
  }

  // #4345, #4349. Check actual upload metadata in the fake API.
  const update = ['update', 'mystore', '--placement', 'none'];
  const reporting = { name: 'REPORTING', type: 'hyperdrive', id: 'd'.repeat(32) };
  const [selector, ...secrets] = direct;
  for (const [reason, bindings] of [
    ['one direct secret with Hyperdrive', [A[0], secrets[0]]],
    ['direct selector with Hyperdrive', [selector, A[0]]],
    ['two bindings named HYPERDRIVE', [A[0], { ...A[0], id: reporting.id }]],
    ['direct secrets without a selector', secrets],
    ['direct with another Hyperdrive binding', [...direct, reporting]],
  ]) {
    const cf = makeCf();
    seed(cf, 'mystore', [sa.TAG], [...bindings, ...A.slice(1)]);
    const response = await go(update, cf);
    ok('#4345 update refuses ' + reason + ' before any write',
      response.code === 2 && /Nothing was uploaded/.test(response.err) && cf.writes().length === 0, response.err);
  }
  const directCf = makeCf();
  seed(directCf, 'mystore', [sa.TAG], [...direct, ...A.slice(1)]);
  const kept = await go(update, directCf);
  const meta = directCf.scripts.get('mystore').meta;
  ok('#4345 direct update preserves the selector and secret bindings without sending secrets or adding Hyperdrive',
    kept.code === 0 && putsOf(directCf).filter(call => call.endsWith('/workers/scripts/mystore')).length === 1
      && meta.keep_bindings.includes('secret_text')
      && !meta.bindings.some(b => b.type === 'hyperdrive' || b.name === 'HYPERDRIVE' || b.type === 'secret_text' || b.name.startsWith('MYSQL_DIRECT_'))
      && JSON.stringify(meta.bindings.filter(b => b.name === 'MYSQL_TRANSPORT')) === JSON.stringify([selector]), kept.err);

  // Put the unrelated binding first so lookup by type alone returns the wrong database.
  const multi = makeCf();
  seed(multi, 'mystore', [sa.TAG], [reporting, ...A]);
  const status = await go(['status', 'mystore'], multi);
  const db = status.out && jp(status.out, 'multi-binding status').database;
  ok('#4349 status reports the named Hyperdrive binding', status.code === 0
    && db?.transport === 'hyperdrive' && db.hyperdriveId === HD, status.err);
  const preview = await go(['preview', ...update, '--json'], multi);
  ok('#4349 preview reads the named Hyperdrive binding', preview.code === 0
    && jp(preview.out, 'multi-binding preview').database.id === HD && !multi.writes().length, preview.err);
  const updated = await go(update, multi);
  const uploaded = multi.scripts.get('mystore').meta.bindings || [];
  ok('#4349 update uploads both Hyperdrive bindings with their original IDs', updated.code === 0
    && putsOf(multi).filter(call => call.endsWith('/workers/scripts/mystore')).length === 1
    && uploaded.filter(b => b.type === 'hyperdrive').length === 2
    && [reporting, A[0]].every(old => uploaded.some(b => b.type === old.type && b.name === old.name && b.id === old.id)),
    updated.err);

  const missingSub = makeCf({ subdomain: null });
  seed(missingSub, 'blog', [sa.TAG], [{ ...WP[0], namespace_id: 'sqlite-namespace' }, ...WP.slice(1)]);
  const noSub = await go(['status', 'blog'], missingSub, { extra });
  const noSubReport = noSub.out ? jp(noSub.out, 'status without subdomain') : {};
  ok('3019 an unreadable subdomain leaves homepage health unknown with a reason',
    noSub.code === 3 && noSubReport.edge.url === null && noSubReport.health.state === 'unknown'
      && /no workers\.dev subdomain/.test(noSubReport.health.reason) && noSubReport.health.httpStatus === null, noSub.out);
  const privateText = 'fixture-private-provider-detail';
  for (const [status, reason, errors = [{ code: 10000, message: privateText }]] of [
    [401, /access denied/], [403, /access denied/], [0, /network/],
    [200, /no workers\.dev subdomain/], [404, /lookup failed/], [404, /lookup failed/, [null]], [500, /lookup failed/],
  ]) {
    const cf = makeCf();
    seed(cf, 'blog', [sa.TAG], WP);
    const fetchImpl = async (url, init) => {
      if (!url.endsWith('/workers/subdomain')) return cf.fetchImpl(url, init);
      if (!status) throw new Error(privateText);
      if (status === 200) return okJ({ subdomain: null });
      return res(status, { success: false, errors });
    };
    const result = await go(['status', 'blog'], cf, { extra: { ...extra, fetchImpl } });
    const report = jp(result.out, 'subdomain lookup failure');
    ok(`3727 safe subdomain failure reason for status ${status}${errors[0] === null ? ' (malformed error)' : ''}`,
      result.code === 3 && report.edge.url === null && report.health.state === 'unknown'
        && report.health.httpStatus === null && reason.test(report.health.reason)
        && !(result.out + result.err).includes(privateText) && cf.writes().length === 0);
  }
  const attempted = [];
  const offline = await go(['status', 'blog'], st, { extra: { siteFetchImpl: async url => {
    attempted.push(url);
    throw new Error(privateText);
  } } });
  const offlineReport = jp(offline.out, 'known URL unreachable');
  ok('3727 a failed homepage fetch at a known URL is unreachable and incomplete',
    offline.code === 3 && offlineReport.edge.url === 'https://blog.acme.workers.dev/'
      && attempted.length === 1 && attempted[0] === offlineReport.edge.url
      && offlineReport.health.state === 'unreachable' && offlineReport.health.httpStatus === null
      && !(offline.out + offline.err).includes(privateText));
  ok('status finds SQLite and the active version and deployment using only the account and site name',
    wp.code === 0 && blog.site.accountId === ACCT && blog.site.name === 'blog' && blog.database.namespaceId === 'sqlite-namespace'
      && blog.deployment.id === 'deployment-1' && blog.deployment.versionId === 'v1'
      && blog.health.check === 'public-homepage' && blog.health.state === 'healthy' && blog.backup.state === 'unreadable' && blog.backup.reason === 'The backup record could not be read.', wp.err);
  ok('status finds the bound Hyperdrive and reports an unhealthy homepage',
    a.code === 1 && store.database.hyperdriveId === HD && store.health.state === 'unhealthy'
      && store.health.httpStatus === 503, a.err);
  ok('status makes no writes and sends no Cloudflare credentials to the homepage',
    wp.code === 0 && st.writes().length === 0 && observed.length === 2 && observed.every(({ init }) => !init.headers && init.redirect === 'manual')
      && !(wp.out + a.out).includes(TOKEN));
  for (const [verb, path, reason] of [
    ['status', '/settings', 'Worker ownership could not be verified.'],
    ['status', '/deployments', 'The active Worker version could not be read.'],
    ['status', '/r2/buckets/', 'The backup record could not be read.'],
    ['add', '/workers/subdomain', 'workers.dev subdomain lookup: access denied.'],
    ['doctor', '/workers/subdomain', 'workers.dev subdomain lookup: access denied.'],
  ]) {
    const cf = makeCf();
    if (verb !== 'add') seed(cf, 'blog', [sa.TAG], WP);
    let hit = false;
    const fetchImpl = async (url, init) => {
      if (!url.includes(path)) return cf.fetchImpl(url, init);
      hit = true;
      return res(403, { success: false, errors: [{ code: 10000, message: TOKEN + ' ' + ACCT }] });
    };
    const result = await go([verb, 'blog'], cf, { extra: { fetchImpl, siteFetchImpl: async () => new Response('ok') } });
    const report = verb === 'status' ? jp(result.out, 'safe reason') : null;
    const backup = path === '/r2/buckets/';
    const message = report ? (backup ? report.backup.reason : report.reason) : result.err;
    ok(`3749 ${verb} gives a safe reason for ${path}`,
      hit && (report ? result.code === (backup ? 0 : 3) && message === reason
        : result.code === 2 && message.includes(reason)) && !message.includes(TOKEN) && !message.includes(ACCT)
        && cf.writes().length === 0);
  }
  const absent = await go(['status', 'missing'], st, { extra });
  const { siteMain } = await imp('deploy/provision/site-command.mjs');
  for (const json of [true, false]) {
    const result = await go(['status', 'missing', '--edge', 'cloudflare', ...(json ? ['--json'] : [])], st, {
      main: (args, env, io) => siteMain(args, env, io, {
        load: () => (argv, vars, streams) => sa.main(argv, vars, { ...io, ...streams }),
      }),
    });
    const body = json ? jp(result.out, 'missing site') : null;
    ok('site status names the absent site and keeps exit 2 in ' + (json ? 'JSON' : 'text'),
      result.code === 2 && /no site named missing on this account/i.test(result.err) &&
      (json ? body.code === 2 && body.result.report.state === 'absent' && body.error.message === result.err
        : /^state: absent$/m.test(result.out)) && st.writes().length === 0, result.err);
  }
  const unowned = await go(['status', 'blog-other'], st, { extra });
  const unreadable = makeCf({ tagsFail: true });
  seed(unreadable, 'blog', [sa.TAG], WP);
  const unknown = await go(['status', 'blog'], unreadable, { extra });
  ok('status distinguishes a missing Worker, an unmarked Worker, and unreadable ownership',
    absent.code === 2 && absent.out && JSON.parse(absent.out).state === 'absent'
      && unowned.code === 2 && unowned.out && JSON.parse(unowned.out).state === 'unowned'
      && unknown.code === 3 && unknown.out && JSON.parse(unknown.out).state === 'unreadable'
      && observed.length === 2 && unreadable.writes().length === 0, [absent.err, unowned.err, unknown.err].join(' '));
}
// ---- R6: the name rule, before the first request, for every verb
{
  for (const n of ['../x', 'a/b', 'Upper', 'a'.repeat(31), '-x', 'x-', 'www', 'site-x', 'a b']) {
    for (const args of [['add', '--kind', 'wp', n], ['remove', n], ['update', n]]) {
      const st = makeCf();
      const r = await go(args, st);
      ok(`name ${JSON.stringify(n)} on ${args[0]}: refused (exit 2), zero requests`, r.code === 2 && st.calls.length === 0, `${r.code} ${st.calls.length} ${r.thrown && r.thrown.message}`);
    }
  }
  const st = makeCf(); const r = await go(['add', '--kind', 'wp', 'a'.repeat(30)], st);
  ok('a 30 character name passes the rule (the control: the guard can say yes)', r.code === 0, `${r.code} ${r.err} ${r.thrown && r.thrown.message}`);
}

// ---- R2: add never writes over a Worker of that name, and fails closed on an answer that is not a clean absence
{
  const empty = makeCf();
  empty.reservations.set('blog', { name: 'blog', id: 'd'.repeat(32), tags: [] });
  const refused = await go(['add', '--kind', 'wp', 'blog'], empty);
  ok('4101 empty reservation gives the recovery procedure without writing',
    refused.code === 2 && empty.writes().length === 0 && refused.err.includes('docs/guide/operator.md') &&
    refused.err.includes('Cancel an empty reservation'), refused.err);
  for (const [label, tags] of [['an unmarked Worker', []], ['a marked Worker', [sa.TAG]]]) {
    const st = makeCf(); seed(st, 'blog', tags, WP);
    const r = await go(['add', '--kind', 'wp', 'blog'], st);
    ok(`add over ${label}: refused (exit 2), zero writes`, r.code === 2 && st.writes().length === 0, `${r.code} ${st.writes()}`);
  }
  const s1 = makeCf({ listFail: true });
  const r1 = await go(['add', '--kind', 'wp', 'blog'], s1);
  ok('add with an unreadable Worker list: refused, zero writes', r1.code === 2 && s1.writes().length === 0, `${r1.code} ${r1.err}`);
  const s2 = makeCf({ tagsFail: true });
  const r2 = await go(['add', '--kind', 'wp', 'blog'], s2);
  ok('add when the tags read answers a 500 (not a 404 of an absent Worker): refused, zero writes', r2.code === 2 && s2.writes().length === 0, `${r2.code} ${r2.err} ${s2.writes()}`);
}

// R2 again: a Worker made under the name AFTER the first read, while add works, is not overwritten
{
  const st = makeCf();
  const r = await go(['add', '--kind', 'wp', 'blog'], st, { extra: { loadBundle: async () => { seed(st, 'blog', [], WP); return bundle(); } } });
  const puts = st.calls.filter((c) => c.startsWith('PUT ') && c.endsWith('/workers/scripts/blog'));
  ok('add: a Worker that appears after the first read is not overwritten (read again before the upload)', r.code === 2 && puts.length === 0 && st.scripts.get('blog').tags.length === 0, `${r.code} ${r.err} ${puts}`);
}

// ---- the ownership record is the Worker's SETTINGS (the plain-script /tags route is not in the published API)
{
  const st = makeCf({ dropTags: true }); const tf = join(work, 'shape.token');
  const r = await go(['add', '--kind', 'wp', 'blog', '--token-file', tf], st);
  const p = (st.patches || [])[0];
  ok('the mark write is PATCH /accounts/<acct>/workers/scripts/<name>/settings, ONE multipart part named settings, JSON {"tags":[mark]} plus the cache exports (#2285: the PATCH must not drop them)', r.code === 0 && (st.patches || []).length === 1 && p.path === `/accounts/${ACCT}/workers/scripts/blog/settings` && p.parts.join() === 'settings' && /^application\/json/.test(p.type) && JSON.stringify(p.settings.tags) === JSON.stringify([sa.TAG]) && p.settings.exports && p.settings.exports.Pages.cache.enabled === true, JSON.stringify(p));
  ok('the mark is read with GET .../scripts/<name>/settings', st.calls.includes(`GET /accounts/${ACCT}/workers/scripts/blog/settings`));
  const wm = st.scripts.get('blog') && st.scripts.get('blog').meta;
  ok('#2285 add --kind wp (b-dosql): the script PUT carries the Workers Cache config, as the wrangler deploy does', r.code === 0 && wm && wm.cache_options && wm.cache_options.enabled === true && wm.exports && wm.exports.Pages.cache.enabled === true && wm.exports.default.cache.enabled === false, JSON.stringify(wm && wm.exports));
  const all = makeCf(); seed(all, 'blog', [sa.TAG, 'team:x'], WP); seed(all, 'mystore', [sa.TAG], A); seed(all, 'other', [], []);
  await go(['list'], all); await go(['update', 'blog'], all); await go(['remove', 'mystore'], all); await go(['add', '--kind', 'wp', 'fresh'], all);
  ok('no verb ever calls the plain-script /tags route (it is not in the published API)', !all.calls.concat(st.calls).some((c) => /\/tags$/.test(c.split('?')[0])), all.calls.filter((c) => /\/tags/.test(c)).join(' | '));
  // a PATCH that does not keep the mark is caught by the read back, and names the Worker
  const bad1 = makeCf({ dropTags: true, patchDrops: true }); const rb = await go(['add', '--kind', 'wp', 'blog'], bad1);
  ok('a settings PATCH that drops the tags is caught by the read back: an error naming the Worker, no silent success', rb.thrown && /did not read back/.test(rb.thrown.message) && /blog/.test(rb.thrown.message) && rb.out === '', `${rb.code} ${rb.thrown && rb.thrown.message}`);
  // the list filter is a cross-check: a disagreement is a refusal
  const dis = makeCf({ filterOmits: true }); seed(dis, 'blog', [sa.TAG], WP); dis.buckets.add('pf-sa-blog-media');
  const rd = await go(['remove', 'blog', '--delete-data', '--confirm', 'blog'], dis);
  ok('the settings read says marked but the tag filter omits the Worker: refused, zero DELETE', rd.code === 2 && deletes(dis).length === 0 && /disagree/.test(rd.err), `${rd.code} ${rd.err}`);
  const dis2 = makeCf({ filterAll: true }); seed(dis2, 'blog', [], WP);
  const rd2 = await go(['add', '--kind', 'wp', 'blog'], dis2);
  ok('the settings read says unmarked but the tag filter lists the Worker: refused, zero writes', rd2.code === 2 && dis2.writes().length === 0 && /disagree/.test(rd2.err), `${rd2.code} ${rd2.err}`);
  // update keeps the user's other tags (ernst note 5)
  const up = makeCf(); seed(up, 'blog', [sa.TAG, 'team:x'], WP);
  const ru = await go(['update', 'blog'], up);
  ok('update sends the other tags back with the mark (an upload replaces the tag list)', ru.code === 0 && up.scripts.get('blog').tags.includes('team:x') && up.scripts.get('blog').tags.includes(sa.TAG), `${ru.code} ${up.scripts.get('blog').tags}`);
}

// ---- #4868: `update` reads the homepage, says passed only for a site that answers well, and names the version to roll back to
{
  const V1 = '11111111-2222-3333-4444-555555555555'; const V2 = '66666666-7777-8888-9999-aaaaaaaaaaaa';
  const LINE = `pagefeather site rollback blog --version ${V1} --keep-data`;
  const PAGE = 'PAGE-CONTENT-MARKER';
  // before: the status before the upload; after: one for each read after it (the last one repeats), or a function of
  // the milliseconds since the command started (the upload takes no time on the test clock). 'none' is no answer.
  const run = async (before, after, { knobs = {} } = {}) => {
    const st = makeCf({ versionId: V1, ...knobs }); seed(st, 'blog', [sa.TAG], WP);
    const seen = []; let n = 0; const t0 = clock.t;
    const siteFetchImpl = async (url, init = {}) => {
      const uploaded = st.calls.some((c) => c.startsWith('PUT ') && c.endsWith('/workers/scripts/blog'));
      seen.push({ url, init, uploaded });
      const status = !uploaded ? before : typeof after === 'function' ? after(clock.t - t0) : after[Math.min(n++, after.length - 1)];
      if (status === 'none') throw new Error(`fetch failed ${PAGE}`);
      return new Response(status >= 300 && status < 400 ? null : PAGE, { status, headers: status >= 300 && status < 400 ? { location: `https://login.example.test/${PAGE}` } : {} });
    };
    const r = await go(['update', 'blog'], st, { extra: { siteFetchImpl } });
    return { ...r, st, seen, json: r.out ? jp(r.out, 'update') : {} };
  };
  const quiet = (r) => !`${r.out}${r.err}`.includes(PAGE);

  const down = await run(200, [500]);
  ok('#4868 a site that answers 500 after the update is not passed: exit 1, check failed', down.code === 1 && down.json.check === 'failed' && down.json.updated === true && /homepage answered HTTP 500/.test(down.err), `${down.code} ${down.out} ${down.err}`);
  ok('#4868 the JSON and stderr name the previous version and print the exact rollback line', down.json.previousVersionId === V1 && down.err.split('\n').some((l) => l.trim() === LINE) && down.json.rollback === LINE, down.err);
  ok('#4868 the text says that a code rollback does not roll back the database', /does not roll back the database/.test(down.err), down.err);
  ok('#4868 no automatic rollback: no deployment write', !down.st.calls.some((c) => c.startsWith('POST ') && c.includes('/deployments')), down.st.calls.join('\n'));
  ok('#4868 the homepage read follows no redirect, sends no header, has a time limit and a random nocache', down.seen.length > 1 && down.seen.every((q) => q.init.redirect === 'manual' && !q.init.headers && q.init.signal && /^https:\/\/blog\.acme\.workers\.dev\/\?nocache=\d{6,}$/.test(q.url)) && new Set(down.seen.map((q) => q.url)).size === down.seen.length, JSON.stringify(down.seen.map((q) => q.url)));
  ok('#4868 no page content in the output', quiet(down), down.err);

  const good = await run(200, [200]);
  ok('#4868 a healthy site: exit 0, passed, after good answers up to 120 s after the upload, and the rollback line is named', good.code === 0 && good.json.check === 'passed' && good.seen.filter((q) => q.uploaded).length === 24 && good.json.rollback === LINE, `${good.code} ${good.seen.length} ${good.out}`);
  ok('#4868 passed says what it cannot prove: the check does not read which build answered', /does not read which build answered/.test(good.err), good.err);
  const oldBuild = await run(200, (ms) => (ms <= 20000 ? 200 : 500));
  ok('#4868 the old build answers 200 for 20 s and the new one answers 500: exit 1, failed', oldBuild.code === 1 && oldBuild.json.check === 'failed', `${oldBuild.code} ${oldBuild.out}`);
  // measured on a live Free account 2026-12-29: the old build answered up to 72 s after the upload
  const measured = await run(200, (ms) => (ms <= 75000 ? 200 : 500));
  ok('#4868 the old build answers 200 for 75 s (more than was measured) and the new one answers 500: exit 1, failed', measured.code === 1 && measured.json.check === 'failed', `${measured.code} ${measured.out}`);
  const almost = await run(200, (ms) => (ms < 120000 ? 200 : 500));
  ok('#4868 500 from 120 s on is not passed', almost.code === 1 && almost.json.check === 'failed', `${almost.code} ${almost.out}`);
  const late = await run(200, [200, 500]);
  ok('#4868 one good answer and then 500 (the old version answered first) is not passed', late.code === 1 && late.json.check === 'failed', `${late.code} ${late.out}`);
  const slow = await run(200, [500, 500, 200]);
  ok('#4868 500 at first and then three good answers is passed', slow.code === 0 && slow.json.check === 'passed', `${slow.code} ${slow.out}`);
  const flapping = await run(200, Array.from({ length: 80 }, (_, i) => (i % 2 ? 500 : 200)));
  ok('#4868 answers that keep changing between 200 and 500 are not passed', flapping.code === 1 && flapping.json.check === 'failed', `${flapping.code} ${flapping.out}`);

  const was = await run(500, [500]);
  ok('#4868 a site that was at 500 before: exit 1, and the update is not named as the cause', was.code === 1 && was.json.check === 'failed' && /before the update too/.test(was.err), `${was.code} ${was.err}`);

  for (const [what, status] of [['no answer', 'none'], ['a redirect', 302], ['401', 401], ['403', 403], ['404', 404]]) {
    const lost = await run(200, [status]);
    ok(`#4868 200 before and ${what} after: not checked, exit 3, never passed`, lost.code === 3 && lost.json.check === 'not-checked' && /homepage NOT CHECKED/.test(lost.err) && quiet(lost), `${lost.code} ${lost.out} ${lost.err}`);
    const same = await run(status, [status]);
    ok(`#4868 ${what} before and after (workers.dev off, Access): not checked, exit 0`, same.code === 0 && same.json.check === 'not-checked' && /homepage NOT CHECKED/.test(same.err), `${same.code} ${same.out} ${same.err}`);
    const late500 = await run(status, (ms) => (ms <= 20000 ? status : 500));
    ok(`#4868 ${what} before and from the old build for 20 s, then 500: the early stop waits the minimum time, exit 1`, late500.code === 1 && late500.json.check === 'failed', `${late500.code} ${late500.out}`);
  }
  const noSub = await run(200, [200], { knobs: { subdomain: null } });
  ok('#4868 no workers.dev subdomain: not checked, exit 0, no read of the site', noSub.code === 0 && noSub.json.check === 'not-checked' && noSub.seen.length === 0, `${noSub.code} ${noSub.out} ${noSub.err}`);

  const odd = await run(200, [500], { knobs: { versionId: 'v1' } });
  ok('#4868 a version id that is not a UUID: fixed text, no command, previousVersionId null', odd.code === 1 && odd.json.previousVersionId === null && odd.json.rollback === null && !/site rollback/.test(odd.err) && /previous version could not be named/.test(odd.err), `${odd.out} ${odd.err}`);

  const half = await run(200, [200], { knobs: { failUpload: 'unknown' } });
  ok('#4868 an upload with no clear answer may have landed: exit 1, and the rollback line is printed', half.thrown && half.err.split('\n').some((l) => l.trim() === LINE), `${half.code} ${half.err}`);
  const refused = await run(200, [200], { knobs: { failUpload: true } });
  ok('#4868 a refused upload changed nothing: no rollback line', refused.thrown && !/site rollback/.test(refused.err), `${refused.code} ${refused.err}`);

  const other = [...WP, { type: 'kv_namespace', name: 'EXTRA', namespace_id: 'b'.repeat(32) }];
  const changed = await run(200, [500], { knobs: { afterPutVersionId: V2, swapAfter: { name: 'blog', reads: 1, bindings: other } } });
  ok('#4868 new resource bindings: the rollback command would be refused, so it is not printed', changed.code === 1 && changed.json.previousVersionId === V1 && changed.json.rollback === null && !/--version/.test(changed.err) && /resource bindings/.test(changed.err), `${changed.out} ${changed.err}`);
}

// a refused add leaves no token file; an add that got to the upload keeps it (it is then the only copy of the site token)
{
  const tf = join(work, 'refused.token');
  const st = makeCf(); st.buckets.add('pf-sa-blog-media');
  const r = await go(['add', '--kind', 'wp', 'blog', '--token-file', tf], st);
  ok('add refused at the bucket check: the token file it made is removed (the next run does not trip on it)', r.code === 2 && !existsSync(tf), `${r.code} ${r.err}`);
  const tf2 = join(work, 'kept.token');
  const s2 = makeCf({ dropTags: true, tagStuck: true });
  const r2 = await go(['add', '--kind', 'wp', 'blog', '--token-file', tf2], s2);
  ok('add that failed AFTER the upload keeps the token file', r2.thrown && existsSync(tf2));
  const s3 = makeCf();
  const r3 = await go(['add', '--kind', 'wp', 'blog'], s3, { extra: { install: async () => { throw new Error('boom'); } } });
  ok('a failed --kind wp install with no --token-file keeps the default blog.token and names it, not the site group commands',
    r3.thrown && existsSync(join(r3.cwd, 'blog.token')) && /blog\.token/.test(r3.thrown.message) && !/site remove|site add/.test(r3.thrown.message), `${r3.thrown && r3.thrown.message}`);
}

// ---- ernst T1 to T5: absence is proven only by a clean 404 with code 10007 on an unlisted name, twice; every other answer is unknown
{
  const t1 = makeCf({ missCode: 7003 });
  const r1 = await go(['add', '--kind', 'wp', 'blog'], t1);
  ok('T1: a settings 404 with another code (7003) is not absence: add refuses, zero writes', r1.code === 2 && t1.writes().length === 0, `${r1.code} ${r1.err}`);
  const t2 = makeCf({ listHides: ['blog'] }); seed(t2, 'blog', [], WP);
  const r2 = await go(['add', '--kind', 'wp', 'blog'], t2);
  ok('T2: not in the list but the settings read answers: the reads disagree, add refuses, zero writes, the lag is named', r2.code === 2 && t2.writes().length === 0 && /disagree/.test(r2.err) && /2 minutes/.test(r2.err), `${r2.code} ${r2.err}`);
  const t3 = makeCf({ tagsNull: ['blog'] }); seed(t3, 'blog', [], WP);
  const r3 = await go(['add', '--kind', 'wp', 'blog'], t3);
  ok('T3: listed and its tags unreadable is not absence: add refuses, zero writes', r3.code === 2 && t3.writes().length === 0, `${r3.code} ${r3.err}`);
  const r3b = await go(['remove', 'blog', '--delete-data', '--confirm', 'blog'], t3);
  ok('T3: remove of a Worker whose tags are unreadable refuses, zero DELETE', r3b.code === 2 && deletes(t3).length === 0, `${r3b.code} ${r3b.err}`);
  const t4 = makeCf({ breakOnDelete: true }); seed(t4, 'blog', [sa.TAG], WP); t4.buckets.add('pf-sa-blog-media');
  const r4 = await go(['remove', 'blog', '--delete-data', '--confirm', 'blog'], t4);
  ok('T4: after the Worker delete a settings read that cannot be judged is not "gone": exit 3 and the bucket is not deleted', r4.thrown && r4.thrown.exitCode === 3 && t4.buckets.has('pf-sa-blog-media') && !deletes(t4).some((c) => c.includes('/r2/')), `${r4.code} ${r4.thrown && r4.thrown.message}`);
  const t5 = makeCf();
  const r5 = await go(['add', '--kind', 'wp', 'blog'], t5, { extra: { loadBundle: async () => { t5.tagsFail = true; return bundle(); } } });
  ok('T5: the second read right before the upload cannot be judged: add refuses, no script PUT', r5.code === 2 && !t5.calls.some((c) => c.startsWith('PUT ') && c.endsWith('/workers/scripts/blog')), `${r5.code} ${r5.err}`);
}

// ---- add proves absence on two reads at least 120 s apart (the account flaps for ~2 minutes after a write)
{
  const st = makeCf();
  const r = await go(['add', '--kind', 'wp', 'blog'], st);
  const ts = st.setTimes.blog;
  ok('add: the first two settings reads of the name are at least 120 s apart (it waited), and the output says so', r.code === 0 && ts.length >= 2 && ts[1] - ts[0] >= 120000 && /waiting \d+ s/.test(r.err) && /read absent twice/.test(r.err), `${r.code} ${ts} ${r.err}`);
  const slow = makeCf();
  const r2 = await go(['add', '--kind', 'wp', 'blog'], slow, { extra: { loadBundle: async () => { clock.t += 130000; return bundle(); } } });
  const t2 = slow.setTimes.blog;
  ok('add: when the work already took 120 s, it does not wait again', r2.code === 0 && t2[1] - t2[0] >= 120000 && !/waiting \d+ s/.test(r2.err), `${r2.code} ${t2} ${r2.err}`);
}

// ---- add, kind wp: the whole path
{
  const st = makeCf(); const tf = join(work, 'site.token');
  const r = await go(['add', '--kind', 'wp', 'blog', '--token-file', tf], st, { env: { ...baseEnv, OBJECT_CACHE_L2: 'on' } }); // #2648: L2 is opt-in
  const s = st.scripts.get('blog');
  ok('add --kind wp: exit 0 and the Worker exists with the mark', r.code === 0 && s && s.tags.includes(sa.TAG), `${r.code} ${r.thrown && r.thrown.message} ${r.err}`);
  ok('add --kind wp (pagefeather#3201): the plan probe is the first write, before the bucket, and its Worker is deleted', /PUT .*pf-plancheck-/.test(st.writes()[0]) && st.calls.some((c) => /^DELETE .*pf-plancheck-/.test(c)) && ![...st.scripts.keys()].some((k) => k.startsWith('pf-plancheck-')), st.writes().join(' | '));
  const putIdx = st.calls.findIndex((c) => c.startsWith('PUT ') && c.endsWith('/workers/scripts/blog'));
  const tagIdx = st.calls.findIndex((c, i) => i > putIdx && c.endsWith('/workers/scripts/blog/settings'));
  ok('add: the mark is read back after the upload', putIdx > 0 && tagIdx > putIdx);
  ok('add: the upload carries the DO migration, the tag, the media bucket pf-sa-blog-media', s.meta.migrations && s.meta.migrations.new_sqlite_classes[0] === 'PhpRuntime' && s.meta.tags[0] === sa.TAG && st.buckets.has('pf-sa-blog-media'));
  { const kvm = s.meta.bindings.filter((b) => b.type === 'kv_namespace' && b.name === 'OC_KV'); const kvId = [...st.kvs.entries()].find(([, t]) => t === 'pf-sa-blog-oc');
    ok('add --kind wp (pagefeather#2564): the OC_KV binding carries the id of the per-site namespace pf-sa-blog-oc, made before the upload', kvm.length === 1 && !!kvId && kvm[0].namespace_id === kvId[0], JSON.stringify(kvm)); }
  ok('add: the workers.dev route is enabled and the install ran against it', st.calls.some((c) => c.endsWith('/workers/scripts/blog/subdomain')) && r.installs.length === 1 && r.installs[0].hostname === 'blog.acme.workers.dev');
  const j = jp(r.out, 'add');
  ok('add: stdout carries the url and the admin user, and the password file path, never the password', j.url === 'https://blog.acme.workers.dev' && j.admin.user === 'admin' && !('password' in j.admin) && typeof j.admin.passwordFile === 'string' && existsSync(j.admin.passwordFile));
  ok('add: the admin password is in neither stdout nor stderr', r.installs[0].adminPassword.length >= 12 && !r.out.includes(r.installs[0].adminPassword) && !r.err.includes(r.installs[0].adminPassword));
  ok('add: the admin file is mode 600 and holds the password the install used', (statSync(j.admin.passwordFile).mode & 0o777) === 0o600 && JSON.parse(readFileSync(j.admin.passwordFile, 'utf8')).password === r.installs[0].adminPassword);
  ok('add: the stderr hint names the admin file and says to delete it', r.err.includes(j.admin.passwordFile) && /delete that file/.test(r.err));
  ok('add: the token file is mode 600 and holds the site token the install used', (statSync(tf).mode & 0o777) === 0o600 && readFileSync(tf, 'utf8').trim() === r.installs[0].spikeToken);
  ok('add: the site token is not printed', !r.out.includes(r.installs[0].spikeToken) && !r.err.includes(r.installs[0].spikeToken));
}
// ---- pagefeather#3201: the object cache default follows the plan (Free: off, no OC_KV; Paid: today; unknown: off); the environment wins
{
  const varOf = (st, n) => st.scripts.get('blog')?.meta.bindings.find((b) => b.type === 'plain_text' && b.name === n)?.text; // ?. : a failed add leaves no script, and the case must go red by name, not crash
  const hasKvBinding = (st) => st.scripts.get('blog')?.meta.bindings.some((b) => b.type === 'kv_namespace' && b.name === 'OC_KV');
  const probeOk = (st) => /PUT .*pf-plancheck-/.test(st.writes()[0]) && (st.plan === 'free' || st.calls.some((c) => /^DELETE .*pf-plancheck-/.test(c))) && // a Free probe is refused (100328), so no Worker was made to delete
     ![...st.scripts.keys()].some((k) => k.startsWith('pf-plancheck-'));
  const cases = [
    // [label, plan, env, OBJECT_CACHE, OBJECT_CACHE_L2, OC_KV bound, note]
    ['Free', 'free', {}, 'off', 'off', false, /Workers Free.*1,000 writes and 1,000 deletes.*defaults off/],
    ['Paid', 'paid', {}, undefined, 'off', false, /Workers Paid: the persistent object cache \(OBJECT_CACHE_L2\) is off by default/], // #2648
    ['Paid with OBJECT_CACHE_L2=on in the environment', 'paid', { OBJECT_CACHE_L2: 'on' }, undefined, 'on', true, /OBJECT_CACHE_L2=on \(from your environment\)/],
    ['unknown plan', 'weird', {}, 'off', 'off', false, /plan could not be read.*defaults off/],
    ['Free with OBJECT_CACHE_L2=on in the environment', 'free', { OBJECT_CACHE_L2: 'on' }, 'off', 'on', true, /OBJECT_CACHE_L2=on \(from your environment\)/],
    ['Free with OBJECT_CACHE=on in the environment', 'free', { OBJECT_CACHE: 'on' }, 'on', 'off', false, /OBJECT_CACHE=on \(from your environment\)/],
    ['unknown plan with OBJECT_CACHE_L2=on in the environment', 'weird', { OBJECT_CACHE_L2: 'on' }, 'off', 'on', true, /OBJECT_CACHE_L2=on \(from your environment\)/],
    ['Paid with both switches off in the environment', 'paid', { OBJECT_CACHE: 'off', OBJECT_CACHE_L2: 'off' }, 'off', 'off', false, /OBJECT_CACHE=off \(from your environment\), OBJECT_CACHE_L2=off \(from your environment\)/],
    ['Paid with OBJECT_CACHE=on in the environment', 'paid', { OBJECT_CACHE: 'on' }, 'on', 'off', false, /OBJECT_CACHE=on \(from your environment\)/],
  ];
  for (const [label, plan, extraEnv, wantCache, wantL2, wantKv, note] of cases) {
    const st = makeCf({ plan });
    const r = await go(['add', '--kind', 'wp', 'blog'], st, { env: { ...baseEnv, ...extraEnv } });
    const good = r.code === 0 && st.scripts.has('blog') && varOf(st, 'OBJECT_CACHE') === wantCache && varOf(st, 'OBJECT_CACHE_L2') === wantL2
      && hasKvBinding(st) === wantKv && (st.kvs.size === (wantKv ? 1 : 0)) && probeOk(st) && note.test(r.err) && st.buckets.has('pf-sa-blog-media');
    ok(`add --kind wp on ${label}: OBJECT_CACHE=${wantCache ?? '(unset)'}, OBJECT_CACHE_L2=${wantL2}, OC_KV ${wantKv ? 'bound and made' : 'not bound, no namespace made'}, probe deleted, one line says why`, good,
      `${r.code} ${r.thrown && r.thrown.message} ${r.err} cache=${varOf(st, 'OBJECT_CACHE')} l2=${varOf(st, 'OBJECT_CACHE_L2')} kv=${st.kvs.size}`);
  }
  const paid = makeCf({ plan: 'paid' }); await go(['add', '--kind', 'wp', 'blog'], paid);
  const free = makeCf({ plan: 'free' }); await go(['add', '--kind', 'wp', 'blog'], free);
  ok('Free keeps the SQLite Durable Object, the bucket, the DO binding and the page cache config', free.scripts.get('blog').meta.migrations.new_sqlite_classes[0] === 'PhpRuntime' && free.buckets.has('pf-sa-blog-media')
    && free.scripts.get('blog').meta.bindings.some((b) => b.type === 'durable_object_namespace') && JSON.stringify(free.scripts.get('blog').meta.cache) === JSON.stringify(paid.scripts.get('blog').meta.cache), JSON.stringify(free.scripts.get('blog').meta.cache));
  ok('Paid binds exactly the old set plus nothing: the only difference to Free is the two switches, OC_KV and PACK_STORE',
    JSON.stringify(free.scripts.get('blog').meta.bindings.filter((b) => !['OBJECT_CACHE', 'OBJECT_CACHE_L2', 'OC_KV', 'PACK_STORE'].includes(b.name)).map((b) => b.name).filter((n) => !/^(WP_SALT|SPIKE_TOKEN)$/.test(n)))
      === JSON.stringify(paid.scripts.get('blog').meta.bindings.filter((b) => !['OBJECT_CACHE', 'OBJECT_CACHE_L2', 'OC_KV', 'PACK_STORE'].includes(b.name)).map((b) => b.name).filter((n) => !/^(WP_SALT|SPIKE_TOKEN)$/.test(n))));
  const badv = makeCf({ plan: 'free' });
  const rb = await go(['add', '--kind', 'wp', 'blog'], badv, { env: { ...baseEnv, OBJECT_CACHE_L2: 'maybe' } });
  ok('a value that is not on or off is refused before any write', rb.code === 2 && /OBJECT_CACHE_L2 must be on or off/.test(rb.err) && badv.writes().length === 0, `${rb.code} ${rb.err}`);
  // a Free site has no OC_KV: remove leaves nothing behind and exits 0
  const rem = await go(['remove', 'blog', '--delete-data', '--confirm', 'blog'], free);
  ok('a Free site (no OC_KV) is removed whole: Worker and bucket deleted, exit 0', rem.code === 0 && !free.scripts.has('blog') && !free.buckets.has('pf-sa-blog-media') && !/LEFT BEHIND/.test(rem.err), `${rem.code} ${rem.err}`);
}

// ---- pagefeather#2648: L2 is off by default; an update turns off only an `on` that nobody chose
{
  const txt = (name, text) => ({ type: 'plain_text', name, text });
  const kv = { type: 'kv_namespace', name: 'OC_KV', namespace_id: 'id' };
  const val = (r, name) => r.bindings.find((b) => b.name === name)?.text;
  const at = (binds, env = {}) => objectCacheAtUpdate(binds, env, { command: 'THE-UPDATE', fail: (m) => { throw new Error(m); } });
  const unrec = at([txt('OBJECT_CACHE_L2', 'on'), kv]);
  ok('#2648 update: an unrecorded on goes off, and OC_KV stays', val(unrec, 'OBJECT_CACHE_L2') === 'off' && val(unrec, OC_L2_RECORD) === undefined && unrec.bindings.includes(kv), JSON.stringify(unrec));
  ok('#2648 update: the turn-off line says how to keep the cache on', /turns the persistent object cache off.*OBJECT_CACHE_L2=on THE-UPDATE$/.test(unrec.line), unrec.line);
  const kept = at([txt('OBJECT_CACHE_L2', 'on'), txt(OC_L2_RECORD, 'on'), kv]);
  ok('#2648 update: a recorded on stays on, with no line', val(kept, 'OBJECT_CACHE_L2') === 'on' && kept.line === undefined);
  ok('#2648 update: an off never turns on by itself', val(at([txt('OBJECT_CACHE_L2', 'off'), kv]), 'OBJECT_CACHE_L2') === 'off');
  ok('#2648 update: a site with no L2 var gains none', val(at([kv]), 'OBJECT_CACHE_L2') === undefined);
  for (const [label, b] of [['a plain', txt('OBJECT_CACHE_BACKEND', 'redis')], ['a secret', { type: 'secret_text', name: 'OBJECT_CACHE_BACKEND' }]]) {
    const r = at([txt('OBJECT_CACHE_L2', 'on'), b, kv]);
    ok(`#2648 update: a site set up for Redis by ${label} setting stays on`, val(r, 'OBJECT_CACHE_L2') === 'on' && r.line === undefined, JSON.stringify(r));
  }
  ok('#2648 update: the backend set to kv is not a Redis choice', val(at([txt('OBJECT_CACHE_L2', 'on'), txt('OBJECT_CACHE_BACKEND', 'kv'), kv]), 'OBJECT_CACHE_L2') === 'off');
  ok('#2648 update: a Redis site turns on from the environment with no OC_KV', val(at([txt('OBJECT_CACHE_L2', 'off'), txt('OBJECT_CACHE_BACKEND', 'redis')], { OBJECT_CACHE_L2: 'on' }), 'OBJECT_CACHE_L2') === 'on');
  const env = at([txt('OBJECT_CACHE_L2', 'off'), kv], { OBJECT_CACHE_L2: 'on' });
  ok('#2648 update: OBJECT_CACHE_L2 in the environment sets the switch and is recorded', val(env, 'OBJECT_CACHE_L2') === 'on' && val(env, OC_L2_RECORD) === 'on', JSON.stringify(env));
  const bare = at([txt('OBJECT_CACHE_L2', 'off')], { OBJECT_CACHE_L2: 'on' });
  ok('#2648 update: on without an OC_KV binding asks for a namespace', bare.needsKv === true && bare.bindings.some((b) => b.type === 'kv_namespace' && b.name === 'OC_KV'), JSON.stringify(bare));

  // an older site: added with on, and its record removed (add wrote `on` with no record before #2648)
  const old = makeCf({ plan: 'paid' });
  await go(['add', '--kind', 'wp', 'blog'], old, { env: { ...baseEnv, OBJECT_CACHE_L2: 'on' } });
  old.scripts.get('blog').bindings = old.scripts.get('blog').bindings.filter((b) => b.name !== OC_L2_RECORD);
  const before = old.writes().length;
  const pre = await go(['preview', 'update', 'blog'], old);
  ok('#2648 preview update says that the update turns L2 off, and writes nothing',
    pre.code === 0 && /turns the persistent object cache off/.test(pre.err) && old.writes().length === before, `${pre.code} ${pre.err}`);
  const up = await go(['update', 'blog'], old);
  const live = old.scripts.get('blog').meta.bindings;
  ok('#2648 worker update turns an older site off, keeps OC_KV, and prints the command that keeps it on',
    up.code === 0 && live.find((b) => b.name === 'OBJECT_CACHE_L2')?.text === 'off' && live.some((b) => b.name === 'OC_KV')
      && /worker update: This update turns the persistent object cache off.*OBJECT_CACHE_L2=on pagefeather worker update blog/.test(up.err), `${up.code} ${up.err}`);
  const gone = await go(['remove', 'blog', '--delete-data', '--confirm', 'blog'], old);
  ok('#2648 worker remove still deletes the namespace of an older site with L2 off', gone.code === 0 && old.kvs.size === 0, `${gone.code} ${gone.err} kvs=${old.kvs.size}`);
  const st = makeCf({ plan: 'paid' });
  await go(['add', '--kind', 'wp', 'blog'], st, { env: { ...baseEnv, OBJECT_CACHE_L2: 'on' } });
  const rec = () => st.scripts.get('blog').meta.bindings.find((b) => b.name === OC_L2_RECORD)?.text;
  ok('#2648 add records OBJECT_CACHE_L2 from the environment', rec() === 'on', rec());

  // added with the default (no namespace), then turned on by update
  const late = makeCf({ plan: 'paid' });
  await go(['add', '--kind', 'wp', 'blog'], late);
  const n = late.writes().length;
  const look = await go(['preview', 'update', 'blog'], late, { env: { ...baseEnv, OBJECT_CACHE_L2: 'on' } });
  ok('#2648 preview update with L2=on lists the namespace to create, and writes nothing',
    look.code === 0 && look.out.includes('pf-sa-blog-oc') && late.writes().length === n && late.kvs.size === 0, `${look.code} ${look.out} ${look.err}`);
  const on = await go(['update', 'blog'], late, { env: { ...baseEnv, OBJECT_CACHE_L2: 'on' } });
  const bound = late.scripts.get('blog').meta.bindings.find((b) => b.name === 'OC_KV');
  ok('#2648 update with L2=on makes the namespace and binds it', on.code === 0 && late.kvs.size === 1 && !!bound?.namespace_id, `${on.code} ${on.err} ${JSON.stringify(bound)}`);
  const del = await go(['remove', 'blog', '--delete-data', '--confirm', 'blog'], late);
  ok('#2648 remove deletes the namespace that update made', del.code === 0 && late.kvs.size === 0, `${del.code} ${del.err} kvs=${late.kvs.size}`);
  const taken = makeCf({ plan: 'paid' });
  await go(['add', '--kind', 'wp', 'blog'], taken);
  taken.kvs.set('OTHER', 'pf-sa-blog-oc');
  const no = await go(['update', 'blog'], taken, { env: { ...baseEnv, OBJECT_CACHE_L2: 'on' } });
  ok('#2648 update does not adopt a namespace of that title, and says what to do',
    no.code !== 0 && /not adopted\. Delete it if it is yours, then run the update again/.test(no.err) && !taken.scripts.get('blog').meta.bindings.some((b) => b.name === 'OC_KV'), `${no.code} ${no.err}`);
  const l2on = { env: { ...baseEnv, OBJECT_CACHE_L2: 'on' } };
  const fails = makeCf({ plan: 'paid' });
  await go(['add', '--kind', 'wp', 'blog'], fails);
  fails.failUpload = true;
  const f1 = await go(['update', 'blog'], fails, l2on);
  ok('#2648 a refused upload deletes the namespace this run made, and says so', f1.code !== 0 && fails.kvs.size === 0 && /deleted KV namespace pf-sa-blog-oc .*Run the update again/.test(f1.err), `${f1.code} ${f1.err} kvs=${fails.kvs.size}`);
  fails.failUpload = false;
  const f2 = await go(['update', 'blog'], fails, l2on);
  ok('#2648 the second run turns L2 on', f2.code === 0 && fails.kvs.size === 1 && fails.scripts.get('blog').meta.bindings.some((b) => b.name === 'OC_KV'), `${f2.code} ${f2.err}`);
  const lost = makeCf({ plan: 'paid' });
  await go(['add', '--kind', 'wp', 'blog'], lost);
  lost.failUpload = 'unknown';
  const unk = await go(['update', 'blog'], lost, l2on);
  ok('#2648 an upload with an unknown result deletes nothing and names the namespace', unk.code !== 0 && lost.kvs.size === 1 && /result is unknown, so KV namespace pf-sa-blog-oc .*stays/.test(unk.err), `${unk.code} ${unk.err} kvs=${lost.kvs.size}`);
  const free = makeCf({ plan: 'free' });
  await go(['add', '--kind', 'wp', 'blog'], free);
  const textOf = (n) => free.scripts.get('blog').meta.bindings.find((b) => b.name === n)?.text;
  const quiet = await go(['update', 'blog'], free, l2on);
  ok('#2648 update on a site with OBJECT_CACHE=off says L2 is not used and names the command', quiet.code === 0 && textOf('OBJECT_CACHE') === 'off' && /OBJECT_CACHE=on OBJECT_CACHE_L2=on pagefeather worker update blog/.test(quiet.err), `${quiet.code} ${quiet.err}`);
  const both = await go(['update', 'blog'], free, { env: { ...l2on.env, OBJECT_CACHE: 'on' } });
  ok('#2648 that command turns the object cache on too', both.code === 0 && textOf('OBJECT_CACHE') === 'on' && textOf('OBJECT_CACHE_L2') === 'on', `${both.code} ${both.err}`);
  const u = await go(['update', 'blog'], st, { env: { ...baseEnv, OBJECT_CACHE_L2: 'off' } });
  ok('#2648 update uploads the new choice and records it', u.code === 0 && rec() === 'off' && st.scripts.get('blog').meta.bindings.find((b) => b.name === 'OBJECT_CACHE_L2')?.text === 'off', `${u.code} ${u.err}`);
  const st2 = makeCf({ plan: 'paid' });
  await go(['add', '--kind', 'wp', 'blog'], st2);
  ok('#2648 add records nothing when the operator set nothing', !st2.scripts.get('blog').meta.bindings.some((b) => b.name === OC_L2_RECORD));
}

// ---- pagefeather#3212: PACK_STORE defaults on for Free or an unknown plan, unchanged on Paid; the environment wins; a bad value is refused before a write
{
  const packOf = (st) => st.scripts.get('blog')?.meta.bindings.find((b) => b.type === 'plain_text' && b.name === 'PACK_STORE')?.text;
  const cases = [
    // [label, plan, env, PACK_STORE, note]
    ['Free', 'free', {}, 'on', /PACK_STORE defaults on \(the pack store lets WooCommerce activate/],
    ['an unknown plan', 'weird', {}, 'on', /PACK_STORE defaults on because the plan could not be read/],
    ['Paid', 'paid', {}, undefined, /PACK_STORE is unchanged \(off\) on Workers Paid/],
    ['Free with PACK_STORE=off in the environment', 'free', { PACK_STORE: 'off' }, 'off', /PACK_STORE=off \(from your environment\)/],
    ['an unknown plan with PACK_STORE=off in the environment', 'weird', { PACK_STORE: 'off' }, 'off', /PACK_STORE=off \(from your environment\)/],
    ['Paid with PACK_STORE=on in the environment', 'paid', { PACK_STORE: 'on' }, 'on', /PACK_STORE=on \(from your environment\)/],
  ];
  for (const [label, plan, extraEnv, want, note] of cases) {
    const st = makeCf({ plan });
    const r = await go(['add', '--kind', 'wp', 'blog'], st, { env: { ...baseEnv, ...extraEnv } });
    ok(`add --kind wp on ${label}: PACK_STORE=${want ?? '(not sent)'}, said in the one notice line`, r.code === 0 && st.scripts.has('blog') && packOf(st) === want && note.test(r.err) && r.err.split('\n').filter((l) => /^worker add: object cache/.test(l)).length === 1,
      `${r.code} ${r.thrown && r.thrown.message} ${r.err} pack=${packOf(st)}`);
  }
  for (const bad of ['maybe', 'ON', '1']) {
    const st = makeCf({ plan: 'free' });
    const r = await go(['add', '--kind', 'wp', 'blog'], st, { env: { ...baseEnv, PACK_STORE: bad } });
    ok(`add --kind wp with PACK_STORE=${bad}: refused (exit 2) before any write, the probe included, the variable named`, r.code === 2 && st.writes().length === 0 && st.scripts.size === 0 && r.err.includes(`PACK_STORE must be on, off or unset, not ${bad}`), `${r.code} ${r.err} ${st.writes().length}`);
  }
  // The text is deploy/lib/pack-store.sh's (pagefeather#3216), word for word; that file is not on this branch, so the exact line is pinned here.
  const exact = makeCf({ plan: 'free' });
  const re = await go(['add', '--kind', 'wp', 'blog'], exact, { env: { ...baseEnv, PACK_STORE: 'maybe' } });
  ok('the refusal line is exactly "PACK_STORE must be on, off or unset, not maybe"', re.err.split('\n').some((l) => l.replace(/^[^:]*: ?/, '') === 'PACK_STORE must be on, off or unset, not maybe' || l === 'PACK_STORE must be on, off or unset, not maybe'), re.err);
  const pv = makeCf({ plan: 'free' });
  const rp = await go(['preview', 'add', '--kind', 'wp', 'blog'], pv, { env: { ...baseEnv, PACK_STORE: 'maybe' } });
  ok('preview add --kind wp with PACK_STORE=maybe is refused too, before any request', rp.code === 2 && pv.calls.length === 0 && /PACK_STORE must be on, off or unset, not maybe/.test(rp.err) && pv.writes().length === 0, `${rp.code} ${rp.err}`);
}

// ---- the admin password goes to a new file (mode 600), never to stdout or stderr
{
  const af = join(work, 'given.admin.json');
  const st = makeCf(); const r = await go(['add', '--kind', 'wp', 'blog', '--admin-file', af], st);
  ok('--admin-file: the path in the JSON is the path given', r.code === 0 && JSON.parse(r.out).admin.passwordFile === af, r.out);
  const eq = makeCf(); const af2 = join(work, 'eq.admin.json'); const r2 = await go(['add', '--kind', 'wp', 'blog', `--admin-file=${af2}`], eq);
  ok('--admin-file=<path> is read too', r2.code === 0 && existsSync(af2));
  ok('the default admin file is ./<name>.admin.json in the current folder (resolved, not made here)', sa.parseArgs(['add', '--kind', 'wp', 'blog']).adminFile === resolve('blog.admin.json'));
  // an existing file: refused, no request at all (so no install call), the file is untouched
  const ex = join(work, 'exists.admin.json'); writeFileSync(ex, 'KEEP');
  const s1 = makeCf(); const r3 = await go(['add', '--kind', 'wp', 'blog', '--admin-file', ex], s1);
  ok('an existing admin file is refused (exit 2): no request, no install call, the file is not changed', r3.code === 2 && s1.calls.length === 0 && r3.installs.length === 0 && readFileSync(ex, 'utf8') === 'KEEP', `${r3.code} ${s1.calls.length} ${r3.err}`);
  // a symlink, dangling or not, is refused and never written through
  const target = join(work, 'link-target'); const ln = join(work, 'link.admin.json'); symlinkSync(target, ln);
  const s2 = makeCf(); const r4 = await go(['add', '--kind', 'wp', 'blog', '--admin-file', ln], s2);
  ok('a symlink as the admin file is refused: nothing written through it, no request', r4.code === 2 && !existsSync(target) && lstatSync(ln).isSymbolicLink() && s2.calls.length === 0, `${r4.code} ${r4.err}`);
  // a path that cannot be created: refused before any change
  const s3 = makeCf(); const r5 = await go(['add', '--kind', 'wp', 'blog', '--admin-file', join(work, 'no-such-dir', 'a.json')], s3);
  ok('an admin file that cannot be created stops the add before any request (exit 2, the reason named)', r5.code === 2 && s3.calls.length === 0 && r5.installs.length === 0 && /could not be created/.test(r5.err), `${r5.code} ${s3.calls.length} ${r5.err}`);
  // Failure before the install removes the unused file. An uncertain install keeps it.
  const bf = join(work, 'refused.admin.json'); const s4 = makeCf(); s4.buckets.add('pf-sa-blog-media');
  const r6 = await go(['add', '--kind', 'wp', 'blog', '--admin-file', bf], s4);
  ok('add refused at the bucket check: the admin file it made is removed', r6.code === 2 && !existsSync(bf), `${r6.code}`);
  const ff = join(work, 'failed-install.admin.json'); const s5 = makeCf();
  let sentPassword;
  const r7 = await go(['add', '--kind', 'wp', 'blog', '--admin-file', ff], s5, { extra: {
    install: async ({ adminPassword }) => { sentPassword = adminPassword; throw new Error('lost install response'); },
  } });
  ok('an uncertain install keeps the password file without printing the password', r7.thrown && typeof sentPassword === 'string'
    && existsSync(ff) && JSON.parse(readFileSync(ff, 'utf8')).password === sentPassword
    && r7.err.includes(ff) && ![r7.out, r7.err, r7.thrown.message].some((line) => line.includes(sentPassword)));
}
// pagefeather#4024: the object cache warning from the install step is shown, in the JSON and in the text
{
  const WARN = 'WordPress is installed, but old object cache entries could not be dropped. You do not need to do anything: the old entries expire on their own in at most 24 hours.';
  const withInstall = (result) => ({ extra: { install: async () => result } });
  const j = await go(['add', '--kind', 'wp', 'blog'], makeCf(), withInstall({ installed: true, already: false, cacheNotDropped: true }));
  const t = await go(['add', '--kind', 'wp', 'blog'], makeCf(), { extra: { ...withInstall({ installed: true, already: false, cacheNotDropped: true }).extra, json: false } });
  const clean = await go(['add', '--kind', 'wp', 'blog'], makeCf(), withInstall({ installed: true, already: false }));
  const why = await go(['add', '--kind', 'wp', 'blog'], makeCf(), withInstall({ installed: true, already: false, cacheNotDropped: true, cacheNotDroppedReason: 'the site refused the token' }));
  const whole = `${WARN} The last try got no install answer: the site refused the token.`;
  ok('4030 worker add: the refusal is shown next to the warning, on stderr and in the report', why.code === 0 && JSON.parse(why.out).cacheWarning === whole && why.err.includes(whole), `${why.code} ${why.out} ${why.err}`);
  ok('4024 worker add: the install warning is one stderr line and a field of the report', j.code === 0 && JSON.parse(j.out).cacheWarning === WARN && j.err.split(WARN).length === 2 && t.out.includes(`cacheWarning: ${WARN}`) && !`${clean.out}${clean.err}`.includes('old object cache'), `${j.code} ${t.out} ${j.err}`);
}

// the mark is repaired when the upload did not keep it, and a mark that cannot be set is an error that names the Worker
{
  const st = makeCf({ dropTags: true }); const r = await go(['add', '--kind', 'wp', 'blog'], st);
  ok('add: an upload that dropped the tag is repaired by a settings PATCH and read back', r.code === 0 && st.scripts.get('blog').tags.includes(sa.TAG), `${r.code} ${r.thrown && r.thrown.message}`);
  const s2 = makeCf({ dropTags: true, tagStuck: true }); const r2 = await go(['add', '--kind', 'wp', 'blog'], s2);
  ok('add: a mark that never reads back fails loudly and names the Worker (no silent success)', r2.thrown && /WITHOUT it/.test(r2.thrown.message) && /blog/.test(r2.thrown.message), `${r2.code} ${r2.thrown && r2.thrown.message}`);
}
// kind wp with no bundle: refused by name, nothing made
{
  const st = makeCf(); const r = await go(['add', '--kind', 'wp', 'blog'], st, { extra: { loadBundle: undefined } });
  ok('add --kind wp from a clone with a placeholder pin: refused with the local bundle hint, no writes', r.code === 2 && /placeholder/.test(r.err) && /BDOSQL_BUNDLE_DIR/.test(r.err) && st.writes().length === 0, `${r.code} ${r.err}`);
}

// an R2 bucket of that name that exists is never adopted
{
  const st = makeCf(); st.buckets.add('pf-sa-blog-media');
  const r = await go(['add', '--kind', 'wp', 'blog'], st);
  ok('add with a bucket pf-sa-blog-media that already exists: refused, no script made (never adopted)', r.code === 2 && st.scripts.size === 0 && /not adopted/.test(r.err), `${r.code} ${r.err}`);
}

// the same for --kind wp (pagefeather#2564: it makes the OC_KV namespace too)
{
  const st = makeCf(); st.kvs.set('8'.padStart(32, '0'), 'pf-sa-blog-oc');
  const r = await go(['add', '--kind', 'wp', 'blog'], st, { env: { ...baseEnv, OBJECT_CACHE_L2: 'on' } });
  ok('add --kind wp with a KV namespace pf-sa-blog-oc that already exists: refused, no script, not adopted', r.code === 2 && !st.scripts.has('blog') && /not adopted/.test(r.err), `${r.code} ${r.err}`);
}

// a KV namespace of that name that exists is never adopted (approach A)
{
  const st = makeCf(); st.kvs.set('9'.padStart(32, '0'), 'pf-sa-mystore-oc');
  const r = await go(['add', '--kind', 'a', 'mystore', '--hyperdrive', HD, '--placement', 'none'], st);
  ok('add --kind a with a KV namespace pf-sa-mystore-oc that already exists: refused, no script, not adopted', r.code === 2 && !st.scripts.has('mystore') && /not adopted/.test(r.err), `${r.code} ${r.err}`);
}

// The Free alternative printed by site add must itself parse as SQLite.
{
  const { siteMain } = await imp('deploy/provision/site-command.mjs');
  const free = makeCf({ plan: 'free' });
  const result = await go(['add', 'free-demo', '--edge', 'cloudflare', '--db', 'mysql', '--attach', HD,
    '--placement', 'none', '--json'], free, {
    main: (args, env, io) => siteMain(args, env, io, {
      load: () => (argv, vars, streams) => sa.main(argv, vars, { ...io, ...streams }),
    }),
  });
  const body = jp(result.out, 'Free site add');
  const suggestion = body.error?.message.match(/On Workers Free use:\s+pagefeather site (.+?)\s+\(/)?.[1];
  let parsed;
  if (suggestion) {
    const { parseSite, toLegacy } = await imp('deploy/provision/grammar.mjs');
    try {
      const request = parseSite(suggestion.split(/\s+/));
      const legacy = toLegacy({ ...request, edge: request.shell.edge ?? 'cloudflare' });
      parsed = sa.parseArgs(legacy.argv);
    } catch (error) { parsed = { error: error.message }; }
  }
  ok('Free MySQL refusal gives a runnable site add for the same name with SQLite',
    result.code === 2 && body.code === 2 && result.err.includes('pagefeather site ' + suggestion)
      && parsed?.name === 'free-demo' && parsed.kind === 'wp' && !parsed.hyperdrive && !parsed.planetscale
      && free.scripts.size === 0, result.err);
}

// ---- P1 to P3: the Free refusal of kind a comes before any create
{
  const free = makeCf({ plan: 'free' });
  const r = await go(['add', '--kind', 'a', 'mystore', '--hyperdrive', HD, '--placement', 'aws:us-east-1'], free);
  ok('Free account: exit 2 with the Free text and the b-dosql way out', r.code === 2 && /this account is on Workers Free/.test(r.err) && /worker add --kind wp/.test(r.err), r.err);
  const w = free.writes();
  ok('Free account: the only write is the probe upload; no bucket, no KV namespace, no script, no delete', w.length === 1 && /PUT .*pf-plancheck-/.test(w[0]) && free.scripts.size === 0 && free.buckets.size === 0 && free.kvs.size === 0, w.join(' | '));
  const line = /^plan check \(#2197\): is this account on Workers Paid\? One probe upload, pf-plancheck-[0-9a-f]{12}\. Workers Free refuses it; on Workers Paid it is made and deleted at once\.$/m;
  ok('the plan check line says the probe is made and deleted on Workers Paid only (pagefeather#4672)', line.test(`${r.out}\n${r.err}`), `${r.out}\n${r.err}`);
  const weird = makeCf({ plan: 'weird' });
  const r2 = await go(['add', '--kind', 'a', 'mystore', '--hyperdrive', HD, '--placement', 'aws:us-east-1'], weird);
  ok('an answer that is neither Free nor Paid fails closed: it throws (exit 1), makes nothing', r2.thrown && /could not tell Free from Paid/.test(r2.thrown.message) && weird.buckets.size === 0 && weird.kvs.size === 0 && ![...weird.scripts.keys()].includes('mystore'), `${r2.code} ${r2.thrown && r2.thrown.message}`);
  ok('an unreadable answer: the probe delete is still issued', weird.calls.some((c) => /^DELETE .*pf-plancheck-/.test(c)));
  const paid = makeCf(); const tf = join(work, 'a.token');
  const r3 = await go(['add', '--kind', 'a', 'mystore', '--hyperdrive', HD, '--placement', 'aws:us-east-1', '--token-file', tf], paid);
  const firstWrite = paid.writes()[0];
  ok('Paid account: the probe upload is the FIRST write of the command (before the bucket, the KV namespace, the script)', /PUT .*pf-plancheck-/.test(firstWrite), firstWrite);
  ok('Paid account: the probe is deleted and read back 404 (no pf-plancheck- Worker is left)', ![...paid.scripts.keys()].some((k) => k.startsWith('pf-plancheck-')) && paid.calls.some((c) => /^DELETE .*pf-plancheck-/.test(c)));
  const s = paid.scripts.get('mystore');
  ok('#2285 add --kind a: the script PUT carries the Workers Cache config (cache_options on, Pages cached, the gateway not)', (({ meta }) => meta && meta.cache_options && meta.cache_options.enabled === true && meta.exports && meta.exports.Pages.cache.enabled === true && meta.exports.default.cache.enabled === false)(s), JSON.stringify(s && s.meta && { c: s.meta.cache_options, e: s.meta.exports }));
  ok('add --kind a: exit 0, marked, hyperdrive binding, cpu_ms limit, placement, KV pf-sa-mystore-oc', r3.code === 0 && s && s.tags.includes(sa.TAG) && s.meta.bindings.some((b) => b.type === 'hyperdrive' && b.id === HD) && s.meta.limits.cpu_ms === 30000 && s.meta.placement.region === 'aws:us-east-1' && [...paid.kvs.values()].includes('pf-sa-mystore-oc') && !s.meta.migrations, `${r3.code} ${r3.thrown && r3.thrown.message}`);
  const stuck = makeCf({ probeDeleteFail: true }); const r4 = await go(['add', '--kind', 'a', 'mystore', '--hyperdrive', HD, '--placement', 'none'], stuck);
  ok('a probe that cannot be deleted stops add and names the probe Worker for a hand delete', r4.thrown && /could NOT be deleted/.test(r4.thrown.message) && /pf-plancheck-[0-9a-f]{12}/.test(r4.thrown.message) && stuck.buckets.size === 0, `${r4.thrown && r4.thrown.message}`);
}

// ---- R1: remove and update act only on a marked Worker, read at that moment
{
  const st = makeCf(); seed(st, 'blog', [], WP);
  const r = await go(['remove', 'blog', '--delete-data', '--confirm', 'blog'], st);
  ok('remove of an UNMARKED Worker of that name: exit 2, zero DELETE calls, the Worker stays', r.code === 2 && deletes(st).length === 0 && st.scripts.has('blog'), `${r.code} ${deletes(st)}`);
  const none = makeCf(); const r0 = await go(['remove', 'blog', '--delete-data', '--confirm', 'blog'], none);
  ok('remove of a name that is not on the account: exit 2, zero DELETE calls', r0.code === 2 && deletes(none).length === 0);
  const flaky = makeCf({ tagsFail: true }); seed(flaky, 'blog', [sa.TAG], WP);
  const rf = await go(['remove', 'blog', '--delete-data', '--confirm', 'blog'], flaky);
  ok('remove when the tags cannot be read: refused, zero DELETE calls', rf.code === 2 && deletes(flaky).length === 0, `${rf.code} ${rf.err}`);
  const race = makeCf({ untag: { name: 'blog', afterReads: 1 } }); seed(race, 'blog', [sa.TAG], WP); race.buckets.add('pf-sa-blog-media');
  const rr = await go(['remove', 'blog', '--delete-data', '--confirm', 'blog'], race);
  ok('remove: the mark is read AGAIN right before the delete (a mark that vanished in between stops it)', rr.code === 2 && deletes(race).length === 0 && race.scripts.has('blog'), `${rr.code} ${rr.err} ${deletes(race)}`);
  const good = makeCf(); seed(good, 'blog', [sa.TAG], WP); good.buckets.add('pf-sa-blog-media');
  const rg = await go(['remove', 'blog', '--delete-data', '--confirm', 'blog'], good);
  const firstDel = good.calls.findIndex((c) => c.startsWith('DELETE '));
  const lastTagBefore = good.calls.map((c, i) => [c, i]).filter(([c, i]) => i < firstDel && c.endsWith('/blog/settings')).length;
  ok('remove of a marked Worker: tags read BEFORE the first DELETE, exit 0, Worker and bucket gone', rg.code === 0 && lastTagBefore >= 1 && !good.scripts.has('blog') && !good.buckets.has('pf-sa-blog-media'), `${rg.code} ${rg.err} ${rg.thrown && rg.thrown.message}`);
  ok('remove --delete-data of b-dosql sends a plain DELETE, never force (measured: it succeeds unforced when the class is unshared)', good.calls.some((c) => c === `DELETE /accounts/${ACCT}/workers/scripts/blog`) && !good.calls.some((c) => c.includes('force')));
  const sh = makeCf({ doShared: ['blog'] }); seed(sh, 'blog', [sa.TAG], WP); sh.buckets.add('pf-sa-blog-media');
  const rsh = await go(['remove', 'blog', '--delete-data', '--confirm', 'blog'], sh);
  ok('a DELETE answered 403 code 10064 (another Worker binds the Durable Object class): refused naming the sharing, never forced, nothing deleted', rsh.code === 2 && /10064/.test(rsh.err) && /another Worker binds/.test(rsh.err) && sh.scripts.has('blog') && sh.buckets.has('pf-sa-blog-media') && !sh.calls.some((c) => c.includes('force')) && deletes(sh).length === 1, `${rsh.code} ${rsh.err} ${deletes(sh)}`);
  const u = makeCf(); seed(u, 'blog', [], WP);
  const ru = await go(['update', 'blog'], u);
  ok('update of an UNMARKED Worker: exit 2, zero writes', ru.code === 2 && u.writes().length === 0, `${ru.code} ${u.writes()}`);
  const ur = makeCf({ untag: { name: 'blog', afterReads: 1 } }); seed(ur, 'blog', [sa.TAG], WP);
  const rur = await go(['update', 'blog'], ur);
  ok('update: the mark is read again right before the upload', rur.code === 2 && ur.writes().length === 0, `${rur.code} ${ur.writes()}`);
}

// #2255: update must restore an ownership mark dropped by the upload.
{
  const repair = makeCf({ dropTags: true });
  seed(repair, 'blog', [sa.TAG], WP);
  const result = await go(['update', 'blog'], repair);
  ok('update repairs the missing ownership mark and preserves the page cache exports',
    result.code === 0 && repair.scripts.get('blog').tags.includes(sa.TAG)
      && repair.patches?.length === 1 && repair.patches[0].settings.exports?.Pages?.cache?.enabled === true);

  const failed = makeCf({ dropTags: true, failTagRepair: true });
  seed(failed, 'blog', [sa.TAG], WP);
  const refused = await go(['update', 'blog'], failed);
  ok('update reports a refused tag repair as an error',
    /tagWorker.*uploaded WITHOUT/.test(refused.thrown?.message || '') && !failed.scripts.get('blog').tags.includes(sa.TAG));
}

// The removal report remains usable after the Worker and its bindings disappear.
{
  const cf = makeCf();
  seed(cf, 'blog', [sa.TAG], WP);
  cf.buckets.add('pf-sa-blog-media');
  seed(cf, 'other', [], [{ type: 'r2_bucket', name: 'MEDIA', bucket_name: 'pf-sa-blog-media' }]);
  const report = join(work, 'removal.json');
  const removed = await go(['remove', 'blog', '--delete-data', '--confirm', 'blog', '--report', report], cf);
  ok('remove reports partial progress with a saved read-only follow-up',
    removed.code === 3 && existsSync(report) && removed.err.includes('worker remove-status blog') && !cf.scripts.has('blog'));
  const before = cf.writes().length;
  const inspected = await go(['remove-status', 'blog', '--report', report], cf);
  const status = inspected.out ? JSON.parse(inspected.out) : {};
  ok('remove-status proves the Worker is absent and reports the resource still bound elsewhere without writing',
    inspected.code === 3 && status.worker === 'absent' && status.resources?.[0]?.state === 'present' &&
    status.resources[0].sharing === 'shared' && cf.writes().length === before);
  cf.buckets.delete('pf-sa-blog-media');
  const complete = await go(['remove-status', 'blog', '--report', report], cf);
  ok('remove-status reports success once the recorded resource is confirmed absent',
    complete.code === 0 && JSON.parse(complete.out).resources[0].state === 'absent');
}

// remove-status refuses a report that is not exactly the one this account and name made (pagefeather#2929)
{
  const cf = makeCf();
  seed(cf, 'blog', [sa.TAG], WP);
  const good = { version: 1, account: ACCT, name: 'blog', kind: 'wp', resources: [{ part: 'R2 bucket', id: 'pf-sa-blog-media', retained: false }] };
  const bads = {
    'another account': { ...good, account: 'f'.repeat(32) },
    'another name': { ...good, name: 'other' },
    'a bad id': { ...good, resources: [{ part: 'R2 bucket', id: '../x', retained: false }] },
    'an upper case id': { ...good, resources: [{ part: 'R2 bucket', id: 'Bad', retained: false }] },
    'more than two resources': { ...good, resources: [good.resources[0], { part: 'KV namespace', id: '1'.padStart(32, '0'), retained: false }, { part: 'KV namespace', id: '2'.padStart(32, '0'), retained: false }] },
    'an unknown part': { ...good, resources: [{ part: 'D1 database', id: 'pf-sa-blog-media', retained: false }] },
    'a non boolean retained': { ...good, resources: [{ part: 'R2 bucket', id: 'pf-sa-blog-media', retained: 'no' }] },
    'a wrong kind': { ...good, kind: 'x' },
    // pagefeather#4682: a KV id that is not 32 hex can only come from a report that was edited by hand.
    'a short KV id': { ...good, resources: [{ part: 'KV namespace', id: 'aa', retained: false }] },
    'a KV id of 32 characters that are not hex': { ...good, resources: [{ part: 'KV namespace', id: 'z'.repeat(32), retained: false }] },
    'a good bucket and then a bad KV id': { ...good, resources: [{ part: 'R2 bucket', id: 'pf-sa-blog-media', retained: false }, { part: 'KV namespace', id: 'aa', retained: false }] },
    'a bad KV id and then a good bucket': { ...good, resources: [{ part: 'KV namespace', id: 'aa', retained: false }, { part: 'R2 bucket', id: 'pf-sa-blog-media', retained: false }] },
  };
  const put = (name, obj) => { const f = join(work, `rs-${name.replaceAll(' ', '-')}.json`); writeFileSync(f, JSON.stringify(obj), { mode: 0o600 }); return f; };
  const partial = join(work, 'rs-partial.json'); writeFileSync(partial, '{', { mode: 0o600 });
  const damaged = await go(['remove-status', 'blog', '--report', partial], cf);
  ok('a damaged removal report is refused with no pointer to the record section of the guide (#4350)',
    damaged.code === 2 && /rs-partial\.json is empty or not valid JSON/.test(damaged.err) && !/docs\/guide/.test(damaged.err), damaged.err);
  const control = await go(['remove-status', 'blog', '--report', put('good', good)], cf);
  ok('remove-status accepts a well formed report (the control: the guard can say yes)', control.code !== 2 && !!control.out, `${control.code} ${control.err}`);
  const kvId = '1'.padStart(32, '0');
  const kvGood = await go(['remove-status', 'blog', '--report', put('kv', { ...good, resources: [{ part: 'KV namespace', id: kvId, retained: false }] })], cf);
  ok('#4682 control: remove-status accepts a report with a 32 hex KV id and reads that namespace', kvGood.code === 3 && JSON.parse(kvGood.out).resources[0].id === kvId && cf.calls.includes(`GET /accounts/${ACCT}/storage/kv/namespaces/${kvId}`), `${kvGood.code} ${kvGood.err}`);
  for (const [why2, obj] of Object.entries(bads)) {
    const before = cf.calls.length;
    const r = await go(['remove-status', 'blog', '--report', put(why2, obj)], cf);
    ok(`remove-status refuses a report with ${why2} (exit 2, no request)`, r.code === 2 && /invalid or belongs to another/.test(r.err) && cf.calls.length === before, `${r.code} ${r.err}`);
  }
}

// pagefeather#4670: the database text follows the state of the Worker. Kind a keeps its database in every state.
{
  const states = {
    present: { make: () => { const cf = makeCf(); seed(cf, 'blog', [sa.TAG], WP); return cf; }, code: 3, wp: 'attached to the Worker' },
    absent: { make: () => makeCf(), code: 0, wp: 'deleted with the Worker' },
    unverified: { make: () => { const cf = makeCf({ tagsFail: true }); seed(cf, 'blog', [sa.TAG], WP); return cf; }, code: 3, wp: 'unverified' },
  };
  for (const [state, { make, code, wp }] of Object.entries(states)) {
    for (const [kind, database] of [['wp', wp], ['a', 'retained']]) {
      const report = join(work, `rs-db-${kind}-${state}.json`);
      writeFileSync(report, JSON.stringify({ version: 1, account: ACCT, name: 'blog', kind, resources: [{ part: 'R2 bucket', id: 'pf-sa-blog-media', retained: false }] }), { mode: 0o600 });
      const r = await go(['remove-status', 'blog', '--report', report], make());
      const got = r.out ? JSON.parse(r.out) : {};
      ok(`remove-status database text, kind ${kind}, Worker ${state}: "${database}", exit ${code} (pagefeather#4670)`,
        got.worker === state && got.database === database && r.code === code, `${r.code} ${got.worker} ${got.database} ${r.err}`);
    }
  }
}

// ---- R4: a b-dosql remove without --delete-data refuses and names the flag
{
  const st = makeCf(); seed(st, 'blog', [sa.TAG], WP); st.buckets.add('pf-sa-blog-media');
  const r = await go(['remove', 'blog'], st);
  ok('remove of b-dosql without --delete-data: exit 2, names --delete-data, zero DELETE, the Worker stays', r.code === 2 && /--delete-data/.test(r.err) && deletes(st).length === 0 && st.scripts.has('blog'), `${r.code} ${r.err}`);
  // F1: a Worker with the PhpRuntime class AND a Hyperdrive binding is neither kind add makes: refused, never read as approach A
  const both = [...WP, { type: 'hyperdrive', name: 'HD2', id: HD }];
  for (const args of [['remove', 'blog'], ['remove', 'blog', '--delete-data', '--confirm', 'blog'], ['update', 'blog']]) {
    const b = makeCf(); seed(b, 'blog', [sa.TAG], both); b.buckets.add('pf-sa-blog-media');
    const rb = await go(args, b);
    ok(`${args.join(' ')} of a Worker with the PhpRuntime class and a Hyperdrive binding: exit 2, zero DELETE, zero writes`, rb.code === 2 && deletes(b).length === 0 && b.writes().length === 0 && b.scripts.has('blog'), `${rb.code} ${rb.err} ${b.writes()}`);
  }
  ok('the usage text says it', /--delete-data/.test(sa.USAGE) && /database is inside the Worker/.test(sa.USAGE));
}

// ---- R3, R7: what remove deletes besides the Worker is proven first, and what stays is reported with its id and exit 3
{
  const st = makeCf(); seed(st, 'blog', [sa.TAG], WP); st.buckets.add('pf-sa-blog-media'); seed(st, 'other', [], [{ type: 'r2_bucket', name: 'X', bucket_name: 'pf-sa-blog-media' }]);
  const r = await go(['remove', 'blog', '--delete-data', '--confirm', 'blog'], st);
  ok('a bucket another script binds is kept, reported with its name, exit 3 (the Worker is still deleted)', r.code === 3 && st.buckets.has('pf-sa-blog-media') && !st.scripts.has('blog') && /LEFT BEHIND: R2 bucket pf-sa-blog-media.*by hand, in a folder with no Wrangler configuration file .*empty the bucket pf-sa-blog-media .*Empty Bucket.*then run: CLOUDFLARE_ACCOUNT_ID=\S+ wrangler r2 bucket delete pf-sa-blog-media/.test(r.err), `${r.code} ${r.err}`);
  const odd = makeCf(); seed(odd, 'blog', [sa.TAG], [WP[0], { type: 'r2_bucket', name: 'MEDIA', bucket_name: 'someone-elses-bucket' }]); odd.buckets.add('someone-elses-bucket');
  const ro = await go(['remove', 'blog', '--delete-data', '--confirm', 'blog'], odd);
  ok('a bucket that is not the one pagefeather made for this name is never deleted (not built from the argument either)', ro.code === 3 && odd.buckets.has('someone-elses-bucket') && !deletes(odd).some((c) => c.includes('someone-elses-bucket')), `${ro.code} ${ro.err}`);
  const kvA = '1'.padStart(32, '0');
  const kt = makeCf(); seed(kt, 'mystore', [sa.TAG], A); kt.kvs.set(kvA, 'someone-elses-cache');
  const rk = await go(['remove', 'mystore'], kt);
  ok('a KV namespace whose title is not the one made for this site is kept, reported, exit 3 (R3 title proof)', rk.code === 3 && kt.kvs.has(kvA) && !deletes(kt).some((c) => c.includes('/storage/kv/')) && /LEFT BEHIND: KV namespace/.test(rk.err), `${rk.code} ${rk.err}`);
  const ru = makeCf({ unreadable: ['other'] }); seed(ru, 'blog', [sa.TAG], WP); ru.buckets.add('pf-sa-blog-media'); seed(ru, 'other', [], []);
  const rru = await go(['remove', 'blog', '--delete-data', '--confirm', 'blog'], ru);
  ok('another script whose bindings cannot be read counts as sharing: exit 2, nothing deleted (R3, pagefeather#4602)', rru.code === 2 && ru.buckets.has('pf-sa-blog-media') && ru.scripts.has('blog') && deletes(ru).length === 0 && /could not be read/.test(rru.err), `${rru.code} ${rru.err}`);
  const missing = makeCf({ delete404: true });
  seed(missing, 'blog', [sa.TAG], [...WP, A[2]]);
  missing.buckets.add('pf-sa-blog-media');
  missing.kvs.set(kvA, 'pf-sa-blog-oc');
  const rm = await go(['remove', 'blog', '--delete-data', '--confirm', 'blog'], missing);
  ok('a Worker DELETE 404 stops with exit 3 and sends no data DELETE', (rm.thrown?.exitCode ?? rm.code) === 3 && deletes(missing).length === 1 && missing.buckets.has('pf-sa-blog-media') && missing.kvs.has(kvA) && !rm.out.includes('database went with it'), JSON.stringify(deletes(missing)));
  const stuck = makeCf({ deleteStuck: true }); seed(stuck, 'blog', [sa.TAG], WP);
  const rs = await go(['remove', 'blog', '--delete-data', '--confirm', 'blog'], stuck);
  ok('a Worker that does not read back gone: an error with exit code 3, and no data delete', rs.thrown && rs.thrown.exitCode === 3 && /did not read back gone/.test(rs.thrown.message) && deletes(stuck).length === 1, `${rs.code} ${rs.thrown && rs.thrown.message}`);
  const a = makeCf(); seed(a, 'mystore', [sa.TAG], A); a.buckets.add('pf-sa-mystore-media'); a.kvs.set('1'.padStart(32, '0'), 'pf-sa-mystore-oc');
  const ra = await go(['remove', 'mystore'], a);
  ok('remove of approach A: Worker and KV cache deleted, media bucket kept by design, exit 0, the database is named as untouched', ra.code === 0 && !a.scripts.has('mystore') && a.kvs.size === 0 && a.buckets.has('pf-sa-mystore-media') && /Hyperdrive config and the MySQL database/.test(ra.err), `${ra.code} ${ra.err}`);
  const explainsRetention = text => text.includes('PlanetScale database keeps billing') &&
    text.includes('Hyperdrive ID ' + HD) && text.includes('ownership') && text.includes('shared') &&
    text.includes('wrangler hyperdrive delete') && text.includes('404') && text.includes('pscale database delete') && everyCommandNamesTheAccount(text) &&
    text.includes('pscale database show') && text.includes('not found') && !text.includes('--force');
  ok('MySQL removal reports retained costs and manual cleanup without deleting provider data',
    explainsRetention(ra.err) && !a.calls.some(c => c.includes('/hyperdrive/')), ra.err);
  for (const keep of [false, true]) {
    const cf = makeCf();
    seed(cf, 'mystore', [sa.TAG], A);
    cf.buckets.add('pf-sa-mystore-media');
    cf.kvs.set('1'.padStart(32, '0'), 'pf-sa-mystore-oc');
    const out = [], err = [];
    const flags = keep ? ['--keep-data'] : ['--delete-data', '--confirm', 'mystore'];
    const original = globalThis.fetch;
    let code;
    try {
      globalThis.fetch = cf.fetchImpl;
      code = await shell.run(['site', 'remove', 'mystore', '--edge', 'cloudflare', '--state', work, '--json', ...flags],
        { ...baseEnv, DELETE_DATABASE: 'mystore', PSCALE_ORG: 'private-org', PS_DB_NAME: 'private-db' },
        { out: s => out.push(s), err: s => err.push(s) });
    } finally { globalThis.fetch = original; }
    const body = JSON.parse(out.join(''));
    const message = keep ? body.result?.output.join(' ') : body.error?.message;
    ok('site remove reports billing and manual checks in the JSON envelope for ' + flags[0],
      code === (keep ? 0 : 2) && explainsRetention(message || '') &&
      (keep || message.includes('site remove mystore --keep-data')) &&
      !/private-org|private-db|pscale database delete mystore/.test(out.join('') + err.join('')) &&
      cf.buckets.size === 1 && (keep ? deletes(cf).length === 2 && !cf.scripts.size && !cf.kvs.size : !cf.writes().length) &&
      !cf.calls.some(c => c.includes('/hyperdrive/')), err.join(''));
  }
  // pagefeather#4363: the binding named HYPERDRIVE is reported; every other Hyperdrive binding is retained too.
  const shared = makeCf();
  seed(shared, 'mystore', [sa.TAG], [...A, { type: 'hyperdrive', name: 'OTHER', id: HD }]);
  const repeated = await go(['remove', 'mystore', '--delete-data', '--confirm', 'mystore'], shared);
  ok('another binding uses the same config (#4526)', repeated.code === 2 && !shared.writes().length
    && repeated.err.includes('uses the same config') && !repeated.err.includes('retained too'), repeated.err);
  const mixed = makeCf();
  seed(mixed, 'mystore', [sa.TAG], [...A, { type: 'hyperdrive', name: 'SHARED', id: HD },
    { type: 'hyperdrive', name: 'OTHER', id: 'e'.repeat(32) }]);
  const both = await go(['remove', 'mystore', '--delete-data', '--confirm', 'mystore'], mixed);
  ok('shared and distinct Hyperdrive bindings get both warnings (#4526)', both.code === 2 && !mixed.writes().length
    && both.err.includes('uses the same config') && /1 other Hyperdrive binding\(s\).*retained too/.test(both.err)
    && both.err.includes('steps below are for the binding named HYPERDRIVE only'), both.err);
  const second = makeCf(); seed(second, 'mystore', [sa.TAG], [...A, { type: 'hyperdrive', name: 'OTHER', id: 'e'.repeat(32) }]);
  const two = await go(['remove', 'mystore', '--delete-data', '--confirm', 'mystore'], second);
  ok('a second Hyperdrive binding: the ID of HYPERDRIVE is reported and the other binding is named as retained',
    two.code === 2 && !second.writes().length && explainsRetention(two.err) && /1 other Hyperdrive binding\(s\).*retained too/.test(two.err) &&
    !two.err.includes('e'.repeat(32)) && !/does not identify/.test(two.err), two.err);
  ok('one Hyperdrive binding: no line about other bindings', !/other Hyperdrive binding/.test(ra.err), ra.err);
  for (const bad of [[{ type: 'hyperdrive', name: 'HYPERDRIVE', id: 'unsafe-origin' }],
    [{ type: 'hyperdrive', name: 'OTHER', id: HD }, ...A.slice(1)]]) {
    const cf = makeCf();
    seed(cf, 'mystore', [sa.TAG], bad);
    const result = await go(['remove', 'mystore', '--delete-data', '--confirm', 'mystore'], cf);
    ok('ambiguous bindings give no deletion target', result.code === 2 && !cf.writes().length &&
      /keeps billing/.test(result.err) && !result.err.includes(HD) && !result.err.includes('unsafe-origin') &&
      !result.err.includes('hyperdrive delete'), result.err);
  }
  const a2 = makeCf(); seed(a2, 'mystore', [sa.TAG], A);
  const ra2 = await go(['remove', 'mystore', '--delete-data', '--confirm', 'mystore'], a2);
  ok('remove --delete-data of approach A is refused before any delete (the database is not this command\'s)', ra2.code === 2 && deletes(a2).length === 0);
}

// ---- approach A page cache
{
  const st = makeCf({ dropTags: true });
  const add = await go(['add', '--kind', 'a', 'mystore', '--hyperdrive', HD, '--placement', 'none'], st);
  const metadata = st.scripts.get('mystore')?.meta;
  const exports = {
    default: { type: 'worker', cache: { enabled: false } },
    Pages: { type: 'worker', cache: { enabled: true } },
  };
  ok('approach A add enables the cache only on Pages', add.code === 0 && metadata?.cache_options?.enabled === true
    && JSON.stringify(metadata.exports) === JSON.stringify(exports), add.err);
  ok('the mark repair sends the Pages exports back', JSON.stringify(st.patches?.[0]?.settings.exports) === JSON.stringify(exports));
  const update = await go(['update', 'mystore', '--placement', 'none'], st);
  const updated = st.scripts.get('mystore')?.meta;
  ok('approach A update keeps the Pages cache enabled', update.code === 0 && updated?.cache_options?.enabled === true
    && JSON.stringify(updated.exports) === JSON.stringify(exports), update.err);
}

// ---- update
{
  const st = makeCf(); seed(st, 'blog', [sa.TAG], WP);
  const r = await go(['update', 'blog'], st);
  const s = st.scripts.get('blog');
  ok('#2285 update (b-dosql): the cache config is sent again, an upload replaces the script', (({ meta }) => meta && meta.cache_options && meta.cache_options.enabled === true && meta.exports && meta.exports.Pages.cache.enabled === true && meta.exports.default.cache.enabled === false)(s), JSON.stringify(s.meta.exports));
  ok('update of a marked b-dosql Worker: keep_bindings secret_text, no secret text sent, no migrations, the mark kept', r.code === 0 && s.meta.keep_bindings[0] === 'secret_text' && !s.meta.bindings.some((b) => b.type === 'secret_text') && !s.meta.migrations && s.tags.includes(sa.TAG), `${r.code} ${r.thrown && r.thrown.message}`);
  const a = makeCf(); seed(a, 'mystore', [sa.TAG], A);
  const ra = await go(['update', 'mystore'], a);
  ok('update of an approach A Worker without --placement is refused before any write', ra.code === 2 && a.writes().length === 0 && /--placement/.test(ra.err));
}

// ---- R5
{
  const st = makeCf(); const r = await go(['add', '--kind', 'wp', 'blog'], st, { env: { ...baseEnv, ACCOUNT_ID: 'b'.repeat(32) } });
  ok('CLOUDFLARE_ACCOUNT_ID and ACCOUNT_ID that differ: refused, zero requests', r.code === 2 && st.calls.length === 0 && /ONE account/.test(r.err), `${r.code} ${r.err}`);
  const st2 = makeCf(); const r2 = await go(['add', '--kind', 'wp', 'blog'], st2, { env: { ...baseEnv, ACCOUNT_ID: ACCT } });
  ok('the same id in both is accepted (the control)', r2.code === 0, `${r2.code} ${r2.err}`);
}

// ---- list reads the mark only (R8)
{
  const st = makeCf(); seed(st, 'blog', [sa.TAG], WP); seed(st, 'mystore', [sa.TAG], A); seed(st, 'mine-not', [], []); seed(st, 'prefix-lookalike', ['other'], []);
  const r = await go(['list'], st);
  ok('list prints the marked Workers with their kind, never an unmarked one', r.code === 0 && r.out.split('\n').sort().join('|') === 'blog\twp|mystore\ta', r.out);
  ok('list prints the denominator', /4 Worker\(s\) on the account, 2 carry the pagefeather-standalone mark/.test(r.err), r.err);
  const empty = await go(['list'], makeCf());
  ok('list can report a genuinely empty inventory', empty.code === 0 && empty.out === '' && /0 Worker/.test(empty.err));
  const optional = makeCf({ tagsNull: ['untagged'], tagsMissing: ['omitted'] });
  seed(optional, 'blog', [sa.TAG], WP);
  seed(optional, 'untagged', [], []);
  seed(optional, 'omitted', [], []);
  const omitted = await go(['list'], optional);
  ok('list accepts documented null and omitted tags on successful settings reads',
    omitted.code === 0 && omitted.out === 'blog\twp' && /3 Worker/.test(omitted.err),
    `${omitted.code} ${omitted.thrown?.message || omitted.err}`);
  const malformed = makeCf({ tagsMalformed: ['broken'] }); seed(malformed, 'broken', [], []);
  const invalid = await go(['list'], malformed);
  ok('list rejects malformed tags in a successful response',
    invalid.out === '' && /worker list:.*broken.*settings/.test(invalid.thrown?.message || ''));
  const broken = makeCf({ brokenSettings: new Set(['mystore']) });
  seed(broken, 'blog', [sa.TAG], WP);
  seed(broken, 'mystore', [sa.TAG], A);
  const unavailable = await go(['list'], broken);
  ok('list fails with no partial stdout if settings are unreadable after a successful read',
    unavailable.out === '' && /worker list:.*mystore.*settings/.test(unavailable.thrown?.message || ''),
    `${unavailable.code} ${unavailable.out} ${unavailable.err}`);
  const f = makeCf({ filterFail: true }); seed(f, 'blog', [sa.TAG], WP); seed(f, 'x', [], []);
  const rf = await go(['list'], f);
  ok('list still reads every Worker when the tag filter is not answered', rf.code === 0 && rf.out === 'blog\twp' && /every Worker's settings were read/.test(rf.err), `${rf.out} ${rf.err}`);
  const fo = makeCf({ filterOmits: true }); seed(fo, 'blog', [sa.TAG], WP); seed(fo, 'x', [], []);
  const rfo = await go(['list'], fo);
  ok('list does not trust the filter for what it omits: a marked Worker the filter hides is still listed, with a lag note', rfo.code === 0 && rfo.out === 'blog\twp' && /2 minutes/.test(rfo.err), `${rfo.out} ${rfo.err}`);
  const fa = makeCf({ filterAll: true }); seed(fa, 'blog', [sa.TAG], WP); seed(fa, 'x', [], []);
  const rfa = await go(['list'], fa);
  ok('list does not take a Worker the filter lists as marked unless its settings carry the mark', rfa.code === 0 && rfa.out === 'blog\twp', `${rfa.out}`);
}

// ---- the token (ernst T1 to T3, T5): never in argv, never in a child, never off the Cloudflare host, never printed
{
  const calls = []; const realFetch = globalThis.fetch;
  globalThis.fetch = async (...a) => { calls.push(a); throw new Error('no network in this test'); };
  const o = []; const e = [];
  let code;
  try { code = await shell.run(['worker', 'add', '--kind', 'wp', 'blog', TOKEN], baseEnv, { out: (m) => o.push(m), err: (m) => e.push(m) }); } finally { globalThis.fetch = realFetch; }
  ok('a token on the worker command line: refused by the bin, exit 2, no request made, the value not echoed', code === 2 && calls.length === 0 && !o.concat(e).join('\n').includes(TOKEN) && /command line/.test(e.join('\n')), `${code} ${calls.length} ${e.join(' ')}`);
  const src = readFileSync(join(pkgRoot, 'deploy/provision/standalone.mjs'), 'utf8');
  ok('the module starts no child process (nothing for a token to be inherited by, or put on argv of)', !/child_process|\bspawn\b|\bexecFile\b|\bexecSync\b|\bfork\(/.test(src));
  const st = makeCf(); const r = await go(['add', '--kind', 'wp', 'blog'], st);
  ok('every request goes to the Cloudflare API host', st.urls.every((u) => u.startsWith(API)), st.urls.find((u) => !u.startsWith(API)));
  ok('the token is in no request body or url, only in the Authorization header', st.urls.every((u) => !u.includes(TOKEN)) && st.headers.every((h) => Object.entries(h).every(([k, v]) => k.toLowerCase() === 'authorization' || !String(v).includes(TOKEN))));
  ok('the install step is handed no Cloudflare token', r.installs.length === 1 && !JSON.stringify(r.installs[0]).includes(TOKEN));
  ok('nothing printed holds the token', !r.out.includes(TOKEN) && !r.err.includes(TOKEN));
}

// ---- the group is in the one dispatcher (T5)
{
  const o = []; const code = await shell.run(['worker', '--help'], baseEnv, { out: (m) => o.push(m), err: () => {} });
  ok('worker --help goes through the dispatcher and prints the usage', code === 0 && /pagefeather worker remove/.test(o.join('\n')));
  const h = []; await shell.run(['--help'], baseEnv, { out: (m) => h.push(m), err: () => {} });
  ok('the top level help lists worker', /\bworker\b/.test(h.join('\n')));
}

// ---- constants that must equal their twins (render-conf.sh is not in the package copy the mutations use; the repo run checks it)
{
  const p = join(pkgRoot, 'deploy/render-conf.sh');
  if (existsSync(p)) ok('PLAN_CPU_MS equals the cpu_ms deploy/render-conf.sh writes', new RegExp(`cpu_ms = ${sa.PLAN_CPU_MS}'`).test(readFileSync(p, 'utf8')));
}

// ---- O1 to O4 (pagefeather#1747): one command for a new MySQL site: plan check, onboard, the site, the post-install check, the URL and the login
{
  const PSHD = 'd'.repeat(32);
  const onboardStub = (st, over = {}) => { const f = async (x) => { f.calls.push(x); st.calls.push('ONBOARD'); if (over.throws) throw new Error(over.throws); return { provider: 'planetscale', hyperdrive_id: PSHD, sql_mode: 'ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION', placement: 'aws:us-east-1', ps_org: 'acme-org', ps_database: 'mystore', ...over.result }; }; f.calls = []; return f; };
  const A0 = ['add', '--kind', 'a', 'mystore'];
  const A1 = ['add', '--kind', 'a', 'mystore', '--planetscale']; // #2301: PlanetScale is an explicit opt-in, never the default

  // O2: the Free refusal makes no onboard call (red on the old code: it refused the missing --hyperdrive and never reached the probe)
  const free = makeCf({ plan: 'free' }); const ob0 = onboardStub(free);
  const rf = await go(A1, free, { extra: { onboard: ob0 } });
  ok('one command, Free account: exit 2 with the Free text (the plan check ran)', rf.code === 2 && /this account is on Workers Free/.test(rf.err), `${rf.code} ${rf.err}`);
  ok('one command, Free account: onboard is NEVER called (no billed database, then a refusal)', ob0.calls.length === 0 && !free.calls.includes('ONBOARD'));
  ok('one command, Free account: the only write is the probe upload', free.writes().length === 1 && /PUT .*pf-plancheck-/.test(free.writes()[0]), free.writes().join(' | '));
  const weird = makeCf({ plan: 'weird' }); const obw = onboardStub(weird);
  const rw = await go(A1, weird, { extra: { onboard: obw } });
  ok('one command, a plan answer that is neither Free nor Paid: fails closed, onboard is NEVER called', rw.thrown && /could not tell Free from Paid/.test(rw.thrown.message) && obw.calls.length === 0, `${rw.code} ${rw.thrown && rw.thrown.message}`);

  // Paid: the order is probe, onboard, bucket, KV, upload; the database the site binds is the one onboard made
  const paid = makeCf(); const ob1 = onboardStub(paid); const tf = join(work, 'one.token');
  const rp = await go(A1, paid, { extra: { onboard: ob1 } }); // no token file: the default case of the old tests
  const rp2 = rp; void tf;
  const iProbe = paid.calls.findIndex((c) => /^PUT .*pf-plancheck-/.test(c)); const iOb = paid.calls.indexOf('ONBOARD');
  const iBucket = paid.calls.findIndex((c) => c.startsWith('POST ') && c.endsWith('/r2/buckets')); const iUp = paid.calls.findIndex((c) => c.startsWith('PUT ') && c.endsWith('/workers/scripts/mystore'));
  ok('one command, Paid: exit 0 and onboard ran once, named after the site, with the account and token the run resolved', rp.code === 0 && ob1.calls.length === 1 && ob1.calls[0].name === 'mystore' && ob1.calls[0].acct === ACCT && ob1.calls[0].token === TOKEN, `${rp.code} ${rp.thrown && rp.thrown.message} ${rp.err}`);
  ok('one command, Paid: the order is plan probe, onboard, then the first create (bucket), then the upload', iProbe >= 0 && iProbe < iOb && iOb < iBucket && iBucket < iUp, `${iProbe} ${iOb} ${iBucket} ${iUp}`);
  const sa1 = paid.scripts.get('mystore'); const bnd = (sa1 && sa1.meta.bindings) || [];
  ok('one command, Paid: the Worker binds the Hyperdrive config onboard made', bnd.some((b) => b.type === 'hyperdrive' && b.id === PSHD), JSON.stringify(bnd.filter((b) => b.type === 'hyperdrive')));
  ok('one command, Paid: the PlanetScale caps ride along (the sql_mode, and the object cache versions are off: Vitess has no triggers)', bnd.some((b) => b.name === 'HYPERDRIVE_SQL_MODE' && b.text === 'ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION') && !bnd.some((b) => b.name === 'OBJECT_CACHE_VERSIONS' && b.text === 'on'), JSON.stringify(bnd.map((b) => b.name)));
  ok('one command, Paid: the placement is the one onboard derived from the database region', sa1 && sa1.meta.placement && sa1.meta.placement.region === 'aws:us-east-1', JSON.stringify(sa1 && sa1.meta.placement));
  const pj = JSON.parse(rp.out);
  ok('one command, Paid: stdout names the database that was made (so it can be deleted by hand), and no secret', pj.database && pj.database.hyperdriveId === PSHD && pj.database.name === 'mystore' && pj.database.org === 'acme-org' && !rp.out.includes(TOKEN), rp.out);
  for (const value of ['NO_ENGINE_SUBSTITUTION', '']) {
    const em = makeCf(); const rem = await go(A1, em, { env: { ...baseEnv, HYPERDRIVE_SQL_MODE: value }, extra: { onboard: onboardStub(em) } });
    const got = em.scripts.get('mystore')?.meta.bindings.find((b) => b.name === 'HYPERDRIVE_SQL_MODE')?.text;
    ok(`#4514 one command: an explicit ${value ? 'mode' : 'empty mode'} wins over the onboard mode`, rem.code === 0 && em.scripts.has('mystore') && got === (value || undefined), `${rem.code} ${rem.err} ${got}`);
  }
  // #4514: a mode that is not on the list is refused before anything is made, the billed database first of all.
  for (const [label, value, args] of [['--planetscale, a lower case mode', 'no_engine_substitution', A1],
    ['--planetscale, a space after the comma', 'ERROR_FOR_DIVISION_BY_ZERO, NO_ENGINE_SUBSTITUTION', A1],
    ['attach', 'no_engine_substitution', ['add', '--kind', 'a', 'mystore', '--hyperdrive', HD, '--placement', 'aws:us-east-1']],
    ['preview', 'no_engine_substitution', ['preview', 'add', '--kind', 'a', 'mystore', '--hyperdrive', HD, '--placement', 'none']]]) {
    const st = makeCf({ hyperdrive: { id: HD, origin: { scheme: 'mysql', host: 'db.example.test' } } });
    const ob = onboardStub(st);
    const res = await go(args, st, { env: { ...baseEnv, HYPERDRIVE_SQL_MODE: value }, extra: { onboard: ob } });
    ok(`#4514 a bad sql_mode, ${label}: refused with the name and the list, and nothing is made`, res.code === 2 && /HYPERDRIVE_SQL_MODE must be a comma list of these mode names: .*NO_ENGINE_SUBSTITUTION/.test(res.err)
      && !st.writes().length && !ob.calls.length, `${res.code} ${res.err} ${st.writes().length} ${ob.calls.length}`);
  }
  // an explicit --placement wins over the derived one; 'host' from onboard is no placement at all
  const pl = makeCf(); const rpl = await go([...A1, '--placement', 'gcp:us-east4'], pl, { extra: { onboard: onboardStub(pl) } });
  ok('one command: a --placement given wins over the derived one', rpl.code === 0 && pl.scripts.get('mystore').meta.placement.region === 'gcp:us-east4', `${rpl.code} ${rpl.err}`);
  const hs = makeCf(); const rhs = await go(A1, hs, { extra: { onboard: onboardStub(hs, { result: { placement: 'host' } }) } });
  ok('one command: a placement onboard gives as "host" is not sent to Cloudflare as a region (no placement)', rhs.code === 0 && !hs.scripts.get('mystore').meta.placement, `${rhs.code} ${rhs.err}`);
  // with --hyperdrive the user's own config is used and onboard is not called
  const own = makeCf(); const obo = onboardStub(own);
  const ro = await go([...A0, '--hyperdrive', HD, '--placement', 'none'], own, { extra: { onboard: obo } });
  ok('--hyperdrive given: onboard is NOT called and the config given is the one bound', ro.code === 0 && obo.calls.length === 0 && own.scripts.get('mystore').meta.bindings.some((b) => b.type === 'hyperdrive' && b.id === HD), `${ro.code} ${ro.err}`);
  ok('--hyperdrive with a value that is not an id is refused with no request', (await go([...A0, '--hyperdrive', 'nope', '--placement', 'none'], makeCf())).code === 2);
  ok('the old rule stands: --kind wp takes no --hyperdrive', (await go(['add', '--kind', 'wp', 'blog', '--hyperdrive', HD], makeCf())).code === 2);

  // the bundle is had BEFORE a database is made
  const nb = makeCf(); const obn = onboardStub(nb);
  const rnb = await go(A1, nb, { extra: { onboard: obn, loadBundle: async () => { throw new Error('no bundle'); } } });
  ok('a bundle that cannot be had stops the add BEFORE onboard (no database for a site that cannot be made)', rnb.thrown && /no bundle/.test(rnb.thrown.message) && obn.calls.length === 0, `${rnb.code} ${rnb.thrown && rnb.thrown.message}`);

  // onboard fails: nothing of the site is made, the token file is not left, the error reaches the caller
  const nf2 = makeCf(); const tfo = join(work, 'ob-fail.token');
  const rof = await go([...A1, '--token-file', tfo], nf2, { extra: { onboard: onboardStub(nf2, { throws: 'preflight: 2 checks failed; nothing was created' }) } });
  ok('onboard fails: the error is thrown, no bucket, no KV namespace, no Worker, no token file', rof.thrown && /preflight: 2 checks failed/.test(rof.thrown.message) && nf2.buckets.size === 0 && nf2.kvs.size === 0 && !nf2.scripts.has('mystore') && !existsSync(tfo), `${rof.code} ${rof.thrown && rof.thrown.message}`);

  // the REAL onboard, with a pscale and a toolchain that are missing: its own preflight (#1742) stops it before it creates anything
  const real = makeCf();
  const rr = await go(A1, real, { env: { ...baseEnv, PSCALE_ORG: 'acme-org' }, extra: { onboardRun: async () => ({ code: 127, stdout: '', stderr: 'not found' }) } });
  ok('the real onboard preflight runs: missing tools stop the add before any database, config, bucket or Worker', rr.thrown && /preflight: \d+ checks? failed; nothing was created/.test(rr.thrown.message) && !real.calls.some((c) => /hyperdrive\/configs|createDatabaseSignature/.test(c) && !c.startsWith('GET ')) && real.buckets.size === 0 && !real.scripts.has('mystore'), `${rr.code} ${rr.thrown && rr.thrown.message}`);

  // ernst blocking 1: a stop INSIDE onboard, after `pscale database create`, still names the database and says it bills (the real onboard, a fake pscale)
  const pscale = (over = {}) => async (cmd, args) => {
    if (args[0] === 'database' && args[1] === 'create') return { code: 0, stdout: '{}', stderr: '' };
    if (args[0] === 'password') return over.pw || { code: 0, stdout: JSON.stringify({ username: 'u', plain_text: 'PWSECRETVALUE' }), stderr: '' };
    return { code: 1, stdout: '', stderr: 'unexpected' };
  };
  const inEnv = { ...baseEnv, PSCALE_ORG: 'acme-org' };
  const a1 = makeCf(); const ra = await go(A1, a1, { env: inEnv, extra: { onboardSkipPreflight: true, onboardRun: pscale({ pw: { code: 1, stdout: '', stderr: 'boom' } }) } });
  ok('(a) database create OK, password create fails: the error names the database and the organization and says it bills', ra.thrown && /password create failed/.test(ra.thrown.message) && /PlanetScale database mystore in organization acme-org/.test(ra.thrown.message) && /BILLS until you delete/.test(ra.thrown.message) && /pscale database list/.test(ra.thrown.message) && a1.buckets.size === 0, `${ra.code} ${ra.thrown && ra.thrown.message}`);
  const b1 = makeCf({ hdFail: true }); const rb2 = await go(A1, b1, { env: inEnv, extra: { onboardSkipPreflight: true, onboardRun: pscale() } });
  ok('(b) password OK, the Hyperdrive create fails: the error names the database and says it bills', rb2.thrown && /createHyperdriveConfig/.test(rb2.thrown.message) && /PlanetScale database mystore/.test(rb2.thrown.message) && /BILLS until you delete/.test(rb2.thrown.message), `${rb2.code} ${rb2.thrown && rb2.thrown.message}`);
  ok('(a) and (b): no secret in the error (the password, the token)', !ra.thrown.message.includes('PWSECRETVALUE') && !rb2.thrown.message.includes(TOKEN) && !rb2.thrown.message.includes('PWSECRETVALUE'));
  const c1 = makeCf(); const rc = await go(A1, c1, { extra: { onboard: async () => ({ ps_org: 'acme-org', ps_database: 'mystore' }) } });
  ok('(c) onboard returns no usable id: the error names the database and says it bills', rc.thrown && /did not return a Hyperdrive config id/.test(rc.thrown.message) && /PlanetScale database mystore/.test(rc.thrown.message) && /BILLS until you delete/.test(rc.thrown.message), `${rc.code} ${rc.thrown && rc.thrown.message}`);
  ok('a preflight stop still says nothing was created (no database named, no BILLS line)', rr.thrown && /nothing was created/.test(rr.thrown.message) && !/BILLS/.test(rr.thrown.message), rr.thrown && rr.thrown.message);

  // ernst blocking 2: the check gets the CI withhold and the log
  const secretSql = "INSERT INTO wp_options VALUES ('SECRETROW')";
  const failSite = () => { const s0 = makeSite({ failures: 2 }); const f = s0.fetchImpl; s0.fetchImpl = async (u, i) => { const r0 = await f(u, i); if (r0.status === 200 && !String(u).includes('_ocversions')) { const h = new Headers(r0.headers); h.set('x-d1-first-failure', `errno 1064 ${secretSql}`); return new Response('<html>', { status: 200, headers: h }); } return r0; }; return s0; };
  const ci = makeCf(); const rci = await go([...A0, '--hyperdrive', HD, '--placement', 'none'], ci, { env: { ...baseEnv, CI: 'true' }, extra: { checkFetch: failSite().fetchImpl } });
  ok('CI set: a red check withholds the first-failure text (the SQL is not printed, "withheld" is)', rci.code === 1 && /withheld/.test(rci.err) && !rci.err.includes('SECRETROW'), rci.err);
  const noci = makeCf(); const rnoci = await go([...A0, '--hyperdrive', HD, '--placement', 'none'], noci, { env: { ...baseEnv, CI: '', GITHUB_ACTIONS: '' }, extra: { checkFetch: failSite().fetchImpl } });
  ok('CI not set: the cut first-failure text is printed (the instrument can say both)', rnoci.code === 1 && rnoci.err.includes('SECRETROW') && !/withheld/.test(rnoci.err), rnoci.err);
  // #3040: kind a saves <name>.token by default too, so a failed install with no --token-file can still be finished by hand.
  const nt = makeCf(); const rnt = await go([...A0, '--hyperdrive', HD, '--placement', 'none'], nt, { extra: { install: async () => { throw new Error('boom'); } } });
  ok('a failed --kind a install with no --token-file keeps the default mystore.token and names it, not the site group commands',
    rnt.thrown && existsSync(join(rnt.cwd, 'mystore.token')) && /mystore\.token/.test(rnt.thrown.message) && !/site remove|site add/.test(rnt.thrown.message), `${rnt.thrown && rnt.thrown.message}`);
  const late = makeCf(); const rlate = await go([...A0, '--hyperdrive', HD, '--placement', 'none', '--token-file', join(work, 'late.token')], late, { extra: { checkFetch: makeSite({ noSite: true }).fetchImpl, checkWaitMs: 5 } });
  ok('the wait for the site is logged on stderr (site check: GET / after ...)', /site check: GET \/ after/.test(rlate.err), rlate.err);
  ok('the rerun hint says the doctor is in a clone, not the npm package', /from a clone of the repository/.test(rlate.err), rlate.err);

  // a stop AFTER onboard names what onboard made: the database bills until it is deleted
  const lf = makeCf(); lf.buckets.add('pf-sa-mystore-media'); const tfl = join(work, 'left.token');
  const rl = await go([...A1, '--token-file', tfl], lf, { extra: { onboard: onboardStub(lf) } });
  ok('a stop after onboard names the Hyperdrive config and the PlanetScale database left behind', rl.code === 2 && rl.err.includes(PSHD) && /PlanetScale database mystore/.test(rl.err) && /BILLS until/.test(rl.err), `${rl.code} ${rl.err}`);

  // O3: the post-install check
  ok('one command: the post-install check ran against the new site (and only against it)', rp.checks.length > 0 && rp.checks.every((c) => c.host === 'mystore.acme.workers.dev'), JSON.stringify(rp.checks.slice(0, 3)));
  ok('the check sent the operator token only to the new site, and the same token the install used', rp.checks.some((c) => c.token) && rp.checks.filter((c) => c.token).every((c) => c.token === rp.installs[0].spikeToken));
  ok('the check passed is said on stderr and in the JSON', /site check: passed/.test(rp.err) && pj.check === 'passed', rp.err);
  ok('the site token never reaches stdout or stderr (the check holds it in memory)', !rp.out.includes(rp.installs[0].spikeToken) && !rp.err.includes(rp.installs[0].spikeToken));
  const badSite = makeSite({ failures: 3 }); const cf1 = makeCf();
  const rbad = await go([...A0, '--hyperdrive', HD, '--placement', 'none'], cf1, { extra: { checkFetch: badSite.fetchImpl } });
  ok('a red check (x-d1-failures 3): exit 1, the site stays, the JSON still names the URL, and the stderr says FAILED', rbad.code === 1 && cf1.scripts.has('mystore') && JSON.parse(rbad.out).url === 'https://mystore.acme.workers.dev' && JSON.parse(rbad.out).check === 'failed' && /post-install check FAILED/.test(rbad.err), `${rbad.code} ${rbad.err}`);
  const waitSite = makeSite({ noSite: true }); const cf2 = makeCf();
  const rpend = await go([...A0, '--hyperdrive', HD, '--placement', 'none'], cf2, { extra: { checkFetch: waitSite.fetchImpl, checkWaitMs: 1 } });
  ok('a site not yet reachable (404 no-site): exit 3, the site stays, not judged', rpend.code === 3 && cf2.scripts.has('mystore') && JSON.parse(rpend.out).check === 'pending' && /was not judged/.test(rpend.err), `${rpend.code} ${rpend.err}`);
  const wp = makeCf(); const rwp = await go(['add', '--kind', 'wp', 'blog'], wp);
  ok('--kind wp makes no onboard call and runs no approach A check (no /_ocversions request)', rwp.code === 0 && !rwp.checks.length && !('check' in JSON.parse(rwp.out)) && !('database' in JSON.parse(rwp.out)), `${rwp.code} ${rwp.checks.length}`);

  // O4: the URL and the way in
  ok('the site URL and the login page are printed, with the admin file named', rp.err.includes('Site: https://mystore.acme.workers.dev') && rp.err.includes('https://mystore.acme.workers.dev/wp-login.php') && rp.err.includes(JSON.parse(rp.out).admin.passwordFile));

  // the sample store is never loaded: asking for it is refused by name, before any request
  const ss = makeCf(); const rss = await go([...A1, '--sample-store'], ss);
  ok('--sample-store is refused by name (a maintainer fixture), zero requests', rss.code === 2 && /sample store/.test(rss.err) && /maintainer fixture/.test(rss.err) && ss.calls.length === 0, `${rss.code} ${rss.err}`);
  const help = sa.USAGE;
  ok('the usage names both choices, and PlanetScale as a supported option with its trade (one Cloudflare bill, slower)', /--hyperdrive <id>/.test(help) && /--planetscale/.test(help) && /one Cloudflare bill, but slower/.test(help) && !/#\d{3,}/.test(help) && !/default/i.test(help.split('\n').filter((l) => /planetscale/i.test(l)).join(' ')), help);

  // #2301: no provisioner path picks PlanetScale unasked. The mock is the instrument: zero Cloudflare calls and zero onboard calls.
  const none = makeCf(); const obx = onboardStub(none);
  const rnone = await go(['add', '--kind', 'a', 'mystore'], none, { extra: { onboard: obx } });
  ok('#2301 neither --hyperdrive nor --planetscale: exit 2, ZERO Cloudflare calls, ZERO onboard calls', rnone.code === 2 && none.calls.length === 0 && obx.calls.length === 0 && /--hyperdrive/.test(rnone.err) && /--planetscale/.test(rnone.err), `${rnone.code} ${none.calls.length} ${rnone.err}`);
  const both = makeCf(); const obb = onboardStub(both);
  const rboth = await go([...A1, '--hyperdrive', HD, '--placement', 'none'], both, { extra: { onboard: obb } });
  ok('#2301 both --hyperdrive and --planetscale: exit 2 (a conflict), zero Cloudflare calls, zero onboard calls', rboth.code === 2 && both.calls.length === 0 && obb.calls.length === 0 && /two different choices/.test(rboth.err), `${rboth.code} ${both.calls.length} ${rboth.err}`);
  const wpps = makeCf(); const rwpps = await go(['add', '--kind', 'wp', 'blog', '--planetscale'], wpps);
  ok('#2301 --planetscale on --kind wp: exit 2, zero Cloudflare calls', rwpps.code === 2 && wpps.calls.length === 0, `${rwpps.code} ${rwpps.err}`);
  const hyp = makeCf(); const obh = onboardStub(hyp);
  const rhyp = await go(['add', '--kind', 'a', 'mystore', '--hyperdrive', HD, '--placement', 'none'], hyp, { extra: { onboard: obh } });
  ok('#2301 --hyperdrive alone: no PlanetScale step (onboard never called), the config given is bound', rhyp.code === 0 && obh.calls.length === 0 && hyp.scripts.get('mystore').meta.bindings.some((b) => b.type === 'hyperdrive' && b.id === HD), `${rhyp.code} ${rhyp.err}`);
  const ps = makeCf(); const obp = onboardStub(ps);
  const rps = await go(['add', '--kind', 'a', 'mystore', '--planetscale'], ps, { extra: { onboard: obp } });
  ok('#2301 --planetscale alone: the database step runs once and its config is bound', rps.code === 0 && obp.calls.length === 1 && ps.scripts.get('mystore').meta.bindings.some((b) => b.type === 'hyperdrive' && b.id === PSHD), `${rps.code} ${rps.err}`);
}

// ---- #2280: worker add / update --kind a carries the remote packs (assets session on the ACCOUNT script, jwt, ASSETS, SITE_REMOTE)
{
  const files = [{ path: '/_pf/a.zip', bytes: new Uint8Array([1, 2, 3]), kind: 'opcache' }, { path: '/_pf/site.zip', bytes: new Uint8Array([4, 5]), kind: 'site' }];
  const withPacks = async () => ({ ...(await bundle()), packs: { buildId: 'b1', opcache: {}, site: {}, files } });
  const PA = ['add', '--kind', 'a', 'packsite', '--hyperdrive', HD, '--placement', 'none'];
  const st = makeCf();
  const r = await go(PA, st, { extra: { loadBundle: withPacks } });
  const meta = st.scripts.get('packsite') && st.scripts.get('packsite').meta;
  const b = (meta && meta.bindings) || [];
  ok('#2280 add --kind a with packs: exit 0', r.code === 0, `${r.code} ${r.err} ${r.thrown && r.thrown.message}`);
  ok('#2280 the assets session is the ACCOUNT script path, not a dispatch namespace, and holds both pack paths', st.sessions && st.sessions.length === 1 && st.sessions[0].name === 'packsite' && !st.calls.some((c) => c.includes('/dispatch/')) && Object.keys(st.sessions[0].manifest).sort().join() === '/_pf/a.zip,/_pf/site.zip', JSON.stringify(st.sessions));
  ok('#2280 the script PUT metadata carries the assets jwt and run_worker_first', meta && meta.assets && meta.assets.jwt === 'SESSION-JWT' && meta.assets.config.run_worker_first[0] === '/_pf/*', JSON.stringify(meta && meta.assets));
  ok('#2280 the script PUT binds ASSETS once and sets OPCACHE_REMOTE and SITE_REMOTE', b.filter((x) => x.type === 'assets' && x.name === 'ASSETS').length === 1 && b.some((x) => x.name === 'OPCACHE_REMOTE' && x.text === 'on') && b.some((x) => x.name === 'SITE_REMOTE' && x.text === 'on'), JSON.stringify(b.map((x) => x.name)));
  ok('#2280 the session came before the script PUT', st.calls.findIndex((c) => c.includes('assets-upload-session')) < st.calls.findIndex((c) => c.startsWith('PUT ') && c.endsWith('/workers/scripts/packsite')));
  // no packs: as before
  const st0 = makeCf();
  const r0 = await go(PA, st0, { extra: { loadBundle: async () => ({ ...(await bundle()), packs: null }) } });
  const m0 = st0.scripts.get('packsite') && st0.scripts.get('packsite').meta;
  ok('#2280 a bundle with no packs: no assets session, no assets metadata, no ASSETS, no SITE_REMOTE or OPCACHE_REMOTE', r0.code === 0 && !st0.sessions && m0 && !m0.assets && !m0.bindings.some((x) => x.type === 'assets' || x.name === 'SITE_REMOTE' || x.name === 'OPCACHE_REMOTE'), JSON.stringify(m0 && m0.bindings.map((x) => x.name)));
  // the build opted out of the packs after the fact: refused before anything is made
  const stx = makeCf();
  const rx = await go(PA, stx, { env: { ...baseEnv, SITE_REMOTE: '0' }, extra: { loadBundle: withPacks } });
  ok('#2280 SITE_REMOTE=0 with a bundle that carries packs: refused (exit 2), no bucket and no Worker made (only the plan probe wrote)', rx.code === 2 && stx.buckets.size === 0 && !stx.scripts.has('packsite') && !stx.sessions, `${rx.code} ${rx.err}`);
  // update: the packs go up again, and the live ASSETS binding is not doubled
  const su = makeCf(); seed(su, 'packsite', [sa.TAG], [...A, { type: 'assets', name: 'ASSETS' }, { type: 'plain_text', name: 'SITE_REMOTE', text: 'on' }]);
  const ru = await go(['update', 'packsite', '--placement', 'none'], su, { extra: { loadBundle: withPacks } });
  const mu = su.scripts.get('packsite').meta;
  ok('#4514 update --kind a: a live site with no sql_mode variable gets none', !A.some((x) => x.name === 'HYPERDRIVE_SQL_MODE') && ru.code === 0 && !mu.bindings.some((x) => x.name === 'HYPERDRIVE_SQL_MODE'), JSON.stringify(mu.bindings && mu.bindings.map((x) => x.name)));
  ok('#2285 update --kind a: the cache config is sent again', mu.cache_options && mu.cache_options.enabled === true && mu.exports.Pages.cache.enabled === true && mu.exports.default.cache.enabled === false, JSON.stringify(mu.exports));
  ok('#2280 update --kind a with packs: new jwt, one ASSETS binding, one SITE_REMOTE', ru.code === 0 && mu.assets && mu.assets.jwt === 'SESSION-JWT' && mu.bindings.filter((x) => x.name === 'ASSETS').length === 1 && mu.bindings.filter((x) => x.name === 'SITE_REMOTE').length === 1, `${ru.code} ${ru.err} ${ru.thrown && ru.thrown.message} ${JSON.stringify(mu.bindings && mu.bindings.map((x) => x.name))}`);
  // pagefeather#2366: worker add --kind a makes the object cache versions table when the flag is on, and a table that is not complete is exit 1.
  // One stateful stand-in is both the install door and the check door, as the real site is: the table is missing until POST op=install,
  // and while it is missing every guest answer carries x-oc-versions: no-table (the #1720 fail-safe the check used to WARN on).
  const verSite = (knobs = {}) => {
    const st = { table: false, calls: [] };
    const fetchImpl = async (url, init = {}) => {
      const u = new URL(url); const method = init.method || 'GET';
      st.calls.push(`${method} ${u.pathname}${u.search}`);
      if (u.pathname === '/wp-json/wc/store/v1/products') return new Response('{}', { status: 404 });
      if (u.pathname === '/wp-login.php') return new Response('', { status: 302, headers: { 'set-cookie': 'wordpress_logged_in_abc=x; path=/' } });
      if (u.pathname === '/_ocversions') {
        if (method === 'POST') {
          if (knobs.noTriggers) return new Response(JSON.stringify({ ok: true, versioned: false, reason: 'no triggers' }), { status: 200 });
          st.table = true; return new Response(JSON.stringify({ ok: true, versioned: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true, table: st.table, complete: st.table, triggers: st.table ? ['a', 'b', 'c'] : [] }), { status: 200 });
      }
      return new Response('<html>', { status: 200, headers: { 'x-d1-failures': '0', 'cf-cache-status': 'HIT', ...(st.table ? {} : { 'x-oc-versions': 'no-table' }) } });
    };
    return { st, fetchImpl };
  };
  // #3539: --attach must get the same trigger and SQL defaults as --create planetscale.
  const attach = ['add', '--kind', 'a', 'mystore', '--hyperdrive', HD, '--placement', 'aws:us-east-1'];
  const origin = host => ({ id: HD, origin: { scheme: 'mysql', host, password: 'private-origin' } });
  for (const host of ['aws-us-east-1.connect.psdb.cloud', 'US-EAST.connect.psdb.cloud.']) {
    const st = makeCf({ hyperdrive: origin(host) });
    const site = verSite({ noTriggers: true });
    const result = await go(attach, st, { extra: { siteFetchImpl: site.fetchImpl, checkFetch: site.fetchImpl } });
    const bindings = st.scripts.get('mystore')?.meta.bindings || [];
    ok('attached PlanetScale uses Vitess settings and skips trigger creation', result.code === 0 &&
      !site.st.calls.some(c => c.startsWith('POST /_ocversions')) &&
      !bindings.some(b => b.name === 'OBJECT_CACHE_VERSIONS' && b.text === 'on') &&
      bindings.some(b => b.name === 'HYPERDRIVE_SQL_MODE' && b.text === 'ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION') &&
      !result.out.includes('private-origin') && !result.err.includes('private-origin'), result.err);
  }
  const other = makeCf({ hyperdrive: origin('east.connect.psdb.cloud.example.org') });
  const ordinary = verSite();
  const normal = await go(attach, other, { extra: { siteFetchImpl: ordinary.fetchImpl, checkFetch: ordinary.fetchImpl } });
  const modeBinding = (cf) => cf.scripts.get('mystore')?.meta.bindings.find(b => b.name === 'HYPERDRIVE_SQL_MODE')?.text;
  const WP_MODE = 'ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
  ok('a lookalike suffix keeps the default MySQL triggers, and gets the WordPress mode like every new site (#4514)', normal.code === 0 && ordinary.st.table &&
    modeBinding(other) === WP_MODE, `${normal.err} ${modeBinding(other)}`);
  // #4514: an explicit mode wins over the default and over the provider's, an explicit empty one too.
  for (const [label, host, value, want] of [['no provider, an explicit mode', 'db.example.test', 'NO_ENGINE_SUBSTITUTION', 'NO_ENGINE_SUBSTITUTION'],
    ['no provider, an explicit empty mode', 'db.example.test', '', undefined],
    ['PlanetScale, an explicit empty mode', 'east.connect.psdb.cloud', '', undefined],
    ['PlanetScale, an explicit mode', 'east.connect.psdb.cloud', 'NO_ENGINE_SUBSTITUTION', 'NO_ENGINE_SUBSTITUTION']]) {
    const st = makeCf({ hyperdrive: origin(host) });
    const site = verSite();
    const result = await go(attach, st, { env: { ...baseEnv, HYPERDRIVE_SQL_MODE: value }, extra: { siteFetchImpl: site.fetchImpl, checkFetch: site.fetchImpl } });
    ok(`#4514 attach, ${label}: ${want === undefined ? 'no mode binding' : want}`, result.code === 0 && st.scripts.has('mystore') && modeBinding(st) === want, `${result.code} ${result.err} ${modeBinding(st)}`);
  }
  for (const config of [null, { id: HD }, { ...origin('db.example.test'), id: 'f'.repeat(32) }]) {
    const st = makeCf({ hyperdrive: config });
    const result = await go(attach, st);
    ok('an unreadable or different origin stops attach before even the plan probe', result.code === 2 &&
      /Hyperdrive/.test(result.err) && !st.writes().length && !result.err.includes('private-origin'), result.err);
  }
  const conflict = makeCf({ hyperdrive: origin('east.connect.psdb.cloud') });
  const refused = await go(attach, conflict, { env: { ...baseEnv, HYPERDRIVE_PROVIDER: 'external' } });
  ok('a conflicting provider cannot enable triggers on PlanetScale', refused.code === 2 && !conflict.writes().length, refused.err);
  const vOk = verSite(); const cv1 = makeCf();
  const rv1 = await go(['add', '--kind', 'a', 'mystore', '--hyperdrive', HD, '--placement', 'none'], cv1, { env: { ...baseEnv, HYPERDRIVE_PROVIDER: 'azure' }, extra: { siteFetchImpl: vOk.fetchImpl, checkFetch: vOk.fetchImpl } });
  ok('#2366 azure add: the table is installed (status, install, status) and the check passes', rv1.code === 0 && vOk.st.table === true && vOk.st.calls.filter((c) => c.startsWith('POST /_ocversions?op=install')).length === 1 && JSON.parse(rv1.out).check === 'passed', `${rv1.code} ${rv1.err} ${vOk.st.calls.join(' | ')}`);
  const vBad = verSite({ noTriggers: true }); const cv2 = makeCf();
  const rv2 = await go(['add', '--kind', 'a', 'mystore', '--hyperdrive', HD, '--placement', 'none'], cv2, { env: { ...baseEnv, HYPERDRIVE_PROVIDER: 'azure' }, extra: { siteFetchImpl: vBad.fetchImpl, checkFetch: vBad.fetchImpl } });
  ok('#2366 the table cannot be made: exit 1, check failed, the message names /_ocversions', rv2.code === 1 && JSON.parse(rv2.out).check === 'failed' && /FAIL\s+\/_ocversions: .*no versions table/.test(rv2.err), `${rv2.code} ${rv2.out} ${rv2.err}`);
  // Run the public site check against the very Worker whose install check failed.
  const { siteMain } = await imp('deploy/provision/site-command.mjs');
  const out = [], err = [], writes = cv2.writes().length;
  const code = await siteMain(['check', 'mystore', '--edge', 'cloudflare', '--state', work, '--json'], baseEnv,
    { out: line => out.push(line), err: line => err.push(line) },
    { load: async () => (argv, env, io) => sa.main(argv, env, { ...io, fetchImpl: cv2.fetchImpl,
      siteFetchImpl: vBad.fetchImpl, loadBundle: bundle }) });
  const checked = JSON.parse(out.join('')).result?.report?.site;
  ok('site check after a failed install reports the limited scope alongside HTTP 200',
    rv2.code === 1 && code === 0 && checked?.homepageStatus === 200 && checked.checkScope === 'public-homepage' &&
    checked.postInstallCheck === 'not-run' && err.join('').includes('post-install checks') && cv2.writes().length === writes, err.join(''));
  const vPs = verSite(); const cv3 = makeCf({ hyperdrive: origin('east.connect.psdb.cloud') });
  const rv3 = await go(['add', '--kind', 'a', 'mystore', '--hyperdrive', HD, '--placement', 'none'], cv3, { env: { ...baseEnv, HYPERDRIVE_PROVIDER: 'planetscale', HYPERDRIVE_SQL_MODE: undefined }, extra: { siteFetchImpl: vPs.fetchImpl, checkFetch: async (u, i) => (new URL(u).pathname === '/_ocversions' ? new Response(JSON.stringify({ ok: true, table: false, complete: false }), { status: 200 }) : vPs.fetchImpl(u, i)) } });
  ok('#2366 planetscale (versions off): no /_ocversions call is made by the add, and a missing table is not a failure', !vPs.st.calls.some((c) => c.includes('/_ocversions') && c.startsWith('POST')) && rv3.code === 0, `${rv3.code} ${rv3.err} ${vPs.st.calls.join(' | ')}`);
}

// An install can write the admin password before its response reaches the CLI.
{
  const { installWordPress } = await imp('deploy/provision/ops.mjs');
  for (const status of [302, 503, 200]) {
    const path = join(work, `ambiguous-admin-${status}.json`);
    let attempts = 0, installedPassword, checkedPassword;
    const siteFetchImpl = async (url, init) => {
      if (!url.endsWith('/_install') || init.redirect !== 'manual') throw new Error('Unexpected install request.');
      attempts++;
      if (attempts === 1) {
        installedPassword = init.headers['x-admin-password'];
        return Response.json({ out: 'unreadable install result' });
      }
      return Response.json({ out: '{"installed":"already"}' });
    };
    const loginFetch = async (url, init) => {
      if (url !== 'https://blog.acme.workers.dev/wp-login.php' || init.redirect !== 'manual') throw new Error('Unexpected login request.');
      checkedPassword = new URLSearchParams(init.body).get('pwd');
      return status === 302
        ? new Response('', { status: 302, headers: { 'set-cookie': 'wordpress_logged_in_abc=x; path=/', location: '/wp-admin/' } })
        : new Response('', { status });
    };
    const r = await go(['add', '--kind', 'wp', 'blog', '--admin-file', path], makeCf(), { extra: {
      siteFetchImpl, loginFetch, install: (opts) => installWordPress({ ...opts, intervalMs: 1 }),
    } });
    const saved = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).password : null;
    const exactLogin = attempts === 2 && installedPassword && checkedPassword === installedPassword && saved === (status === 200 ? null : installedPassword);
    if (status === 200) {
      ok('ambiguous install reply: a rejected login removes the wrong password file and reports the existing site',
        r.code === 1 && exactLogin && !existsSync(path) && r.err.includes('database already held WordPress'), `${r.code} ${r.err}`);
    } else if (status === 302) {
      ok('ambiguous install reply: the original password logs in and the CLI reports success',
        r.code === 0 && exactLogin && !r.out.includes('"alreadyInstalled"'), `${r.code} ${r.err}`);
    } else {
      ok('ambiguous install reply: an unavailable login leaves the original password file and returns nonzero',
        r.code === 3 && exactLogin && !r.err.includes('database already held WordPress'), `${r.code} ${r.err}`);
    }
  }
}

// ---- pagefeather#2576: an install that answers "already installed", and the admin login in the check
{
  const A_ARGS = ['add', '--kind', 'a', 'mystore', '--hyperdrive', HD, '--placement', 'none'];
  // already installed: exit 1 after the site is made, no password in any file, the message says why
  const st = makeCf(); const af = join(work, 'already-admin.json');
  const r = await go([...A_ARGS, '--admin-file', af], st, { extra: { install: async () => ({ installed: true, already: true }) } });
  ok('already installed: the Worker was made and the exit is 1', r.code === 1 && st.scripts.has('mystore'), `${r.code} ${r.err}`);
  ok('already installed: no admin file is left (no password written)', !existsSync(af), 'the file is there');
  ok('already installed: the message says the database held WordPress and the old login applies', /already held WordPress/.test(r.err) && /old admin login still applies/.test(r.err), r.err);
  ok('already installed: the summary has no password file and says so', /"alreadyInstalled": true/.test(r.out) && /"passwordFile": null/.test(r.out), r.out);
  ok('already installed: the login probe is not sent', !r.checks.some((c) => c.path === '/wp-login.php'), JSON.stringify(r.checks));
  // the same for kind wp
  const sw = makeCf(); const wf = join(work, 'already-wp-admin.json');
  const rw = await go(['add', '--kind', 'wp', 'blog', '--admin-file', wf], sw, { extra: { install: async () => ({ installed: true, already: true }) } });
  ok('already installed (kind wp): exit 1 and no admin file', rw.code === 1 && !existsSync(wf), `${rw.code}`);
  // a fresh install: the check logs in with the admin file's password and passes
  const s2 = makeCf(); const f2 = join(work, 'fresh-admin.json');
  const site2 = makeSite();
  const r2 = await go([...A_ARGS, '--admin-file', f2], s2, { extra: { checkFetch: site2.fetchImpl } });
  const pw = JSON.parse(readFileSync(f2, 'utf8')).password;
  ok('a fresh install: the check passes and exit is 0', r2.code === 0 && /"check": "passed"/.test(r2.out), `${r2.code} ${r2.err}`);
  ok('a fresh install: the login probe sent the admin file password', site2.seen.some((c) => c.path === '/wp-login.php' && c.pwd === pw), JSON.stringify(site2.seen.map((c) => c.path)));
  // a site whose password is not the file's: the check FAILS and the exit is 1
  const s3 = makeCf(); const site3 = makeSite({ loginPwd: 'not-the-file-password' }); const f3 = join(work, 'wrong-admin.json');
  const r3 = await go([...A_ARGS, '--admin-file', f3], s3, { extra: { checkFetch: site3.fetchImpl } });
  const pw3 = JSON.parse(readFileSync(f3, 'utf8')).password; // the password of THIS run
  ok('a wrong password: the check is failed, not passed, exit 1', r3.code === 1 && /"check": "failed"/.test(r3.out) && /did not accept the password/.test(r3.err), `${r3.code} ${r3.out} ${r3.err}`);
  ok('a wrong password: the password is in no output', pw3.length >= 12 && pw3 !== pw && site3.seen.some((c) => c.pwd === pw3) && !r3.out.includes(pw3) && !r3.err.includes(pw3), 'leak');
  // verifyAdminLogin directly: right, wrong, no answer
  const origin = 'https://x.workers.dev';
  const good = await sa.verifyAdminLogin({ origin, password: 'p'.repeat(20), fetchImpl: makeSite({ loginPwd: 'p'.repeat(20) }).fetchImpl });
  const wrong = await sa.verifyAdminLogin({ origin, password: 'q'.repeat(20), fetchImpl: makeSite({ loginPwd: 'p'.repeat(20) }).fetchImpl });
  const none = await sa.verifyAdminLogin({ origin, password: 'p'.repeat(20), fetchImpl: async () => { throw new Error('down'); } });
  ok('verifyAdminLogin: right password ok, wrong password not ok, no answer not ok', good.ok === true && wrong.ok === false && none.ok === false, JSON.stringify([good, wrong, none]));
  // F2: no redirect is followed and the request has a time bound
  let sent = null;
  await sa.verifyAdminLogin({ origin, password: 'p'.repeat(20), fetchImpl: async (u, init) => { sent = init; return new Response('', { status: 200 }); } });
  ok('verifyAdminLogin: redirect is manual (the password is never sent on to a redirect target)', sent && sent.redirect === 'manual', JSON.stringify(sent && sent.redirect));
  ok('verifyAdminLogin: the request carries a time bound (an AbortSignal)', sent && sent.signal instanceof AbortSignal, String(sent && sent.signal));
  const keep = setInterval(() => {}, 10); // AbortSignal.timeout does not keep the loop alive
  const hung = await sa.verifyAdminLogin({ origin, password: 'p'.repeat(20), timeoutMs: 20, fetchImpl: (u, init) => new Promise((_, rej) => { if (init.signal) init.signal.addEventListener('abort', () => rej(new Error('aborted'))); else rej(new Error('no time bound')); }) });
  clearInterval(keep);
  ok('verifyAdminLogin: a site that never answers is not ok after the bound', hung.ok === false, JSON.stringify(hung));
  // pagefeather#4501: a login right after the upload can meet an edge without the new Worker: an empty 500 with no header of ours.
  const loginAfter = async (early, extra = {}) => {
    let asks = 0, paused = 0;
    const site = makeSite({ loginPwd: 'p'.repeat(20) });
    const r = await sa.verifyAdminLogin({ origin, password: 'p'.repeat(20), retryMs: 3000, waitMs: 9000, sleep: async (ms) => { paused += ms; }, fetchImpl: (u, init) => (early(++asks) || site.fetchImpl(u, init)), ...extra });
    return { r, asks, paused };
  };
  const slowLogin = await loginAfter((n) => (n <= 2 ? new Response('', { status: 500 }) : null));
  ok('4501: admin login: a new Worker that is not ready is asked again, then the login counts', slowLogin.r.ok === true && slowLogin.asks === 3 && slowLogin.paused === 6000, JSON.stringify(slowLogin));
  const noLogin = await loginAfter(() => new Response('', { status: 500 }));
  ok('4501: admin login: never ready fails at the limit and says the status', noLogin.r.ok === false && /HTTP 500/.test(noLogin.r.reason) && noLogin.paused === 9000, JSON.stringify(noLogin));
  const faultLogin = await loginAfter((n) => (n === 1 ? new Response('error', { status: 500 }) : null));
  ok('4501: admin login: a 500 with a body is judged at once', faultLogin.r.ok === false && faultLogin.asks === 1, JSON.stringify(faultLogin));
  // F3: a 302 that CLEARS the login cookie is not a login
  const cookieSite = (c) => async () => new Response('', { status: 302, headers: { 'set-cookie': c } });
  for (const [label, c, want] of [
    ['a real cookie', 'wordpress_logged_in_abc=admin%7C1234%7Ctok; path=/; HttpOnly', true],
    ['an empty value', 'wordpress_logged_in_abc=; path=/', false],
    ['a %20 value', 'wordpress_logged_in_abc=%20; path=/', false],
    ['Max-Age=0', 'wordpress_logged_in_abc=x; Max-Age=0; path=/', false],
    ['a past Expires', 'wordpress_logged_in_abc=x; expires=Thu, 01 Jan 1970 00:00:01 GMT; path=/', false],
    ['another cookie only', 'wordpress_test_cookie=WP%20Cookie%20check; path=/', false],
  ]) {
    const rc = await sa.verifyAdminLogin({ origin, password: 'p'.repeat(20), fetchImpl: cookieSite(c) });
    ok(`verifyAdminLogin: a 302 with ${label} is ${want ? 'ok' : 'not ok'}`, rc.ok === want, JSON.stringify(rc));
  }
  // F4: the admin file cannot be removed: say so, keep the path in the summary, exit 1
  const sf = makeCf(); const ff = join(work, 'stuck-admin.json');
  const rf = await go([...A_ARGS, '--admin-file', ff], sf, { extra: { install: async () => ({ installed: true, already: true }), removeFile: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } } });
  ok('a stuck admin file: exit 1, the path stays in the summary, the file is flagged as a wrong password', rf.code === 1 && existsSync(ff) && JSON.parse(rf.out).admin.passwordFile === ff && JSON.parse(rf.out).adminFileHoldsWrongPassword === true, `${rf.code} ${rf.out}`);
  ok('a stuck admin file: the message does not say it was removed and says it does NOT work', !/was removed/.test(rf.err) && /could NOT be removed and holds a password that does NOT work/.test(rf.err), rf.err);
}

// ---- pagefeather#394: worker add / update --kind wp carries the remote packs, from the bundle build-bundle.sh makes
// The b-dosql bundle is built with the packs ON by default: its zip modules are EMPTY and the packs are in <bundle>/../release. Before this,
// the standalone door read no packs for kind wp: the site had empty zips and no OPCACHE_REMOTE (503), and a build that kept the zips in the
// Worker held them in isolate memory (about 44 MiB, #394 probe), the memory the platform resets the object isolate for between requests.
{
  const { assetContentHash } = await imp('deploy/provision/cf.mjs');
  const sha = (b) => createHash('sha256').update(b).digest('hex');
  const EMPTY_ZIP = Buffer.from([0x50, 0x4b, 0x05, 0x06, ...new Array(18).fill(0)]);
  const FULL_ZIP = Buffer.alloc(40000, 7); // stands for the 19 and 21 MiB zips the opt-out build keeps in the Worker
  let bn = 0;
  async function makeB({ packs = true, empty = true, prefix = '', builtFor = 'BID' } = {}) {
    const out = join(work, `bundle-b-${++bn}`);
    mkdirSync(join(out, 'modules'), { recursive: true }); mkdirSync(join(out, 'release'), { recursive: true });
    writeStatic(join(out, 'release'), ''); writeStatic(join(out, 'release'), 'a.'); // pagefeather#4489
    // pagefeather#4472: as a real bundle, the module holds the build id and the sha256 of each pack as string literals.
    const oc = Buffer.from('opcache pack bytes'); const st = Buffer.from('site pack bytes!!');
    writeFileSync(join(out, 'modules', 'index.js'), `const built = ${JSON.stringify([builtFor, sha(oc), sha(st)])};\nexport default {}`);
    for (const z of ['site.zip', 'opcache.zip']) writeFileSync(join(out, 'modules', z), empty ? EMPTY_ZIP : FULL_ZIP);
    if (packs) {
      const files = [
        { asset: 'oc-1.zip', path: '/_pf/BID/oc-1.zip', size: oc.length, sha256: sha(oc), hash: await assetContentHash(oc, 'oc-1.zip'), kind: 'opcache', bytes: oc },
        { asset: 'st-1.zip', path: '/_pf/BID/st-1.zip', size: st.length, sha256: sha(st), hash: await assetContentHash(st, 'st-1.zip'), kind: 'site', bytes: st },
      ];
      const index = { schema: 1, buildId: 'BID', opcache: { id: 'BID', packs: [{ sha256: sha(oc) }] }, site: { id: 'BID', packs: [{ sha256: sha(st) }] }, files: files.map(({ bytes, ...f }) => f) };
      for (const f of files) writeFileSync(join(out, 'release', `${prefix}${f.asset}`), f.bytes);
      writeFileSync(join(out, 'release', `${prefix}remote-packs-index.json`), JSON.stringify(index) + '\n');
    }
    return { modules: join(out, 'modules'), release: join(out, 'release') };
  }
  const WPADD = ['add', '--kind', 'wp', 'bpacks'];
  const envB = (b, x = {}) => ({ ...baseEnv, BDOSQL_BUNDLE_DIR: b.modules, ...x });
  const real = { loadBundle: undefined }; // the default loader: the real bundle folder, not a stub

  // N sequential requests on the deployed site, modelled from what the upload holds (a reading, never a pass bar: AGENTS.md "What measured means").
  const packPaths = (manifest) => Object.keys(manifest).filter((f) => f.startsWith('/_pf/')).sort().join();
  const heldPrint = (label, st) => console.log(`INFO  ${label}: zip module bytes in the uploaded Worker = ${st.scripts.get('bpacks').zipBytes}`);

  const b1 = await makeB();
  const s1 = makeCf();
  const r1 = await go(WPADD, s1, { env: envB(b1), extra: real });
  const m1 = s1.scripts.get('bpacks') && s1.scripts.get('bpacks').meta;
  const bind1 = (m1 && m1.bindings) || [];
  ok('#394 add --kind wp from a remote-packs bundle: exit 0', r1.code === 0, `${r1.code} ${r1.err} ${r1.thrown && r1.thrown.message}`);
  ok('#394 the assets session is on the ACCOUNT script and holds both pack paths, with the static files (#4489)', s1.sessions && s1.sessions.length === 1 && s1.sessions[0].name === 'bpacks' && packPaths(s1.sessions[0].manifest) === '/_pf/BID/oc-1.zip,/_pf/BID/st-1.zip' && Object.hasOwn(s1.sessions[0].manifest, '/wp-includes/css/dashicons.min.css'), JSON.stringify(s1.sessions));
  ok('#394 the upload carries the assets jwt and run_worker_first /_pf/*', m1 && m1.assets && m1.assets.jwt === 'SESSION-JWT' && m1.assets.config.run_worker_first[0] === '/_pf/*', JSON.stringify(m1 && m1.assets));
  ok('#394 ASSETS bound once, OPCACHE_REMOTE and SITE_REMOTE on', bind1.filter((x) => x.type === 'assets' && x.name === 'ASSETS').length === 1 && bind1.some((x) => x.name === 'OPCACHE_REMOTE' && x.text === 'on') && bind1.some((x) => x.name === 'SITE_REMOTE' && x.text === 'on'), JSON.stringify(bind1.map((x) => x.name)));
  ok('#394 the session came before the script PUT', s1.calls.findIndex((c) => c.includes('assets-upload-session')) !== -1 && s1.calls.findIndex((c) => c.includes('assets-upload-session')) < s1.calls.findIndex((c) => c.startsWith('PUT ') && c.endsWith('/workers/scripts/bpacks')));
  ok('#394 the isolate-held bundle: the zip modules are the empty ones (22 bytes each) and the packs are served instead', !!s1.sessions && s1.scripts.get('bpacks') && s1.scripts.get('bpacks').zipBytes === 44, String(s1.scripts.get('bpacks') && s1.scripts.get('bpacks').zipBytes));
  heldPrint('remote packs', s1);

  // BDOSQL_PACKS_DIR names the release folder when it is not next to the modules
  const b2 = await makeB(); const elsewhere = join(work, 'elsewhere-b'); mkdirSync(elsewhere);
  for (const f of ['oc-1.zip', 'st-1.zip', 'remote-packs-index.json']) { writeFileSync(join(elsewhere, f), readFileSync(join(b2.release, f))); rmSync(join(b2.release, f)); }
  writeStatic(elsewhere, '');
  const s2 = makeCf(); const r2 = await go(WPADD, s2, { env: envB(b2, { BDOSQL_PACKS_DIR: elsewhere }), extra: real });
  ok('#394 BDOSQL_PACKS_DIR is read when set', r2.code === 0 && s2.sessions && s2.sessions.length === 1, `${r2.code} ${r2.err}`);

  // pagefeather#4472: the modules of another build beside these packs: refused before anything is made
  const bx = await makeB({ builtFor: 'NEWER' }); const sx = makeCf(); const rx = await go(WPADD, sx, { env: envB(bx), extra: real });
  ok('#4472 modules of another build: refused, nothing written', /are of build BID/.test(`${rx.err} ${rx.thrown && rx.thrown.message}`) && sx.writes().length === 0 && sx.buckets.size === 0 && sx.kvs.size === 0 && !sx.scripts.has('bpacks'), `${rx.code} ${rx.err} ${rx.thrown && rx.thrown.message} ${sx.writes()}`);

  // empty zips and no index: refused before anything is made (the site would answer 503)
  const b3 = await makeB({ packs: false, empty: true }); const s3 = makeCf(); const r3 = await go(WPADD, s3, { env: envB(b3), extra: real });
  ok('#394 empty pack zips and no remote-packs-index.json: refused (exit 2), nothing made', r3.code === 2 && /empty pack zips/.test(r3.err) && s3.writes().length === 0 && s3.buckets.size === 0 && !s3.scripts.has('bpacks'), `${r3.code} ${r3.err} ${s3.writes()}`);

  // the opt-out build (OPCACHE_REMOTE=0 at build): the zips ride in the Worker, no packs, as before
  const b4 = await makeB({ packs: false, empty: false }); const s4 = makeCf(); const r4 = await go(WPADD, s4, { env: envB(b4), extra: real });
  const m4 = s4.scripts.get('bpacks') && s4.scripts.get('bpacks').meta;
  ok('#394 a build with the zips kept (opt-out): exit 0, only the static files go up (#4489), no remote vars', r4.code === 0 && packPaths(s4.sessions?.[0]?.manifest ?? { '/_pf/none': 1 }) === '' && m4 && m4.assets && !m4.bindings.some((x) => x.name === 'OPCACHE_REMOTE' || x.name === 'SITE_REMOTE'), `${r4.code} ${r4.err}`);
  heldPrint('zips kept in the Worker', s4);

  // the knob cannot turn the packs off after the fact
  const b5 = await makeB(); const s5 = makeCf(); const r5 = await go(WPADD, s5, { env: envB(b5, { OPCACHE_REMOTE: '0' }), extra: real });
  ok('#394 OPCACHE_REMOTE=0 with a bundle that carries packs: refused (exit 2), no Worker made', r5.code === 2 && /cannot be turned off/.test(r5.err) && !s5.scripts.has('bpacks') && s5.buckets.size === 0, `${r5.code} ${r5.err}`);

  // a bundle with a tampered pack (SAME length, so the size check passes and the sha256 check is the one that runs) is refused before any bucket or KV is made
  const b6 = await makeB(); writeFileSync(join(b6.release, 'oc-1.zip'), 'opcache pack bytez'); const s6 = makeCf(); const r6 = await go(WPADD, s6, { env: envB(b6), extra: real });
  ok('#394 a same-size tampered pack: refused by the sha256 check, nothing written, no bucket, no KV, no Worker', r6.thrown && /sha256 does not match/.test(r6.thrown.message) && s6.writes().length === 0 && s6.buckets.size === 0 && s6.kvs.size === 0 && !s6.scripts.has('bpacks'), `${r6.code} ${r6.thrown && r6.thrown.message} ${s6.writes()}`);

  // a release folder holding BOTH engines (build-bundle.sh: a.-prefixed approach A files beside the b-dosql ones): kind wp gets its own packs only
  const b8 = await makeB(); const ap = Buffer.from('approach A pack');
  writeFileSync(join(b8.release, 'a.oc-9.zip'), ap);
  writeFileSync(join(b8.release, 'a.remote-packs-index.json'), JSON.stringify({ schema: 1, buildId: 'ABID', opcache: { id: 'ABID' }, site: null, files: [{ asset: 'oc-9.zip', path: '/_pf/ABID/oc-9.zip', size: ap.length, sha256: sha(ap), hash: await assetContentHash(ap, 'oc-9.zip'), kind: 'opcache' }] }) + '\n');
  const s8 = makeCf(); const r8 = await go(WPADD, s8, { env: envB(b8), extra: real });
  ok('#394 a two-engine release folder: the site gets the b-dosql packs, never approach A\'s', r8.code === 0 && s8.sessions && packPaths(s8.sessions[0].manifest) === '/_pf/BID/oc-1.zip,/_pf/BID/st-1.zip', `${r8.code} ${r8.err} ${JSON.stringify(s8.sessions)}`);

  // update: the packs go up again, the live ASSETS binding is not doubled
  const b7 = await makeB(); const su = makeCf(); seed(su, 'bpacks', [sa.TAG], [...WP, { type: 'assets', name: 'ASSETS' }, { type: 'plain_text', name: 'OPCACHE_REMOTE', text: 'on' }]);
  const ru = await go(['update', 'bpacks'], su, { env: envB(b7), extra: real });
  const mu = su.scripts.get('bpacks').meta;
  ok('#394 update --kind wp with packs: new jwt, one ASSETS, one OPCACHE_REMOTE, SITE_REMOTE on', ru.code === 0 && mu.assets && mu.assets.jwt === 'SESSION-JWT' && mu.bindings.filter((x) => x.name === 'ASSETS').length === 1 && mu.bindings.filter((x) => x.name === 'OPCACHE_REMOTE').length === 1 && mu.bindings.some((x) => x.name === 'SITE_REMOTE' && x.text === 'on'), `${ru.code} ${ru.err} ${ru.thrown && ru.thrown.message} ${JSON.stringify(mu.bindings && mu.bindings.map((x) => x.name))}`);

  // Exercise the package's real pin path with a stand-in GitHub release.
  const packageDir = join(work, 'published');
  copyPackage(pkgRoot, packageDir);
  const version = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')).version;
  const pinPath = join(packageDir, 'deploy/provision/bundle-pin.json');
  const published = await import(pathToFileURL(join(packageDir, 'deploy/provision/standalone.mjs')).href);
  const { buildManifest } = await imp('deploy/release/bundle-manifest.mjs');
  const b9 = await makeB();
  const entry = 'release-wp.js';
  const files = new Map([[entry, readFileSync(join(b9.modules, 'index.js'))]]);
  for (const name of ['site.zip', 'opcache.zip']) files.set(name, readFileSync(join(b9.modules, name)));
  const manifest = await buildManifest([...files].map(([name, bytes]) => ({ name, bytes })), {
    version, gitSha: 'g', buildId: 'BID', wrangler: '4', wordpress: '7',
    woocommerce: '11', compatibilityDate: '2026-07-01', mainModule: entry,
  });
  for (const name of ['remote-packs-index.json', 'oc-1.zip', 'st-1.zip']) files.set(name, readFileSync(join(b9.release, name)));
  files.set('wordpress-static.tar.gz', readFileSync(join(b9.release, 'wordpress-static.tar.gz'))); // pagefeather#4489
  manifest.assetsIndexSha256 = sha(files.get('remote-packs-index.json'));
  files.set('manifest.json', Buffer.from(JSON.stringify(manifest)));
  files.set('SHA256SUMS', Buffer.from([...files].map(([name, bytes]) => sha(bytes) + '  ' + name + '\n').join('')));
  const pin = { tag: 'v' + version, sha256: sha('approach A sums'), sha256Wp: sha(files.get('SHA256SUMS')) };
  writeFileSync(pinPath, JSON.stringify(pin));

  function releaseRun(cache, overrides = {}) {
    const asked = [];
    const bundleFetchImpl = async (url) => {
      const asset = new URL(url).pathname.split('/').pop();
      asked.push(asset);
      const bytes = overrides[asset] ?? files.get(asset);
      return bytes ? new Response(bytes) : new Response(null, { status: 404 });
    };
    return { asked, opts: {
      main: published.main, env: { ...baseEnv, XDG_CACHE_HOME: join(work, cache) },
      extra: { ...real, bundleFetchImpl },
    } };
  }

  const valid = releaseRun('valid-wp-cache');
  const free = makeCf({ plan: 'free' });
  const added = await go(WPADD, free, valid.opts);
  const uploaded = free.scripts.get('bpacks');
  ok('published wp add verifies the unprefixed bundle and uploads its entry point and remote packs on Free',
    added.code === 0 && valid.asked[0] === 'SHA256SUMS' && valid.asked.every((name) => !name.startsWith('a.'))
    && uploaded?.meta.main_module === entry && uploaded.mods.includes(entry) && !uploaded.meta.limits
    && packPaths(free.sessions?.[0]?.manifest || {}) === '/_pf/BID/oc-1.zip,/_pf/BID/st-1.zip',
    added.thrown?.message || added.err);

  const updating = releaseRun('update-wp-cache');
  const existing = makeCf({ plan: 'free' });
  seed(existing, 'bpacks', [sa.TAG], WP);
  const updated = await go(['update', 'bpacks'], existing, updating.opts);
  ok('published wp update verifies the unprefixed bundle and uploads new remote packs',
    updated.code === 0 && updating.asked[0] === 'SHA256SUMS' && existing.sessions?.length === 1
    && existing.scripts.get('bpacks')?.meta.main_module === entry, updated.thrown?.message || updated.err);

  const previewing = releaseRun('preview-wp-cache');
  const previewState = makeCf();
  const preview = await go(['preview', 'add', '--kind', 'wp', 'bpacks', '--admin-file', join(work, 'dry.admin.json'), '--json'],
    previewState, previewing.opts);
  ok('preview verifies the pinned bundle and plans remote packs without a cache or provider writes',
    preview.code === 0 && previewing.asked[0] === 'SHA256SUMS' && !existsSync(previewing.opts.env.XDG_CACHE_HOME)
      && previewState.writes().length === 0 && JSON.parse(preview.out).resources.some((r) => r.type === 'Worker pack assets'),
    preview.thrown?.message || preview.err);

  const tampered = releaseRun('tampered-wp-cache', { 'oc-1.zip': Buffer.from('opcache pack bytez') });
  const untouched = makeCf({ plan: 'free' });
  const blocked = await go(WPADD, untouched, tampered.opts);
  ok('published wp refuses a tampered pack before any Cloudflare writes',
    /oc-1\.zip.*checksum/.test(blocked.thrown?.message || blocked.err)
    && tampered.asked.includes('oc-1.zip') && untouched.writes().length === 0, blocked.thrown?.message || blocked.err);

  const override = releaseRun('wp-override-cache');
  override.opts.env.WP_MAIN = 'local.js';
  const overrideState = makeCf({ plan: 'free' });
  const rejected = await go(WPADD, overrideState, override.opts);
  ok('published wp refuses a local entry point override before downloading or writing',
    rejected.code === 2 && /WP_MAIN.*require BDOSQL_BUNDLE_DIR/.test(rejected.err)
    && override.asked.length === 0 && overrideState.writes().length === 0, rejected.err);

  delete pin.sha256Wp;
  writeFileSync(pinPath, JSON.stringify(pin));
  const unpinned = releaseRun('unpinned-wp-cache');
  const missing = makeCf({ plan: 'free' });
  const refused = await go(WPADD, missing, unpinned.opts);
  ok('published wp without a b-dosql pin refuses before any release downloads or Cloudflare writes',
    refused.code === 2 && /sha256Wp/.test(refused.err) && unpinned.asked.length === 0
    && missing.writes().length === 0, refused.thrown?.message || refused.err);
}

// Doctor reads Cloudflare and the homepage, with no Cloudflare writes or credentials on the site request.
{
  const cf = makeCf({ plan: 'free' });
  seed(cf, 'blog', [sa.TAG], WP);
  const seen = [];
  const extra = {
    loadBundle: async (kind) => ({ kind, tag: 'v9.9.9' }),
    siteFetchImpl: async (url, init) => {
      seen.push({ url, init });
      return new Response('homepage', { status: 200 });
    },
  };
  const r = await go(['doctor', 'blog'], cf, { extra });
  const report = r.out ? JSON.parse(r.out) : {};
  ok('doctor scopes HTTP 200 to the public homepage and disclaims the install check',
    report.site?.checkScope === 'public-homepage' && report.site?.postInstallCheck === 'not-run' &&
    /does not run the post-install checks/.test(r.err), r.err);
  ok('worker doctor reports active version, pinned bundle and public homepage with reads only',
    r.code === 0 && report.site?.version === 'v1' && report.bundle?.tag === 'v9.9.9'
    && report.site?.homepageStatus === 200 && report.site?.bindings.some((b) => b.name === 'PHP_RUNTIME')
    && cf.writes().length === 0 && seen[0]?.url === 'https://blog.acme.workers.dev/'
    && !seen[0].init.headers && seen[0].init.redirect === 'manual', r.err);

  const before = makeCf();
  const p = await go(['doctor', '--kind', 'a'], before, { extra });
  ok('worker doctor preflight checks the requested bundle without a paid-plan probe or a site request',
    p.code === 0 && JSON.parse(p.out).bundle.kind === 'a' && before.writes().length === 0 && seen.length === 1, p.err);

  const failed = await go(['doctor', 'blog'], cf, { extra: { ...extra, siteFetchImpl: async () => new Response(null, { status: 503 }) } });
  ok('worker doctor returns nonzero and reports the homepage failure', failed.code === 1 && JSON.parse(failed.out).site.homepageStatus === 503, failed.err);
}

// #3799: current settings alone cannot prove what historical deployments ran.
{
  const kvId = '1'.repeat(32);
  const project = { name: 'docs', deployment_configs: {}, latest_deployment: { id: 'new' }, canonical_deployment: { id: 'old' } };
  const older = { id: 'old', uses_functions: false };
  const latest = { id: 'new', uses_functions: false };
  for (const [label, rows, allow, extra = {}] of [
    ['all static', [latest, older], true],
    ['older Function', [latest, { ...older, uses_functions: true }], false],
    ['missing flag', [latest, { id: 'old' }], false],
    ['missing canonical', [latest], false],
    ['duplicate', [latest, older, older], false, { code: 2 }],
    ['no metadata', [latest, older], false, { noInfo: true, code: 2 }],
    ['count changed', [latest, older], false, { drift: true, code: 2 }],
    ['unreadable', [], false, { code: 2 }],
    ['current binding', [latest, older], false, { bound: true }],
  ]) {
    const deployment_configs = extra.bound ? { preview: { r2_buckets: { MEDIA: { name: 'pf-sa-blog-media' } } } } : {};
    const cf = makeCf({ pages: [{ ...project, deployment_configs }], history: rows, ...extra });
    seed(cf, 'blog', [sa.TAG], [...WP, { type: 'kv_namespace', name: 'OC_KV', namespace_id: kvId }]);
    cf.kvs.set(kvId, 'pf-sa-blog-oc');
    cf.buckets.add('pf-sa-blog-media');
    const r = await go(['remove', 'blog', '--delete-data', '--confirm', 'blog'], cf);
    ok('#3799 Pages history: ' + label, r.code === (extra.code ?? (allow ? 0 : 3)) &&
      cf.buckets.has('pf-sa-blog-media') === !allow && cf.kvs.has(kvId) === !(allow || extra.bound), r.err);
  }
}

// A proof of exclusive use includes later account pages, dispatch namespaces and Pages.
for (const [kind, inventory] of [
  ['a Worker on page two', { listPages: [['blog'], ['other']] }],
  ['a dispatch Worker', { dispatch: [{ type: 'r2_bucket', name: 'ALIAS', bucket_name: 'pf-sa-blog-media' }] }],
  ['a Pages preview', { pages: [{ deployment_configs: { preview: { r2_buckets: { ALIAS: { name: 'pf-sa-blog-media' } } } } }] }],
  ['an unreadable Pages inventory', { pagesDenied: true }],
]) {
  const cf = makeCf(inventory);
  seed(cf, 'blog', [sa.TAG], WP);
  if (inventory.listPages) seed(cf, 'other', [], [{ type: 'r2_bucket', name: 'ALIAS', bucket_name: 'pf-sa-blog-media' }]);
  cf.buckets.add('pf-sa-blog-media');
  const result = await go(['remove', 'blog', '--delete-data', '--confirm', 'blog'], cf);
  ok(`worker remove retains media when sharing is found or unproven in ${kind}`,
    result.code === (inventory.pagesDenied ? 2 : 3) && cf.buckets.has('pf-sa-blog-media') && !deletes(cf).some((line) => line.includes('/r2/')), result.err);
}

// pagefeather#3208: an account without Workers for Platforms answers the dispatch namespaces list 403 with code 10121 (measured
// 2026-12-19 on a Free account; recorded in pagefeather#2182). That means no namespaces, so the bucket and KV are deleted. Any other
// refusal of that list leaves sharing unproven: kept, exit 3.
{
  const kvId = '1'.padStart(32, '0');
  const setup = (init) => {
    const cf = makeCf(init); seed(cf, 'blog', [sa.TAG], [...WP, { type: 'kv_namespace', name: 'OC_KV', namespace_id: kvId }]);
    cf.buckets.add('pf-sa-blog-media'); cf.kvs.set(kvId, 'pf-sa-blog-oc');
    return cf;
  };
  const free = setup({ dispatchAnswer: { status: 403, code: 10121 } });
  const rf = await go(['remove', 'blog', '--delete-data', '--confirm', 'blog'], free);
  ok('Free account (dispatch list 403 code 10121): the Worker, the bucket and the KV namespace are deleted, exit 0',
    rf.code === 0 && !free.scripts.has('blog') && !free.buckets.has('pf-sa-blog-media') && !free.kvs.has(kvId) && !/LEFT BEHIND/.test(rf.err), `${rf.code} ${rf.err}`);
  // pagefeather#3534: a dispatch namespace item carries the script id at the top level (read back live on a Paid account), not under script.
  // A namespace Worker that binds neither resource must not block the delete, and one that binds the bucket must keep it.
  const withNs = setup({ dispatch: [{ type: 'plain_text', name: 'UNRELATED', text: 'x' }] });
  const rns = await go(['remove', 'blog', '--delete-data', '--confirm', 'blog'], withNs);
  ok('#3534 a dispatch namespace holds a Worker that shares nothing (item has a top-level id): the bucket and the KV namespace are deleted, exit 0',
    rns.code === 0 && !withNs.buckets.has('pf-sa-blog-media') && !withNs.kvs.has(kvId) && !/LEFT BEHIND/.test(rns.err), `${rns.code} ${rns.err}`);
  const foreign = setup({ dispatchAnswer: { status: 403, code: 10121 } });
  seed(foreign, 'other', [], [{ type: 'r2_bucket', name: 'X', bucket_name: 'pf-sa-blog-media' }]);
  const rfo = await go(['remove', 'blog', '--delete-data', '--confirm', 'blog'], foreign);
  ok('Free account: an account Worker that binds the bucket is still found, the bucket is kept (the other reads still run)',
    rfo.code === 3 && foreign.buckets.has('pf-sa-blog-media') && /another script binds it/.test(rfo.err), `${rfo.code} ${rfo.err}`);
  for (const [label, answer] of [
    ['403 with another code (10000)', { status: 403, code: 10000 }],
    ['404 with code 10121 (not the entitlement answer)', { status: 404, code: 10121 }],
    ['a 500', { status: 500, code: 10121 }],
    ['a network error', 'network'],
  ]) {
    const cf = setup({ dispatchAnswer: answer });
    const r = await go(['remove', 'blog', '--delete-data', '--confirm', 'blog'], cf);
    ok(`dispatch list refused as ${label}: exit 2, nothing deleted, names the unproven sharing`,
      r.code === 2 && cf.scripts.has('blog') && cf.buckets.has('pf-sa-blog-media') && cf.kvs.has(kvId) && deletes(cf).length === 0
      && /could not be read/.test(r.err), `${r.code} ${r.err}`);
  }
}

// pagefeather#3214: a list that could not be read is named (which list, the HTTP status, the Cloudflare code, the token permission to
// grant). pagefeather#4602: the command refuses before the first delete, so nothing is deleted, exit 2.
{
  const kvId = '1'.padStart(32, '0');
  const cases = [
    ['the Workers scripts list', { scriptsListDeniedOnce: true }, /the Workers scripts list could not be read \(HTTP 403, Cloudflare code 10000\)/, /Workers Scripts Read/],
    ['the dispatch namespaces list', { dispatchAnswer: { status: 403, code: 10000 } }, /dispatch namespaces list could not be read \(HTTP 403, Cloudflare code 10000\)/, /Workers Scripts Read/],
    ['the dispatch namespaces list (a 500)', { dispatchAnswer: { status: 500, code: 10001 } }, /dispatch namespaces list could not be read \(HTTP 500, Cloudflare code 10001\)/, /Workers Scripts Read/],
    ['the Pages projects list', { pagesDenied: true }, /the Pages projects list could not be read \(HTTP 403, Cloudflare code 10000\)/, /"Pages Read"/],
  ];
  for (const [label, init, shape, grant] of cases) {
    const cf = makeCf(init); seed(cf, 'blog', [sa.TAG], [...WP, { type: 'kv_namespace', name: 'OC_KV', namespace_id: kvId }]);
    cf.buckets.add('pf-sa-blog-media'); cf.kvs.set(kvId, 'pf-sa-blog-oc');
    const r = await go(['remove', 'blog', '--delete-data', '--confirm', 'blog'], cf);
    ok(`${label} unread: exit 2, and the message names the list, the status, the code and the permission`,
      r.code === 2 && cf.scripts.has('blog') && cf.buckets.has('pf-sa-blog-media') && cf.kvs.has(kvId) && shape.test(r.err) && grant.test(r.err), `${r.code} ${r.err}`);
  }
  const pagesDeployed = makeCf({ pages: [{ deployment_configs: {}, latest_deployment: { id: 'd' } }] });
  seed(pagesDeployed, 'blog', [sa.TAG], WP); pagesDeployed.buckets.add('pf-sa-blog-media');
  const rp = await go(['remove', 'blog', '--delete-data', '--confirm', 'blog'], pagesDeployed);
  ok('a Pages project with deployments is named as the reason sharing cannot be ruled out',
    rp.code === 3 && pagesDeployed.buckets.has('pf-sa-blog-media') && /Pages project has deployments/.test(rp.err), `${rp.code} ${rp.err}`);
}

// pagefeather#4602: a failed sharing read refuses BEFORE the first delete, so the printed advice works. Each case fails one read,
// then answers it (the advice is followed) and runs the same command again.
{
  const kvId = '1'.padStart(32, '0');
  const args = ['remove', 'blog', '--delete-data', '--confirm', 'blog'];
  const setup = (init, bindings = [...WP, { type: 'kv_namespace', name: 'OC_KV', namespace_id: kvId }]) => {
    const cf = makeCf(init); seed(cf, 'blog', [sa.TAG], bindings);
    cf.buckets.add('pf-sa-blog-media'); cf.kvs.set(kvId, 'pf-sa-blog-oc');
    return cf;
  };
  const cases = [
    ['the Workers scripts list', { scriptsListDeniedOnce: true }, () => {}],
    ['the dispatch namespaces list', { dispatchAnswer: { status: 403, code: 10000 } }, (cf) => { cf.dispatchAnswer = undefined; }],
    ['the Pages projects list', { pagesDenied: true }, (cf) => { cf.pagesDenied = false; }],
    ['one other script', { unreadable: ['other'] }, (cf) => { cf.unreadable = []; }],
  ];
  for (const [label, init, grant] of cases) {
    const cf = setup(init); seed(cf, 'other', [], []);
    const report = join(work, `4602-${label.replaceAll(' ', '-')}.json`);
    const r = await go([...args, '--report', report], cf);
    ok(`#4602 ${label} unread: exit 2, no DELETE, no write, no report file, and it says nothing was deleted`,
      r.code === 2 && deletes(cf).length === 0 && cf.writes().length === 0 && !existsSync(report) && cf.scripts.has('blog') && /Nothing was deleted\./.test(r.err),
      `${r.code} ${r.err}`);
    ok(`#4602 ${label} unread: the message says to run again and how to remove the site by hand, the bucket emptied first`,
      /run again/.test(r.err) && /this DELETES its database/.test(r.err) && r.err.includes(`CLOUDFLARE_ACCOUNT_ID=${ACCT} wrangler delete --name blog\n`)
      && /empty the bucket pf-sa-blog-media .*Empty Bucket/.test(r.err) && r.err.includes(`CLOUDFLARE_ACCOUNT_ID=${ACCT} wrangler r2 bucket delete pf-sa-blog-media`)
      && r.err.includes(`CLOUDFLARE_ACCOUNT_ID=${ACCT} wrangler kv namespace delete --namespace-id ${kvId}`)
      && r.err.includes(`on Cloudflare account ${ACCT}`) && everyCommandNamesTheAccount(r.err), r.err);
    grant(cf);
    const again = await go([...args, '--report', report], cf);
    ok(`#4602 ${label}: after the advice the same command removes the Worker, the bucket and the KV namespace, exit 0`,
      again.code === 0 && !cf.scripts.has('blog') && !cf.buckets.has('pf-sa-blog-media') && !cf.kvs.has(kvId), `${again.code} ${again.err}`);
  }

  const look = setup({ pagesDenied: true });
  const pv = await go(['preview', ...args], look);
  ok('#4602 preview refuses on the same unread list, with no write', pv.code === 2 && look.writes().length === 0 && /Pages projects list could not be read/.test(pv.err), `${pv.code} ${pv.err}`);

  const typed = setup({ pagesDenied: true });
  const lines = [];
  const original = globalThis.fetch;
  let siteCode;
  try {
    globalThis.fetch = typed.fetchImpl;
    siteCode = await shell.run(['site', 'remove', 'blog', '--edge', 'cloudflare', '--state', work, '--delete-data', '--confirm', 'blog'],
      baseEnv, { out: (m) => lines.push(String(m)), err: (m) => lines.push(String(m)), fetchImpl: typed.fetchImpl, sleep: async () => {} });
  } finally { globalThis.fetch = original; }
  ok('#4602 site remove says it in the site spelling, exit 2, and deletes nothing',
    siteCode === 2 && deletes(typed).length === 0 && /site remove blog: Nothing was deleted\./.test(lines.join('\n')) && !/worker remove/.test(lines.join('\n')), `${siteCode} ${lines.join(' ')}`);

  // MySQL with --keep-data: only the KV namespace is to be deleted.
  const my = makeCf({ pagesDenied: true }); seed(my, 'mystore', [sa.TAG], A); my.kvs.set(kvId, 'pf-sa-mystore-oc');
  const rm = await go(['remove', 'mystore', '--keep-data'], my);
  ok('#4602 approach A with --keep-data: an unread list refuses for the KV namespace, with no word of a database delete or of the media bucket',
    rm.code === 2 && deletes(my).length === 0 && my.scripts.has('mystore') && my.kvs.has(kvId) && !/DELETES its database/.test(rm.err) && !/r2 bucket delete/.test(rm.err), `${rm.code} ${rm.err}`);

  // Controls: a fact that a second run cannot change keeps the resource and still deletes the Worker.
  const bound = setup({ pagesDenied: true }, WP);
  seed(bound, 'other', [], [{ type: 'r2_bucket', name: 'X', bucket_name: 'pf-sa-blog-media' }]);
  const rb = await go(args, bound);
  ok('#4602 control: a binding that was found wins over an unread list: the bucket is kept, the Worker is deleted, exit 3',
    rb.code === 3 && !bound.scripts.has('blog') && bound.buckets.has('pf-sa-blog-media') && /another script binds it/.test(rb.err) && !/run again/.test(rb.err), `${rb.code} ${rb.err}`);
  const later = setup({ unreadable: ['other'] }, WP);
  seed(later, 'other', [], []); seed(later, 'third', [], [{ type: 'r2_bucket', name: 'X', bucket_name: 'pf-sa-blog-media' }]);
  const rl = await go(args, later);
  ok('#4602 control: a binding in a script after an unreadable one is found: kept, the Worker is deleted, exit 3',
    rl.code === 3 && !later.scripts.has('blog') && later.buckets.has('pf-sa-blog-media') && /another script binds it/.test(rl.err), `${rl.code} ${rl.err}`);
  const half = setup({ pagesDenied: true });
  seed(half, 'other', [], [{ type: 'r2_bucket', name: 'X', bucket_name: 'pf-sa-blog-media' }]);
  const rh = await go(args, half);
  ok('#4602 a bound bucket and an unproven KV namespace: refused for the KV namespace only',
    rh.code === 2 && deletes(half).length === 0 && /kv namespace delete/.test(rh.err) && !/r2 bucket delete/.test(rh.err), `${rh.code} ${rh.err}`);
  const named = setup({ pagesDenied: true }, [WP[0], { type: 'r2_bucket', name: 'MEDIA', bucket_name: 'someone-elses-bucket' }]);
  const rn = await go(args, named);
  ok('#4602 control: a bucket with another name is kept with no refusal, even with an unread list',
    rn.code === 3 && !named.scripts.has('blog') && !/run again/.test(rn.err), `${rn.code} ${rn.err}`);
  const history = setup({ scriptsListDeniedOnce: true, pages: [{ name: 'docs', deployment_configs: {}, latest_deployment: { id: 'd' } }], history: [{ id: 'd', uses_functions: true }] }, WP);
  const rhi = await go(args, history);
  ok('#4602 control: a Pages history that is not proven static keeps the bucket with no refusal and no "run again", also with an unread list',
    rhi.code === 3 && !history.scripts.has('blog') && history.buckets.has('pf-sa-blog-media') && /Pages project has deployments.*Workers scripts list could not be read \(HTTP 403, Cloudflare code 10000\)/.test(rhi.err) && !/run again/.test(rhi.err), `${rhi.code} ${rhi.err}`);
}

// pagefeather#4602 review: the account in every command, what stays, and the MySQL notice. pagefeather#4626: a Pages history and
// a KV title that were not read are failed reads.
{
  const kvId = '1'.padStart(32, '0');
  const args = ['remove', 'blog', '--delete-data', '--confirm', 'blog'];
  const project = { name: 'docs', deployment_configs: {}, latest_deployment: { id: 'd' } };
  const flat = [{ id: 'd', uses_functions: false }];
  const setup = (init, bindings = [...WP, { type: 'kv_namespace', name: 'OC_KV', namespace_id: kvId }]) => {
    const cf = makeCf(init); seed(cf, 'blog', [sa.TAG], bindings);
    cf.buckets.add('pf-sa-blog-media'); cf.kvs.set(kvId, 'pf-sa-blog-oc');
    return cf;
  };

  const failures = [
    ...[403, 500, 'network'].map((how) => [`the Pages history (${how})`, { pages: [project], history: flat, historyFail: how }, (cf) => { cf.historyFail = undefined; },
      /deployment history of these Pages projects could not be read: docs \(HTTP .*"Pages Read"/]),
    ['the Pages history (paging that cannot be used)', { pages: [project], history: flat, noInfo: true }, (cf) => { cf.noInfo = false; }, /docs \(HTTP 200, an answer whose list or paging cannot be used\)/],
    ...[403, 500, 'network'].map((how) => [`the KV title (${how})`, { titleFail: how }, (cf) => { cf.titleFail = undefined; },
      /title of KV namespace 0+1 could not be read \(HTTP .*"Workers KV Storage Read" or "Workers KV Storage Edit"/]),
  ];
  for (const [label, init, grant, shape] of failures) {
    const cf = setup(init);
    const report = join(work, `4626-${label.replace(/\W+/g, '-')}.json`);
    const r = await go([...args, '--report', report], cf);
    ok(`#4626 ${label} not read: exit 2, no DELETE, no write, no report file, and the read is named`,
      r.code === 2 && !r.thrown && deletes(cf).length === 0 && cf.writes().length === 0 && !existsSync(report) && shape.test(r.err), `${r.code} ${r.err}`);
    ok(`#4626 ${label} not read: the steps by hand hold the bucket and the KV namespace too, each on this account`,
      r.err.includes('wrangler r2 bucket delete pf-sa-blog-media') && r.err.includes(`wrangler kv namespace delete --namespace-id ${kvId}`) && everyCommandNamesTheAccount(r.err), r.err);
    grant(cf);
    const again = await go([...args, '--report', report], cf);
    ok(`#4626 ${label}: after the read answers, the same command removes all, exit 0`,
      again.code === 0 && !cf.scripts.has('blog') && !cf.buckets.has('pf-sa-blog-media') && !cf.kvs.has(kvId), `${again.code} ${again.err}`);
  }

  for (const [label, init, title, why] of [
    ['a history with Functions', { pages: [project], history: [{ id: 'd', uses_functions: true }] }, null, /could not be verified as entirely static/],
    ['a history row with no flag', { pages: [project], history: [{ id: 'd' }] }, null, /could not be verified as entirely static/],
    ['another KV title', {}, 'someone-elses-title', /its title is not the one pagefeather made/],
    ['a KV title that answers 404', { titleFail: 404 }, null, /or the namespace was not found/],
  ]) {
    const cf = setup(init);
    if (title) cf.kvs.set(kvId, title);
    const r = await go(args, cf);
    ok(`#4626 control: ${label} is a fact: the resource is kept, the Worker is deleted, exit 3, no "run again"`,
      r.code === 3 && !cf.scripts.has('blog') && cf.kvs.has(kvId) && why.test(r.err) && !/run again/.test(r.err) && everyCommandNamesTheAccount(r.err), `${r.code} ${r.err}`);
  }

  const half = setup({ pagesDenied: true });
  seed(half, 'other', [], [{ type: 'r2_bucket', name: 'X', bucket_name: 'pf-sa-blog-media' }]);
  const rh = await go(args, half);
  ok('#4602 a refusal lists what stays: a bound bucket beside an unproven KV namespace',
    rh.code === 2 && /not part of those steps.*\n  R2 bucket pf-sa-blog-media: another script binds it/.test(rh.err), rh.err);

  const mysql = () => { const cf = makeCf({ pagesDenied: true }); seed(cf, 'mystore', [sa.TAG], A); cf.kvs.set(kvId, 'pf-sa-mystore-oc'); return cf; };
  const my = mysql();
  const rm = await go(['remove', 'mystore', '--keep-data'], my);
  ok('#4602 approach A: the refusal starts with "Nothing was deleted", on lines, and lists the media bucket as staying',
    rm.code === 2 && rm.err.startsWith('error: worker remove mystore: Nothing was deleted.\n') && /\n  R2 bucket pf-sa-mystore-media: media files are data/.test(rm.err), rm.err);
  ok('#4602 approach A: the refusal holds the MySQL notice: the Hyperdrive ID, the database retained, PlanetScale billing, the account',
    rm.err.includes('Hyperdrive ID ' + HD) && rm.err.includes('MySQL database are retained') && rm.err.includes('PlanetScale database keeps billing')
    && rm.err.includes(`CLOUDFLARE_ACCOUNT_ID=${ACCT} wrangler hyperdrive delete`) && everyCommandNamesTheAccount(rm.err), rm.err);

  const json = mysql();
  const printed = [];
  const original = globalThis.fetch;
  try {
    globalThis.fetch = json.fetchImpl;
    await shell.run(['site', 'remove', 'mystore', '--edge', 'cloudflare', '--state', work, '--keep-data', '--json'],
      baseEnv, { out: (m) => printed.push(String(m)), err: () => {}, fetchImpl: json.fetchImpl, sleep: async () => {} });
  } finally { globalThis.fetch = original; }
  const message = JSON.parse(printed.at(-1)).error.message;
  ok('#4602 --json keeps the whole refusal: it is longer than 2000 characters and still starts with "Nothing was deleted"',
    message.length > 2000 && message.startsWith('error: site remove mystore: Nothing was deleted.\n') && message.includes('Hyperdrive ID ' + HD), `${message.length} ${message.slice(0, 200)}`);
}

// pagefeather#4602 second review.
{
  const args = ['remove', 'blog', '--delete-data', '--confirm', 'blog'];
  const setup = (init) => {
    const cf = makeCf(init); seed(cf, 'blog', [sa.TAG], WP); cf.buckets.add('pf-sa-blog-media');
    return cf;
  };

  // approach A with --delete-data: this refusal prints the MySQL notice too.
  const mysql = () => { const cf = makeCf(); seed(cf, 'mystore', [sa.TAG], A); return cf; };
  for (const verb of [['remove'], ['preview', 'remove']]) {
    const cf = mysql();
    const r = await go([...verb, 'mystore', '--delete-data', '--confirm', 'mystore'], cf);
    ok(`#4602 ${verb.join(' ')} of approach A with --delete-data names the account in its wrangler command`,
      r.code === 2 && cf.writes().length === 0 && /cannot delete MySQL data/.test(r.err) && everyCommandNamesTheAccount(r.err) && !r.err.includes('undefined'), r.err);
  }
  const json = mysql();
  const printed = [];
  const original = globalThis.fetch;
  try {
    globalThis.fetch = json.fetchImpl;
    await shell.run(['site', 'remove', 'mystore', '--edge', 'cloudflare', '--state', work, '--delete-data', '--confirm', 'mystore', '--json'],
      baseEnv, { out: (m) => printed.push(String(m)), err: () => {}, fetchImpl: json.fetchImpl, sleep: async () => {} });
  } finally { globalThis.fetch = original; }
  const message = JSON.parse(printed.at(-1)).error.message;
  ok('#4602 the same refusal with --json names the account too', /cannot delete MySQL data/.test(message) && everyCommandNamesTheAccount(message) && !message.includes('undefined'), message);

  // --json: only a long error block is kept from its start. Long progress before a short error gives the last 2000, as before.
  const { machine } = await imp('deploy/provision/site-command.mjs');
  const said = [...Array.from({ length: 80 }, (_, i) => `progress line ${i} ${'x'.repeat(40)}`), 'error: a short final reason'];
  const envelope = [];
  await machine('site remove', ['--json'], {}, { out: (m) => envelope.push(String(m)), err: () => {} }, async (cio) => { for (const l of said) cio.err(l); return 2; });
  const kept = JSON.parse(envelope.at(-1)).error.message;
  ok('#4602 --json: long progress and a short final error keep the last 2000 characters', said.join('\n').length > 2000 && kept === said.join('\n').slice(-2000), `${kept.length} ${kept.slice(0, 120)}`);

  // Pages loop: it stops at the first project not proven static, and keeps the failures before it.
  const pages = ['gone', 'docs', 'third'].map((name) => ({ name, deployment_configs: {}, latest_deployment: { id: 'd' } }));
  const stop = setup({ pages, history: [{ id: 'd', uses_functions: true }] });
  const rs = await go(args, stop);
  const histories = stop.calls.filter((c) => /\/pages\/projects\/[^/]+\/deployments/.test(c));
  ok('#4602 the history reads stop at the first project that is not static, and the failed read before it is still named',
    histories.length === 2 && !histories.some((c) => c.includes('/third/')) && rs.code === 3 && /entirely static.*gone \(HTTP 404/.test(rs.err), `${histories.length} ${rs.code} ${rs.err}`);

  // A gradual deployment of another Worker: its own advice, the check is as strict.
  const slow = setup({ gradual: ['other'] }); seed(slow, 'other', [], []);
  const rg = await go(args, slow);
  ok('#4602 another Worker in a gradual deployment: exit 2, no DELETE, advice to finish or roll it back, no permission advice',
    rg.code === 2 && deletes(slow).length === 0 && /gradual deployment \(no version at 100%\).*: other\. Finish or roll back the gradual deployment of each, and run again\./.test(rg.err)
    && !/Scripts Read|Pages Read/.test(rg.err), `${rg.code} ${rg.err}`);
  slow.gradual = [];
  const done = await go(args, slow);
  ok('#4602 after the deployment is finished the same command removes all', done.code === 0 && !slow.scripts.has('blog') && !slow.buckets.has('pf-sa-blog-media'), `${done.code} ${done.err}`);
}

// pagefeather#4636: a value from Cloudflare is checked before it is printed. A failed check never deletes more or refuses less.
{
  const args = ['remove', 'blog', '--delete-data', '--confirm', 'blog'];
  const dirty = 'evil\nerror: forged line \u001b[2J';
  const goodKv = '1'.padStart(32, '0');
  const badKv = 'not/hex ' + dirty;
  const clean = (text) => !/[^\x20-\x7e\n]/.test(text) && !/^error: forged/m.test(text);
  const kvBinding = (id) => ({ type: 'kv_namespace', name: 'OC_KV', namespace_id: id });
  // A KV id goes into a request path, so the stand-in holds the namespace under the encoded id.
  const setup = (init, id = goodKv, bindings = [...WP, kvBinding(id)]) => {
    const cf = makeCf(init); seed(cf, 'blog', [sa.TAG], bindings);
    cf.buckets.add('pf-sa-blog-media'); cf.kvs.set(encodeURIComponent(id), 'pf-sa-blog-oc');
    return cf;
  };
  const inJson = async (cf) => {
    const printed = [];
    const original = globalThis.fetch;
    try {
      globalThis.fetch = cf.fetchImpl;
      await shell.run(['site', 'remove', 'mystore', '--edge', 'cloudflare', '--state', work, '--keep-data', '--json'],
        baseEnv, { out: (m) => printed.push(String(m)), err: () => {}, fetchImpl: cf.fetchImpl, sleep: async () => {} });
    } finally { globalThis.fetch = original; }
    return JSON.parse(printed.at(-1)).error.message;
  };

  // 1. Worker names in the gradual-deployment sentence.
  const gradual = (names) => {
    const cf = setup({ gradual: names });
    for (const n of names) seed(cf, n, [], []);
    return cf;
  };
  for (const [label, names, said] of [
    ['a name with a newline and an escape sequence', ['other', dirty], 'cannot be read: other, and 1 with a name that cannot be shown.'],
    ['a name of 9000 characters, the only one', ['x'.repeat(9000)], 'cannot be read: 1 with a name that cannot be shown.'],
    ['a name of 256 characters', ['x'.repeat(256)], 'cannot be read: 1 with a name that cannot be shown.'],
    ['a name of 255 characters', ['x'.repeat(255)], `cannot be read: ${'x'.repeat(255)}.`],
    ['four names and two that cannot be shown', ['a1', 'a_2', 'a-3', 'a4', 'b b', 'c.c'], 'cannot be read: a1, a_2, a-3, and 1 more, and 2 with a name that cannot be shown.'],
  ]) {
    const cf = gradual(names);
    const r = await go(args, cf);
    ok(`#4636 gradual deployment, ${label}: exit 2, no DELETE, the same refusal and only names that can be shown`,
      r.code === 2 && deletes(cf).length === 0 && cf.writes().length === 0 && r.err.includes(said) && r.err.includes('Finish or roll back') && clean(r.err) && r.err.length < 3000, `${r.code} ${r.err.length} ${r.err.slice(0, 600)}`);
  }

  // The three longest names in both sentences, with the MySQL notice: --json keeps the message from its first line.
  const long = (prefix) => [1, 2, 3, 4].map((i) => `${prefix}${i}`.padEnd(255, 'x'));
  for (const [label, split, bare, shown] of [
    ['one name of 9000 characters', ['x'.repeat(9000)], [], []],
    ['three names of 255 characters in each sentence', long('g'), long('n'), [...long('g').slice(0, 3), ...long('n').slice(0, 3)]],
  ]) {
    const cf = makeCf({ gradual: split, noDeployments: bare }); seed(cf, 'mystore', [sa.TAG], A); cf.kvs.set(goodKv, 'pf-sa-mystore-oc');
    for (const n of [...split, ...bare]) seed(cf, n, [], []);
    const message = await inJson(cf);
    ok(`#4636 --json with ${label}: the message still starts with "Nothing was deleted"`,
      message.startsWith('error: site remove mystore: Nothing was deleted.\n') && message.length <= 8000 && shown.every((n) => message.includes(n)) && deletes(cf).length === 0, `${message.length} ${message.slice(0, 200)}`);
  }

  // 2. A KV id that is not 32 hex goes into no request, and the site is refused before the first DELETE.
  const badSentence = 'Cloudflare gave an id for the OC_KV namespace that is not 32 hex characters, so this command sends no request for that namespace and cannot remove the site. Running it again cannot change this.';
  const noKvRequest = (cf) => !cf.calls.some((c) => c.includes('/storage/kv/'));
  const refusedForId = (r, cf) => r.code === 2 && deletes(cf).length === 0 && cf.writes().length === 0 && noKvRequest(cf)
    && r.err.includes(`worker remove blog: Nothing was deleted.\n${badSentence}`)
    && r.err.includes(`Before you delete the Worker, open the Cloudflare dashboard of account ${ACCT}: Workers & Pages, the Worker blog, Settings, Bindings. Write down the namespace that OC_KV is bound to.`)
    && r.err.indexOf('Write down the namespace') < r.err.indexOf('wrangler delete --name blog')
    && r.err.includes('delete exactly the namespace that you wrote down, and only after you checked that no other Worker or Pages project uses it.')
    && !/kv namespace delete|with the title|pf-sa-blog-oc|and run again|then run again/.test(r.err) && clean(r.err);
  for (const [label, id] of [['a malformed id', badKv], ['32 upper-case hex characters', 'A'.repeat(32)], ['31 hex characters', '9'.repeat(31)], ['one dot', '.'], ['two dots', '..'], ['no id', null]]) {
    const cf = setup({}, id);
    const r = await go(args, cf);
    ok(`#4636 OC_KV with ${label}: refused, no request for it, no DELETE, the steps name the namespace by the binding`, refusedForId(r, cf), `${r.code} ${r.err}`);
  }
  const history = { pages: [{ name: 'docs', deployment_configs: {}, latest_deployment: { id: 'd' } }], history: [{ id: 'd', uses_functions: true }] };
  for (const [label, init, title] of [
    ['wins over an unproven item', history, 'pf-sa-blog-oc'],
    ['wins over another title', {}, 'another-title'],
    ['wins over a title read that would fail', { titleFail: 500 }, 'pf-sa-blog-oc'],
    ['wins over an unread list', { pagesDenied: true }, 'pf-sa-blog-oc'],
  ]) {
    const cf = setup(init, badKv); cf.kvs.set(encodeURIComponent(badKv), title);
    const r = await go(args, cf);
    ok(`#4636 a malformed id ${label}: refused, nothing is kept or deleted for it`, refusedForId(r, cf) && !/KV namespace [^\n]*:/.test(r.err), `${r.code} ${r.err}`);
  }
  const mysql = makeCf(); seed(mysql, 'mystore', [sa.TAG], [A[0], kvBinding(badKv)]);
  const rm = await go(['remove', 'mystore', '--keep-data'], mysql);
  ok('#4636 approach A with a malformed id: refused with the MySQL notice',
    rm.code === 2 && deletes(mysql).length === 0 && noKvRequest(mysql) && rm.err.includes(badSentence) && rm.err.includes('hyperdrive delete'), `${rm.code} ${rm.err}`);
  const usual = setup();
  const ru = await go(args, usual);
  ok('#4636 control: a 32 hex KV id is read and deleted as before', ru.code === 0 && deletes(usual).includes(`DELETE /accounts/${ACCT}/storage/kv/namespaces/${goodKv}`), `${ru.code} ${ru.err}`);
  const normal = setup({ pagesDenied: true });
  const rn = await go(args, normal);
  ok('#4636 control: a 32 hex KV id is in the refusal and in the command, as before',
    rn.code === 2 && rn.err.includes(`KV namespace ${goodKv} can be deleted`) && rn.err.includes(`Then run: CLOUDFLARE_ACCOUNT_ID=${ACCT} wrangler kv namespace delete --namespace-id ${goodKv}`) && !rn.err.includes('Write down'), rn.err);
  const pathOf = (id) => { try { return sa.removalResourcePath({ acct: ACCT }, { part: 'KV namespace', id }); } catch (e) { return `threw: ${e.message}`; } };
  ok('#4636 the request path of the removal refuses a KV id that is not 32 hex',
    [badKv, '.', '..', undefined].every((id) => String(pathOf(id)).startsWith('threw: the KV namespace id is not 32 hex characters')), `${pathOf(badKv)}`);
  ok('#4636 control: the request path of a 32 hex KV id is as before', pathOf(goodKv) === `/accounts/${ACCT}/storage/kv/namespaces/${goodKv}`, `${pathOf(goodKv)}`);

  const deleteFails = setup({ kvDeleteText: 'no\nmore\nerror: forged line \u001b[2J' });
  const rd = await go(args, deleteFails);
  ok('#4636 LEFT BEHIND with a 32 hex id: exit 3, the line is exact and clean',
    rd.code === 3 && clean(rd.err) && rd.err.includes(`LEFT BEHIND: KV namespace ${goodKv}: the delete failed (10000 no more error: forged line [2J). Verify nothing else uses it, then by hand, in a folder with no Wrangler configuration file (an account_id in such a file wins over CLOUDFLARE_ACCOUNT_ID): run: CLOUDFLARE_ACCOUNT_ID=${ACCT} wrangler kv namespace delete --namespace-id ${goodKv}`), `${rd.code} ${rd.err}`);

  // pagefeather#4682: the second bindings read cleans its error too, and a cleaned error keeps its status and errors.
  for (const [label, text, said] of [['dirty error text', 'no\nerror: forged line \u001b[2J ' + 'y'.repeat(600), '10001 no error: forged line [2J yyy'], ['normal error text', 'stand-in', '10001 stand-in']]) {
    const cf = setup({ failAfter: { name: 'blog', reads: 1, text } });
    const r = await go(args, cf);
    const message = r.thrown?.message ?? '';
    ok(`#4682 the second bindings read fails with ${label}: no DELETE, the thrown text is one line of at most 300 characters`,
      cf.verReads.blog === 1 && deletes(cf).length === 0 && message.includes(said) && message.length <= 300 && !/[^\x20-\x7e]/.test(message), `${r.code} ${message.length} ${message}`);
    ok(`#4682 the second bindings read fails with ${label}: the error keeps its status and errors`,
      r.thrown?.status === 500 && r.thrown?.errors?.[0]?.code === 10001, `${r.thrown?.status} ${JSON.stringify(r.thrown?.errors)}`);
  }
  // pagefeather#4682: the item with the bad id gets no step of its own in the list of proven items.
  const only = setup({}, badKv);
  const ro = await go(args, only);
  ok('#4682 a malformed id: the steps by hand are the bucket and the written-down namespace, and no other',
    ro.code === 2 && ro.err.split('\n').filter((l) => /^  Then\b/.test(l)).length === 2 && !ro.err.includes('Then check the namespaces'), ro.err);

  // pagefeather#4682: another Worker or Pages project binds the same bad id.
  const sharedSentence = 'Another Worker or Pages project binds the same id as OC_KV, so do not delete that namespace.';
  const pagesWith = (id) => ({ pages: [{ name: 'docs', deployment_configs: { production: { kv_namespaces: { C: { namespace_id: id } } } } }] });
  for (const [label, init, other] of [
    ['another Worker', {}, badKv],
    ['a Pages project', pagesWith(badKv), null],
  ]) {
    const cf = setup(init, badKv); if (other) seed(cf, 'other', [], [kvBinding(other)]);
    const r = await go(args, cf);
    ok(`#4682 ${label} binds the same malformed id: the refusal says so, has no step that deletes the namespace and does not print the id`,
      r.code === 2 && deletes(cf).length === 0 && cf.writes().length === 0 && noKvRequest(cf) && r.err.includes(`${badSentence}\n${sharedSentence}\n`)
      && !r.err.includes('delete exactly the namespace') && !r.err.includes('Write down the namespace') && !/kv namespace delete/.test(r.err) && !r.err.includes('not/hex') && clean(r.err), `${r.code} ${r.err}`);
  }
  for (const [label, mine, theirs] of [
    ['another malformed id on another Worker', kvBinding(badKv), kvBinding('other-bad-id')],
    ['no id on this site and none on another Worker', { type: 'kv_namespace', name: 'OC_KV' }, { type: 'kv_namespace', name: 'OC_KV' }],
    ['a null id on this site and on another Worker', kvBinding(null), kvBinding(null)],
    ['an empty id on this site and on another Worker', kvBinding(''), kvBinding('')],
  ]) {
    const cf = setup({}, badKv, [...WP, mine]); seed(cf, 'other', [], [theirs]);
    const r = await go(args, cf);
    ok(`#4682 control, ${label}: not called shared, the step for the written-down namespace stays`,
      r.code === 2 && deletes(cf).length === 0 && !r.err.includes(sharedSentence) && r.err.includes('delete exactly the namespace that you wrote down'), `${r.code} ${r.err}`);
  }

  // pagefeather#4683: an exit 3 writes no error line, so its --json message starts at its first line.
  const leftOver = makeCf({ kvDeleteText: 'n'.repeat(600) }); seed(leftOver, 'mystore', [sa.TAG], A); leftOver.kvs.set(goodKv, 'pf-sa-mystore-oc');
  const exit3 = await inJson(leftOver);
  ok('#4683 site remove --json with a failed delete (exit 3): the message is over 2000 characters and starts with its first line',
    exit3.length > 2000 && exit3.length <= 8000 && exit3.startsWith('kept: R2 bucket pf-sa-mystore-media: ') && exit3.includes(`LEFT BEHIND: KV namespace ${goodKv}: the delete failed (`), `${exit3.length} ${exit3.slice(0, 200)}`);

  // pagefeather#4684: the text of worker preview prints no provider value that fails its check; --json keeps the value.
  const look = async (argv, cf) => {
    const text = await go(['preview', ...argv], cf);
    const json = await go(['preview', ...argv, '--json'], cf);
    return { text, rows: text.out.split('\n'), report: json.out ? JSON.parse(json.out) : {} };
  };
  const badBucket = 'Bad_Bucket ' + dirty;
  const badBindings = [{ type: 'hyperdrive', name: 'HYPERDRIVE', id: HD }, { type: 'r2_bucket', name: 'MEDIA', bucket_name: badBucket }, kvBinding(badKv)];
  const upd = setup({}, goodKv); seed(upd, 'mystore', [sa.TAG], badBindings);
  const u = await look(['update', 'mystore', '--placement', 'none'], upd);
  ok('#4684 preview update text: a bad bucket name and a bad KV id are not printed',
    u.text.code === 0 && u.rows.includes('  retain R2 bucket (its name cannot be shown)') && u.rows.includes('  retain KV namespace (its id cannot be shown)')
    && !/Bad_Bucket|not\/hex|evil|forged/.test(u.text.out) && clean(u.text.out), `${u.text.code} ${u.text.out}${u.text.err}`);
  ok('#4684 preview update --json keeps the bucket name and the KV id as they are',
    u.report.resources?.some((r) => r.type === 'R2 bucket' && r.id === badBucket) && u.report.resources.some((r) => r.type === 'KV namespace' && r.id === badKv), JSON.stringify(u.report.resources));
  const rem = setup({}, goodKv); seed(rem, 'mystore', [sa.TAG], badBindings.filter((b) => b.name !== 'OC_KV'));
  const rmv = await look(['remove', 'mystore'], rem);
  ok('#4684 preview remove text: a bad bucket name is not printed, and --json keeps it',
    rmv.text.code === 0 && rmv.rows.some((l) => l.startsWith('  retain R2 bucket (its name cannot be shown) (media files are data'))
    && !/Bad_Bucket|evil|forged/.test(rmv.text.out) && clean(rmv.text.out) && rmv.report.resources?.some((r) => r.id === badBucket), `${rmv.text.code} ${rmv.text.out}${rmv.text.err}`);
  const badScheme = 'post\nerror: forged line \u001b[2J ' + 's'.repeat(100);
  const sch = setup({ hyperdrive: { id: HD, origin: { scheme: badScheme, host: 'db.example.test' } } }, goodKv); seed(sch, 'mystore', [sa.TAG], A);
  const s = await look(['update', 'mystore', '--placement', 'none'], sch);
  const warning = s.rows.find((l) => l.startsWith('  Warning: '));
  ok('#4684 preview text: a scheme with a newline stays in its one warning line, printable and bounded',
    s.text.code === 0 && warning === `  Warning: Hyperdrive config ${HD} points to post error: forged line [2J ${'s'.repeat(12)}, not MySQL. WordPress approach A needs MySQL.`
    && clean(s.text.out) && s.report.database?.scheme === badScheme, `${s.text.code} ${s.text.out}${s.text.err}`);
  // The reasons are made safe where they are built: a Cloudflare error code is the provider value in them.
  const codes = setup({ pagesCode: 'x\nerror: forged', pagesDenied: true }, goodKv); seed(codes, 'mystore', [sa.TAG], A); codes.kvs.set(goodKv, 'pf-sa-mystore-oc'); codes.scripts.delete('blog');
  const cr = await go(['preview', 'remove', 'mystore'], codes);
  ok('#4684 control: a reason or refusal with a bad Cloudflare error code has no forged line', clean(cr.out) && clean(cr.err) && /forged/.test(cr.out + cr.err), `${cr.code} ${cr.out}${cr.err}`);
  const plain = setup({ hyperdrive: { id: HD, origin: { scheme: 'mysql', host: 'db.example.test' } } }, goodKv); seed(plain, 'mystore', [sa.TAG], A); plain.kvs.set(goodKv, 'other-title');
  const first = `on Cloudflare account ${ACCT} (https://mystore.acme.workers.dev)`;
  const mysqlRow = `  retain MySQL through Hyperdrive ${HD} (host db.example.test)`;
  const pu = await look(['update', 'mystore', '--placement', 'none'], plain);
  ok('#4684 control: preview update text for normal values is as before, byte for byte', pu.text.out.trimEnd() === [
    `Preview worker update mystore ${first}`, '  Placement none', '  Bundle local. Overrides set: none.', mysqlRow,
    '  replace code Worker mystore', '  retain R2 bucket pf-sa-mystore-media', `  retain KV namespace ${goodKv}`, '  Write permissions are unverified.'].join('\n'), pu.text.out + pu.text.err);
  const pr = await look(['remove', 'mystore'], plain);
  ok('#4684 control: preview remove text for normal values is as before, byte for byte', pr.text.out.trimEnd() === [
    `Preview worker remove mystore ${first}`, mysqlRow, '  delete Worker mystore',
    '  retain R2 bucket pf-sa-mystore-media (media files are data, kept unless --delete-data (not available for approach A))',
    `  retain KV namespace ${goodKv} (its title is not the one pagefeather made for this site (pf-sa-mystore-oc), or the namespace was not found)`,
    '  Write permissions are unverified.'].join('\n'), pr.text.out + pr.text.err);
  const makeKv = setup({}, goodKv); seed(makeKv, 'blog', [sa.TAG], WP);
  const mk = await go(['preview', 'update', 'blog'], makeKv, { env: { ...baseEnv, OBJECT_CACHE_L2: 'on' } });
  ok('#4684 control: a KV namespace that update creates is shown by its title', mk.code === 0 && mk.out.split('\n').includes('  create KV namespace pf-sa-blog-oc'), `${mk.code} ${mk.out}${mk.err}`);

  // pagefeather#4682: the other bindings could not all be read, so it is not known who uses the namespace with the bad id.
  const unsureStart = 'It is not known if another Worker or Pages project uses that namespace, ';
  const flatHistory = { pages: [{ name: 'docs', deployment_configs: {}, latest_deployment: { id: 'd' } }], history: [{ id: 'd', uses_functions: true }] };
  const times = (text, part) => text.split(part).length - 1;
  for (const kind of ['a', 'wp']) {
    for (const [label, init, reason] of [
      ['a failed read', { scriptsListDeniedOnce: true }, 'Workers scripts list could not be read (HTTP 403, Cloudflare code 10000)'],
      ['an unproven Pages history', flatHistory, 'a Pages project has deployments whose history could not be verified as entirely static'],
    ]) {
      const cf = setup(init, badKv); if (kind === 'a') seed(cf, 'blog', [sa.TAG], A.map((b) => (b.name === 'OC_KV' ? kvBinding(badKv) : b)));
      const r = await go(kind === 'a' ? ['remove', 'blog', '--keep-data'] : args, cf);
      const line = r.err.split('\n').find((l) => l.startsWith(unsureStart)) ?? '';
      ok(`#4682 kind ${kind}, ${label}, a malformed id: the refusal says it is not known who uses the namespace, gives the reason once and keeps the delete step`,
        r.code === 2 && deletes(cf).length === 0 && times(r.err, unsureStart) === 1 && times(r.err, reason) === 1
        && (kind === 'a' ? line === `${unsureStart}because: ${line.slice(unsureStart.length + 9)}` && line.includes(reason) : line === `${unsureStart}for the reason that this text gives for the R2 bucket.`)
        && r.err.includes('delete exactly the namespace that you wrote down, and only after you checked') && clean(r.err), `${r.code} ${r.err}`);
    }
  }
  // pagefeather#4686: an id that is known to be shared is not also called unknown when a list was not read.
  const both = setup({ ...pagesWith(badKv), scriptsListDeniedOnce: true }, badKv);
  const rb = await go(args, both);
  ok('#4686 a shared malformed id with an unread list: the refusal says it is shared and does not say the use is not known',
    rb.code === 2 && deletes(both).length === 0 && rb.err.includes(sharedSentence) && rb.err.includes('Workers scripts list could not be read') && !rb.err.includes(unsureStart), `${rb.code} ${rb.err}`);
  const sure = await go(args, setup({}, badKv));
  ok('#4682 control: with every other binding read, the refusal does not say that the use is not known', sure.code === 2 && !sure.err.includes(unsureStart), sure.err);

  // 3. The account id: checked before the first request.
  for (const acct of ['a'.repeat(31), 'a'.repeat(32) + ';id', 'A'.repeat(32), dirty, '', undefined]) {
    const cf = setup();
    const error = await sa.readRemoval({ acct, token: TOKEN, fetchImpl: cf.fetchImpl }, { name: 'blog', deleteData: true }).then(() => null, (e) => e);
    ok(`#4636 account id ${JSON.stringify(acct)}: refused with no request at all, and the value is not printed`,
      error instanceof sa.Refusal && cf.calls.length === 0 && /Nothing was deleted\. The Cloudflare account id is not a 32 character hex id/.test(error.message) && clean(error.message), `${cf.calls.length} ${error?.message}`);
  }
  const fine = setup();
  const read = await sa.readRemoval({ acct: ACCT, token: TOKEN, fetchImpl: fine.fetchImpl }, { name: 'blog', deleteData: true });
  ok('#4636 control: a 32 hex account id reads the site as before', read.kind === 'wp' && fine.calls.length > 0 && deletes(fine).length === 0);

  // 4. Error text from Cloudflare, and the R2 bucket name.
  const text = 'no\nerror: forged line \u001b[2J \u202e';
  for (const [label, message, said] of [['dirty error text', text, '10001 no error: forged line [2J'], ['normal error text', 'stand-in', '10001 stand-in']]) {
    const cf = setup({ unreadable: ['other'], unreadableText: message }); seed(cf, 'other', [], []);
    const r = await go(args, cf);
    ok(`#4636 an unread script with ${label}: exit 2, no DELETE, the text is on one line`,
      r.code === 2 && deletes(cf).length === 0 && r.err.split('\n').some((l) => l.includes('could not be read (') && l.includes(said) && l.includes('run again')) && clean(r.err), `${r.code} ${r.err}`);
  }
  for (const [label, code, said] of [['dirty code', '1\n\u001b[2J', 'Cloudflare code 1 [2J)'], ['normal code', 10000, 'Cloudflare code 10000)']]) {
    const cf = setup({ pagesDenied: true, pagesCode: code });
    const r = await go(args, cf);
    ok(`#4636 an unread list with a ${label}: the refusal prints it on one line`, r.code === 2 && deletes(cf).length === 0 && r.err.includes(`(HTTP 403, ${said}`) && clean(r.err), r.err);
  }
  const media = (name) => ({ type: 'r2_bucket', name: 'MEDIA', bucket_name: name });
  for (const [label, bucket, shown, hand] of [
    ['a name that is not a bucket name', dirty, 'R2 bucket (its name cannot be shown)', `by hand: check the buckets on the R2 object storage page of the Cloudflare dashboard of account ${ACCT}. The bucket name that Cloudflare gave is not a valid R2 bucket name, so no command is printed`],
    ['another bucket name', 'someone-elses-bucket', 'R2 bucket someone-elses-bucket', `wrangler r2 bucket delete someone-elses-bucket`],
  ]) {
    const cf = setup({}, goodKv, [WP[0], media(bucket)]);
    const r = await go(args, cf);
    ok(`#4636 MEDIA names ${label}: kept as before, exit 3, the LEFT BEHIND line is checked`,
      r.code === 3 && !deletes(cf).some((c) => c.includes('/r2/')) && r.err.includes(`LEFT BEHIND: ${shown}: the binding names a bucket`) && r.err.includes(hand) && clean(r.err), `${r.code} ${r.err}`);
    const kept = makeCf(); seed(kept, 'mystore', [sa.TAG], [A[0], media(bucket)]);
    const rk = await go(['remove', 'mystore', '--keep-data'], kept);
    ok(`#4636 approach A with ${label}: the kept line is checked, exit 0`,
      rk.code === 0 && rk.err.includes(`  kept: ${shown}: media files are data`) && clean(rk.err), `${rk.code} ${rk.err}`);
  }

  // 5. A Worker with an empty deployment list is not a failed read.
  const none = setup({ noDeployments: ['other'] }); seed(none, 'other', [], []);
  const r5 = await go(args, none);
  ok('#4636 another Worker with no deployment: exit 2, no DELETE, its own sentence and no permission advice',
    r5.code === 2 && deletes(none).length === 0 && none.writes().length === 0 && r5.err.includes('these Workers have no deployment, so what they bind cannot be read: other. Check each one first;') && !/Scripts Read|gradual/.test(r5.err), `${r5.code} ${r5.err}`);
  const missing = setup({ noDeploymentList: ['other'] }); seed(missing, 'other', [], []);
  const r6 = await go(args, missing);
  ok('#4636 control: an answer with no deployment list is still a failed read',
    r6.code === 2 && deletes(missing).length === 0 && r6.err.includes('a script or project in those lists could not be read') && !r6.err.includes('have no deployment'), `${r6.code} ${r6.err}`);

  // 5b. An empty list is a fact only when the answer also says success.
  const unsaid = setup({ noSuccess: ['other'] }); seed(unsaid, 'other', [], []);
  const r7 = await go(args, unsaid);
  ok('#4636 an empty deployment list with no success flag is a failed read',
    r7.code === 2 && deletes(unsaid).length === 0 && r7.err.includes('a script or project in those lists could not be read') && !r7.err.includes('have no deployment'), `${r7.code} ${r7.err}`);
  const said5 = setup({ noDeployments: ['other'] }); seed(said5, 'other', [], []);
  const r8 = await go(args, said5);
  ok('#4636 the advice for a Worker with no deployment says to check it first',
    r8.code === 2 && deletes(said5).length === 0 && r8.err.includes('cannot be read: other. Check each one first; it can be a Worker that is being made now, so wait and run again. If it is not, deploy it, or delete it only if you own it and do not need it.'), r8.err);

  // The length limits of Cloudflare text.
  const longCode = setup({ pagesDenied: true, pagesCode: '7'.repeat(500) });
  const l1 = await go(args, longCode);
  ok('#4636 a long Cloudflare code is cut at 100 characters', l1.code === 2 && l1.err.includes(`Cloudflare code ${'7'.repeat(100)})`) && !l1.err.includes('7'.repeat(101)), l1.err.slice(0, 600));
  const longRead = setup({ unreadable: ['other'], unreadableText: 'z'.repeat(1000) }); seed(longRead, 'other', [], []);
  const l2 = await go(args, longRead);
  const quoted = /those lists could not be read \((.*?)\)\. /.exec(l2.err)?.[1] || '';
  ok('#4636 a long error of an unread script is cut at 200 characters', l2.code === 2 && quoted.length === 200 && quoted.endsWith('zzz'), `${quoted.length}`);
  const longDelete = setup({ kvDeleteText: 'y'.repeat(1000) });
  const l3 = await go(args, longDelete);
  ok('#4636 a long delete failure is cut at 300 characters', l3.code === 3 && l3.err.includes(`the delete failed (10000 ${'y'.repeat(294)}). `), l3.err.slice(0, 600));

  // Cloudflare text on the other ways out of the remove path: the ownership refusal and a thrown error.
  const nasty = 'no\nerror: forged line \u001b[2J ' + 'w'.repeat(1000);
  const oneBounded = (text) => clean(text) && text.includes('10001 no error: forged line [2J www') && !text.includes('w'.repeat(301));
  for (const [label, seeded, said] of [['an unlisted name', false, 'its settings read did not confirm that'], ['a listed name', true, 'its tags could not be read from its settings']]) {
    const cf = makeCf({ settingsText: nasty }); if (seeded) seed(cf, 'blog', [sa.TAG], WP);
    const r = await go(args, cf);
    ok(`#4636 the ownership refusal for ${label}: the error text is on one line and bounded`,
      r.code === 2 && cf.writes().length === 0 && r.err.split('\n').length === 1 && r.err.includes(said) && oneBounded(r.err), `${r.code} ${r.err.slice(0, 600)}`);
    const plain = makeCf({ settingsText: 'stand-in' }); if (seeded) seed(plain, 'blog', [sa.TAG], WP);
    const rp = await go(args, plain);
    ok(`#4636 control: the ownership refusal for ${label} with normal text`, rp.code === 2 && rp.err.includes(`${said} (10001 stand-in)`), rp.err);
  }
  for (const [label, knob, head, sent] of [
    ['the deployments read', (t) => ({ deployFail: { name: 'blog', text: t } }), 'worker remove deployments(blog) failed: ', false],
    ['the Worker DELETE', (t) => ({ workerDeleteText: t }), 'worker remove(blog) failed: ', true],
  ]) {
    for (const [kind, t] of [['dirty', nasty], ['normal', 'stand-in']]) {
      const cf = setup(knob(t));
      const r = await go(args, cf);
      const message = r.thrown?.message || '';
      ok(`#4636 ${label} fails with ${kind} text: the thrown error is one bounded line, and it is thrown as before`,
        r.code === undefined && (deletes(cf).length > 0) === sent && message.startsWith(head) && !message.includes('\n') && clean(message) && message.length <= 300
        && (kind === 'dirty' ? message.includes('no error: forged line [2J www') : message.endsWith(' stand-in')), `${r.code} ${deletes(cf).length} ${message.slice(0, 400)}`);
    }
  }

  // A Pages project name longer than a DNS label is not printed.
  for (const [label, project, said] of [['64 characters', 'p'.repeat(64), 'a project whose name cannot be shown (HTTP'], ['63 characters', 'p'.repeat(63), `${'p'.repeat(63)} (HTTP`]]) {
    const cf = setup({ pages: [{ name: project, deployment_configs: {}, latest_deployment: { id: 'd' } }] });
    const r = await go(args, cf);
    ok(`#4636 a Pages project name of ${label} in the refusal`,
      r.code === 2 && deletes(cf).length === 0 && r.err.includes(`could not be read: ${said}`) && (project.length <= 63 || !r.err.includes(project)), r.err);
  }
}

// pagefeather#3206: the kind is read again right before the DELETE. A name that turns into another kind between the two reads is refused,
// exit 2, nothing deleted, and nothing is sent after the first read of the kind changed.
{
  const HDB = [{ type: 'hyperdrive', name: 'HYPERDRIVE', id: HD }];
  const flips = [
    ['an approach A site that becomes a kind wp Worker (--keep-data)', A, WP, ['remove', 'mystore', '--keep-data'], 'mystore'],
    ['a kind wp Worker that becomes approach A (--delete-data)', WP, A, ['remove', 'blog', '--delete-data', '--confirm', 'blog'], 'blog'],
    ['an approach A site whose Hyperdrive binding is replaced by a PhpRuntime and a Hyperdrive binding (no kind)', A, [...WP, ...HDB], ['remove', 'mystore', '--keep-data'], 'mystore'],
  ];
  for (const [label, before, after, argv, name] of flips) {
    const cf = makeCf({ swapAfter: { name, reads: 1, bindings: after } });
    seed(cf, name, [sa.TAG], before);
    const r = await go(argv, cf);
    ok(`worker remove refuses ${label} between the reads: exit 2, no DELETE, names the change`,
      r.code === 2 && deletes(cf).length === 0 && /changed|kind/.test(r.err) && /Nothing was deleted/.test(r.err), `${r.code} ${r.err}`);
  }
  const same = makeCf();
  seed(same, 'mystore', [sa.TAG], A);
  const rs = await go(['remove', 'mystore', '--keep-data'], same);
  ok('worker remove still deletes when the kind is the same on the second read', !/changed/.test(rs.err) && deletes(same).some((c) => c.includes('/workers/scripts/mystore')), `${rs.code} ${rs.err}`);
}

// The explicit retry file scopes resource names to a single add and survives a refusal before upload.
{
  const stateFile = join(work, 'blog.retry.json');
  const args = ['add', '--kind', 'wp', 'blog', '--retry-file', stateFile];
  const cf = makeCf({ loseBucketResponse: true, kvCreateDenied: true });
  const l2On = { env: { ...baseEnv, OBJECT_CACHE_L2: 'on' } }; // #2648: the KV namespace is made only with L2 on
  const first = await go(args, cf, l2On);
  const bucket = [...cf.buckets][0];
  ok('worker add records a retry before R2 creation and accepts its lost reply without adopting the legacy bucket',
    first.thrown && typeof bucket === 'string' && /^pf-sa-blog-media-[a-f0-9]{20}$/.test(bucket)
    && existsSync(stateFile) && !cf.scripts.has('blog'), first.err);

  const wrong = await go(['add', '--kind', 'wp', 'another', '--retry-file', stateFile], cf);
  ok('worker add refuses a retry file for a different site', wrong.code === 2 && /retry file.*different/i.test(wrong.err), wrong.err);
  cf.kvCreateDenied = false;
  const second = await go(args, cf, l2On);
  ok('worker add retries using the same R2 bucket and completes once', second.code === 0 && cf.buckets.size === 1
    && cf.scripts.get('blog')?.bindings.find((b) => b.name === 'MEDIA')?.bucket_name === bucket && !existsSync(stateFile), second.err);
  const removed = await go(['remove', 'blog', '--delete-data', '--confirm', 'blog'], cf);
  ok('worker remove recognizes and cleans up the resources recorded on the resumed Worker',
    removed.code === 0 && cf.buckets.size === 0 && cf.kvs.size === 0, removed.err);
}

// #3040: a kind a retry with the default token file takes the reservation path, as a kind wp one does.
{
  const stateFile = join(work, 'mystore.retry.json');
  const args = ['add', '--kind', 'a', 'mystore', '--hyperdrive', HD, '--placement', 'none', '--retry-file', stateFile];
  const cf = makeCf({ kvCreateDenied: true });
  const first = await go(args, cf);
  ok('kind a with --retry-file and no --token-file: a refused first run keeps the retry file and makes no script',
    Boolean(first.thrown || first.code) && existsSync(stateFile) && !cf.scripts.has('mystore'), `${first.code} ${first.thrown && first.thrown.message} ${first.err}`);
  cf.kvCreateDenied = false;
  const second = await go(args, cf);
  ok('kind a retry with the default token file reserves the Worker, completes, and keeps mystore.token',
    second.code === 0 && cf.calls.includes(`POST /accounts/${ACCT}/workers/workers`) && existsSync(join(second.cwd, 'mystore.token')) && !existsSync(stateFile),
    `${second.code} ${second.thrown && second.thrown.message} ${second.err}`);
}

{
  const stateFile = join(work, 'upload-started.retry.json');
  const args = ['add', '--kind', 'wp', 'blog', '--retry-file', stateFile];
  const locked = makeCf();
  writeFileSync(stateFile + '.lock', 'held', { mode: 0o600 });
  const concurrent = await go(args, locked);
  ok('worker add refuses a retry file used by another invocation before any write',
    concurrent.code === 2 && /locked/.test(concurrent.err) && locked.writes().length === 0);
  rmSync(stateFile + '.lock');

  const garbage = 'private-text-from-the-wrong-file';
  writeFileSync(stateFile, garbage, { mode: 0o600 });
  const invalid = await go(args, locked);
  ok('worker add does not echo contents of an invalid retry file',
    invalid.code === 2 && /not valid JSON/.test(invalid.err) && !invalid.err.includes(garbage) && locked.writes().length === 0);
  rmSync(stateFile);

  const failed = makeCf({ failUpload: true });
  const first = await go(args, failed);
  ok('worker add records upload start even when Cloudflare refuses the operation',
    first.thrown && existsSync(stateFile + '.upload') && !failed.scripts.has('blog'));
  failed.failUpload = false;
  const before = failed.writes().length;
  const second = await go(args, failed);
  ok('worker add does not repeat an uncertain Worker upload', second.code === 2
    && /already reached the Worker upload/.test(second.err) && failed.writes().length === before, second.err);
}

{
  const retry = join(work, 'missing.retry.json');
  const args = ['add', '--kind', 'wp', 'blog', '--retry-file', retry, '--token-file', retry + '.token',
    '--admin-file', retry + '.admin'];
  const cf = makeCf({ failUpload: true });
  const failed = await go(args, cf);
  const before = cf.writes().length;
  const missing = await go([...args, '--resume'], cf);
  ok('a missing deployment directs the owner to manual abandonment and preserves the attempt',
    failed.thrown && missing.code === 2 && /abandon.*operator.md/i.test(missing.err)
    && cf.writes().length === before && missing.installs.length === 0
    && ['', '.claim', '.upload', '.token', '.admin'].every((suffix) => existsSync(retry + suffix)), missing.err);
  cf.reservations.get('blog').tags.push(sa.TAG);
  const uncertain = await go([...args, '--resume'], cf);
  ok('a marked Worker with unreadable settings gets no abandonment advice',
    uncertain.code === 2 && !/abandon/i.test(uncertain.err) && cf.writes().length === before);
}

// The record is absent and only the claim lookup fails (#4526).
{
  const retry = join(work, 'missing-retry'), made = [];
  const original = fs.lstatSync;
  try {
    fs.lstatSync = (path, ...args) => {
      if (path === retry + '.claim') throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      return original(path, ...args);
    };
    syncBuiltinESMExports();
    sa.noteEarlierRun({ made }, retry, 'blog');
  } finally {
    fs.lstatSync = original;
    syncBuiltinESMExports();
  }
  ok('an unreadable claim without a record still lists resources (#4526)',
    ['probe', 'reservation', 'bucket', 'kv', 'packs'].every(word => made.includes(word)), made.join(','));
}

// A regular file as parent makes every marker lookup fail with ENOTDIR (#4526).
{
  const parent = join(work, 'blocked-parent'), made = [];
  writeFileSync(parent, '');
  sa.noteEarlierRun({ made }, join(parent, 'retry'), 'blog');
  ok('unknown markers keep possible resources (#4526)',
    ['probe', 'reservation', 'bucket', 'kv', 'packs', 'script', 'route', 'install'].every(word => made.includes(word)), made.join(','));
}

// pagefeather#4461: a rerun of a retry file uses the credential files that it records.
{
  const retry = join(work, 'paths.retry.json'), admin = join(work, 'paths.admin.json'), token = join(work, 'paths.token');
  const other = join(work, 'paths.other');
  const args = (a = admin, t = token) => ['add', '--kind', 'wp', 'blog', '--retry-file', retry, '--admin-file', a, '--token-file', t];
  const cf = makeCf({ kvCreateDenied: true });
  const l2On = { env: { ...baseEnv, OBJECT_CACHE_L2: 'on' } };
  await go(args(), cf, l2On);
  const record = readFileSync(retry, 'utf8');
  const named = `It records the admin file ${admin} and the token file ${token}.`;
  for (const [what, run] of [['admin', args(other)], ['token', args(admin, other)], ['admin with --resume', [...args(other), '--resume']], ['token with --resume', [...args(admin, other), '--resume']]]) {
    const sent = cf.calls.length;
    const r = await go(run, cf);
    ok(`another ${what} path is refused and the recorded paths are named, with no request (#4461)`, r.code === 2 && r.err.includes(named)
      && cf.calls.length === sent && !existsSync(other) && readFileSync(retry, 'utf8') === record, r.err);
    const seen = await go(['preview', ...run.filter((x) => x !== '--resume')], cf);
    ok(`preview refuses another ${what} path as add does (#4461)`, seen.code === 2 && seen.err.includes(named) && cf.calls.length === sent, seen.err);
  }
  const good = JSON.stringify({ user: 'admin', site: 'blog', password: 'a'.repeat(32) }), goodToken = 'b'.repeat(48);
  const put = (file, text) => { rmSync(file, { force: true }); writeFileSync(file, text, { mode: 0o600 }); };
  for (const [what, a, t] of [['saved files', good, goodToken], ['empty files', '', '']]) {
    put(admin, a); put(token, t);
    const seen = await go(['preview', ...args()], cf);
    ok(`preview accepts the recorded ${what}, as add does (#4461)`, seen.code === 0 && readFileSync(admin, 'utf8') === a && readFileSync(token, 'utf8') === t, seen.err);
  }
  for (const [what, file, wrong] of [['admin file of another site', admin, good.replace('blog', 'other')], ['admin file that is not JSON', admin, 'x'], ['token file', token, 'short']]) {
    put(admin, good); put(token, goodToken); put(file, wrong);
    for (const run of [args(), ['preview', ...args()]]) {
      const sent = cf.calls.length, made = cf.writes().length;
      const r = await go(run, cf, l2On);
      ok(`a wrong ${what} at its recorded path: ${run[0]} says to move it away (#4461)`, r.code === 2
        && r.err.includes(`${file} is not what this add wrote, and it is not written over. Move it away, then run the same command again.`)
        && readFileSync(file, 'utf8') === wrong && cf.writes().length === made && (run[0] === 'preview' || cf.calls.length === sent), r.err);
    }
  }
  rmSync(token); // the printed step: the file is moved away
  cf.kvCreateDenied = false;
  const rerun = await go(args(), cf, l2On);
  ok('after the wrong file is moved away, the same command completes (#4461)', rerun.code === 0 && !existsSync(retry), rerun.err);
  const legacy = join(work, 'legacy.retry.json'), nonce = 'e'.repeat(20);
  writeFileSync(legacy, JSON.stringify({ account: ACCT, name: 'blog', kind: 'wp', hyperdrive: '', placement: '', nonce }) + '\n', { mode: 0o600 });
  const plain = ['add', '--kind', 'wp', 'blog', '--retry-file', legacy, '--admin-file', join(work, 'legacy.admin.json'), '--token-file', join(work, 'legacy.token')];
  const seen = await go(['preview', ...plain], makeCf());
  ok('preview of a record with no recorded paths checks only that each file is new (#4461)', seen.code === 0, seen.err);
  const old = await go(plain, makeCf());
  ok('a record from before #3040 with no token file or admin file still runs (#4461)', old.code === 0, old.err);
}

// pagefeather#4461: a folder that cannot take a credential file leaves no record, and the corrected command runs.
{
  const locked = join(work, 'read-only-folder');
  mkdirSync(locked, { mode: 0o500 });
  for (const [what, key, flag, folder] of [['admin file in an absent folder', 'admin', '--admin-file', join(work, 'no-folder')],
    ['token file in an absent folder', 'token', '--site-token-out', join(work, 'no-folder')], ['admin file in a folder that is not writable', 'admin', '--admin-file', locked]]) {
    if (folder === locked && process.getuid?.() === 0) continue; // root can write here (#4491)
    const at = join(work, `bad-${key}-${folder === locked ? 'ro' : 'gone'}`);
    const paths = { admin: at + '.admin', token: at + '.token' };
    const args = (p) => ['add', '--kind', 'wp', 'blog', '--retry-file', at + '.retry', '--admin-file', p.admin, '--token-file', p.token];
    const cf = makeCf();
    const bad = await go(args({ ...paths, [key]: join(folder, 'file') }), cf);
    ok(`an ${what} is refused with no retry file and no request (#4461)`, bad.code === 2
      && bad.err.includes(`the directory for ${flag} must exist and be writable`) && !existsSync(at + '.retry') && cf.calls.length === 0, bad.err);
    const good = await go(args(paths), cf);
    ok(`after an ${what}, the corrected command completes (#4461)`, good.code === 0, good.err);
  }
  chmodSync(locked, 0o700);
}

// Only the token folder disappears between attempts (#4491).
{
  const folder = join(work, 'token-only'), retry = join(work, 'token-only.retry');
  mkdirSync(folder);
  const args = ['add', '--kind', 'wp', 'blog', '--retry-file', retry, '--admin-file', retry + '.admin', '--token-file', join(folder, 'token')];
  const cf = makeCf({ kvCreateDenied: true });
  const opts = { env: { ...baseEnv, OBJECT_CACHE_L2: 'on' } };
  await go(args, cf, opts);
  const sent = cf.calls.length;
  rmSync(folder, { recursive: true });
  for (const kind of ['missing', 'regular file']) {
    if (kind === 'regular file') writeFileSync(folder, '', { mode: 0o700 });
    const r = await go(args, cf, opts);
    ok(`token folder is ${kind} on retry (#4491)`, r.code === 2 && cf.calls.length === sent
      && r.err.includes('the directory for --site-token-out must exist and be writable'), r.err);
  }
  const record = JSON.parse(readFileSync(retry, 'utf8'));
  writeFileSync(retry, JSON.stringify({ ...record, tokenFile: 42 }));
  const bad = await go(args, cf, opts);
  ok('a malformed credential path names the retry file (#4491)', bad.code === 2 && cf.calls.length === sent
    && bad.err.includes(retry) && !bad.err.includes('TypeError'), bad.err);
}

// pagefeather#4461: a record that names a folder that is gone, and recorded files that add does not take over.
{
  const folder = join(work, 'gone-folder'), retry = join(work, 'gone.retry.json');
  mkdirSync(folder);
  const admin = join(folder, 'admin.json'), token = join(folder, 'token');
  const args = (a = admin, t = token) => ['add', '--kind', 'wp', 'blog', '--retry-file', retry, '--admin-file', a, '--token-file', t];
  const cf = makeCf({ kvCreateDenied: true });
  const l2On = { env: { ...baseEnv, OBJECT_CACHE_L2: 'on' } };
  await go(args(), cf, l2On);
  rmSync(folder, { recursive: true, force: true });
  const sent = cf.calls.length;
  const seen = await go(['preview', ...args()], cf);
  ok('preview of an absent recorded file in an absent folder names the folder rule (#4461)', seen.code === 2
    && seen.err.includes('the directory for --admin-file must exist and be writable'), seen.err);
  const same = await go(args(), cf, l2On);
  ok('add refuses an absent recorded folder before any request (#4461)', same.code === 2
    && same.err.includes('the directory for --admin-file must exist and be writable') && cf.calls.length === sent, same.err);
  const moved = await go(args(join(work, 'gone.other'), token), cf, l2On);
  ok('another path is refused and says to make the recorded folder (#4461)', moved.code === 2
    && moved.err.includes(`First make the folder ${folder}: it is not there.`), moved.err);
  mkdirSync(folder);
  writeFileSync(admin, JSON.stringify({ user: 'admin', site: 'blog', password: 'a'.repeat(32) }), { mode: 0o600 });
  for (const [what, spoil] of [['with mode 0644', () => { writeFileSync(token, 'b'.repeat(48)); chmodSync(token, 0o644); }],
    ['that is a symlink', () => { writeFileSync(token + '.real', 'b'.repeat(48), { mode: 0o600 }); symlinkSync(token + '.real', token); }]]) {
    rmSync(token, { force: true });
    spoil();
    for (const run of [args(), ['preview', ...args()]]) {
      const made = cf.writes().length;
      const r = await go(run, cf, l2On);
      ok(`a recorded file ${what} is refused by ${run[0]} (#4461)`, r.code === 2
        && r.err.includes(`${token} is not what this add wrote`) && cf.writes().length === made, r.err);
    }
  }
  writeFileSync(retry + '.upload', JSON.stringify({ nonce: JSON.parse(readFileSync(retry, 'utf8')).nonce }) + '\n', { mode: 0o600 });
  for (const run of [args(join(work, 'gone.other'), token), ['preview', ...args(join(work, 'gone.other'), token)]]) {
    const r = await go(run, cf, l2On);
    ok(`with an upload mark and another path, ${run[0]} names the recorded paths, not --resume (#4461)`, r.code === 2
      && r.err.includes(`It records the admin file ${admin}`) && !r.err.includes('--resume'), r.err);
  }
}

// pagefeather#4459: the "is locked" refusal says that no record is beside the lock only when none is.
{
  for (const [what, suffix, bare] of [['no record', null, true], ['the retry file', '', false], ['the claim alone', '.claim', false]]) {
    const retry = join(work, `locked-${suffix === null ? 'none' : suffix.slice(1) || 'retry'}.json`);
    writeFileSync(retry + '.lock', '{"pid":1}', { mode: 0o600 });
    if (suffix !== null) writeFileSync(retry + suffix, '{}', { mode: 0o600 });
    const r = await go(['add', '--kind', 'wp', 'blog', '--retry-file', retry], makeCf());
    ok(`a lock beside ${what} ${bare ? 'says' : 'does not say'} that no record is beside it (#4459)`, r.code === 2
      && /is locked/.test(r.err) && r.err.includes('No record file is beside the lock') === bare
      && (!bare || r.err.includes('or the retry file was removed by hand')), r.err);
  }
}

{
  const retry = join(work, 'mysql.retry.json');
  const args = ['add', '--kind', 'a', 'blog', '--hyperdrive', HD, '--placement', 'none',
    '--retry-file', retry, '--admin-file', retry + '.admin', '--token-file', retry + '.token'];
  const cf = makeCf();
  const first = await go(args, cf, { extra: { install: async () => { throw Error('lost install response'); } } });
  const script = cf.scripts.get('blog');
  const before = cf.writes().length;
  const original = script.bindings;
  for (const [name, bindings] of [
    ['Hyperdrive ID', original.map((b) => b.name === 'HYPERDRIVE' ? { ...b, id: 'f'.repeat(32) } : b)],
    ['MEDIA bucket', original.map((b) => b.name === 'MEDIA' ? { ...b, bucket_name: 'another' } : b)],
    ['OC_KV', original.filter((b) => b.name !== 'OC_KV')],
    ['Worker kind', [...original, { type: 'durable_object_namespace', class_name: 'PhpRuntime', name: 'PHP' }]],
  ]) {
    script.bindings = bindings;
    const rejected = await go([...args, '--resume'], cf);
    ok('MySQL resume refuses changed ' + name, rejected.code === 2 && /active Worker bindings/.test(rejected.err)
      && cf.writes().length === before && rejected.installs.length === 0, rejected.err);
  }
  script.bindings = original;
  // pagefeather#4537: a resumed kind a install checks the static files too.
  const brokenFiles = () => { const good = makeSite(); return { asked: good.seen, fetchImpl: async (url, init) => (staticResponse(url) ? new Response('', { status: 404 }) : good.fetchImpl(url, init)) }; };
  const wrong = await go([...args, '--resume'], cf, { extra: { loadBundle: filesBundle, checkFetch: brokenFiles().fetchImpl } });
  ok('MySQL resume with a wrong static file: exit 1, the retry file is kept, the update with its placement is named before doctor',
    wrong.code === 1 && existsSync(retry) && /static GET .*HTTP 404/.test(wrong.err) && /compared the site with the static files of your local bundle\./.test(wrong.err)
    && !/release of this CLI/.test(wrong.err) && /To repair, run: pagefeather worker update blog --placement none /.test(wrong.err)
    && /then run: pagefeather worker update blog --placement none, then SPIKE_TOKEN=/.test(wrong.err), `${wrong.code} ${wrong.err}`);
  const other = await go([...args, '--resume'], cf, { extra: { loadBundle: filesBundle, checkFetch: makeSite({ failures: 3 }).fetchImpl } });
  ok('MySQL resume with a fault that is not a static file does not advise an update',
    other.code === 1 && existsSync(retry) && /post-install check FAILED/.test(other.err) && !/worker update|compared the site/.test(other.err), `${other.code} ${other.err}`);
  const noFiles = await go([...args, '--resume'], cf);
  ok('MySQL resume with a bundle that holds no static files: exit 3, the retry file is kept',
    noFiles.code === 3 && existsSync(retry) && /static files were NOT checked/.test(noFiles.err), `${noFiles.code} ${noFiles.err}`);
  let loadedKind = null;
  const good = makeSite();
  const resumed = await go([...args, '--resume'], cf, { extra: { loadBundle: async (kind) => { loadedKind = kind; return filesBundle(); }, checkFetch: good.fetchImpl } });
  const samples = (await filesBundle()).static.samples;
  ok('MySQL resume loads the bundle of its kind and asks for the three sample files',
    loadedKind === 'a' && samples.length === 3 && samples.every((s) => good.seen.some((x) => x.path.split('?')[0].endsWith(s.path.replace(/^\/?/, '/')))) && !existsSync(retry), `${loadedKind} ${JSON.stringify(good.seen.map((x) => x.path))}`);
  ok('MySQL resume finishes the saved install without a second upload',
    first.thrown && resumed.code === 0 && resumed.installs.length === 1
    && cf.writes().slice(before).every((call) => call.endsWith('/subdomain')), resumed.err);
}

// pagefeather#4537: the repair that a failed resume names works on an add that is not finished.
// The management API adds wp sites only; kind a is the other kind of the command line.
for (const [kind, addFlags, updateFlags] of [['a', ['--hyperdrive', HD, '--placement', 'none'], ['--placement', 'none']], ['wp', [], []]]) {
  const retry = join(work, `repair-${kind}.retry.json`);
  const args = ['add', '--kind', kind, 'blog', ...addFlags,
    '--retry-file', retry, '--admin-file', retry + '.admin', '--token-file', retry + '.token'];
  const cf = makeCf();
  await go(args, cf, { extra: { install: async () => { throw Error('lost install response'); } } });
  const mark = cf.writes().length;
  const uploaded = () => cf.writes().slice(mark).some((w) => w.startsWith('PUT ') && w.endsWith('/workers/scripts/blog'));
  const good = makeSite();
  const checkFetch = async (url, init) => (staticResponse(url) && !uploaded() ? new Response('', { status: 404 }) : good.fetchImpl(url, init));
  const tags = () => [...cf.scripts.get('blog').tags].sort().join();
  const before = tags();
  const failed = await go([...args, '--resume'], cf, { extra: { loadBundle: filesBundle, checkFetch } });
  const updated = await go(['update', 'blog', ...updateFlags], cf, { extra: { loadBundle: filesBundle, checkFetch } });
  ok(`kind ${kind}: update works on a site whose add is not finished: it keeps the attempt tag and the retry files`,
    failed.code === 1 && /static GET .*HTTP 404/.test(failed.err) &&
    failed.code === 1 && updated.code === 0 && uploaded() && /pagefeather-add-/.test(tags()) && tags() === before && existsSync(retry) && existsSync(retry + '.claim') && existsSync(retry + '.upload'),
    `${failed.code} ${updated.code} ${before} -> ${tags()} ${updated.err}`);
  const resumed = await go([...args, '--resume'], cf, { extra: { loadBundle: filesBundle, checkFetch, install: async () => ({ installed: true, already: true }) } });
  ok(`kind ${kind}: --resume after that update: exit 0, the retry file is removed`, resumed.code === 0 && !existsSync(retry), `${resumed.code} ${resumed.err}`);
}

// pagefeather#4537: the bundle load can take long, so the Worker is checked again after it.
for (const [what, change, text] of [
  ['the active version', (cf) => { cf.versionId = 'v2'; }, /active version changed/],
  ['the Worker ID', (cf) => { cf.reservations.get('blog').id = 'd'.repeat(32); }, /reservation could not be verified/],
]) {
  const retry = join(work, `late-${what.replaceAll(' ', '-')}.retry.json`);
  const args = ['add', '--kind', 'wp', 'blog', '--retry-file', retry, '--admin-file', retry + '.admin', '--token-file', retry + '.token'];
  const cf = makeCf();
  await go(args, cf, { extra: { install: async () => { throw Error('lost install response'); } } });
  const before = cf.writes().length;
  const r = await go([...args, '--resume'], cf, { extra: { loadBundle: async () => { change(cf); return filesBundle(); } } });
  ok(`resume refuses when ${what} changes while the release bundle loads: exit 2, no write`,
    r.code === 2 && text.test(r.err) && cf.writes().length === before && r.installs.length === 0 && existsSync(retry), `${r.code} ${r.err}`);
}

// #2900: a lost install response leaves the original credentials and deployment.
{
  const retry = join(work, 'resume.retry.json');
  const admin = join(work, 'resume.admin.json');
  const token = join(work, 'resume.token');
  const args = ['add', '--kind', 'wp', 'blog', '--retry-file', retry, '--admin-file', admin, '--token-file', token];
  const cf = makeCf();
  const first = await go(args, cf, { extra: { install: async () => { throw Error('lost install response'); } } });
  ok('resume fixture reached install and kept the original credential files', first.thrown && existsSync(admin) && existsSync(token));
  ok('the interrupted install names the exact resume command',
    first.thrown?.message.includes(`--retry-file '${retry}' --site-token-out '${token}' --admin-file '${admin}' --resume`));
  const before = cf.writes().length;
  const password = JSON.parse(readFileSync(admin, 'utf8')).password;
  const originalId = cf.reservations.get('blog').id;
  cf.reservations.get('blog').id = 'd'.repeat(32);
  const wrongId = await go([...args, '--resume'], cf);
  ok('resume refuses a Worker whose immutable ID changed even though its attempt tag matches',
    wrongId.code === 2 && cf.writes().length === before);
  cf.reservations.get('blog').id = originalId;
  const resumed = await go([...args, '--resume'], cf, { extra: { loadBundle: filesBundle, install: async ({ adminPassword, spikeToken }) => {
    if (adminPassword !== password || spikeToken !== readFileSync(token, 'utf8').trim()) throw Error('replaced credentials');
    return { already: true };
  } } });
  ok('resume verifies the existing install and does not re-upload or create storage',
    resumed.code === 0 && !existsSync(retry) && existsSync(admin) &&
    cf.writes().slice(before).every((call) => call.endsWith('/subdomain')) &&
    !resumed.out.includes(password) && !resumed.err.includes(password));
}

{
  const cf = makeCf({ loseClaimResponse: true, kvCreateDenied: true });
  const args = (suffix) => ['add', '--kind', 'wp', 'blog', '--retry-file', join(work, `claim-${suffix}.json`),
    '--token-file', join(work, `claim-${suffix}.token`), '--admin-file', join(work, `claim-${suffix}.admin.json`)];
  const l2On = { env: { ...baseEnv, OBJECT_CACHE_L2: 'on' } }; // #2648: the KV namespace is made only with L2 on
  const first = await go(args('owner'), cf, l2On);
  ok('resume records the immutable reservation when Cloudflare loses its reply',
    first.thrown && cf.reservations.size === 1 && cf.buckets.size === 1 && !cf.scripts.size);
  const writes = cf.writes().length;
  const conflict = await go(args('other'), cf, l2On);
  ok('resume refuses a conflicting reservation before it creates storage',
    conflict.code === 2 && cf.writes().length === writes);
  cf.kvCreateDenied = false;
  const done = await go(args('owner'), cf, l2On);
  ok('resume continues the saved reservation after storage setup stops',
    done.code === 0 && cf.reservations.size === 1 && cf.buckets.size === 1 && cf.scripts.has('blog'));
}

// A successful install must keep its admin file even if retry cleanup cannot finish.
for (const part of ['record', 'upload marker', 'missing record']) {
  const stateFile = join(work, `cleanup-${part}.retry.json`);
  const uploadFile = stateFile + '.upload';
  const adminFile = join(work, `cleanup-${part}.admin.json`);
  const blocked = part === 'upload marker' ? uploadFile : stateFile;
  let password;
  const result = await go(['add', '--kind', 'wp', 'blog', '--retry-file', stateFile, '--admin-file', adminFile], makeCf(), {
    extra: { install: async ({ adminPassword }) => {
      password = adminPassword;
      rmSync(blocked);
      if (part !== 'missing record') mkdirSync(blocked);
      return { installed: true };
    } },
  });
  ok(`retry cleanup with a ${part} preserves the successful exit and the live admin file`,
    result.code === 0 && typeof password === 'string' && existsSync(adminFile)
    && JSON.parse(readFileSync(adminFile, 'utf8')).password === password
    && JSON.parse(result.out).admin.passwordFile === adminFile
    && !result.out.includes(password) && !result.err.includes(password));
  if (part !== 'missing record') {
    ok(`retry cleanup names the leftover ${part} and retains the upload marker`,
      result.err.includes(blocked) && result.err.includes(uploadFile) && existsSync(uploadFile));
  } else {
    ok('retry cleanup removes the upload marker when the record is already gone', !existsSync(uploadFile));
  }
}

// #2901: recovery uses the owned site's database and media, and keeps data during Worker rollback.
function recoveryMedia(cf, sourceBucket) {
  const fetchImpl = cf.fetchImpl;
  const binary = Buffer.from([0, 1, 255]);
  const media = new Map([[sourceBucket, new Map([['uploads/dog.txt', binary]])]]);
  const getBucket = (bucket) => {
    if (!media.has(bucket)) media.set(bucket, new Map());
    return media.get(bucket);
  };
  const mediaFetch = async (url, init) => {
    const urlPath = new URL(url).pathname;
    const match = urlPath.match(/\/r2\/buckets\/([^/]+)\/objects(?:\/(.*))?$/);
    if (!match) return fetchImpl(url, init);
    const objects = getBucket(match[1]);
    const key = match[2];
    if (!key) {
      const prefix = new URL(url).searchParams.get('prefix');
      return Response.json({ success: true, result: [...objects].filter(([name]) => name.startsWith(prefix))
        .map(([name, data]) => ({ key: name, size: data.length, etag: 'fixture', http_metadata: { contentType: 'text/plain' } })) });
    }
    if (init.method === 'PUT') {
      objects.set(key, Buffer.from(init.body));
      cf.calls.push('PUT ' + key);
      return Response.json({ success: true });
    }
    return objects.has(key) ? new Response(objects.get(key), { headers: { etag: key.startsWith('_snapshots/') ? 'W/"fixture"' : '"fixture"' } }) : new Response(null, { status: 404 });
  };
  return { binary, getBucket, mediaFetch };
}

{
  const tokenFile = join(work, 'recovery.token');
  writeFileSync(tokenFile, 'site-recovery-fixture-token\n', { mode: 0o600 });
  const archive = join(work, 'recovery-backup');
  const cf = makeCf();
  seed(cf, 'blog', [sa.TAG], WP);
  const { binary, getBucket, mediaFetch } = recoveryMedia(cf, 'pf-sa-blog-media');
  let wrongBinding = false;
  const metadata = [
    { sql: 'CREATE TABLE wp_posts (ID INTEGER)' },
    { sql: 'CREATE TABLE wp_options (ID INTEGER)' },
    { sql: 'CREATE TABLE wp_users (ID INTEGER)' },
    { sql: 'INSERT INTO "wp_posts" ("ID") VALUES (?)', params: [1] },
    { end: true, rows: 1 },
  ].map((line) => JSON.stringify(line)).join('\n') + '\n';
  let selected = 'v1';
  let stale = true;
  cf.fetchImpl = async (url, init) => {
    const urlPath = new URL(url).pathname;
    if (urlPath.endsWith('/deployments')) {
      if (init.method === 'POST') {
        selected = JSON.parse(init.body).versions[0].version_id;
        cf.calls.push('POST deployment');
        return new Response(JSON.stringify({ success: true }));
      }
      return new Response(JSON.stringify({ result: { deployments: [{ created_on: '2026-12-17T00:00:00Z', versions: [{ version_id: stale ? 'v1' : selected, percentage: 100 }] }] } }));
    }
    if (urlPath.includes('/versions/')) {
      const bindings = wrongBinding && !urlPath.endsWith('/v1')
        ? [{ ...WP[0], class_name: 'AnotherRuntime' }, ...WP.slice(1)] : WP;
      return Response.json({ result: { resources: { bindings } } });
    }
    return mediaFetch(url, init);
  };
  const pub = async (url, init) => {
    if (new URL(url).pathname === '/_dbcounts') return Response.json({ rows: { wp_posts: 1, wp_options: 0, wp_users: 0 } });
    if (init.headers['x-spike-token'] !== 'site-recovery-fixture-token') return new Response(null, { status: 403 });
    return new Response(metadata);
  };
  // pagefeather#2967: status reads the same record as doctor --backup (inspectWorkerBackup), and reports verified, unrecorded or unreadable.
  const homepage = { siteFetchImpl: async () => new Response('homepage', { status: 200 }) };
  const statusBefore = await go(['status', 'blog'], cf, { extra: homepage });
  ok('status reports an unrecorded backup when the bucket holds no inspection record',
    statusBefore.code === 0 && JSON.parse(statusBefore.out).backup.state === 'unrecorded', statusBefore.thrown?.message || statusBefore.err);
  const backup = await go(['backup', 'blog', '--out', archive, '--token-file', tokenFile, '--writes-paused'], cf, { extra: { siteFetchImpl: pub } });
  ok('backup stores and verifies one data export and one binary upload for an owned Worker',
    backup.code === 0 && backup.out && JSON.parse(backup.out).objects === 1
      && existsSync(join(archive, 'manifest.json')) && !backup.out.includes('site-recovery-fixture-token'), backup.thrown?.message || backup.err);

  const refused = await go(['restore', 'blog', '--from', archive, '--token-file', join(work, 'restore-new.token'), '--keep-source'], cf);
  ok('restore refuses to overwrite an existing Worker', refused.code === 2 && /worker restore:/.test(refused.err) && !existsSync(join(work, 'restore-new.token')), refused.thrown?.message || refused.err);

  for (const [label, fixture] of [['foreign', makeCf()], ['unknown', makeCf({ tagsNull: ['blog'] })]]) {
    seed(fixture, 'blog', [], WP);
    const result = await go(['restore', 'blog', '--from', archive, '--token-file', join(work, 'restore-new.token'), '--keep-source'], fixture);
    ok('restore names its verb for ' + label + ' ownership', result.code === 2 && /worker restore:/.test(result.err)
      && !/worker add:/.test(result.err) && fixture.writes().length === 0, result.thrown?.message || result.err);
  }

  const inspect = await go(['doctor', 'blog', '--backup'], cf);
  ok('inspection reads the provider backup record from the owned media bucket',
    inspect.code === 0 && JSON.parse(inspect.out).backup.state === 'verified', inspect.thrown?.message || inspect.err);
  const statusVerified = await go(['status', 'blog'], cf, { extra: homepage });
  const sv = statusVerified.out ? JSON.parse(statusVerified.out) : {};
  ok('status reports the verified backup, the same record doctor --backup reads, with its time',
    statusVerified.code === 0 && sv.backup?.state === 'verified' && typeof sv.backup.verifiedAt === 'string'
    && JSON.stringify(sv.backup) === JSON.stringify(JSON.parse(inspect.out).backup), statusVerified.thrown?.message || statusVerified.err);
  const markerKey = [...getBucket('pf-sa-blog-media').keys()].find((k) => k.startsWith('_snapshots/worker-backup-'));
  const markerBytes = getBucket('pf-sa-blog-media').get(markerKey);
  getBucket('pf-sa-blog-media').set(markerKey, Buffer.from('{"not":"a record"}'));
  const statusBad = await go(['status', 'blog'], cf, { extra: homepage });
  const sb = statusBad.out ? JSON.parse(statusBad.out) : {};
  ok('status reports an unreadable backup record with the reason, and still reports the site',
    statusBad.code === 0 && sb.state === 'present' && sb.backup?.state === 'unreadable' && typeof sb.backup.reason === 'string' && sb.backup.reason.length > 0,
    statusBad.thrown?.message || statusBad.err);
  getBucket('pf-sa-blog-media').set(markerKey, markerBytes);
  const copied = join(archive, 'media-00000000');
  writeFileSync(copied, Buffer.from([0, 2, 255]));
  const before = cf.writes().length;
  const damaged = await go(['restore', 'target', '--from', archive, '--token-file', join(work, 'restore-new.token'), '--keep-source'], cf);
  ok('restore checks changed media before the first provider write',
    /did not match/.test(damaged.thrown?.message || '') && cf.writes().length === before);
  writeFileSync(copied, binary);
  const requests = [];
  const targetFetch = async (url, init) => {
    requests.push([url, init.method]);
    if (url.endsWith('/_dbcounts')) {
      return Response.json({ rows: requests.some((r) => r[1] === 'POST') ? { wp_posts: 1, wp_options: 0, wp_users: 0 } : {} });
    }
    return Response.json({ ok: init.body === metadata, rows: { wp_posts: 1, wp_options: 0, wp_users: 0 } });
  };
  const restored = await go(['restore', 'target', '--from', archive, '--token-file', join(work, 'restore-new.token'), '--keep-source'],
    cf, { extra: { siteFetchImpl: targetFetch } });
  ok('restore imports only into the newly provisioned site and verifies binary media',
    restored.code === 0 && restored.installs.length === 0 && requests.some(([url, method]) => url.endsWith('/_dbimport') && method === 'POST')
      && getBucket('pf-sa-target-media').get('uploads/dog.txt')?.equals(binary) && getBucket('pf-sa-blog-media').get('uploads/dog.txt').equals(binary),
    restored.thrown?.message || restored.err);
  // #3807: a visit can make the engine's own tables before the empty check. They do not stop the restore.
  // Any other name does, before a write.
  for (const [what, name, extra, imports] of [['only the engine tables', 'engine-only', {}, true],
    ['one more table named _wp_sqlite_mine', 'engine-and-mine', { _wp_sqlite_mine: 0 }, false]]) {
    const visited = { _wp_sqlite_global_variables: 1, _wp_sqlite_mysql_information_schema_tables: 0, _wp_frame: 1, _wp_plugin_hold: 0, ...extra };
    const sent = [];
    const result = await go(['restore', name, '--from', archive, '--token-file', join(work, `${name}.token`), '--keep-source'], cf, { extra: {
      siteFetchImpl: async (url, init) => {
        sent.push([init.method, new URL(url).pathname]);
        if (url.endsWith('/_dbcounts')) return Response.json({ rows: visited });
        return Response.json({ ok: init.body === metadata, rows: { wp_posts: 1, wp_options: 0, wp_users: 0 } });
      },
    } });
    const said = result.thrown?.message || result.err;
    ok(`#3807 a target with ${what} ${imports ? 'takes the import' : 'is refused before a write'}`,
      imports ? result.code === 0 && sent.some(([method]) => method === 'POST')
        : result.code !== 0 && /target database is not empty/.test(said) && !sent.some(([method]) => method === 'POST'), said);
  }
  // #4984: the last part answers with the row counts of its own transaction. A visit after it changes what
  // /_dbcounts would say, and the CLI does not ask. A wrong count in that answer still fails the restore.
  for (const [what, name, rows, passes] of [['a write after the last part', 'write-after', { wp_posts: 1, wp_options: 0, wp_users: 0 }, true],
    ['a wrong count in the last part', 'wrong-count', { wp_posts: 2, wp_options: 0, wp_users: 0 }, false],
    ['no counts in the last part', 'no-counts', undefined, false]]) {
    const sent = [];
    const result = await go(['restore', name, '--from', archive, '--token-file', join(work, `${name}.token`), '--keep-source'], cf, { extra: {
      siteFetchImpl: async (url, init) => {
        sent.push(new URL(url).pathname);
        if (url.endsWith('/_dbcounts')) return Response.json({ rows: sent.includes('/_dbimport') ? { wp_posts: 1, wp_options: 9, wp_users: 0 } : {} });
        return Response.json({ ok: true, rows });
      },
    } });
    const said = result.thrown?.message || result.err;
    ok(`#4984 ${what} ${passes ? 'passes' : 'fails'} the restore, with no read after the import`,
      (passes ? result.code === 0 : result.code !== 0 && /row counts do not match/.test(said)) && sent.join() === '/_dbcounts,/_dbimport', said || sent.join());
  }
  // #4984: an old site wrote its three request-frame tables into the dump and the manifest counts them. A site of
  // this build does not load their rows, so its answer does not name them.
  const oldArchive = join(work, 'old-frame-archive');
  cpSync(archive, oldArchive, { recursive: true });
  const oldManifest = JSON.parse(readFileSync(join(oldArchive, 'manifest.json'), 'utf8'));
  const oldLines = readFileSync(join(oldArchive, 'database'), 'utf8').trimEnd().split('\n');
  const oldEnd = JSON.parse(oldLines.pop());
  for (const [name, n] of [['_wp_frame', 2], ['_wp_frame_r2', 1], ['_wp_plugin_hold', 1]]) {
    oldLines.push(JSON.stringify({ sql: `CREATE TABLE ${name} (req TEXT)` }));
    for (let i = 0; i < n; i++) oldLines.push(JSON.stringify({ sql: `INSERT INTO "${name}" ("req") VALUES (?)`, params: [String(i)] }));
    oldEnd.rows += n;
    oldManifest.database.counts[name] = n;
    if (oldEnd.counts) oldEnd.counts[name] = n;
  }
  const oldData = Buffer.from([...oldLines, JSON.stringify(oldEnd)].join('\n') + '\n');
  writeFileSync(join(oldArchive, 'database'), oldData);
  Object.assign(oldManifest.database, { bytes: oldData.length, sha256: createHash('sha256').update(oldData).digest('hex') });
  writeFileSync(join(oldArchive, 'manifest.json'), JSON.stringify(oldManifest));
  const oldRestore = await go(['restore', 'old-frames', '--from', oldArchive, '--token-file', join(work, 'old-frames.token'), '--keep-source'], cf, { extra: {
    siteFetchImpl: async (url) => Response.json(url.endsWith('/_dbcounts') ? { rows: {} } : { ok: true, rows: { wp_posts: 1, wp_options: 0, wp_users: 0 } }),
  } });
  ok('#4984 an old backup with rows in the three request-frame tables restores', oldRestore.code === 0, oldRestore.thrown?.message || oldRestore.err);
  // #5135: an old backup has its UNIQUE indexes after the rows. The restore sends them before the rows; the
  // backup file is not changed.
  const fkArchive = join(work, 'old-order-archive');
  cpSync(archive, fkArchive, { recursive: true });
  const fkManifest = JSON.parse(readFileSync(join(fkArchive, 'manifest.json'), 'utf8'));
  const fkLines = readFileSync(join(fkArchive, 'database'), 'utf8').trimEnd().split('\n');
  const fkEnd = JSON.parse(fkLines.pop());
  // Tables come before rows in a dump.
  fkLines.splice(fkLines.findIndex((line) => line.includes('INSERT INTO')), 0, ...[
    { sql: 'CREATE TABLE wp_par (code TEXT)' },
    { sql: 'CREATE TABLE wp_chi (code TEXT REFERENCES wp_par (code))' },
  ].map((line) => JSON.stringify(line)));
  fkLines.push(...[
    { sql: 'INSERT INTO "wp_par" ("code") VALUES (?)', params: ['a'] },
    { sql: 'INSERT INTO "wp_chi" ("code") VALUES (?)', params: ['a'] },
    { sql: 'CREATE INDEX wp_chi__code ON wp_chi (code)' },
    { sql: 'CREATE TRIGGER wp_chi__t AFTER INSERT ON wp_chi BEGIN SELECT 1; END' },
    { sql: 'CREATE UNIQUE INDEX wp_par__code ON wp_par (code)' },
  ].map((line) => JSON.stringify(line)));
  fkEnd.rows += 2;
  Object.assign(fkManifest.database.counts, { wp_par: 1, wp_chi: 1 });
  if (fkEnd.counts) Object.assign(fkEnd.counts, { wp_par: 1, wp_chi: 1 });
  const fkData = Buffer.from([...fkLines, JSON.stringify(fkEnd)].join('\n') + '\n');
  writeFileSync(join(fkArchive, 'database'), fkData);
  Object.assign(fkManifest.database, { bytes: fkData.length, sha256: createHash('sha256').update(fkData).digest('hex') });
  writeFileSync(join(fkArchive, 'manifest.json'), JSON.stringify(fkManifest));
  let fkSent = '';
  const fkRestore = await go(['restore', 'old-order', '--from', fkArchive, '--token-file', join(work, 'old-order.token'), '--keep-source'], cf, { extra: {
    siteFetchImpl: async (url, init) => {
      if (url.endsWith('/_dbcounts')) return Response.json({ rows: {} });
      fkSent += init.body;
      return Response.json({ ok: true, rows: { wp_posts: 1, wp_options: 0, wp_users: 0, wp_par: 1, wp_chi: 1 } });
    },
  } });
  const fkDb = new DatabaseSync(':memory:');
  let fkError = '';
  try {
    for (const line of fkSent.trimEnd().split('\n')) {
      const r = JSON.parse(line);
      if (r.sql) fkDb.prepare(r.sql).run(...(r.params || []));
    }
  } catch (e) { fkError = e.message; }
  const fkMade = fkSent.trimEnd().split('\n').map((line) => (line ? JSON.parse(line).sql || '' : ''));
  const fkLastRow = fkMade.findLastIndex((sql) => sql.startsWith('INSERT'));
  ok('#5135 the plain index and the trigger stay after the rows',
    ['CREATE INDEX', 'CREATE TRIGGER'].every((kind) => fkMade.findIndex((sql) => sql.startsWith(kind)) > fkLastRow));
  ok('#5135 an old backup with a foreign key on a UNIQUE index sends the index before the rows, and keeps the file',
    fkRestore.code === 0 && fkSent && !fkError && fkDb.prepare('SELECT COUNT(*) AS n FROM wp_chi').get().n === 1
      && readFileSync(join(fkArchive, 'database')).equals(fkData), fkError || fkRestore.thrown?.message || fkRestore.err);
  // #5135: the reorder stops at the end record, so an index line behind it is still refused.
  const afterEnd = Buffer.concat([fkData, Buffer.from(JSON.stringify({ sql: 'CREATE UNIQUE INDEX late ON wp_par (code)' }) + '\n')]);
  writeFileSync(join(fkArchive, 'database'), afterEnd);
  Object.assign(fkManifest.database, { bytes: afterEnd.length, sha256: createHash('sha256').update(afterEnd).digest('hex') });
  writeFileSync(join(fkArchive, 'manifest.json'), JSON.stringify(fkManifest));
  let lateSent = '';
  const lateRestore = await go(['restore', 'late-line', '--from', fkArchive, '--token-file', join(work, 'late-line.token'), '--keep-source'], cf, { extra: {
    siteFetchImpl: async (url, init) => {
      if (url.endsWith('/_dbcounts')) return Response.json({ rows: {} });
      lateSent += init.body;
      return Response.json({ ok: true, rows: { wp_posts: 1, wp_options: 0, wp_users: 0, wp_par: 1, wp_chi: 1 } });
    },
  } });
  ok('#5135 an index line after the end record is refused', lateRestore.code !== 0 && !lateSent
    && /unexpected trailing records/.test(lateRestore.thrown?.message || lateRestore.err), lateRestore.thrown?.message || lateRestore.err);
  // #5084: a backup without the mark whose rows hold a whole number beyond 2^53 - 1 restores, with a warning.
  const bigRestore = async (name, value, mark) => {
    const big = join(work, `${name}-archive`);
    cpSync(archive, big, { recursive: true });
    const manifest = JSON.parse(readFileSync(join(big, 'manifest.json'), 'utf8'));
    const lines = readFileSync(join(big, 'database'), 'utf8').trimEnd().split('\n');
    const end = JSON.parse(lines.pop());
    delete end.ints;
    if (mark) end.ints = 'exact';
    lines.push(JSON.stringify({ sql: 'CREATE TABLE wp_big (v)' }), JSON.stringify({ sql: 'INSERT INTO "wp_big" ("v") VALUES (?)', params: [value] }));
    end.rows += 1;
    manifest.database.counts.wp_big = 1;
    if (end.counts) end.counts.wp_big = 1;
    const data = Buffer.from([...lines, JSON.stringify(end)].join('\n') + '\n');
    writeFileSync(join(big, 'database'), data);
    Object.assign(manifest.database, { bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') });
    writeFileSync(join(big, 'manifest.json'), JSON.stringify(manifest));
    return go(['restore', name, '--from', big, '--token-file', join(work, `${name}.token`), '--keep-source'], cf, { extra: {
      siteFetchImpl: async (url) => Response.json(url.endsWith('/_dbcounts') ? { rows: {} } : { ok: true, rows: { wp_posts: 1, wp_options: 0, wp_users: 0, wp_big: 1 } }),
    } });
  };
  const bigOld = await bigRestore('big-old', 2 ** 63, false);
  ok('#5084 an old backup with a whole number above 2^53 restores with a warning that names the table',
    bigOld.code === 0 && /warning: table "wp_big"/.test(bigOld.err), bigOld.thrown?.message || bigOld.err);
  const bigQuiet = [await bigRestore('big-none', Number.MAX_SAFE_INTEGER, false), await bigRestore('big-new', 2 ** 63, true)];
  ok('#5084 no warning for an old backup without such a number, or for a marked one',
    bigQuiet.every((r) => r.code === 0 && !/above 2\^53/.test(r.err)), bigQuiet.map((r) => r.thrown?.message || r.err).join(' '));
  // #3807: a fresh route returned a 404 on the first import after an empty
  // counts response. The client cannot tell whether the write took effect.
  const attempts = [];
  const routes = [];
  const failedImport = await go(['restore', 'partial-sqlite', '--from', archive,
    '--token-file', join(work, 'partial-sqlite.token'), '--keep-source'], cf, { extra: {
    fetchImpl: async (url, init) => {
      if (url.endsWith('/partial-sqlite/subdomain') && init.method === 'POST') routes.push(JSON.parse(init.body).enabled);
      return cf.fetchImpl(url, init);
    },
    siteFetchImpl: async (url, init) => {
      attempts.push([init.method, new URL(url).pathname]);
      if (url.endsWith('/_dbcounts')) return Response.json({ rows: {} });
      return new Response('Not found', { status: 404 });
    },
  } });
  const stopped = failedImport.thrown?.message || failedImport.err;
  ok('#3807 a 404 on SQLite import stops after one write, disables the target and gives cleanup steps',
    failedImport.code !== 0 && /SQLite restore part 1 did not verify \(HTTP 404\)/.test(stopped)
      && stopped.includes('worker remove partial-sqlite --delete-data --confirm partial-sqlite')
      && JSON.stringify(attempts) === JSON.stringify([['GET', '/_dbcounts'], ['POST', '/_dbimport']])
      && routes.length === 2 && routes[0] === true && routes[1] === false
      && getBucket('pf-sa-partial-sqlite-media').size === 0 && getBucket('pf-sa-blog-media').get('uploads/dog.txt').equals(binary),
    stopped);
  // #3807: a new workers.dev address can refuse a request at the edge after it has answered. The Worker did not get it.
  // With accept: application/json the refusal is a JSON body of Cloudflare (measured 2026-12-29). Only that, or the plain
  // text 1042, is sent again, for 90 s of real time.
  const cfError = (status, code, more = { cloudflare_error: true }) => Response.json(
    { title: `Error ${code}: Script not found`, status, error_code: code, error_name: 'worker_script_not_found', retryable: false, ...more },
    { status, headers: { 'cf-ray': '9f0ec4b1a2b3c4d5-DTW' } });
  const html = (status) => new Response('<!DOCTYPE html><title>Page not found</title>', { status, headers: { 'content-type': 'text/html' } });
  const refusals = [['JSON 1042', () => cfError(404, 1042)], ['JSON 1104', () => cfError(500, 1104)],
    ['plain 1042', () => new Response('error code: 1042\n', { status: 404 })]];
  const others = [['an HTML 404', () => html(404)], ['an HTML 500', () => html(500)], ['a JSON 500 with another code', () => cfError(500, 1101)],
    ['a JSON 1104 without cloudflare_error', () => cfError(500, 1104, {})], ['a JSON 1104 with status 404', () => cfError(404, 1104)],
    ['the plain 1042 text with status 500', () => new Response('error code: 1042\n', { status: 500 })]];
  const counted = { wp_posts: 1, wp_options: 0, wp_users: 0 };
  let edgeSite = 0;
  const edgeRestore = async ({ first = () => null, post = () => null }) => {
    const name = `edge-${++edgeSite}`;
    const seen = { GET: 0, POST: 0 }; const enabled = []; const accepts = new Set(); let start = null;
    const result = await go(['restore', name, '--from', archive, '--token-file', join(work, `${name}.token`), '--keep-source'], cf, { extra: {
      fetchImpl: async (url, init) => {
        if (url.endsWith(`/${name}/subdomain`) && init.method === 'POST') enabled.push(JSON.parse(init.body).enabled);
        return cf.fetchImpl(url, init);
      },
      siteFetchImpl: async (url, init) => {
        const n = ++seen[init.method];
        accepts.add(init.headers.accept);
        if (init.method === 'POST') return post(n) || Response.json({ ok: init.body === metadata, rows: counted });
        start ??= clock.t; // the add before it waits too, on the same clock
        return first(clock.t - start) || Response.json({ rows: {} });
      },
    } });
    return { ...result, name, seen, enabled, accepts: [...accepts].join(), message: result.thrown?.message || result.err };
  };
  for (const [what, refusal] of refusals) {
    const r = await edgeRestore({ post: (n) => (n === 1 ? refusal() : null) });
    ok(`#3807 ${what}: the import is asked again, and the restore completes`,
      r.code === 0 && r.seen.POST === 2 && r.seen.GET === 1 && r.enabled.join() === 'true'
        && getBucket(`pf-sa-${r.name}-media`).get('uploads/dog.txt')?.equals(binary), r.message);
  }
  for (const [what, answer] of others) {
    const r = await edgeRestore({ post: () => answer() });
    ok(`#3807 ${what} stops the import after one write`,
      r.code !== 0 && r.seen.POST === 1 && /SQLite restore part 1 did not verify/.test(r.message) && !/did not become stable/.test(r.message), r.message);
  }
  const slowStart = await edgeRestore({ first: (ms) => (ms < 48_000 ? cfError(500, 1104) : null) });
  ok('#3807 the first read waits through 48 s of refusals', slowStart.code === 0 && slowStart.seen.POST === 1, slowStart.message);
  const slowPage = await edgeRestore({ first: (ms) => (ms < 48_000 ? html(404) : null) });
  ok('#3807 the first read is asked again after any bad answer', slowPage.code === 0 && slowPage.seen.POST === 1, slowPage.message);
  ok('#3807 the site requests ask for JSON', slowStart.accepts === 'application/json', slowStart.accepts);
  const never = await edgeRestore({ post: () => cfError(500, 1104) });
  ok('#3807 an edge refusal without end stops at the time limit, with the answer and the cleanup steps',
    never.code !== 0 && never.seen.POST === 46 && never.enabled.join() === 'true,false'
      && /SQLite restore part 1 did not verify \(HTTP 500\)/.test(never.message) && /did not become stable.*90 s/.test(never.message)
      && never.message.includes('"error_code":1104') && never.message.includes('9f0ec4b1a2b3c4d5-DTW')
      && never.message.includes(`worker remove ${never.name} --delete-data --confirm ${never.name}`)
      && !never.message.includes(readFileSync(join(work, `${never.name}.token`), 'utf8').trim()), never.message);
  const slowAnswers = await edgeRestore({ post: () => { clock.t += 30_000; return cfError(404, 1042); } });
  ok('#3807 the limit counts the time of the answers, not only the pauses', slowAnswers.code !== 0 && slowAnswers.seen.POST === 3, `${slowAnswers.seen.POST} ${slowAnswers.message}`);
  {
    const { ensureCacheVersions } = await imp('deploy/provision/ops.mjs');
    const run = async (answers, more = {}) => {
      const calls = []; const accepts = new Set(); let t = 0;
      const result = await ensureCacheVersions({
        hostname: 'fresh.example.test', spikeToken: 'fixture-token', sleep: async (ms) => { t += ms; }, now: () => t, ...more,
        fetchImpl: async (url, init) => {
          calls.push(init.method);
          accepts.add(init.headers.accept);
          return answers(init.method, calls.filter((m) => m === init.method).length);
        },
      }).catch((e) => e);
      return { calls: calls.join(), accepts: [...accepts].join(), result };
    };
    for (const [what, refusal] of refusals) {
      const made = await run((method, n) => (method === 'POST' ? (n === 1 ? refusal() : Response.json({ versioned: true }))
        : n === 2 ? refusal() : Response.json({ complete: n > 1 })));
      ok(`#3807 ${what}: the cache table install and its last status read are asked again`,
        made.result.complete === true && made.calls === 'GET,POST,POST,GET,GET' && made.accepts === 'application/json', `${made.calls} ${made.result.message || ''}`);
    }
    for (const [what, answer] of others) {
      const failed = await run((method) => (method === 'POST' ? answer() : Response.json({ complete: false })));
      ok(`#3807 ${what} stops the cache table install after one write`, failed.calls === 'GET,POST' && /op=install: HTTP (404|500)/.test(failed.result.message || ''), failed.result.message);
    }
    const refused = await run((method) => (method === 'POST' ? cfError(404, 1042) : Response.json({ complete: false })));
    ok('#3807 a cache table install that the edge refuses without end stops at the time limit',
      refused.calls.split(',').filter((m) => m === 'POST').length === 46 && /op=install: HTTP 404.*did not become stable/.test(refused.result.message || ''),
      refused.result.message);
    // The one-click copy and the provision Worker install through the dispatch binding: no public address, so no wait.
    let sent = 0;
    const bound = await ensureCacheVersions({
      scriptName: 'site-x', spikeToken: 'fixture-token', sleep: async () => {},
      dispatcher: { get: () => ({ fetch: async () => { sent++; return cfError(404, 1042); } }) },
    }).catch((e) => e);
    ok('#3807 the dispatch binding path asks once, as before', sent === 1 && /op=status: HTTP 404/.test(bound.message || ''), `${sent} ${bound.message || ''}`);
  }
  const retired = await go(['backup', 'blog', '--out', join(work, 'bad-backup'), '--token-file', tokenFile, '--writes-paused'],
    cf, { extra: { siteFetchImpl: async (url) => url.endsWith('/_dbcounts') ? pub(url, {}) : new Response(metadata.split('{"end"')[0]) } });
  ok('backup refuses a truncated SQLite export',
    /SQLite backup is incomplete/.test(retired.thrown?.message || '') && !existsSync(join(work, 'bad-backup', 'manifest.json')));

  // pagefeather#4869: a live site takes writes. The counts must be of the same copy as the export, not of a later read.
  // The fake site speaks the export format of dumpTo (runtime/tests/db-bridge.test.mjs holds the real one to it). The copy
  // has two posts. `lose` leaves the second out of the lines, as a short export does; `after` is a visitor write that
  // lands when the export has ended; `old` is a site that sends no counts.
  const liveSite = ({ lose = false, after = true, old = false, counts } = {}) => {
    const copy = Object.fromEntries([['wp_posts', 2], ['wp_options', 0], ['wp_users', 0], ['constructor', 0], ['__proto__', 1]]);
    let posts = 2;
    const paths = [];
    const fetch = async (url) => {
      const u = new URL(url);
      paths.push(u.pathname);
      if (u.pathname === '/_dbcounts') return Response.json({ rows: Object.fromEntries(Object.entries(copy).map(([t, n]) => [t, t === 'wp_posts' ? posts : n])) });
      const lines = [];
      let sent = 0;
      for (const [t, n] of Object.entries(copy)) {
        lines.push({ sql: `CREATE TABLE "${t}" (ID INTEGER)` });
        for (let i = 0; i < n - (lose && t === 'wp_posts' ? 1 : 0); i++, sent++) lines.push({ sql: `INSERT INTO "${t}" ("ID") VALUES (?)`, params: [i] });
      }
      const same = !old && u.searchParams.get('counts') === '1';
      lines.push({ end: true, rows: sent, ...(counts !== undefined ? { counts } : same ? { counts: copy } : {}) });
      if (after) posts++;
      return new Response(lines.map((l) => JSON.stringify(l) + '\n').join(''));
    };
    return { fetch, paths };
  };
  const take = async (name, options) => {
    const site = liveSite(options);
    const out = join(work, name);
    const r = await go(['backup', 'blog', '--out', out, '--token-file', tokenFile, '--writes-paused'], cf, { extra: { siteFetchImpl: site.fetch } });
    const manifest = existsSync(join(out, 'manifest.json')) ? JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')) : null;
    return { r, manifest, paths: site.paths, said: r.thrown?.message || r.err };
  };
  const busy = await take('busy-backup');
  ok('#4869 a write between the export and the count: the backup completes with the counts of the exported copy',
    busy.r.code === 0 && busy.manifest?.database.counts.wp_posts === 2 && Object.hasOwn(busy.manifest.database.counts, '__proto__')
      && busy.manifest.database.counts.__proto__ === 1 && !busy.paths.includes('/_dbcounts'), busy.said);
  const short = await take('short-backup', { lose: true, after: false });
  ok('#4869 a short export is refused by its own counts, when a later count of the site would agree with it',
    short.r.code !== 0 && !short.manifest && /export rows do not match/.test(short.said || ''), short.said);
  for (const [label, counts] of [['null', null], ['no tables', {}], ['a text count', { wp_posts: '2' }]]) {
    const bad = await take(`bad-counts-${label.replaceAll(' ', '-')}`, { counts, after: false });
    ok(`#4869 counts that are present and wrong (${label}) fail the backup, with no fall back to a later count`,
      bad.r.code !== 0 && !bad.manifest && /export rows do not match/.test(bad.said || '') && !bad.paths.includes('/_dbcounts'), bad.said);
  }
  const older = await take('old-site-busy', { old: true });
  ok('#4869 a site that sends no counts, with a write in between: no manifest, and the error says what to do',
    older.r.code !== 0 && !older.manifest && older.paths.includes('/_dbcounts') && /pagefeather site update <name>/.test(older.said || '')
      && /short export/.test(older.said || ''), older.said);
  const quiet = await take('old-site-quiet', { old: true, after: false });
  ok('#4869 a site that sends no counts, with no write: the check against a later count still passes',
    quiet.r.code === 0 && quiet.manifest?.database.counts.wp_posts === 2 && quiet.paths.includes('/_dbcounts'), quiet.said);

  const prior = '12345678-1234-1234-1234-1234567890ab';
  wrongBinding = true;
  const unsafe = await go(['rollback', 'blog', '--version', prior, '--keep-data'], cf);
  ok('rollback rejects a prior version that changes the database binding', selected === 'v1'
    && /changes resource bindings/.test(unsafe.thrown?.message || unsafe.err));
  wrongBinding = false;
  const pending = await go(['rollback', 'blog', '--version', prior, '--keep-data'], cf);
  ok('rollback refuses success while the old deployment remains active',
    selected === prior && /not yet confirmed active/.test(pending.thrown?.message || ''));
  selected = 'v1';
  stale = false;
  const rollback = await go(['rollback', 'blog', '--version', prior, '--keep-data'], cf);
  ok('rollback deploys the requested version without touching data',
    rollback.code === 0 && selected === prior && JSON.parse(rollback.out).data === 'retained', rollback.err);
}

// A native MySQL client fixture checks the direct-provider boundary and fresh-schema guard.
{
  const { withRecoveryMysql } = await imp('deploy/provision/recovery-mysql.mjs');
  const mysqlBin = join(work, 'mysql-bin');
  const loaded = join(work, 'mysql-loaded');
  const wildcardGrant = join(work, 'mysql-wildcard-grant');
  mkdirSync(mysqlBin);
  const fixturePassword = 'fixture-mysql-password';
  const code = String.raw`#!${process.execPath}
const fs = require('node:fs');
const [,exe,...args] = process.argv;
const paths = require('node:path');
const password = ${JSON.stringify(fixturePassword)};
const loaded = ${JSON.stringify(loaded)};
const wildcardGrant = ${JSON.stringify(wildcardGrant)};
const optionPath = args[0].split('=')[1];
const options = fs.readFileSync(optionPath, 'utf8');
if ((fs.statSync(optionPath).mode & 0o077) || !options.includes('password="' + password + '"')
  || !options.includes('ssl-mode=VERIFY_IDENTITY') || args.some(x => x.includes(password))
  || process.env.MYSQL_PASSWORD || process.env.CLOUDFLARE_API_TOKEN) process.exit(91);
const current = args.at(-1);
if (paths.basename(exe) === 'mysqldump') {
  process.stdout.write('CREATE TABLE wp_posts (ID int);\n-- Dump completed on 2026-12-17\n');
} else {
  const sql = args[args.indexOf('--execute') + 1];
  if (args.includes('--binary-mode')) {
    if (!args.includes('--one-database') || !args.includes('--local-infile=0') || current !== 'dest_db') process.exit(92);
    if (!fs.readFileSync(0, 'utf8').includes('CREATE TABLE wp_posts')) process.exit(93);
    fs.writeFileSync(loaded, 'yes');
  } else if (sql === 'SHOW FULL TABLES') {
    if (current === 'source_db' || fs.existsSync(loaded)) process.stdout.write('wp_options\tBASE TABLE\nwp_posts\tBASE TABLE\nwp_users\tBASE TABLE\n');
  } else if (sql === 'SHOW GRANTS FOR CURRENT_USER') {
    const dbGrant = fs.existsSync(wildcardGrant) ? current : current.replaceAll('_', String.fromCharCode(92) + '_');
    process.stdout.write('GRANT USAGE ON *.* TO fixture\nGRANT ALL PRIVILEGES ON \`' + dbGrant + '\`.* TO fixture\n');
  } else if (sql === 'SELECT @@GLOBAL.partial_revokes') {
    process.stdout.write('0\n');
  } else if (sql.startsWith('SELECT COUNT(*)')) {
    process.stdout.write(current === 'dest_db' && fs.existsSync(loaded + '.mismatch') ? '2\n' : '1\n');
  } else process.exit(94);
}
`;
  for (const name of ['mysql', 'mysqldump']) writeFileSync(join(mysqlBin, name), code, { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = mysqlBin + ':' + before;
  try {
    const destination = 'd'.repeat(32);
    const ctx = { acct: ACCT, token: TOKEN, fetchImpl: async (url) => {
      const id = url.split('/').at(-1);
      const database = id === HD ? 'source_db' : 'dest_db';
      return Response.json({ success: true, result: { id, origin: { scheme: 'mysql', host: 'mysql.example.test', database } } });
    } };
    const nativeEnv = { MYSQL_HOST: 'mysql.example.test', MYSQL_DATABASE: 'source_db',
      MYSQL_USER: 'fixture', MYSQL_PASSWORD: fixturePassword, MYSQL_SSL_CA: join(work, 'fixture-ca.pem') };
    const cf = makeCf();
    seed(cf, 'mystore', [sa.TAG], A);
    const { binary, getBucket, mediaFetch } = recoveryMedia(cf, 'pf-sa-mystore-media');
    const routes = [];
    cf.fetchImpl = async (url, init) => {
      if (url.includes('/hyperdrive/configs/')) return ctx.fetchImpl(url);
      if (url.endsWith('/subdomain') && init.method === 'POST') routes.push([url, JSON.parse(init.body).enabled]);
      return mediaFetch(url, init);
    };
    const archive = join(work, 'mysql-backup');
    const backup = await go(['backup', 'mystore', '--out', archive, '--writes-paused'], cf, { env: { ...baseEnv, ...nativeEnv } });
    ok('MySQL backup saves data and media from the bound origin', backup.code === 0 && JSON.parse(backup.out).objects === 1,
      backup.thrown?.message || backup.err);
    const record = JSON.parse(readFileSync(join(archive, 'manifest.json'))).database;
    const sameOrigin = await withRecoveryMysql(ctx, HD, nativeEnv, (mysql) => mysql.checkTarget(record)).catch((e) => e);
    ok('MySQL recovery rejects the backup source as a restore target', /different database/.test(sameOrigin?.message || ''));
    const targetEnv = { ...nativeEnv, MYSQL_DATABASE: 'dest_db' };
    writeFileSync(wildcardGrant, 'yes');
    const unscoped = await withRecoveryMysql(ctx, destination, targetEnv, (mysql) => mysql.checkTarget(record)).catch((e) => e);
    ok('MySQL recovery refuses a grant with a wildcard database name', /grants are limited/.test(unscoped?.message || ''));
    rmSync(wildcardGrant);
    const restore = (name, overrides = {}) => go(['restore', name, '--from', archive, '--hyperdrive', destination,
      '--placement', 'none', '--token-file', join(work, name + '.token'), '--keep-source'], cf,
    { env: { ...baseEnv, ...targetEnv, ...overrides } });
    for (const [key, value] of Object.entries({ MYSQL_HOST: 'other.example.test', MYSQL_DATABASE: 'other', MYSQL_PORT: '3307' })) {
      const before = cf.writes().length;
      const wrong = await restore('wrong', { [key]: value });
      ok('restore rejects mismatched ' + key + ' before provisioning',
        /must match the selected Hyperdrive origin/.test(wrong.thrown?.message || '') && cf.writes().length === before);
    }
    writeFileSync(loaded + '.mismatch', 'yes');
    const partial = await restore('partial');
    const message = partial.thrown?.message || partial.err;
    ok('MySQL restore disables a partial target and explains cleanup after a count mismatch',
      /table counts do not match/.test(message) && message.includes('worker remove partial') && message.includes('empty MySQL')
      && routes.some(([url, enabled]) => url.endsWith('/partial/subdomain') && enabled === false)
      && cf.scripts.has('partial') && existsSync(loaded), message);
    const beforeRetry = cf.writes().length;
    const existing = await restore('occupied');
    ok('MySQL recovery rejects a nonempty target schema before provisioning',
      /fresh, empty database/.test(existing.thrown?.message || '') && cf.writes().length === beforeRetry);
    rmSync(loaded);
    rmSync(loaded + '.mismatch');
    const restored = await restore('recovered');
    ok('MySQL recovery verifies source and restored table counts with scoped client credentials',
      restored.code === 0 && record.counts.wp_posts === 1 && existsSync(loaded) && restored.installs.length === 0
      && routes.some(([url, enabled]) => url.endsWith('/recovered/subdomain') && enabled === true)
      && getBucket('pf-sa-recovered-media').get('uploads/dog.txt')?.equals(binary), restored.thrown?.message || restored.err);
  } finally { process.env.PATH = before; }
}

// ---- pagefeather#3306 item 8: text mode prints a summary, --json prints exactly what it printed before.
// `json: true` (and a caller that says nothing) is the old output; `json: false` is the text mode the shell sets when --json is not on the argv.
{
  const st0 = () => { const st = makeCf(); seed(st, 'blog', [sa.TAG], [{ ...WP[0], namespace_id: 'sqlite-namespace' }, ...WP.slice(1)]); seed(st, 'store', [sa.TAG], A); return st; };
  const extra = { siteFetchImpl: async () => new Response('homepage', { status: 200 }) };
  const withJson = (json) => ({ extra: { ...extra, json } });
  const notJson = (t) => { try { JSON.parse(t); return false; } catch { return true; } };
  // status
  const old = await go(['status', 'blog'], st0(), { extra });
  const asJson = await go(['status', 'blog'], st0(), withJson(true));
  const text = await go(['status', 'blog'], st0(), withJson(false));
  ok('3306 8: status with json true is byte for byte what it printed before', old.out.length > 20 && asJson.out === old.out && asJson.code === old.code, asJson.out.slice(0, 120));
  ok('3306 8: status in text mode is a summary, not JSON, and the exit code is the same', notJson(text.out) && !text.out.includes('{') && /^state: present$/m.test(text.out) && /^health\.state: healthy$/m.test(text.out) && /^site\.name: blog$/m.test(text.out) && text.code === old.code, text.out);
  const gone = await go(['status', 'missing'], st0(), withJson(false));
  ok('3306 8: status of an absent site says state: absent in text mode, exit 2', /^state: absent$/m.test(gone.out) && gone.code === 2, gone.out);
  // list
  const lOld = await go(['list'], st0(), { extra });
  const lJson = await go(['list'], st0(), withJson(true));
  const lText = await go(['list'], st0(), withJson(false));
  ok('3306 8: list with json true is byte for byte what it printed before (rows on stdout, count on stderr)', lOld.out === 'blog\twp\nstore\ta' && lJson.out === lOld.out && lJson.err === lOld.err && /Worker\(s\) on the account/.test(lJson.err), `${JSON.stringify(lOld.out)} ${lJson.err}`);
  ok('3306 8: list in text mode has a header, the rows, and its count on stdout', lText.out.split('\n')[0] === 'NAME\tKIND' && lText.out.includes('blog\twp') && /Worker\(s\) on the account, 2 carry/.test(lText.out) && !/Worker\(s\) on the account/.test(lText.err), lText.out);
  {
    const { humanLines } = await imp('deploy/provision/shared.mjs');
    const lines = humanLines({ state: 'present', site: { name: 'blog', id: null }, tags: ['a', 'b'], none: [], checks: [{ check: 'zone', state: 'verified' }, { check: 'map', state: 'unverified', httpStatus: 403 }] });
    ok('3306 8: humanLines gives one key: value line per leaf, a dotted nested key, none for null and an empty list, one numbered line per object in a list',
      JSON.stringify(lines) === JSON.stringify(['state: present', 'site.name: blog', 'site.id: none', 'tags: a, b', 'none: none', 'checks.1: check zone, state verified', 'checks.2: check map, state unverified, httpStatus 403']), JSON.stringify(lines));
  }
  // The shell builds its own io for a command under site (machine): json is true only under --json.
  {
    const mach = (await imp('deploy/provision/site-command.mjs')).machine;
    let seenText; let seenJson;
    await mach('x', [], {}, { out: () => {}, err: () => {} }, async (cio) => { seenText = cio.json; return 0; });
    await mach('x', ['--json'], {}, { out: () => {}, err: () => {} }, async (cio) => { seenJson = cio.json; return 0; });
    ok('3306 8: machine tells a command whether --json is on (false in text mode, true under --json)', seenText === false && seenJson === true, `${seenText} ${seenJson}`);
  }
  // add
  const addOf = async (json) => { const f = join(work, `adm-3306-${++adminSeq}.json`); const r = await go(['add', '--kind', 'wp', 'blog', '--admin-file', f], makeCf(), json === undefined ? { extra } : withJson(json)); return { ...r, out: r.out.split(f).join('ADMIN'), err: r.err.split(f).join('ADMIN').replace(/pf-plancheck-[0-9a-f]+/g, 'pf-plancheck-X') }; }; // the plan probe has a random name
  const aOld = await addOf(undefined); const aJson = await addOf(true); const aText = await addOf(false);
  ok('3306 8: add with json true prints the same object as before', aOld.code === 0 && notJson(aOld.out) === false && aJson.out === aOld.out && aJson.err === aOld.err && JSON.parse(aOld.out).admin.passwordFile === 'ADMIN', `${aOld.code} ${aJson.out === aOld.out} ${aJson.err === aOld.err}\n${aOld.err}\n---\n${aJson.err}`.slice(0, 900));
  ok('3306 8: add in text mode puts a summary on stdout (not JSON), with the site url and the admin file', aText.code === 0 && notJson(aText.out) && /^url: https:\/\/blog\./m.test(aText.out) && /^admin\.passwordFile: ADMIN$/m.test(aText.out) && /^kind: wp$/m.test(aText.out) && !aText.out.includes('{'), aText.out);
  ok('3306 8: add in text mode keeps its stderr advice (the Site line and the password note)', /Site: https:\/\//.test(aText.err) && /The admin password is in/.test(aText.err), aText.err.slice(0, 300));
  ok('3306 8: no text-mode summary prints the admin password', !(aText.out + aText.err).includes(JSON.parse(readFileSync(join(work, `adm-3306-${adminSeq}.json`), 'utf8')).password));
}

// The whole shell: --json is one envelope whose payload is what the command printed before, text mode is a summary. Same stand-in API for all three.
{
  const st0 = () => { const st = makeCf(); seed(st, 'blog', [sa.TAG], [{ ...WP[0], namespace_id: 'sqlite-namespace' }, ...WP.slice(1)]); seed(st, 'store', [sa.TAG], A); return st; };
  const extra = { siteFetchImpl: async () => new Response('homepage', { status: 200 }) };
  const viaShell = (io0, flags) => (a, env, io) => shell.run(['worker', ...a, ...flags], env, { out: io.out, err: io.err, subcommands: { worker: { about: 'x', usage: async () => '', run: (aa, ee, sio) => sa.main(aa, ee, { ...io, ...sio }) } } });
  const direct = await go(['status', 'blog'], st0(), { extra });
  const env1 = JSON.parse((await go(['status', 'blog'], st0(), { extra, main: viaShell(null, ['--json']) })).out);
  ok('3306 8: worker status --json is one envelope whose report is the object status printed before', env1.schema === 1 && env1.ok === true && env1.code === direct.code && JSON.stringify(env1.result.report) === JSON.stringify(JSON.parse(direct.out)) && env1.result.output.length === 0, JSON.stringify(env1).slice(0, 200));
  const dList = await go(['list'], st0(), { extra });
  const env2 = JSON.parse((await go(['list'], st0(), { extra, main: viaShell(null, ['--json']) })).out);
  ok('3306 8: worker list --json is one envelope whose output is the rows list printed before', env2.ok === true && env2.result.output.join('\n') === dList.out, JSON.stringify(env2).slice(0, 200));
  const t1 = await go(['status', 'blog'], st0(), { extra, main: viaShell(null, []) });
  ok('3306 8: worker status without --json prints a summary through the shell', t1.code === direct.code && /^state: present$/m.test(t1.out) && !t1.out.includes('{'), t1.out);
  const t2 = await go(['list'], st0(), { extra, main: viaShell(null, []) });
  ok('3306 8: worker list without --json prints its header and count through the shell', t2.out.startsWith('NAME\tKIND\n') && /Worker\(s\) on the account/.test(t2.out), t2.out);
}

// preflight, the same report as `site add --preflight`: the object by default and with --json, a summary only when the caller asks for one in text mode.
{
  const pre = await imp('deploy/provision/preflight-command.mjs');
  const runPre = async (io0) => { const o = []; const code = await pre.main(['worker', 'add', 'blog'], {}, { out: (m) => o.push(m), err: () => {}, ...io0 }); return { code, out: o.join('\n') }; };
  const base = await runPre({});
  const asJson = await runPre({ json: true, summary: true });
  const summary = await runPre({ json: false, summary: true });
  const noAsk = await runPre({ json: false });
  ok('3306 8: preflight with --json (or no flag) prints the object it printed before', JSON.parse(base.out).state === 'missing-credential' && asJson.out === base.out && noAsk.out === base.out, base.out.slice(0, 100));
  ok('3306 8: preflight in text mode is a summary that says what writes means', summary.code === base.code && !summary.out.includes('{') && /^state: missing-credential$/m.test(summary.out) && /^writes: not checked \(preflight only reads/m.test(summary.out) && !/"writes"/.test(summary.out), summary.out);
}

done();
