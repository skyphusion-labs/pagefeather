// pq1210 (#2099, for #2083): the K-sweep probe. RESEARCH, not the product, not deployed by CI.
// Request handling, pure: the database connection, the clock, the timer and the CPU work are injected, so a test
// runs it with no network (probe.test.mjs). index.mjs wires the real ones.
//
// Controls (Ernst's threat model TM-PQ1210-5):
//  - its own secret, in the header x-probe-token (never the URL: Workers Logs keep URLs), compared with tokensEqual
//    (runtime/token-equal.mjs, not a new compare). Without a valid token the answer is 404 BEFORE any parse, any connect
//    and any CPU loop. An empty or unset secret never matches.
//  - the two statements are constants below. The request gives only N and K, parsed as integers and bounded; out of
//    bounds is a 400, before any connect.
//  - the answer and the log lines hold numbers only. On an error: a class word and an errno number, never the text
//    (a MySQL error text can name the user and the host).
//  - GET only. No state is written anywhere; the SQL is read-only and the credential is read-only (TM-PQ1210-6).
import { tokensEqual } from '../../runtime/token-equal.mjs';
import { createDbClock, zeroTimer } from '../../runtime/db-clock.mjs';

export const N_MAX = 100;
export const N_DEFAULT = 20;
export const K_VALUES = Object.freeze([0, 2, 5, 10]); // ms of synthetic CPU before each statement
export const PREFIX_RE = /^[A-Za-z0-9_]{1,32}$/;
export const SQL_PING = 'SELECT 1';
export const sqlOption = (prefix) => `SELECT option_value FROM ${prefix}options WHERE option_name = 'siteurl'`;
export const STATEMENTS = Object.freeze(['ping', 'option']);

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const notFound = () => new Response('Not Found', { status: 404, headers: { 'cache-control': 'no-store' } });

// A fixed unit of CPU work. The result goes to a module variable so the loop cannot be dropped.
let sink = 0;
export function work(iters) {
	let x = 1;
	for (let i = 0; i < iters; i++) x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
	sink = x;
	return sink;
}

/** How many work() iterations take one ms of CPU. In a Worker Date.now() does not move during a loop, so the loop is timed
 *  with a TICKED clock: tick, stamp, run, tick, stamp. The tick's own cost (measured first, as the mean of three empty
 *  tick-to-tick reads) is taken off. The loop doubles until one run reads at least targetMs. Bounded. */
export async function calibrate({ now, tick, run = work, targetMs = 50, startIters = 100000, maxRounds = 10 }) {
	let tickMs = 0;
	for (let i = 0; i < 3; i++) {
		await tick();
		const a = now();
		await tick();
		tickMs += (now() - a) / 3;
	}
	let iters = startIters, ms = 0;
	for (let r = 0; r < maxRounds; r++) {
		await tick();
		const t1 = now();
		run(iters);
		await tick();
		ms = now() - t1 - tickMs;
		if (ms >= targetMs) break;
		iters *= 2;
	}
	// A run that ended below targetMs (the rounds ran out, or the clock never moved) is not a rate: 0, and the caller refuses the K run.
	return { iterPerMs: ms >= targetMs ? iters / ms : 0, iters, ms: Math.round(ms * 10) / 10, tickMs: Math.round(tickMs * 100) / 100 };
}

const intParam = (v, dflt, min, max) => {
	if (v === null) return dflt;
	if (!/^[0-9]{1,4}$/.test(v)) return NaN;
	const n = Number(v);
	return n >= min && n <= max ? n : NaN;
};
const dist = (xs) => {
	const s = xs.slice().sort((a, b) => a - b);
	const at = (p) => (s.length ? s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] : 0);
	return { p50: at(50), p90: at(90), max: s.length ? s[s.length - 1] : 0 };
};

export function createProbe({ connect, now = Date.now, tick = zeroTimer, run = work, log = (o) => console.log(JSON.stringify(o)) }) {
	return {
		async handle(req, env) {
			// 1. The gate. Nothing below runs, and nothing is connected, without it.
			if (!(await tokensEqual(req.headers.get('x-probe-token'), env && env.PROBE_TOKEN))) return notFound();
			if (req.method !== 'GET') return json(405, { ok: false, error: 'method' });
			// 2. N and K: integers, bounded, before any connect.
			const q = new URL(req.url).searchParams;
			const n = intParam(q.get('n'), N_DEFAULT, 1, N_MAX);
			const k = intParam(q.get('k'), 0, 0, 10);
			if (Number.isNaN(n) || Number.isNaN(k) || !K_VALUES.includes(k)) return json(400, { ok: false, error: 'bounds', nMax: N_MAX, kValues: K_VALUES });
			const prefix = env.TABLE_PREFIX === undefined ? 'wp_' : env.TABLE_PREFIX;
			if (typeof prefix !== 'string' || !PREFIX_RE.test(prefix)) return json(500, { ok: false, error: 'config' });
			const sql = { ping: SQL_PING, option: sqlOption(prefix) };
			let c = null, phase = 'connect';
			try {
				const tc = now();
				c = await connect(env);
				const connectMs = Math.max(0, now() - tc);
				phase = 'query';
				// 3. Calibrate the spin once, with the ticked clock, so K ms of CPU is K ms.
				const cal = await calibrate({ now, tick, run });
				if (!(cal.iterPerMs > 0)) throw Object.assign(new Error('calibration'), { probePhase: 'calibrate' });
				const spin = (ms) => { if (ms > 0) run(Math.round(cal.iterPerMs * ms)); };
				const naiveClock = createDbClock({ on: false, now });
				const out = {};
				for (const s of STATEMENTS) out[s] = { naive: [], gap: [], rtt: [] };
				// 4. N rounds; in each, every statement is timed naive and then ticked, with K ms of CPU before each.
				for (let i = 0; i < n; i++) {
					for (const s of STATEMENTS) {
						spin(k);
						const a = await naiveClock.time(() => c.query(sql[s]));
						out[s].naive.push(a.dbMs);
						spin(k);
						const tickedClock = createDbClock({ on: true, now, tick });
						const b = await tickedClock.time(() => c.query(sql[s]));
						out[s].gap.push(b.rec.gapMs);
						out[s].rtt.push(b.rec.rttMs);
					}
				}
				const stats = {};
				for (const s of STATEMENTS) stats[s] = { naive: dist(out[s].naive), gap: dist(out[s].gap), rtt: dist(out[s].rtt) };
				const body = { ok: true, n, k, connectMs, spin: { iterPerMs: Math.round(cal.iterPerMs), calMs: cal.ms, tickMs: cal.tickMs }, stats, runs: out };
				log({ m: 'pq1210-probe', n, k, connectMs, spinIterPerMs: body.spin.iterPerMs, pingNaiveP50: stats.ping.naive.p50, pingRttP50: stats.ping.rtt.p50, optionNaiveP50: stats.option.naive.p50, optionRttP50: stats.option.rtt.p50 });
				return json(200, body);
			} catch (e) {
				// A class word and a number. Never e.message: it can name the user and the host.
				const errno = e && Number.isInteger(e.errno) ? e.errno : null;
				const cls = e && e.probePhase ? e.probePhase : phase;
				log({ m: 'pq1210-probe', error: cls, errno });
				return json(502, { ok: false, error: cls, errno });
			} finally {
				if (c) { try { await Promise.race([c.end(), new Promise((r) => setTimeout(r, 2000))]); } catch { try { c.destroy(); } catch { /* the socket is gone */ } } }
			}
		},
	};
}
