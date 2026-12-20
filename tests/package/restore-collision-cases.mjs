// Exercise the site error boundary with a synthetic existing Worker.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { imp } from './lib.mjs';
const { siteMain } = await imp('deploy/provision/site-command.mjs');
const state = mkdtempSync(join(tmpdir(), 'pf-restore-collision-'));
try {
  const out = [], err = [];
  const load = async () => async (_argv, _env, io) => {
    io.err('error: worker add: my-blog already exists and is a Pagefeather site (use worker update, or worker remove first). Nothing was made.');
    return 2;
  };
  const code = await siteMain(['restore', 'my-blog', '--edge', 'cloudflare', '--state', state], {},
    { out: x => out.push(x), err: x => err.push(x) }, { load });
  assert.equal(code, 2);
  assert.match(err.join('\n'), /site restore: my-blog already exists.*Restore into a new site name/);
  assert.match(err.join('\n'), /--token-file/);
  assert.doesNotMatch(err.join('\n'), /site add:|site remove/);
} finally { rmSync(state, { recursive: true }); }
