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

test('a bearer that is only near a key is refused', async () => {
	const { env, call, calls } = entry();
	for (const token of [env.SPIKE_TOKEN, env.LOAD_KEY]) {
		for (const near of [token.slice(0, -1), token + '0', token.slice(0, -1) + (token.endsWith('0') ? '1' : '0')]) {
			assert.equal((await call(checkout, false, { authorization: 'Bearer ' + near })).status, 404);
		}
	}
	assert.equal(calls.length, 0);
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

test('operator sees only action counts and fixed classifications from the primary', async () => {
	const { DatabaseSync } = await import('node:sqlite');
	const { emailFailures } = await import('./woo-gate.mjs');
	const db = new DatabaseSync(':memory:');
	const sql = {exec(query, ...params) {
		return {toArray:() => db.prepare(query).all(...params)};
	}};
	const {env, call, calls} = entry();
	env.SITE_ORIGIN = 'https://site.invalid';
	const route = '/diagnostics/email';
	let reads = 0;
	const object = {trialEmailFailures() { reads++; return emailFailures(sql); }};
	env.PHP_RUNTIME = {idFromName: name => name, get(name) {
		assert.equal(name, 'php-0');
		return object;
	}};
	assert.equal((await call(route, false)).status, 404);
	assert.equal((await call(route, true, {authorization:''})).status, 404);
	assert.equal((await call(route, true, {}, 'GET')).status, 404);
	assert.equal((await call(route+'?query=1', true)).status, 404);
	env.SITE_ORIGIN = 'https://other.invalid';
	assert.equal((await call(route, true)).status, 404);
	env.SITE_ORIGIN = 'https://site.invalid';
	assert.equal(reads, 0);
	assert.equal((await call(route, true)).status, 503);
	db.exec("CREATE TABLE wp_actionscheduler_actions(action_id INTEGER PRIMARY KEY, hook TEXT, status TEXT, args TEXT, extended_args TEXT, attempts INTEGER, schedule TEXT)");
	db.exec("CREATE TABLE wp_actionscheduler_logs(log_id INTEGER PRIMARY KEY, action_id INTEGER, message TEXT)");
	const hook = 'woocommerce_send_queued_transactional_email';
	const insert = db.prepare('INSERT INTO wp_actionscheduler_actions VALUES(?,?,?,?,?,?,?)');
	const log = db.prepare('INSERT INTO wp_actionscheduler_logs(action_id,message) VALUES(?,?)');
	const payload = JSON.stringify(['woocommerce_order_status_pending_to_processing',[env.WOO_KEY]]);
	const schedule = 'O:30:"ActionScheduler_SimpleSchedule":2:{s:22:"\x00*\x00scheduled_timestamp";i:1798054217;s:41:"\x00ActionScheduler_SimpleSchedule\x00timestamp";i:1798054217;}';
	insert.run(1,hook,'canceled','digest',payload,0,schedule);
	log.run(1,'This action data appears to be corrupt.');
	log.run(1,'pf-woo-fetch invalid_schedule');
	log.run(1,'pf-woo-read prefix valid');
	insert.run(2,hook,'failed',payload,null,1,schedule.slice(0,47));
	log.run(2,'action failed via WP Cron: Woo fixture sink refused event');
	insert.run(3,hook,'failed',payload,'42',1,'');
	log.run(3,'action failed: '+env.SPIKE_TOKEN);
	insert.run(4,hook,'canceled','broken',null,0,'');
	insert.run(5,hook,'complete','["other"]',null,1,schedule);
	insert.run(6,'pf_trial_job','failed',payload,null,1,schedule);
	db.exec('PRAGMA query_only = ON');
	const res = await call(route, true);
	assert.equal(res.status, 200);
	assert.equal(res.headers.get('cache-control'), 'private, no-store');
	const base = {count:1, source:'args', fetch:'unobserved', phpBytes:'unobserved', phpArgs:'unobserved',
		sqlBytes:'full', sqlText:'prefix', jsLength:'full', schedule:'simple', data:'array'};
	const empty = {...base, sqlBytes:'other', sqlText:'other', jsLength:'other', schedule:'empty'};
	assert.deepEqual(await res.json(), {groups:[
		{...base,state:'canceled',event:'processing',reason:'corrupt_before_attempt',source:'extended_args',
			fetch:'invalid_schedule',phpBytes:'prefix',phpArgs:'valid'},
		{...base,state:'failed',event:'processing',reason:'sink_refused',sqlBytes:'prefix',jsLength:'prefix',schedule:'truncated_at_nul'},
		{...empty,state:'failed',event:'unknown',reason:'execution',source:'extended_args',data:'scalar'},
		{...empty,state:'canceled',event:'unknown',reason:'unclassified',data:'invalid'},
		{...base,state:'complete',event:'other',reason:'none'},
	]});
	assert.equal(emailFailures({exec:() => ({toArray:() => Array(101)})}), null);
	object.trialEmailFailures = () => [{state:'failed',event:'other',reason:env.LOAD_KEY,count:1}];
	assert.deepEqual(await (await call(route,true)).json(), {error:'unavailable'});
	object.trialEmailFailures = () => { throw Error(env.LOAD_KEY); };
	assert.deepEqual(await (await call(route,true)).json(), {error:'unavailable'});
	assert.equal(calls.length, 0);
	db.close();
});
