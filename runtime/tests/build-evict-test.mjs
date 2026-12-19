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
// #3294 (Part of #1572): the decision is evict.mjs's (tests/evict.test.mjs). The route hands it the abort test, the PHP
// queue and the runs executing, and it never drops the runtime (#279 did, and the dropped memory stayed beside the next boot).
{
	const h = src.indexOf("if (url.pathname === '/_evict') {");
	const end = src.indexOf('const maxBody', h);
	const block = h >= 0 && end > h ? src.slice(h, end) : '';
	ok('/_evict asks evictPlan, with typeof this.ctx.abort', /evictPlan\(\{ abortable: typeof this\.ctx\.abort === 'function', pending: workerState\.phpPending, running: workerState\.phpRunning/.test(block));
	ok('/_evict drops the runtime only on the x-pf-evict-drop opt-in (#3294)', block.length > 0 && (block.match(/dropRuntime\(\)/g) || []).length === 1 && /if \(plan\.drop\) dropRuntime\(\);/.test(block) && /drop: req\.headers\.get\('x-pf-evict-drop'\) === '1'/.test(block));
	ok('/_evict schedules the abort after the answer (scheduleAbort)', /if \(plan\.abort\) scheduleAbort\(/.test(block) && !/Promise\.resolve\(\)\.then\(\(\) => this\.ctx\.abort/.test(block));
}
console.log(`${fails} failing check(s)`);
process.exit(fails ? 1 : 0);
