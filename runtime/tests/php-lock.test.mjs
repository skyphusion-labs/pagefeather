import { readFileSync } from 'node:fs';
// php-lock.mjs (#296 step 1.1): the one-at-a-time PHP lock, on a fake clock.
// The defect it fixes (#296 step 0, 2026-11-15, checkout ladder): under concurrency requests queue in
// one isolate; at 60 s of WAITING the old rule booted a second PHP runtime beside the live one, the
// isolate passed its memory limit, and every queued request died (80 exceededMemory, CPU p50 0.22 ms).
import { engineSrc } from './engine-src.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { r2op, deleteFrameR2 } from '../index/r2-ops.mjs';
import { createPhpLock, PHP_SHED, shedMsFor, progressWhileInFlight, OUTBOUND_PROGRESS_CAP_MS, keepRunAlive, CLAIM_EXPIRY_MS } from '../php-lock.mjs';
import { routePhpMessage } from '../index/php-message.mjs';
import { observe } from '../replica.mjs';
import { txnRecover } from '../index/db-bridge.mjs';
import { sqlList, resettable, resetIfForeignKeysOff, createFaultState } from '../index/db-bridge.mjs';

// A fake clock: timers run in time order when advanced, with the microtasks between them drained.
function fakeClock() {
	let t = 0;
	let timers = [];
	let seq = 0;
	const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
	return {
		now: () => t,
		setTimer: (fn, ms) => { const id = ++seq; timers.push({ id, at: t + Math.max(0, ms), fn }); return id; },
		clearTimer: (id) => { timers = timers.filter((x) => x.id !== id); },
		async advance(ms) {
			const end = t + ms;
			await flush();
			for (;;) {
				timers.sort((a, b) => a.at - b.at || a.id - b.id);
				const next = timers[0];
				if (!next || next.at > end) break;
				timers.shift();
				t = next.at;
				next.fn();
				await flush();
			}
			t = end;
			await flush();
		},
	};
}

// A PHP run that takes ms on the fake clock, and records how many runs overlap.
function harness(opts = {}) {
	const c = fakeClock();
	const events = [];
	const lock = createPhpLock({ staleMs: 60000, now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer, log: (e) => events.push(e), ...opts });
	let live = 0, maxLive = 0, stales = 0;
	const job = (ms, val) => () => new Promise((res) => { live++; maxLive = Math.max(maxLive, live); c.setTimer(() => { live--; res(val); }, ms); });
	const stuck = () => () => new Promise(() => { live++; maxLive = Math.max(maxLive, live); });
	const run = (fn, o = {}) => lock.run(fn, { onStale: () => stales++, ...o });
	return { c, lock, events, job, stuck, run, get maxLive() { return maxLive; }, get stales() { return stales; } };
}

// The rule before this change (index.js withPhp at 8c14ce7): a waiter that WAITED LOCK_STALE_MS goes on
// with a new runtime, whatever the run ahead is doing. Kept here as the control.
function oldRule(c, staleMs, onStale) {
	let q = Promise.resolve();
	return (fn) => {
		const prev = q;
		const run = (async () => {
			let timer;
			const stale = await Promise.race([prev.then(() => false, () => false), new Promise((ok) => (timer = c.setTimer(() => ok(true), staleMs)))]);
			c.clearTimer(timer);
			if (stale) onStale();
			return fn();
		})();
		q = run.catch(() => {});
		return run;
	};
}

test('runs one at a time, in arrival order, and returns each result', async () => {
	const h = harness();
	const order = [];
	const ps = [1, 2, 3].map((i) => h.run(() => h.job(1000, i)().then((v) => (order.push(v), v))));
	await h.c.advance(5000);
	assert.deepEqual(await Promise.all(ps), [1, 2, 3]);
	assert.deepEqual(order, [1, 2, 3]);
	assert.equal(h.maxLive, 1);
});

test('a deep queue of healthy runs never boots a second runtime (the step 0 defect), while the old rule does', async () => {
	// 8 checkouts of 10 s each, queued at once: the last waits 70 s, past the 60 s stale line.
	const h = harness();
	const ps = Array.from({ length: 8 }, (_, i) => h.run(h.job(10000, i)));
	await h.c.advance(100000);
	assert.deepEqual(await Promise.all(ps), [0, 1, 2, 3, 4, 5, 6, 7]);
	assert.equal(h.stales, 0, 'no stale drop: every run ahead was making progress');
	assert.equal(h.maxLive, 1, 'never two PHP runs at once');
	// Control: the same queue under the old rule goes stale and runs two at once.
	const c = fakeClock();
	let oldStales = 0, live = 0, maxLive = 0;
	const old = oldRule(c, 60000, () => oldStales++);
	const job = (ms) => () => new Promise((res) => { live++; maxLive = Math.max(maxLive, live); c.setTimer(() => { live--; res(); }, ms); });
	const ops = Array.from({ length: 8 }, () => old(job(10000)));
	await c.advance(100000);
	await Promise.all(ops);
	assert.ok(oldStales > 0, 'the control must reproduce the defect, or this test cannot fail');
	assert.ok(maxLive > 1);
});

test('a run that is itself stuck past the stale line still frees the lock (the Free-tier CPU kill)', async () => {
	const h = harness();
	h.run(h.stuck());
	const p = h.run(h.job(1000, 'next'));
	await h.c.advance(59000);
	assert.equal(h.stales, 0);
	await h.c.advance(3000);
	assert.equal(h.stales, 1, 'stale once the RUN AHEAD has run 60 s');
	await h.c.advance(2000);
	assert.equal(await p, 'next');
	assert.ok(h.events.some((e) => e.event === 'stale' && e.headMs >= 60000));
});

test('shed: past the bound a waiter answers PHP_SHED at once, and the order behind it holds', async () => {
	const h = harness();
	const a = h.run(h.job(40000, 'a'), { shedMs: 30000 });
	const b = h.run(h.job(1000, 'b'), { shedMs: 30000 });
	const c = h.run(h.job(1000, 'c'));
	await h.c.advance(30500);
	assert.equal(await b, PHP_SHED, 'b waited 30 s behind a 40 s run');
	assert.equal(h.maxLive, 1);
	await h.c.advance(20000);
	assert.equal(await a, 'a');
	assert.equal(await c, 'c', 'c, behind the shed b, ran after a, never beside it');
	assert.equal(h.maxLive, 1);
	const shed = h.events.find((e) => e.event === 'shed');
	assert.ok(shed && shed.waitMs >= 30000 && shed.waitMs < 31000, JSON.stringify(shed));
	assert.equal(typeof shed.depth, 'number');
	assert.equal(h.stales, 0);
});

test('shed at the grant: a head that never yields to timers still cannot pass a waiter over its bound', async () => {
	// Measured on local workerd (b-do, 40 parallel, PHP_QUEUE_SHED_MS=1000): waits up to 2.7 s were GRANTED.
	// A PHP run that does not yield lets no waiter timer fire, and when it ends the turn (a microtask) beats
	// the overdue timer. Here the lock's own timers never fire at all, so only the grant-time check can shed.
	const c = fakeClock();
	const events = [];
	const lock = createPhpLock({ staleMs: 60000, now: c.now, setTimer: () => 0, clearTimer: () => {}, log: (e) => events.push(e) });
	const job = (ms, v) => () => new Promise((res) => c.setTimer(() => res(v), ms));
	const a = lock.run(job(2000, 'a'), { shedMs: 1000 });
	const b = lock.run(job(10, 'b'), { shedMs: 1000 });
	const d = lock.run(job(10, 'd'), { shedMs: 5000 });
	await c.advance(3000);
	assert.equal(await a, 'a');
	assert.equal(await b, PHP_SHED, 'b waited 2 s against a 1 s bound: shed when its turn came');
	assert.equal(await d, 'd', 'd waited 2 s against a 5 s bound: it runs');
	assert.ok(events.some((e) => e.event === 'shed' && e.at === 'grant'), JSON.stringify(events));
});

test('shedMs 0 never sheds; a waiter that never sheds just waits its turn', async () => {
	const h = harness();
	// b waits 50 s, past any shed bound it could have had, and is granted when a ends.
	const a = h.run(h.job(50000, 'a'));
	const b = h.run(h.job(1000, 'b'), { shedMs: 0 });
	await h.c.advance(55000);
	assert.equal(await a, 'a');
	assert.equal(await b, 'b');
	assert.equal(h.stales, 0, 'a ran 50 s, under the stale line: no second runtime');
});

test('logs: queued with the depth, granted after a wait, and nothing for an uncontended run', async () => {
	const h = harness();
	await Promise.all([h.run(h.job(10, 'solo')), h.c.advance(100)]);
	assert.equal(h.events.length, 0, 'an uncontended run logs nothing');
	const a = h.run(h.job(5000, 'a'));
	const b = h.run(h.job(10, 'b'));
	await h.c.advance(6000);
	await Promise.all([a, b]);
	const q = h.events.find((e) => e.event === 'queued');
	assert.ok(q && q.depth === 1, JSON.stringify(h.events));
	const g = h.events.find((e) => e.event === 'granted');
	assert.ok(g && g.waitMs >= 5000, JSON.stringify(h.events));
	assert.equal(h.lock.waiting, 0);
	assert.equal(h.lock.running, 0);
});

test('a run that throws releases the lock, and the error reaches its caller', async () => {
	const h = harness();
	const a = h.run(() => Promise.reject(new Error('boom')));
	const b = h.run(h.job(10, 'b'));
	await h.c.advance(100);
	await assert.rejects(a, /boom/);
	assert.equal(await b, 'b');
});

test('shedMsFor: no path sheds by default; the setting turns it on for either', () => {
	// #296 run 2 (2026-11-15): a 45 s default on approach A LOWERED checkout completion at 250 concurrent
	// (159 of 215, against 207 of 241 with no shed), while the stale rule alone removed the cascade
	// (0 stale events). So the shed is opt-in on every path.
	assert.deepEqual(shedMsFor({}, false), { ms: 0, source: 'default' });
	assert.deepEqual(shedMsFor({}, true), { ms: 0, source: 'default' });
	assert.deepEqual(shedMsFor({ PHP_QUEUE_SHED_MS: '45000' }, false), { ms: 45000, source: 'PHP_QUEUE_SHED_MS' });
	assert.deepEqual(shedMsFor({ PHP_QUEUE_SHED_MS: '20000' }, true), { ms: 20000, source: 'PHP_QUEUE_SHED_MS' });
	assert.deepEqual(shedMsFor({ PHP_QUEUE_SHED_MS: 'off' }, false), { ms: 0, source: 'PHP_QUEUE_SHED_MS' });
	const bad = shedMsFor({ PHP_QUEUE_SHED_MS: '50' }, false);
	assert.equal(bad.ms, 0, 'a bad value keeps the default: no shed');
	assert.match(bad.refused, /1000 to 120000/);
	assert.equal(shedMsFor({ PHP_QUEUE_SHED_MS: '' }, false).ms, 0);
});

test('#708: a waiter past its start-by bound never runs fn, and its lock lines carry the tag (the call id)', async () => {
	let t = 0; const timers = [];
	const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
	const log = [];
	const lock = createPhpLock({ staleMs: 10 ** 9, now: () => t, setTimer: (fn, ms) => { timers.push({ at: t + ms, fn }); return timers.length; }, clearTimer: () => {}, log: (e) => log.push(e) });
	let ran = 0; let finishHead;
	const head = lock.run(() => new Promise((r) => (finishHead = r)), { tag: { call: 'head-1' } });
	await flush();
	const waiter = lock.run(async () => { ran++; return 'ran'; }, { shedMs: 60000, tag: { call: 'wait-2' } });
	await flush();
	// 60 s pass with the head still running: the waiter's bound passes.
	for (const step of [30000, 30000, 1]) { t += step; for (const x of timers.splice(0).sort((a, b) => a.at - b.at)) if (x.at <= t) x.fn(); else timers.push(x); await flush(); }
	assert.equal(await waiter, PHP_SHED);
	assert.equal(ran, 0, 'the waiter never ran');
	finishHead('done'); assert.equal(await head, 'done');
	const queued = log.find((e) => e.event === 'queued'); const shed = log.find((e) => e.event === 'shed');
	assert.equal(queued && queued.call, 'wait-2', 'the queued line carries the call id');
	assert.equal(shed && shed.call, 'wait-2', 'the shed line carries the call id');
});

test('#708 review 1: SHED beats STALE. A waiter past its bound when the head also passes the stale time never runs', async () => {
	// The defect: check() tested stale first, and the grant-time shed ran only on a normal turn. With the default
	// start-by (60 s) equal to the stale time (60 s), a head run that holds the lock past both took the waiter on
	// the STALE path: onStale dropped the runtime and the waiter RAN fn after its caller was answered.
	let t = 0; let timers = [];
	const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
	const lock = createPhpLock({ staleMs: 60000, now: () => t, setTimer: (fn, ms) => { timers.push({ at: t + ms, fn }); return timers.length; }, clearTimer: () => {} });
	const advance = async (to) => { while (true) { timers.sort((a, b) => a.at - b.at); const n = timers[0]; if (!n || n.at > to) break; timers.shift(); t = n.at; n.fn(); await flush(); } t = to; await flush(); };
	let ran = 0; let stale = 0; let finishHead;
	const head = lock.run(() => new Promise((r) => (finishHead = r)));
	await flush();
	await advance(10000);
	// Queued at 10 s with a 50 s bound: its bound passes at 60 s, the same instant the head passes the stale time.
	const waiter = lock.run(async () => { ran++; return 'ran'; }, { shedMs: 50000, onStale: () => { stale++; } });
	await flush();
	await advance(61000);
	assert.equal(await waiter, PHP_SHED, 'the waiter is shed');
	assert.equal(ran, 0, 'it never ran');
	assert.equal(stale, 0, 'and it did not take the runtime as stale');
	finishHead('done'); assert.equal(await head, 'done');
});
test('#708 review 1: a waiter granted on the STALE path after its bound is still shed at grant, never run', async () => {
	// The timer can be late (a run that does not yield fires no timer): both bounds are overdue at the one check.
	let t = 0; let timers = [];
	const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
	const lock = createPhpLock({ staleMs: 60000, now: () => t, setTimer: (fn, ms) => { timers.push({ at: t + ms, fn }); return timers.length; }, clearTimer: () => {} });
	let ran = 0; let finishHead;
	const head = lock.run(() => new Promise((r) => (finishHead = r)));
	await flush();
	const waiter = lock.run(async () => { ran++; }, { shedMs: 30000 });
	await flush();
	// No timer fires until 90 s (both the 30 s bound and the 60 s stale time are overdue at once).
	t = 90000; for (const x of timers.splice(0)) x.fn(); await flush();
	for (const x of timers.splice(0)) x.fn(); await flush();
	assert.equal(await waiter, PHP_SHED);
	assert.equal(ran, 0);
	finishHead('done'); await head;
});

test('#715 review2 8: a shed line says WHY (start-by or the operator queue-shed bound)', async () => {
	let t = 0; let timers = [];
	const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
	const log = [];
	const lock = createPhpLock({ staleMs: 10 ** 9, now: () => t, setTimer: (fn, ms) => { timers.push({ at: t + ms, fn }); return timers.length; }, clearTimer: () => {}, log: (e) => log.push(e) });
	let finishHead; const head = lock.run(() => new Promise((r) => (finishHead = r)));
	await flush();
	const w = lock.run(async () => 'ran', { shedMs: 1000, shedWhy: 'start-by' });
	await flush(); t = 1500; for (const x of timers.splice(0)) x.fn(); await flush();
	assert.equal(await w, PHP_SHED);
	const shed = log.find((e) => e.event === 'shed');
	assert.equal(shed && shed.why, 'start-by');
	finishHead(); await head;
});

test('#715 review3 5: the grant-time recheck sheds before the grant line, through the tagged logger, and the next waiter runs', async () => {
	let t = 0; const timers = [];
	const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
	const log = [];
	const lock = createPhpLock({ staleMs: 10 ** 9, now: () => t, setTimer: (fn, ms) => { timers.push({ at: t + ms, fn }); return timers.length; }, clearTimer: () => {}, log: (e) => log.push(e) });
	let finishHead; const head = lock.run(() => new Promise((r) => (finishHead = r)));
	await flush();
	let calls = 0; let ran = false;
	const w = lock.run(async () => { ran = true; return 'ran'; }, { shedMs: 60000, shedWhy: 'start-by', tag: { call: 'c9' }, recheck: async () => { calls++; return { late: true, clockMs: 7 }; } });
	const behind = lock.run(async () => 'next');
	await flush();
	t = 2000; finishHead(); await head; await flush();
	assert.equal(await w, PHP_SHED, 'shed by the recheck');
	assert.equal(ran, false, 'it never ran');
	assert.equal(calls, 1);
	const mine = log.filter((e) => e.call === 'c9');
	assert.ok(!mine.some((e) => e.event === 'granted'), 'no grant line for a request that was shed');
	const shed = mine.find((e) => e.event === 'shed');
	assert.ok(shed && shed.at === 'clock' && shed.why === 'start-by' && shed.clockMs === 7 && shed.waitMs === 2000 && 'depth' in shed && 'headMs' in shed, JSON.stringify(shed));
	assert.equal(await behind, 'next', 'the waiter behind it runs');
	// An uncontended run is never rechecked (its clock is the fresh arrival clock).
	let c2 = 0; await lock.run(async () => 'x', { recheck: async () => { c2++; return { late: true }; } });
	assert.equal(c2, 0);
});

// #721: a QUEUED waiter whose caller disconnected (request.signal, with enable_request_signal) sheds and never runs.
// Measured on the edge (#721): a real client disconnect aborts the object's request.signal at 206 to 298 ms, only with
// the flag. A run that has started is never stopped by it.
function sigLock() {
	let t = 0; const timers = [];
	const log = [];
	const lock = createPhpLock({ staleMs: 10 ** 9, now: () => t, setTimer: (fn, ms) => { timers.push({ at: t + ms, fn }); return timers.length; }, clearTimer: () => {}, log: (e) => log.push(e) });
	return { lock, log, at: (v) => { t = v; } };
}
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
test('#721: a waiter sheds the moment its caller disconnects: never runs, why disconnect, no grant line, the next one keeps its order', { timeout: 3000 }, async () => {
	const { lock, log, at } = sigLock();
	let finishHead; let headDone = false;
	const head = lock.run(() => new Promise((r) => (finishHead = r)).then(() => { headDone = true; }));
	await flush();
	const ac = new AbortController(); let ran = false;
	const w = lock.run(async () => { ran = true; }, { signal: ac.signal, tag: { call: 'gone' } });
	let nextRanAfterHead = null;
	const next = lock.run(async () => { nextRanAfterHead = headDone; return 'next'; });
	await flush();
	at(250); ac.abort(); await flush();
	assert.equal(await w, PHP_SHED, 'shed at once, while the head still runs');
	assert.equal(ran, false, 'it never ran');
	const mine = log.filter((e) => e.call === 'gone');
	const shed = mine.find((e) => e.event === 'shed');
	assert.ok(shed && shed.why === 'disconnect' && shed.at === 'wait' && shed.waitMs === 250 && 'depth' in shed && 'headMs' in shed, JSON.stringify(shed));
	assert.ok(!mine.some((e) => e.event === 'granted'), 'no grant line');
	at(2000); finishHead(); await head;
	assert.equal(await next, 'next');
	assert.equal(nextRanAfterHead, true, 'the waiter behind it still waited for the head: no overlap');
});
test('#721: a caller already gone at the grant, or on arrival, sheds without running; a started run is never stopped', { timeout: 3000 }, async () => {
	{
		const { lock, log } = sigLock();
		const ac = new AbortController(); ac.abort(); let ran = false;
		assert.equal(await lock.run(async () => { ran = true; }, { signal: ac.signal }), PHP_SHED, 'gone on arrival: even uncontended');
		assert.equal(ran, false);
		const shed = log.find((e) => e.event === 'shed');
		assert.ok(shed && shed.why === 'disconnect' && shed.at === 'arrive', JSON.stringify(shed));
	}
	{
		const { lock } = sigLock();
		const ac = new AbortController(); let ended = false;
		const r = lock.run(async () => { await flush(); ac.abort(); await flush(); ended = true; return 'ran'; }, { signal: ac.signal });
		assert.equal(await r, 'ran', 'a run that started finishes');
		assert.equal(ended, true);
	}
	{
		// No signal (cron, imports): unchanged.
		const { lock } = sigLock();
		assert.equal(await lock.run(async () => 'x'), 'x');
	}
});
test('#721: the start-by still sheds a waiter whose caller never disconnects', { timeout: 3000 }, async () => {
	const { lock, log, at } = sigLock();
	let finishHead; const head = lock.run(() => new Promise((r) => (finishHead = r)));
	await flush();
	const ac = new AbortController();
	const w = lock.run(async () => 'ran', { signal: ac.signal, shedMs: 1000, shedWhy: 'start-by' });
	await flush(); at(1500); finishHead(); await head;
	assert.equal(await w, PHP_SHED);
	assert.equal(log.find((e) => e.event === 'shed').why, 'start-by');
});

test('#752: a clock shed carries the recheck reason (tick-failed or disconnect), start-by by default', { timeout: 3000 }, async () => {
	for (const why of ['tick-failed', 'disconnect', undefined]) {
		let t = 0; const log = [];
		const lock = createPhpLock({ staleMs: 10 ** 9, now: () => t, setTimer: () => 1, clearTimer: () => {}, log: (e) => log.push(e) });
		let finishHead; const head = lock.run(() => new Promise((r) => (finishHead = r)));
		for (let i = 0; i < 20; i++) await Promise.resolve();
		const w = lock.run(async () => 'ran', { recheck: async () => ({ late: true, clockMs: 0, ...(why ? { why } : {}) }) });
		for (let i = 0; i < 20; i++) await Promise.resolve();
		finishHead(); await head;
		assert.equal(await w, PHP_SHED);
		const shed = log.find((e) => e.event === 'shed');
		assert.equal(shed.at, 'clock'); assert.equal(shed.why, why || 'start-by', String(why));
	}
});

test('#754: EVERY recheck logs its outcome (event recheck: late, clockMs, tick, err), granted or shed', { timeout: 3000 }, async () => {
	let t = 0; const log = [];
	const lock = createPhpLock({ staleMs: 10 ** 9, now: () => t, setTimer: () => 1, clearTimer: () => {}, log: (e) => log.push(e) });
	let finishHead; const head = lock.run(() => new Promise((r) => (finishHead = r)));
	for (let i = 0; i < 20; i++) await Promise.resolve();
	const w = lock.run(async () => 'ran', { tag: { call: 'h1' }, recheck: async () => ({ late: false, clockMs: 15000, tick: 'error', err: 'refused 1042' }) });
	for (let i = 0; i < 20; i++) await Promise.resolve();
	finishHead(); await head;
	assert.equal(await w, 'ran', 'a healthy waiter runs');
	const rc = log.find((e) => e.event === 'recheck' && e.call === 'h1');
	assert.ok(rc && rc.late === false && rc.clockMs === 15000 && rc.tick === 'error' && rc.err === 'refused 1042', JSON.stringify(rc));
});

// #1060 (measured on cf759hl, 2026-11-20): a head that ran 60 s took the lock as STALE, the waiter booted a SECOND
// runtime beside the live one, and the isolate died of memory with every queued request. Now: a head that is still
// making PROGRESS (progress(): each PHP bridge message) is never stale; and a stale head is never taken over on the
// request paths (staleAction shed: the waiter answers PHP_SHED, a retryable 503) nor by background runs (wait).
test('#1060: a SLOW head that keeps making progress past 60 s is never stale: the waiter waits, and never two runs at once', async () => {
	const h = harness({ stallMs: 30000 });
	const slow = () => new Promise((res) => {
		// a 70 s run with a bridge message (a query) every 5 s
		let n = 0;
		const tick = () => { n++; h.lock.progress(); if (n >= 14) res('slow'); else h.c.setTimer(tick, 5000); };
		h.c.setTimer(tick, 5000);
	});
	const a = h.run(slow, { staleAction: 'shed' });
	const b = h.run(h.job(1000, 'next'), { staleAction: 'shed' });
	await h.c.advance(80000);
	assert.equal(await a, 'slow');
	assert.equal(await b, 'next', 'the waiter ran after the slow head, not beside it');
	assert.equal(h.stales, 0);
	assert.ok(!h.events.some((e) => e.event === 'stale'), 'no stale event');
});

test('#1060: a STALLED head (no progress 30 s, executing 60 s) sheds the request waiter; it never boots beside it', async () => {
	const h = harness({ stallMs: 30000 });
	h.run(h.stuck(), { staleAction: 'shed' });
	const p = h.run(h.job(1000, 'next'), { staleAction: 'shed' });
	await h.c.advance(62000);
	assert.equal(await p, PHP_SHED, 'shed with a retryable answer');
	assert.equal(h.stales, 0, 'onStale (drop and boot) never ran');
	assert.equal(h.maxLive, 1, 'never a second run beside the stuck one');
	const ev = h.events.find((e) => e.event === 'shed' && e.why === 'stuck');
	assert.ok(ev, 'the shed line says stuck');
	// a new arrival behind the stuck head sheds quickly too, not after another 60 s
	const q = h.run(h.job(1000, 'later'), { staleAction: 'shed' });
	await h.c.advance(2000);
	assert.equal(await q, PHP_SHED);
});

test('#1060: a background run (staleAction wait) behind a stalled head keeps waiting, never runs beside it, and runs when it ends', async () => {
	const h = harness({ stallMs: 30000 });
	let end;
	h.run(() => new Promise((res) => { end = res; }), { staleAction: 'shed' });
	const p = h.run(h.job(1000, 'cron'), { staleAction: 'wait' });
	await h.c.advance(120000);
	assert.equal(h.stales, 0);
	end('done');
	await h.c.advance(2000);
	assert.equal(await p, 'cron');
});

test('#1060: without stallMs and staleAction the old takeover still works (the control the earlier tests pin)', async () => {
	const h = harness();
	h.run(h.stuck());
	const p = h.run(h.job(1000, 'next'));
	await h.c.advance(64000);
	assert.equal(await p, 'next');
	assert.equal(h.stales, 1);
});

test('#1060 index.js: progress on every bridge message, stallMs on the lock, shed on both request paths, nothing takes over', () => {
	const src = engineSrc();
	assert.match(src, /async function routePhpMessage\(workerState, raw, epoch\) \{\n\tconst \{[^}]*\} = workerState;\n\tphpLock\.progress\(\);/);
	assert.match(src, /createPhpLock\(\{ staleMs: LOCK_STALE_MS, stallMs: LOCK_STALL_MS, staleAction: 'wait',/);
	assert.equal((src.match(/staleAction: 'shed'/g) || []).length, 3, 'the object run, Worker run and reader snapshot');
	assert.match(src, /function withPhp\(fn, \{[^}]*staleAction = 'wait', gate = true \} = \{\}\)/, 'every other run waits');
	assert.match(src, /scheduleSnapshot: async fn => \{\s*const result = await withPhp\(fn, \{ tag: replicaSnapshotTag, staleAction: 'shed' \}\);\s*return result === PHP_SHED \? \{ fallback: 'primary-busy' \} : result;/);
});

// #1101 (the lead): the lock logged only queued and granted, so a run that never finished was invisible in a load run. It
// now logs released (ranMs, outcome ok or threw) for every run that was contended or ran 1 s or more, so each
// queued or granted line has its end. An uncontended short run still logs nothing.
test('#1101 released: a contended run logs released with ranMs and outcome; an uncontended short run logs nothing', async () => {
	const h = harness();
	const a = h.run(h.job(200, 'a'));
	const b = h.run(h.job(300, 'b'));
	await h.c.advance(1000);
	assert.equal(await a, 'a');
	assert.equal(await b, 'b');
	const rel = h.events.filter((e) => e.event === 'released');
	assert.equal(rel.length, 1, 'only the contended run (b queued behind a); a ran alone for 200 ms');
	assert.equal(rel[0].outcome, 'ok');
	assert.equal(rel[0].ranMs, 300);
});
test('#1101 released: a run that throws logs outcome threw; a run of 1 s or more logs even uncontended', async () => {
	const h = harness();
	const long = h.run(h.job(1500, 'x'));
	await h.c.advance(2000);
	await long;
	let rel = h.events.filter((e) => e.event === 'released');
	assert.equal(rel.length, 1);
	assert.equal(rel[0].ranMs, 1500);
	const h2 = harness();
	const first = h2.run(h2.job(100, 1));
	const bad = h2.run(() => Promise.reject(new Error('php fatal')));
	await h2.c.advance(500);
	await first;
	await assert.rejects(bad, /php fatal/);
	rel = h2.events.filter((e) => e.event === 'released');
	assert.equal(rel.length, 1);
	assert.equal(rel[0].outcome, 'threw');
});

// #1101 arm 3 (strummer, cf759hx, Workers Observability): two runs on one isolate were GRANTED 1 ms apart and OVERLAPPED
// (bdf210e0 granted .294, released .565; bf5e7653 granted .295, released .299), and the second was cancelled as hung while
// the first logged workerd's "promise resolved from a different request context". pump() granted a waiter by resolving its
// promise, but the waiter took the slot (blocking++) only when its continuation ran. In that gap blocking is 0 and the queue
// is not empty, so a new arrival's pump (run: if (blocking === 0) pump()) granted a SECOND waiter. On workerd a continuation
// resolved from another request's context runs later, through its own context, so the gap is real time. The grant must take
// the slot synchronously, inside pump.
test('#1101 DOUBLE GRANT: an arrival between a grant and the granted waiter continuation never starts a second run', async () => {
	const h = harness();
	const a = h.run(h.job(100, 'a'));
	const b = h.run(h.job(100, 'b'));
	const c = h.run(h.job(100, 'c'));
	let d = null;
	// The arrival lands right after a's release (its promise settles after the lock's finally pumped b), before b's
	// continuation has taken the slot.
	a.then(() => { d = h.run(h.job(100, 'd')); });
	await h.c.advance(1000);
	assert.equal(h.maxLive, 1, 'never two runs at once (maxLive ' + h.maxLive + ')');
	assert.deepEqual([await a, await b, await c, await d], ['a', 'b', 'c', 'd']);
});

// #1116 review (the lead): pump() now takes the slot before the waiter's continuation runs. If that continuation NEVER runs
// (workerd drops a cross-context continuation, or the request is cancelled), nothing released the reserved slot: headSince
// was never set, so the stale line never fired, and every later request queued behind a ghost. A grant that has not
// started within GRANT_START_MS is abandoned (grant-abandoned): the slot is freed and the next waiter pumped. The check
// runs in every waiter's own tick and at every arrival, so it needs no timer in the dead request's context. A late
// continuation that finds its grant abandoned never runs: PHP_SHED, why grant-lost.
test('#1116 GHOST: a granted waiter whose continuation never runs does not wedge the lock', async () => {
	// Call 1 is a's own grant on arrival (it never waits on go); call 2 is the ghost's grant, which is dropped.
	let calls = 0;
	const h = harness({ deliverGrant: (go) => { calls++; if (calls === 2) return; go(); } });
	const a = h.run(h.job(100, 'a'));
	const ghost = h.run(h.job(100, 'ghost')); // its grant is never delivered
	let cDone = false;
	const c = h.run(h.job(100, 'c')).then((v) => { cDone = true; return v; });
	await h.c.advance(1000);
	assert.equal(await a, 'a');
	assert.equal(cDone, false, 'within the bound c still waits behind the ghost grant');
	await h.c.advance(6000);
	assert.equal(cDone, true, 'past GRANT_START_MS the ghost grant is abandoned and c runs');
	assert.equal(await c, 'c');
	assert.equal(h.maxLive, 1);
	assert.ok(h.events.some((e) => e.event === 'grant-abandoned'));
	void ghost;
});
test('#1116 GHOST: a continuation that arrives after its grant was abandoned never runs (PHP_SHED, grant-lost)', async () => {
	let late = null;
	let calls = 0;
	const h = harness({ deliverGrant: (go) => { calls++; if (calls === 2) { late = go; return; } go(); } });
	const a = h.run(h.job(100, 'a'));
	const b = h.run(h.job(100, 'b'));
	const c = h.run(h.job(100, 'c'));
	await h.c.advance(7000); // b's grant abandoned at 5 s; c ran
	assert.equal(await c, 'c');
	late(); // b's continuation finally arrives
	await h.c.advance(1000);
	assert.equal(await b, PHP_SHED);
	assert.ok(h.events.some((e) => e.event === 'shed' && e.why === 'grant-lost'));
	assert.equal(h.maxLive, 1);
	void a;
});

// bd1201 (#1571): a stuck head is ENDED. The waiter that finds it stuck is shed (503) and onStuck runs once; the lock is freed by
// forceRelease, so the NEXT request runs; the ended run's own end does not free the queue a second time.
test('#1571 a stuck head: the shed waiter triggers onStuck; forceRelease frees the lock for the next run; the late end does not double-free', async () => {
	const h = harness({ staleMs: 5000, stallMs: 2000, staleAction: 'shed' });
	let resolveHead;
	const head = h.run(() => new Promise((res) => { resolveHead = res; }), { staleAction: 'shed' });
	let stuckCalls = 0;
	const w1 = h.run(h.job(10, 'w1'), { staleAction: 'shed', onStuck: (i) => { stuckCalls++; h.lock.forceRelease({ why: 'test' }); } });
	await h.c.advance(7000);
	assert.equal(await w1, PHP_SHED, 'the waiter that found the head stuck is shed');
	assert.equal(stuckCalls, 1, 'onStuck ran once');
	assert.ok(h.events.some((e) => e.event === 'stuck-released' && e.why === 'test'), 'logged');
	const next = h.run(h.job(10, 'next'), { staleAction: 'shed' });
	await h.c.advance(100);
	assert.equal(await next, 'next', 'the next request runs: the lock is free');
	resolveHead('late');
	await h.c.advance(10);
	assert.equal(await head, 'late', 'the ended run settles on its own');
	const after = h.run(h.job(10, 'after'), { staleAction: 'shed' });
	await h.c.advance(100);
	assert.equal(await after, 'after', 'and its late end did not wedge or double-free the queue');
	assert.equal(h.lock.running, 0);
});
test('#3793 a reader snapshot waiting behind a stuck primary ends it and takes a fixed fallback', async () => {
	const h = harness({ staleMs: 5000, stallMs: 2000, staleAction: 'wait' });
	let resolveHead;
	const head = h.run(() => new Promise((res) => { resolveHead = res; }));
	await h.c.advance(0);
	let stuckCalls = 0, scans = 0;
	const object = { env: {} };
	const schedule = async (fn) => {
		const result = await h.run(fn, { staleAction: 'shed', onStuck: () => {
			stuckCalls++;
			h.lock.forceRelease({ why: 'reader-snapshot' });
		} });
		return result === PHP_SHED ? { fallback: 'primary-busy' } : result;
	};
	const reader = observe(object, null, schedule, () => { scans++; return {}; });
	await h.c.advance(7000);
	assert.deepEqual(await reader, { fallback: 'primary-busy' });
	assert.equal(stuckCalls, 1);
	assert.equal(scans, 0, 'a stale image is never captured');
	const next = h.run(async () => 'primary');
	await h.c.advance(0);
	assert.equal(await next, 'primary', 'the primary lock is free again');
	resolveHead('late');
	await h.c.advance(0);
	assert.equal(await head, 'late');
});
test('#1571 forceRelease: false with no head; configure changes the bounds; a head that is making progress is not stuck', async () => {
	const h = harness({ staleMs: 60000, stallMs: 30000, staleAction: 'shed' });
	assert.equal(h.lock.forceRelease(), false);
	h.lock.configure({ staleMs: 3000, stallMs: 1000 });
	h.run(h.stuck(), { staleAction: 'shed' });
	let stuckCalls = 0;
	const w = h.run(h.job(1, 'w'), { staleAction: 'shed', onStuck: () => { stuckCalls++; } });
	for (let i = 0; i < 6; i++) { await h.c.advance(500); h.lock.progress(); }
	await h.c.advance(100);
	assert.equal(stuckCalls, 0, 'progress every 500 ms: slow is not stuck');
	await h.c.advance(5000);
	assert.equal(await w, PHP_SHED); assert.equal(stuckCalls, 1, 'no progress past the bounds: stuck');
});

test('#1571 progressWhileInFlight: progress every second while a call is in flight, NOT past the 300 s cap, and stop() ends it', () => {
	assert.equal(OUTBOUND_PROGRESS_CAP_MS, 300000);
	let t = 0, ticks = 0, tick = null, cleared = false;
	const stop = progressWhileInFlight(() => { ticks++; }, { now: () => t, setIv: (fn, ms) => { assert.equal(ms, 1000); tick = fn; return 7; }, clearIv: (id) => { assert.equal(id, 7); cleared = true; } });
	for (t = 1000; t <= 299000; t += 1000) tick();
	assert.equal(ticks, 299, 'progress on every tick inside the cap');
	t = 300000; tick(); t = 450000; tick();
	assert.equal(ticks, 299, 'a call past 300 s is no longer progress, whatever timeout PHP asked for');
	stop(); assert.equal(cleared, true);
});
test('#1571 index.js: the outbound call keeps the lock alive through the capped helper, for the run that sent it only', () => {
	const src = engineSrc();
	assert.match(src, /const stopKeep = progressWhileInFlight\(\(\) => \{ if \(epoch === workerState\.runEpoch\) phpLock\.progress\(\); \}\);/);
	assert.match(src, /try \{ return JSON\.stringify\(await httpOp\(m\.http, httpContext\)\); \} finally \{ stopKeep\(\); \}/);
});

test('#1359: a run is registered with waitUntil, a rejection included, and returns unchanged', async () => {
	const waited = [];
	const ctx = { waitUntil: (p) => waited.push(p) };
	const ok = Promise.resolve(7);
	assert.equal(keepRunAlive(ctx, ok), ok);
	const bad = Promise.reject(new Error('php fatal'));
	assert.equal(keepRunAlive(ctx, bad), bad);
	await assert.rejects(bad, /php fatal/);
	await Promise.all(waited);
	assert.equal(waited.length, 2);
	assert.equal(keepRunAlive(null, ok), ok);
});

test('#1359: a run and a waiter with a ctx are registered with waitUntil; without one nothing is', async () => {
	const h = harness();
	const waited = [];
	const ctx = { waitUntil: (p) => waited.push(p) };
	const a = h.lock.run(h.job(10, 'a'), { ctx });
	const b = h.lock.run(h.job(10, 'b'), { ctx });
	const c = h.lock.run(h.job(10, 'c'));
	await h.c.advance(100);
	assert.deepEqual(await Promise.all([a, b, c]), ['a', 'b', 'c']);
	assert.equal(waited.length, 2);
	await Promise.all(waited);
	const bad = h.lock.run(async () => { throw new Error('php fatal'); }, { ctx });
	await assert.rejects(bad, /php fatal/);
	await waited[2]; // the registered promise never rejects
});


test('#1359: every approach A request path gives the lock its request ctx and its client signal', () => {
	const src = engineSrc();
	const from = src.indexOf('async serve(req, env, ctx) {');
	const serve = src.slice(from, src.indexOf('\n};\n', from));
	const shadow = 'const withPhp = (fn, o) => withRequestPhp(ctx, clientSignal, fn, o);';
	assert.ok(serve.includes('const clientSignal = req.signal;') && serve.indexOf('const clientSignal = req.signal;') < serve.indexOf('req = new Request(req)'), 'the signal of the request as it arrived');
	assert.ok(serve.indexOf(shadow) > 0 && serve.indexOf(shadow) < serve.indexOf('await withPhp('), 'shadowed before the first lock use');
	assert.doesNotMatch(serve, /phpLock\.run\(/, 'no path goes to the lock around withPhp');
	assert.equal((serve.match(/wpCliRuntime/g) || []).length, (serve.match(/\{ \.\.\.wpCliRuntime, withPhp \}/g) || []).length, 'the module withPhp in wpCliRuntime is overridden');
	const made = src.match(/^function withRequestPhp\(ctx, signal, fn, o = \{\}\) \{\n[\s\S]*?\n\}/m)[0];
	const seen = new Function('withPhp', `${made}; return withRequestPhp;`)((fn, o) => o)('CTX', 'SIGNAL', () => {}, { shedMs: 7 });
	assert.deepEqual(seen, { shedMs: 7, ctx: 'CTX', signal: 'SIGNAL', endOnCancel: true });
	const lockCall = src.slice(src.indexOf('\nfunction withPhp('), src.indexOf('\nfunction withRequestPhp('));
	for (const line of ['\n\t\t\tsignal,', '\n\t\t\tctx,', '\n\t\t\tendOnCancel,']) assert.ok(lockCall.includes(line), 'withPhp hands the lock ' + line.trim());
	const abandon = src.slice(src.indexOf('async function abandonRun('), src.indexOf('freeHead({ epoch: runEpoch });'));
	assert.ok(abandon.indexOf('endDbRun(dbHandler);') > 0 && abandon.indexOf('endDbRun(dbHandler);') < abandon.indexOf('await '), 'an ended run loses its connection before any await');
});

// #1359: a lock whose onStuck does what index.js abandonRun does to the lock, and a signal that counts its listeners.
function cancelHarness(opts = {}) {
	const c = fakeClock();
	const events = [];
	const timers = new Set();
	const setTimer = (fn, ms) => { const id = c.setTimer(() => { timers.delete(id); fn(); }, ms); timers.add(id); return id; };
	const clearTimer = (id) => { timers.delete(id); c.clearTimer(id); };
	const lock = createPhpLock({ staleMs: 60000, now: c.now, setTimer, clearTimer, log: (e) => events.push(e), ...opts });
	const ended = [];
	const onStuck = (info) => { ended.push({ at: c.now(), ...info }); lock.forceRelease(); };
	const caller = () => {
		const ac = new AbortController();
		const real = ac.signal;
		let listeners = 0;
		const signal = {
			get aborted() { return real.aborted; },
			addEventListener: (t, f, o) => { listeners++; real.addEventListener(t, f, o); },
			removeEventListener: (t, f) => { listeners--; real.removeEventListener(t, f); },
		};
		return { signal, leave: () => ac.abort(), get listeners() { return listeners; } };
	};
	const run = (fn, who, o = {}) => lock.run(fn, { signal: who && who.signal, endOnCancel: true, onStuck, staleAction: 'shed', ...o });
	return { c, lock, events, ended, caller, run, timers };
}
const never = () => new Promise(() => {});
const turns = async (c) => { await c.advance(0); };

test('#1359: a holder cancelled in a query is ended after 25 s, and the next request runs', async () => {
	const h = cancelHarness();
	const gone = h.caller();
	h.run(never, gone);
	await turns(h.c);
	const next = h.run(async () => 'ran', h.caller());
	gone.leave();
	await h.c.advance(24999);
	assert.equal(h.ended.length, 0, 'the run has this long to end itself');
	await h.c.advance(1);
	assert.deepEqual(h.ended.map((e) => e.why), ['cancelled']);
	assert.equal(await next, 'ran');
	assert.ok(h.events.some((e) => e.event === 'holder-cancelled'));
});

test('#1359: a holder cancelled with a full queue: waiters that left take no grant, and the rest run', async () => {
	const h = cancelHarness();
	const holder = h.caller();
	h.run(never, holder);
	await turns(h.c);
	const ran = [];
	const callers = Array.from({ length: 20 }, () => h.caller());
	const results = callers.map((who, i) => h.run(async () => { ran.push(i); return i; }, who));
	for (let i = 0; i < 20; i += 2) callers[i].leave();
	assert.equal(h.lock.waiting, 10, 'they leave the queue in the abort itself, with no continuation');
	holder.leave();
	await h.c.advance(25000);
	await h.c.advance(1000);
	assert.deepEqual(ran, [1, 3, 5, 7, 9, 11, 13, 15, 17, 19]);
	assert.equal((await results[0]), PHP_SHED);
	assert.equal(h.events.filter((e) => e.event === 'grant-abandoned').length, 0);
	assert.equal(h.lock.waiting, 0);
});

test('#1359: a waiter cancelled after its grant gives it back at once, when its continuation never runs', async () => {
	const h = cancelHarness({ deliverGrant: () => {} });
	let free;
	h.run(() => new Promise((r) => { free = r; }), h.caller());
	await turns(h.c);
	const gone = h.caller();
	h.run(async () => 'never', gone);
	const next = h.caller();
	h.run(async () => 'next', next);
	free();
	await turns(h.c);
	gone.leave();
	assert.equal(h.lock.waiting, 1, 'the next waiter is left');
	assert.equal(h.events.filter((e) => e.event === 'shed' && e.why === 'disconnect').length, 1);
	assert.equal(h.events.filter((e) => e.event === 'grant-abandoned').length, 0, 'no 5 s ghost for the one that left');
	next.leave();
	assert.equal(h.lock.waiting, 0);
});

test('#1359: a run that ends by itself leaves no listener and no timer, and is not ended again', async () => {
	const h = cancelHarness();
	for (const cancelled of [false, true]) {
		const who = h.caller();
		let done;
		const run = h.run(() => new Promise((r) => { done = r; }), who);
		await turns(h.c);
		if (cancelled) who.leave();
		done('ok');
		assert.equal(await run, 'ok');
		assert.equal(who.listeners, 0);
		assert.equal(h.timers.size, 0);
	}
	await h.c.advance(60000);
	assert.equal(h.ended.length, 0);
});

test('#1359: the old run that settles late does not release the lock of the run that followed', async () => {
	const h = cancelHarness();
	const gone = h.caller();
	let late;
	h.run(() => new Promise((r) => { late = r; }), gone);
	await turns(h.c);
	gone.leave();
	await h.c.advance(25000);
	let done;
	h.run(() => new Promise((r) => { done = r; }), h.caller());
	await turns(h.c);
	let third = false;
	h.run(async () => { third = true; }, h.caller());
	late('old');
	await turns(h.c);
	await h.c.advance(2000);
	assert.equal(third, false, 'never two PHP runs: the new run still has the lock');
	done();
	await turns(h.c);
	await h.c.advance(1000);
	assert.equal(third, true);
});

test('#1359: when the timer of a cancelled holder does not fire, the next arrival ends it', async () => {
	const h = cancelHarness({ setTimer: (fn, ms) => (ms === 25000 ? 0 : h.c.setTimer(fn, ms)), clearTimer: () => {} });
	const gone = h.caller();
	h.run(never, gone);
	await turns(h.c);
	gone.leave();
	await h.c.advance(29999);
	h.run(never, h.caller()).catch(() => {});
	assert.equal(h.ended.length, 0);
	await h.c.advance(1);
	const next = h.run(async () => 'ran', h.caller());
	await turns(h.c);
	await h.c.advance(1000);
	assert.equal(h.ended.length, 1);
	assert.ok(next);
});

test('#1359: without endOnCancel (a Durable Object run) a caller that leaves does not end the run', async () => {
	const h = cancelHarness();
	const gone = h.caller();
	h.run(never, gone, { endOnCancel: false });
	await turns(h.c);
	gone.leave();
	await h.c.advance(60000);
	assert.equal(h.ended.length, 0);
});

test('#1359: the end of a cancelled run frees the lock once, also when it awaits after the release', async () => {
	const h = cancelHarness();
	const gone = h.caller();
	let resume;
	// As abandonRun does with frame files to delete: the lock is freed, then more work is awaited.
	const onStuck = async () => { h.lock.forceRelease(); await new Promise((r) => { resume = r; }); };
	h.run(never, gone, { onStuck });
	await turns(h.c);
	let running = false;
	h.run(() => { running = true; return never(); }, h.caller());
	let beside = false;
	h.run(async () => { beside = true; }, h.caller());
	gone.leave();
	await h.c.advance(25000);
	assert.equal(running, true, 'the next run started while the end still waits');
	resume();
	await turns(h.c);
	await h.c.advance(2000);
	assert.equal(beside, false, 'never two PHP runs');
});

test('#1359: the timer of a cancelled run that no longer holds the lock ends nothing', async () => {
	const h = cancelHarness();
	const gone = h.caller();
	h.run(never, gone);
	await turns(h.c);
	gone.leave();
	assert.equal(h.lock.forceRelease(), true, 'another path freed the lock first');
	h.run(never, h.caller());
	await turns(h.c);
	await h.c.advance(25000);
	assert.equal(h.ended.length, 0, 'the run that holds the lock now is not ended');
});

// #4913: two shed-path waiters end the same stuck run. abandonRun is the text of index.js, on the real lock.
function abandonHarness({ deleteFrameR2, deadline = (fn, ms) => setTimeout(fn, ms), keys = ['k'], log = () => {}, sqlStorage = {} }) {
	const h = cancelHarness({ stallMs: 30000 });
	const state = { drops: 0, mailState: { tickMail: null, pendingEmails: [] }, cron: { cronMoreGate: null }, oc: [] };
	const text = engineSrc().match(/^async function abandonRun\(info = \{\}\) \{\n[\s\S]*?\n\}/m)[0];
	const made = new Function('phpLock', 'deleteFrameR2', 'setTimeout', 'clearTimeout', 'ENDED_R2_DELETE_MS', 'state', 'log', 'sqlStorage', 'resetIfForeignKeysOff', `
		let runEpoch = 0, liveRuns = 1, runRelease = null, runtimeDrops = 0, ENV = {};
		const holdEndedRunMail = () => { state.mailState.pendingEmails = []; }, endDbRun = () => {}, dbHandler = null;
		const dbState = { sqlDb: {}, sqlStorage, undoLog: { rollbackFrame: (db, storage, opts) => (state.ended = opts?.ended, runEpoch === 1 ? { req: 'r1', r2: ${JSON.stringify(keys)}, undone: 1 } : null) } };
		const ocReqForget = () => { state.oc.push('forgot'); }, oc = {}, mailState = state.mailState, cron = state.cron, rt = { bootPromise: null };
		const isolatePhpGate = null; // readers off: no isolate lease exists in the main-path test harness
		const dropRuntime = () => { state.drops++; }, ISOLATE_ID = 'i', console = { log };
		${text}
		return abandonRun;`);
	const abandonRun = made(h.lock, deleteFrameR2, deadline, clearTimeout, 20, state, log, sqlStorage, resetIfForeignKeysOff);
	const seen = { executing: 0, most: 0, started: 0 };
	const body = () => { seen.started++; seen.most = Math.max(seen.most, ++seen.executing); return never(); };
	return { ...h, state, seen, abandonRun, body };
}
const stuckWithQueue = async (h) => {
	let settle;
	h.run(() => new Promise((r) => { settle = r; }), null);
	await turns(h.c);
	const sheds = [1, 2].map(() => h.run(async () => 'ran', null, { onStuck: h.abandonRun }));
	h.run(h.body, null, { staleAction: 'wait' });
	h.run(h.body, null, { staleAction: 'wait' });
	await h.c.advance(60000);
	await turns(h.c);
	return { sheds, settle: () => settle() };
};
test('#5037 the end of a stuck run tells the rollback that the run is ended', async () => {
	const h = abandonHarness({ deleteFrameR2: async () => true });
	const { settle } = await stuckWithQueue(h);
	assert.equal(h.state.ended, true);
	settle();
});

const assertNextRunKeepsIts = async (h) => {
	h.state.mailState.tickMail = 'next';
	h.state.cron.cronMoreGate = 'next';
	const { drops, oc } = h.state;
	const forgot = oc.length;
	await new Promise((r) => setTimeout(r, 40));
	await turns(h.c);
	assert.equal(h.seen.started, 1, 'one queued run started');
	assert.equal(h.seen.most, 1, 'never two PHP runs');
	assert.equal(h.state.drops, drops, 'its runtime');
	assert.equal(h.state.mailState.tickMail, 'next', 'its mail');
	assert.equal(h.state.cron.cronMoreGate, 'next');
	assert.equal(h.state.oc.length, forgot, 'its opcode cache state');
};

test('#4913: two shed waiters and a slow R2 delete end the stuck run once; the next run keeps its lock and state', async () => {
	let finish, deletes = 0;
	const h = abandonHarness({ deleteFrameR2: () => { deletes++; return new Promise((r) => { finish = r; }); }, deadline: () => 0 });
	const q = await stuckWithQueue(h);
	assert.equal(h.seen.started, 0, 'no run starts during the delete');
	q.settle(); // the ended run settles by itself, during the delete
	await turns(h.c);
	await h.c.advance(2000);
	assert.equal(h.seen.started, 0, 'also not when the ended run settles');
	finish();
	await turns(h.c);
	assert.equal(deletes, 1);
	assert.equal(h.state.drops, 1);
	await assertNextRunKeepsIts(h);
	assert.equal((await Promise.all(q.sheds)).every((v) => typeof v === 'symbol'), true);
});

for (const [name, deleteFrameR2] of [['throws', async () => { throw new Error('R2 down'); }], ['never answers', () => never()]]) {
	test(`#4913: the lock comes free when the R2 delete ${name}`, async () => {
		const h = abandonHarness({ deleteFrameR2 });
		await stuckWithQueue(h);
		await new Promise((r) => setTimeout(r, 40));
		await turns(h.c);
		await assertNextRunKeepsIts(h);
	});
}

test('#4913: an end that was cancelled with its request is done again by a later waiter', async () => {
	const h = abandonHarness({ deleteFrameR2: () => never(), deadline: () => 0 }); // the timer never fires
	await stuckWithQueue(h);
	assert.equal(h.seen.started, 0);
	await h.c.advance(CLAIM_EXPIRY_MS);
	h.run(async () => 'ran', null, { onStuck: h.abandonRun });
	await h.c.advance(2000);
	await turns(h.c);
	assert.equal(h.seen.started, 1);
	assert.equal(h.seen.most, 1);
});

// #4913: the delete loop of the ended run and a write of the next run, with the real r2-ops on a bucket whose
// deletes answer only when the test says so (the delete applies when it answers).
function slowBucket(names) {
	const files = new Map(names.map((n) => [n, 'old']));
	const held = [];
	return {
		files, held,
		answerAll: async () => { while (held.length) held.shift()(); await new Promise((r) => setImmediate(r)); },
		head: async (k) => (files.has(k) ? { size: 3 } : null),
		get: async (k) => (files.has(k) ? { body: files.get(k), httpMetadata: {} } : null),
		put: async (k) => { files.set(k, 'new'); },
		delete: (k) => new Promise((r) => { held.push(() => { files.delete(k); r(); }); }),
	};
}
const IMAGES = { input: () => ({ transform() { return this; }, output: async () => ({ response: () => new Response('new') }) }) };
const writers = {
	put: (key) => ({ op: 'put', key, body: btoa('new') }),
	'copy target': (key) => ({ op: 'copy', from: 'src', to: key }),
	'image target': (key) => ({ op: 'image', src: 'src', dest: key, format: 'image/webp' }),
};
async function endedWithSlowDelete(names, log) {
	const bucket = slowBucket([...names, 'src']);
	const r2State = { dbState: { sqlDb: null, undoLog: null }, stats: { r2: {} }, env: { MEDIA: bucket, IMAGES }, pendingDeleteWaitMs: 1000 };
	const h = abandonHarness({ keys: names, log, deleteFrameR2: (req, keys, progress) => deleteFrameR2(req, keys, r2State, progress) });
	h.run(never, null);
	await turns(h.c);
	await h.abandonRun();
	return { bucket, r2State };
}
for (const [name, op] of Object.entries(writers)) {
	test(`#4913: ${name}: a name later in the list is not deleted after the bound`, async () => {
		const { bucket, r2State } = await endedWithSlowDelete(['a', 'b']);
		assert.equal((await r2op(op('b'), r2State)).ok, true);
		await bucket.answerAll();
		await bucket.answerAll();
		assert.equal(bucket.files.get('b'), 'new');
		assert.equal(bucket.files.has('a'), false, 'the delete that was sent did land');
	});
	test(`#4913: ${name}: the write waits for the delete already sent on its name`, async () => {
		const { bucket, r2State } = await endedWithSlowDelete(['a']);
		const write = r2op(op('a'), r2State);
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(bucket.files.get('a'), 'old', 'nothing written while the delete is out');
		await bucket.answerAll();
		assert.equal((await write).ok, true);
		assert.equal(bucket.files.get('a'), 'new');
	});
	test(`#4913: ${name}: a delete that passes the wait bound fails the write`, async () => {
		const { bucket, r2State } = await endedWithSlowDelete(['a']);
		r2State.pendingDeleteWaitMs = 20;
		const reply = await r2op(op('a'), r2State);
		assert.equal(reply.ok, false);
		assert.match(reply.error, /earlier delete/);
		assert.equal(bucket.files.get('a'), 'old', 'not written');
		await bucket.answerAll();
		assert.equal((await r2op(op('a'), r2State)).ok, true, 'written once the delete has answered');
		assert.equal(bucket.files.get('a'), 'new');
	});
}

test('#4913: the write check answers like a write, without writing', async () => {
	const { bucket, r2State } = await endedWithSlowDelete(['a']);
	r2State.pendingDeleteWaitMs = 20;
	assert.deepEqual(await r2op({ op: 'wait', key: 'a' }, r2State), { ok: true, busy: true });
	assert.deepEqual(await r2op({ op: 'wait', key: 'other' }, r2State), { ok: true });
	await bucket.answerAll();
	assert.deepEqual(await r2op({ op: 'wait', key: 'a' }, r2State), { ok: true });
	assert.equal(bucket.files.has('a'), false, 'it wrote nothing');
});

test('#4913: at the bound the log gives how many files were left, and no name', async () => {
	const lines = [];
	const log = console.log;
	console.log = (l) => lines.push(String(l));
	try {
		const { bucket } = await endedWithSlowDelete(['secret-name-a', 'secret-name-b', 'secret-name-c'], (l) => lines.push(String(l)));
		await bucket.answerAll();
		assert.equal(bucket.files.has('secret-name-b'), true);
	} finally { console.log = log; }
	const out = lines.join('\n');
	// None is known to be deleted: the one that was sent has not answered by the bound.
	assert.match(out, /"m":"frame-r2-deleted"[^\n]*"left":3/);
	assert.equal(lines.filter((l) => l.includes('frame-r2-deleted')).length, 1, 'one line for one event, also after the late answer');
	assert.equal(out.includes('secret-name'), false);
});

test('#4913: at the bound the log counts the files that did go', async () => {
	const lines = [];
	const bucket = slowBucket(['a', 'b']);
	const slow = bucket.delete;
	bucket.delete = async (k) => (k === 'a' ? void bucket.files.delete(k) : slow(k));
	const r2State = { dbState: { sqlDb: null, undoLog: null }, stats: { r2: {} }, env: { MEDIA: bucket } };
	const h = abandonHarness({ keys: ['a', 'b'], log: (l) => lines.push(String(l)), deleteFrameR2: (req, keys, progress) => deleteFrameR2(req, keys, r2State, progress) });
	h.run(never, null);
	await turns(h.c);
	await h.abandonRun();
	const line = JSON.parse(lines.find((l) => l.includes('frame-r2-deleted')));
	await bucket.answerAll();
	assert.deepEqual([line.n, line.left], [1, 1]);
});

test('#4913: a first claimer that releases late leaves the second claimer and the next run alone', async () => {
	for (const when of ['while the second claimer still holds the lock', 'after the next run has started']) {
		const h = cancelHarness({ stallMs: 30000 });
		let started = 0;
		h.run(never, null);
		await turns(h.c);
		h.run(() => { started++; return never(); }, null, { staleAction: 'wait' });
		h.run(async () => { started++; }, null, { staleAction: 'wait' });
		await turns(h.c);
		const first = h.lock.claimHead();
		await h.c.advance(CLAIM_EXPIRY_MS);
		const second = h.lock.claimHead();
		if (when.startsWith('while')) {
			assert.equal(first(), false, when);
			await turns(h.c);
			assert.equal(started, 0, when);
			assert.equal(second(), true);
		} else {
			assert.equal(second(), true);
			await turns(h.c);
			assert.equal(first(), false, when);
		}
		await turns(h.c);
		assert.equal(started, 1, when);
	}
});

test('#4913: the shipped bound on the R2 delete is below the claim expiry', () => {
	const ms = Number(engineSrc().match(/^const ENDED_R2_DELETE_MS = (\d+);/m)[1]);
	assert.ok(ms > 0 && ms < CLAIM_EXPIRY_MS);
});

test('#4913: a delete that was rejected counts as left at the bound', async (t) => {
	const lines = [];
	t.mock.method(console, 'log', (l) => lines.push(String(l)));
	const bucket = slowBucket(['a', 'b']);
	const hang = bucket.delete;
	bucket.delete = (k) => (k === 'a' ? Promise.reject(new Error('r2')) : hang(k));
	const r2State = { dbState: {}, env: { MEDIA: bucket } };
	const h = abandonHarness({ keys: ['a', 'b'], log: (l) => lines.push(String(l)), deleteFrameR2: (req, keys, progress) => deleteFrameR2(req, keys, r2State, progress) });
	h.run(never, null);
	await turns(h.c);
	await h.abandonRun();
	await bucket.answerAll();
	assert.match(lines.filter((l) => l.includes('frame-r2-deleted')).join(), /"left":2/);
});

test('#4913: the rollback record is forgotten only when every file went', async () => {
	const forgotten = [];
	const state = (bucket) => ({ dbState: { undoLog: { r2Deleted: (db, req) => forgotten.push(req) }, sqlDb: { exec: () => ({ rowsWritten: 0 }) } }, env: { MEDIA: bucket } });
	const all = slowBucket([]);
	all.delete = async () => {};
	assert.equal(await deleteFrameR2('all', ['a', 'b'], state(all), { stop: false, deleted: 0 }), true);
	const progress = { stop: false, deleted: 0 };
	const stopped = slowBucket(['a', 'b']);
	const done = deleteFrameR2('stopped', ['a', 'b'], state(stopped), progress);
	await new Promise((r) => setImmediate(r));
	progress.stop = true;
	await stopped.answerAll();
	assert.equal(await done, false);
	assert.deepEqual(forgotten, ['all']);
	// The only delete (or the last one) answers after the bound: a retry of the id may own the record by now.
	const late = { stop: false, deleted: 0 };
	const last = slowBucket(['a']);
	const answered = deleteFrameR2('retried', ['a'], state(last), late);
	await new Promise((r) => setImmediate(r));
	late.stop = true;
	await last.answerAll();
	assert.equal(await answered, true);
	assert.deepEqual(forgotten, ['all'], 'the record is left alone');
});

// The other two deletes of r2-ops: a write of the next run waits for them too.
for (const [name, op] of Object.entries({
	'PHP delete': { op: 'delete', key: 'a' },
	'source delete of a move': { op: 'copy', from: 'a', to: 'b', move: true },
})) {
	test(`#4913: a write waits for an unanswered ${name}`, async () => {
		const bucket = slowBucket(['a']);
		const r2State = { dbState: {}, stats: { r2: {} }, env: { MEDIA: bucket }, pendingDeleteWaitMs: 1000 };
		const first = r2op(op, r2State);
		await new Promise((r) => setImmediate(r));
		assert.equal(bucket.held.length, 1, 'the delete is out');
		const write = r2op({ op: 'put', key: 'a', body: btoa('new') }, r2State);
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(bucket.files.get('a'), 'old', 'not written yet');
		await bucket.answerAll();
		assert.deepEqual([(await first).ok, (await write).ok, bucket.files.get('a')], [true, true, 'new']);
	});
}

// #4902, #4897: an R2 call can answer after the lock ended its run. The next run owns the files then, so the ended
// run records, writes and deletes nothing more. A bucket whose calls can be held, and the shipped message router.
function endedRun({ keys = ['a'] } = {}) {
	const files = new Map(keys.map((k) => [k, 'old ' + k]));
	const held = new Map();
	const changes = [];
	const gate = async (name) => { const g = held.get(name); if (g) { held.delete(name); g.reached(); await g.open; } };
	const MEDIA = {
		head: async (k) => { const found = files.has(k); await gate('head ' + k); return found ? {} : null; },
		get: async (k) => { const body = files.get(k); await gate('get ' + k); return body === undefined ? null : { body, httpMetadata: {} }; },
		put: async (k, v) => { files.set(k, typeof v === 'string' ? v : new TextDecoder().decode(v)); await gate('put ' + k); },
		delete: async (k) => { await gate('delete ' + k); files.delete(k); },
	};
	const noted = [];
	const undoLog = {
		commitPoint: () => changes.push('commit-point'), frameOpen: () => false, r2Tracking: () => true, r2Own: () => false, r2Mark: () => {},
		r2Created: (db, k) => changes.push('record ' + k), r2Deleted: () => changes.push('forget'),
	};
	const dbState = { undoLog, sqlDb: { exec: () => ({ rowsWritten: 0, toArray: () => [] }) } };
	const env = { MEDIA };
	const r2State = { dbState, env, stats: { r2: {} }, uploadRun: null, reserveTableReady: true };
	// Without Durable Object SQL the name is released in D1, which can hang.
	const useD1 = () => {
		dbState.sqlDb = null;
		env.DB = { prepare: () => ({ bind: () => ({ run: async () => { changes.push('d1'); await gate('release'); return { meta: { changes: 1 } }; } }) }) };
	};
	const workerState = { runEpoch: 0, phpLock: { progress() {} }, r2State, noteFailure: (f) => noted.push(f) };
	return {
		files, changes, noted, r2State, useD1,
		hold(name) {
			let reached, open, fail;
			const at = new Promise((r) => { reached = r; });
			const wait = new Promise((r, no) => { open = r; fail = no; });
			held.set(name, { reached, open: wait });
			return { at, open, fail };
		},
		send: async (op, epoch = 0) => JSON.parse(await routePhpMessage(workerState, JSON.stringify({ r2: op }), epoch)),
		end() { workerState.runEpoch++; changes.length = 0; },
		current: (epoch = workerState.runEpoch) => () => epoch === workerState.runEpoch,
	};
}

// The run is ended while `at` waits, the next run saves `saved`, then the call answers.
async function late(w, op, at, saved, answer = (g) => g.open()) {
	const g = w.hold(at);
	const reply = w.send(op);
	await g.at;
	w.end();
	for (const [k, v] of Object.entries(saved)) w.files.set(k, v);
	answer(g);
	return reply;
}

const b64 = (s) => Buffer.from(s).toString('base64');
const PUT = { op: 'put', key: 'a', body: b64('late') };
const MOVE = { op: 'copy', from: 'a', to: 'b', move: true };
const DEL = { op: 'delete', key: 'a' };

for (const [name, op, at, saved, d1] of [
	['a put that waits on its HEAD', PUT, 'head a', { a: 'new' }],
	['a move that waits on its source', MOVE, 'get a', { a: 'new a', b: 'new b' }],
	['a copy that waits on its source', { ...MOVE, move: false }, 'get a', { a: 'new a', b: 'new b' }],
	['a move that waits on the HEAD of its target', MOVE, 'head b', { a: 'new a', b: 'new b' }],
	['a move that waits on its put', MOVE, 'put b', { a: 'new a' }],
	['a move that waits on the name release', MOVE, 'release', { a: 'new a' }, true],
	['a delete that waits on the name release', DEL, 'release', { a: 'new a' }, true],
]) {
	test(`#4902 ${name} changes nothing after its run was ended`, async () => {
		const w = endedRun();
		if (d1) w.useD1();
		const reply = await late(w, op, at, saved);
		for (const [k, v] of Object.entries(saved)) assert.equal(w.files.get(k), v, k);
		assert.deepEqual([reply.ok, w.changes, w.noted], [false, [], []]);
	});
}

test('#4902 control: the same calls of a run that was not ended do their work', async () => {
	const w = endedRun();
	assert.equal((await w.send(PUT)).ok, true);
	assert.equal((await w.send(MOVE)).ok, true);
	assert.deepEqual([...w.files], [['b', 'late']]);
	assert.equal((await w.send({ op: 'delete', key: 'b' })).ok, true);
	assert.equal(w.files.size, 0);
});

test('#4902 a name release that fails after the run was ended is not a failure of the next run', async () => {
	const w = endedRun();
	w.useD1();
	const reply = await late(w, DEL, 'release', {}, (g) => g.fail(new Error('D1 down')));
	assert.deepEqual([reply.ok, w.files.get('a'), w.noted], [false, 'old a', []]);
});

test('#4902 a message of an ended run starts no R2 call', async () => {
	const w = endedRun();
	w.end();
	assert.deepEqual([(await w.send(DEL, 0)).ok, w.files.get('a'), w.changes], [false, 'old a', []]);
});

test('#4902 a late upload of an ended run is not put on the next run\'s list', async () => {
	const w = endedRun({ keys: [] });
	const first = [];
	w.r2State.uploadRun = first;
	const g = w.hold('head uploads/x.jpg');
	const reply = w.send({ ...PUT, key: 'uploads/x.jpg' });
	await g.at;
	w.end();
	const next = [];
	w.r2State.uploadRun = next;
	g.open();
	assert.equal((await reply).ok, false);
	assert.deepEqual([next, w.files.has('uploads/x.jpg')], [[], false]);
});

test('#4902 an Images job that answers after its run was ended writes nothing', async () => {
	const w = endedRun({ keys: ['a', 'b'] });
	let reached, open;
	const at = new Promise((r) => { reached = r; });
	const out = new Promise((r) => { open = r; });
	const t = { transform: () => t, output: async () => { reached(); await out; return { response: () => new Response('small') }; } };
	w.r2State.env.IMAGES = { input: () => t };
	const reply = w.send({ op: 'image', src: 'a', dest: 'b', format: 'image/png' });
	await at;
	w.end();
	w.files.set('b', 'new b');
	open();
	assert.deepEqual([(await reply).ok, w.files.get('b')], [false, 'new b']);
});

for (const [name, at, d1] of [['delete', 'delete a'], ['name release', 'release', true]]) {
	test(`#4902 rollback cleanup whose ${name} answers after its run was ended stops there`, async () => {
		const w = endedRun({ keys: ['a', 'b'] });
		if (d1) w.useD1();
		const g = w.hold(at);
		const done = deleteFrameR2('r1', ['a', 'b'], w.r2State, undefined, w.current());
		await g.at;
		w.end();
		w.files.set('b', 'new b');
		g.open();
		assert.equal(await done, false, 'not all files went');
		assert.deepEqual([w.files.get('b'), w.changes], ['new b', []]);
	});
}

test('#4902 a copy that waits on an earlier delete makes no commit point after its run was ended', async () => {
	const w = endedRun();
	let open;
	w.r2State.pendingDeletes = new Map([['b', new Promise((r) => { open = r; })]]);
	const reply = w.send(MOVE);
	w.end();
	open();
	assert.deepEqual([(await reply).ok, w.changes], [false, []]);
});

test('#4902 a move whose run ended during the put keeps the name of its source', async () => {
	const w = endedRun();
	w.useD1();
	const reply = await late(w, MOVE, 'put b', {});
	assert.deepEqual([reply.ok, w.files.get('a'), w.changes], [false, 'old a', []]);
});

for (const d1 of [false, true]) {
	test(`#4902 a reserve in ${d1 ? 'D1' : 'SQL'} that waits on its HEAD writes no row after its run was ended`, async () => {
		const w = endedRun();
		if (d1) w.useD1();
		else w.r2State.dbState.sqlDb = { exec: () => { w.changes.push('sql'); return { rowsWritten: 1, toArray: () => [] }; } };
		const reply = await late(w, { op: 'reserve', key: 'c' }, 'head c', {});
		assert.deepEqual([reply.ok, w.changes], [false, []]);
	});
}

test('#4902 the lost-write rollback calls the cleanup before its first wait', () => {
	const src = readFileSync(new URL('../index/php-request.mjs', import.meta.url), 'utf8');
	const body = src.slice(src.indexOf("if (lost) {"));
	const call = body.indexOf('deleteFrameR2(rb.req, rb.r2)');
	// #5194: the rollback can wait, and only it. A run that was ended in that wait stops before the cleanup is called.
	const check = body.indexOf('if (runEpochAtStart !== workerState.runEpoch) throw new RunEnded();');
	assert.ok(check > 0 && check < call);
	assert.ok(body.indexOf('await rb') < check);
	assert.deepEqual(body.slice(0, call).match(/\bawait [\w.]+/g), ['await rb']);
});

test('#4902 index.js gives the rollback cleanup the run it started in', () => {
	const src = engineSrc();
	const body = src.slice(src.indexOf('function deleteFrameR2(req, keys, progress) {')).split('\n}')[0];
	assert.match(body, /const epoch = runEpoch;[\s\S]*deleteFrameR2WithState\(req, keys, r2State, progress, \(\) => epoch === runEpoch\)/);
});

// The recovery's cleanup as it is wired: txnRecover calls the two-argument deleteFrameR2 of index.js, run from its source.
test('#4902 the cleanup that txnRecover starts stops when its run is ended', async () => {
	const src = engineSrc();
	const fn = src.slice(src.indexOf('function deleteFrameR2(req, keys, progress) {')).split('\n}')[0] + '\n}';
	const w = endedRun({ keys: ['a', 'b'] });
	const run = new Function('deleteFrameR2WithState', 'r2State', `let runEpoch = 0;
		${fn}
		return { deleteFrameR2, end: () => { runEpoch++; } };`)(deleteFrameR2, w.r2State);
	const undo = () => ({ recover: () => ({ req: 'r1', r2: ['a', 'b'] }) });
	const g = w.hold('delete a');
	const done = txnRecover(null, null, undo, run.deleteFrameR2);
	await g.at;
	run.end();
	w.end();
	w.files.set('b', 'new b');
	g.open();
	await done;
	assert.deepEqual([w.files.get('b'), w.changes], ['new b', []]);
});

// pagefeather#4863: a run that the lock ends while a table rebuild waits in its second sync() has foreign keys off.
test('#4863 the end of a run in a table rebuild resets the object and starts no run beside it', async () => {
	let keys = 1;
	let syncs = 0;
	let letSync;
	const storage = {
		sync: () => (++syncs === 2 ? new Promise((r) => { letSync = r; }) : Promise.resolve()),
		transactionSync: (fn) => fn(),
	};
	const db = { exec: (sql) => {
		if (/^PRAGMA foreign_keys = /.test(sql)) keys = sql.endsWith('OFF') ? 0 : 1;
		const rows = sql === 'PRAGMA foreign_keys' ? [[keys]] : [];
		return { columnNames: [], rowsRead: 0, rowsWritten: 0, raw: () => rows[Symbol.iterator](), toArray: () => [], next: () => ({ value: [0] }) };
	} };
	const resets = [];
	resettable(storage, (why) => resets.push(why));
	const list = sqlList(db, { list: [{ sql: 'DROP TABLE t', params: [] }], rebuild: true, table: 't' }, { sqlStorage: storage, undoLog: null }, createFaultState(), { calls: 0, ms: 0, log: [], rowsRead: 0, rowsWritten: 0, dbTables: {} }, () => {}, () => false);
	while (!letSync) await new Promise((r) => setImmediate(r));
	assert.equal(keys, 0, 'the second sync() waits with foreign keys off');
	const h = abandonHarness({ deleteFrameR2: async () => true, sqlStorage: storage });
	const { settle } = await stuckWithQueue(h);
	assert.equal(resets.length, 1);
	assert.equal(h.seen.started, 0, 'no run starts while foreign keys are off');
	settle();
	letSync();
	await list;
	assert.equal(keys, 1);
});
