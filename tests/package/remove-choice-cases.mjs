import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { imp } from './lib.mjs';
const { siteMain } = await imp('deploy/provision/site-command.mjs');

const scratch = mkdtempSync(join(tmpdir(), 'pf-remove-choice-'));
try {
  let calls = 0;
  const load = async () => async () => { calls++; return 0; };
  for (const edge of ['cloudflare', 'cloudflare-wfp', 'bunny', 'azion', 'fastedge', 'wasmer']) {
    const out = [], err = [];
    const code = await siteMain(['remove', 'blog', '--edge', edge, '--state', join(scratch, edge), '--json'],
      {}, { out: s => out.push(s), err: s => err.push(s) }, { load });
    assert.equal(code, 2, edge);
    const result = JSON.parse(out.at(-1));
    assert.equal(result.error.kind, 'usage', edge);
    assert.match(result.error.message, /--keep-data.*--delete-data/, edge);
    assert.doesNotMatch(err.join('\n'), /data was kept|later release/, edge);
  }
  assert.equal(calls, 0);
  assert.deepEqual(readdirSync(scratch), []);
  const out = [];
  const code = await siteMain(['remove', 'blog', '--edge', 'cloudflare', '--state', join(scratch, 'control'), '--keep-data', '--json'],
    {}, { out: s => out.push(s), err: () => {} }, { load });
  assert.equal(code, 0);
  assert.equal(calls, 1);
} finally { rmSync(scratch, { recursive: true }); }
