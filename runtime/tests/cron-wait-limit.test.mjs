// node --test runtime/tests/cron-wait-limit.test.mjs  (pagefeather#5250)
// The real alarm run, the real cron leg and the real PHP lock, on a simulated clock. PHP itself is a fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runRuntimeAlarm } from '../index/alarm-driver.mjs';
import { armBeforeRun, cronWaitMs, CRON_BLOCKED_KEY, EMAIL_DUE_KEY } from '../alarm-arm.mjs';
import { createPhpLock } from '../php-lock.mjs';
import { createLfs } from '../index/lazy-fs.mjs';
import { createPacks } from '../index/packs.mjs';
import { CRON_LAST_KEY, createCronState } from '../index/cron.mjs';
import { CRON_RUN_KEY } from '../cron-health.mjs';
import { IMPORT_HOLD_KEY } from '../import-hold.mjs';
import { MOVE_HOLD_KEY } from '../move-hold.mjs';

const T0 = 1_800_000_000_000;
const MINUTE = 60_000;
const PRIVATE = 'priv';
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((ok) => setImmediate(ok)); };

// One site object: storage with one alarm, one PHP lock, a clock that only this test moves.
function world(t, { lastRun = T0 - MINUTE, emailDue = null, run = null } = {}) {
	const w = { now: T0, alarm: T0 + 1500, legs: [], writes: [], logs: [], purges: 0, order: [], lost: [] };
	t.mock.method(Date, 'now', () => w.now);
	t.mock.method(console, 'log', (line) => w.logs.push(String(line)));
	let timers = [];
	const lock = w.lock = createPhpLock({ now: () => w.now, setTimer: (fn, ms) => { const timer = { at: w.now + ms, fn }; timers.push(timer); return timer; }, clearTimer: (timer) => { timers = timers.filter((x) => x !== timer); } });
	// Runs the lock's timers up to `ms` from now.
	w.advance = async (ms) => {
		const end = w.now + ms;
		await flush();
		for (;;) {
			const timer = timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
			if (!timer) break;
			timers = timers.filter((x) => x !== timer);
			w.now = Math.max(w.now, timer.at);
			timer.fn();
			await flush();
		}
		w.now = end;
	};
	const withPhp = (fn, { held = false, shedMs = 0 } = {}) => (held ? fn() : lock.run(fn, { shedMs, staleAction: 'wait' }));
	const values = w.values = new Map([[CRON_LAST_KEY, lastRun]]);
	if (emailDue !== null) values.set(EMAIL_DUE_KEY, emailDue);
	// A write takes 1 ms, so the alarm after a mark comes a moment before a full interval has passed.
	const storage = {
		get: async (k) => values.get(k), put: async (k, v) => { w.writes.push('put ' + k); values.set(k, v); w.now += 1; }, delete: async (k) => { w.writes.push('delete ' + k); values.delete(k); },
		list: async () => new Map(), getAlarm: async () => w.alarm, setAlarm: async (at) => { w.alarm = Number(at); }, deleteAlarm: async () => { w.alarm = null; },
	};
	const php = { [PRIVATE]: { HEAPU8: { length: 100 * 1048576 }, FS: { unlink() {} } }, run: async () => {
		w.legs.push(w.now);
		w.order.push('leg');
		w.lost.push(w.mail && w.mail.lostWritesSeen());
		if (run) await run(w);
		return { text: '{"ran":[]}' };
	} };
	const x = {
		cron: createCronState(), oc: { objectCache: new Map(), objectCacheBytes: 0, objectCacheCap: 1, ocReq: null, ocCtx: null, ocL2W: null }, fault: {}, stats: { failures: [] },
		lfs: createLfs(() => ({})), packs: createPacks(), ENGINE_RECYCLE_MIB: 100, PRIVATE, getEnv: () => w.object.env, runEpoch: () => 0, failureSeq: () => 0,
		withPhp, dropRuntime() {}, setTickMail: (m) => { w.mail = m; },
	};
	const workerState = w.state = {
		phpPending: 0, lastSpikeEndAt: 0, SPIKE_CRON_GRACE_MS: 2000, resetFailTotal: 0, dbState: {}, stats: {}, lfs: x.lfs, rt: {}, oc: x.oc, mailState: { pendingEmails: [] },
		PURGE_STATE_KEY: 'purges', sqlMeter: { reset() {} }, cronCtx: x, withPhp, dropRuntime() {}, boot: async () => ({ php }), evictDrain: { draining: false },
	};
	w.object = { env: { SITE_ORIGIN: 'https://site.example', DB_IN_DO: 'off' }, ctx: { storage }, cronIdle: async () => ({ idle: false }), async sendDuePurge() { w.purges++; } };
	// One alarm, as PhpRuntime.alarm runs it: the next tick is armed first.
	w.tick = async () => {
		w.object.tickAt = await armBeforeRun(storage, w.now, MINUTE);
		await runRuntimeAlarm.call(w.object, workerState);
	};
	// A request: it counts as pending, waits its turn, and holds the lock until done() is called.
	w.request = (name) => {
		let done;
		const held = new Promise((ok) => { done = ok; });
		workerState.phpPending++;
		lock.run(async () => { w.order.push(name); await held; }, {}).then(() => { workerState.phpPending--; });
		return done;
	};
	return w;
}

// Runs each alarm at its time until a leg starts.
async function untilLeg(w, { orderEveryMs = Infinity, limit = 10 * MINUTE } = {}) {
	let nextOrder = w.now + orderEveryMs;
	while (!w.legs.length && w.alarm - T0 <= limit) {
		w.now = Math.max(w.now, w.alarm);
		while (nextOrder <= w.now) { w.values.set(EMAIL_DUE_KEY, nextOrder); nextOrder += orderEveryMs; } // each order marks its email due (#969)
		await w.tick();
	}
	return w.legs.length ? w.legs[0] - T0 : null;
}
const marks = (w) => w.writes.filter((op) => op.endsWith(CRON_BLOCKED_KEY));
const noRecord = (w) => assert.deepEqual([w.values.get(CRON_RUN_KEY), w.values.get(CRON_LAST_KEY)], [undefined, T0 - MINUTE], 'no run record, no leg counted');
// A request that never ends by itself holds the lock, and the alarm at T0 + 1 min finds the leg blocked for one minute.
async function queuedLeg(w) {
	const done = w.request('request A');
	await flush();
	await w.tick();
	w.now = T0 + MINUTE + 1500;
	const alarm = w.tick();
	await flush();
	assert.equal(w.lock.waiting, 1, 'the leg is in the queue');
	return { done, alarm };
}

test('a store with no request queued: the leg starts at the first alarm and no mark is written', async (t) => {
	const w = world(t);
	const waited = await untilLeg(w);
	assert.ok(waited >= 1500 && waited < 1600, 'the leg started after ' + waited + ' ms');
	assert.deepEqual(marks(w), []);
	assert.equal(w.lock.waiting + w.lock.running, 0);
});

for (const [name, opts, orderEveryMs] of [
	['with an order every 10 s', { emailDue: T0 }, 10_000],
	['with one order and no more', { emailDue: T0 }, Infinity],
	['with no email at all', {}, Infinity],
]) {
	test(`#5250 one request always pending, ${name}: the leg starts within 62 s, with one mark write and one delete`, async (t) => {
		const w = world(t, opts);
		w.state.phpPending = 1;
		const waited = await untilLeg(w, { orderEveryMs });
		assert.ok(waited !== null && waited <= 62_000, 'the leg started after ' + waited + ' ms');
		assert.deepEqual(marks(w), ['put ' + CRON_BLOCKED_KEY, 'delete ' + CRON_BLOCKED_KEY]);
	});
}

test('#5250 the leg takes its turn in order: after the requests queued before it, before the ones that come later', async (t) => {
	const w = world(t);
	const a = w.request('request A'), b = w.request('request B');
	await flush();
	await w.tick();
	w.now = T0 + MINUTE + 1500;
	const alarm = w.tick();
	await flush();
	const c = w.request('request C');
	w.state.resetFailTotal = 3; // a request ahead of the leg loses writes
	a(); b(); c();
	await alarm;
	await flush();
	assert.deepEqual(w.order, ['request A', 'request B', 'leg', 'request C']);
	assert.deepEqual(w.lost, [0], 'the leg does not count the writes lost before its turn');
	assert.equal(w.values.get(CRON_RUN_KEY).done, true);
	assert.equal(w.values.get(CRON_BLOCKED_KEY), undefined);
});

test('#5250 no turn within the limit: the leg leaves the queue, keeps the mark, counts no death and never runs late', async (t) => {
	const w = world(t);
	const { done, alarm } = await queuedLeg(w);
	await w.advance(cronWaitMs(w.object.env));
	await alarm;
	assert.equal(w.lock.waiting, 0, 'the leg left the queue');
	assert.ok(w.logs.some((l) => l.includes('"skipped":"no-turn"')));
	noRecord(w);
	assert.ok(w.values.get(CRON_BLOCKED_KEY) > 0, 'the mark stays');
	assert.ok(w.alarm !== null && w.alarm <= w.now + MINUTE, 'the alarm is armed');
	assert.equal(w.object.cronWaiting, false);
	done();
	await flush();
	assert.deepEqual(w.legs, [], 'the waiter that gave up does not run');
	await w.tick();
	assert.equal(w.legs.length, 1, 'the next alarm runs the leg');
});

test('#5250 while the leg waits, an email request and a second alarm queue no second leg', async (t) => {
	const w = world(t);
	const { done, alarm } = await queuedLeg(w);
	w.values.set(EMAIL_DUE_KEY, w.now);
	w.alarm = w.now + 1500;
	w.now = w.alarm;
	await w.tick();
	assert.equal(w.lock.waiting, 1);
	done();
	await alarm;
	await flush();
	assert.equal(w.legs.length, 1);
});

for (const [hold, set] of [
	['an import', (w) => w.values.set(IMPORT_HOLD_KEY, w.now + MINUTE)],
	['a store move', (w) => w.values.set(MOVE_HOLD_KEY, w.now + MINUTE)],
	['a drain for /_evict', (w) => { w.state.evictDrain.draining = true; }],
]) {
	test(`#5250 ${hold} that starts while the leg waits stops it at its turn, and the alarm stays armed`, async (t) => {
		const w = world(t);
		const { done, alarm } = await queuedLeg(w);
		set(w);
		done();
		await alarm;
		await flush();
		assert.deepEqual(w.legs, []);
		noRecord(w);
		assert.ok(w.values.get(CRON_BLOCKED_KEY) > 0);
		assert.ok(w.alarm !== null && w.alarm <= w.now + MINUTE);
		assert.equal(w.object.cronWaiting, false);
		assert.equal(w.lock.waiting + w.lock.running, 0);
	});
}

test('#5250 an object that resets while the leg waits keeps only the mark, and the next alarm queues the leg again', async (t) => {
	const w = world(t);
	await queuedLeg(w);
	noRecord(w);
	assert.deepEqual(marks(w), ['put ' + CRON_BLOCKED_KEY]);
	// The reset loses the memory of the object: the queue and the waiting flag. Storage stays.
	const next = world(t);
	next.values.clear();
	for (const [k, v] of w.values) next.values.set(k, v);
	next.now = w.now + MINUTE;
	const done = next.request('request after the reset');
	await flush();
	const alarm = next.tick();
	await flush();
	assert.equal(next.lock.waiting, 1);
	done();
	await alarm;
	assert.equal(next.legs.length, 1);
	assert.equal(next.values.get(CRON_RUN_KEY).deaths, 0);
});

test('#5250 a leg that fails frees the lock, and its run record is left for the back-off (#471)', async (t) => {
	const w = world(t, { run: async () => { throw new Error('php died'); } });
	const { done, alarm } = await queuedLeg(w);
	const later = w.request('request B');
	done();
	await alarm;
	await flush();
	assert.deepEqual(w.order, ['request A', 'leg', 'request B']);
	assert.equal(w.values.get(CRON_RUN_KEY).done, false);
	assert.equal(w.object.cronWaiting, false);
	later();
	await flush();
	assert.equal(w.lock.waiting + w.lock.running, 0);
});

test('#5250 the 2 s retry of an email leg does not move an earlier alarm later', async (t) => {
	const w = world(t, { emailDue: T0 });
	w.state.phpPending = 1;
	// armBeforeRun is left out: the alarm under test is the one already set, 500 ms ahead.
	w.alarm = T0 + 500;
	await runRuntimeAlarm.call(w.object, w.state);
	assert.equal(w.alarm, T0 + 500);
	w.alarm = T0 + MINUTE;
	await runRuntimeAlarm.call(w.object, w.state);
	assert.ok(w.alarm <= w.now + 2000 && w.alarm > T0 + 500);
});

test('#5250 the wait is the request queue limit, and never more than 2 minutes', () => {
	assert.equal(cronWaitMs({}), 60_000, 'the default start-by');
	assert.equal(cronWaitMs({ PHP_QUEUE_SHED_MS: '5000' }), 5000);
	assert.equal(cronWaitMs({ OBJECT_CALL_DEADLINE_S: '600', OBJECT_START_BY_S: '600' }), 120_000);
	assert.equal(cronWaitMs({ OBJECT_CALL_DEADLINE_S: 'off' }), 60_000, 'no start-by: 60 s');
});
