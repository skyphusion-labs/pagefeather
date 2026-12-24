// A recorded database must be supported by the edge before a site command runs.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { imp, harness } from './lib.mjs';

const { siteMain } = await imp('deploy/provision/site-command.mjs');
const { readRecord, writeRecord } = await imp('deploy/provision/site-state.mjs');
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

  // pagefeather#4536: azion takes its database at edge setup. The record of `site add` reads it from the run directory.
  for (const [site, spec, engine] of [['am', '{"backend":"mysql"}', 'mysql'], ['as', '{"backend":"sqlite"}', 'sqlite'],
    ['nofile', null, undefined], ['badjson', '{', undefined], ['other', '{"backend":"oracle"}', undefined]]) {
    const run = join(dir, 'runs', site);
    mkdirSync(run, { recursive: true });
    if (spec !== null) writeFileSync(join(run, 'site.json'), spec);
    const errors = [];
    const added = await siteMain(['add', site, '--edge', 'azion', '--state', run], {}, { out() {}, err: m => errors.push(m) }, { load });
    const rec = readRecord(state, site);
    ok(`4536 ${site}: added, and the record holds engine ${engine}`, added === 0 && rec !== null && rec.db?.engine === engine);
    ok(`4536 ${site}: the missing engine is said only when it is missing`, errors.some(m => /holds no database engine/.test(m)) === (engine === undefined));
  }
  output = [];
  await siteMain(['list', '--edge', 'azion'], {}, io, { load });
  ok('4536: site list shows the engine of the run', output.includes('am\tmysql') && output.includes('as\tsqlite') && output.includes('nofile\t?'));
  calls = 0;
  output = [];
  const refused = await siteMain(['backup', 'am', '--out', 'x', '--json'], {}, io, { load });
  ok('4536: a recorded MySQL run refuses backup before the adapter', refused === 2 && calls === 0 && JSON.parse(output[0]).error?.kind === 'unsupported');
  const updated = await siteMain(['update', 'am'], {}, io, { load });
  ok('4536: a recorded MySQL run still reaches update', updated === 0 && calls === 1);
} finally {
  process.chdir(cwd);
  rmSync(dir, { recursive: true, force: true });
}
done();
