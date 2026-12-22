// The write routes, the passkey routes and the pages behind one switch (#3926).
// The same cases run on the three host adapters. The two provider hosts are
// simulated on SQLite, with the store that they use in production. No case here
// uses a provider.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ungatedBunnyDriver } from './bunny-driver.mjs';
import { ungatedD1Driver } from './d1-driver.mjs';
import { bunnyHost } from './hosts/bunny.mjs';
import { cloudflareHost } from './hosts/cloudflare.mjs';
import { parseOrigin } from './hosts/guard.mjs';
import { localHandler, localWriteStore } from './hosts/local.mjs';
import { serviceStore } from './hosts/store.mjs';
import { gated } from './store-driver.mjs';
import { fakeD1, fakePipeline } from './fixtures/hosted-databases.mjs';
import { ON, identity, mountCases, mountWorld, pagePaths } from './fixtures/mount.mjs';

const hosted = 'https://manage.example', loopback = 'http://localhost:8787';
const local = (w, value, driver, origin = loopback) => {
  const store = localWriteStore(w.db, name => ({ PF_MANAGEMENT_WRITES: value, PF_MANAGEMENT_STORE_ID: identity.storeId,
    PF_MANAGEMENT_GENERATION: '1' })[name]);
  return { origin, handle: localHandler({ origin: parseOrigin(origin, { localPort: 8787 }), auth: w.auth,
    operations: w.store.operations, writeStore: store && driver ? w.using(driver) : store }) };
};
const createStore = serviceStore({ storeId: identity.storeId, generation: '1' });
const hosts = {
  local,
  cloudflare(w, value, driver = w.driver) {
    const host = cloudflareHost({ createDriver: binding => binding, createStore });
    const env = { DB: driver, PF_MANAGEMENT_ORIGIN: hosted, PF_MANAGEMENT_WRITES: value };
    return { origin: hosted, handle: request => host.fetch(request, env) };
  },
  bunny: (w, value, driver = w.driver) => ({ origin: hosted,
    handle: bunnyHost({ origin: hosted, environmentNames: [], driver, createStore, writes: value }) }),
};
for (const [name, make] of Object.entries(hosts)) {
  for (const [title, run] of Object.entries(mountCases)) {
    Deno.test('simulated ' + name + ': ' + title, async () => {
      const w = await mountWorld();
      try { await run(w, (value, driver) => make(w, value, driver)); } finally { w.close(); }
    });
  }
}

// The shipped drivers, with the write constant as a value of this test. So the case
// stays the same when the constant of a driver becomes true.
const drivers = {
  cloudflare: (db, calls) => ungatedD1Driver(fakeD1(db, calls)),
  bunny: (db, calls) => ungatedBunnyDriver({ endpoint: 'https://test.lite.bunnydb.net/v2/pipeline', token: 'database-token',
    fetcher: fakePipeline(db, calls) }),
};
const takesNone = 'on, a store adapter that takes no write stays without writes';
for (const [name, driver] of Object.entries(drivers)) {
  Deno.test('simulated ' + name + ', shipped driver with writes off: each write gets 503, and no write is sent', async () => {
    const w = await mountWorld(), on = [], off = [];
    // One request with a write: a D1 batch, or a Bunny batch that ends with COMMIT.
    const writes = calls => calls.filter(call => Array.isArray(call) ? call[0] === 'batch' : /COMMIT/.test(call.init?.body)).length;
    try {
      const open = gated(driver(w.db, on), true), closed = gated(driver(w.db, off), false);
      await mountCases[takesNone]({ ...w, readOnly: closed }, (value, given = open) => hosts[name](w, value, given));
      // Both drivers had requests, and the open one shows that a write is seen.
      assert.ok(writes(on) > 0 && off.length > 0);
      assert.equal(writes(off), 0);
    } finally { w.close(); }
  });
}

const status = async ({ origin, handle }, path = pagePaths[0]) =>
  (await handle(new Request(origin + path, { headers: { host: new URL(origin).host } }))).status;

Deno.test('the switch decides, not an adapter that brings its own pages or store', async () => {
  const w = await mountWorld();
  try {
    const own = { ...w.store, writeStore: w.store, pages: () => new Response('own'), origin: parseOrigin('https://evil.example') };
    const worker = cloudflareHost();
    const call = (origin, value) => status({ origin, handle: request => worker.fetch(request,
      { CONTROLLER: own, PF_MANAGEMENT_ORIGIN: origin, PF_MANAGEMENT_WRITES: value }) });
    // One set of adapters, with each switch value and origin in turn.
    for (const value of [undefined, ON, 'on', ON]) {
      for (const origin of [hosted, 'https://other.example']) assert.equal(await call(origin, value), value === ON ? 200 : 404);
      const bunny = bunnyHost({ ...own, origin: hosted, environmentNames: [], writes: value });
      assert.equal(await status({ origin: hosted, handle: bunny }), value === ON ? 200 : 404);
    }
    // The page names the host of the configuration that serves it.
    const page = async origin => (await worker.fetch(new Request(origin + pagePaths[0]),
      { CONTROLLER: own, PF_MANAGEMENT_ORIGIN: origin, PF_MANAGEMENT_WRITES: ON })).text();
    for (const origin of [hosted, 'https://other.example', hosted]) {
      assert.ok((await page(origin)).includes('<strong id="host">' + new URL(origin).hostname + '<'));
    }
  } finally { w.close(); }
});

Deno.test('an IP address has no RP ID, so that origin has the write routes and no passkeys', async () => {
  const w = await mountWorld();
  try {
    const host = local(w, ON, undefined, 'http://127.0.0.1:8787');
    for (const path of pagePaths) assert.equal(await status(host, path), 404, path);
    const reply = await host.handle(new Request(host.origin + '/api/v1/tenants/t/sites/s/operations',
      { method: 'POST', headers: { host: '127.0.0.1:8787' } }));
    assert.equal(reply.status, 401);
    assert.equal(await status(local(w, ON)), 200);
  } finally { w.close(); }
});

Deno.test('no entry file of a host reaches a fixture or a test', () => {
  const seen = new Set();
  const reach = url => {
    if (seen.has(url)) return;
    seen.add(url);
    for (const [, next] of readFileSync(new URL(url), 'utf8').matchAll(/^(?:import|export) (?:[^;]*from )?'(\.[^']+)'/gm)) {
      reach(new URL(next, url).href);
    }
  };
  for (const entry of ['serve.mjs', 'node-runner.mjs', 'hosts/cloudflare.mjs', 'hosts/bunny-main.mjs']) {
    reach(new URL(entry, import.meta.url).href);
  }
  for (const name of ['pages.mjs', 'passkeys.mjs', 'webauthn.mjs']) assert.ok(seen.has(new URL(name, import.meta.url).href), name);
  for (const file of seen) assert.doesNotMatch(file, /\/fixtures\/|_test\.mjs$|-(contract|fixture)\.mjs$/);
});
