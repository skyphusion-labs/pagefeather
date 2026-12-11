// pq1210 (#2099, rebuilt for #2112, for #2083): the clock and statement-shape probe. RESEARCH, not the product, not deployed by CI.
// Request handling, pure: the database connection, the clock, the CPU spin and the self-fetch are injected, so a test runs it
// with no network (probe.test.mjs). index.mjs wires the real ones.
//
// Two modes on one token-gated door (the first version, a CPU sweep with a timed spin, is gone: it needed Date.now() to see CPU, and it does
// not, #2112):
//  - ?mode=clock   no database. Per rep, three Date.now() deltas around a self-fetch to /noop on this same Worker:
//                  A = await the fetch alone; B = spin n iterations, then await the fetch; C = start the fetch, spin n, then await it.
//                  It shows what Date.now() does and does not include across an await (the measured model, #2112).
//  - ?mode=shapes  one connection (the lean client), a FIXED list of read-only statements, each run n times: per statement the
//                  median, min and max ms, the row count and the byte count. The floor of each statement shape.
//
// Controls (Ernst's threat model TM-PQ1210-5):
//  - its own secret, in the header x-probe-token (never the URL: Workers Logs keep URLs), compared with tokensEqual
//    (runtime/token-equal.mjs, not a new compare). Without a valid token the answer is 404 BEFORE any parse, any connect
//    and any CPU loop. An empty or unset secret never matches. The one exception is GET /noop: an empty 200 that does nothing
//    else (no parse, no connect, no spin, no log), so the clock mode's self-fetch needs no secret and the secret is never
//    sent to a second request.
//  - the statements are constants below. The request gives only mode, n and reps, parsed as integers and bounded; out of
//    bounds is a 400, before any connect or spin.
//  - the answer and the log lines hold numbers only. On an error: a class word and an errno number, never the text
//    (a MySQL error text can name the user and the host).
//  - GET only. No state is written anywhere; the SQL is read-only and the credential is read-only (TM-PQ1210-6).
import { tokensEqual } from '../../runtime/token-equal.mjs';

export const N_SPIN_MAX = 200000000; // clock mode: spin iterations, 2e8 at most
export const N_SPIN_DEFAULT = 5000000;
export const REPS_MAX = 30;
export const REPS_DEFAULT = 10;
export const N_MAX = 60; // shapes mode: runs of each statement
export const N_DEFAULT = 20;
export const MODES = Object.freeze(['clock', 'shapes']);
export const NOOP_PATH = '/noop';
export const PREFIX_RE = /^[A-Za-z0-9_]{1,32}$/;
export const SQL_PING = 'SELECT 1';
export const sqlOption = (prefix) => `SELECT option_value FROM ${prefix}options WHERE option_name = 'siteurl'`;
// The fixed list. A label is the key of the answer; the SQL never leaves this file.
export const shapes = (p) => Object.freeze([
	['ping', SQL_PING],
	['option', sqlOption(p)],
	['autoload', `SELECT option_name, option_value FROM ${p}options WHERE autoload IN ('yes', 'on', 'auto-on', 'auto')`],
	['post', `SELECT * FROM ${p}posts WHERE ID = 1`],
	['postmeta', `SELECT m.post_id, m.meta_key, m.meta_value FROM ${p}postmeta m JOIN (SELECT ID FROM ${p}posts ORDER BY ID DESC LIMIT 20) n ON m.post_id = n.ID`],
	['terms', `SELECT t.term_id, t.name, t.slug, x.taxonomy, x.count FROM ${p}terms t JOIN ${p}term_taxonomy x ON x.term_id = t.term_id`],
]);
export const SHAPE_LABELS = Object.freeze(shapes('wp_').map((s) => s[0]));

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
export function median(xs) {
	if (!xs.length) return 0;
	const s = xs.slice().sort((a, b) => a - b);
	const m = s.length >> 1;
	return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** The clock-semantics runner. now() is the clock, spin(n) the CPU work, io() starts one self-fetch and returns its promise.
 *  Per rep: A = await io(); B = spin(n) then await io(); C = start io(), spin(n), then await it. Date.now() deltas, ms. */
export async function runClock({ now, spin, io, n, reps }) {
	const a = [], b = [], c = [];
	for (let i = 0; i < reps; i++) {
		let t = now();
		await io();
		a.push(now() - t);
		t = now();
		spin(n);
		await io();
		b.push(now() - t);
		t = now();
		const p = io();
		p.catch(() => {}); // a failure is reported at the await below, not as an unhandled rejection while the spin runs
		spin(n);
		await p;
		c.push(now() - t);
	}
	return { a, b, c };
}

const cellBytes = (v) => (v == null ? 0 : typeof v === 'string' ? v.length : Number(v.byteLength) || 0);
/** Run each fixed statement `n` times on one connection. Returns { label: { median, min, max, rows, bytes } }, ms and counts only. */
export async function runShapes({ query, now, list, n }) {
	const out = {};
	for (const [label, sql] of list) {
		const ms = [];
		let rows = 0, bytes = 0;
		for (let i = 0; i < n; i++) {
			const t = now();
			const r = await query(sql);
			ms.push(Math.max(0, now() - t));
			if (i === 0) {
				const rs = r && Array.isArray(r.rows) ? r.rows : [];
				rows = rs.length;
				for (const row of rs) for (const cell of row) bytes += cellBytes(cell);
			}
		}
		out[label] = { median: median(ms), min: Math.min(...ms), max: Math.max(...ms), rows, bytes };
	}
	return out;
}

export function createProbe({ connect, now = Date.now, spin = work, selfFetch = (u) => fetch(u, { redirect: 'manual' }), log = (o) => console.log(JSON.stringify(o)) }) {
	return {
		async handle(req, env) {
			const url = new URL(req.url);
			// 0. /noop: an empty 200 that does nothing else. Before the gate on purpose (see the header).
			if (url.pathname === NOOP_PATH) return new Response(null, { status: 200, headers: { 'cache-control': 'no-store' } });
			// 1. The gate. Nothing below runs, and nothing is connected, without it.
			if (!(await tokensEqual(req.headers.get('x-probe-token'), env && env.PROBE_TOKEN))) return notFound();
			if (req.method !== 'GET') return json(405, { ok: false, error: 'method' });
			// 2. The mode and its numbers: integers, bounded, before any connect or spin.
			const q = url.searchParams;
			const mode = q.get('mode');
			if (!MODES.includes(mode)) return json(400, { ok: false, error: 'mode', modes: MODES });
			if (mode === 'clock') {
				const n = intParam(q.get('n'), N_SPIN_DEFAULT, 1, N_SPIN_MAX);
				const reps = intParam(q.get('reps'), REPS_DEFAULT, 1, REPS_MAX);
				if (Number.isNaN(n) || Number.isNaN(reps)) return json(400, { ok: false, error: 'bounds', nMax: N_SPIN_MAX, repsMax: REPS_MAX });
				const noop = new URL(NOOP_PATH, url).toString();
				let status;
				try {
					const io = async () => {
						const response = await selfFetch(noop);
						if (response.status !== 200) {
							status = response.status;
							throw new Error('self-fetch returned a non-200 status');
						}
						return response.arrayBuffer();
					};
					const r = await runClock({ now, spin, io, n, reps });
					log({ m: 'pq1210-probe', mode: 1, n, reps, aMedian: median(r.a), bMedian: median(r.b), cMedian: median(r.c) });
					return json(200, { ok: true, mode: 'clock', n, reps, a: r.a, b: r.b, c: r.c });
				} catch (e) {
					const failure = { error: 'fetch', errno: null, status };
					log({ m: 'pq1210-probe', mode: 1, ...failure });
					return json(502, { ok: false, ...failure });
				}
			}
			const n = intParam(q.get('n'), N_DEFAULT, 1, N_MAX);
			if (Number.isNaN(n)) return json(400, { ok: false, error: 'bounds', nMax: N_MAX });
			const prefix = env.TABLE_PREFIX === undefined ? 'wp_' : env.TABLE_PREFIX;
			if (typeof prefix !== 'string' || !PREFIX_RE.test(prefix)) return json(500, { ok: false, error: 'config' });
			let c = null, phase = 'connect';
			try {
				const tc = now();
				c = await connect(env);
				const connectMs = Math.max(0, now() - tc);
				phase = 'query';
				const stats = await runShapes({ query: (sql) => c.query(sql), now, list: shapes(prefix), n });
				log({ m: 'pq1210-probe', mode: 2, n, connectMs, pingMedian: stats.ping.median, optionMedian: stats.option.median, autoloadMedian: stats.autoload.median });
				return json(200, { ok: true, mode: 'shapes', n, connectMs, stats });
			} catch (e) {
				// A class word and a number. Never e.message: it can name the user and the host.
				const errno = e && Number.isInteger(e.errno) ? e.errno : null;
				log({ m: 'pq1210-probe', mode: 2, error: phase, errno });
				return json(502, { ok: false, error: phase, errno });
			} finally {
				if (c) { try { c.destroy(); } catch { /* the socket is gone */ } }
			}
		},
	};
}
