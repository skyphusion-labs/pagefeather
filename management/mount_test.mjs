// The write routes, the passkey routes and the pages behind one switch (#3926).
// The same cases run on the three host adapters. The two provider hosts are
// simulated with an injected driver on SQLite. No case here uses a provider.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { bunnyHost } from './hosts/bunny.mjs';
import { cloudflareHost } from './hosts/cloudflare.mjs';
import { guarded, parseOrigin } from './hosts/guard.mjs';
import { localHandler, localWriteStore } from './hosts/local.mjs';
import { ON, identity, mountCases, mountWorld, pagePaths } from './fixtures/mount.mjs';

const hosted = 'https://manage.example', loopback = 'http://localhost:8787';
const local = (w, value, driver, origin = loopback) => {
  const store = localWriteStore(w.db, name => ({ PF_MANAGEMENT_WRITES: value, PF_MANAGEMENT_STORE_ID: identity.storeId,
    PF_MANAGEMENT_GENERATION: '1' })[name]);
  return { origin, handle: localHandler({ origin: parseOrigin(origin, { localPort: 8787 }), auth: w.auth,
    operations: w.store.operations, writeStore: store && driver ? w.using(driver) : store }) };
};
const hosts = {
  local,
  cloudflare(w, value, driver = w.driver) {
    const host = cloudflareHost({ createDriver: binding => binding, createStore: w.using });
    const env = { DB: driver, PF_MANAGEMENT_ORIGIN: hosted, PF_MANAGEMENT_WRITES: value };
    return { origin: hosted, handle: request => host.fetch(request, env) };
  },
  bunny: (w, value, driver = w.driver) => ({ origin: hosted,
    handle: bunnyHost({ origin: hosted, environmentNames: [], driver, createStore: w.using, writes: value }) }),
};
for (const [name, make] of Object.entries(hosts)) {
  for (const [title, run] of Object.entries(mountCases)) {
    Deno.test('simulated ' + name + ': ' + title, async () => {
      const w = await mountWorld();
      try { await run(w, (value, driver) => make(w, value, driver)); } finally { w.close(); }
    });
  }
}

const status = async ({ origin, handle }, path = pagePaths[0]) =>
  (await handle(new Request(origin + path, { headers: { host: new URL(origin).host } }))).status;

// The replies that a host makes itself, and one for an unknown path. The shared cases check every other reply.
const refusals = {
  local: w => [[local(w), '/no-such-path', 404], [{ ...local(w), host: 'evil.example' }, pagePaths[0], 421],
    [{ origin: loopback, handle: guarded({ origin: parseOrigin(loopback, { localPort: 8787 }), handler() { throw Error('private'); } }) }, pagePaths[0], 503]],
  cloudflare(w) {
    const worker = (env, host = cloudflareHost()) => ({ origin: hosted, handle: request => host.fetch(request, env) });
    const env = { PF_MANAGEMENT_ORIGIN: hosted };
    return [[worker(env), '/no-such-path', 404], [worker({ ...env, PF_MANAGEMENT_ORIGIN: 'https://other.example' }), pagePaths[0], 421],
      [worker({}), pagePaths[0], 503], [worker({ ...env, CLOUDFLARE_API_TOKEN: 'fixture' }), pagePaths[0], 503],
      [worker({ ...env, DB: {} }, cloudflareHost({ createDriver() { throw Error('private'); }, createStore: w.using })), pagePaths[0], 503]];
  },
  bunny(w) {
    const script = config => ({ origin: hosted, handle: bunnyHost({ origin: hosted, ...config }) });
    return [[script(), '/no-such-path', 404], [script({ origin: 'https://other.example' }), pagePaths[0], 421],
      [script({ origin: undefined }), pagePaths[0], 503], [script({ environmentNames: null }), pagePaths[0], 503],
      [script({ environmentNames: ['BUNNYNET_API_KEY'] }), pagePaths[0], 503]];
  },
};
for (const [name, list] of Object.entries(refusals)) {
  Deno.test('simulated ' + name + ': HTTPS only is ' + (name === 'local' ? 'never sent on http' : 'on every refusal, for this host only'), async () => {
    const w = await mountWorld();
    try {
      for (const [{ origin, handle, host = new URL(origin).host }, path, status] of list(w)) {
        const reply = await handle(new Request(origin + path, { headers: { host } }));
        assert.equal(reply.status, status);
        assert.equal(reply.headers.get('strict-transport-security'), name === 'local' ? null : 'max-age=31536000', await reply.text());
      }
    } finally { w.close(); }
  });
}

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
