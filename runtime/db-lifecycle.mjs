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
const closers = new WeakMap(); // handler -> Map(run generation -> the second close of that ended run's connection)
export const CLOSERS_MAX = 4;
const tracked = new WeakMap(); // handler -> the counts of the operator run that holds it (#4412)

/** The run that used dbHandler was ended while it may still be in a query: destroy its connection, and fence its handle. */
export function endDbRun(dbHandler) {
	if (!dbHandler) return;
	const ended = generationOf(dbHandler);
	generations.set(dbHandler, ended + 1);
	// #4412: an operator run that is ended says how far it got. Here, not at a refused statement: an ended run may never
	// send one. Only fixed words and counts: no SQL, argument or error text.
	const t = tracked.get(dbHandler);
	if (t && t.generation === ended) {
		tracked.delete(dbHandler);
		console.log(JSON.stringify({ '@event': 'db-run-ended', m: 'db-run-ended', caller: t.caller, statements: t.statements, total: t.total, queries: t.queries }));
	}
	try {
		const again = typeof dbHandler.abandon === 'function' ? dbHandler.abandon() : undefined;
		if (typeof again === 'function') {
			if (!closers.has(dbHandler)) closers.set(dbHandler, new Map());
			const waiting = closers.get(dbHandler);
			waiting.set(ended, again);
			// A run that never settles would keep its connection object for the life of the isolate. Past the cap the oldest
			// entry is dropped: it loses only the second close.
			if (waiting.size > CLOSERS_MAX) waiting.delete(waiting.keys().next().value);
		}
	} catch {
		// the connection is another context's and cannot be closed from here: it is forgotten all the same
	}
}

/**
 * dbHandler for one run's own statements: make it inside the run. After that run, a statement is refused, not sent.
 * With a caller name (an operator run), an ended run logs one line: queries answered, and the statements the caller
 * reported with progress(done, total), null when it reported none.
 */
export function runBound(dbHandler, caller) {
	if (!dbHandler) return dbHandler;
	const mine = generationOf(dbHandler);
	const counts = caller ? { generation: mine, caller, statements: null, total: null, queries: 0 } : null;
	if (counts) tracked.set(dbHandler, counts);
	return {
		...dbHandler,
		async query(env, m) {
			if (mine !== generationOf(dbHandler)) return { ok: false, error: 'mysql: this PHP run was ended', errno: 2013 };
			const r = await dbHandler.query(env, m);
			if (counts) counts.queries++;
			return r;
		},
		progress(done, total) {
			if (counts) Object.assign(counts, { statements: done, total });
		},
	};
}

/** fn for the lock, for an operator run: the handle is made first, so the run owns it before it sends anything (#4412). */
export function operatorRun(dbHandler, caller, env, op) {
	return () => {
		const db = runBound(dbHandler, caller);
		return op((sql) => db.query(env, { mysql: sql }));
	};
}

export async function withDbRun(dbHandler, fn) {
	if (!dbHandler) return fn();
	const mine = generationOf(dbHandler) + 1;
	generations.set(dbHandler, mine);
	dbHandler.reset();
	try {
		return await fn();
	} finally {
		if (tracked.get(dbHandler)?.generation === mine) tracked.delete(dbHandler); // the run is over: nothing left to report
		try {
			// #1359: the late end of an ended run must not close the connection of the run that followed it.
			if (generationOf(dbHandler) === mine) await dbHandler.end();
			// An ended run that settles is back in its own context: close its connection once more.
			const again = closers.get(dbHandler)?.get(mine);
			if (again) {
				closers.get(dbHandler).delete(mine);
				again();
			}
		} catch {
			// a close that fails leaves nothing to reuse: end() cleared the references first
		}
	}
}
