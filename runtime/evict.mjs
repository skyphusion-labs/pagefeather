// #3294 (Part of #1572): the operator /_evict, as one decision.
//
// ctx.abort() resets the OBJECT, not the isolate: the next request runs in the same isolate, with the same module state and the
// same PHP runtime (fdprobe1112e, 2026-11-12; teststrummer, 2026-12-19). So /_evict KEEPS the runtime. It used to drop it first
// (#279), and a dropped runtime's WebAssembly.Memory stays resident until a major GC that does not come in time (#598,
// 2026-11-20: no strong reference is left; a quiet isolate kept it 191 s and more). The next boot then grew a second memory
// beside it, and the first PHP page after the evict hit the isolate memory limit (82.8 to 91.1 MiB retired, #3294). The limit is
// per isolate on every plan (128 MiB on Free and Paid), so this was not a Free-only defect.
//   - a NEW build: the object comes back on the new version, which is a new isolate; the old runtime goes with the old isolate.
//   - the SAME build: the kept runtime is already the current code. The cron version abort (index.js alarm) keeps it the same way.
// A reset under a live PHP run (a request or a cron leg holding the PHP lock) is refused with 409: the run's I/O is refused after
// the reset ("Cannot perform I/O on behalf of a different Durable Object"), it holds the isolate's PHP lock until the stuck-run
// bound (60 s), and the next request sheds a 503 (#3294, on2 and on3). The caller tries again (deploy/wfp/lib.sh wait_build).
// x-pf-evict-drop: 1 (operator only, like every /_* path) keeps the old drop, for the probes that want a fresh runtime on the
// same build (tests/wfp/admin-speed.py, heap-owners.py, plugin-memory.py): the dropped memory can then stay beside the next boot
// (#598), so it is for throwaway measurement only, never the deploy path.
// The abort runs EVICT_ABORT_DELAY_MS after the answer: an abort in the same turn reached the front Worker before the answer,
// which then threw (500, error code 1101) although the evict took effect.

export const EVICT_ABORT_DELAY_MS = 250;
export const EVICT_ABORT_REASON = 'evict for a new build (issue #35)';

/**
 * abortable: typeof ctx.abort === 'function'; pending: object requests queued or running PHP (phpPending); running: PHP runs
 * executing now (the retirer's count, cron legs included); drop: the x-pf-evict-drop opt-in. Returns { status, body, abort, drop, headers }.
 */
export function evictPlan({ abortable, pending, running, build, drop = false }) {
	if (!abortable) return { status: 501, body: { evicted: false, reason: 'ctx.abort is not available on this compatibility date', build }, abort: false };
	if ((pending | 0) > 0 || (running | 0) > 0) {
		return { status: 409, body: { evicted: false, reason: 'busy: a PHP run holds the lock; try again when it ends', pending: pending | 0, running: running | 0, build }, abort: false, headers: { 'retry-after': '1' } };
	}
	return { status: 200, body: { evicting: true, runtime: drop ? 'dropped' : 'kept', build }, abort: true, drop: !!drop };
}

/** Schedule the reset after the answer has gone (waitUntil keeps the timer alive). */
export function scheduleAbort(waitUntil, abort, delayMs = EVICT_ABORT_DELAY_MS) {
	waitUntil(new Promise((ok) => setTimeout(ok, delayMs)).then(() => abort(EVICT_ABORT_REASON)));
}
