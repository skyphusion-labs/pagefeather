// #3829. Run only with a trusted Pagefeather archive. The resolver is executable code.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [archive, expected] = process.argv.slice(2);
assert(archive && /^[0-9a-f]{64}$/.test(expected), 'usage: node matrix.mjs package.tgz expected-sha256');
const bytes = readFileSync(archive);
const sha256 = createHash('sha256').update(bytes).digest('hex');
assert.equal(sha256, expected, 'unexpected CLI archive');
const temp = mkdtempSync(join(tmpdir(), 'pf-engine-matrix-'));
try {
  execFileSync('tar', ['-xzf', '-', '-C', temp], { input: bytes });
  const root = join(temp, 'package');
  const { name, version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(name, 'pagefeather');
  const cli = await import(pathToFileURL(join(root, 'deploy/provision/capabilities.mjs')));
  const { CAPABILITY_EDGES: edges, CAPABILITY_DBS: dbs, CAPABILITY_VERBS: verbs } = cli;
  const commands = cli.capabilityRows();
  const keys = new Set(commands.map(r => JSON.stringify([r.edge, r.db, r.verb])));
  assert(edges.length && dbs.length && verbs.includes('add'));
  assert.equal(commands.length, edges.length * dbs.length * verbs.length);
  assert.equal(keys.size, commands.length);
  const choices = new Map(edges.map(edge => [edge, cli.databaseChoicesFor(edge)]));
  const providers = new Set([...choices.values()].flatMap(rows => rows.flatMap(row => row.create)));
  const unknown = '__unavailable_provider__';
  assert(!providers.has(unknown));
  const routes = [];
  for (const [edge, rows] of choices) {
    assert.deepEqual(rows.map(row => row.db), dbs.filter(db => cli.capabilityFor(edge, db, 'add').status !== 'no'));
    for (const db of dbs) {
      for (const verb of verbs) assert(keys.has(JSON.stringify([edge, db, verb])));
      const choice = rows.find(row => row.db === db);
      function route(mode, provider, allowed) {
        const result = cli.databaseRouteFor(edge, db, mode, provider);
        assert.equal(result.allowed, allowed, JSON.stringify({ edge, db, mode, provider }));
        if (!allowed) assert(result.reason);
        routes.push({ edge, db, mode, provider, ...result });
      }
      route('attach', null, choice?.attach ?? false);
      for (const provider of [...providers, unknown]) route('create', provider, choice?.create.includes(provider) ?? false);
    }
  }
  // Keep the release reference as independent controls. A new version may deliberately change a route.
  if (version === '0.7.2') {
    for (const [edge, db, verb, allowed] of [
      ['wasmer', 'sqlite', 'add', false], ['wasmer', 'mysql', 'restore', true],
      ['fastedge', 'mysql', 'restore', false], ['fastedge', 'sqlite', 'add', true],
      ['azion', 'mysql', 'add', false], ['bunny', 'mysql', 'add', true],
    ]) assert.equal(cli.capabilityFor(edge, db, verb).status !== 'no', allowed, edge + '/' + db + '/' + verb);
    for (const edge of ['cloudflare', 'cloudflare-wfp', 'wasmer', 'fastedge']) {
      assert.equal(cli.databaseRouteFor(edge, 'mysql', 'attach').allowed, true);
      assert.equal(cli.databaseRouteFor(edge, 'mysql', 'create', 'planetscale').allowed, edge === 'cloudflare');
      assert.equal(cli.databaseRouteFor(edge, 'mysql', 'create', 'wasmer').allowed, edge === 'wasmer');
    }
  }
  console.log(JSON.stringify({ schema: 1, name, version, sha256, commands, routes,
    evidence: { source: 'packed-resolver', hosted: null, upstream: null } }, null, 2));
} finally {
  rmSync(temp, { recursive: true, force: true });
}
