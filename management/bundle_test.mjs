// The pinned service bundles of N14. The rebuild below is the CI check that the committed digests are current.
import assert from 'node:assert/strict';
import { build, buildHosts } from './bundle/build.mjs';
import { mountCases, mountWorld, pagePaths, identity } from './fixtures/mount.mjs';
import { serviceStore } from './hosts/store.mjs';
import { bundleFiles, readManifest, sha256, verifyBundle, verifyDeployed } from './bundle/verify.mjs';

const manifest = await readManifest();
const directory = await Deno.makeTempDir();
for (const host of Object.keys(bundleFiles)) await Deno.mkdir(directory + '/' + host);
const rebuilt = await build(directory);
globalThis.addEventListener('unload', () => Deno.removeSync(directory, { recursive: true }));

Deno.test('N14 the committed digests match a rebuild', () => {
  assert.deepEqual(rebuilt, manifest,
    'A bundled file changed. Run: deno run -A management/bundle/build.mjs and commit manifest.json and dist/');
});

Deno.test('N14 the committed bundles are the ones the manifest pins', async () => {
  for (const host of Object.keys(bundleFiles)) {
    await verifyBundle(host).catch(() => {
      throw new Error('management/bundle/dist is stale. Run: deno run -A management/bundle/build.mjs and commit manifest.json and dist/');
    });
  }
});

Deno.test('N14 one changed byte, a missing file or an unknown host is refused', async () => {
  for (const host of Object.keys(bundleFiles)) {
    const files = await verifyBundle(host, { directory });
    assert.deepEqual(Object.keys(files), [...bundleFiles[host]]);
    for (const name of bundleFiles[host]) {
      const path = directory + '/' + host + '/' + name;
      const original = await Deno.readFile(path);
      const changed = original.slice();
      changed[0] ^= 1;
      try {
        await Deno.writeFile(path, changed);
        await assert.rejects(verifyBundle(host, { directory }), { message: 'bundle_digest_mismatch' });
        await Deno.remove(path);
        await assert.rejects(verifyBundle(host, { directory }), { message: 'bundle_digest_mismatch' });
      } finally {
        await Deno.writeFile(path, original);
      }
    }
    verifyDeployed(files, { ...files });
    assert.throws(() => verifyDeployed(files, { ...files, 'service.mjs': new TextEncoder().encode('other') }),
      { message: 'deployed_digest_mismatch' });
    assert.throws(() => verifyDeployed(files, { ...files, 'extra.mjs': files['service.mjs'] }),
      { message: 'deployed_digest_mismatch' });
    const good = files['service.mjs'];
    const joined = Object.keys(files).sort().join();
    for (const deployed of [{}, null, undefined, { ...files, 'service.mjs': null }, { ...files, 'service.mjs': undefined },
      { ...files, 'service.mjs': 7 }, { ...files, 'service.mjs': {} }, { [joined + ',']: good },
      ...(bundleFiles[host].length > 1 ? [{ [joined]: good }] : [])]) {
      assert.throws(() => verifyDeployed(files, deployed), { name: 'Error', message: 'deployed_digest_mismatch' });
    }
  }
  for (const host of ['other', 'constructor', '__proto__']) {
    await assert.rejects(verifyBundle(host, { directory }), { message: 'bundle_digest_mismatch' });
  }
  // A caller cannot give its own manifest.
  const own = await Deno.makeTempDir();
  try {
    await Deno.mkdir(own + '/bunny');
    await Deno.writeTextFile(own + '/bunny/service.mjs', 'other');
    await assert.rejects(verifyBundle('bunny', { directory: own,
      manifest: { hosts: { bunny: { 'service.mjs': sha256('other') } } } }), { message: 'bundle_digest_mismatch' });
  } finally {
    await Deno.remove(own, { recursive: true });
  }
});

// What no hosted bundle may name: a provider account API, or the key that opens it.
const accountAccess = new RegExp(['api\\.cloudflare\\.com', 'CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_API_KEY', 'CF_API_TOKEN',
  'api\\.bunny\\.net', 'BUNNYNET_API_KEY', 'BUNNY_API_KEY', 'BUNNY_ACCESS_KEY', 'BUNNY_ACCOUNT_API_KEY', 'BUNNY_KEY',
  'AccessKey'].join('|'), 'i');

Deno.test('N10 the hosted bundles name no provider account API and no account key', async () => {
  for (const planted of ['https://api.bunny.net/pullzone', 'Deno.env.get("BUNNYNET_API_KEY")', '{AccessKey:key}',
    'https://api.cloudflare.com/client/v4', 'env.CLOUDFLARE_API_TOKEN']) {
    assert.match(planted, accountAccess);
  }
  for (const host of ['cloudflare', 'bunny']) {
    const source = await Deno.readTextFile(directory + '/' + host + '/service.mjs');
    assert.doesNotMatch(source, accountAccess, host);
    // The SQL text names sqlite_master. The Node SQLite module and its class must not be there.
    assert.doesNotMatch(source, /node:|DatabaseSync|child_process/, host);
  }
});

// What runs a CLI command or lets a store name one. Only the local service has it (#4328).
const executor = /Deno\.Command|node-runner|--retry-file|commandService|siteAddService|\.recoverAdds|SITE_ADD/;

Deno.test('#4328 the hosted bundles have no executor and give no store a command', async () => {
  const read = host => Deno.readTextFile(directory + '/' + host + '/service.mjs');
  // The control: the local bundle has these words.
  assert.match(await read('local'), executor);
  for (const host of ['cloudflare', 'bunny']) {
    const source = await read(host);
    assert.doesNotMatch(source, executor, host);
    assert.doesNotMatch(source, /commands: \[/, host);
  }
});

const origin = 'https://management.example';
const health = () => new Request(origin + '/api/v1/health');
const source = async host => 'data:text/javascript;charset=utf-8,' +
  encodeURIComponent(await Deno.readTextFile(directory + '/' + host + '/service.mjs'));

Deno.test('simulated cloudflare: the built bundle serves health on its origin only', async () => {
  const worker = (await import(await source('cloudflare'))).default;
  assert.equal((await worker.fetch(health(), { PF_MANAGEMENT_ORIGIN: origin })).status, 200);
  assert.equal((await worker.fetch(health(), {})).status, 503);
});

// The page, passkey and write code as it is after the build, on the adapters of a test.
const createStore = serviceStore({ storeId: identity.storeId, generation: '1' });
for (const [title, run] of Object.entries(mountCases)) {
  Deno.test('simulated cloudflare, built bundle: ' + title, async () => {
    const worker = (await import(await source('cloudflare'))).default, w = await mountWorld();
    try {
      await run(w, (value, driver = w.driver) => {
        const env = { CONTROLLER: createStore(driver), PF_MANAGEMENT_ORIGIN: origin, PF_MANAGEMENT_WRITES: value };
        return { origin, handle: request => worker.fetch(request, env) };
      });
    } finally { w.close(); }
  });
}

Deno.test('each bundle has the pages and the passkeys, and no text of a test', async () => {
  for (const host of Object.keys(bundleFiles)) {
    const text = await Deno.readTextFile(directory + '/' + host + '/service.mjs');
    for (const part of [...pagePaths.filter(path => path.startsWith('/assets/')), 'webauthn.get', 'registration/begin']) {
      assert.ok(text.includes(part), host + ' ' + part);
    }
    assert.doesNotMatch(text, /node:assert|AssertionError|authenticator\(|mountWorld|test-store|wp\.example|fake-|fixture|simulated/, host);
  }
});

Deno.test('simulated bunny: the built bundle checks its environment and its origin', async () => {
  let handler;
  const { get, toObject } = Deno.env;
  globalThis.Bunny = { v1: { serve: value => { handler = value; }, registerMiddlewares() {} } };
  // The bundle reads a stand-in environment, so the test never reads the real one.
  const load = async (environment, tag) => {
    Deno.env.get = name => environment[name];
    Deno.env.toObject = () => ({ ...environment });
    try { await import(await source('bunny') + '%0A//' + tag); } finally { Object.assign(Deno.env, { get, toObject }); }
    return handler;
  };
  try {
    const control = await load({ PF_MANAGEMENT_ORIGIN: origin, PF_MANAGEMENT_DB_TOKEN: 'fixture' }, 'control');
    assert.equal((await control(health())).status, 200);
    assert.equal((await control(new Request('https://other.example/api/v1/health'))).status, 421);
    const page = () => new Request(origin + pagePaths[0]);
    assert.equal((await control(page())).status, 404);
    for (const [value, status] of [['test-change', 200], ['off', 404]]) {
      const set = await load({ PF_MANAGEMENT_ORIGIN: origin, PF_MANAGEMENT_WRITES: value }, value);
      assert.equal((await set(page())).status, status, value);
    }
    const keyed = await load({ PF_MANAGEMENT_ORIGIN: origin, BUNNYNET_API_KEY: 'fixture' }, 'keyed');
    const response = await keyed(health());
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.kind, 'forbidden_credential');
  } finally {
    delete globalThis.Bunny;
  }
});

Deno.test('the built local bundle starts and answers health', async () => {
  const data = await Deno.makeTempDir();
  const probe = Deno.listen({ hostname: '127.0.0.1', port: 0 });
  const port = probe.addr.port;
  probe.close();
  const schema = await Deno.readTextFile(new URL('./schema.sql', import.meta.url));
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(data + '/auth.db');
  db.exec(schema);
  db.exec("INSERT INTO writer_authority VALUES (1, 'store-1', 1, 'active')");
  db.close();
  const child = new Deno.Command(Deno.execPath(), {
    args: ['run', '--no-prompt', '--no-config', '--allow-env', '--allow-read=' + data + ',' + directory,
      '--allow-write=' + data, '--allow-net=127.0.0.1:' + port, directory + '/local/service.mjs'],
    clearEnv: true, env: { PF_MANAGEMENT_SQLITE: data + '/auth.db', PF_MANAGEMENT_PORT: String(port),
      PF_MANAGEMENT_STORE_ID: 'store-1', PF_MANAGEMENT_GENERATION: '1' },
    stdout: 'null', stderr: 'null',
  }).spawn();
  try {
    let status;
    for (let i = 0; i < 1200 && status === undefined; i++) {
      try {
        const response = await fetch('http://127.0.0.1:' + port + '/api/v1/health');
        status = response.status;
        await response.body.cancel();
      } catch { await new Promise(resolve => setTimeout(resolve, 50)); }
    }
    assert.equal(status, 200);
  } finally {
    try { child.kill(); } catch { /* it already stopped */ }
    await child.status;
    await Deno.remove(data, { recursive: true });
  }
});

Deno.test('#3935 parallel bundles keep declaration order within a host', async () => {
  let finish;
  const first = new Promise(resolve => { finish = resolve; });
  const order = [];
  const hosts = await buildHosts({ local: ['warm', 'slow', 'fast'] }, async (_host, name) => {
    if (name === 'slow') await first;
    if (name === 'fast') finish();
    order.push(name);
    return name + '-digest';
  });
  assert.deepEqual(order, ['warm', 'fast', 'slow']);
  assert.deepEqual(Object.keys(hosts.local), ['warm', 'slow', 'fast']);
  assert.equal(hosts.local.slow, 'slow-digest');
});

// #3884: the minified bundle holds no license comment, so the package ships the notices beside it.
Deno.test('each package in deno.lock is named in the third-party notices', async () => {
  const lock = JSON.parse(await Deno.readTextFile(new URL('bundle/deno.lock', import.meta.url)));
  assert.deepEqual(Object.keys(lock).sort(), ['npm', 'specifiers', 'version'],
    'Review new lock sections and extend the third-party notice check before shipping them');
  const lines = (await Deno.readTextFile(new URL('bundle/THIRD-PARTY-NOTICES.txt', import.meta.url))).split('\n');
  const packages = Object.keys(lock.npm).map(key => key.match(/^(@?[^@]+)@([^_]+)/).slice(1).join(' '));
  assert.ok(packages.length, 'deno.lock names no package');
  assert.deepEqual(packages.filter(name => !lines.includes(name)), [],
    'Read the license of each new package or version and add it to management/bundle/THIRD-PARTY-NOTICES.txt');
  assert.ok((JSON.parse(await Deno.readTextFile(new URL('../package.json', import.meta.url))).files)
    .includes('management/bundle/THIRD-PARTY-NOTICES.txt'), 'the npm package does not ship the notices');
});
