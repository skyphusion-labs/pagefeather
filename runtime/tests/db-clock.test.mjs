// node --test runtime/tests/db-clock.test.mjs (pq1210, #2099, corrected by #2112, for #2083)
// The DB wait timing mode (runtime/db-clock.mjs). The measured model of a Cloudflare isolate (#2112): Date.now() across an
// await holds the I/O wait and rare stalls, NOT the JS CPU between I/O points, and a zero timer moves it 0 ms. So the mode
// records the naive per-statement wait only (reply stamp minus the stamp before the send): sum, max, histogram, in-flight
// counts. It never splits a statement into CPU and round trip, and it starts no timer.
import { engineSrc } from './engine-src.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDbClock, dbClockOn, BUCKET_BOUNDS_MS, BUCKETS } from '../db-clock.mjs';

function isolate() {
	const w = { C: 1000, nowCalls: 0, inflight: 0 };
	w.now = () => { w.nowCalls++; return w.C; };
	w.statement = (wait, value = { ok: true }) => async () => { w.C += wait; return value; }; // the reply is I/O: the clock moves
	return w;
}

test('off: one stamp before and one after, no record, no field', async () => {
	const w = isolate();
	const c = createDbClock({ on: false, now: w.now });
	const reply = { ok: true };
	const r = await c.time(w.statement(7, reply));
	assert.equal(w.nowCalls, 2, 'one now() before, one after');
	assert.equal(r.value, reply, 'the reply passes through untouched');
	assert.equal(r.dbMs, 7);
	assert.equal(r.rec, null, 'off records nothing');
	assert.equal(c.summary().n, 0);
	assert.equal(c.on, false);
});

test('on: the wait is the naive figure, dbMs is unchanged, and no gap or round-trip field exists anywhere', async () => {
	const w = isolate();
	w.inflight = 3;
	const c = createDbClock({ on: true, now: w.now, inflight: () => w.inflight });
	const r = await c.time(w.statement(7));
	assert.equal(r.dbMs, 7);
	assert.equal(r.rec.waitMs, 7);
	assert.deepEqual(Object.keys(r.rec).sort(), ['inflDone', 'inflSend', 'waitMs']);
	await c.time(w.statement(5));
	const s = c.summary();
	assert.equal(s.n, 2);
	assert.equal(s.waitMs, 12);
	assert.equal(s.waitMax, 7);
	assert.deepEqual(Object.keys(s).sort(), ['inflDoneMax', 'inflDoneSum', 'inflSendMax', 'inflSendSum', 'n', 'waitHist', 'waitMax', 'waitMs']);
	assert.ok(!/gap|rtt/i.test(JSON.stringify(s) + JSON.stringify(r.rec)), 'no gap or rtt field');
});

test('on and off read the same dbMs for the same statement (old and new lines compare)', async () => {
	const a = isolate(), b = isolate();
	const off = await createDbClock({ on: false, now: a.now }).time(a.statement(6));
	const on = await createDbClock({ on: true, now: b.now }).time(b.statement(6));
	assert.equal(off.dbMs, on.dbMs);
});

test('on makes the same number of now() calls as off (two) and starts no timer', async () => {
	const realSetTimeout = globalThis.setTimeout;
	let timers = 0;
	globalThis.setTimeout = (...a) => { timers++; return realSetTimeout(...a); };
	try {
		const w = isolate();
		await createDbClock({ on: true, now: w.now }).time(w.statement(4));
		assert.equal(w.nowCalls, 2);
		assert.equal(timers, 0, 'no timer in the on path');
	} finally { globalThis.setTimeout = realSetTimeout; }
});

test('in flight at send and at reply, as max and sum', async () => {
	const w = isolate();
	const c = createDbClock({ on: true, now: w.now, inflight: () => w.inflight });
	w.inflight = 4;
	await c.time(async () => { w.inflight = 2; w.C += 3; return {}; }); // at send 4, at reply 2
	w.inflight = 1;
	await c.time(async () => { w.inflight = 1; w.C += 3; return {}; });
	const s = c.summary();
	assert.equal(s.inflSendMax, 4);
	assert.equal(s.inflSendSum, 5);
	assert.equal(s.inflDoneMax, 2);
	assert.equal(s.inflDoneSum, 3);
});

test('histogram: fixed buckets 0-2, 2-5, 5-10, 10-20, 20-50, 50+ (a value on a bound goes up)', async () => {
	assert.deepEqual([...BUCKET_BOUNDS_MS], [2, 5, 10, 20, 50]);
	assert.equal(BUCKETS, 6);
	const w = isolate();
	const c = createDbClock({ on: true, now: w.now });
	for (const wait of [0, 1, 2, 4, 5, 9, 10, 19, 20, 49, 50, 400]) await c.time(w.statement(wait));
	const s = c.summary();
	assert.deepEqual(s.waitHist, [2, 2, 2, 2, 2, 2]);
	assert.equal(s.waitHist.reduce((a, b) => a + b, 0), s.n, 'every statement lands in exactly one bucket');
	assert.equal(s.waitMax, 400);
	s.waitHist[0] = 99; // the summary is a copy
	assert.equal(c.summary().waitHist[0], 2);
});

test('a statement the versions guard answered from its cache is not counted (nothing left for the database)', async () => {
	const w = isolate();
	const c = createDbClock({ on: true, now: w.now });
	const r = await c.time(async () => { w.C += 1; return { skipped: true, reply: { ok: true, rows: [] } }; }, (v) => v.skipped);
	assert.equal(r.rec, null);
	assert.equal(c.summary().n, 0);
	assert.equal(c.summary().waitHist.reduce((a, b) => a + b, 0), 0, 'not in the histogram either');
	assert.equal(r.dbMs, 1, 'dbMs still reads done minus before');
});

test('a statement that throws leaves no half record, and the error passes through', async () => {
	const w = isolate();
	const c = createDbClock({ on: true, now: w.now });
	await assert.rejects(c.time(async () => { throw new Error('boom'); }), /boom/);
	assert.equal(c.summary().n, 0);
});

test('the default clock is Date.now (no argument needed)', async () => {
	const c = createDbClock({ on: true });
	const r = await c.time(async () => 'ok');
	assert.equal(r.value, 'ok');
	assert.equal(c.summary().n, 1);
});

// ---- the gate (TM-PQ1210-1, TM-PQ1210-2): four cells, a timer count, and the exact var value ----
const hdr = (o) => new Headers(o);
async function ticksFor(env, headers) { // 1 when the mode recorded the statement, 0 when it did not (the gate's two states)
	const w = isolate();
	const c = createDbClock({ on: await dbClockOn(env, headers), now: w.now });
	await c.time(w.statement(3));
	return c.summary().n;
}
test('TM-PQ1210-1: the header form is a valid spike token AND x-pf-db-clock exactly 1 (four cells, recorded counted)', async () => {
	const env = { SPIKE_TOKEN: 'sekrit-token' };
	assert.equal(await ticksFor(env, hdr({ 'x-spike-token': 'sekrit-token', 'x-pf-db-clock': '1' })), 1, 'token yes, header yes: recorded');
	assert.equal(await ticksFor(env, hdr({ 'x-spike-token': 'wrong', 'x-pf-db-clock': '1' })), 0, 'token no, header yes: not recorded');
	assert.equal(await ticksFor(env, hdr({ 'x-spike-token': 'sekrit-token' })), 0, 'token yes, header no: not recorded');
	assert.equal(await ticksFor(env, hdr({})), 0, 'token no, header no: not recorded');
	for (const v of ['true', 'on', '0', '', '11', 'yes']) assert.equal(await ticksFor(env, hdr({ 'x-spike-token': 'sekrit-token', 'x-pf-db-clock': v })), 0, 'valid token, header ' + JSON.stringify(v) + ': not recorded');
});
test('TM-PQ1210-1: an unset or empty SPIKE_TOKEN never turns it on, even with an empty or matching given value', async () => {
	for (const want of [undefined, '', null]) {
		assert.equal(await ticksFor({ SPIKE_TOKEN: want }, hdr({ 'x-spike-token': '', 'x-pf-db-clock': '1' })), 0);
		assert.equal(await ticksFor({ SPIKE_TOKEN: want }, hdr({ 'x-pf-db-clock': '1' })), 0);
		assert.equal(await ticksFor({ SPIKE_TOKEN: want }, hdr({ 'x-spike-token': 'x', 'x-pf-db-clock': '1' })), 0);
	}
	assert.equal(await ticksFor({}, hdr({ 'x-pf-db-clock': '1' })), 0, 'no env var at all');
});
test('TM-PQ1210-1: no other door: a query parameter or a cookie never turns it on', async () => {
	const env = { SPIKE_TOKEN: 'sekrit-token' };
	assert.equal(await dbClockOn(env, hdr({ 'x-spike-token': 'sekrit-token', cookie: 'x-pf-db-clock=1' })), false);
	assert.equal(await dbClockOn(env, hdr({ 'x-spike-token': 'sekrit-token', 'x-pf-db-clock-2': '1' })), false);
	assert.equal(await dbClockOn(env, null), false);
});
test('TM-PQ1210-2: the Worker var accepts exactly "on" (1, true, ON, yes are off); then no token is needed', async () => {
	assert.equal(await ticksFor({ DB_CLOCK_TICK: 'on' }, hdr({})), 1);
	for (const v of ['1', 'true', 'ON', 'On', 'yes', 'off', '', ' on', 'on ', 1, true, undefined, null]) assert.equal(await ticksFor({ DB_CLOCK_TICK: v }, hdr({})), 0, 'DB_CLOCK_TICK=' + JSON.stringify(v));
});

// ---- the wiring in the engine (index.js is read as text: it cannot be imported under node) ----
const src = engineSrc();
test('TM-PQ1210-3/4 wiring: the clock is set per request after the lock, cleared in a finally; one gate; no header, no qtrace from the var', () => {
	const lines = src.split('\n');
	const uses = lines.filter((l) => /dbClockCur/.test(l));
	for (const l of uses) assert.ok(!/headers|\.set\(|new Response|Response\.json/.test(l.replace(/req\.headers/g, '')), 'dbClockCur is never near a response: ' + l.trim().slice(0, 100));
	assert.equal(lines.filter((l) => /dbClockCur = \(await dbClockOn\(env, req\.headers\)\)/.test(l)).length, 1, 'one place turns it on, through dbClockOn');
	// Exactly three assignments after the declaration: the one gate, the clear in handleInner's finally, the clear at the cron leg start.
	const assigns = lines.filter((l) => /\bdbClockCur\s*(\|\||&&|\?\?)?=(?!=)/.test(l) && !/^\s*(?:let dbClockCur = null;|set dbClockCur\()/.test(l));
	assert.equal(assigns.length, 3, 'dbClockCur is assigned in exactly three places: ' + assigns.map((l) => l.trim().slice(0, 60)).join(' | '));
	assert.equal(assigns.filter((l) => /dbClockCur = null;/.test(l)).length, 2, 'two clears (the request finally, the cron leg start)');
	assert.equal(assigns.filter((l) => /dbClockCur = \(await dbClockOn\(env, req\.headers\)\)/.test(l)).length, 1, 'one gate');
	assert.match(src, /workerState\.heapOk = false; workerState\.dbClockCur = null; workerState\.ledgerActive = this\.env\.MEM_LEDGER === 'on';/, 'cleared at the cron leg start');
	assert.ok(!/env\.DB_CLOCK_TICK|get\('x-pf-db-clock'\)|ENV\.DB_CLOCK_TICK/.test(src), 'the var and the header are read only in db-clock.mjs');
	// cleared in the finally that already clears heapOk
	assert.match(src, /finally \{\n\t+workerState\.heapOk = false;[^\n]*\n\t+workerState\.dbClockCur = null;/);
	// the in-flight counter goes down in a finally
	assert.match(src, /worker\.fetchesInFlight\+\+;\n\t+try \{ r = await site\.fetch\(req, env, ctx\); \} finally \{ worker\.fetchesInFlight--; \}/);
	assert.equal(lines.filter((l) => /fetchesInFlight\+\+/.test(l)).length, 1, 'one increment, one decrement');
	assert.equal(lines.filter((l) => /fetchesInFlight--/.test(l)).length, 1);
	// the var form makes no qtrace: the qtrace gate is untouched (token AND x-pf-qtrace: 1) and nothing else assigns it
	assert.match(src, /qtrace = \(await tokensEqual\(req\.headers\.get\('x-spike-token'\), env\.SPIKE_TOKEN\)\) && req\.headers\.get\('x-pf-qtrace'\) === '1' \? createQueryTrace\(\) : null;/);
	assert.equal(lines.filter((l) => /\bqtrace = /.test(l) && !/^\s*set qtrace\(/.test(l)).length, 3, 'qtrace: the declaration, one gate that sets it, the clear after its log line (nothing else)');
	// one perf line per request: the clock's summary rides the existing line
	assert.equal(lines.filter((l) => /dbClockCur\.summary\(\)/.test(l)).length, 1);
	// the statement path calls time() once, and the old stamps are gone from it
	assert.equal(lines.filter((l) => /\(workerState\.dbClockCur \|\| dbClockOff\)\.time\(/.test(l)).length, 1);
});
