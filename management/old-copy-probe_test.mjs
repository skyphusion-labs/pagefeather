// The probe of old copies (tests/management/old-copy-probe.mjs), and what an old copy answers (#4076). Everything here
// is simulated: a pass says nothing about how long a live Worker keeps an old copy.
import assert from 'node:assert/strict';
import { build } from './bundle/build.mjs';
import { fakeCloud } from './fixtures/fake-providers.mjs';
import { cloudflareHost } from './hosts/cloudflare.mjs';
import { MARK_HEADER, settingsMark } from './hosts/store-vars.mjs';
import { sqliteDriver } from './sqlite.mjs';
import { WORK } from './store-driver.mjs';
import { runProbe } from '../tests/management/old-copy-probe.mjs';

const dist = await Deno.makeTempDir({ prefix: 'pf-dist-' });
await build(dist);
globalThis.addEventListener('unload', () => Deno.removeSync(dist, { recursive: true }));

const env = { CLOUDFLARE_API_TOKEN: 'fixture', CLOUDFLARE_ACCOUNT_ID: 'fixture-account' };
const origin = 'https://management.example', storeId = '3f0c5a52-6f0e-4d07-9d1c-0a4b8c1d2e3f';

Deno.test('the mark names the settings and shows no store ID', async () => {
  const mark = change => settingsMark({ storeId, generation: '3', writes: true, ...change });
  const first = await mark();
  assert.match(first, /^[0-9a-f]{12}$/);
  assert.equal(await mark({ generation: 3 }), first);
  for (const change of [{ generation: '4' }, { writes: false }, { storeId: storeId.replace('3f', '4f') }]) {
    assert.notEqual(await mark(change), first);
  }
  assert.equal(await mark({ storeId: 'store' }), null);
  const reply = await cloudflareHost().fetch(new Request(origin + '/api/v1/health', { headers: { host: 'management.example' } }),
    { PF_MANAGEMENT_ORIGIN: origin, PF_MANAGEMENT_STORE_ID: storeId, PF_MANAGEMENT_GENERATION: '3', PF_MANAGEMENT_WRITES: 'test-change' });
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get(MARK_HEADER), first);
});

// old: 'warm' or 'cold' gives some requests of the watch to a copy with the settings from before the move.
async function probe({ old = null, wrong, rounds = 1, cancelFirst } = {}) {
  const work = await Deno.makeTempDir(), lines = [], cloud = fakeCloud({ app: true });
  let time = 0, copy = null, uploads = 0, after = 0;
  const fetchImpl = async (url, init = {}) => {
    const { pathname, hostname } = new URL(url);
    const reply = await wrong?.({ url, init, cloud });
    if (reply) return reply;
    const upload = init.method === 'PUT' && /\/workers\/scripts\/[^/]+$/.test(pathname);
    if (upload) uploads++;
    if (hostname.startsWith('api.')) return cloud.fetchImpl(url, init);
    if (old && !copy && pathname.includes('/operations/')) {
      const script = [...cloud.state.scripts.values()][0];
      const settings = Object.fromEntries(script.bindings.map(item => [item.name, item.text ?? item.id]));
      const { db } = cloud.state.databases.get(settings.DB);
      // One env object for all requests, as in one running copy: the kept check of the store hangs on it.
      const host = cloudflareHost({ createDriver: () => ({ ...sqliteDriver(db), work: WORK.testChange }) }), kept = { ...settings };
      copy = { uploads, ask: (to, sent) => host.fetch(new Request(to, sent), kept) };
      if (old === 'warm') assert.equal((await copy.ask(url, init)).status, 200);
    }
    if (copy && uploads > copy.uploads && time > 0 && pathname.includes('/probe/')) {
      after++;
      if (after > 100 && after <= 104) return copy.ask(url, init);
    }
    return cloud.fetchImpl(url, init);
  };
  try {
    const code = await runProbe({ work, env, minutes: 1, rounds, cancelFirst, readers: 2, fetchImpl, clock: () => time,
      waits: async ms => { time += ms; }, out: line => lines.push(line),
      extra: { store: cloud.store, sleep: async () => {}, lossWindow: 0, bundleDirectory: dist } });
    return { code, report: lines.join('\n'), cloud };
  } finally { await Deno.remove(work, { recursive: true }); }
}

const clean = ({ report, cloud }) => {
  assert.match(report, /teardown: [34] resources were there, 0 are there now/);
  assert.equal(cloud.state.databases.size + cloud.state.scripts.size, 0);
  assert.doesNotMatch(report, /workers\.dev|fixture|https?:|[0-9a-f]{8}-[0-9a-f]{4}|d1-\d/);
};

Deno.test('with no old copy: the seeded failure is reported and no reply of the watch is unexpected, in two rounds', async () => {
  const result = await probe({ rounds: 2 });
  assert.match(result.report, /round 2, all replies:\n  \d+ x GET 200, store 3, generation 7, switch on/);
  assert.equal(result.code, 0, result.report);
  assert.match(result.report, /seeded failure[^]*GET 503 store_unavailable, store 1, generation 1, switch on[^]*it was reported/);
  assert.match(result.report, /^0 replies were not expected$/m);
  clean(result);
});

Deno.test('with one cancelled move first, the real move is measured the same way', async () => {
  const result = await probe({ cancelFirst: true });
  assert.equal(result.code, 0, result.report);
  assert.match(result.report, /one move was stopped and cancelled\nbefore the move:\n  40 x GET 200, store 1, generation 3, switch on/);
  assert.match(result.report, /seeded failure[^]*GET 503 store_unavailable, store 1, generation 3, switch on[^]*it was reported/);
  assert.match(result.report, /round 1, all replies:\n  \d+ x GET 200, store \d, generation 6, switch on/);
  clean(result);
});

Deno.test('an old copy that had read its store before the move answers 503, not 401 or 403', async () => {
  const result = await probe({ old: 'warm' });
  assert.equal(result.code, 1, result.report);
  assert.match(result.report, /after the publish: GET 503 store_unavailable, store 1, generation 1, switch on/);
  assert.match(result.report, /after the publish: POST 503 unavailable, store 1, generation 1, switch on/);
  assert.match(result.report, /the last reply of old settings ended [0-9.]+ s after the publish/);
  assert.match(result.report, /^4 replies were not expected$/m);
  clean(result);
});

Deno.test('an old copy that had not read its store answers 503', async () => {
  const result = await probe({ old: 'cold' });
  assert.equal(result.code, 1, result.report);
  assert.match(result.report, /after the publish: GET 503 store_unavailable, store 1, generation 1, switch on/);
  assert.doesNotMatch(result.report, /after the publish: GET 401/);
  clean(result);
});

Deno.test('a seeded failure that is not reported makes the measurement not count', async () => {
  const result = await probe({ wrong: ({ url, cloud }) => cloud.state.databases.size > 1 && url.includes('/probe/')
    ? new Response('{}', { headers: { 'x-content-type-options': 'nosniff' } }) : null });
  assert.equal(result.code, 3, result.report);
  assert.match(result.report, /the measurement does not count: the seeded failure was not reported/);
  clean(result);
});

Deno.test('a database that is still there makes the teardown not complete', async () => {
  let kept = null;
  const result = await probe({ wrong: ({ url, init, cloud }) => {
    if (init.method === 'DELETE' && url.includes('/d1/')) { kept ??= url; if (url === kept) return Response.json({ success: true, result: {} }); }
    return null;
  } });
  assert.equal(result.code, 3, result.report);
  assert.match(result.report, /teardown is NOT complete/);
});
