// node --test spikes/b2-wordpress/tests/cron-as-budget.test.mjs (#1120)
// Approach A's cron ran ONE Action Scheduler action per leg (#323's b-dosql bound), at one leg a minute, so arm 3's
// order burst left 1,897 due order emails, about 31 h to drain. A leg on A now runs due actions until a time budget
// (CRON_AS_BUDGET_MS, default 20 s) or the PHP heap nears the engine's recycle line, up to CRON_AS_ACTIONS (A default
// 50). b-dosql keeps 1 (#323 measured isolate resets at 4 a tick there). PHP asks the Worker before each further action.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { cronBounds, cronAsBudgetMs, cronMore, heapStopMib, DEFAULT_ACTIONS, DEFAULT_ACTIONS_A, AS_BUDGET_MS, AS_HEAP_STOP_MIB } from '../cron-bound.mjs';
const src = readFileSync(new URL('../index.js', import.meta.url), 'utf8');

test('#1120 the A cron leg may run many actions; b-dosql keeps one (#323)', () => {
	assert.equal(DEFAULT_ACTIONS, 1);
	assert.ok(DEFAULT_ACTIONS_A >= 20, 'A default ' + DEFAULT_ACTIONS_A);
	assert.equal(cronBounds({}).actions, 1, 'b-dosql: unchanged');
	assert.equal(cronBounds({}, { approachA: true }).actions, DEFAULT_ACTIONS_A);
	assert.equal(cronBounds({ CRON_AS_ACTIONS: '7' }, { approachA: true }).actions, 7, 'the knob still wins');
	assert.equal(cronBounds({ CRON_AS_ACTIONS: 'x' }, { approachA: true }).actions, DEFAULT_ACTIONS_A, 'a bad value is the default');
});
test('#1120 the budget knob: 1 to 60 s, a bad value is the default', () => {
	assert.equal(cronAsBudgetMs({}), AS_BUDGET_MS);
	assert.equal(AS_BUDGET_MS, 20000);
	assert.equal(cronAsBudgetMs({ CRON_AS_BUDGET_MS: '5000' }), 5000);
	for (const v of ['0', '999', '60001', 'x', '5000; x']) assert.equal(cronAsBudgetMs({ CRON_AS_BUDGET_MS: v }), AS_BUDGET_MS, v);
});
test('#1120 the heap stop is under the 128 MiB isolate wall whatever the recycle line (lean is 140, #1008)', () => {
	for (let line = 64; line <= 240; line++) assert.ok(heapStopMib(line) < 128 && heapStopMib(line) <= AS_HEAP_STOP_MIB, 'line ' + line + ': ' + heapStopMib(line));
	assert.equal(heapStopMib(140), 112, 'lean');
	assert.equal(heapStopMib(100), 92, 'npm: 8 under its line');
	assert.equal(heapStopMib(undefined), AS_HEAP_STOP_MIB);
	assert.ok(AS_HEAP_STOP_MIB < 128);
});
test('#1120 cronMore: the first action always runs; later ones stop at the budget, or when THIS leg grew the heap past the stop', () => {
	const base = { startedAt: 1000, budgetMs: 20000, lineMib: 140, startHeapMib: 107 };
	assert.equal(cronMore({ ...base, n: 0, now: 999999, heapMib: 200 }), null, 'the first action runs whatever the clock or heap (as before)');
	assert.equal(cronMore({ ...base, n: 5, now: 1000 + 19999, heapMib: 111 }), null);
	assert.equal(cronMore({ ...base, n: 5, now: 1000 + 20000, heapMib: 111 }), 'budget');
	assert.equal(cronMore({ ...base, n: 5, now: 2000, heapMib: 112 }), 'heap', 'grew from 107 to the stop');
	assert.equal(cronMore({ ...base, n: 5, now: 2000, heapMib: 120, startHeapMib: 120 }), null, 'past the stop but no growth this leg: memory reused, go on');
	assert.equal(cronMore({ ...base, n: 5, now: 2000, heapMib: 121, startHeapMib: 120 }), 'heap', 'past the stop and grew: stop');
	assert.equal(cronMore({ ...base, n: 5, now: 2000, heapMib: undefined }), 'heap', 'an unreadable heap stops (fails closed)');
	assert.equal(cronMore({ ...base, n: 5, now: 2000, heapMib: 108, startHeapMib: undefined }), 'heap', 'an unreadable start stops too');
});
test('#1572 the first action is gated too: a runtime already at the heap stop runs none, and a runtime below it runs one', () => {
	const base = { n: 1, ran: 0, startedAt: 1000, now: 1500, budgetMs: 20000, heapMib: 111, startHeapMib: 111, lineMib: 140 };
	assert.equal(cronMore(base), null, 'below the stop (112): the first action runs');
	assert.equal(cronMore({ ...base, heapMib: 112, startHeapMib: 112 }), 'heap', 'at the stop with no growth: the first action does NOT run (it did before #1572)');
	assert.equal(cronMore({ ...base, heapMib: 120, startHeapMib: 120 }), 'heap');
	assert.equal(cronMore({ ...base, ran: 3, heapMib: 120, startHeapMib: 120 }), null, 'after an action ran, the rule is growth only, as before');
});
test('#1120 the PHP loop asks cronMore before each action, and the leg reports why it stopped', () => {
	assert.match(src, /\{ \$as_more = function_exists\( 'post_message_to_js' \) \? post_message_to_js\( json_encode\( array\( 'cronMore' => \$as_n \) \) \) : \( \$as_n > 0 \? 'stop' : '1' \); if \( '1' !== \$as_more \) \{ \$as_stop = \$as_more; break; \} \}/);
	assert.match(src, /'as_stop' => \$as_stop/);
	assert.match(src, /if \(m\.cronMore !== undefined\) \{ const why = cronMoreGate \? cronMoreGate\(Number\(m\.cronMore\) \|\| 0\) : 'stop'; return why \|\| '1'; \}/);
	assert.match(src, /const \{ actions, wpEvents \} = cronBounds\(ENV, \{ approachA: approachACronEnabled\(ENV\) \}\);/);
	assert.match(src, /as_stop: cr\.as_stop/);
});

// bd1201 (#1572, option A): the leg-level heap gate.
import { cronHeapGate, CRON_HEAP_SKIP_MAX } from '../cron-bound.mjs';
test('#1572 A: a leg does not START on a runtime already at the heap stop, and the skip is bounded', () => {
	const base = { lineMib: 140, skips: 0 };
	assert.equal(cronHeapGate({ ...base, heapMib: 95 }), 'run', 'a booted runtime under the stop runs the leg');
	assert.equal(cronHeapGate({ ...base, heapMib: 111.9 }), 'run');
	assert.equal(cronHeapGate({ ...base, heapMib: 112 }), 'skip', 'at the stop (112): the leg is skipped');
	assert.equal(cronHeapGate({ ...base, heapMib: 120, skips: CRON_HEAP_SKIP_MAX - 1 }), 'skip');
	assert.equal(cronHeapGate({ ...base, heapMib: 120, skips: CRON_HEAP_SKIP_MAX }), 'run-bound', 'after the bound the leg runs: cron is never starved past it');
	assert.equal(cronHeapGate({ ...base, heapMib: null }), 'run', 'no booted runtime: the leg boots its own, well under the stop');
	assert.equal(cronHeapGate({ ...base, heapMib: NaN }), 'run');
	assert.equal(cronHeapGate({ lineMib: 100, skips: 0, heapMib: 92 }), 'skip', 'a lower recycle line lowers the stop (line - 8), as heapStopMib does');
});
test('#1572 A: the alarm asks the gate before runCron and defers the leg as heap', () => {
	assert.match(src, /cronHeapGate\(\{ heapMib, lineMib: recycleLine\(this\.env, ENGINE_RECYCLE_MIB\)\.mib, skips: cronHeapSkips \}\)/);
	assert.match(src, /cr = \{ deferred: 'heap' \};/);
	assert.ok(src.indexOf('cronHeapGate({') < src.indexOf('cr = await runCron('), 'the gate is before the run');
});
