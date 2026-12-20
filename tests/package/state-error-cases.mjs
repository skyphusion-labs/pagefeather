// Offline regression for state directory refusals. The edge is an injected stub.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { imp } from './lib.mjs';
const { siteMain } = await imp('deploy/provision/site-command.mjs');
const { readRecord, writeRecord } = await imp('deploy/provision/site-state.mjs');

const scratch = mkdtempSync(join(tmpdir(), 'pf-state-error-'));
const cwd = process.cwd();
try {
  process.chdir(scratch);
  const state = join(scratch, 'state directory');
  const project = join(scratch, '.pagefeather');
  mkdirSync(join(state, 'sites'), { recursive: true, mode: 0o700 });
  writeFileSync(join(state, 'sites', 'blog.json'), '{broken', { mode: 0o600 });
  writeRecord(project, { schema: 1, site: 'blog', edge: 'bunny', runDir: state,
    db: { engine: 'sqlite' }, credentials: {} });
  let calls = 0;
  const load = async () => async () => { calls++; return 0; };
  const output = [];
  const errors = [];
  const io = { out: s => output.push(s), err: s => errors.push(s) };
  const code = await siteMain(['check', 'blog', '--state', state, '--json'], {}, io, { load });
  assert.equal(code, 2);
  assert.equal(calls, 0);
  assert.match(JSON.parse(output.at(-1)).error.message, /not valid JSON/);
  assert.throws(() => readRecord(state, 'blog'), e => e.kind === 'refused' && e.reason === undefined);

  chmodSync(state, 0o775);
  assert.throws(() => readRecord(state, 'blog'), e => e.kind === 'refused' && e.reason === 'state-dir');
  output.length = 0;
  assert.equal(await siteMain(['check', 'blog', '--state', state, '--json'], {}, io, { load }), 0);
  assert.equal(calls, 1);
} finally {
  process.chdir(cwd);
  rmSync(scratch, { recursive: true });
}
