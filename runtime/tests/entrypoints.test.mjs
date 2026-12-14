import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runRuntimeAlarm } from '../index/alarm-driver.mjs';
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
	const state = { mailState: {}, phpLock: { configure() { lockConfigured = true; } } };
	const response = await fetchRuntimeObject.call(object, state, new Request('https://do.internal/_frame'));
	assert.deepEqual(await response.json(), { frame: null, reason: 'no undo log' });
	assert.equal(state.ENV, env);
	assert.equal(state.mailState.objStorage, object.ctx.storage);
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
	const state = { phpPending: 0, lastSpikeEndAt: 0 };
	await runRuntimeAlarm.call(object, state);
	assert.equal(values.get(CRON_SKIP_KEY).notDue, true);
	assert.equal(purgeSent, true);
	assert.equal(state.ENV, env);
});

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
