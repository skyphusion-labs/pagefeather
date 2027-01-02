// The Experiment 1 runner: cold and warm samples on throwaway sites that already exist. README.md holds the rules.
//
//   node runner.mjs config --in <rendered wrangler config> --out <new file> --approach a|b    files only
//   node runner.mjs plan   --cell 1..4 [--cold 36] [--warm 200]     both sittings together, prints the size, no network
//   node runner.mjs run    --setup setup.json --page front --out run.jsonl --until <UTC time>
//                          [--purpose result|pilot|trial] [--cold n] [--warm n]
//   A run is one sitting. The sizes of a sitting default to 18 and 100 for a result, 10 and 200 for a pilot, 3 and 3 for a trial.
//   A result and a pilot need a second sitting 4 hours later, with the sites in the setup file in the reverse order.
//
// setup.json: { "cell": 1, "account": "<id>", "sites": [{ "copy": "1", "name": "cold-...", "url": "https://..." }, ...] }
// Environment: CLOUDFLARE_API_TOKEN, and COLD_OPERATOR_TOKEN, COLD_ADMIN_USER, COLD_ADMIN_PASS of the throwaway sites.
// It deploys, creates and deletes no site. It sets one secret, COLD_NONCE, which makes a new version of the same code.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { createHmac, randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export class Refusal extends Error {}
export const CELLS = Object.freeze({
	1: { approach: 'b', woo: false }, 2: { approach: 'a', woo: true }, 3: { approach: 'a', woo: false }, 4: { approach: 'b', woo: true },
});
export const PAGES = Object.freeze({
	front: { path: '/', guest: true, has: '</html>' },
	admin: { path: '/wp-admin/', has: 'id="wpadminbar"' },
	edit: { path: '/wp-admin/edit.php', has: 'id="wpadminbar"' },
	woo: { path: '/wp-admin/admin.php?page=wc-admin', has: 'id="wpadminbar"', woo: true },
	// "Silence is golden": starts PHP through the normal path, loads no WordPress, prints nothing.
	start: { path: '/wp-content/index.php', guest: true, empty: true },
});
export const NAME_PREFIX = 'cold-';
export const QUIET_MS = 30000;
export const NONCE_WAIT_MS = 330000; // an object can keep the old code for up to 300 s
export const MAX_TRIES = 3; // per cold sample
export const MAX_FAILED = 5; // failed requests in a row
export const MAX_LOAD = 8;
const MEMORY_TEXT = "Durable Object's isolate exceeded its memory limit and was reset";
const KEEP = ['x-boot', 'x-runtime-recycled', 'x-isolate-retry', 'x-isolate-reset', 'cf-ray', 'content-encoding'];

// ---------- config ----------
const MAIN = { a: 'index-a-lean.js', b: 'index.js' };
/** The rendered config with main pointed at the test entry. Nothing else changes. The file must stay in runtime/. */
export function testConfig(toml, approach) {
	if (!MAIN[approach]) throw new Refusal('--approach is a or b');
	const mains = toml.match(/^main = .*$/gm) || [];
	if (mains.length !== 1 || mains[0] !== `main = "${MAIN[approach]}"`) throw new Refusal(`the config must have one line: main = "${MAIN[approach]}"`);
	const name = (toml.match(/^name = "([^"]*)"$/m) || [])[1] || '';
	if (!name.startsWith(NAME_PREFIX)) throw new Refusal(`the site name must start with ${NAME_PREFIX}`);
	return toml.replace(mains[0], `main = "../research/cold-start/entry-${approach}.mjs"`);
}

// ---------- plan ----------
/** The start-only page runs once per approach, in the first cell of that approach. */
export function pagesOf(cell) {
	return ['front', 'admin', 'edit', ...(CELLS[cell].woo ? ['woo'] : []), ...(Number(cell) <= 2 ? ['start'] : [])];
}
export const kindsOf = (cell, page) => (page === 'start' || CELLS[cell].approach === 'a' ? ['new'] : ['new', 'quiet']);
export function plan(cell, cold = 36, warm = 200) {
	if (!CELLS[cell]) throw new Refusal('--cell is 1 to 4');
	const pages = pagesOf(cell).map((page) => {
		const quiet = kindsOf(cell, page).includes('quiet') ? cold : 0;
		return { page, uploads: 2 * cold, quiet: 2 * quiet, warm: page === 'start' ? 0 : 2 * warm, quietWaitMin: (2 * quiet * QUIET_MS) / 60000 };
	});
	const sum = (k) => pages.reduce((a, p) => a + p[k], 0);
	return { cell: Number(cell), ...CELLS[cell], copies: 2, sittings: 2, pages, uploads: sum('uploads'), samples: sum('uploads') + sum('quiet') + sum('warm'), quietWaitMin: sum('quietWaitMin') };
}

// ---------- one request ----------
/** One GET or POST on a new connection. The time ends at the last byte. It follows no redirect. */
export function request(url, { method = 'GET', headers = {}, body, timeoutMs = 120000 } = {}) {
	return new Promise((resolve) => {
		const t0 = performance.now();
		const at = Date.now();
		let ttfbMs;
		const done = (r) => resolve({ at, totalMs: Math.round((performance.now() - t0) * 10) / 10, ttfbMs, ...r });
		const lib = url.startsWith('https:') ? https : http;
		const req = lib.request(url, { method, agent: false, headers: { 'accept-encoding': 'gzip', ...headers } }, (res) => {
			ttfbMs = Math.round((performance.now() - t0) * 10) / 10;
			const chunks = [];
			res.on('data', (c) => chunks.push(c));
			res.on('error', (e) => { clearTimeout(timer); done({ status: 0, error: String(e.code || e.message), headers: {} }); });
			res.on('end', () => {
				const raw = Buffer.concat(chunks);
				clearTimeout(timer);
				done({ status: res.statusCode, headers: res.headers, bytes: raw.length, raw });
			});
		});
		const timer = setTimeout(() => req.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })), timeoutMs);
		req.on('error', (e) => { clearTimeout(timer); done({ status: 0, error: String(e.code || e.message), headers: {} }); });
		req.end(body);
	});
}
const textOf = (r) => {
	try { return (r.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(r.raw) : r.raw || Buffer.alloc(0)).toString('utf8'); } catch { return ''; }
};
const json = (v) => { try { return JSON.parse(v); } catch { return undefined; } };

/** The record of one request: numbers, ids and the kept headers. Never a cookie, a token or a page body. */
export function record(approach, page, r) {
	const h = r.headers || {};
	const text = textOf(r);
	const perf = json(h['x-perf']) || {};
	const worker = json(h['x-perf-worker']) || {};
	const def = PAGES[page];
	const rec = {
		at: r.at, totalMs: r.totalMs, ttfbMs: r.ttfbMs, status: r.status, error: r.error, bytes: r.bytes,
		h: Object.fromEntries(KEEP.filter((k) => h[k] !== undefined).map((k) => [k, h[k]])),
		colo: worker.colo, gateway: json(h['x-cold-gateway']), object: json(h['x-cold-object']),
		boot: h['x-boot'] === undefined ? undefined : Number(h['x-boot']),
		iso: approach === 'b' ? perf.iso : worker.iso, isoAgeS: perf.isoAgeS, rt: perf.rt,
		memLive: perf.mem?.runtimes?.memLive, retiredMem: perf.mem?.runtimes?.retiredMem,
	};
	if (text.includes(MEMORY_TEXT)) rec.failed = 'memory-reset';
	else if (r.status !== 200) rec.failed = `status-${r.status}`;
	else if (def.empty ? text !== '' : !text.includes(def.has)) rec.failed = 'wrong-page';
	return rec;
}

/** Why this request is not a sample of its kind, or null. `last` is the request before it on the same site. */
export function judge(approach, kind, rec, { nonce, last, seen }) {
	if (rec.failed) return rec.failed;
	if (rec.h['x-isolate-retry'] !== undefined) return 'retried';
	if (rec.h['x-isolate-reset'] !== undefined) return 'reset';
	const php = approach === 'b' ? rec.object : rec.gateway; // where PHP runs
	if (!rec.gateway || !php || !rec.iso || (rec.boot !== 0 && rec.boot !== 1)) return 'no-proof';
	if (php.nonce !== nonce) return 'old-version'; // the code is the same in every version, so an older outer Worker is fine
	if (kind === 'warm') {
		if (rec.boot !== 0) return 'booted';
		return approach === 'b' && !(last && last.iso === rec.iso) ? 'other-isolate' : null;
	}
	if (rec.boot !== 1) return 'not-cold';
	// The engine's age counter starts again with the object, so it can only hold this request's own time.
	if (approach === 'b' && !(rec.isoAgeS <= Math.ceil(rec.totalMs / 1000))) return 'old-engine';
	if (kind === 'new') {
		if (seen.has(rec.iso)) return 'known-isolate';
		return php.seq === 1 ? null : 'not-first';
	}
	if (!last || last.failed || last.h['x-runtime-recycled'] !== undefined || last.h['x-isolate-reset'] !== undefined) return 'bad-request-before';
	return last.iso === rec.iso ? null : 'other-isolate';
}

// ---------- Cloudflare ----------
/** Names of the settings that are not the same in two read-backs. Never a value. */
export function differ(a, b) {
	const flat = (x) => ({ ...x.text, ...Object.fromEntries(['logs', 'placement', 'limits', 'bindings', 'compat'].map((k) => [k, JSON.stringify(x[k])])) });
	const [x, y] = [flat(a), flat(b)];
	return [...new Set([...Object.keys(x), ...Object.keys(y)])].filter((k) => x[k] !== y[k]);
}
const PLAIN = /^(on|off|true|false|\d{1,9})$/i;
export function cloudflare({ account, token, fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
	// Every call is a read or sets the same value again, so a retry is safe.
	const call = async (method, p, body) => {
		for (let i = 0; ; i++) {
			const r = await once(method, p, body).catch((e) => ({ again: true, error: new Error(`no answer from Cloudflare (${e && e.name})`) }));
			if (!r.error) return r.result;
			if (!r.again || i >= 3) throw r.error;
			await sleep(Math.min(60000, Math.max(2000 * 2 ** i, (r.after || 0) * 1000)));
		}
	};
	const once = async (method, p, body) => {
		const res = await fetchImpl(`https://api.cloudflare.com/client/v4${p}`, {
			method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
			body: body && JSON.stringify(body), signal: AbortSignal.timeout(60000),
		});
		const d = await res.json().catch(() => null);
		if (res.ok && d && d.success === true) return { result: d.result };
		const error = new Error(`Cloudflare answered ${res.status} to ${method} ${p.split('/').pop().split('?')[0]}`);
		return { error, again: res.status === 429 || res.status >= 500, after: Number(res.headers && res.headers.get('retry-after')) };
	};
	return {
		async guard() {
			const ids = (await call('GET', '/accounts?per_page=50')).map((a) => a.id);
			if (ids.length !== 1 || ids[0] !== account) throw new Refusal('the token must reach the named account and no other');
		},
		/** The account's own name in <site>.<name>.workers.dev. */
		async subdomain() {
			const { subdomain } = (await call('GET', `/accounts/${account}/workers/subdomain`)) || {};
			if (!/^[a-z0-9-]+$/.test(subdomain || '')) throw new Refusal('the account has no workers.dev subdomain');
			return subdomain;
		},
		/**
		 * logs: invocation logs are on and nothing is sampled out; without this no sample can join. vars: the plain
		 * settings of the deployed version. text: the same with the full values, for differ() only.
		 * full: every binding with its ids. text and full are never written; the start line has only a keyed digest of them.
		 */
		async settings(name) {
			const r = await call('GET', `/accounts/${account}/workers/scripts/${name}/settings`);
			const o = r.observability || {};
			const l = o.logs || {};
			const full = (v) => v === undefined || v === null || v === 1;
			const bound = (r.bindings || []).filter((x) => x.name !== 'COLD_NONCE').sort((x, y) => (x.name < y.name ? -1 : 1));
			const vars = {}, text = {};
			for (const x of bound) {
				if (x.type !== 'plain_text') continue;
				vars[x.name] = PLAIN.test(x.text) || x.name === 'PHP_LOCATION' ? x.text : '(set)';
				text[x.name] = String(x.text).replaceAll(name, '<site>'); // a copy may carry its own name
			}
			const place = Object.fromEntries(['mode', 'region', 'host', 'hostname', 'hint'].filter((k) => r.placement && r.placement[k]).map((k) => [k, k.startsWith('host') ? '(set)' : r.placement[k]]));
			for (const k of ['host', 'hostname']) if (r.placement && r.placement[k]) text[`placement.${k}`] = r.placement[k];
			return {
				logs: o.enabled === true && l.enabled === true && l.invocation_logs === true && full(o.head_sampling_rate) && full(l.head_sampling_rate),
				vars, text, full: bound, placement: place, limits: r.limits || {}, bindings: bound.map((x) => `${x.type} ${x.name}`),
				compat: [r.compatibility_date, ...(r.compatibility_flags || [])],
			};
		},
		setNonce: (name, text) => call('PUT', `/accounts/${account}/workers/scripts/${name}/secrets`, { name: 'COLD_NONCE', text, type: 'secret_text' }),
	};
}

// ---------- login ----------
export async function login(send, site, user, pass) {
	const jar = new Map();
	const keep = (r) => { for (const c of r.headers['set-cookie'] || []) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1)); } };
	const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
	keep(await send(`${site.url}/wp-login.php`));
	const body = new URLSearchParams({ log: user, pwd: pass, 'wp-submit': 'Log In', redirect_to: '/wp-admin/', testcookie: '1' }).toString();
	const r = await send(`${site.url}/wp-login.php`, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookie() } });
	keep(r);
	if (r.status !== 302 || ![...jar.keys()].some((k) => k.startsWith('wordpress_logged_in_'))) throw new Refusal(`copy ${site.copy}: the login did not work (HTTP ${r.status})`);
	return cookie();
}

// ---------- run ----------
export function checkSetup(s, purpose) {
	if (!s || !CELLS[s.cell]) throw new Refusal('setup: cell is 1 to 4');
	if (!/^[0-9a-f]{32}$/.test(s.account || '')) throw new Refusal('setup: account is not an account id');
	const sites = Array.isArray(s.sites) ? s.sites : [];
	const want = 2;
	if (sites.length !== want) throw new Refusal(`setup: a ${purpose} run needs ${want} sites`);
	for (const x of sites) {
		if (!/^[a-z0-9-]+$/.test(x.name || '') || !x.name.startsWith(NAME_PREFIX)) throw new Refusal(`setup: a site name must start with ${NAME_PREFIX}`);
		const u = new URL(x.url);
		if (u.protocol !== 'https:' || !u.hostname.startsWith(`${x.name}.`) || !u.hostname.endsWith('.workers.dev') || u.origin !== x.url) throw new Refusal('setup: a site url is https://<name>.<subdomain>.workers.dev with no path');
	}
	if (new Set(sites.map((x) => x.name)).size !== want || new Set(sites.map((x) => String(x.copy))).size !== want) throw new Refusal('setup: two sites share a name or a copy');
}

/** Cold samples of each kind and warm ones, per copy in one sitting. A result may have more, a pilot has exactly these. */
export const SIZES = Object.freeze({ result: [18, 100], pilot: [10, 200], trial: [3, 3] });

/**
 * One sitting of one page: every kind, both copies, in one slot. A result and a pilot are two sittings. Each round of each copy: a new isolate, its warm samples, then a
 * quiet sample on b-dosql. The order of the copies flips each round. deps holds every side effect.
 */
export async function run(cfg, deps) {
	const { setup, page, purpose = 'result', cold = SIZES.result[0], warm = SIZES.result[1], untilMs } = cfg;
	const { send, api, write, sleep, now, load, nonce: newNonce } = deps;
	if (!['result', 'pilot', 'trial'].includes(purpose)) throw new Refusal('--purpose is result, pilot or trial');
	checkSetup(setup, purpose);
	const { approach } = CELLS[setup.cell];
	if (!pagesOf(setup.cell).includes(page)) throw new Refusal(`cell ${setup.cell} has no page ${page}`);
	if (!(untilMs > now())) throw new Refusal('--until is not in the future');
	if (!(cold >= 1) || !(warm >= 0)) throw new Refusal('--cold and --warm are counts');
	const warmAll = page === 'start' ? 0 : warm;
	if (purpose === 'result' && (cold < SIZES.result[0] || (page !== 'start' && warmAll < SIZES.result[1]))) throw new Refusal('a result needs at least 18 cold and 100 warm samples per copy in each sitting');
	if (purpose === 'pilot' && (cold !== SIZES.pilot[0] || warmAll !== SIZES.pilot[1] || page !== 'front' || Number(setup.cell) !== 1)) throw new Refusal('a pilot is 10 cold samples of each kind and 200 warm ones per copy in each sitting, on the front page of cell 1');
	const quietClient = () => { if (load() >= MAX_LOAD) throw new Refusal(`the load average is ${MAX_LOAD} or more`); };
	quietClient();
	const kinds = kindsOf(setup.cell, page);
	const def = PAGES[page];
	const runId = newNonce();
	const sites = setup.sites.map((s) => ({ ...s, copy: String(s.copy), nonce: null, last: null }));
	const seen = new Set();
	const counts = {};
	let n = 0, failedInRow = 0;
	const inSlot = () => { if (now() >= untilMs) throw new Refusal('the time slot ended'); };

	await api.guard();
	const sub = await api.subdomain(); // the operator token goes to these addresses, so they must be the account's own
	for (const s of sites) if (new URL(s.url).hostname !== `${s.name}.${sub}.workers.dev`) throw new Refusal(`copy ${s.copy}: the url is not on the workers.dev subdomain of the named account`);
	const settings = {};
	for (const s of sites) {
		const got = settings[s.copy] = await api.settings(s.name);
		if (!got.logs) throw new Refusal(`copy ${s.copy}: invocation logs are not fully on`);
	}
	const unlike = differ(settings[sites[0].copy], settings[sites.at(-1).copy]);
	if (unlike.length) throw new Refusal(`the two copies do not have the same settings: ${unlike.join(', ')}`);
	// Shows that a later sitting has the same site, full values and binding ids, without showing any of them.
	const digest = (s, got) => createHmac('sha256', cfg.operatorToken).update(JSON.stringify([s.name, got], (_, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => (x < y ? -1 : 1))) : v))).digest('hex').slice(0, 16);
	const same = Object.fromEntries(sites.map((s) => [s.copy, digest(s, settings[s.copy])]));
	const { text: _text, full: _full, ...shown } = settings[sites[0].copy];
	write({ t: 'start', run: runId, cell: Number(setup.cell), approach, woo: CELLS[setup.cell].woo, page, purpose, cold, warm: warmAll, kinds, copies: sites.map((s) => s.copy), settings: shown, same, at: now() });

	const ask = async (site, kind, round) => {
		inSlot();
		quietClient();
		const id = `${runId}-${++n}`;
		const url = site.url + def.path + (page === 'front' ? `?nocache=${id}` : '');
		const headers = { 'x-spike-token': cfg.operatorToken, 'x-mem-ledger': '1', 'x-perf-id': id, ...(def.guest ? {} : { cookie: site.cookie }) };
		const rec = record(approach, page, await send(url, { headers }));
		const why = judge(approach, kind, rec, { nonce: site.nonce, last: site.last, seen });
		write({ t: 'req', id, copy: site.copy, page, kind, round, ...rec, load1: load(), accepted: why === null, why: why || undefined });
		if (rec.iso) seen.add(rec.iso);
		site.last = rec;
		failedInRow = rec.failed ? failedInRow + 1 : 0;
		if (failedInRow >= MAX_FAILED) throw new Refusal(`${MAX_FAILED} requests in a row failed`);
		if (why === 'no-proof') throw new Refusal('an answer carries no proof of its version and isolate');
		if (why === null) counts[`${site.copy}/${kind}`] = (counts[`${site.copy}/${kind}`] || 0) + 1;
		return why;
	};
	const newIsolate = async (site, round) => {
		for (let i = 0; i < MAX_TRIES; i++) {
			inSlot();
			site.nonce = newNonce();
			write({ t: 'nonce', copy: site.copy, round, nonce: site.nonce, at: now() });
			await api.setNonce(site.name, site.nonce);
			const end = now() + NONCE_WAIT_MS;
			// Until the new version has answered, an old answer or a failed one (the swap can cut a request) only means wait.
			let waiting;
			do {
				if ((await ask(site, 'new', round)) === null) return;
				waiting = ((approach === 'b' ? site.last.object : site.last.gateway) || {}).nonce !== site.nonce;
				if (waiting) await sleep(2000);
			} while (waiting && now() < end);
			if (waiting) throw new Refusal('the new version did not answer in time');
		}
		throw new Refusal(`copy ${site.copy}: no new-isolate sample in ${MAX_TRIES} uploads`);
	};
	const warmOnes = async (site, round, quota) => {
		let bad = 0;
		const end = now() + NONCE_WAIT_MS;
		for (let got = 0; got < quota;) {
			const why = await ask(site, 'warm', round);
			if (why === null) got++;
			else if (why === 'old-version') { // an isolate of the version before still answers: the swap is not over
				if (now() >= end) throw new Refusal('the old version still answers');
				await sleep(2000);
			}
			else if (++bad > quota + MAX_TRIES) throw new Refusal(`copy ${site.copy}: the site does not stay warm`);
		}
	};
	const quiet = async (site, round) => {
		for (let i = 0; i < MAX_TRIES; i++) {
			await sleep(QUIET_MS);
			if ((await ask(site, 'quiet', round)) === null) return;
		}
		throw new Refusal(`copy ${site.copy}: no quiet sample in ${MAX_TRIES} waits`);
	};

	let stop = null;
	try {
		if (!def.guest) for (const s of sites) s.cookie = await login(send, s, cfg.adminUser, cfg.adminPass);
		for (let round = 0; round < cold; round++) {
			for (const site of round % 2 ? [...sites].reverse() : sites) {
				await newIsolate(site, round);
				const quota = Math.floor(((round + 1) * warmAll) / cold) - Math.floor((round * warmAll) / cold);
				await warmOnes(site, round, quota);
				if (kinds.includes('quiet')) await quiet(site, round);
			}
		}
		for (const s of sites) {
			const got = await api.settings(s.name);
			const changed = differ(settings[s.copy], got);
			if (!changed.length && digest(s, got) !== same[s.copy]) changed.push('a binding');
			if (changed.length) throw new Refusal(`copy ${s.copy}: the settings changed during the run: ${changed.join(', ')}`);
		}
	} catch (e) {
		stop = e instanceof Refusal ? e.message : `error: ${e && e.message}`;
	}
	const end = { t: 'end', complete: stop === null, stop: stop || undefined, counts, at: now() };
	write(end);
	return end;
}

// ---------- command line ----------
export function args(argv) {
	const o = {};
	for (let i = 0; i < argv.length; i += 2) {
		if (!/^--[a-z]+$/.test(argv[i]) || argv[i + 1] === undefined) throw new Refusal(`not understood: ${argv[i]}`);
		o[argv[i].slice(2)] = argv[i + 1];
	}
	return o;
}
export const need = (o, k, from = '--') => { if (!o[k]) throw new Refusal(`${from}${k} is missing`); return o[k]; };
export const count = (v, d) => { if (v === undefined) return d; if (!/^\d+$/.test(v)) throw new Refusal(`not a count: ${v}`); return Number(v); };

export async function main(argv, env = process.env) {
	const [cmd, ...rest] = argv;
	const o = args(rest);
	if (cmd === 'config') {
		const from = path.resolve(need(o, 'in')), to = path.resolve(need(o, 'out'));
		if (path.dirname(from) !== path.dirname(to) || path.basename(path.dirname(to)) !== 'runtime' || !/^wrangler\.deploy\..+\.toml$/.test(path.basename(to))) throw new Refusal('--in and --out are both runtime/wrangler.deploy.<name>.toml');
		fs.writeFileSync(to, testConfig(fs.readFileSync(from, 'utf8'), o.approach), { flag: 'wx', mode: 0o600 });
		return 0;
	}
	if (cmd === 'plan') {
		console.log(JSON.stringify(plan(need(o, 'cell'), count(o.cold, 36), count(o.warm, 200)), null, 2));
		return 0;
	}
	if (cmd !== 'run') throw new Refusal('the commands are config, plan and run');
	const until = need(o, 'until');
	if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d)?Z$/.test(until)) throw new Refusal('--until is a UTC time such as 2027-01-31T18:00Z');
	const setup = JSON.parse(fs.readFileSync(need(o, 'setup'), 'utf8'));
	const out = need(o, 'out');
	if (fs.existsSync(out)) throw new Refusal('the --out file exists');
	let fd; // opened at the first record, so a refused start leaves no file
	const purpose = o.purpose || 'result';
	const [cold, warm] = SIZES[purpose] || SIZES.result;
	const end = await run({
		setup, page: need(o, 'page'), purpose, cold: count(o.cold, cold), warm: count(o.warm, warm), untilMs: Date.parse(until),
		operatorToken: need(env, 'COLD_OPERATOR_TOKEN', ''), adminUser: env.COLD_ADMIN_USER, adminPass: env.COLD_ADMIN_PASS,
	}, {
		send: request, api: cloudflare({ account: setup.account, token: need(env, 'CLOUDFLARE_API_TOKEN', '') }),
		write: (x) => fs.writeSync(fd ??= fs.openSync(out, 'wx', 0o600), `${JSON.stringify(x)}\n`), sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
		now: Date.now, load: () => Math.round(os.loadavg()[0] * 100) / 100, nonce: () => `c${randomBytes(6).toString('hex')}`,
	});
	console.log(JSON.stringify(end));
	return end.complete ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
	main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => {
		console.error(e instanceof Refusal ? `refused: ${e.message}` : String(e && e.message));
		process.exitCode = 2;
	});
}
