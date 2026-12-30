// #5013: a boot that throws must not block the next boot of the isolate (PHP_MEMORY_REUSE=on), and the memory it took
// from the spare must not go without a log line.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { boot } from '../index/boot.mjs';
import { createSpare } from '../memory-reuse.mjs';
import { createRetirer } from '../runtime-drop.mjs';
import { engineSrc } from './engine-src.mjs';

const origin = 'https://site.example';

function reuseRt() {
	const released = [];
	const rt = { bootGen: 0, runtimeSerial: 0, memOf: new WeakMap(), droppedAtSerial: new WeakMap(), spare: createSpare() };
	rt.retirer = createRetirer((php) => released.push(php));
	const memory = new WebAssembly.Memory({ initial: 16 }); // 1 MiB
	assert.equal(rt.spare.offer(memory, { on: true, inFlight: 0, current: false }), 'kept');
	return { rt, released };
}

const context = (rt, loader, overrides = {}) => ({
	rt, stats: {}, env: {}, assets: { loader }, reuseActive: () => true, remoteOn: () => false,
	ledger: { register() {} }, ...overrides,
});

// A boot that waits for a promise nobody settles leaves the event loop empty, so the bound needs its own timer.
async function outcome(promise) {
	let timer;
	const bound = new Promise((ok) => { timer = setTimeout(() => ok('still waiting'), 2000); });
	try {
		return await Promise.race([promise.then(() => 'booted', (e) => e.message), bound]);
	} finally {
		clearTimeout(timer);
	}
}

function logs(t) {
	const lines = [];
	t.mock.method(console, 'log', (line) => lines.push(line));
	return () => lines.filter((l) => String(l).includes('"mem-reuse"')).map((l) => JSON.parse(l));
}

// Enough of an emscripten module for loadPHPRuntime and `new PHP(id)`; no PHP code runs.
const stubLoader = {
	init(runtime, options) {
		const M = { FS: { lookupPath() {} }, ccall() {}, _exit() {}, HEAPU8: new Uint8Array(1) };
		queueMicrotask(() => options.onRuntimeInitialized());
		return M;
	},
};

test('#5013 a boot that fails in the engine load does not block the next boot', async (t) => {
	const read = logs(t);
	const { rt, released } = reuseRt();
	const ctx = context(rt, { init() { throw new Error('the engine did not load'); } });

	assert.equal(await outcome(boot(origin, ctx)), 'the engine did not load');
	assert.equal(await outcome(boot(origin, ctx)), 'the engine did not load');

	assert.equal(rt.instantiating, null);
	assert.equal(rt.spare.mib, 0, 'the half-used memory is not the spare again');
	assert.deepEqual(read(), [{ m: 'mem-reuse', taken: 1 }, { m: 'mem-reuse', bootFailed: 1, runtime: 'none' }]);
	assert.deepEqual(released, []);
});

test('#5013 a boot that fails after the runtime exists queues that runtime for release, once', async (t) => {
	const read = logs(t);
	const { rt, released } = reuseRt();
	const ledger = { register() { throw new Error('the ledger refused'); } };
	const ctx = context(rt, stubLoader, { ledger });

	rt.retirer.runStart();
	assert.equal(await outcome(boot(origin, ctx)), 'the ledger refused');
	const failed = rt.lastBootedPhp;
	assert.ok(failed);
	assert.equal(rt.retirer.pending, 1);
	assert.equal(rt.droppedAtSerial.get(failed), 1);
	assert.deepEqual(released, [], 'not released while the run executes');
	rt.retirer.runEnd();
	assert.deepEqual(released, [failed]);
	assert.equal(rt.instantiating, null);
	assert.deepEqual(read(), [{ m: 'mem-reuse', taken: 1 }, { m: 'mem-reuse', bootFailed: 1, runtime: 'queued' }]);
});

test('#5013 the message handler takes the run number from the start of the boot', () => {
	const src = engineSrc();
	assert.ok(src.includes('php.onMessage((raw) => (runAt === ctx.runEpoch ? handleMessage(raw, runAt) : RUN_ENDED_REPLY));'));
	assert.ok(!src.includes('bootEpoch'));
});
