// node --test research/pq1210-db-clock-probe/probe.test.mjs (pq1210, #2099, TM-PQ1210-5)
// probe.mjs with an injected connection, clock, timer and CPU work. The model isolate: real time R moves with CPU and
// waits; the clock C catches up to R only at I/O (a timer or a reply), as Date.now() does in a Worker.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createProbe, calibrate, N_MAX, SQL_PING, sqlOption, K_VALUES } from './probe.mjs';

const TOKEN = 'probe-secret-value';
const SECRET_ROW = 'https://victim.example/SECRET_ROW_VALUE';
function rig({ rttMs = 6, tickMs = 1, failConnect = null, failQuery = null } = {}) {
	const w = { R: 0, C: 0, connects: 0, ends: 0, sql: [], logs: [] };
	w.now = () => w.C;
	w.tick = async () => { w.R += tickMs; w.C = w.R; };
	w.run = (iters) => { w.R += iters / 1000; }; // CPU: 1000 iterations per ms of real time; the clock does not move
	w.connect = async () => {
		w.connects++;
		if (failConnect) throw failConnect;
		w.R += 3; w.C = w.R;
		return {
			query: async (sql) => { w.sql.push(sql); if (failQuery) throw failQuery; w.R += rttMs; w.C = w.R; return { kind: 'rows', rows: [[SECRET_ROW]] }; },
			end: async () => { w.ends++; },
			destroy() {},
		};
	};
	w.probe = createProbe({ connect: w.connect, now: w.now, tick: w.tick, run: w.run, log: (o) => w.logs.push(o) });
	w.call = (path, headers, env, method = 'GET') => w.probe.handle(new Request('https://probe.example' + path, { method, headers }), env === undefined ? { PROBE_TOKEN: TOKEN } : env);
	return w;
}
const OK = { 'x-probe-token': TOKEN };

test('TM-PQ1210-5.1: no token, a wrong token, an empty secret, the token in the URL: 404 with zero connects and no CPU loop', async () => {
	const w = rig();
	let ran = 0; const run = w.run; w.run = (i) => { ran++; run(i); };
	w.probe = createProbe({ connect: w.connect, now: w.now, tick: w.tick, run: w.run, log: (o) => w.logs.push(o) });
	for (const [path, headers, env] of [
		['/?n=3&k=0', {}, undefined],
		['/?n=3&k=0', { 'x-probe-token': 'wrong' }, undefined],
		['/?n=3&k=0&token=' + TOKEN, {}, undefined],
		['/?n=3&k=0&x-probe-token=' + TOKEN, {}, undefined],
		['/?n=3&k=0', { authorization: 'Bearer ' + TOKEN }, undefined],
		['/?n=3&k=0', { 'x-probe-token': '' }, { PROBE_TOKEN: '' }],
		['/?n=3&k=0', { 'x-probe-token': 'x' }, { PROBE_TOKEN: '' }],
		['/?n=3&k=0', { 'x-probe-token': 'x' }, {}],
		['/?n=3&k=0', {}, { PROBE_TOKEN: undefined }],
		['/?n=9999&k=99', {}, undefined], // out of bounds AND no token: still 404, not 400
	]) {
		const r = await w.call(path, headers, env);
		assert.equal(r.status, 404, path + ' ' + JSON.stringify(headers));
	}
	assert.equal(w.connects, 0, 'no connect');
	assert.equal(ran, 0, 'no CPU loop');
	assert.equal(w.logs.length, 0, 'no log line');
});

test('TM-PQ1210-5.2: N and K are bounded integers; out of bounds is a 400 with zero connects', async () => {
	const w = rig();
	for (const q of ['n=0', 'n=' + (N_MAX + 1), 'n=-1', 'n=abc', 'n=1.5', 'n=1e2', 'n=', 'n=0x10', 'k=1', 'k=3', 'k=11', 'k=20', 'k=-1', 'k=5.0', 'k=abc', 'n=5&k=100']) {
		const r = await w.call('/?' + q, OK);
		assert.equal(r.status, 400, q);
	}
	assert.equal(w.connects, 0);
	for (const k of K_VALUES) assert.equal((await w.call('/?n=1&k=' + k, OK)).status, 200, 'k=' + k);
	assert.equal((await w.call('/?n=' + N_MAX + '&k=0', OK)).status, 200, 'the bound itself is allowed');
});

test('a valid token with a method other than GET is a 405, no connect', async () => {
	const w = rig();
	assert.equal((await w.call('/?n=1', OK, undefined, 'POST')).status, 405);
	assert.equal(w.connects, 0);
});

test('TM-PQ1210-5.2: the SQL is two constants, whatever the request says', async () => {
	const w = rig();
	const r = await w.call('/?n=2&k=0&sql=' + encodeURIComponent('DROP TABLE wp_options') + '&q=DELETE', { ...OK, 'x-sql': 'DROP TABLE x' });
	assert.equal(r.status, 200);
	assert.deepEqual([...new Set(w.sql)].sort(), [SQL_PING, sqlOption('wp_')].sort());
	assert.equal(w.sql.length, 2 * 2 * 2, 'n rounds x two statements x naive and ticked');
	assert.equal(sqlOption('wp_'), "SELECT option_value FROM wp_options WHERE option_name = 'siteurl'");
});

test('a table prefix from the config is checked; a bad one is a 500 with zero connects', async () => {
	for (const bad of ['wp_; DROP TABLE x', "wp_'", '', 'a'.repeat(33), 5, null]) {
		const w = rig();
		const r = await w.call('/?n=1', OK, { PROBE_TOKEN: TOKEN, TABLE_PREFIX: bad });
		assert.equal(r.status, 500, JSON.stringify(bad));
		assert.equal(w.connects, 0);
	}
	const w = rig();
	await w.call('/?n=1', OK, { PROBE_TOKEN: TOKEN, TABLE_PREFIX: 'pf9_' });
	assert.ok(w.sql.includes(sqlOption('pf9_')));
});

test('TM-PQ1210-5.4: the answer and the logs hold numbers only: no row value, no SQL text', async () => {
	const w = rig();
	const r = await w.call('/?n=3&k=2', OK);
	const text = await r.text();
	const body = JSON.parse(text);
	assert.equal(body.ok, true);
	for (const t of [text, JSON.stringify(w.logs)]) {
		assert.ok(!t.includes('SECRET_ROW_VALUE') && !t.includes('victim'), 'no row value');
		assert.ok(!/SELECT|siteurl|option_value|wp_options/i.test(t), 'no SQL text');
	}
	const leaves = [];
	(function walk(v) { if (v && typeof v === 'object') Object.values(v).forEach(walk); else leaves.push(v); })(body);
	for (const v of leaves) assert.ok(typeof v === 'number' || typeof v === 'boolean', 'a leaf is a number or a boolean: ' + JSON.stringify(v));
	assert.equal(w.logs.length, 1, 'one log line per request');
	for (const v of Object.values(w.logs[0])) assert.ok(typeof v === 'number' || v === 'pq1210-probe');
	assert.equal(r.headers.get('cache-control'), 'no-store');
});

test('TM-PQ1210-5.4: an error names a class and an errno, never the text (which can name the user and the host)', async () => {
	for (const [rigOpts, cls] of [[{ failConnect: Object.assign(new Error("Access denied for user 'root'@'10.1.2.3' (using password: YES) host db.internal"), { errno: 1045 }) }, 'connect'], [{ failQuery: Object.assign(new Error("Table 'shop.wp_options' doesn't exist, user app_ro"), { errno: 1146 }) }, 'query']]) {
		const w = rig(rigOpts);
		const r = await w.call('/?n=1', OK);
		assert.equal(r.status, 502);
		const body = await r.json();
		assert.equal(body.error, cls);
		assert.equal(body.errno, cls === 'connect' ? 1045 : 1146);
		const all = JSON.stringify(body) + JSON.stringify(w.logs);
		assert.ok(!/root|10\.1\.2\.3|db\.internal|app_ro|shop|password/i.test(all), 'no user, host or table in the answer or the log');
		assert.equal(w.logs.length, 1);
	}
	const w = rig({ failQuery: new Error('no errno here') });
	assert.equal((await (await w.call('/?n=1', OK)).json()).errno, null);
});

test('the connection is closed after a good run and after a failed one', async () => {
	const w = rig();
	await w.call('/?n=2', OK);
	assert.equal(w.ends, 1);
	const f = rig({ failQuery: new Error('x') });
	await f.call('/?n=2', OK);
	assert.equal(f.ends, 1);
});

test('the calibration reads the spin with a ticked clock: 1000 iterations per ms in the model', async () => {
	const w = rig({ tickMs: 0 });
	const c = await calibrate({ now: w.now, tick: w.tick, run: w.run });
	assert.ok(Math.abs(c.iterPerMs - 1000) < 1, 'iterPerMs ' + c.iterPerMs);
	assert.ok(c.ms >= 50);
	const w2 = rig({ tickMs: 2 });
	const t = await calibrate({ now: w2.now, tick: w2.tick, run: w2.run });
	assert.ok(Math.abs(t.iterPerMs - 1000) < 1, 'the tick cost is taken off: ' + t.iterPerMs);
	assert.equal(t.tickMs, 2);
	const short = await calibrate({ now: w.now, tick: w.tick, run: () => {}, targetMs: 50, maxRounds: 3 });
	assert.equal(short.iterPerMs, 0, 'a run that ends below targetMs is not a rate');
	const z = await calibrate({ now: () => 0, tick: async () => {}, run: () => {} });
	assert.equal(z.iterPerMs, 0, 'a clock that never moves reads no rate, not a division by zero');
});

test('the K sweep: naive grows with K (CPU plus round trip), rtt stays at the round trip, gap tracks K', async () => {
	const rows = [];
	for (const k of K_VALUES) {
		const w = rig({ rttMs: 6, tickMs: 1 });
		const body = await (await w.call('/?n=5&k=' + k, OK)).json();
		const ping = body.stats.ping;
		rows.push({ k, naive: ping.naive.p50, gap: ping.gap.p50, rtt: ping.rtt.p50 });
		assert.equal(ping.rtt.p50, 6, 'rtt is the round trip alone at K=' + k);
		assert.equal(ping.naive.p50, k + 6, 'naive is K ms of CPU plus the round trip at K=' + k);
		assert.equal(ping.gap.p50, k + 1, 'gap is K ms of CPU plus the 1 ms tick at K=' + k);
		assert.equal(body.connectMs, 3);
	}
	assert.deepEqual(rows.map((r) => r.naive), [6, 8, 11, 16]);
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
	}
	const tpl = readFileSync(join(dir, 'wrangler.toml.template'), 'utf8');
	assert.match(tpl, /id = "<HYPERDRIVE_CONFIG_ID>"/);
	assert.match(tpl, /region = "<PLACEMENT_REGION>"/);
	assert.match(tpl, /workers_dev = true/);
	assert.match(tpl, /preview_urls = false/);
	assert.ok(!/^\s*(routes?|triggers|\[triggers\]|crons|\[\[queues|custom_domain)/m.test(tpl.replace(/^#.*$/gm, '')), 'no route, cron or queue');
});

test('a calibration that cannot reach targetMs is an error before any statement, never a huge spin', async () => {
	const w = rig();
	let spun = 0;
	// CPU that costs no clock time: every calibration round reads under targetMs.
	const probe = createProbe({ connect: w.connect, now: w.now, tick: w.tick, run: () => { spun++; }, log: (o) => w.logs.push(o) });
	const r = await probe.handle(new Request('https://probe.example/?n=3&k=10', { headers: OK }), { PROBE_TOKEN: TOKEN });
	assert.equal(r.status, 502);
	assert.equal((await r.json()).error, 'calibrate');
	assert.equal(w.sql.length, 0, 'no statement was sent');
	assert.ok(spun <= 12, 'only the bounded calibration rounds ran: ' + spun);
	assert.equal(w.ends, 1, 'the connection is closed');
});
