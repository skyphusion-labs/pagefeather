// The pinned service bundles of N14. The rebuild below is the CI check that the committed digests are current.
import assert from 'node:assert/strict';
import { build } from './bundle/build.mjs';
import { bundleFiles, readManifest, verifyBundle, verifyDeployed } from './bundle/verify.mjs';

const manifest = await readManifest();
const directory = await Deno.makeTempDir();
for (const host of Object.keys(bundleFiles)) await Deno.mkdir(directory + '/' + host);
const rebuilt = await build(directory);
globalThis.addEventListener('unload', () => Deno.removeSync(directory, { recursive: true }));

Deno.test('N14 the committed digests match a rebuild', () => {
  assert.deepEqual(rebuilt, manifest,
    'A bundled file changed. Run: deno run -A management/bundle/build.mjs and commit manifest.json');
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
    assert.throws(() => verifyDeployed(files, {}), { message: 'deployed_digest_mismatch' });
  }
  await assert.rejects(verifyBundle('other', { directory }), { message: 'bundle_digest_mismatch' });
});

Deno.test('N10 the hosted bundles hold no provider REST endpoint and no API token name', async () => {
  for (const host of ['cloudflare', 'bunny']) {
    const source = await Deno.readTextFile(directory + '/' + host + '/service.mjs');
    assert.doesNotMatch(source, /api\.cloudflare\.com|CLOUDFLARE_API_TOKEN|CF_API_TOKEN|node:|sqlite|child_process/);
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

Deno.test('simulated bunny: the built bundle registers its handler with the runtime', async () => {
  let handler;
  const previous = Deno.env.get('PF_MANAGEMENT_ORIGIN');
  Deno.env.set('PF_MANAGEMENT_ORIGIN', origin);
  globalThis.Bunny = { v1: { serve: value => { handler = value; }, registerMiddlewares() {} } };
  try {
    await import(await source('bunny'));
    assert.equal((await handler(health())).status, 200);
    assert.equal((await handler(new Request('https://other.example/api/v1/health'))).status, 421);
  } finally {
    delete globalThis.Bunny;
    if (previous === undefined) Deno.env.delete('PF_MANAGEMENT_ORIGIN');
    else Deno.env.set('PF_MANAGEMENT_ORIGIN', previous);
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
  db.close();
  const child = new Deno.Command(Deno.execPath(), {
    args: ['run', '--no-prompt', '--no-config', '--allow-env', '--allow-read=' + data + ',' + directory,
      '--allow-write=' + data, '--allow-net=127.0.0.1:' + port, directory + '/local/service.mjs'],
    clearEnv: true, env: { PF_MANAGEMENT_SQLITE: data + '/auth.db', PF_MANAGEMENT_PORT: String(port) },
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
