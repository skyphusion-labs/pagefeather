// #4380 request observer. It is the outermost Worker entry, outside the gate and outside every runtime file.
// It changes no timing or lifetime: no waitUntil, no timer, no retry, no await before the handler, and each
// wrapped call returns the promise of the original call.
// It logs the request id, times, phase, numeric outcome, isolate and placement. Nothing else: no SQL, argument,
// error text, header, token or address.
import { AsyncLocalStorage } from 'node:async_hooks';

export const ID_RE = /^[A-Za-z0-9._:-]{1,80}$/;

export function observe(handler, Client, { now = () => Date.now(), log = (line) => console.log(line), iso = null } = {}) {
	const als = new AsyncLocalStorage();
	let isolate = iso;
	// Calls with no certain request: no store, or the store's response already settled (background work).
	let unknownCalls = 0;

	const close = (rec, op, failed) => {
		rec.open.delete(op);
		// Time in finished calls, so a slow request is placed even when no abort line arrives.
		rec.ms[op.kind] += now() - op.since;
		if (failed) rec.failed++;
	};
	const wrap = (target, name, kind) => {
		const original = target[name];
		target[name] = function (...args) {
			const rec = als.getStore();
			if (!rec || rec.settled) {
				unknownCalls++;
				return original.apply(this, args);
			}
			const op = { kind, since: now() };
			rec.open.add(op);
			rec.count[kind]++;
			const promise = original.apply(this, args);
			// A side branch with both handlers: the caller gets the same promise and the same error.
			promise.then(() => close(rec, op, false), () => close(rec, op, true));
			return promise;
		};
	};
	wrap(Client, 'connect', 'connect');
	wrap(Client.prototype, 'query', 'query');

	const openPhase = (rec, at) => {
		for (const kind of ['query', 'connect']) {
			const since = [...rec.open].filter((op) => op.kind === kind).map((op) => op.since);
			if (since.length) return { phase: kind, phaseMs: at - Math.min(...since) };
		}
		return { phase: 'none', phaseMs: 0 };
	};
	const emit = (rec, at, extra) => {
		const t = now();
		log(JSON.stringify({
			m: 'obs', at, id: rec.id, iso: isolate, colo: rec.colo, t, ageMs: t - rec.t0, ...openPhase(rec, t),
			connects: rec.count.connect, queries: rec.count.query,
			connectMs: rec.ms.connect, queryMs: rec.ms.query, failed: rec.failed, unknownCalls, ...extra,
		}));
	};

	return {
		...handler,
		fetch(req, env, ctx) {
			// Math.random at first use: Workers refuses random values at module scope on some dates.
			isolate ??= Math.random().toString(36).slice(2, 8);
			const id = req.headers.get('x-perf-id');
			if (!id || !ID_RE.test(id)) return handler.fetch(req, env, ctx);
			const colo = req.cf && typeof req.cf.colo === 'string' ? req.cf.colo : null;
			const rec = { id, colo, t0: now(), open: new Set(), count: { connect: 0, query: 0 }, ms: { connect: 0, query: 0 }, failed: 0, settled: false };
			emit(rec, 'start');
			const onAbort = () => emit(rec, 'abort');
			req.signal?.addEventListener('abort', onAbort, { once: true });
			const settle = (status) => {
				rec.settled = true;
				req.signal?.removeEventListener('abort', onAbort);
				emit(rec, 'settle', { status });
			};
			return als.run(rec, () => {
				const response = handler.fetch(req, env, ctx);
				response.then((res) => settle(res.status), () => settle(0));
				return response;
			});
		},
	};
}
