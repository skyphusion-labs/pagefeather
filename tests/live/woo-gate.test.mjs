import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gate, alarmWithKill, afterSinkResponse } from './woo-gate.mjs';

function entry() {
	const calls = [];
	const env = { SPIKE_TOKEN: randomBytes(32).toString('hex'), LOAD_KEY: randomBytes(32).toString('hex'),
		WOO_KEY: randomBytes(32).toString('hex'), FAULT_INJECT: 'sql-fail', DB_IN_DO: 'on' };
	const site = gate({ fetch(req) { calls.push(req); return Response.json({ order_id: 1 }); } });
	const call = (path, admin, more = {}, method = 'POST') => site.fetch(new Request('https://site.invalid' + path, {
		method, headers: { authorization: 'Bearer ' + (admin ? env.SPIKE_TOKEN : env.LOAD_KEY), ...more }
	}), env, {});
	return { env, call, calls };
}

const checkout = '/wp-json/wc/store/v1/checkout';
const setup = '/wp-json/pf-woo/v1/run/1234567890abcdef';
test('load credential cannot start, restart, forward credentials or inject faults', async () => {
	const { call, calls, env } = entry();
	for (const path of [setup, '/restart/primary', '/identity/primary', '/_dbimport', checkout + '?x=1']) {
		assert.equal((await call(path, false)).status, 404);
	}
	assert.equal((await call(checkout, false, { 'x-trial-fault': 'end' })).status, 404);
	assert.equal(calls.length, 0);
	assert.equal((await call(checkout, false, {
		'cart-token': 'shopper', nonce: 'nonce', 'x-spike-token': 'ignored',
		'x-pf-woo-key': 'ignored', 'x-pf-fault': 'ignored'
	})).status, 200);
	assert.equal(calls[0].headers.get('cart-token'), 'shopper');
	for (const name of ['authorization', 'x-spike-token', 'x-pf-woo-key', 'x-pf-fault']) {
		assert.equal(calls[0].headers.get(name), null);
	}
	assert.equal((await call(setup, true)).status, 200);
	assert.equal(calls[1].headers.get('x-pf-woo-key'), env.WOO_KEY);
	env.LOAD_KEY = env.SPIKE_TOKEN;
	assert.equal((await call(setup, true)).status, 404);
});

test('admin controls discard only a successful reply or inject frame close on checkout', async () => {
	const { call, calls, env } = entry();
	const lost = await call(checkout, true, { 'x-trial-fault': 'discard' });
	assert.equal(lost.status, 504);
	assert.equal(lost.headers.get('x-trial-discarded'), '1');
	assert.equal((await call(checkout, true, { 'x-trial-fault': 'end' })).status, 200);
	assert.equal(calls[1].headers.get('x-pf-fault-end'), 'on');
	assert.equal(calls[1].headers.get('x-spike-token'), env.SPIKE_TOKEN);
	delete env.FAULT_INJECT;
	assert.equal((await call(checkout, true, { 'x-trial-fault': 'end' })).status, 404);
	assert.equal((await call(setup, true, { 'x-trial-fault': 'discard' })).status, 404);
	assert.equal(calls.length, 2);
});

test('cron overrides are refused, kill only fires during alarm on a first marker', async () => {
	const { env, call } = entry();
	for (const name of ['CRON_AS_ACTIONS', 'CRON_INTERVAL_MS']) {
		env[name] = '1';
		assert.equal((await call(setup, true)).status, 404);
		delete env[name];
	}
	const sink = 'https://example.invalid';
	const url = new URL('/v1/0123456789abcdef/kill/1/1', sink);
	let calls = 0;
	await alarmWithKill(() => { calls++; }, async () => {
		afterSinkResponse(url, { status: 204 }, sink);
		afterSinkResponse(url, { status: 205 }, 'https://wrong.invalid');
		assert.equal(calls, 0);
		afterSinkResponse(url, { status: 205 }, sink);
	});
	afterSinkResponse(url, { status: 205 }, sink);
	assert.equal(calls, 1);
});
