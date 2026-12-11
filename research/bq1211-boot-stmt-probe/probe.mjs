// bq1211 (#2202, epic #2203): why a statement on a boot request costs 2.5x a warm one (#2083). RESEARCH, not the product, not
// deployed by CI. Request handling, pure: the database connection, the clock, the CPU spin and the id source are injected, so a
// test runs it with no network (probe.test.mjs). index.mjs wires the real ones.
//
// One door, one secret: GET /?mode=<order|size|hello>&burn=<none|pre|during>&k=<n>&iters=<n>, header x-probe-token.
// Each request opens ONE fresh connection (the lean client the product uses), runs a FIXED list of read-only statements in
// order, and times each with the product's own dbWait clock (runtime/db-clock.mjs, #2114): waitMs = reply stamp minus the stamp
// before the send, connect EXCLUDED. The answer says, per position, the wait, the row count and the byte count. The runner
// (run.mjs) deploys a new version per cold sample, so request number one on a version is a fresh isolate; `seq` and `iso` prove it.
//
// The candidates of #2202, each isolated:
//  1. first statement vs the Nth on a fresh connection:   mode=order (k small statements, in a row); read pos 0 against pos 1..k-1.
//  2. small result vs an autoload-sized result:           mode=size  (big, small, big, small ...); read big at pos 0 against order's small at pos 0.
//  3. CPU contention on the isolate:                      burn=pre (spin before the first statement is sent) or burn=during (spin while
//                                                         the first statement is in flight, so the reply waits for the isolate), with mode=order or size.
//
// Controls (ernst TM-BQ1211, rows R4 and R5):
//  - the token is in the header (never the URL: Workers Logs keep URLs), compared with tokensEqual (runtime/token-equal.mjs). Without
//    a valid token the answer is a plain 404 BEFORE any parameter parse, any counter, any connect and any spin. An empty or unset secret never matches.
//  - no SQL comes in and no row goes out. The statements are constants below, chosen by the short enum `mode`. The answer and the log
//    lines hold labels, times, counts and sizes only. On an error: a class word and an errno, never the text.
//  - the CPU burn has a top value (BURN_ITERS_MAX) and the Worker has a cpu_ms limit (the runner sets it). Out of bounds is a 400.
//  - GET only. Nothing is written anywhere. The credential is read-only (TM-BQ1211 R3); the SQL is SELECT only.
import { tokensEqual } from '../../runtime/token-equal.mjs';
import { createDbClock } from '../../runtime/db-clock.mjs';

export const MODES = Object.freeze(['order', 'size', 'hello']);
export const BURNS = Object.freeze(['none', 'pre', 'during']);
export const K_MAX = 6;
export const K_DEFAULT = 4;
export const BURN_ITERS_MAX = 50000000; // the top value: tens to low hundreds of ms of CPU
export const BURN_ITERS_DEFAULT = 10000000;
export const TABLE = 'bq1211_autoload'; // seed.sql makes it: 294 rows, about 46 KiB (what the autoload read of a site returns)
export const SQL_SMALL = `SELECT option_value FROM ${TABLE} WHERE option_name = 'siteurl'`;
export const SQL_BIG = `SELECT option_name, option_value FROM ${TABLE} WHERE autoload = 'yes'`;
export const NONCE_RE = /^[0-9]{1,9}$/;

/** The fixed statement list for a mode and a count. order: k small. size: big, small, big, small ... */
export const statements = (mode, k) => {
	if (mode === 'hello') return [];
	return Array.from({ length: k }, (_, i) => (mode === 'size' && i % 2 === 0 ? ['big', SQL_BIG] : ['small', SQL_SMALL]));
};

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

/** An integer parameter: absent gives dflt; digits only (at most 9), within [min, max], else NaN. */
export const intParam = (v, dflt, min, max) => {
	if (v === null || v === undefined) return dflt;
	if (!/^[0-9]{1,9}$/.test(v)) return NaN;
	const n = Number(v);
	return n >= min && n <= max ? n : NaN;
};

const cellBytes = (v) => (v == null ? 0 : typeof v === 'string' ? v.length : Number(v.byteLength) || 0);

export function createProbe({ connect, now = Date.now, spin = work, randomId = () => '00000000', log = (o) => console.log(JSON.stringify(o)) }) {
	// Per isolate: how many gated, valid requests this isolate has served, and its id (made on the first one: a Worker may not
	// make random values in the global scope). seq 1 on a new version is a fresh isolate.
	const iso = { seq: 0, id: null };
	return {
		async handle(req, env) {
			const url = new URL(req.url);
			// 1. The gate. Nothing below runs, and nothing is counted or connected, without it.
			if (!(await tokensEqual(req.headers.get('x-probe-token'), env && env.PROBE_TOKEN))) return notFound();
			if (req.method !== 'GET') return json(405, { ok: false, error: 'method' });
			// 2. The mode and its numbers: an enum and integers, bounded, before any connect or spin.
			const q = url.searchParams;
			const mode = q.get('mode');
			if (!MODES.includes(mode)) return json(400, { ok: false, error: 'mode', modes: MODES });
			const burn = q.get('burn') === null ? 'none' : q.get('burn');
			if (!BURNS.includes(burn)) return json(400, { ok: false, error: 'burn', burns: BURNS });
			const k = intParam(q.get('k'), K_DEFAULT, 1, K_MAX);
			const iters = intParam(q.get('iters'), BURN_ITERS_DEFAULT, 1, BURN_ITERS_MAX);
			if (Number.isNaN(k) || Number.isNaN(iters)) return json(400, { ok: false, error: 'bounds', kMax: K_MAX, itersMax: BURN_ITERS_MAX });
			// 3. Count this request in its isolate.
			if (iso.id === null) iso.id = randomId();
			iso.seq++;
			const nonce = env && typeof env.RUN_NONCE === 'string' && NONCE_RE.test(env.RUN_NONCE) ? Number(env.RUN_NONCE) : null;
			const head = { ok: true, mode, burn, k, iters, nonce, iso: iso.id, seq: iso.seq };
			if (mode === 'hello') return json(200, { ...head, connectMs: 0, st: [] });
			let c = null, phase = 'connect';
			try {
				const tc = now();
				c = await connect(env);
				const connectMs = Math.max(0, now() - tc);
				phase = 'query';
				const clock = createDbClock({ on: true, now });
				const st = [];
				const list = statements(mode, k);
				for (let i = 0; i < list.length; i++) {
					const [label, sql] = list[i];
					if (i === 0 && burn === 'pre') spin(iters);
					const during = i === 0 && burn === 'during';
					const t = await clock.time(() => {
						const p = c.query(sql);
						if (during) spin(iters); // the statement is in flight while the isolate is busy
						return p;
					});
					const rs = t.value && Array.isArray(t.value.rows) ? t.value.rows : [];
					let bytes = 0;
					for (const row of rs) for (const cell of row) bytes += cellBytes(cell);
					st.push({ label, waitMs: t.rec ? t.rec.waitMs : Math.max(0, t.dbMs), rows: rs.length, bytes });
				}
				log({ m: 'bq1211-probe', mode, burn, seq: iso.seq, connectMs, firstWait: st.length ? st[0].waitMs : null, n: st.length });
				return json(200, { ...head, connectMs, st });
			} catch (e) {
				// A class word and a number. Never e.message: it can name the user and the host.
				const errno = e && Number.isInteger(e.errno) ? e.errno : null;
				log({ m: 'bq1211-probe', error: phase, errno });
				return json(502, { ok: false, error: phase, errno });
			} finally {
				if (c) { try { c.destroy(); } catch { /* the socket is gone */ } }
			}
		},
	};
}
