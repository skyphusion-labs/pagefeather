// node --test runtime/tests/seqlock.test.mjs
// skyphusion-labs/pagefeather#2153 (step 3, R9 to R12 of TM-AB1210-ERNST). The statement reader with its table and a mutant per statement
// class, the handler wrapper (order, groups, transactions, a refused write, a missing table, a statement outside a run), the
// protocol itself as a model run over random schedules (a live writer, a dead writer, overlapping writers) with two mutants,
// the SQL texts, and the L1 key spelling.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import * as S from '../seqlock.mjs';
import { isVersionedKey, l1ExpFor } from '../oc-l1.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '..', 'seqlock.mjs');

// [sql, kind, groups (sorted), txn]
const TABLE = [
	['SELECT * FROM wp_posts WHERE ID = 5', 'read', [], null],
	['select post_id from `wp_postmeta` where meta_key = \'x\'', 'read', [], null],
	['SHOW TABLES', 'read', [], null],
	['EXPLAIN SELECT 1 FROM wp_posts', 'read', [], null],
	['/*+ SET_VAR(sql_mode=\'NO_ENGINE_SUBSTITUTION\') */ SELECT 1', 'read', [], null],
	['(SELECT 1 FROM wp_posts) UNION (SELECT 2)', 'read', [], null],
	['UPDATE wp_posts SET post_status = \'draft\' WHERE ID = 5', 'write', ['posts'], null],
	['update `wp_posts` set a = 1', 'write', ['posts'], null],
	['UPDATE wp_postmeta SET meta_value = 1 WHERE post_id = 5', 'write', ['post_meta'], null],
	['INSERT INTO wp_postmeta (post_id) VALUES (5)', 'write', ['post_meta'], null],
	['INSERT INTO wp_posts (post_title) VALUES (\'x\') ON DUPLICATE KEY UPDATE post_title = 1', 'write', ['posts'], null],
	['REPLACE INTO wp_posts (ID) VALUES (1)', 'write', ['posts'], null],
	['DELETE FROM wp_posts WHERE ID = 5', 'write', ['posts'], null],
	['DELETE p, pm FROM wp_posts p JOIN wp_postmeta pm ON pm.post_id = p.ID', 'write', ['post_meta', 'posts'], null],
	['UPDATE wp_posts p JOIN wp_postmeta m ON m.post_id = p.ID SET m.meta_value = 1', 'write', ['post_meta', 'posts'], null],
	['INSERT INTO wp_other SELECT * FROM wp_postmeta', 'write', ['post_meta'], null],
	['UPDATE wp_other SET a = (SELECT COUNT(*) FROM wp_posts)', 'write', ['posts'], null],
	['UPDATE wp_posts /* a comment */ SET a = 1', 'write', ['posts'], null],
	['UPDATE wp_options SET option_value = \'wp_posts\' WHERE option_name = \'x\'', 'write', [], null], // a string is not a table
	['INSERT INTO wp_options (option_name) VALUES (\'wp_postmeta\')', 'write', [], null],
	['UPDATE wp_users SET a = 1', 'write', [], null],
	['UPDATE mydb.wp_posts SET a = 1', 'write', ['posts'], null],
	['UPDATE wp_2_posts SET a = 1', 'write', ['posts'], null], // a multisite blog's table
	['TRUNCATE TABLE wp_posts', 'write', ['post_meta', 'posts'], null],
	['ALTER TABLE wp_options ADD x INT', 'write', ['post_meta', 'posts'], null],
	['DROP TABLE IF EXISTS wp_posts', 'write', ['post_meta', 'posts'], null],
	['RENAME TABLE a TO b', 'write', ['post_meta', 'posts'], null],
	['CREATE TABLE t (a INT)', 'write', ['post_meta', 'posts'], null],
	['CALL some_proc()', 'write', ['post_meta', 'posts'], null],
	['LOAD DATA INFILE \'x\' INTO TABLE wp_posts', 'write', ['post_meta', 'posts'], null],
	['SELECT 1; DELETE FROM wp_options', 'write', ['post_meta', 'posts'], null], // a second statement: unreadable
	['UPDATE wp_posts SET a = \'unbalanced', 'write', ['post_meta', 'posts'], null],
	['/*!50000 DROP TABLE wp_options */ SELECT 1', 'write', ['post_meta', 'posts'], null], // a conditional comment runs as SQL
	['', 'write', ['post_meta', 'posts'], null],
	['FROBNICATE wp_options', 'write', ['post_meta', 'posts'], null],
	['SELECT * FROM wp_posts INTO OUTFILE \'x\'', 'write', ['posts'], null],
	['SET autocommit = 0', 'none', [], null],
	['START TRANSACTION', 'none', [], 'begin'],
	['BEGIN', 'none', [], 'begin'],
	['COMMIT', 'none', [], 'commit'],
	['ROLLBACK', 'none', [], 'rollback'],
	['ROLLBACK TO SAVEPOINT a', 'none', [], null],
];
function runTable(classify) {
	const bad = [];
	for (const [sql, kind, groups, txn] of TABLE) {
		const c = classify(sql, 'wp_');
		const got = [c.kind, [...c.groups].sort(), c.txn];
		if (JSON.stringify(got) !== JSON.stringify([kind, groups, txn])) bad.push(`${sql} -> ${JSON.stringify(got)}`);
	}
	return bad;
}

test('R9: the statement table: every statement bumps exactly the groups it can change', () => {
	assert.deepEqual(runTable(S.classify), []);
});

async function loadMutant(name, from, to) {
	const src = fs.readFileSync(SRC, 'utf8');
	assert.ok(src.includes(from), `mutant ${name}: the text to change is in seqlock.mjs`);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seqlock-mutant-'));
	try {
		// the mutant sits next to the real connector.mjs by an absolute import
		const body = src.replace(from, to).replace("from './connector.mjs'", `from '${pathToFileURL(path.join(HERE, '..', 'connector.mjs')).href}'`);
		const f = path.join(dir, `${name}.mjs`);
		fs.writeFileSync(f, body);
		return await import(pathToFileURL(f).href + `?m=${Date.now()}`);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}
test('R9: mutants that drop one statement class go red (the table can fail)', async () => {
	const mutants = [
		['first-table-only', 'if (m) found.add(SEQ_GROUPS.find((g) => g.table === m[2]).grp);', 'if (m && !found.size) found.add(SEQ_GROUPS.find((g) => g.table === m[2]).grp);'],
		['update-is-a-read', "const READ_FIRST = new Set(['select',", "const READ_FIRST = new Set(['update', 'select',"],
		['ddl-bumps-nothing', "if (!MAY_NAME_TABLES.has(first) && !READ_FIRST.has(first)) return { kind: 'write', groups: ALL(), txn };", "if (!MAY_NAME_TABLES.has(first) && !READ_FIRST.has(first)) return { kind: 'write', groups: new Set(), txn };"],
		['conditional-comment-is-a-comment', "if (s[i + 2] === '!') return null;", ''],
		['second-statement-is-fine', "if (semi) return null;\n\t\t\ttoks.push({ t: 'w'", "toks.push({ t: 'w'"],
	];
	for (const [name, from, to] of mutants) {
		const M = await loadMutant(name, from, to);
		assert.ok(runTable(M.classify).length > 0, `mutant ${name} must make the statement table fail`);
	}
});

// ---- the wrapper -----------------------------------------------------------------------------------------------------
function fake({ failOn = null, errnoOn = null } = {}) {
	const log = [];
	const h = {
		log,
		async query(_env, m) {
			log.push(m.mysql);
			if (failOn && m.mysql.includes(failOn)) return { ok: false, error: 'boom', errno: 2013 };
			if (errnoOn && m.mysql.includes(errnoOn)) return { ok: false, error: "Table doesn't exist", errno: 1146 };
			return { ok: true, affected: 1 };
		},
		reset() { log.push('RESET'); },
		async end() { log.push('END'); },
	};
	return h;
}
const ENV = { OBJECT_CACHE_SEQLOCK: 'on' };
const mk = (h, extra = {}) => S.withSeqlock(h, { tablePrefix: () => 'wp_', log: () => {}, ...extra });
const kinds = (log) => log.map((s) => (s.startsWith('UPDATE wp_skyph_cache_seq SET n = IF(hot_until') ? 'BEFORE' : s.startsWith('UPDATE wp_skyph_cache_seq SET hot_until = IF(n') ? 'AFTER' : s.startsWith('UPDATE wp_skyph_cache_seq SET v = v + 1') ? 'TXBUMP' : s.startsWith('UPDATE wp_skyph_cache_seq SET hot_until = CAST') ? 'RENEW' : s));

test('R11: before the write, again at the end of the run, awaited, both groups in one statement each', async () => {
	const h = fake();
	const w = mk(h);
	w.reset();
	await w.query(ENV, { mysql: 'SELECT * FROM wp_posts' });
	await w.query(ENV, { mysql: "UPDATE wp_posts SET a = 1" });
	await w.query(ENV, { mysql: "UPDATE wp_postmeta SET a = 1" });
	await w.query(ENV, { mysql: "UPDATE wp_posts SET a = 2" }); // already leased: no second before
	assert.deepEqual(kinds(h.log), ['RESET', 'SELECT * FROM wp_posts', 'BEFORE', 'UPDATE wp_posts SET a = 1', 'BEFORE', 'UPDATE wp_postmeta SET a = 1', 'UPDATE wp_posts SET a = 2']);
	await w.end();
	const tail = kinds(h.log).slice(-2);
	assert.deepEqual(tail, ['AFTER', 'END']);
	assert.match(h.log.at(-2), /WHERE grp IN \('posts', 'post_meta'\)$/);
});
test('a read, a SET, and a write that names no cache table send no bump', async () => {
	const h = fake();
	const w = mk(h);
	w.reset();
	for (const sql of ['SELECT 1', 'SET autocommit = 1', 'UPDATE wp_options SET option_value = 1', 'INSERT INTO wp_users (a) VALUES (1)']) await w.query(ENV, { mysql: sql });
	await w.end();
	assert.deepEqual(kinds(h.log), ['RESET', 'SELECT 1', 'SET autocommit = 1', 'UPDATE wp_options SET option_value = 1', 'INSERT INTO wp_users (a) VALUES (1)', 'END']);
});
test('off: every call passes straight through, with no bump', async () => {
	const h = fake();
	const w = mk(h);
	w.reset();
	await w.query({}, { mysql: 'UPDATE wp_posts SET a = 1' });
	await w.end();
	assert.deepEqual(h.log, ['RESET', 'UPDATE wp_posts SET a = 1', 'END']);
});
test('R11: a failed before-bump REFUSES the write: it is never sent', async () => {
	const h = fake({ failOn: 'SET n = IF(' });
	const w = mk(h);
	w.reset();
	const r = await w.query(ENV, { mysql: 'UPDATE wp_posts SET a = 1' });
	assert.equal(r.ok, false);
	assert.match(r.error, /write refused/);
	assert.ok(!h.log.includes('UPDATE wp_posts SET a = 1'));
});
test('a missing table (1146) is not an error: the write goes, and the verdict is kept so the next writes cost no failed statement', async () => {
	let t = 1000;
	const h = fake({ errnoOn: 'wp_skyph_cache_seq' });
	const w = mk(h, { now: () => t });
	w.reset();
	const r = await w.query(ENV, { mysql: 'UPDATE wp_posts SET a = 1' });
	assert.equal(r.ok, true);
	await w.query(ENV, { mysql: 'UPDATE wp_postmeta SET a = 1' });
	await w.end();
	assert.equal(h.log.filter((s) => s.includes('skyph_cache_seq')).length, 1, 'one failed statement, then the verdict is cached');
	t += S.ABSENT_TTL_MS + 1;
	w.reset();
	await w.query(ENV, { mysql: 'UPDATE wp_posts SET a = 1' });
	assert.equal(h.log.filter((s) => s.includes('skyph_cache_seq')).length, 2, 'after a minute it asks again');
});
test('R11: inside a transaction the bump joins it, just before COMMIT; a rollback sends the version-only bump after it (F5)', async () => {
	let h = fake();
	let w = mk(h);
	w.reset();
	for (const sql of ['START TRANSACTION', 'UPDATE wp_posts SET a = 1', 'UPDATE wp_posts SET a = 2', 'COMMIT']) await w.query(ENV, { mysql: sql });
	await w.end();
	assert.deepEqual(kinds(h.log), ['RESET', 'START TRANSACTION', 'UPDATE wp_posts SET a = 1', 'UPDATE wp_posts SET a = 2', 'TXBUMP', 'COMMIT', 'END']);
	assert.match(h.log[4], /^UPDATE wp_skyph_cache_seq SET v = v \+ 1 WHERE grp IN \('posts'\)$/, 'no lease in a transaction: only the version, atomic with the commit');
	h = fake();
	w = mk(h);
	w.reset();
	for (const sql of ['START TRANSACTION', 'UPDATE wp_posts SET a = 1', 'ROLLBACK']) await w.query(ENV, { mysql: sql });
	await w.end();
	// F5 of the #2159 review: the writer re-read its uncommitted row and stored it under the live key; the rollback moves the version.
	assert.deepEqual(kinds(h.log), ['RESET', 'START TRANSACTION', 'UPDATE wp_posts SET a = 1', 'ROLLBACK', 'TXBUMP', 'END']);
	assert.match(h.log[4], /^UPDATE wp_skyph_cache_seq SET v = v \+ 1 WHERE grp IN \('posts'\)$/);
});
test('F5: a transaction still open at the end of the run is rolled back first (outside it), then the version moves; a clean run sends nothing extra', async () => {
	let h = fake();
	let w = mk(h);
	w.reset();
	for (const sql of ['START TRANSACTION', 'UPDATE wp_postmeta SET a = 1']) await w.query(ENV, { mysql: sql });
	await w.end();
	assert.deepEqual(kinds(h.log), ['RESET', 'START TRANSACTION', 'UPDATE wp_postmeta SET a = 1', 'ROLLBACK', 'TXBUMP', 'END'], 'the bump is after the ROLLBACK, so it is not rolled back with the transaction');
	assert.match(h.log[4], /WHERE grp IN \('post_meta'\)$/);
	h = fake();
	w = mk(h);
	w.reset();
	for (const sql of ['START TRANSACTION', 'SELECT 1', 'ROLLBACK']) await w.query(ENV, { mysql: sql });
	await w.end();
	assert.deepEqual(kinds(h.log), ['RESET', 'START TRANSACTION', 'SELECT 1', 'ROLLBACK', 'END'], 'a transaction that wrote nothing sends no bump');
});
test('F5: wrote(group): true for a group this run wrote (leased, in a transaction, rolled back), false for others, and cleared by the next reset; off: never', async () => {
	const w = mk(fake());
	w.reset();
	assert.equal(w.wrote('posts'), false);
	await w.query(ENV, { mysql: 'UPDATE wp_posts SET a = 1' });
	assert.equal(w.wrote('posts'), true);
	assert.equal(w.wrote('post_meta'), false);
	for (const sql of ['START TRANSACTION', 'UPDATE wp_postmeta SET a = 1', 'ROLLBACK']) await w.query(ENV, { mysql: sql });
	assert.equal(w.wrote('post_meta'), true, 'a rollback does not take it back: a store before it may be in a key, the version moves, but this run stores nothing more');
	await w.end();
	w.reset();
	assert.equal(w.wrote('posts'), false);
	const off = mk(fake());
	off.reset();
	await off.query({}, { mysql: 'UPDATE wp_posts SET a = 1' });
	assert.equal(off.wrote('posts'), false);
});
test('R11: a failed in-transaction bump refuses the COMMIT (nothing is published)', async () => {
	const h = fake({ failOn: 'SET v = v + 1' });
	const w = mk(h);
	w.reset();
	for (const sql of ['START TRANSACTION', 'UPDATE wp_posts SET a = 1']) await w.query(ENV, { mysql: sql });
	const r = await w.query(ENV, { mysql: 'COMMIT' });
	assert.equal(r.ok, false);
	assert.ok(!h.log.includes('COMMIT'));
});
test('R10: a statement outside a run (no reset before it) takes its own lease and releases it at once', async () => {
	const h = fake();
	const w = mk(h);
	await w.query(ENV, { mysql: 'DELETE FROM wp_posts WHERE ID = 1' }); // what /_sqlimport style callers do
	assert.deepEqual(kinds(h.log), ['BEFORE', 'DELETE FROM wp_posts WHERE ID = 1', 'AFTER']);
});
test('a run longer than half its lease renews it; the writer count is not counted twice', async () => {
	let t = 0;
	const h = fake();
	const w = mk(h, { now: () => t });
	w.reset();
	await w.query(ENV, { mysql: 'UPDATE wp_posts SET a = 1' });
	t += S.leaseMs({}) / 2 + 1;
	await w.query(ENV, { mysql: 'UPDATE wp_posts SET a = 2' });
	assert.deepEqual(kinds(h.log), ['RESET', 'BEFORE', 'UPDATE wp_posts SET a = 1', 'RENEW', 'UPDATE wp_posts SET a = 2']);
	assert.ok(!/n = /.test(h.log[3]), 'the renewal does not touch n');
});
test('a writer past its lease does not count itself out of a newer writer: only the version moves (found by the model, seed 231)', async () => {
	let t = 0;
	const h = fake();
	const w = mk(h, { now: () => t });
	w.reset();
	await w.query(ENV, { mysql: 'UPDATE wp_posts SET a = 1' });
	t += S.leaseMs({}) + 1; // the run goes on (PHP computing) with no write for longer than the lease
	await w.end();
	assert.deepEqual(kinds(h.log), ['RESET', 'BEFORE', 'UPDATE wp_posts SET a = 1', 'TXBUMP', 'END']);
	assert.ok(!/n = /.test(h.log.at(-2)) && !/hot_until/.test(h.log.at(-2)));
	// and a later write in the same run joins again as a new writer
	const h2 = fake();
	const w2 = mk(h2, { now: () => t });
	w2.reset();
	await w2.query(ENV, { mysql: 'UPDATE wp_posts SET a = 1' });
	t += S.leaseMs({}) + 1;
	await w2.query(ENV, { mysql: 'UPDATE wp_posts SET a = 2' });
	assert.deepEqual(kinds(h2.log), ['RESET', 'BEFORE', 'UPDATE wp_posts SET a = 1', 'BEFORE', 'UPDATE wp_posts SET a = 2']);
});
test('oneShot (the cron idle read, the media sweep): a write takes its lease and releases it; a read is untouched', async () => {
	const log = [];
	const h = { ...fake(), async oneShot(_e, sql) { log.push(sql); return { ok: true, rows: [] }; } };
	const w = mk(h);
	await w.oneShot(ENV, 'SELECT 1 FROM wp_posts');
	await w.oneShot(ENV, 'DELETE FROM wp_postmeta WHERE post_id = 1');
	assert.deepEqual(kinds(log), ['SELECT 1 FROM wp_posts', 'BEFORE', 'DELETE FROM wp_postmeta WHERE post_id = 1', 'AFTER']);
	assert.equal(typeof mk(fake()).oneShot, 'undefined', 'no oneShot on a handler without one');
});
test('F4: end() is single flight: index.js calls it twice (waitUntil, then withDbRun); the inner end() runs ONCE, after the after-bump, and the next run sees no call from the first', async () => {
	const { withDbRun } = await import('../db-lifecycle.mjs');
	const log = [];
	const tick = () => new Promise((r) => setTimeout(r, 5));
	const h = {
		async query(_e, m) { await tick(); log.push(m.mysql.startsWith('UPDATE wp_skyph_cache_seq SET hot_until = IF(n') ? 'AFTER' : m.mysql.startsWith('UPDATE wp_skyph_cache_seq SET n = IF') ? 'BEFORE' : m.mysql); return { ok: true }; },
		reset() { log.push('RESET'); },
		async end() { await tick(); log.push('END'); },
	};
	const w = mk(h);
	await withDbRun(w, async () => {
		await w.query(ENV, { mysql: 'UPDATE wp_posts SET a = 1' });
		void w.end(); // the ctx.waitUntil(dbHandler.end()) of index.js: started, not awaited
	}); // then withDbRun's own await of end()
	assert.deepEqual(log, ['RESET', 'BEFORE', 'UPDATE wp_posts SET a = 1', 'AFTER', 'END'], 'one inner end, after the after-bump (a second end would close the socket under it)');
	// a second run: nothing of the first run is still in flight
	await withDbRun(w, async () => { await w.query(ENV, { mysql: 'UPDATE wp_posts SET a = 2' }); });
	assert.deepEqual(log.slice(5), ['RESET', 'BEFORE', 'UPDATE wp_posts SET a = 2', 'AFTER', 'END']);
	await tick(); await tick();
	assert.equal(log.length, 10, 'nothing from the first run arrives late');
	assert.equal(log.filter((x) => x === 'END').length, 2);
});
test('F4: the first run\'s late end must not act on the next run\'s state (reset in between)', async () => {
	const log = [];
	const tick = () => new Promise((r) => setTimeout(r, 5));
	const h = {
		async query(_e, m) { await tick(); log.push(m.mysql.includes('SET hot_until = IF(n') ? 'AFTER' : m.mysql.includes('SET n = IF') ? 'BEFORE' : m.mysql); return { ok: true }; },
		reset() { log.push('RESET'); },
		async end() { await tick(); log.push('END'); },
	};
	const w = mk(h);
	w.reset();
	await w.query(ENV, { mysql: 'UPDATE wp_posts SET a = 1' });
	const first = w.end();
	w.reset(); // the next run starts while the first is still releasing
	await w.query(ENV, { mysql: 'UPDATE wp_postmeta SET a = 2' });
	await first;
	assert.equal(w._state().inRun, true, 'the first run\'s late end did not clear the NEW run\'s inRun');
	assert.deepEqual(w._state().leased, ['post_meta'], 'nor release the NEW run\'s lease');
	await w.end();
	assert.equal(log.filter((x) => x === 'AFTER').length, 2, 'each run is counted out once: posts by the first, post_meta by the second');
});
test('F6: after a "no table" verdict, forgetAbsent() makes the next write send its bump again (install or remove through /_ocversions)', async () => {
	let t = 1000;
	let there = false;
	const h = {
		log: [],
		async query(_e, m) { this.log.push(m.mysql); if (m.mysql.includes('skyph_cache_seq') && !there) return { ok: false, error: 'no table', errno: 1146 }; return { ok: true }; },
		reset() {}, async end() {},
	};
	const w = mk(h, { now: () => t });
	w.reset();
	await w.query(ENV, { mysql: 'UPDATE wp_posts SET a = 1' }); // table missing: verdict
	there = true; t += 5000; // installed in ANOTHER isolate, 5 s ago (probe P1 of the review)
	await w.query(ENV, { mysql: 'UPDATE wp_postmeta SET a = 1' });
	assert.equal(h.log.filter((s) => s.startsWith('UPDATE wp_skyph_cache_seq SET n = IF')).length, 1, 'with only the verdict, the second write sends no bump (what the finding shows)');
	w.forgetAbsent();
	await w.query(ENV, { mysql: 'DELETE FROM wp_posts WHERE ID = 3' });
	assert.equal(h.log.filter((s) => s.startsWith('UPDATE wp_skyph_cache_seq SET n = IF')).length, 2, 'after forgetAbsent the write announces itself');
});
test('F6: install makes the rows HOT for the verdict time plus a lease, from the DB clock; bump-all moves only the version', async () => {
	const sqls = [];
	const q = async (sql) => { sqls.push(sql); if (sql.includes('information_schema.tables')) return { ok: true, rows: [['1']] }; if (sql.startsWith('SELECT grp, v, n')) return { ok: true, rows: [['posts', '9', '0', '1'], ['post_meta', '9', '0', '1']] }; return { ok: true }; };
	await S.install(q, 'wp_', 1700000000000, 40000);
	const want = `CAST(UNIX_TIMESTAMP(NOW(3)) * 1000 AS UNSIGNED) + ${S.ABSENT_TTL_MS + 40000}`;
	assert.ok(sqls[1].includes(`('posts', 1700000000000, 0, ${want}), ('post_meta', 1700000000000, 0, ${want})`), sqls[1]);
	assert.match(sqls[1], /ON DUPLICATE KEY UPDATE v = GREATEST\(v \+ 1, VALUES\(v\)\), n = 0, hot_until = VALUES\(hot_until\)$/);
	assert.equal(S.bumpAllSql('wp_'), 'UPDATE wp_skyph_cache_seq SET v = v + 1', 'n and hot_until belong to a writer in flight');
});
test('the lease is the query bound plus a margin, and is read from DB_QUERY_TIMEOUT_MS (not guessed)', () => {
	assert.equal(S.leaseMs({}), 30000 + S.LEASE_MARGIN_MS);
	assert.equal(S.leaseMs({ DB_QUERY_TIMEOUT_MS: '5000' }), 5000 + S.LEASE_MARGIN_MS);
	assert.match(S.beforeSql('wp_', new Set(['posts']), 40000), /hot_until = CAST\(UNIX_TIMESTAMP\(NOW\(3\)\) \* 1000 AS UNSIGNED\) \+ 40000/);
});

// ---- the protocol, as a model over random schedules ---------------------------------------------------------------------
// State: the data (a counter), the signal row (v, n, hotUntil), the clock. A writer: before, write, after. A reader: snapshot
// (v, hot) at its start, then read the data or a cache entry under "s<v>", storing what it read under that key (unless hot).
// Invariants: (1) a read that STARTS after a write was acknowledged (its after-bump done) returns that write or a later one;
// (2) a read that starts after a dead writer's lease ended returns every value that writer committed.
// F5 of the #2159 review: a transaction writer (never commits here). In a transaction there is no before-bump, so the writer is not hot;
// it re-reads its own uncommitted row and stores it under the live key "s<v>" (ownStore: false is the fix, the writer stores nothing
// for the group it wrote). On ROLLBACK the version moves (rbBump). Invariant (3): no read ever returns an uncommitted or rolled-back value.
function simulate(seed, { counter = true, before = true, lease = 100, late = true, ownStore = false, rbBump = true, trace = null } = {}) {
	let x = seed >>> 0;
	const rnd = (n) => { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; return x % n; };
	let t = 0, data = 0, counterSeq = 0, v = 1, n = 0, hotUntil = 0;
	const uncommitted = new Set(); // values written in an open transaction, and then rolled back: nothing may ever read them
	const cache = new Map();
	const acked = []; // [ackTime, value]
	const committed = []; // [commitTime, value, leaseEnd, writerDead]
	const writers = [];
	let violations = 0;
	const hot = () => hotUntil > t;
	const mkWriter = (dies, tx = false) => ({ step: 0, dies, tx, leaseEnd: 0, leaseStart: 0, val: 0 });
	const readers = [];
	for (let i = 0; i < 400; i++) {
		t += rnd(7);
		const a = rnd(10);
		if (a < 3 && writers.length < 6) { const dies = rnd(4) === 0 ? 1 + rnd(3) : 0; writers.push(mkWriter(dies, !dies && rnd(4) === 0)); }
		else if (a < 7 && writers.length) {
			const w = writers[rnd(writers.length)];
			if (w.done) continue;
			if (w.dies && w.step >= w.dies) { w.done = true; w.dead = true; continue; }
			if (w.tx) {
				if (w.step === 1) { w.val = ++counterSeq; uncommitted.add(w.val); if (ownStore && !hot()) cache.set(v, w.val); } // the write, then the writer's own re-read stored
				else if (w.step === 2) { if (rbBump) v++; w.done = true; } // ROLLBACK
				w.step++;
				continue;
			}
			if (w.step === 0) {
				if (before) { n = hotUntil > t ? n + 1 : 1; hotUntil = t + lease; v++; w.leaseEnd = t + lease; w.leaseStart = t; } else { w.leaseEnd = t + lease; w.leaseStart = t; }
			} else if (w.step === 1) {
				if (t > w.leaseEnd) { w.done = true; continue; } // a write past its lease times out: the bound
				w.val = ++counterSeq; data = w.val; committed.push({ at: t, val: w.val, leaseEnd: w.leaseEnd, dead: Boolean(w.dies) });
			} else {
				if (late && t - w.leaseStart >= lease) { /* the lease ended: only the version moves */ } else if (counter) { hotUntil = n <= 1 ? 0 : hotUntil; n = n > 0 ? n - 1 : 0; } else { hotUntil = 0; n = 0; }
				v++;
				if (w.val) acked.push({ at: t, val: w.val });
				w.done = true;
			}
			w.step++;
		} else if (a < 8) t += lease / 2 | 0;
		else {
			// a reader: snapshot, then (one tick later) the data read; model the read as one atomic step after the snapshot
			const start = t;
			const ver = v, isHot = hot();
			t += rnd(3);
			let got;
			if (isHot) got = data;
			else if (cache.has(ver)) got = cache.get(ver);
			else { got = data; cache.set(ver, got); }
			readers.push({ start, got });
			const need = Math.max(0, ...acked.filter((e) => e.at <= start).map((e) => e.val));
			const deadNeed = Math.max(0, ...committed.filter((e) => e.dead && e.leaseEnd < start).map((e) => e.val));
			if (trace) trace.push({ t: start, reader: { ver, isHot, got, need, deadNeed } });
			if (got < need || got < deadNeed || uncommitted.has(got)) violations++;
		}
	}
	return { violations, reads: readers.length };
}
test('R11: the seqlock protocol: no read after an acknowledged write (or after a dead writer\'s lease) is stale; 3000 random schedules', () => {
	let reads = 0;
	for (let s = 1; s <= 3000; s++) {
		const r = simulate(s);
		assert.equal(r.violations, 0, `seed ${s}`);
		reads += r.reads;
	}
	assert.ok(reads > 20000, `${reads} reads checked`);
});
test('R11: the model can fail: with no writer count, or no before-bump, it finds stale reads', () => {
	const bad = (opt) => { let v = 0; for (let s = 1; s <= 3000; s++) v += simulate(s, opt).violations; return v; };
	assert.ok(bad({ counter: false }) > 0, 'no writer count (an early after-bump clears a live writer\'s lease)');
	assert.ok(bad({ before: false }) > 0, 'no before-bump (the write is not announced)');
	assert.ok(bad({ late: false }) > 0, 'a writer past its lease counting itself out of a newer writer\'s generation (found by this model, seed 231)');
});
test('F5: transaction writers that roll back: no read returns a rolled-back value; with the writer\'s own store allowed (or no bump on rollback) the model finds one', () => {
	const bad = (opt) => { let v = 0; for (let s = 1; s <= 3000; s++) v += simulate(s, opt).violations; return v; };
	assert.equal(bad({}), 0, 'the fix: the writer stores nothing for the group it wrote, and the rollback moves the version');
	assert.ok(bad({ ownStore: true }) > 0, 'the writer\'s own store reaches the live key: a reader before the rollback gets uncommitted data');
	assert.ok(bad({ ownStore: true, rbBump: false }) > bad({ ownStore: true }), 'and with no bump on rollback it stays there');
});

// ---- R12: the L1 key spelling -----------------------------------------------------------------------------------------
test('R12: the seqlock salt s<N> is NOT an unbounded key; the trigger salt v<N> still is', () => {
	assert.equal(isVersionedKey('posts\0s123\0wp_:5'), false);
	assert.equal(isVersionedKey('options\0v123\0alloptions'), true);
	assert.equal(l1ExpFor('posts\0s123\0x', 1000, 10000), 11000, 'a short hard TTL');
	assert.equal(l1ExpFor('options\0v123\0x', 1000, 10000), 0, 'the same-statement bump has no time bound');
});

// ---- the schema ops ---------------------------------------------------------------------------------------------------
test('install: the table, the rows at the time in ms, an existing row moves ABOVE its old number (R17); remove drops it; bump-all', async () => {
	const sqls = [];
	const q = async (sql) => {
		sqls.push(sql);
		if (sql.includes('information_schema.tables')) return { ok: true, rows: [['1']] };
		if (sql.startsWith('SELECT grp, v, n')) return { ok: true, rows: [['posts', '9', '0', '0'], ['post_meta', '9', '0', '0']] };
		return { ok: true };
	};
	const r = await S.install(q, 'wp_', 1700000000000);
	assert.equal(r.ok, true);
	assert.match(sqls[0], /CREATE TABLE IF NOT EXISTS wp_skyph_cache_seq \(grp VARCHAR\(32\) NOT NULL PRIMARY KEY, v BIGINT UNSIGNED/);
	assert.match(sqls[1], /VALUES \('posts', 1700000000000, 0, .*?\), \('post_meta', 1700000000000, 0, .*? ON DUPLICATE KEY UPDATE v = GREATEST\(v \+ 1, VALUES\(v\)\), n = 0, hot_until = VALUES\(hot_until\)/);
	assert.equal((await S.bumpAll(q, 'wp_')).ok, true);
	assert.equal(sqls.at(-1), 'UPDATE wp_skyph_cache_seq SET v = v + 1');
	assert.equal((await S.install(q, 'bad prefix!')).ok, false);
});
