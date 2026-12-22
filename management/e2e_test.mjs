// The parts of the end-to-end run (tests/management/e2e.mjs) that need no provider.
import assert from 'node:assert/strict';
import { STEPS, notApplicable, redact, runE2e, startShipped, freePort, workerChange, workerHolds } from '../tests/management/e2e.mjs';
import { fakeCloud } from './fixtures/fake-providers.mjs';
import { cloudflareProvider } from './install/cloudflare.mjs';
import { workerBindings } from './hosts/cloudflare-config.mjs';

const address = port => `http://127.0.0.1:${port}`;
const serve = port => Deno.serve({ hostname: '127.0.0.1', port, onListen() {} }, () => new Response('ok'));
const listener = port => `'${Deno.execPath()}' eval 'Deno.serve({hostname:"127.0.0.1",port:${port}},()=>new Response("ok"))'`;

Deno.test('e2e: the local start counts only the process that it started', async () => {
  // The control: a process that says that it listens, and answers.
  const port = freePort();
  const stop = await startShipped(listener(port), address(port));
  await stop();
  // Another service holds the port and answers health.
  const other = serve(port);
  await assert.rejects(startShipped('sleep 30', address(port), 20), /the port \d+ is in use/);
  await other.shutdown();
  // The other service comes after the check of the port. The started process never says that it listens.
  const waiting = startShipped('sleep 30', address(port), 20);
  const late = serve(port);
  await assert.rejects(waiting, /did not say that it listens/);
  await late.shutdown();
});

Deno.test('e2e: a service that ends fails the start at once, with its error line', async () => {
  const port = freePort(), started = Date.now();
  await assert.rejects(startShipped(`sh -c 'echo "error: the store is not here" >&2; exit 1'`, address(port), 600),
    /it ended: error: the store is not here/);
  assert.ok(Date.now() - started < 30_000);
});

Deno.test('simulated cloudflare: e2e reads that only the switch changed', async () => {
  const cloud = fakeCloud();
  const record = { name: 'pf-mgmt-aaaaaaaa', origin: 'https://pf-mgmt-aaaaaaaa.fake-team.workers.dev',
    storeId: 'store-1', generation: 1, steps: { database: { id: 'd1-1' }, script: { id: 'pf-mgmt-aaaaaaaa' } } };
  const code = 'export default {}';
  const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code)))]
    .map(byte => byte.toString(16).padStart(2, '0')).join('');
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify({ main_module: 'service.mjs', compatibility_date: '2025-09-01',
    bindings: workerBindings({ origin: record.origin, databaseId: 'd1-1', storeId: record.storeId,
      generation: record.generation, writes: true }) })]));
  form.append('service.mjs', new Blob([code]), 'service.mjs');
  await cloud.fetchImpl(`https://api.cloudflare.com/client/v4/accounts/a/workers/scripts/${record.name}`,
    { method: 'PUT', body: form });
  const holds = () => workerHolds({ fetchImpl: cloud.fetchImpl, account: 'a', token: 't', name: record.name });
  const before = await holds();
  await cloudflareProvider({ token: 't', account: 'a', fetchImpl: cloud.fetchImpl, sleep: async () => {} })
    .writesOff(record);
  const after = await holds();
  workerChange(before, after, record, digest);
  // Each change that the read must see.
  const bindings = change => ({ ...after, bindings: change(structuredClone(after.bindings)) });
  for (const [broken, why] of [
    [before, /bindings by name and type/],
    [bindings(list => list.slice(1)), /bindings by name and type/],
    [bindings(list => { list[0].id = 'd1-2'; return list; }), /database binding changed/],
    [bindings(list => { list[3].text = 'store-2'; return list; }), /PF_MANAGEMENT_STORE_ID changed/],
    [{ ...after, code: 'other' }, /not the code of the bundle/],
    [{ ...after, route: '[true,true]' }, /preview setting changed/],
    [{ ...after, compatibility: '[]' }, /date or flags changed/],
    [{ ...after, served: before.served }, /does not serve all requests/],
  ]) assert.throws(() => workerChange(before, broken, record, digest), why);
  // The newest version serves a part of the requests only.
  const split = async (url, init) => !String(url).endsWith('/deployments') ? cloud.fetchImpl(url, init)
    : Response.json({ success: true, result: { deployments: [{ versions: [
      { version_id: 'version-2', percentage: 90 }, { version_id: 'version-1', percentage: 10 }] }] } });
  const parted = await workerHolds({ fetchImpl: split, account: 'a', token: 't', name: record.name });
  assert.equal(parted.newest, after.newest);
  assert.throws(() => workerChange(before, parted, record, digest), /does not serve all requests/);
});

// The whole order with the shipped commands and the shipped local service. Without the wait for the
// expiry, that one step is not run, so the run is not a pass (exit 3).
Deno.test('simulated local: e2e runs the whole order', async () => {
  const work = await Deno.makeTempDir(), lines = [];
  try {
    const code = await runE2e({ provider: 'local', work, env: {}, expiryWait: 0, out: line => lines.push(line) });
    const report = lines.join('\n');
    assert.equal(code, 3, report);
    const expired = 'refused: an expired challenge', allowed = notApplicable('local');
    for (const step of STEPS) {
      const line = lines.find(text => text.slice(9) === step || text.slice(9).startsWith(step + ' ('));
      assert.equal(line?.slice(0, 7).trim(), step === expired || allowed[step] ? 'not run' : 'pass', step + '\n' + report);
    }
    assert.match(report, /^pass {5}seeded failure is reported red \(reported red: /m);
    assert.match(report, /^pass {5}turn the write switch off while the service is on \(off at most /m);
    assert.match(report, /^0 failed, 1 not run that had to run$/m);
    assert.deepEqual([...Deno.readDirSync(work)].map(entry => entry.name), []);
  } finally { await Deno.remove(work, { recursive: true }); }
});

Deno.test('e2e: the report keeps no file path, so no name of a home folder', async () => {
  const error = await startShipped(
    `sh -c 'echo "error: cannot open /Users/Some Person/pf data/management.db: not permitted" >&2; exit 1'`,
    address(freePort()), 600).then(() => null, raised => raised);
  assert.equal(redact(error.message), 'the local service did not start: it ended: error: cannot open <path>: not permitted');
  for (const [text, said] of [
    ["open '/home/some person/x.db'", "open '<path>'"],
    ['at file:///home/some/x.mjs', 'at <path>'],
    ['open C:\\Users\\Some Person\\x.db', 'open <path>'],
    ['open ~/pf/x.db', 'open <path>'],
    ['open (/private/var/folders/aa/x)', 'open (<path>'],
  ]) assert.equal(redact(text), said);
  // The control: the path of a route is no file path.
  assert.equal(redact('/api/v1/health: expected 404, got 200'), '/api/v1/health: expected 404, got 200');
});
