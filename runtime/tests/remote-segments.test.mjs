// node --test runtime/tests/remote-segments.test.mjs   (#582 E2)
// A split lazy-body .bin served from head, hot and cold ranges, through the real createRemotePacks (the length and
// SHA-256 check of every pack, the held budget, the fetch cap), with synthetic packs. The cases that matter:
//  - joined, the ranges are the file; a read of a cold range with no cold pack fails with EIO, never zeros;
//  - the refetch loop that failed pfbwk (2026-11-29) is gone: a script's hot entry is copied out of its boot pack when
//    it opens, so its first call, long after the pack was evicted, fetches nothing;
//  - ITEM 4 for the cold path: one changed byte in a cold pack fails the read, the pack is not held and not marked
//    failed, and the next call fetches it again; a transient cold fetch failure is retried and never kept as failed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRemotePacks, createFetchBudget } from '../remote-packs.mjs';
import { createSegFile, splitUnitIni, readAheadDefault, planAheadDefault, holdDefault } from '../remote-segments.mjs';

const sha = (b) => createHash('sha256').update(b).digest('hex');
// The files: 4 bytes of a letter per range, so a wrong range shows at once.
const mk = (len, ch) => new Uint8Array(len).fill(ch.charCodeAt(0));
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let at = 0; for (const x of a) { o.set(x, at); at += x.length; } return o; };
// file layout: head [0,20) 'H', hot [20,30) 'h', cold [30,60) 'c', head [60,70) 'T' (the string section)
function file(i) {
	const c = String.fromCharCode(0x41 + i);
	return { whole: cat(mk(20, 'H'), mk(10, 'h'), mk(30, c.toLowerCase()), mk(10, 'T')), head: cat(mk(20, 'H'), mk(10, 'T')), hot: mk(10, 'h'), cold: mk(30, c.toLowerCase()), seg: { h: [0, 20, 60, 10], t: [20, 10], c: [null, [30, 30]] } };
}
// A pack is a JSON object {entryName: [bytes]}; parse() turns it into entries with data() and raw().
const enc = (o) => new TextEncoder().encode(JSON.stringify(Object.fromEntries(Object.entries(o).map(([k, v]) => [k, [...v]]))));
const parse = (b) => Object.entries(JSON.parse(new TextDecoder().decode(b))).map(([name, arr]) => {
	const bytes = new Uint8Array(arr);
	return { name, data: () => bytes, raw() { const copy = bytes.slice(); return { data: () => copy }; } };
});

// 6 scripts: boot packs 0..2 (two scripts each), cold packs 3..5 (two cold entries each).
function setup({ budget = null, holdBytes = 1, ahead = 0, bad = {} } = {}) {
	const names = [0, 1, 2, 3, 4, 5].map((i) => 'f' + i + '.php.bin');
	const F = names.map((_, i) => file(i));
	const packs = [], raw = [];
	for (let p = 0; p < 3; p++) raw.push(enc({ [names[2 * p]]: F[2 * p].head, [names[2 * p] + '#h']: F[2 * p].hot, [names[2 * p + 1]]: F[2 * p + 1].head, [names[2 * p + 1] + '#h']: F[2 * p + 1].hot }));
	for (let p = 0; p < 3; p++) raw.push(enc({ [names[2 * p] + '#c']: F[2 * p].cold, [names[2 * p + 1] + '#c']: F[2 * p + 1].cold }));
	raw.forEach((b, i) => packs.push({ name: (i < 3 ? 'oc-' : 'ocold-') + i + '.zip', bytes: b.length, sha256: sha(b), ...(i >= 3 ? { cold: true } : {}) }));
	const files = {};
	names.forEach((n, i) => { files[n] = [Math.floor(i / 2), 70, { h: F[i].seg.h, t: F[i].seg.t, c: [3 + Math.floor(i / 2), F[i].seg.c[1]] }]; });
	const fetched = [];
	const failOnce = new Set(bad.failOnce || []);
	const stats = {};
	const r = createRemotePacks({
		index: { id: 't', packs, files }, parse, stats, cap: 64, holdBytes, ahead, budget, limit: 'soft',
		fetchPack: async (name) => {
			fetched.push(name);
			if (failOnce.has(name)) { failOnce.delete(name); throw new Error(name + ' answered 503'); }
			const i = packs.findIndex((p) => p.name === name);
			const b = raw[i].slice();
			if (bad.flip && bad.flip.includes(name) && !(bad.flipOnce && fetched.filter((x) => x === name).length > 1)) b[10] ^= 1;
			return b;
		},
	});
	const nodes = names.map((n, i) => createSegFile({ name: n, size: 70, seg: files[n][2], packs: r, noteInflated: () => {} }));
	return { r, F, names, nodes, fetched, stats };
}
const buf = () => new Uint8Array(70);
async function openFile(s, i) { const p = s.r.open(s.names[i]); if (p) await p; s.nodes[i].grab(); }

test('the ranges tile the file: a bad index fails at mount', () => {
	assert.throws(() => createSegFile({ name: 'x', size: 70, seg: { h: [0, 20], t: [25, 5], c: [0, [30, 40]] }, packs: {} }), /tile/);
	assert.throws(() => createSegFile({ name: 'x', size: 80, seg: { h: [0, 20, 60, 10], t: [20, 10], c: [0, [30, 30]] }, packs: {} }), /cover/);
});

test('joined, the head, hot and cold ranges are the file, read in pieces and in one', async () => {
	const s = setup();
	await openFile(s, 0);
	assert.ok(s.nodes[0].needsCold(0, 70), 'a read that reaches the cold range needs the cold pack');
	assert.ok(!s.nodes[0].needsCold(0, 30), 'a read of the head and the hot range does not');
	const b = buf();
	assert.equal(s.nodes[0].read(b, 0, 30, 0), 30);
	assert.deepEqual(b.subarray(0, 30), s.F[0].whole.subarray(0, 30));
	const c = s.r.openCold(s.names[0]); if (c) await c;
	s.nodes[0].fillCold();
	const all = buf();
	assert.equal(s.nodes[0].read(all, 0, 70, 0), 70);
	assert.deepEqual(all, s.F[0].whole, 'byte for byte');
	const mid = buf();
	s.nodes[0].read(mid, 0, 25, 15); // crosses head, hot and cold
	assert.deepEqual(mid.subarray(0, 25), s.F[0].whole.subarray(15, 40));
});

test('a read of a cold range with no cold pack fails with EIO, never zeros', async () => {
	const s = setup();
	await openFile(s, 0);
	assert.throws(() => s.nodes[0].read(buf(), 0, 10, 40), (e) => e.errno === 29);
});

test('THE THRASH IS GONE: after other scripts evicted its boot pack, the first call of a script fetches nothing', async () => {
	const s = setup({ holdBytes: 1 }); // a budget of one byte: only the pack in use is held
	for (let i = 0; i < 6; i++) { await openFile(s, i); const b = buf(); s.nodes[i].read(b, 0, 20, 0); s.nodes[i].read(b, 0, 10, 60); } // the boot: heads read in order
	assert.deepEqual(s.fetched, ['oc-0.zip', 'oc-1.zip', 'oc-2.zip'], 'one fetch per boot pack so far');
	// the first call into each script, now (its pack was evicted long ago): the hot range is read
	for (let i = 0; i < 6; i++) {
		const b = buf();
		assert.equal(s.nodes[i].read(b, 0, 10, 20), 10);
		assert.deepEqual(b.subarray(0, 10), s.F[i].hot, 'script ' + i + ' hot range');
		assert.ok(s.nodes[i].ready(), 'a served script needs no pack at open');
	}
	assert.deepEqual(s.fetched, ['oc-0.zip', 'oc-1.zip', 'oc-2.zip'], 'no pack was fetched for the hot reads');
});

test('a cold body: its cold pack is fetched once, held, and fetched again only after it was dropped', async () => {
	const s = setup({ holdBytes: 4096 });
	await openFile(s, 2);
	assert.ok(s.nodes[2].needsCold(30, 10));
	let c = s.r.openCold(s.names[2]); if (c) await c;
	s.nodes[2].fillCold();
	assert.equal(s.fetched.filter((x) => x.startsWith('ocold')).length, 1);
	const b = buf(); s.nodes[2].read(b, 0, 10, 40);
	assert.deepEqual(b.subarray(0, 10), mk(10, 'c'));
	assert.ok(!s.nodes[2].needsCold(30, 10), 'filled: no wait for the next cold read');
	s.nodes[2].evict();
	assert.ok(s.nodes[2].needsCold(30, 10), 'after evict the cold copy is gone');
	c = s.r.openCold(s.names[2]); assert.equal(c, null, 'the cold pack is still held: no fetch'); s.nodes[2].fillCold();
	assert.equal(s.fetched.filter((x) => x.startsWith('ocold')).length, 1);
});

test('ITEM 4: a changed byte in a cold pack that STAYS changed fails every call with the check, is never held, and is never marked failed', async () => {
	const s = setup({ holdBytes: 4096, bad: { flip: ['ocold-4.zip'] } });
	await openFile(s, 2);
	for (let call = 1; call <= 2; call++) {
		await assert.rejects(s.r.openCold(s.names[2]), /SHA-256 mismatch/, 'call ' + call + ': the check judged the cold pack');
		assert.throws(() => s.nodes[2].fillCold(), (e) => e.errno === 29, 'nothing was held: no bytes, an EIO');
		assert.throws(() => s.nodes[2].read(buf(), 0, 10, 40), (e) => e.errno === 29, 'no wrong byte reaches PHP');
		assert.equal(s.r.coldData(s.names[2]), null);
		// not marked failed: every call fetches again (the call, then its one join retry), so the count grows by 2 per call
		assert.equal(s.fetched.filter((x) => x === 'ocold-4.zip').length, 2 * call, 'call ' + call + ' fetched again');
	}
});

test('ITEM 4: a cold pack that was damaged once heals: the join retry fetches it again, the check passes, the bytes are right', async () => {
	const s = setup({ holdBytes: 4096, bad: { flip: ['ocold-4.zip'], flipOnce: true } });
	await openFile(s, 2);
	await s.r.openCold(s.names[2]); // the first fetch fails the check, the retry is good
	s.nodes[2].fillCold();
	const b = buf(); s.nodes[2].read(b, 0, 10, 40);
	assert.deepEqual(b.subarray(0, 10), mk(10, 'c'));
	assert.equal(s.fetched.filter((x) => x === 'ocold-4.zip').length, 2);
	assert.equal(s.stats.rfFail, 1, 'the damaged copy is counted as a failure');
});

test('a transient cold fetch failure is retried at once and never kept as failed', async () => {
	const s = setup({ holdBytes: 4096, bad: { failOnce: ['ocold-3.zip'] } });
	await openFile(s, 0);
	const p = s.r.openCold(s.names[0]);
	await p; // the join retries the pack once: the second fetch is good
	s.nodes[0].fillCold();
	assert.deepEqual(s.nodes[0].read(buf(), 0, 5, 30) , 5);
	assert.equal(s.fetched.filter((x) => x === 'ocold-3.zip').length, 2);
	assert.equal(s.stats.rfFail, 1, 'the failure is counted');
});

test('read-ahead never fetches a cold pack', async () => {
	const s = setup({ holdBytes: 1 << 20, ahead: 4 });
	const p = s.r.open(s.names[4]); // boot pack 2, the last one; the next packs (3, 4, 5) are cold
	if (p) await p;
	await new Promise((r) => setTimeout(r, 5));
	assert.deepEqual(s.fetched, ['oc-2.zip']);
});

test('the fetch budget still caps cold fetches: a capped cold fetch rejects and the read fails with EIO', async () => {
	const budget = createFetchBudget({ soft: 1, hard: 1 });
	const s = setup({ holdBytes: 4096, budget });
	await openFile(s, 0); // takes the one fetch
	await assert.rejects(s.r.openCold(s.names[0]), /cap/);
	assert.throws(() => s.nodes[0].read(buf(), 0, 10, 40), (e) => e.errno === 29);
});

test('a pack index with split files sets unit=hot itself; an explicit unit in PHP_INI wins (it is spread after) and a unit other than hot is said', () => {
	const split = { files: { 'a.bin': [0, 70, { h: [0, 70], t: [] }], 'b.php.bin': [0, 10] } };
	const whole = { files: { 'a.bin': [0, 70], 'b.bin': [1, 10] } };
	assert.deepEqual(splitUnitIni(split, {}), { ini: { 'opcache.pagefeather_lazy_unit': 'hot' }, warn: null });
	assert.deepEqual(splitUnitIni(whole, {}), { ini: {}, warn: null }, 'a whole-file index changes nothing');
	assert.deepEqual(splitUnitIni(null, {}), { ini: {}, warn: null });
	const r = splitUnitIni(split, { 'opcache.pagefeather_lazy_unit': 'body' });
	assert.equal(r.ini['opcache.pagefeather_lazy_unit'], 'hot', 'the loader default is hot; index.js spreads PHP_INI after it, so an explicit unit wins');
	assert.match(r.warn, /body.*obeyed.*built for hot/);
	assert.equal(splitUnitIni(split, { 'opcache.pagefeather_lazy_unit': 'hot' }).warn, null);
});

test('read-ahead defaults to 2 for a whole-pack index and to 0 for a split one: one switch keyed on the index kind', () => {
	const split = { files: { 'a.bin': [0, 70, { h: [0, 70], t: [] }] } };
	const whole = { files: { 'a.bin': [0, 70] } };
	assert.equal(readAheadDefault(whole, 2), 2);
	assert.equal(readAheadDefault(split, 2), 0);
	assert.equal(readAheadDefault(null, 2), 2, 'no OPcache index (site packs only): the whole-pack default');
});

test('the held budget defaults to 4 MiB for a whole-pack index and to 8 MiB for a split one', () => {
	const split = { files: { 'a.bin': [0, 70, { h: [0, 70], t: [] }] } };
	const whole = { files: { 'a.bin': [0, 70] } };
	assert.equal(holdDefault(whole, 4096 * 1024), 4096 * 1024);
	assert.equal(holdDefault(split, 4096 * 1024), 8192 * 1024);
	assert.equal(holdDefault(null, 4096 * 1024), 4096 * 1024);
});

// pagefeather#1560: a split build's default fetch cap is higher than a whole-pack build's (a lazy file has no compile fallback).
test('fetchCapDefault: a split index gets 512; a whole index and no index keep the whole-pack default', async () => {
	const { fetchCapDefault, SPLIT_FETCH_CAP } = await import('../remote-segments.mjs');
	const split = { files: { 'a.php': [0, 100, 1, 50] } };
	const whole = { files: { 'a.php': [0, 100] } };
	assert.equal(SPLIT_FETCH_CAP, 512);
	assert.equal(fetchCapDefault(split, 64), 512);
	assert.equal(fetchCapDefault(whole, 64), 64);
	assert.equal(fetchCapDefault(null, 64), 64);
	assert.equal(fetchCapDefault(split, 600), 600, 'never lowers a larger whole-pack default');
});

test('ab1210 (#2151): a split index with a boot plan reads ahead (the whole-pack default); with none, or an empty one, it keeps 0; REMOTE_AHEAD=0 stays the switch', () => {
	const split = { files: { 'a.bin': [0, 70, { h: [0, 70], t: [] }] } };
	assert.equal(planAheadDefault({ ...split, boot: [0, 2] }, 2), 2);
	assert.equal(planAheadDefault(split, 2), 0, 'no plan: today\'s split default');
	assert.equal(planAheadDefault({ ...split, boot: [] }, 2), 0, 'an empty plan is no plan');
	assert.equal(planAheadDefault({ files: { 'a.bin': [0, 70] } }, 2), 2, 'a whole-pack index: unchanged');
	assert.equal(planAheadDefault(null, 2), 2);
	assert.equal(readAheadDefault({ ...split, boot: [0, 2] }, 2), 0, 'the site packs keep readAheadDefault: a plan changes only the OPcache packs');
});
