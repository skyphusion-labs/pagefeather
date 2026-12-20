import assert from 'node:assert/strict';
import { capabilityFor, capabilityRows, databaseRouteFor, supportTable } from '../../deploy/provision/capabilities.mjs';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { siteMain } from '../../deploy/provision/site-command.mjs';
import { parseSite, siteUsageFor, toLegacy } from '../../deploy/provision/grammar.mjs';

assert.equal(capabilityFor('cloudflare', 'sqlite', 'add').status, 'supported');
assert.equal(capabilityFor('bunny', 'mysql', 'update').status, 'preview');
assert.equal(capabilityFor('fastedge', 'sqlite', 'update').status, 'research');
for (const [edge, db, verb] of [
  ['wasmer', 'sqlite', 'add'], ['azion', 'mysql', 'add'],
  ['cloudflare-wfp', 'sqlite', 'restore'], ['cloudflare', 'mysql', 'jobs'],
  ['unknown', 'sqlite', 'add'], ['cloudflare', 'unknown', 'add'],
]) {
  const decision = capabilityFor(edge, db, verb);
  assert.equal(decision.status, 'no');
  assert.ok(decision.reason);
  if (edge !== 'unknown' && db !== 'unknown') {
    const p = parseSite([verb, ...(verb === 'jobs' ? ['start'] : []), 'example', '--edge', edge]);
    let ran = false;
    try { toLegacy({ ...p, edge }, '/unused'); ran = true; } catch (e) { assert.equal(e.kind, 'unsupported'); }
    if (db === 'sqlite') assert.equal(ran, false);
  }
}
const rows = capabilityRows();
assert.equal(new Set(rows.map(r => [r.edge, r.db, r.verb].join('/'))).size, rows.length);
assert.ok(rows.every(r => r.status !== 'no' || r.reason));
assert.ok(supportTable().includes('| cloudflare | sqlite | add | supported |'));
assert.equal(databaseRouteFor('cloudflare', 'mysql', 'create', 'planetscale').allowed, true);
assert.equal(databaseRouteFor('cloudflare-wfp', 'mysql', 'create', 'planetscale').allowed, false);
assert.equal(databaseRouteFor('wasmer', 'mysql', 'create', 'wasmer').allowed, true);
assert.equal(databaseRouteFor('bunny', 'mysql', 'create', 'planetscale').allowed, false);
assert.equal(databaseRouteFor('azion', 'mysql', 'attach').allowed, false);
const wasmerHelp = siteUsageFor(['add', '--edge', 'wasmer']);
assert.match(wasmerHelp, /--db mysql --create wasmer/);
assert.doesNotMatch(wasmerHelp, /cloudflare|sqlite|planetscale/);
assert.match(siteUsageFor(['restore', '--edge', 'cloudflare-wfp']), /unavailable/);

const dir = mkdtempSync(join(tmpdir(), 'pf-capabilities-'));
try {
  let runs = 0;
  const io = { out() {}, err() {} };
  for (const args of [
    ['add', 'example', '--edge', 'wasmer'],
    ['add', 'example', '--edge', 'azion', '--db', 'mysql', '--attach', 'config.json'],
    ['restore', 'example', '--edge', 'cloudflare-wfp'],
  ]) {
    await assert.rejects(siteMain([...args, '--state', join(dir, 'state')], {}, io, {
      load: async () => { runs++; throw new Error('unexpected adapter call'); },
    }), error => error.kind === 'unsupported' && error.exitCode === 2);
  }
  assert.equal(runs, 0);
  assert.equal(existsSync(join(dir, 'state')), false);
} finally {
  rmSync(dir, { recursive: true });
}
console.log('capability decisions and refusals pass');
