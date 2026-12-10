// node --test runtime/tests/db-clock.test.mjs (pq1210, #2099, for #2083)
// The clock-tick timing mode (runtime/db-clock.mjs). The model of a Cloudflare isolate: real time R moves with PHP CPU
// and with every wait, but the clock C (Date.now) catches up to R only at I/O: a timer or a reply. So a statement's naive
// time (C after the reply minus C before) holds the PHP CPU since the last I/O PLUS the round trip. The tick makes C catch
// up before the send stamp, which separates the two.
import { engineSrc } from './engine-src.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDbClock, dbClockOn, BUCKET_BOUNDS_MS, BUCKETS } from '../db-clock.mjs';

function isolate({ tickMs = 1 } = {}) {
	const w = { R: 1000, C: 1000, nowCalls: 0, tickCalls: 0, inflight: 0 };
	w.now = () => { w.nowCalls++; return w.C; };
	w.cpu = (ms) => { w.R += ms; }; // PHP runs: real time passes, the clock does not move
	w.tick = async () => { w.tickCalls++; w.R += tickMs; w.C = w.R; }; // a timer is an I/O wait: the clock catches up
	w.statement = (rtt, value = { ok: true }) => async () => { w.R += rtt; w.C = w.R; return value; }; // the reply is I/O too
	return w;
}

test('off: no tick, one stamp before and one after, the same number as the old path', async () => {
	const w = isolate();
	const c = createDbClock({ on: false, now: w.now, tick: w.tick });
	w.cpu(40); // PHP CPU since the last I/O
	const reply = { ok: true };
	const r = await c.time(w.statement(7, reply));
	assert.equal(w.tickCalls, 0, 'off adds no timer');
	assert.equal(w.nowCalls, 2, 'one now() before, one after');
	assert.equal(r.value, reply, 'the reply passes through untouched');
	assert.equal(r.dbMs, 47, 'naive: the CPU since the last I/O plus the round trip, as today');
	assert.equal(r.rec, null, 'off records nothing');
	const s = c.summary();
	assert.equal(s.n, 0);
	assert.equal(c.on, false);
});

test('on: gap holds the CPU since the last I/O, rtt holds only the round trip, dbMs stays the naive figure', async () => {
	const w = isolate({ tickMs: 1 });
	w.inflight = 3;
	const c = createDbClock({ on: true, now: w.now, tick: w.tick, inflight: () => w.inflight });
	w.cpu(40);
	const r = await c.time(w.statement(7));
	assert.equal(w.tickCalls, 1);
	assert.equal(r.rec.gapMs, 41, 'the 40 ms of CPU plus the 1 ms tick');
	assert.equal(r.rec.rttMs, 7, 'the round trip alone, with no CPU in it');
	assert.equal(r.dbMs, 48, 'dbMs is done minus before, the naive figure plus the tick: same definition in both modes');
	assert.equal(r.rec.gapMs + r.rec.rttMs, r.dbMs);
	// Another statement, no CPU between: the gap is only the tick.
	const r2 = await c.time(w.statement(5));
	assert.equal(r2.rec.gapMs, 1);
	assert.equal(r2.rec.rttMs, 5);
	const s = c.summary();
	assert.equal(s.n, 2);
	assert.equal(s.gapMs, 42);
	assert.equal(s.rttMs, 12);
	assert.equal(s.gapMax, 41);
	assert.equal(s.rttMax, 7);
});

test('the same statement: off reads CPU plus round trip, on separates them (the effect #2083 needs)', async () => {
	const off = isolate(), on = isolate();
	const cOff = createDbClock({ on: false, now: off.now, tick: off.tick });
	const cOn = createDbClock({ on: true, now: on.now, tick: on.tick });
	for (const w of [off, on]) w.cpu(30);
	const a = await cOff.time(off.statement(6));
	const b = await cOn.time(on.statement(6));
	assert.equal(a.dbMs, 36, 'naive includes the 30 ms of PHP');
	assert.equal(b.rec.rttMs, 6, 'ticked does not');
});

test('in flight at send and at reply, as max and sum', async () => {
	const w = isolate();
	const c = createDbClock({ on: true, now: w.now, tick: w.tick, inflight: () => w.inflight });
	w.inflight = 4;
	await c.time(async () => { w.inflight = 2; w.R += 3; w.C = w.R; return {}; }); // at send 4, at reply 2
	w.inflight = 1;
	await c.time(async () => { w.inflight = 1; w.R += 3; w.C = w.R; return {}; });
	const s = c.summary();
	assert.equal(s.inflSendMax, 4);
	assert.equal(s.inflSendSum, 5);
	assert.equal(s.inflDoneMax, 2);
	assert.equal(s.inflDoneSum, 3);
});

test('histograms: fixed buckets 0-2, 2-5, 5-10, 10-20, 20-50, 50+ (a value on a bound goes up)', async () => {
	assert.deepEqual([...BUCKET_BOUNDS_MS], [2, 5, 10, 20, 50]);
	assert.equal(BUCKETS, 6);
	const w = isolate({ tickMs: 0 });
	const c = createDbClock({ on: true, now: w.now, tick: w.tick });
	for (const rtt of [0, 1, 2, 4, 5, 9, 10, 19, 20, 49, 50, 400]) await c.time(w.statement(rtt));
	const s = c.summary();
	assert.deepEqual(s.rttHist, [2, 2, 2, 2, 2, 2]);
	assert.equal(s.rttHist.reduce((a, b) => a + b, 0), s.n, 'every statement lands in exactly one bucket');
	assert.deepEqual(s.gapHist, [12, 0, 0, 0, 0, 0], 'no CPU between: every gap is in the first bucket');
	assert.equal(s.rttMax, 400);
	s.rttHist[0] = 99; // the summary is a copy
	assert.equal(c.summary().rttHist[0], 2);
});

test('a statement the versions guard answered from its cache is not counted (nothing left for the database)', async () => {
	const w = isolate();
	const c = createDbClock({ on: true, now: w.now, tick: w.tick });
	const r = await c.time(async () => ({ skipped: true, reply: { ok: true, rows: [] } }), (v) => v.skipped);
	assert.equal(r.rec, null);
	assert.equal(c.summary().n, 0);
	assert.equal(r.dbMs, 1, 'dbMs still reads done minus before');
});

test('a statement that throws leaves no half record, and the error passes through', async () => {
	const w = isolate();
	const c = createDbClock({ on: true, now: w.now, tick: w.tick });
	await assert.rejects(c.time(async () => { throw new Error('boom'); }), /boom/);
	assert.equal(c.summary().n, 0);
});

test('the default tick is a zero timer and the default clock is Date.now (no argument needed)', async () => {
	const c = createDbClock({ on: true });
	const r = await c.time(async () => 'ok');
	assert.equal(r.value, 'ok');
	assert.equal(c.summary().n, 1);
});

// ---- the gate (TM-PQ1210-1, TM-PQ1210-2): four cells, a timer count, and the exact var value ----
const hdr = (o) => new Headers(o);
async function ticksFor(env, headers) {
	const w = isolate();
	const c = createDbClock({ on: await dbClockOn(env, headers), now: w.now, tick: w.tick });
	await c.time(w.statement(3));
	return w.tickCalls;
}
test('TM-PQ1210-1: the header form is a valid spike token AND x-pf-db-clock exactly 1 (four cells, timer counted)', async () => {
	const env = { SPIKE_TOKEN: 'sekrit-token' };
	assert.equal(await ticksFor(env, hdr({ 'x-spike-token': 'sekrit-token', 'x-pf-db-clock': '1' })), 1, 'token yes, header yes: one timer');
	assert.equal(await ticksFor(env, hdr({ 'x-spike-token': 'wrong', 'x-pf-db-clock': '1' })), 0, 'token no, header yes: none');
	assert.equal(await ticksFor(env, hdr({ 'x-spike-token': 'sekrit-token' })), 0, 'token yes, header no: none');
	assert.equal(await ticksFor(env, hdr({})), 0, 'token no, header no: none');
	for (const v of ['true', 'on', '0', '', '11', 'yes']) assert.equal(await ticksFor(env, hdr({ 'x-spike-token': 'sekrit-token', 'x-pf-db-clock': v })), 0, 'valid token, header ' + JSON.stringify(v) + ': none');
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
	const assigns = lines.filter((l) => /\bdbClockCur = /.test(l) && !/^\s*let dbClockCur = null;/.test(l));
	assert.equal(assigns.length, 3, 'dbClockCur is assigned in exactly three places: ' + assigns.map((l) => l.trim().slice(0, 60)).join(' | '));
	assert.equal(assigns.filter((l) => /dbClockCur = null;/.test(l)).length, 2, 'two clears (the request finally, the cron leg start)');
	assert.equal(assigns.filter((l) => /dbClockCur = \(await dbClockOn\(env, req\.headers\)\)/.test(l)).length, 1, 'one gate');
	assert.match(src, /heapOk = false; dbClockCur = null; ledgerActive = this\.env\.MEM_LEDGER === 'on';/, 'cleared at the cron leg start');
	assert.ok(!/env\.DB_CLOCK_TICK|get\('x-pf-db-clock'\)|ENV\.DB_CLOCK_TICK/.test(src), 'the var and the header are read only in db-clock.mjs');
	// cleared in the finally that already clears heapOk
	assert.match(src, /finally \{\n\t+heapOk = false;[^\n]*\n\t+dbClockCur = null;/);
	// the in-flight counter goes down in a finally
	assert.match(src, /fetchesInFlight\+\+;\n\t+try \{ r = await site\.fetch\(req, env, ctx\); \} finally \{ fetchesInFlight--; \}/);
	assert.equal(lines.filter((l) => /fetchesInFlight\+\+/.test(l)).length, 1, 'one increment, one decrement');
	assert.equal(lines.filter((l) => /fetchesInFlight--/.test(l)).length, 1);
	// the var form makes no qtrace: the qtrace gate is untouched (token AND x-pf-qtrace: 1) and nothing else assigns it
	assert.match(src, /qtrace = \(await tokensEqual\(req\.headers\.get\('x-spike-token'\), env\.SPIKE_TOKEN\)\) && req\.headers\.get\('x-pf-qtrace'\) === '1' \? createQueryTrace\(\) : null;/);
	assert.equal(lines.filter((l) => /\bqtrace = /.test(l)).length, 3, 'qtrace: the declaration, one gate that sets it, the clear after its log line (nothing else)');
	// one perf line per request: the clock's summary rides the existing line
	assert.equal(lines.filter((l) => /dbClockCur\.summary\(\)/.test(l)).length, 1);
	// the statement path calls time() once, and the old stamps are gone from it
	assert.equal(lines.filter((l) => /\(dbClockCur \|\| dbClockOff\)\.time\(/.test(l)).length, 1);
});
