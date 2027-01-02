// The Experiment 2a runner: load a page, wait, load it again, on throwaway b-dosql sites that already exist.
// README.md holds the rules. gaps.py exports the logs and judges the run.
//
//   node gaps.mjs plan --sites 2 [--samples 10]                                 prints the size, no network
//   node gaps.mjs run  --setup setup.json --out run.jsonl --until <UTC time> [--purpose result|trial] [--seed n]
//   A result takes 10 samples of each gap in each arm, a trial 3. --sites is the number of sites in each arm.
//
// setup.json: { "account": "<id>", "sites": [{ "arm": "shipped", "copy": "1", "name": "cold-...", "url": "https://..." }, ...] }
// Environment: CLOUDFLARE_API_TOKEN, and COLD_OPERATOR_TOKEN of the throwaway sites.
// It deploys, creates, changes and deletes no site.
import fs from 'node:fs';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { Refusal, MAX_FAILED, MAX_LOAD, MAX_TRIES, NAME_PREFIX, args, cloudflare, count, differ, need, record, request } from './runner.mjs';

export const GAPS = Object.freeze([3, 8, 15, 30, 60, 120, 300]); // seconds
export const SAMPLES = Object.freeze({ result: 10, trial: 3 }); // of each gap in each arm
export const OUT_MS = 86400000; // CRON_INTERVAL_MS of the pushed-out arm: the longest that the product takes
export const LATE_MS = 1000;
const ARMS = ['shipped', 'out'];
const AGAIN_MS = 5000; // the wait after a failed page, so that one short network fault does not end the run
const PAGE_MS = 5000; // the plan's room for one page load

/** The gaps of each round. The same seed gives the same order. */
export function order(seed, copy, rounds) {
	let x = (Math.imul(seed, 2654435761) ^ Math.imul(copy + 1, 1597334677)) >>> 0;
	const random = () => { // mulberry32
		x = (x + 0x6d2b79f5) >>> 0;
		let t = Math.imul(x ^ (x >>> 15), x | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	return Array.from({ length: rounds }, () => {
		const g = [...GAPS];
		for (let i = g.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [g[i], g[j]] = [g[j], g[i]]; }
		return g;
	});
}

export function plan(sites, samples = SAMPLES.result) {
	if (!(sites >= 1) || samples % sites) throw new Refusal(`--sites must divide the ${samples} samples of a gap`);
	const rounds = samples / sites;
	const waitS = rounds * GAPS.reduce((a, b) => a + b, 0);
	return { arms: ARMS, sitesPerArm: sites, gaps: GAPS, samples, rounds, pages: 2 * (sites + samples * GAPS.length), minutes: Math.ceil((waitS * 1000 + (rounds * GAPS.length + 1) * PAGE_MS) / 60000) };
}

export function checkSetup(s, samples) {
	if (!s || !/^[0-9a-f]{32}$/.test(s.account || '')) throw new Refusal('setup: account is not an account id');
	const sites = Array.isArray(s.sites) ? s.sites : [];
	for (const x of sites) {
		if (!ARMS.includes(x.arm)) throw new Refusal('setup: an arm is shipped or out');
		if (!/^[a-z0-9-]+$/.test(x.name || '') || !x.name.startsWith(NAME_PREFIX)) throw new Refusal(`setup: a site name must start with ${NAME_PREFIX}`);
	}
	const copies = (arm) => sites.filter((x) => x.arm === arm).map((x) => String(x.copy)).sort();
	const [a, b] = ARMS.map(copies);
	if (!a.length || a.join() !== b.join() || new Set(a).size !== a.length) throw new Refusal('setup: both arms need the same copies, each once');
	if (new Set(sites.map((x) => x.name)).size !== sites.length) throw new Refusal('setup: two sites share a name');
	return plan(a.length, samples);
}

/** One arm may differ from the other in CRON_INTERVAL_MS only. Returns what is wrong, or null. */
export function unlikeArms(shipped, out) {
	const KEY = 'CRON_INTERVAL_MS';
	const [s, o] = [shipped, out].map((x) => (x.vars || {})[KEY]);
	if (s !== undefined && s !== '60000') return `the shipped arm has ${KEY} set`;
	if (o !== String(OUT_MS)) return `the pushed-out arm needs ${KEY}=${OUT_MS}`;
	const rest = (x) => ({ ...x, text: Object.fromEntries(Object.entries(x.text || {}).filter(([k]) => k !== KEY)), bindings: (x.bindings || []).filter((b) => b !== `plain_text ${KEY}`) });
	const names = differ(rest(shipped), rest(out));
	return names.length ? `the two arms differ in more than ${KEY}: ${names.join(', ')}` : null;
}

const proof = (r) => Boolean(r.gateway && r.object && r.object.obj && r.object.build && r.iso && Number.isInteger(r.rt) && (r.boot === 0 || r.boot === 1));
const died = (r) => r.h['x-isolate-retry'] !== undefined || r.h['x-isolate-reset'] !== undefined;
/** PHP was alive when this answer ended, as far as the answer tells. Only then can a gap start here. */
export const canStart = (r) => !r.failed && !died(r) && proof(r) && r.h['x-runtime-recycled'] === undefined;

/**
 * What a gap did. result null: the gap was not a quiet gap of its length, so it is no sample and is taken again.
 * Everything else that is not warm is "lost". kind says how: php, isolate, retried, failed or no-answer.
 */
export function outcome(before, after, gapS) {
	const gapMs = after.at - (before.at + before.totalMs);
	const no = (why) => ({ gapMs: Math.round(gapMs), result: null, why });
	if (gapMs < gapS * 1000 - 50 || gapMs > gapS * 1000 + LATE_MS) return no('not-the-gap');
	const lost = (kind) => ({ gapMs: Math.round(gapMs), result: 'lost', kind });
	if (after.status === 0) return lost('no-answer'); // it can also be the client's network, so the judge tests whether these decide
	if (after.failed) return lost('failed');
	if (died(after)) return lost('retried');
	if (!proof(after)) return no('no-proof');
	const same = after.iso === before.iso;
	if (after.object.seq !== (same ? before.object.seq + 1 : 1)) return no('other-request');
	if (!same) return lost('isolate');
	return after.boot === 0 && after.rt === before.rt ? { gapMs: Math.round(gapMs), result: 'warm' } : lost('php');
}

/** All sites side by side, so both arms meet the same hour. A site takes one gap at a time. deps holds every side effect. */
export async function run(cfg, deps) {
	const { setup, purpose = 'result', untilMs, seed } = cfg;
	const { send, api, write, sleep, now, load, nonce } = deps;
	if (!SAMPLES[purpose]) throw new Refusal('--purpose is result or trial');
	if (!Number.isInteger(seed)) throw new Refusal('--seed is a whole number');
	const size = checkSetup(setup, SAMPLES[purpose]);
	if (!(untilMs >= now() + size.minutes * 60000)) throw new Refusal(`the time to --until is shorter than the ${size.minutes} minutes of the run`);
	const quietClient = () => { if (load() >= MAX_LOAD) throw new Refusal(`the load average is ${MAX_LOAD} or more`); };
	quietClient();
	await api.guard();
	const sub = await api.subdomain(); // the operator token goes to these addresses, so they must be the account's own
	const copies = [...new Set(setup.sites.map((s) => String(s.copy)))].sort();
	const sites = setup.sites.map((s) => ({ ...s, copy: String(s.copy), failed: 0, n: 0 }));
	for (const s of sites) if (s.url !== `https://${s.name}.${sub}.workers.dev`) throw new Refusal(`${s.name}: the url is not https://<name>.<subdomain of the account>.workers.dev`);
	const settings = new Map();
	for (const s of sites) {
		settings.set(s, await api.settings(s.name));
		if (!settings.get(s).logs) throw new Refusal(`${s.name}: invocation logs are not fully on`);
	}
	const first = Object.fromEntries(ARMS.map((arm) => [arm, settings.get(sites.find((s) => s.arm === arm))]));
	for (const s of sites) {
		const names = differ(first[s.arm], settings.get(s));
		if (names.length) throw new Refusal(`the sites of the ${s.arm} arm do not have the same settings: ${names.join(', ')}`);
	}
	const wrong = unlikeArms(first.shipped, first.out);
	if (wrong) throw new Refusal(wrong);

	const runId = nonce();
	const orders = Object.fromEntries(copies.map((c, i) => [c, order(seed, i, size.rounds)]));
	const shown = Object.fromEntries(ARMS.map((arm) => { const { text: _unwritten, ...x } = first[arm]; return [arm, x]; }));
	write({ t: 'start', run: runId, purpose, samples: size.samples, gaps: GAPS, seed, orders, sites: sites.map(({ arm, copy }) => ({ arm, copy })), settings: shown, at: now() });

	const halt = new AbortController();
	const counts = {};
	let build, n = 0;
	const ask = async (site) => {
		halt.signal.throwIfAborted();
		if (now() >= untilMs) throw new Refusal('the time slot ended');
		quietClient();
		const id = `${runId}-${++n}`;
		const rec = record('b', 'front', await send(`${site.url}/?nocache=${id}`, { headers: { 'x-spike-token': cfg.operatorToken, 'x-mem-ledger': '1', 'x-perf-id': id } }));
		return { id, arm: site.arm, copy: site.copy, ...rec, load1: load() };
	};
	/** After the record is written: the reasons to end the run. */
	const check = (site, rec) => {
		site.failed = rec.failed ? site.failed + 1 : 0;
		if (site.failed >= MAX_FAILED) throw new Refusal(`${site.arm} ${site.copy}: ${MAX_FAILED} requests in a row failed`);
		if (rec.failed || died(rec)) return;
		if (!proof(rec)) throw new Refusal(`${site.arm} ${site.copy}: an answer carries no proof of its object, build and isolate`);
		build ??= rec.object.build;
		if (rec.object.build !== build) throw new Refusal('the sites do not run the same build');
		const own = `${rec.object.obj} ${rec.object.nonce}`;
		site.own ??= own;
		if (own !== site.own) throw new Refusal(`${site.arm} ${site.copy}: another object or version answered`);
	};
	/** A page that a gap can start from. */
	const prime = async (site, round, before) => {
		let rec = before, own = 0;
		for (let i = 0; i < MAX_TRIES;) { // failed pages have their own limit, in check()
			if (rec && rec.failed) await sleep(AGAIN_MS, halt.signal);
			rec = await ask(site);
			write({ t: 'prime', round, ...rec });
			check(site, rec);
			if (canStart(rec)) return rec;
			if (rec.failed) continue;
			i++;
			if (!died(rec)) own++; // what is left is a page that ended PHP itself
		}
		throw new Refusal(`${site.arm} ${site.copy}: no page to start a gap from in ${MAX_TRIES} tries (${own === MAX_TRIES ? 'PHP ended with the page itself, see #394' : `${own} ended PHP themselves, ${MAX_TRIES - own} were retried`})`);
	};
	const lane = async (site) => {
		let before = null;
		for (const [round, gaps] of orders[site.copy].entries()) for (const gap of gaps) {
			for (let i = 1; ; i++) {
				if (!before || !canStart(before)) before = await prime(site, round, before);
				await sleep(Math.max(0, before.at + before.totalMs + gap * 1000 - now()), halt.signal);
				const rec = await ask(site);
				const got = outcome(before, rec, gap);
				write({ t: 'gap', gap, round, before: before.id, ...rec, ...got });
				before = rec;
				check(site, rec);
				if (got.result) { const k = `${site.arm}/${gap}/${got.result}`; counts[k] = (counts[k] || 0) + 1; break; }
				if (i >= MAX_TRIES) throw new Refusal(`${site.arm} ${site.copy}: no quiet ${gap} s gap in ${MAX_TRIES} tries (${got.why})`);
			}
		}
	};

	let stop = null;
	const fail = (e) => { stop ??= e instanceof Refusal ? e.message : `error: ${e && e.message}`; halt.abort(); };
	// A lane that stops wakes the others. A request in flight still ends and is written, so the end record is the last one.
	await Promise.all(sites.map((s) => lane(s).catch(fail)));
	if (stop === null) {
		try {
			for (const s of sites) {
				const changed = differ(settings.get(s), await api.settings(s.name));
				if (changed.length) throw new Refusal(`${s.arm} ${s.copy}: the settings changed during the run: ${changed.join(', ')}`);
			}
		} catch (e) { fail(e); }
	}
	const end = { t: 'end', complete: stop === null, stop: stop || undefined, build, counts, at: now() };
	write(end);
	return end;
}

export async function main(argv, env = process.env, deps = {}) {
	const [cmd, ...rest] = argv;
	const o = args(rest);
	if (cmd === 'plan') {
		console.log(JSON.stringify(plan(count(need(o, 'sites')), count(o.samples, SAMPLES.result)), null, 2));
		return 0;
	}
	if (cmd !== 'run') throw new Refusal('the commands are plan and run');
	const until = need(o, 'until');
	if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d)?Z$/.test(until)) throw new Refusal('--until is a UTC time such as 2027-01-31T18:00Z');
	const setup = JSON.parse(fs.readFileSync(need(o, 'setup'), 'utf8'));
	const out = need(o, 'out');
	if (fs.existsSync(out)) throw new Refusal('the --out file exists');
	let fd; // opened at the first record, so a refused start leaves no file
	const end = await run({ setup, purpose: o.purpose, untilMs: Date.parse(until), seed: count(o.seed, randomBytes(4).readUInt32BE()), operatorToken: need(env, 'COLD_OPERATOR_TOKEN', '') }, {
		send: request, api: cloudflare({ account: setup.account, token: need(env, 'CLOUDFLARE_API_TOKEN', '') }),
		write: (x) => fs.writeSync(fd ??= fs.openSync(out, 'wx', 0o600), `${JSON.stringify(x)}\n`), sleep: (ms, signal) => wait(ms, undefined, { signal }),
		now: Date.now, load: () => Math.round(os.loadavg()[0] * 100) / 100, nonce: () => `g${randomBytes(6).toString('hex')}`, ...deps,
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
