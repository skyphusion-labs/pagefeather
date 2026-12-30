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
 * #5027: after a PHP call resolved, commit (fatal: roll back) the transaction the drop-in opened because autocommit was
 * off. php-wasm resolves only after PHP's request shutdown, so no statement of that call can follow. A call that threw is
 * not settled: the connection closes and the database rolls back. null, {rolledBack} or {failed, unknown, error, errno}.
 */
export async function settleDbRun(dbHandler, fatal = false) {
	return dbHandler && typeof dbHandler.settle === 'function' ? dbHandler.settle(fatal) : null;
}

export async function withDbRun(dbHandler, fn) {
	if (!dbHandler) return fn();
	const mine = generationOf(dbHandler) + 1;
	generations.set(dbHandler, mine);
	dbHandler.reset();
	try {
		const out = await fn();
		// #5027: for the runs that did not settle themselves. An ended run commits nothing.
		if (generationOf(dbHandler) === mine) await settleDbRun(dbHandler);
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
