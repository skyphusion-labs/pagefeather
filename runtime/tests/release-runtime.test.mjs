// node --test runtime/tests/release-runtime.test.mjs (#394 (b))
// index.js cannot be imported under node (it loads php-wasm), so this reads its source, as
// site-lock.test.mjs does: a recycled runtime must be RELEASED (lastBootedPhp cleared, exit() called),
// and only after the response for its last request is built.
import { engineSrc } from './engine-src.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const src = engineSrc();

test('releaseRuntime clears lastBootedPhp and exits the runtime, never throwing', () => {
	const start = src.indexOf('function releaseRuntime(php) {');
	assert.ok(start >= 0, 'releaseRuntime not found');
	const body = src.slice(start, src.indexOf('\n}\n', start));
	assert.match(body, /if \(rt\.lastBootedPhp === php\) rt\.lastBootedPhp = null;/);
	assert.match(body, /try \{\s*php\.exit\(0\);\s*\} catch/);
});

test('the memory recycle (or a forced one) marks the runtime, and drops it through dropRuntime (released when its run ends)', () => {
	// #566: every drop goes through dropRuntime. The recycle drops INSIDE its own run, so the runtime is
	// queued and released synchronously when that run ends (withPhp's finally), after handle() returned
	// its response: the old "build, release, return" order, with no promise continuation (drop-runtime.test.mjs).
	const rec = src.indexOf('if (recycleWhy && runEpochAtStart === workerState.runEpoch) {'); // #4966: not for an ended run // #598: the decision is recycle-line.mjs's
	assert.ok(rec >= 0, 'recycle block not found');
	const block = src.slice(rec, src.indexOf('\n\t\t\t}', rec));
	assert.match(block, /\n\t+dropRuntime\(\);/);
	assert.match(block, /recycled = php;/);
	assert.ok(!src.includes('if (recycled) releaseRuntime(recycled);'), 'no second, direct release of the recycled runtime');
});
