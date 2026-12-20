// A recorded database must be supported by the edge before a site command runs.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { imp, harness } from './lib.mjs';

const { siteMain } = await imp('deploy/provision/site-command.mjs');
const { writeRecord } = await imp('deploy/provision/site-state.mjs');
const { ok, done } = harness();
const dir = mkdtempSync(join(tmpdir(), 'pf-recorded-db-'));
const cwd = process.cwd();
try {
  process.chdir(dir);
  const state = join(dir, '.pagefeather');
  const record = { schema: 1, site: 'example', edge: 'wasmer', db: { engine: 'sqlite' },
    runDir: join(dir, 'run'), credentials: {} };
  const path = writeRecord(state, record);
  const before = readFileSync(path, 'utf8');
  let calls = 0;
  let output = [];
  const io = { out: m => output.push(m), err() {} };
  const load = async () => { calls++; return async () => 0; };
  const code = await siteMain(['update', 'example', '--edge', 'wasmer', '--json'], {}, io, { load });
  const result = JSON.parse(output[0]);
  ok('unsupported recorded database exits 2', code === 2 && result.code === 2 && result.ok === false);
  ok('refusal names the unsupported capability', result.error?.kind === 'unsupported' && /database|MySQL/i.test(result.error.message));
  ok('refusal never calls the adapter', calls === 0);
  ok('refusal leaves the record unchanged', readFileSync(path, 'utf8') === before);

  writeRecord(state, { ...record, db: { engine: 'mysql', mode: 'attach', ref: 'config.json' } });
  output = [];
  const control = await siteMain(['update', 'example', '--edge', 'wasmer', '--json'], {}, io, { load });
  ok('supported recorded database reaches the adapter', control === 0 && calls === 1);
} finally {
  process.chdir(cwd);
  rmSync(dir, { recursive: true, force: true });
}
done();
