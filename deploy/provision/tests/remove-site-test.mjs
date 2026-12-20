// #782: removeNamespaceSite (provision.mjs), one removal for a core-path site, with a stand-in Cloudflare API.
// The lead's ruling (2026-11-17): traffic first (the custom hostname, then the proxied DNS record), then the script
// and its resources, the registry entry LAST so a retry finds what is left; a dry run unless deleteData, and it
// says that deleting the script deletes the site's database.
// Run: node deploy/provision/tests/remove-site-test.mjs
process.env.CF_RETRY_BASE_S = '0'; // #2078: a stand-in that answers 5xx, 429 or 10002 is retried by cfFetch; no real pause between the tries
import { removeNamespaceSite } from '../provision.mjs';
import { parseArgs, removeCommand } from '../cli.mjs';
import { spawnSync } from 'node:child_process';

let fails = 0;
function ok(label, cond) { console.log((cond ? 'PASS ' : 'FAIL ') + label); if (!cond) fails++; }
const res = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) });
const okJ = (result) => res(200, { success: true, errors: [], result });

// A stand-in account. `have` names what exists; `fail` is a "METHOD /path" prefix that answers 500.
function account({ have = {}, fail = null } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const p = url.split('/client/v4')[1]; const m = init.method; const c = `${m} ${p}`;
    calls.push(c);
    if (m === 'GET' && /\/zones\/[^/?]+$/.test(p)) return okJ({ name: 'skyphusionwp.dev' });
    if (fail && c.startsWith(fail)) return res(500, { success: false, errors: [{ code: 10000, message: 'stand-in failure' }] });
    if (m === 'GET' && /\/dns_records\?/.test(p)) return okJ(have.dns ? [{ id: 'DNS1', type: 'AAAA', name: 'acme.skyphusionwp.dev', content: '100::', proxied: true }] : []);
    if (m === 'GET' && /\/storage\/kv\/namespaces\?/.test(p)) return okJ(have.oc ? [{ id: 'OC1', title: 'wp-wfp-acme-oc' }, { id: 'OTHER', title: 'wp-wfp-other-oc' }] : [{ id: 'OTHER', title: 'wp-wfp-other-oc' }]);
    if (m === 'GET' && /\/queues\?/.test(p)) return okJ(have.queues ? [{ queue_id: 'Q1', queue_name: 'wp-wfp-acme-email' }, { queue_id: 'Q2', queue_name: 'wp-wfp-acme-email-dlq' }] : []);
    if (m === 'GET' && /\/r2\/buckets\/[^/]+\/objects/.test(p)) return have.bucket ? okJ({ objects: [] }) : res(404, { success: false, errors: [{ code: 10006, message: 'no bucket' }] });
    if (m === 'DELETE') return have.none ? res(404, { success: false, errors: [] }) : okJ({});
    return okJ({});
  };
  return { calls, ctx: { acct: 'ACCT', token: 'tok', fetchImpl } };
}
const ALL = { dns: true, oc: true, queues: true, bucket: true };
const base = (over = {}) => ({ ns: 'NS', kvId: 'MAP', hostname: 'acme.skyphusionwp.dev', name: 'acme', saasZoneId: 'ZONE',
  entry: { script: 'site-acme', kind: 'wp', customHostnameId: 'CH1' }, ...over });
const at = (calls, s) => calls.findIndex((c) => c.startsWith(s));

// 1. The default is a dry run: no API call at all, and the plan says the database goes with the script.
{
  const { calls, ctx } = account({ have: ALL });
  const r = await removeNamespaceSite(ctx, base());
  ok('dry run by default: no API call', calls.length === 0);
  ok('dry run: reported as a dry run', r.dryRun === true);
  ok('dry run: the plan names every part, in order', JSON.stringify(r.plan.map((x) => x.part)) === JSON.stringify(
    ['custom hostname', 'DNS record', 'site code and database', 'object cache', 'email queues', 'search index', 'media bucket', 'site entry']));
  ok('dry run: it says deleting the script deletes the database', /database/.test(r.dataLoss || '') && /script|code/.test(r.dataLoss || ''));
}
// 2. With deleteData: every part, traffic first, the entry last, never another site.
{
  const { calls, ctx } = account({ have: ALL });
  const r = await removeNamespaceSite(ctx, base({ deleteData: true }));
  const i = {
    ch: at(calls, 'DELETE /zones/ZONE/custom_hostnames/CH1'), dns: at(calls, 'DELETE /zones/ZONE/dns_records/DNS1'),
    script: at(calls, 'DELETE /accounts/ACCT/workers/dispatch/namespaces/NS/scripts/site-acme'),
    oc: at(calls, 'DELETE /accounts/ACCT/storage/kv/namespaces/OC1'), q1: at(calls, 'DELETE /accounts/ACCT/queues/Q1'),
    q2: at(calls, 'DELETE /accounts/ACCT/queues/Q2'), vec: at(calls, 'DELETE /accounts/ACCT/vectorize/v2/indexes/wp-wfp-acme-search'),
    bucket: at(calls, 'DELETE /accounts/ACCT/r2/buckets/wp-wfp-acme-media'),
    entry: at(calls, 'DELETE /accounts/ACCT/storage/kv/namespaces/MAP/values/acme.skyphusionwp.dev'),
  };
  ok('delete: every part is deleted', Object.values(i).every((n) => n >= 0));
  ok('delete: the custom hostname, then DNS, before the script', i.ch < i.dns && i.dns < i.script);
  ok('delete: the resources after the script', i.script < i.oc && i.oc < i.q1 && i.q2 < i.vec && i.vec < i.bucket);
  ok('delete: the registry entry LAST', Object.entries(i).every(([k, n]) => k === 'entry' || n < i.entry));
  ok('delete: never another site\'s namespace', !calls.some((c) => c.endsWith('/storage/kv/namespaces/OTHER')));
  ok('delete: reported not a dry run, each part done', r.dryRun === false && r.done.length === 8);
}
// 3. No custom hostname recorded, no SaaS zone: those steps are skipped, the rest happen.
{
  const { calls, ctx } = account({ have: ALL });
  await removeNamespaceSite(ctx, base({ deleteData: true, saasZoneId: undefined, entry: { script: 'site-acme' } }));
  ok('no zone: no custom-hostname or DNS call', !calls.some((c) => /custom_hostnames|dns_records/.test(c)));
  ok('no zone: the script is still deleted', at(calls, 'DELETE /accounts/ACCT/workers/dispatch/namespaces/NS/scripts/site-acme') >= 0);
}
// 4. Nothing left (a rerun after a full remove): every step is done, nothing throws.
{
  const { ctx } = account({ have: { none: true } });
  let threw = null, r = null;
  try { r = await removeNamespaceSite(ctx, base({ deleteData: true })); } catch (e) { threw = e; }
  ok('rerun on an empty site: no throw', threw === null);
  ok('rerun on an empty site: every part reported', r && r.done.length === 8);
}
// 5. A failure part way stops the run, and the entry stays for the retry.
{
  const { calls, ctx } = account({ have: ALL, fail: 'DELETE /accounts/ACCT/workers/dispatch/namespaces/NS/scripts/site-acme' });
  let threw = null;
  try { await removeNamespaceSite(ctx, base({ deleteData: true })); } catch (e) { threw = e; }
  ok('a failed script delete throws', threw !== null);
  ok('after the failure: the entry is NOT deleted', at(calls, 'DELETE /accounts/ACCT/storage/kv/namespaces/MAP/values/') < 0);
  ok('after the failure: the bucket is not touched', at(calls, 'DELETE /accounts/ACCT/r2/buckets/') < 0);
  const again = account({ have: ALL });
  const r = await removeNamespaceSite(again.ctx, base({ deleteData: true }));
  ok('the retry completes', r.done.length === 8 && at(again.calls, 'DELETE /accounts/ACCT/storage/kv/namespaces/MAP/values/') >= 0);
}
// 5b. keepGoing (a rollback, the one-click undo): every step is tried, a failure is reported, not thrown.
{
  const { calls, ctx } = account({ have: ALL, fail: 'DELETE /accounts/ACCT/workers/dispatch/namespaces/NS/scripts/site-acme' });
  let threw = null, r = null;
  try { r = await removeNamespaceSite(ctx, base({ deleteData: true, keepGoing: true })); } catch (e) { threw = e; }
  ok('keepGoing: no throw', threw === null);
  ok('keepGoing: the failed part is reported with its error', r && r.left.length === 1 && r.left[0].part === 'site code and database' && /stand-in failure/.test(r.left[0].error));
  ok('keepGoing: the steps after it still run', at(calls, 'DELETE /accounts/ACCT/r2/buckets/wp-wfp-acme-media') >= 0);
}
// 5c. Without keepGoing, left is empty on success.
{
  const { ctx } = account({ have: ALL });
  const r = await removeNamespaceSite(ctx, base({ deleteData: true }));
  ok('success: nothing left', Array.isArray(r.left) && r.left.length === 0);
}
// 6. withEntry false (a half-made site with no entry): no registry delete, no entry in the plan.
{
  const { calls, ctx } = account({ have: ALL });
  const r = await removeNamespaceSite(ctx, base({ deleteData: true, withEntry: false, entry: null }));
  ok('withEntry false: no registry delete', at(calls, 'DELETE /accounts/ACCT/storage/kv/namespaces/MAP/values/') < 0);
  ok('withEntry false: the script is found by its derived name', at(calls, 'DELETE /accounts/ACCT/workers/dispatch/namespaces/NS/scripts/site-acme') >= 0);
  ok('withEntry false: no site entry in the plan', !r.plan.some((x) => x.part === 'site entry'));
}
// 7. A bad name is refused before any call.
{
  const { calls, ctx } = account({ have: ALL });
  let threw = null;
  try { await removeNamespaceSite(ctx, base({ deleteData: true, name: '../x' })); } catch (e) { threw = e; }
  ok('a bad name: refused, no call', threw !== null && calls.length === 0);
}
// ---- the CLI: site remove <name> [--delete-data] [--no-entry] ----
const throws = (f) => { try { f(); return false; } catch { return true; } };
ok('cli: remove <name> parses, a dry run by default', (() => { const a = parseArgs(['remove', 'acme']); return a.cmd === 'remove' && a.name === 'acme' && !a.deleteData && !a.noEntry; })());
ok('cli: --delete-data and --no-entry parse', (() => { const a = parseArgs(['remove', 'acme', '--delete-data', '--confirm', 'acme', '--no-entry']); return a.deleteData === true && a.noEntry === true; })());
ok('cli: remove needs a name', throws(() => parseArgs(['remove'])));
ok('cli: remove refuses a bad name', throws(() => parseArgs(['remove', 'Bad_Name'])));
ok('cli: remove refuses an unknown flag', throws(() => parseArgs(['remove', 'acme', '--force'])));
// A stateful stand-in: the entry and the script exist until deleted. sticky makes the entry DELETE a no-op.
// hideGets: the first N GETs of a listed key answer 404 (a fresh key, edge-cached absent). staleGets: after the DELETE, the next N
// GETs still answer the old value (edge-cached present). The key LIST always tells the truth (#1481).
function live({ entry = true, sticky = false, hideGets = 0, staleGets = 0, listStale = 0, readFails = false, scriptGhost = false, scriptStays = false, vectorize = null, body = { script: 'site-acme', kind: 'wp' } } = {}) {
  const st = { entry, script: true, hide: hideGets, stale: 0, listStale, deleted: false }; const calls = [];
  const fetchImpl = async (url, init) => {
    const p = url.split('/client/v4')[1]; const m = init.method; calls.push(`${m} ${p}`);
    if (m === 'GET' && /\/zones\/[^/?]+$/.test(p)) return okJ({ name: 'skyphusionwp.dev' });
    if (m === 'GET' && /\/storage\/kv\/namespaces\/MAP\/keys/.test(p)) { if (readFails && st.deleted) return res(500, { success: false, errors: [{ code: 10000, message: 'stand-in' }] }); if (st.deleted && st.listStale > 0) { st.listStale--; return okJ([{ name: 'acme.skyphusionwp.dev' }]); } return okJ(st.entry ? [{ name: 'acme.skyphusionwp.dev' }] : []); }
    if (/\/storage\/kv\/namespaces\/MAP\/values\//.test(p)) {
      if (m === 'GET' && st.entry && st.hide > 0) { st.hide--; return res(404, { success: false, errors: [{ code: 10009, message: 'key not found' }] }); }
      if (m === 'GET' && !st.entry && st.stale > 0) { st.stale--; return { ok: true, status: 200, text: async () => JSON.stringify(body) }; }
      if (m === 'GET') return st.entry ? { ok: true, status: 200, text: async () => JSON.stringify(body) } : res(404, { success: false, errors: [{ code: 10009, message: 'key not found' }] });
      if (m === 'DELETE') { if (!sticky) { st.entry = false; st.stale = staleGets; } st.deleted = true; return okJ({}); }
    }
    if (m === 'GET' && /\/dispatch\/namespaces\/NS\/scripts\/site-acme\/bindings$/.test(p)) return st.script ? okJ([{ type: 'r2_bucket', name: 'MEDIA' }]) : res(404, { success: false, errors: [{ code: 10007, message: 'not found' }] }); // a b-dosql site: no Hyperdrive binding
    if (/\/dispatch\/namespaces\/NS\/scripts\/site-acme$/.test(p)) {
      if (m === 'GET' && !st.script && scriptGhost) return okJ({ script: null });
      if (m === 'GET' && scriptStays) return okJ({ script: { id: 'site-acme' } });
      if (m === 'GET') return st.script ? okJ({ script: { id: 'site-acme' } }) : res(404, { success: false, errors: [{ code: 10007, message: 'not found' }] });
      if (m === 'DELETE') { st.script = false; return okJ({}); }
    }
    if (m === 'DELETE' && /\/vectorize\/v2\/indexes\//.test(p) && vectorize) return res(vectorize.status, { success: false, errors: [{ code: vectorize.code, message: 'stand-in' }] });
    if (m === 'GET' && /\?/.test(p)) return okJ([]);
    if (m === 'GET' && /\/objects/.test(p)) return res(404, { success: false, errors: [] });
    if (m === 'DELETE') return res(404, { success: false, errors: [] });
    return okJ({});
  };
  return { st, calls, ctx: { acct: 'ACCT', token: 'tok', fetchImpl } };
}
const ENV = { WFP_SAAS_ZONE_ID: 'ZONE', WFP_KV_ID: 'MAP', WFP_NAMESPACE: 'NS', WP_HOSTNAME: 'acme.skyphusionwp.dev', PF_KV_WAIT_MS: '0' };
{
  const L = live(); const lines = [];
  let threw = null;
  try { await removeCommand(L.ctx, parseArgs(['remove', 'acme']), ENV, { out: (x) => lines.push(String(x)) }); }
  catch (e) { threw = e; }
  const txt = lines.join('\n');
  ok('cli dry run: only reads, never deletes', !L.calls.some((c) => c.startsWith('DELETE')));
  ok('cli dry run: prints the plan, the data-loss warning and how to go on', /site code and database/.test(txt) && /database/.test(txt) && /--delete-data/.test(txt));
  ok('cli dry run: stops before the data and names what it kept', threw !== null && /Kept: site code and database/.test(threw.message) && /media bucket/.test(threw.message) && /Nothing was deleted/.test(threw.message));
}
{
  const L = live({ entry: false }); L.st.script = false; let threw = null; // #1481: no entry AND no site code
  try { await removeCommand(L.ctx, parseArgs(['remove', 'acme', '--delete-data', '--confirm', 'acme']), ENV, { out: () => {} }); } catch (e) { threw = e; }
  ok('cli: no registry entry is refused, naming --no-entry', threw && /--no-entry/.test(threw.message));
  ok('cli: that refusal deletes nothing', !L.calls.some((c) => c.startsWith('DELETE')));
}
{
  const L = live(); const lines = [];
  const r = await removeCommand(L.ctx, parseArgs(['remove', 'acme', '--delete-data', '--confirm', 'acme']), ENV, { out: (x) => lines.push(String(x)) });
  ok('cli delete: the entry and the script are gone, read back', L.st.entry === false && L.st.script === false && r.checked === true);
  ok('cli delete: the read-back is GETs after the deletes', L.calls.lastIndexOf('GET /accounts/ACCT/storage/kv/namespaces/MAP/values/acme.skyphusionwp.dev') > L.calls.findIndex((c) => c.startsWith('DELETE /accounts/ACCT/storage/kv/namespaces/MAP/values/')));
}
{
  const L = live({ sticky: true }); let threw = null;
  try { await removeCommand(L.ctx, parseArgs(['remove', 'acme', '--delete-data', '--confirm', 'acme']), ENV, { out: () => {} }); } catch (e) { threw = e; }
  ok('cli delete: an entry still present after its delete is a failure, not a success', threw && /still/.test(threw.message));
}
{
  const L = live({ entry: false });
  const r = await removeCommand(L.ctx, parseArgs(['remove', 'acme', '--delete-data', '--confirm', 'acme', '--no-entry']), ENV, { out: () => {} });
  ok('cli --no-entry: a half-made site is removed by derived names', L.st.script === false && r.dryRun === false);
}
// #1481: KV is eventually consistent. A fresh entry that reads absent is not "no site" while the site code is there; a deleted
// entry that still reads present is waited out (bounded), not called a failure at once; one read never decides absence.
{
  const L = live({ hideGets: 3 });
  let threw = null; let r = null;
  try { r = await removeCommand(L.ctx, parseArgs(['remove', 'acme', '--delete-data', '--confirm', 'acme']), ENV, { out: () => {} }); } catch (e) { threw = e; }
  ok('#1481 an entry that reads absent while the site code is there is removed by derived names', threw === null && r && r.checked === true && L.st.script === false);
  ok('#1481 ... and its key is deleted anyway (idempotent)', L.calls.some((c) => c.startsWith('DELETE /accounts/ACCT/storage/kv/namespaces/MAP/values/acme.skyphusionwp.dev')));
}
{
  const L = live({ staleGets: 4 });
  let threw = null;
  try { await removeCommand(L.ctx, parseArgs(['remove', 'acme', '--delete-data', '--confirm', 'acme']), ENV, { out: () => {} }); } catch (e) { threw = e; }
  ok('#1481 a deleted entry that reads present for a few reads is waited out, not a failed removal', threw === null && L.st.entry === false);
}
{
  const L = live({ staleGets: 400 });
  let threw = null;
  try { await removeCommand(L.ctx, parseArgs(['remove', 'acme', '--delete-data', '--confirm', 'acme']), ENV, { out: () => {} }); } catch (e) { threw = e; }
  ok('#1481 an entry that never reads absent within the bound is still a failure', threw !== null && /still present/.test(threw.message));
}
{
  const L = live({ entry: false }); L.st.script = false;
  let threw = null;
  try { await removeCommand(L.ctx, parseArgs(['remove', 'acme', '--delete-data', '--confirm', 'acme']), ENV, { out: () => {} }); } catch (e) { threw = e; }
  ok('#1481 no entry and no site code is refused, nothing deleted', threw !== null && /no registry entry/.test(threw.message) && !L.calls.some((c) => c.startsWith('DELETE')));
}
// ernst B1: an entry that holds customHostnameId reads absent. It must not be removed by derived names while the hostname stays live.
{
  const body = { script: 'site-acme', kind: 'wp', customHostnameId: 'CH1' };
  const L = live({ hideGets: 2, body }); let threw = null;
  try { await removeCommand(L.ctx, parseArgs(['remove', 'acme', '--delete-data', '--confirm', 'acme']), ENV, { out: () => {} }); } catch (e) { threw = e; }
  ok('#1481 B1 an entry that reads absent once or twice is waited for, and its custom hostname IS deleted', threw === null && L.calls.some((c) => c.startsWith('DELETE') && /custom_hostnames\/CH1/.test(c)));
}
{
  const body = { script: 'site-acme', kind: 'wp', customHostnameId: 'CH1' };
  const L = live({ hideGets: 400, body }); let threw = null;
  try { await removeCommand(L.ctx, parseArgs(['remove', 'acme', '--delete-data', '--confirm', 'acme']), ENV, { out: () => {} }); } catch (e) { threw = e; }
  ok('#1481 B1 an entry that never shows while the site code is there is refused, naming the custom hostname, nothing deleted', threw !== null && /custom hostname/.test(threw.message) && /Nothing was changed/.test(threw.message) && !L.calls.some((c) => c.startsWith('DELETE')));
}
// pagefeather#1806 (TM-FR1208-ERNST 22): the read-back judges absence from TWO reads (the value GET and the key list), never says
// "checked: gone" on a timeout or an unreadable read, and never steers to a second --delete-data (a re-added name would be deleted).
{
  const L = live({ listStale: 400 }); let threw = null; const lines = [];
  try { await removeCommand(L.ctx, parseArgs(['remove', 'acme', '--delete-data', '--confirm', 'acme']), ENV, { out: (x) => lines.push(String(x)) }); } catch (e) { threw = e; }
  ok('#1806 the value GET reads absent but the key list still names it: not gone (two reads must agree)', threw !== null && /not yet gone, read again/.test(threw.message));
  ok('#1806 ... no "checked" line is printed', !lines.some((x) => /checked:/.test(x)));
}
{
  const L = live({ staleGets: 400 }); let threw = null; const lines = [];
  try { await removeCommand(L.ctx, parseArgs(['remove', 'acme', '--delete-data', '--confirm', 'acme']), ENV, { out: (x) => lines.push(String(x)) }); } catch (e) { threw = e; }
  ok('#1806 after the bound: "not yet gone, read again", exit non-zero', threw !== null && /not yet gone, read again/.test(threw.message) && threw.exitCode !== 3);
  ok('#1806 ... never steers to a rerun of --delete-data, and never prints "checked"', !/rerun site remove/.test(threw.message) && !lines.some((x) => /checked:/.test(x)) && /do not rerun --delete-data/.test(threw.message));
}
{
  const L = live({ readFails: true }); let threw = null; const lines = [];
  try { await removeCommand(L.ctx, parseArgs(['remove', 'acme', '--delete-data', '--confirm', 'acme']), ENV, { out: (x) => lines.push(String(x)) }); } catch (e) { threw = e; }
  ok('#1806 a read-back that cannot read (500) is not "gone": not yet gone, no "checked"', threw !== null && /not yet gone, read again/.test(threw.message) && !lines.some((x) => /checked:/.test(x)));
}
{
  const L = live({ scriptGhost: true }); let threw = null; let r = null;
  try { r = await removeCommand(L.ctx, parseArgs(['remove', 'acme', '--delete-data', '--confirm', 'acme']), ENV, { out: () => {} }); } catch (e) { threw = e; }
  ok('#1806 the script: null ghost (HTTP 200 for a deleted script) counts as gone', threw === null && r && r.checked === true);
}
{
  const L = live({ scriptStays: true }); let threw = null;
  try { await removeCommand(L.ctx, parseArgs(['remove', 'acme', '--delete-data', '--confirm', 'acme']), ENV, { out: () => {} }); } catch (e) { threw = e; }
  ok('#1806 a script that is still listed after the bound is "not yet gone", naming the site code', threw !== null && /not yet gone, read again/.test(threw.message) && /site code site-acme/.test(threw.message));
}
// #1484: the restricted provisioning token has no Vectorize scope (Cloudflare 10000, an authentication error). The removal
// finishes every other part, then exits with the PARTIAL code (3), names the index and prints the command that finishes it.
// An index holds site content, so a removal that left it must never read as done.
{
  const L = live({ vectorize: { status: 403, code: 10000 } });
  let threw = null; let r = null; const lines = [];
  try { r = await removeCommand(L.ctx, parseArgs(['remove', 'acme', '--delete-data', '--confirm', 'acme']), ENV, { out: (x) => lines.push(String(x)) }); } catch (e) { threw = e; }
  ok('#1484 a 10000 on the Vectorize delete ends the removal as PARTIAL (exit code 3), not success', threw !== null && threw.exitCode === 3 && r === null);
  ok('#1484 ... after every other part is gone (code, entry)', L.st.script === false && L.st.entry === false);
  ok('#1484 ... naming the index and the command that finishes it', threw !== null && /wp-wfp-acme-search/.test(threw.message) && /vectorize delete wp-wfp-acme-search/.test(threw.message) && /PARTIAL/.test(threw.message));
  ok('#1484 ... and the index is never printed as deleted', !lines.some((x) => /deleted or absent: search index/.test(x)) && lines.some((x) => /NOT deleted: search index \(wp-wfp-acme-search\)/.test(x)));
  ok('#1484 the steps after Vectorize still ran (the entry key is deleted)', L.calls.some((c) => c.startsWith('DELETE /accounts/ACCT/storage/kv/namespaces/MAP/values/acme')));
}
{
  const L = live({ vectorize: { status: 500, code: 10001 } });
  let threw = null;
  try { await removeCommand(L.ctx, parseArgs(['remove', 'acme', '--delete-data', '--confirm', 'acme']), ENV, { out: () => {} }); } catch (e) { threw = e; }
  ok('#1484 any other Vectorize error still stops the removal, and as it had deleted parts first it is PARTLY done: exit code 3 (pagefeather#3207)', threw !== null && /deleteVectorizeIndex/.test(threw.message) && threw.exitCode === 3 && /PARTIAL/.test(threw.message) && /media bucket/.test(threw.message));
}
{
  const L = live();
  let threw = null; let r = null;
  try { r = await removeCommand(L.ctx, parseArgs(['remove', 'acme', '--delete-data', '--confirm', 'acme']), ENV, { out: () => {} }); } catch (e) { threw = e; }
  ok('#1484 a removal with nothing left behind still returns normally', threw === null && r && r.checked === true && (r.leftBehind || []).length === 0);
}
// ernst B3: the exit code is a process property. Run the CLI as a process against the stand-in (tests/stub-cf-fetch.mjs) and read $?.
{
  const run = (mode) => spawnSync(process.execPath, ['--import', new URL('./stub-cf-fetch.mjs', import.meta.url).pathname, new URL('../cli.mjs', import.meta.url).pathname, 'remove', 'acme', '--delete-data', '--confirm', 'acme'], {
    encoding: 'utf8', env: { PATH: process.env.PATH, STUB_VECTORIZE: mode, CLOUDFLARE_ACCOUNT_ID: '0123456789abcdef0123456789abcdef', CLOUDFLARE_API_TOKEN: 'tok', WFP_KV_ID: '0123456789abcdef0123456789abcdef', WFP_NAMESPACE: 'NS', WFP_SAAS_ZONE_ID: '0123456789abcdef0123456789abcdef', WP_HOSTNAME: 'acme.skyphusionwp.dev', PF_KV_WAIT_MS: '0' },
  });
  const a = run('denied'), b = run('ok'), c = run('fail');
  ok('#1484 B3 the process exits 3 when the Vectorize index is left behind, and says PARTIAL', a.status === 3 && /PARTIAL/.test(a.stderr));
  ok('#1484 B3 the process exits 0 when every part is deleted', b.status === 0);
  ok('#1484 B3 the process exits 3 on any other failure after parts were deleted (pagefeather#3207), and says PARTIAL', c.status === 3 && /PARTIAL/.test(c.stderr));
}
console.log(fails + ' failing');
process.exit(fails ? 1 : 0);
