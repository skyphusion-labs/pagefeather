// CI runs the site add client with the fixture provider (#4332, TM-MS1224 W22).
//   deno test -A management/site-add-client_test.mjs
import assert from 'node:assert/strict';
import { run } from '../tests/integration/site-add-client.mjs';

async function steps(fault) {
  const seen = [];
  let provider;
  const done = run({ fault, step: (name, body) => seen.push([name, body]), inspect: ({ state }) => { provider = state; } });
  return { done, seen, names: () => seen.map(([name]) => name), provider: () => provider };
}
const upToApprove = ['capabilities', 'preflight', 'sites before', 'submit by a second tenant', 'submit',
  'approve by the requester', 'approve and look up by a second tenant', 'look up before the approval', 'approve',
  'add result'];

Deno.test('the site add client adds one site with the fixture provider', async () => {
  const one = await steps();
  await one.done;
  assert.deepEqual(one.names(), [...upToApprove, 'sites after', 'hand over']);
  assert.deepEqual(Object.keys(one.provider().workers), ['pf-client-add']);
});

Deno.test('the site add client finishes an add after the service was killed', async () => {
  const one = await steps('kill-after-upload');
  await one.done;
  assert.deepEqual(one.names(), [...upToApprove, 'operator inspect', 'operator finish', 'operator settle',
    'sites after', 'hand over']);
});

Deno.test('the site add client fails when the provider refuses the reservation', async () => {
  const one = await steps('refuse-reserve');
  await assert.rejects(one.done, /The add did not complete/);
  assert.deepEqual(one.names(), upToApprove);
  assert.deepEqual(one.provider().workers, {});
});
