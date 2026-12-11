// bq1211 (#2202): the probe handler, offline. node --test research/bq1211-boot-stmt-probe/probe.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createProbe, statements, SQL_SMALL, SQL_BIG, MODES, BURNS, K_MAX, BURN_ITERS_MAX, TABLE } from './probe.mjs';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
test('N2: the gate compares the header with tokensEqual (constant time), not with an operator', () => {
	const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'probe.mjs'), 'utf8');
	assert.match(src, /await tokensEqual\(req\.headers\.get\('x-probe-token'\), env && env\.PROBE_TOKEN\)/);
	assert.doesNotMatch(src, /PROBE_TOKEN\s*[!=]==|[!=]==\s*[^;\n]*PROBE_TOKEN/);
});

const TOKEN = 'probe-token-for-the-test';
const SECRET_CELL = 'SECRET-OPTION-VALUE-9f3a';

// A model isolate: the clock moves only at I/O (a query adds its latency when it resolves), like Workers.
function rig({ latencies = [30, 10, 10, 10, 10, 10], failAt = -1, connectThrows = null } = {}) {
	const ev = [];
	let t = 1000, q = 0, connects = 0, spins = 0, destroys = 0;
	const lines = [];
	const probe = createProbe({
		now: () => t,
		spin: (n) => { spins++; ev.push(`spin:${n}`); },
		randomId: () => 'iso00001',
		log: (o) => lines.push(JSON.stringify(o)),
		connect: async () => {
			connects++;
			if (connectThrows) throw connectThrows;
			return {
				query: (sql) => {
					ev.push(`send:${sql === SQL_BIG ? 'big' : 'small'}`);
					const i = q++;
					return new Promise((ok, no) => setTimeout(() => {
						t += latencies[i] ?? 10;
						if (i === failAt) { const e = new Error('Access denied for user probe@secret-host'); e.errno = 1045; return no(e); }
						ok({ rows: sql === SQL_BIG ? Array.from({ length: 3 }, () => ['n', SECRET_CELL]) : [[SECRET_CELL]] });
					}, 0));
				},
				destroy: () => { destroys++; },
			};
		},
	});
	return { probe, ev, lines, get connects() { return connects; }, get spins() { return spins; }, get destroys() { return destroys; } };
}
const env = (o = {}) => ({ PROBE_TOKEN: TOKEN, RUN_NONCE: '7', ...o });
const get = (probe, qs, headers = { 'x-probe-token': TOKEN }, e = env(), method = 'GET') => probe.handle(new Request(`https://p.example/?${qs}`, { method, headers }), e);

test('R4: no valid token is a plain 404 before any counter, connect or spin', async () => {
	const r = rig();
	const cases = [
		['no header', {}, env()],
		['wrong token', { 'x-probe-token': 'nope' }, env()],
		['empty token', { 'x-probe-token': '' }, env()],
		['secret unset', { 'x-probe-token': TOKEN }, { RUN_NONCE: '7' }],
		['secret empty', { 'x-probe-token': '' }, env({ PROBE_TOKEN: '' })],
	];
	for (const [what, h, e] of cases) {
		const res = await get(r.probe, 'mode=order', h, e);
		assert.equal(res.status, 404, what);
		assert.equal(await res.text(), 'Not Found', what);
	}
	const inUrl = await r.probe.handle(new Request(`https://p.example/?mode=order&x-probe-token=${TOKEN}&token=${TOKEN}`), env());
	assert.equal(inUrl.status, 404, 'the token in the URL does not open the door');
	assert.equal(r.connects, 0);
	assert.equal(r.spins, 0);
	const first = await (await get(r.probe, 'mode=hello')).json();
	assert.equal(first.seq, 1, 'strangers did not move the isolate counter');
});

test('a method but GET is 405 and connects nothing', async () => {
	const r = rig();
	assert.equal((await get(r.probe, 'mode=order', undefined, env(), 'POST')).status, 405);
	assert.equal(r.connects, 0);
});

test('R5: an enum and bounded integers; anything else is a 400 before any connect or spin', async () => {
	const r = rig();
	for (const qs of ['', 'mode=drop', 'mode=order&burn=heavy', `mode=order&k=0`, `mode=order&k=${K_MAX + 1}`, 'mode=order&k=1e3', `mode=order&burn=pre&iters=${BURN_ITERS_MAX + 1}`, 'mode=order&iters=0', 'mode=order&iters=-5', 'sql=SELECT+1']) {
		assert.equal((await get(r.probe, qs)).status, 400, qs);
	}
	assert.equal(r.connects, 0);
	assert.equal(r.spins, 0);
});

test('the statement lists are fixed: order is k small, size alternates big and small, hello has none', () => {
	assert.deepEqual(statements('order', 3).map((s) => s[0]), ['small', 'small', 'small']);
	assert.deepEqual(statements('size', 4).map((s) => s[0]), ['big', 'small', 'big', 'small']);
	assert.deepEqual(statements('hello', 4), []);
	for (const [, sql] of [...statements('size', 6)]) {
		assert.match(sql, /^SELECT /);
		assert.ok(sql.includes(TABLE));
		assert.doesNotMatch(sql, /;|--|\/\*|INTO|FOR UPDATE|LOCK/i);
	}
	assert.deepEqual([...MODES], ['order', 'size', 'hello']);
	assert.deepEqual([...BURNS], ['none', 'pre', 'during']);
});

test('the wait is the product clock: reply stamp minus the stamp before the send, per position, in order', async () => {
	const r = rig({ latencies: [31, 12, 11, 10] });
	const j = await (await get(r.probe, 'mode=order&k=4')).json();
	assert.equal(j.ok, true);
	assert.deepEqual(j.st.map((s) => s.waitMs), [31, 12, 11, 10]);
	assert.deepEqual(j.st.map((s) => s.label), ['small', 'small', 'small', 'small']);
	assert.deepEqual(j.st.map((s) => s.rows), [1, 1, 1, 1]);
	assert.equal(j.nonce, 7);
	assert.equal(j.iso, 'iso00001');
	assert.equal(r.destroys, 1);
	const s = await (await get(r.probe, 'mode=size&k=2')).json();
	assert.deepEqual(s.st.map((x) => [x.label, x.rows]), [['big', 3], ['small', 1]]);
	assert.ok(s.st[0].bytes > s.st[1].bytes);
});

test('seq counts gated requests in one isolate, so seq 1 is the first request of a fresh isolate', async () => {
	const r = rig();
	const a = await (await get(r.probe, 'mode=order&k=1')).json();
	const b = await (await get(r.probe, 'mode=size&k=1')).json();
	const h = await (await get(r.probe, 'mode=hello')).json();
	assert.deepEqual([a.seq, b.seq, h.seq], [1, 2, 3]);
	assert.equal(h.st.length, 0);
	assert.equal(r.connects, 2, 'hello opens no connection');
});

test('candidate 3: burn=pre spins before the first send, burn=during spins after it and before the await, none never spins; once', async () => {
	for (const [burn, want] of [['none', []], ['pre', ['spin:123', 'send:small']], ['during', ['send:small', 'spin:123']]]) {
		const r = rig();
		await get(r.probe, `mode=order&k=3&burn=${burn}&iters=123`);
		const want2 = want.length ? want : ['send:small'];
		assert.deepEqual(r.ev.slice(0, want2.length), want2, burn);
		assert.equal(r.ev.filter((e) => e.startsWith('spin')).length, burn === 'none' ? 0 : 1, `${burn}: one burn per request, not one per statement`);
	}
});

test('R5: no row value in the answer or in a log line; an error is a class word and an errno, never the text', async () => {
	const r = rig();
	const body = await (await get(r.probe, 'mode=size&k=4')).text();
	assert.ok(!body.includes(SECRET_CELL) && !r.lines.join('').includes(SECRET_CELL));
	const bad = rig({ failAt: 1 });
	const res = await get(bad.probe, 'mode=order&k=3');
	const text = await res.text();
	assert.equal(res.status, 502);
	assert.deepEqual(JSON.parse(text), { ok: false, error: 'query', errno: 1045 });
	assert.ok(!text.includes('secret-host') && !bad.lines.join('').includes('secret-host') && !bad.lines.join('').includes('probe@'));
	assert.equal(bad.destroys, 1, 'the connection is closed on an error');
	const cx = rig({ connectThrows: Object.assign(new Error('connect to db.internal.example failed'), { errno: 2003 }) });
	const c = await get(cx.probe, 'mode=order');
	assert.deepEqual(await c.json(), { ok: false, error: 'connect', errno: 2003 });
	assert.ok(!cx.lines.join('').includes('db.internal.example'));
});
