// The Bunny host refuses when nobody gives it the variable names (N10, #3909). Plain node:test, so
// the mutation runner can run it too.
import test from 'node:test';
import assert from 'node:assert/strict';
import { bunnyHost } from './hosts/bunny.mjs';

test('the Bunny host serves only with a list of variable names', async () => {
  const origin = 'https://management.example';
  const health = async options => {
    const response = await bunnyHost({ origin, ...options })(new Request(origin + '/api/v1/health'));
    return [response.status, response.status === 200 ? null : (await response.json()).error.kind];
  };
  assert.deepEqual(await health({ environmentNames: [] }), [200, null]);
  for (const environmentNames of [undefined, null, 'PF_MANAGEMENT_ORIGIN', { length: 0 }]) {
    assert.deepEqual(await health({ environmentNames }), [503, 'environment_unreadable'], String(environmentNames));
  }
});
