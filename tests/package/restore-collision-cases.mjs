// Exercise the site error boundary with a synthetic existing Worker.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { imp } from './lib.mjs';
const { siteMain } = await imp('deploy/provision/site-command.mjs');
const { requireAbsent } = await imp('deploy/provision/standalone.mjs');
const state = mkdtempSync(join(tmpdir(), 'pf-restore-collision-'));
try {
  const out = [], err = [];
  const load = async () => async (_argv, _env, io) => {
    try { requireAbsent({ state: 'ours' }, { verb: 'restore', name: 'my-blog' }); }
    catch (e) { io.err('error: ' + e.message); return e.exitCode || 2; }
    throw new Error('Expected a collision');
  };
  const code = await siteMain(['restore', 'my-blog', '--edge', 'cloudflare', '--state', state], {},
    { out: x => out.push(x), err: x => err.push(x) }, { load });
  assert.equal(code, 2);
  assert.match(err.join('\n'), /site restore: my-blog already exists.*Restore into a new name/);
  assert.match(err.join('\n'), /site restore <new name>/);
  assert.doesNotMatch(err.join('\n'), /site add:|site remove/);
  assert.throws(() => requireAbsent({ state: 'ours' }, { verb: 'add', name: 'my-blog' }),
    /worker add: my-blog already exists/);
} finally { rmSync(state, { recursive: true }); }
