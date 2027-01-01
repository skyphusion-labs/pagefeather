// node --test runtime/tests/cron-wait-limit.test.mjs  (pagefeather#5250)
// The real alarm run (index/alarm-driver.mjs) on a simulated clock, with one PHP request always queued or running.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runRuntimeAlarm } from '../index/alarm-driver.mjs';
import { armBeforeRun, EMAIL_DUE_KEY } from '../alarm-arm.mjs';
import { CRON_LAST_KEY, createCronState } from '../index/cron.mjs';

const T0 = 1_800_000_000_000;
const HOUR = 3600_000;

// Runs each alarm at its time until a leg starts (CRON_LAST_KEY is written) or `limit` ms pass.
async function simulate(t, { pending, limit = HOUR, orderEveryMs = 10_000 }) {
	let now = T0, alarm = T0 + 1500, ticks = 0, retries = 0;
	t.mock.method(Date, 'now', () => now);
	t.mock.method(console, 'log', () => {});
	const values = new Map([[CRON_LAST_KEY, T0 - 60_000], [EMAIL_DUE_KEY, T0]]);
	const storage = {
		get: async (k) => values.get(k), put: async (k, v) => { values.set(k, v); }, delete: async (k) => { values.delete(k); },
		list: async () => new Map(), getAlarm: async () => alarm, setAlarm: async (at) => { alarm = Number(at); }, deleteAlarm: async () => { alarm = null; },
	};
	const stop = new Error('leg started');
	const put = storage.put;
	let startedAt = null;
	storage.put = async (k, v) => { if (k === CRON_LAST_KEY) { startedAt = now; throw stop; } return put(k, v); };
	const workerState = {
		phpPending: pending, lastSpikeEndAt: 0, SPIKE_CRON_GRACE_MS: 2000, dbState: {}, stats: {}, rt: {}, oc: { objectCache: new Map() }, mailState: { pendingEmails: [] },
		PURGE_STATE_KEY: 'purges', sqlMeter: { reset() {} }, cronCtx: { cron: createCronState() }, withPhp: (fn) => fn(), dropRuntime: () => {},
	};
	const object = { env: { SITE_ORIGIN: 'https://site.example', DB_IN_DO: 'off' }, ctx: { storage }, cronIdle: async () => ({ idle: false }), async sendDuePurge() {} };
	let nextOrder = T0 + orderEveryMs;
	while (alarm - T0 <= limit && startedAt === null) {
		now = alarm;
		while (nextOrder <= now) { values.set(EMAIL_DUE_KEY, nextOrder); nextOrder += orderEveryMs; } // each order marks its email due (#969)
		object.tickAt = await armBeforeRun(storage, now, 60_000);
		ticks++;
		await runRuntimeAlarm.call(object, workerState);
		if (alarm - now === 2000) retries++;
	}
	return { waitedMs: startedAt === null ? null : startedAt - T0, ticks, retries, skip: values.get('cron-skip') };
}

test('control: with no request queued, the leg starts at the first alarm', async (t) => {
	assert.equal((await simulate(t, { pending: 0 })).waitedMs, 1500);
});

test('with one request always queued, the leg starts within 2 minutes', async (t) => {
	const r = await simulate(t, { pending: 1 });
	process.stdout.write(`# one request always queued: waited ${r.waitedMs === null ? 'more than ' + HOUR : r.waitedMs} ms, ${r.ticks} alarms, ${r.retries} of them set 2 s ahead, last skip phpPending ${r.skip && r.skip.phpPending}\n`);
	assert.ok(r.waitedMs !== null && r.waitedMs <= 120_000, 'the leg did not start in one simulated hour');
});

test('the same with no new orders, so the 3 minute email rush ends', async (t) => {
	const r = await simulate(t, { pending: 1, orderEveryMs: Infinity });
	process.stdout.write(`# no new orders: waited ${r.waitedMs === null ? 'more than ' + HOUR : r.waitedMs} ms, ${r.ticks} alarms, ${r.retries} of them set 2 s ahead\n`);
	assert.ok(r.waitedMs !== null && r.waitedMs <= 120_000, 'the leg did not start in one simulated hour');
});
