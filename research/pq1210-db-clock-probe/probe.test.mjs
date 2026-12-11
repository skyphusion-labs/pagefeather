// node --test research/pq1210-db-clock-probe/probe.test.mjs (pq1210, #2099, rebuilt for #2112, TM-PQ1210-5)
// probe.mjs with an injected connection, clock, spin and self-fetch. The model isolate is the MEASURED one (#2112): the clock
// C moves at I/O only, by the I/O's own wait; CPU spin moves real time but not C.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createProbe, runClock, runShapes, median, intParam, shapes, SHAPE_LABELS, N_MAX, N_SPIN_MAX, REPS_MAX, SQL_PING, sqlOption } from './probe.mjs';

const TOKEN = 'probe-secret-value';
const SECRET_ROW = 'https://victim.example/SECRET_ROW_VALUE';
function rig({ waitMs = 6, failConnect = null, failQuery = null, failFetch = false, fetchStatus = 200 } = {}) {
	const w = { C: 0, connects: 0, destroys: 0, spins: [], fetches: [], sql: [], logs: [] };
	w.now = () => w.C;
	w.spin = (n) => { w.spins.push(n); }; // CPU: the clock does not move
	w.selfFetch = async (...args) => { w.fetches.push(args); if (failFetch) throw new Error('boom'); w.C += 2; return new Response(null, { status: fetchStatus }); };
	w.connect = async () => {
		w.connects++;
		if (failConnect) throw failConnect;
		w.C += 3;
		return {
			query: async (sql) => { w.sql.push(sql); if (failQuery) throw failQuery; w.C += waitMs; return { kind: 'result', rows: [[SECRET_ROW, null], [new Uint8Array(4), 'ab']] }; },
			destroy() { w.destroys++; },
		};
	};
	w.probe = createProbe({ connect: w.connect, now: w.now, spin: w.spin, selfFetch: w.selfFetch, log: (o) => w.logs.push(o) });
	w.call = (path, headers, env, method = 'GET') => w.probe.handle(new Request('https://probe.example' + path, { method, headers }), env === undefined ? { PROBE_TOKEN: TOKEN } : env);
	return w;
}
const OK = { 'x-probe-token': TOKEN };

test('TM-PQ1210-5.1: no token, a wrong token, an empty secret, the token in the URL: 404 with zero connects, spins and fetches', async () => {
	const w = rig();
	for (const [path, headers, env] of [
		['/?mode=clock', {}, undefined],
		['/?mode=shapes&n=3', { 'x-probe-token': 'wrong' }, undefined],
		['/?mode=clock&token=' + TOKEN, {}, undefined],
		['/?mode=shapes&x-probe-token=' + TOKEN, {}, undefined],
		['/?mode=clock', { authorization: 'Bearer ' + TOKEN }, undefined],
		['/?mode=clock', { 'x-probe-token': '' }, { PROBE_TOKEN: '' }],
		['/?mode=shapes', { 'x-probe-token': 'x' }, { PROBE_TOKEN: '' }],
		['/?mode=shapes', { 'x-probe-token': 'x' }, {}],
		['/?mode=clock', {}, { PROBE_TOKEN: undefined }],
		['/?mode=clock&n=999999999999&reps=99999', {}, undefined], // out of bounds AND no token: still 404, not 400
		['/', {}, undefined],
	]) {
		const r = await w.call(path, headers, env);
		assert.equal(r.status, 404, path + ' ' + JSON.stringify(headers));
	}
	assert.equal(w.connects, 0);
	assert.equal(w.spins.length, 0);
	assert.equal(w.fetches.length, 0);
	assert.equal(w.logs.length, 0);
});

test('/noop answers an empty 200 with no token and does nothing else (no connect, spin, fetch or log)', async () => {
	const w = rig();
	for (const env of [undefined, {}, { PROBE_TOKEN: '' }]) {
		const r = await w.call('/noop?mode=clock&n=1', {}, env);
		assert.equal(r.status, 200);
		assert.equal(await r.text(), '');
	}
	assert.equal(w.connects + w.spins.length + w.fetches.length + w.logs.length, 0);
});

test('bounds: mode, n and reps are bounded integers; out of bounds is a 400 with zero connects, spins and fetches', async () => {
	const w = rig();
	for (const q of ['', 'mode=', 'mode=other', 'mode=CLOCK', 'mode=clock&n=0', 'mode=clock&n=' + (N_SPIN_MAX + 1), 'mode=clock&n=-1', 'mode=clock&n=1e3', 'mode=clock&n=abc', 'mode=clock&n=1.5',
		'mode=clock&reps=0', 'mode=clock&reps=' + (REPS_MAX + 1), 'mode=clock&reps=x', 'mode=clock&n=99999999999',
		'mode=shapes&n=0', 'mode=shapes&n=' + (N_MAX + 1), 'mode=shapes&n=abc', 'mode=shapes&n=1.5', 'mode=shapes&n=-3', 'mode=shapes&n=0x10']) {
		const r = await w.call('/?' + q, OK);
		assert.equal(r.status, 400, q);
	}
	assert.equal(w.connects, 0);
	assert.equal(w.spins.length, 0);
	assert.equal(w.fetches.length, 0);
	assert.equal((await w.call('/?mode=clock&n=' + N_SPIN_MAX + '&reps=' + REPS_MAX, OK)).status, 200, 'the bounds themselves are allowed');
	assert.equal((await w.call('/?mode=shapes&n=' + N_MAX, OK)).status, 200);
	assert.equal(N_SPIN_MAX, 2e8);
	assert.equal(REPS_MAX, 30);
	assert.equal(N_MAX, 60);
});

test('a valid token with a method other than GET is a 405, nothing runs', async () => {
	const w = rig();
	assert.equal((await w.call('/?mode=clock', OK, undefined, 'POST')).status, 405);
	assert.equal(w.connects + w.spins.length + w.fetches.length, 0);
});

test('median, intParam', () => {
	assert.equal(median([]), 0);
	assert.equal(median([5]), 5);
	assert.equal(median([9, 1, 5]), 5);
	assert.equal(median([4, 1, 2, 3]), 2.5);
	assert.equal(intParam(null, 7, 1, 9), 7);
	assert.equal(intParam('9', 7, 1, 9), 9);
	for (const bad of ['10', '0', '', 'a', '1.0', '-1', '1e1', '1234567890']) assert.ok(Number.isNaN(intParam(bad, 7, 1, 9)), bad);
});

test('runClock: A, B and C per rep, in the measured model (the CPU is not in the clock, only the wait is)', async () => {
	// A model isolate: real time R moves with spin and with I/O; the clock C moves only at I/O, by the wait (3 ms here).
	const w = { R: 0, C: 0, order: [] };
	const spin = (n) => { w.R += n; w.order.push('spin'); };
	const io = () => { w.order.push('io'); return new Promise((res) => setTimeout(() => { w.C += 3; w.R += 3; res(); }, 0)); };
	const r = await runClock({ now: () => w.C, spin, io, n: 40, reps: 4 });
	assert.deepEqual(r.a, [3, 3, 3, 3]);
	assert.deepEqual(r.b, [3, 3, 3, 3], 'the spin before the await is not in the delta');
	assert.deepEqual(r.c, [3, 3, 3, 3], 'the spin while the reply is in flight is not in the delta');
	assert.ok(w.R >= 4 * (3 * 3 + 80), 'real time did pass');
	// Per rep: io; spin, io; io, spin (C starts the fetch BEFORE the spin).
	assert.deepEqual(w.order.slice(0, 5), ['io', 'spin', 'io', 'io', 'spin']);
	assert.equal(w.order.filter((x) => x === 'spin').length, 8);
});

test('runClock: a clock that does see CPU would read it (the instrument can produce the other result)', async () => {
	let C = 0;
	const r = await runClock({ now: () => C, spin: (n) => { C += n; }, io: async () => { C += 1; }, n: 50, reps: 2 });
	assert.deepEqual(r.a, [1, 1]);
	assert.deepEqual(r.b, [51, 51]);
	assert.deepEqual(r.c, [51, 51]);
});

test('clock mode: one self-fetch to /noop on the same host per A, B, C; the answer holds n, reps and the deltas', async () => {
	const w = rig();
	const r = await w.call('/?mode=clock&n=1000&reps=3&u=https%3A%2F%2Fother.example%2F', { ...OK, 'x-extra': 'ignored' });
	assert.equal(r.status, 200);
	const body = await r.json();
	assert.equal(body.mode, 'clock');
	assert.equal(body.n, 1000);
	assert.equal(body.reps, 3);
	assert.deepEqual(body.a, [2, 2, 2]);
	assert.deepEqual(body.b, [2, 2, 2]);
	assert.deepEqual(body.c, [2, 2, 2]);
	assert.equal(w.fetches.length, 9, 'three per rep');
	assert.deepEqual(w.fetches, Array.from({ length: 9 }, () => ['https://probe.example/noop']), 'only the fixed URL is passed to each self-fetch');
	assert.deepEqual(w.spins, [1000, 1000, 1000, 1000, 1000, 1000]);
	assert.equal(w.connects, 0, 'no database in clock mode');
	assert.equal((await (await w.call('/?mode=clock', OK)).json()).reps, 10, 'defaults');
});

test('clock mode: a failed self-fetch is a 502 with a class word and no text', async () => {
	const w = rig({ failFetch: true });
	const r = await w.call('/?mode=clock&reps=1', OK);
	assert.equal(r.status, 502);
	assert.deepEqual(await r.json(), { ok: false, error: 'fetch', errno: null });
	assert.ok(!/boom/.test(JSON.stringify(w.logs)));
});

test('clock mode: a non-200 self-fetch fails the measurement and reports its status', async () => {
	for (const status of [204, 302, 503]) {
		const w = rig({ fetchStatus: status });
		const r = await w.call('/?mode=clock&reps=2', OK);
		assert.equal(r.status, 502);
		assert.deepEqual(await r.json(), { ok: false, error: 'fetch', errno: null, status });
		assert.deepEqual(w.logs, [{ m: 'pq1210-probe', mode: 1, error: 'fetch', errno: null, status }]);
		assert.equal(w.fetches.length, 1, 'the probe stops before timing another fetch');
	}
});

test('runShapes: median, min, max, rows and bytes per statement', async () => {
	let C = 0;
	const waits = [4, 2, 9];
	let i = 0;
	const out = await runShapes({ query: async () => { C += waits[i++ % 3]; return { rows: [['ab', 'c'], [new Uint8Array(3), null]] }; }, now: () => C, list: [['x', 'S']], n: 3 });
	assert.deepEqual(out.x, { median: 4, min: 2, max: 9, rows: 2, bytes: 6 });
});

test('TM-PQ1210-5.2 shapes mode: the SQL is the fixed read-only list, whatever the request says; n runs each', async () => {
	const w = rig();
	const r = await w.call('/?mode=shapes&n=2&sql=' + encodeURIComponent('DROP TABLE wp_options') + '&q=DELETE', { ...OK, 'x-sql': 'DROP TABLE x' });
	assert.equal(r.status, 200);
	const want = shapes('wp_').map((s) => s[1]);
	assert.deepEqual([...new Set(w.sql)].sort(), want.slice().sort());
	assert.equal(w.sql.length, want.length * 2, 'each statement n times');
	assert.ok(want.every((s) => /^SELECT /.test(s)), 'only SELECT');
	assert.ok(!want.some((s) => /;|\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|GRANT)\b/i.test(s)), 'no write verb, no second statement');
	assert.equal(want[0], SQL_PING);
	assert.equal(want[1], sqlOption('wp_'));
	assert.equal(sqlOption('wp_'), "SELECT option_value FROM wp_options WHERE option_name = 'siteurl'");
	assert.deepEqual(SHAPE_LABELS, ['ping', 'option', 'autoload', 'post', 'postmeta', 'terms']);
	const body = await r.json();
	assert.deepEqual(Object.keys(body.stats), SHAPE_LABELS);
	for (const s of Object.values(body.stats)) assert.deepEqual(s, { median: 6, min: 6, max: 6, rows: 2, bytes: SECRET_ROW.length + 4 + 2 });
	assert.equal(body.connectMs, 3);
	assert.equal(w.destroys, 1, 'the connection is closed with destroy()');
});

test('a table prefix from the config is checked; a bad one is a 500 with zero connects', async () => {
	for (const bad of ['wp_; DROP TABLE x', "wp_'", '', 'a'.repeat(33), 5, null]) {
		const w = rig();
		const r = await w.call('/?mode=shapes&n=1', OK, { PROBE_TOKEN: TOKEN, TABLE_PREFIX: bad });
		assert.equal(r.status, 500, JSON.stringify(bad));
		assert.equal(w.connects, 0);
	}
	const w = rig();
	await w.call('/?mode=shapes&n=1', OK, { PROBE_TOKEN: TOKEN, TABLE_PREFIX: 'pf9_' });
	assert.ok(w.sql.includes(sqlOption('pf9_')));
	assert.ok(w.sql.every((s) => !/\bwp_/.test(s)), 'the prefix is used in every table name');
});

test('TM-PQ1210-5.4: the answers and the logs hold numbers only: no row value, no SQL text', async () => {
	const w = rig();
	for (const q of ['/?mode=shapes&n=3', '/?mode=clock&n=10&reps=2']) {
		const r = await w.call(q, OK);
		const text = await r.text();
		const body = JSON.parse(text);
		assert.equal(body.ok, true);
		assert.ok(!text.includes('SECRET_ROW_VALUE') && !text.includes('victim'), 'no row value');
		assert.ok(!/SELECT|siteurl|option_value|wp_options|FROM/i.test(text), 'no SQL text');
		const leaves = [];
		(function walk(v) { if (v && typeof v === 'object') Object.values(v).forEach(walk); else leaves.push(v); })(body);
		for (const v of leaves) assert.ok(typeof v === 'number' || typeof v === 'boolean' || ['clock', 'shapes'].includes(v) || SHAPE_LABELS.includes(v), 'a leaf is a number, a boolean or a mode word: ' + JSON.stringify(v));
		assert.equal(r.headers.get('cache-control'), 'no-store');
	}
	assert.equal(w.logs.length, 2, 'one log line per request');
	for (const l of w.logs) for (const v of Object.values(l)) assert.ok(typeof v === 'number' || v === 'pq1210-probe');
	assert.ok(!/SELECT|siteurl|victim/i.test(JSON.stringify(w.logs)));
});

test('TM-PQ1210-5.4: an error names a class and an errno, never the text (which can name the user and the host)', async () => {
	for (const [rigOpts, cls] of [[{ failConnect: Object.assign(new Error("Access denied for user 'root'@'10.1.2.3' (using password: YES) host db.internal"), { errno: 1045 }) }, 'connect'], [{ failQuery: Object.assign(new Error("Table 'shop.wp_options' doesn't exist, user app_ro"), { errno: 1146 }) }, 'query']]) {
		const w = rig(rigOpts);
		const r = await w.call('/?mode=shapes&n=1', OK);
		assert.equal(r.status, 502);
		const body = await r.json();
		assert.equal(body.error, cls);
		assert.equal(body.errno, cls === 'connect' ? 1045 : 1146);
		const all = JSON.stringify(body) + JSON.stringify(w.logs);
		assert.ok(!/root|10\.1\.2\.3|db\.internal|app_ro|shop|password/i.test(all), 'no user, host or table in the answer or the log');
		assert.equal(w.logs.length, 1);
	}
	const w = rig({ failQuery: new Error('no errno here') });
	assert.equal((await (await w.call('/?mode=shapes&n=1', OK)).json()).errno, null);
});

test('the connection is closed after a good run and after a failed one', async () => {
	const w = rig();
	await w.call('/?mode=shapes&n=1', OK);
	assert.equal(w.destroys, 1);
	const f = rig({ failQuery: new Error('x') });
	await f.call('/?mode=shapes&n=1', OK);
	assert.equal(f.destroys, 1);
});

test('the old K sweep and calibrate() are gone (they needed a clock that sees CPU)', () => {
	const dir = fileURLToPath(new URL('.', import.meta.url));
	const t = readFileSync(join(dir, 'probe.mjs'), 'utf8');
	assert.ok(!/calibrate|zeroTimer|K_VALUES|createDbClock/.test(t));
});

test('TM-PQ1210-5.6: research/ holds no account id, Hyperdrive id, database name or host (32-hex ids, UUIDs, hostnames, key shapes)', () => {
	const dir = fileURLToPath(new URL('.', import.meta.url));
	const files = readdirSync(dir).filter((f) => f !== 'probe.test.mjs');
	assert.ok(files.includes('wrangler.toml.template') && files.includes('probe.mjs') && files.includes('README.md'));
	for (const f of files) {
		const t = readFileSync(join(dir, f), 'utf8');
		assert.ok(!/\b[0-9a-f]{32}\b/i.test(t), f + ': a 32-hex id');
		assert.ok(!/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i.test(t), f + ': a uuid');
		assert.ok(!/\b[a-z0-9-]+\.(psdb\.cloud|database\.azure\.com|rds\.amazonaws\.com|planetscale\.com)\b/i.test(t), f + ': a database host');
		assert.ok(!/pscale_(tkn|pw)_|cfut_|AKIA[0-9A-Z]{16}/.test(t), f + ': a key shape');
		assert.ok(!t.includes(String.fromCharCode(0x2013)) && !t.includes(String.fromCharCode(0x2014)), f + ': no em or en dash');
	}
	const tpl = readFileSync(join(dir, 'wrangler.toml.template'), 'utf8');
	assert.match(tpl, /id = "<HYPERDRIVE_CONFIG_ID>"/);
	assert.match(tpl, /region = "<PLACEMENT_REGION>"/);
	assert.match(tpl, /workers_dev = true/);
	assert.match(tpl, /preview_urls = false/);
	assert.ok(!/^\s*(routes?|triggers|\[triggers\]|crons|\[\[queues|custom_domain)/m.test(tpl.replace(/^#.*$/gm, '')), 'no route, cron or queue');
});
