// node --test runtime/tests/oc-l2-writer.test.mjs (#500)
// The object-cache L2 KV writer against a stand-in KV that answers 429 past 1 write per second per
// key, as KV does. A fake clock; sleep() advances it.
import { engineSrc } from './engine-src.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createL2Writer } from '../oc-l2-writer.mjs';

function rig(opts = {}) {
	let t = 1_000_000;
	const store = new Map();
	const writesAt = new Map(); // key -> last accepted write time
	const log = { puts: 0, ok: 0, r429: 0, dels: 0 };
	const kvPut = async (k, v) => {
		log.puts++;
		if (t - (writesAt.get(k) ?? -Infinity) < 1000) { log.r429++; throw new Error('KV PUT failed: 429 Too Many Requests'); }
		writesAt.set(k, t); store.set(k, v); log.ok++;
	};
	const kvDel = async (k) => { log.dels++; store.delete(k); };
	const clock = { now: () => t, advance: (ms) => { t += ms; } };
	const w = createL2Writer({ put: kvPut, del: kvDel, now: clock.now, sleep: async (ms) => { t += ms; }, ...opts });
	return { w, store, log, clock, kvPut };
}

// `last` is closed over. Record every Map built while the writer is constructed and pick the one
// whose values are { v, t }, so a test can measure what the writer kept.
function rigTracked(opts = {}) {
	const made = [];
	const Orig = globalThis.Map;
	globalThis.Map = class TrackedMap extends Orig {
		constructor(...args) { super(...args); made.push(this); }
	};
	try {
		return { ...rig(opts), maps: made };
	} finally {
		globalThis.Map = Orig;
	}
}
function lastMap(maps) {
	for (const m of maps) {
		for (const val of m.values()) {
			if (val && typeof val === 'object' && 'v' in val && 't' in val && !('ttl' in val)) return m;
		}
	}
	throw new Error('last map not found');
}
function retained(m) {
	let bytes = 0;
	for (const e of m.values()) bytes += e.v.length;
	return { entries: m.size, bytes };
}

test('THE LOAD-RUN CASE: 50 identical sets of one key within a second make ONE put, no 429', async () => {
	const { w, log } = rig({ capPerRequest: 1000 });
	const ps = [];
	for (let i = 0; i < 50; i++) { const p = w.set('oc:terms', 'same', 60); if (p) ps.push(p); }
	await Promise.all(ps);
	assert.equal(log.puts, 1);
	assert.equal(log.r429, 0);
	assert.equal(w.counts.skipped, 49);
});

test('control: a naive write-through (the code before #500) gets 429s from the same stand-in', async () => {
	const { log, kvPut } = rig();
	await Promise.all(Array.from({ length: 50 }, () => kvPut('oc:terms', 'same').catch(() => {})));
	assert.equal(log.r429, 49, 'the stand-in really limits, so the test can see the storm');
});

test('a changed value inside the gap is written once, after the gap, with the LATEST value', async () => {
	const { w, store, log } = rig();
	await w.set('k', 'v1', 60);
	const a = w.set('k', 'v2', 60);
	const b = w.set('k', 'v3', 60); // newer, inside the same gap
	await Promise.all([a, b].filter(Boolean));
	assert.equal(store.get('k'), 'v3', 'KV ends on the newest value, never an older one');
	assert.equal(log.puts, 2);
	assert.equal(log.r429, 0);
	assert.equal(w.counts.coalesced, 2);
});

test('a value read from KV is not written back unchanged; one near KV expiry is refreshed', async () => {
	const { w, log, clock } = rig({ refreshAfterMs: 45000 });
	w.noteRead('k', 'kv');
	assert.equal(w.set('k', 'kv', 60), null);
	assert.equal(log.puts, 0);
	clock.advance(46000);
	await w.set('k', 'kv', 60);
	assert.equal(log.puts, 1, 'after refreshAfterMs the same value is written again, so the KV copy does not expire');
});

test('the per-request cap holds, and a new request starts it again', async () => {
	const { w, log } = rig({ capPerRequest: 3 });
	for (let i = 0; i < 6; i++) await w.set('k' + i, 'v', 60);
	assert.equal(log.puts, 3);
	assert.equal(w.counts.capped, 3);
	w.beginRequest();
	await w.set('k9', 'v', 60);
	assert.equal(log.puts, 4);
});

// pagefeather#4048: a set past the cap is not written, so the older value must leave the store.
const capped = async (opts = {}) => {
	const r = rig({ capPerRequest: 1, ...opts });
	await r.w.set('spent', 'v', 60);
	return r;
};

test('a set past the cap deletes the older value from the store (#4048)', async () => {
	const { w, store, log, clock } = await capped();
	store.set('k', 'OLD');
	await w.set('k', 'NEW', 60);
	assert.equal(store.has('k'), false);
	assert.equal(w.counts.capped, 1);
	assert.equal(w.counts.dropped, 1);
	clock.advance(5000);
	w.beginRequest();
	await w.set('k', 'NEW', 60);
	assert.equal(store.get('k'), 'NEW', 'a dropped key is written again, even with the same value');
	assert.equal(log.r429, 0);
});

test('a capped set deletes nothing when the store did not hold the key (#4048)', async () => {
	const { w, log } = await capped();
	w.noteMiss('absent');
	await w.set('absent', 'v', 60);
	assert.equal(log.dels, 0);
});

// The last value this isolate knows is no proof of what the store holds now.
test('a capped set after a failed PUT of the same value deletes the key (#4048)', async () => {
	const store = new Map([['k', 'OLD']]);
	let t = 1_000_000;
	const w = createL2Writer({ put: async (k) => { if (k === 'k') throw new Error('KV PUT failed: 429 Too Many Requests'); }, del: async (k) => { store.delete(k); }, now: () => t, sleep: async (ms) => { t += ms; }, capPerRequest: 1 });
	await w.set('k', 'NEW', 60);
	t += 3_600_000;
	w.beginRequest();
	await w.set('spent', 'v', 60);
	await w.set('k', 'NEW', 60);
	assert.equal(store.has('k'), false);
});

test('a capped set deletes a key that another instance wrote after this writer did (#4048)', async () => {
	const { w, store, clock } = rig({ capPerRequest: 1 });
	await w.set('k', 'v1', 60);
	store.set('k', 'v2');
	clock.advance(3_600_000);
	w.beginRequest();
	await w.set('spent', 'v', 60);
	await w.set('k', 'v1', 60);
	assert.equal(store.has('k'), false);
});

test('a capped set after a read of another value deletes the key (#4048)', async () => {
	const { w, store, clock } = rig({ capPerRequest: 1 });
	await w.set('k', 'v1', 60);
	store.set('k', 'v2');
	clock.advance(50_000);
	w.beginRequest();
	w.noteRead('k', 'v2');
	await w.set('spent', 'v', 60);
	await w.set('k', 'v1', 60);
	assert.equal(store.has('k'), false);
});

test('a set of an older value after a read of another value is written (#4075)', async () => {
	const { w, store, clock } = rig();
	await w.set('k', 'v1', 60);
	store.set('k', 'v2');
	clock.advance(5000);
	w.noteRead('k', 'v2');
	await w.set('k', 'v1', 60);
	assert.equal(store.get('k'), 'v1');
});

// KV can still answer the value from before this writer's own PUT.
test('a read of another value just after an own write is not taken as stored (#4075)', async () => {
	const { w, log, clock } = rig();
	await w.set('k', 'v1', 60);
	clock.advance(5000);
	await w.set('k', 'v2', 60);
	clock.advance(5000);
	w.noteRead('k', 'v1');
	await w.set('k', 'v1', 60);
	assert.equal(log.puts, 3);
});

test('a second late read just after an own write is not taken as stored either (#4075)', async () => {
	const { w, log, clock } = rig();
	await w.set('k', 'v1', 60);
	clock.advance(5000);
	await w.set('k', 'v2', 60);
	clock.advance(5000);
	w.noteRead('k', 'v1');
	w.noteRead('k', 'v1');
	await w.set('k', 'v1', 60);
	assert.equal(log.puts, 3);
});

test('a read of another value long after an own write is taken as stored (#4075)', async () => {
	const { w, clock } = rig();
	await w.set('k', 'v1', 60);
	clock.advance(120_000);
	w.noteRead('k', 'v2');
	assert.equal(w.set('k', 'v2', 60), null);
});

test('after a failed PUT the same value is written again (#4075)', async () => {
	let t = 1_000_000, fail = true, puts = 0;
	const w = createL2Writer({ put: async () => { puts++; if (fail) throw new Error('KV PUT failed'); }, del: async () => {}, now: () => t, sleep: async (ms) => { t += ms; } });
	await w.set('k', 'v', 60);
	fail = false;
	t += 5000;
	await w.set('k', 'v', 60);
	assert.equal(puts, 2);
});

test('a failed PUT does not forget a newer value of the key (#4075)', async () => {
	let t = 1_000_000, puts = 0, refuse;
	const w = createL2Writer({ put: () => (++puts === 1 ? new Promise((ok, no) => { refuse = no; }) : Promise.resolve()), del: async () => {}, now: () => t, sleep: async (ms) => { t += ms; } });
	const first = w.set('k', 'v1', 60);
	t += 5000;
	await w.set('k', 'v2', 60);
	refuse(new Error('KV PUT failed'));
	await first;
	assert.equal(w.set('k', 'v2', 60), null);
	assert.equal(puts, 2);
});

test('a value read after a miss ends the miss: a capped set deletes (#4048)', async () => {
	const { w, store } = await capped();
	w.noteMiss('k');
	store.set('k', 'OLD');
	w.noteRead('k', 'OLD');
	await w.set('k', 'NEW', 60);
	assert.equal(store.has('k'), false);
});

test('capped sets of a key that waits for its delete use the drop limit once (#4073)', async () => {
	const open = [];
	let asked = 0;
	const { w, log } = rig({ capPerRequest: 1, maxDrops: () => 3, overflow: () => { asked++; return Promise.resolve(true); }, sleep: () => new Promise((ok) => open.push(ok)) });
	await w.set('k', 'v0', 60);
	const sets = [];
	for (let i = 1; i <= 10; i++) sets.push(w.set('k', 'v' + i, 60));
	assert.equal(asked, 0);
	assert.equal(w.counts.dropped, 1);
	for (const ok of open.splice(0)) ok();
	await Promise.all(sets);
	assert.equal(log.dels, 1);
});

test('a miss does not count after this writer wrote the key, or in the next request (#4048)', async () => {
	const { w, store, log, clock } = rig({ capPerRequest: 1 });
	w.noteMiss('k');
	await w.set('k', 'OLD', 60);
	clock.advance(5000);
	await w.set('k', 'NEW', 60);
	assert.equal(store.has('k'), false, 'written after the miss, so the store held it');
	w.noteMiss('later');
	w.beginRequest();
	await w.set('spent', 'v', 60);
	const before = log.dels;
	await w.set('later', 'v', 60);
	assert.equal(log.dels, before + 1, 'a miss of an earlier request proves nothing now');
});

test('a capped set after a write within the gap deletes when the gap ends, never before (#4048)', async () => {
	const { w, store, log, clock } = rig({ capPerRequest: 1 });
	await w.set('k', 'OLD', 60);
	const t0 = clock.now();
	await w.set('k', 'NEW', 60);
	assert.equal(store.has('k'), false);
	assert.ok(clock.now() - t0 >= 1000, 'KV takes one write per second for a key, a delete too');
	assert.equal(log.r429, 0);
});

test('a capped set replaces a value that waits for the gap: the waiting value is never written (#4048)', async () => {
	const open = [];
	const { w, store, log } = rig({ capPerRequest: 2, sleep: () => new Promise((ok) => open.push(ok)) });
	await w.set('k', 'FIRST', 60);
	const waiting = w.set('k', 'WAITING', 60);
	await w.set('spent', 'v', 60);
	assert.equal(w.set('k', 'NEWEST', 60), null, 'the scheduled run takes the delete');
	for (const ok of open.splice(0)) ok();
	await waiting;
	assert.equal(store.has('k'), false);
	assert.equal(log.puts, 2);
});

test('past the drop limit the writer asks once for the whole store to be left, then deletes no more (#4048)', async () => {
	let asked = 0;
	const { w, log } = await capped({ maxDrops: () => 3, overflow: () => { asked++; return Promise.resolve(true); } });
	for (let i = 0; i < 10; i++) await w.set('k' + i, 'v', 60);
	assert.equal(log.dels, 3);
	assert.equal(asked, 1);
	w.beginRequest();
	await w.set('spent2', 'v', 60);
	await w.set('k0', 'w', 60);
	assert.equal(log.dels, 4, 'the next request has its own limit');
});

test('past the drop limit with no way to leave the store, every key is still deleted (#4048)', async () => {
	const { w, log } = await capped({ maxDrops: () => 3, overflow: () => null });
	for (let i = 0; i < 10; i++) await w.set('k' + i, 'v', 60);
	assert.equal(log.dels, 10);
});

test('the cap does not include writes that wait for the gap: each is written once, with the newest value (#4064)', async () => {
	const open = [];
	const { w, store, log, clock } = rig({ sleep: () => new Promise((ok) => open.push(ok)) });
	for (let i = 0; i < 300; i++) { w.beginRequest(); await w.set(`k${i}`, 'OLD', 60); }
	w.beginRequest();
	const waits = [];
	for (let i = 0; i < 300; i++) waits.push(w.set(`k${i}`, 'MIDDLE', 60), w.set(`k${i}`, 'NEW', 60));
	for (let i = 0; i < 32; i++) await w.set(`spent${i}`, 'v', 60); // the request reaches its cap while they wait
	assert.equal(w.counts.capped, 0, 'all 32 were written');
	await w.set('over', 'v', 60);
	assert.equal(w.counts.capped, 1, 'the cap is reached: the next write is capped');
	clock.advance(1000);
	for (const ok of open.splice(0)) ok();
	await Promise.all(waits);
	assert.equal(w.counts.capped, 1, 'no waiting write was capped');
	assert.equal(log.puts, 632);
	for (let i = 0; i < 300; i++) assert.equal(store.get(`k${i}`), 'NEW', `k${i}`);
});

test('a delete always goes through, and cancels a pending write of the same key', async () => {
	const { w, store, log } = rig();
	await w.set('k', 'v1', 60);
	const pend = w.set('k', 'v2', 60); // inside the gap: pending
	await w.del('k');
	await pend;
	assert.equal(log.dels, 1);
	assert.equal(store.has('k'), false, 'the deleted key is not written back by the pending write');
});

test('a 429 is counted, not thrown (no unhandled rejection)', async () => {
	let t = 0;
	const w = createL2Writer({ put: async () => { throw new Error('KV PUT failed: 429 Too Many Requests'); }, del: async () => {}, now: () => t, sleep: async (ms) => { t += ms; } });
	await w.set('k', 'v', 60);
	assert.equal(w.counts.throttled, 1);
	assert.equal(w.counts.failed, 0);
});

const src = engineSrc();
test('index.js: every KV put and delete goes through the writer; reads are noted; the cap resets per request', () => {
	assert.ok(!/OC_KV\.put\(ocL2Key/.test(src), 'no direct KV put is left in objectCacheOp');
	assert.ok(!/waitUntil\(ENV\.OC_KV\.delete\(/.test(src), 'no direct KV delete is left');
	// #352: the set still goes through the writer, inside doSet, which a request frame holds until it is kept.
	assert.match(src, /const doSet = \(\) => \{\s*if \(req0 && req0\.poisoned\) return;\s*try \{\s*const write = ocL2Writer\(oc, getEnv\)\.set\(kvKey, value, ttl\);\s*if \(write\) ocHold\(oc, write\);/);
	// #954: an options set during a plugin hold is deferred until the request end.
	assert.match(src, /const hold = !!\(undo && undo\.pluginStatusHeld\(\) && ocGroupOf\(key\) === 'options'\);\s*if \(!\(undo && undo\.defer\(doSet, hold, key\)\)\) doSet\(\);/);
	assert.match(src, /ocL2Writer\(oc, getEnv\)\.noteRead\(l2key, kv\);/);
	assert.match(src, /const l2key = await ocL2KeyNow\(oc, env0, k\); if \(l2key !== null\) \{ try \{ ocHold\(oc, ocL2Writer\(oc, getEnv\)\.del\(l2key\)\)/);
	assert.match(src, /if \(oc\.ocL2W\) oc\.ocL2W\.beginRequest\(\);/);
	assert.match(src, /l2w: \{ \.\.\.oc\.ocL2W\.counts \}/);
});

// #711. Each options-version bump is a new salted key (object-cache-js.php pkey). The per-request
// PUT cap is raised so this measures `last`, which beginRequest does not clear. The cap the writer
// must keep: 1024 entries and 2 MiB of values. An uncapped `last` fails both.
const LAST_ENTRIES = 1024;
const LAST_BYTES = 2 * 1024 * 1024;
test('#711: N version bumps (distinct keys) leave last bounded by entries and by value bytes', async () => {
	const N = 3000;
	const fat = 'x'.repeat(4096);
	const { w, maps } = rigTracked({ capPerRequest: N + 10 });
	for (let i = 0; i < N; i++) await w.set('oc:options%00v' + i + '%001alloptions', fat, 60);
	const r = retained(lastMap(maps));
	assert.ok(r.entries <= LAST_ENTRIES && r.bytes <= LAST_BYTES,
		`last retained ${r.entries} entries and ${r.bytes} bytes after ${N} distinct keys; cap is ${LAST_ENTRIES} entries and ${LAST_BYTES} bytes`);
	// The key just written is the newest, so the same value is still skipped (#500).
	assert.equal(w.set('oc:options%00v' + (N - 1) + '%001alloptions', fat, 60), null);
	assert.equal(w.counts.skipped, 1);
});

test('#500: a write of the same value as last time is still skipped', async () => {
	const { w, log } = rig();
	const key = 'oc:options%00v3%001alloptions';
	await w.set(key, 'same-value', 60);
	assert.equal(w.set(key, 'same-value', 60), null);
	assert.equal(log.puts, 1);
	assert.equal(w.counts.skipped, 1);
	await w.set(key, 'other-value', 60);
	assert.equal(log.puts, 2, 'a different value is still written');
	assert.equal(w.counts.skipped, 1);
});
