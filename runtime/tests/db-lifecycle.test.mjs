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
import { withDbRun, endDbRun, runBound, runSettle, phpRunFailed } from '../db-lifecycle.mjs';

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
	assert.match(src, /const out = await withPhp\(\(\) => cacheVersions\[op\]\(q, tablePrefix\(env\)\)\);/); // the versions ops run under the same lock
	assert.match(src, /const out = await withPhp\(\(\) => pageVersions\[op\]\(q, tablePrefix\(env\)\)\);/);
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

// #5027: the commit handle of a run.
function settling(out = null) {
	const calls = [];
	return { calls, reset() {}, async end() {}, abandon() {}, async settle(failed) { calls.push(failed); return out; } };
}
test('runSettle: a handle of an ended run sends nothing and throws as an ended run; a new handle works', async (t) => {
	t.mock.method(console, 'log', () => {});
	const b = settling();
	const old = runSettle(b);
	endDbRun(b); // the lock ended the run; the next run has its own transaction
	for (const failed of [false, true]) await assert.rejects(old(failed), { runEnded: true });
	assert.deepEqual(b.calls, []);
	await runSettle(b)(true);
	assert.deepEqual(b.calls, [true]);
});
test('runSettle: onDiscard runs after a rollback and after a failed COMMIT, not after a commit', async () => {
	for (const [out, ran] of [[null, false], [{ rolledBack: true }, true], [{ failed: true }, true]]) {
		let n = 0;
		const got = await runSettle(settling(out), () => ++n)();
		assert.equal(n, ran ? 1 : 0);
		assert.equal(got?.dropped, ran ? 1 : undefined);
	}
});
test('withDbRun: a run that did not settle itself commits; a failed COMMIT there is an error', async () => {
	const ok = settling();
	assert.equal(await withDbRun(ok, async () => 7), 7);
	assert.deepEqual(ok.calls, [false]);
	await assert.rejects(withDbRun(settling({ failed: true, error: 'server has gone away' }), async () => 7), /last database COMMIT failed: server has gone away/);
});
test('#5027 runSettle: a run that ends during the wait is not the one to drop anything for', async (t) => {
	t.mock.method(console, 'log', () => {});
	const b = settling();
	let n = 0;
	b.settle = async () => { endDbRun(b); return { rolledBack: true }; };
	await assert.rejects(runSettle(b, () => ++n)(), { runEnded: true });
	assert.equal(n, 0);
});
test('phpRunFailed: a fatal error, out of memory and a crash; not exit() of a plugin', () => {
	assert.equal(phpRunFailed({ exitCode: 0, errors: 'PHP Fatal error: in a shutdown function' }), false); // limits.md states this class
	assert.equal(phpRunFailed({ exitCode: 1, errors: '' }), false);
	assert.equal(phpRunFailed({ response: { exitCode: 3 } }), false);
	assert.equal(phpRunFailed({ response: { exitCode: 255 } }), true);
	assert.equal(phpRunFailed({ exitCode: 1, errors: 'PHP Warning: x\nOut of memory\n' }), true);
	assert.equal(phpRunFailed({ exitCode: 1, errors: '' }, 4096), true, 'the loader noted a refused growth');
	assert.equal(phpRunFailed(new Error('unreachable')), true);
});
