// bq1211 (#2202): the runner against a FAKE Cloudflare API and the REAL probe handler, offline.
// node --test research/bq1211-boot-stmt-probe/runner.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
	parseArgs, planCost, parseDbFile, percentile, summarize, formatTables, parseCsv, CSV_HEADER, run, buildBundle, rewriteImports, guardAccount, ABORT_SIGNALS,
	SCRIPT, HD_NAME, SECRET, TEST_ACCOUNT_PREFIX, DEFAULT_CELLS, READBACK_TRIES, pollUntil200, observabilityOff, READ_LAG_TRIES, READ_LAG_BOUND_MS, READ_LAG_STEP_MS,
} from './runner.mjs';
import { createProbe, SQL_BIG } from './probe.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const ACCT = TEST_ACCOUNT_PREFIX + 'a'.repeat(24); // a made-up id with the test account's prefix
const OTHER = 'fabcb25d' + 'b'.repeat(24); // a made-up id with the production account's prefix: the guard must never reach it
const DB = { host: 'db.internal.example', port: 3306, database: 'dbname', user: 'probe_ro', password: 'DB-PASSWORD-VALUE' };
const TOKEN = 'cf-token-value-for-the-test';
const ok = (result, extra = {}) => new Response(JSON.stringify({ success: true, errors: [], messages: [], result, ...extra }), { status: 200, headers: { 'content-type': 'application/json' } });
const nf = (code = 10007) => new Response(JSON.stringify({ success: false, errors: [{ code, message: 'not found' }], result: null }), { status: 404, headers: { 'content-type': 'application/json' } });
const DEF = Symbol('default'); // the fake answers what the upload said, unless a test names another observability answer (null included)

// The fake account. Reads of a deleted thing keep answering 200 for `lag` more reads (Cloudflare reads lag). A delete that is
// `broken` answers 200 and removes nothing. Each upload is a new version: its own isolate (a new createProbe), and the first
// `stale` requests after an upload are still served by the old version.
// Options for the review fixes: hdLost (the create lands, the answer is a 500), hdExists (a bq1211 config is already there),
// forcePreviews (the platform reads preview URLs back as on whatever was sent), cpuRead and obsRead (what the settings read answers),
// lagUp ({settings, secrets, script}: that many 404s on each read after the FIRST upload, measured on the real API 2026-12-11) and nfCode (the code of a 404).
function world({ accounts = [ACCT], lag = 0, brokenHd = false, scriptExists = false, settings404 = false, openDoor = false, dbDown = false, stale = 1, uploadStatus = 200, hdLost = false, hdExists = false, forcePreviews = false, cpuRead = null, obsRead = DEF, omitObservability = false, deleteStatus = 200, lagUp = {}, nfCode = 10007, edge1042 = 0 } = {}) {
	const w = { edge1042, nfCode, staleServed: 0, scripts: new Map(), hds: new Map(), calls: [], deletes: [], uploads: 0, secretSeen: null, versions: [], sdOn: false, prev: null, urls: [], sd: null };
	if (hdExists) w.hds.set('hd-old', { name: 'bq1211-old-config', gone: 0 });
	if (scriptExists) w.scripts.set(SCRIPT, { nonce: 'x', secret: 'theirs', gone: 0, probe: null, meta: { limits: { cpu_ms: 2000 }, observability: { enabled: false } } });
	const mkProbe = (e) => createProbe({
		now: (() => { let t = 1000; return () => (t += 3); })(),
		spin: () => {}, randomId: () => 'iso' + w.versions.length.toString().padStart(5, '0'), log: () => {},
		connect: async () => {
			if (dbDown) throw Object.assign(new Error('x'), { errno: 2003 });
			return { query: async (sql) => ({ rows: sql === SQL_BIG ? [['a', 'b'], ['c', 'd']] : [['v']] }), destroy() {} };
		},
	});
	w.fetchImpl = async (url, init = {}) => {
		const m = init.method || 'GET';
		const u = new URL(url);
		const path = u.pathname.replace('/client/v4', '');
		w.calls.push(`${m} ${path.replace(ACCT, '<a>')}`);
		assert.ok(String(init.headers.authorization).includes(TOKEN));
		if (path === '/accounts') return ok(accounts.map((id) => ({ id })));
		const p = path.replace(`/accounts/${ACCT}`, '');
		if (p === '/workers/subdomain') return ok({ subdomain: 'acme' });
		let mm;
		if ((mm = /^\/workers\/scripts\/([^/]+)(?:\/(settings|secrets\/[A-Z_]+|subdomain))?$/.exec(p))) {
			const [, name, sub] = mm;
			const s = w.scripts.get(name);
			if (m === 'PUT' && !sub) {
				if (uploadStatus !== 200) return new Response(JSON.stringify({ success: false, errors: [{ code: 10021, message: 'bad' }] }), { status: uploadStatus });
				const meta = JSON.parse(await init.body.get('metadata').text());
				const nonce = meta.bindings.find((b) => b.name === 'RUN_NONCE').text;
				const secret = meta.bindings.find((b) => b.name === SECRET).text;
				w.secretSeen = secret;
				assert.deepEqual(meta.placement, { region: 'aws:us-east-1' });
				assert.equal(meta.limits.cpu_ms, 2000);
				assert.deepEqual(meta.observability, { enabled: false });
				w.uploads++;
				const old = s ? s.probe : null;
				w.scripts.set(name, { nonce, secret, gone: 0, probe: mkProbe(), old, staleLeft: stale, meta, lag: s ? s.lag : { ...lagUp } });
				w.versions.push(nonce);
				return ok({ id: name });
			}
			if (m === 'DELETE' && !sub) {
				w.deletes.push(`script ${name}`);
				if (s) s.gone = 1;
				return deleteStatus === 200 ? ok(null) : new Response(null, { status: deleteStatus });
			}
			if (m === 'POST' && sub === 'subdomain') { w.sdOn = true; w.sd = JSON.parse(init.body); return ok(w.sd); }
			if (m === 'GET') {
				if (!s || (sub === 'settings' && settings404)) return nf(nfCode);
				const lk = sub ? sub.split('/')[0] : 'script';
				if (s.lag && s.lag[lk] > 0) { s.lag[lk]--; return nf(nfCode); }
				if (s.gone) { if (s.gone++ > lag) { w.scripts.delete(name); return nf(); } }
				if (sub === 'subdomain') return ok({ enabled: true, previews_enabled: false, ...(w.sd || {}), ...(forcePreviews ? { previews_enabled: true } : {}) });
				return ok({ placement: { region: 'aws:us-east-1' }, limits: cpuRead === null ? s.meta.limits : { cpu_ms: cpuRead }, observability: omitObservability ? undefined : obsRead === DEF ? s.meta.observability : obsRead });
			}
		}
		if (p === '/hyperdrive/configs' && m === 'POST') {
			const b = JSON.parse(init.body);
			assert.equal(b.caching.disabled, true);
			assert.equal(b.name, HD_NAME);
			w.hds.set('hd-id-1', { name: b.name, gone: 0 });
			if (hdLost) return new Response(JSON.stringify({ success: false, errors: [{ code: 1, message: 'upstream' }] }), { status: 500 });
			return ok({ id: 'hd-id-1', name: b.name, caching: { disabled: true } });
		}
		if ((mm = /^\/hyperdrive\/configs\/([^/]+)$/.exec(p))) {
			const h = w.hds.get(mm[1]);
			if (m === 'DELETE') { w.deletes.push(`hd ${mm[1]}`); if (h && !brokenHd) h.gone = 1; return ok(null); }
			if (!h) return nf();
			if (h.gone) { if (h.gone++ > lag) { w.hds.delete(mm[1]); return nf(); } }
			return ok({ id: mm[1], name: h.name, caching: { disabled: true } });
		}
		if (p === '/workers/scripts' && m === 'GET') return ok([...w.scripts.keys()].map((id) => ({ id })));
		if (p === '/hyperdrive/configs' && m === 'GET') return ok([...w.hds.entries()].map(([id, h]) => ({ id, name: h.name })));
		throw new Error(`fake: unhandled ${m} ${p}`);
	};
	// The probe, from outside: the version the API holds, but the first `stale` requests after an upload see the old one.
	w.probeFetch = async (url, init = {}) => {
		w.urls.push(String(url));
		if (w.edge1042 > 0) { w.edge1042--; w.edgeHits = (w.edgeHits || 0) + 1; return new Response('error code: 1042', { status: 404 }); }
		const s = w.scripts.get(SCRIPT);
		if (!s || s.gone) return new Response('', { status: 530 });
		let target = s;
		if (s.staleLeft > 0 && s.old) { s.staleLeft--; w.staleServed++; target = { ...s.old.__v, probe: s.old }; }
		const req = new Request(url, { method: init.method, headers: init.headers });
		if (openDoor) return new Response('{"nonce":0}', { status: 200 });
		const e = { PROBE_TOKEN: s.secret, RUN_NONCE: target === s ? s.nonce : String(Number(s.nonce) - 1) };
		return (target === s ? s.probe : s.old).handle(req, e);
	};
	return w;
}
const args = (o = {}) => ({ ...parseArgs(['--out', 'x.csv', '--n-cold', '2', '--warm-per-deploy', '1', '--cells', 'order:none,size:during']), ...o });
function cfgFor(w, o = {}) {
	const logs = [];
	const files = new Map();
	return {
		cfg: {
			token: TOKEN, acct: ACCT, db: DB, args: args(), fetchImpl: w.fetchImpl, probeFetch: w.probeFetch,
			sleep: async () => {}, now: () => 1765000000000, log: (s) => logs.push(s),
			readText: (p) => readFileSync(resolve(here, p), 'utf8'),
			writeFile: async (p, t) => files.set(p, t),
			randomBytes: (n) => Uint8Array.from({ length: n }, (_, i) => (i * 37 + 11) % 256), ...o,
		},
		logs, files,
	};
}

// ---------- arguments and cost ----------
test('arguments: defaults, bounds, a bad cell, an unknown flag, --out required', () => {
	const a = parseArgs(['--out', 'o.csv']);
	assert.deepEqual([a.nCold, a.warmPer, a.k, a.cells.length, a.placement], [20, 2, 4, 6, 'aws:us-east-1']);
	for (const bad of [['--out', 'o', '--n-cold', '0'], ['--out', 'o', '--n-cold', '201'], ['--out', 'o', '--n-cold', 'x'], ['--out', 'o', '--k', '7'], ['--out', 'o', '--iters', '50000001'],
		['--out', 'o', '--cells', 'order:heavy'], ['--out', 'o', '--cells', 'sql:none'], ['--out', 'o', '--cells', 'order:none,order:none'], ['--out', 'o', '--wat', '1'], ['--out', 'o', '--placement', 'x y'], ['--n-cold', '5']]) {
		assert.throws(() => parseArgs(bad), (e) => e.refusal === true, bad.join(' '));
	}
	assert.equal(parseArgs(['--plan']).plan, true);
});
test('the cost is stated before the run (R6): deploys, requests, statements', () => {
	const c = planCost(parseArgs(['--out', 'o']));
	assert.deepEqual([c.coldSamples, c.warmSamples, c.deploys], [120, 240, 121]);
	assert.equal(c.statementsMax, 120 * 3 * 4);
});
test('the database file: all five names are needed and a refusal never prints a value', () => {
	assert.deepEqual(parseDbFile('DB_HOST=h\nDB_PORT=3306\nDB_NAME=n\nDB_USER=u\nDB_PASSWORD="pw"\n'), { host: 'h', port: 3306, database: 'n', user: 'u', password: 'pw' });
	assert.throws(() => parseDbFile('DB_HOST=h\nDB_PORT=3306\nDB_NAME=n\nDB_USER=u\n'), (e) => /DB_PASSWORD/.test(e.message) && e.refusal);
	assert.throws(() => parseDbFile('DB_HOST=h\nDB_PORT=abc\nDB_NAME=n\nDB_USER=u\nDB_PASSWORD=SECRETPW'), (e) => !e.message.includes('SECRETPW'));
});

// ---------- the table math ----------
test('percentile is nearest rank: p50 and p90 of 1..10 are 5 and 9; one value is itself; none is NaN', () => {
	const xs = [10, 1, 9, 2, 8, 3, 7, 4, 6, 5];
	assert.equal(percentile(xs, 0.5), 5);
	assert.equal(percentile(xs, 0.9), 9);
	assert.equal(percentile([42], 0.9), 42);
	assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], 0.9), 10);
	assert.ok(Number.isNaN(percentile([], 0.5)));
	assert.deepEqual(summarize([3, 1, 2]), { n: 3, p50: 2, p90: 3 });
});
test('the table: p50, p90 and n per candidate, and the cold over warm ratio of the first statement', () => {
	const mk = (temp, pos, label, w, mode = 'order', burn = 'none') => ({ ts: 't', cell: `${mode}:${burn}`, mode, burn, temp, sample: 0, nonce: 1, iso: 'i', seq: 1, connectMs: 5, pos, label, waitMs: w, rows: 1, bytes: 1 });
	const rows = [];
	for (const w of [30, 28, 33, 29, 31, 27, 34, 30, 32, 60]) rows.push(mk('cold', 0, 'small', w));
	for (const w of [11, 12, 10, 13, 11, 12, 10, 11, 12, 11]) rows.push(mk('warm', 0, 'small', w));
	for (const w of [11, 12, 10, 13, 11, 12, 10, 11, 12, 11]) rows.push(mk('cold', 1, 'small', w));
	const t = formatTables(rows).join('\n');
	assert.match(t, /order\s+none\s+cold\s+small\s+first\s+10\s+30\s+34/); // p50 30 (rank 5 of the sorted 10), p90 34 (rank 9)
	assert.match(t, /order\s+none\s+warm\s+small\s+first\s+10\s+11\s+12/);
	assert.match(t, /order\s+none\s+small\s+2\.73/); // 30 / 11
	assert.match(t, /order\s+none\s+cold\s+small\s+later\s+10\s+11\s+12/);
});
test('csv round trip', () => {
	const r = { ts: '2026-12-11T00:00:00.000Z', cell: 'order:pre', mode: 'order', burn: 'pre', temp: 'cold', sample: 3, nonce: 4, iso: 'abcd0001', seq: 1, connectMs: 6, pos: 0, label: 'small', waitMs: 31, rows: 1, bytes: 22 };
	const csv = [CSV_HEADER, [r.ts, r.cell, r.mode, r.burn, r.temp, r.sample, r.nonce, r.iso, r.seq, r.connectMs, r.pos, r.label, r.waitMs, r.rows, r.bytes].join(',')].join('\n');
	assert.deepEqual(parseCsv(csv), [r]);
});

// ---------- R2: the account guard ----------
test('R2: not the test account id: refused before ANY API call', async () => {
	const w = world();
	const { cfg, logs } = cfgFor(w, { acct: OTHER });
	const r = await run(cfg);
	assert.equal(r.code, 2);
	assert.deepEqual(w.calls, []);
	assert.match(logs.join('\n'), /not the test account/);
});
test('R2: the API says another account, or two, or nothing readable: refused, nothing created, nothing deleted', async () => {
	for (const accounts of [[OTHER], [ACCT, OTHER], []]) {
		const w = world({ accounts });
		const { cfg } = cfgFor(w);
		const r = await run(cfg);
		assert.equal(r.code, 2, JSON.stringify(accounts.map((a) => a.slice(0, 8))));
		assert.deepEqual(w.calls, ['GET /accounts'], 'only the account read happened');
		assert.equal(w.uploads, 0);
		assert.deepEqual(w.deletes, []);
	}
	const bad = { ...cfgFor(world()).cfg, fetchImpl: async () => new Response('{}', { status: 403 }) };
	await assert.rejects(guardAccount(bad), (e) => e.refusal && /fail closed/.test(e.message));
});
test('a name that already exists is not ours: refused, and never deleted', async () => {
	const w = world({ scriptExists: true });
	const { cfg } = cfgFor(w);
	const r = await run(cfg);
	assert.equal(r.code, 2);
	assert.deepEqual(w.deletes, []);
	assert.ok(w.scripts.has(SCRIPT));
});

// ---------- the whole run ----------
test('a full run: deploys, closed to a stranger, cold samples are fresh isolates, teardown reads back 404, exit 0', async () => {
	const w = world();
	const { cfg, logs, files } = cfgFor(w);
	const r = await run(cfg);
	assert.equal(r.code, 0, logs.join('\n'));
	// R4
	for (const what of ['no token', 'a wrong token', 'a wrong token in the URL']) assert.ok(logs.some((l) => l.startsWith(`R4: ${what}: 404`)), what);
	// 4 cold samples (2 per cell x 2 cells) and 4 warm ones; cold means seq 1 on a never-seen iso
	const rows = parseCsv(files.get('x.csv'));
	const cold = rows.filter((x) => x.temp === 'cold' && x.pos === 0), warm = rows.filter((x) => x.temp === 'warm' && x.pos === 0);
	assert.equal(cold.length, 4);
	assert.equal(warm.length, 4);
	assert.ok(cold.every((x) => x.seq === 1) && warm.every((x) => x.seq > 1));
	assert.equal(new Set(cold.map((x) => x.iso)).size, 4, 'each cold sample is a different isolate');
	assert.deepEqual([...new Set(rows.map((x) => x.cell))].sort(), ['order:none', 'size:during']);
	// the stale first answer after an upload (the old version) was served and not counted
	assert.ok(w.staleServed >= 3, 'the fake served the old version');
	assert.deepEqual([...new Set(rows.map((x) => x.nonce))].sort(), [1, 2, 3, 4]);
	// R7: every read answered 200 before and 404 after, the same path
	const text = logs.join('\n');
	for (const label of ['worker secret PROBE_TOKEN', 'worker script', 'hyperdrive config']) {
		assert.match(text, new RegExp(`before ${label}: .*: 200 \\(present\\)`));
		assert.match(text, new RegExp(`after ${label}: .*: 404 \\(gone\\)`));
	}
	assert.match(text, /list workers\/scripts: total 0, bq1211\* 0/);
	assert.match(text, /list hyperdrive\/configs: total 0, bq1211\* 0/);
	assert.equal(w.scripts.size + w.hds.size, 0);
	// nothing secret in a log line or the CSV
	const all = text + files.get('x.csv');
	for (const secret of [TOKEN, DB.password, w.secretSeen]) assert.ok(secret && !all.includes(secret), 'a secret reached a log or the CSV');
});
test('S3: the real token is in no URL the runner calls; the stranger check sends a wrong value in the URL', async () => {
	const w = world();
	const { cfg, logs } = cfgFor(w);
	assert.equal((await run(cfg)).code, 0, logs.join('\n'));
	assert.ok(w.secretSeen && w.urls.length > 8, 'the instrument saw the token and the calls');
	assert.deepEqual(w.urls.filter((u) => u.includes(w.secretSeen)), []);
	assert.ok(w.urls.some((u) => /[?&]token=wrong-/.test(u)), 'a wrong value was sent in the URL');
});
test('S3: Workers Logs that read back as on stop the run, and the teardown still runs', async () => {
	const w = world({ obsRead: { enabled: true } });
	const { cfg, logs } = cfgFor(w);
	const r = await run(cfg);
	assert.equal(r.code, 1);
	assert.match(logs.join('\n'), /observability \(Workers Logs\) does not read back as off/);
	assert.equal(w.urls.length, 0, 'no request went to the probe');
	assert.equal(w.scripts.size + w.hds.size, 0);
});
test('S4: a cpu_ms limit that does not read back as 2000 stops the run, and the teardown still runs', async () => {
	for (const cpuRead of [10, 30000, undefined]) {
		const w = world({ cpuRead: cpuRead === undefined ? 0 : cpuRead });
		const { cfg, logs } = cfgFor(w);
		const r = await run(cfg);
		assert.equal(r.code, 1, String(cpuRead));
		assert.match(logs.join('\n'), /cpu_ms limit does not read back as 2000/);
		assert.equal(w.urls.length, 0);
		assert.equal(w.scripts.size + w.hds.size, 0);
	}
});
test('S2: preview URLs that read back as on stop the run, and the teardown still runs', async () => {
	const w = world({ forcePreviews: true });
	const { cfg, logs } = cfgFor(w);
	const r = await run(cfg);
	assert.equal(r.code, 1);
	assert.match(logs.join('\n'), /workers\.dev did not read back as on with previews off/);
	assert.equal(w.urls.length, 0, 'no request went to the probe');
	assert.equal(w.sd.previews_enabled, false, 'the run asked for previews off');
	assert.equal(w.scripts.size + w.hds.size, 0);
});
test('S1: a Hyperdrive create that lands and loses its answer: found by exact name, deleted, read back 404 by the same call', async () => {
	const w = world({ hdLost: true });
	const { cfg, logs } = cfgFor(w);
	const r = await run(cfg);
	assert.equal(r.code, 1, 'the run failed (no id)');
	const text = logs.join('\n');
	assert.match(text, /no id came back from the create; 1 found by exact name bq1211-boot-probe-hd/);
	assert.deepEqual(w.deletes, ['hd hd-id-1']);
	assert.match(text, /before hyperdrive config: \/hyperdrive\/configs\/hd-id-1: 200 \(present\)/);
	assert.match(text, /after hyperdrive config: \/hyperdrive\/configs\/hd-id-1: 404 \(gone\)/);
	assert.doesNotMatch(text, /TEARDOWN FAIL/);
	assert.equal(w.hds.size, 0);
});
test('S1: a bq1211 Hyperdrive config that exists at the start is refused, never deleted, nothing created', async () => {
	const w = world({ hdExists: true });
	const { cfg, logs } = cfgFor(w);
	const r = await run(cfg);
	assert.equal(r.code, 2);
	assert.match(logs.join('\n'), /1 Hyperdrive config\(s\) already start with bq1211/);
	assert.deepEqual(w.deletes, []);
	assert.equal(w.uploads, 0);
	assert.ok(w.hds.has('hd-old'));
	assert.ok(!w.calls.some((c) => c.startsWith('POST')), 'no create');
});
test('S5: the abort signals are SIGINT, SIGTERM and SIGHUP, and the command wires exactly that list', () => {
	assert.deepEqual([...ABORT_SIGNALS].sort(), ['SIGHUP', 'SIGINT', 'SIGTERM']);
	const src = readFileSync(join(here, 'run.mjs'), 'utf8');
	assert.match(src, /for \(const sig of ABORT_SIGNALS\) process\.on\(sig,/);
	assert.doesNotMatch(src, /\[\s*'SIG/);
});
test('R7: Cloudflare read lag is polled, bounded: a delete that shows 200 for three more reads still ends 404', async () => {
	const w = world({ lag: 3 });
	const { cfg, logs } = cfgFor(w);
	assert.equal((await run(cfg)).code, 0, logs.join('\n'));
	assert.equal(w.scripts.size + w.hds.size, 0);
});
test('R7: a failed DELETE response is reported even if a later read sees the Worker gone', async () => {
	const w = world({ deleteStatus: 403 });
	const { cfg, logs } = cfgFor(w);
	assert.equal((await run(cfg)).code, 1);
	assert.match(logs.join('\n'), /TEARDOWN FAIL: worker script: DELETE answered HTTP 403/);
	assert.equal(w.scripts.size + w.hds.size, 0);
});
test('R7: a Hyperdrive config that does not go away is a nonzero exit, named', async () => {
	const w = world({ brokenHd: true });
	const { cfg, logs } = cfgFor(w);
	const r = await run(cfg);
	assert.equal(r.code, 1);
	assert.match(logs.join('\n'), /TEARDOWN FAIL: hyperdrive config: still answers 200 after/);
	assert.match(logs.join('\n'), /TEARDOWN FAIL: hyperdrive\/configs: 1 of 1 still start with bq1211/);
});
test('R7: a read that cannot answer 200 before the delete proves nothing, so it fails the run', async () => {
	const w = world({ settings404: true }); // the script read path is wrong: it answers 404 before and after
	const { cfg, logs } = cfgFor(w);
	const r = await run(cfg);
	assert.equal(r.code, 1);
	assert.match(logs.join('\n'), /TEARDOWN FAIL: worker script: the read answered 404 before the delete, not 200/);
});
test('teardown runs on a failure in the middle: the probe cannot reach the database, five lost samples, still everything gone', async () => {
	const w = world({ dbDown: true });
	const { cfg, logs } = cfgFor(w, { args: args({ nCold: 10 }) });
	const r = await run(cfg);
	assert.equal(r.code, 1);
	assert.match(logs.join('\n'), /lost samples; stopping/);
	assert.equal(w.scripts.size + w.hds.size, 0);
	assert.match(logs.join('\n'), /after worker script: .*404 \(gone\)/);
});
test('an upload that fails leaves a script that never existed: the 404 before is allowed, the Hyperdrive config is still deleted and read back', async () => {
	const w = world({ uploadStatus: 400 });
	const { cfg, logs } = cfgFor(w);
	const r = await run(cfg);
	assert.equal(r.code, 1);
	const text = logs.join('\n');
	assert.match(text, /before worker script: 404 \(never made or already gone\)/);
	assert.doesNotMatch(text, /TEARDOWN FAIL/);
	assert.match(text, /after hyperdrive config: .*404 \(gone\)/);
	assert.equal(w.hds.size, 0);
});
test('teardown runs on an abort signal too', async () => {
	const w = world();
	const ac = new AbortController();
	const { cfg } = cfgFor(w, { signal: ac.signal, probeFetch: async (u, i) => { ac.abort(); return w.probeFetch(u, i); } });
	const r = await run(cfg);
	assert.equal(r.code, 1);
	assert.equal(w.scripts.size + w.hds.size, 0);
});
test('R4: a door that answers a stranger stops the run, and the teardown still runs', async () => {
	const w = world({ openDoor: true });
	const { cfg, logs } = cfgFor(w);
	const r = await run(cfg);
	assert.equal(r.code, 1);
	assert.match(logs.join('\n'), /R4 FAIL: no token answered 200/);
	assert.equal(w.scripts.size + w.hds.size, 0);
});

// ---------- the bundle ----------
test('the bundle is flat: no relative parent import survives, and the probe loads from a directory made of it', async () => {
	const b = buildBundle((p) => readFileSync(resolve(here, p), 'utf8'));
	assert.deepEqual(b.map((m) => m.name), ['index.mjs', 'probe.mjs', 'mysql-lean.js', 'db-clock.mjs', 'token-equal.mjs']);
	for (const m of b) assert.doesNotMatch(m.content, /from\s+['"]\.\.\//, m.name);
	assert.equal(rewriteImports("import { a } from '../../runtime/x.mjs';"), "import { a } from './x.mjs';");
	const dir = mkdtempSync(join(tmpdir(), 'bq1211-bundle-'));
	try {
		for (const m of b) writeFileSync(join(dir, m.name), m.content);
		const mod = await import(pathToFileURL(join(dir, 'probe.mjs')).href);
		assert.equal(typeof mod.createProbe, 'function');
		assert.deepEqual(readdirSync(dir).sort(), ['db-clock.mjs', 'index.mjs', 'mysql-lean.js', 'probe.mjs', 'token-equal.mjs']);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------- R8: nothing of production in committed code ----------
test('R8: no 32-hex account id, no database host, no token or password in the committed probe files', () => {
	for (const f of readdirSync(here).filter((n) => !n.endsWith('.test.mjs') && !n.endsWith('.csv'))) {
		const text = readFileSync(join(here, f), 'utf8');
		assert.doesNotMatch(text, /\b[0-9a-f]{32}\b/, `${f}: a 32-hex id`);
		assert.doesNotMatch(text, /psdb\.cloud|pscale_pw_|\.planetscale\.com/, `${f}: a database host or password`);
		assert.doesNotMatch(text, /fabcb25d/, `${f}: the production account`);
		assert.doesNotMatch(text, /[\u2013\u2014]/, `${f}: a dash the style forbids`);
	}
	assert.equal(DEFAULT_CELLS.length, 6);
	assert.ok(READBACK_TRIES >= 5);
});

// ---------- the first real run, 2026-12-11: read lag, observability null, the absent code ----------
const settingsReads = (w) => w.calls.filter((c) => c === `GET /accounts/<a>/workers/scripts/${SCRIPT}/settings`).length;
test('read lag: the settings read answers 404 for six reads after the upload, then 200: the run goes on and ends 0', async () => {
	const w = world({ lagUp: { settings: 6 } });
	const { cfg, logs } = cfgFor(w);
	const r = await run(cfg);
	assert.equal(r.code, 0, logs.join('\n'));
	assert.ok(settingsReads(w) >= 7, 'it polled');
	assert.match(logs.join('\n'), /placement as the API reads it: \{"region":"aws:us-east-1"\}/);
});
test('read lag: a 404 that outlasts the bound is a stop, after exactly READ_LAG_TRIES reads, and the teardown still runs', async () => {
	const w = world({ lagUp: { settings: 100000 } });
	const { cfg, logs } = cfgFor(w);
	const r = await run(cfg);
	assert.equal(r.code, 1);
	assert.match(logs.join('\n'), /settings read answered 404 at the read-lag bound/);
	const stopAt = logs.findIndex((l) => /read-lag bound/.test(l));
	assert.ok(stopAt >= 0);
	assert.equal(READ_LAG_TRIES, 31);
	assert.equal(READ_LAG_BOUND_MS, 60000);
	assert.equal(w.uploads, 1, 'no sample was taken');
	assert.equal(w.hds.size, 0, 'the Hyperdrive config is deleted');
});
test('read lag: the poll sleeps the step between reads and no longer than the bound', async () => {
	const w = world({ lagUp: { settings: 100000 } });
	const slept = [];
	const { cfg } = cfgFor(w, { sleep: async (ms) => { slept.push(ms); } });
	await run(cfg);
	assert.ok(slept.filter((ms) => ms === READ_LAG_STEP_MS).length >= READ_LAG_TRIES - 1);
	assert.ok(READ_LAG_STEP_MS * (READ_LAG_TRIES - 1) <= READ_LAG_BOUND_MS);
});
test('pollUntil200: 200 at once, 404 then 200, a 404 to the bound, and a 500 ends it (it is not lag)', async () => {
	const seq = (arr) => { let i = 0; return async () => arr[Math.min(i++, arr.length - 1)]; };
	const sleep = async () => {};
	assert.equal(await pollUntil200(seq([200]), sleep), 200);
	assert.equal(await pollUntil200(seq([404, 404, 200]), sleep), 200);
	assert.equal(await pollUntil200(seq([404]), sleep), 404);
	let n = 0;
	assert.equal(await pollUntil200(async () => (n++ < 2 ? 404 : 500), sleep), 500);
	assert.equal(n, 3);
});
test('R7: a lagged 404 on the secret and the script read BEFORE the delete is polled, not taken as nothing to prove', async () => {
	const w = world({ lagUp: { secrets: 5, script: 5 } });
	const { cfg, logs } = cfgFor(w);
	const r = await run(cfg);
	assert.equal(r.code, 0, logs.join('\n'));
	assert.match(logs.join('\n'), /before worker secret PROBE_TOKEN: .*: 200 \(present\)/);
	assert.doesNotMatch(logs.join('\n'), /TEARDOWN FAIL/);
});
test('R7: a before-read that is still 404 at the bound fails the run (a read that cannot answer 200 first)', async () => {
	const w = world({ lagUp: { secrets: 100000 } });
	const { cfg, logs } = cfgFor(w);
	const r = await run(cfg);
	assert.equal(r.code, 1);
	assert.match(logs.join('\n'), /TEARDOWN FAIL: worker secret PROBE_TOKEN: the read answered 404 before the delete, not 200/);
});
test('observability: the API answers null for a script uploaded with enabled false: that is off, the run goes on', async () => {
	for (const obsRead of [null]) {
		const w = world({ obsRead });
		const { cfg, logs } = cfgFor(w);
		assert.equal((await run(cfg)).code, 0, String(obsRead) + '\n' + logs.join('\n'));
	}
	for (const o of [null, { enabled: false }, { enabled: false, logs: { enabled: false } }]) assert.equal(observabilityOff(o), true);
	for (const o of [undefined, { enabled: false, logs: { enabled: true } }, { enabled: false, logs: { enabled: 'false' } }, { enabled: true }, {}, { enabled: 'false' }, { enabled: 0 }, [], 'off', 0, false]) assert.equal(observabilityOff(o), false, JSON.stringify(o));
});
test('observability: enabled true, an empty object or a string is a stop, and the teardown still runs', async () => {
	for (const obsRead of [undefined, { enabled: false, logs: { enabled: true } }, { enabled: true }, {}, 'off']) {
		const w = world({ obsRead, omitObservability: obsRead === undefined });
		const { cfg, logs } = cfgFor(w);
		const r = await run(cfg);
		assert.equal(r.code, 1, JSON.stringify(obsRead));
		assert.match(logs.join('\n'), /observability \(Workers Logs\) does not read back as off/);
		assert.equal(w.scripts.size + w.hds.size, 0);
	}
});
test('the start guard: a 404 with code 10007 or 10222 is absent; a 404 with any other code is not, and nothing is created', async () => {
	for (const nfCode of [10007, 10222]) {
		const w = world({ nfCode });
		const { cfg, logs } = cfgFor(w);
		assert.equal((await run(cfg)).code, 0, String(nfCode) + '\n' + logs.join('\n'));
	}
	const w = world({ nfCode: 10000 });
	const { cfg, logs } = cfgFor(w);
	const r = await run(cfg);
	assert.equal(r.code, 2);
	assert.match(logs.join('\n'), /already exists or cannot be read \(HTTP 404\)/);
	assert.equal(w.uploads, 0);
	assert.ok(!w.calls.some((c) => c.startsWith('POST') || c.startsWith('PUT')), 'nothing was created');
});

test('workers.dev routing lag: 404 "error code: 1042" for six requests after the enable, then live: the run waits, then the stranger checks pass', async () => {
	const w = world({ edge1042: 6 });
	const { cfg, logs } = cfgFor(w);
	const r = await run(cfg);
	assert.equal(r.code, 0, logs.join('\n'));
	assert.equal(w.edgeHits, 6);
	for (const what of ['no token', 'a wrong token', 'a wrong token in the URL']) assert.ok(logs.some((l) => l.startsWith(`R4: ${what}: 404`)), what);
	assert.ok(w.urls.slice(0, 7).every((u) => !/token/.test(u)), 'the wait never puts the token in the URL');
});
test('workers.dev routing lag: never live is a stop at the bound, after READ_LAG_TRIES requests, no stranger check ran, teardown still runs', async () => {
	const w = world({ edge1042: 100000 });
	const { cfg, logs } = cfgFor(w);
	const r = await run(cfg);
	assert.equal(r.code, 1);
	assert.match(logs.join('\n'), /the probe was not live .* within the bound of 60000 ms/);
	assert.equal(w.urls.length, READ_LAG_TRIES);
	assert.ok(!logs.some((l) => l.startsWith('R4:')));
	assert.equal(w.scripts.size + w.hds.size, 0);
});
// The "no token" stranger (no header, no token in the URL) gets the scripted answers in order, the last repeating. Every other request is the real fake probe.
const strangerFetch = (w, script, seen) => async (u, i) => {
	const noToken = !(i.headers || {})['x-probe-token'] && !/[?&](x-probe-)?token=/.test(String(u));
	if (!noToken) return w.probeFetch(u, i);
	seen.urls.push(String(u));
	const a = script[Math.min(seen.urls.length - 1, script.length - 1)];
	return new Response(a.body, { status: a.status });
};
const S1042 = { status: 404, body: 'error code: 1042' };
test('stranger 1042 twice then Not Found: the same request is re-sent and the check passes, with the re-send count logged', async () => {
	const w = world();
	const seen = { urls: [] };
	const { cfg, logs } = cfgFor(w, { probeFetch: strangerFetch(w, [S1042, S1042, { status: 404, body: 'Not Found' }], seen) });
	const r = await run(cfg);
	assert.equal(r.code, 0, logs.join('\n'));
	assert.ok(logs.some((l) => l.startsWith('R4: no token: 404') && /2 re-sends on error code 1042/.test(l)), logs.join('\n'));
	assert.ok(logs.some((l) => l.startsWith('R4: a wrong token: 404') && /0 re-sends/.test(l)));
	assert.equal(seen.urls.length, 3);
	assert.equal(new Set(seen.urls).size, 1, 'the SAME request was re-sent');
});
test('stranger 1042 to the bound: a stop with the could-not-run message, never a pass; the teardown still runs', async () => {
	const w = world();
	const seen = { urls: [] };
	const { cfg, logs } = cfgFor(w, { probeFetch: strangerFetch(w, [S1042], seen) });
	const r = await run(cfg);
	assert.equal(r.code, 1);
	assert.match(logs.join('\n'), /R4 COULD NOT RUN: no token still answered 404 "error code: 1042"/);
	assert.doesNotMatch(logs.join('\n'), /R4 FAIL/);
	assert.ok(!logs.some((l) => l.startsWith('R4: ')));
	assert.equal(seen.urls.length, READ_LAG_TRIES);
	assert.equal(w.scripts.size + w.hds.size, 0);
});
test('a stranger that gets 200, or a 404 with another body, fails at once and the request is sent once', async () => {
	for (const bad of [{ status: 200, body: '{}' }, { status: 404, body: 'Not found' }, { status: 404, body: 'error code: 1042 ' }, { status: 530, body: 'error code: 1042' }]) {
		const w = world();
		const seen = { urls: [] };
		const { cfg, logs } = cfgFor(w, { probeFetch: strangerFetch(w, [bad], seen) });
		const r = await run(cfg);
		assert.equal(r.code, 1, JSON.stringify(bad));
		assert.match(logs.join('\n'), /R4 FAIL: no token answered/);
		assert.equal(seen.urls.length, 1, JSON.stringify(bad));
	}
});
