// #782: site update for a core-path site, and the remove checks that are not already
// pinned in remove-site-test.mjs. A stand-in account only: no live Cloudflare call.
// Run: node deploy/provision/tests/update-site-test.mjs
process.env.CF_RETRY_BASE_S = '0'; // #2078: a stand-in that answers 5xx, 429 or 10002 is retried by cfFetch; no real pause between the tries
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { writeStatic } from './static-fixture.mjs';
import { join } from 'node:path';
import { parseArgs, removeCommand } from '../cli.mjs';
import { teardownDemoSite } from '../demo.mjs';
import * as sites from '../../oneclick/sites.mjs';
import { assetContentHash } from '../cf.mjs';
import { versionsAtUpdate } from '../ops.mjs';

const cli = await import('../cli.mjs');
const updateCommand = cli.updateCommand;

let fails = 0;
function ok(label, cond) { console.log((cond ? 'PASS ' : 'FAIL ') + label); if (!cond) fails++; }
const res = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) });
const okJ = (result) => res(200, { success: true, result });

const ENV = {
  WFP_SAAS_ZONE_ID: 'ZONE', WFP_KV_ID: 'MAP', WFP_NAMESPACE: 'NS',
  WP_HOSTNAME: 'acme.skyphusionwp.dev', WFP_COMPAT: '2026-07-01', PF_KV_WAIT_MS: '0', POST_CHECK: '0',
};
const ENTRY = { script: 'site-acme', kind: 'wp', customHostnameId: 'CH1' };
const SECRET_VALUE = 'super-secret-value-not-for-payload';
const LIVE = [
  { type: 'r2_bucket', name: 'MEDIA', bucket_name: 'wp-wfp-acme-media' },
  { type: 'durable_object_namespace', name: 'PHP_RUNTIME', class_name: 'PhpRuntime' },
  { type: 'kv_namespace', name: 'OC_KV', namespace_id: 'oc-1' },
  { type: 'plain_text', name: 'SITE_ORIGIN', text: 'https://acme.skyphusionwp.dev' },
  { type: 'plain_text', name: 'PLANTED', text: 'keep-this-value' },
  { type: 'secret_text', name: 'WP_SALT', text: SECRET_VALUE },
  { type: 'secret_text', name: 'SPIKE_TOKEN' },
  { type: 'secret_text', name: 'INVOICE_TOKEN' },
];

function bundleDir() {
  const dir = join(mkdtempSync(join(tmpdir(), 'pf782-bundle-')), 'modules');
  mkdirSync(dir);
  writeStatic(join(dir, '..', 'release')); // pagefeather#4489
  writeFileSync(join(dir, 'index.js'), 'export default { fetch() { return new Response("new"); } }\n');
  return dir;
}

// The live script details (GET the namespace script) carry a compatibility date and
// flag list that are not WFP_COMPAT and not the bundle's wrangler.toml.
const LIVE_DATE = '2024-03-01';
const LIVE_FLAGS = ['nodejs_compat'];
const ADDED_FLAGS = [...LIVE_FLAGS, 'enable_request_signal']; // #4408
const DISK_DATE = '2025-01-15';
const DEFAULT_SCRIPT = { script: { id: 'site-acme', compatibility_date: LIVE_DATE, compatibility_flags: LIVE_FLAGS } };

// A stand-in that keeps the entry and the script until a DELETE, and records every call.
// The first GET of the script is the existence check. A later GET is the compatibility
// read (script details). compatStatus, when not 200, fails that later GET only.
function account({ buckets = [], entry = ENTRY, script = true, bindings = LIVE, bindingsStatus = 200, scriptResult = null, compatStatus = 200 } = {}) {
  const st = { entry: entry ? JSON.stringify(entry) : null, script };
  const calls = [];
  let uploaded = null;
  let scriptGets = 0;
  const fetchImpl = async (url, init) => {
    const p = url.split('/client/v4')[1];
    const m = init.method;
    calls.push(`${m} ${p}`);
    if (m === 'GET' && /\/zones\/[^/?]+$/.test(p)) return okJ({ name: 'skyphusionwp.dev' });
    if (m === 'POST' && p.endsWith('/assets-upload-session')) return okJ({ jwt: 'SESSIONJWT', buckets });
    if (m === 'POST' && p.includes('/workers/assets/upload')) return okJ({ jwt: 'DONEJWT' });
    // The key list, as the real API answers it (#1806: the remove read-back judges absence from the value GET and this list).
    if (m === 'GET' && /\/storage\/kv\/namespaces\/MAP\/keys/.test(p)) return okJ(st.entry ? [{ name: 'acme.skyphusionwp.dev' }] : []);
    if (m === 'POST' && p.endsWith('/storage/kv/namespaces')) return okJ({ id: 'NEWKV' });
    if (/\/storage\/kv\/namespaces\/MAP\/values\//.test(p)) {
      if (m === 'GET') return st.entry ? { ok: true, status: 200, text: async () => st.entry } : res(404, { success: false, errors: [{ code: 10009, message: 'key not found' }] });
      if (m === 'DELETE') { st.entry = null; return okJ({}); }
      if (m === 'PUT') { st.entry = init.body; return okJ({}); }
    }
    if (/\/dispatch\/namespaces\/NS\/scripts\/site-acme\/bindings$/.test(p) && m === 'GET') {
      if (bindingsStatus !== 200) return res(bindingsStatus, { success: false, errors: [{ code: 10000, message: 'stand-in failure' }] });
      return okJ(bindings);
    }
    if (/\/dispatch\/namespaces\/NS\/scripts\/site-acme$/.test(p)) {
      if (m === 'GET') {
        if (!st.script) return res(404, { success: false, errors: [{ code: 10007, message: 'not found' }] });
        scriptGets++;
        if (scriptGets > 1 && compatStatus !== 200) return res(compatStatus, { success: false, errors: [{ code: 10000, message: 'compat stand-in failure' }] });
        return okJ(scriptResult || DEFAULT_SCRIPT);
      }
      if (m === 'PUT') {
        uploaded = init.body;
        return okJ({ id: 'site-acme' });
      }
      if (m === 'DELETE') { st.script = false; return okJ({}); }
    }
    if (m === 'GET' && /\/dns_records\?/.test(p)) return okJ([{ id: 'DNS1', type: 'AAAA', name: 'acme.skyphusionwp.dev', content: '100::', proxied: true }]);
    if (m === 'GET' && /\/storage\/kv\/namespaces\?/.test(p)) return okJ([{ id: 'OC1', title: 'wp-wfp-acme-oc' }]);
    if (m === 'GET' && /\/queues\?/.test(p)) return okJ([{ queue_id: 'Q1', queue_name: 'wp-wfp-acme-email' }, { queue_id: 'Q2', queue_name: 'wp-wfp-acme-email-dlq' }]);
    if (m === 'GET' && /\/r2\/buckets\/[^/]+\/objects/.test(p)) return okJ({ objects: [] });
    if (m === 'DELETE') return okJ({});
    return okJ({});
  };
  return { st, calls, ctx: { acct: 'ACCT', token: 'tok', fetchImpl }, uploaded: () => uploaded };
}

const at = (calls, s) => calls.findIndex((c) => c.startsWith(s));

// 1. remove without --delete-data leaves the data and fails, naming what it kept.
{
  const A = account();
  const lines = [];
  let threw = null;
  try { await removeCommand(A.ctx, parseArgs(['remove', 'acme']), ENV, { out: (x) => lines.push(String(x)) }); }
  catch (e) { threw = e; }
  const txt = `${lines.join('\n')}\n${threw ? threw.message : ''}`;
  ok('remove without --delete-data: no DELETE', !A.calls.some((c) => c.startsWith('DELETE')));
  ok('remove without --delete-data: the script and the entry are still there', A.st.script === true && A.st.entry !== null);
  ok('remove without --delete-data: exits non-zero (throws)', threw !== null);
  ok('remove without --delete-data: names the data it kept', threw !== null && /site code and database \(site-acme\)/.test(txt) && /media bucket \(wp-wfp-acme-media\)/.test(txt));
}

// 2. remove with --delete-data deletes every part. Order is the landed one
// (custom hostname, DNS, script, resources, registry entry last).
{
  const A = account();
  const lines = [];
  let threw = null;
  try { await removeCommand(A.ctx, parseArgs(['remove', 'acme', '--delete-data', '--confirm', 'acme']), ENV, { out: (x) => lines.push(String(x)) }); }
  catch (e) { threw = e; }
  const i = {
    ch: at(A.calls, 'DELETE /zones/ZONE/custom_hostnames/CH1'),
    dns: at(A.calls, 'DELETE /zones/ZONE/dns_records/DNS1'),
    script: at(A.calls, 'DELETE /accounts/ACCT/workers/dispatch/namespaces/NS/scripts/site-acme'),
    oc: at(A.calls, 'DELETE /accounts/ACCT/storage/kv/namespaces/OC1'),
    bucket: at(A.calls, 'DELETE /accounts/ACCT/r2/buckets/wp-wfp-acme-media'),
    entry: at(A.calls, 'DELETE /accounts/ACCT/storage/kv/namespaces/MAP/values/acme.skyphusionwp.dev'),
  };
  ok('remove --delete-data: does not throw', threw === null);
  ok('remove --delete-data: every part is deleted', Object.values(i).every((n) => n >= 0));
  ok('remove --delete-data: hostname and DNS before the script, entry last', i.ch < i.dns && i.dns < i.script && i.script < i.oc && i.oc < i.bucket && i.bucket < i.entry);
  ok('remove --delete-data: the script and the entry are gone', A.st.script === false && A.st.entry === null);
}

// 3. An unknown name (no registry entry, so no parts to find) is refused before any write.
{
  const A = account({ entry: null, script: false });
  let threw = null;
  try { await removeCommand(A.ctx, parseArgs(['remove', 'acme']), ENV, { out: () => {} }); }
  catch (e) { threw = e; }
  ok('remove of an unknown name: refused', threw !== null && /no registry entry/.test(threw.message));
  ok('remove of an unknown name: no write', !A.calls.some((c) => c.startsWith('DELETE') || c.startsWith('PUT') || c.startsWith('POST') || c.startsWith('PATCH')));
}

// 4. update re-uploads the bundle and keeps every live binding and every secret name.
{
  const dir = bundleDir();
  const A = account();
  const lines = [];
  let threw = null, r = null;
  try {
    r = await updateCommand(A.ctx, parseArgs(['update', 'acme']), { ...ENV, BDOSQL_BUNDLE_DIR: dir }, { out: (x) => lines.push(String(x)) });
  } catch (e) { threw = e; }
  finally { rmSync(dir, { recursive: true, force: true }); }
  const put = A.calls.filter((c) => c.startsWith('PUT'));
  let meta = null;
  const body = A.uploaded();
  if (body && typeof body.get === 'function') meta = JSON.parse(await body.get('metadata').text());
  const metaText = meta ? JSON.stringify(meta) : '';
  const sent = meta ? meta.bindings : [];
  const want = LIVE.filter((b) => b.type !== 'secret_text');
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  ok('update: the command exists and does not throw', typeof updateCommand === 'function' && threw === null && r);
  ok('update: one upload, and it is the namespace script', put.length === 1 && put[0] === 'PUT /accounts/ACCT/workers/dispatch/namespaces/NS/scripts/site-acme');
  ok('update: the upload keeps every non-secret binding, field for field', meta && same(sent, want));
  ok('update: keep_bindings is secret_text, and no migrations block', meta && same(meta.keep_bindings, ['secret_text']) && !Object.hasOwn(meta, 'migrations'));
  ok('update: every secret name is kept by that type, and no secret value is in the payload',
    meta && ['WP_SALT', 'SPIKE_TOKEN', 'INVOICE_TOKEN'].every((n) => (r.secrets || []).includes(n)) && !metaText.includes(SECRET_VALUE) && !sent.some((b) => b.type === 'secret_text'));
  ok('update: the upload is the new bundle module', body && typeof body.get === 'function' && /new/.test(await body.get('index.js').text()));
}

// 4b. pagefeather#2648: update turns off an L2 `on` that nobody chose, keeps OC_KV, and says how to keep it on.
// The Redis case is in tests/package/standalone-test.mjs: no file under deploy/ may name the backend (N9).
for (const [label, extra, env, want, line] of [
  ['an unrecorded on', [], {}, 'off', /turns the persistent object cache off.*OBJECT_CACHE_L2=on pagefeather site update acme --edge cloudflare-wfp/],
  ['a recorded on', [{ type: 'plain_text', name: 'OBJECT_CACHE_L2_SET', text: 'on' }], {}, 'on', null],
  ['OBJECT_CACHE_L2=on in the environment', [], { OBJECT_CACHE_L2: 'on' }, 'on', /OBJECT_CACHE_L2=on \(from your environment\)/],
]) {
  const dir = bundleDir();
  const A = account({ bindings: [...LIVE, { type: 'plain_text', name: 'OBJECT_CACHE_L2', text: 'on' }, ...extra] });
  const errs = [];
  let meta = null;
  try {
    await updateCommand(A.ctx, parseArgs(['update', 'acme']), { ...ENV, ...env, BDOSQL_BUNDLE_DIR: dir }, { out: () => {}, err: (x) => errs.push(String(x)) });
    meta = JSON.parse(await A.uploaded().get('metadata').text());
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const l2 = meta.bindings.find((b) => b.name === 'OBJECT_CACHE_L2')?.text;
  const said = errs.filter((x) => x.includes('OBJECT_CACHE_L2'));
  ok(`#2648 update of ${label}: L2 ${want}, OC_KV kept`, l2 === want && meta.bindings.some((b) => b.name === 'OC_KV'));
  ok(`#2648 update of ${label}: ${line ? 'one line says why' : 'no line'}`, line ? said.length === 1 && line.test(said[0]) : said.length === 0);
}

// 4c. pagefeather#2648: a site added with L2 off has no namespace. Update with OBJECT_CACHE_L2=on makes it and binds it.
{
  const dir = bundleDir();
  const A = account({ bindings: LIVE.filter((b) => b.name !== 'OC_KV') });
  let meta = null;
  try {
    await updateCommand(A.ctx, parseArgs(['update', 'acme']), { ...ENV, OBJECT_CACHE_L2: 'on', BDOSQL_BUNDLE_DIR: dir }, { out: () => {}, err: () => {} });
    meta = JSON.parse(await A.uploaded().get('metadata').text());
  } finally { rmSync(dir, { recursive: true, force: true }); }
  ok('#2648 update with L2=on and no OC_KV makes the namespace and binds it',
    A.calls.includes('POST /accounts/ACCT/storage/kv/namespaces') && meta.bindings.find((b) => b.name === 'OC_KV')?.namespace_id === 'NEWKV');
}

// 5. update refuses when the live script is missing, before any upload.
{
  const dir = bundleDir();
  const A = account({ script: false });
  let threw = null;
  try { await updateCommand(A.ctx, parseArgs(['update', 'acme']), { ...ENV, BDOSQL_BUNDLE_DIR: dir }, { out: () => {} }); }
  catch (e) { threw = e; }
  finally { rmSync(dir, { recursive: true, force: true }); }
  ok('update of a missing script: refused before any upload', threw !== null && /not in the namespace/.test(threw ? threw.message : '') && !A.calls.some((c) => c.startsWith('PUT')));
}

// 6. update refuses when the bindings cannot be read, before any upload.
{
  const dir = bundleDir();
  const A = account({ bindingsStatus: 500 });
  let threw = null;
  try { await updateCommand(A.ctx, parseArgs(['update', 'acme']), { ...ENV, BDOSQL_BUNDLE_DIR: dir }, { out: () => {} }); }
  catch (e) { threw = e; }
  finally { rmSync(dir, { recursive: true, force: true }); }
  ok('update when bindings cannot be read: refused before any upload', threw !== null && /bindings/.test(threw ? threw.message : '') && !A.calls.some((c) => c.startsWith('PUT')));
}

// 6b. Approach A: an update with no placement is refused before any upload.
//     With --placement, the upload carries that placement and still keeps the bindings.
{
  const dir = bundleDir();
  writeFileSync(join(dir, 'index-a-lean.js'), 'export default { fetch() { return new Response("a"); } }\n');
  const aEntry = { script: 'site-acme', kind: 'a' };
  const A = account({ entry: aEntry });
  let threw = null;
  try { await updateCommand(A.ctx, parseArgs(['update', 'acme']), { ...ENV, A_BUNDLE_DIR: dir }, { out: () => {} }); }
  catch (e) { threw = e; }
  ok('update kind a with no placement: refused before any upload', threw !== null && /Nothing was uploaded/.test(threw ? threw.message : '') && /placement/.test(threw.message) && !/usage:/.test(threw.message) && !A.calls.some((c) => c.startsWith('PUT')));
  const B = account({ entry: aEntry });
  let r = null;
  threw = null;
  try { r = await updateCommand(B.ctx, parseArgs(['update', 'acme', '--placement', 'azure:westus2']), { ...ENV, A_BUNDLE_DIR: dir }, { out: () => {} }); }
  catch (e) { threw = e; }
  finally { rmSync(dir, { recursive: true, force: true }); }
  let meta = null;
  const body = B.uploaded();
  if (body && typeof body.get === 'function') meta = JSON.parse(await body.get('metadata').text());
  ok('update kind a: placement is sent, bindings kept, no migrations', threw === null && r && meta
    && meta.placement && meta.placement.mode === 'targeted' && meta.placement.region === 'azure:westus2'
    && JSON.stringify(meta.keep_bindings) === JSON.stringify(['secret_text']) && !Object.hasOwn(meta, 'migrations'));
}

// 7. teardownDemoSite makes the same API calls it made before this change.
{
  const calls = [];
  const fetchImpl = async (url, init) => {
    const p = String(url).split('/client/v4')[1];
    calls.push(`${init.method} ${p}`);
    const okBody = (result) => ({ ok: true, status: 200, text: async () => JSON.stringify({ success: true, result }) });
    if (init.method === 'GET' && /\/dns_records/.test(p)) return okBody([{ id: 'rec1', type: 'AAAA', name: 'demo-ddd.skyphusionwp.dev', content: '100::', proxied: true }]);
    if (init.method === 'GET' && /\/storage\/kv\/namespaces\?/.test(p)) return okBody([{ id: 'OCOLD', title: 'wp-wfp-demo-ddd-oc' }]);
    if (init.method === 'GET' && /\/queues\?/.test(p)) return okBody([
      { queue_id: 'Q1', queue_name: 'wp-wfp-demo-ddd-email' },
      { queue_id: 'Q2', queue_name: 'wp-wfp-demo-ddd-email-dlq' },
    ]);
    if (init.method === 'GET' && /\/objects/.test(p)) return okBody({ objects: [] });
    if (init.method === 'DELETE') return okBody({});
    return okBody({});
  };
  const env = { CF_ACCOUNT_ID: 'ACCT', WP_PROVISION_TOKEN: 'wp-tok', WFP_KV_ID: 'SERVERKV', WFP_NAMESPACE: 'wp-wfp' };
  const done = await teardownDemoSite({ acct: 'ACCT', token: 'wp-tok', fetchImpl }, env, 'demo-ddd.skyphusionwp.dev',
    { name: 'demo-ddd', script: 'site-demo-ddd', mediaBucket: 'wp-wfp-demo-ddd-media', saasZoneId: 'SERVERZONE' });
  const want = [
    'GET /zones/SERVERZONE/dns_records?type=AAAA&name=demo-ddd.skyphusionwp.dev&content=100%3A%3A',
    'DELETE /zones/SERVERZONE/dns_records/rec1',
    'DELETE /accounts/ACCT/workers/dispatch/namespaces/wp-wfp/scripts/site-demo-ddd',
    'GET /accounts/ACCT/storage/kv/namespaces?per_page=100&page=1',
    'DELETE /accounts/ACCT/storage/kv/namespaces/OCOLD',
    'GET /accounts/ACCT/queues?per_page=100&page=1',
    'DELETE /accounts/ACCT/queues/Q1',
    'GET /accounts/ACCT/queues?per_page=100&page=1',
    'DELETE /accounts/ACCT/queues/Q2',
    'DELETE /accounts/ACCT/vectorize/v2/indexes/wp-wfp-demo-ddd-search',
    'GET /accounts/ACCT/r2/buckets/wp-wfp-demo-ddd-media/objects?per_page=1000',
    'DELETE /accounts/ACCT/r2/buckets/wp-wfp-demo-ddd-media',
    'DELETE /accounts/ACCT/storage/kv/namespaces/SERVERKV/values/demo-ddd.skyphusionwp.dev',
  ];
  ok('teardownDemoSite: the same API calls as before', calls.join('\n') === want.join('\n') && done.script && done.bucket && done.kv);
}

// 8. undoStore makes the same API calls as before (front door, then the site parts, no database).
{
  const undoStore = sites.undoStore;
  const calls = [];
  const fetchImpl = async (url, init) => {
    const p = String(url).split('/client/v4')[1];
    calls.push(`${init.method} ${p}`);
    const okBody = (result) => ({ ok: true, status: 200, text: async () => JSON.stringify({ success: true, result }) });
    if (init.method === 'GET' && /\/storage\/kv\/namespaces\?/.test(p)) return okBody([{ id: 'OC1', title: 'wp-wfp-acme-oc' }]);
    if (init.method === 'GET' && /\/queues\?/.test(p)) return okBody([
      { queue_id: 'Q1', queue_name: 'wp-wfp-acme-email' },
      { queue_id: 'Q2', queue_name: 'wp-wfp-acme-email-dlq' },
    ]);
    if (init.method === 'GET' && /\/objects/.test(p)) return okBody({ objects: [] });
    if (init.method === 'DELETE') return okBody({});
    return okBody({});
  };
  let threw = null;
  if (typeof undoStore !== 'function') threw = new Error('undoStore is not exported');
  else {
    try { await undoStore({ acct: 'ACCT', token: 'tok', fetchImpl }, { name: 'acme', kvId: 'MAP', namespace: 'NS', hostname: 'acme.example' }); }
    catch (e) { threw = e; }
  }
  const want = [
    'DELETE /accounts/ACCT/workers/scripts/wp-acme',
    'DELETE /accounts/ACCT/workers/dispatch/namespaces/NS/scripts/site-acme',
    'GET /accounts/ACCT/storage/kv/namespaces?per_page=100&page=1',
    'DELETE /accounts/ACCT/storage/kv/namespaces/OC1',
    'GET /accounts/ACCT/queues?per_page=100&page=1',
    'DELETE /accounts/ACCT/queues/Q1',
    'GET /accounts/ACCT/queues?per_page=100&page=1',
    'DELETE /accounts/ACCT/queues/Q2',
    'DELETE /accounts/ACCT/vectorize/v2/indexes/wp-wfp-acme-search',
    'GET /accounts/ACCT/r2/buckets/wp-wfp-acme-media/objects?per_page=1000',
    'DELETE /accounts/ACCT/r2/buckets/wp-wfp-acme-media',
    'DELETE /accounts/ACCT/storage/kv/namespaces/MAP/values/acme.example',
  ];
  ok('undoStore: the same API calls as before', threw === null && calls.join('\n') === want.join('\n'));
}

// 8b. ernst B2 (#1484): a Vectorize index the token cannot delete (10000) is returned by undoStore, not lost.
{
  const calls = [];
  const fetchImpl = async (url, init) => {
    const p = String(url).split('/client/v4')[1];
    calls.push(`${init.method} ${p}`);
    const okBody = (result) => ({ ok: true, status: 200, text: async () => JSON.stringify({ success: true, result }) });
    if (init.method === 'DELETE' && /\/vectorize\/v2\/indexes\//.test(p)) return { ok: false, status: 403, text: async () => JSON.stringify({ success: false, errors: [{ code: 10000, message: 'stand-in' }] }) };
    if (init.method === 'GET' && /\/objects/.test(p)) return okBody({ objects: [] });
    if (init.method === 'GET') return okBody([]);
    return okBody({});
  };
  const left = await sites.undoStore({ acct: 'ACCT', token: 'tok', fetchImpl }, { name: 'acme', kvId: 'MAP', namespace: 'NS', hostname: 'acme.example' });
  ok('undoStore #1484: the search index the token cannot delete is reported as left', Array.isArray(left) && left.length === 1 && /wp-wfp-acme-search/.test(left[0]));
  ok('undoStore #1484: the steps after the index still ran', calls.some((c) => c.startsWith('DELETE /accounts/ACCT/storage/kv/namespaces/MAP/values/acme.example')));
}

// 9. compatibility_date and compatibility_flags come from the live script details,
//    not from WFP_COMPAT and not from a wrangler.toml in the bundle directory.
//    --compat-date and --compat-flags change them on purpose and print old and new.
function compatBundle() {
  const dir = bundleDir();
  writeFileSync(join(dir, 'wrangler.toml'), `compatibility_date = "${DISK_DATE}"\ncompatibility_flags = ["nodejs_compat", "disk_only_flag"]\n`);
  writeFileSync(join(dir, 'index-a-lean.js'), 'export default { fetch() { return new Response("a"); } }\n');
  return dir;
}
async function metaOf(uploaded) {
  const body = uploaded();
  if (!body || typeof body.get !== 'function') return null;
  return JSON.parse(await body.get('metadata').text());
}
{
  const dir = compatBundle();
  const A = account();
  const lines = [];
  let threw = null;
  try {
    await updateCommand(A.ctx, parseArgs(['update', 'acme']), { ...ENV, BDOSQL_BUNDLE_DIR: dir }, { out: (x) => lines.push(String(x)) });
  } catch (e) { threw = e; }
  finally { rmSync(dir, { recursive: true, force: true }); }
  const meta = await metaOf(A.uploaded);
  const txt = lines.join('\n');
  ok('update: compatibility_date and compatibility_flags come from the live script, not from WFP_COMPAT or the bundle',
    threw === null && meta && meta.compatibility_date === LIVE_DATE && JSON.stringify(meta.compatibility_flags) === JSON.stringify(ADDED_FLAGS)
    && meta.compatibility_date !== ENV.WFP_COMPAT && meta.compatibility_date !== DISK_DATE
    && !JSON.stringify(meta.compatibility_flags).includes('disk_only_flag'));
  ok('#1778 update: the re-upload carries the Workers Cache config again (a PUT replaces the script)', meta && meta.cache_options && meta.cache_options.enabled === true && meta.exports && meta.exports.Pages.cache.enabled === true && meta.exports.default.cache.enabled === false);
  ok('update: the output names the live script as the source',
    threw === null && txt.includes(`compatibility_date: ${LIVE_DATE} (from the live script)`)
    && txt.includes('compatibility_flags: nodejs_compat -> nodejs_compat enable_request_signal (enable_request_signal added, #721)')
    && !txt.includes(ENV.WFP_COMPAT) && !txt.includes(DISK_DATE) && !txt.includes('warning:'));
}
{
  const dir = compatBundle();
  const A = account();
  const lines = [];
  let threw = null;
  try {
    await updateCommand(A.ctx, parseArgs(['update', 'acme', '--compat-date', '2025-11-02']), { ...ENV, BDOSQL_BUNDLE_DIR: dir }, { out: (x) => lines.push(String(x)) });
  } catch (e) { threw = e; }
  finally { rmSync(dir, { recursive: true, force: true }); }
  const meta = await metaOf(A.uploaded);
  const txt = lines.join('\n');
  ok('update: --compat-date changes the date and prints the old and new values',
    threw === null && meta && meta.compatibility_date === '2025-11-02' && JSON.stringify(meta.compatibility_flags) === JSON.stringify(ADDED_FLAGS)
    && txt.includes(`compatibility_date: ${LIVE_DATE} -> 2025-11-02 (--compat-date)`)
    && txt.includes('compatibility_flags: nodejs_compat -> nodejs_compat enable_request_signal'));
}
{
  const dir = compatBundle();
  const A = account();
  const lines = [];
  let threw = null;
  try {
    await updateCommand(A.ctx, parseArgs(['update', 'acme', '--compat-flags', 'nodejs_compat,enable_request_signal']), { ...ENV, BDOSQL_BUNDLE_DIR: dir }, { out: (x) => lines.push(String(x)) });
  } catch (e) { threw = e; }
  finally { rmSync(dir, { recursive: true, force: true }); }
  const meta = await metaOf(A.uploaded);
  const txt = lines.join('\n');
  ok('update: --compat-flags changes the flags and prints the old and new values',
    threw === null && meta && meta.compatibility_date === LIVE_DATE
    && JSON.stringify(meta.compatibility_flags) === JSON.stringify(['nodejs_compat', 'enable_request_signal'])
    && txt.includes('compatibility_flags: nodejs_compat -> nodejs_compat enable_request_signal (--compat-flags)')
    && txt.includes(`compatibility_date: ${LIVE_DATE} (from the live script)`));
}
{
  const dir = compatBundle();
  const A = account({ entry: { script: 'site-acme', kind: 'a', placementRegion: 'azure:westus2' } });
  const lines = [];
  let threw = null;
  try {
    await updateCommand(A.ctx, parseArgs(['update', 'acme']), { ...ENV, A_BUNDLE_DIR: dir }, { out: (x) => lines.push(String(x)) });
  } catch (e) { threw = e; }
  finally { rmSync(dir, { recursive: true, force: true }); }
  const meta = await metaOf(A.uploaded);
  ok('update kind a: compatibility_date and compatibility_flags come from the live script, plus enable_request_signal (#4408)',
    threw === null && meta && meta.compatibility_date === LIVE_DATE && JSON.stringify(meta.compatibility_flags) === JSON.stringify(ADDED_FLAGS));
}
// #4408: when enable_request_signal is not added.
for (const [what, args, flags, warns] of [
  ['a live script that has it gets it once', [], ['nodejs_compat', 'enable_request_signal'], false],
  ['disable_request_signal is kept, and warned about', ['--compat-flags', 'nodejs_compat,disable_request_signal'], ['nodejs_compat', 'disable_request_signal'], true],
  ['a --compat-flags list without it is sent as given, and warned about', ['--compat-flags', 'nodejs_compat'], ['nodejs_compat'], true],
  ['a date that has it by default needs nothing', ['--compat-date', '2026-11-17'], ['nodejs_compat'], false],
]) {
  const dir = compatBundle();
  const A = account(what.startsWith('a live script') ? { scriptResult: { script: { ...DEFAULT_SCRIPT.script, compatibility_flags: flags } } } : {});
  const lines = [];
  await updateCommand(A.ctx, parseArgs(['update', 'acme', ...args]), { ...ENV, BDOSQL_BUNDLE_DIR: dir }, { out: (x) => lines.push(String(x)) });
  rmSync(dir, { recursive: true, force: true });
  const meta = await metaOf(A.uploaded);
  ok(`update #4408: ${what}`, JSON.stringify(meta?.compatibility_flags) === JSON.stringify(flags) && lines.join('\n').includes('warning: without enable_request_signal') === warns);
}
{
  const dir = compatBundle();
  const A = account({ scriptResult: { script: { id: 'site-acme', compatibility_flags: LIVE_FLAGS } } });
  let threw = null;
  try { await updateCommand(A.ctx, parseArgs(['update', 'acme']), { ...ENV, BDOSQL_BUNDLE_DIR: dir }, { out: () => {} }); }
  catch (e) { threw = e; }
  finally { rmSync(dir, { recursive: true, force: true }); }
  ok('update: a missing compatibility_date is refused before any upload',
    threw !== null && /compatibility_date/.test(threw ? threw.message : '') && /Nothing was uploaded/.test(threw.message) && !A.calls.some((c) => c.startsWith('PUT')));
}
{
  const dir = compatBundle();
  const A = account({ scriptResult: { script: { id: 'site-acme', compatibility_date: LIVE_DATE } } });
  let threw = null;
  try { await updateCommand(A.ctx, parseArgs(['update', 'acme']), { ...ENV, BDOSQL_BUNDLE_DIR: dir }, { out: () => {} }); }
  catch (e) { threw = e; }
  finally { rmSync(dir, { recursive: true, force: true }); }
  ok('update: missing compatibility_flags are refused before any upload',
    threw !== null && /compatibility_flags/.test(threw ? threw.message : '') && /Nothing was uploaded/.test(threw.message) && !A.calls.some((c) => c.startsWith('PUT')));
}
{
  const dir = compatBundle();
  const A = account({ compatStatus: 500 });
  let threw = null;
  try { await updateCommand(A.ctx, parseArgs(['update', 'acme']), { ...ENV, BDOSQL_BUNDLE_DIR: dir }, { out: () => {} }); }
  catch (e) { threw = e; }
  finally { rmSync(dir, { recursive: true, force: true }); }
  ok('update: compatibility details that cannot be read are refused before any upload',
    threw !== null && /compatibility/.test(threw ? threw.message : '') && /Nothing was uploaded/.test(threw.message) && !A.calls.some((c) => c.startsWith('PUT')));
}
{
  let bad = null, good = null;
  try { parseArgs(['update', 'acme', '--compat-date', '2025-02-31']); }
  catch (e) { bad = e; }
  try { good = parseArgs(['update', 'acme', '--compat-date', '2025-11-02']); }
  catch (e) { good = e; }
  ok('update: --compat-date must be YYYY-MM-DD',
    bad !== null && /YYYY-MM-DD/.test(bad.message) && good && good.compatDate === '2025-11-02' && !(good instanceof Error));
}

// #1480: update writes back the placement it used, only for kind a, and only when it differs.
{
  const dir = compatBundle();
  const A = account({ entry: { script: 'site-acme', kind: 'a', placementRegion: 'azure:westus2' } });
  let threw = null;
  try { await updateCommand(A.ctx, parseArgs(['update', 'acme', '--placement', 'aws:us-east-1']), { ...ENV, A_BUNDLE_DIR: dir }, { out: () => {} }); }
  catch (e) { threw = e; }
  finally { rmSync(dir, { recursive: true, force: true }); }
  const e1 = A.st.entry ? JSON.parse(A.st.entry) : null;
  ok('#1480 update kind a: the placement used is written back to the entry', threw === null && e1 && e1.placementRegion === 'aws:us-east-1' && e1.script === 'site-acme' && e1.kind === 'a');
}
{
  const dir = compatBundle();
  const A = account({ entry: { script: 'site-acme', kind: 'a', placementRegion: 'azure:westus2' } });
  try { await updateCommand(A.ctx, parseArgs(['update', 'acme']), { ...ENV, A_BUNDLE_DIR: dir }, { out: () => {} }); }
  finally { rmSync(dir, { recursive: true, force: true }); }
  ok('#1480 update kind a: the fallback region is used and the entry is not rewritten', !A.calls.some((c) => /^PUT .*\/storage\/kv\/namespaces\/MAP\/values\//.test(c)));
}
{
  const dir = compatBundle();
  const A = account({ entry: { script: 'site-acme', kind: 'a' } });
  try { await updateCommand(A.ctx, parseArgs(['update', 'acme', '--placement', 'azure:westus2']), { ...ENV, A_BUNDLE_DIR: dir }, { out: () => {} }); }
  finally { rmSync(dir, { recursive: true, force: true }); }
  const e2 = A.st.entry ? JSON.parse(A.st.entry) : null;
  ok('#1480 update kind a: an entry with no recorded region gets one', e2 && e2.placementRegion === 'azure:westus2');
}

// pagefeather#4472: update of an approach A bundle with remote packs.
const EMPTY_ZIP = Buffer.from([0x50, 0x4b, 0x05, 0x06, ...new Array(18).fill(0)]);
const sha = (b) => createHash('sha256').update(b).digest('hex');
async function packBundle({ packs = true, mutate, builtFor = 'BID', unbuilt } = {}) {
  const out = mkdtempSync(join(tmpdir(), 'pf4472-'));
  const modules = join(out, 'modules'), release = join(out, 'release');
  mkdirSync(modules); mkdirSync(release);
  writeStatic(release);
  const hashOf = (asset) => sha(Buffer.from(`bytes of ${asset}`));
  const inModule = ['oc-1.zip', 'st-1.zip', 'hot.zip'].filter((a) => a !== unbuilt).map(hashOf);
  writeFileSync(join(modules, 'index-a-lean.js'), `var build_id_default = "${builtFor}"; var packs = ${JSON.stringify(inModule)}; export default {}`);
  writeFileSync(join(modules, 'site.zip'), EMPTY_ZIP);
  writeFileSync(join(modules, 'opcache.zip'), EMPTY_ZIP);
  const files = [];
  for (const [asset, kind] of [['oc-1.zip', 'opcache'], ['st-1.zip', 'site']]) {
    const bytes = Buffer.from(`bytes of ${asset}`);
    files.push({ asset, path: `/_pf/BID/${asset}`, size: bytes.length, sha256: sha(bytes), hash: await assetContentHash(bytes, asset), kind });
    if (packs) writeFileSync(join(release, `a.${asset}`), bytes);
  }
  const index = { schema: 1, buildId: 'BID', opcache: { id: 'BID', packs: [{ sha256: hashOf('oc-1.zip') }] },
    site: { id: 'BID', packs: [{ sha256: hashOf('st-1.zip') }], hot: { sha256: hashOf('hot.zip') } }, files };
  if (mutate) mutate(index);
  if (packs) writeFileSync(join(release, 'a.remote-packs-index.json'), JSON.stringify(index));
  return { out, modules, files };
}
const A_ENTRY = { script: 'site-acme', kind: 'a', placementRegion: 'azure:westus2' };
const STALE = [...LIVE.filter((b) => b.name !== 'PHP_RUNTIME'), { type: 'assets', name: 'ASSETS' },
  { type: 'plain_text', name: 'OPCACHE_REMOTE', text: 'on' }, { type: 'plain_text', name: 'SITE_REMOTE', text: 'on' }];
const PACK_BINDINGS = ['ASSETS', 'OPCACHE_REMOTE', 'SITE_REMOTE'];
const writes = (calls) => calls.filter((c) => !c.startsWith('GET '));
async function run(A, env, opts = {}) {
  let threw = null;
  try { await updateCommand(A.ctx, parseArgs(['update', 'acme']), { ...ENV, ...env }, { out: () => {}, err: () => {}, ...opts }); }
  catch (e) { threw = e; }
  return { threw, meta: await metaOf(A.uploaded) };
}
{
  const b = await packBundle();
  const A = account({ entry: A_ENTRY, bindings: STALE, buckets: [[b.files[0].hash]] });
  const { threw, meta } = await run(A, { A_BUNDLE_DIR: b.modules });
  rmSync(b.out, { recursive: true, force: true });
  const names = meta ? meta.bindings.map((x) => x.name) : [];
  const session = at(A.calls, 'POST /accounts/ACCT/workers/dispatch/namespaces/NS/scripts/site-acme/assets-upload-session');
  const put = at(A.calls, 'PUT /accounts/ACCT/workers/dispatch/namespaces/NS/scripts/site-acme');
  ok('#4472 update with packs: an assets session opens for the script, before the upload', threw === null && session >= 0 && put > session);
  ok('#4472 update with packs: the completion token is in the metadata, /_pf/ reaches the Worker first',
    meta?.assets?.jwt === 'DONEJWT' && JSON.stringify(meta.assets.config.run_worker_first) === '["/_pf/*"]');
  ok('#4472 update with packs: ASSETS, OPCACHE_REMOTE and SITE_REMOTE are bound once each', PACK_BINDINGS.every((n) => names.filter((x) => x === n).length === 1));
  ok('#4472 update with packs: the other live bindings are kept', ['MEDIA', 'OC_KV', 'SITE_ORIGIN', 'PLANTED'].every((n) => names.includes(n)));
}
{
  // A release bundle that was fetched: its packs are in memory, and no folder is read.
  const bytes = Buffer.from('fetched pack');
  const fetched = { mainModule: 'index-a-lean.js', modules: [{ name: 'index-a-lean.js', content: 'export default {}', type: 'application/javascript+module' }],
    packs: { buildId: 'BID', opcache: { id: 'BID' }, site: null, files: [{ path: '/_pf/BID/oc-1.zip', bytes, hash: await assetContentHash(bytes, 'oc-1.zip'), kind: 'opcache' }] } };
  const A = account({ entry: A_ENTRY });
  const { threw, meta } = await run(A, {}, { fetched });
  const names = meta ? meta.bindings.map((x) => x.name) : [];
  ok('#4472 update with a fetched bundle: its packs go up', threw === null && meta?.assets?.jwt === 'SESSIONJWT' && names.includes('OPCACHE_REMOTE') && !names.includes('SITE_REMOTE'));
}
{
  const dir = compatBundle();
  const A = account({ entry: A_ENTRY, bindings: STALE });
  const { threw, meta } = await run(A, { A_BUNDLE_DIR: dir });
  rmSync(dir, { recursive: true, force: true });
  ok('#4472 update with no packs: the static files go up (#4489), and no OPCACHE_REMOTE or SITE_REMOTE',
    threw === null && meta?.assets?.jwt === 'SESSIONJWT' && !meta.bindings.some((x) => x.name === 'OPCACHE_REMOTE' || x.name === 'SITE_REMOTE') && meta.bindings.some((x) => x.name === 'ASSETS'));
}
for (const [what, opts, env, re] of [
  ['empty pack zips and no index', { packs: false }, {}, /empty pack zips/],
  ['a pack whose size is wrong', { mutate: (i) => { i.files[1].size += 1; } }, {}, /size/],
  ['SITE_REMOTE=0 with packs', {}, { SITE_REMOTE: '0' }, /cannot be turned off when a site is added or updated/],
  ['packs of another build', { builtFor: 'NEWER' }, {}, /are of build BID/],
  ['an OPcache pack of another build with the same id', { unbuilt: 'oc-1.zip' }, {}, /a pack hash is not/],
  ['a site pack of another build with the same id', { unbuilt: 'st-1.zip' }, {}, /a pack hash is not/],
  ['a hot pack of another build with the same id', { unbuilt: 'hot.zip' }, {}, /a pack hash is not/],
]) {
  const b = await packBundle(opts);
  const A = account({ entry: A_ENTRY });
  const { threw } = await run(A, { A_BUNDLE_DIR: b.modules, ...env });
  rmSync(b.out, { recursive: true, force: true });
  ok(`#4472 update with ${what}: refused, nothing written`, threw !== null && threw.exitCode === 2 && re.test(threw.message) && writes(A.calls).length === 0);
}

// pagefeather#4472: the pack variables must not fill an unreadable binding list before the upload's own refusal looks at it.
for (const [what, bindings, re] of [['no live bindings', [], /returned no bindings/], ['a live binding with no name', [...LIVE, { type: 'plain_text' }], /cannot be kept/]]) {
  const b = await packBundle();
  const A = account({ entry: A_ENTRY, bindings });
  const { threw } = await run(A, { A_BUNDLE_DIR: b.modules });
  rmSync(b.out, { recursive: true, force: true });
  ok(`#4472 update with packs and ${what}: refused, nothing written`, threw !== null && threw.exitCode === 2 && re.test(threw.message) && writes(A.calls).length === 0);
}

// pagefeather#4472: kind wp takes no remote-packs build. OBJECT_CACHE_L2=on with no OC_KV would write a namespace first.
{
  const dir = bundleDir();
  writeFileSync(join(dir, 'opcache.zip'), EMPTY_ZIP);
  const A = account({ bindings: LIVE.filter((b) => b.name !== 'OC_KV') });
  const { threw } = await run(A, { BDOSQL_BUNDLE_DIR: dir, OBJECT_CACHE_L2: 'on' });
  rmSync(dir, { recursive: true, force: true });
  ok('#4472 update kind wp with empty pack zips: refused, nothing written', threw !== null && threw.exitCode === 2 && /does not upload the packs of a kind wp/.test(threw.message) && writes(A.calls).length === 0);
}

// pagefeather#4472: a live kind wp site that reads remote packs (the provisioning Worker binds them) is not updated.
for (const bound of [{ type: 'assets', name: 'ASSETS' }, { type: 'plain_text', name: 'OPCACHE_REMOTE', text: 'on' }]) {
  const dir = bundleDir();
  const A = account({ bindings: [...LIVE, bound] });
  const { threw } = await run(A, { BDOSQL_BUNDLE_DIR: dir });
  rmSync(dir, { recursive: true, force: true });
  ok(`#4472 update kind wp whose live script binds ${bound.name}: refused, nothing written`,
    threw !== null && threw.exitCode === 2 && /would drop them/.test(threw.message) && /OPCACHE_REMOTE=0 build included/.test(threw.message) && writes(A.calls).length === 0);
}
{
  const dir = bundleDir();
  writeFileSync(join(dir, 'opcache.zip'), EMPTY_ZIP);
  const { threw } = await run(account(), { BDOSQL_BUNDLE_DIR: dir });
  rmSync(dir, { recursive: true, force: true });
  ok('#4472 update kind wp refusal names no deploy/wfp/site way out', threw !== null && /cannot carry packs for kind wp/.test(threw.message) && !/deploy\/wfp\/site/.test(threw.message));
}

// pagefeather#4472: the assets upload passes and the script PUT fails. Nothing else was written, and a rerun goes through.
{
  const b = await packBundle();
  const A = account({ entry: A_ENTRY });
  const inner = A.ctx.fetchImpl;
  let failPut = true;
  A.ctx.fetchImpl = async (url, init) => {
    if (failPut && init.method === 'PUT' && /\/scripts\/site-acme$/.test(url)) {
      A.calls.push(`PUT ${url.split('/client/v4')[1]}`);
      return res(500, { success: false, errors: [{ code: 10000, message: 'stand-in failure' }] });
    }
    return inner(url, init);
  };
  const first = await run(A, { A_BUNDLE_DIR: b.modules });
  failPut = false;
  const firstWrites = [...new Set(writes(A.calls).map((c) => c.replace(/ .*scripts\/site-acme/, ' script')))]; // the client retries the PUT
  ok('#4472 update whose PUT fails: the only writes are the assets session and the failed PUT',
    first.threw !== null && JSON.stringify(firstWrites) === JSON.stringify(['POST script/assets-upload-session', 'PUT script']));
  const again = await run(A, { A_BUNDLE_DIR: b.modules });
  rmSync(b.out, { recursive: true, force: true });
  ok('#4472 the rerun goes through, with the session token as the completion token', again.threw === null && again.meta?.assets?.jwt === 'SESSIONJWT');
}

// pagefeather#5067: an update of a site with OBJECT_CACHE_VERSIONS=on makes the triggers of an older release again.
{
  const answers = (list, seen) => async (url, init) => {
    seen.push(`${init.method} ${new URL(url).pathname}${new URL(url).search}`);
    return Response.json(list.length > 1 ? list.shift() : list[0]);
  };
  const run5067 = async (list, extra = {}) => {
    const seen = [], lines = [];
    const good = await versionsAtUpdate({ command: 'site update acme', hostname: 'acme.test', spikeToken: 'tok', err: (l) => lines.push(l),
      fetchImpl: answers(list, seen), sleep: async () => {}, ...extra });
    return { good, seen, text: lines.join('\n') };
  };
  const old = { ok: true, table: true, complete: true }; // the build from before the upload: no `stale` list
  const stale = { ok: true, table: true, complete: false, stale: ['wp_skyph_v_options_ai'], triggers: [] };
  const done = { ok: true, table: true, complete: true, stale: [], triggers: [] };
  let x = await run5067([old, stale, { ok: true, versioned: true }, done]);
  ok('5067: the old build still answering is read again, then the new one installs', x.good === true && x.seen.join(' | ')
    === 'GET /_ocversions?op=status | GET /_ocversions?op=status | POST /_ocversions?op=install | GET /_ocversions?op=status');
  x = await run5067([old]);
  ok('5067: an old build that never goes is a failure with the step to run', x.good === false && !x.seen.some((c) => c.startsWith('POST')) && /op=install/.test(x.text));
  x = await run5067([stale, { ok: true, versioned: false, busy: true, reason: 'timeout' }, { ok: true, table: true, triggers: [] }]);
  ok('5067: a held table is a warning that says to run the deploy again', x.good === true && /long transaction held the table; run the deploy again/.test(x.text) && !/OBJECT_CACHE_VERSIONS=0/.test(x.text));
  x = await run5067([stale, { ok: true, versioned: false, busy: true, reason: 'timeout' }, { ok: true, table: false, triggers: ['wp_skyph_v_options_ai'] }]);
  ok('5067: triggers with no table are a failure', x.good === false && /option writes fail/.test(x.text));
  x = await run5067([done], { spikeToken: undefined });
  ok('5067: with no token nothing is asked and the one step is printed', x.good === true && x.seen.length === 0 && /https:\/\/acme\.test\/_ocversions\?op=install/.test(x.text));

  x = await run5067([done], { spikeToken: 'se\ncret', fetchImpl: async (url, init) => { new Headers(init.headers); return Response.json(done); } });
  ok('5067: a token with a line break is refused and its value is not printed', x.good === false && !x.text.includes('cret') && !x.text.includes('se\n') && /character outside/.test(x.text));

  const dir = bundleDir();
  writeFileSync(join(dir, 'index-a-lean.js'), 'export default { fetch() { return new Response("a"); } }\n');
  for (const [flag, want] of [['on', 1], ['off', 0]]) {
    const A = account({ entry: A_ENTRY, bindings: [...LIVE, { type: 'plain_text', name: 'OBJECT_CACHE_VERSIONS', text: flag }] });
    const asked = [];
    const r = await updateCommand(A.ctx, parseArgs(['update', 'acme']), { ...ENV, A_BUNDLE_DIR: dir, SPIKE_TOKEN: 'tok' },
      { out: () => {}, err: () => {}, ensureVersions: async (q) => { asked.push(q.hostname); return { complete: false }; } });
    ok(`5067: site update with the flag ${flag} checks the triggers ${want} time(s), and a bad set is reported`, asked.length === want && r.versionsOk === (want === 0));
  }
  rmSync(dir, { recursive: true, force: true });
}

console.log(fails + ' failing');
process.exit(fails ? 1 : 0);
