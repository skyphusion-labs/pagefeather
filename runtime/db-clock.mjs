// The database wait timing mode (pq1210, #2099, corrected by #2112, for #2083). Off by default. Measure only.
//
// The clock model, as MEASURED in production (#2112, a scratch Worker on placement aws:us-east-1, Date.now() deltas):
//  - Date.now() across an await does NOT include the JS CPU that ran between I/O points. A CPU spin of 20 to 55 ms before
//    or during an awaited fetch moved the delta by 1 to 10 ms, like a fetch with no spin (1 to 7 ms).
//  - A zero timer moves the clock 0 ms (setTimeout(0): delta 0 every time). So a "tick" before the send cannot make the clock
//    catch up with CPU, and a split of a statement into "CPU before it" and "round trip" is not possible with Date.now().
//  - What the clock does show: the time spent WAITING on I/O, plus rare multi-second jumps (0.5 to 3 s) in requests whose real
//    time was seconds: real stalls of the isolate, not CPU work.
// So the naive per-statement wait (reply stamp minus the stamp taken just before the statement is sent) is I/O wait plus
// those rare stalls. JS and PHP CPU between statements is NOT in it. The earlier model (naive = CPU plus round trip) was wrong.
//
// The mode. When on, per statement, this records only what the naive wait already is, so nothing here claims to be a round trip:
//     before = now(); inflSend = inflight(); reply = await fn(); done = now(); inflDone = inflight();
//     waitMs = done - before   (exactly dbMs, in both modes, so old and new lines compare)
// per request: the sum, the maximum, a six-bucket histogram of the waits, and how many requests were in flight in this
// isolate at the send and at the reply (another request can run its JS while a statement waits: H1 of #2083).
//
// Off, the path is exactly the old one: one now() before, one after, no record, no field. No timer exists in either mode.
// Numbers only: nothing here sees SQL text, a table name or a row.
import { tokensEqual } from './token-equal.mjs';

export const TICK_HEADER = 'x-pf-db-clock';
// Fixed histogram buckets, in ms: 0-2, 2-5, 5-10, 10-20, 20-50, 50+. A sample on a bound goes to the bucket above it.
export const BUCKET_BOUNDS_MS = Object.freeze([2, 5, 10, 20, 50]);
export const BUCKETS = BUCKET_BOUNDS_MS.length + 1;

/** Is the mode on for this request? Two doors, both default off:
 *  - the Worker var DB_CLOCK_TICK, exactly the string "on" ("1", "true", "ON" are off). deploy/db-clock-tick.sh refuses it
 *    on any site that is not a named throwaway (TM-PQ1210-2);
 *  - one request: a valid spike token AND the header x-pf-db-clock exactly "1" (the gate x-pf-qtrace uses, TM-PQ1210-1).
 *    An unset or empty SPIKE_TOKEN never matches (tokensEqual). No query parameter, no cookie, no second spelling. */
export async function dbClockOn(env, headers) {
	if (env && env.DB_CLOCK_TICK === 'on') return true;
	if (!headers || headers.get(TICK_HEADER) !== '1') return false;
	return tokensEqual(headers.get('x-spike-token'), env && env.SPIKE_TOKEN);
}

const bucketOf = (ms) => {
	let i = 0;
	while (i < BUCKET_BOUNDS_MS.length && ms >= BUCKET_BOUNDS_MS[i]) i++;
	return i;
};
const nz = (v) => (Number.isFinite(v) && v > 0 ? v : 0);

/** One clock per request. `on` false gives the old path. `inflight` is () => requests in flight in this isolate. */
export function createDbClock({ on = false, now = Date.now, inflight = () => 0 } = {}) {
	const acc = { n: 0, waitMs: 0, waitMax: 0, waitHist: new Array(BUCKETS).fill(0), inflSendMax: 0, inflSendSum: 0, inflDoneMax: 0, inflDoneSum: 0 };
	return {
		on: Boolean(on),
		/** Run fn (the statement). Resolves { value, dbMs, rec }: value is fn's result untouched; rec is { waitMs, inflSend, inflDone }
		 *  (null when off). notSent(value) true: nothing left for the database (the versions guard answered from its cached
		 *  verdict), so the statement is not counted in the totals and rec is null. dbMs always reads done - before. */
		time(fn, notSent) {
			if (!on) {
				const t = now();
				return fn().then((value) => ({ value, dbMs: now() - t, rec: null }));
			}
			return (async () => {
				const before = now();
				const inflSend = inflight();
				const value = await fn();
				const done = now();
				const inflDone = inflight();
				const dbMs = done - before;
				if (notSent && notSent(value)) return { value, dbMs, rec: null };
				const rec = { waitMs: nz(dbMs), inflSend, inflDone };
				acc.n++;
				acc.waitMs += rec.waitMs;
				acc.waitMax = Math.max(acc.waitMax, rec.waitMs);
				acc.waitHist[bucketOf(rec.waitMs)]++;
				acc.inflSendMax = Math.max(acc.inflSendMax, inflSend); acc.inflSendSum += inflSend;
				acc.inflDoneMax = Math.max(acc.inflDoneMax, inflDone); acc.inflDoneSum += inflDone;
				return { value, dbMs, rec };
			})();
		},
		/** The request's totals for the perf line: numbers and one fixed-size array only, so one line per request stays small. */
		summary() {
			return { n: acc.n, waitMs: acc.waitMs, waitMax: acc.waitMax, waitHist: acc.waitHist.slice(), inflSendMax: acc.inflSendMax, inflSendSum: acc.inflSendSum, inflDoneMax: acc.inflDoneMax, inflDoneSum: acc.inflDoneSum };
		},
	};
}
