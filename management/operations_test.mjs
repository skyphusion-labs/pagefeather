import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { testStore } from './fixtures/store-v2.mjs';
import { operationStore } from './operations.mjs';
import { newClaimId } from './store.mjs';

test('the local reads keep a stable order across equal timestamps, and keep scope', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const { store, tokens } = await testStore(db, { tenant: 't', sites: ['s', 'other'],
      people: { p: [['s', 'sites.write'], ['other', 'sites.write']] } });
    const submit = async (site, key) => {
      const claimId = newClaimId();
      assert.equal((await store.operations.submit({ claimId, tenant: 't', site, key, request: '{"command":"write"}',
        action: 'sites.write', requesterDigest: tokens.p.digest, ttl: 60000 })).kind, 'won');
      return claimId;
    };
    const ids = [];
    for (const key of ['a', 'b', 'c']) ids.push(await submit('s', key));
    await submit('other', 'x');
    db.exec('UPDATE operations SET created = 1');
    const reads = operationStore(db);
    const first = reads.historyPage('t', 's', { limit: 2 });
    const second = reads.historyPage('t', 's', { limit: 2, cursor: first.nextCursor });
    assert.equal(first.operations.length, 2);
    assert.equal(second.operations.length, 1);
    assert.equal(second.nextCursor, null);
    assert.deepEqual([...first.operations, ...second.operations].map(row => row.id).sort(), [...ids].sort());
    assert.deepEqual({ ...first, operations: first.operations.map(row => ({ ...row })) },
      await store.operations.historyPage('t', 's', { limit: 2 }), 'the same page as the contract');
    assert.throws(() => reads.historyPage('t', 's', { cursor: 'bad' }));
    assert.equal(reads.get('t', 's', ids[0]).key, 'a');
    assert.equal(reads.get('t', 'other', ids[0]), null);
    assert.equal(reads.get('u', 's', ids[0]), null);
    assert.deepEqual(Object.keys(reads), ['get', 'historyPage'], 'this module only reads');
  } finally { db.close(); }
});
