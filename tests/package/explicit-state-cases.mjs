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
  const state = join(process.cwd(), 'state');
  const project = join(scratch, '.pagefeather');
  mkdirSync(state, { mode: 0o700 });
  mkdirSync(join(project, 'sites'), { recursive: true, mode: 0o700 });
  const calls = [];
  const load = async edge => { calls.push(edge); return async () => 0; };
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
  async function refused(args, reason) {
    const result = await run([...args, '--state', state]);
    assert.equal(result.code, 2);
    assert.match(result.envelope.error.message, /project.*run.directory/i);
    assert.match(result.envelope.error.message, reason);
    assert.deepEqual(calls, []);
  }
  for (const verb of ['check', 'remove']) await refused([verb, 'blog'], /not valid JSON/);
  chmodSync(project, 0o775);
  for (const verb of ['check', 'remove', 'add']) await refused([verb, 'blog'], /writable/);
  await refused(['list', '--edge', 'bunny'], /writable/);
  chmodSync(project, 0o700);

  writeRecord(project, { schema: 1, site: 'blog', edge: 'bunny', runDir: state,
    db: { engine: 'sqlite' }, credentials: {} });
  const listed = await run(['list', '--edge', 'bunny', '--state', state]);
  assert.deepEqual(listed.envelope.result.output, ['blog\tsqlite']);
  for (const verb of ['check', 'remove']) {
    const result = await run([verb, 'blog', '--state', './state', ...(verb === 'remove' ? ['--keep-data'] : [])]);
    assert.equal(result.code, 0, result.err.join(' '));
    assert.equal(calls.at(-1), 'bunny');
  }
  assert.deepEqual(calls, ['bunny', 'bunny']);
} finally {
  process.chdir(cwd);
  rmSync(scratch, { recursive: true });
}
