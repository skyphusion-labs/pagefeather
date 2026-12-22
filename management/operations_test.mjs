import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { operationStore } from './operations.mjs';

function database() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  return db;
}

// Set up execution states without exposing an unapproved production claim.
function claimForTest(db, id, now = Date.now()) {
  return db.prepare("UPDATE operations SET state = 'running', updated = ? WHERE id = ? AND state = 'queued'")
    .run(now, id).changes === 1;
}

test('submission, claim, isolation and recovery', () => {
  const db = database();
  try {
    const store = operationStore(db);
    const request = { tenant: 't', principal: 'p', site: 's', key: 'k', request: '{"command":"example"}' };
    const first = store.submit(request).operation;
    assert.equal(store.submit(request).operation.id, first.id);
    assert.equal(store.submit({ ...request, request: '{}' }).kind, 'conflict');
    assert.equal(store.get('other', 's', first.id), null);
    assert.equal(claimForTest(db, first.id), true);
    assert.equal(claimForTest(db, first.id), false);
    assert.equal(store.recover(), 1);
    assert.equal(store.get('t', 's', first.id).state, 'unknown');
    assert.equal(store.submit(request).operation.state, 'unknown');
    assert.equal(claimForTest(db, first.id), false);
    assert.equal(store.history('t', 's').length, 1);
    const second = store.submit({ ...request, key: 'next' }).operation;
    assert.throws(() => claimForTest(db, second.id), /UNIQUE/, 'an unknown operation must block its site');
    db.prepare("UPDATE operations SET state = 'failed' WHERE id = ?").run(first.id);
    assert.equal(claimForTest(db, second.id), true);
    assert.equal(store.finish(second.id, 'partial', { code: 3 }), true);
    assert.equal(store.get('t', 's', second.id).state, 'partial');
  } finally { db.close(); }
});

test('retention preserves retry identity and unresolved effects', () => {
  const db = database();
  try {
    const store = operationStore(db);
    const request = { tenant: 't', principal: 'p', site: 's', key: 'k', request: '{}' };
    for (const state of ['completed', 'refused', 'failed', 'partial', 'unknown']) {
      const input = { ...request, key: state };
      const id = store.submit(input, 1).operation.id;
      claimForTest(db, id, 2);
      store.finish(id, state, { code: 3 }, 3);
    }
    assert.equal(store.prune(4), 2);
    assert.equal(store.prune(4), 0);
    for (const state of ['completed', 'refused', 'failed', 'partial', 'unknown']) {
      const input = { ...request, key: state };
      const row = store.submit(input).operation;
      assert.equal(row.state, state);
      assert.equal(claimForTest(db, row.id), false);
      assert.equal(row.request, ['completed', 'refused'].includes(state) ? '' : '{}');
      assert.equal(store.submit({ ...input, request: '[]' }).kind, 'conflict');
    }
  } finally { db.close(); }
});

test('history pages retain stable order across equal timestamps and scope', () => {
  const db = database();
  try {
    const store = operationStore(db);
    for (const key of ['a', 'b', 'c']) {
      store.submit({ tenant: 't', principal: 'p', site: 's', key, request: '{}' }, 1);
    }
    store.submit({ tenant: 'other', principal: 'p', site: 's', key: 'x', request: '{}' }, 1);
    const first = store.historyPage('t', 's', { limit: 2 });
    const second = store.historyPage('t', 's', { limit: 2, cursor: first.nextCursor });
    assert.equal(first.operations.length, 2);
    assert.equal(second.operations.length, 1);
    assert.equal(second.nextCursor, null);
    assert.equal(new Set([...first.operations, ...second.operations].map(row => row.id)).size, 3);
    assert.throws(() => store.historyPage('t', 's', { cursor: 'bad' }));
  } finally { db.close(); }
});

test('stored results exclude provider messages and arbitrary fields', () => {
  const db = database();
  try {
    const store = operationStore(db);
    const id = store.submit({ tenant: 't', principal: 'p', site: 's', key: 'k', request: '{}' }).operation.id;
    claimForTest(db, id);
    store.finish(id, 'failed', { code: 1, ok: false, error: { kind: 'provider', message: 'private' }, extra: 'private' });
    assert.deepEqual(JSON.parse(store.get('t', 's', id).result), { code: 1, ok: false, error: { kind: 'provider' } });
  } finally { db.close(); }
});

test('submission requires canonical JSON and binds retry credential', () => {
  const db = database();
  try {
    const store = operationStore(db);
    const input = { tenant: 't', principal: 'p', site: 's', key: 'k',
      request: '{"command":"write"}', requesterDigest: 'a'.repeat(64) };
    for (const request of ['{"command":"remove","command":"write"}',
      '{"command":"\\u0077rite"}', '{ "command": "write" }', '{']) {
      assert.throws(() => store.submit({ ...input, request }), /canonical request/);
    }
    const first = store.submit(input);
    assert.equal(first.kind, 'accepted');
    assert.equal(first.operation.required_action, 'sites.write');
    assert.equal(store.submit(input).operation.id, first.operation.id);
    assert.equal(store.submit({ ...input, requesterDigest: 'b'.repeat(64) }).kind, 'conflict');
  } finally { db.close(); }
});
