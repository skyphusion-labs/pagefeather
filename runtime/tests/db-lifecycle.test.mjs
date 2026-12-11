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
import { withDbRun } from '../db-lifecycle.mjs';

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
	assert.match(src, /retirer\.runStart\(\);\n\t\t\ttry \{\n\t\t\t\treturn await withDbRun\(dbHandler, fn\);/);
	assert.equal((src.match(/dbHandler\.reset\(\)/g) || []).length, 0, 'the reset lives in withDbRun only');
	assert.match(src, /return dbHandler \? withPhp\(\(\) => d1pingRun\(req, env, url, ctx, dbHandler\)\) : d1pingRun\(req, env, url, ctx, dbHandler\);/);
	assert.match(src, /const out = await withPhp\(\(\) => \(seq \? seqlock\.ops\[op\]\(q, tablePrefix\(env\), Date\.now\(\), seqlock\.leaseMs\(env\)\) : cacheVersions\[op\]\(q, tablePrefix\(env\)\)\)\);/); // skyphusion-labs/pagefeather#2153: the seqlock ops run under the same lock
	assert.match(src, /const out = await withPhp\(\(\) => pageVersions\[op\]\(q, tablePrefix\(env\)\)\);/);
});

// F2 of the #2159 review: the seqlock is wired at the Worker entry. These are SOURCE invariants (index.js cannot run under node); the
// behaviour of the four in-Worker writers is #2157 A7, which is a SKIP until it can run, so this is what goes red if a refactor unhooks it.
test('#2159 F2: every database call goes through the seqlock wrapper; the define reaches PHP only with the flag; install and remove forget the verdict', () => {
	const src = engineSrc();
	assert.match(src, /dbHandler = h \? withSeqlock\((withBootPrefetch\(h, \{ tablePrefix \}\)|h), \{ tablePrefix \}\) : h;/, 'setDbHandler wraps the handler (the boot prefetch, #2201, sits inside the seqlock wrapper): no bare dbHandler = h');
	assert.equal((src.match(/dbHandler = h\b/g) || []).length, 1, 'the only assignment is the wrapped one');
	assert.match(src, /if \(seqlock\.seqlockOn\(ENV\)\) lines\.push\("define\('JS_OBJECT_CACHE_SEQLOCK', " \+ JSON\.stringify\(seqlock\.SEQ_GROUPS\.map\(\(g\) => g\.grp\)\.join\(','\)\) \+ "\);"\);/, 'the define is sent when (and only when) the flag is on and the login is not a replica (#2200, O11)');
	assert.match(src, /if \(op !== 'status' && seq && typeof dbHandler\.forgetAbsent === 'function'\) dbHandler\.forgetAbsent\(\);/, 'F6: install and remove drop the no-table verdict');
	assert.match(src, /seqWrote: \(g\) => Boolean\(dbHandler && typeof dbHandler\.wrote === 'function' && dbHandler\.wrote\(g\)\)/, 'F5: the object cache can ask the wrapper');
	assert.match(src, /seqPoison: \(g\) => Boolean\(dbHandler && typeof dbHandler\.poison === 'function' && dbHandler\.poison\(g\)\)/, '#2200 O4: and tell it that a run is poisoned');
	assert.match(src, /seq \? 'install, remove and bump-all need POST' : 'install and remove need POST'/, 'F3a: flag off keeps the old 405 text');
});
