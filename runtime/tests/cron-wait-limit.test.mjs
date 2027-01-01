// node --test runtime/tests/cron-wait-limit.test.mjs  (pagefeather#5250)
// The real alarm run, the real cron leg and the real PHP lock, on a simulated clock. PHP itself is a fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runRuntimeAlarm } from '../index/alarm-driver.mjs';
import { armBeforeRun, cronWaitMs, cronTurnDue, CRON_BLOCKED_KEY, EMAIL_DUE_KEY } from '../alarm-arm.mjs';
import { requestPurge, sendDuePurge, PURGE_STATE_KEY } from '../index/object-purge.mjs';
import { purgeEarliest } from '../purge-state.mjs';
import { createPhpLock } from '../php-lock.mjs';
import { createLfs } from '../index/lazy-fs.mjs';
import { createPacks } from '../index/packs.mjs';
import { CRON_LAST_KEY, CRON_SKIP_KEY, CRON_BACKLOG_STREAK_KEY, createCronState } from '../index/cron.mjs';
import { CRON_RUN_KEY } from '../cron-health.mjs';
import { PHP_SHED } from '../php-lock.mjs';
import { IMPORT_HOLD_KEY, forgetImportOpen } from '../import-hold.mjs';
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
	const setTimer = (fn, ms) => { const timer = { at: w.now + ms, fn }; timers.push(timer); return timer; };
	const clearTimer = (timer) => { timers = timers.filter((x) => x !== timer); };
	// The alarm's own timers run on the same clock.
	t.mock.method(globalThis, 'setTimeout', setTimer);
	t.mock.method(globalThis, 'clearTimeout', clearTimer);
	const lock = w.lock = createPhpLock({ now: () => w.now, setTimer, clearTimer });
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
		if (run) await run(w);
		w.lost.push(w.mail && w.mail.lostWritesSeen());
		return { text: '{"ran":[]}' };
	} };
	const x = {
		cron: createCronState(), oc: { objectCache: new Map(), objectCacheBytes: 0, objectCacheCap: 1, ocReq: null, ocCtx: null, ocL2W: null }, fault: {}, stats: { failures: [] },
		lfs: createLfs(() => ({})), packs: createPacks(), ENGINE_RECYCLE_MIB: 100, PRIVATE, getEnv: () => w.object.env, runEpoch: () => 0, failureSeq: () => 0,
		withPhp, dropRuntime() {}, setTickMail: (m) => { w.mail = m; },
	};
	const workerState = w.state = {
		phpPending: 0, lastSpikeEndAt: 0, SPIKE_CRON_GRACE_MS: 2000, resetFailTotal: 0, dbState: {}, stats: {}, lfs: x.lfs, rt: {}, oc: x.oc, mailState: { pendingEmails: [] },
		PURGE_STATE_KEY, sqlMeter: { reset() {} }, cronCtx: x, withPhp, dropRuntime() {}, boot: async () => ({ php }), evictDrain: { draining: false },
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
	assert.equal(w.values.get(CRON_SKIP_KEY).skipped, 'no-turn');
	assert.ok(w.values.get(CRON_SKIP_KEY).waitedMs >= cronWaitMs(w.object.env));
	assert.equal(w.values.get(CRON_SKIP_KEY).phpPending, 1, 'request A');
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

for (const [hold, set, why] of [
	['an import', (w) => w.values.set(IMPORT_HOLD_KEY, w.now + MINUTE), 'import'],
	['a store move', (w) => w.values.set(MOVE_HOLD_KEY, w.now + MINUTE), 'move'],
	['a drain for /_evict', (w) => { w.state.evictDrain.draining = true; }, 'evict-drain'],
	['a spike op that ends', (w) => { w.state.lastSpikeEndAt = w.now; }, 'spike'],
]) {
	test(`#5250 ${hold} that starts while the leg waits stops it at its turn, and the alarm stays armed`, async (t) => {
		const w = world(t);
		const { done, alarm } = await queuedLeg(w);
		await w.advance(3000);
		set(w);
		done();
		await alarm;
		await flush();
		assert.deepEqual(w.legs, []);
		noRecord(w);
		assert.equal(w.values.get(CRON_SKIP_KEY).skipped, why);
		assert.ok(w.values.get(CRON_SKIP_KEY).waitedMs >= 3000);
		assert.equal(w.values.get(CRON_SKIP_KEY).phpPending, 0);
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

test('#5250 an import that is open at the turn stops the leg (DB_IN_DO=on)', async (t) => {
	const w = world(t);
	let open = false;
	Object.assign(w.object.env, { DB_IN_DO: 'on', REAL_TRANSACTIONS: 'off' });
	w.object.ctx.storage.sql = { exec: () => ({ raw: () => (open ? [['_open']] : []) }) };
	const { done, alarm } = await queuedLeg(w);
	open = true;
	forgetImportOpen(w.object); // as /_dbimport does
	done();
	await alarm;
	assert.deepEqual(w.legs, []);
	assert.equal(w.values.get(CRON_SKIP_KEY).skipped, 'import');
});

// The real purge code on this object, and what Pages.purge was sent when.
function purging(w) {
	const sent = [];
	w.object.ctx.exports = { Pages: { purge: async () => { sent.push(w.now); return { ok: true }; } } };
	w.object.sendDuePurge = function () { return sendDuePurge(this.ctx, this.env); };
	return sent;
}

test('#5250 purges asked before and during the wait go out while the leg waits, one for each gap', async (t) => {
	const w = world(t);
	const sent = purging(w);
	const done = w.request('request A');
	await flush();
	await w.tick();
	w.now = T0 + MINUTE + 1500;
	await requestPurge(w.object.ctx);
	const alarm = w.tick();
	await flush();
	assert.equal(w.lock.waiting, 1);
	assert.equal(sent.length, 1, 'the purge that was due went out before the turn');
	const first = sent[0];
	await w.advance(2000);
	await requestPurge(w.object.ctx);
	await w.advance(10_000);
	assert.equal(sent.length, 1, 'not before the gap');
	await w.advance(5000);
	assert.equal(sent.length, 2, 'sent while the leg still waits');
	assert.ok(sent[1] - first >= 15_000 && sent[1] - first <= 16_100, String(sent[1] - first));
	assert.deepEqual(w.legs, []);
	done();
	await alarm;
	assert.equal(w.legs.length, 1);
	const at = w.now;
	await requestPurge(w.object.ctx);
	await w.advance(30_000);
	assert.ok(sent.every((s) => s <= at), 'the poll stops with the wait');
});

test('#5250 a sender that polls waits for the purge budget and for the back-off', async (t) => {
	const w = world(t);
	let asked = 0;
	w.values.set(PURGE_STATE_KEY, { pending: true, firstAsked: T0 });
	w.object.sendDuePurge = async () => { asked++; return w.now + 10_000; };
	const { done, alarm } = await queuedLeg(w);
	const before = asked;
	await w.advance(8000);
	assert.equal(asked, before, 'not before the time the budget gave');
	await w.advance(4000);
	assert.equal(asked, before + 1);
	done();
	await alarm;
	assert.equal(purgeEarliest({ lastSent: T0 }), T0 + 15_000);
	assert.equal(purgeEarliest({ lastSent: T0, attempts: 1 }), T0 + 15_000, 'the gap is longer than the first back-off');
	assert.equal(purgeEarliest({ lastSent: T0, attempts: 2 }), T0 + 24_000);
	assert.equal(purgeEarliest({ lastSent: T0, attempts: 3 }), T0 + 48_000);
	const retryAt = w.now + 7000;
	const stub = { acquire: async () => ({ grant: false, retryAt }) };
	const env = { SITE_ORIGIN: 'https://site.example', PURGE_BUDGET: { idFromName: (n) => n, get: () => stub } };
	assert.equal(await sendDuePurge(w.object.ctx, env), retryAt, 'a refused budget answers with its time');
});

test('#5250 a purge that fails before the wait does not stop the leg or drop the runtime', async (t) => {
	const w = world(t);
	let dropped = 0;
	w.state.dropRuntime = () => { dropped++; };
	w.values.set(PURGE_STATE_KEY, { pending: true, firstAsked: T0 });
	let first = true;
	w.object.sendDuePurge = async () => { if (first && w.now > T0 + MINUTE) { first = false; throw new Error('storage'); } };
	const { done, alarm } = await queuedLeg(w);
	done();
	await alarm;
	assert.equal(w.legs.length, 1);
	assert.equal(dropped, 0);
});

test('#5250 the leg counts the writes it loses itself', async (t) => {
	const w = world(t, { run: async (x) => { x.state.resetFailTotal += 2; } });
	w.state.resetFailTotal = 5;
	const { done, alarm } = await queuedLeg(w);
	done();
	await alarm;
	assert.deepEqual(w.lost, [2]);
});

for (const [name, set] of [
	['a store move', (w) => w.values.set(MOVE_HOLD_KEY, T0 + 10 * MINUTE)],
	['an import', (w) => w.values.set(IMPORT_HOLD_KEY, T0 + 10 * MINUTE)],
	['a back-off', (w) => w.values.set(CRON_RUN_KEY, { done: false, deaths: 3, startedAt: T0 })],
]) {
	test(`#5250 no mark is written under ${name}`, async (t) => {
		const w = world(t);
		w.state.phpPending = 1;
		set(w);
		await w.tick();
		assert.deepEqual(marks(w), []);
	});
}

test('#5250 the mark goes when no work is due', async (t) => {
	const w = world(t, { lastRun: T0 });
	w.values.set(CRON_BLOCKED_KEY, T0 - MINUTE);
	w.state.phpPending = 1;
	await w.tick();
	assert.equal(w.values.get(CRON_BLOCKED_KEY), undefined);
	assert.deepEqual(w.legs, []);
});

test('#5250 half an interval of waiting does not queue the leg', async (t) => {
	const w = world(t);
	const done = w.request('request A');
	await flush();
	await w.tick();
	w.now = T0 + MINUTE / 2;
	const alarm = w.tick();
	await flush();
	assert.equal(w.lock.waiting, 0);
	await alarm;
	done();
});

test('#5250 the leg removes the email key', async (t) => {
	const w = world(t, { emailDue: T0 });
	const { done, alarm } = await queuedLeg(w);
	done();
	await alarm;
	assert.equal(w.legs.length, 1);
	assert.equal(w.values.get(EMAIL_DUE_KEY), undefined);
});

test('#5250 a request that ends while the mark is written leaves no mark behind', async (t) => {
	const w = world(t);
	w.state.phpPending = 1;
	const { storage } = w.object.ctx;
	const { put } = storage;
	storage.put = async (k, v) => { await put(k, v); if (k === CRON_BLOCKED_KEY) w.state.phpPending = 0; };
	await w.tick();
	assert.equal(w.legs.length, 1);
	assert.equal(w.values.get(CRON_BLOCKED_KEY), undefined);
});

test('#5250 a mark from the future (a clock step back) is due', async (t) => {
	assert.equal(cronTurnDue(T0 + 3_600_000, T0, MINUTE), true);
	const w = world(t);
	w.values.set(CRON_BLOCKED_KEY, T0 + 3_600_000);
	w.state.phpPending = 1;
	const alarm = w.tick();
	await flush();
	await alarm;
	assert.equal(w.legs.length, 1);
});

// A send that is out until release().
function slowSend(w) {
	let release;
	const out = new Promise((ok) => { release = ok; });
	let first = true;
	w.values.set(PURGE_STATE_KEY, { pending: true, firstAsked: T0 });
	w.object.sendDuePurge = async () => { if (first && w.now > T0 + MINUTE) { first = false; await out; } };
	return release;
}

test('#5250 a failed boot is dropped at once, also while a purge send of the wait is still out', async (t) => {
	const w = world(t);
	let dropped = 0;
	w.state.dropRuntime = () => { dropped++; };
	w.state.boot = async () => { throw new Error('boot failed'); };
	const release = slowSend(w);
	const { done, alarm } = await queuedLeg(w);
	done();
	await flush();
	assert.equal(dropped, 1, 'dropped before the send ends');
	release();
	await alarm;
});

for (const [name, send] of [['', () => () => {}], [' and a send still out', slowSend]]) {
	test(`#5250 a leg with no turn${name} leaves no timer and no storage read behind`, async (t) => {
		const w = world(t);
		w.values.set(PURGE_STATE_KEY, { pending: true, firstAsked: T0 });
		const release = send(w);
		const { alarm } = await queuedLeg(w);
		await w.advance(cronWaitMs(w.object.env));
		release();
		await w.advance(10_000);
		await alarm;
		let reads = 0;
		const { get } = w.object.ctx.storage;
		w.object.ctx.storage.get = async (k) => { reads++; return get(k); };
		await w.advance(MINUTE);
		assert.equal(reads, 0);
	});
}

for (const [name, answer, gap] of [['an ask just before the turn waits for the gap', { ok: true }, 15_000], ['a refused send keeps its back-off', { ok: false }, 12_000]]) {
	test(`#5250 after the wait, ${name}`, async (t) => {
		const w = world(t);
		const sent = purging(w);
		w.object.ctx.exports.Pages.purge = async () => { sent.push(w.now); return answer; };
		const done = w.request('request A');
		await flush();
		await w.tick();
		w.now = T0 + MINUTE + 1500;
		await requestPurge(w.object.ctx);
		const alarm = w.tick();
		await flush();
		assert.equal(sent.length, 1);
		await w.advance(1500);
		await requestPurge(w.object.ctx);
		done();
		await alarm;
		assert.equal(sent.length, 1, 'no second send at the end of the run');
		assert.ok(w.alarm > w.now && w.alarm - sent[0] >= gap - 10 && w.alarm - sent[0] <= 15_100, String(w.alarm - sent[0]));
	});
}

test('#5250 the record of the leg keeps what a send wrote to the purge state in the meantime', async (t) => {
	const w = world(t);
	const { get } = w.object.ctx.storage;
	// The streak is read between the read of the purge state and the write of the cron record.
	w.object.ctx.storage.get = async (k) => { if (k === CRON_BACKLOG_STREAK_KEY) w.values.set(PURGE_STATE_KEY, { pending: true, firstAsked: T0 }); return get(k); };
	const { done, alarm } = await queuedLeg(w);
	done();
	await alarm;
	assert.equal(w.values.get(PURGE_STATE_KEY).pending, true);
	assert.ok(w.values.get(PURGE_STATE_KEY).cron, 'and the record is there');
});

test('#5250 a lost grant with no turn to wait for closes the run record, and no death is counted', async (t) => {
	const w = world(t);
	w.state.cronCtx.withPhp = async () => PHP_SHED;
	w.now = T0 + 1500;
	await w.tick();
	const run = w.values.get(CRON_RUN_KEY);
	assert.deepEqual([run.done, run.deferred, run.deaths], [true, 'no-turn', 0]);
	assert.deepEqual(w.legs, []);
});

// One purge is asked before the turn; `during` runs in the leg.
async function askedThenRun(t, { during, purge } = {}) {
	const w = world(t, { run: during });
	const sent = purging(w);
	if (purge) w.object.ctx.exports.Pages.purge = async () => { sent.push(w.now); return purge; };
	const done = w.request('request A');
	await flush();
	await w.tick();
	w.now = T0 + MINUTE + 1500;
	await requestPurge(w.object.ctx);
	const alarm = w.tick();
	await flush();
	return { w, sent, done, alarm };
}

test('#5250 a send that the alarm cannot wait for stays asked, with an alarm', async (t) => {
	const { w, sent, done, alarm } = await askedThenRun(t, { purge: new Promise(() => {}) });
	done();
	await w.advance(8000);
	await alarm;
	assert.equal(sent.length, 1, 'no second send in this run');
	assert.equal(w.values.get(PURGE_STATE_KEY).pending, true);
	assert.ok(w.alarm > w.now && w.alarm <= w.now + 15_000, String(w.alarm - w.now));
});

test('#5250 an alarm that is due already is not moved to the later purge time', async (t) => {
	let due = null;
	const { w, done, alarm } = await askedThenRun(t, { during: async (x) => { due = x.alarm = x.now - 100; } });
	await requestPurge(w.object.ctx);
	done();
	await alarm;
	assert.ok(due, 'the leg ran');
	assert.equal(w.alarm, due);
});

test('#5250 a send keeps what was written to the purge state while it waited for the budget', async (t) => {
	const w = world(t);
	purging(w);
	w.values.set(PURGE_STATE_KEY, { pending: true, firstAsked: T0 });
	const stub = { acquire: async () => { w.values.set(PURGE_STATE_KEY, { ...w.values.get(PURGE_STATE_KEY), cron: { t: 1 } }); return { grant: true }; } };
	await sendDuePurge(w.object.ctx, { SITE_ORIGIN: 'https://site.example', PURGE_BUDGET: { idFromName: (n) => n, get: () => stub } });
	assert.deepEqual(w.values.get(PURGE_STATE_KEY).cron, { t: 1 });
});
