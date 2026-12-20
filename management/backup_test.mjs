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
  return { ...bucket, recoveryKey, storeId, snapshots, writer, connect, advance: ms => { clock += ms; } };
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

// Write authenticated fixture records with the test key, independently of
// the production writer. This separates format validation from tag failures.
async function fixtureRecord(f, name, value) {
  const encode = input => new TextEncoder().encode(JSON.stringify(input));
  const key = await crypto.subtle.importKey('raw', f.recoveryKey, 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const additionalData = encode(['pagefeather.management.backup', 1, f.storage.prefix, f.storeId, name]);
  const body = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, encode(value));
  const bytes = new Uint8Array(iv.length + body.byteLength);
  bytes.set(iv);
  bytes.set(new Uint8Array(body), iv.length);
  return bytes;
}

Deno.test('each object has a fresh IV and authenticates its store and prefix', async () => {
  const f = fixture(fakeR2);
  const writer = f.writer();
  const point = await writer.backup();
  await writer.backup();
  const ivs = new Set([...f.objects.values()].map(bytes => bytes.slice(0, 12).join(',')));
  assert.equal(ivs.size, 4);
  // Present the same named objects to each reader, bypassing path isolation
  // only in the double. A store mismatch after decryption is too late.
  const root = [...f.objects.keys()][0].split('/v1/')[1].split('/')[0];
  const storage = { prefix: f.storage.prefix, forStore: () => f.storage.forStore(root) };
  assert.deepEqual(await f.connect({ storage }).verify(point.id), point);
  await fails(f.connect({ storage, storeId: 'other' }).verify(point.id), 'integrity');
  await fails(f.connect({ storage: { ...storage, prefix: 'other' } }).verify(point.id), 'integrity');
});

Deno.test('authenticated completion must identify the archive and agree with its snapshot', async () => {
  const f = fixture(fakeR2);
  const api = f.writer();
  const info = await api.backup();
  const name = info.id + '.complete';
  const path = [...f.objects.keys()].find(key => key.endsWith(name));
  const replace = async change => f.objects.set(path, await fixtureRecord(f, name, { ...info, ...change }));
  await replace({});
  assert.deepEqual(await api.verify(info.id), info);
  for (const change of [{ archiveVersion: 2 }, { storeId: 'other' }, { id: crypto.randomUUID() }]) {
    await replace(change);
    await fails(api.verify(info.id), 'incompatible');
  }
  for (const change of [{ counts: {} }, { digest: 'different' }, { cutoff: { ...info.cutoff, at: 1 } },
    { schema: 2 }, { version: 2 }]) {
    await replace(change);
    await fails(api.verify(info.id), 'integrity');
  }
});

Deno.test('readback digest mismatch stops publication and final marker must be readable', async () => {
  const f = fixture(fakeR2);
  const storage = { ...f.storage, forStore(hash) {
    const store = f.storage.forStore(hash);
    return { ...store, get(name) {
      if (!name.endsWith('.snapshot')) return store.get(name);
      const data = f.snapshots.readSnapshot({ id: f.storeId });
      return fixtureRecord(f, name, { ...data, digest: 'different' });
    } };
  } };
  await fails(f.writer({ storage }).backup(), 'integrity');
  assert.equal(f.objects.size, 1);
  assert.match([...f.objects.keys()][0], /\.snapshot$/);
  f.failNext('get', '.complete');
  await fails(f.writer().backup(), 'storage');
  assert.equal((await f.connect().list()).length, 1);
});

Deno.test('restore requires a distinct destination before calling even a permissive adapter', async () => {
  const f = fixture(fakeR2);
  const { id } = await f.writer().backup();
  let calls = 0;
  f.snapshots.stageSnapshot = (target, data, { expectedStoreId }) => {
    calls++;
    if (target) target.changed = true;
    return { storeId: expectedStoreId, sourceStoreId: data.storeId, digest: data.digest, reconciliationRequired: true };
  };
  const reader = f.connect();
  const target = {};
  const options = { expectedStoreId: 'destination' };
  assert.equal((await reader.preview(id)).staged, false);
  await fails(reader.restore(id), 'authority');
  await fails(reader.restore(id, null, options), 'authority');
  for (const expectedStoreId of [f.storeId, '', 7, undefined]) {
    await fails(reader.restore(id, target, { expectedStoreId }), 'authority');
  }
  assert.deepEqual(target, {});
  assert.equal(calls, 0);
  assert.equal((await reader.restore(id, target, options)).staged, true);
  assert.equal(calls, 1);
});

Deno.test('restore checks each field of the staging receipt independently', async () => {
  const f = fixture(fakeR2);
  const { id, digest } = await f.writer().backup();
  const receipt = { storeId: 'destination', sourceStoreId: f.storeId, digest, reconciliationRequired: true };
  const reader = f.connect();
  for (const change of [{ storeId: 'other' }, { sourceStoreId: 'other' }, { digest: 'different' },
    { reconciliationRequired: false }]) {
    f.snapshots.stageSnapshot = () => ({ ...receipt, ...change });
    await fails(reader.restore(id, {}, { expectedStoreId: receipt.storeId }), 'stage');
  }
});

Deno.test('prune rechecks the retained copy before every deletion pair', async () => {
  for (const damageOnRead of [2, 3]) {
    const f = fixture(fakeS3);
    const writer = f.writer();
    const first = await writer.backup();
    f.advance(10);
    const second = await writer.backup();
    f.advance(10);
    const latest = await writer.backup();
    let reads = 0;
    const removed = [];
    const storage = { ...f.storage, forStore(hash) {
      const store = f.storage.forStore(hash);
      return { ...store, async get(name) {
        const bytes = await store.get(name);
        if (name === latest.id + '.snapshot' && ++reads === damageOnRead) bytes[12] ^= 1;
        return bytes;
      }, remove(name) {
        removed.push(name);
        return store.remove(name);
      } };
    } };
    await fails(f.writer({ storage, keep: 1 }).prune(), 'integrity');
    assert.deepEqual(removed, damageOnRead === 2 ? [] : [first.id + '.complete', first.id + '.snapshot']);
    assert.deepEqual(await writer.verify(second.id), second);
  }
});

Deno.test('higher writer generation survives a later upload with a newer clock', async () => {
  const f = fixture(fakeR2);
  const api = f.writer({ keep: 1 });
  const high = await api.backup();
  f.advance(100);
  const read = f.snapshots.readSnapshot;
  f.snapshots.readSnapshot = source => ({ ...read(source), cutoff: { generation: 1, at: 1100 } });
  const low = await api.backup();
  assert.deepEqual(await api.list(), [high, low]);
  assert.deepEqual(await api.prune(), [low.id]);
  assert.deepEqual(await api.verify(high.id), high);
});

Deno.test('denied inventory reads and damaged completions stop due ticks and pruning', async () => {
  const f = fixture(fakeS3);
  const api = f.writer({ intervalMs: 10, keep: 1 });
  const point = await api.backup();
  f.advance(100);
  const before = structuredClone(f.objects);
  for (const operation of [api.prune, api.tick]) {
    f.failNext('get');
    await fails(operation(), 'storage');
    assert.deepEqual(f.objects, before);
  }
  const path = [...f.objects.keys()].find(k => k.endsWith('.complete'));
  f.objects.get(path)[12] ^= 1;
  const damaged = structuredClone(f.objects);
  await fails(api.tick(), 'integrity');
  await fails(api.prune(), 'retention');
  assert.deepEqual(f.objects, damaged);
  assert.deepEqual((await api.status()).failures, [{ id: point.id, code: 'integrity' }]);
  const manual = await api.backup();
  assert.deepEqual(await api.verify(manual.id), manual);
  assert.equal(f.objects.size, 4);
});

Deno.test('invalid source identifiers and generations fail before storage', async () => {
  const f = fixture(fakeR2);
  for (const storeId of ['bad/id', 'bad id']) assert.throws(() => f.writer({ storeId }), /configuration/);
  const read = f.snapshots.readSnapshot;
  for (const generation of [0, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1]) {
    f.snapshots.readSnapshot = source => ({ ...read(source), cutoff: { generation, at: 1000 } });
    await fails(f.writer().backup(), 'authority');
  }
  assert.equal(f.objects.size, 0);
});

Deno.test('R2 precondition failure stops before readback and completion', async () => {
  const calls = [];
  const bucket = {
    put(key) { calls.push(key); return null; },
    get(key) { calls.push(key); },
  };
  const storage = r2Storage({ bucket, prefix: 'private' });
  await fails(fixture(fakeR2).writer({ storage }).backup(), 'storage');
  assert.equal(calls.length, 1);
  assert.match(calls[0], /\.snapshot$/);
});

Deno.test('storage accepts 1 byte through 16 MiB on upload and download', async () => {
  const limit = 16 * 1024 * 1024;
  const name = crypto.randomUUID() + '.snapshot';
  for (const factory of [fakeR2, fakeS3]) {
    const f = factory();
    assert.throws(() => f.storage.forStore('invalid'), /configuration/);
    const store = f.storage.forStore('a'.repeat(64));
    for (const size of [0, limit + 1]) {
      const bytes = new Uint8Array(size);
      await fails(store.put(name, bytes), 'size');
      assert.equal(f.objects.size, 0);
      const path = f.storage.prefix + '/v1/' + 'a'.repeat(64) + '/' + name;
      f.objects.set(path, bytes);
      await fails(store.get(name), 'size');
      f.objects.delete(path);
    }
    await store.put(name, new Uint8Array(1));
    assert.equal((await store.get(name)).length, 1);
    await store.remove(name);
    await store.put(name, new Uint8Array(limit));
    assert.equal((await store.get(name)).length, limit);
  }
});

Deno.test('listing rejects foreign keys and missing or looping cursors with bounded calls', async () => {
  const foreign = { objects: [{ key: 'other/' + crypto.randomUUID() + '.complete' }], truncated: false };
  const missing = { objects: [], truncated: true };
  const repeated = { ...missing, cursor: 'same' };
  for (const pages of [[foreign], [missing], [repeated, repeated]]) {
    let calls = 0;
    // Return a clean terminal page if a broken adapter requests one more.
    const bucket = { list() { return pages[calls++] ?? { objects: [], truncated: false }; } };
    const store = r2Storage({ bucket, prefix: 'private' }).forStore('a'.repeat(64));
    await fails(store.ids(), 'storage');
    assert.equal(calls, pages.length);
  }
});
