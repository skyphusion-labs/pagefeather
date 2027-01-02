// node --test runtime/tests/frame-probe.test.mjs (#352). The lead's ruling (iii): never claim
// "nothing saved" without the /_frame probe's proof. Only a frame that is rolled-back with NO commit point
// proves it; anything else (unknown, still open, kept, rolled back after a commit point) keeps today's
// "some changes may have been saved" answer.
import { engineModuleSrc, engineSrc } from './engine-src.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { frameProvesRollback, rolledBackResponse, writeLossResponse, ROLLED_BACK_MESSAGE, WRITE_LOSS_MESSAGE } from '../write-loss.mjs';

test('only rolled-back with 0 commit points proves nothing was kept', () => {
	assert.equal(frameProvesRollback({ state: 'rolled-back', points: 0 }), true);
	for (const f of [null, undefined, {}, { state: 'open', points: 0 }, { state: 'kept', points: 0 }, { state: 'rolled-back', points: 1 }, { state: 'rolled-back', points: '2' }]) {
		assert.equal(frameProvesRollback(f), false, JSON.stringify(f));
	}
});

test('the rolled-back answer is still a 500, says nothing was saved, and is never cached', () => {
	const t = rolledBackResponse(false, 'memory', 7);
	assert.equal(t.status, 500);
	assert.equal(t.headers['x-write-loss'], 'rolled-back');
	assert.equal(t.headers['x-write-undone'], '7');
	assert.equal(t.headers['cache-control'], 'no-store');
	assert.equal(t.body, ROLLED_BACK_MESSAGE + '\n');
	const j = rolledBackResponse(true, 'storage');
	assert.equal(j.headers['x-isolate-reset'], 'storage');
	assert.deepEqual(JSON.parse(j.body).data, { status: 500, rolledBack: true });
	assert.notEqual(ROLLED_BACK_MESSAGE, WRITE_LOSS_MESSAGE);
	assert.equal(writeLossResponse(3).headers['x-write-loss'], '3', "today's answer is unchanged");
});

const src = engineSrc();
function runtimeConstructor() {
	const start = src.indexOf('export class PhpRuntime extends DurableObject {');
	const end = src.indexOf('\n\trequestPurge(opts)', start);
	assert.ok(start >= 0 && end > start, 'the PhpRuntime constructor is present');
	return src.slice(start, end);
}
test('index.js: both write-loss paths answer "rolled back" ONLY behind frameProvesRollback, and /_frame is refused to clients', () => {
	const uses = [...src.matchAll(/rolledBackResponse\(/g)].length;
	assert.equal(uses, 3, 'three answer sites: the killed request, the object-answered one, and #794 (a reset-class failure in a surviving isolate, rolled back at once)');
	assert.equal([...src.matchAll(/frameProvesRollback\(fr\) \? rolledBackResponse\(/g)].length + [...src.matchAll(/if \(frameProvesRollback\(fr\)\) \{\n\t\t\tconst rb = rolledBackResponse\(/g)].length, 3, 'each one gated on the proof');
	assert.match(src, /const fr = rb && dbState\.undoLog \? dbState\.undoLog\.status\(dbState\.sqlDb, rb\.req\) : null;/, '#794: its proof is the frame row itself, read as /_frame reads it');
	assert.match(src, /if \(url\.pathname === '\/_frame'\) return new Response\('Not Found', \{ status: 404 \}\);/);
});

// The forced-reset proof route (#352, run on the lead's throwaway): it KILLS the isolate, so it must be
// spike-gated AND allowed only with HEADROOM_PROBE=on (the same gate as the /_headroom kill probe).
test('index.js: /_frame-probe is spike-gated and needs HEADROOM_PROBE=on; plain, point (a DDL) and check modes', () => {
	assert.match(src, /if \(url\.pathname === '\/_frame-probe' && spikeOk && env\.HEADROOM_PROBE === 'on'\) \{/);
	assert.match(src, /mode === 'point' \? "\$wpdb->query\('CREATE TABLE IF NOT EXISTS pf352_probe_ddl \(a INTEGER\)'\);" : ''/);
	assert.match(src, /if \(mode === 'check'\)/);
});

// pf352f, 2026-11-14: the undo log was made in the PhpRuntime constructor before ENV was set, so frames
// was false for the whole isolate (no frame armed, A kept after a reset). The decision must not depend on
// which runs first.
test('index.js: the undo log reads REQUEST_FRAMES when a request arms, not when the log is made', () => {
	const src = engineSrc();
	assert.match(src, /createUndoLog\(\{[^}]*frames:\s*\(\)\s*=>/, 'frames is a function');
	const ctor = runtimeConstructor();
	assert.match(ctor, /this\.#engine\.ENV = env;/, 'the engine receives this object environment');
	assert.match(ctor, /if \(env\.REAL_TRANSACTIONS !== 'off'\) await txnRecover\(ctx\.storage\.sql, ctx\.storage, undo, deleteFrameR2\);/, 'the constructor recovers enabled transactions');
	assert.ok(ctor.indexOf('this.#engine.ENV = env;') < ctor.indexOf('await txnRecover('), 'the constructor sets ENV before its recovery');
});
test('index.js: the Worker logs the /_frame probe raw result, and /_frame answers a spike-token holder', () => {
	const src = engineSrc();
	assert.match(src, /m: 'frame-probe-raw'/);
	assert.match(src, /url\.pathname === '\/_frame' && frameSpikeOk/);
	assert.match(src, /wl\.headers\['x-pf-req'\] = pfReq/, 'the write-loss answer names its request id');
});

// pf352f at ebb62f5, 2026-11-14 18:08Z: recovery rolled the frame back (frame-recover active 1, undone 1),
// but every /_frame call answered 500 "missing x-wp-public-origin": the object's fetch refuses a request
// with no public origin BEFORE it routes, and the Worker's probe sends none. /_frame needs no origin.
test('index.js: the object answers /_frame BEFORE its public-origin guard (the probe carries no origin)', () => {
	const body = engineModuleSrc('object-request');
	const frame = body.indexOf("objectUrl.pathname === '/_frame'");
	const guard = body.indexOf("'missing ' + ORIGIN_HEADER");
	assert.ok(frame > 0, 'the object routes /_frame on its own URL');
	assert.ok(guard > 0);
	assert.ok(frame < guard, '/_frame is answered before the origin guard');
});

// The frame's close runs after x-perf is built (txnEnd follows handle()), so frame.own is the OPEN side
// only. frame.ownTotal is the isolate's running count: the next request's value includes this close.
test('index.js: x-perf frame carries the running ownTotal, so the close side can be measured', () => {
	const src = engineSrc();
	assert.match(src, /own: c\.own - frame0\.own, ownTotal: c\.own,/);
});

test('#3826: reconstructing PhpRuntime discards the previous recovery latch before the gated recovery', () => {
	const src = engineSrc();
	const ctor = runtimeConstructor();
	assert.match(ctor, /this\.#engine = env\.DB_IN_DO === 'on' \? createEngine\(\) : worker;[\s\S]*const \{ undo, deleteFrameR2 \} = this\.#engine;/);
	assert.match(ctor, /if \(env\.DB_IN_DO === 'on' && \(env\.REAL_TRANSACTIONS !== 'off' \|\| primaryObject && !readers\)\)\s*ctx\.blockConcurrencyWhile\(async \(\) => \{\s*if \(retirePrevious\) await retirePrevious\(\);\s*if \(env\.REAL_TRANSACTIONS !== 'off'\) await txnRecover\(ctx\.storage\.sql, ctx\.storage, undo, deleteFrameR2\);/, 'a replaced object retires before transaction recovery in the concurrency gate');
});
