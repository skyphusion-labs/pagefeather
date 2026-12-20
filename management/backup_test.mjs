import assert from 'node:assert/strict';
import { controllerBackups } from './backup.mjs';
import { r2Storage, s3Storage } from './backup-storage.mjs';
import { fakeR2, fakeS3 } from './fixtures/backup-storage.mjs';

const randomKey = () => crypto.getRandomValues(new Uint8Array(32));
const fails = (operation, code) => assert.rejects(operation, error => error.code === code && error.message === code);

// Test double for #3548. Only the snapshot module may interpret or import rows.
function fixture(factory) {
  const bucket = factory();
  const storeId = 'controller-a';
  const recoveryKey = randomKey();
  let clock = 1000;
  const snapshots = {
    SNAPSHOT_VERSION: 1,
    readSnapshot(source) {
      return {
        format: 'pagefeather.management.snapshot', version: 1, storeId: source.id,
        cutoff: { at: clock, generation: 2 }, digest: 'fixture-' + clock,
        tables: { schema_version: [{ version: 1 }], tenants: [{ id: 'private-tenant' }], operations: [] },
        counts: { schema_version: 1, tenants: 1, operations: 0 },
      };
    },
    validateSnapshot(data) {
      if (data.tables.schema_version[0].version !== 1) throw Object.assign(new Error('private row'), { code: 'incompatible' });
    },
    stageSnapshot(target, data, { expectedStoreId }) {
      if (target.id !== expectedStoreId) throw Object.assign(new Error('private'), { code: 'authority' });
      if (target.snapshot || target.active) throw new Error('private destination');
      target.snapshot = data;
      return { storeId: target.id, sourceStoreId: data.storeId, digest: data.digest, reconciliationRequired: true };
    },
  };
  const connect = (options = {}) => controllerBackups({ storage: bucket.storage, recoveryKey,
    snapshots, storeId, now: () => clock, ...options });
  const writer = (options = {}) => connect({ source: { id: storeId }, revision: 'fixture-1', ...options });
  return { ...bucket, snapshots, writer, connect, advance: ms => { clock += ms; } };
}

for (const factory of [fakeR2, fakeS3]) {
  Deno.test(factory.name + ' clean host verifies and stages with only independent recovery inputs', async () => {
    const f = fixture(factory);
    const info = await f.writer().backup();
    assert.equal(f.objects.size, 2);
    for (const [key, data] of f.objects) {
      assert.match(key, /^private\/controller\/v1\/[0-9a-f]{64}\//);
      assert.doesNotMatch(new TextDecoder().decode(data), /private-tenant|controller-a|fixture-1/);
    }
    const clean = f.connect();
    assert.deepEqual(await clean.list(), [info]);
    assert.deepEqual(await clean.verify(info.id), info);
    const preview = await clean.preview(info.id);
    assert.equal(preview.staged, false);
    assert.equal(preview.cutoff.at, 1000);
    assert.equal(preview.counts.tenants, 1);
    assert.ok(preview.excluded.includes('active sessions'));
    assert.ok(preview.reconcile.some(s => s.includes('revocations')));
    const target = { id: 'destination' };
    const options = { expectedStoreId: target.id };
    await fails(clean.restore(info.id, target), 'authority');
    await fails(clean.restore(info.id, target, { expectedStoreId: 'different' }), 'authority');
    assert.deepEqual(target, { id: 'destination' });
    const result = await clean.restore(info.id, target, options);
    assert.equal(result.staged, true);
    assert.deepEqual([result.active, result.access, result.execution], [false, false, false]);
    assert.equal(target.snapshot.digest, info.digest);
    assert.doesNotMatch(JSON.stringify(result), /private-tenant/);
    await fails(clean.restore(info.id, target, options), 'stage');
    const active = { id: 'destination', active: true };
    await fails(clean.restore(info.id, active, options), 'stage');
    assert.deepEqual(active, { id: 'destination', active: true });
    await fails(clean.backup(), 'configuration');
    await fails(clean.verify('../other'), 'configuration');
  });

  Deno.test(factory.name + ' rejected objects never reach staging or displace a valid copy', async () => {
    const f = fixture(factory);
    const api = f.writer({ keep: 1 });
    const first = await api.backup();
    f.advance(50);
    const second = await api.backup();
    const target = {};
    await fails(f.connect({ recoveryKey: randomKey() }).restore(first.id, target), 'integrity');
    const incompatible = f.connect({ snapshots: { ...f.snapshots, validateSnapshot() {
      throw Object.assign(new Error('private'), { code: 'incompatible' });
    } } });
    await fails(incompatible.restore(first.id, target), 'incompatible');
    for (const suffix of ['.snapshot', '.complete']) {
      const key = [...f.objects.keys()].find(k => k.endsWith(second.id + suffix));
      const original = f.objects.get(key);
      const corrupted = original.slice();
      corrupted[corrupted.length - 1] ^= 1;
      for (const bytes of [corrupted, original.slice(0, 12), f.objects.get(key.replace(second.id, first.id))]) {
        f.objects.set(key, bytes);
        await fails(api.restore(second.id, target), 'integrity');
        assert.deepEqual(await api.list(), [first]);
        await fails(api.prune(), 'retention');
      }
      f.objects.delete(key);
      await fails(api.restore(second.id, target), 'integrity');
      assert.deepEqual(await api.list(), [first]);
      f.objects.set(key, original);
    }
    assert.deepEqual(target, {});
    assert.equal(f.objects.size, 4);
    assert.deepEqual(await api.verify(first.id), first);
  });

  Deno.test(factory.name + ' interrupted upload, denied reads and lost publication response', async () => {
    const f = fixture(factory);
    const api = f.writer({ keep: 1 });
    const original = await api.backup();
    for (const [op, suffix, after] of [['put', '.snapshot', true], ['get', '.snapshot'], ['put', '.complete']]) {
      f.failNext(op, suffix, after);
      await fails(api.backup(), 'storage');
      assert.deepEqual(await api.list(), [original]);
      assert.deepEqual(await api.prune(), []);
    }
    f.failNext('list');
    await fails(api.list(), 'storage');
    f.failNext('get');
    await fails(api.restore(original.id, {}), 'storage');
    const status = await api.status();
    assert.equal(status.lastFailure.code, 'storage');
    assert.doesNotMatch(JSON.stringify(status), /diagnostic/);
    f.advance(100);
    f.failNext('put', '.complete', true);
    await fails(api.backup(), 'storage');
    assert.equal((await api.list()).length, 2);
    assert.deepEqual(await api.verify(original.id), original);
  });

  Deno.test(factory.name + ' rejects damaged readback before publishing a completion', async () => {
    const f = fixture(factory);
    const api = f.writer();
    const first = await api.backup();
    const storage = { ...f.storage, forStore(hash) {
      const store = f.storage.forStore(hash);
      return { ...store, async get(name) {
        const bytes = await store.get(name);
        if (name.endsWith('.snapshot')) bytes[0] ^= 1;
        return bytes;
      } };
    } };
    await fails(f.writer({ storage }).backup(), 'integrity');
    assert.deepEqual(await api.list(), [first]);
    assert.equal([...f.objects.keys()].filter(k => k.endsWith('.complete')).length, 1);
  });

  Deno.test(factory.name + ' retention is scoped and keeps the newest verified cutoff', async () => {
    const f = fixture(factory);
    const api = f.writer({ keep: 1 });
    const other = f.writer({ storeId: 'other', source: { id: 'other' } });
    const unrelated = await other.backup();
    const old = await api.backup();
    const foreign = [...f.objects.keys()].find(k => k.includes(old.id)).replace(old.id, 'unowned');
    f.objects.set(foreign, new Uint8Array([1]));
    f.advance(100);
    const latest = await api.backup();
    f.failNext('delete', '.complete');
    await fails(api.prune(), 'retention');
    assert.deepEqual(await api.list(), [latest, old]);
    f.failNext('delete', '.snapshot');
    await fails(api.prune(), 'retention');
    assert.deepEqual(await api.list(), [latest]);
    f.advance(100);
    const newer = await api.backup();
    assert.deepEqual(await api.prune(), [latest.id]);
    assert.deepEqual(await api.prune(), []);
    assert.deepEqual(await api.verify(newer.id), newer);
    assert.deepEqual(await other.verify(unrelated.id), unrelated);
    assert.ok(f.objects.has(foreign));
  });

  Deno.test(factory.name + ' unstageable work never replaces a recovery point', async () => {
    const f = fixture(factory);
    const api = f.writer({ keep: 1 });
    const original = await api.backup();
    const read = f.snapshots.readSnapshot;
    f.snapshots.readSnapshot = async source => {
      const data = await read(source);
      data.tables.operations = [{ state: 'running' }];
      data.counts.operations = 1;
      return data;
    };
    f.advance(100);
    await fails(api.backup(), 'busy');
    assert.equal(f.objects.size, 2);
    assert.deepEqual(await api.list(), [original]);
  });

  Deno.test(factory.name + ' schedules opt in, serialize and catch up once after restart', async () => {
    const f = fixture(factory);
    assert.equal((await f.writer().tick()).kind, 'disabled');
    assert.equal(f.objects.size, 0);
    const api = f.writer({ intervalMs: 100, keep: 1 });
    const pending = api.tick();
    await fails(api.tick(), 'busy');
    assert.equal((await pending).kind, 'backed_up');
    f.advance(950);
    const restarted = f.writer({ intervalMs: 100, keep: 1 });
    f.failNext('put');
    await fails(restarted.tick(), 'storage');
    assert.equal((await restarted.status()).latest.cutoff.at, 1000);
    const run = await restarted.tick();
    assert.equal(run.removed.length, 1);
    assert.equal(run.latest.cutoff.at, 1950);
    assert.equal((await restarted.tick()).kind, 'waiting');
    assert.equal((await restarted.status()).lastVerifiedAt, 1950);
  });
}

Deno.test('invalid scope, key, retention and mismatched snapshot fail closed', async () => {
  const f = fixture(fakeR2);
  for (const prefix of ['', '/root', '../other', 'foo//bar', 'demo/..']) {
    assert.throws(() => r2Storage({ prefix }), /configuration/);
  }
  assert.throws(() => s3Storage({ bucket: 'other', prefix: 'test' }), /configuration/);
  assert.throws(() => f.writer({ keep: 0 }), /configuration/);
  assert.throws(() => f.writer({ recoveryKey: new Uint8Array(16) }), /configuration/);
  await fails(f.writer({ source: { id: 'different' } }).backup(), 'incompatible');
  assert.equal(f.objects.size, 0);
});
