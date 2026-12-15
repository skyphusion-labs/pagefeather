// node --test runtime/tests/heap-gate.test.mjs (hb1202, #1591). The heap instrument is operator only and OFF by
// default. index.js cannot be imported under node (it loads php-wasm), so these read its source, as mem-trace.test.mjs does.
import { engineSrc } from './engine-src.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { stripOperatorHeaders } from '../operator-headers.mjs';

const src = engineSrc();
const php = readFileSync(new URL('../php/mem-trace.php', import.meta.url), 'utf8');

test('the heapRead bridge message answers {off:true} unless an operator request armed it', () => {
	assert.ok(src.includes("if (m.heapRead) return JSON.stringify(workerState.heapOk ? heapSnap() : { off: true });"));
});

test('heapOk is armed by the spike token itself and the heap value, never by PERF_HEADERS=on, and only on the PHP request path', () => {
	const lines = src.split('\n').filter((l) => /\bheapOk\s*(?:\|\||&&|\?\?|\*\*|<<|>>>?|[-+*\/%|&^])?=(?!=)/.test(l) && !/^\s*\/\/|^\s*set heapOk\(/.test(l));
	const arm = lines.filter((l) => /heapOk = spikeOk &&/.test(l));
	assert.equal(arm.length, 1, 'one arming site');
	assert.match(arm[0], /x-mem-trace/);
	assert.match(arm[0], /env\.HEAP_PROBE === 'on'/, 'its own flag, default off');
	assert.doesNotMatch(arm[0].split(' // ')[0], /perfHeadersAllowed|PERF_HEADERS/, 'the code, not its comment');
	// every other assignment turns it off: the initial value, a cron leg, the end of the request
	const others = lines.filter((l) => !/heapOk = spikeOk &&/.test(l));
	for (const l of others) assert.match(l, /heapOk = false/, l);
	assert.ok(others.length >= 3, 'initial, cron leg and finally');
	assert.ok(src.includes('} finally {\n\t\t\tworkerState.heapOk = false;'), 'cleared when the request ends, thrown or not');
});

test('the heap rides the ledger snapshot only when heapOk', () => {
	assert.ok(src.includes('...(live.heapOk ? { heap: heapSnap() } : {})'));
});

test('/_heap sits behind the /_ spike gate and boots only on ?boot=1', () => {
	const gate = src.lastIndexOf("if (url.pathname.startsWith('/_') && !spikeOk) return new Response('forbidden', { status: 403 });", src.indexOf("url.pathname === '/_heap'"));
	assert.ok(gate > 0, 'the gate comes before the route');
	assert.ok(src.indexOf("url.pathname === '/_heap'") > gate);
	assert.ok(src.includes("if (url.searchParams.get('boot') === '1') rt.bootPromise ??= boot(origin);"));
});

test('mem-trace.php reads the heap only in heap mode, and the default trace is unchanged without it', () => {
	assert.ok(php.includes("'heap'    => 'heap' === strtolower( trim( (string) $_SERVER['HTTP_X_MEM_TRACE'] ) ),"));
	assert.ok(php.includes("if ( $GLOBALS['skyphusion_mem']['heap'] && ( $h = skyphusion_mem_heap() ) ) {"));
	assert.ok(php.includes("if ( $t['heap'] && ( $h0 = skyphusion_mem_heap() ) ) {"));
	assert.ok(php.includes("\t\tif ( $heap ) {\n\t\t\t$trace['h']"), 'the trace gains h and heap only with a heap reading');
	// the only bridge call that reads the heap is inside skyphusion_mem_heap
	assert.equal((php.match(/'heapRead'/g) || []).length, 1);
});

test('/_heap answers 404 unless HEAP_PROBE=on, checked before it boots or reads anything', () => {
	const at = src.indexOf("if (url.pathname === '/_heap') {");
	assert.ok(at > 0);
	const flag = src.indexOf("if (env.HEAP_PROBE !== 'on') return new Response('Not Found', { status: 404 });", at);
	assert.ok(flag > at && flag < src.indexOf('rt.bootPromise ??= boot(origin)', at), 'the flag is the first thing the route checks');
});

test('x-mem-trace reaches PHP only with the spike token, under any spelling', () => {
	for (const name of ['x-mem-trace', 'X-Mem-Trace', 'x_mem_trace', 'X_MEM_TRACE']) {
		const h = { [name]: 'heap', accept: '*/*' };
		stripOperatorHeaders(h, false);
		assert.deepEqual(Object.keys(h), ['accept'], name + ' is removed without the token');
	}
	const h = { 'x-mem-trace': 'heap' };
	assert.deepEqual(Object.keys(stripOperatorHeaders(h, true)), ['x-mem-trace'], 'kept with the token');
});

test('the heap read in JavaScript uses the header only after the token and the flag (a header read in JS has no strip test)', () => {
	const line = src.split('\n').find((l) => /heapOk = spikeOk &&/.test(l));
	assert.ok(line.indexOf('spikeOk') < line.indexOf('HEAP_PROBE') && line.indexOf('HEAP_PROBE') < line.indexOf('x-mem-trace'), 'token, flag, then the header');
});
