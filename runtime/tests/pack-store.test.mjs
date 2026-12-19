// node --test runtime/tests/pack-store.test.mjs (pagefeather#3176; TM-MP1219 N7 to N14 in pagefeather#3182).
// The pack store of pack-store.mjs over a fake key-value API (the same four calls as ctx.storage.kv), and the wiring
// in remote-packs.mjs: a stored pack costs no fetch budget, a bad stored pack goes through the checked fetch, a fetched
// pack is stored once. The fake is checked against the real thing by tests/pack-store-e2e.sh on workerd.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createPackStore, markerKey, partKey, parseMarkerKey, PackStoreError, PACK_PART_BYTES } from '../pack-store.mjs';
import { createRemotePacks, createFetchBudget } from '../remote-packs.mjs';

const sha = (b) => createHash('sha256').update(b).digest('hex');
const pack = (n, len) => { const b = new Uint8Array(len); for (let i = 0; i < len; i++) b[i] = (i * 31 + n) & 255; return b; };
const pk = (name, b) => ({ name, bytes: b.length, sha256: sha(b) });
function fakeKv() {
	const m = new Map();
	const txn = { depth: 0, undo: null };
	return {
		m, txn,
		get: (k) => m.get(k),
		put: (k, v) => { if (txn.undo) txn.undo.push([k, m.get(k), m.has(k)]); m.set(k, v); },
		delete: (k) => { if (txn.undo) txn.undo.push([k, m.get(k), m.has(k)]); m.delete(k); },
		*list({ prefix } = {}) { for (const [k, v] of [...m]) if (!prefix || k.startsWith(prefix)) yield [k, v]; },
		atomically(fn) { txn.undo = []; try { return fn(); } catch (e) { for (const [k, v, had] of txn.undo.reverse()) { if (had) m.set(k, v); else m.delete(k); } throw e; } finally { txn.undo = null; } },
	};
}
const store = (kv, over = {}) => createPackStore({ kv, atomically: (f) => kv.atomically(f), id: 'b1', ...over });

test('a copied pack reads back byte for byte, across parts (N9, N10)', () => {
	const kv = fakeKv(); const s = store(kv);
	const b = pack(1, PACK_PART_BYTES * 2 + 123); const p = pk('oc-0.zip', b);
	assert.equal(s.read(p), null, 'a miss before the copy');
	assert.equal(s.write(p, b), 'ok');
	assert.deepEqual(s.read(p), b);
	assert.equal(s.write(p, b), 'have', 'copied once');
	assert.equal([...kv.m.keys()].filter((k) => k.startsWith('pfpk-d:')).length, 3);
});

test('N8: a pack is found by build id, name and SHA-256 together, never by name alone', () => {
	const kv = fakeKv(); const s = store(kv);
	const b = pack(1, 5000); const p = pk('oc-0.zip', b);
	s.write(p, b);
	assert.equal(s.read({ ...p, sha256: sha(pack(2, 5000)) }), null, 'same name and length, another hash: a miss');
	assert.equal(store(kv, { id: 'b2' }).read(p), null, 'same name and hash, another build: a miss');
	assert.equal(s.read({ ...p, name: 'oc-1.zip' }), null, 'same hash, another name: a miss');
	assert.throws(() => markerKey('b1', '../x', sha(b)), PackStoreError);
	assert.throws(() => markerKey('b1', 'oc-0.zip', 'ABC'), PackStoreError);
});

test('N10: each way a stored pack can be wrong throws EIO, and none returns zeros', () => {
	const b = pack(1, PACK_PART_BYTES + 500); const p = pk('oc-0.zip', b);
	const mk = markerKey('b1', p.name, p.sha256);
	const cases = {
		'a part is missing': (kv) => kv.m.delete(partKey('b1', p.name, p.sha256, 1)),
		'a part is short': (kv) => kv.m.set(partKey('b1', p.name, p.sha256, 0), new Uint8Array(10)),
		'a part is long': (kv) => kv.m.set(partKey('b1', p.name, p.sha256, 1), new Uint8Array(PACK_PART_BYTES)),
		'a part is not bytes': (kv) => kv.m.set(partKey('b1', p.name, p.sha256, 0), 'text'),
		'the marker is not complete': (kv) => kv.m.set(mk, { ...kv.m.get(mk), complete: false }),
		'the part count is off': (kv) => kv.m.set(mk, { ...kv.m.get(mk), n: 3 }),
		'the part lengths are off the tiling': (kv) => kv.m.set(mk, { ...kv.m.get(mk), parts: [500, PACK_PART_BYTES] }),
		'the marker names another pack': (kv) => kv.m.set(mk, { ...kv.m.get(mk), name: 'oc-9.zip' }),
		'the marker length is not the index length': (kv) => kv.m.set(mk, { ...kv.m.get(mk), len: 7 }),
		'the marker is not an object': (kv) => kv.m.set(mk, 'x'),
	};
	for (const [why, tamper] of Object.entries(cases)) {
		const kv = fakeKv(); const s = store(kv);
		s.write(p, b);
		tamper(kv);
		assert.throws(() => s.read(p), (e) => e instanceof PackStoreError && e.code === 'EIO', why);
	}
});

test('N9: a wrong length stores nothing, and a cut write leaves no marker', () => {
	const kv = fakeKv(); const s = store(kv);
	const b = pack(1, 4000); const p = pk('oc-0.zip', b);
	assert.throws(() => s.write(p, b.subarray(0, 3999)), PackStoreError);
	assert.equal(kv.m.size, 0);
	// A storage error half way through the writes rolls the transaction back.
	let n = 0; const put = kv.put;
	kv.put = (k, v) => { if (++n === 2) throw new Error('storage'); put(k, v); };
	const big = pack(2, PACK_PART_BYTES * 3); const q = pk('oc-1.zip', big);
	assert.throws(() => s.write(q, big), /storage/);
	assert.equal(kv.m.size, 0, 'the transaction undid the part written before the error');
});

test('N13: retention deletes only keys of the pack grammar, and keeps the data that is not packs', () => {
	const kv = fakeKv();
	kv.m.set('cron:last', { at: 1 }); kv.m.set('pfpk-m:garbage', { len: 1, n: 1 }); kv.m.set('pfpk-d:garbage:0', new Uint8Array(1)); kv.m.set('site:option', 'x');
	let t = 1;
	const all = ['b1', 'b2', 'b3'].map((id) => { const s = store(kv, { id, now: () => t++ }); const b = pack(t, 3000); s.write(pk('oc-0.zip', b), b); return s; });
	assert.deepEqual([...kv.m.keys()].filter((k) => k.startsWith('pfpk-m:') && parseMarkerKey(k)).map((k) => parseMarkerKey(k).id).sort(), ['b2', 'b3'], 'N14: the oldest of three builds is gone');
	assert.ok(kv.m.has('cron:last') && kv.m.has('pfpk-m:garbage') && kv.m.has('pfpk-d:garbage:0') && kv.m.has('site:option'), 'nothing else was touched');
	assert.equal([...kv.m.keys()].some((k) => k.startsWith('pfpk-d:b1:')), false, 'the dropped build has no parts left');
	assert.equal(all[2].stats().builds, 2);
});

test('N14: a store at its byte cap stores no more, and says so', () => {
	const kv = fakeKv(); const s = store(kv, { maxBytes: 5000 });
	const a = pack(1, 3000), b = pack(2, 3000);
	assert.equal(s.write(pk('oc-0.zip', a), a), 'ok');
	assert.equal(s.write(pk('oc-1.zip', b), b), 'cap');
	assert.equal(s.read(pk('oc-1.zip', b)), null);
});

// The wiring in remote-packs.mjs.
function wired(local, budgetSoft = 2) {
	const bytes = [0, 1, 2].map((n) => pack(n + 1, 1000));
	const index = { id: 'b1', packs: bytes.map((b, n) => pk('oc-' + n + '.zip', b)), files: { f0: [0, 4], f1: [1, 4], f2: [2, 4] } };
	const fetched = []; const stats = {};
	const parse = (b) => [{ name: 'f' + (bytes.findIndex((x) => sha(x) === sha(b))), data: () => b.subarray(0, 4) }];
	const r = createRemotePacks({ index, parse, stats, local, budget: createFetchBudget({ soft: budgetSoft, hard: budgetSoft }), fetchPack: async (name) => { fetched.push(name); return bytes[Number(name.slice(3, 4))].slice(); } });
	return { r, fetched, stats, bytes, index };
}
const open = async (r, f) => { const p = r.open(f); if (p) await p; };

test('a fetched pack is copied once, and the next request reads it without a fetch or a budget unit', async () => {
	const kv = fakeKv(); const s = store(kv);
	const w1 = wired(s);
	await open(w1.r, 'f0'); await open(w1.r, 'f1');
	assert.deepEqual(w1.fetched, ['oc-0.zip', 'oc-1.zip']);
	assert.equal(w1.stats.rfPut, 2);
	// A new runtime and a fresh budget of 2, three packs to read: the two stored ones cost no fetch, the third takes one.
	const w2 = wired(store(kv));
	await open(w2.r, 'f0'); await open(w2.r, 'f1'); await open(w2.r, 'f2');
	assert.deepEqual(w2.fetched, ['oc-2.zip']);
	assert.equal(w2.stats.rfHit, 2);
	assert.equal(w2.stats.rfN, 1, 'rfN counts fetches only');
});

test('N12: a bad stored pack goes through the checked fetch, never serves its bytes', async () => {
	const kv = fakeKv(); const s = store(kv);
	const w1 = wired(s); await open(w1.r, 'f0');
	kv.m.set(partKey('b1', 'oc-0.zip', w1.index.packs[0].sha256, 0), new Uint8Array(1000).fill(9)); // right length, wrong bytes
	const w2 = wired(store(kv)); await open(w2.r, 'f0');
	assert.deepEqual(w2.fetched, ['oc-0.zip'], 'the SHA-256 check of the whole pack caught it');
	assert.ok(w2.stats.rfBad >= 1);
	assert.equal(w2.stats.rfFail || 0, 0);
	assert.ok(w2.r.data('f0'));
});

test('N12: a store that throws on read or write never fails the request', async () => {
	const local = { read() { throw new Error('storage down'); }, write() { throw new Error('storage down'); } };
	const w = wired(local); await open(w.r, 'f0');
	assert.deepEqual(w.fetched, ['oc-0.zip']);
	assert.ok(w.r.data('f0'));
	assert.ok(w.stats.rfBad >= 1);
});

test('the cap still holds for packs that are not stored', async () => {
	const w = wired(store(fakeKv()), 2);
	await open(w.r, 'f0'); await open(w.r, 'f1');
	await assert.rejects(open(w.r, 'f2'), /cap/);
});

test('#3194 item 1: a stored pack that fails a check is repaired: the next request fetches and stores it, the one after reads it with 0 fetches', async () => {
	const kv = fakeKv();
	const w1 = wired(store(kv)); await open(w1.r, 'f0');
	const sha0 = w1.index.packs[0].sha256;
	kv.m.set(partKey('b1', 'oc-0.zip', sha0, 0), new Uint8Array(1000).fill(9)); // right length, one pack of wrong bytes
	const w2 = wired(store(kv)); await open(w2.r, 'f0');
	assert.deepEqual(w2.fetched, ['oc-0.zip'], 'request 2 fetches the pack');
	assert.equal(w2.stats.rfPut, 1, 'and stores a good copy');
	const w3 = wired(store(kv)); await open(w3.r, 'f0');
	assert.deepEqual(w3.fetched, [], 'request 3 reads it from the store');
	assert.equal(w3.stats.rfHit, 1);
	assert.equal(w3.stats.rfBad, 0);
	// A structure failure (a part missing) is repaired the same way, and leaves no orphan part behind.
	kv.m.delete(partKey('b1', 'oc-0.zip', sha0, 0));
	const w4 = wired(store(kv)); await open(w4.r, 'f0');
	assert.deepEqual(w4.fetched, ['oc-0.zip']);
	const w5 = wired(store(kv)); await open(w5.r, 'f0');
	assert.deepEqual(w5.fetched, []);
	assert.equal([...kv.m.keys()].filter((k) => k.startsWith('pfpk-d:')).length, 1);
});

// pagefeather#3221: the object's storage, as the platform hands it out. When the object is made again (ctx.abort(), a reset) the
// old handle is dead: every call throws, as workerd does. The rows are the object's, so the new handle sees the same rows.
function objectStorage(rows) {
	let dead = false;
	const die = () => { if (dead) throw new Error('Cannot perform I/O on behalf of a different Durable Object'); };
	const kv = {
		get: (k) => (die(), rows.get(k)),
		put: (k, v) => (die(), rows.put(k, v)),
		delete: (k) => (die(), rows.delete(k)),
		*list(o) { die(); yield* rows.list(o); },
	};
	return { kv, transactionSync: (f) => (die(), rows.atomically(f)), kill() { dead = true; } };
}

test('#3221: the object is made again under a runtime that stays: the store follows the new handle (Hit, no Bad, no fetch)', async () => {
	const { openPackStore } = await import('../pack-store.mjs');
	const rows = fakeKv();
	const objects = { now: objectStorage(rows) };
	// ONE store for the life of the runtime, as boot.mjs opens it; the getter is the per-request handle (packs.storage).
	const s = openPackStore({ PACK_STORE: 'on' }, () => objects.now, { id: 'b1' }, () => {});
	const w1 = wired(s); await open(w1.r, 'f0');
	assert.equal(w1.stats.rfPut, 1, 'request 1 stores the pack');
	objects.now.kill(); // the old object is gone ...
	objects.now = objectStorage(rows); // ... and the next request runs on the new one, in the same isolate and runtime
	const w2 = wired(s); await open(w2.r, 'f0'); await open(w2.r, 'f1');
	assert.deepEqual(w2.fetched, ['oc-1.zip'], 'the stored pack is read from the new handle; only the new pack is fetched');
	assert.equal(w2.stats.rfHit, 1);
	assert.equal(w2.stats.rfBad, 0, 'a dead handle counted 2 Bad per pack (#3212: psBad 88 for 44 packs)');
	assert.equal(w2.stats.rfPut, 1, 'and the new pack is stored through the new handle');
	const w3 = wired(s); await open(w3.r, 'f0'); await open(w3.r, 'f1');
	assert.deepEqual(w3.fetched, []);
	assert.equal(w3.stats.rfHit, 2);
});

test('#3221: a request with no object storage (null handle) is a miss and stores nothing, never a Bad', async () => {
	const { openPackStore } = await import('../pack-store.mjs');
	const objects = { now: objectStorage(fakeKv()) };
	const s = openPackStore({ PACK_STORE: 'on' }, () => objects.now, { id: 'b1' }, () => {});
	objects.now = null;
	const w = wired(s); await open(w.r, 'f0');
	assert.deepEqual(w.fetched, ['oc-0.zip']);
	assert.equal(w.stats.rfBad, 0);
	assert.equal(w.stats.rfPut, 0);
	assert.deepEqual(s.stats(), { packs: 0, bytes: 0, builds: 0 });
});

test('openPackStore: off unless PACK_STORE=on and the index is built; loud when the object has no kv API; cap from PACK_STORE_MAX_MIB', async () => {
	const { openPackStore } = await import('../pack-store.mjs');
	const { remoteCounters, storeDeltas } = await import('../index/packs.mjs');
	const kv = fakeKv();
	const storage = { kv, transactionSync: (f) => f() };
	const logs = [];
	const log = (o) => logs.push(o);
	assert.equal(openPackStore({}, storage, { id: 'b1' }, log), null, 'default off');
	assert.equal(openPackStore({ PACK_STORE: 'off' }, storage, { id: 'b1' }, log), null);
	assert.equal(openPackStore({ PACK_STORE: 'on' }, storage, null, log), null, 'no remote index');
	assert.equal(logs.length, 0, 'those are quiet');
	assert.equal(openPackStore({ PACK_STORE: 'on' }, undefined, { id: 'b1' }, log), null, 'no DO_STORAGE handle');
	assert.equal(openPackStore({ PACK_STORE: 'on' }, { kv }, { id: 'b1' }, log), null, 'no transactionSync');
	assert.equal(logs.length, 2);
	assert.equal(logs[0].m, 'pack-store');
	assert.equal(logs[0].kv, 'undefined');
	assert.equal(logs[1].txn, 'undefined');
	const s = openPackStore({ PACK_STORE: 'on' }, storage, { id: 'b1' }, log);
	assert.equal(typeof s.read, 'function');
	assert.equal(typeof s.write, 'function');
	for (const v of ['0', '4097', 'x', '1.5']) assert.equal(typeof openPackStore({ PACK_STORE: 'on', PACK_STORE_MAX_MIB: v }, storage, { id: 'b1' }, log).read, 'function', 'a bad cap falls back to the default: ' + v);
	// a 1 MiB cap refuses a 2 MiB pack ('cap'); the default cap takes it
	const big = new Uint8Array(2 * 1024 * 1024);
	const tiny = openPackStore({ PACK_STORE: 'on', PACK_STORE_MAX_MIB: '1' }, storage, { id: 'b1' }, log);
	assert.equal(tiny.write({ name: 'a.zip', sha256: 'a'.repeat(64), bytes: big.length }, big), 'cap');
	// x-perf: counters sum rf* and rs*; deltas subtract
	const st = { rfN: 0, rfBytes: 0, rfMs: 0, rfFail: 0, rfCapped: 0, rsN: 0, rsBytes: 0, rsMs: 0, rsFail: 0, rsCapped: 0, rsRetry: 0 };
	const a = remoteCounters(st);
	assert.deepEqual([a.psHit, a.psPut, a.psBad], [0, 0, 0], 'no store counters: zero');
	Object.assign(st, { rfHit: 3, rsHit: 2, rfPut: 1, rsPut: 4, rfBad: 1 });
	assert.deepEqual(storeDeltas(st, a), { psHit: 5, psPut: 5, psBad: 1 });
});

test('#3221 F1 (REVIEW-3255-ERNST): a marker list that throws part way is not kept; the byte cap still holds on the next call', () => {
	const rows = fakeKv();
	const objects = { now: objectStorage(rows) };
	const s = createPackStore({ handle: () => objects.now, id: 'b1', maxBytes: 250 });
	const a = pack(1, 100), b = pack(2, 100), c = pack(3, 100);
	assert.equal(s.write(pk('oc-0.zip', a), a), 'ok');
	assert.equal(s.write(pk('oc-1.zip', b), b), 'ok');
	// The next object's handle: its first list throws once (a reset in flight), then it works.
	let throwOnce = true;
	const next = objectStorage(rows);
	const list = next.kv.list;
	next.kv.list = function* (o) { if (throwOnce) { throwOnce = false; yield* []; throw new Error('Cannot perform I/O on behalf of a different Durable Object'); } yield* list(o); };
	objects.now = next;
	assert.throws(() => s.stats(), /different Durable Object/);
	assert.deepEqual(s.stats(), { packs: 2, bytes: 200, builds: 1 }, 'the list is read again, whole');
	assert.equal(s.write(pk('oc-2.zip', c), c), 'cap', 'N14: 300 bytes is over the 250 byte cap');
	assert.equal([...rows.m.keys()].filter((k) => k.startsWith('pfpk-m:')).length, 2);
	assert.equal(s.write(pk('oc-0.zip', a), a), 'have', 'a stored pack is still known');
});

test('#3221 F2 (REVIEW-3255-ERNST): a fetch that ends after its request writes only into the object it started under, never the next turn', async () => {
	const { openPackStore } = await import('../pack-store.mjs');
	const rowsA = fakeKv(), rowsB = fakeKv();
	const A = objectStorage(rowsA), B = objectStorage(rowsB);
	const packs = { storage: A, storageOf: 'php-0' }; // what bindPackStorage sets inside each PHP turn
	const logs = [];
	const s = openPackStore({ PACK_STORE: 'on' }, () => packs.storage, { id: 'b1' }, (o) => logs.push(o), () => packs.storageOf);
	const bytes = [pack(1, 1000)];
	const index = { id: 'b1', packs: [pk('oc-0.zip', bytes[0])], files: { f0: [0, 4] } };
	const gates = []; const stats = {};
	const r = createRemotePacks({ index, parse: (b) => [{ name: 'f0', data: () => b.subarray(0, 4) }], stats, local: s, budget: createFetchBudget({ soft: 4, hard: 4 }),
		fetchPack: (name) => new Promise((res) => gates.push(() => res(bytes[0].slice()))), log: (o) => logs.push(o) });
	// Object A's turn: PHP opens f0, the fetch is in flight, and the request ends (the epoch moves) before it lands.
	const p = r.open('f0'); p.catch(() => {});
	r.endRequest();
	// Object B's turn in the same isolate: the handle is B's now. A's late fetch lands.
	packs.storage = B; packs.storageOf = 'php-1';
	gates.shift()();
	await assert.rejects(p, /its request ended/);
	const mk = markerKey('b1', 'oc-0.zip', index.packs[0].sha256);
	assert.ok(rowsA.m.has(mk), 'D3: the late pack is stored in A, the object its fetch started under');
	assert.equal(rowsB.m.size, 0, 'and nothing in B: B\'s turn holds the handle now');
	assert.equal(stats.rfPut, 1);
	assert.equal(stats.rfBad || 0, 0);
	// B's own request misses in B, fetches, and stores the pack in B; the log names B.
	const q = r.open('f0'); gates.shift()(); await q;
	assert.equal(stats.rfPut, 2);
	assert.ok(rowsB.m.has(mk));
	assert.deepEqual(logs.filter((l) => l.m === 'pack-store').map((l) => [l.handle, l.obj]).at(-1), [logs.filter((l) => l.m === 'pack-store').length, 'php-1']);
});

test('#3221: a store error log names the handle and the object the call used (the live repro reads it)', async () => {
	const { openPackStore } = await import('../pack-store.mjs');
	const rows = fakeKv();
	const objects = { now: objectStorage(rows), name: 'php-0' };
	const logs = [];
	const s = openPackStore({ PACK_STORE: 'on' }, () => objects.now, { id: 'b1' }, (o) => logs.push(o), () => objects.name);
	objects.now.kill();
	const bytes = pack(1, 1000);
	const index = { id: 'b1', packs: [pk('oc-0.zip', bytes)], files: { f0: [0, 4] } };
	const stats = {};
	const r = createRemotePacks({ index, parse: (b) => [{ name: 'f0', data: () => b.subarray(0, 4) }], stats, local: s, budget: createFetchBudget({ soft: 4, hard: 4 }), fetchPack: async () => bytes.slice(), log: (o) => logs.push(o) });
	await r.open('f0');
	const err = logs.find((l) => l.m === 'remote' && l.store);
	assert.ok(err && /different Durable Object/.test(err.store));
	assert.equal(err.handle, 1);
	assert.equal(err.obj, 'php-0');
	assert.deepEqual(logs.find((l) => l.m === 'pack-store'), { m: 'pack-store', handle: 1, obj: 'php-0' });
});

test('#3221: openPackStore with a getter that has no storage yet makes the store (each call a miss), and logs that once', async () => {
	const { openPackStore } = await import('../pack-store.mjs');
	const packs = { storage: null };
	const logs = [];
	const s = openPackStore({ PACK_STORE: 'on' }, () => packs.storage, { id: 'b1' }, (o) => logs.push(o));
	assert.equal(typeof s.read, 'function');
	assert.equal(s.read(pk('oc-0.zip', pack(1, 10))), null);
	assert.equal(s.write(pk('oc-0.zip', pack(1, 10)), pack(1, 10)), 'off');
	assert.deepEqual(logs, [{ m: 'pack-store', off: 'no object storage for this call', kv: 'undefined', txn: 'undefined' }], 'said once per store, not once per call');
	packs.storage = { kv: fakeKv(), transactionSync: (f) => f() };
	assert.equal(s.write(pk('oc-0.zip', pack(1, 10)), pack(1, 10)), 'ok', 'the first object turn gives it a handle');
});

test('#3221 D3 (REVIEW-3255-ERNST): a read-ahead that lands after its request is stored once, not fetched again on every request', async () => {
	const rows = fakeKv();
	const objects = { now: objectStorage(rows) };
	const s = createPackStore({ handle: () => objects.now, id: 'b1' });
	const bytes = [0, 1, 2].map((n) => pack(n + 1, 1000));
	const index = { id: 'b1', packs: bytes.map((b, n) => pk('oc-' + n + '.zip', b)), files: { f0: [0, 4], f1: [1, 4], f2: [2, 4] } };
	const fetched = [0, 0, 0]; const late = []; const stats = {};
	const parse = (b) => [{ name: 'f' + bytes.findIndex((x) => sha(x) === sha(b)), data: () => b.subarray(0, 4) }];
	const r = createRemotePacks({ index, parse, stats, local: s, ahead: 1, budget: createFetchBudget({ soft: 8, hard: 8 }),
		fetchPack: (name) => { const n = Number(name.slice(3, 4)); fetched[n]++; return n === 0 ? Promise.resolve(bytes[0].slice()) : new Promise((res) => late.push(() => res(bytes[n].slice()))); } });
	for (let i = 0; i < 6; i++) {
		await open(r, 'f0'); // pack 0; the read-ahead of pack 1 is still in flight when the request ends
		r.endRequest();
		while (late.length) late.shift()();
		// The late pack is checked (SHA-256, async) and written after it lands; wait for that write, bounded, not for one tick (a loaded
		// box needs more than one). With the write gated off it never comes, and the loop ends at the bound.
		for (let t = 0; t < 200 && (stats.rfPut || 0) < 2; t++) await new Promise((res) => setTimeout(res, 1));
	}
	assert.deepEqual(fetched, [1, 1, 0], 'pack 0 and pack 1 are each fetched once in 6 requests (the epoch gate fetched pack 1 six times)');
	assert.equal(stats.rfPut, 2);
	assert.equal([...rows.m.keys()].filter((k) => k.startsWith('pfpk-m:')).length, 2);
});

test('#3221 (REVIEW-3255-ERNST, a3631412): a late write that fails logs the object it went to (the pinned one), not the turn of now', async () => {
	const { openPackStore } = await import('../pack-store.mjs');
	const rowsA = fakeKv(), rowsB = fakeKv();
	const A = objectStorage(rowsA), B = objectStorage(rowsB);
	A.transactionSync = () => { throw new Error('Cannot perform I/O on behalf of a different Durable Object'); };
	const packs = { storage: A, storageOf: 'php-0' };
	const logs = [];
	const s = openPackStore({ PACK_STORE: 'on' }, () => packs.storage, { id: 'b1' }, (o) => logs.push(o), () => packs.storageOf);
	const bytes = [pack(1, 1000)];
	const index = { id: 'b1', packs: [pk('oc-0.zip', bytes[0])], files: { f0: [0, 4] } };
	const gates = []; const stats = {};
	const r = createRemotePacks({ index, parse: (b) => [{ name: 'f0', data: () => b.subarray(0, 4) }], stats, local: s, budget: createFetchBudget({ soft: 4, hard: 4 }),
		fetchPack: () => new Promise((res) => gates.push(() => res(bytes[0].slice()))), log: (o) => logs.push(o) });
	const p = r.open('f0'); p.catch(() => {});
	r.endRequest();
	packs.storage = B; packs.storageOf = 'php-1';
	s.read(index.packs[0]); // B's turn touches the store: the handle of now is B (handle 2)
	gates.shift()();
	await assert.rejects(p, /its request ended/);
	const bad = logs.filter((o) => o.m === 'remote' && o.store);
	assert.equal(bad.length, 1, 'one store error line');
	assert.equal(bad[0].obj, 'php-0', 'names A, the object the write went to');
	assert.equal(bad[0].handle, 1);
	assert.equal(rowsB.m.size, 0);
});
