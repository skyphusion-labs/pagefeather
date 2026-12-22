// Offline targets for the race test. A local pass is not the live result.
//   d1     the D1 of Miniflare, with the same Worker files that the live run uploads
//   bunny  a libSQL server (sqld) on a loopback port
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { migrateStore } from '../schema.mjs';
import { contractCases, schemaText } from '../store-contract.mjs';
import { managementStore } from '../store.mjs';
import { emptyStore } from './assumptions.mjs';
import { connect } from './connect.mjs';
import { COMPATIBILITY_DATE, MAIN_MODULE, WORKER_LIFE, workerModules } from './modules.mjs';

export function localSqlite() {
  const dir = mkdtempSync(join(tmpdir(), 'pf-race-'));
  return { target: { kind: 'sqlite', path: join(dir, 'store.db') }, close: async () => rmSync(dir, { recursive: true }) };
}

// wranglerPackage is the package.json of an installed Wrangler.
export async function localD1(wranglerPackage) {
  const { Miniflare } = createRequire(wranglerPackage)('miniflare');
  const key = randomBytes(32).toString('hex');
  const dir = mkdtempSync(join(tmpdir(), 'pf-race-'));
  const modules = workerModules();
  const mf = new Miniflare({
    compatibilityDate: COMPATIBILITY_DATE, cf: false, modulesRoot: '/', d1Databases: { DB: 'race' }, d1Persist: dir,
    bindings: { RACE_KEY: key, RACE_END: String(Date.now() + WORKER_LIFE) },
    modules: [MAIN_MODULE, ...Object.keys(modules).filter(name => name !== MAIN_MODULE)]
      .map(name => ({ type: 'ESModule', path: '/' + name, contents: modules[name] })),
  });
  const url = String(await mf.ready);
  return { target: { kind: 'worker', url, key }, close: async () => { await mf.dispose(); rmSync(dir, { recursive: true }); } };
}

// With an automatic checkpoint, sqld 0.24.32 can give its write lock to a closed
// connection. Then no later write gets a reply (#3952, tursodatabase/libsql#2286).
// This interval is longer than a run, so the server does no checkpoint in it.
const CHECKPOINT_INTERVAL = '3600';
const LOG_END = 8000;
export async function localBunny(sqld) {
  const port = await new Promise(resolve => {
    const server = createServer().listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
  });
  const dir = mkdtempSync(join(tmpdir(), 'pf-race-'));
  const child = spawn(sqld, ['--db-path', join(dir, 'db'), '--http-listen-addr', '127.0.0.1:' + port], { stdio: ['ignore', 'pipe', 'pipe'], cwd: dir,
    env: { ...process.env, SQLD_CHECKPOINT_INTERVAL_S: CHECKPOINT_INTERVAL, NO_COLOR: '1',
      // The lock manager writes who holds the write lock.
      RUST_LOG: 'info,libsql_server::connection::connection_manager=debug' } });
  // Keep only the end of the log. It is readable after the server stopped.
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', text => { log = (log + text).slice(-LOG_END); });
  const close = async () => {
    if (child.exitCode === null) await new Promise(done => { child.on('exit', done); child.kill(); });
    rmSync(dir, { recursive: true });
  };
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch('http://127.0.0.1:' + port + '/health')).ok) {
      return { target: { kind: 'bunny', endpoint: 'https://local.lite.bunnydb.net/v2/pipeline', token: 'local',
        local: 'http://127.0.0.1:' + port + '/v2/pipeline' }, close, logEnd: () => log,
        setting: 'The local libSQL server ran with SQLD_CHECKPOINT_INTERVAL_S=' + CHECKPOINT_INTERVAL +
          ', so it did no automatic checkpoint. This does not test the checkpoints of Bunny Database.' };
    } } catch { /* The server is not ready. */ }
    await new Promise(done => setTimeout(done, 100));
  }
  await close();
  throw new Error('The local libSQL server did not start');
}

// Run the whole store contract through a hosted driver. Offline only.
export async function runContract({ target, close }, log) {
  const { driver, close: disconnect } = connect(target);
  let passed = 0, failed = 0;
  try {
    for (const [name, run] of Object.entries(contractCases)) {
      await emptyStore(driver);
      await migrateStore(driver, schemaText);
      try { await run({ driver, reopen: () => driver, close() {} }, managementStore); passed++; }
      catch (error) { failed++; log('contract FAIL: ' + name + ': ' + error.message); }
    }
  } finally { disconnect(); await close(); }
  log(`contract: ${passed} cases passed, ${failed} failed`);
  return { passed, failed };
}
