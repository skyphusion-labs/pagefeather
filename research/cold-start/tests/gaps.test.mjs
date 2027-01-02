// The gap runner against fake sites on one fake clock. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GAPS, LATE_MS, OUT_MS, canStart, checkSetup, main, order, outcome, plan, run, unlikeArms } from '../gaps.mjs';
import { alarmed, marked } from '../wrap.mjs';

const ACCOUNT = 'a'.repeat(32);
const setupOf = (copies = 1) => ({ account: ACCOUNT, sites: ['shipped', 'out'].flatMap((arm) => Array.from({ length: copies }, (_, i) => ({ arm, copy: String(i + 1), name: `cold-${arm}-${i + 1}`, url: `https://cold-${arm}-${i + 1}.example.workers.dev` }))) });
const armSettings = (arm) => ({ logs: true, vars: arm === 'out' ? { CRON_INTERVAL_MS: String(OUT_MS) } : {}, text: { MAIL: 'me@private', ...(arm === 'out' ? { CRON_INTERVAL_MS: String(OUT_MS) } : {}) }, placement: {}, limits: {}, bindings: arm === 'out' ? ['plain_text CRON_INTERVAL_MS', 'plain_text MAIL'] : ['plain_text MAIL'], compat: [] });

/** PHP lives `php` s after a page and the isolate `isolate` s. hook(response, site, world) may change an answer. */
function world({ php = 20, isolate = 100, hook = () => {} } = {}) {
	const w = { t: 1e12, out: [], sent: [], sites: {}, load: 1, n: 0, late: 0, settings: {}, waiting: [], open: 0, maxOpen: 0 };
	const sleep = (ms, signal) => new Promise((resolve, reject) => {
		const x = { at: w.t + ms, resolve };
		w.waiting.push(x);
		signal?.addEventListener('abort', () => { w.waiting = w.waiting.filter((y) => y !== x); reject(signal.reason); });
	});
	// The clock moves to the next waiter once nothing else can run.
	w.play = async (p) => {
		let done = false;
		p.then(() => { done = true; }, () => { done = true; });
		for (;;) {
			await new Promise((r) => setImmediate(r));
			if (done) return p;
			if (!w.waiting.length) continue;
			w.waiting.sort((a, b) => a.at - b.at);
			const x = w.waiting.shift();
			w.t = Math.max(w.t, x.at);
			x.resolve();
		}
	};
	w.deps = {
		now: () => w.t, load: () => w.load, sleep: (ms, signal) => sleep(ms + w.late, signal), write: (x) => w.out.push(JSON.parse(JSON.stringify(x))), nonce: () => 'run',
		api: { guard: async () => {}, subdomain: async () => w.sub || 'example', settings: async (name) => w.settings[name] || armSettings(name.split('-')[1]) },
		send: async (u, o) => {
			const name = new URL(u).hostname.split('.')[0];
			const s = (w.sites[name] ||= { k: 0, rt: 0, seq: 0, ended: -Infinity, alive: false });
			const quiet = (w.t - s.ended) / 1000;
			if (quiet > isolate) Object.assign(s, { k: s.k + 1, rt: 0, seq: 0, alive: false });
			if (quiet > php) s.alive = false;
			const boot = s.alive ? 0 : 1;
			if (boot) s.rt++;
			s.alive = true; s.seq++;
			const at = w.t;
			w.sent.push({ u, o, at });
			w.maxOpen = Math.max(w.maxOpen, ++w.open);
			await sleep(boot ? 2000 : 300);
			w.open--;
			s.ended = w.t;
			const text = '</html>';
			const r = { at, totalMs: w.t - at, status: 200, raw: Buffer.from(text), headers: {
				'x-boot': String(boot), 'x-cold-gateway': '{"nonce":"none","seq":1}', 'x-cold-object': JSON.stringify({ nonce: 'none', seq: s.seq, obj: `o-${name}`, build: 'b1' }),
				'x-perf': JSON.stringify({ iso: `${name}-${s.k}`, rt: s.rt, mem: { runtimes: { memLive: 1 } } }) } };
			return hook(r, s, w, name) || r;
		},
	};
	w.go = (over = {}) => w.play(run({ setup: setupOf(), purpose: 'trial', seed: 7, untilMs: w.t + 1e9, operatorToken: 'op', ...over }, w.deps));
	return w;
}
const gaps = (w) => w.out.filter((x) => x.t === 'gap');
const setMark = (r, over) => { r.headers['x-cold-object'] = JSON.stringify({ ...JSON.parse(r.headers['x-cold-object']), ...over }); };

test('each gap reaches its count in each arm, warm and lost as the site is', async () => {
	const w = world();
	const end = await w.go();
	assert.equal(end.complete, true, end.stop);
	assert.deepEqual([OUT_MS, LATE_MS, end.build], [86400000, 1000, 'b1']);
	for (const { u, o } of w.sent) assert.deepEqual(o.headers, { 'x-spike-token': 'op', 'x-mem-ledger': '1', 'x-perf-id': new URL(u).searchParams.get('nocache') });
	const last = {};
	for (const r of w.out.slice(1, -1)) { if (r.t === 'gap') assert.equal(r.before, last[r.arm]); last[r.arm] = r.id; }
	const want = {};
	for (const arm of ['shipped', 'out']) for (const g of GAPS) want[`${arm}/${g}/${g > 20 ? 'lost' : 'warm'}`] = 3;
	assert.deepEqual(end.counts, want);
	assert.ok(gaps(w).every((g) => g.kind === (g.gap > 100 ? 'isolate' : g.gap > 20 ? 'php' : undefined)));
	assert.ok(gaps(w).every((g) => g.gapMs === g.gap * 1000), 'the gap runs from the last byte to the next request');
	assert.equal(w.out.filter((x) => x.t === 'prime').length, 2, 'the page after one gap starts the next one');
	assert.equal(w.out[0].t, 'start');
	assert.equal(w.out.at(-1).t, 'end');
	assert.ok(!JSON.stringify(w.out).includes('me@private'), 'no text setting is written');
	assert.ok(!JSON.stringify(w.out).includes('"op"'), 'no token is written');
	assert.equal(new Set(w.sent.map((s) => s.u)).size, w.sent.length, 'no page is asked for twice, so no cache answers');
});

test('the arms run side by side, and equal copies take the same order', async () => {
	const w = world();
	await w.go();
	assert.equal(w.maxOpen, 2);
	const of = (arm) => gaps(w).filter((g) => g.arm === arm).map((g) => g.gap);
	assert.deepEqual(of('shipped'), of('out'));
	assert.deepEqual(of('shipped'), w.out[0].orders['1'].flat());
});

test('a result on two sites in each arm: every site works, each copy in its own order, and the file holds what the judge reads', async () => {
	const w = world();
	const at = w.t;
	const end = await w.go({ setup: setupOf(2), purpose: 'result' });
	assert.equal(end.complete, true, end.stop);
	assert.equal(w.maxOpen, 4);
	const orders = Object.fromEntries(['1', '2'].map((c, i) => [c, order(7, i, 5)]));
	const shown = (arm) => { const { text: _unwritten, ...x } = armSettings(arm); return x; };
	assert.deepEqual(w.out[0], { t: 'start', run: 'run', purpose: 'result', samples: 10, gaps: [...GAPS], seed: 7, orders, at,
		sites: [{ arm: 'shipped', copy: '1' }, { arm: 'shipped', copy: '2' }, { arm: 'out', copy: '1' }, { arm: 'out', copy: '2' }], settings: { shipped: shown('shipped'), out: shown('out') } });
	for (const arm of ['shipped', 'out']) for (const c of ['1', '2']) assert.deepEqual(gaps(w).filter((g) => g.arm === arm && g.copy === c).map((g) => g.gap), orders[c].flat());
	assert.equal(Object.values(end.counts).reduce((a, b) => a + b), 140);
	for (const r of w.out.slice(1, -1)) assert.deepEqual([typeof r.id, typeof r.at, typeof r.object.obj, typeof r.boot, typeof r.memLive, r.load1], ['string', 'number', 'string', 'number', 'number', 1]);
});

test('the order holds each gap once per round, is random, and comes back from its seed', () => {
	const a = order(7, 0, 10);
	assert.deepEqual(a, order(7, 0, 10));
	assert.notDeepEqual(a, order(8, 0, 10));
	assert.notDeepEqual(a, order(7, 1, 10));
	for (const r of a) assert.deepEqual([...r].sort((x, y) => x - y), [...GAPS]);
	assert.ok(new Set(a.map(String)).size > 5);
	const firsts = new Set(Array.from({ length: 50 }, (_, s) => order(s, 0, 1)[0][0]));
	assert.equal(firsts.size, GAPS.length);
});

const page = (over = {}) => ({ at: 0, totalMs: 1000, status: 200, h: {}, gateway: { nonce: 'n', seq: 1 }, object: { nonce: 'n', seq: 4, obj: 'o', build: 'b' }, boot: 0, iso: 'i', rt: 2, ...over });
const next = (over = {}) => page({ at: 4000, object: { ...page().object, seq: 5 }, ...over });
test('warm needs boot 0, the same isolate and the same runtime', () => {
	const first = { ...page().object, seq: 1 };
	const of = (o) => { const r = outcome(page(), next(o), 3); return r.kind || r.why || r.result; };
	assert.equal(of({}), 'warm');
	assert.equal(of({ boot: 1, rt: 3 }), 'php');
	assert.equal(of({ rt: 3 }), 'php', 'an alarm started PHP again in the same isolate');
	assert.equal(of({ boot: 1 }), 'php');
	assert.equal(of({ iso: 'j', object: first }), 'isolate', 'an alarm started PHP in a new isolate, with the same serial');
	assert.equal(of({ failed: 'memory-reset' }), 'failed');
	assert.equal(of({ failed: 'status-500', status: 500, gateway: undefined, object: undefined }), 'failed');
	assert.equal(of({ failed: 'status-0', status: 0, gateway: undefined, object: undefined }), 'no-answer');
	assert.equal(of({ h: { 'x-isolate-retry': '1' } }), 'retried');
	assert.equal(of({ h: { 'x-isolate-reset': '1' } }), 'retried');
});
test('a gap that was not quiet, or not of its length, is no sample', () => {
	const why = (o) => { const r = outcome(page(), next(o), 3); return [r.result, r.why]; };
	assert.deepEqual(why({ object: { ...page().object, seq: 6 } }), [null, 'other-request']);
	assert.deepEqual(why({ iso: 'j', object: { ...page().object, seq: 2 } }), [null, 'other-request']);
	assert.deepEqual(why({ at: 4000 + LATE_MS + 1 }), [null, 'not-the-gap']);
	assert.deepEqual(why({ at: 3900 }), [null, 'not-the-gap']);
	assert.deepEqual(why({ at: 4000 + LATE_MS }), ['warm', undefined]);
	assert.deepEqual(why({ at: 4000 + LATE_MS + 1, status: 0, failed: 'status-0' }), [null, 'not-the-gap']);
});
test('an answer without its full proof is no sample and starts no gap', () => {
	const no = (k) => ({ object: { ...page().object, seq: 5, [k]: undefined } });
	for (const o of [{ rt: undefined }, { boot: undefined }, { iso: undefined }, { gateway: undefined }, { object: undefined }, no('obj'), no('build')]) {
		const r = outcome(page(), next(o), 3);
		assert.deepEqual([r.result, r.why, canStart(next(o))], [null, 'no-proof', false], JSON.stringify(o));
	}
});
test('a gap starts only from a good page whose PHP stayed', () => {
	assert.equal(canStart(page()), true);
	for (const o of [{ failed: 'status-500' }, { h: { 'x-runtime-recycled': 'wasm' } }, { h: { 'x-isolate-reset': '1' } }, { h: { 'x-isolate-retry': '1' } }, { rt: undefined }, { object: undefined }]) assert.equal(canStart(page(o)), false, JSON.stringify(o));
});

test('a failed page counts as lost, stays in the data, and the next gap starts from a new page', async () => {
	let n = 0;
	const w = world({ hook: (r, _s, _w, name) => { if (name === 'cold-out-1' && ++n === 4) return { at: r.at, totalMs: r.totalMs, status: 500, headers: {} }; } });
	const end = await w.go();
	assert.equal(end.complete, true, end.stop);
	assert.deepEqual(gaps(w).filter((g) => g.failed).map((g) => [g.result, g.kind]), [['lost', 'failed']]);
	assert.equal(w.out.filter((x) => x.t === 'prime').length, 3);
	assert.equal(gaps(w).length, 42);
});

test('a short network fault does not end the run, and four failures in a row are allowed', async () => {
	let n = 0;
	const w = world({ hook: (r, _s, _w, name) => { if (name === 'cold-out-1' && [4, 5, 6, 7, 12, 13].includes(++n)) return { at: r.at, totalMs: 5, status: 0, error: 'x', headers: {} }; } });
	const end = await w.go();
	assert.equal(end.complete, true, end.stop);
	const bad = w.out.filter((x) => x.failed).map((x) => x.at);
	assert.equal(bad.length, 6);
	for (const i of [1, 2, 3, 5]) assert.ok(bad[i] - bad[i - 1] >= 5000, 'it waits before it tries again');
});

test('a retried page counts as lost, and its missing mark does not stop the run', async () => {
	let n = 0;
	const w = world({ hook: (r, _s, _w, name) => { if (name === 'cold-out-1' && ++n === 4) { r.headers['x-isolate-retry'] = '1'; delete r.headers['x-cold-object']; } } });
	const end = await w.go();
	assert.equal(end.complete, true, end.stop);
	assert.deepEqual(gaps(w).filter((g) => g.result === 'lost' && !['php', 'isolate'].includes(g.kind)).map((g) => g.kind), ['retried']);
});

test('a page that recycles PHP starts no gap; if each one does, the run stops', async () => {
	const w = world({ hook: (r) => { r.headers['x-runtime-recycled'] = 'wasm'; } });
	assert.match((await w.go()).stop, /3 tries \(PHP ended with the page itself/);
	assert.equal(gaps(w).length, 0);
	assert.equal(w.out.filter((x) => x.arm === 'out').length, 3);
	const mixed = world({ hook: (r, s) => { r.headers[s.seq < 3 ? 'x-isolate-retry' : 'x-runtime-recycled'] = '1'; } });
	assert.match((await mixed.go()).stop, /3 tries \(1 ended PHP themselves, 2 were retried\)/);
});

test('another visitor in the gap: the gap is taken again, and after 3 tries the run stops', async () => {
	let once = true;
	const w = world({ hook: (r, s) => { if (s.seq === 2 && once) { once = false; s.seq++; setMark(r, { seq: 3 }); } } });
	assert.equal((await w.go()).complete, true);
	assert.equal(gaps(w).filter((g) => g.why === 'other-request').length, 1);
	assert.equal(gaps(w).filter((g) => g.result).length, 42);
	const all = world({ hook: (r, s) => { s.seq++; setMark(r, { seq: s.seq }); } });
	assert.match((await all.go()).stop, /no quiet \d+ s gap in 3 tries \(other-request\)/);
	assert.equal(Math.max(...['out', 'shipped'].map((arm) => gaps(all).filter((g) => g.arm === arm).length)), 3);
});

test('a client that wakes late takes no sample', async () => {
	const w = world();
	w.late = LATE_MS + 1;
	assert.match((await w.go()).stop, /not-the-gap/);
});

test('one site that stops ends all of them, and the end record is last', async () => {
	let n = 0;
	const w = world({ hook: (r, _s, _w, name) => { if (name === 'cold-out-1' && ++n > 3) return { at: r.at, totalMs: 5, status: 0, error: 'ECONNRESET', headers: {} }; } });
	const t = w.t;
	const end = await w.go();
	assert.match(end.stop, /out 1: 5 requests in a row failed/);
	assert.equal(w.out.filter((x) => x.arm === 'out' && x.failed).length, 5);
	assert.deepEqual(gaps(w).filter((g) => g.failed).map((g) => g.kind), ['no-answer']);
	assert.equal(end.complete, false);
	assert.equal(w.out.filter((x) => x.t === 'end').length, 1);
	assert.equal(w.out.at(-1).t, 'end');
	assert.equal(w.waiting.length, 0, 'no site is left waiting');
	assert.ok(w.t - t < 2e6);
	const failedAt = Math.max(...w.out.filter((x) => x.failed).map((x) => x.at));
	assert.ok(w.sent.every((s) => s.at <= failedAt), 'no site asks for a page after the stop');
	assert.ok(end.at - failedAt <= 2000, 'a site in a long gap wakes at once');
});

test('a new version, another object, another build or no proof stops the run', async () => {
	const stopAt = (over) => { let n = 0; return world({ hook: (r) => { if (++n > 6) over(r); } }).go(); };
	assert.match((await stopAt((r) => setMark(r, { nonce: 'new' }))).stop, /another object or version/);
	assert.match((await stopAt((r) => setMark(r, { obj: 'x' }))).stop, /another object or version/);
	assert.match((await stopAt((r) => { delete r.headers['x-perf']; })).stop, /no proof/);
	const seen = world({ hook: (r, _s, w2) => { if (w2.sent.length > 6) delete r.headers['x-perf']; } });
	await seen.go();
	assert.ok(seen.out.some((x) => x.t !== 'start' && x.rt === undefined && x.id), 'the answer that stops the run is in the data');
	const w = world({ hook: (r, _s, _w, name) => { if (name === 'cold-out-1') setMark(r, { build: 'b2' }); } });
	assert.match((await w.go()).stop, /same build/);
});

test('load, slot and settings end the run', async () => {
	const busy = world({ hook: (_r, _s, w) => { if (w.sent.length > 5) w.load = 8; } });
	assert.match((await busy.go()).stop, /load average/);
	const need = plan(1, 3).minutes * 60000;
	await assert.rejects(world().go({ untilMs: 1e12 + need - 1 }), /shorter than the/);
	assert.notEqual((await world().go({ untilMs: 1e12 + need })).t, undefined);
	const slow = world({ hook: (r, _s, w) => { if (w.sent.length >= 5) w.t += 1e9; } });
	assert.match((await slow.go()).stop, /time slot ended/);
	const moved = world({ hook: (_r, _s, w) => { if (w.sent.length >= 5) w.settings['cold-out-1'] = { ...armSettings('out'), limits: { cpu_ms: 1 } }; } });
	assert.match((await moved.go()).stop, /settings changed during the run: limits/);
});

test('a start is refused without full logs, on another address, or with unlike sites', async () => {
	const bad = async (f, over) => { const w = world(); f(w); await assert.rejects(w.go(over), (e) => { bad.last = e.message; return true; }); assert.deepEqual([w.out, w.sent], [[], []]); return bad.last; };
	assert.match(await bad((w) => { w.settings['cold-out-1'] = { ...armSettings('out'), logs: false }; }), /logs are not fully on/);
	assert.match(await bad((w) => { w.sub = 'other'; }), /subdomain/);
	assert.match(await bad((w) => { w.settings['cold-shipped-2'] = { ...armSettings('shipped'), compat: ['x'] }; }, { setup: setupOf(3) }), /sites of the shipped arm do not have the same settings: compat/);
	assert.match(await bad(() => {}, { purpose: 'pilot' }), /--purpose/);
	assert.match(await bad((w) => { w.load = 8; }), /load average/);
	assert.match(await bad((w) => { w.deps.api.guard = async () => { throw new Error('guard says no'); }; }), /guard says no/);
	assert.match(await bad((w) => { w.settings['cold-out-1'] = armSettings('shipped'); }), /pushed-out arm needs/);
	assert.match(await bad((w) => { w.settings['cold-out-1'] = { ...armSettings('out'), bindings: [] }; }), /differ in more than/);
});

test('the arms may differ in the alarm interval only', () => {
	const [s, o] = ['shipped', 'out'].map(armSettings);
	assert.equal(unlikeArms(s, o), null);
	assert.equal(unlikeArms({ ...s, vars: { CRON_INTERVAL_MS: '60000' }, text: { ...s.text, CRON_INTERVAL_MS: '60000' }, bindings: o.bindings }, o), null);
	assert.match(unlikeArms(o, o), /shipped arm has/);
	assert.match(unlikeArms(s, s), /pushed-out arm needs/);
	assert.match(unlikeArms(s, { ...o, vars: { CRON_INTERVAL_MS: '600000' } }), /pushed-out arm needs/);
	assert.match(unlikeArms(s, { ...o, text: { ...o.text, MAIL: 'other' } }), /more than CRON_INTERVAL_MS: MAIL$/);
	assert.match(unlikeArms(s, { ...o, bindings: [...o.bindings, 'kv_namespace KV'] }), /bindings/);
});

test('setup and plan', async () => {
	assert.equal(checkSetup(setupOf(2), 10).rounds, 5);
	const bad = (f) => { const s = setupOf(2); f(s); assert.throws(() => checkSetup(s, 10)); };
	bad((s) => { s.sites.pop(); });
	bad((s) => { s.sites[0].arm = 'x'; });
	bad((s) => { s.sites[0].name = 'shop'; });
	bad((s) => { s.sites[1].name = s.sites[0].name; });
	bad((s) => { s.sites[1].copy = '1'; s.sites[3].copy = '1'; });
	bad((s) => { s.account = 'x'; });
	const more = (x) => { const s = setupOf(2); s.sites.push({ ...s.sites[0], ...x }); return () => checkSetup(s, 10); };
	assert.throws(more({ arm: 'x', name: 'cold-x' }), /an arm is shipped or out/);
	assert.throws(more({ copy: '3', name: 'cold-a/b' }), /a site name must start with/);
	assert.throws(() => plan(3, 10), /must divide/);
	const p = plan(2);
	assert.equal(p.pages, 144);
	assert.equal(p.minutes, 48);
	assert.equal(await main(['plan', '--sites', '1']).catch((e) => e), 0);
});

test('run refuses an --out file that exists, before any request', async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gaps-'));
	const f = path.join(dir, 'f.json');
	fs.writeFileSync(f, JSON.stringify(setupOf()));
	await assert.rejects(main(['run', '--setup', f, '--out', f, '--until', '2099-01-01T00:00Z'], {}), /--out file exists/);
	fs.rmSync(dir, { recursive: true });
});

test('the command line: the time format, the exit code and a private file', async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gaps-'));
	const [f, good, cut] = ['f.json', 'good', 'cut'].map((x) => path.join(dir, x));
	fs.writeFileSync(f, JSON.stringify(setupOf()));
	const env = { COLD_OPERATOR_TOKEN: 'op', CLOUDFLARE_API_TOKEN: 'cf' };
	const go = (w, out, until = '2099-01-01T00:00Z') => { const { write: _file, ...deps } = w.deps; return w.play(main(['run', '--setup', f, '--out', out, '--until', until, '--purpose', 'trial', '--seed', '7'], env, deps)); };
	await assert.rejects(go(world(), good, '2099-01-01T00:00'), /--until is a UTC time/);
	assert.equal(await go(world(), good), 0);
	assert.equal(fs.statSync(good).mode & 0o777, 0o600);
	const file = fs.readFileSync(good, 'utf8').trim().split('\n').map((x) => JSON.parse(x));
	assert.equal(file.at(-1).complete, true);
	assert.deepEqual([file[0].purpose, file[0].samples, file[0].seed], ['trial', 3, 7]);
	assert.equal(await go(world({ hook: (r) => { r.headers['x-runtime-recycled'] = 'wasm'; } }), cut), 1);
	fs.rmSync(dir, { recursive: true });
});

test('the object mark says which object and build, and an alarm makes its line before its work', async () => {
	const req = { headers: new Headers({ 'x-perf-id': 'p', 'x-spike-token': 'op' }) };
	const log = [];
	const more = { obj: 'o1', build: 'b1' };
	const res = await marked('object', { n: 0 }, req, { SPIKE_TOKEN: 'op' }, async () => new Response('x'), (x) => log.push(JSON.parse(x)), more);
	assert.deepEqual(JSON.parse(res.headers.get('x-cold-object')), { nonce: 'none', seq: 1, ...more });
	assert.throws(() => alarmed(() => { throw new Error('dies'); }, more, (x) => log.push(JSON.parse(x))), /dies/);
	assert.equal(await alarmed(async () => 5, more, () => {}), 5);
	assert.deepEqual(log, [{ m: 'cold', id: 'p', at: 'object', nonce: 'none', seq: 1, ...more }, { m: 'cold-alarm', ...more }]);
});
