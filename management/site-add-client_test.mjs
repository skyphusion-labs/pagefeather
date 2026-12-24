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
  const { workers, scripts, buckets } = one.provider();
  assert.deepEqual([workers, scripts, buckets], [{}, {}, []]);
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

    const noName = await cleanup({ dir, token: 'offline-write-token', control: '' });
    assert.deepEqual(noName, { good: false, line: ['give a control bucket, so nothing was deleted'] });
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

const providerUrl = new URL('../tests/integration/site-add-provider.mjs', import.meta.url).href;
const api = 'https://api.cloudflare.com/client/v4/accounts/' + 'a'.repeat(32);
const moduleUrl = code => 'data:text/javascript,' + encodeURIComponent(code);

// node with the preload, under a shell: the kill fault also kills the parent of the CLI.
async function preloaded(env, code, before = []) {
  const done = await new Deno.Command('/bin/sh', { args: ['-c', 'node "$@"; status=$?; exit $status', 'sh',
    ...before.map(one => '--import=' + moduleUrl(one)), '--import=' + providerUrl, '--input-type=module', '-e', code],
    env, stdout: 'piped', stderr: 'piped' }).output();
  const text = bytes => new TextDecoder().decode(bytes);
  return { success: done.success, out: text(done.stdout), err: text(done.stderr) };
}

Deno.test('the kill fault kills one time, and a later upload goes through', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'pf-add-kill-' });
  const sleepers = [];
  try {
    const state = join(dir, 'provider.json'), pidFile = join(dir, 'service.pid');
    await Deno.writeTextFile(state, JSON.stringify({ workers: {}, scripts: {}, buckets: [] }));
    const env = { PF_CLIENT_PROVIDER: state, PF_CLIENT_FAULT: 'kill-after-upload', PF_CLIENT_SERVICE_PID: pidFile };
    const upload = async () => {
      const service = new Deno.Command('sleep', { args: ['60'] }).spawn();
      sleepers.push(service);
      await Deno.writeTextFile(pidFile, String(service.pid));
      return preloaded(env, `const form = new FormData();
        form.append('metadata', new Blob(['{}']));
        console.log((await fetch('${api}/workers/scripts/one', { method: 'PUT', body: form })).status);`);
    };
    const first = await upload();
    assert.deepEqual([first.success, first.out], [false, '']);
    assert.equal((await sleepers[0].status).signal, 'SIGKILL');
    const second = await upload();
    assert.deepEqual([second.success, second.out], [true, '200\n'], second.err);
    // Still there: signal 0 throws for a process that has ended.
    const alive = await new Deno.Command('/bin/ps', { args: ['-o', 'stat=', '-p', String(sleepers[1].pid)] }).output();
    assert.match(new TextDecoder().decode(alive.stdout), /^[^Z]/);
  } finally {
    for (const one of sleepers) {
      try { one.kill('SIGKILL'); } catch { /* already ended */ }
      await one.status;
    }
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('a record error after a create does not change the answer, and before a create stops it', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'pf-add-record-' });
  try {
    const record = join(dir, 'resources.json');
    // The "real" fetch of the preload. BROKEN says what goes wrong after the create is sent.
    const provider = `import { mkdirSync } from 'node:fs';
      globalThis.fetch = async (input, options = {}) => {
        const method = options.method ?? 'GET';
        process.stdout.write('sent ' + method + '\\n');
        if (method === 'GET') throw new Error('no read');
        if (process.env.BROKEN === 'write') mkdirSync(process.env.PF_CLIENT_RESOURCES + '.tmp');
        const body = process.env.BROKEN === 'answer' ? 'secret-in-body' : JSON.stringify({ result: { id: 'i' } });
        return new Response(body, { status: 200 });
      };`;
    const create = async (broken, path) => {
      await Deno.writeTextFile(record, JSON.stringify({ resources: [] }));
      await Deno.remove(record + '.tmp', { recursive: true }).catch(() => {});
      if (broken === 'before') await Deno.mkdir(record + '.tmp');
      return preloaded({ PF_CLIENT_RESOURCES: record, BROKEN: broken }, `const response = await fetch('${api}${path}',
        { method: 'POST', body: JSON.stringify({ name: 'one' }) });
        console.log('answer ' + response.status);`, [provider]);
    };
    for (const [broken, path, kind, sent] of [['answer', '/workers/workers', 'worker', 'sent POST\n'],
      ['write', '/workers/workers', 'worker', 'sent POST\n'],
      ['read', '/r2/buckets', 'bucket', 'sent POST\nsent GET\n']]) {
      const done = await create(broken, path);
      assert.deepEqual([done.success, done.out], [true, sent + 'answer 200\n'], broken + ' ' + done.err);
      assert.equal(done.err, `site-add record: the identity of ${kind} one is not recorded\n`, broken);
      assert.deepEqual(JSON.parse(await Deno.readTextFile(record)).resources,
        [{ kind, account: 'a'.repeat(32), name: 'one' }], broken);
    }
    const stopped = await create('before', '/workers/workers');
    assert.deepEqual([stopped.success, stopped.out], [false, ''], 'the create was sent with no record');
  } finally { await Deno.remove(dir, { recursive: true }); }
});
