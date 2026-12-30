// Approach A's MySQL connection lives exactly ONE PHP run (#1087).
// mysql-bridge.js keeps one module-level connection per isolate, and a Worker socket belongs to the I/O context that
// opened it: another context (a later alarm leg, another request, another Durable Object in the same isolate) that
// touches it throws "Cannot perform I/O on behalf of a different Durable Object". Measured on cf759hx (A_CRON=1): the
// cron object's alarm path neither reset nor ended the connection, so a leg reused an earlier leg's socket. Each leg's
// open socket also kept its invocation alive about 59 s, and after an order, every leg threw 16 such errors.
// withDbRun is called inside the PHP lock (index.js withPhp): it drops any connection another context left, runs fn,
// and ends the connection (awaited) before the lock is released. PHP runs are serialized per isolate, so no two
// contexts can hold the socket at once. No database handler (b-dosql): fn runs unchanged.
// #1359: which run a handler serves. A run that was ended (endDbRun) or followed by a newer one owns nothing.
const generations = new WeakMap();
const generationOf = (h) => generations.get(h) || 0;

/** The run that used dbHandler was ended while it may still be in a query: destroy its connection, and fence its handle. */
export function endDbRun(dbHandler) {
	if (!dbHandler) return;
	generations.set(dbHandler, generationOf(dbHandler) + 1);
	try {
		if (typeof dbHandler.abandon === 'function') dbHandler.abandon();
	} catch {
		// the connection is another context's and cannot be closed from here: it is forgotten all the same
	}
}

/** dbHandler for one run's own statements: after that run (from its first statement on), a statement is refused, not sent. */
export function runBound(dbHandler) {
	if (!dbHandler) return dbHandler;
	let mine = null;
	return {
		...dbHandler,
		query(env, m) {
			if (mine === null) mine = generationOf(dbHandler);
			if (mine !== generationOf(dbHandler)) return Promise.resolve({ ok: false, error: 'mysql: this PHP run was ended', errno: 2013 });
			return dbHandler.query(env, m);
		},
	};
}

/**
 * #5027: the settle handle of the run that is running now. Take it inside the PHP lock, at the start of the run.
 * handle(failed) commits (failed: rolls back) the transaction the drop-in opened because autocommit was off. php-wasm
 * resolves only after PHP's request shutdown, so no statement of that call can follow. A call that threw and is not
 * settled rolls back: the connection closes. A call after the run was ended, or after another run started, sends
 * nothing and throws as an ended run does (runEnded): the open transaction is the next run's.
 * Returns null, {rolledBack} or {failed, unknown, error, errno}. After a rollback or a failed COMMIT onDiscard runs, and
 * its result is `dropped`.
 */
export function runSettle(dbHandler, onDiscard) {
	const mine = generationOf(dbHandler);
	return async (failed = false) => {
		if (!dbHandler || typeof dbHandler.settle !== 'function') return null;
		const stopEnded = () => {
			if (mine === generationOf(dbHandler)) return;
			console.log(JSON.stringify({ m: 'db-settle-ended-run', failed }));
			// The shape of pure.mjs RunEnded. This file imports nothing: tests load it on its own.
			throw Object.assign(new Error('this PHP run was ended: nothing is committed or rolled back for it'), { runEnded: true });
		};
		stopEnded();
		const out = await dbHandler.settle(failed);
		stopEnded(); // the run can end during the wait: onDiscard would touch the next run's state
		return out && (out.rolledBack || out.failed) ? { ...out, dropped: onDiscard?.() } : out;
	};
}

/**
 * Whether a PHP call failed, so its transaction is rolled back. run: the answer of handler.request or php.run, or what
 * was thrown. A plugin's own exit(n) is a normal end. 255 is a fatal error. The engine ends an allocation it was refused
 * with exit status 1 and "Out of memory" on stderr (refused: the growth the loader noted). A throw with no exit status is
 * a crash.
 */
export function phpRunFailed(run, refused = 0) {
	const r = run?.response ?? run;
	const exit = r?.exitCode;
	if (typeof exit !== 'number') return true;
	if (exit === 0) return false;
	return exit === 255 || refused > 0 || /(^|\n)Out of memory\n/.test(String(r.errors ?? ''));
}

export async function withDbRun(dbHandler, fn) {
	if (!dbHandler) return fn();
	const mine = generationOf(dbHandler) + 1;
	generations.set(dbHandler, mine);
	dbHandler.reset();
	try {
		const out = await fn();
		// #5027: for the runs that did not settle themselves. An ended run commits nothing. A failed COMMIT is not a success.
		if (generationOf(dbHandler) === mine) {
			const settled = await runSettle(dbHandler)();
			if (settled && settled.failed) throw new Error('the last database COMMIT failed: ' + String(settled.error).slice(0, 200));
		}
		return out;
	} finally {
		try {
			// #1359: the late end of an ended run must not close the connection of the run that followed it.
			if (generationOf(dbHandler) === mine) await dbHandler.end();
		} catch {
			// a close that fails leaves nothing to reuse: end() cleared the references first
		}
	}
}
