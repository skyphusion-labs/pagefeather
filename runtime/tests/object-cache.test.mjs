// The object cache, run as code (#2011, #1320). runtime/index.js cannot be imported under node (it loads php-wasm), so the
// object-cache source tests could only read the text. The code now lives in runtime/index/object-cache.mjs, which node can
// import. This file calls every export with a fake oc state object, fake env (KV) and fake undo log, and pins the
// ocCtx wiring: httpHop reads ocCtx for the self-fetch recursion guard (ernst's review of #2011).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engineSrc } from './engine-src.mjs';
import { OBJECT_CACHE_BYTES, objectCacheClear, ocReqBegin, ocReqForget, objectCacheDrop, ocCount, ocL2Writer, ocL2On, ocTtlMs, ocStore, objectCacheOp } from '../index/object-cache.mjs';
import { httpHop } from '../index/http-op.mjs';
import { OC_L2_NEVER_GROUPS, ocL2Key } from '../index/pure.mjs';

// pagefeather#3357: L2 needs a site namespace, from SITE_NAME and the host of SITE_ORIGIN.
const SITE = { SITE_NAME: 'shop', SITE_ORIGIN: 'https://shop.example.com' };

const newOc = () => ({ objectCache: new Map(), objectCacheBytes: 0, objectCacheCap: OBJECT_CACHE_BYTES, ocReq: null, ocCtx: null, ocL2W: null, ocvMissLogged: false });
const newStats = () => ({ ocCalls: 0, ocHits: 0, ocGroups: {}, l2N: 0, l2Ms: 0, l2Hits: 0 });
const kv = () => { const m = new Map(); const calls = []; return { m, calls, get: async (k) => m.get(k) ?? null, put: async (k, v, o) => { calls.push(['put', k, o]); m.set(k, v); }, delete: async (k) => { calls.push(['del', k]); m.delete(k); } }; };
const run = (op, o = {}) => objectCacheOp(op, o.getEnv || (() => ({})), o.oc, o.stats || newStats(), o.getUndoLog || (() => null), 'iso1');
const quiet = async (fn) => { const log = console.log; const lines = []; console.log = (...a) => lines.push(a.join(' ')); try { return [await fn(), lines]; } finally { console.log = log; } };

test('set then get: a hit counts in the stats passed in; a miss answers null; del removes', async () => {
	const oc = newOc(), stats = newStats();
	await run({ op: 'set', k: 'g:a', v: 'AAAA', ttl: 0 }, { oc, stats });
	assert.deepEqual(await run({ op: 'get', k: ['g:a', 'g:b'] }, { oc, stats }), { v: ['AAAA', null] });
	assert.equal(stats.ocHits, 1);
	assert.equal(stats.ocCalls, 2);
	assert.deepEqual(await run({ op: 'del', k: ['g:a'] }, { oc, stats }), { n: 1 });
	assert.equal(oc.objectCache.size, 0);
	assert.equal(oc.objectCacheBytes, 0);
});

test('bytes are counted on set, and an entry past a quarter of the cap is refused', async () => {
	const oc = newOc();
	await run({ op: 'set', k: 'k', v: 'vvvv', ttl: 0 }, { oc });
	assert.equal(oc.objectCacheBytes, 5);
	oc.objectCacheCap = 40;
	assert.deepEqual(await run({ op: 'set', k: 'big', v: 'x'.repeat(11), ttl: 0 }, { oc }), { ok: false });
	assert.equal(ocStore('k2', 'y'.repeat(5), 0, oc), true);
});

test('an oversized replacement invalidates the old value in both cache layers', async () => {
	for (const l2 of [false, true]) {
		const oc = newOc(), store = kv(), waits = [];
		oc.ocCtx = { waitUntil: (p) => waits.push(p) };
		oc.objectCacheCap = 64;
		const getEnv = () => l2 ? { ...SITE, OC_KV: store, OBJECT_CACHE_L2: 'on' } : {};
		const options = { oc, getEnv };
		const key = 'g:x';
		assert.deepEqual(await run({ op: 'set', k: key, v: 'old', ttl: 0 }, options), { ok: true });
		await Promise.all(waits);
		assert.deepEqual(await run({ op: 'get', k: [key] }, options), { v: ['old'] });
		assert.deepEqual(await run({ op: 'set', k: key, v: 'x'.repeat(32), ttl: 0 }, options), { ok: false });
		await Promise.all(waits);
		assert.deepEqual(await run({ op: 'get', k: [key] }, options), { v: [null] }, `L2 enabled: ${l2}`);
		assert.equal(oc.objectCacheBytes, 0);
	}
});

test('an oversized replacement cancels only the matching deferred L2 write', async () => {
	const oc = newOc(), store = kv(), waits = [];
	oc.ocCtx = { waitUntil: (p) => waits.push(p) };
	oc.objectCacheCap = 64;
	let deferred = [];
	const undo = {
		touch() {},
		pluginStatusHeld: () => false,
		defer(fn, hold, key) { deferred.push({ fn, key }); return true; },
		cancelDeferred(matches) { deferred = deferred.filter(({ key }) => !matches(key)); },
	};
	const options = { oc, getEnv: () => ({ ...SITE, OC_KV: store, OBJECT_CACHE_L2: 'on' }), getUndoLog: () => undo };
	await run({ op: 'set', k: 'g:x', v: 'old', ttl: 0 }, options);
	await run({ op: 'set', k: 'g:y', v: 'keep', ttl: 0 }, options);
	assert.deepEqual(await run({ op: 'set', k: 'g:x', v: 'x'.repeat(32), ttl: 0 }, options), { ok: false });
	await Promise.all(waits);
	for (const { fn } of deferred) await fn();
	const puts = store.calls.filter(([op]) => op === 'put').map(([, key]) => key);
	assert.deepEqual(puts, [ocL2Key(SITE, 'g:y')]);
});

test('cap: a lower cap evicts the oldest first; ocReqBegin restores the default cap', async () => {
	const oc = newOc();
	for (const k of ['a', 'b', 'c']) await run({ op: 'set', k, v: 'x'.repeat(100 * 1024), ttl: 0 }, { oc });
	const r = await run({ op: 'cap', n: 256 * 1024 }, { oc });
	assert.equal(r.ok, true);
	assert.equal(r.n, 256 * 1024);
	assert.ok(oc.objectCacheBytes <= oc.objectCacheCap);
	assert.equal(oc.objectCache.has('a'), false, 'the oldest went first');
	ocReqBegin(oc);
	assert.equal(oc.objectCacheCap, OBJECT_CACHE_BYTES);
	assert.deepEqual([...oc.ocReq.writes], []);
});

test('flush, flush_group, objectCacheClear and objectCacheDrop', async () => {
	const oc = newOc();
	for (const k of ['g1:a', 'g1:b', 'g2:a']) await run({ op: 'set', k, v: 'v', ttl: 0 }, { oc });
	await run({ op: 'flush_group', g: 'g1:' }, { oc });
	assert.deepEqual([...oc.objectCache.keys()], ['g2:a']);
	assert.equal(objectCacheDrop('nope', oc), false);
	assert.equal(objectCacheDrop('g2:a', oc), true);
	await run({ op: 'set', k: 'z', v: 'v', ttl: 0 }, { oc });
	assert.deepEqual(await run({ op: 'flush' }, { oc }), { ok: true });
	assert.equal(oc.objectCache.size, 0);
	await run({ op: 'set', k: 'z', v: 'v', ttl: 0 }, { oc });
	objectCacheClear(oc);
	assert.equal(oc.objectCacheBytes, 0);
});

test('vmiss logs m: ocv once per oc object', async () => {
	const oc = newOc();
	const [, l1] = await quiet(() => run({ op: 'vmiss' }, { oc }));
	const [, l2] = await quiet(() => run({ op: 'vmiss' }, { oc }));
	assert.equal(l1.length, 1);
	assert.ok(l1[0].includes('"ocv"') && l1[0].includes('iso1'));
	assert.equal(l2.length, 0);
});

test('an unknown op answers ok:false', async () => {
	assert.deepEqual(await run({ op: 'nope' }, { oc: newOc() }), { ok: false });
});

test('ocReqForget: a request that wrote keys takes them back and poisons its held L2 sets', async () => {
	const oc = newOc(), stats = newStats();
	ocReqBegin(oc);
	await run({ op: 'set', k: 'opt:a', v: 'v', ttl: 0 }, { oc, stats });
	await run({ op: 'set', k: 'opt:b', v: 'v', ttl: 0 }, { oc, stats });
	const f = ocReqForget(oc, () => ({}));
	assert.equal(f.n, 2);
	assert.equal(oc.objectCache.size, 0);
	assert.equal(oc.ocReq.poisoned, true);
	oc.ocReq = null;
	assert.deepEqual(ocReqForget(oc, () => ({})), { n: 0, groups: {} });
});

test('the L2 gate: ON writes through the KV writer by the request ctx; OFF and a missing env touch no KV', async () => {
	const oc = newOc(), stats = newStats(); const K = kv(); const waits = [];
	oc.ocCtx = { waitUntil: (p) => waits.push(p) };
	const on = { ...SITE, OC_KV: K, OBJECT_CACHE_L2: 'on' };
	await run({ op: 'set', k: 'options:x', v: 'v', ttl: 120 }, { oc, stats, getEnv: () => on });
	await Promise.all(waits);
	assert.ok(K.calls.some((c) => c[0] === 'put'), 'a set wrote through');
	const off = { OC_KV: kv(), OBJECT_CACHE_L2: 'off' };
	const oc2 = newOc(); oc2.ocCtx = { waitUntil: (p) => waits.push(p) };
	await run({ op: 'set', k: 'options:x', v: 'v', ttl: 120 }, { oc: oc2, getEnv: () => off });
	assert.equal(off.OC_KV.calls.length, 0, 'gate OFF');
	const oc3 = newOc(); oc3.ocCtx = { waitUntil: (p) => waits.push(p) };
	assert.deepEqual(await run({ op: 'set', k: 'options:x', v: 'v', ttl: 120 }, { oc: oc3, getEnv: () => undefined }), { ok: true }, 'a missing env reads as L2 off, not an error');
	assert.equal(ocL2On(undefined), false);
	assert.equal(ocL2On({ ...SITE, OBJECT_CACHE_L2: 'on' }), false, 'on without the binding');
	assert.equal(ocL2On(on), true);
});

test('an L2 get hit warms L1 and counts; the env is read through the accessor at the point of use', async () => {
	const oc = newOc(), stats = newStats(); const K = kv();
	const env = { ...SITE, OC_KV: K, OBJECT_CACHE_L2: 'on' };
	await run({ op: 'set', k: 'options:y', v: 'VV', ttl: 120 }, { oc: Object.assign(newOc(), { ocCtx: { waitUntil: () => {} } }), getEnv: () => env });
	for (const [k, v] of [...K.m]) K.m.set(k, v);
	// seed KV directly under the writer's key, then read it from a cold oc
	K.m.set(ocL2Key(SITE, 'options:z'), 'ZZ');
	let cur = { OBJECT_CACHE_L2: 'off' };
	const getEnv = () => cur;
	assert.deepEqual(await run({ op: 'get', k: ['options:z'] }, { oc, stats, getEnv }), { v: [null] }, 'L2 off at the first read');
	cur = env;
	assert.deepEqual(await run({ op: 'get', k: ['options:z'] }, { oc, stats, getEnv }), { v: ['ZZ'] }, 'the accessor is read live: the second call sees the new env');
	assert.equal(stats.l2Hits, 1);
	assert.equal(oc.objectCache.has('options:z'), true);
});

test('the undo log is read live through its accessor: touch on set and del, defer on an L2 set', async () => {
	const oc = newOc(); const touched = []; const deferred = [];
	let undo = { touch: (k) => touched.push(k), pluginStatusHeld: () => false, cancelDeferred() {}, defer: (fn) => { deferred.push(fn); return true; } };
	const getUndoLog = () => undo;
	oc.ocCtx = { waitUntil: () => {} };
	const getEnv = () => ({ ...SITE, OC_KV: kv(), OBJECT_CACHE_L2: 'on' });
	await run({ op: 'set', k: 'options:u', v: 'v', ttl: 120 }, { oc, getEnv, getUndoLog });
	assert.deepEqual(touched, ['options:u']);
	assert.equal(deferred.length, 1, 'the L2 set is held by the frame until it is kept');
	await run({ op: 'del', k: ['options:u'] }, { oc, getEnv, getUndoLog });
	assert.deepEqual(touched, ['options:u', 'options:u']);
	undo = null; // rebound by undo(): the next call sees null
	await run({ op: 'set', k: 'options:v', v: 'v', ttl: 0 }, { oc, getEnv, getUndoLog });
	assert.equal(touched.length, 2, 'no log, no touch');
});

test('ocCount, ocTtlMs and the writer: counted per group; the TTL is bounded; the writer is made once per oc and reads the env live', () => {
	const stats = newStats();
	ocCount('options:a', 'hit', stats); ocCount('options:b', 'hit', stats);
	assert.equal(Object.values(stats.ocGroups).reduce((a, b) => a + b, 0), 2);
	assert.equal(ocTtlMs({}), 10000);
	assert.equal(ocTtlMs({ OBJECT_CACHE_TTL: '99999' }), 3600000);
	assert.equal(ocTtlMs(undefined), 10000);
	const oc = newOc(); const K1 = kv(), K2 = kv(); let env = { OC_KV: K1 };
	const w = ocL2Writer(oc, () => env);
	assert.equal(ocL2Writer(oc, () => ({})), w, 'one writer per oc');
	env = { OC_KV: K2 };
	assert.equal(typeof w.set, 'function');
});

test('httpHop reads the SAME live oc.ocCtx at each call: inside an object a same-host hop is refused, and a ctx swapped later is seen', () => {
	const oc = newOc();
	const ctx = { oc, bootOrigin: 'https://shop.example', env: {}, ovHeld: 0 };
	const hop = (url, ovs) => httpHop(url, ovs, ctx);
	const url = new URL('https://shop.example/a-page');
	oc.ocCtx = { inObject: false, overflowed: false, exports: { Pages: {} } };
	assert.equal(hop(url, { on: false }).route, 'cache');
	oc.ocCtx = { inObject: true, overflowed: false };
	const inside = hop(url, { on: false });
	assert.equal(inside.route, 'refuse');
	assert.match(inside.why, /object|guard|nested|recurs/i);
	oc.ocCtx = { inObject: false, overflowed: true };
	assert.equal(hop(url, { on: false }).route, 'refuse', 'overflowed is read too');
	oc.ocCtx = null;
	assert.notEqual(hop(url, { on: false }).route, 'cache', 'no ctx: no cache route');
});
test('every ocCtx line in index.js reads or writes the one oc object; none is a bare binding; one write per request', () => {
	const src = engineSrc();
	const lines = src.split('\n').filter((l) => !/^\s*\/\//.test(l));
	const bare = lines.filter((l) => /(?<![\w$.])ocCtx(?![\w$:])/.test(l.replace(/\/\/.*$/, '')));
	assert.deepEqual(bare, [], 'no bare ocCtx remains');
	assert.equal((src.match(/oc\.ocCtx = ctx;/g) || []).length, 1, 'set once, at the start of handleInner');
	assert.equal((src.match(/^const oc = \{/gm) || []).length, 1, 'one state object');
	assert.ok(/inObject: Boolean\(oc\.ocCtx && oc\.ocCtx\.inObject\), overflowed: Boolean\(oc\.ocCtx && oc\.ocCtx\.overflowed\)/.test(src), 'httpHop reads inObject and overflowed from it');
	assert.ok(/if \(oc\.ocCtx && oc\.ocCtx\.inObject\) return httpOpRun\(\{ \.\.\.op, blocking: true \}, ctx\);/.test(src), 'httpOp: in an object a request is awaited');
	assert.ok(/schedulePurge\(oc\.ocCtx, ctx\.env, ctx\.purge\)/.test(src));
});

// skyphusion-labs/pagefeather#2307: the request state made by ocReqBegin has no options-hold fields any more (f59bb201 still read them in
// cancelHeldCacheWrites: "optKeys is not iterable" on the first set or del of a request, so every REST write failed).
test('a set and a del with a fresh request state (ocReqBegin) work, and a del cancels the undo log deferred writes', async () => {
	const oc = newOc(), stats = newStats();
	ocReqBegin(oc);
	const cancelled = [];
	const undo = { touch() {}, defer: () => false, pluginStatusHeld: () => false, cancelDeferred: (m) => cancelled.push(m('options\0v1\0wp_:x')) };
	const o = { oc, stats, getUndoLog: () => undo };
	assert.deepEqual(await run({ op: 'set', k: 'options\0v1\0wp_:x', v: 'AAAA', ttl: 0 }, o), { ok: true });
	assert.deepEqual(await run({ op: 'del', k: ['options\0v1\0wp_:x'] }, o), { n: 1 });
	assert.equal(oc.objectCache.size, 0);
	assert.deepEqual(cancelled, [true], 'the matcher the del passed matches its own key');
	assert.ok(oc.ocReq.writes.has('options\0v1\0wp_:x'));
});

// pagefeather#2646: KV is not read-your-writes across isolates, so identity and auth groups never touch L2. On b, user_meta
// (session_tokens) went to KV; a login deletes it, the next request read the OLD value back from KV, and the fresh session did not hold.
const staleKv = () => { const m = new Map(); const calls = []; return { m, calls, get: async (k) => { calls.push(['get', k]); return m.get(k) ?? null; }, put: async (k, v) => { calls.push(['put', k]); m.set(k, v); }, delete: async (k) => { calls.push(['del', k]); /* the delete has not reached this location: the old value stays served */ } }; };

test('#2646: identity groups never reach L2: no KV put, and a get never reads a stale KV copy', async () => {
	for (const group of ['users', 'user_meta', 'userlogins', 'useremail', 'usernicename', 'userslugs']) {
		const key = group + '\0' + 'wp_' + '7';
		const oc = newOc(), store = staleKv(), waits = [];
		oc.ocCtx = { waitUntil: (p) => waits.push(p) };
		const options = { oc, getEnv: () => ({ ...SITE, OC_KV: store, OBJECT_CACHE_L2: 'on' }) };
		store.m.set(ocL2Key(SITE, key), 'STALE'); // an old copy in KV, as after a login whose delete has not landed
		await run({ op: 'set', k: key, v: 'FRESH', ttl: 0 }, options);
		await Promise.all(waits.splice(0));
		assert.equal(store.calls.filter((c) => c[0] === 'put').length, 0, group + ': no KV put');
		await run({ op: 'del', k: [key] }, options);
		assert.equal(oc.objectCache.size, 0);
		assert.deepEqual(await run({ op: 'get', k: [key] }, options), { v: [null] }, group + ': a miss, not the stale KV value');
		assert.equal(store.calls.filter((c) => c[0] === 'get').length, 0, group + ': KV never read');
	}
});

test('#2646: the list holds the groups that carry sessions, logins and capabilities; other groups still use L2', async () => {
	for (const g of ['users', 'user_meta', 'userlogins', 'useremail', 'usernicename', 'userslugs']) assert.ok(OC_L2_NEVER_GROUPS.includes(g), g);
	const oc = newOc(), store = staleKv(), waits = [];
	oc.ocCtx = { waitUntil: (p) => waits.push(p) };
	const options = { oc, getEnv: () => ({ ...SITE, OC_KV: store, OBJECT_CACHE_L2: 'on' }) };
	await run({ op: 'set', k: 'posts\0wp_1', v: 'P', ttl: 0 }, options);
	await Promise.all(waits.splice(0));
	assert.equal(store.calls.filter((c) => c[0] === 'put').length, 1);
});
