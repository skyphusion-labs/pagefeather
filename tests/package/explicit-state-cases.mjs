// Offline regression cases for an explicit state directory. No edge is loaded.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { imp } from './lib.mjs';
const { siteMain } = await imp('deploy/provision/site-command.mjs');
const { writeRecord } = await imp('deploy/provision/site-state.mjs');

const scratch = mkdtempSync(join(tmpdir(), 'pf-explicit-state-'));
const cwd = process.cwd();
try {
  process.chdir(scratch);
  const state = join(scratch, 'state');
  const project = join(scratch, '.pagefeather');
  mkdirSync(state, { mode: 0o700 });
  mkdirSync(join(project, 'sites'), { recursive: true, mode: 0o700 });
  const calls = [];
  const load = async edge => async () => { calls.push(edge); return 0; };
  async function run(args) {
    const out = [];
    const err = [];
    const code = await siteMain([...args, '--json'], {}, {
      out: line => out.push(line), err: line => err.push(line),
    }, { load });
    return { code, envelope: JSON.parse(out.at(-1)), err };
  }
  const path = join(project, 'sites', 'blog.json');
  writeFileSync(path, '{broken', { mode: 0o600 });
  let result = await run(['status', 'blog', '--state', state]);
  assert.equal(result.code, 0);
  assert.equal(calls.at(-1), 'cloudflare');

  chmodSync(project, 0o775);
  result = await run(['status', 'blog', '--state', state]);
  assert.equal(result.code, 0);
  result = await run(['list', '--edge', 'bunny', '--state', state]);
  assert.equal(result.code, 0);
  assert.deepEqual(result.envelope.result.output, []);
  chmodSync(project, 0o700);

  writeRecord(project, { schema: 1, site: 'blog', edge: 'bunny', runDir: state,
    db: { engine: 'sqlite' }, credentials: {} });
  result = await run(['status', 'blog', '--state', state]);
  assert.equal(result.code, 0);
  assert.equal(calls.at(-1), 'cloudflare');
  result = await run(['list', '--edge', 'bunny', '--state', state]);
  assert.deepEqual(result.envelope.result.output, []);
} finally {
  process.chdir(cwd);
  rmSync(scratch, { recursive: true });
}
