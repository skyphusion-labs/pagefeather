// #3294 (Part of #1572): the /_evict decision (evict.mjs). The e2e is tests/evict-stack-e2e.sh.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evictPlan, scheduleAbort, EVICT_ABORT_DELAY_MS, EVICT_ABORT_REASON } from '../evict.mjs';

test('an idle object is evicted, keeping the runtime', () => {
	const p = evictPlan({ abortable: true, pending: 0, running: 0, build: 'b1' });
	assert.equal(p.status, 200);
	assert.equal(p.abort, true);
	assert.deepEqual(p.body, { evicting: true, runtime: 'kept', build: 'b1' });
});

test('a queued or running PHP run refuses the evict with 409 and no abort', () => {
	for (const [pending, running] of [[1, 0], [0, 1], [3, 1]]) {
		const p = evictPlan({ abortable: true, pending, running, build: 'b1' });
		assert.equal(p.status, 409, `pending ${pending} running ${running}`);
		assert.equal(p.abort, false);
		assert.equal(p.headers['retry-after'], '1');
		assert.equal(p.body.evicted, false);
	}
});

test('no ctx.abort is a 501, before the busy check', () => {
	const p = evictPlan({ abortable: false, pending: 2, running: 1, build: 'b1' });
	assert.equal(p.status, 501);
	assert.equal(p.abort, false);
});

test('the abort runs after the answer, not in the same turn', async () => {
	const calls = [];
	let kept = null;
	scheduleAbort((p) => { kept = p; }, (why) => calls.push(why), 20);
	await Promise.resolve();
	await Promise.resolve();
	assert.deepEqual(calls, [], 'no abort in the same turn as the answer');
	await kept;
	assert.deepEqual(calls, [EVICT_ABORT_REASON]);
	assert.ok(EVICT_ABORT_DELAY_MS >= 100);
});

test('the x-pf-evict-drop opt-in drops, and is still refused when busy', () => {
	const p = evictPlan({ abortable: true, pending: 0, running: 0, build: 'b1', drop: true });
	assert.equal(p.status, 200);
	assert.equal(p.drop, true);
	assert.equal(p.body.runtime, 'dropped');
	assert.equal(evictPlan({ abortable: true, pending: 0, running: 0, build: 'b1' }).drop, false);
	const busy = evictPlan({ abortable: true, pending: 1, running: 1, build: 'b1', drop: true });
	assert.equal(busy.status, 409);
	assert.ok(!busy.drop);
});
