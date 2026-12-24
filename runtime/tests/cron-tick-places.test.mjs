// #4321: the approach A cron tick under a slow database. The idle check and the upload sweep each have their own place,
// so a sweep that is still running never makes due cron work wait.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchRuntimeObject } from '../index/object-request.mjs';
import { CRON_TICK_HEADER, CRON_TICK_PATH } from '../a-cron.mjs';
import { IDLE_KEY } from '../cron-idle.mjs';
import { MARKER_PREFIX } from '../upload-intent.mjs';

function harness({ cronIdle }) {
	const now = Date.now();
	const values = new Map([[IDLE_KEY, { n: 3 }]]);
	let alarm = now + 30 * 60_000; // backed off by the idle gate
	const storage = {
		get: async (k) => values.get(k), put: async (k, v) => { values.set(k, v); }, delete: async (k) => { values.delete(k); },
		getAlarm: async () => alarm, setAlarm: async (at) => { alarm = at; }, deleteAlarm: async () => { alarm = null; }, sync: async () => {},
	};
	let freeSweep;
	const sweepHeld = new Promise((r) => { freeSweep = r; });
	let reads = 0; // only the first sweep read waits: with a place not held, these tests fail, they do not hang (#4430)
	const env = { A_CRON: 'on', MEDIA: { list: async () => ({ objects: [{ key: `${MARKER_PREFIX}uploads/2026/01/a.jpg`, uploaded: 0 }] }), delete: async () => {} } };
	const object = { env, ctx: { storage }, cronIdle };
	const state = {
		ORIGIN_HEADER: 'x-wp-public-origin', ORIGIN_KEY: 'origin', mailState: {}, phpLock: { configure() {} },
		r2State: { dbHandler: { oneShot: async () => { if (++reads === 1) await sweepHeld; return { ok: false }; } }, dbState: {}, env },
	};
	const tick = async () => (await fetchRuntimeObject.call(object, state, new Request('https://do.internal' + CRON_TICK_PATH,
		{ method: 'POST', headers: { [CRON_TICK_HEADER]: '1', 'x-wp-public-origin': 'https://site.example' } }))).json();
	return { tick, freeSweep, backOff: () => { alarm = Date.now() + 30 * 60_000; }, alarm: () => alarm };
}
const settle = () => new Promise((r) => setTimeout(r, 20));

test('#4321 with a sweep still running, a later tick still makes the idle check and pulls the alarm in when work is due', async () => {
	let checks = 0;
	const h = harness({ cronIdle: async () => { checks++; return { idle: false }; } });
	const first = h.tick(); // its sweep stays on one slow read
	await settle();
	assert.equal(checks, 1);
	h.backOff();
	const second = await h.tick();
	assert.equal(checks, 2, 'the later tick made its own idle check');
	assert.equal(second.pulled, true);
	assert.equal(second.busy, undefined);
	assert.ok(h.alarm() < Date.now() + 2 * 60_000, 'the backed-off alarm was pulled in');
	h.freeSweep();
	await first;
});

test('#4321 a tick that finds another idle check running keeps the alarm and says so', async () => {
	let checks = 0, answer;
	// Only the first check waits. With the place not held, the second tick ends and the test fails (#4430).
	const h = harness({ cronIdle: () => (++checks === 1 ? new Promise((r) => { answer = r; }) : Promise.resolve({ idle: false })) });
	h.freeSweep();
	const first = h.tick();
	await settle();
	const at = h.alarm();
	const second = await h.tick();
	assert.equal(checks, 1);
	assert.equal(second.busy, true);
	assert.equal(h.alarm(), at);
	answer({ idle: false });
	assert.equal((await first).pulled, true);
});
