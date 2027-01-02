// One PHP memory owner per JS isolate on the experimental b-dosql reader path.
// If ownership cannot be proved after an abort, readers fall back and the
// primary runs in the same recovery mode it used before this gate existed.
export const ISOLATE_PHP_SHED = Symbol('isolate-php-shed');
export function createIsolatePhpGate({ weakRef = value => new WeakRef(value), log = () => {} } = {}) {
	let ownerRef = null;
	let retireRef = null;
	let ownerIdentity = null;
	let ownerReader = false;
	let active = false;
	let holderReader = false; // current lease or reservation, independent of the idle memory owner
	let leaseOwner = null;
	let leaseIdentity = null; // the active run's object, even if its memory owner becomes unsafe
	let reservationOwner = null;
	let reservationIdentity = null;
	let failed = false;
	let generation = 0;
	const waiters = [];
	let sequence = 0;
	const reportedPreflight = new Set();

	function report(event, details = {}) {
		try { log({ event, ...details }); } catch { /* logging cannot stop recovery */ }
	}
	function pump() {
		if (failed) {
			for (let i = waiters.length - 1; i >= 0; i--) {
				if (waiters[i].reader) waiters.splice(i, 1)[0].finish('unsafe');
			}
		}
		if (active || !waiters.length) return;
		let best = 0;
		for (let i = 1; i < waiters.length; i++) {
			if (waiters[i].priority && !waiters[best].priority) best = i;
			else if (waiters[i].priority === waiters[best].priority && waiters[i].sequence < waiters[best].sequence) best = i;
		}
		const [next] = waiters.splice(best, 1);
		active = true; // reserve before waking the caller
		holderReader = next.reader;
		reservationOwner = next.owner;
		reservationIdentity = next.identity;
		next.finish({ generation });
	}
	function unsafe(reason, fenceActive = false) {
		// An unproved transfer can recover only by replacing the isolate. Keep
		// readers off until then; the primary may use its pre-gate recovery path.
		failed = true;
		ownerRef = null;
		retireRef = null;
		ownerIdentity = null;
		ownerReader = false;
		if (fenceActive) {
			generation++;
			active = false;
			holderReader = false;
			leaseOwner = null;
			leaseIdentity = null;
			reservationOwner = null;
			reservationIdentity = null;
		}
		report('unsafe-primary-recovery', { reason, fenced: fenceActive });
		pump();
	}
	function cancelReplacedWaiters(owner, identity) {
		let cancelled = false;
		for (let i = waiters.length - 1; i >= 0; i--) {
			if (waiters[i].identity === identity && waiters[i].owner !== owner) {
				waiters.splice(i, 1)[0].finish('replaced');
				cancelled = true;
			}
		}
		return cancelled;
	}
	function replaced(owner, identity) {
		if (identity == null) return false;
		const cancelled = cancelReplacedWaiters(owner, identity);
		if (reservationIdentity === identity && reservationOwner && reservationOwner !== owner) {
			unsafe('same-object-replaced-during-admission', true);
			return true;
		}
		if (leaseIdentity === identity && leaseOwner && leaseOwner !== owner) {
			unsafe('same-object-replaced', true);
			return true;
		}
		if (ownerIdentity !== identity) return cancelled;
		const prior = ownerRef?.deref();
		if (prior === owner) return cancelled;
		// Idle Durable Objects can be reconstructed in the same isolate. No
		// lease or reservation belonging to this object is being displaced. The boot ledger will
		// still refuse a reader if the old heap has no proven spare.
		ownerRef = null;
		retireRef = null;
		ownerIdentity = null;
		ownerReader = false;
		report('idle-object-replaced');
		return true;
	}
	function release(owner, token) {
		if (!active || leaseOwner !== owner || generation !== token) return false;
		leaseOwner = null;
		leaseIdentity = null;
		active = false;
		holderReader = false;
		reservationOwner = null;
		reservationIdentity = null;
		generation++;
		pump();
		return true;
	}

	return {
		register(owner, identity) {
			if (!owner || typeof owner !== 'object' || identity == null) return false;
			return replaced(owner, identity);
		},
		forceRelease(owner, reason = 'forced-release') {
			// Also cancel a queued run that was ended before it got the gate.
			for (let i = waiters.length - 1; i >= 0; i--) {
				if (waiters[i].owner === owner) waiters.splice(i, 1)[0].finish('forced');
			}
			if (leaseOwner !== owner && reservationOwner !== owner) return false;
			unsafe(reason, true);
			return true;
		},
		clearOwner(owner, reason = 'boot-refused') {
			// A reader that could not boot owns no PHP memory to transfer. Keep
			// its current lease until the enclosing PHP turn releases it.
			if (!ownerReader || ownerRef?.deref() !== owner || leaseOwner !== owner) return false;
			ownerRef = null;
			retireRef = null;
			ownerIdentity = null;
			ownerReader = false;
			report('reader-owner-cleared', { reason });
			return true;
		},
		canReaderEnter(owner) {
			return this.readerRefusalReason(owner) === null;
		},
		readerRefusalReason(owner) {
			let reason = null;
			if (failed) reason = 'unsafe';
			else if (active && leaseOwner !== owner && reservationOwner !== owner) reason = 'active-other';
			const prior = ownerRef?.deref();
			// A collected idle owner owns no PHP turn. The boot ledger decides
			// whether any memory survived it before allocating another reader.
			if (!reason && prior && prior !== owner && !ownerReader) reason = 'warm-primary';
			if (reason && !reportedPreflight.has(reason)) {
				reportedPreflight.add(reason);
				report('reader-preflight-refused', { reason });
			}
			return reason;
		},
		leaseToken(owner) {
			return active && leaseOwner === owner ? generation : null;
		},
		async enter(owner, retire, { identity = null, reader = false, waitMs = 0, priority = false, signal = null } = {}) {
			if (!owner || typeof owner !== 'object' || typeof retire !== 'function' || signal?.aborted) return null;
			const deadline = Date.now() + (Number.isFinite(waitMs) ? Math.max(0, Math.min(waitMs, 30000)) : 0);
			replaced(owner, identity);
			if (failed && reader) return null;
			if (active) {
				if (!Number.isFinite(waitMs) || waitMs <= 0) return null;
				const admitted = await new Promise(resolve => {
					let done = false;
					const waiter = { owner, identity, reader, priority: priority === true, sequence: ++sequence, timer: null,
						finish(value) {
							if (done) return;
							done = true;
							clearTimeout(waiter.timer);
							signal?.removeEventListener('abort', onAbort);
							resolve(value);
						} };
					const remove = (reason) => {
						const index = waiters.indexOf(waiter);
						if (index < 0) return;
						waiters.splice(index, 1);
						waiter.finish(reason);
					};
					const onAbort = () => remove('aborted');
					waiter.timer = setTimeout(() => remove('timeout'), Math.min(waitMs, 30000));
					waiters.push(waiter);
					signal?.addEventListener('abort', onAbort, { once: true });
				});
				if (admitted === 'timeout') {
					// A dead reader must not leave the primary permanently unavailable.
					// A live but very slow reader is fenced only after the full wait.
					if (reader || signal?.aborted || !active || !holderReader) return null;
					unsafe('primary-waited-for-reader', true);
					if (active) return null; // another primary already took the place
					active = true;
					holderReader = false;
					reservationOwner = owner;
					reservationIdentity = identity;
				} else if (!admitted || typeof admitted !== 'object') {
					return null;
				} else if (admitted.generation !== generation) {
					// A reset can replace a reserved waiter before its microtask runs.
					return null;
				}
			} else {
				active = true;
				holderReader = reader;
				reservationOwner = owner;
				reservationIdentity = identity;
			}
			const token = generation;
			let granted = false;
			try {
				if (failed && reader) return null;
				const prior = ownerRef?.deref();
				if (ownerRef && !prior) {
					ownerRef = null;
					retireRef = null;
					ownerIdentity = null;
					ownerReader = false;
					report('collected-owner-cleared');
				}
				if (!failed && prior && prior !== owner) {
					// Keep the primary warm. A reader can fall back without moving PHP.
					if (reader && !ownerReader) return null;
					const priorRetire = retireRef?.deref();
					if (!priorRetire) unsafe('retire-callback-collected');
					else {
						let transferred;
						while (!failed) {
							try { transferred = await priorRetire(); }
							catch { unsafe('retire-threw'); }
							if (generation !== token || signal?.aborted) return null;
							if (failed || transferred !== 'busy') break;
							if (reader) return null;
							const remaining = deadline - Date.now();
							if (remaining <= 0) { unsafe('primary-retire-still-busy'); break; }
							await new Promise(resolve => setTimeout(resolve, Math.min(100, remaining)));
							if (generation !== token || signal?.aborted) return null;
						}
						if (!failed && transferred !== true) unsafe('retire-unverified');
					}
				}
				if (failed && reader) return null;
				if (generation !== token) return null;
				ownerRef = weakRef(owner);
				retireRef = weakRef(retire);
				ownerIdentity = identity;
				ownerReader = reader;
				leaseOwner = owner;
				leaseIdentity = identity;
				holderReader = reader;
				reservationOwner = null;
				reservationIdentity = null;
				granted = true;
				let released = false;
				return () => {
					if (released) return;
					released = true;
					release(owner, token);
				};
			} finally {
				if (!granted && generation === token) {
					active = false;
					holderReader = false;
					reservationOwner = null;
					reservationIdentity = null;
					pump();
				}
			}
		},
		assertOwner(owner) {
			return active && leaseOwner === owner;
		},
		fail(owner, reason = 'boot-failed', { token, fence = true } = {}) {
			if (token == null || token !== generation || (leaseOwner !== owner && reservationOwner !== owner)) return false;
			if (!fence && leaseOwner !== owner) return false;
			unsafe(reason, fence);
			return true;
		},
		get failed() { return failed; },
	};
}
