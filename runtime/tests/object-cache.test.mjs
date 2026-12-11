// The object cache, run as code (#2011, #1320). runtime/index.js cannot be imported under node (it loads php-wasm), so the
// object-cache source tests could only read the text. The code now lives in runtime/index/object-cache.mjs, which node can
// import. This file calls every export with a fake oc state object, fake env (KV) and fake undo log, and pins the
// ocCtx wiring: httpHop reads ocCtx for the self-fetch recursion guard (ernst's review of #2011).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engineSrc } from './engine-src.mjs';
import { OBJECT_CACHE_BYTES, objectCacheClear, ocReqBegin, ocReqForget, objectCacheDrop, ocCount, ocL2Writer, ocL2On, ocTtlMs, ocStore, objectCacheOp } from '../index/object-cache.mjs';
import { httpHop } from '../index/http-op.mjs';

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
	const on = { OC_KV: K, OBJECT_CACHE_L2: 'on' };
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
	assert.equal(ocL2On({ OBJECT_CACHE_L2: 'on' }), false, 'on without the binding');
	assert.equal(ocL2On(on), true);
});

test('an L2 get hit warms L1 and counts; the env is read through the accessor at the point of use', async () => {
	const oc = newOc(), stats = newStats(); const K = kv();
	const env = { OC_KV: K, OBJECT_CACHE_L2: 'on' };
	await run({ op: 'set', k: 'options:y', v: 'VV', ttl: 120 }, { oc: Object.assign(newOc(), { ocCtx: { waitUntil: () => {} } }), getEnv: () => env });
	for (const [k, v] of [...K.m]) K.m.set(k, v);
	// seed KV directly under the writer's key, then read it from a cold oc
	const { ocKvKey } = await import('../index/pure.mjs');
	K.m.set(ocKvKey('options:z'), 'ZZ');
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
	const getEnv = () => ({ OC_KV: kv(), OBJECT_CACHE_L2: 'on' });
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

test('#2159 F5: a seqlock key for a group this run wrote is not stored (L1 or L2); other keys, other groups and a run that wrote nothing are', async () => {
	const oc = newOc();
	const wrote = new Set(['posts']);
	oc.seqWrote = (g) => wrote.has(g);
	const store = kv();
	const o = { oc, getEnv: () => ({ OBJECT_CACHE_L2: 'on', OC_KV: store }) };
	const r = await run({ op: 'set', k: 'posts\0s42\0wp_:5', v: 'AAAA', ttl: 10 }, o);
	assert.equal(r.ok, true);
	assert.equal(oc.objectCache.size, 0, 'not in L1');
	assert.equal(store.calls.length, 0, 'not in L2');
	await run({ op: 'set', k: 'post_meta\0s42\0wp_:5', v: 'BBBB', ttl: 10 }, o); // a group this run did not write
	await run({ op: 'set', k: 'options\0v42\0wp_:alloptions', v: 'CCCC', ttl: 0 }, o); // not a seqlock key
	await run({ op: 'set', k: 'posts\0wp_:5', v: 'DDDD', ttl: 10 }, o); // an unsalted key
	assert.deepEqual([...oc.objectCache.keys()].sort(), ['options\0v42\0wp_:alloptions', 'post_meta\0s42\0wp_:5', 'posts\0wp_:5']);
	const oc2 = newOc(); // no seqWrote at all (the flag off, or a fixture): stored as before
	await run({ op: 'set', k: 'posts\0s42\0wp_:5', v: 'AAAA', ttl: 10 }, { oc: oc2 });
	assert.equal(oc2.objectCache.size, 1);
});

// ---- #2200: options through the seqlock (O4, O5, O8 of TM-BQ1211-ERNST) ---------------------------------------------------------------
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { ocReqSettle } from '../index/object-cache.mjs';
import { SEQ_KEY_MAX_TTL_S, seqTtlS, isSeqKey, l1ExpFor } from '../oc-l1.mjs';

const HERE_OC = path.dirname(fileURLToPath(import.meta.url));
const RUNTIME = path.join(HERE_OC, '..');
// A mutant of one runtime module, imported from a temp dir with its relative imports made absolute.
async function mutantOf(rel, name, from, to) {
	const file = path.join(RUNTIME, rel);
	const src = fs.readFileSync(file, 'utf8');
	assert.ok(src.includes(from), `mutant ${name}: the text to change is in ${rel}`);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-mutant-'));
	try {
		const base = pathToFileURL(path.dirname(file)).href;
		const body = src.replace(from, to).replace(/from '(\.\.?\/[^']+)'/g, (_m, p) => `from '${new URL(p, base + '/').href}'`);
		const f = path.join(dir, `${name}.mjs`);
		fs.writeFileSync(f, body);
		return await import(pathToFileURL(f).href + `?m=${Date.now()}${Math.random()}`);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}
const OPT_K = 'options\0s7\0wp_:alloptions';
const b64 = (s) => Buffer.from(s).toString('base64');
const l2env = (store) => () => ({ OBJECT_CACHE_L2: 'on', OC_KV: store });
function runCtx() { const waits = []; return { waits, ctx: { waitUntil: (p) => waits.push(p) } }; }

test('O5: every seqlock key has a hard time bound: a caller expiry or OBJECT_CACHE_TTL above it does not pass it (L1, KV and the KV hit)', async () => {
	assert.equal(SEQ_KEY_MAX_TTL_S, 10);
	assert.deepEqual([0, -5, NaN, undefined, 3600, 11, 10, 9, 1].map(seqTtlS), [10, 10, 10, 10, 10, 10, 10, 9, 1]);
	assert.equal(isSeqKey('posts\0s5\0k'), true);
	assert.equal(isSeqKey('options\0v5\0k'), false);
	assert.equal(l1ExpFor('posts\0s5\0k', 1000, 3600000), 11000, 'OBJECT_CACHE_TTL=3600 does not pass it on a KV hit');
	assert.equal(l1ExpFor('theme_json\0k', 1000, 3600000), 3601000, 'another key keeps its TTL');
	for (const g of ['posts', 'post_meta']) {
		const oc = newOc(); const store = kv(); const { ctx } = runCtx(); oc.ocCtx = ctx;
		const o = { oc, getEnv: l2env(store) };
		const t0 = Date.now();
		await run({ op: 'set', k: `${g}\0s7\0wp_:5`, v: 'AAAA', ttl: 3600 }, o);
		const e = oc.objectCache.get(`${g}\0s7\0wp_:5`);
		assert.ok(e.exp > 0 && e.exp - t0 <= 10000 + 50, `${g}: L1 expiry ${e.exp - t0} ms`);
		assert.deepEqual(store.calls[0].slice(0, 1), ['put']);
		assert.equal(store.calls[0][2].expirationTtl, 60, `${g}: KV keeps a key 60 s at least: that is its bound`);
		await run({ op: 'set', k: `${g}\0s7\0wp_:6`, v: 'BBBB', ttl: 0 }, o);
		const e0 = oc.objectCache.get(`${g}\0s7\0wp_:6`);
		assert.ok(e0.exp > 0 && e0.exp - t0 <= 10000 + 50, `${g}: no expiry from the caller is still the bound, not forever`);
	}
	const oc = newOc(); const store = kv(); store.m.set('oc:' + encodeURIComponent('posts\0s7\0wp_:9'), 'KKKK');
	const t1 = Date.now();
	await run({ op: 'get', k: ['posts\0s7\0wp_:9'] }, { oc, getEnv: () => ({ OBJECT_CACHE_L2: 'on', OC_KV: store, OBJECT_CACHE_TTL: '3600' }) });
	assert.ok(oc.objectCache.get('posts\0s7\0wp_:9').exp - t1 <= 10000 + 50, 'a KV hit is held in L1 at most 10 s whatever OBJECT_CACHE_TTL says');
	const oc2 = newOc();
	await run({ op: 'set', k: 'theme_json\0k', v: 'T', ttl: 3600 }, { oc: oc2 });
	assert.ok(oc2.objectCache.get('theme_json\0k').exp - Date.now() > 3000000, 'a key that is not under the signal keeps its expiry');
});
test('O5 mutants: no clamp in the set op, no clamp in the L1 expiry of a KV hit: each RED', async () => {
	const M = await mutantOf('index/object-cache.mjs', 'no-clamp', 'const ttlS = seqKey ? seqTtlS(op.ttl) : op.ttl;', 'const ttlS = op.ttl;');
	const oc = newOc(); const t0 = Date.now();
	await M.objectCacheOp({ op: 'set', k: 'posts\0s7\0wp_:5', v: 'AAAA', ttl: 3600 }, () => ({}), oc, newStats(), () => null, 'iso1');
	assert.ok(oc.objectCache.get('posts\0s7\0wp_:5').exp - t0 > 10000 + 50, 'the mutant keeps a caller expiry of an hour: the assertion in the test above is RED on it');
	const L = await mutantOf('oc-l1.mjs', 'no-l1-clamp', 'now + (isSeqKey(key) ? Math.min(shortMs, SEQ_KEY_MAX_TTL_S * 1000) : shortMs)', 'now + shortMs');
	assert.equal(L.l1ExpFor('posts\0s5\0k', 1000, 3600000), 3601000, 'the mutant: RED above');
});

test('O4: an options key under the seqlock is held out of KV until the run ends; a clean run sends it, a run that saw a failed statement sends nothing, drops its L1 copy and moves the version once', async () => {
	for (const clean of [true, false]) {
		const oc = newOc(); const store = kv(); const { ctx, waits } = runCtx(); oc.ocCtx = ctx;
		const poisons = [];
		oc.seqPoison = (g) => { poisons.push(g); return true; };
		ocReqBegin(oc);
		const r = oc.ocReq;
		const o = { oc, getEnv: l2env(store) };
		// WordPress caches an EMPTY alloptions when its read fails: a:0:{}
		await run({ op: 'set', k: OPT_K, v: b64('a:0:{}'), ttl: 0 }, o);
		await run({ op: 'set', k: 'options\0s7\0wp_:blogname', v: b64('s:1:"x";'), ttl: 0 }, o);
		assert.equal(store.calls.length, 0, 'held: nothing in KV while the run goes on');
		assert.equal(oc.objectCache.has(OPT_K), true, 'in L1 for the rest of the run');
		const lines = [];
		const res = ocReqSettle(oc, r, !clean, (x) => lines.push(JSON.stringify(x)));
		await Promise.all(waits);
		if (clean) {
			assert.deepEqual(res, { sent: 2, dropped: 0 });
			assert.equal(store.calls.filter((c) => c[0] === 'put').length, 2);
			assert.deepEqual(poisons, []);
			assert.equal(oc.objectCache.has(OPT_K), true);
			assert.deepEqual(lines, []);
		} else {
			assert.deepEqual(res, { sent: 0, dropped: 2 });
			assert.equal(store.calls.length, 0, 'a failed alloptions read: the empty array never reaches KV');
			assert.equal(oc.objectCache.has(OPT_K), false, 'and not L1 either');
			assert.deepEqual(poisons, ['options'], 'one version-only bump request, for the group');
			assert.equal(lines.length, 1);
		}
		assert.deepEqual(ocReqSettle(oc, r, !clean), { sent: 0, dropped: 0 }, 'settled once: a second call does nothing');
	}
});
test('O4: a request that ocReqForget already poisoned is poisoned at the settle too; posts and post_meta keys keep their immediate KV write; no request record, or one that has ended, stores no options', async () => {
	const oc = newOc(); const store = kv(); const { ctx, waits } = runCtx(); oc.ocCtx = ctx;
	const poisons = []; oc.seqPoison = (g) => { poisons.push(g); return true; };
	ocReqBegin(oc);
	const o = { oc, getEnv: l2env(store) };
	await run({ op: 'set', k: OPT_K, v: b64('a:0:{}'), ttl: 0 }, o);
	await run({ op: 'set', k: 'posts\0s7\0wp_:5', v: 'AAAA', ttl: 0 }, o);
	assert.equal(store.calls.filter((c) => c[0] === 'put').length, 1, 'posts: sent at once, as before');
	ocReqForget(oc, o.getEnv);
	ocReqSettle(oc, oc.ocReq, false, () => {});
	assert.deepEqual(poisons, ['options']);
	assert.equal(store.calls.filter((c) => c[0] === 'put').length, 1);
	const r2 = await run({ op: 'set', k: OPT_K, v: b64('a:0:{}'), ttl: 0 }, o); // the request has ended
	assert.deepEqual(r2, { ok: true, skipped: 'no-run' });
	const oc3 = newOc(); // a cron leg or a run outside handleInner: no record
	const r3 = await run({ op: 'set', k: OPT_K, v: b64('a:0:{}'), ttl: 0 }, { oc: oc3, getEnv: l2env(kv()) });
	assert.deepEqual(r3, { ok: true, skipped: 'no-run' });
	assert.equal(oc3.objectCache.size, 0);
	assert.deepEqual(ocReqSettle(oc3, null, true), { sent: 0, dropped: 0 });
});
test('T3: a seqlock options key set then deleted in one run is not written to KV by the settle; a key set after the delete is', async () => {
	const go = async (mod) => {
		const oc = newOc(); const store = kv(); const { ctx, waits } = runCtx(); oc.ocCtx = ctx;
		mod.ocReqBegin(oc);
		const o = (op) => mod.objectCacheOp(op, l2env(store), oc, newStats(), () => null, 'iso1');
		await o({ op: 'set', k: OPT_K, v: b64('OLD'), ttl: 0 });
		await o({ op: 'del', k: [OPT_K] });
		const other = 'options\0s7\0wp_:blogname';
		await o({ op: 'set', k: other, v: b64('NEW'), ttl: 0 });
		mod.ocReqSettle(oc, oc.ocReq, false, () => {});
		await Promise.all(waits);
		return store.calls.filter((c) => c[0] === 'put').map((c) => c[1]);
	};
	const real = await go({ ocReqBegin, ocReqSettle, objectCacheOp });
	assert.equal(real.length, 1, 'only the key that was not deleted reaches KV');
	assert.ok(!real.some((k) => k.includes('alloptions')), 'the deleted key is never put after its del');
	const M = await mutantOf('index/object-cache.mjs', 'del-keeps-held', 'cancelHeldCacheWrites(oc, getUndoLog(), (key) => keys.has(key));', '');
	assert.equal((await go(M)).length, 2, 'mutant: the settle writes the deleted key back: the assertions above are RED on it');
});
for (const operation of ['del', 'flush', 'flush_group']) {
	for (const key of ['options\0s7\0wp_:alloptions', 'posts\0s7\0wp_:5', 'posts\0wp_:5']) {
		test(`#2263: ${operation} cancels the held KV write for ${JSON.stringify(key)}`, async () => {
			const oc = newOc();
			const store = kv();
			const { ctx, waits } = runCtx();
			oc.ocCtx = ctx;
			ocReqBegin(oc);
			let pending = [];
			const undo = {
				touch() {},
				pluginStatusHeld: () => false,
				defer(fn, hold, k) { pending.push({ fn, k }); return true; },
				cancelDeferred(matches) { pending = pending.filter(({ k }) => !matches(k)); },
			};
			const o = { oc, getEnv: l2env(store), getUndoLog: () => undo };
			const other = 'theme_json\0wp_:other';
			await run({ op: 'set', k: key, v: b64('OLD'), ttl: 0 }, o);
			await run({ op: 'set', k: other, v: b64('OTHER'), ttl: 0 }, o);
			assert.deepEqual(store.calls, [], 'both sets wait for the run to finish');
			await run({ op: operation, k: [key], g: key.split('\0')[0] + '\0' }, o);
			ocReqSettle(oc, oc.ocReq, false, () => {});
			for (const { fn } of pending) fn();
			await Promise.all(waits);
			const puts = store.calls.filter(([op]) => op === 'put').map(([, k]) => k);
			assert.deepEqual(puts, operation === 'flush' ? [] : ['oc:' + encodeURIComponent(other)]);
		});
	}
}

test('O4 mutants: the KV write is sent at once; a failed run is treated as clean; the failed branch moves no version: each RED', async () => {
	const failedRun = async (mod) => {
		const oc = newOc(); const store = kv(); const { ctx, waits } = runCtx(); oc.ocCtx = ctx;
		const poisons = []; oc.seqPoison = (g) => { poisons.push(g); return true; };
		mod.ocReqBegin(oc);
		await mod.objectCacheOp({ op: 'set', k: OPT_K, v: b64('a:0:{}'), ttl: 0 }, l2env(store), oc, newStats(), () => null, 'iso1');
		mod.ocReqSettle(oc, oc.ocReq, true, () => {});
		await Promise.all(waits);
		return { puts: store.calls.filter((c) => c[0] === 'put').length, poisons, l1: oc.objectCache.has(OPT_K) };
	};
	const real = await failedRun({ ocReqBegin, ocReqSettle, objectCacheOp });
	assert.deepEqual(real, { puts: 0, poisons: ['options'], l1: false });
	const sendNow = await mutantOf('index/object-cache.mjs', 'send-now', 'if (seqOptions) req0.held.set(key, doSet);', 'if (false) req0.held.set(key, doSet);');
	assert.equal((await failedRun(sendNow)).puts, 1, 'mutant: the empty alloptions reaches KV');
	const cleanAlways = await mutantOf('index/object-cache.mjs', 'failed-is-clean', 'if (failed || r.poisoned) {', 'if (r.poisoned) {');
	assert.notDeepEqual(await failedRun(cleanAlways), real, 'mutant: a failed run sends its sets');
	const noBump = await mutantOf('index/object-cache.mjs', 'no-version-move', "if (typeof oc.seqPoison === 'function') oc.seqPoison('options');", '');
	assert.deepEqual((await failedRun(noBump)).poisons, [], 'mutant: the version does not move');
	const keepL1 = await mutantOf('index/object-cache.mjs', 'keep-l1', 'for (const k of r.optKeys) objectCacheDrop(k, oc);', '');
	assert.equal((await failedRun(keepL1)).l1, true, 'mutant: the poisoned value stays in L1');
});
test('O8: no option value, no key and no KV value in a log line, in the stats or in the counters: names and counts only', async () => {
	const SECRET = 'PAYMENT-SECRET-4242';
	const oc = newOc(); const store = kv(); const { ctx, waits } = runCtx(); oc.ocCtx = ctx; oc.seqPoison = () => true;
	const stats = newStats();
	ocReqBegin(oc);
	const o = { oc, stats, getEnv: l2env(store) };
	await run({ op: 'set', k: OPT_K, v: b64(`a:1:{s:3:"key";s:${SECRET.length}:"${SECRET}";}`), ttl: 0 }, o);
	await run({ op: 'get', k: [OPT_K] }, o);
	const [res, printed] = await quiet(async () => ocReqSettle(oc, oc.ocReq, true));
	await Promise.all(waits);
	const all = [JSON.stringify(res), JSON.stringify(stats), printed.join('\n')].join('\n');
	assert.ok(!all.includes(SECRET) && !all.includes(b64(SECRET).slice(0, 12)) && !all.includes('alloptions') && !all.includes('wp_:'), all);
	assert.match(printed.join('\n'), /"n":1/, 'it says how many, not which');
	assert.ok(Object.keys(stats.ocGroups).every((k) => /^[a-z_]+\.(get|hit|miss|set|del|l2hit|l2miss)$/.test(k)), 'the counters are keyed by group name only');
	const M = await mutantOf('index/object-cache.mjs', 'log-the-key', "n: dropped }); // a count: never a key, never a value (O8)", "n: dropped, k: [...r.optKeys] }); // a count");
	const oc2 = newOc(); oc2.seqPoison = () => true; ocReqBegin(oc2); oc2.ocCtx = { waitUntil() {} };
	await M.objectCacheOp({ op: 'set', k: OPT_K, v: b64('x'), ttl: 0 }, l2env(kv()), (M.ocReqBegin(oc2), oc2), newStats(), () => null, 'iso1');
	const lines = []; M.ocReqSettle(oc2, oc2.ocReq, true, (x) => lines.push(JSON.stringify(x)));
	assert.ok(lines.join('').includes('alloptions'), 'the mutant puts a key in the line: the assertion above is RED on it');
});
test('O4/O5 wiring: index.js settles THIS request before the database handler end(), and again, as failed, in the catch; the define is what the seqlock module says', () => {
	const src = engineSrc();
	const i = src.indexOf('ocReqSettle(oc, ocR, delta().failures.length > 0);');
	const j = src.indexOf('if (dbHandler) (ctx ? ctx.waitUntil(dbHandler.end()) : dbHandler.end());');
	assert.ok(i > 0 && j > i, 'the settle comes first: end() is where a poisoned run version-only bump is sent');
	assert.match(src, /const ocR = oc\.ocReq;/);
	assert.match(src, /ocReqSettle\(oc, oc\.ocReq, true\); \/\/ #2200 \(O4\)/);
	assert.match(src, /seqPoison: \(g\) => Boolean\(dbHandler && typeof dbHandler\.poison === 'function' && dbHandler\.poison\(g\)\)/);
});
