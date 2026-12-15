// bq1211 (#2202): the runner, as a library (run.mjs is the command). Everything with a side effect is injected (the Cloudflare
// fetch, the probe fetch, sleep, the clock, the file write), so runner.test.mjs runs the whole run, teardown included, against a
// fake API, offline.
//
// What it does, in order: refuse unless the API says the test account (R2) -> deploy -> prove the probe is closed to a stranger (R4) ->
// sample (a new deploy per cold sample, so request one on a version is a fresh isolate) -> write the CSV, print p50/p90/n ->
// TEARDOWN, always (a finally), and read every resource back: the same call that answered 200 before the delete must answer 404
// after it (R7). Exit nonzero when any read-back is not 404.
//
// Why a new deploy gives a fresh isolate: an isolate runs one version of a script. An upload with a changed binding (RUN_NONCE)
// is a new version, so the first request that reports the new nonce is served by an isolate that never ran before. The probe
// says so itself (seq 1, an iso id never seen), and a sample that does not show it is NOT counted cold.
//
// Not here, on purpose (the lead's steps, R1, R3, R6): minting and deleting the per-run Cloudflare token, creating and deleting the
// PlanetScale read-only password, applying seed.sql and teardown.sql, announcing the window. The README lists them.
import { cfFetch } from '../../deploy/provision/cf.mjs';
import { cachingDisabled } from '../../deploy/provision/hyperdrive-gate.mjs';
import { BURNS, MODES, K_MAX, K_DEFAULT, BURN_ITERS_MAX, BURN_ITERS_DEFAULT } from './probe.mjs';

export const TEST_ACCOUNT_PREFIX = '32ce15b8'; // the paid test account. R2: the run refuses unless the API says this account.
export const NAME_PREFIX = 'bq1211';
export const SCRIPT = 'bq1211-boot-probe';
export const HD_NAME = 'bq1211-boot-probe-hd';
export const SECRET = 'PROBE_TOKEN';
export const DEFAULT_PLACEMENT = 'aws:us-east-1';
export const CPU_MS = 2000; // the Worker's limit: a request is one connection, up to six statements and one capped spin
export const COMPAT_DATE = '2026-07-01';
export const DEFAULT_CELLS = Object.freeze(['order:none', 'order:pre', 'order:during', 'size:none', 'size:pre', 'size:during']);
export const READBACK_TRIES = 10;
export const READBACK_SLEEP_MS = 2000;
// Read lag after a create (measured 2026-12-11, real API): an upload answered success, then the settings, secret and script reads
// answered 404 code 10007 at t+0 and t+10 s and 200 from t+20 s. A 404 inside this bound is lag; a 404 at the bound is a stop.
export const READ_LAG_BOUND_MS = 60000;
export const READ_LAG_STEP_MS = 2000;
export const READ_LAG_TRIES = Math.floor(READ_LAG_BOUND_MS / READ_LAG_STEP_MS) + 1;
// The codes the API gives for "no such script". A 404 with another code (a wrong path) is not "absent".
export const ABSENT_CODES = Object.freeze([10007, 10222]);
export const COLD_POLL_TRIES = 20;
export const MAX_FAILED_SAMPLES = 5;
export const CSV_HEADER = 'ts,cell,mode,burn,temp,sample,nonce,iso,seq,connect_ms,pos,label,wait_ms,rows,bytes';

// The signals that stop the run and still tear down (S5): a closed terminal sends SIGHUP.
export const ABORT_SIGNALS = Object.freeze(['SIGINT', 'SIGTERM', 'SIGHUP']);

export class Refusal extends Error { constructor(m) { super(m); this.refusal = true; } }

// ---------- arguments ----------
const USAGE = `usage: node research/bq1211-boot-stmt-probe/run.mjs --out <csv> [--n-cold 20] [--warm-per-deploy 2] [--k 4] [--iters ${BURN_ITERS_DEFAULT}]
                [--cells order:none,order:pre,...] [--placement ${DEFAULT_PLACEMENT}] [--plan]
env: CF_API_TOKEN (the per-run token), CF_ACCOUNT_ID (the test account), BQ1211_DB_FILE (a mode-600 file: DB_HOST DB_PORT DB_NAME DB_USER DB_PASSWORD)
--plan prints the cost (deploys, requests, statements) and calls nothing.`;
const intArg = (name, v, min, max) => {
	if (!/^[0-9]{1,9}$/.test(String(v))) throw new Refusal(`${name} must be a whole number`);
	const n = Number(v);
	if (n < min || n > max) throw new Refusal(`${name} must be ${min} to ${max}`);
	return n;
};
export function parseArgs(argv) {
	const a = { nCold: 20, warmPer: 2, k: K_DEFAULT, iters: BURN_ITERS_DEFAULT, cells: [...DEFAULT_CELLS], out: null, placement: DEFAULT_PLACEMENT, plan: false, help: false };
	for (let i = 0; i < argv.length; i++) {
		const f = argv[i];
		if (f === '--plan') { a.plan = true; continue; }
		if (f === '--help' || f === '-h') { a.help = true; continue; }
		const v = argv[++i];
		if (v === undefined || v.startsWith('--')) throw new Refusal(`${f} needs a value\n${USAGE}`);
		if (f === '--n-cold') a.nCold = intArg(f, v, 1, 200);
		else if (f === '--warm-per-deploy') a.warmPer = intArg(f, v, 0, 5);
		else if (f === '--k') a.k = intArg(f, v, 1, K_MAX);
		else if (f === '--iters') a.iters = intArg(f, v, 1, BURN_ITERS_MAX);
		else if (f === '--out') a.out = v;
		else if (f === '--placement') { if (!/^[a-z]+:[a-z0-9-]{3,30}$/.test(v)) throw new Refusal('--placement must look like aws:us-east-1'); a.placement = v; }
		else if (f === '--cells') {
			const cells = v.split(',');
			for (const c of cells) {
				const [m, b, extra] = c.split(':');
				if (extra !== undefined || !['order', 'size'].includes(m) || !BURNS.includes(b)) throw new Refusal(`bad cell ${JSON.stringify(c)}: use <order|size>:<${BURNS.join('|')}>`);
			}
			if (new Set(cells).size !== cells.length) throw new Refusal('--cells has a duplicate');
			a.cells = cells;
		} else throw new Refusal(`unknown argument ${f}\n${USAGE}`);
	}
	if (!a.help && !a.out && !a.plan) throw new Refusal(`--out is required\n${USAGE}`);
	return a;
}
export const usage = () => USAGE;

/** The cost of a run, before it starts (R6). One deploy per cold sample, plus the first deploy. */
export function planCost({ cells, nCold, warmPer, k }) {
	const deploys = cells.length * nCold + 1;
	const requests = cells.length * nCold * (1 + warmPer) + 4 /* the closed-door proof */ + 1 /* hello */;
	return { cells: cells.length, coldSamples: cells.length * nCold, warmSamples: cells.length * nCold * warmPer, deploys, requests, statementsMax: cells.length * nCold * (1 + warmPer) * k };
}

// ---------- the database file ----------
/** Parse the mode-600 file (names DB_HOST DB_PORT DB_NAME DB_USER DB_PASSWORD). Never prints a value. */
export function parseDbFile(text) {
	const o = {};
	for (const line of String(text).split('\n')) {
		const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
		if (m) o[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
	}
	for (const k of ['DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER', 'DB_PASSWORD']) if (!o[k]) throw new Refusal(`the database file has no ${k}`);
	if (!/^[0-9]{1,5}$/.test(o.DB_PORT)) throw new Refusal('DB_PORT is not a port number');
	return { host: o.DB_HOST, port: Number(o.DB_PORT), database: o.DB_NAME, user: o.DB_USER, password: o.DB_PASSWORD };
}

// ---------- the account guard (R2) ----------
const mk = (cfg) => ({ token: cfg.token, acct: cfg.acct, fetchImpl: cfg.fetchImpl, sleep: cfg.sleep, log: () => {} });
const call = (c, method, path, body) => cfFetch(c.token, method, `/accounts/${c.acct}${path}`, { body, fetchImpl: c.fetchImpl, sleep: c.sleep, log: c.log });
export async function guardAccount(cfg) {
	const { acct } = cfg;
	if (!/^[0-9a-f]{32}$/.test(acct || '') || !acct.startsWith(TEST_ACCOUNT_PREFIX)) throw new Refusal(`CF_ACCOUNT_ID is not the test account (it must start with ${TEST_ACCOUNT_PREFIX}); refusing before any call`);
	const r = await cfFetch(cfg.token, 'GET', '/accounts?per_page=50', { fetchImpl: cfg.fetchImpl, sleep: cfg.sleep, log: () => {} });
	if (!r.ok || !Array.isArray(r.result)) throw new Refusal(`could not read the accounts the token reaches (HTTP ${r.status}; the token needs Account Settings Read); refusing (fail closed)`);
	const ids = r.result.map((x) => (x && typeof x.id === 'string' ? x.id : ''));
	if (ids.length !== 1 || ids[0] !== acct) throw new Refusal(`the API says the token reaches ${ids.length} account(s) [${ids.map((i) => i.slice(0, 8)).join(',')}], not exactly the test account ${TEST_ACCOUNT_PREFIX}; refusing`);
	return true;
}

// ---------- the bundle ----------
/** Flatten the probe's modules into one directory's worth of names, with the relative imports pointing at the flat names. */
export const rewriteImports = (src) => src.replace(/(\bfrom\s+)(['"])(\.{1,2}\/[^'"]+)\2/g, (_m, f, q, p) => `${f}${q}./${p.split('/').pop()}${q}`);
export const BUNDLE_FILES = Object.freeze([
	['index.mjs', 'index.mjs'], ['probe.mjs', 'probe.mjs'],
	['../../runtime/mysql-lean.js', 'mysql-lean.js'], ['../../runtime/db-clock.mjs', 'db-clock.mjs'], ['../../runtime/token-equal.mjs', 'token-equal.mjs'],
]);
export function buildBundle(readText) {
	return BUNDLE_FILES.map(([from, name]) => ({ name, content: rewriteImports(readText(from)), type: 'application/javascript+module' }));
}

// ---------- statistics ----------
/** Nearest rank: the p-th percentile of n values is the value at rank ceil(p*n) of the sorted list. p50 of an even n is the lower middle. */
export function percentile(xs, p) {
	if (!xs.length) return NaN;
	const s = xs.slice().sort((a, b) => a - b);
	return s[Math.max(0, Math.ceil(p * s.length) - 1)];
}
export const summarize = (xs) => ({ n: xs.length, p50: percentile(xs, 0.5), p90: percentile(xs, 0.9) });

export function toCsvRow(r) {
	return [r.ts, r.cell, r.mode, r.burn, r.temp, r.sample, r.nonce, r.iso, r.seq, r.connectMs, r.pos, r.label, r.waitMs, r.rows, r.bytes].join(',');
}
export function parseCsv(text) {
	const [head, ...lines] = text.trim().split('\n');
	if (head !== CSV_HEADER) throw new Error('csv header differs');
	return lines.map((l) => {
		const f = l.split(',');
		return { ts: f[0], cell: f[1], mode: f[2], burn: f[3], temp: f[4], sample: Number(f[5]), nonce: Number(f[6]), iso: f[7], seq: Number(f[8]), connectMs: Number(f[9]), pos: Number(f[10]), label: f[11], waitMs: Number(f[12]), rows: Number(f[13]), bytes: Number(f[14]) };
	});
}

const num = (x) => (Number.isFinite(x) ? (Number.isInteger(x) ? String(x) : x.toFixed(1)) : '-');
/** The tables the issue asks for: p50, p90 and n per candidate. Rows are one line per statement (parseCsv). */
export function formatTables(rows) {
	const g = new Map();
	for (const r of rows) {
		const key = [r.mode, r.burn, r.temp, r.label, r.pos === 0 ? 'first' : 'later'].join('|');
		if (!g.has(key)) g.set(key, []);
		g.get(key).push(r.waitMs);
	}
	const keys = [...g.keys()].sort();
	const out = [];
	const line = (cols, w) => cols.map((c, i) => String(c).padEnd(w[i])).join('  ').trimEnd();
	const w1 = [6, 7, 5, 6, 6, 5, 6, 6];
	out.push('wait per statement (ms, the dbWait clock, connect excluded; p50 and p90 by nearest rank)');
	out.push(line(['mode', 'burn', 'temp', 'label', 'pos', 'n', 'p50', 'p90'], w1));
	for (const k of keys) {
		const [mode, burn, temp, label, pos] = k.split('|');
		const s = summarize(g.get(k));
		out.push(line([mode, burn, temp, label, pos, s.n, num(s.p50), num(s.p90)], w1));
	}
	const med = (key) => (g.has(key) ? percentile(g.get(key), 0.5) : NaN);
	const ratio = (a, b) => (Number.isFinite(a) && Number.isFinite(b) && b > 0 ? (a / b).toFixed(2) : '-');
	const cells = [...new Set(rows.map((r) => [r.mode, r.burn].join('|')))].sort();
	const labels = [...new Set(rows.map((r) => r.label))].sort();
	out.push('', 'ratios of p50 (the gap is 2.4 to 2.9 in #2083): cold first / warm first, then first / later within one temperature');
	out.push(line(['mode', 'burn', 'label', 'cold1/warm1', 'cold first/later', 'warm first/later'], [6, 7, 6, 12, 17, 17]));
	for (const c of cells) {
		const [mode, burn] = c.split('|');
		for (const label of labels) {
			const k = (t, p) => [mode, burn, t, label, p].join('|');
			if (!g.has(k('cold', 'first')) && !g.has(k('warm', 'first'))) continue;
			out.push(line([mode, burn, label, ratio(med(k('cold', 'first')), med(k('warm', 'first'))), ratio(med(k('cold', 'first')), med(k('cold', 'later'))), ratio(med(k('warm', 'first')), med(k('warm', 'later')))], [6, 7, 6, 12, 17, 17]));
		}
	}
	return out;
}

// ---------- bounded read after a create ----------
/** Poll rd() (it returns an HTTP status) until it answers 200. A 404 inside the bound is read lag. Any other status, or a 404 at the
 *  bound, ends the poll. Returns the last status. */
export async function pollUntil200(rd, sleep) {
	let s = 0;
	for (let t = 0; t < READ_LAG_TRIES; t++) {
		s = await rd();
		if (s === 200 || s !== 404) return s;
		if (t < READ_LAG_TRIES - 1) await sleep(READ_LAG_STEP_MS);
	}
	return s;
}
/** R4/S3 (Workers Logs keep URLs): the settings read says observability is off when it is null (what the API answers for a
 *  script uploaded with {enabled:false}, measured 2026-12-11) or {enabled:false}. Anything else is not off. */
export const observabilityOff = (o) => o === null || (
  o !== undefined && typeof o === 'object' && !Array.isArray(o) && o.enabled === false &&
  (o.logs?.enabled === undefined || o.logs.enabled === false)
);

// ---------- teardown with read-back (R7) ----------
/** items: [{ label, path, del, definite }]. path is read BEFORE (must answer 200 for a definite item: the instrument must be able to
 *  show a positive) and AFTER (must answer 404, polled: Cloudflare reads lag). del is { path } or null (it goes with its parent). */
export async function teardown(c, items, { sleep, log }) {
	const res = { ok: true, lines: [] };
	const say = (s) => { res.lines.push(s); log(s); };
	const fail = (s) => { res.ok = false; say(`TEARDOWN FAIL: ${s}`); };
	const rd = async (it) => { try { return (await call(c, 'GET', it.path)).status; } catch { return 0; } };
	const before = [];
	for (const it of items) {
		const s = await pollUntil200(() => rd(it), sleep); // a lagged 404 is not "nothing to prove": poll to the bound
		before.push(s);
		if (s === 200) say(`before ${it.label}: ${it.path}: 200 (present)`);
		else if (!it.definite && s === 404) say(`before ${it.label}: 404 (never made or already gone)`);
		else fail(`${it.label}: the read answered ${s} before the delete, not 200, so a later 404 would prove nothing`);
	}
	for (const it of items) {
		if (!it.del) continue;
		let s = 0;
		try { s = (await call(c, 'DELETE', it.del.path)).status; } catch { s = 0; }
		if ((s < 200 || s >= 300) && s !== 404) fail(`${it.label}: DELETE answered HTTP ${s}`);
		else say(`delete ${it.label}: HTTP ${s}`);
	}
	for (const it of items) {
		let last = 0;
		for (let t = 1; t <= READBACK_TRIES; t++) {
			last = await rd(it);
			if (last === 404) break;
			await sleep(READBACK_SLEEP_MS);
		}
		if (last === 404) say(`after ${it.label}: ${it.path}: 404 (gone)`);
		else fail(`${it.label}: still answers ${last} after ${READBACK_TRIES} reads`);
	}
	// The denominators: the final list calls for the prefix, with their totals.
	const lists = [['workers/scripts', (r) => r.id], ['hyperdrive/configs', (r) => r.name]];
	for (const [path, nameOf] of lists) {
		let r;
		try { r = await call(c, 'GET', `/${path}`); } catch { r = { status: 0, ok: false }; }
		if (!r.ok || !Array.isArray(r.result)) { fail(`${path}: the list could not be read (HTTP ${r.status})`); continue; }
		const mine = r.result.filter((x) => String(nameOf(x) || '').startsWith(NAME_PREFIX));
		if (mine.length) fail(`${path}: ${mine.length} of ${r.result.length} still start with ${NAME_PREFIX}: ${mine.map((x) => nameOf(x)).join(', ')}`);
		else say(`list ${path}: total ${r.result.length}, ${NAME_PREFIX}* ${mine.length}`);
	}
	return res;
}

// ---------- the run ----------
const hex = (n, randomBytes) => Array.from(randomBytes(n), (b) => b.toString(16).padStart(2, '0')).join('');

/** cfg: { token, acct, db, args, fetchImpl, probeFetch, sleep, now, log, writeFile, readText, randomBytes, signal } -> { code, csvRows, lines } */
export async function run(cfg) {
	const { args, log, sleep, probeFetch } = cfg;
	const c = mk(cfg);
	const cleanup = []; // registered BEFORE each create, so a failure in the middle still tears down
	const rows = [];
	let code = 0;
	let tokenValue = null;
	let teardownRes = null;
	try {
		await guardAccount(cfg); // R2: nothing below runs on another account
		tokenValue = hex(32, cfg.randomBytes);
		// A name that exists is not ours: refuse, never delete it.
		// Absent is a 404 with the API's own "no such script" code. A 404 with another code is a wrong path, not absence (fail closed).
		const s0 = await call(c, 'GET', `/workers/scripts/${SCRIPT}/settings`);
		const s0Absent = s0.status === 404 && Array.isArray(s0.errors) && s0.errors.some((e) => e && ABSENT_CODES.includes(e.code));
		if (!s0Absent) throw new Refusal(`${SCRIPT} already exists or cannot be read (HTTP ${s0.status}); refusing, nothing was changed`);
		// A Hyperdrive config that starts bq1211 already exists: not ours to delete (it may hold a password). Fail closed on an unreadable list.
		const pre = await call(c, 'GET', '/hyperdrive/configs');
		if (!pre.ok || !Array.isArray(pre.result)) throw new Refusal(`could not read the Hyperdrive configs (HTTP ${pre.status}); refusing (fail closed)`);
		const left = pre.result.filter((x) => String((x && x.name) || '').startsWith(NAME_PREFIX));
		if (left.length) throw new Refusal(`${left.length} Hyperdrive config(s) already start with ${NAME_PREFIX}; remove them by hand and read them back 404, then run again; refusing, nothing was changed`);
		const sub = await call(c, 'GET', '/workers/subdomain');
		const subdomain = sub.ok && sub.result && typeof sub.result.subdomain === 'string' ? sub.result.subdomain : '';
		if (!/^[a-z0-9-]{1,63}$/.test(subdomain)) throw new Refusal('the account has no workers.dev subdomain readable by this token; refusing');
		const base = `https://${SCRIPT}.${subdomain}.workers.dev/`;
		// Hyperdrive: caching off, its own config, the probe user only.
		cleanup.push({ label: 'hyperdrive config', definite: false, id: null });
		const hd = await call(c, 'POST', '/hyperdrive/configs', { name: HD_NAME, origin: { scheme: 'mysql', host: cfg.db.host, port: cfg.db.port, database: cfg.db.database, user: cfg.db.user, password: cfg.db.password }, caching: { disabled: true } });
		// No id in the answer does not mean no config: a create can land and the answer be lost. The teardown then finds it by exact name (S1).
		if (!hd.ok || !hd.result || !hd.result.id) throw new Error(`hyperdrive create did not answer with an id (HTTP ${hd.status}); the teardown looks for the config by exact name`);
		const hdId = hd.result.id;
		cleanup[0].id = hdId;
		cleanup[0].definite = true;
		const hdRead = await call(c, 'GET', `/hyperdrive/configs/${encodeURIComponent(hdId)}`);
		if (!hdRead.ok || !cachingDisabled(hdRead.result)) throw new Error('the Hyperdrive config does not read back with caching disabled; stopping');
		// The Worker. Registered before the upload.
		cleanup.push({ label: 'worker script', definite: false, script: true });
		const bundle = buildBundle(cfg.readText);
		const upload = async (nonce) => {
			const metadata = {
				main_module: 'index.mjs', compatibility_date: COMPAT_DATE, compatibility_flags: ['nodejs_compat'],
				placement: { region: args.placement }, limits: { cpu_ms: CPU_MS }, tags: [NAME_PREFIX], observability: { enabled: false },
				bindings: [
					{ type: 'hyperdrive', name: 'HYPERDRIVE', id: hdId },
					{ type: 'plain_text', name: 'RUN_NONCE', text: String(nonce) },
					{ type: 'secret_text', name: SECRET, text: tokenValue },
				],
			};
			const form = new FormData();
			form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
			for (const m of bundle) form.append(m.name, new Blob([m.content], { type: m.type }), m.name);
			const r = await call(c, 'PUT', `/workers/scripts/${SCRIPT}`, form);
			if (!r.ok) throw new Error(`worker upload failed (HTTP ${r.status})`);
		};
		await upload(0);
		cleanup[1].definite = true;
		// workers.dev on (the only door), preview URLs off (R4); read back.
		const sd = await call(c, 'POST', `/workers/scripts/${SCRIPT}/subdomain`, { enabled: true, previews_enabled: false });
		const sdr = await call(c, 'GET', `/workers/scripts/${SCRIPT}/subdomain`);
		if (!sd.ok || !sdr.ok || !sdr.result || sdr.result.enabled !== true || sdr.result.previews_enabled !== false) throw new Error('workers.dev did not read back as on with previews off; stopping');
		// The read lags a fresh upload (404 for up to about 20 s): poll to the bound, then read from the answer that is 200.
		let settings = null;
		const rs = await pollUntil200(async () => { settings = await call(c, 'GET', `/workers/scripts/${SCRIPT}/settings`); return settings.status; }, sleep);
		if (rs !== 200) throw new Error(`the Worker settings read answered ${rs} at the read-lag bound (${READ_LAG_BOUND_MS} ms), not 200; stopping`);
		const st = settings.ok && settings.result ? settings.result : null;
		log(`placement as the API reads it: ${JSON.stringify(st && st.placement ? st.placement : null)} (asked ${args.placement})`);
		// S4: the CPU limit is read back, not assumed. S3: Workers Logs (they keep URLs) are off, read back.
		if (!st || !st.limits || st.limits.cpu_ms !== CPU_MS) throw new Error(`the Worker cpu_ms limit does not read back as ${CPU_MS}; stopping`);
		if (!observabilityOff(st.observability)) throw new Error('observability (Workers Logs) does not read back as off; stopping');
		// R4: the stranger. No token, a wrong token, a wrong token in the URL: each a plain 404. Vantage: this host, no credentials.
		// The real token never goes in a URL (Workers Logs keep URLs). That a token in the URL opens nothing is proven offline (probe.test.mjs).
		const pf = (url, headers = {}) => probeFetch(url, { method: 'GET', headers, signal: AbortSignal.timeout(30000) });
		const hello = `${base}?mode=hello`;
		const wrong = 'wrong-' + hex(8, cfg.randomBytes);
		const strangers = [['no token', hello, {}], ['a wrong token', hello, { 'x-probe-token': wrong }], ['a wrong token in the URL', `${hello}&token=${wrong}&x-probe-token=${wrong}`, {}]];
		// workers.dev routing lags a few seconds after the enable (measured 2026-12-11: 404 with body "error code: 1042" at t+0 s, the
		// Worker's own "Not Found" at t+3 s). So wait until the probe is LIVE: the right token (in the header, never the URL) answers 200
		// with this run's nonce, to the same bound as the read lag. The stranger checks below also retry routing refusals to the same bound.
		// A 1042 is not accepted as a response from the Worker.
		let ready = false;
		for (let t = 0; t < READ_LAG_TRIES && !ready; t++) {
			try {
				const r = await pf(hello, { 'x-probe-token': tokenValue });
				if (r.status === 200) { const j = await r.json(); ready = j && j.nonce === 0; }
			} catch { ready = false; }
			if (!ready && t < READ_LAG_TRIES - 1) await sleep(READ_LAG_STEP_MS);
		}
		if (!ready) throw new Error(`the probe was not live (200 with this run's nonce) within the bound of ${READ_LAG_BOUND_MS} ms; stopping`);
		for (const [what, url, headers] of strangers) {
			// A 404 with the body "error code: 1042" is the platform saying the request did not reach the Worker (routing flaps after
			// the enable, measured 2026-12-11), so the check did not RUN. Re-send the SAME request after one step, to the bound. Any other
			// answer is judged once: exactly 404 and "Not Found" passes, anything else is R4 FAIL. Still 1042 at the bound is a stop.
			let r, body, resends = 0;
			for (;;) {
				r = await pf(url, headers);
				body = await r.text();
				if (!(r.status === 404 && body === 'error code: 1042')) break;
				if (resends >= READ_LAG_TRIES - 1) throw new Error(`R4 COULD NOT RUN: ${what} still answered 404 "error code: 1042" (the request never reached the Worker) after ${resends} re-sends over ${READ_LAG_BOUND_MS} ms; stopping, this is not a pass`);
				resends++;
				await sleep(READ_LAG_STEP_MS);
			}
			if (r.status !== 404 || body !== 'Not Found') throw new Error(`R4 FAIL: ${what} answered ${r.status}, not a plain 404; stopping`);
			log(`R4: ${what}: 404 (vantage: this host, public internet, no Cloudflare credentials; ${resends} re-sends on error code 1042)`);
		}
		// Sampling. Cell i % cells for deploy i: the cells interleave, so a slow hour hits all of them alike.
		const seen = new Set();
		const classify = (j) => { const cold = j.seq === 1 && !seen.has(j.iso); seen.add(j.iso); return cold ? 'cold' : 'warm'; };
		let failed = 0, nonce = 0, deploy = 0;
		const total = args.cells.length * args.nCold;
		const q = (cell) => { const [mode, burn] = cell.split(':'); return `${base}?mode=${mode}&burn=${burn}&k=${args.k}&iters=${args.iters}`; };
		const record = (cell, sample, j, temp) => {
			const [mode, burn] = cell.split(':');
			j.st.forEach((s, pos) => rows.push({ ts: new Date(cfg.now()).toISOString(), cell, mode, burn, temp, sample, nonce: j.nonce, iso: j.iso, seq: j.seq, connectMs: j.connectMs, pos, label: s.label, waitMs: s.waitMs, rows: s.rows, bytes: s.bytes }));
		};
		for (let i = 0; i < total; i++) {
			if (cfg.signal && cfg.signal.aborted) throw new Error('aborted by a signal; tearing down');
			const cell = args.cells[i % args.cells.length];
			nonce = i + 1;
			deploy++;
			await upload(nonce);
			let got = null;
			for (let t = 0; t < COLD_POLL_TRIES && !got; t++) {
				const r = await pf(q(cell), { 'x-probe-token': tokenValue });
				const j = r.status === 200 ? await r.json() : null;
				if (!j) break;
				if (j.nonce === nonce) got = j; else await sleep(1000); // still the old version: it is not counted
			}
			if (!got) { failed++; if (failed >= MAX_FAILED_SAMPLES) throw new Error(`${failed} lost samples; stopping`); continue; }
			record(cell, i, got, classify(got));
			for (let w = 0; w < args.warmPer; w++) {
				const r = await pf(q(cell), { 'x-probe-token': tokenValue });
				const j = r.status === 200 ? await r.json() : null;
				if (!j) { failed++; if (failed >= MAX_FAILED_SAMPLES) throw new Error(`${failed} failed samples; stopping`); continue; }
				if (j.nonce === nonce) record(cell, i, j, classify(j));
			}
		}
		log(`sampled: ${deploy} deploys, ${rows.length} statement rows`);
	} catch (e) {
		code = e && e.refusal ? 2 : 1;
		log(`${e && e.refusal ? 'REFUSED' : 'ERROR'}: ${e && e.message ? e.message : 'failed'}`);
	} finally {
		// Teardown runs on every path, a refusal and a signal included.
		const items = [];
		const sc = cleanup.find((x) => x.script);
		if (sc) {
			items.push({ label: 'worker secret PROBE_TOKEN', path: `/workers/scripts/${SCRIPT}/secrets/${SECRET}`, definite: sc.definite, del: null });
			items.push({ label: 'worker script', path: `/workers/scripts/${SCRIPT}/settings`, definite: sc.definite, del: { path: `/workers/scripts/${SCRIPT}?force=true` } });
		}
		const hcl = cleanup.find((x) => x.label === 'hyperdrive config');
		const addHd = (id, definite) => items.push({ label: 'hyperdrive config', path: `/hyperdrive/configs/${encodeURIComponent(id)}`, definite, del: { path: `/hyperdrive/configs/${encodeURIComponent(id)}` } });
		if (hcl && hcl.id) addHd(hcl.id, hcl.definite);
		// Delete order is item order: the script first (it holds the binding and the secret and the workers.dev name), the config after.
		try {
			if (cfg.acct && /^[0-9a-f]{32}$/.test(cfg.acct) && cfg.acct.startsWith(TEST_ACCOUNT_PREFIX) && (items.length || hcl || code !== 2)) {
				if (hcl && !hcl.id) { // S1: the create was tried and no id came back. Find the config by exact name; delete it and read it back by the same call.
					let lr;
					try { lr = await call(c, 'GET', '/hyperdrive/configs'); } catch { lr = { ok: false, status: 0 }; }
					if (!lr.ok || !Array.isArray(lr.result)) { code = 1; log(`TEARDOWN FAIL: hyperdrive/configs: the list could not be read (HTTP ${lr.status}), so a config whose create answer was lost cannot be found`); }
					else {
						const hits = lr.result.filter((x) => x && x.name === HD_NAME && typeof x.id === 'string' && x.id);
						log(`hyperdrive config: no id came back from the create; ${hits.length} found by exact name ${HD_NAME}`);
						for (const h of hits) addHd(h.id, true);
					}
				}
				teardownRes = await teardown(c, items, { sleep, log });
				if (!teardownRes.ok) code = 1;
			}
		} catch (e) { code = 1; log(`TEARDOWN ERROR: ${e && e.message ? e.message : 'failed'}`); }
	}
	if (rows.length) {
		const csv = [CSV_HEADER, ...rows.map(toCsvRow)].join('\n') + '\n';
		await cfg.writeFile(args.out, csv);
		for (const l of formatTables(rows)) log(l);
	}
	return { code, rows, teardown: teardownRes };
}
