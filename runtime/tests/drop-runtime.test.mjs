// node --expose-gc --test runtime/tests/drop-runtime.test.mjs (#566)
// A dropped PHP runtime must be RELEASED, never mid-use, and the release must not depend on a promise
// continuation. #568 chained the release on the PHP queue and registered it nowhere: on pf394a the ledger
// then still read wasmMiB 86.7 (lastBootedPhp set) after /_evict, so releaseRuntime never ran. workerd
// drops the continuations of a finished or aborted request, and Node runs every continuation, so the
// old test passed. These checks assert each release SYNCHRONOUSLY (no await between the call and the
// assertion): a release that waits for a later turn reads as a FAIL.
import { engineSrc } from './engine-src.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRetirer } from '../runtime-drop.mjs';
import { applyGate, needGc } from './require-env.mjs';
import { createRuntimeLife, OPEN_FILES_LINE } from '../index/runtime-life.mjs';
import { readFileSync } from 'node:fs';
import { __private__dont__use } from '@php-wasm/universal';

const fakePhp = (name) => ({ name });

test('idle: retire() releases at once, in the same call (no continuation)', () => {
	const released = [];
	const r = createRetirer((p) => released.push(p.name));
	r.retire(fakePhp('a'));
	assert.deepEqual(released, ['a'], 'released synchronously');
	assert.equal(r.pending, 0);
});

test('during a run: not released mid-use; released synchronously when the run ends', () => {
	const released = [];
	const r = createRetirer((p) => released.push(p.name));
	r.runStart();
	r.retire(fakePhp('b'));
	assert.deepEqual(released, [], 'a run executes: the runtime may be in use');
	r.runEnd();
	assert.deepEqual(released, ['b'], 'released inside runEnd(), with no later turn');
});

test('a stale lock (two runs at once): released only when the LAST run ends', () => {
	const released = [];
	const r = createRetirer((p) => released.push(p.name));
	r.runStart(); r.runStart();
	r.retire(fakePhp('c'));
	r.runEnd();
	assert.deepEqual(released, [], 'one run still executes');
	r.runEnd();
	assert.deepEqual(released, ['c']);
});

test('retire(php, true) only queues (a caller may still await that boot); the next run end releases it', () => {
	const released = [];
	const r = createRetirer((p) => released.push(p.name));
	r.retire(fakePhp('orphan'), true);
	assert.deepEqual(released, [], 'not released on the spot, even when idle');
	r.runStart(); r.runEnd();
	assert.deepEqual(released, ['orphan']);
});

test('null is ignored, a throwing release never escapes, and each runtime is released once', () => {
	let n = 0;
	const r = createRetirer(() => { n++; throw new Error('exit threw'); });
	r.retire(null);
	const p = fakePhp('d');
	r.runStart(); r.retire(p); r.retire(p); r.runEnd();
	assert.equal(n, 1);
	assert.equal(r.pending, 0);
});

test('after the release, the retirer keeps no reference: the runtime is collected', async (t) => {
	if (applyGate(t, needGc())) return;
	const r = createRetirer(() => {});
	let ref;
	(() => {
		const php = fakePhp('e');
		php.heap = new ArrayBuffer(8 * 1048576); // stands in for the WebAssembly.Memory
		ref = new WeakRef(php);
		r.runStart(); r.retire(php); r.runEnd();
	})();
	// deref() keeps its target alive for the rest of the job: collect across ticks, read once.
	for (let i = 0; i < 5; i++) { await new Promise((ok) => setTimeout(ok, 10)); globalThis.gc(); }
	await new Promise((ok) => setTimeout(ok, 10));
	assert.equal(ref.deref(), undefined, 'collected');
});

const src = engineSrc();
const code = src.split('\n').filter((l) => !/^\s*\/\//.test(l)).map((l) => l.replace(/\/\/.*$/, '')).join('\n');
test('index.js: every drop retires synchronously, and every PHP run reaps in its own finally', () => {
	assert.equal([...code.matchAll(/rt\.bootPromise = null/g)].length, 1, 'exactly one, inside dropRuntime');
	const drop = code.slice(code.indexOf('function dropRuntime() {'), code.indexOf('\n\t}\n', code.indexOf('function dropRuntime() {')));
	assert.ok(drop.length > 0, 'dropRuntime() takes no argument');
	assert.match(drop, /rt\.retirer\.retire\(held\)/);
	assert.doesNotMatch(drop, /\bawait\b|\.then\(|waitUntil|\bPromise\./, 'no continuation in the drop');
	// #1087: the run is withDbRun(dbHandler, fn) (approach A's MySQL connection lives the run); the bracket is unchanged.
	assert.match(code, /rt\.retirer\.runStart\(\);\n\t+try \{\n\t+return await (?:fn\(\)|withDbRun\(dbHandler, fn\));[^\n]*\n\t+\} finally \{\n\t+if \(runEp === runEpoch && dropSpent\(tag\)\) runtimeDrops\+\+;[^\n]*\n\t+rt\.retirer\.runEnd\(\);/, 'withPhp brackets every run, and looks for a refused growth (#3819) before the reap');
	// A boot that finished after a drop: with reuse off it is queued, never released on the spot (a caller may still use
	// it). With reuse on (#724 review, finding 4) its callers are handed the current runtime instead, so nothing runs
	// on it, and it is released at once (its memory comes back as the offer).
	const late = code.slice(code.indexOf('if (gen !== rt.bootGen) {', code.indexOf('async function boot(origin, ctx) {')), code.indexOf('return { php, handler,'));
	assert.match(late, /if \(reuseActive\(\)\) \{[\s\S]*?rt\.retirer\.retire\(php, true\);\n\t+rt\.retirer\.releaseNow\(php\);\n\t+return handOff\(origin, ctx\);\n\t+\}\n(\t+\/\/[^\n]*\n)*\t+rt\.retirer\.retire\(php, true\);\n\t\}/, 'a boot that finished after a drop is queued (reuse off), or released and handed off (reuse on)');
	assert.ok(!/dropAndRelease/.test(code), 'the continuation-based release is gone');
	// #3294: /_evict KEEPS the runtime (abort resets the object, not the isolate; a drop there left its memory resident).
	const ev = code.indexOf("if (url.pathname === '/_evict') {");
	assert.ok(ev >= 0 && !/dropRuntime\(\)/.test(code.slice(ev, code.indexOf('const maxBody', ev))), '/_evict never drops the runtime itself (the opt-in drop runs in the drain, at the abort)');
	assert.match(code, /const forceRecycle = spikeOk && req\.headers\.get\('x-runtime-recycle'\) === 'force';/, 'the forced recycle is spike-gated');
	// #598: the decision is recycle-line.mjs's (tests/recycle-line.test.mjs); it still takes crashed, the forced
	// recycle and PHP_RECYCLE, and the line is RECYCLE_WASM_MIB's.
	assert.match(code, /const recycleWhy = recycleDecision\(\{ crashed, forced: forceRecycle, wasmBytes, ocBytes: oc\.objectCacheBytes, lineBytes: line\.bytes, bootBytes: reuseActive\(\) \? rt\.runtimeBootBytes : 0, recycleOff: env\.PHP_RECYCLE === 'off' \}\);/);
	assert.match(code, /const line = recycleLine\(env, ENGINE_RECYCLE_MIB\);/); // #771: the engine's own default line
	assert.match(code, /if \(recycleWhy\) \{/);
});

// #3819: a runtime whose memory was refused a growth can be damaged inside PHP: the next request on it died with "null
// function". The check is where every PHP run ends (withPhp, checked above), so an early answer or a cron leg cannot skip it.
function lifeWith(pfGrowRefused, streams = []) {
	const exited = [];
	const php = { exit: () => exited.push('exit'), [__private__dont__use]: { HEAPU8: { length: 121 * 1048576 }, pfGrowRefused, FS: { streams } } };
	const rt = { lastBootedPhp: php, bootPromise: Promise.resolve({ php }), bootGen: 0, runtimeSerial: 1, runtimeServed: 9, droppedAtSerial: new WeakMap(), memOf: new WeakMap() };
	const life = createRuntimeLife(rt, { env: {}, importsMemory: true });
	rt.retirer = createRetirer(life.releaseRuntime);
	return { rt, life, exited };
}

test('#3819: a run that was refused memory drops its runtime when it ends; a run that was not keeps it', (t) => {
	const lines = [];
	t.mock.method(console, 'error', (l) => lines.push(JSON.parse(l)));
	const kept = lifeWith(undefined);
	kept.rt.retirer.runStart();
	assert.equal(kept.life.dropSpent('x'), false);
	kept.rt.retirer.runEnd();
	assert.ok(kept.rt.bootPromise, 'the control: nothing refused, the runtime stays');
	assert.deepEqual([kept.exited, lines], [[], []]);

	const bad = lifeWith(122 * 1048576);
	bad.rt.retirer.runStart();
	assert.equal(bad.life.dropSpent('cron'), true);
	assert.equal(bad.rt.bootPromise, null, 'the next run boots a new runtime');
	assert.deepEqual(bad.exited, [], 'not released while the run executes');
	bad.rt.retirer.runEnd();
	assert.deepEqual(bad.exited, ['exit']);
	assert.deepEqual(lines, [{ m: 'php-grow-refused', wasmMiB: 121, wantedMiB: 122, rtServed: 9, tag: 'cron' }]);
});

test('#3819: a runtime that is running out of files is replaced when its run ends, and is counted once', (t) => {
	const lines = [];
	t.mock.method(console, 'log', (l) => lines.push(JSON.parse(l)));
	const open = (n) => Array.from({ length: n }, () => ({}));
	const below = lifeWith(undefined, open(OPEN_FILES_LINE - 1));
	assert.equal(below.life.dropSpent('x'), false);
	// Closed files leave null entries: they are not open.
	const closed = lifeWith(undefined, [...open(10), ...Array(OPEN_FILES_LINE).fill(null)]);
	assert.equal(closed.life.dropSpent('x'), false);
	assert.ok(below.rt.bootPromise && closed.rt.bootPromise, 'the controls stay');
	assert.deepEqual(lines, []);

	const full = lifeWith(undefined, open(OPEN_FILES_LINE));
	full.rt.retirer.runStart();
	assert.equal(full.life.dropSpent('page'), true);
	assert.equal(full.life.dropSpent('page'), false, 'dropped already: not a second drop');
	assert.equal(full.rt.bootPromise, null, 'the next run boots a new runtime');
	full.rt.retirer.runEnd();
	assert.deepEqual(full.exited, ['exit']);
	assert.deepEqual(lines.filter((l) => l.m === 'php-files-recycle'), [{ m: 'php-files-recycle', openFiles: OPEN_FILES_LINE, rtServed: 9, tag: 'page' }]);
});

test('#3819: the line for open files is below the limit of the engine', () => {
	const js = readFileSync(new URL('../vendor/php_8_3.js', import.meta.url), 'utf8');
	const max = Number(/MAX_OPEN_FDS: (\d+)/.exec(js)?.[1]);
	assert.ok(max >= OPEN_FILES_LINE + 512, 'the engine allows ' + max);
});
