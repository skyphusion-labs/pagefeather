// Retire and reuse the Worker runtime using its caller-owned state.
import { phpRunFailed } from '../db-lifecycle.mjs';
import { __private__dont__use } from '@php-wasm/universal';
import { offerWhenDrained, reuseOn } from '../memory-reuse.mjs';
import { boundedWait } from '../promise-bound.mjs';
import { objectCacheBulkChange, ocReqBegin, ocSettle } from './object-cache.mjs';
import { stopEndedRun } from './pure.mjs';

// #3819: PHP can hold 4,096 files open (the loader's FS.MAX_OPEN_FDS). The rest is room for the files one run opens itself.
export const OPEN_FILES_LINE = 3072;
function openFiles(M) {
	const streams = M.FS?.streams;
	if (!streams || streams.length < OPEN_FILES_LINE) return 0; // the usual case, without a count
	return streams.reduce((n, s) => (s ? n + 1 : n), 0);
}

export function createRuntimeLife(rt, ctx) {
	// #1177: a runtime is booted or booting in this isolate, so a local run adds no boot.
	function runtimeLive() {
		return Boolean(rt.bootPromise);
	}
	// Drop every hold on a runtime that will not be used again (#394 (b)), so its WebAssembly memory can
	// be collected before the next boot grows a new one. exit() deletes php-wasm's Module reference; its
	// errors are ignored, since the runtime is finished either way.
	function releaseRuntime(php) {
		if (rt.lastBootedPhp === php) rt.lastBootedPhp = null;
		const M = php[__private__dont__use]; // exit() deletes it: read it first
		try {
			php.exit(0);
		} catch {
			// already exited, or exit threw: nothing more to release
		}
		// #598 / #603: the memory is handed on only once the runtime has DRAINED (memory-reuse.mjs drainAndRetire): no
		// call in flight, then one macrotask so the settled calls' JS continuations are done with the heap, then pfDead,
		// after which the loader refuses it every new call. The retirer calls this only on a clean reap (no PHP run
		// executing). The offer is the spare's pending offer, so the next boot waits for it (bounded).
		// A SQLite reset also has loader guards even with ordinary recycle reuse off.
		const on = reuseActive() || (rt.resetting && rt.resetReuse?.());
		if (M && on) {
			const mem = rt.memOf.get(php);
			// current (#705 finding 1): a runtime was instantiated AFTER this one was dropped. It runs on a memory of
			// its own, so this one would be held beside it for its whole life: never kept. (A runtime with no drop
			// recorded, an orphan boot, counts as current: fail safe.)
			const droppedAt = rt.droppedAtSerial.get(php);
			rt.spare.setPending(offerWhenDrained(rt.spare, M, mem, { on, droppedAt, serialNow: () => rt.memoryPool ? rt.memoryPool.serial : rt.runtimeSerial }).then((why) => {
				rt.lastSpareOffer = why;
				console.log(JSON.stringify({ m: 'mem-reuse', offer: why, spareMiB: rt.spare.mib }));
			}));
		}
	}
	function reuseActive() {
		// Reader actors share one isolate memory owner. Recycled PHP must offer
		// its guarded memory even when ordinary recycle reuse is disabled.
		const on = reuseOn(ctx.env) || !!ctx.isolateGateOn?.();
		if (on && !ctx.importsMemory && !rt.reuseMismatchLogged) {
			rt.reuseMismatchLogged = true;
			console.log(JSON.stringify({ m: 'mem-reuse', off: 'the engine defines its own memory (a build without the prepare.sh transform)' }));
		}
		return on && ctx.importsMemory;
	}
	// #566: withPhp brackets each PHP run with rt.retirer.runStart / runEnd. A drop
	// while a run executes queues the runtime and the last run releases it. A drop
	// while idle releases it at once. No promise continuation is involved because
	// workerd drops those of a finished or aborted request (#568).
	function dropRuntime() {
		const held = rt.lastBootedPhp;
		if (held && !rt.droppedAtSerial.has(held)) rt.droppedAtSerial.set(held, rt.runtimeSerial);
		rt.bootGen++;
		rt.bootPromise = null;
		rt.retirer.retire(held);
	}
	// #3819: at the end of every PHP run (withPhp). The loader notes a memory growth it was refused (vendor loader,
	// prepare.sh). A malloc in PHP then failed and PHP can be left damaged: the next request on it died with "null
	// function". A step retried smaller can still succeed; the memory is at its limit either way. So this runtime serves
	// nothing more, whatever the answer was, for a request, a cron leg or a command, and with PHP_RECYCLE=off too.
	// The same place replaces a runtime that is running out of files: an engine without the php_wasm.c fix (engine/README.md)
	// leaves two open per run, and at 4,096 every later run on it answers 500.
	// True when this call dropped the runtime; false when it is fine, or was dropped already.
	function dropSpent(tag) {
		const held = rt.lastBootedPhp;
		const M = held ? held[__private__dont__use] : null; // exit() deletes it
		if (!M) return false;
		const refused = M.pfGrowRefused || 0;
		if (refused) console.error(JSON.stringify({ m: 'php-grow-refused', wasmMiB: Math.round(M.HEAPU8.length / 1048576), wantedMiB: Math.round(refused / 1048576), rtServed: rt.runtimeServed, tag }));
		if (rt.droppedAtSerial.has(held)) return false;
		if (!refused) {
			const files = openFiles(M);
			if (files < OPEN_FILES_LINE) return false;
			console.log(JSON.stringify({ m: 'php-files-recycle', openFiles: files, rtServed: rt.runtimeServed, tag }));
		}
		dropRuntime();
		return true;
	}
	// #705 (findings 1, 2): a drop at the START of a request, before it has run anything on that runtime. When this
	// request's own run is the only one executing, nothing can be using the runtime, so it is released NOW: its memory
	// can be the spare of the boot that follows in this request, and is not left alive beside it until the request ends.
	// With a stale lock (another run executing) it stays queued, as dropRuntime leaves it.
	function dropRuntimeIdle() {
		const held = rt.lastBootedPhp;
		dropRuntime();
		if (held && reuseActive()) rt.retirer.releaseNow(held); // #724 review, finding 3: with reuse off, queued as main
	}
	return { runtimeLive, releaseRuntime, reuseActive, dropRuntime, dropSpent, dropRuntimeIdle };
}

// One WP-CLI command in this isolate (issue #1258). php.cli exits the runtime, so the
// page runtime is dropped, a fresh boot runs the command, and that runtime is dropped too.
// The import runs only when a caller on the WP_CLI_ENDPOINT=on path reaches here.
// #4960: a run the lock ended during the boot runs nothing and drops nothing: the runtime is the next run's by then.
// #5027: a rollback deletes what a WP-CLI run cached in the persistent store. Nothing else holds those deletes, so the
// answer waits for them, at most this long.
const OC_SETTLE_MS = 5000;

export async function runSiteWpCli(argv, ctl, origin, { withPhp, boot, dropRuntime, dropRuntimeIdle, oc, runEpoch, takeSettle }) {
	const { runWpCli } = await import('../wp-cli-run.mjs');
	return withPhp(async () => {
		const epochAtStart = runEpoch?.();
		const settle = takeSettle?.(); // #5027
		ocReqBegin(oc); // #5027: so that a rollback drops what this run cached
		// #3851, #3965: the command can change the database past WordPress's cache calls, so the cache starts again on both sides.
		if (!(await objectCacheBulkChange(oc))) return { exit: 1, stdout: '', stderr: 'The object cache token could not be changed, so the command did not run.' };
		stopEndedRun(epochAtStart, runEpoch?.()); // #4960: before the next run's runtime is dropped and a boot starts
		let result, moved;
		try {
			dropRuntimeIdle();
			const booted = await boot(origin);
			stopEndedRun(epochAtStart, runEpoch?.());
			let thrown;
			try {
				result = await runWpCli(booted.php, argv, ctl || {});
				// #5027: a crash, the wall timeout (124), a fatal error and out of memory roll back.
				const { crashed, ...answer } = result;
				result = answer;
				const settled = await settle?.(crashed || result.exit === 124 || phpRunFailed({ exitCode: result.exit, errors: result.stderr }, booted.php[__private__dont__use]?.pfGrowRefused));
				if (settled?.failed) result = { ...result, exit: result.exit || 1, stderr: `${result.stderr || ''}The last database COMMIT failed, so changes may be lost.\n` };
			} catch (e) {
				thrown = String((e && e.message) || e).slice(0, 200);
				throw e;
			} finally {
				// #4966: no throw here, it would hide the command's own error. An ended run drops nothing and says what it saw.
				if (epochAtStart === runEpoch?.()) dropRuntime();
				else console.log(JSON.stringify({ m: 'wp-cli-ended-run', exit: result?.exit, error: thrown }));
			}
		} finally {
			moved = await objectCacheBulkChange(oc);
		}
		if (moved) return result;
		// #4016: the command ran, so its output stays, and the answer says what did not happen.
		return { ...result, exit: result.exit || 1, stderr: `${result.stderr || ''}The command ran, but the object cache token could not be changed afterwards, so old cached values can be read. Run wp cache flush.\n` };
	}).finally(() => boundedWait(ocSettle(oc), OC_SETTLE_MS));
}
