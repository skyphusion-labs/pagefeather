import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { operationStore } from './operations.mjs';

test('submission, claim, isolation and recovery', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const store = operationStore(db);
    const request = { tenant: 't', principal: 'p', site: 's', key: 'k', request: '{"command":"example"}' };
    const first = store.submit(request).operation;
    assert.equal(store.submit(request).operation.id, first.id);
    assert.equal(store.submit({ ...request, request: '{}' }).kind, 'conflict');
    assert.equal(store.get('other', 's', first.id), null);
    assert.equal(store.claim(first.id), true);
    assert.equal(store.claim(first.id), false);
    assert.equal(store.recover(), 1);
    assert.equal(store.get('t', 's', first.id).state, 'unknown');
    assert.equal(store.submit(request).operation.state, 'unknown');
    assert.equal(store.claim(first.id), false);
    assert.equal(store.history('t', 's').length, 1);
    const second = store.submit({ ...request, key: 'next' }).operation;
    assert.equal(store.claim(second.id), true);
    assert.equal(store.finish(second.id, 'partial', { code: 3 }), true);
    assert.equal(store.get('t', 's', second.id).state, 'partial');
  } finally { db.close(); }
});
