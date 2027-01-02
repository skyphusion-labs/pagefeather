// #3294 (REVIEW-3312-ERNST F4): the PHP run counts that /_evict's drain reads (phpPending, phpRunning) must come back to 0 on every
// exit. index.js cannot be imported under node (it loads php-wasm), so this reads the engine as text (engine-src.mjs).
//   - abandonRun (the stuck-run bound) ends a run whose finally may never come: it must release that run's count and its request's
//     pending hold, or the drain waits for its bound on every later evict of the isolate;
//   - a page request's pending hold must end on a throw in the run's setup (txnRecover, the frame arm, the pack handle), which used
//     to sit before the try whose finally decremented it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engineSrc } from './engine-src.mjs';

const src = engineSrc();
const fn = (start, end) => { const a = src.indexOf(start); const b = src.indexOf(end, a + start.length); assert.ok(a >= 0 && b > a, start); return src.slice(a, b); };

test('the drain reads the runs of this epoch, which abandonRun ends', () => {
	assert.match(src, /createEvictDrain\(\{ counts: \(\) => \(\{ pending: phpPending, running: liveRuns \+ gateWaiting \}\)/, 'the drain waits for live PHP and a granted actor waiting for the isolate lease');
	assert.match(src, /get phpRunning\(\) \{ return liveRuns \+ gateWaiting; \}/, '/_evict reads the same count');
	const abandon = fn('async function abandonRun(', '\n}\n');
	// #1633 owns the line right after the epoch (the mail hold, request-mail-fate.test.mjs); the counts end next, still before any await.
	assert.match(abandon, /runEpoch\+\+;\n\tholdEndedRunMail\(\);\n\tliveRuns = 0;/, 'abandonRun ends the run count with the epoch, before any await');
	assert.match(abandon, /if \(runRelease\) \{ const release = runRelease; runRelease = null; release\(\); \}/, 'abandonRun ends the request hold');
});

test('withPhp counts a run in its epoch only, so a late finally after abandonRun does not go below 0', () => {
	const run = fn('const runEp = runEpoch;', 'rt.retirer.runEnd();');
	assert.match(run, /const runEp = runEpoch;[^\n]*\n\t+liveRuns\+\+;\n\t+rt\.retirer\.runStart\(\);\n\t+try \{/);
	const after = src.slice(src.indexOf('rt.retirer.runEnd();', src.indexOf('const runEp = runEpoch;')));
	assert.match(after, /^rt\.retirer\.runEnd\(\);\n\t+if \(runEp === runEpoch\) liveRuns--;/);
});

test('a page request releases its pending hold once, on every exit, a throw in the run setup included', () => {
	const page = fn('let pendingHeld = true;', "releasePending(); // a shed run never ran its finally");
	assert.match(page, /const releasePending = \(\) => \{ if \(pendingHeld\) \{ pendingHeld = false; workerState\.phpPending--; \} \};\n\tworkerState\.phpPending\+\+;/, 'one idempotent release per hold');
	assert.match(page, /const objectRun = await withPhp\(async \(\) => \{\n\t\tworkerState\.runRelease = releasePending;\n\t\ttry \{\n\t\t\tbindPackStorage\(packs, this\.ctx\);[^\n]*\n\t\t\treturn await objectTurn\(\);\n\t\t\} finally \{\n\t\t\treleasePending\(\);/, 'the whole run, setup included, is inside the try that releases');
	const turn = fn('const objectTurn = async () => {', 'const objectRun = await withPhp(');
	assert.match(turn, /dbState\.sqlDb = sql/, 'the run setup is in objectTurn');
	assert.equal(page.split('workerState.phpPending--').length - 1, 1, 'one decrement, inside the release, and no bare one');
});
