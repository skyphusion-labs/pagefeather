// #3294 (Part of #1572): the operator /_evict, as one decision and one bounded drain.
//
// ctx.abort() resets the OBJECT, not the isolate: the next request runs in the same isolate, with the same module state and the
// same PHP runtime (fdprobe1112e, 2026-11-12; local workerd and er1219-paid, 2026-12-19). So /_evict KEEPS the runtime. It used to
// drop it first (#279), and a dropped runtime's WebAssembly.Memory stays resident until a major GC that does not come in time (#598,
// 2026-11-20). The next boot then grew a second memory beside it, and the first PHP page after the evict hit the isolate memory
// limit (#3294). The 128 MiB limit is per isolate on Free and on Paid. The stacking was measured live on Workers Paid (er1219-paid,
// 2026-12-19, main 4cadf94e: memLive 2, a 74.5 MiB retired memory); the reset was first reported on Free (#1572). Not Free-only.
//   - a NEW build: the object comes back on the new version, which is a new isolate; the old runtime goes with the old isolate.
//   - the SAME build: the kept runtime is already the current code. The cron version abort (index.js alarm) keeps it the same way.
//
// The reset must never land under a live PHP run: the run's I/O is refused after it, the run holds the isolate's PHP lock until the
// stuck-run bound (60 s), and the next request sheds a 503 (#3294). A refusal (409) while busy let steady traffic, or a stranger
// with two slow requests, hold the evict off for good (REVIEW-3312-ERNST F3), and a fixed delay before the abort let a request that
// arrived in it start PHP and be reset under its run (F2). So /_evict DRAINS:
//   1. the object is marked draining; a page request that arrives now answers the retryable 503 before it writes or queues
//      (object-request.mjs, drainRefusal), so no new PHP run starts;
//   2. the abort waits until no PHP run is queued or running (phpPending and phpRunning), read again at the abort itself, with
//      no await between that read and the abort;
//   3. it waits at least EVICT_MIN_DELAY_MS, so the 200 reaches the front Worker first (an abort in the same turn reached it before
//      the answer: 500, error code 1101);
//   4. at EVICT_DRAIN_BOUND_MS it aborts anyway and logs why ('bound'): a run that does not end cannot hold the deploy. This is
//      the one case in which the reset lands under a live run.
// No cron leg starts while the object drains (alarm-driver.mjs); an operator /_* run (an install, an export) is not refused and
// is waited for, up to the bound.
// The flag cannot stick (REVIEW-3312-ERNST F6): only the drain's continuation clears it, and that continuation waits on a timer
// of the object. A reset by another path (the cron version abort) may end the object before the timer fires, and module state
// outlives the reset. So the flag also expires by the clock when it is read (EVICT_DRAIN_STALE_MS after the start), with no timer,
// and a continuation that is no longer the current drain (a newer start, or cancel()) never clears it or aborts.
// x-pf-evict-drop: 1 (operator only, like every /_* path) keeps the old drop, for the probes that want a fresh runtime on the same
// build (tests/wfp/admin-speed.py, heap-owners.py, plugin-memory.py). The drop runs at the abort, after the drain, never under a
// run. The dropped memory can then stay beside the next boot (#598), so it is for throwaway measurement only.

export const EVICT_MIN_DELAY_MS = 250;
export const EVICT_DRAIN_POLL_MS = 50;
// The longest a page run took on the WooCommerce store while it served (er1219-paid, 2026-12-19: /shop/ 0.4 to 1.3 s; the
// installer is about 32 s, but it is an operator step, never under a deploy's evict). 10 s is past every ordinary page.
export const EVICT_DRAIN_BOUND_MS = 10000;
// The bound plus a margin for the last poll and the abort itself: a drain older than this has lost its continuation.
export const EVICT_DRAIN_STALE_MS = EVICT_DRAIN_BOUND_MS + 5000;
export const EVICT_ABORT_REASON = 'evict for a new build (issue #35)';

/** abortable: typeof ctx.abort === 'function'; draining: a drain is already on. Returns { status, body, start }. */
export function evictPlan({ abortable, draining, build, drop = false, pending = 0, running = 0 }) {
	if (!abortable) return { status: 501, body: { evicted: false, reason: 'ctx.abort is not available on this compatibility date', build }, start: false };
	if (draining) return { status: 200, body: { evicting: true, already: true, build }, start: false };
	return { status: 200, body: { evicting: true, runtime: drop ? 'dropped' : 'kept', pending: pending | 0, running: running | 0, boundMs: EVICT_DRAIN_BOUND_MS, build }, start: true, drop: !!drop };
}

/**
 * The drain of one isolate. counts() -> { pending, running }; now() and sleep(ms) are injected (a fake clock in the tests).
 * start({ abort, drop }) begins it once and returns its job (a promise); a second start while it drains returns null.
 * cancel() ends a drain whose object another path resets (index.js, the cron version abort).
 */
export function createEvictDrain({ counts, now = () => Date.now(), sleep = (ms) => new Promise((ok) => setTimeout(ok, ms)), log = () => {}, minDelayMs = EVICT_MIN_DELAY_MS, pollMs = EVICT_DRAIN_POLL_MS, boundMs = EVICT_DRAIN_BOUND_MS, staleMs = EVICT_DRAIN_STALE_MS } = {}) {
	let since = null;
	let gen = 0; // the current drain; a continuation of an older one is stale
	const draining = () => {
		if (since !== null && now() - since > staleMs) { log({ m: 'evict-drain-expired', ageMs: now() - since }); since = null; gen++; }
		return since !== null;
	};
	return {
		get draining() { return draining(); },
		cancel() { if (since !== null) { since = null; gen++; } },
		start({ abort, drop = null }) {
			if (draining()) return null;
			const t0 = (since = now());
			const mine = ++gen;
			return (async () => {
				await sleep(minDelayMs);
				let why = 'idle';
				for (;;) {
					if (mine !== gen) return; // expired or cancelled: another path reset the object
					const c = counts();
					if ((c.pending | 0) === 0 && (c.running | 0) === 0) break;
					if (now() - t0 >= boundMs) { why = 'bound'; break; }
					await sleep(pollMs);
				}
				// No await from the read above to the abort: nothing can start PHP in between (and the drain refuses new runs).
				const c = counts();
				log({ m: 'evict-abort', why, waitedMs: now() - t0, pending: c.pending | 0, running: c.running | 0, drop: !!drop });
				since = null; // the reset object of the SAME isolate serves again (module state outlives the abort)
				if (drop) drop();
				abort(EVICT_ABORT_REASON);
			})();
		},
	};
}

/** The answer to a page request that arrives while the object drains: retryable, never cached, before any write. */
export function drainRefusal() {
	return new Response('evicting: try again', { status: 503, headers: { 'retry-after': '1', 'cache-control': 'private, no-store', 'x-pf-evicting': '1' } });
}
