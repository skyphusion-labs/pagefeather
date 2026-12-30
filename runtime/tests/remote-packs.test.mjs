// node --test runtime/tests/remote-packs.test.mjs (#563). The held-pack budget of
// remote-packs.mjs with synthetic packs: a cold boot STREAMS through the packs (at most the budget
// held, least recently used out first, the pack being opened always kept), an evicted pack is
// fetched again when one of its files is opened again, nothing is held across requests, and the
// request's high-water of held bytes is reported (x-perf rfHeldKiB).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRemotePacks, createFetchBudget, REMOTE_HOLD_BYTES, REMOTE_FETCH_CAP, SITE_FETCH_CAP, SITE_HOLD_BYTES } from '../remote-packs.mjs';

// pagefeather#4063: a fetched pack is checked with SHA-256, which is async and slow on a loaded host. A fixed
// sleep after a fetch resolves can end before the check does. Track the checks and wait for them.
const digest = crypto.subtle.digest.bind(crypto.subtle);
const checks = new Set();
crypto.subtle.digest = (...args) => {
	const p = digest(...args);
	checks.add(p);
	p.finally(() => checks.delete(p));
	return p;
};
// Every check that has started is done, and so is what follows it in the same turn (parse, hold, mark).
const turn = () => new Promise((r) => setImmediate(r));
const settle = async () => {
	await turn();
	while (checks.size) {
		await Promise.allSettled(checks);
		await turn();
	}
};

// Three packs of 1000 bytes; file fN lives in pack N. parse() gives each pack one entry.
const bytes = [0, 1, 2].map((n) => new Uint8Array(1000).fill(n + 1));
const index = {
	id: 't',
	packs: bytes.map((b, n) => ({ name: 'oc-' + n + '.zip', bytes: b.length, sha256: createHash('sha256').update(b).digest('hex') })),
	files: { f0: [0, 4], f1: [1, 4], f2: [2, 4] },
};
const parse = (b) => [{ name: 'f' + (b[0] - 1), data: () => b.subarray(0, 4) }];
function make(holdBytes, cap) {
	const fetched = [];
	const stats = {};
	const r = createRemotePacks({ index, parse, stats, cap, holdBytes, fetchPack: async (name) => { fetched.push(name); return bytes[Number(name.slice(3, 4))].slice(); } });
	return { r, fetched, stats };
}
const open = async (r, f) => { const p = r.open(f); if (p) await p; };

test('a cold boot streams: with a 2-pack budget, the third pack evicts the first', async () => {
	const { r, fetched, stats } = make(2000);
	await open(r, 'f0');
	await open(r, 'f1');
	assert.equal(r.heldPacks(), 2);
	await open(r, 'f2');
	assert.equal(r.heldPacks(), 2, 'never more than the budget');
	assert.equal(r.data('f0'), null, 'f0 was evicted: its bytes are gone (a read now fails with EIO)');
	assert.ok(r.data('f2'), 'the pack just opened is held');
	assert.deepEqual(fetched, ['oc-0.zip', 'oc-1.zip', 'oc-2.zip']);
	assert.equal(stats.rfN, 3);
});

test('an evicted pack is fetched again when its file is opened again (and counted)', async () => {
	const { r, fetched, stats } = make(2000);
	for (const f of ['f0', 'f1', 'f2', 'f0']) await open(r, f);
	assert.deepEqual(fetched, ['oc-0.zip', 'oc-1.zip', 'oc-2.zip', 'oc-0.zip']);
	assert.equal(stats.rfN, 4);
	assert.ok(r.data('f0'));
});

test('a held pack is used again without a fetch, and is the most recent after', async () => {
	const { r, fetched } = make(2000);
	for (const f of ['f0', 'f1', 'f0', 'f2']) await open(r, f);
	assert.deepEqual(fetched, ['oc-0.zip', 'oc-1.zip', 'oc-2.zip'], 'f0 reopened while held: no fetch');
	assert.ok(r.data('f0'), 'f0 was touched last before f2, so f1 was the one evicted');
	assert.equal(r.data('f1'), null);
});

test('the pack being opened is kept even when it alone is over the budget', async () => {
	const { r } = make(1);
	await open(r, 'f0');
	assert.ok(r.data('f0'));
	assert.equal(r.heldPacks(), 1);
	await open(r, 'f1');
	assert.equal(r.heldPacks(), 1);
	assert.ok(r.data('f1'));
});

test('nothing is held across requests, and the request high-water is reported', async () => {
	const { r } = make(2000);
	await open(r, 'f0');
	await open(r, 'f1');
	await open(r, 'f2');
	r.endRequest();
	assert.equal(r.heldPacks(), 0);
	assert.equal(r.lastHeldMax(), 2000, 'the high-water of the request just ended');
	await open(r, 'f2');
	r.endRequest();
	assert.equal(r.lastHeldMax(), 1000, 'a new request starts from 0');
});

test('the per-request cap counts refetches too, and resets with the request', async () => {
	const { r, stats } = make(1000, 2);
	await open(r, 'f0');
	await open(r, 'f1');
	await assert.rejects(r.open('f2'), /cap 2/);
	assert.equal(stats.rfCapped, 1);
	r.endRequest();
	await open(r, 'f2');
	assert.equal(stats.rfN, 3);
});

test('distinct packs per request tell thrash from spread (x-perf rfPacks)', async () => {
	const { r, stats } = make(2000);
	for (const f of ['f0', 'f1', 'f2', 'f0']) await open(r, f);
	r.endRequest();
	assert.equal(stats.rfN, 4, 'four fetches');
	assert.equal(r.lastDistinct(), 3, 'of three distinct packs: one refetch, the thrash');
	await open(r, 'f1');
	r.endRequest();
	assert.equal(r.lastDistinct(), 1, 'a new request counts from 0');
});

test('the defaults are the measured choice: 4 MiB held (3 packs of about 1.1 MiB), cap 64', () => {
	// opcache-build run 43603733149: 2 MiB held ONE pack and thrashed (86 fetches over 4 pages);
	// 4 MiB held three (39 fetches, 20 on the cold boot, peak 3,270 KiB). The lead chose 4 MiB.
	assert.equal(REMOTE_HOLD_BYTES, 4096 * 1024);
	assert.equal(REMOTE_FETCH_CAP, 64);
});

// #569 (Gate 2): site packs, a budget shared with OPcache, one retry, and a hot pack.
const hotBytes = new Uint8Array(500).fill(9);
const sidx = {
	id: 's',
	hot: { name: 'site-hot.zip', bytes: hotBytes.length, sha256: createHash('sha256').update(hotBytes).digest('hex') },
	packs: index.packs.map((p, n) => ({ ...p, name: 'st-' + n + '.zip' })),
	files: { f0: [0, 4], f1: [1, 4], f2: [2, 4], h: [-1, 4] },
};
const sparse = (b) => (b[0] === 9 ? [{ name: 'h', data: () => b.subarray(0, 4) }] : parse(b));
function site({ budget, retries = 1, failFirst = 0, holdBytes = 2000 } = {}) {
	const fetched = [];
	const waits = [];
	const stats = {};
	let fails = failFirst;
	const r = createRemotePacks({
		index: sidx, parse: sparse, stats, prefix: 'rs', budget, limit: 'hard', retries, retryDelayMs: 25,
		sleep: async (ms) => { waits.push(ms); }, holdBytes,
		fetchPack: async (name) => {
			fetched.push(name);
			if (fails > 0) { fails--; throw new Error(name + ' answered 503'); }
			return name === 'site-hot.zip' ? hotBytes.slice() : bytes[Number(name.slice(3, 4))].slice();
		},
	});
	return { r, fetched, waits, stats };
}

test('#569 the site counters have their own prefix, rs*, and leave rf* alone', async () => {
	const { r, stats } = site();
	await open(r, 'f0');
	assert.equal(stats.rsN, 1);
	assert.equal(stats.rfN, undefined);
});

test('#569 one retry of a failed site pack, after the fixed delay, and it is counted', async () => {
	const { r, fetched, waits, stats } = site({ failFirst: 1 });
	await open(r, 'f1');
	assert.deepEqual(fetched, ['st-1.zip', 'st-1.zip']);
	assert.deepEqual(waits, [25]);
	assert.equal(stats.rsRetry, 1);
	assert.equal(stats.rsFail, 0);
	assert.equal(stats.rsN, 2, 'the retry is a fetch, and a subrequest');
	assert.ok(r.data('f1'));
});

test('#569 a second failure fails the open: ONE retry only, counted as a failure', async () => {
	const { r, fetched, stats } = site({ failFirst: 2 });
	await assert.rejects(r.open('f1'), /503/);
	assert.equal(fetched.length, 2);
	assert.equal(stats.rsRetry, 1);
	assert.equal(stats.rsFail, 1);
});

test('#569 the budget is shared: OPcache stops at the soft cap, site may go on to the hard cap', async () => {
	const budget = createFetchBudget({ soft: 2, hard: 3 });
	const ostats = {};
	const opc = createRemotePacks({ index, parse, stats: ostats, budget, limit: 'soft', holdBytes: 1, fetchPack: async (name) => bytes[Number(name.slice(3, 4))].slice() });
	await open(opc, 'f0');
	await open(opc, 'f1');
	await assert.rejects(opc.open('f2'), /cap/);
	assert.equal(ostats.rfCapped, 1, 'OPcache refused at the soft cap (a compile)');
	const s = site({ budget });
	await open(s.r, 'f0');
	assert.equal(s.stats.rsN, 1, 'site took the third, under the hard cap');
	await assert.rejects(s.r.open('f1'), /cap/);
	assert.equal(s.stats.rsCapped, 1);
	budget.reset();
	await open(opc, 'f2');
	assert.equal(ostats.rfN, 3, 'a new request starts from 0');
});

test('#569 a retry needs budget too: at the hard cap the retry is refused and the open fails', async () => {
	const budget = createFetchBudget({ soft: 1, hard: 1 });
	const { r, fetched, stats } = site({ budget, failFirst: 1 });
	await assert.rejects(r.open('f0'));
	assert.equal(fetched.length, 1, 'no second fetch past the cap');
	assert.equal(stats.rsCapped, 1);
});

test('#569 the hot pack is fetched once per runtime and held across requests, outside the LRU', async () => {
	const { r, fetched } = site({ holdBytes: 1 });
	await open(r, 'h');
	await open(r, 'f0');
	await open(r, 'f1');
	assert.ok(r.data('h'), 'the hot file is still held: the LRU never evicts the hot pack');
	r.endRequest();
	await open(r, 'h');
	assert.ok(r.data('h'));
	assert.deepEqual(fetched.filter((n) => n === 'site-hot.zip'), ['site-hot.zip'], 'fetched ONCE');
	assert.equal(r.heldPacks(), 0, 'the request packs are gone; the hot pack is not counted among them');
});

test('#569 the defaults: site hard cap 96, site held budget 8 MiB (the lead\'s choice on pf570m)', () => {
	assert.equal(SITE_FETCH_CAP, 96);
	// 2048 thrashed a compile boot (87 fetches, the checkout hit the cap: opcache-build run 43611818118).
	// 8192 passed the cap (14 of 96), memory (a /_headroom reach of 108 MiB or more after a cap0 compile
	// boot, against the 32 MiB line) and normal requests (544 KiB held): #570 issuecomment-6880689593
	// and -6880882169.
	assert.equal(SITE_HOLD_BYTES, 8192 * 1024);
});

// #569 audit (the #568 class: a promise that outlives its request). workerd may drop work that is
// not awaited by a live request, so a fetch in flight when a request ends must not be WAITED on by
// the next request, and its late result must not land in the next request's held packs.
test('a fetch still in flight at endRequest is not waited on by the next request', async () => {
	let release;
	const hang = new Promise(() => {}); // a fetch workerd dropped: it never settles
	let calls = 0;
	const stats = {};
	const r = createRemotePacks({ index, parse, stats, holdBytes: 2000, fetchPack: async (name) => {
		calls++;
		if (calls === 1) return hang;
		return bytes[Number(name.slice(3, 4))].slice();
	} });
	const first = r.open('f0'); // request 1 ends while this is in flight
	assert.ok(first);
	r.endRequest();
	const second = r.open('f0'); // request 2 must fetch again, not wait on request 1's promise
	assert.ok(second && second !== first, 'a NEW fetch, not the dropped one');
	await second;
	assert.ok(r.data('f0'));
	assert.equal(calls, 2);
});

test('a late result of an ended request does not land in the next request', async () => {
	let finish;
	const late = new Promise((ok) => { finish = ok; });
	let calls = 0;
	const stats = {};
	const r = createRemotePacks({ index, parse, stats, holdBytes: 2000, fetchPack: async (name) => {
		calls++;
		return calls === 1 ? late : bytes[Number(name.slice(3, 4))].slice();
	} });
	const first = r.open('f1');
	r.endRequest();
	finish(bytes[1].slice()); // request 1's fetch settles AFTER its request ended
	await first.catch(() => {});
	assert.equal(r.data('f1'), null, 'not held in request 2');
	assert.equal(r.heldPacks(), 0);
});

// The lead's nit on #572: a fetch that REJECTS after its request ended rethrows into a chain nobody
// awaits any more, so it surfaced as an unhandled rejection (a log line per stale fetch). It must
// stay a rejection for anyone who IS waiting, but never be unhandled.
test('a stale fetch that rejects after its request ended is not an unhandled rejection', async () => {
	const seen = [];
	const onUnhandled = (e) => seen.push(String(e && e.message));
	process.on('unhandledRejection', onUnhandled);
	try {
		let fail;
		const late = new Promise((_, no) => { fail = no; });
		const stats = {};
		const r = createRemotePacks({ index, parse, stats, holdBytes: 2000, fetchPack: async () => late });
		r.open('f2'); // nobody keeps or awaits this one: the request is about to end
		r.endRequest();
		fail(new Error('oc-2.zip answered 503'));
		for (let i = 0; i < 5; i++) await new Promise((ok) => setImmediate(ok));
		assert.deepEqual(seen, [], 'no unhandled rejection');
		assert.equal(stats.rfFail, 0, 'a stale failure is not counted');
	} finally {
		process.off('unhandledRejection', onUnhandled);
	}
});

test('a pack fetch that never settles is cut at the limit: the open rejects naming the pack, nothing stays pending, the next request fetches again (pagefeather#1549)', async () => {
	const stats = {}; const logs = []; let hang = true; const fetched = [];
	const r = createRemotePacks({ index, parse, stats, holdBytes: 3000, fetchTimeoutMs: 40, log: (o) => logs.push(o),
		fetchPack: (name) => { fetched.push(name); return hang ? new Promise(() => {}) : Promise.resolve(bytes[Number(name.slice(3, 4))].slice()); } });
	const t0 = Date.now();
	await assert.rejects(open(r, 'f1'), /oc-1\.zip did not finish within 40 ms/);
	assert.ok(Date.now() - t0 < 2000, 'the request is released, not hung');
	assert.equal(stats.rfFail, 1);
	assert.ok(logs.some((l) => l.fail && l.fail.includes('oc-1.zip')), 'the failure is logged and names the pack');
	r.endRequest();
	hang = false;
	await open(r, 'f1');
	assert.ok(r.data('f1'), 'the next request fetches again and holds the pack');
	assert.deepEqual(fetched, ['oc-1.zip', 'oc-1.zip']);
});

test('a fetch timeout of 0 turns the limit off (the old behavior)', async () => {
	const stats = {};
	const r = createRemotePacks({ index, parse, stats, holdBytes: 3000, fetchTimeoutMs: 0, fetchPack: async (name) => { await new Promise((x) => setTimeout(x, 60)); return bytes[Number(name.slice(3, 4))].slice(); } });
	await open(r, 'f0');
	assert.ok(r.data('f0'));
});

// #1078: READ-AHEAD. Six packs of 1000 bytes in cold-boot order; file fN lives in pack N.
const bytes6 = [0, 1, 2, 3, 4, 5].map((n) => new Uint8Array(1000).fill(n + 1));
const index6 = {
	id: 't6',
	packs: bytes6.map((b, n) => ({ name: 'oc-' + n + '.zip', bytes: b.length, sha256: createHash('sha256').update(b).digest('hex') })),
	files: Object.fromEntries(bytes6.map((_, n) => ['f' + n, [n, 4]])),
};
// A fetch that settles only when the test says so, so what is IN FLIGHT at once can be read.
function gated(extra = {}) {
	const started = [];
	const waiting = new Map();
	const parsed = new Map();
	const stats = {};
	const mutate = extra.mutate || {};
	const r = createRemotePacks({
		index: extra.index || index6, stats, cap: extra.cap, holdBytes: extra.holdBytes || 3000, ahead: extra.ahead, budget: extra.budget, limit: extra.limit,
		parse: (b) => {
			const n = b[0] - 1;
			parsed.get(n)?.();
			return [{ name: 'f' + n, data: () => b.subarray(0, 4) }];
		},
		fetchPack: (name) => {
			started.push(name);
			const n = Number(name.slice(3, 4));
			return new Promise((res) => waiting.set(n, () => res(mutate[n] ? mutate[n](bytes6[n].slice()) : bytes6[n].slice())));
		},
	});
	const release = async (n) => { waiting.get(n)(); await settle(); };
	// Parsing and insertion happen in the same turn. Wait for parsing when
	// a test needs the pack to be held after release.
	const releaseAndWaitForParse = (n) => new Promise((resolve) => {
		parsed.set(n, resolve);
		waiting.get(n)();
	});
	return { r, started, stats, release, releaseAndWaitForParse };
}

test('read-ahead: opening a file of pack 0 starts packs 1 and 2 at once, before pack 0 has arrived', { timeout: 2000 }, async () => {
	const { r, started, releaseAndWaitForParse } = gated({ ahead: 2 });
	const p = r.open('f0');
	assert.deepEqual(started, ['oc-0.zip', 'oc-1.zip', 'oc-2.zip'], 'three fetches in flight together');
	await releaseAndWaitForParse(0);
	await p;
	assert.ok(r.data('f0'));
	await releaseAndWaitForParse(1);
	await releaseAndWaitForParse(2);
	assert.ok(r.data('f1') && r.data('f2'), 'the read-ahead packs are held and the pack in use was not evicted');
	assert.ok(r.data('f0'), 'pack 0 still held: the budget grows by the read-ahead packs');
	// the files of those packs now open with no new fetch
	assert.equal(r.open('f1'), null);
	assert.deepEqual(started.length, 3);
});

test('read-ahead off (ahead 0, the old behaviour): only the pack asked for is fetched', async () => {
	const { r, started } = gated({ ahead: 0 });
	r.open('f0');
	assert.deepEqual(started, ['oc-0.zip']);
});

test('read-ahead never runs past the last pack', async () => {
	const { r, started } = gated({ ahead: 2 });
	r.open('f5');
	assert.deepEqual(started, ['oc-5.zip']);
});

test('read-ahead stays inside the request fetch budget: no fetch, no Capped count, no log, and the open still works', async () => {
	const budget = createFetchBudget({ soft: 2, hard: 2 });
	const { r, started, stats, release } = gated({ ahead: 2, budget, limit: 'soft' });
	const p = r.open('f0');
	assert.equal(started.length, 1, 'budget 2: the open takes 1, one is left unspent (slack), so no read-ahead');
	await release(0);
	await p;
	assert.equal(stats.rfCapped, 0, 'a read-ahead that cannot be afforded is not started, so it is never a capped fetch');
});

test('the SHA-256 check holds for a read-ahead pack: one changed byte fails that pack, never holds it, and the open of the pack in use is not harmed', async () => {
	const bad = (b) => { b[500] ^= 0xff; return b; };
	const { r, started, stats, release } = gated({ ahead: 2, mutate: { 1: bad } });
	const p0 = r.open('f0');
	await release(0);
	await p0;
	await release(1); // the changed pack arrives, fetched ONLY by read-ahead
	await release(2);
	assert.ok(r.data('f0'), 'the pack in use is held');
	assert.equal(r.data('f1'), null, 'the changed pack is NOT held: PHP cannot read a byte of it');
	assert.ok(r.data('f2'), 'the pack after it is held');
	assert.equal(stats.rfFail, 1, 'the failed read-ahead is counted');
	// PHP opens a file of pack 1: it is fetched AGAIN (the failed read-ahead did not poison the request) and judged again.
	const again = r.open('f1');
	assert.ok(again, 'not served from memory');
	assert.ok(started.filter((x) => x === 'oc-1.zip').length === 2, 'fetched a second time');
	const settled = again.then(() => 'held', (e) => String(e.message));
	await release(1);
	assert.match(await settled, /SHA-256 mismatch/, 'the open fails with the check, not with a stale mark');
	assert.equal(r.data('f1'), null);
});

test('a transient read-ahead failure does not poison the request: the next open fetches the pack again and holds it', async () => {
	let once = true;
	const flaky = (b) => { if (once) { once = false; b[10] ^= 1; } return b; };
	const { r, started, release } = gated({ ahead: 2, mutate: { 1: flaky } });
	const p0 = r.open('f0');
	await release(0);
	await p0;
	await release(1);
	await release(2);
	assert.equal(r.data('f1'), null);
	const again = r.open('f1');
	await release(1);
	await again;
	assert.ok(r.data('f1'), 'fetched again, checked, held');
	assert.equal(started.filter((x) => x === 'oc-1.zip').length, 2);
});

test('an open that joins a read-ahead fetch which then fails fetches the pack itself, once', async () => {
	let once = true;
	const flaky = (b) => { if (once) { once = false; b[10] ^= 1; } return b; };
	const { r, started, release } = gated({ ahead: 2, mutate: { 1: flaky } });
	const p0 = r.open('f0');
	await release(0);
	await p0;
	const join = r.open('f1'); // pack 1 is in flight, started by the read-ahead
	await release(1); // it fails the check
	assert.equal(started.filter((x) => x === 'oc-1.zip').length, 2, 'the joining open fetched it again');
	await release(1);
	await join;
	assert.ok(r.data('f1'));
});

test('a read-ahead of an ended request is thrown away and never held in the next one', async () => {
	const { r, release } = gated({ ahead: 2 });
	const p = r.open('f0');
	await release(0);
	await p;
	r.endRequest();
	await release(1);
	await release(2);
	assert.equal(r.heldPacks(), 0, 'nothing held across requests');
});

test('the length check holds for a read-ahead pack: a short pack is never held', async () => {
	const { r, stats, release } = gated({ ahead: 1, mutate: { 1: (b) => b.slice(0, 500) } });
	const p0 = r.open('f0');
	await release(0);
	await p0;
	await release(1);
	assert.equal(r.data('f1'), null, 'a pack of the wrong length is NOT held');
	assert.equal(stats.rfFail, 1);
});

// pagefeather#5093: with a boot plan the held budget is exact, so a pack can be evicted and a later read-ahead reach it again.
const planned = { ahead: 1, holdBytes: 2000, index: { ...index6, boot: [0, 1, 2, 3, 4, 5] } };
const times = (started, n) => started.filter((x) => x === 'oc-' + n + '.zip').length;
async function fetchPair(r, release, n) {
	const p = r.open('f' + n);
	await release(n);
	await release(n + 1);
	await p;
}

test('#5093 read-ahead skips a pack this request already fetched; an open still fetches it, and the next request reads ahead again', async () => {
	const { r, started, release } = gated(planned);
	await fetchPair(r, release, 1);
	await fetchPair(r, release, 3); // packs 1 and 2 are evicted
	const p = r.open('f0');
	assert.equal(times(started, 1), 1, 'the read-ahead does not fetch pack 1 again');
	await release(0);
	await p;
	const again = r.open('f1');
	assert.equal(times(started, 1), 2, 'an open fetches it');
	await release(1);
	await release(2);
	await again;
	assert.ok(r.data('f1'));
	r.endRequest();
	r.open('f0');
	assert.equal(times(started, 1), 3, 'a new request has no record of the old one');
});

test('#5093 a read-ahead fetch that was cut short does not count as fetched: it is read ahead again', async () => {
	let once = true;
	const short = (b) => { if (!once) return b; once = false; return b.slice(0, 500); };
	const { r, started, release } = gated({ ...planned, mutate: { 1: short } });
	await fetchPair(r, release, 0); // pack 1 arrives short
	r.open('f0'); // held: with a plan the window moves on every open
	assert.equal(times(started, 1), 2);
});

test('#5093 two requests at the same time: what one fetched is not skipped by the other', async () => {
	const a = gated(planned);
	const b = gated(planned);
	await fetchPair(a.r, a.release, 1);
	b.r.open('f0');
	assert.equal(times(b.started, 1), 1);
});

// pagefeather#1560: a COLD pack (a lazy file's bodies) has no compile fallback, so a capped fetch is a PHP fatal. It takes the
// hard cap, not the soft one: a cold boot past the soft cap still serves its cold bodies.
test('a cold pack past the soft cap is fetched (it takes the hard cap)', async () => {
	const cb = [0, 1, 2, 3, 4].map((n) => new Uint8Array(1000).fill(n + 1));
	const cidx = {
		id: 'c',
		packs: cb.map((b, n) => ({ name: (n < 2 ? 'oc-' : 'ocold-') + n + '.zip', cold: n >= 2, bytes: b.length, sha256: createHash('sha256').update(b).digest('hex') })),
		files: { f0: [0, 4], f1: [1, 4], f2: [2, 4], f3: [3, 4], f4: [4, 4] },
	};
	const budget = createFetchBudget({ soft: 2, hard: 10 });
	const stats = {};
	const r = createRemotePacks({ index: cidx, parse: (b) => [{ name: 'f' + (b[0] - 1), data: () => b.subarray(0, 4) }], stats, budget, limit: 'soft', holdBytes: 100000, fetchPack: async (name) => cb[Number(name.match(/(\d)\.zip$/)[1])].slice() });
	await open(r, 'f0');
	await open(r, 'f1'); // the soft cap (2) is spent
	for (const f of ['f2', 'f3', 'f4']) await open(r, f);
	assert.ok(r.data('f2') && r.data('f3') && r.data('f4'), 'every cold pack was fetched past the soft cap');
	assert.equal(stats.rfCapped || 0, 0, 'no Capped count for a cold pack');
});

// ab1210 (pagefeather#2151): the BOOT PLAN (index.boot), the read-ahead that follows it, and kick() at boot.
// Packs 0 to 4 are boot packs, 5 and 6 are cold. The plan skips pack 1 (a boot pack most boots do not read).
const bytesP = [0, 1, 2, 3, 4, 5, 6].map((n) => new Uint8Array(1000).fill(n + 1));
const mkIndexP = (boot) => ({
	id: 'tp',
	packs: bytesP.map((b, n) => ({ name: (n < 5 ? 'oc-' : 'ocold-') + n + '.zip', ...(n >= 5 ? { cold: true } : {}), bytes: b.length, sha256: createHash('sha256').update(b).digest('hex') })),
	files: Object.fromEntries(bytesP.slice(0, 5).map((_, n) => ['f' + n, [n, 4]])),
	...(boot ? { boot } : {}),
});
function gatedP(extra = {}) {
	const started = [];
	const waiting = new Map();
	const stats = {};
	const mutate = extra.mutate || {};
	const r = createRemotePacks({
		index: mkIndexP(extra.boot === undefined ? [0, 2, 3, 4] : extra.boot), stats, cap: extra.cap, holdBytes: 5000, ahead: extra.ahead, budget: extra.budget, limit: extra.limit,
		parse: (b) => [{ name: 'f' + (b[0] - 1), data: () => b.subarray(0, 4) }],
		fetchPack: (name) => {
			started.push(name);
			const n = Number(name.match(/-(\d)\.zip$/)[1]);
			return new Promise((res) => waiting.set(n, () => res(mutate[n] ? mutate[n](bytesP[n].slice()) : bytesP[n].slice())));
		},
	});
	const release = async (n) => { waiting.get(n)(); await settle(); };
	return { r, started, stats, release };
}

test('boot plan: a read-ahead follows the plan, not the pack number (pack 1 is off the plan and is skipped)', async () => {
	const { r, started } = gatedP({ ahead: 2 });
	r.open('f0');
	assert.deepEqual(started, ['oc-0.zip', 'oc-2.zip', 'oc-3.zip']);
});

test('boot plan: a pack off the plan starts no read-ahead', async () => {
	const { r, started } = gatedP({ ahead: 2 });
	r.open('f1');
	assert.deepEqual(started, ['oc-1.zip']);
});

test('boot plan: the window moves on the open of a HELD planned pack (without a plan it moves only on a fetch)', async () => {
	const { r, started, release } = gatedP({ ahead: 2 });
	const p = r.open('f0');
	await release(0); await release(2); await release(3);
	await p;
	assert.equal(r.open('f2'), null, 'pack 2 was read ahead: held, no wait');
	assert.deepEqual(started, ['oc-0.zip', 'oc-2.zip', 'oc-3.zip', 'oc-4.zip'], 'opening held pack 2 started pack 4');
	const noPlan = gatedP({ ahead: 2, boot: null });
	const q = noPlan.r.open('f0');
	await noPlan.release(0); await noPlan.release(1); await noPlan.release(2);
	await q;
	assert.equal(noPlan.r.open('f1'), null);
	assert.deepEqual(noPlan.started, ['oc-0.zip', 'oc-1.zip', 'oc-2.zip'], 'no plan: opening held pack 1 starts nothing (the old shape)');
});

test('boot plan: kick() starts the first ahead + 1 planned packs at once, and the first open joins the one in flight', async () => {
	const { r, started, stats, release } = gatedP({ ahead: 2 });
	assert.equal(r.kick(), 3);
	assert.deepEqual(started, ['oc-0.zip', 'oc-2.zip', 'oc-3.zip']);
	const p = r.open('f0');
	assert.equal(started.length, 3, 'the open of pack 0 joined the kicked fetch: no second fetch');
	await release(0);
	await p;
	assert.ok(r.data('f0'));
	assert.equal(stats.rfN, 3);
	assert.equal(r.kick(), 0, 'a second kick finds them all held or in flight');
});

test('boot plan: kick() does nothing without a plan, with read-ahead off, or with no budget slack; a cold pack is never started', async () => {
	assert.equal(gatedP({ ahead: 2, boot: null }).r.kick(), 0, 'no plan');
	const off = gatedP({ ahead: 0 });
	assert.equal(off.r.kick(), 0);
	assert.deepEqual(off.started, [], 'ahead 0: nothing');
	const budget = createFetchBudget({ soft: 2, hard: 2 });
	const tight = gatedP({ ahead: 2, budget, limit: 'soft' });
	assert.equal(tight.r.kick(), 1, 'budget 2: one fetch, one left as slack');
	const cold = gatedP({ ahead: 4, boot: [0, 5, 6, 99, -1, 'x', 1.5, 2] });
	assert.equal(cold.r.kick(), 2, 'a cold pack, an unknown pack and a non-integer are dropped from the plan: packs 0 and 2 only');
	assert.deepEqual(cold.started, ['oc-0.zip', 'oc-2.zip']);
});

test('boot plan, R3: a kicked pack with one changed byte, or the wrong length, is never held, and its open fetches it itself', async () => {
	const bad = (b) => { b[500] ^= 0xff; return b; };
	const { r, started, stats, release } = gatedP({ ahead: 2, mutate: { 2: bad, 3: (b) => b.slice(0, 500) } });
	r.kick();
	const p0 = r.open('f0');
	await release(0); await p0;
	await release(2); await release(3);
	assert.equal(r.data('f2'), null, 'a changed byte: not held');
	assert.equal(r.data('f3'), null, 'a short pack: not held');
	assert.equal(stats.rfFail, 2);
	const join = r.open('f2');
	assert.equal(started.filter((x) => x === 'oc-2.zip').length, 2, 'the open of the failed pack fetched it again');
	assert.ok(join);
});

test('boot plan, R5: kicked packs of an ended request are thrown away, and the next request neither waits on them nor holds them', async () => {
	const { r, started, release } = gatedP({ ahead: 2 });
	r.kick();
	r.endRequest();
	await release(0); await release(2); await release(3);
	assert.equal(r.heldPacks(), 0, 'nothing held across requests');
	const p = r.open('f0');
	assert.ok(p, 'the next request fetches pack 0 itself');
	assert.ok(started.filter((x) => x === 'oc-0.zip').length === 2);
	await release(0);
	await p;
	assert.ok(r.data('f0'), 'and holds its own fetch');
});

test('boot plan, B3: endRequest clears the read-ahead marks, so a bad pack kicked in an ended request is fetched once in the next, like a fresh object', async () => {
	const bad = (b) => { b[500] ^= 0xff; return b; };
	const { r, started, release } = gatedP({ ahead: 2, mutate: { 0: bad } });
	r.kick();
	r.endRequest(); // the kicked fetches are still in flight: their own cleanup is skipped, they are of an ended request
	await release(0); await release(2); await release(3);
	const first = r.open('f0');
	const settled = first.then(() => 'held', (e) => String(e.message));
	await release(0);
	assert.match(await settled, /SHA-256 mismatch/);
	const second = r.open('f0');
	assert.ok(second, 'not served from memory');
	await assert.rejects(second, /failed earlier in this request/, 'the open that waited marked the pack failed: no third fetch');
	assert.equal(started.filter((x) => x === 'oc-0.zip').length, 2, 'one fetch by the kick, ONE by the next request (a stale mark made it two)');
});

test('boot plan, R4: packs come from the fetch function only, and live in memory: no caches, KV or R2 in the pack path', async () => {
	const { readFile } = await import('node:fs/promises');
	for (const f of ['../remote-packs.mjs', '../index/packs.mjs']) {
		const src = await readFile(new URL(f, import.meta.url), 'utf8');
		assert.doesNotMatch(src.replace(/\/\/.*$/gm, ''), /\bcaches\b|OC_KV|\bMEDIA\b|\.put\(/, f + ' touches a store');
	}
});

test('boot plan, model: with a 43 ms fetch and 130 ms of PHP per pack, read-ahead 2 plus the kick cuts the clock wait on packs (scaled 1:10)', async () => {
	const N = 12;
	const bs = Array.from({ length: N }, (_, n) => new Uint8Array(1000).fill((n % 200) + 1));
	const idx = { id: 'm', packs: bs.map((b, n) => ({ name: 'oc-' + n + '.zip', bytes: b.length, sha256: createHash('sha256').update(b).digest('hex') })), files: Object.fromEntries(bs.map((_, n) => ['f' + n, [n, 4]])), boot: bs.map((_, n) => n) };
	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	async function run(ahead, kick) {
		const r = createRemotePacks({ index: idx, stats: {}, holdBytes: 8000, ahead, parse: (b) => [{ name: 'f' + (b[0] - 1), data: () => b }], fetchPack: async (name) => { await sleep(4.3); return bs[Number(name.match(/-(\d+)\.zip$/)[1])].slice(); } });
		if (kick) r.kick();
		await sleep(8); // the salts and the self-check run while the kicked packs travel
		let waited = 0;
		for (let n = 0; n < N; n++) {
			const t = Date.now();
			const p = r.open('f' + n);
			if (p) await p;
			waited += Date.now() - t;
			await sleep(13); // PHP runs the scripts of this pack
		}
		return waited;
	}
	const seq = await run(0, false);
	const ahead = await run(2, true);
	assert.ok(seq >= 30, 'the sequential run waits on every pack (about ' + N + ' x 4.3 ms): ' + seq);
	assert.ok(ahead < seq / 2, 'read-ahead 2 plus the kick waits under half as long: ' + ahead + ' against ' + seq);
});

// ab1210 (pagefeather#2151, #2158 opcache-build packs case): the plan's read-ahead must NOT raise the held budget. A split build holds
// REMOTE_HOLD_KIB (8192) and the CI remote case measured rfHeldKiB 10747 (= 8192 + 2 * 1280 - 5) with the plan against 7641 on main.
test('boot plan: the held high-water stays at the hold budget; no plan keeps the #1078 growth of ahead packs', async () => {
	const N = 12, SZ = 1000;
	const bs = Array.from({ length: N }, (_, n) => new Uint8Array(SZ).fill(n + 1));
	const run = async (boot) => {
		const stats = {};
		const fetched = [];
		const r = createRemotePacks({
			index: { id: 'th', packs: bs.map((b, n) => ({ name: 'oc-' + n + '.zip', bytes: SZ, sha256: createHash('sha256').update(b).digest('hex') })), files: Object.fromEntries(bs.map((_, n) => ['f' + n, [n, 4]])), ...(boot ? { boot } : {}) },
			stats, cap: 100, holdBytes: 4 * SZ, ahead: 2,
			parse: (b) => [{ name: 'f' + (b[0] - 1), data: () => b.subarray(0, 4) }],
			fetchPack: async (name) => { fetched.push(name); return bs[Number(name.match(/-(\d+)\.zip$/)[1])].slice(); },
		});
		if (r.kick) r.kick();
		for (let n = 0; n < N; n++) await open(r, 'f' + n);
		await settle();
		r.endRequest();
		return { held: r.lastHeldMax(), n: stats.rfN };
	};
	const planned = await run(Array.from({ length: N }, (_, n) => n));
	assert.ok(planned.held <= 4 * SZ, 'with a plan the high-water is at most the hold budget (' + planned.held + ')');
	assert.equal(planned.n, N, 'a sequential read in plan order still fetches each pack once: no refetch');
	const plain = await run(null);
	assert.ok(plain.held > 4 * SZ, 'no plan: the budget still grows by the read-ahead (' + plain.held + ')');
});
