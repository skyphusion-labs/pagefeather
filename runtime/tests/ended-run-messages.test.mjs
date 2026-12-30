// #5030, #5033: a message can be waiting when the PHP lock ends its run. When the wait ends, it must change nothing of
// the next run. A tick mail is the exception: it is still sent, once (email-handoff.mjs). A message sent after the end never gets here: boot.mjs refuses it (boot-failure.test.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routePhpMessage } from '../index/php-message.mjs';
import { tickMailFor } from '../index/email.mjs';
import { RUN_ENDED_REPLY, newStats } from '../index/pure.mjs';
import { createVersionsGuard } from '../versions-guard.mjs';
import { createDbClock } from '../db-clock.mjs';
import { OBJECT_CACHE_BYTES, ocReqBegin, ocReqForget } from '../index/object-cache.mjs';

const quiet = async (fn) => { const log = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = log; } };
const msg = () => ({ email: { to: ['a@skyphusion.org'], subject: 'Order', message: 'hello', headers: '', as_action: 7 } });

// The state as the next run holds it: its mail, its leg's record and gate, the search index.
function nextRun() {
	const seen = { sent: [], sink: [], gate: 0, index: [] };
	const state = {
		runEpoch: 1,
		ENV: { MAIL_FROM: 'wp-test@skyphusion.org', EMAIL: { send: async (m) => { seen.sent.push(m); return { messageId: 'x' }; } }, SEARCH_INDEX: { upsert: async (v) => seen.index.push(v), deleteByIds: async (v) => seen.index.push(v) } },
		stats: {},
		phpLock: { progress() {} },
		cron: { cronMoreGate: () => { seen.gate++; return ''; } },
		mailState: { tickMail: null, cronRunSink: async (p) => { seen.sink.push(p); }, objStorage: null, inCronLeg: false, pendingEmails: [], emailDueRequest: false },
	};
	return { state, seen };
}
const send = (state, m, epoch) => quiet(() => routePhpMessage(state, JSON.stringify(m), epoch));
// A tick of the next run, with real dedupe storage. during() runs inside the wait before the send.
function tick(state, during) {
	const store = new Map();
	state.mailState.tickMail = tickMailFor(state.ENV, { get: async (k) => { during?.(); return store.get(k); }, put: async (k, v) => { store.set(k, v); } }, () => 0, state.stats, state.mailState);
	return store;
}

test('a run that ends during the wait before the send still hands the mail off once and writes the mark', async () => {
	const { state, seen } = nextRun();
	state.runEpoch = 0;
	const store = tick(state, () => { state.runEpoch = 1; });
	assert.equal(JSON.parse(await send(state, msg(), 0)).queued, true);
	assert.equal(state.runEpoch, 1, 'the run ended during the wait');
	assert.deepEqual([seen.sent.length, store.size], [1, 1]);
});

test('the live run sends through the tick', async () => {
	const { state, seen } = nextRun();
	const store = tick(state);
	assert.equal(JSON.parse(await send(state, msg(), 1)).queued, true);
	assert.deepEqual([seen.sent.length, store.size], [1, 1]);
});

// A database statement or a cache read of run 0 that waits until the test settles it. The next run is run 1.
function waiting() {
	let resolve, reject, started;
	const sent = new Promise((ok) => { started = ok; });
	const reply = new Promise((ok, no) => { resolve = ok; reject = no; });
	return { sent, resolve, reject, wait: () => { started(); return reply; } };
}
function dbRun(over) {
	const stats = { ...newStats(), failures: [] };
	const state = {
		runEpoch: 0, stats, phpLock: { progress() {} }, mailState: {}, dbState: {}, versionsGuard: createVersionsGuard(), dbClockOff: createDbClock(),
		noteFailure: (f) => stats.failures.push(f), ENV: {}, ...over,
	};
	return { state, stats };
}
async function endWhileWaiting(state, stats, w, message, settle) {
	const reply = send(state, message, 0);
	await w.sent;
	state.runEpoch = 1;
	const from = { failures: stats.failures.length, log: stats.log.length, ms: stats.ms };
	settle();
	assert.equal(await reply, RUN_ENDED_REPLY);
	assert.deepEqual([stats.failures.slice(from.failures), stats.log.slice(from.log), stats.ms], [[], [], from.ms]);
}

for (const [name, settle] of [['succeeds', (w) => w.resolve({ ok: true, columns: [], rows: [] })], ['fails', (w) => w.resolve({ ok: false, error: 'timed out' })]]) {
	test(`a MySQL statement that ${name} after its run ended counts nothing on the next run`, async () => {
		const w = waiting();
		const { state, stats } = dbRun({ dbHandler: { query: () => w.wait() } });
		await endWhileWaiting(state, stats, w, { mysql: 'UPDATE t SET v = 1' }, () => settle(w));
	});
}
for (const [name, sql, settle] of [
	['a write that succeeds', 'UPDATE t SET v = 1', (w) => w.resolve({ meta: { changes: 1 } })],
	['a read that succeeds', 'SELECT v FROM t', (w) => w.resolve([['v'], [1]])],
	['a write that fails', 'UPDATE t SET v = 1', (w) => w.reject(new Error('timed out'))],
]) {
	test(`D1, ${name} after its run ended counts nothing on the next run`, async () => {
		const w = waiting();
		const DB = { prepare: () => ({ bind: () => ({ run: () => w.wait(), raw: () => w.wait() }) }) };
		const { state, stats } = dbRun({ ENV: { DB } });
		await endWhileWaiting(state, stats, w, { sql }, () => settle(w));
	});
}

const KEY = 'posts\0x';
for (const [name, stored] of [['an old value', 'OLD'], ['nothing', null]]) {
	test(`a cache read that finds ${name} after its run ended keeps nothing and the new value stays`, async () => {
		const w = waiting();
		const noted = [];
		const oc = {
			objectCache: new Map(), objectCacheBytes: 0, objectCacheCap: OBJECT_CACHE_BYTES, ocReq: null, ocCtx: null, ocvMissLogged: false,
			ocL2W: { noteRead: () => noted.push('read'), noteMiss: () => noted.push('miss'), set: () => null, del: async () => {} },
		};
		const ENV = { SITE_NAME: 'alpha', SITE_ORIGIN: 'https://alpha.example.com', OBJECT_CACHE_L2: 'on', OC_KV: { get: () => w.wait() } };
		const { state } = dbRun({ ENV, oc, stats: { ocCalls: 0, ocHits: 0, ocGroups: {}, l2N: 0, l2Ms: 0, l2Hits: 0 } });
		ocReqBegin(oc);
		const reply = send(state, { oc: { op: 'get', k: [KEY] } }, 0);
		await w.sent;
		state.runEpoch = 1; // as abandonRun does it
		ocReqForget(oc, () => ENV);
		ocReqBegin(oc);
		await send(state, { oc: { op: 'set', k: KEY, v: 'NEW', ttl: 120 } }, 1);
		w.resolve(stored);
		await reply;
		assert.deepEqual([oc.objectCache.get(KEY)?.v, noted], ['NEW', []]);
	});
}
