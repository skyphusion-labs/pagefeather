// node --test runtime/tests/boot-prefetch.test.mjs
// skyphusion-labs/pagefeather#2201 (sprint bq1211 item 3, TM-BQ1211-ERNST P1 to P11): the boot statements sent from JS while the PHP
// runtime starts. Each rule has a test, and the PR body names the mutant that turns it RED.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withBootPrefetch, buildBootSet, bootPrefetchOn, SCHEMA_READ_SQL, PREFETCH_WAIT_MS, PREFETCH_MAX_AGE_MS } from '../boot-prefetch.mjs';
import { engineSrc } from './engine-src.mjs';
import { BOOT_SQL_SET } from '../boot-sql-set.mjs';
import { classify, seqReadSql, withSeqlock } from '../seqlock.mjs';
import { versionsReadSql, createVersionsGuard } from '../versions-guard.mjs';
import { aPerfLine } from '../perf-line.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ON = { BOOT_SQL_PREFETCH: 'on' };
const PFX = () => 'wp_';
const ALLOPT = "SELECT option_name, option_value FROM wp_options WHERE autoload IN ( 'yes', 'on', 'auto-on', 'auto' )";
const WPLANG = "SELECT option_value FROM wp_options WHERE option_name = 'WPLANG' LIMIT 1";
const SECRET = 'smtp-pass-0xC0FFEE';
const tick = () => new Promise((r) => setImmediate(r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The reply a statement gets from the database, by text: the same text always gets the same shape.
const dbReply = (sql) => ({ ok: true, columns: ['c'], rows: [[`live:${sql.length}:${SECRET}`]] });

// A fake aux session. mode 'auto': answers at once. mode 'hold': each query waits for release(i). Records what was sent and when.
function makeAux({ mode = 'auto', failAt = -1, throwOpen = false, reply = (sql) => dbReply(sql) } = {}) {
	const a = { opened: 0, ended: 0, destroyed: 0, sent: [], events: [], waiters: [], throwOpen };
	a.open = async () => {
		if (a.throwOpen) throw new Error('connect failed');
		a.opened++;
		const sess = {
			query: (sql) => {
				const i = a.sent.length;
				a.sent.push(sql);
				a.events.push('send:' + i);
				const answer = () => { a.events.push('answer:' + i); return i === failAt ? { ok: false, error: 'boom', errno: 1105 } : reply(sql); };
				if (mode === 'auto') return Promise.resolve().then(answer);
				return new Promise((ok) => { a.waiters[i] = () => ok(answer()); });
			},
			end: async () => { a.ended++; },
			destroy: () => { a.destroyed++; },
		};
		return sess;
	};
	a.release = (i) => a.waiters[i] && a.waiters[i]();
	a.closed = () => a.ended + a.destroyed;
	return a;
}
// The inner handler: counts what ran live, answers by text.
function makeInner(aux) {
	const h = { live: [], resets: 0, ends: 0, oneShots: [] };
	h.query = async (env, m) => { h.live.push(m.mysql); return dbReply(m.mysql); };
	h.reset = () => { h.resets++; };
	h.end = async () => { h.ends++; };
	h.oneShot = async (env, sql) => { h.oneShots.push(sql); return dbReply(sql); };
	if (aux) h.openAux = aux.open;
	return h;
}
function build(auxOpts = {}, env = ON, opts = {}) {
	const aux = makeAux(auxOpts);
	const inner = makeInner(aux);
	const logs = [];
	const w = withBootPrefetch(inner, { tablePrefix: PFX, log: (o) => logs.push(o), waitMs: 40, ...opts });
	w.reset();
	return { aux, inner, w, logs, env };
}
const q = (b, sql) => b.w.query(b.env, { mysql: sql });
const started = async (b) => { assert.equal(b.w.prefetchStart(b.env), true); await tick(); await tick(); };

// ---- the flag (P10) ------------------------------------------------------------------------------------------------------
test('P10: the flag is exactly "on" in the deploy env; every other value, and an absent one, is off', async () => {
	for (const v of [undefined, '', '1', 'ON', 'On', 'true', 'off', ' on', 'on ', 0, 1, true]) assert.equal(bootPrefetchOn({ BOOT_SQL_PREFETCH: v }), false, String(v));
	assert.equal(bootPrefetchOn({ BOOT_SQL_PREFETCH: 'on' }), true);
	assert.equal(bootPrefetchOn({}), false);
	assert.equal(bootPrefetchOn(null), false);
	const b = build({}, {});
	assert.equal(b.w.prefetchStart({}), false);
	assert.equal(b.aux.opened, 0, 'off: no connection is opened');
	assert.deepEqual(await q(b, ALLOPT), dbReply(ALLOPT));
	assert.equal(b.inner.live.length, 1);
});
test('P10: the flag is read from the env only; no header or query string reaches it (source)', () => {
	const idx = engineSrc();
	for (const line of idx.split('\n')) if (/BOOT_SQL_PREFETCH/i.test(line)) assert.ok(!/headers\.get|searchParams|url\.search/.test(line), line);
	const mod = fs.readFileSync(path.join(HERE, '..', 'boot-prefetch.mjs'), 'utf8');
	assert.ok(!/headers|searchParams|Request/.test(mod.replace(/\/\/.*$/gm, '')), 'the module never sees a request');
	assert.match(mod, /env\.BOOT_SQL_PREFETCH === 'on'/);
	assert.ok(!/BOOT_SQL_PREFETCH\s*(!==|!=|\|\|)\s*'off'/.test(mod), 'never "on unless off"');
});
test('wiring: the wrapper sits below the seqlock wrapper, and prefetchStart runs only on a cold boot (source)', () => {
	const idx = engineSrc();
	assert.match(idx, /withSeqlock\(withBootPrefetch\(h, \{ tablePrefix \}\), \{ tablePrefix \}\)/);
	const calls = idx.split('\n').filter((l) => /prefetchStart\(/.test(l));
	assert.equal(calls.length, 1);
	assert.match(calls[0], /if \(booted && dbHandler/);
	const lean = fs.readFileSync(path.join(HERE, '..', 'index-a-lean.js'), 'utf8');
	assert.match(lean, /openAux: mysqlOpenAux/);
});

// ---- the list (P2, P3) ---------------------------------------------------------------------------------------------------
test('the list for a plain deploy: two fixed statements, the text a traced stock WordPress 7.1.5 boot sent', () => {
	const b = buildBootSet({}, 'wp_');
	assert.deepEqual(b.entries.map((e) => e.text), [ALLOPT, WPLANG]);
	assert.equal(new Set(b.entries.map((e) => e.text)).size, b.entries.length, 'texts are unique, so a statement matches one entry');
	assert.equal(buildBootSet({}, 'x9_').entries[0].text, ALLOPT.replace('wp_options', 'x9_options'));
});
test('the list carries the sql_mode hint exactly as php/hyperdrive-sql-mode.php adds it', () => {
	const b = buildBootSet({ HYPERDRIVE_SQL_MODE: 'strict_trans_tables,no_engine_substitution' }, 'wp_');
	assert.equal(b.entries[0].text, "SELECT /*+ SET_VAR(sql_mode='STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION') */ option_name, option_value FROM wp_options WHERE autoload IN ( 'yes', 'on', 'auto-on', 'auto' )");
	assert.equal(buildBootSet({ HYPERDRIVE_SQL_MODE: "x'; DROP" }, 'wp_').entries[0].text, ALLOPT, 'a mode the Worker would not define is not used');
	const g = buildBootSet({ OBJECT_CACHE_VERSIONS: 'on', HYPERDRIVE_SQL_MODE: 'TRADITIONAL' }, 'wp_');
	assert.equal(g.entries[0].text, "SELECT /*+ SET_VAR(sql_mode='TRADITIONAL') */ grp, v FROM wp_skyph_cache_versions");
});
test('P1: with a version flag on, entry 0 is the version read PHP will make; both flags, or a bad prefix, are refused', () => {
	assert.equal(buildBootSet({ OBJECT_CACHE_SEQLOCK: 'on' }, 'wp_').entries[0].text, seqReadSql('wp_'));
	assert.equal(buildBootSet({ OBJECT_CACHE_VERSIONS: 'on' }, 'wp_').entries[0].text, versionsReadSql('wp_'));
	assert.equal(buildBootSet({ OBJECT_CACHE_VERSIONS: 'on' }, 'wp_').entries[0].gate, true);
	assert.deepEqual(buildBootSet({ OBJECT_CACHE_VERSIONS: 'on', OBJECT_CACHE_SEQLOCK: 'on' }, 'wp_'), { refused: 'both-version-flags' });
	for (const bad of ['', "wp_'; DROP TABLE x;--", 'a b', 'wp-', null, undefined, 'x'.repeat(21)]) assert.deepEqual(buildBootSet({}, bad), { refused: 'prefix' }, String(bad));
});
test('P2: no statement is built from a request value; the session user rows are out of the list', () => {
	const src = fs.readFileSync(path.join(HERE, '..', 'boot-sql-set.mjs'), 'utf8');
	const entries = BOOT_SQL_SET.map((e) => e.sql);
	for (const sql of entries) {
		assert.ok(!/\$\{|`/.test(sql) && typeof sql === 'string', 'a plain string, no interpolation');
		assert.equal(sql.replace(/\{P\}/g, '').includes('{'), false);
		assert.ok(!/users|usermeta|session|cookie|user_login|user_pass/i.test(sql), sql);
	}
	assert.ok(!/(env|req|request|cookie|header)\b/.test(src.replace(/\/\/.*$/gm, '')), 'the list file reads nothing');
	// the build takes the env and the prefix only; the same inputs always give the same text
	assert.deepEqual(buildBootSet({}, 'wp_'), buildBootSet({}, 'wp_'));
});
test('P3: every entry, in every configuration, is one read statement with no side effect (classify gate)', () => {
	const BAD = /\bINTO\b|FOR\s+UPDATE|LOCK\s+IN\s+SHARE|SQL_CALC_FOUND_ROWS|@|GET_LOCK|SLEEP\s*\(|LAST_INSERT_ID|RELEASE_LOCK|NEXTVAL|;/i;
	for (const env of [{}, { OBJECT_CACHE_SEQLOCK: 'on' }, { OBJECT_CACHE_VERSIONS: 'on' }, { HYPERDRIVE_SQL_MODE: 'TRADITIONAL' }, { OBJECT_CACHE_SEQLOCK: 'on', HYPERDRIVE_SQL_MODE: 'NO_ENGINE_SUBSTITUTION' }]) {
		for (const e of buildBootSet(env, 'wp_').entries) {
			const c = classify(e.text, 'wp_');
			assert.equal(c.kind, 'read', e.text);
			assert.equal(c.txn, null);
			assert.ok(!BAD.test(e.text), e.text);
			assert.ok(e.text.startsWith('SELECT'), e.text);
		}
	}
});
test('P3 (mutant harness): the gate rejects a write, a lock read and an INTO placed in the list', () => {
	const BAD = /\bINTO\b|FOR\s+UPDATE|LOCK\s+IN\s+SHARE|SQL_CALC_FOUND_ROWS|@|GET_LOCK|SLEEP\s*\(|LAST_INSERT_ID|;/i;
	const gate = (sql) => classify(sql, 'wp_').kind === 'read' && !BAD.test(sql);
	for (const sql of ["UPDATE wp_options SET option_value = 'x'", 'SELECT * FROM wp_options FOR UPDATE', 'SELECT 1 INTO @a', 'SELECT GET_LOCK(1, 1)', 'SET @a = 1', 'START TRANSACTION', 'SELECT 1; SELECT 2']) assert.equal(gate(sql), false, sql);
	assert.equal(gate(ALLOPT), true);
});

// ---- serving (P4, P5) ----------------------------------------------------------------------------------------------------
test('serves the prefetched answers in order, each once; PHP gets them and nothing runs live', async () => {
	const b = build();
	await started(b);
	assert.deepEqual(await q(b, ALLOPT), dbReply(ALLOPT));
	assert.deepEqual(await q(b, WPLANG), dbReply(WPLANG));
	assert.equal(b.inner.live.length, 0, 'both answered from the prefetch');
	assert.equal(b.w.prefetchStats().served, 2);
	assert.deepEqual(b.aux.sent, [ALLOPT, WPLANG]);
	assert.equal(b.aux.closed(), 1, 'the connection is closed once the set is spent');
	// a third statement, and a repeat of an entry, are live
	assert.deepEqual(await q(b, ALLOPT), dbReply(ALLOPT));
	assert.deepEqual(b.inner.live, [ALLOPT]);
});
test('P4: one byte different drops the whole set (no trim, no case fold, no comment skip, no whitespace fold)', async () => {
	const variants = [ALLOPT + ' ', ' ' + ALLOPT, ALLOPT.toLowerCase(), ALLOPT.replace('SELECT', 'select'), ALLOPT.replace(/ /g, '  '), '/* x */ ' + ALLOPT, ALLOPT + ';', ALLOPT.replace('option_name', 'OPTION_NAME'), ALLOPT + '\n'];
	for (const v of variants) {
		const b = build();
		await started(b);
		assert.deepEqual(await q(b, v), dbReply(v), 'live');
		assert.deepEqual(await q(b, WPLANG), dbReply(WPLANG), 'the rest of the set is gone: this one is live too');
		assert.equal(b.w.prefetchStats().served, 0, JSON.stringify(v));
		assert.equal(b.inner.live.length, 2);
		assert.equal(b.w._state().dead, true);
	}
});
test('P4: out of order drops the set; the same statement twice, the second goes live', async () => {
	const a = build();
	await started(a);
	await q(a, WPLANG); // entry 1 asked first
	assert.deepEqual(await q(a, ALLOPT), dbReply(ALLOPT));
	assert.equal(a.w.prefetchStats().served, 0);
	assert.equal(a.inner.live.length, 2);
	const b = build();
	await started(b);
	await q(b, ALLOPT);
	await q(b, ALLOPT);
	assert.equal(b.w.prefetchStats().served, 1);
	assert.deepEqual(b.inner.live, [ALLOPT]);
	await q(b, WPLANG);
	assert.equal(b.w.prefetchStats().served, 1, 'after a miss the rest is dropped, even a statement that is still on the list');
});
test('P5: nothing is served after a write, SET, START TRANSACTION, BEGIN or USE; the matching text then runs live', async () => {
	for (const stmt of ["UPDATE wp_options SET option_value = 'x' WHERE option_name = 'a'", "INSERT INTO wp_options (option_name) VALUES ('a')", 'DELETE FROM wp_options WHERE option_id = 1', 'SET autocommit = 0', 'START TRANSACTION', 'BEGIN', 'USE d', 'COMMIT', 'SELECT 1 INTO @x']) {
		const b = build();
		await started(b);
		await q(b, stmt);
		assert.deepEqual(await q(b, ALLOPT), dbReply(ALLOPT), stmt);
		assert.deepEqual(b.inner.live, [stmt, ALLOPT], 'the entry text, asked after "' + stmt + '", is answered by the database');
		assert.equal(b.w.prefetchStats().served, 0);
	}
});
test('P5: a row is not served after a write, even when the entry before it WAS served', async () => {
	const b = build();
	await started(b);
	await q(b, ALLOPT);
	await q(b, "UPDATE wp_options SET option_value = 'new' WHERE option_name = 'WPLANG'");
	assert.deepEqual(await q(b, WPLANG), dbReply(WPLANG));
	assert.deepEqual(b.inner.live.slice(-1), [WPLANG], 'WPLANG after the write came from the database');
	assert.equal(b.w.prefetchStats().served, 1);
});
test('P5: a write on the one-shot connection drops the set; a read there does not', async () => {
	const a = build();
	await started(a);
	await a.w.oneShot(a.env, 'SELECT 1');
	assert.equal(a.w._state().dead, false);
	await a.w.oneShot(a.env, "UPDATE wp_options SET option_value = 'x'");
	assert.equal(a.w._state().dead, true);
	assert.deepEqual(await q(a, ALLOPT), dbReply(ALLOPT));
	assert.equal(a.w.prefetchStats().served, 0);
	const b = build();
	await started(b);
	await b.w.oneShot(b.env, 'SET @a = 1');
	assert.equal(b.w._state().dead, true, 'a statement that is not a read drops it');
});
test('P5: end of run drops the set; a statement after end() is live', async () => {
	const b = build();
	await started(b);
	await b.w.end();
	assert.equal(b.w._state().dead, true);
	assert.deepEqual(await q(b, ALLOPT), dbReply(ALLOPT));
	assert.equal(b.w.prefetchStats().served, 0);
	await b.w.end(); // twice, as index.js does
	assert.equal(b.inner.ends, 2);
});

// ---- per-run isolation (P6) ----------------------------------------------------------------------------------------------
test('P6: a second request on the same isolate never sees the first one\'s set, finished or abandoned', async () => {
	for (const how of ['end', 'abandon', 'spent']) {
		const b = build();
		await started(b);
		if (how === 'spent') { await q(b, ALLOPT); await q(b, WPLANG); }
		if (how === 'end') await b.w.end();
		// request 2: the next run starts with reset(); nothing from run 1 is served
		b.w.reset();
		assert.equal(b.w._state().started, false);
		assert.deepEqual(await q(b, ALLOPT), dbReply(ALLOPT), how);
		assert.deepEqual(await q(b, WPLANG), dbReply(WPLANG), how);
		assert.equal(b.w.prefetchStats().served, how === 'spent' ? 2 : 0, how + ': nothing served to request 2');
		assert.ok(b.aux.closed() >= 1, how + ': run 1 connection closed');
	}
});
test('P6: a run abandoned while its prefetch is in flight (hold): the late answer reaches nobody', async () => {
	const b = build({ mode: 'hold' });
	await started(b);
	b.w.reset(); // the next run starts; run 1 is gone
	await tick();
	assert.equal(b.aux.closed(), 1, 'run 1 connection closed at once');
	b.aux.release(0); // run 1's answer lands late
	await tick(); await tick();
	assert.deepEqual(await q(b, ALLOPT), dbReply(ALLOPT));
	assert.deepEqual(b.inner.live, [ALLOPT], 'run 2 got no row from run 1: its statement ran live');
	assert.equal(b.w.prefetchStats().served, 0);
	assert.equal(b.aux.sent.length, 1, 'and run 1 sent nothing more after it was dropped');
});
test('P6: the set is one per run: a second prefetchStart in the same run opens nothing', async () => {
	const b = build();
	assert.equal(b.w.prefetchStart(b.env), true);
	assert.equal(b.w.prefetchStart(b.env), false);
	await tick();
	assert.equal(b.aux.opened, 1);
});

// ---- P1: the version read first ------------------------------------------------------------------------------------------
test('P1: the options read is not SENT until the version answer is back; PHP gets that same answer', async () => {
	const b = build({ mode: 'hold', reply: (sql) => ({ ok: true, columns: ['x'], rows: [[sql.includes('skyph_cache_versions') ? 'V1' : 'ROWS']] }) }, { ...ON, OBJECT_CACHE_VERSIONS: 'on' });
	await started(b);
	assert.equal(b.aux.sent.length, 1, 'only the version read is out');
	assert.equal(b.aux.sent[0], versionsReadSql('wp_'));
	await tick(); await tick();
	assert.equal(b.aux.sent.length, 1, 'still only one, however long the version read takes');
	b.aux.release(0);
	await tick(); await tick();
	assert.equal(b.aux.sent.length, 2);
	assert.deepEqual(b.aux.events.slice(0, 3), ['send:0', 'answer:0', 'send:1'], 'send gate, answer gate, only then send options');
	const v = await q(b, versionsReadSql('wp_'));
	assert.deepEqual(v.rows, [['V1']], 'PHP holds the answer the prefetch read');
	b.aux.release(1);
	b.aux.release(2);
	const o = await q(b, ALLOPT);
	assert.deepEqual(o.rows, [['ROWS']]);
});
test('P1 model: a writer commits between the two reads; the pair PHP holds is never (new version, old rows)', async () => {
	// db: version and rows change together at a writer's commit. A query sees the db at the moment it is EXECUTED (released). The
	// schedule is the worst one: of the queries that are out, the LAST sent executes first, and the writer commits right after the first.
	for (const flag of [{ OBJECT_CACHE_VERSIONS: 'on' }, { OBJECT_CACHE_SEQLOCK: 'on' }]) {
		const db = { v: 1, rows: 'A' };
		const gateSql = flag.OBJECT_CACHE_VERSIONS ? versionsReadSql('wp_') : seqReadSql('wp_');
		const b = build({ mode: 'hold', reply: (sql) => ({ ok: true, columns: ['x'], rows: [[sql === gateSql ? 'v' + db.v : 'rows' + db.rows]] }) }, { ...ON, ...flag });
		await started(b);
		const done = new Set();
		let executed = 0;
		for (let guard = 0; guard < 6; guard++) {
			await tick(); await tick();
			const pending = b.aux.sent.map((_, i) => i).filter((i) => !done.has(i));
			if (!pending.length) break;
			const i = pending[pending.length - 1];
			done.add(i);
			b.aux.release(i);
			if (++executed === 1) { db.v = 2; db.rows = 'B'; } // the writer commits after the first execution
		}
		await tick(); await tick();
		const vAns = await q(b, gateSql);
		const rAns = await q(b, ALLOPT);
		const pair = [vAns.rows[0][0], rAns.rows[0][0]];
		assert.notDeepEqual(pair, ['v2', 'rowsA'], 'the stale store: a newer version over older rows');
		assert.deepEqual(pair, ['v1', 'rowsB'], 'rows read after the version: never older than it');
	}
});
test('P1: a version read that fails sends nothing after it, and PHP runs its own live', async () => {
	const b = build({ failAt: 0 }, { ...ON, OBJECT_CACHE_VERSIONS: 'on' });
	await started(b);
	assert.equal(b.aux.sent.length, 1, 'the options read was never sent');
	assert.deepEqual(await q(b, versionsReadSql('wp_')), dbReply(versionsReadSql('wp_')));
	assert.deepEqual(await q(b, ALLOPT), dbReply(ALLOPT));
	assert.equal(b.w.prefetchStats().served, 0);
	assert.equal(b.inner.live.length, 2);
});
test('P1: if PHP asks for the options before the version read, nothing is served', async () => {
	const b = build({}, { ...ON, OBJECT_CACHE_SEQLOCK: 'on' });
	await started(b);
	assert.deepEqual(await q(b, ALLOPT), dbReply(ALLOPT));
	assert.equal(b.w.prefetchStats().served, 0);
});

// ---- errors, timeouts, age (P7, P8) --------------------------------------------------------------------------------------
test('P8: a prefetch that errors falls back to the normal path, with the same answer PHP always got', async () => {
	const b = build({ failAt: 0 });
	await started(b);
	assert.deepEqual(await q(b, ALLOPT), dbReply(ALLOPT), 'the live answer, not the error');
	assert.deepEqual(await q(b, WPLANG), dbReply(WPLANG));
	assert.equal(b.w.prefetchStats().served, 0);
	assert.equal(b.aux.sent.length, 1, 'nothing after the failed one was sent');
	assert.equal(b.aux.closed(), 1);
	assert.ok(b.logs.some((l) => l.action === 'drop' && l.reason === 'error'));
});
test('P8: a connect that fails, and a query that throws, fall back the same way', async () => {
	const a = build({ throwOpen: true });
	await started(a);
	assert.deepEqual(await q(a, ALLOPT), dbReply(ALLOPT));
	assert.equal(a.w.prefetchStats().served, 0);
	const b = build();
	b.aux.open = async () => ({ query: () => { throw new Error('socket'); }, end: async () => { b.aux.ended++; }, destroy: () => { b.aux.destroyed++; } });
	b.inner.openAux = b.aux.open;
	await started(b);
	assert.deepEqual(await q(b, ALLOPT), dbReply(ALLOPT));
	assert.equal(b.w.prefetchStats().served, 0);
});
test('P8: PHP waits for an entry in flight at most the wait bound, then goes live; the late answer is never served', async () => {
	const b = build({ mode: 'hold' });
	await started(b);
	const t0 = Date.now();
	assert.deepEqual(await q(b, ALLOPT), dbReply(ALLOPT));
	const waited = Date.now() - t0;
	assert.ok(waited >= 30 && waited < 400, 'bounded by waitMs (40 ms here): ' + waited);
	b.aux.release(0);
	await tick(); await tick();
	assert.deepEqual(await q(b, WPLANG), dbReply(WPLANG), 'the set is gone');
	assert.equal(b.w.prefetchStats().served, 0);
	assert.equal(b.aux.closed(), 1, 'the hung connection is closed');
	assert.equal(PREFETCH_WAIT_MS, 500);
});
test('P7: a result older than the age bound, counted from its send, is not served', async () => {
	let t = 1000;
	const b = build({}, ON, { now: () => t, maxAgeMs: 5000 });
	await started(b);
	t += 5001;
	assert.deepEqual(await q(b, ALLOPT), dbReply(ALLOPT));
	assert.equal(b.w.prefetchStats().served, 0);
	assert.ok(b.logs.some((l) => l.reason === 'age'));
	let t2 = 1000;
	const c = build({}, ON, { now: () => t2, maxAgeMs: 5000 });
	await started(c);
	t2 += 5000;
	await q(c, ALLOPT);
	assert.equal(c.w.prefetchStats().served, 1, 'exactly at the bound is still served');
	assert.equal(PREFETCH_MAX_AGE_MS, 10000);
});
test('P8: versionsGuard and the failed-statement view see only live statements; a served reply is never an error', async () => {
	const guard = createVersionsGuard();
	// the version table is missing: the prefetch gets 1146, nothing is served, PHP's own read gets 1146 live and is "no table", not failed
	const b = build({ failAt: 0 }, { ...ON, OBJECT_CACHE_VERSIONS: 'on' });
	b.inner.query = async (env, m) => { b.inner.live.push(m.mysql); return { ok: false, errno: 1146, error: "Table 'wp_skyph_cache_versions' doesn't exist" }; };
	const w = withBootPrefetch(b.inner, { tablePrefix: PFX, log: () => {}, waitMs: 40 });
	w.reset();
	w.prefetchStart(b.env);
	await tick(); await tick();
	const v = await guard.run(versionsReadSql('wp_'), 'wp_', (sql) => w.query(b.env, { mysql: sql }));
	assert.equal(v.noTable, true);
	assert.equal(v.failed, false);
	assert.equal(b.inner.live.length, 1, 'the live statement ran, once');
	assert.equal(w.prefetchStats().served, 0);
	// a good version answer served from the prefetch is a normal verdict
	const c = build({}, { ...ON, OBJECT_CACHE_VERSIONS: 'on' });
	await started(c);
	const ok = await createVersionsGuard().run(versionsReadSql('wp_'), 'wp_', (sql) => c.w.query(c.env, { mysql: sql }));
	assert.equal(ok.failed, false);
	assert.equal(ok.reply.ok, true);
	assert.equal(c.inner.live.length, 0);
});

// ---- connections closed (P9) ---------------------------------------------------------------------------------------------
test('P9: the prefetch connection is closed on every path, and one is opened per run', async () => {
	const paths = {
		spent: async (b) => { await q(b, ALLOPT); await q(b, WPLANG); },
		mismatch: async (b) => { await q(b, 'SELECT 2'); },
		write: async (b) => { await q(b, 'UPDATE t SET a = 1'); },
		end: async (b) => { await b.w.end(); },
		reset: async (b) => { b.w.reset(); },
		error: async () => {},
	};
	for (const [name, act] of Object.entries(paths)) {
		const b = build(name === 'error' ? { failAt: 0 } : {});
		await started(b);
		await act(b);
		await tick(); await tick();
		assert.equal(b.aux.opened, 1, name);
		assert.equal(b.aux.closed(), 1, name + ': closed exactly once');
	}
	// in flight (hold) at end(), and at reset()
	for (const act of ['end', 'reset']) {
		const b = build({ mode: 'hold' });
		await started(b);
		if (act === 'end') await b.w.end(); else b.w.reset();
		await tick(); await tick();
		assert.equal(b.aux.closed(), 1, 'hold + ' + act);
	}
	// a connect that lands after the run was dropped is closed at once
	let resolveOpen;
	const aux = makeAux();
	const inner = makeInner(aux);
	inner.openAux = () => new Promise((ok) => { resolveOpen = async () => ok(await aux.open()); });
	const w = withBootPrefetch(inner, { tablePrefix: PFX, log: () => {}, waitMs: 40 });
	w.reset();
	w.prefetchStart(ON);
	w.reset();
	await resolveOpen();
	await tick(); await tick();
	assert.equal(aux.opened, 1);
	assert.equal(aux.closed(), 1, 'a late connect is closed, never used');
	assert.equal(aux.sent.length, 0);
});
test('P9: a refused configuration opens no connection and says so once', async () => {
	const b = build({}, { ...ON, OBJECT_CACHE_VERSIONS: 'on', OBJECT_CACHE_SEQLOCK: 'on' });
	assert.equal(b.w.prefetchStart(b.env), false);
	b.w.reset();
	assert.equal(b.w.prefetchStart(b.env), false);
	assert.equal(b.aux.opened, 0);
	assert.equal(b.logs.filter((l) => l.action === 'refused').length, 1);
	assert.deepEqual(await q(b, ALLOPT), dbReply(ALLOPT));
});

// ---- logs and counts (P11) -----------------------------------------------------------------------------------------------
test('P11: log lines hold the list index, the id and lengths; never SQL text or a row', async () => {
	const b = build();
	await started(b);
	await q(b, ALLOPT);
	await q(b, "SELECT option_value FROM wp_options WHERE option_name = 'siteurl_private_marker' LIMIT 1");
	const text = JSON.stringify(b.logs);
	assert.ok(b.logs.length >= 1);
	assert.ok(!text.includes(SECRET), 'no row value');
	assert.ok(!/siteurl_private_marker|option_name|SELECT/.test(text), 'no SQL text');
	const drop = b.logs.find((l) => l.action === 'drop');
	assert.equal(drop.reason, 'mismatch');
	assert.equal(drop.at, 1);
	assert.equal(drop.id, 'wplang');
	assert.equal(typeof drop.plen, 'number');
	assert.equal(typeof drop.elen, 'number');
});
test('P11: served and live are counted apart, and the perf line carries both', async () => {
	const b = build();
	await started(b);
	await q(b, ALLOPT);
	await q(b, 'SELECT 3');
	await q(b, 'SELECT 4');
	const s = b.w.prefetchStats();
	assert.equal(s.served, 1);
	assert.equal(b.inner.live.length, 2, 'live statements are the ones the inner handler ran');
	const l = aPerfLine({ path: '/', status: 200, dbN: 3, dbMs: 30, dbPfServed: 1 });
	assert.equal(l.dbPfServed, 1);
	assert.equal(l.dbLiveN, 2);
	const none = aPerfLine({ path: '/', status: 200, dbN: 3, dbMs: 30 });
	assert.equal(none.dbPfServed, undefined);
	assert.equal(none.dbLiveN, undefined);
});

// ---- composed as index.js does it: seqlock wrapper outside, boot prefetch inside ------------------------------------------
test('composed (seqlock on): the version read and the options read are served in order; the first write, and its bumps, end the set', async () => {
	const env = { ...ON, OBJECT_CACHE_SEQLOCK: 'on' };
	const aux = makeAux();
	const inner = makeInner(aux);
	const logs = [];
	const pf = withBootPrefetch(inner, { tablePrefix: PFX, log: (o) => logs.push(o), waitMs: 40 });
	const h = withSeqlock(pf, { tablePrefix: PFX, log: () => {} });
	h.reset();
	assert.equal(h.prefetchStart(env), true, 'prefetchStart reaches the inner wrapper through the seqlock wrapper');
	await tick(); await tick();
	assert.deepEqual(aux.sent, [seqReadSql('wp_'), ALLOPT, WPLANG]);
	assert.deepEqual((await h.query(env, { mysql: seqReadSql('wp_') })).rows, dbReply(seqReadSql('wp_')).rows);
	assert.deepEqual(await h.query(env, { mysql: ALLOPT }), dbReply(ALLOPT));
	assert.equal(inner.live.length, 0);
	await h.query(env, { mysql: "UPDATE wp_posts SET post_status = 'draft' WHERE ID = 5" }); // a write: its bumps and itself run live
	assert.ok(inner.live.length >= 2, 'the before-bump and the write ran live: ' + JSON.stringify(inner.live));
	assert.deepEqual(await h.query(env, { mysql: WPLANG }), dbReply(WPLANG));
	assert.equal(inner.live.at(-1), WPLANG, 'after the write, WPLANG came from the database');
	assert.equal(pf.prefetchStats().served, 2);
	await h.end();
	assert.equal(aux.closed(), 1);
});
test('composed: the flag off, nothing changes for the seqlock wrapper (no aux call, every statement live)', async () => {
	const aux = makeAux();
	const inner = makeInner(aux);
	const h = withSeqlock(withBootPrefetch(inner, { tablePrefix: PFX, log: () => {} }), { tablePrefix: PFX, log: () => {} });
	h.reset();
	assert.equal(h.prefetchStart({}), false);
	await h.query({}, { mysql: ALLOPT });
	assert.equal(aux.opened, 0);
	assert.deepEqual(inner.live, [ALLOPT]);
});

// ---- bq1211 review fixes (ernst S2, S3) ------------------------------------------------------------------------------------
// S2: the entry is answered and PHP's matching statement is inside its wait when a drop lands. The answered row must NOT be served.
// Mutant E: remove the "if (s.dead) return handler.query(env, m)" line after waitFor in boot-prefetch.mjs.
for (const how of ['reset', 'end', 'oneshot-write']) {
	test(`S2: an answered entry is not served when a drop (${how}) lands while PHP's matching statement waits`, async () => {
		const b = build();
		await started(b);
		assert.equal(b.aux.sent[0], ALLOPT);
		const p = q(b, ALLOPT); // enters its wait now; the entry is already answered
		if (how === 'reset') b.w.reset();
		else if (how === 'end') b.w.end();
		else await b.w.oneShot(b.env, "UPDATE wp_options SET option_value = 'x' WHERE option_name = 'k'");
		const r = await p;
		assert.deepEqual(b.inner.live.filter((s) => s === ALLOPT), [ALLOPT], 'the statement ran live');
		assert.equal(b.w.prefetchStats().served, 0, 'nothing was served');
		assert.deepEqual(r, dbReply(ALLOPT));
	});
}

// S3: prefetchStart never throws into the request. Mutant: remove the try/catch around buildBootSet in prefetchStart.
test('S3: a throw while the list is built is refused with one log line; PHP runs live; no connection opens', async () => {
	const boom = { BOOT_SQL_PREFETCH: 'on' };
	Object.defineProperty(boom, 'HYPERDRIVE_SQL_MODE', { get() { throw new Error('list entry is not a plain SELECT'); } });
	const b = build({}, boom);
	assert.doesNotThrow(() => b.w.prefetchStart(boom));
	assert.equal(b.w.prefetchStart(boom), false);
	assert.equal(b.aux.opened, 0);
	const lines = b.logs.filter((l) => l.action === 'refused');
	assert.equal(lines.length, 1, 'one log line');
	assert.equal(lines[0].reason, 'build-error');
	assert.ok(!JSON.stringify(lines).includes('plain SELECT'), 'no error text in the log');
	assert.deepEqual(await q(b, ALLOPT), dbReply(ALLOPT));
	assert.equal(b.inner.live.length, 1);
	// a throwing table prefix is the same
	const aux = makeAux();
	const inner = makeInner(aux);
	const w = withBootPrefetch(inner, { tablePrefix: () => { throw new Error('x'); }, log: () => {}, waitMs: 40 });
	w.reset();
	assert.equal(w.prefetchStart(ON), false);
	assert.equal(aux.opened, 0);
});

// ---- the schema read (skyphusion-labs/pagefeather#2201: wp-config.php sends SELECT DATABASE() before the gate read) ----------
const SCHEMA = 'SELECT DATABASE()';
// The statements wp-config.php sends through the bridge, in source order, read from the file itself so drift is caught.
const wpConfigMysql = () => {
	const src = fs.readFileSync(path.join(HERE, '..', 'php', 'wp-config.php'), 'utf8');
	return [...src.matchAll(/post_message_to_js\(\s*'\{"mysql":"([^"]*)"\}'\s*\)/g)].map((x) => x[1]);
};
const seqEnv = { ...ON, OBJECT_CACHE_SEQLOCK: 'on' };
const seqBuild = () => build({}, seqEnv);

test('schema read: the statements wp-config.php sends before WordPress boots are exactly the one the prefetch lets through', () => {
	// Fails when wp-config.php gains (or changes) a bridge statement ahead of the gate: the prefetch would drop every boot again.
	assert.deepEqual(wpConfigMysql(), [SCHEMA]);
	assert.equal(SCHEMA_READ_SQL, SCHEMA);
});
test('schema read: the real boot order (wp-config.php statements, the gate read, then the set) serves every entry; the schema read runs live', async () => {
	const b = seqBuild();
	await started(b);
	const gate = seqReadSql('wp_');
	for (const sql of wpConfigMysql()) assert.deepEqual(await q(b, sql), dbReply(sql));
	assert.deepEqual(b.inner.live, [SCHEMA], 'PHP own connection answered it, the prefetch connection never saw it');
	assert.ok(!b.aux.sent.includes(SCHEMA));
	assert.deepEqual(await q(b, gate), dbReply(gate));
	assert.deepEqual(await q(b, ALLOPT), dbReply(ALLOPT));
	assert.deepEqual(await q(b, WPLANG), dbReply(WPLANG));
	assert.equal(b.w.prefetchStats().served, 3, 'served equals the entries length');
	assert.deepEqual(b.inner.live, [SCHEMA]);
	assert.ok(!b.logs.some((l) => l.action === 'drop'), JSON.stringify(b.logs));
});
test('schema read: twice, or after a served entry, drops the set (the old rule)', async () => {
	let b = seqBuild();
	await started(b);
	await q(b, SCHEMA);
	await q(b, SCHEMA); // second: not the next entry
	assert.equal(b.logs.filter((l) => l.action === 'drop').length, 1);
	await q(b, seqReadSql('wp_'));
	assert.equal(b.w.prefetchStats().served, 0);
	b = seqBuild();
	await started(b);
	await q(b, seqReadSql('wp_')); // an entry is served first
	await q(b, SCHEMA); // now it is a plain miss
	const d = b.logs.find((l) => l.action === 'drop');
	assert.ok(d && d.reason === 'mismatch', JSON.stringify(b.logs));
	await q(b, ALLOPT);
	assert.equal(b.w.prefetchStats().served, 1);
});
test('schema read: a near miss (case, trailing space, leading space, comment) drops the set, byte for byte', async () => {
	for (const sql of ['select database()', 'SELECT DATABASE() ', ' SELECT DATABASE()', 'SELECT DATABASE() /**/', 'SELECT  DATABASE()']) {
		const b = seqBuild();
		await started(b);
		await q(b, sql);
		const d = b.logs.find((l) => l.action === 'drop');
		assert.ok(d && d.reason === 'mismatch', sql);
		await q(b, seqReadSql('wp_'));
		assert.equal(b.w.prefetchStats().served, 0, sql);
	}
});
test('schema read: the log line keeps its shape and holds no SQL text (P11)', async () => {
	const b = seqBuild();
	await started(b);
	await q(b, 'select database()');
	const d = b.logs.find((l) => l.action === 'drop');
	assert.deepEqual(Object.keys(d).sort(), ['@event', 'action', 'at', 'elen', 'id', 'm', 'of', 'plen', 'reason', 'served'].sort());
	assert.ok(!JSON.stringify(b.logs).toLowerCase().includes('database()'));
});
