// node --test runtime/tests/db-lifecycle.test.mjs (#1087)
// cf759hx (approach A, A_CRON=1): the cron object's alarm legs held about 59 s each, stalled after an order, then every
// leg threw 16x "Cannot perform I/O on behalf of a different Durable Object ... (I/O type: Writable)". The MySQL
// connection (mysql-bridge.js) is ONE module-level socket per isolate. The Worker fetch path reset it at fetch start
// and ended it after its run, but the cron leg (runCron, in alarm()) did neither, so a leg reused the socket an earlier
// leg, another context, had opened; and a fetch-start reset (outside the PHP lock) could null a running run's socket.
// The fix: a connection lives exactly one PHP run. withDbRun resets it after the lock is taken and ends it (awaited)
// before the lock is released; PHP runs are serialized per isolate, so no two contexts ever share a socket.
import { engineSrc } from './engine-src.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withDbRun, endDbRun, runBound, operatorRun, CLOSERS_MAX } from '../db-lifecycle.mjs';
import { createConnector } from '../connector.mjs';

// A fake mysql-bridge with workerd's rule: a socket belongs to the I/O context that opened it.
function fakeBridge() {
	let conn = null;
	const log = { opened: 0, ended: 0 };
	return {
		log,
		query(ctx) {
			if (!conn) { conn = { owner: ctx, open: true }; log.opened++; }
			if (conn.owner !== ctx) throw new Error('Cannot perform I/O on behalf of a different Durable Object (I/O type: Writable)');
			return 'ok';
		},
		reset() { conn = null; },
		async end() { const c = conn; conn = null; if (c) { c.open = false; log.ended++; } },
		get held() { return conn; },
	};
}

test('RED (the cf759hx bug): two alarm legs with no per-run lifecycle share one socket, and the second throws', () => {
	const b = fakeBridge();
	b.query('alarm-leg-1');
	assert.throws(() => b.query('alarm-leg-2'), /different Durable Object/);
});
test('withDbRun: each leg opens its own socket and ends it before the next run; no cross-context error', async () => {
	const b = fakeBridge();
	for (const leg of ['alarm-leg-1', 'alarm-leg-2', 'worker-fetch', 'alarm-leg-3']) {
		await withDbRun(b, async () => { b.query(leg); b.query(leg); });
		assert.equal(b.held, null, 'nothing is left open after ' + leg + ' (an open socket kept each 59 s leg alive)');
	}
	assert.equal(b.log.opened, 4);
	assert.equal(b.log.ended, 4);
});
test('withDbRun: a stale socket left by an earlier context is dropped at run start, not reused', async () => {
	const b = fakeBridge();
	b.query('dead-context'); // left open (the old runCron path)
	await withDbRun(b, async () => { assert.equal(b.query('alarm-leg'), 'ok'); });
});
test('withDbRun: the socket is ended even when the run throws', async () => {
	const b = fakeBridge();
	await assert.rejects(withDbRun(b, async () => { b.query('leg'); throw new Error('php fatal'); }), /php fatal/);
	assert.equal(b.held, null);
	assert.equal(b.log.ended, 1);
});
test('withDbRun: no database handler (b-dosql) runs fn unchanged', async () => {
	assert.equal(await withDbRun(null, async () => 7), 7);
});
test('index.js: every locked PHP run goes through withDbRun; no reset outside the lock; the operator DB endpoints run under the lock', () => {
	const src = engineSrc();
	assert.match(src, /import \{ withDbRun \} from '\.\/db-lifecycle\.mjs';/);
	assert.match(src, /rt\.retirer\.runStart\(\);\n\t\t\ttry \{\n\t\t\t\treturn await withDbRun\(dbHandler, fn\);/);
	assert.equal((src.match(/dbHandler\.reset\(\)/g) || []).length, 0, 'the reset lives in withDbRun only');
	assert.match(src, /return dbHandler \? withPhp\(\(\) => d1pingRun\(req, env, url, ctx, dbHandler\)\) : d1pingRun\(req, env, url, ctx, dbHandler\);/);
	assert.match(src, /const out = await withPhp\(operatorRun\(dbHandler, `ocversions \$\{op\}`, env, \(q\) => cacheVersions\[op\]\(q, tablePrefix\(env\)\)\)\);/); // the versions ops run under the same lock
	assert.match(src, /const out = await withPhp\(operatorRun\(dbHandler, `pcversions \$\{op\}`, env, \(q\) => pageVersions\[op\]\(q, tablePrefix\(env\)\)\)\);/);
});

// skyphusion-labs/pagefeather#2307: the seqlock wrapper is gone. These are SOURCE invariants (index.js cannot run under node): the
// handler is wrapped by the boot prefetch only, and nothing of the seqlock is left in the Worker entry.
test('#2307: setDbHandler wraps the handler with the boot prefetch only; no seqlock define, import or hook is left in index.js', () => {
	const src = engineSrc();
	assert.match(src, /dbHandler = h \? withBootPrefetch\(h, \{ tablePrefix \}\) : h;/, 'setDbHandler wraps the handler (the boot prefetch, #2201)');
	assert.equal((src.match(/dbHandler = h\b/g) || []).length, 1, 'the only assignment is the wrapped one');
	assert.doesNotMatch(src, /seqlock|JS_OBJECT_CACHE_SEQLOCK|OBJECT_CACHE_SEQLOCK|seqWrote|seqPoison|forgetAbsent/i, 'no seqlock hook is left');
	assert.match(src, /'install and remove need POST'/, 'the 405 text of the versions ops');
});

// #1359: a run the lock ended may settle long after, with the next run on its own connection.
function abandonable() {
	const log = { ended: 0, abandoned: 0, sent: [] };
	return { log, reset() {}, async end() { log.ended++; }, abandon() { log.abandoned++; }, async query(env, m) { log.sent.push(m.mysql); return { ok: true }; } };
}

test('#1359: the late end of an ended run does not close the connection of the run that followed', async () => {
	const db = abandonable();
	let finishOld, finishNew;
	const old = withDbRun(db, () => new Promise((r) => { finishOld = r; }));
	endDbRun(db);
	assert.equal(db.log.abandoned, 1);
	const next = withDbRun(db, () => new Promise((r) => { finishNew = r; }));
	finishOld();
	await old;
	assert.equal(db.log.ended, 0, 'the old run ends nothing');
	finishNew();
	await next;
	assert.equal(db.log.ended, 1);
});

test('#1359: a statement an ended run sends later is refused, not sent', async () => {
	const db = abandonable();
	const bound = runBound(db);
	assert.equal((await bound.query({}, { mysql: 'one' })).ok, true);
	endDbRun(db);
	assert.equal((await bound.query({}, { mysql: 'late' })).ok, false);
	assert.deepEqual(db.log.sent, ['one']);
	assert.equal(runBound(null), null);
});

test('#1359: an ended run that settles closes its own connection once more', async () => {
	const closed = [];
	const db = { reset() {}, async end() {}, abandon: () => () => closed.push('again'), async query() { return { ok: true }; } };
	let finish;
	const run = withDbRun(db, () => new Promise((r) => { finish = r; }));
	endDbRun(db);
	assert.deepEqual(closed, []);
	finish();
	await run;
	assert.deepEqual(closed, ['again']);
	await withDbRun(db, async () => {});
	assert.deepEqual(closed, ['again']);
});

// The real connector over fake connections: each counts the calls that close it.
function connected() {
	const made = [];
	const connector = createConnector(async () => {
		const c = { closes: 0, destroys: 0, ends: 0, socket: { close() { c.closes++; } }, destroy() { c.destroys++; }, async end() { c.ends++; } };
		made.push(c);
		return c;
	});
	return { made, connector, db: { reset: connector.reset, end: connector.end, abandon: connector.abandon } };
}

// A run that opens its connection and then waits until the test lets it settle.
async function openRun(db, connector) {
	let finish;
	const done = withDbRun(db, async () => {
		await connector.get();
		await new Promise((r) => { finish = r; });
	});
	while (!finish) await new Promise((r) => setImmediate(r));
	return { done, async settle() { finish(); await done; } };
}

test('#4412: the second close of an ended run does not touch the connection of the live next run', async () => {
	const { made, connector, db } = connected();
	const a = await openRun(db, connector);
	endDbRun(db);
	const b = await openRun(db, connector);
	await a.settle();
	assert.equal(made[0].closes, 1);
	assert.deepEqual([made[1].closes, made[1].destroys, made[1].ends], [0, 0, 0]);
	assert.equal(await connector.get(), made[1]);
	await b.settle();
});

for (const [order, first] of [['reverse', 1], ['start', 0]]) {
	test(`#4412: two ended runs that settle in ${order} order each close their own connection`, async () => {
		const { made, connector, db } = connected();
		const runs = [];
		for (let i = 0; i < 2; i++) {
			runs.push(await openRun(db, connector));
			endDbRun(db);
		}
		await runs[first].settle();
		assert.deepEqual(made.map((c) => c.closes), [first === 0 ? 1 : 0, first === 1 ? 1 : 0]);
		await runs[1 - first].settle();
		assert.deepEqual(made.map((c) => c.closes), [1, 1]);
	});
}

test('#4412: past the cap the oldest ended run loses its second close, and only it', async () => {
	const { made, connector, db } = connected();
	const runs = [];
	for (let i = 0; i <= CLOSERS_MAX; i++) {
		runs.push(await openRun(db, connector));
		endDbRun(db);
	}
	for (const r of runs) await r.settle();
	assert.deepEqual(made.map((c) => c.closes), [0, ...Array(CLOSERS_MAX).fill(1)]);
});

test('#4412: an ended run that settled no longer takes a place under the cap', async () => {
	const { made, connector, db } = connected();
	const first = await openRun(db, connector);
	endDbRun(db);
	for (let i = 0; i < CLOSERS_MAX; i++) {
		const r = await openRun(db, connector);
		endDbRun(db);
		await r.settle();
	}
	await first.settle();
	assert.equal(made[0].closes, 1);
});

// The log lines of one call.
function logged(fn) {
	const was = console.log, lines = [];
	console.log = (x) => lines.push(x);
	try { fn(); } finally { console.log = was; }
	return lines.map((x) => JSON.parse(x));
}

test('#4412: an ended operator run logs how far it got, once, and no SQL', async () => {
	const db = abandonable();
	let finish;
	const run = withDbRun(db, async () => {
		const bound = runBound(db, 'sqlimport');
		await bound.query({}, { mysql: 'SELECT secret' });
		bound.progress(2, 5);
		await new Promise((r) => { finish = r; });
	});
	await new Promise((r) => setImmediate(r));
	const lines = logged(() => { endDbRun(db); endDbRun(db); });
	assert.deepEqual(lines, [{ '@event': 'db-run-ended', m: 'db-run-ended', caller: 'sqlimport', statements: 2, total: 5, queries: 1 }]);
	finish();
	await run;
});

test('#4412: a run that finished, or one with no caller name, logs nothing when a later run is ended', async () => {
	const db = abandonable();
	await withDbRun(db, async () => { runBound(db, 'sqlimport'); });
	await withDbRun(db, async () => { runBound(db); });
	let finish;
	const run = withDbRun(db, () => new Promise((r) => { finish = r; }));
	assert.deepEqual(logged(() => endDbRun(db)), []);
	finish();
	await run;
});

test('#4412: a handle belongs to the run that made it, also before its first statement', async () => {
	const db = abandonable();
	const bound = runBound(db);
	endDbRun(db);
	assert.equal((await bound.query({}, { mysql: 'late' })).ok, false);
	assert.deepEqual(db.log.sent, []);
});

test('#4412: a run ended before its first statement sends nothing, also with the next run already there', async () => {
	const db = abandonable();
	let go, answer;
	const old = withDbRun(db, operatorRun(db, 'ocversions install', {}, async (q) => {
		await new Promise((r) => { go = r; });
		answer = await q('late');
	}));
	await new Promise((r) => setImmediate(r));
	logged(() => endDbRun(db));
	await withDbRun(db, async () => {});
	go();
	await old;
	assert.equal(answer.ok, false);
	assert.deepEqual(db.log.sent, []);
});
