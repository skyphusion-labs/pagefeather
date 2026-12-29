// The one-at-a-time PHP lock of an isolate (#296 step 1.1). index.js withPhp runs every PHP run through it.
//
// One PHP runtime per isolate, and PHP is not re-entrant, so runs go one at a time.
// Equal priority stays arrival order. A higher priority is granted before an earlier
// lower one that is still waiting (#962). A run that has started is never stopped.
// Before this, a waiter that had WAITED LOCK_STALE_MS (60 s) took the lock as stale, dropped the runtime
// and booted a new one, while the run ahead was still executing and holding its heap. Under concurrent
// checkout on approach A that is the normal case, not a stuck one: Cloudflare keeps sending requests to
// an isolate whose run is waiting on MySQL, the queue grows, a waiter passes 60 s, a second heap boots
// beside the live one, the isolate passes its memory limit, and every request queued on it dies
// (measured 2026-11-15, #296 step 0: 80 exceededMemory with CPU p50 0.22 ms and wall p50 51 s).
//
// Now:
//   stale  only when the run AHEAD has itself been executing staleMs: the stuck case the rule was for
//          (a Free-tier CPU kill can leave a run that never ends; measured 2026-11-04). A long queue of
//          healthy runs never boots a second runtime.
//   shed   a waiter with shedMs > 0 that has waited shedMs answers PHP_SHED at once instead of waiting
//          on (at: wait, by its timer), or when its turn comes past the bound (at: grant: a PHP run that
//          does not yield lets no timer fire): the caller sends a fast 503 with Retry-After. Its place in the order passes on: the
//          waiter behind it still waits for the run ahead, so two runs never overlap.
//   log    { event: queued | granted | shed | stale | released, depth, waitMs, headMs }: queued when a run arrives
//          behind another, granted when it waited 1 s or more, and every shed and stale. An
//          uncontended run logs nothing. released (#1101: ranMs, outcome ok or threw) ends every contended run, and
//          any run that ran GRANT_LOG_MS or more, so a load run can show that every grant ended.
//   #1060  (measured on cf759hl, 2026-11-20: a head ran 60 s, the stale waiter booted a second runtime beside the live
//          one, and the isolate died of memory with every queued request). With stallMs, a head is stale only when it
//          has ALSO made no progress (progress(): index.js calls it on every PHP bridge message) for stallMs: a slow run
//          that is still working is never stale. staleAction per run: take (the old takeover, onStale), shed (the
//          request paths: the waiter answers PHP_SHED, why stuck, a retryable 503), or wait (background runs: keep
//          waiting for the head). index.js never TAKES OVER the lock for a waiter (a second runtime beside a LIVE one is a certain reset).
//          #1571 REVERSES the old "never end a stuck head": a head that is stuck (no bridge message and no outbound call in flight for stallMs, and
//          staleMs old) is ENDED by index.js abandonRun (onStuck): fenced, its frame undone, its runtime dropped, the lock freed with forceRelease.
//          A slow run that is WORKING (an outbound call in flight is progress until its own timeout) is never ended (tests/stale-lock-e2e.sh).
// Pure and clock-injected, so tests/php-lock.test.mjs drives it on a fake clock.

export const PHP_SHED = Symbol('php-shed');
const TICK_MS = 1000;
const GRANT_LOG_MS = 1000;
// #1116: a grant whose continuation has not started within this is abandoned (the slot freed, the next waiter pumped).
// The cross-context hop that runs a granted continuation on workerd measures milliseconds.
export const GRANT_START_MS = 5000;
// #1359: a run whose caller left is ended this long after the abort, inside the 30 s that waitUntil gives it. A next
// arrival does it CANCEL_SLACK_MS later when that timer did not fire.
export const CANCEL_END_MS = 25000;
const CANCEL_SLACK_MS = 5000;
// #4913: a claim (claimHead) older than this was abandoned with its request, and the head can be claimed again.
export const CLAIM_EXPIRY_MS = 10000;

// deliverGrant (tests): how a grant reaches its waiter; a test drops one to model a continuation that never runs.
export function createPhpLock({ staleMs = 60000, stallMs = null, staleAction: defaultStaleAction = 'take', now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, log = () => {}, deliverGrant = (go) => go(), cancelMs = CANCEL_END_MS } = {}) {
	let lastProgress = null; // #1060: the head's last bridge message (or its start)
	let waiting = 0;
	let running = 0;
	let blocking = 0; // runs that still own the queue. A stale takeover clears the stuck run.
	let headSince = null; // when the newest executing run started; null when none executes
	let headState = null;
	let seq = 0;
	const waiters = []; // { seq, priority, go, state }
	let reservedFor = null; // #1116: the waiter granted by pump() whose continuation has not started yet
	let reservedAt = 0;
	const headMs = () => (headSince === null ? 0 : now() - headSince);
	// #1060: the head counts as stale only past staleMs AND, with stallMs, with no progress for stallMs.
	const headStale = () => headSince !== null && headMs() >= staleMs && (stallMs === null || lastProgress === null || now() - lastProgress >= stallMs);

	function bestIndex() {
		let best = 0;
		for (let i = 1; i < waiters.length; i++) {
			const a = waiters[i];
			const b = waiters[best];
			if (a.priority > b.priority || (a.priority === b.priority && a.seq < b.seq)) best = i;
		}
		return best;
	}
	function pump() {
		if (blocking > 0 || waiters.length === 0) return;
		const item = waiters.splice(bestIndex(), 1)[0];
		// #1101: the grant takes the slot HERE, synchronously. The waiter's continuation runs later (on workerd, through its
		// own request context when the grant came from another), and before this an arrival in that gap saw blocking 0 and a
		// non-empty queue and pumped a SECOND waiter: two runs at once (cf759hx arm 3, granted 1 ms apart, one hung).
		item.reserved = true;
		blocking++;
		reservedFor = item;
		reservedAt = now();
		deliverGrant(item.go);
	}
	// #1116 review: a reserved grant whose continuation never started (dropped cross-context, or its request cancelled) is
	// abandoned past GRANT_START_MS, so a ghost never keeps the slot. Called from every waiter's tick and every arrival.
	function reap() {
		if (headState && headState.cancelledAt !== undefined && now() - headState.cancelledAt >= cancelMs + CANCEL_SLACK_MS) headState.end(); // #1359
		if (!reservedFor || now() - reservedAt < GRANT_START_MS) return;
		const g = reservedFor;
		reservedFor = null;
		g.reserved = false;
		g.abandoned = true;
		blocking = Math.max(0, blocking - 1);
		log({ event: 'grant-abandoned', waitMs: now() - reservedAt, depth: waiting + running });
		pump();
	}
	// END the head (see forceRelease below).
	function release(state, info) {
		state.superseded = true;
		blocking = Math.max(0, blocking - 1);
		log({ event: 'stuck-released', headMs: headMs(), sinceProgressMs: lastProgress === null ? null : now() - lastProgress, ...info });
		headState = null;
		headSince = null;
		lastProgress = null;
		pump();
		return true;
	}
	function forceRelease(info = {}) {
		if (headSince === null || headState === null || headState.claim) return false; // #4913: the claimer frees it
		return release(headState, info);
	}
	// #4913: one caller ends the head. The head keeps the lock, also if it settles, until that caller's release. null when
	// there is no head or another caller is ending it. The release frees that head only, once.
	function claimHead() {
		const state = headState;
		if (headSince === null || state === null || (state.claim && now() - state.claim.at < CLAIM_EXPIRY_MS)) return null;
		const claim = { at: now() };
		state.claim = claim;
		state.superseded = true;
		return (info = {}) => (headState === state && state.claim === claim ? release(state, info) : false);
	}
	function drop(item) {
		const i = waiters.indexOf(item);
		if (i >= 0) waiters.splice(i, 1);
	}

	// Resolves 'turn' when prev settles, 'stale' when the run ahead has executed staleMs, 'shed' at shedMs, and 'gone'
	// when signal aborts (#721: the caller disconnected; it needs enable_request_signal).
	function waitTurn(prev, t0, shedMs, signal, staleAction) {
		return new Promise((resolve) => {
			let timer = null;
			let done = false;
			const onAbort = () => finish('gone');
			const finish = (why) => {
				if (done) return;
				done = true;
				if (timer !== null) clearTimer(timer);
				if (signal) signal.removeEventListener('abort', onAbort);
				resolve(why);
			};
			if (signal) signal.addEventListener('abort', onAbort, { once: true });
			prev.then(() => finish('turn'), () => finish('turn'));
			const check = () => {
				timer = null;
				if (done) return;
				reap(); // #1116
				// #708 review 1: SHED first. A waiter past its bound never runs, even if the head has also run past the stale
				// time: with the default start-by (60 s) equal to LOCK_STALE_MS, both can fall due at the one check.
				if (shedMs > 0 && now() - t0 >= shedMs) return finish('shed');
				if (staleAction !== 'wait' && headStale()) return finish('stale');
				let next = TICK_MS;
				if (shedMs > 0) next = Math.min(next, Math.max(1, t0 + shedMs - now()));
				if (headSince !== null && staleAction !== 'wait') next = Math.min(next, Math.max(1, headSince + staleMs - now()));
				timer = setTimer(check, next);
			};
			// The first check after the promise settles in the same tick would be wasted: wait one tick.
			timer = setTimer(check, Math.min(TICK_MS, shedMs > 0 ? shedMs : TICK_MS));
		});
	}

	return {
		/** bd1201 (#1571): the bounds can be set after creation (index.js reads PHP_LOCK_STALE_MS and PHP_LOCK_STALL_MS from the env). */
		configure({ staleMs: s, stallMs: m } = {}) {
			if (Number.isFinite(s) && s > 0) staleMs = s;
			if (m === null || (Number.isFinite(m) && m > 0)) stallMs = m;
		},
		/**
		 * bd1201 (#1571): END the head. The caller (index.js abandonRun) has already fenced the run and cleaned up; this frees
		 * the lock: the head no longer owns the queue (superseded, so its own end does not decrement again) and the next waiter
		 * is granted. false when there is no head. The ended run is still counted as running until its promise settles.
		 */
		forceRelease,
		claimHead,
		get waiting() { return waiting; },
		get running() { return running; },
		/** #1060: the running PHP run made progress (a bridge message): it is slow, not stuck. */
		progress() { if (headSince !== null) lastProgress = now(); },
		// run(fn, { shedMs, onStale, tag, priority }): fn's result, or PHP_SHED. onStale runs before fn when the lock was
		// taken as stale (index.js drops the runtime there). tag (#708) is added to this run's log lines (the
		// correlation id of the forwarded request), so a queued, granted or shed line names its request.
		// shedWhy (#715 review2 8) names the bound on a shed line: start-by, or the operator's queue-shed.
		// recheck (#715 review3 5): an async start-by check at a contended grant (the clock may be stale there,
		// start-by.mjs recheckStartBy). { late: true } sheds before any grant line: at: clock, why: start-by.
		// signal (#721): the caller's request.signal. A waiter whose caller disconnected sheds (why: disconnect) and never
		// runs: on arrival, while it waits, or at its grant. A run that has started is never stopped by it.
		// priority (#962): higher runs before an earlier lower waiter. Default 0 is arrival order.
		run(fn, { shedMs = 0, onStale = () => {}, onStuck = null, tag = null, shedWhy = null, recheck = null, signal = null, priority = 0, ctx = null, endOnCancel = false, staleAction = defaultStaleAction } = {}) {
			const lg = tag ? (e) => log({ ...e, ...tag }) : log;
			if (signal && signal.aborted) {
				// Gone before it queued: it takes no place in the order.
				lg({ event: 'shed', at: 'arrive', waitMs: 0, depth: waiting + running, headMs: headMs(), why: 'disconnect' });
				return Promise.resolve(PHP_SHED);
			}
			const t0 = now();
			const state = { superseded: false };
			reap(); // #1116: an arrival frees a ghost grant first
			const contended = blocking > 0 || waiters.length > 0;
			if (contended) lg({ event: 'queued', depth: waiting + running, headMs: headMs() });
			waiting++;
			let go;
			const granted = new Promise((r) => { go = r; });
			const item = { seq: seq++, priority, go, state };
			waiters.push(item);
			// #1359: endOnCancel is for a caller whose invocation the platform cancels when its client leaves. Its abort listener
			// is code that still runs then. A waiter leaves the queue (or gives its grant back) here, in this call: its
			// continuation may never run. A run gets cancelMs to end itself and is then ended (onStuck).
			let endTimer = null;
			let unwatch = () => {};
			state.end = async () => {
				if (state.ending || headState !== state) return;
				state.ending = true;
				try { if (onStuck) await onStuck({ why: 'cancelled', headMs: headMs() }); } catch { /* the lock is freed below */ }
				if (headState === state) forceRelease({ why: 'cancelled' });
			};
			const onCallerGone = () => {
				if (state.running) {
					if (state.superseded) return;
					state.cancelledAt = now();
					lg({ event: 'holder-cancelled', depth: waiting + running, headMs: headMs() });
					endTimer = setTimer(state.end, cancelMs);
					return;
				}
				if (item.started) return;
				item.left = true;
				if (waiters.includes(item)) drop(item);
				else if (item.reserved) {
					item.reserved = false;
					blocking--;
					if (reservedFor === item) reservedFor = null;
				}
				waiting--;
				lg({ event: 'shed', at: 'wait', waitMs: now() - t0, depth: waiting + running, headMs: headMs(), why: 'disconnect' });
				pump();
			};
			if (signal && endOnCancel) {
				signal.addEventListener('abort', onCallerGone, { once: true });
				unwatch = () => {
					signal.removeEventListener('abort', onCallerGone);
					if (endTimer !== null) clearTimer(endTimer);
				};
			}
			if (blocking === 0) pump();
			const took = !waiters.includes(item);
			return keepRunAlive(ctx, (async () => { // #1359
				let why = took ? 'turn' : await waitTurn(granted, t0, shedMs, signal, staleAction);
				if (item.left) return PHP_SHED; // #1359: it left the queue and was counted out when its caller left
				item.started = true;
				waiting--;
				if (reservedFor === item) reservedFor = null; // #1116: this grant started in time
				// #1116: this grant was abandoned before the continuation ran; the slot is gone (someone else may hold it).
				if (item.abandoned) {
					unwatch();
					lg({ event: 'shed', at: 'grant', waitMs: now() - t0, depth: waiting + running, headMs: headMs(), why: 'grant-lost' });
					return PHP_SHED;
				}
				const waitMs = now() - t0;
				// #1060: a stale head on a shed path: answer at once, never take over (a second runtime beside a live one).
				if (why === 'stale' && staleAction === 'shed' && waiters.includes(item)) {
					drop(item);
					unwatch();
					lg({ event: 'shed', at: 'stale', waitMs, depth: waiting + running, headMs: headMs(), why: 'stuck', sinceProgressMs: lastProgress === null ? null : now() - lastProgress });
					// bd1201 (#1571): a head with no progress for stallMs (and staleMs old) is ENDED, not only shed around: onStuck fences
					// it and calls forceRelease, so the next request runs on a fresh runtime instead of finding the lock taken for minutes.
					// #4913: only while the head is still the stale one. It can have ended, and the next one started, since the timer.
					if (onStuck && headStale()) { try { await onStuck({ headMs: headMs(), sinceProgressMs: lastProgress === null ? null : now() - lastProgress }); } catch { /* the shed answer goes out either way */ } }
					return PHP_SHED;
				}
				// Still in the queue: the timer shed, or the caller left, before a grant.
				if ((why === 'shed' || why === 'gone') && waiters.includes(item)) {
					drop(item);
					unwatch();
					const whyShed = why === 'gone' ? 'disconnect' : shedWhy;
					lg({ event: 'shed', at: 'wait', waitMs, depth: waiting + running, headMs: headMs(), ...(whyShed ? { why: whyShed } : {}) });
					return PHP_SHED;
				}
				if (waiters.includes(item)) drop(item);
				// Own the slot before any await, so a new arrival cannot start beside this grant. A grant from pump() already
				// took it (#1101); a waiter that goes on without a grant (a stale takeover) takes it now.
				const prevHead = headState;
				if (!item.reserved) blocking++;
				item.reserved = false;
				headState = state;
				// The grant-time check: a run that does not yield lets no waiter timer fire, and when it ends
				// this turn (a microtask) beats the overdue timer. Measured on local workerd (b-do): without
				// this, waits of 2.7 s were granted against a 1 s bound. A waiter over its bound sheds here.
				let at = 'wait';
				// #721: a caller that disconnected while this waited, or is gone at the grant: shed, never run.
				let disconnect = false;
				if (why === 'gone') {
					why = 'shed';
					disconnect = true;
				} else if ((why === 'turn' || why === 'stale') && signal && signal.aborted) {
					at = 'grant';
					why = 'shed';
					disconnect = true;
				}
				// #708 review 1: the stale path too. A waiter taken as stale after its bound would otherwise drop the runtime
				// and RUN fn after its caller was answered; it sheds instead, and never runs.
				if ((why === 'turn' || why === 'stale') && shedMs > 0 && waitMs >= shedMs) {
					at = why === 'stale' ? 'stale' : 'grant';
					why = 'shed';
				}
				let clock = null;
				if (why !== 'shed' && contended && recheck) {
					clock = await recheck();
					// #754: every recheck is logged, granted or shed: its outcome, the clock it saw, and the tick's error text.
					if (clock) lg({ event: 'recheck', late: !!clock.late, clockMs: clock.clockMs, ...(clock.why ? { why: clock.why } : {}), ...(clock.tick ? { tick: clock.tick } : {}), ...(clock.err ? { err: clock.err } : {}) });
					if (clock && clock.late) {
						why = 'shed';
						at = 'clock';
					}
				}
				if (why === 'shed') {
					const whyShed = disconnect ? 'disconnect' : at === 'clock' ? (clock.why || 'start-by') : shedWhy; // #752: tick-failed, disconnect
					lg({ event: 'shed', at, waitMs, depth: waiting + running, headMs: headMs(), ...(whyShed ? { why: whyShed } : {}), ...(at === 'clock' ? { clockMs: clock.clockMs } : {}) });
					unwatch();
					blocking--;
					if (headState === state) headState = null;
					if (blocking === 0) headSince = null;
					pump();
					return PHP_SHED;
				}
				if (why === 'stale') {
					lg({ event: 'stale', waitMs, depth: waiting + running, headMs: headMs() });
					onStale();
					// The stuck run no longer owns the queue. Its end must not decrement again.
					if (prevHead && !prevHead.superseded) {
						prevHead.superseded = true;
						blocking = Math.max(0, blocking - 1);
					}
				} else if (waitMs >= GRANT_LOG_MS) {
					lg({ event: 'granted', waitMs, depth: waiting + running });
				}
				running++;
				state.running = true;
				headSince = now();
				lastProgress = headSince;
				const ranFrom = headSince;
				let outcome = 'threw';
				try {
					const out = await fn();
					outcome = 'ok';
					return out;
				} finally {
					// #1101: every contended (or long) run logs its end, so each queued or granted line has a matching released.
					const ranMs = now() - ranFrom;
					if (contended || ranMs >= GRANT_LOG_MS) lg({ event: 'released', ranMs, outcome, depth: waiting + running - 1 });
					running--;
					state.running = false;
					unwatch(); // #1359: a finished run leaves no listener and no timer
					if (!state.superseded) blocking--;
					if (headState === state && !state.claim) headState = null; // #4913: a claimed head is freed by its claimer
					if (blocking === 0) headSince = null;
					pump();
				}
			})());
		},
	};
}

// The shed bound of a path. PHP_QUEUE_SHED_MS: an integer from 1000 to 120000 (ms), or "off" (never).
// Unset, empty or a bad value: never, on every path. Measured (#296 run 2, 2026-11-15, approach A, VPS
// checkout ladder): a 45 s default lowered completion at 250 concurrent (159 of 215, against 207 of 241
// with no shed), because a shed cart step aborts the purchase and some shed waits would have finished.
// The stale rule alone removed the memory cascade (0 stale events). The shed stays for operators who
// prefer a fast 503 to a long wait. The path argument stays so a path default can return if measured.
// eslint-disable-next-line no-unused-vars
export function shedMsFor(env, _inObject) {
	const def = 0;
	const raw = env ? env.PHP_QUEUE_SHED_MS : undefined;
	if (raw === undefined || raw === null || String(raw).trim() === '') return { ms: def, source: 'default' };
	const s = String(raw).trim();
	if (s === 'off') return { ms: 0, source: 'PHP_QUEUE_SHED_MS' };
	const n = /^[0-9]+$/.test(s) ? Number(s) : NaN;
	if (n >= 1000 && n <= 120000) return { ms: n, source: 'PHP_QUEUE_SHED_MS' };
	return { ms: def, source: 'default', refused: 'PHP_QUEUE_SHED_MS must be an integer from 1000 to 120000, or off, not ' + JSON.stringify(s) };
}

// #1359: the platform cancels a Worker request soon after its client leaves. A run cancelled while it had this lock never
// reached its finally, so the lock was never freed. waitUntil on the run keeps its context alive (at most 30 s more, the platform's
// limit), so the run can end and release the lock itself. ctx: the Worker's fetch context (none in a Durable Object, which the
// platform does not cancel this way). Returns run unchanged.
export function keepRunAlive(ctx, run) {
	if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(run.then(() => {}, () => {}));
	return run;
}

// bd1201 (#1571, R1584B-ERNST note 5, the lead's ruling): an outbound call in flight is progress, but only for CAP: WordPress's longest core timeout
// (download_url, 300 s), whatever timeout PHP asked for. Past it the call counts as no progress, so a hung call cannot hold the lock for a plugin's
// whole timeout. Returns stop(): call it when the call settles.
export const OUTBOUND_PROGRESS_CAP_MS = 300000;
export function progressWhileInFlight(progress, { capMs = OUTBOUND_PROGRESS_CAP_MS, everyMs = 1000, now = Date.now, setIv = setInterval, clearIv = clearInterval } = {}) {
	const t0 = now();
	const id = setIv(() => { if (now() - t0 < capMs) progress(); }, everyMs);
	return () => clearIv(id);
}
