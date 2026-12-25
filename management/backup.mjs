// Operator-only API. The logical snapshot module owns the row format and
// staged import. This layer owns authenticated publication and retention.
import { BackupError } from './backup-storage.mjs';

// The format of the archived rows. An archive of version 1 is not restorable.
const SNAPSHOT_VERSION = 4;
const encode = value => new TextEncoder().encode(JSON.stringify(value));
const decode = bytes => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
const hash = async bytes => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
  n => n.toString(16).padStart(2, '0')).join('');
const excluded = ['active sessions', 'provider secrets', 'private keys', 'host paths',
  'WordPress databases', 'media', 'package ZIPs', 'executor files'];
const reconcile = ['fence prior writer and workers', 'check later revocations and grants',
  'invalidate pending approvals', 'reconcile outstanding effects without replay',
  're-enroll credentials and rebind providers, paths and artifacts'];

async function guarded(code, fn) {
  try { return await fn(); }
  catch (error) {
    if (error instanceof BackupError) throw error;
    if (['snapshot', 'stage'].includes(code) &&
        ['incompatible', 'integrity', 'authority', 'busy', 'bindings', 'reconcile'].includes(error?.code)) {
      throw new BackupError(error.code);
    }
    throw new BackupError(code);
  }
}

export function controllerBackups({ storage, storeId, recoveryKey, snapshots, source, revision,
  keep = 3, intervalMs = 0, now = Date.now }) {
  if (typeof storeId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(storeId) || !(recoveryKey instanceof Uint8Array) ||
      recoveryKey.length !== 32 || !Number.isSafeInteger(keep) || keep < 1 ||
      !Number.isSafeInteger(intervalMs) || intervalMs < 0 || !storage?.forStore ||
      snapshots?.SNAPSHOT_VERSION !== SNAPSHOT_VERSION) throw new BackupError('configuration');

  const key = crypto.subtle.importKey('raw', recoveryKey, 'AES-GCM', false, ['encrypt', 'decrypt']);
  const namespace = hash(encode(storeId)).then(id => storage.forStore(id));
  const context = name => encode(['pagefeather.management.backup', 1, storage.prefix, storeId, name]);
  let busy = false;
  let lastFailure = null;
  let lastVerifiedAt = null;

  async function seal(name, value) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: context(name) },
      await key, encode(value));
    const bytes = new Uint8Array(iv.length + cipher.byteLength);
    bytes.set(iv);
    bytes.set(new Uint8Array(cipher), iv.length);
    return bytes;
  }

  async function open(name) {
    const bytes = await guarded('storage', async () => (await namespace).get(name));
    return guarded('integrity', async () => decode(await crypto.subtle.decrypt({
      name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: context(name),
    }, await key, bytes.slice(12))));
  }

  async function validate(snapshot) {
    if (snapshot?.storeId !== storeId || snapshot.version !== SNAPSHOT_VERSION ||
        snapshot.format !== 'pagefeather.management.snapshot') throw new BackupError('incompatible');
    await guarded('snapshot', async () => {
      const result = await snapshots.validateSnapshot(snapshot);
      if (result === false || result?.ok === false) throw new BackupError('snapshot');
      // stageSnapshot refuses running work. Such a point must never
      // displace the last usable backup during scheduled retention.
      if (snapshot.tables.operations.some(row => row.state === 'running')) throw new BackupError('busy');
      if (!Number.isSafeInteger(snapshot.cutoff.generation) || snapshot.cutoff.generation < 1) {
        throw new BackupError('authority');
      }
    });
  }

  function metadata(snapshot, id, createdAt, revision) {
    return {
      archiveVersion: 1, id, storeId, version: snapshot.version,
      schema: snapshot.tables.schema_version[0].version, cutoff: snapshot.cutoff,
      counts: snapshot.counts, digest: snapshot.digest, createdAt, revision,
    };
  }

  async function read(id) {
    if (typeof id !== 'string') throw new BackupError('configuration');
    const manifest = await open(id + '.complete');
    if (manifest?.archiveVersion !== 1 || manifest.storeId !== storeId || manifest.id !== id) {
      throw new BackupError('incompatible');
    }
    const snapshot = await open(id + '.snapshot');
    await validate(snapshot);
    const info = metadata(snapshot, id, manifest.createdAt, manifest.revision);
    if (JSON.stringify(info) !== JSON.stringify(manifest)) throw new BackupError('integrity');
    lastVerifiedAt = now();
    return { info, snapshot };
  }

  async function backup() {
    if (!source || typeof revision !== 'string' || !/^[a-zA-Z0-9._-]{1,128}$/.test(revision)) {
      throw new BackupError('configuration');
    }
    const snapshot = await guarded('snapshot', async () => decode(encode(await snapshots.readSnapshot(source))));
    await validate(snapshot);
    const id = crypto.randomUUID();
    const info = metadata(snapshot, id, now(), revision);
    const name = id + '.snapshot';
    const payload = await seal(name, snapshot);
    await guarded('storage', async () => (await namespace).put(name, payload));
    const stored = await open(name);
    await validate(stored);
    if (stored.digest !== info.digest) throw new BackupError('integrity');
    const marker = await seal(id + '.complete', info);
    await guarded('storage', async () => (await namespace).put(id + '.complete', marker));
    return (await read(id)).info;
  }

  async function inventory() {
    const ids = await guarded('storage', async () => (await namespace).ids());
    const verified = [];
    const failures = [];
    for (const id of ids) {
      try { verified.push((await read(id)).info); }
      catch (error) {
        if (!(error instanceof BackupError) || error.code === 'storage') throw error;
        failures.push({ id, code: error.code });
      }
    }
    // Always retain the most recent logical cutoff, even if clocks differ
    // or a delayed upload finishes after a newer recovery point.
    verified.sort((a, b) => b.cutoff.generation - a.cutoff.generation ||
      b.cutoff.at - a.cutoff.at || b.createdAt - a.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return { verified, failures };
  }

  async function prune() {
    const { verified, failures } = await inventory();
    if (failures.length) throw new BackupError('retention');
    const removed = [];
    for (const { id } of verified.slice(keep).reverse()) {
      await read(verified[0].id);
      await guarded('retention', async () => {
        const store = await namespace;
        await store.remove(id + '.complete');
        await store.remove(id + '.snapshot');
      });
      removed.push(id);
    }
    return removed;
  }

  async function recover(id, destination, options) {
    const { info, snapshot } = await read(id);
    const staged = destination !== undefined;
    const expectedStoreId = options?.expectedStoreId;
    if (staged) {
      if (!destination || typeof expectedStoreId !== 'string' || !expectedStoreId || expectedStoreId === storeId) {
        throw new BackupError('authority');
      }
      await guarded('stage', async () => {
        const result = await snapshots.stageSnapshot(destination, snapshot, { expectedStoreId });
        if (result?.storeId !== expectedStoreId || result.sourceStoreId !== storeId ||
            result.digest !== info.digest || result.reconciliationRequired !== true) throw new BackupError('stage');
      });
    }
    return { ...info, destination: staged ? expectedStoreId : null, staged, active: false,
      access: false, execution: false, reconciliationRequired: true,
      excluded: [...excluded], reconcile: [...reconcile] };
  }

  // Serialize operations on this instance. A single controller owns scheduling
  // and retention for each store. No external lifecycle rule may expire it.
  const run = fn => async (...args) => {
    if (busy) throw new BackupError('busy');
    busy = true;
    try { return await guarded('backup', () => fn(...args)); }
    catch (error) {
      lastFailure = { code: error.code, at: now() };
      throw error;
    } finally { busy = false; }
  };

  return {
    backup: run(backup),
    list: run(async () => (await inventory()).verified),
    verify: run(async id => (await read(id)).info),
    preview: run(id => recover(id)),
    restore: run((id, destination, options) => recover(id, destination ?? null, options)),
    prune: run(prune),
    status: run(async () => {
      const { verified, failures } = await inventory();
      return { latest: verified[0] ?? null, lastVerifiedAt, lastFailure, failures, intervalMs, keep };
    }),
    tick: run(async () => {
      if (!intervalMs) return { kind: 'disabled' };
      const { verified, failures } = await inventory();
      if (failures.length) throw new BackupError('integrity');
      if (verified.some(info => now() - info.createdAt < intervalMs)) return { kind: 'waiting' };
      const latest = await backup();
      return { kind: 'backed_up', latest, removed: await prune() };
    }),
  };
}
