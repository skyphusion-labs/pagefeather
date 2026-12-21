import assert from 'node:assert/strict';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from './durable-worker.mjs';

if (!crypto.subtle.timingSafeEqual) {
  crypto.subtle.timingSafeEqual = timingSafeEqual;
}
const database = new DatabaseSync(':memory:');
database.exec(`CREATE TABLE fixture (id INTEGER PRIMARY KEY, snapshot TEXT NOT NULL, revision INTEGER NOT NULL);
CREATE TABLE site_asset (digest TEXT PRIMARY KEY, content BLOB NOT NULL) STRICT;`);
database.exec(readFileSync(new URL('./site-login-budget.sql', import.meta.url), 'utf8'));
const fixture = {
  prepare(query) {
    return {
      async first() {
        return database.prepare(query).get() ?? null;
      },
      bind(...args) {
        const sql = database.prepare(query);
        return {
          async first() {
            const row = sql.get(...args) ?? null;
            return row?.content ? { ...row, content: [...row.content] } : row;
          },
          execute() {
            return { results: sql.all(...args) };
          },
        };
      },
    };
  },
  async batch(statements) {
    database.exec('BEGIN');
    try {
      const results = statements.map(statement => statement.execute());
      database.exec('COMMIT');
      return results;
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
  },
};
const secret = 'local-test-secret';
const env = { PF_DURABLE_SECRET: secret, FIXTURE_DB: fixture };
function send(path, method = 'GET', body, revision, authenticated = true) {
  const headers = authenticated ? { authorization: 'Bearer ' + secret } : {};
  if (revision !== undefined) headers['if-match'] = `"${revision}"`;
  return worker.fetch(new Request('https://test.example' + path, { method, body, headers }), env);
}

function asset(bytes) {
  const digest = createHash('sha256').update(bytes).digest('hex');
  return { bytes, committed: '/fixture/commit/' + digest, download: '/fixture/asset/' + digest };
}
function payload(snapshot, asset) {
  return Buffer.concat([Buffer.from(snapshot + '\n'), asset.bytes]);
}
const first = asset(Buffer.from([1, 0x0a, 0xff]));
const second = asset(Buffer.from('second file'));
const third = asset(Buffer.from('third file'));
assert.equal((await send(first.committed, 'POST', payload('{"wp_posts":[]}', first), 0, false)).status, 404);
assert.equal((await send(first.committed, 'POST', payload('{"wp_posts":[]}', second), 0)).status, 400);
assert.equal((await send(first.committed, 'POST', payload('{"wp_posts":[]}', first), 0)).status, 201);
assert.deepEqual(new Uint8Array(await (await send(first.download)).arrayBuffer()), new Uint8Array(first.bytes));
assert.equal((await send(second.committed, 'POST', payload('{"wp_posts":[2]}', second), 0)).status, 412);
assert.equal((await send(second.download)).status, 404);
const results = await Promise.all([
  send(second.committed, 'POST', payload('{"wp_posts":[2]}', second), 1),
  send(third.committed, 'POST', payload('{"wp_posts":[3]}', third), 1),
]);
assert.deepEqual(results.map(response => response.status).sort(), [204, 412]);
const winner = results[0].status === 204 ? second : third;
const loser = winner === second ? third : second;
assert.equal((await send(loser.download)).status, 404);
assert.deepEqual(new Uint8Array(await (await send(winner.download)).arrayBuffer()), new Uint8Array(winner.bytes));
const saved = await send('/fixture');
assert.equal(saved.headers.get('etag'), '"2"');
assert.deepEqual(await saved.json(), { wp_posts: [winner === second ? 2 : 3] });
assert.equal((await send('/fixture', 'POST', Buffer.from('{"wp_posts":[4]}'), 2)).status, 204);
assert.equal((await send(first.download, 'POST', first.bytes)).status, 204);
const rejected = asset(Buffer.from('file in failed transaction'));
database.exec(`CREATE TRIGGER reject_failed_update BEFORE UPDATE ON fixture
  WHEN NEW.snapshot = '{"force_error":true}' BEGIN SELECT RAISE(ABORT, 'fixture update rejected'); END;`);
await assert.rejects(send(rejected.committed, 'POST', payload('{"force_error":true}', rejected), 3), /fixture update rejected/);
assert.equal((await send(rejected.download)).status, 404);
assert.equal((await send('/fixture')).headers.get('etag'), '"3"');

console.log('D1 SQL passed the initial commit, stale rejection, concurrent writes, and compatibility controls');

assert.equal((await send('/fixture/login-budget', 'POST', '', undefined, false)).status, 404);
const frozenNow = Date.now;
try {
  Date.now = () => 60_000;
  const attempts = await Promise.all(Array.from({ length: 34 }, () => send('/fixture/login-budget', 'POST', '')));
  assert.equal(attempts.filter(reply => reply.status === 204).length, 30);
  assert.equal(attempts.filter(reply => reply.status === 429).length, 4);
  Date.now = () => 120_000;
  assert.equal((await send('/fixture/login-budget', 'POST', '')).status, 204);
} finally {
  Date.now = frozenNow;
}

// Exercise the operator-hosted adapter on disk across a real connection close.
const { openRelay } = await import('./sqlite-deno-relay.mjs');
const { mkdtempSync, rmSync } = await import('node:fs');
const { tmpdir } = await import('node:os');
const { join } = await import('node:path');
const dir = mkdtempSync(join(tmpdir(), 'pf-sqlite-relay-'));
const file = join(dir, 'site.sqlite');
const key = 'a'.repeat(64);
assert.throws(() => openRelay(file, ''));
const request = (path, method = 'GET', body, version = 0) => new Request('https://relay.example' + path, {
  method, body, headers: { authorization: 'Bearer ' + key, 'if-match': '"' + version + '"' },
});
let relay;
try {
  relay = openRelay(file, key);
  assert.equal((await relay.fetch(new Request('https://relay.example/fixture'))).status, 404);
  assert.equal((await relay.fetch(request('/fixture', 'HEAD'))).headers.get('etag'), '"0"');
  assert.equal((await relay.fetch(request(first.committed, 'POST', payload('{"v":1}', first)))).status, 201);
  relay.close();
  relay = openRelay(file, key);
  assert.equal((await relay.fetch(request('/fixture', 'HEAD'))).headers.get('etag'), '"1"');
  assert.deepEqual(await (await relay.fetch(request('/fixture'))).json(), { v: 1 });
  assert.deepEqual(Buffer.from(await (await relay.fetch(request(first.download))).arrayBuffer()), first.bytes);
  const writes = await Promise.all([second, third].map(item =>
    relay.fetch(request(item.committed, 'POST', payload('{"v":2}', item), 1))));
  assert.deepEqual(writes.map(r => r.status).sort(), [204, 412]);
  assert.equal((await relay.fetch(request((writes[0].status === 204 ? third : second).download))).status, 404);
  assert.equal((await relay.fetch(request('/fixture/login-budget', 'POST'))).status, 204);
  assert.equal((await relay.fetch(request('/fixture/cron'))).status, 404);
} finally {
  relay?.close();
  rmSync(dir, { recursive: true });
}
console.log('SQLite relay kept snapshot and media across restart and rejected a stale writer');
