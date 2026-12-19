// #3294 (Part of #1572): the /_evict decision and its bounded drain (evict.mjs), on a fake clock. The e2e is tests/evict-stack-e2e.sh.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evictPlan, createEvictDrain, drainRefusal, EVICT_ABORT_REASON, EVICT_DRAIN_BOUND_MS, EVICT_MIN_DELAY_MS } from '../evict.mjs';

// A fake clock: sleep(ms) moves time forward when the test calls tick(). counts is a live object the test changes.
function rig({ pending = 0, running = 0, boundMs } = {}) {
	let t = 1000;
	const sleepers = [];
	const c = { pending, running };
	const aborts = [];
	const logs = [];
	const drops = [];
	const drain = createEvictDrain({
		counts: () => ({ ...c }),
		now: () => t,
		sleep: (ms) => new Promise((ok) => sleepers.push({ at: t + ms, ok })),
		log: (e) => logs.push(e),
		...(boundMs ? { boundMs } : {}),
	});
	const flush = () => new Promise((ok) => setImmediate(ok));
	const tick = async (ms) => { // run time forward ms, waking each sleeper in order
		const end = t + ms;
		for (;;) {
			await flush();
			sleepers.sort((a, b) => a.at - b.at);
			if (!sleepers.length || sleepers[0].at > end) break;
			const s = sleepers.shift();
			t = s.at;
			s.ok();
		}
		t = end;
		await flush();
	};
	return { c, drain, aborts, logs, drops, tick, abort: (why) => aborts.push({ why, at: t, draining: drain.draining, counts: { ...c } }), drop: () => drops.push(t) };
}

test('an idle evict answers 200, keeps the runtime, and starts the drain', () => {
	const p = evictPlan({ abortable: true, draining: false, build: 'b1' });
	assert.equal(p.status, 200);
	assert.equal(p.start, true);
	assert.equal(p.drop, false);
	assert.equal(p.body.runtime, 'kept');
	assert.equal(p.body.boundMs, EVICT_DRAIN_BOUND_MS);
});

test('an evict under a live run is never refused (no 409 hold): it answers 200 and drains', () => {
	for (const [pending, running] of [[1, 0], [0, 1], [3, 1]]) {
		const p = evictPlan({ abortable: true, draining: false, build: 'b1', pending, running });
		assert.equal(p.status, 200, `pending ${pending} running ${running}`);
		assert.equal(p.start, true);
		assert.deepEqual([p.body.pending, p.body.running], [pending, running]);
	}
});

test('a second evict while draining answers 200 and does not start another drain', async () => {
	const p = evictPlan({ abortable: true, draining: true, build: 'b1' });
	assert.equal(p.status, 200);
	assert.equal(p.start, false);
	assert.equal(p.body.already, true);
	const r = rig({ pending: 1 });
	assert.ok(r.drain.start({ abort: r.abort }));
	assert.equal(r.drain.start({ abort: r.abort }), null, 'the second start is a no-op');
	r.c.pending = 0;
	await r.tick(EVICT_MIN_DELAY_MS + 100);
	assert.equal(r.aborts.length, 1, 'one abort');
});

test('no ctx.abort is a 501, before anything else', () => {
	for (const draining of [false, true]) {
		const p = evictPlan({ abortable: false, draining, build: 'b1', pending: 2 });
		assert.equal(p.status, 501);
		assert.equal(p.start, false);
	}
});

test('the abort waits for the answer: none in the same turn, none before the minimum delay', async () => {
	const r = rig();
	r.drain.start({ abort: r.abort });
	assert.equal(r.aborts.length, 0, 'not in the same turn');
	await r.tick(EVICT_MIN_DELAY_MS - 1);
	assert.equal(r.aborts.length, 0, 'not before the minimum delay');
	await r.tick(1);
	assert.equal(r.aborts.length, 1);
	assert.equal(r.aborts[0].why, EVICT_ABORT_REASON);
});

test('the drain aborts only when no run is queued or running, read again at the abort', async () => {
	const r = rig({ pending: 1, running: 1 });
	r.drain.start({ abort: r.abort });
	await r.tick(2000);
	assert.equal(r.aborts.length, 0, 'held while a run is queued and running');
	r.c.pending = 0;
	await r.tick(500);
	assert.equal(r.aborts.length, 0, 'held while a run is still running');
	r.c.running = 0;
	await r.tick(100);
	assert.equal(r.aborts.length, 1);
	assert.deepEqual(r.aborts[0].counts, { pending: 0, running: 0 }, 'idle at the abort itself');
	assert.equal(r.logs.at(-1).why, 'idle');
});

test('the drain clears itself before the abort, so the reset object serves again', async () => {
	const r = rig();
	r.drain.start({ abort: r.abort });
	assert.equal(r.drain.draining, true);
	await r.tick(EVICT_MIN_DELAY_MS);
	assert.equal(r.aborts[0].draining, false, 'not draining when abort() runs');
	assert.equal(r.drain.draining, false);
	assert.ok(r.drain.start({ abort: r.abort }), 'a later evict starts a new drain');
});

test('at the bound the drain aborts anyway, and logs why', async () => {
	const r = rig({ running: 1 });
	r.drain.start({ abort: r.abort });
	await r.tick(EVICT_DRAIN_BOUND_MS - 100);
	assert.equal(r.aborts.length, 0, 'held before the bound');
	await r.tick(200);
	assert.equal(r.aborts.length, 1, 'aborted at the bound');
	assert.ok(r.aborts[0].at - 1000 >= EVICT_DRAIN_BOUND_MS && r.aborts[0].at - 1000 <= EVICT_DRAIN_BOUND_MS + 100, 'at the bound, not long after');
	assert.equal(r.logs.at(-1).why, 'bound');
	assert.equal(r.logs.at(-1).running, 1);
});

test('the x-pf-evict-drop opt-in drops at the abort, never at the answer or under a run', async () => {
	assert.equal(evictPlan({ abortable: true, draining: false, build: 'b1', drop: true }).drop, true);
	assert.equal(evictPlan({ abortable: true, draining: false, build: 'b1' }).drop, false);
	assert.equal(evictPlan({ abortable: true, draining: false, build: 'b1', drop: true }).body.runtime, 'dropped');
	const r = rig({ running: 1 });
	r.drain.start({ abort: r.abort, drop: r.drop });
	await r.tick(1000);
	assert.equal(r.drops.length, 0, 'no drop under a run');
	r.c.running = 0;
	await r.tick(100);
	assert.equal(r.drops.length, 1);
	assert.equal(r.drops[0], r.aborts[0].at, 'dropped at the abort');
});

test('the drain refusal is a retryable, uncached 503', async () => {
	const res = drainRefusal();
	assert.equal(res.status, 503);
	assert.equal(res.headers.get('retry-after'), '1');
	assert.match(res.headers.get('cache-control'), /no-store/);
	assert.equal(res.headers.get('x-pf-evicting'), '1');
});
