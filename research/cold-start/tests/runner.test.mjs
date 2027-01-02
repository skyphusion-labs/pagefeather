// The runner and the wrapper against a fake site and a fake API. No network but one local server.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import { createLedger } from '../../../runtime/mem-ledger.mjs'; // the product's own shape, so a change there fails here
import { marked } from '../wrap.mjs';
import { run, judge, record, request, login, plan, testConfig, checkSetup, cloudflare, kindsOf, main, Refusal, SIZES, NONCE_WAIT_MS, QUIET_MS } from '../runner.mjs';

const ACCOUNT = 'a'.repeat(32);
const url = (n) => `https://${n}.example.workers.dev`;
const setupOf = (cell, n = 2) => ({ cell, account: ACCOUNT, sites: Array.from({ length: n }, (_, i) => ({ copy: String(i + 1), name: `cold-${i + 1}`, url: url(`cold-${i + 1}`) })) });

/** A site that goes quiet after 30 s and swaps its version `lag` requests after a new nonce. */
function world({ approach = 'b', lag = 0, hook = () => {} } = {}) {
	const w = { t: 1e12, out: [], sites: {}, sent: [], logs: true, n: 0, load: 1 };
	const site = (name) => (w.sites[name] ||= { nonce: 'none', next: null, lag: 0, iso: `iso-${name}-0`, k: 0, seq: 0, gw: 0, php: false, lastAt: 0 });
	w.deps = {
		now: () => w.t, load: () => w.load, sleep: async (ms) => { w.t += ms; }, write: (x) => w.out.push(JSON.parse(JSON.stringify(x))), nonce: () => `n${++w.n}`,
		api: { guard: async () => {}, subdomain: async () => w.sub || 'example', settings: async (n) => ({ logs: w.logs, vars: {}, text: { A: w.vars?.[n] || 'on' } }), setNonce: async (name, v) => { const s = site(name); s.next = v; s.lag = lag; } },
		send: async (u, o = {}) => {
			const { hostname, pathname } = new URL(u);
			if (pathname === '/wp-login.php') return { status: o.method === 'POST' ? 302 : 200, headers: { 'set-cookie': [`${o.method === 'POST' ? 'wordpress_logged_in_x' : 'wordpress_test_cookie'}=v; path=/`] } };
			const s = site(hostname.split('.')[0]);
			if (s.next && s.lag-- <= 0) Object.assign(s, { nonce: s.next, next: null, iso: `iso-${hostname}-${++s.k}`, seq: 0, gw: 0, php: false });
			if (approach === 'b' && w.t - s.lastAt >= 20000) s.php = false;
			const boot = s.php ? 0 : 1;
			s.php = true; s.seq++; s.gw++;
			const totalMs = boot ? 2000 : 300;
			const at = w.t;
			w.t += totalMs; s.lastAt = w.t;
			w.sent.push({ u, o, boot });
			const text = pathname === '/wp-content/index.php' ? '' : '<div id="wpadminbar"></div></html>';
			const r = { at, totalMs, ttfbMs: 1, status: 200, raw: Buffer.from(text), bytes: text.length, headers: {
				'x-boot': String(boot), 'x-cold-gateway': JSON.stringify({ nonce: s.nonce, seq: s.gw }), 'x-perf-worker': JSON.stringify({ colo: 'ORD', iso: s.iso }),
				...(approach === 'b' ? { 'x-cold-object': JSON.stringify({ nonce: s.nonce, seq: s.seq }), 'x-perf': JSON.stringify({ iso: s.iso, isoAgeS: boot ? 2 : 9, rt: 1, mem: { runtimes: createLedger().runtimes(0, () => 0) } }) } : {}) } };
			return hook(r, w, s) || r;
		},
	};
	return w;
}
const go = (w, over = {}) => run({ setup: setupOf(1), page: 'front', purpose: 'trial', cold: 3, warm: 7, untilMs: w.t + 1e9, operatorToken: 'op', adminUser: 'u', adminPass: 'p', ...over }, w.deps);
const reqs = (w) => w.out.filter((x) => x.t === 'req');

test('b-dosql: every kind reaches its count on both copies, and the copies alternate', async () => {
	const w = world();
	const end = await go(w);
	assert.equal(end.complete, true, end.stop);
	assert.deepEqual(end.counts, { '1/new': 3, '1/warm': 7, '1/quiet': 3, '2/new': 3, '2/warm': 7, '2/quiet': 3 });
	assert.deepEqual(reqs(w).filter((r) => r.kind === 'new').map((r) => r.copy), ['1', '2', '2', '1', '1', '2']);
	assert.equal(new Set(w.sent.map((s) => s.u)).size, w.sent.length, 'each front page has its own nocache value');
	assert.ok(w.sent.every((s) => s.o.headers['x-mem-ledger'] === '1' && !s.o.headers.cookie));
	assert.ok(reqs(w).every((r) => r.memLive === 0 && r.retiredMem === 0 && r.load1 === 1));
});

test('approach A has no quiet kind, and the start-only page has no warm samples', async () => {
	const w = world({ approach: 'a' });
	assert.deepEqual((await go(w, { setup: setupOf(2), page: 'start' })).counts, { '1/new': 3, '2/new': 3 });
	assert.deepEqual(kindsOf(3, 'front'), ['new']);
});

test('admin pages use one login per copy', async () => {
	const w = world();
	assert.equal((await go(w, { page: 'edit' })).complete, true);
	assert.ok(w.sent.every((s) => s.o.headers.cookie === 'wordpress_test_cookie=v; wordpress_logged_in_x=v'));
	assert.ok(!JSON.stringify(w.out).includes('wordpress_'), 'no cookie in the record');
});

test('a late version: the old answers stay in the data and are not samples', async () => {
	const w = world({ lag: 2 });
	assert.equal((await go(w)).complete, true);
	assert.equal(reqs(w).filter((r) => r.why === 'old-version' && !r.accepted).length, 12);
});

test('a version that never answers stops the run', async () => {
	const w = world({ lag: 1e9 });
	const t = w.t;
	const end = await go(w);
	assert.match(end.stop, /did not answer in time/);
	assert.ok(w.t - t >= NONCE_WAIT_MS);
});

test('a retried cold request is kept, is not a sample, and gets a new upload', async () => {
	let once = false;
	const w = world({ hook: (r) => { if (!once) { once = true; r.headers['x-isolate-retry'] = '1'; } } });
	assert.equal((await go(w)).complete, true);
	assert.equal(reqs(w)[0].why, 'retried');
	assert.equal(w.out.filter((x) => x.t === 'nonce').length, 7);
});

test('a request that the version swap cuts does not use up a try', async () => {
	const cut = new Set();
	const w = world({ lag: 1, hook: (r, _w, s) => { if (s.next && !cut.has(s.next)) { cut.add(s.next); return { at: r.at, totalMs: 5, status: 500, headers: {} }; } } });
	const end = await go(w);
	assert.equal(end.complete, true, end.stop);
	assert.equal(w.out.filter((x) => x.t === 'nonce').length, 6);
	assert.equal(reqs(w).filter((r) => r.why === 'status-500').length, 6);
});

test('two copies with an unlike text setting or placement are refused by name, and no value is written', async () => {
	const start = async (extra) => {
		const w = world();
		const api = cloudflare({ account: ACCOUNT, token: 't', fetchImpl: async (u) => {
			const n = u.match(/scripts\/([^/]+)/)[1];
			return { ok: true, status: 200, json: async () => ({ success: true, result: { observability: { enabled: true, logs: { enabled: true, invocation_logs: true } }, bindings: [{ type: 'plain_text', name: 'SITE_NAME', text: n }, { type: 'plain_text', name: 'MAIL', text: 'me@example.com' }, ...(extra(n).bindings || [])], placement: extra(n).placement } }) };
		} });
		w.deps.api.settings = api.settings;
		await go(w);
		return w;
	};
	const w = await start(() => ({}));
	assert.equal(w.out.at(-1).complete, true, w.out.at(-1).stop);
	assert.equal(w.out[0].settings.vars.MAIL, '(set)');
	assert.ok(!JSON.stringify(w.out).includes('me@'), 'the full value is in no record');
	await assert.rejects(start((n) => ({ bindings: [{ type: 'plain_text', name: 'PHP_LOCATION', text: n === 'cold-1' ? 'enam' : 'weur' }] })), /same settings: PHP_LOCATION$/);
	await assert.rejects(start((n) => ({ placement: { region: n === 'cold-1' ? 'azure:westus2' : 'aws:us-east-2' } })), /same settings: placement$/);
});

test('the start line has a digest per copy that changes with the site, a hidden value, a binding id and the host', async () => {
	const digest = async (extra = {}, sites) => {
		const w = world();
		w.deps.api.settings = cloudflare({ account: ACCOUNT, token: 't', fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ success: true, result: { observability: { enabled: true, logs: { enabled: true, invocation_logs: true } }, bindings: [{ type: 'plain_text', name: 'MAIL', text: extra.mail || 'me@example.com' }, { type: 'hyperdrive', name: 'DB', id: extra.db || 'db-id-1' }, { type: 'secret_text', name: 'COLD_NONCE' }], placement: { host: extra.host || 'db.example.com:3306' } } }) }) }).settings;
		await go(w, sites && { setup: sites });
		assert.ok(!/me@|db-id|db\.example/.test(JSON.stringify(w.out)), 'no full value and no id is written');
		return w.out[0].same;
	};
	const first = await digest();
	assert.deepEqual(Object.keys(first), ['1', '2']);
	assert.notEqual(first[1], first[2]);
	assert.deepEqual(await digest(), first);
	const turned = setupOf(1); turned.sites.reverse();
	assert.deepEqual(await digest({}, turned), first, 'the order of the copies does not matter');
	for (const e of [{ mail: 'x' }, { db: 'db-id-2' }, { host: 'other' }]) assert.notEqual((await digest(e))[1], first[1], JSON.stringify(e));
	const moved = setupOf(1); Object.assign(moved.sites[0], { name: 'cold-9', url: url('cold-9') });
	assert.notEqual((await digest({}, moved))[1], first[1]);
});

test('a binding id that changes during the sitting voids it', async () => {
	const w = world();
	let reads = 0;
	w.deps.api.settings = async () => ({ logs: true, vars: {}, text: {}, full: [{ type: 'hyperdrive', name: 'DB', id: ++reads > 2 ? 'y' : 'x' }] });
	const end = await go(w);
	assert.equal(end.complete, false);
	assert.match(end.stop, /copy 1: the settings changed during the run: a binding/);
});

test('approach A: old answers after the first new one only mean wait', async () => {
	const flip = (ms) => world({ approach: 'a', hook: (r, x, s) => { if (s.from !== s.nonce) Object.assign(s, { from: s.nonce, since: r.at + r.totalMs }); else if (r.at < s.since + ms) r.headers['x-cold-gateway'] = JSON.stringify({ nonce: 'old', seq: 9 }); } });
	const a = flip(9000);
	const end = await go(a, { setup: setupOf(3) });
	assert.equal(end.complete, true, end.stop);
	assert.ok(reqs(a).some((r) => r.kind === 'warm' && r.why === 'old-version'));
	assert.match((await go(flip(1e9), { setup: setupOf(3) })).stop, /old version still answers/);
});

test('a busy client in the middle of a run stops it', async () => {
	const w = world({ hook: (_r, x) => { if (x.sent.length === 5) x.load = 8; } });
	const end = await go(w);
	assert.match(end.stop, /load average/);
	assert.equal(w.sent.length, 5);
});

test('a recycled runtime before the quiet wait voids that quiet sample only', async () => {
	let k = 0;
	const w = world({ hook: (r, _w, s) => { if (s.seq > 1 && ++k === 2) r.headers['x-runtime-recycled'] = 'size'; } });
	assert.equal((await go(w)).complete, true);
	assert.equal(reqs(w).filter((r) => r.why === 'bad-request-before').length, 1);
});

test('stops: failures in a row, no proof, slot end, log capture lost', async () => {
	let w = world({ hook: (r) => { r.status = 500; } });
	assert.match((await go(w)).stop, /in a row failed|no new-isolate sample/);
	w = world({ hook: (r) => { delete r.headers['x-cold-object']; } });
	assert.match((await go(w)).stop, /no proof/);
	w = world();
	const end = await go(w, { untilMs: w.t + 60000 });
	assert.equal(end.stop, 'the time slot ended');
	assert.equal(end.complete, false);
	w = world({ hook: (_r, x) => { x.logs = false; } });
	assert.match((await go(w)).stop, /settings changed/);
});

test('refuses before the first request', async () => {
	const bad = async (over, re, edit = () => {}) => { const w = world(); edit(w); await assert.rejects(go(w, over), re); assert.equal(w.sent.length, 0); };
	await bad({ purpose: 'result' }, /at least 18 cold/);
	await bad({ purpose: 'result', cold: 17, warm: 100 }, /at least 18 cold/);
	await bad({ purpose: 'result', cold: 18, warm: 99 }, /100 warm/);
	await bad({ purpose: 'pilot', setup: setupOf(1, 1) }, /needs 2 sites/);
	await bad({ purpose: 'pilot' }, /10 cold samples/);
	await bad({ purpose: 'pilot', cold: 10 }, /200 warm/);
	await bad({ purpose: 'pilot', cold: 10, warm: 200, setup: setupOf(4) }, /of cell 1/);
	await bad({ purpose: 'pilot', cold: 10, warm: 200, page: 'edit' }, /10 cold samples/);
	await bad({}, /same settings/, (w) => { w.vars = { 'cold-2': 'off' }; });
	await bad({ page: 'woo' }, /has no page/);
	await bad({ untilMs: 1 }, /not in the future/);
	await bad({}, /load average/, (w) => { w.load = 8; });
	await bad({}, /copy 1: the url is not on the workers.dev subdomain/, (w) => { w.sub = 'other'; });
	await bad({}, /not fully on/, (w) => { w.logs = false; });
	for (const [i, v] of [['name', 'shop'], ['url', 'https://cold-1.example.com'], ['url', 'https://cold-1.example.workers.dev/x']]) {
		const s = setupOf(1); s.sites[0][i] = v;
		assert.throws(() => checkSetup(s, 'trial'), Refusal);
	}
});

test('judge: each rule can refuse', () => {
	const good = { totalMs: 1500, h: {}, boot: 1, iso: 'i2', isoAgeS: 2, gateway: { nonce: 'n', seq: 4 }, object: { nonce: 'n', seq: 1 } };
	const j = (kind, edit = {}, ctx = {}) => judge('b', kind, { ...good, ...edit }, { nonce: 'n', last: { iso: 'i2', h: {} }, seen: new Set(['i1']), ...ctx });
	assert.equal(j('new'), null);
	assert.equal(j('new', { boot: 0 }), 'not-cold');
	assert.equal(j('new', { iso: 'i1' }), 'known-isolate');
	assert.equal(j('new', { object: { nonce: 'n', seq: 2 } }), 'not-first');
	assert.equal(j('new', { object: { nonce: 'old', seq: 1 } }), 'old-version');
	assert.equal(j('new', { gateway: { nonce: 'old', seq: 9 } }), null, 'an older outer Worker with the new object');
	assert.equal(j('new', { isoAgeS: 3 }), 'old-engine');
	assert.equal(j('new', { h: { 'x-isolate-reset': 'memory' } }), 'reset');
	assert.equal(j('quiet'), null);
	assert.equal(j('quiet', {}, { last: { iso: 'i9', h: {} } }), 'other-isolate');
	assert.equal(j('quiet', {}, { last: { iso: 'i2', h: {}, failed: 'status-500' } }), 'bad-request-before');
	for (const h of ['x-runtime-recycled', 'x-isolate-reset']) assert.equal(j('quiet', {}, { last: { iso: 'i2', h: { [h]: 'memory' } } }), 'bad-request-before', h);
	assert.equal(j('warm'), 'booted');
	assert.equal(j('warm', { boot: 0 }), null);
	assert.equal(j('warm', { boot: 0 }, { last: { iso: 'i9', h: {} } }), 'other-isolate');
});

test('record: the page must be the page, and the platform memory text is named', () => {
	const r = (page, text, status = 200) => record('b', page, { status, headers: {}, raw: Buffer.from(text) }).failed;
	assert.equal(r('start', ''), undefined);
	assert.equal(r('start', 'x'), 'wrong-page');
	assert.equal(r('edit', '<form id="loginform"></html>'), 'wrong-page');
	assert.equal(r('front', "Durable Object's isolate exceeded its memory limit and was reset.", 500), 'memory-reset');
	assert.equal(r('front', '', 503), 'status-503');
});

test('request: a new connection each time, the time covers the whole body, gzip is read', async () => {
	let sockets = 0;
	const srv = http.createServer((_q, s) => { s.writeHead(200, { 'content-encoding': 'gzip' }); const z = zlib.gzipSync('a</html>'); s.write(z.subarray(0, 5)); setTimeout(() => s.end(z.subarray(5)), 60); });
	srv.on('connection', () => sockets++);
	await new Promise((r) => srv.listen(0, '127.0.0.1', r));
	const u = `http://127.0.0.1:${srv.address().port}/`;
	const a = await request(u); await request(u);
	srv.close();
	assert.equal(sockets, 2);
	assert.ok(a.totalMs >= 50 && a.ttfbMs < a.totalMs);
	assert.equal(record('b', 'front', a).failed, undefined);
	const gone = await request(u);
	assert.equal(gone.status, 0);
	assert.equal(record('b', 'front', gone).failed, 'status-0');
});

test('login: a wrong password is a refusal', async () => {
	await assert.rejects(login(async () => ({ status: 200, headers: {} }), { url: 'https://x', copy: '1' }, 'u', 'p'), /login did not work/);
});

test('cloudflare: one account only, logs fully on, and the secret call', async () => {
	const calls = [];
	const api = (result) => cloudflare({ account: ACCOUNT, token: 't', fetchImpl: async (u, o) => { calls.push([o.method, u, o.body]); return { ok: true, status: 200, json: async () => ({ success: true, result }) }; } });
	await api([{ id: ACCOUNT }]).guard();
	await assert.rejects(api([{ id: ACCOUNT }, { id: 'b' }]).guard(), Refusal);
	assert.equal(await api({ subdomain: 'acct' }).subdomain(), 'acct');
	assert.match(calls.at(-1)[1], new RegExp(`/accounts/${ACCOUNT}/workers/subdomain$`));
	for (const none of [null, {}, { subdomain: '' }]) await assert.rejects(api(none).subdomain(), Refusal);
	const obs = (o, l) => ({ observability: { enabled: true, head_sampling_rate: 1, ...o, logs: { enabled: true, invocation_logs: true, ...l } } });
	const logs = async (x) => (await api(x).settings('x')).logs;
	assert.equal(await logs(obs()), true);
	assert.equal(await logs(obs({ head_sampling_rate: 0.5 })), false);
	assert.equal(await logs(obs({}, { invocation_logs: false })), false);
	const got = await api({ bindings: [{ type: 'plain_text', name: 'PACK_STORE', text: 'on' }, { type: 'plain_text', name: 'MAIL', text: 'me@example.com' }, { type: 'secret_text', name: 'K' }] }).settings('x');
	assert.deepEqual(got.vars, { MAIL: '(set)', PACK_STORE: 'on' });
	assert.deepEqual(got.bindings, ['secret_text K', 'plain_text MAIL', 'plain_text PACK_STORE']);
	await api({}).setNonce('cold-1', 'n1');
	assert.deepEqual(calls.at(-1), ['PUT', `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/scripts/cold-1/secrets`, '{"name":"COLD_NONCE","text":"n1","type":"secret_text"}']);
});

test('cloudflare: a 503 is tried again, a 403 is not', async () => {
	const answers = [503, 429, 200], waits = [];
	const api = cloudflare({ account: ACCOUNT, token: 't', sleep: async (ms) => waits.push(ms), fetchImpl: async () => { const status = answers.shift(); return { ok: status === 200, status, headers: new Headers(status === 429 ? { 'retry-after': '30' } : {}), json: async () => ({ success: status === 200, result: {} }) }; } });
	await api.setNonce('cold-1', 'n');
	assert.deepEqual(waits, [2000, 30000]);
	answers.push(403, 200);
	await assert.rejects(api.setNonce('cold-1', 'n'), /answered 403/);
	assert.equal(answers.length, 1);
});

test('command line: a refused start leaves no output file', async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cold-'));
	const setup = path.join(dir, 'setup.json'), out = path.join(dir, 'run.jsonl');
	fs.writeFileSync(setup, JSON.stringify(setupOf(1, 1)));
	await assert.rejects(main(['run', '--setup', setup, '--page', 'front', '--purpose', 'trial', '--out', out, '--until', '2099-01-01T00:00Z'], { COLD_OPERATOR_TOKEN: 'x', CLOUDFLARE_API_TOKEN: 'x' }), /needs 2 site/);
	assert.equal(fs.existsSync(out), false);
	fs.rmSync(dir, { recursive: true });
});

test('config: only main changes, and a real site name is refused', () => {
	const t = 'name = "cold-1"\nmain = "index.js"\n[vars]\nA = "1"\n';
	assert.equal(testConfig(t, 'b'), t.replace('index.js', '../research/cold-start/entry-b.mjs'));
	assert.throws(() => testConfig(t, 'a'), Refusal);
	assert.throws(() => testConfig(t.replace('cold-1', 'shop'), 'b'), Refusal);
});

test('one sitting of a pilot and of a result has the planned size on both copies', async () => {
	assert.deepEqual(SIZES, { result: [18, 100], pilot: [10, 200], trial: [3, 3] });
	for (const [purpose, cold, warm] of [['pilot', 10, 200], ['result', 18, 100]]) {
		const w = world();
		const end = await go(w, { purpose, cold, warm });
		assert.equal(end.complete, true, end.stop);
		for (const c of [1, 2]) assert.deepEqual([end.counts[`${c}/new`], end.counts[`${c}/quiet`], end.counts[`${c}/warm`]], [cold, cold, warm]);
	}
});

test('plan: cell 1 needs the 216 page uploads of the README, plus the start-only ones', () => {
	const p = plan(1);
	assert.equal(p.uploads, 216 + 72);
	assert.equal(p.quietWaitMin, (216 * QUIET_MS) / 60000);
	assert.equal([1, 2, 3, 4].reduce((a, c) => a + plan(c).pages.filter((x) => x.page !== 'start').reduce((b, x) => b + x.uploads, 0), 0), 1008);
});

test('the wrapper marks only an operator request with an id, logs before the work, and keeps the answer', async () => {
	const c = { n: 0 }, log = [];
	const ask = (h, res, env = { COLD_NONCE: 'n', SPIKE_TOKEN: 'op' }) => marked('object', c, new Request('https://x/', { headers: { 'x-spike-token': 'op', ...h } }), env, async () => { log.push('work'); return res; }, (l) => log.push(l));
	assert.equal((await ask({}, new Response('a'))).headers.has('x-cold-object'), false);
	const r = await ask({ 'x-perf-id': 'id1' }, new Response('b', { status: 404, headers: { k: 'v' } }));
	assert.deepEqual([r.status, r.headers.get('k'), await r.text(), r.headers.get('x-cold-object')], [404, 'v', 'b', '{"nonce":"n","seq":2}']);
	assert.deepEqual(log, ['work', '{"m":"cold","id":"id1","at":"object","nonce":"n","seq":2}', 'work']);
	assert.equal((await ask({ 'x-perf-id': 'bad id' }, new Response('a'))).headers.has('x-cold-object'), false);
	assert.equal((await ask({ 'x-perf-id': 'id2' }, new Response(null, { status: 304 }))).status, 304);
	log.length = 0;
	for (const [token, env] of [['', undefined], ['wrong', undefined], ['', { COLD_NONCE: 'n' }], ['op', { COLD_NONCE: 'n' }]]) {
		const v = await ask({ 'x-perf-id': 'id3', 'x-spike-token': token }, new Response('a'), env);
		assert.equal(v.headers.has('x-cold-object'), false);
	}
	assert.deepEqual(log, ['work', 'work', 'work', 'work'], 'a visitor makes no log line');
	assert.match((await ask({ 'x-perf-id': 'id4' }, new Response('a'))).headers.get('x-cold-object'), /"seq":9/, 'a request without a mark still counts');
});
