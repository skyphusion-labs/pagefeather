// #1915 (TM-FI1211-26): a provision that made the search index and then failed removes THAT index, so the plain retry
// ("run the same command again") passes; a provision that was REFUSED (the index was not its own) deletes nothing.
// Stateful stub API: Vectorize indexes with descriptions (409 on an existing name), everything else answers ok.
//   node deploy/provision/tests/vectorize-undo-test.mjs
import { provisionSite } from '../provision.mjs';
import { bDosqlBindings, bDosqlResourceCreateOps, bDosqlSecrets, mediaBucketName } from '../wp-site-config.mjs';

let pass = 0, fail = 0;
const ok = (n, c) => { if (c) { pass++; console.log('PASS', n); } else { fail++; console.log('FAIL', n); } };

function api({ failUpload = false, indexes = {}, failDelete = false } = {}) {
  const calls = [];
  const state = { indexes: { ...indexes }, failUpload };
  const reply = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
  const fetchImpl = async (url, init) => {
    const p = String(url).split('/client/v4')[1];
    calls.push(`${init.method} ${p}`);
    if (/\/vectorize\/v2\/indexes$/.test(p)) {
      if (init.method === 'POST') {
        const b = JSON.parse(init.body);
        if (b.name in state.indexes) return reply(409, { success: false, errors: [{ code: 1000, message: 'index already exists' }] });
        state.indexes[b.name] = b.description || '';
        return reply(200, { success: true, result: { name: b.name } });
      }
      return reply(200, { success: true, result: Object.entries(state.indexes).map(([name, description]) => ({ name, description })) });
    }
    if (/\/vectorize\/v2\/indexes\/[^/]+$/.test(p) && init.method === 'DELETE') {
      if (failDelete) return reply(403, { success: false, errors: [{ code: 10000, message: 'forbidden' }] });
      delete state.indexes[p.split('/').pop()];
      return reply(200, { success: true, result: null });
    }
    if (init.method === 'PUT' && /\/scripts\/site-/.test(p) && state.failUpload) return reply(400, { success: false, errors: [{ code: 10021, message: 'upload refused (test)' }] });
    if (init.method === 'GET' && /\/storage\/kv\/namespaces\/[^/]+\/values\//.test(p)) return reply(404, { success: false, errors: [{ code: 10009, message: 'key not found' }] });
    if (init.method === 'GET' && /\/scripts\/[^/]+$/.test(p)) return reply(404, { success: false, errors: [{ code: 10090 }] });
    if (init.method === 'POST' && /\/storage\/kv\/namespaces$/.test(p)) return reply(200, { success: true, result: { id: 'OCKVID', title: 'oc' } });
    return reply(200, { success: true, result: {} });
  };
  return { fetchImpl, calls, state };
}
const name = 'undo1';
const opts = { mediaBucket: mediaBucketName(name), siteOrigin: `https://${name}.example.dev`, location: 'enam', enable: ['vectorize-search'] };
const cfg = () => ({
  kind: 'wp', name, namespace: 'wp-wfp', kvId: 'KV', hostname: `${name}.example.dev`,
  compatibilityDate: '2026-07-01', mainModule: 'index.js', modules: [{ name: 'index.js', content: 'export default {}' }],
  resourceBindings: bDosqlBindings(opts), resourceCreateOps: bDosqlResourceCreateOps(opts), sqliteClasses: ['PhpRuntime'],
  secrets: { WP_SALT: 's1', SPIKE_TOKEN: 'spk', ...bDosqlSecrets(opts) }, buckets: { media: opts.mediaBucket },
  installRetries: 1, installIntervalMs: 0, installBudgetMs: 0,
});
const IDX = `wp-wfp-${name}-search`;
const dels = (a) => a.calls.filter((c) => /^DELETE .*\/vectorize\/v2\/indexes\//.test(c));

// 1. The provision makes the index, then the upload fails: the index THIS run made is removed.
{
  const a = api({ failUpload: true });
  let err = null; try { await provisionSite({ acct: 'ACCT', token: 'T', fetchImpl: a.fetchImpl }, cfg()); } catch (e) { err = e; }
  ok('the upload fails after the create: the provision throws', err !== null && err.refused !== true);
  ok('the index this run made is deleted, once, by name', dels(a).length === 1 && dels(a)[0].endsWith(`/vectorize/v2/indexes/${IDX}`));
  ok('no index is left in the account', Object.keys(a.state.indexes).length === 0);
  // the plain retry: same command again, the upload works now
  a.state.failUpload = false;
  let err2 = null; let r2 = null; try { r2 = await provisionSite({ acct: 'ACCT', token: 'T', fetchImpl: a.fetchImpl }, cfg()); } catch (e) { err2 = e; }
  ok('the plain retry is NOT refused (it makes the index again and finishes)', err2 === null && r2 && r2.steps.some((s) => s.resource === 'vectorize-search' && s.created === true));
}

// 2. The create is REFUSED (the index is not this run's): nothing is deleted, the other site's index stays.
{
  const a = api({ failUpload: true, indexes: { [IDX]: 'pagefeather-site:other:1' } });
  let err = null; try { await provisionSite({ acct: 'ACCT', token: 'T', fetchImpl: a.fetchImpl }, cfg()); } catch (e) { err = e; }
  ok('a leftover index: the provision is refused', err !== null && err.refused === true);
  ok('a refusal deletes nothing: zero DELETE, the index stays', dels(a).length === 0 && IDX in a.state.indexes);
  ok('a refusal uploads nothing', !a.calls.some((c) => /^PUT .*\/scripts\/site-/.test(c)));
}

// 3. The delete itself is refused (a token without Vectorize write): the leftover is said on the error, not hidden.
{
  const a = api({ failUpload: true, failDelete: true });
  let err = null; try { await provisionSite({ acct: 'ACCT', token: 'T', fetchImpl: a.fetchImpl }, cfg()); } catch (e) { err = e; }
  ok('the delete is refused: the original error is kept and the index is named as left behind', err !== null && Array.isArray(err.indexLeftBehind) && err.indexLeftBehind[0] === IDX);
}

console.log(fail === 0 ? `all passed (${pass})` : `${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
