// node --test runtime/tests/boot-routes-end-packs.test.mjs (ab1210, #2151, REVIEW-2158-ERNST F1).
// The boot kick and the plan read-ahead start pack fetches that no PHP open waits for. The epoch rule that discards a late one
// holds only when the request ENDS (endPackRequest, runtime/index/packs.mjs). A route that awaits the boot, runs PHP and keeps the
// runtime without that end can answer with a fetch in flight under the same epoch, and the next request joins it.
// This gate reads the engine as text and fails when a route that boots or reuses the runtime has no end:
//   (1) every `if (url.pathname === '/_x') {` block that names bootPromise calls endPackRequest(packs) (a runCron block ends in cron.mjs);
//   (2) every `await bootPromise` / `bootPromise ??=` in the engine lies in such a block, in the page path, or on a runCron line, so a
//       NEW route written in another shape is not skipped;
//   (3) the page path ends the request (the end before the response, and the backstop in its finally), and cron.mjs ends its leg.
import { engineSrc } from './engine-src.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

// Lines that boot and are not a kept-runtime route: a comment; runCron (cron.mjs ends its leg); handOff (a superseded boot's caller gets
// the current boot, and its own route ends); runSiteWpCli (boots, runs one command and DROPS the runtime in its finally, so no pack
// object of it is ever reused).
const EXEMPT = /^\s*\/\/|runCron\(|return \(rt\.bootPromise \?\?= boot\(origin, ctx\)\);|const booted = await boot\(origin\);/;
const PAGE_BOOT = '\t\t\trt.bootPromise ??= boot(origin);\n\t\t\tconst { php, handler, bootMs } = await rt.bootPromise;';

// The route blocks of the engine's request handler: [{ name, start, end, text }], offsets into src.
export function routeBlocks(src) {
	const blocks = [];
	const re = /^(\t{1,2})if \(url\.pathname === '(\/[^']+)'[^\n]*\) \{$/gm;
	let m;
	while ((m = re.exec(src))) {
		const end = src.indexOf('\n' + m[1] + '}\n', m.index);
		assert.ok(end > 0, 'the block of ' + m[2] + ' closes');
		blocks.push({ name: m[2], start: m.index, end, text: src.slice(m.index, end) });
	}
	return blocks;
}

// What is wrong with src, as a list of strings (empty: nothing). `checked` is the denominator.
export function violations(src) {
	const bad = [];
	const blocks = routeBlocks(src);
	let checked = 0;
	const covered = [];
	for (const b of blocks) {
		if (!/rt\.bootPromise/.test(b.text) || /runCron\(/.test(b.text)) continue;
		checked++;
		covered.push(b);
		if (!/endPackRequest\(packs, runEpochAtStart, workerState\.runEpoch\);/.test(b.text)) bad.push('route ' + b.name + ' uses bootPromise and never calls endPackRequest(packs)');
	}
	const page = src.indexOf(PAGE_BOOT);
	if (page < 0) bad.push('the page path boot lines moved: update PAGE_BOOT in this test');
	else {
		const tail = src.slice(page);
		if ((tail.match(/endPackRequest\(packs, runEpochAtStart, workerState\.runEpoch\);/g) || []).length < 2) bad.push('the page path has fewer than 2 endPackRequest(packs) calls (the end before the response, the backstop in its finally)');
	}
	if (!/endPackRequest\(x\.packs, runEpochAtStart, x\.runEpoch\(\)\);/.test(src)) bad.push('cron.mjs does not call endPackRequest(x.packs)');
	// (2) every boot use is in a checked block, the page path, or a runCron line.
	const useRe = /await rt\.bootPromise|rt\.bootPromise \?\?=|(?<!function )\bboot\(origin(?:, ctx)?\)/g;
	let u;
	while ((u = useRe.exec(src))) {
		const inBlock = covered.some((b) => u.index >= b.start && u.index <= b.end);
		const lineStart = src.lastIndexOf('\n', u.index) + 1;
		const line = src.slice(lineStart, src.indexOf('\n', u.index));
		const onPage = page >= 0 && u.index >= page && u.index < page + PAGE_BOOT.length;
		if (!inBlock && !onPage && !EXEMPT.test(line)) bad.push('bootPromise use outside a checked route: ' + line.trim().slice(0, 100));
	}
	return { bad, checked };
}

test('every route that boots and keeps the runtime ends the pack request', () => {
	const { bad, checked } = violations(engineSrc());
	assert.deepEqual(bad, []);
	// 6 routes boot or reuse the runtime. /_evict left the count in #3294 (REVIEW-3312-ERNST F1): it no longer touches the runtime
	// (no boot, no drop; the opt-in drop is dropRuntime, which no pack fetch outlives), and it still ends its pack request.
	assert.ok(checked >= 6, 'the gate looked at the boot routes (denominator ' + checked + ')');
});

test('the gate goes red when one route loses its end (a mutant, in the text)', () => {
	const src = engineSrc();
	const at = src.indexOf("if (url.pathname === '/_peak') {");
	assert.ok(at > 0);
	const stop = src.indexOf('endPackRequest(packs, runEpochAtStart, workerState.runEpoch);', at);
	const mutant = src.slice(0, stop) + src.slice(stop + 'endPackRequest(packs, runEpochAtStart, workerState.runEpoch);'.length);
	const r = violations(mutant);
	assert.deepEqual(r.bad, ['route /_peak uses bootPromise and never calls endPackRequest(packs)']);
});

test('the gate goes red on a new route in another shape and on a cron without its end', () => {
	const src = engineSrc();
	const fresh = src.replace("if (url.pathname === '/_trace') {", "if (url.pathname === '/_new') {\n\t\t\tconst { php } = await rt.bootPromise;\n\t\t\treturn new Response('x');\n\t\t}\n\t\tif (url.pathname === '/_trace') {");
	assert.notEqual(fresh, src);
	assert.deepEqual(violations(fresh).bad, ['route /_new uses bootPromise and never calls endPackRequest(packs)']);
	const noCron = src.replace('endPackRequest(x.packs, runEpochAtStart, x.runEpoch());', 'void 0;');
	assert.deepEqual(violations(noCron).bad, ['cron.mjs does not call endPackRequest(x.packs)']);
});
