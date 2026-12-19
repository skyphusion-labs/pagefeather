import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { authorize, issueToken } from './auth.mjs';
import { sqliteStore } from './sqlite.mjs';

test('SQLite grants, expiry and revocation', async () => {
  const store = sqliteStore(':memory:');
  try {
    store.db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
    store.db.exec("INSERT INTO tenants VALUES ('a'), ('b'); INSERT INTO principals VALUES ('a','p'); INSERT INTO sites VALUES ('a','s'); INSERT INTO grants VALUES ('a','p','s','read')");
    const { token, digest } = issueToken();
    store.db.prepare('INSERT INTO tokens VALUES (?, ?, ?, ?, NULL)').run(digest, 'a', 'p', 100);
    const request = { tenant: 'a', site: 's', action: 'read' };
    assert.equal((await authorize(store, token, request, 99)).allowed, true);
    for (const changed of [{ tenant: 'b' }, { site: 'other' }, { action: 'write' }]) {
      assert.equal((await authorize(store, token, { ...request, ...changed }, 99)).kind, 'forbidden');
    }
    assert.equal((await authorize(store, token, request, 100)).kind, 'unauthenticated');
    store.db.prepare('UPDATE tokens SET revoked_at = ? WHERE digest = ?').run(50, digest);
    assert.equal((await authorize(store, token, request, 99)).kind, 'unauthenticated');
    assert.equal((await authorize(store, 'invalid', request, 99)).kind, 'unauthenticated');
    assert.equal((await authorize({ lookup() { throw Error('private'); } }, token, request)).kind, 'store_unavailable');
  } finally {
    store.close();
  }
});
