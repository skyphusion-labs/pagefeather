// The database clock-tick timing mode (pq1210, #2099, for #2083). Off by default. Measure only.
//
// The problem. On Cloudflare, Date.now() moves only at I/O. PHP does no I/O between two statements, so the stamp taken
// just before a statement is the time of the LAST I/O (the previous reply), not the time the statement is sent. The
// naive dbMs of a statement (reply minus that stamp) is therefore: PHP CPU since the last I/O, PLUS the round trip.
// Locally (wrangler dev) the clock moves during CPU work, so a local run cannot show the effect.
//
// The mode. When on, one zero timer runs between the first stamp and the send stamp. The timer is an I/O wait, so the
// clock moves, and the send stamp is the time the statement really leaves:
//     before = now(); await tick(); sent = now(); reply = await fn(); done = now();
//     gapMs = sent - before   (PHP CPU since the last I/O, plus the tick)
//     rttMs = done - sent     (the round trip)
//     dbMs  = done - before   (the naive figure, unchanged in both modes, so old and new lines compare)
// It also records how many requests were in flight in this isolate at the send and at the reply: another request can run
// its JS in a tick, which is what H1 of #2083 asks about.
//
// Off, the path is exactly the old one: one now() before, one after, no tick, no timer, no record, no field.
// Numbers only: nothing here sees SQL text, a table name or a row.
import { tokensEqual } from './token-equal.mjs';

export const TICK_HEADER = 'x-pf-db-clock';
// Fixed histogram buckets, in ms: 0-2, 2-5, 5-10, 10-20, 20-50, 50+. A sample on a bound goes to the bucket above it.
export const BUCKET_BOUNDS_MS = Object.freeze([2, 5, 10, 20, 50]);
export const BUCKETS = BUCKET_BOUNDS_MS.length + 1;

export const zeroTimer = () => new Promise((resolve) => setTimeout(resolve, 0));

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
export function createDbClock({ on = false, now = Date.now, tick = zeroTimer, inflight = () => 0 } = {}) {
	const acc = { n: 0, rttMs: 0, gapMs: 0, rttMax: 0, gapMax: 0, rttHist: new Array(BUCKETS).fill(0), gapHist: new Array(BUCKETS).fill(0), inflSendMax: 0, inflSendSum: 0, inflDoneMax: 0, inflDoneSum: 0 };
	return {
		on: Boolean(on),
		/** Run fn (the statement). Resolves { value, dbMs, rec }: value is fn's result untouched; rec is the split (null when off).
		 *  notSent(value) true: nothing left for the database (the versions guard answered from its cached verdict), so the
		 *  statement is not counted in the totals and rec is null. dbMs still reads done - before. */
		time(fn, notSent) {
			if (!on) {
				const t = now();
				return fn().then((value) => ({ value, dbMs: now() - t, rec: null }));
			}
			return (async () => {
				const before = now();
				await tick();
				const sent = now();
				const inflSend = inflight();
				const value = await fn();
				const done = now();
				const inflDone = inflight();
				if (notSent && notSent(value)) return { value, dbMs: done - before, rec: null };
				const rec = { gapMs: nz(sent - before), rttMs: nz(done - sent), inflSend, inflDone };
				acc.n++;
				acc.rttMs += rec.rttMs; acc.gapMs += rec.gapMs;
				acc.rttMax = Math.max(acc.rttMax, rec.rttMs); acc.gapMax = Math.max(acc.gapMax, rec.gapMs);
				acc.rttHist[bucketOf(rec.rttMs)]++; acc.gapHist[bucketOf(rec.gapMs)]++;
				acc.inflSendMax = Math.max(acc.inflSendMax, inflSend); acc.inflSendSum += inflSend;
				acc.inflDoneMax = Math.max(acc.inflDoneMax, inflDone); acc.inflDoneSum += inflDone;
				return { value, dbMs: done - before, rec };
			})();
		},
		/** The request's totals for the perf line: numbers and fixed-size arrays only, so one line per request stays small. */
		summary() {
			return { n: acc.n, rttMs: acc.rttMs, gapMs: acc.gapMs, rttMax: acc.rttMax, gapMax: acc.gapMax, rttHist: acc.rttHist.slice(), gapHist: acc.gapHist.slice(), inflSendMax: acc.inflSendMax, inflSendSum: acc.inflSendSum, inflDoneMax: acc.inflDoneMax, inflDoneSum: acc.inflDoneSum };
		},
	};
}
