// Test of the /_build and /_evict operator endpoints (issue #35 slice 5) in
// runtime/index.js, as source invariants (index.js cannot be
// imported without a build; a full run is the measure-first live step):
//   node runtime/tests/build-evict-test.mjs [index.js]
// - both endpoints exist and are /_-prefixed;
// - each is handled AFTER a spike-token gate ("startsWith('/_') && !spikeOk ...
//   403"), so an unauthenticated /_* is refused;
// - the page-cache exclusion PAGE_CACHE_NO_PATH matches /_build and /_evict,
//   so neither is ever served from the cache;
// - /_evict guards on typeof ctx.abort (a clean 501 on an older compat date).
import { readFileSync } from 'node:fs';
import { engineSrc } from './engine-src.mjs';

const path = process.argv[2];
const src = path ? readFileSync(path, 'utf8') : engineSrc();
let fails = 0;
const ok = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fails++; };

const gate = src.indexOf("startsWith('/_') && !spikeOk");
ok('a spike-token gate for /_* exists', gate >= 0);
for (const ep of ['/_build', '/_evict']) {
	const at = src.indexOf(`url.pathname === '${ep}'`);
	ok(`${ep} is handled`, at >= 0);
	ok(`${ep} is /_-prefixed (gate and cache cover it)`, ep.startsWith('/_'));
	ok(`${ep} is handled after a spike-token gate`, at >= 0 && gate >= 0 && at > gate);
}
// PAGE_CACHE_NO_PATH must exclude /_ paths.
// #1328: the page-cache conditions moved to page-copy.mjs.
const m = readFileSync(new URL('../page-copy.mjs', import.meta.url), 'utf8').match(/export const PAGE_CACHE_NO_PATH = (\/\^[^;]+\/);/);
ok('PAGE_CACHE_NO_PATH is found', !!m);
if (m) {
	const re = eval(m[1]);
	ok('PAGE_CACHE_NO_PATH matches /_build', re.test('/_build'));
	ok('PAGE_CACHE_NO_PATH matches /_evict', re.test('/_evict'));
	ok('PAGE_CACHE_NO_PATH does not match a normal page', !re.test('/hello-world/'));
}
// #3294 (Part of #1572): the decision and the drain are evict.mjs's (tests/evict.test.mjs). The route hands it the abort test and the
// drain state, never drops the runtime itself (#279 did, and the dropped memory stayed beside the next boot), and passes the drop
// opt-in to the drain, which runs it at the abort.
{
	const h = src.indexOf("if (url.pathname === '/_evict') {");
	const end = src.indexOf('const maxBody', h);
	const block = h >= 0 && end > h ? src.slice(h, end) : '';
	ok('/_evict asks evictPlan, with typeof this.ctx.abort and the drain state', /evictPlan\(\{ abortable: typeof this\.ctx\.abort === 'function', draining: drain\.draining/.test(block));
	ok('/_evict never drops the runtime itself (#3294)', block.length > 0 && !/dropRuntime\(\)/.test(block) && /drop: plan\.drop \? dropRuntime : null/.test(block) && /drop: req\.headers\.get\('x-pf-evict-drop'\) === '1'/.test(block));
	ok('/_evict starts the drain, which aborts (no abort in the route)', /if \(plan\.start\) this\.ctx\.waitUntil\(drain\.start\(\{ abort: \(why\) => this\.ctx\.abort\(why\)/.test(block) && !/scheduleAbort|setTimeout/.test(block));
}
// #3294 F2: a page request that arrives while the object drains is refused before it writes (the origin, the alarm) and again right
// before it counts as pending, with no await between that check and phpPending++.
{
	const arrive = src.indexOf("if (workerState.evictDrain.draining) { console.log(JSON.stringify({ m: 'evict-refused', at: 'arrive'");
	const write = src.indexOf('await this.ctx.storage.put(ORIGIN_KEY, origin);');
	const queue = src.indexOf("if (workerState.evictDrain.draining) { console.log(JSON.stringify({ m: 'evict-refused', at: 'queue'");
	const count = src.indexOf('workerState.phpPending++;', queue);
	ok('the drain refuses a request before its first write', arrive > 0 && write > arrive);
	ok('the drain refuses again right before the pending count, with no await between', queue > write && count > queue && !/await/.test(src.slice(queue, count)));
}
// REVIEW-3312-ERNST F6, F7: the cron version abort ends a drain (its own abort must not follow), and no cron leg starts while the
// object drains. The next tick is armed before the leg (armBeforeRun), so a skipped leg runs at the next alarm.
// pagefeather#5250: a leg can wait in the PHP queue, so the drain is read again at its turn (behaviour: cron-wait-limit.test.mjs).
{
	ok('the cron version abort cancels the drain first', /evictDrain\.cancel\(\);[^\n]*\n\s*this\.ctx\.abort\('cron-version'\);/.test(src));
	ok('the alarm context carries the drain', /const runtimeAlarmContext = \{[^}]*\n\tevictDrain,/.test(src));
	const go = src.indexOf('const cronGo = (legDue || emailRush)');
	const decl = src.lastIndexOf('const evicting = !!(workerState.evictDrain && workerState.evictDrain.draining);', go);
	const line = go > 0 ? src.slice(go, src.indexOf('\n', go)) : '';
	ok('no cron leg starts while the object drains', decl > 0 && !/\bfunction\b/.test(src.slice(decl, go)) && /&& !evicting;$/.test(line));
	const turn = src.indexOf('const x = !takeTurn ? cronCtx : { ...cronCtx, withPhp: (fn) => withPhp(async () => {', go);
	const start = src.indexOf('await begin();', turn);
	const inLock = turn > 0 && start > turn ? src.slice(turn, start) : '';
	ok('a leg that waited reads the drain again inside the lock, before it begins', /workerState\.evictDrain && workerState\.evictDrain\.draining \? 'evict-drain'/.test(inLock) && /if \(stop\) \{[\s\S]*?return \{ notRun: true \};/.test(inLock));
}
console.log(`${fails} failing check(s)`);
process.exit(fails ? 1 : 0);
