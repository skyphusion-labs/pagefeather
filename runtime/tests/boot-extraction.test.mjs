import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { zipSync } from 'fflate';
import { BootRefused, createGateClock } from '../boot-gate.mjs';
import { boot } from '../index/boot.mjs';
import { createRuntimeLife } from '../index/runtime-life.mjs';
import { createSpare } from '../memory-reuse.mjs';
import { createRetirer } from '../runtime-drop.mjs';
import { engineSrc } from './engine-src.mjs';

const origin = 'https://site.example';

function bootContext(rt, overrides = {}) {
	return { rt, stats: {}, assets: {}, env: {}, reuseActive: () => false, ...overrides };
}

test('a refused boot releases the caller’s boot slot before instantiating', async () => {
	const rt = { bootGen: 0, gateDecisions: 0, gateClock: createGateClock(), spare: createSpare() };
	let drops = 0;
	const ctx = bootContext(rt, {
		env: { BOOT_GATE: 'on' },
		ledger: { runtimes: () => ({ retiredMemMiB: 1000 }) },
		dropRuntime() { drops++; rt.bootPromise = null; },
	});
	rt.bootPromise = boot(origin, ctx);
	await assert.rejects(rt.bootPromise, BootRefused);
	assert.equal(rt.bootOrigin, origin);
	assert.equal(rt.gateDecisions, 1);
	assert.equal(rt.bootPromise, null);
	assert.equal(drops, 1);
});

test('a failed gated boot fails the isolate lease and drops the boot slot once', async () => {
	const rt = { bootGen: 0, runtimeSerial: 0, memoryPool: { serial: 0 },
		spare: createSpare(), gateDecisions: 0 };
	let fails = 0, drops = 0;
	const gate = { failed: false, leaseToken: () => 1, assertOwner: () => true,
		fail() { fails++; return true; } };
	const ctx = bootContext(rt, {
		assets: { wasmModule: null, loader: null },
		isolateGateOn: () => true, isolatePhpGate: gate,
		ledger: { runtimes: () => ({ retiredMemMiB: 0, memLive: 0 }) },
		dropRuntime() { drops++; rt.bootPromise = null; },
	});
	rt.bootPromise = boot(origin, ctx);
	await assert.rejects(rt.bootPromise);
	assert.equal(fails, 1);
	assert.equal(drops, 1);
	assert.equal(rt.bootPromise, null);
});

test('a boot superseded during instantiation wait returns the replacement for its origin', async () => {
	const existing = { handler: {} };
	const { promise, resolve } = Promise.withResolvers();
	const rt = { bootGen: 0, instantiating: promise, spare: createSpare() };
	const ctx = bootContext(rt, { reuseActive: () => true });
	const superseded = boot(origin, ctx);
	await Promise.resolve();
	rt.bootGen++;
	rt.bootPromise = Promise.resolve(existing);
	rt.instantiating = null;
	resolve();
	assert.equal(await superseded, existing);
});

// #4960: a drop during the waits can be the lock ending the run that boots. The boot slot and the runtime are the next run's by then.
test('#4960 a superseded boot of an ended run hands off nothing', async () => {
	let epoch = 0, drops = 0;
	const { promise, resolve } = Promise.withResolvers();
	const rt = { bootGen: 0, instantiating: promise, spare: createSpare() };
	const ctx = bootContext(rt, { reuseActive: () => true, dropRuntimeIdle() { drops++; } });
	Object.defineProperty(ctx, 'runEpoch', { get: () => epoch });
	const superseded = boot(origin, ctx);
	await Promise.resolve();
	epoch++;
	rt.bootGen++;
	const next = Promise.resolve({ handler: {} });
	rt.bootPromise = next;
	rt.bootOrigin = 'https://next.example';
	rt.instantiating = null;
	resolve();
	await assert.rejects(superseded, { runEnded: true });
	assert.equal(drops, 0);
	assert.equal(rt.bootPromise, next);
});

test('Worker boot writes only allowed SQL modes to wp-runtime.php', async (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'boot-sql-mode-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	globalThis.require ??= createRequire(import.meta.url);
	const loaderPath = join(dir, 'loader.mjs');
	writeFileSync(loaderPath, readFileSync(new URL('../vendor/php_8_3.js', import.meta.url)));
	const assets = {
		loader: await import(pathToFileURL(loaderPath)),
		wasmModule: new WebAssembly.Module(readFileSync(new URL('../vendor/php_8_3.wasm', import.meta.url))),
		siteZip: zipSync({ wordpress: {} }),
		opcacheZip: zipSync({}),
	};
	for (const [mode, want] of [
		['ANSI_QUOTES', null],
		['no_engine_substitution', 'NO_ENGINE_SUBSTITUTION'],
	]) {
		await t.test(mode, async () => {
			const rt = { bootGen: 0, runtimeSerial: 0, memOf: new WeakMap() };
			const { php } = await boot(origin, bootContext(rt, {
				env: { HYPERDRIVE_SQL_MODE: mode }, assets, packs: {},
				ledger: { register() {} }, remoteOn: () => false,
			}));
			try {
				const config = php.readFileAsText('/wordpress/wp-runtime.php');
				assert.match(config, /define\('WP_HOME'/);
				const define = config.split('\n').find((line) => line.startsWith("define('HYPERDRIVE_SQL_MODE'"));
				assert.equal(define ?? null, want ? `define('HYPERDRIVE_SQL_MODE', ${JSON.stringify(want)});` : null);
			} finally {
				php.exit(0);
			}
		});
	}
});

test('a dropped runtime is released after the active run and changes only its own state', () => {
	const exits = [];
	const php = { exit: (code) => exits.push(code) };
	const rt = {
		bootPromise: Promise.resolve({ php }), bootGen: 0, lastBootedPhp: php,
		runtimeSerial: 4, droppedAtSerial: new WeakMap(),
	};
	const life = createRuntimeLife(rt, { env: {}, importsMemory: true });
	const other = createRuntimeLife({ bootPromise: Promise.resolve({}) }, { env: {}, importsMemory: true });
	rt.retirer = createRetirer(life.releaseRuntime);

	rt.retirer.runStart();
	life.dropRuntime();
	assert.equal(life.runtimeLive(), false);
	assert.equal(other.runtimeLive(), true);
	assert.equal(rt.bootGen, 1);
	assert.equal(rt.droppedAtSerial.get(php), 4);
	assert.deepEqual(exits, []);
	rt.retirer.runEnd();
	assert.deepEqual(exits, [0]);
	assert.equal(rt.lastBootedPhp, null);
});


test('the Worker boot context reads the current environment, DB handler and run epoch', () => {
	const context = engineSrc().match(/^const bootContext = \{\n[\s\S]*?^\};/m);
	assert.ok(context, 'the Worker declares the boot context');
	assert.match(context[0], /get env\(\) \{ return ENV; \}/);
	assert.match(context[0], /get dbHandler\(\) \{ return dbHandler; \}/);
	assert.match(context[0], /get runEpoch\(\) \{ return runEpoch; \}/);
});
