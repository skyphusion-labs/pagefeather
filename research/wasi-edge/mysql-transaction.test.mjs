import assert from 'node:assert/strict';
import { updateFixturePost } from './mysql-transaction.mjs';

const input = {
  postId: 5, metaId: 9, title: "A title with ' and 🌍",
  expected: '0'.repeat(32), revision: '1'.repeat(32),
};
const neverOpen = () => assert.fail('invalid fixture input opened a database connection');
assert.equal((await updateFixturePost({ ...input, postId: '1 OR 1' }, neverOpen)).status, 400);
assert.equal((await updateFixturePost({ ...input, title: '🌍'.repeat(257) }, neverOpen)).status, 400);

async function run({ found = true, affectedRows = 1, failAt } = {}) {
  const calls = [];
  const response = await updateFixturePost(input, async () => ({
    async query(sql) {
      const step = sql.match(/^(UPDATE \w+|\w+)/)?.[0];
      calls.push(step);
      if (step === failAt) throw new Error('simulated transport failure');
      if (step === 'SELECT') return { rows: found ? [[5]] : [] };
      if (step === 'UPDATE wp_posts') {
        assert.ok(sql.includes(Buffer.from(input.title).toString('hex')));
        assert.ok(!sql.includes(input.title));
      }
      return { affectedRows };
    },
    destroy() { calls.push('close'); },
  }));
  return [response.result.outcome, calls];
}

assert.deepEqual(await run(), ['committed', ['START', 'SELECT', 'UPDATE wp_posts', 'UPDATE wp_postmeta', 'COMMIT', 'close']]);
assert.deepEqual(await run({ found: false }), ['conflict', ['START', 'SELECT', 'ROLLBACK', 'close']]);
assert.deepEqual(await run({ affectedRows: 0 }), ['conflict', ['START', 'SELECT', 'UPDATE wp_posts', 'UPDATE wp_postmeta', 'ROLLBACK', 'close']]);
assert.deepEqual(await run({ failAt: 'UPDATE wp_postmeta' }), ['aborted', ['START', 'SELECT', 'UPDATE wp_posts', 'UPDATE wp_postmeta', 'close']]);
assert.deepEqual(await run({ failAt: 'COMMIT' }), ['unknown', ['START', 'SELECT', 'UPDATE wp_posts', 'UPDATE wp_postmeta', 'COMMIT', 'close']]);
