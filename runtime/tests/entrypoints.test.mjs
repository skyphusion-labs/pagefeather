import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runRuntimeAlarm } from '../index/alarm-driver.mjs';
import { CRON_RUN_KEY } from '../cron-health.mjs';
import { MOVE_HOLD_KEY, moveHoldRequest } from '../move-hold.mjs';
import { CRON_LAST_KEY, CRON_SKIP_KEY } from '../index/cron.mjs';
import { fetchRuntimeObject } from '../index/object-request.mjs';
import { routePhpMessage } from '../index/php-message.mjs';
import { handleInner } from '../index/php-request.mjs';
import { RUN_ENDED_REPLY } from '../index/pure.mjs';

test('the PHP request drops a runtime from another origin before serving its request state', async () => {
	const req = new Request('https://site.example/_last');
	const ctx = { inObject: true };
	const state = {
		oc: {},
		rt: { bootOrigin: 'https://previous.example', bootPromise: Promise.resolve() },
		runtimeDrops: 0,
		siteOrigin: (_env, url) => url.origin,
		dropRuntimeIdle() { state.rt.bootPromise = null; },
	};
	const response = await handleInner(state, req, {}, new URL(req.url), true, 0, ctx);
	assert.deepEqual(await response.json(), {});
	assert.equal(state.oc.ocCtx, ctx);
	assert.equal(state.rt.bootPromise, null);
	assert.equal(state.runtimeDrops, 1);
});

test('the object can answer a frame probe before it has a public origin', async () => {
	const env = { DB_IN_DO: 'off' };
	const object = { env, ctx: { storage: {} } };
	let lockConfigured = false;
	const state = { mailState: {}, packs: { storage: null }, phpLock: { configure() { lockConfigured = true; } } };
	const response = await fetchRuntimeObject.call(object, state, new Request('https://do.internal/_frame'));
	assert.deepEqual(await response.json(), { frame: null, reason: 'no undo log' });
	assert.equal(state.ENV, env);
	assert.equal(state.mailState.objStorage, object.ctx.storage);
	assert.equal(state.packs.storage, null, 'pagefeather#3221 (REVIEW-3255-ERNST F2): no pack store handle outside the PHP turn');
	assert.equal(lockConfigured, true);
});

test('an alarm that is not due still sends purges and leaves the next alarm in place', async () => {
	const values = new Map([[CRON_LAST_KEY, Date.now()]]);
	const nextAlarm = Date.now() + 30_000;
	const env = { SITE_ORIGIN: 'https://site.example' };
	let purgeSent = false;
	const object = {
		env,
		ctx: { storage: {
			get: async (key) => values.get(key),
			put: async (key, value) => values.set(key, value),
			getAlarm: async () => nextAlarm,
		} },
		async sendDuePurge() { purgeSent = true; },
	};
	const state = { phpPending: 0, lastSpikeEndAt: 0, packs: { storage: null } };
	await runRuntimeAlarm.call(object, state);
	assert.equal(state.packs.storage, null, 'pagefeather#3221 (REVIEW-3255-ERNST F2): the alarm sets no pack store handle outside the cron lock');
	assert.equal(values.get(CRON_SKIP_KEY).notDue, true);
	assert.equal(purgeSent, true);
	assert.equal(state.ENV, env);
});

test('the alarm record, done log and manual cron reply keep a leg loss without a memory reset (#4298)', async (t) => {
	const values = new Map();
	const env = { SITE_ORIGIN: 'https://site.example', A_CRON: 'on' };
	const storage = {
		get: async key => values.get(key),
		put: async (key, value) => values.set(key, value),
		delete: async key => values.delete(key),
		getAlarm: async () => Date.now() + 30_000,
	};
	const object = { env, ctx: { storage }, cronIdle: async () => ({ idle: false }), async sendDuePurge() {} };
	const state = {
		phpPending: 0, lastSpikeEndAt: 0, SPIKE_CRON_GRACE_MS: 0, dbState: {}, stats: {}, lfs: {}, rt: {},
		PURGE_STATE_KEY: 'purges', resetFailTotal: 0, oc: {}, siteOrigin: () => env.SITE_ORIGIN,
		sqlMeter: { reset() {} }, mailState: { pendingEmails: [] }, packs: { storage: null },
		cronCtx: { getEnv: () => env, withPhp: async () => ({ ran: true, lostWrites: 1 }) },
	};
	const logs = [];
	t.mock.method(console, 'log', line => logs.push(JSON.parse(line)));
	await runRuntimeAlarm.call(object, state);
	assert.equal(values.get('purges').cron.lostWrites, 1);
	assert.equal(logs.find(row => row.m === 'cron' && row.done === 1).lostWrites, 1);
	const req = new Request(env.SITE_ORIGIN + '/_runcron');
	const response = await handleInner(state, req, env, new URL(req.url), true, 0, {});
	assert.equal((await response.json()).lostWrites, 1);
});

test('a move hold set during the cron idle check prevents a new cron leg', async () => {
	const checkingIdle = Promise.withResolvers();
	const idleResult = Promise.withResolvers();
	const values = new Map();
	const storage = {
		get: async (key) => values.get(key),
		put: async (key, value) => values.set(key, value),
		delete: async (key) => values.delete(key),
		getAlarm: async () => Date.now() + 30_000,
	};
	const env = { SITE_ORIGIN: 'https://site.example', A_CRON: 'on' };
	let purges = 0;
	let legs = 0;
	const object = {
		env,
		ctx: { storage },
		cronIdle() {
			checkingIdle.resolve();
			return idleResult.promise;
		},
		async sendDuePurge() { purges++; },
	};
	const state = {
		phpPending: 0, lastSpikeEndAt: 0, SPIKE_CRON_GRACE_MS: 0, dbState: {}, stats: {}, lfs: {}, rt: {},
		sqlMeter: { reset() {} }, mailState: { pendingEmails: [] }, packs: { storage: null },
		cronCtx: { getEnv: () => env, withPhp: async () => { legs++; return { deferred: 'fixture' }; } },
	};
	const alarm = runRuntimeAlarm.call(object, state);
	await checkingIdle.promise;
	const hold = await moveHoldRequest(storage, 'POST', new URL('https://site.example/_hold?ms=60000'));
	assert.deepEqual((await hold.json()).legRunning, false);
	assert.ok(values.has(MOVE_HOLD_KEY));
	idleResult.resolve({ idle: false });
	await alarm;
	assert.equal(legs, 0);
	assert.equal(values.has(CRON_RUN_KEY), false);
	assert.equal(values.has(CRON_LAST_KEY), false);
	assert.equal(values.get(CRON_SKIP_KEY).moveHeld, true);
	assert.equal(purges, 1);
});

// #3294 (REVIEW-3312-ERNST F7): while the object drains for /_evict, no cron leg starts (the next tick is armed already), so the
// drain never waits on a leg to its bound. The control arm runs the same tick with no drain and starts the leg.
for (const draining of [true, false]) {
	test('a cron leg ' + (draining ? 'does not start while the object drains for /_evict' : 'starts when no drain is set (the control)'), async () => {
		const values = new Map();
		const storage = {
			get: async (key) => values.get(key),
			put: async (key, value) => values.set(key, value),
			delete: async (key) => values.delete(key),
			getAlarm: async () => Date.now() + 30_000,
		};
		const env = { SITE_ORIGIN: 'https://site.example', A_CRON: 'on' };
		let legs = 0;
		const object = { env, ctx: { storage }, cronIdle: async () => ({ idle: false }), async sendDuePurge() {} };
		const state = {
			phpPending: 0, lastSpikeEndAt: 0, SPIKE_CRON_GRACE_MS: 0, dbState: {}, stats: {}, lfs: {}, rt: {},
			sqlMeter: { reset() {} }, mailState: { pendingEmails: [] }, packs: { storage: null },
			cronCtx: { getEnv: () => env, withPhp: async () => { legs++; return { deferred: 'fixture' }; } },
			evictDrain: { draining },
		};
		await runRuntimeAlarm.call(object, state);
		if (draining) {
			assert.equal(legs, 0, 'no leg while draining');
			assert.equal(values.get(CRON_SKIP_KEY).evicting, true, 'the skip says why');
		} else {
			assert.equal(legs, 1, 'the rig starts a leg when nothing holds it');
		}
	});
}

test('a stale PHP message can report progress but cannot reach the transaction handler', async () => {
	let progress = 0;
	const state = {
		phpLock: { progress() { progress++; } },
		runEpoch: 2,
	};
	const reply = await routePhpMessage(state, JSON.stringify({ txn: { op: 'begin' } }), 1);
	assert.equal(reply, RUN_ENDED_REPLY);
	assert.equal(progress, 1);
});

test('the alarm does not end while a write to the persistent cache is not settled (#4026)', async () => {
	const write = Promise.withResolvers();
	const values = new Map([[CRON_LAST_KEY, Date.now()]]);
	const object = {
		env: { SITE_ORIGIN: 'https://site.example' },
		ctx: { storage: { get: async (key) => values.get(key), put: async (key, value) => values.set(key, value), getAlarm: async () => Date.now() + 30_000 } },
		async sendDuePurge() {},
	};
	const state = { phpPending: 0, lastSpikeEndAt: 0, packs: { storage: null }, oc: { held: new Set([write.promise]) } };
	let ended = false;
	const alarm = runRuntimeAlarm.call(object, state).then(() => { ended = true; });
	await new Promise((ok) => setTimeout(ok, 20));
	assert.equal(ended, false);
	write.resolve();
	await alarm;
	assert.equal(ended, true);
});

test('a remote OPcache dump refuses before reading an unheld file and preserves counters (#4500)', async () => {
	const origin = 'https://site.example';
	let ended = 0;
	const packs = { remotePacks: { has: () => false, endRequest() { ended++; } } };
	const php = {
		listFiles: () => ['unheld.bin'],
		isDir: () => false,
		readFileAsBuffer() { assert.fail('read from an unheld pack'); },
	};
	const bootPromise = Promise.resolve({ php });
	const state = {
		oc: {}, packs, siteOrigin: () => origin, ISOLATE_ID: 'test', runtimeDrops: 2,
		OPCACHE_REMOTE: true, rt: { bootPromise, bootOrigin: origin, runtimeSerial: 3 },
	};
	const call = path => handleInner(state, new Request(origin + path), {}, new URL(origin + path), true, 0, {});
	const response = await call('/_opcache-dump');
	assert.equal(response.status, 409);
	assert.match(await response.text(), /remote packs/);
	assert.deepEqual(['x-isolate', 'x-runtime-drops', 'x-runtimes'].map(key => response.headers.get(key)), ['test', '2', '3']);
	assert.equal(ended, 1);
	assert.equal(state.rt.bootPromise, bootPromise);
	assert.equal((await call('/_last')).status, 200);
});
