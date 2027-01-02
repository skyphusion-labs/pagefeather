// node --test runtime/tests/db-bridge.test.mjs (#1999, step of #1320).
// runtime/index/db-bridge.mjs on node:sqlite through an adapter shaped like the Durable Object's ctx.storage.sql
// (exec(sql, ...params) -> a cursor with raw(), toArray(), columnNames, rowsRead, rowsWritten), and a fake undo log.
// The moved functions take their state as parameters (dbState, fault, stats, callbacks), so each test builds
// its own state and reads it back; nothing reaches index.js. The call sites in index.js are pinned by the
// count tests at the bottom (the undef check cannot see a dropped argument).
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { engineSrc, engineEntryUrl } from './engine-src.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPlatformFailure } from '../write-loss.mjs';
import { DatabaseSync } from 'node:sqlite';
import {
	createDbState, createFaultState, dbConnStats, shapeTableNames, countTable, d1ping, undoFor, txnOp, txnRecover,
	txnEndStrict, txnEnd, sqlStatement, sqlRun, sqlChecksOff, dumpTo, importInto, importKeysOff, resettable, dbping, tableCounts, namesRecoveryTable,
} from '../index/db-bridge.mjs';
import { END_FAIL_MESSAGE, UNDO_FAIL_MESSAGE } from '../fault-inject.mjs';
import { createUndoLog, mayWrite, statementKind } from '../undo-log.mjs';
import { routePhpMessage } from '../index/php-message.mjs';

function fakeSql() {
	const d = new DatabaseSync(':memory:');
	// The Durable Object's sql.exec takes an ArrayBuffer for a blob, and sqlParams makes one. Node 22's node:sqlite refuses an
	// ArrayBuffer parameter (it wants a typed array), so the fake hands it a Uint8Array view of the same bytes.
	const bindable = (v) => (v instanceof ArrayBuffer ? new Uint8Array(v) : v);
	const exec = (sql, ...rawParams) => {
		const params = rawParams.map(bindable);
		const st = d.prepare(sql);
		const cols = st.columns().map((c) => c.name);
		let rows = [];
		let changes = 0;
		if (cols.length) {
			st.setReturnArrays(true);
			// A Durable Object and D1 round an integer above 2^53 to a number; node:sqlite throws unless it reads BigInts.
			try { rows = st.all(...params); } catch (e) {
				if (!/too large to be represented/.test(e.message)) throw e;
				st.setReadBigInts(true);
				rows = st.all(...params).map((r) => r.map((v) => (typeof v === 'bigint' ? Number(v) : v)));
			}
		} else { st.setReadBigInts(true); changes = Number(st.run(...params).changes); } // #5084: a rowid above 2^53
		return { columnNames: cols, rowsRead: rows.length, rowsWritten: changes, raw: () => rows[Symbol.iterator](), toArray: () => rows.map((r) => Object.fromEntries(cols.map((c, i) => [c, r[i]]))), one: () => Object.fromEntries(cols.map((c, i) => [c, rows[0][i]])) };
	};
	const storage = { transactionSync(fn) { d.exec('SAVEPOINT ts'); try { const r = fn(); d.exec('RELEASE ts'); return r; } catch (e) { d.exec('ROLLBACK TO ts'); d.exec('RELEASE ts'); throw e; } } };
	const db = { exec, databaseSize: 4096, storage };
	return { db, storage, raw: d };
}
const newStats = () => ({ calls: 0, ms: 0, log: [], rowsRead: 0, rowsWritten: 0, dbTables: {} });

test('createDbState and createFaultState: the fields are the old module lets, with the old defaults', () => {
	assert.deepEqual(createDbState(), { sqlDb: null, shapeTables: null, sqlStorage: null, undoLog: null, undoFailOn: false });
	const f = createFaultState();
	assert.deepEqual(Object.keys(f).sort(), ['endFailOn', 'faultHeld', 'faultPending', 'faultReq', 'killMsg', 'sqlFailAt', 'sqlFailCron', 'sqlFailMsg', 'stallAt', 'stallAtMs', 'stallResumes']);
	assert.equal(f.faultPending, false); assert.equal(f.faultReq, null); assert.equal(f.sqlFailAt, null); assert.equal(f.sqlFailMsg, '');
	assert.equal(f.stallAtMs, 0); assert.equal(f.stallAt, null); assert.equal(f.sqlFailCron, false); assert.equal(f.endFailOn, false); assert.equal(f.killMsg, null);
	assert.ok(f.stallResumes instanceof Map); assert.deepEqual(f.faultHeld, []);
	assert.notEqual(createFaultState().faultHeld, f.faultHeld, 'each state has its own array and map');
	assert.notEqual(createFaultState().stallResumes, f.stallResumes);
});

test('sqlStatement: a SELECT, an INSERT with params and a blob round trip, stats counted', () => {
	const { db } = fakeSql();
	const dbState = createDbState(); const fault = createFaultState(); const stats = newStats();
	const fails = [];
	const run = (m) => sqlStatement(db, m, dbState, fault, stats, (f) => fails.push(f));
	assert.equal(run({ sql: 'CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT, b BLOB)' }).ok, true);
	const ins = run({ sql: 'INSERT INTO t (a, b) VALUES (?, ?)', params: ['x', { $b: Buffer.from([1, 2, 3]).toString('base64') }] });
	assert.deepEqual([ins.ok, ins.changes, ins.last_row_id], [true, 1, 1]);
	const sel = run({ sql: 'SELECT a, b FROM t' });
	assert.equal(sel.ok, true); assert.equal(sel.blob, true); assert.deepEqual(sel.columns, ['a', 'b']);
	assert.equal(sel.rows[0][0], 'x'); assert.deepEqual(sel.rows[0][1], { $b: 'AQID' });
	assert.equal(stats.calls, 3); assert.equal(stats.log.length, 3); assert.ok(stats.log.every((l) => l.startsWith('ok  ')));
	assert.deepEqual(fails, []);
});

test('sqlStatement: a failing statement is noted, logged and answered { ok: false, error }, never thrown', () => {
	const { db } = fakeSql();
	const dbState = createDbState(); const fault = createFaultState(); const stats = newStats();
	const fails = [];
	const r = sqlStatement(db, { sql: 'SELECT * FROM missing_table' }, dbState, fault, stats, (f) => fails.push(f));
	assert.equal(r.ok, false); assert.match(r.error, /missing_table/);
	assert.equal(fails.length, 1); assert.equal(fails[0].src, 'storage'); assert.equal(fails[0].sql, 'SELECT * FROM missing_table'); assert.equal(fails[0].error, r.error);
	assert.ok(stats.log[0].startsWith('ERR SELECT * FROM missing_table => '));
});

test('sqlStatement: the sql-fail seam reads fault live, fires once, before the statement runs', () => {
	const { db } = fakeSql();
	const dbState = createDbState(); const fault = createFaultState(); const stats = newStats();
	const fails = [];
	const run = (sql) => sqlStatement(db, { sql }, dbState, fault, stats, (f) => fails.push(f));
	run('CREATE TABLE seam (a)');
	assert.equal(run('INSERT INTO seam VALUES (1)').ok, true, 'unarmed: runs');
	fault.sqlFailAt = 'INSERT INTO seam'; fault.sqlFailMsg = 'injected: reset';
	const hit = run('INSERT INTO seam VALUES (2)');
	assert.deepEqual([hit.ok, hit.error], [false, 'injected: reset']);
	assert.equal(fault.sqlFailAt, null, 'one shot: cleared on the shared object');
	assert.equal(run('INSERT INTO seam VALUES (3)').ok, true, 'the next statement runs');
	assert.equal(db.exec('SELECT count(*) FROM seam').raw().next().value[0], 2, 'the failed statement never reached storage');
	assert.equal(fails.length, 1); assert.equal(fails[0].error, 'injected: reset');
	// a needle that does not match leaves the arm in place
	fault.sqlFailAt = 'never-appears-in-sql';
	run('INSERT INTO seam VALUES (4)');
	assert.equal(fault.sqlFailAt, 'never-appears-in-sql');
});

test('sqlStatement: faultPending stays armed on a statement that is not the target (live read of the field)', () => {
	const { db } = fakeSql();
	const dbState = createDbState(); const fault = createFaultState(); const stats = newStats();
	sqlStatement(db, { sql: 'CREATE TABLE f (a)' }, dbState, fault, stats, () => {});
	fault.faultPending = true; fault.faultReq = 'r1';
	sqlStatement(db, { sql: 'INSERT INTO f VALUES (1)' }, dbState, fault, stats, () => {});
	assert.equal(fault.faultPending, true, 'only the INSERT into wp_posts fires it');
});

test('sqlStatement: the after-insert seam fires on the INSERT into wp_posts, once, reading fault live (faultHeld, faultReq)', () => {
	const { db } = fakeSql();
	const dbState = createDbState(); const fault = createFaultState(); const stats = newStats();
	sqlStatement(db, { sql: 'CREATE TABLE wp_posts (id INTEGER PRIMARY KEY, t TEXT)' }, dbState, fault, stats, () => {});
	// exhaustMemory pushes each 4 MiB chunk into faultHeld; a held that refuses every push ends it after 65 tries, so the test does not take 4 GiB.
	let pushes = 0;
	fault.faultHeld = { push() { pushes++; throw new RangeError('test: refuse'); } };
	fault.faultPending = true; fault.faultReq = 'req-77';
	const logs = []; const log = console.log; console.log = (l) => logs.push(l);
	try { assert.equal(sqlStatement(db, { sql: "INSERT INTO wp_posts (t) VALUES ('a')" }, dbState, fault, stats, () => {}).ok, true); } finally { console.log = log; }
	assert.equal(fault.faultPending, false, 'one shot, on the shared object');
	assert.ok(pushes > 0, 'the held array of the fault object is the one used');
	assert.ok(logs.some((l) => l.includes('"at":"after-insert"') && l.includes('req-77')));
	assert.ok(logs.some((l) => l.includes('fault-not-killed')));
});

test('sqlStatement and sqlRun: dbState.undoLog is read live, at each statement, with dbState.sqlStorage', () => {
	const { db } = fakeSql();
	const dbState = createDbState(); const fault = createFaultState(); const stats = newStats();
	const seen = [];
	const run = (sql) => sqlStatement(db, { sql }, dbState, fault, stats, () => {});
	run('CREATE TABLE u (a)');
	dbState.sqlStorage = { tag: 'storage-1' };
	dbState.undoLog = {
		statement(d, storage, sql, runFn, params) { seen.push(['statement', storage.tag, sql, params.length]); return runFn(); },
		afterStatement(d, sql, rows) { seen.push(['after', sql, rows]); },
	};
	assert.equal(run('INSERT INTO u VALUES (1)').ok, true);
	assert.deepEqual(seen, [['statement', 'storage-1', 'INSERT INTO u VALUES (1)', 0], ['after', 'INSERT INTO u VALUES (1)', 1]]);
	dbState.sqlStorage = { tag: 'storage-2' };
	run('SELECT a FROM u');
	assert.equal(seen[2][1], 'storage-2', 'the storage is read at the statement, not copied at the first one');
	assert.deepEqual(seen[3], ['after', 'SELECT a FROM u', 0], 'a read goes through afterStatement too');
	dbState.undoLog = null;
	seen.length = 0;
	assert.equal(run('INSERT INTO u VALUES (2)').ok, true);
	assert.deepEqual(seen, [], 'an undo log set back to null is not called');
	assert.equal(sqlRun(db, { sql: 'SELECT 1' }, [], dbState, stats).reply.ok, true);
});

test('txnOp, txnRecover, txnEndStrict, txnEnd: they call the undo accessor they are given', async () => {
	const calls = [];
	const u = { txnOp: (...a) => (calls.push(['txnOp', a.length]), { ok: true }), recover: () => ({ req: 'r9', r2: ['k1', 'k2'] }), r2Deleted: (db, req) => calls.push(['r2Deleted', db, req]), end: () => calls.push(['end']) };
	const undo = () => u;
	assert.deepEqual(txnOp('db', 'st', { op: 'begin' }, undo), { ok: true });
	const deleted = [];
	const r = await txnRecover('db', 'st', undo, async (req, keys) => { deleted.push([req, keys]); return true; });
	assert.deepEqual(r, { req: 'r9', r2: ['k1', 'k2'] });
	assert.deepEqual(deleted, [['r9', ['k1', 'k2']]], 'the frame files go through the callback (#1039)');
	assert.deepEqual(calls.filter((c) => c[0] === 'r2Deleted'), [['r2Deleted', 'db', 'r9']], 'and the label is set on the database of the recovery (#4997)');
	const fault = createFaultState();
	assert.equal(txnEndStrict('db', 'st', undo, fault), null);
	txnEnd('db', 'st', undo, fault);
	assert.equal(calls.filter((c) => c[0] === 'end').length, 2);
});

test('txnRecover: a failing recovery is logged and answers null; no files deleted without a request frame', async () => {
	const boom = { recover: () => { throw new Error('recover blew'); } };
	const err = console.error; const lines = [];
	console.error = (s) => lines.push(s);
	try {
		assert.equal(await txnRecover('db', 'st', () => boom, async () => assert.fail('no delete')), null);
	} finally { console.error = err; }
	assert.match(lines[0], /recoverFailed.*recover blew/);
	const none = { recover: () => ({ req: 'r', r2: [] }) };
	assert.deepEqual(await txnRecover('db', 'st', () => none, async () => assert.fail('no delete')), { req: 'r', r2: [] });
});

test('txnEndStrict and txnEnd: fault.endFailOn is read live, at the close; strict returns the text, plain logs it', () => {
	const ends = [];
	const failed = [];
	const undo = () => ({ end: () => ends.push('end'), closeFailed: (e) => failed.push(e.message) });
	const fault = createFaultState();
	assert.equal(txnEndStrict('db', 'st', undo, fault), null);
	fault.endFailOn = true;
	const err = console.error; const lines = [];
	console.error = (s) => lines.push(s);
	try {
		assert.equal(txnEndStrict('db', 'st', undo, fault), END_FAIL_MESSAGE, 'strict: returned, the frame stays open');
		assert.equal(txnEnd('db', 'st', undo, fault), undefined, 'plain: logged, never thrown');
	} finally { console.error = err; }
	assert.equal(ends.length, 1, 'neither close ran while the seam was on');
	assert.deepEqual(failed, [END_FAIL_MESSAGE, END_FAIL_MESSAGE], '#3990: each failed close is handed to the undo log');
	assert.equal(lines.length, 2); assert.match(lines[1], /endFailed/);
	fault.endFailOn = false;
	txnEnd('db', 'st', undo, fault);
	assert.equal(ends.length, 2, 'and runs again when the seam is cleared');
});

test('undoFor: makes the log once, keeps it in dbState.undoLog, hands the same one back', () => {
	const dbState = createDbState(); const stats = { txnOps: 0, undoRows: 0 };
	let envReads = 0;
	const getEnv = () => (envReads++, { REQUEST_FRAMES: 'on' });
	const u = undoFor(dbState, stats, {}, getEnv, { REQUEST_FRAMES: 'off' });
	assert.equal(dbState.undoLog, u); assert.equal(typeof u.arm, 'function');
	assert.equal(undoFor(dbState, stats, {}, getEnv, undefined), u, 'the second call does not make another');
	const preset = { preset: true };
	dbState.undoLog = preset;
	assert.equal(undoFor(dbState, stats, {}, getEnv), preset, 'a log already in dbState (the object-cache accessor sees the same one) is kept');
});

test('undoFor: frames is asked at each arm from getEnv or the env of the call; undoFailOn is read live at a rollback', () => {
	const { db, storage } = fakeSql();
	db.exec('CREATE TABLE t (v TEXT)');
	const stats = { txnOps: 0, undoRows: 0 };
	const frameOpenAfterWrite = (dbState, getEnv, env) => {
		const u = undoFor(dbState, stats, {}, getEnv, env);
		u.recover(db, storage);
		u.arm(db, 'r-' + Math.random());
		u.statement(db, storage, "INSERT INTO t VALUES ('x')", () => ({ reply: { ok: true, changes: 1 }, rowsWritten: 1 }), []);
		const open = u.frameOpen();
		u.end(db, storage);
		return open;
	};
	assert.equal(frameOpenAfterWrite(createDbState(), () => ({ REQUEST_FRAMES: 'on' })), true, 'from getEnv (the default env)');
	assert.equal(frameOpenAfterWrite(createDbState(), () => ({ REQUEST_FRAMES: 'off' })), false);
	assert.equal(frameOpenAfterWrite(createDbState(), () => ({ REQUEST_FRAMES: 'off' }), { REQUEST_FRAMES: 'on' }), true, 'the env of the call wins');
	assert.equal(frameOpenAfterWrite(createDbState(), () => null), false, 'no env at all: no frame');
	const dbState = createDbState();
	const u = undoFor(dbState, stats, {}, () => ({ REQUEST_FRAMES: 'on' }));
	u.recover(db, storage); u.arm(db, 'r-fault');
	u.statement(db, storage, "INSERT INTO t VALUES ('y')", () => ({ reply: { ok: true, changes: 1 }, rowsWritten: 1 }), []);
	dbState.undoFailOn = true;
	assert.throws(() => u.rollbackFrame(db, storage), new RegExp(UNDO_FAIL_MESSAGE.slice(0, 20).replace(/[^\w ]/g, '.')), 'the seam, read live from dbState');
	dbState.undoFailOn = false;
	assert.doesNotThrow(() => u.rollbackFrame(db, storage));
});

test('undoFor: the env is read live at each arm: a log made while getEnv answered nothing opens frames once it answers (the (env || getEnv()) fallback)', () => {
	const { db, storage } = fakeSql();
	db.exec('CREATE TABLE t (v TEXT)');
	let current = null;
	const dbState = createDbState();
	const u = undoFor(dbState, { txnOps: 0, undoRows: 0 }, {}, () => current);
	u.recover(db, storage);
	const write = (req) => {
		u.arm(db, req);
		u.statement(db, storage, "INSERT INTO t VALUES ('x')", () => ({ reply: { ok: true, changes: 1 }, rowsWritten: 1 }), []);
		const open = u.frameOpen();
		u.end(db, storage);
		return open;
	};
	assert.equal(write('r-none'), false, 'no env yet: no frame');
	current = { REQUEST_FRAMES: 'on' };
	assert.equal(write('r-on'), true, 'getEnv now answers: the same log opens a frame');
});

test('shapeTableNames: nothing without a database, the table names once, then the cached map', () => {
	const dbState = createDbState();
	assert.equal(shapeTableNames(dbState), null);
	const { db } = fakeSql();
	dbState.sqlDb = db;
	assert.equal(shapeTableNames(dbState), null, 'an empty database names no table, and stays unset');
	assert.equal(dbState.shapeTables, null);
	db.exec('CREATE TABLE Wp_Posts (a)');
	const m = shapeTableNames(dbState);
	assert.equal(m.get('wp_posts'), 'Wp_Posts'); assert.equal(dbState.shapeTables, m);
	db.exec('CREATE TABLE later (a)');
	assert.equal(shapeTableNames(dbState), m, 'cached: a table made later shows at the next isolate');
	assert.equal(m.has('later'), false);
});

test('shapeTableNames treats a failed catalog read as unavailable and retries later', () => {
	const dbState = createDbState();
	let reads = 0;
	dbState.sqlDb = { exec() {
		reads++;
		if (reads === 1) throw new Error('catalog unavailable');
		return { raw: () => [['Wp_Posts']] };
	} };
	assert.equal(shapeTableNames(dbState), null);
	assert.equal(dbState.shapeTables, null);
	const names = shapeTableNames(dbState);
	assert.equal(names.get('wp_posts'), 'Wp_Posts');
	assert.equal(shapeTableNames(dbState), names);
	assert.equal(reads, 2);
});

test('countTable counts by the table its SQL names, into the stats it is given', () => {
	const stats = newStats();
	countTable('SELECT * FROM wp_posts WHERE id = 1', stats);
	countTable('SELECT * FROM wp_posts', stats);
	assert.equal(Object.values(stats.dbTables).reduce((a, b) => a + b, 0), 2);
});

test('dbConnStats reads the handler it is given; d1ping routes through withPhp only with a handler', async () => {
	assert.equal(dbConnStats(null), null);
	assert.equal(dbConnStats({}), null);
	assert.deepEqual(dbConnStats({ connStats: () => ({ n: 2, ms: 5 }) }), { n: 2, ms: 5 });
	const url = new URL('https://x.test/_d1ping?n=1');
	const queries = [];
	const handler = { query: async (env, m) => (queries.push(m.mysql), { ok: true }) };
	let wrapped = 0;
	const withPhp = (fn) => (wrapped++, fn());
	const res = await d1ping({ cf: { colo: 'EWR' } }, {}, url, {}, handler, withPhp);
	assert.equal(wrapped, 1); assert.equal(queries.length, 1); assert.equal((await res.json()).colo, 'EWR');
	const d1 = { prepare: () => ({ bind: () => ({ first: async () => 1 }) }) };
	const res2 = await d1ping({ cf: {} }, { DB: d1 }, url, {}, null, withPhp);
	assert.equal(wrapped, 1, 'no handler: not under withPhp'); assert.equal(res2.status, 200);
});

// pagefeather#5196: the object's import runs with foreign keys off, so an export loads as it is.
const FK_PAR = 'CREATE TABLE par (id INTEGER PRIMARY KEY)';
const FK_CHI = 'CREATE TABLE chi (id INTEGER PRIMARY KEY, pid INT REFERENCES par (id) ON DELETE CASCADE)';
const fkPart = (...statements) => statements.map((sql) => JSON.stringify({ sql }) + '\n').join('');
function fkTarget() {
	const t = fakeSql();
	t.db.exec('PRAGMA foreign_keys = ON');
	t.storage.sync = async () => {};
	t.load = (text, replace = false, append = false) => importKeysOff(t.db, t.storage, () => importInto(t.db, t.storage, text, replace, append));
	t.all = (sql) => [...t.db.exec(sql).raw()];
	t.keys = () => t.all('PRAGMA foreign_keys')[0][0];
	return t;
}

test('#5196: an export whose parent was rebuilt after the child loads', async () => {
	const src = fakeSql();
	for (const sql of [FK_PAR, FK_CHI, 'INSERT INTO par VALUES (7)', 'INSERT INTO chi VALUES (1, 7)', 'PRAGMA foreign_keys = OFF',
		'CREATE TABLE tmp (id INTEGER PRIMARY KEY, z INT)', 'INSERT INTO tmp (id) SELECT id FROM par', 'DROP TABLE par',
		'ALTER TABLE tmp RENAME TO par', 'PRAGMA foreign_keys = ON']) src.db.exec(sql);
	const dbState = createDbState(); dbState.sqlDb = src.db;
	const chunks = [];
	await dumpTo({ write: (b) => (chunks.push(Buffer.from(b).toString()), Promise.resolve()), close: () => Promise.resolve() }, {}, 'object', dbState);
	const t = fkTarget();
	await t.load(chunks.join(''));
	assert.deepEqual(t.all('SELECT id, pid FROM chi'), [[1, 7]]);
	assert.equal(t.keys(), 1);
});

test('#5196: a child in one part and its parent in a later one; keys pointing both ways; an orphan row', async () => {
	const t = fkTarget();
	await t.load(fkPart(FK_CHI, 'INSERT INTO chi VALUES (1, 7)', 'INSERT INTO chi VALUES (2, 99)',
		'CREATE TABLE a (id INTEGER PRIMARY KEY, b INT REFERENCES b (id))', 'INSERT INTO a VALUES (1, 1)',
		'CREATE TABLE s (id INTEGER PRIMARY KEY, up INT REFERENCES s (id))', 'INSERT INTO s VALUES (1, 2)', 'INSERT INTO s VALUES (2, 1)'));
	assert.equal(t.keys(), 1);
	await t.load(fkPart(FK_PAR, 'INSERT INTO par VALUES (7)', 'CREATE TABLE b (id INTEGER PRIMARY KEY, a INT REFERENCES a (id))',
		'INSERT INTO b VALUES (1, 1)'), false, true);
	assert.deepEqual(t.all('SELECT id, pid FROM chi ORDER BY id'), [[1, 7], [2, 99]], 'the orphan is in the export, so it loads');
	assert.deepEqual(t.all('SELECT COUNT(*) FROM b'), [[1]]);
	assert.equal(t.keys(), 1);
});

test('#3793 a reader watcher is not treated as a site trigger that forces foreign keys off', async () => {
	const t = fkTarget();
	t.db.exec(FK_PAR);
	t.db.exec(FK_CHI);
	t.db.exec('INSERT INTO par VALUES (7)');
	t.db.exec('CREATE TABLE _wp_replica_dirty(slot INTEGER PRIMARY KEY, dirty INTEGER NOT NULL, rid INTEGER)');
	t.db.exec('INSERT INTO _wp_replica_dirty VALUES (0, 0, NULL)');
	t.db.exec('CREATE TRIGGER _wp_replica_watch_0_INSERT AFTER INSERT ON chi BEGIN UPDATE _wp_replica_dirty SET dirty = 1 WHERE slot = 0; END');
	let syncs = 0;
	t.storage.sync = async () => { syncs++; };
	const state = createDbState(); state.sqlStorage = t.storage;
	const reply = await sqlChecksOff(t.db, { sql: 'INSERT INTO chi VALUES (1, 7)' }, state, createFaultState(), newStats(), () => {}, () => false);
	assert.equal(reply.ok, true);
	assert.equal(syncs, 0, 'an ordinary allowed INSERT did not take the keys-off path');
	assert.equal(t.keys(), 1);
	assert.deepEqual(t.all('SELECT dirty FROM _wp_replica_dirty'), [[1]]);
});

test('#5196: replace=1 drops a parent before its child, both with rows, and runs no cascade', async () => {
	const t = fkTarget();
	for (const sql of [FK_PAR, FK_CHI, 'INSERT INTO par VALUES (1)', 'INSERT INTO chi VALUES (1, 1)']) t.db.exec(sql);
	let onDrop = null;
	const exec = t.db.exec;
	t.db.exec = (sql, ...params) => {
		if (/^DROP TABLE IF EXISTS .chi/.test(sql)) onDrop = [...exec('SELECT COUNT(*) FROM chi').raw()][0][0];
		return exec(sql, ...params);
	};
	await t.load(fkPart(FK_PAR, FK_CHI, 'INSERT INTO par VALUES (2)', 'INSERT INTO chi VALUES (2, 2)'), true);
	t.db.exec = exec;
	assert.equal(onDrop, 1, 'the child still has its row when it is dropped');
	assert.deepEqual(t.all('SELECT id, pid FROM chi'), [[2, 2]]);
	assert.equal(t.keys(), 1);
});

test('#5196: a part that fails changes nothing and leaves keys on; keys that do not go off refuse the part', async () => {
	const t = fkTarget();
	await assert.rejects(t.load(fkPart(FK_CHI, 'INSERT INTO chi VALUES (1, 7)', 'INSERT INTO nope VALUES (1)')), /no such table/);
	assert.deepEqual(t.all("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table'"), [[0]]);
	assert.equal(t.keys(), 1);
	const exec = t.db.exec;
	t.db.exec = (sql, ...params) => exec(sql === 'PRAGMA foreign_keys = OFF' ? 'SELECT 1' : sql, ...params);
	await assert.rejects(t.load(fkPart(FK_PAR)), /could not be turned off, so nothing was imported/);
	assert.deepEqual(t.all("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table'"), [[0]]);
});

test('#5196: keys that do not come back on reset the object, and the part is not answered ok', async () => {
	const t = fkTarget();
	const reasons = [];
	resettable(t.storage, (why) => reasons.push(why));
	const exec = t.db.exec;
	t.db.exec = (sql, ...params) => exec(sql === 'PRAGMA foreign_keys = ON' ? 'SELECT 1' : sql, ...params);
	await assert.rejects(t.load(fkPart(FK_PAR)), /foreign keys stayed off/);
	assert.equal(reasons.length, 1);
});

test('#5196: an import whose run the lock ended while it waited loads nothing and keeps foreign keys on', async () => {
	const t = fkTarget();
	let ended = false;
	t.storage.sync = async () => { ended = true; };
	const load = () => importInto(t.db, t.storage, fkPart(FK_PAR), false, false);
	await assert.rejects(importKeysOff(t.db, t.storage, load, () => ended), /the run of this import ended, so nothing was imported/);
	assert.deepEqual(t.all("SELECT name FROM sqlite_master WHERE type = 'table'"), []);
	assert.equal(t.keys(), 1);
});

test('#5196: the import tells the PHP lock it is at work between its load and its last sync()', async () => {
	const t = fkTarget();
	const seen = [];
	t.storage.sync = async () => { seen.push('sync'); };
	await importKeysOff(t.db, t.storage, () => seen.push('load'), () => false, () => seen.push('progress'));
	assert.deepEqual(seen, ['sync', 'load', 'progress', 'sync']);
});

test('#5196: the import route of the object loads through importKeysOff', () => {
	const src = readFileSync(fileURLToPath(new URL('../index/object-request.mjs', import.meta.url)), 'utf8');
	assert.match(src, /await importKeysOff\(sql, this\.ctx\.storage, \(\) => importInto\(sql,/);
	assert.match(src, /\(\) => epoch !== workerState\.runEpoch, progress\);/);
});

test('dumpTo then importInto round trip over an in-memory fake; replace and append refusals', async () => {
	const src = fakeSql();
	src.db.exec('CREATE TABLE a (id INTEGER PRIMARY KEY, name TEXT, bin BLOB)');
	src.db.exec("INSERT INTO a (name, bin) VALUES ('one', x'0102'), ('two', NULL)");
	src.db.exec('CREATE INDEX a_name ON a (name)');
	src.db.exec('CREATE TABLE _wp_undo_x (k)');
	const dbState = createDbState(); dbState.sqlDb = src.db;
	const chunks = [];
	const writer = { write: (b) => (chunks.push(Buffer.from(b).toString()), Promise.resolve()), close: () => Promise.resolve() };
	await dumpTo(writer, {}, 'object', dbState);
	const text = chunks.join('');
	const lines = text.trim().split('\n').map((l) => JSON.parse(l));
	assert.deepEqual(lines[lines.length - 1], { end: true, rows: 2, ints: 'exact' });
	assert.ok(!text.includes('_wp_undo'), 'the undo log tables are not data');
	const dst = fakeSql();
	assert.deepEqual(importInto(dst.db, dst.storage, text, false, false).end, { end: true, rows: 2, ints: 'exact' });
	assert.deepEqual([...dst.db.exec('SELECT name FROM a ORDER BY id').raw()], [['one'], ['two']]);
	assert.throws(() => importInto(dst.db, dst.storage, text, false, false), /exist; import with replace=1/);
	assert.equal(importInto(dst.db, dst.storage, text, true, false).statements, lines.length - 1);
	assert.throws(() => importInto(dst.db, dst.storage, text, true, true), /replace=1 and append=1 together/);
	assert.equal(importInto(dst.db, dst.storage, JSON.stringify({ sql: 'INSERT INTO a (name) VALUES (?)', params: ['three'] }), false, true).statements, 1);
	assert.throws(() => importInto(dst.db, dst.storage, '{"error":"x"}', false, true), /the dump has an error line: x/);
});

test('#3793 a reader journal and its site-table watchers stay out of a backup that loads into an empty object', async () => {
	const src = fakeSql();
	src.db.exec('CREATE TABLE wp_options (name TEXT PRIMARY KEY, value TEXT)');
	src.db.exec("INSERT INTO wp_options VALUES ('blogname', 'reader test')");
	src.db.exec('CREATE TABLE _wp_replica_dirty(slot INTEGER PRIMARY KEY, dirty INTEGER NOT NULL, rid INTEGER)');
	src.db.exec('INSERT INTO _wp_replica_dirty VALUES (0, 0, NULL)');
	src.db.exec('CREATE TRIGGER _wp_replica_watch_0_INSERT AFTER INSERT ON wp_options BEGIN UPDATE _wp_replica_dirty SET dirty = 1 WHERE slot = 0; END');
	const state = createDbState(); state.sqlDb = src.db;
	let text = '';
	await dumpTo({ write: async (bytes) => { text += Buffer.from(bytes).toString(); }, close: async () => {} }, {}, 'object', state, () => true, true);
	assert.doesNotMatch(text, /_wp_replica_(?:dirty|watch_)/, 'both the journal and a watcher on a SITE table are omitted');
	const dst = fakeSql();
	const result = importInto(dst.db, dst.storage, text, false, false);
	assert.equal(result.ok, true);
	assert.deepEqual([...dst.db.exec('SELECT name, value FROM wp_options').raw()], [['blogname', 'reader test']]);
	assert.deepEqual([...dst.db.exec("SELECT name FROM sqlite_master WHERE name LIKE '_wp_replica_%'").raw()], []);
});

test('#3793 an appended restore part discards a validated reader journal and clears its old image only on commit', () => {
	const t = fakeSql();
	t.db.exec('CREATE TABLE wp_options (name TEXT PRIMARY KEY, value TEXT)');
	t.db.exec('CREATE TABLE _wp_replica_dirty(slot INTEGER PRIMARY KEY, dirty INTEGER NOT NULL, rid INTEGER)');
	const image = { from: 'old copy' };
	const replicaState = { image, oversizedAt: 1 };
	assert.throws(() => importInto(t.db, t.storage, JSON.stringify({ sql: 'INSERT INTO missing VALUES (1)' }), false, true, replicaState), /no such table/);
	assert.equal(replicaState.image, image, 'a failed part keeps the old image');
	assert.equal(t.db.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = '_wp_replica_dirty'").one().n, 1);
	const part = JSON.stringify({ sql: "INSERT INTO wp_options VALUES ('blogname', 'restored')" });
	assert.equal(importInto(t.db, t.storage, part, false, true, replicaState).ok, true);
	assert.equal(replicaState.image, null);
	assert.equal(Object.hasOwn(replicaState, 'oversizedAt'), false);
	assert.equal(t.db.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = '_wp_replica_dirty'").one().n, 0);
});

test('#3793 recovery-name guard reserves the journal and watcher identifiers, not their use as data', () => {
	for (const sql of [
		'CREATE TABLE _wp_replica_dirty (slot INTEGER)',
		'INSERT INTO _wp_replica_dirty VALUES (0)',
		'CREATE TRIGGER _wp_replica_watch_0_INSERT AFTER INSERT ON wp_options BEGIN SELECT 1; END',
	]) assert.equal(namesRecoveryTable(sql), true, sql);
	assert.equal(namesRecoveryTable("INSERT INTO wp_options VALUES ('_wp_replica_dirty')"), false);
});

test('#5084 64-bit integers and infinite REALs come back exactly, one result column per table column', async () => {
	const src = fakeSql();
	src.db.exec('CREATE TABLE ids (id INTEGER PRIMARY KEY, v)');
	src.db.exec('CREATE TABLE strict_ids (id INTEGER PRIMARY KEY, n INTEGER) STRICT');
	const values = ['1234567890123456789', '1234567890123456790', '9223372036854775807', '-9223372036854775808', '9007199254740993',
		'1e18', '9e999', '-9e999', '0.1', '5.0', '-2.5e-300', "'i12'", "'t'", "''", "'12'", 'NULL', "x'00ff'", '-0.0'];
	values.forEach((v, i) => src.db.exec(`INSERT INTO ids VALUES (${i}, ${v})`));
	src.db.exec('INSERT INTO ids VALUES (1234567890123456789, 1), (1234567890123456790, 2)'); // two ids that round to one
	src.db.exec('INSERT INTO strict_ids VALUES (1, 9223372036854775807)');
	const wide = Array.from({ length: 100 }, (_, i) => `c${i}`);
	src.db.exec(`CREATE TABLE wide (${wide.join(', ')})`);
	src.db.exec(`INSERT INTO wide VALUES (${wide.map((_, i) => 9007199254740993n + BigInt(i)).join(', ')})`);
	src.db.exec('CREATE TABLE empty (a)');
	const widths = [];
	const exec = src.db.exec;
	src.db.exec = (...args) => { const cur = exec(...args); widths.push(cur.columnNames.length); return cur; };
	const dbState = createDbState(); dbState.sqlDb = src.db;
	const ts = new TransformStream();
	const reading = new Response(ts.readable).text();
	await dumpTo(ts.writable.getWriter(), {}, null, dbState);
	const text = await reading;
	assert.equal(Math.max(...widths), 100, 'a Durable Object allows 100 columns in a result');
	assert.equal(JSON.parse(text.trimEnd().split('\n').at(-1)).ints, 'exact');
	const dst = fakeSql();
	importInto(dst.db, dst.storage, text, false, false);
	const read = (d, table, cols) => d.raw.prepare(`SELECT ${cols.map((c) => `typeof(${c}), quote(${c})`).join(', ')} FROM ${table} ORDER BY 1, rowid`).all();
	for (const [table, cols] of [['ids', ['id', 'v']], ['strict_ids', ['id', 'n']], ['wide', wide]]) assert.deepEqual(read(dst, table, cols), read(src, table, cols), table);
	assert.equal(dst.raw.prepare('SELECT CAST(v AS TEXT) AS v FROM ids WHERE id = 2').get().v, '9223372036854775807');
	assert.deepEqual(dst.raw.prepare('SELECT v > 1.7976931348623157e308 AS hi FROM ids WHERE id = 6').get().hi, 1, 'infinity, not NULL');
	assert.ok(Object.is(dst.raw.prepare('SELECT v FROM ids WHERE id = ?').get(values.indexOf('-0.0')).v, -0), 'the sign of -0.0 stays');
	// From D1, which gives its rows through JSON: an infinite REAL is null there.
	src.db.exec = exec;
	const DB = { prepare: (sql) => ({ bind: (...p) => ({ raw: async () => {
		const cur = exec(sql, ...p);
		return JSON.parse(JSON.stringify([cur.columnNames, ...cur.raw()]));
	} }) }) };
	src.db.exec('DROP TABLE wide');
	src.db.exec("DELETE FROM ids WHERE typeof(v) = 'blob'"); // D1 gives a BLOB as an array, not JSON of this fake
	const viaD1 = new TransformStream();
	const read1 = new Response(viaD1.readable).text();
	await dumpTo(viaD1.writable.getWriter(), { DB }, 'd1', createDbState());
	const two = fakeSql();
	importInto(two.db, two.storage, await read1, false, false);
	for (const [table, cols] of [['ids', ['id', 'v']], ['strict_ids', ['id', 'n']]]) assert.deepEqual(read(two, table, cols), read(src, table, cols), `${table} from D1`);
});

test('#5084 100 columns with long names of 3-byte characters: no statement passes the 100 KB limit, and the rows come back', async () => {
	const src = fakeSql();
	const names = Array.from({ length: 100 }, (_, i) => `"${'\u6F22'.repeat(61)}${String(i).padStart(3, '0')}"`);
	for (const table of ['wide', '_pf_page', '_pf_rows']) {
		src.db.exec(`CREATE TABLE ${table} (${names.join(', ')})`);
		src.db.exec(`INSERT INTO ${table} VALUES (${names.map((_, i) => 9007199254740993n + BigInt(i)).join(', ')})`);
	}
	const exec = src.db.exec;
	let longest = 0;
	src.db.exec = (sql, ...p) => { longest = Math.max(longest, Buffer.byteLength(sql)); return exec(sql, ...p); };
	const dbState = createDbState(); dbState.sqlDb = src.db;
	const ts = new TransformStream();
	const reading = new Response(ts.readable).text();
	await dumpTo(ts.writable.getWriter(), {}, null, dbState);
	const text = await reading;
	assert.equal(JSON.parse(text.trimEnd().split('\n').at(-1)).rows, 3);
	assert.ok(longest < 100000, `the longest statement has ${longest} bytes`);
	const dst = fakeSql();
	importInto(dst.db, dst.storage, text, false, false);
	for (const table of ['wide', '_pf_page', '_pf_rows']) {
		const read = (d) => d.raw.prepare(`SELECT ${names.map((c) => `quote(${c})`).join(', ')} FROM ${table}`).all();
		assert.deepEqual(read(dst), read(src), table);
	}
});

async function dumpText(src, from) {
	const dbState = createDbState(); dbState.sqlDb = src.db;
	const ts = new TransformStream();
	const reading = new Response(ts.readable).text();
	// D1 answers in JSON: a BLOB comes as an array of bytes, and an empty result still names its columns.
	const env = { DB: { prepare: (sql) => ({ bind: (...p) => ({ raw: async () => {
		const c = src.db.exec(sql, ...p);
		return JSON.parse(JSON.stringify([c.columnNames, ...c.raw()], (k, v) => (v instanceof Uint8Array ? [...v] : v)));
	} }) }) } };
	await dumpTo(ts.writable.getWriter(), from ? env : {}, from, dbState);
	return reading;
}

test('#5084 columns named "true" and "False" keep their names and values, in a full and an empty table', async () => {
	for (const from of [null, 'd1']) {
		const src = fakeSql();
		for (const table of ['full', 'empty']) src.db.exec(`CREATE TABLE ${table} ("true", "False" TEXT, "c0")`);
		src.db.exec("INSERT INTO full VALUES (7, 'no', 9223372036854775807), ('yes', NULL, x'00ff')");
		const run = src.db.exec;
		const names = [];
		src.db.exec = (sql, ...params) => { if (sql.startsWith('PRAGMA table_xinfo')) names.push(sql); return run(sql, ...params); };
		const text = await dumpText(src, from);
		assert.ok(!text.includes('column2') && !text.includes('"error"'), `${from}: ${text}`);
		// The column names come from the schema, not from a read of the table.
		assert.equal(names.length, 2, names.join('; '));
		const dst = fakeSql();
		importInto(dst.db, dst.storage, text, false, false);
		for (const table of ['full', 'empty']) {
			const read = (d) => {
				const st = d.raw.prepare(`SELECT quote([true]), quote([False]), quote(c0) FROM ${table}`);
				return st.all();
			};
			assert.deepEqual(read(dst), read(src), `${from} ${table}`);
		}
	}
});

// An older SQLite reads some decimal literals wrong, and CI has a new one: so the form of each cell is asserted.
const REAL_FORMS = [
	['475.94415000000004', '?'], ['0.1', '?'], ['-2.5', '?'], ['1e-30', '?'], ['1e-31', '?'], ['5e-324', '?'],
	['1e31', '?'], ['-1e40', '?'], ['1.7976931348623157e308', '?'], ['0.0', '0.0'], ['-7.0', '-7.0'],
	['9007199254740992.0', '9007199254740992.0'], ['1e18', '(7812500000000000.0*128.0)'],
	['-1e18', '(-7812500000000000.0*128.0)'], ['1e30', null], ['-1e30', null], ['1e21', null],
];
const checkForms = (text) => {
	const rows = text.split('\n').filter((l) => l.includes('INSERT INTO')).map((l) => JSON.parse(l));
	assert.equal(rows.length, REAL_FORMS.length);
	for (const [i, [v, form]] of REAL_FORMS.entries()) {
		const cell = rows[i].sql.slice(rows[i].sql.indexOf('VALUES (') + 8, -1).split(', ')[0];
		if (form) assert.equal(cell, form, v);
		else assert.match(cell, /^\(-?\d+\.0(\*\d+\.0)+\)$/, v);
		assert.equal(rows[i].params.length, cell === '?' ? 2 : 0, v);
	}
};
const fillReals = (db) => {
	db.exec('CREATE TABLE r (a, b REAL)');
	for (const [v] of REAL_FORMS) db.exec(`INSERT INTO r VALUES (${v}, ${v})`);
};
const readReals = (d) => d.prepare('SELECT typeof(a), a, typeof(b), b FROM r').all();

test('#5084 only a whole REAL is a literal, and each reads back with its value and type', async () => {
	for (const from of [null, 'd1']) {
		const src = fakeSql();
		fillReals(src.db);
		const text = await dumpText(src, from);
		checkForms(text);
		const dst = fakeSql();
		importInto(dst.db, dst.storage, text, false, false);
		assert.deepEqual(readReals(dst.raw), readReals(src.raw), String(from));
	}
});

test('#5084 dbmove-file.py writes the same forms, also when it is started through a symbolic link', () => {
	const dir = mkdtempSync(join(tmpdir(), 'pf-5084-'));
	try {
		const path = join(dir, 'in.sqlite');
		const src = new DatabaseSync(path);
		fillReals(src);
		const want = readReals(src);
		src.close();
		const out = join(dir, 'out.jsonl');
		const link = join(dir, 'link.py');
		symlinkSync(fileURLToPath(new URL('../../deploy/import/dbmove-file.py', import.meta.url)), link);
		execFileSync('python3', ['-I', link, 'from-sqlite', path, out]);
		const text = readFileSync(out, 'utf8');
		checkForms(text);
		const dst = fakeSql();
		importInto(dst.db, dst.storage, text, false, false);
		assert.deepEqual(readReals(dst.raw), want);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('#5084 dbmove-file.py from-sqlite: infinite REALs, -0.0 and 64-bit integers pass the parser of the import', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'pf-5084-'));
	try {
		const path = join(dir, 'in.sqlite');
		const src = new DatabaseSync(path);
		src.exec('CREATE TABLE t (a, b TEXT); CREATE TABLE _wp_frame (a); INSERT INTO _wp_frame VALUES (1)');
		src.exec("INSERT INTO t VALUES (9e999, 'x'), (-9e999, NULL), (-0.0, ''), (9223372036854775807, 'y'), (1e40, 'z'), (x'00ff', 'w')");
		const read = (d) => d.prepare('SELECT typeof(a), quote(a), quote(b) FROM t').all();
		const want = read(src);
		src.close();
		const out = join(dir, 'out.jsonl');
		execFileSync('python3', ['-I', fileURLToPath(new URL('../../deploy/import/dbmove-file.py', import.meta.url)), 'from-sqlite', path, out]);
		const text = readFileSync(out, 'utf8');
		assert.ok(!text.includes('_wp_frame'));
		const dst = fakeSql();
		importInto(dst.db, dst.storage, text, false, false);
		assert.deepEqual(read(dst.raw), want);
		assert.ok(Object.is(dst.raw.prepare('SELECT a FROM t WHERE b = \'\'').get().a, -0), 'the sign of -0.0');
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// workerd under wrangler dev keeps a table of its own in each object. The target has it already.
test('#5152 the table of wrangler dev is not in a dump, from either writer, and the dump imports into another object', async () => {
	const platform = ['CREATE TABLE __miniflare_do_name (id INTEGER PRIMARY KEY, name TEXT)', "INSERT INTO __miniflare_do_name VALUES (1, 'php')"];
	const src = fakeSql();
	for (const sql of ['CREATE TABLE wp_posts (v TEXT)', "INSERT INTO wp_posts VALUES ('a')", ...platform]) src.db.exec(sql);
	assert.deepEqual({ ...tableCounts(src.db) }, { wp_posts: 1 });
	const dir = mkdtempSync(join(tmpdir(), 'pf-5152-'));
	try {
		src.raw.exec(`VACUUM INTO '${join(dir, 'in.sqlite')}'`);
		execFileSync('python3', ['-I', fileURLToPath(new URL('../../deploy/import/dbmove-file.py', import.meta.url)), 'from-sqlite', join(dir, 'in.sqlite'), join(dir, 'out.jsonl')]);
		for (const [writer, text] of [['dumpTo', await dumpText(src, null)], ['dbmove-file', readFileSync(join(dir, 'out.jsonl'), 'utf8')]]) {
			assert.ok(!text.includes('__miniflare_do_name'), writer);
			const dst = fakeSql();
			for (const sql of platform) dst.db.exec(sql);
			assert.equal(importInto(dst.db, dst.storage, text, false, false).end.rows, 1, writer);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('#5135 a foreign key on a separate UNIQUE index: the dump puts the index before the rows, and it imports in one part and in several', async () => {
	const src = fakeSql();
	src.db.exec('CREATE TABLE wp_par (id INTEGER PRIMARY KEY, code TEXT NOT NULL)');
	src.db.exec('CREATE TABLE wp_chi (id INTEGER PRIMARY KEY, code TEXT NOT NULL REFERENCES wp_par (code))');
	src.db.exec('CREATE UNIQUE INDEX wp_par__code ON wp_par (code)');
	src.db.exec('CREATE INDEX wp_chi__code ON wp_chi (code)');
	src.db.exec('CREATE TRIGGER wp_chi__t AFTER INSERT ON wp_chi BEGIN SELECT 1; END');
	src.db.exec("INSERT INTO wp_par VALUES (1, 'a'), (2, 'b')");
	src.db.exec("INSERT INTO wp_chi VALUES (1, 'a'), (2, 'a'), (3, 'b')");
	const dbState = createDbState(); dbState.sqlDb = src.db;
	const ts = new TransformStream();
	const reading = new Response(ts.readable).text();
	await dumpTo(ts.writable.getWriter(), {}, null, dbState);
	const lines = (await reading).trimEnd().split('\n');
	const at = (re) => lines.findIndex((l) => re.test(JSON.parse(l).sql || ''));
	assert.ok(at(/^CREATE UNIQUE INDEX/) > at(/^CREATE TABLE wp_chi/), 'after every table');
	assert.ok(at(/^CREATE UNIQUE INDEX/) < at(/^INSERT INTO/), 'before every row');
	const lastRow = lines.findLastIndex((l) => /^INSERT INTO/.test(JSON.parse(l).sql || ''));
	for (const re of [/^CREATE INDEX/, /^CREATE TRIGGER/]) assert.ok(at(re) > lastRow, `${re} stays after the rows`);
	for (const size of [lines.length, 2]) {
		const to = fakeSql();
		for (let i = 0; i < lines.length; i += size) {
			importInto(to.db, to.storage, lines.slice(i, i + size).join('\n') + '\n', i === 0, i > 0);
		}
		assert.equal(to.raw.prepare('SELECT COUNT(*) AS n FROM wp_par').get().n, 2);
		assert.equal(to.raw.prepare('SELECT COUNT(*) AS n FROM wp_chi').get().n, 3);
		assert.equal(to.raw.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL").get().n, 2);
		assert.deepEqual(to.raw.prepare('PRAGMA foreign_key_check').all(), []);
		assert.equal(to.raw.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = '_wp_undo_import'").get().n, 0, 'the end line closed the import');
	}
});

test('dumpTo with no database in dbState answers an error line and closes (the live read of dbState.sqlDb)', async () => {
	const chunks = []; let closed = 0;
	const writer = { write: (b) => (chunks.push(Buffer.from(b).toString()), Promise.resolve()), close: () => (closed++, Promise.resolve()) };
	await dumpTo(writer, {}, 'object', createDbState());
	assert.match(chunks.join(''), /"error"/); assert.equal(closed, 1);
	const chunks2 = [];
	const w2 = { write: (b) => (chunks2.push(Buffer.from(b).toString()), Promise.resolve()), close: () => Promise.resolve() };
	await dumpTo(w2, {}, 'd1', createDbState());
	assert.match(chunks2.join(''), /no DB binding/);
});

test('dbping refuses the object probe without a database', async () => {
	const r = await dbping({}, new URL('https://x.test/_dbping?db=object'), null);
	assert.equal(r.status, 409);
});

test('#4869 dumpTo with counts: the end line holds a COUNT of each table, not a tally of the lines sent', async () => {
	const src = fakeSql();
	src.db.exec('CREATE TABLE a (id INTEGER)');
	src.db.exec('CREATE TABLE "__proto__" (id INTEGER)');
	src.db.exec('CREATE TABLE _wp_undo_x (k)');
	src.db.exec('INSERT INTO a VALUES (1), (2)');
	// A page that loses a row, as a short export does.
	const exec = (sql, ...p) => {
		const cur = src.db.exec(sql, ...p);
		if (!sql.includes('FROM "a")') || !sql.endsWith('LIMIT ? OFFSET ?')) return cur;
		const rows = [...cur.raw()].slice(0, -1);
		return { columnNames: cur.columnNames, raw: () => rows[Symbol.iterator]() };
	};
	let text = '';
	await dumpTo({ write: async (b) => { text += Buffer.from(b).toString(); }, close: async () => {} },
		{}, 'object', { sqlDb: { exec } }, () => true, true);
	const end = JSON.parse(text.trimEnd().split('\n').pop());
	assert.equal(end.rows, 1);
	assert.deepEqual(Object.entries(end.counts), [['a', 2], ['__proto__', 0]]);
});

// ---- the call sites in index.js, pinned with counts (a dropped argument is not an undefined name) ----
const src = engineSrc();
const count = (re) => (src.match(re) || []).length;
test('#1999 index.js call sites pass the state and callbacks the moved functions now take', () => {
	assert.equal(count(/(?<!function )\btxnRecover\(/g), 6, 'constructor, request, alarm, frame probe, operator and the cron leg inside its lock (#3990)');
	assert.equal(count(/await txnRecover\([^()]*, undo, deleteFrameR2\)/g), 5);
	assert.equal(count(/await txnRecover\(frame\.sql, frame\.storage, x\.undo, x\.deleteFrameR2\)/g), 1, 'the cron leg');
	assert.equal(count(/\btxnEndStrict\(sql, this\.ctx\.storage, undo, fault\)/g), 1);
	assert.equal(count(/(?<!function )\btxnEnd\([^()]*, undo, fault\)/g), 1);
	assert.equal(count(/txnOp\(dbState\.sqlDb, dbState\.sqlStorage, m\.txn, undo\)/g), 1);
	assert.equal(count(/sqlStatement\(dbState\.sqlDb, m, dbState, fault, stats, noteFailure\)/g), 1);
	assert.equal(count(/(?<!function )d1ping\(req, env, url, ctx, (?:workerState\.)?dbHandler, withPhp\)/g), 2, 'both routes');
	assert.equal(count(/(?<!function )dbConnStats\(workerState\.dbHandler\)/g), 2);
	assert.equal(count(/(?<!function )shapeTableNames\(dbState\)/g), 2, 'the provider and the warm read');
	assert.equal(count(/countTable\(String\(m\.mysql\), stats\)/g), 1);
	assert.equal(count(/(?<!function )dumpTo\([^()]*(?:\([^()]*\))?[^()]*, dbState, progress[,)]/g), 2, 'the snapshot and the /_dump route');
	assert.equal(count(/\(\) => dbState\.undoLog,/g), 1, 'object-cache reads the undo log through an accessor, live');
	assert.ok(src.includes('return undoFor(dbState, stats, oc, () => ENV, env);'), 'undo() keeps its env = ENV default');
	assert.ok(src.includes('function undo(env = ENV) {'));
	assert.equal(count(/^const dbState = createDbState\(\); \/\/ /gm), 1, 'created bare: no seam on at start');
	assert.equal(count(/\n\t+fault\.endFailOn = false; \/\/ bd1201: after the close above/g), 1, 'the post-run clear of endFailOn');
	assert.ok(/fault\.endFailOn = false;[^\n]*\n\t+fault\.killMsg = null;\n/.test(src), 'and of killMsg, right after it, in the finally');
	assert.equal(count(/if \(uf !== null\) \{ dbState\.undoFailOn = uf;/g), 1, 'the undoFailOn arm writes dbState.undoFailOn');
	assert.equal(count(/^const fault = createFaultState\(\); \/\/ /gm), 1, 'created bare: nothing armed at start');
});
test('#1999 no bare old state name is left in the engine: every read and write is dbState.x or fault.x', () => {
	const code = src.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
	for (const n of ['faultPending', 'faultReq', 'sqlFailAt', 'sqlFailMsg', 'stallAt', 'stallAtMs', 'stallResumes', 'sqlFailCron', 'endFailOn', 'killMsg', 'faultHeld']) {
		const bare = (code.match(new RegExp('(?<![\\w$.])' + n + '\\b(?!:)', 'g')) || []).length;
		assert.equal(bare, 0, 'a bare ' + n + ' is left');
	}
	for (const n of ['sqlDb', 'sqlStorage', 'undoLog', 'undoFailOn']) {
		const bare = (code.match(new RegExp('(?<![\\w$.])' + n + '\\b(?!:)', 'g')) || []).length;
		assert.equal(bare, 0, 'a bare ' + n + ' is left');
	}
});

test('#3876 SQLite literals and comments are data, reserved names are deterministic refusals', () => {
	const { db } = fakeSql();
	const failures = [];
	const run = (sql) => sqlStatement(db, { sql }, createDbState(), createFaultState(), newStats(), (f) => failures.push(f));
	db.exec('CREATE TABLE sample(v TEXT)');
	db.exec('CREATE TABLE _wp_undo(v TEXT)');
	for (const sql of [
		"INSERT INTO sample VALUES ('How do I read _wp_frame in Pagefeather?')",
		"UPDATE sample SET v = 'it''s _wp_undo'",
		"SELECT * FROM sample WHERE v = '_wp_frame'",
		"SELECT '_wp_undo', '_wp_frame' FROM sample /* _wp_undo */ -- _wp_frame",
		"SELECT '/*', '--', 'a''_wp_undo' FROM sample",
	]) assert.equal(run(sql).ok, true, sql);
	assert.equal(failures.length, 0);
	for (const sql of [
		"SELECT 'ordinary' FROM /* test */ _wp_undo",
		"SELECT v FROM '_wp_undo'",
		 "UPDATE OR IGNORE '_wp_undo' SET v = 1",
		"CREATE INDEX test_idx ON '_wp_undo'(v)",
		"DROP TABLE IF EXISTS '_wp_undo'",
		"DROP TABLE main.'_wp_undo'",
		"DROP TABLE '_wp_undo'",
	]) {
		assert.equal(run(sql).error, 'reserved recovery table', sql);
		assert.equal(isPlatformFailure(failures.at(-1)), false);
	}
	assert.equal(db.exec('SELECT count(*) AS n FROM _wp_undo').one().n, 0);
});

test('#3876: PHP cannot change or query the private recovery tables', () => {
	const { db, storage } = fakeSql();
	const state = { ...createDbState(), sqlStorage: storage };
	const run = (sql, params) => sqlStatement(db, { sql, params }, state, createFaultState(), newStats(), () => {});
	for (const name of ['_wp_undo', '_WP_UNDO_STATE', '_wp_frame', '_wp_frame_r2', '_wp_plugin_hold', '_wp_undo_import']) {
		db.exec('CREATE TABLE "' + name + '" (id INTEGER)');
		for (const sql of ['SELECT * FROM "' + name + '"', 'DROP TABLE main.[' + name + ']', 'DELETE FROM `' + name + '`', 'CREATE TABLE IF NOT EXISTS ' + name + ' (rows INTEGER)', 'INSERT INTO ' + name + ' VALUES (1)', 'UPDATE ' + name + ' SET id = 1']) {
			assert.match(run(sql).error, /reserved recovery table/);
		}
		assert.equal(db.exec('SELECT * FROM "' + name + '"').toArray().length, 0);
	}
	assert.equal(run('SELECT ? AS v', ['_wp_undo']).ok, true);
});

test('#3876 losing the run while a client reads aborts the export before another line', async () => {
	const { db } = fakeSql();
	db.exec('CREATE TABLE sample(v TEXT)');
	db.exec("INSERT INTO sample VALUES ('one'),('two')");
	let owns = true, aborted = false, writes = 0;
	await dumpTo({
		async write() { writes++; owns = false; },
		async abort() { aborted = true; },
		async close() { assert.fail('stale export closed as successful'); },
	}, {}, 'object', { sqlDb: db }, () => owns);
	assert.equal(writes, 1);
	assert.equal(aborted, true);
});

test('#3874 a second database cannot clear an open frame or a stranded first database', () => {
	const a = fakeSql(), b = fakeSql();
	const make = () => undoFor(createDbState(), { txnOps: 0, undoRows: 0 }, { objectCache: new Map() }, () => ({ REQUEST_FRAMES: 'on' }));
	const first = make();
	a.db.exec('CREATE TABLE sample(id INTEGER PRIMARY KEY, v TEXT)');
	a.db.exec("INSERT INTO sample VALUES(1, 'seed')");
	first.recover(a.db, a.storage);
	first.arm(a.db, 'a-1');
	const sql = "UPDATE sample SET v='partial' WHERE id=1";
	first.statement(a.db, a.storage, sql, () => {
		a.db.exec(sql);
		first.afterStatement(a.db, sql, 1);
		return { reply: { ok: true, changes: 1 }, rowsWritten: 1 };
	}, []);
	const row = () => a.db.exec('SELECT v FROM sample').one().v;
	assert.equal(row(), 'partial');
	make().recover(b.db, b.storage);
	assert.equal(first.frameOpen(), true);
	const rebuilt = make();
	const unreadable = { exec(q, ...args) {
		if (q.startsWith('SELECT active FROM _wp_undo_state')) throw new Error('read failed');
		return a.db.exec(q, ...args);
	} };
	assert.throws(() => rebuilt.recover(unreadable, a.storage), /read failed/);
	const peer = make();
	peer.recover(b.db, b.storage);
	assert.equal(peer.stranded(), false);
	assert.equal(rebuilt.stranded(), true);
	assert.equal(row(), 'partial');
	rebuilt.recover(a.db, a.storage);
	assert.equal(rebuilt.stranded(), false);
	assert.equal(row(), 'seed');
});

// Run the production constructor in one module. Replace only platform imports
// and generated assets, and expose private state in this test module alone.
test('#3875 PhpRuntime rebuild and a peer in the same module start with clean state', async () => {
	const { registerHooks } = await import('node:module');
	const entry = engineEntryUrl;
	const hook = registerHooks({
		resolve(specifier, context, next) {
			if (context.parentURL === entry && /^(cloudflare:|\.\/(build|vendor)\/)/.test(specifier)) {
				const source = 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } ' +
					'export class WorkerEntrypoint {} export const connect = null, PHP_ENGINE = "test", ENGINE_RECYCLE_MIB = 100; export default null;';
				return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
			}
			return next(specifier, context);
		},
		load(url, context, next) {
			const mod = next(url, url === entry || url === new URL('./sql-import.js', entry).href ? { ...context, format: 'module' } : context);
			if (url !== entry) return mod;
			const source = Buffer.from(mod.source).toString().replace('#engine;', '#engine; inspect() { return this.#engine; }');
			return { ...mod, source };
		},
	});
	try {
		const { PhpRuntime } = await import(entry);
		async function construct(storage) {
			let ready;
			const obj = new PhpRuntime({ storage, blockConcurrencyWhile(fn) { ready = fn(); } }, { DB_IN_DO: 'on', REQUEST_FRAMES: 'on' });
			assert.ok(ready);
			await ready;
			return obj.inspect();
		}
		const fixture = () => {
			const { db, storage } = fakeSql();
			return Object.assign(storage, { sql: db });
		};
		const a = fixture();
		a.sql.exec('CREATE TABLE sample(id INTEGER PRIMARY KEY, v TEXT)');
		const old = await construct(a);
		const ctx = old.objectRequestContext;
		const log = old.undo();
		log.arm(a.sql, 'unfinished');
		const sql = "INSERT INTO sample VALUES(1,'partial')";
		log.statement(a.sql, a, sql, () => {
			a.sql.exec(sql);
			log.afterStatement(a.sql, sql, 1);
			return { reply: { ok: true, changes: 1 }, rowsWritten: 1 };
		}, []);
		assert.equal(log.frameOpen(), true);
		ctx.oc.objectCache.set('sample', 'partial');
		ctx.phpPending = 7;
		ctx.dbState.undoFailOn = true;
		ctx.dbState.shapeTables = new Map();
		ctx.dbState.sqlStorage = a;
		ctx.dbState.sqlDb = a.sql;
		ctx.fault.sqlFailAt = 'fake';
		old.purge.gatewayPurger = {};
		old.runtimeAlarmContext.rt.bootPromise = Promise.resolve('old');
		const oldRt = old.runtimeAlarmContext.rt;
		const memory = new WebAssembly.Memory({ initial: 1 });
		const offer = { on: true, current: false, guarded: true, inFlight: 0 };
		oldRt.lastBootedPhp = {};
		oldRt.memOf.set(oldRt.lastBootedPhp, memory);
		assert.equal(oldRt.spare.offer(memory, { ...offer, inFlight: 1 }), 'in-flight');
		const peer = await construct(fixture());
		assert.equal(peer.runtimeAlarmContext.rt.spare.take(), null);
		oldRt.lastBootedPhp = null;
		assert.equal(oldRt.spare.offer(memory, offer), 'kept');
		assert.equal(old.undo(), log);
		assert.equal(old.undo().frameOpen(), true);
		assert.equal(a.sql.exec('SELECT v FROM sample').one().v, 'partial');
		const rebuilt = await construct(a);
		assert.equal(rebuilt.runtimeAlarmContext.rt.spare.take(), memory);
		assert.equal(peer.runtimeAlarmContext.rt.spare.take(), null);
		assert.equal(a.sql.exec('SELECT count(*) AS n FROM sample').one().n, 0);
		for (const current of [peer, rebuilt]) {
			const live = current.objectRequestContext;
			const rt = current.runtimeAlarmContext.rt;
			assert.notEqual(rt, oldRt);
			assert.equal(rt.lastBootedPhp, null);
			assert.equal(rt.memoryPool, oldRt.memoryPool);
			assert.equal(rt.gateClock, oldRt.gateClock);
			assert.equal(rt.memOf, oldRt.memOf);
			assert.notEqual(rt.retirer, oldRt.retirer);
			for (const key of ['oc', 'fault', 'turnstileSlot', 'phpLock', 'mailState', 'dbState', 'packs', 'r2State', 'evictDrain']) {
				assert.notEqual(live[key], ctx[key], key);
			}
			assert.equal(live.dbState, current.runtimeAlarmContext.dbState);
			assert.equal(current.undo(), live.dbState.undoLog);
			assert.notEqual(current.undo(), log);
			assert.equal(current.undo().stranded(), false);
			assert.equal(current.undo().frameOpen(), false);
			assert.deepEqual({ ...live.dbState, undoLog: null }, createDbState());
			assert.deepEqual(live.fault, createFaultState());
			assert.equal(live.oc.objectCache.size, 0);
			assert.equal(live.phpPending, 0);
			assert.equal(live.runEpoch, 0);
			assert.equal(current.runtimeAlarmContext.rt.bootPromise, undefined);
			assert.equal(current.purge.gatewayPurger, null);
		}
	} finally { hook.deregister(); }
});

// #5090: the word "returning" in a value, a comment or a quoted name is not a RETURNING clause.
function wordSite() {
	const { db, storage, raw } = fakeSql();
	raw.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT, "returning" TEXT)');
	raw.exec("INSERT INTO t (id, a) VALUES (1, 'x'), (2, 'y'), (3, 'z')");
	const dbState = createDbState(); dbState.sqlStorage = storage; dbState.undoLog = createUndoLog({ frames: true, stats: {}, objectCacheDrop() {}, dropOptionsCache() {}, log() {} });
	const fault = createFaultState(); const stats = newStats();
	const run = (sql) => sqlStatement(db, { sql }, dbState, fault, stats, () => {});
	return { run, db, storage, raw, undo: dbState.undoLog };
}
const WORDS = {
	'a value': (w) => `'I am ${w} this'`,
	'a value with a doubled quote': (w) => `'it''s ${w}'`,
	'a value after a blob': (w) => `x'00ff' || ' ${w}'`,
	'a comment': (w) => `'v' /* ${w} */`,
	'a line comment': (w) => `'v' -- ${w}\n`,
};

for (const [where, value] of Object.entries(WORDS)) {
	test(`#5090: the word in ${where}: insert, update, replace and delete answer their rows and insert id`, () => {
		const { run, undo, db, storage } = wordSite();
		const v = value('returning');
		const all = () => [...db.exec('SELECT id, a FROM t ORDER BY id').raw()];
		const before = all();
		undo.arm(db, 'req-5090', storage);
		for (const [sql, changes, id] of [
			[`INSERT INTO t (a) VALUES (${v})`, 1, 4],
			[`UPDATE t SET a = ${v} WHERE id = 1`, 1, 0],
			[`REPLACE INTO t (id, a) VALUES (9, ${v})`, 1, 9],
			[`DELETE FROM t WHERE id = 2 AND ${v} IS NOT NULL`, 1, 0],
		]) {
			const r = run(sql);
			assert.deepEqual([r.ok, r.changes, r.last_row_id, r.rows], [true, changes, id, []], sql);
		}
		// The four writes are in the request frame: its rollback gives the first rows back.
		assert.notDeepEqual(all(), before);
		undo.rollbackFrame(db, storage);
		assert.deepEqual(all(), before);
	});
}

test('#5090: the word in a quoted column name answers rows and the insert id', () => {
	const { run } = wordSite();
	for (const name of ['"returning"', '`returning`', '[returning]']) {
		const r = run(`INSERT INTO t (${name}) VALUES ('1')`);
		assert.deepEqual([r.changes, r.last_row_id > 3], [1, true], name);
		assert.equal(run(`UPDATE t SET ${name} = '2' WHERE id = ${r.last_row_id}`).changes, 1, name);
		assert.equal(run(`DELETE FROM t WHERE ${name} = '2'`).changes, 1, name);
	}
});

test('#5090: a SELECT of the word opens no frame, and a real RETURNING clause answers its rows as before', () => {
	const { run } = wordSite();
	assert.equal(mayWrite("SELECT 'returning'"), false);
	for (const sql of ["INSERT INTO t (a) VALUES ('n') RETURNING a", "UPDATE t SET a = 'n' WHERE id = 1 returning a", "DELETE FROM t WHERE id = 4 RETURNING a", "REPLACE INTO t (id, a) VALUES (8, 'n')RETURNING a"]) {
		const r = run(sql);
		assert.deepEqual([r.ok, r.columns, r.rows, r.changes, r.last_row_id], [true, ['a'], [['n']], 0, 0], sql);
		assert.equal(mayWrite(sql), true);
	}
});

test('#5090: the verb behind WITH and behind a comment decides', () => {
	const { run } = wordSite();
	const ins = run("WITH c(v) AS (SELECT 'w') INSERT INTO t (a) SELECT v FROM c");
	assert.deepEqual([ins.changes, ins.last_row_id], [1, 4]);
	assert.equal(run('WITH c AS (SELECT 4 AS i) DELETE FROM t WHERE id IN (SELECT i FROM c)').changes, 1);
	assert.deepEqual(run('WITH c AS (SELECT 1 AS i) SELECT i FROM c').rows, [[1]]);
	assert.deepEqual(run('/* note */ -- more\n (SELECT 1) ').ok, false);
	assert.deepEqual(run('/* note */ SELECT 2').rows, [[2]]);
});

test('#5090: a 1 MB value costs one pass, and an open quote or comment ends the scan', () => {
	const big = `INSERT INTO t (a) VALUES ('${"returning ''".repeat(90000)}')`;
	const t = process.hrtime.bigint();
	assert.deepEqual(statementKind(big), { rows: false, insert: true, returning: false });
	assert.ok(Number(process.hrtime.bigint() - t) < 1e9);
	for (const open of ["DELETE FROM t WHERE a = 'returning", 'DELETE FROM t /* returning', 'DELETE FROM t -- returning']) assert.equal(statementKind(open).rows, false, open);
});

test('#5090: on the D1 binding, a write with the word runs as a write and answers its insert id', async () => {
	const ran = [];
	const stmt = { bind: () => stmt, run: async () => { ran.push('run'); return { meta: { changes: 1, last_row_id: 7 } }; }, raw: async () => { ran.push('raw'); return [['a']]; } };
	const state = { runEpoch: 0, stats: newStats(), ENV: { DB: { prepare: () => stmt } }, phpLock: { progress() {} }, mailState: {}, dbState: {}, noteFailure() {} };
	const send = async (sql) => JSON.parse(await routePhpMessage(state, JSON.stringify({ sql }), 0));
	const write = await send("INSERT INTO t (a) VALUES ('I am returning this')");
	assert.deepEqual([write.changes, write.last_row_id, ran], [1, 7, ['run']]);
	await send("INSERT INTO t (a) VALUES ('x') RETURNING a");
	assert.deepEqual(ran, ['run', 'raw']);
});

// #5156: TEXT that is not valid UTF-8. The bytes: a bad byte, a cut multi-byte character, a bad byte beside a NUL,
// a surrogate, a byte order mark before a bad byte; and a U+FFFD that is stored as such.
const BAD_TEXT = ['C328', '41ED', 'E282', 'C300', '00C3', 'FF', 'EDA080', 'EFBBBFC328', 'EFBFBD', 'EFBFBD41C3', '41'];
const stored = (d, sql) => d.raw.prepare(sql).all().map((r) => Object.values(r).join(' '));
function load(text) {
	const dst = fakeSql();
	importInto(dst.db, dst.storage, text, false, false);
	return dst;
}

test('#5156 a TEXT value that is not UTF-8 keeps its bytes and its type, from both stores', async () => {
	for (const from of [null, 'd1']) {
		const src = fakeSql();
		src.raw.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT, n NUMERIC, b BLOB, u TEXT COLLATE NOCASE UNIQUE)');
		BAD_TEXT.forEach((h, i) => src.raw.exec(`INSERT INTO t VALUES (${i + 1}, CAST(x'${h}' AS TEXT), CAST(x'${h}' AS TEXT), CAST(x'${h}' AS TEXT), CAST(x'${h}' AS TEXT))`));
		src.raw.exec("INSERT INTO t VALUES (100, x'C328', 7, x'00FF', NULL)"); // a BLOB and a number in the same columns
		const text = await dumpText(src, from);
		const q = 'SELECT id, typeof(a), hex(a), typeof(n), hex(n), typeof(b), hex(b), typeof(u), hex(u) FROM t ORDER BY id';
		assert.deepEqual(stored(load(text), q), stored(src, q), `from ${from}`);
		const sent = text.split('\n').filter((l) => l.startsWith('{"sql":"INSERT'));
		assert.ok(sent[0].includes('CAST(? AS TEXT)'));
		for (const h of ['EFBFBD', '41']) assert.ok(!sent[BAD_TEXT.indexOf(h)].includes('CAST('), `${h} is UTF-8 and stays a string`);
	}
});

test('#5156 rows with the same lossy string and other bytes, in a table with no key, also on a later page', async () => {
	const src = fakeSql();
	src.raw.exec('CREATE TABLE t (other INTEGER, a TEXT)');
	const ins = src.raw.prepare('INSERT INTO t VALUES (?, CAST(? AS TEXT))');
	const bytes = [[0x41, 0xc3], [0x41, 0xc2], [0x41, 0xe2], [0x41, 0xef, 0xbf, 0xbd]];
	for (let i = 0; i < 1100; i++) ins.run(i < 600 ? 1 : i, i % 3 ? new Uint8Array(bytes[i % 4]) : new Uint8Array([0x41]));
	const q = 'SELECT other, typeof(a), hex(a) FROM t ORDER BY 1, 2, 3';
	assert.deepEqual(stored(load(await dumpText(src)), q), stored(src, q));
});

test('#5156 the second read is checked: a passing difference is read again, a lasting one stops the export', async () => {
	const make = () => {
		const src = fakeSql();
		src.raw.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT)');
		src.raw.exec("INSERT INTO t VALUES (1, CAST(x'41C3' AS TEXT)), (2, CAST(x'42C3' AS TEXT))");
		return src;
	};
	// Changes the rows of the reads that ask for bytes, the first `times` of them.
	const lying = (change, times) => {
		const src = make();
		const exec = src.db.exec;
		let reads = 0;
		src.db.exec = (sql, ...p) => {
			const c = exec(sql, ...p);
			if (!sql.includes('AS BLOB)') || reads++ >= times) return c;
			const rows = change([...c.raw()]);
			return { ...c, raw: () => rows[Symbol.iterator]() };
		};
		return src;
	};
	const cases = {
		'another order': (rows) => rows.reverse(),
		'other bytes': (rows) => [[rows[0][0], new Uint8Array([0x41, 0x41])], rows[1]],
		'a row less': (rows) => rows.slice(1),
		'no longer a text': (rows) => [[rows[0][0], null], rows[1]],
	};
	const q = 'SELECT id, hex(a) FROM t';
	for (const [name, change] of Object.entries(cases)) {
		const once = lying(change, 1);
		assert.deepEqual(stored(load(await dumpText(once)), q), stored(once, q), `${name}, once`);
		const text = await dumpText(lying(change, 9));
		const last = JSON.parse(text.trimEnd().split('\n').at(-1));
		assert.match(last.error, /^table t, column (id|a): /, name);
		assert.ok(!text.includes('INSERT INTO'), `${name}: no row goes out`);
	}
});

test('#5156 the second read takes groups of rows with a byte limit, not the whole page', async () => {
	const src = fakeSql();
	src.raw.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT)');
	const ins = src.raw.prepare("INSERT INTO t VALUES (?, CAST(? AS TEXT))");
	const long = 'x'.repeat(300000);
	// Rows 1 to 10 are long and bad, row 400 is short and bad; the others are good.
	for (let i = 1; i <= 500; i++) ins.run(i, new TextEncoder().encode(i <= 10 ? long : 'good'));
	src.raw.exec("UPDATE t SET a = CAST(CAST(a AS BLOB) || x'C3' AS TEXT) WHERE id <= 10 OR id = 400");
	const exec = src.db.exec;
	const again = [];
	src.db.exec = (sql, ...p) => {
		if (sql.includes('AS BLOB)')) again.push(p);
		return exec(sql, ...p);
	};
	const q = 'SELECT id, hex(a) FROM t ORDER BY id';
	assert.deepEqual(stored(load(await dumpText(src)), q), stored(src, q));
	// [rows, offset]: three long rows are under the limit of 1 MiB, four are not. The short rows from row 11 go with row 10
	// to row 400 in one read; no row after the last such row is read again.
	assert.deepEqual(again, [[3, 0], [3, 3], [3, 6], [391, 9]]);
});

test('#5156 rows that change between the reads: the message says to run the export again', async () => {
	const src = fakeSql();
	src.raw.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT)');
	src.raw.exec("INSERT INTO t VALUES (1, CAST(x'41C3' AS TEXT))");
	const exec = src.db.exec;
	let n = 0;
	src.db.exec = (sql, ...p) => {
		if (sql.includes('AS BLOB)')) src.raw.exec(`UPDATE t SET a = CAST(x'4${++n + 1}C3' AS TEXT)`);
		return exec(sql, ...p);
	};
	const last = JSON.parse((await dumpText(src)).trimEnd().split('\n').at(-1));
	assert.equal(last.error, 'table t, column a: its rows changed while the export read them; run the export again');
});

test('#5147 a table with a generated column dumps and restores, from both stores', async () => {
	for (const from of ['do', 'd1']) {
		const src = fakeSql();
		src.raw.exec(`CREATE TABLE g (a INTEGER, "true" TEXT, s INTEGER GENERATED ALWAYS AS (a * 2) STORED, v TEXT AS ("true" || '!') VIRTUAL, z);
			CREATE UNIQUE INDEX g_s ON g (s);
			INSERT INTO g (a, "true", z) VALUES (1, 'one', x'00ff'), (2, CAST(x'41C3' AS TEXT), NULL),
				(3, CAST(x'410042' AS TEXT), NULL), (4, CAST(x'C3280041' AS TEXT), x'00');`);
		src.raw.exec('CREATE TABLE e (a INTEGER, s INTEGER AS (a) STORED)');
		const text = await dumpText(src, from);
		const inserts = text.split('\n').filter((l) => l.includes('INSERT INTO'));
		assert.equal(inserts.length, 4);
		// Rows 2 and 4 hold bytes that are not UTF-8: the second read takes them without the generated columns (#5156).
		assert.deepEqual(inserts.map((l) => l.includes('CAST(? AS TEXT)')), [false, true, false, true], from);
		assert.ok(inserts.every((l) => JSON.parse(l).sql.startsWith('INSERT INTO "g" ("a", "true", "z") VALUES')), from);
		const q = 'SELECT a, hex("true"), typeof("true"), s, hex(v), hex(z) FROM g ORDER BY a';
		const got = load(text);
		assert.deepEqual(stored(got, q), stored(src, q), from);
		assert.deepEqual(stored(got, 'SELECT COUNT(*) FROM e'), ['0'], from);
	}
});

test('#5156 a definition with bytes that are not UTF-8 stops the export, and a stored U+FFFD does not', async () => {
	const src = fakeSql();
	src.raw.exec("CREATE TABLE t (a TEXT DEFAULT '�')");
	assert.ok(!(await dumpText(src)).includes('"error"'));
	const exec = src.db.exec;
	// node:sqlite does not let a test write such bytes into sqlite_master, so the read of the bytes answers them.
	src.db.exec = (sql, ...p) => {
		const c = exec(sql, ...p);
		if (!sql.startsWith('SELECT CAST(type AS BLOB)')) return c;
		const rows = [...c.raw()].map((r) => [r[0], r[1], new Uint8Array([...r[2], 0xc3]), r[3]]);
		return { ...c, raw: () => rows[Symbol.iterator]() };
	};
	const last = JSON.parse((await dumpText(src)).trimEnd().split('\n').at(-1));
	assert.match(last.error, /^table t: its name or its definition holds bytes that are not valid UTF-8/);
});
