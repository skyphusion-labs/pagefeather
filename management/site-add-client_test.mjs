// CI runs the site add client with the fixture provider (#4332, TM-MS1224 W22).
//   deno test -A management/site-add-client_test.mjs
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { cleanup, run } from '../tests/integration/site-add-client.mjs';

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
  assert.deepEqual(one.names(), [...upToApprove, 'site answers', 'sites after', 'hand over']);
  assert.deepEqual(one.seen.find(([name]) => name === 'site answers')[1], { front: 200, login: 200 });
  assert.deepEqual(Object.keys(one.provider().workers), ['pf-client-add']);
});

Deno.test('the site add client finishes an add after the service was killed', async () => {
  const one = await steps('kill-after-upload');
  await one.done;
  assert.deepEqual(one.names(), [...upToApprove.slice(0, -1), 'killed by the fault', 'add result',
    'operator inspect', 'operator finish', 'operator settle', 'site answers', 'sites after', 'hand over']);
});

Deno.test('the site add client fails when the provider refuses the reservation', async () => {
  const one = await steps('refuse-reserve');
  await assert.rejects(one.done, /The add did not complete/);
  assert.deepEqual(one.names(), upToApprove);
  assert.deepEqual(one.provider().workers, {});
});

Deno.test('the cleanup deletes what the run recorded and nothing else', async () => {
  const { dir } = await run({ keep: true });
  try {
    const json = async name => JSON.parse(await Deno.readTextFile(join(dir, name)));
    const write = (name, value) => Deno.writeTextFile(join(dir, name), JSON.stringify(value));
    assert.equal((await Deno.stat(join(dir, 'resources.json'))).mode & 0o777, 0o600);
    const { resources } = await json('resources.json');
    const worker = resources.find(item => item.kind === 'worker'), bucket = resources.find(item => item.kind === 'bucket');
    assert.match(worker.id, /^[0-9a-f]{32}$/);
    assert.ok(bucket.created, 'no creation date of the bucket');

    // Not of this run: a Worker and a bucket beside it, a name with no recorded id, and a
    // bucket with a recorded name and another creation date.
    const state = await json('provider.json');
    state.workers.foreign = { name: 'foreign', tags: [], id: 'f'.repeat(32) };
    state.buckets.push('control', 'reused');
    state.dates = { ...state.dates, control: '2026-01-01T00:00:00Z', reused: '2026-01-02T00:00:00Z' };
    await write('provider.json', state);
    const account = worker.account;
    await write('resources.json', { resources: [...resources, { kind: 'worker', account, name: 'foreign' },
      { kind: 'bucket', account, name: 'reused', created: '2025-01-01T00:00:00Z' }] });

    const refusedControl = await cleanup({ dir, token: 'offline-write-token', control: 'absent' });
    assert.equal(refusedControl.good, false);
    assert.deepEqual(Object.keys((await json('provider.json')).workers).sort(), ['foreign', 'pf-client-add']);

    const done = await cleanup({ dir, token: 'offline-write-token', control: 'control' });
    const said = done.line.join('\n');
    assert.equal(done.good, false, said);
    assert.match(said, /worker pf-client-add: deleted, read back as gone/);
    assert.match(said, /worker foreign: no recorded id, not deleted, there/);
    assert.match(said, /bucket reused: not the recorded resource, not deleted/);
    assert.match(said, /control bucket control: still there/);
    assert.ok(said.includes('bucket ' + bucket.name + ': deleted, read back as gone'), said);
    const left = await json('provider.json');
    assert.deepEqual(Object.keys(left.workers), ['foreign']);
    assert.deepEqual(left.buckets.sort(), ['control', 'reused']);
  } finally { await Deno.remove(dir, { recursive: true }); }
});
