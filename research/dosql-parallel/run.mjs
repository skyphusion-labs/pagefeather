// Local workerd only. Bundle the checked-out engine without changing production code.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

process.chdir(fileURLToPath(new URL('.', import.meta.url)));
const require = createRequire(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim() + '/wrangler/package.json');
const { Miniflare } = require('miniflare');
const { build } = require('esbuild');
const wasm = readFileSync('../../runtime/vendor/php_8_3.wasm');
const { outputFiles } = await build({
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire('/entry.mjs');" }, logOverride: { 'duplicate-object-key': 'silent' },
  entryPoints: ['worker.mjs'], bundle: true, write: false, format: 'esm', platform: 'browser',
  external: ['cloudflare:*', 'node:*', 'worker_threads', 'events'], loader: { '.zip': 'binary' },
  plugins: [{
    name: 'probe',
    setup(b) {
      b.onResolve({ filter: /php_8_3\.wasm$/ }, () => ({ path: './php.wasm', external: true }));
      b.onLoad({ filter: /\/index\/php-message\.mjs$/ }, ({ path }) => {
        const src = readFileSync(path, 'utf8');
        const needle = 'const reply = sqlStatement(dbState.sqlDb, m, dbState, fault, stats, noteFailure);';
        assert.equal(src.split(needle).length, 2);
        return { contents: src.replace(needle, 'const reply = globalThis.readers?.has(dbState.sqlDb) ? await globalThis.readers.get(dbState.sqlDb)(m) : ' + needle.slice('const reply = '.length)) };
      });
    }
  }]
});
const token = randomUUID();
let overlaps = 0;
const waiting = new Map();
async function barrier(req) {
  const role = new URL(req.url).pathname;
  assert(['/left', '/right'].includes(role) && !waiting.has(role));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('readers did not overlap')), 5000);
    waiting.set(role, () => { clearTimeout(timer); resolve(); });
    if (waiting.size === 2) {
      for (const release of waiting.values()) release();
      overlaps++;
      waiting.clear();
    }
  });
  return new Response(null);
}
const mf = new Miniflare({
  host: '127.0.0.1', port: 0, cf: false,
  workers: ['primary', 'left', 'right'].map(name => ({
    name, compatibilityDate: '2026-07-01', compatibilityFlags: ['nodejs_compat', 'enable_request_signal'],
    modules: [{ type: 'ESModule', path: 'entry.mjs', contents: outputFiles[0].text },
              { type: 'CompiledWasm', path: 'php.wasm', contents: wasm }],
    bindings: { PHP_IN_DO: 'on', DB_IN_DO: 'on', PHP_ENV: '{"USE_ZEND_ALLOC":"0"}',
      OBJECT_CACHE: 'off', SPIKE_TOKEN: token, SITE_ORIGIN: 'https://site.invalid', ROLE: name },
    durableObjects: { PHP_RUNTIME: { className: 'Probe', useSQLite: true },
      PRIMARY: { className: 'Probe', scriptName: 'primary', useSQLite: true } },
    serviceBindings: { BARRIER: barrier },
    outboundService: () => new Response('offline', { status: 503 })
  }))
});
try {
  async function call(role, path) {
    const worker = await mf.getWorker(role);
    const res = await worker.fetch('https://site.invalid/' + path, { headers: { 'x-spike-token': token } });
    const body = await res.text();
    assert.equal(res.status, 200, body.slice(0, 500));
    return JSON.parse(body);
  }
  const installed = await call('primary', 'install');
  assert(installed.installed);
  const baseline = await call('primary', 'warm');
  assert.equal(baseline.title, 'Hello world!');
  const check = await call('primary', 'rollback');
  console.log(check);
  assert.deepEqual(check, { before: baseline.title, during: 'temporary', after: baseline.title, undone: 1 });
  const both = path => Promise.all(['left', 'right'].map(role => call(role, path)));
  async function verify(mode, title) {
    const before = overlaps;
    const results = await both(mode);
    assert.equal(overlaps, before + 1);
    for (const result of results) {
      const { queries, remote, writes, ...post } = result;
      console.log(JSON.stringify({ mode, title, queries, remote, writes }));
      assert.deepEqual(post, { title, id: 1, body: baseline.body });
      assert(queries > 0);
      assert.equal(writes, 0);
      assert.equal(remote, mode === 'rpc' ? queries : 0);
    }
  }
  const home = await call('primary', 'warm-home');
  assert(home.html && home.original && !home.changed);
  await verify('rpc', baseline.title);
  for (const copy of await both('copy')) assert(copy.copied > 0);
  await verify('local', baseline.title);
  for (const [action, reason] of [['abort', 'abort after publication'], ['gap', 'version gap'], ['reject', 'read changed storage']]) {
    const result = await call('primary', action);
    assert.deepEqual(result, { reason, version: 0, title: baseline.title });
    console.log({ action, ...result });
  }
  const committed = await call('primary', 'commit');
  assert.equal(committed.version, 1);
  for (const stale of await both('local')) assert.deepEqual(stale, { refused: true });
  await verify('rpc', 'Committed');
  await verify('sync', 'Committed');
  await verify('sync', 'Committed');
  for (const mode of ['rpc-home', 'sync-home']) {
    for (const page of await both(mode)) {
      console.log(JSON.stringify({ mode, ...page }));
      assert(page.html && page.changed && !page.original);
      assert(page.queries > 0 && page.writes === 0);
      assert.equal(page.remote, mode === 'rpc-home' ? page.queries : 0);
    }
  }
  assert.equal(overlaps, 7);
  console.log({ overlaps, rollback: 'passed', staleRefusals: 2 });
} finally {
  await mf.dispose();
}
