// node --test runtime/tests/driver-temp-table.test.mjs  (pagefeather#5165; needs the driver checkout build.sh fetches
// and class-wpdb.php: WPDB=/path, else runtime/build/wordpress).
// A copy of the pinned driver is patched with php/driver-patches/00030-temp-table.py, as build.sh does. driver-temp-table.php runs
// $wpdb and php/real-transactions.php on it through D1_PDO; this process answers each message with
// index/php-message.mjs on node:sqlite. node:sqlite
// accepts temporary tables, which the object's SQLite does not: so a CREATE that gets through shows here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createDbState, createFaultState } from '../index/db-bridge.mjs';
import { routePhpMessage } from '../index/php-message.mjs';
import { createUndoLog } from '../undo-log.mjs';
import { patchFile } from './driver-patches.mjs';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const plugin = here('../build/cache/sqlite-database-integration/packages/plugin-sqlite-database-integration');
const wpdb = process.env.WPDB || here('../build/wordpress/wp-includes/class-wpdb.php');
const missing = [plugin, wpdb].filter((p) => !existsSync(p));
if (missing.length && process.env.REQUIRE_REAL_WPDB === '1') throw new Error('not there: ' + missing.join(', '));
const skip = missing.length ? 'no driver checkout or class-wpdb.php (run build.sh, or set WPDB)' : false;
const driverFile = 'plugins/sqlite-database-integration/wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php';

// A database with the object's sql.exec and storage shapes: a transaction opens at the first write and ends at sync().
function openObject() {
	const d = new DatabaseSync(':memory:', { limits: { sqlLength: 100000 } }); // the object refuses a longer statement
	const exec = (sql, ...params) => {
		if (!/^\s*(SELECT|PRAGMA)\b/i.test(sql) && !d.isTransaction) d.exec('BEGIN');
		const st = d.prepare(sql);
		const cols = st.columns().map((c) => c.name);
		let rows = [];
		let changes = 0;
		if (cols.length) { st.setReturnArrays(true); rows = st.all(...params); } else changes = Number(st.run(...params).changes);
		return { columnNames: cols, rowsRead: rows.length, rowsWritten: changes, raw: () => rows[Symbol.iterator](), toArray: () => rows.map((r) => Object.fromEntries(cols.map((c, i) => [c, r[i]]))), one: () => Object.fromEntries(cols.map((c, i) => [c, rows[0][i]])) };
	};
	const storage = {
		async sync() { if (d.isTransaction) d.exec('COMMIT'); },
		transactionSync(fn) {
			if (!d.isTransaction) d.exec('BEGIN');
			d.exec('SAVEPOINT ts');
			try { const r = fn(); d.exec('RELEASE ts'); return r; } catch (e) { d.exec('ROLLBACK TO ts'); d.exec('RELEASE ts'); throw e; }
		},
	};
	return { d, db: { exec, databaseSize: 4096 }, storage };
}

// index/php-message.mjs with the real undo log, which holds the transaction of real-transactions.php.
function workerState(o, frames) {
	const stats = { calls: 0, ms: 0, log: [], rowsRead: 0, rowsWritten: 0, dbTables: {} };
	const dbState = createDbState();
	const undoLog = createUndoLog({ stats, frames });
	Object.assign(dbState, { sqlDb: o.db, sqlStorage: o.storage, undoLog });
	return { runEpoch: 0, dbState, undo: () => undoLog, fault: createFaultState(), stats, ENV: {}, phpLock: { progress() {} }, mailState: {}, noteFailure() {} };
}

const patch = (file) => spawnSync('python3', ['-I', patchFile('temp-table'), file], { encoding: 'utf8' }).status;

// Each table of the database, temporary ones too, with its schema text and its rows: the catalog is among them.
function snapshot(d) {
	const out = [];
	for (const master of ['sqlite_master', 'sqlite_temp_master']) {
		for (const t of d.prepare(`SELECT type, name, sql FROM ${master} ORDER BY type, name`).all()) {
			out.push([master, t.type, t.name, t.sql, t.type === 'table' ? d.prepare(`SELECT * FROM "${t.name}"`).all().map((r) => JSON.stringify(r)) : []]);
		}
	}
	return JSON.stringify(out);
}

async function run(statements, direct, { frames = false } = {}) {
	const content = mkdtempSync(join(tmpdir(), 'temp-table-'));
	try {
		// cp -RL as build.sh does: wp-includes/database is a link.
		mkdirSync(join(content, 'plugins'));
		assert.equal(spawnSync('cp', ['-RL', plugin, join(content, 'plugins/sqlite-database-integration')]).status, 0, 'cp -RL');
		assert.equal(patch(join(content, driverFile)), 0, 'the patch applies to the pinned driver');
		assert.notEqual(patch(join(content, driverFile)), 0, 'and stops when its text is not there (a second run)');

		const db = openObject();
		const state = workerState(db, frames);
		const php = spawn('php', [here('./driver-temp-table.php'), content, wpdb, JSON.stringify(statements), JSON.stringify(direct)], { stdio: ['pipe', 'pipe', 'pipe'] });
		let err = '';
		php.stderr.on('data', (c) => { err += c; });
		const closed = new Promise((resolve) => php.on('close', resolve));
		const results = [];
		let messages = [];
		for await (const line of createInterface({ input: php.stdout })) {
			if (line.startsWith('@call ')) {
				const raw = line.slice(6);
				messages.push(JSON.parse(raw));
				php.stdin.write((await routePhpMessage(state, raw, 0)).replace(/\n/g, ' ') + '\n');
			} else if (line.startsWith('@result ')) {
				results.push({ ...JSON.parse(line.slice(8)), messages, db: snapshot(db.d) });
				messages = [];
				// #5219: as REQUEST_FRAMES=on, where a DDL is a commit point. The driver has made its own tables by now.
				if (frames && results.length === 1) state.undo().arm(db.db, 'req-1', db.storage);
			} else err += line + '\n';
		}
		assert.equal(await closed, 0, err);
		assert.equal(results.length, statements.length + direct.length, err);
		return results;
	} finally {
		rmSync(content, { recursive: true, force: true });
	}
}

const CLEAR = /Temporary tables are not supported on this database/;
// Nothing is sent that changes the database, and no failure is reported to the Worker (x-write-loss).
function nothingSent(r, sql) {
	assert.deepEqual(r.messages.filter((m) => m.report || !/^\s*(SELECT|PRAGMA)\b/i.test(m.sql || '')), [], sql);
}

const SETUP = ['CREATE TABLE x (id int, v int)', 'INSERT INTO x VALUES (1, 7)'];
const REFUSED = [
	'CREATE TEMPORARY TABLE u (id int, v int)',
	'create temporary table u (id int)',
	'CREATE TEMPORARY TABLE IF NOT EXISTS u (id int)',
	'CREATE TEMPORARY TABLE u LIKE x',
	'CREATE TEMPORARY TABLE u AS SELECT * FROM x',
	'CREATE TEMPORARY TABLE u SELECT * FROM x',
	'/* a comment */ CREATE TEMPORARY TABLE u (id int)',
	'CREATE /* a comment */ TEMPORARY TABLE u (id int)',
	'-- a comment\nCREATE TEMPORARY TABLE u (id int)',
	'CREATE /*!32312 TEMPORARY*/ TABLE u (id int)',
	'CREATE # a comment\nTEMPORARY TABLE u (id int)',
	'CREATE TEMPORARY TABLE x (id int)', // the name of a permanent table
];

test('build.sh runs the patch on the driver it ships', () => {
	assert.match(readFileSync(here('../build.sh'), 'utf8'), /^python3 php\/patch-temp-table\.py "\$wp\/wp-content\/plugins\/sqlite-database-integration\/wp-includes\/database\/sqlite\/class-wp-mysql-on-sqlite\.php"$/m);
});

test('$wpdb on b-dosql: CREATE TEMPORARY TABLE is refused before anything is written, and the page goes on', { skip, timeout: 120000 }, async () => {
	const after = ['INSERT INTO x VALUES (2, 8)', 'SELECT COUNT(*) AS n FROM x'];
	const r = await run([...SETUP, ...REFUSED, ...after], []);
	const before = r[SETUP.length - 1];
	REFUSED.forEach((sql, i) => {
		const got = r[SETUP.length + i];
		assert.equal(got.return, false, sql);
		assert.match(got.error, CLEAR, sql);
		assert.equal(got.db, before.db, sql + ': the catalog and the tables are as before');
		nothingSent(got, sql);
	});
	const insert = r[r.length - 2];
	assert.deepEqual([insert.return, insert.error], [1, '']);
	assert.deepEqual(r[r.length - 1].rows, [{ n: '2' }]);
});

test('$wpdb on b-dosql: DROP TEMPORARY TABLE never drops a permanent table of that name', { skip, timeout: 120000 }, async () => {
	const r = await run([...SETUP, 'DROP TEMPORARY TABLE IF EXISTS x', 'DROP TEMPORARY TABLE IF EXISTS never', 'DROP TEMPORARY TABLE x', 'SELECT * FROM x'], []);
	const before = r[SETUP.length - 1];
	const [ifExists, never, plain, read] = r.slice(SETUP.length);
	for (const [name, got] of [['IF EXISTS x', ifExists], ['IF EXISTS never', never], ['x', plain]]) {
		assert.equal(got.db, before.db, name);
		// Nothing reaches the object: a statement that did would be DDL there, a commit point of the request.
		nothingSent(got, name);
	}
	assert.deepEqual([ifExists.return, ifExists.error], [true, '']);
	assert.deepEqual([never.return, never.error], [true, '']);
	assert.equal(plain.return, false);
	assert.match(plain.error, /no such table: temp\.x/);
	assert.deepEqual(read.rows, [{ id: '1', v: '7' }]);
});

// pagefeather#5219: the driver keeps the case that the plugin wrote, and MySQL takes TABLES, RESTRICT and CASCADE.
const DROPS = [
	'drop temporary table if exists x',
	'DROP TEMPORARY TABLE If Exists x',
	'drop temporary table x',
	'Drop Temporary Table never',
	'DROP TEMPORARY TABLE IF EXISTS x RESTRICT',
	'drop temporary table if exists never cascade',
	'DROP TEMPORARY TABLE x CASCADE',
	'DROP TEMPORARY TABLES IF EXISTS x, never',
	'drop temporary tables if exists x restrict',
];

for (const frames of [false, true]) test(`$wpdb in a transaction: CREATE and DROP TEMPORARY TABLE commit nothing (frames ${frames ? 'on' : 'off'})`, { skip, timeout: 120000 }, async () => {
	const forms = [...REFUSED, 'DROP TEMPORARY TABLE IF EXISTS x', 'DROP TEMPORARY TABLE IF EXISTS never', 'drop /* c */ temporary table if exists never', 'DROP TEMPORARY TABLE never', ...DROPS];
	const count = 'SELECT COUNT(*) AS n FROM x WHERE id = 2';
	const statements = [...SETUP];
	const counts = []; // [the index of the count, the form, how the transaction ended, the rows that must be there]
	for (const form of forms) {
		for (const [end, n] of [['ROLLBACK', '0'], ['COMMIT', '1']]) {
			statements.push('DELETE FROM x WHERE id = 2', 'START TRANSACTION', 'INSERT INTO x VALUES (2, 8)', form, end, count);
			counts.push([statements.length - 1, form, end, n]);
		}
	}
	// The control: a DDL that MySQL commits for. It shows that the filter is on this chain.
	statements.push('DELETE FROM x WHERE id = 2', 'START TRANSACTION', 'INSERT INTO x VALUES (2, 8)', 'CREATE TABLE made (id int)', 'ROLLBACK', count);
	const r = await run(statements, [], { frames });
	for (const [at, form, end, n] of counts) assert.deepEqual(r[at].rows, [{ n }], form + ' then ' + end);
	assert.deepEqual(r[r.length - 1].rows, [{ n: '1' }], 'CREATE TABLE commits the transaction');
});

test('$wpdb on b-dosql: each form of DROP TEMPORARY TABLE is answered without the object, and reports no failure', { skip, timeout: 120000 }, async () => {
	const r = await run([...SETUP, ...DROPS], []);
	const before = r[SETUP.length - 1];
	DROPS.forEach((sql, i) => {
		const got = r[SETUP.length + i];
		assert.equal(got.db, before.db, sql);
		nothingSent(got, sql);
		if (/if exists/i.test(sql)) assert.deepEqual([got.return, got.error], [true, ''], sql);
		else assert.match(got.error, /no such table: temp\./, sql);
	});
});

test('$wpdb on b-dosql: DROP TABLE with RESTRICT, CASCADE or TABLES drops the permanent table', { skip, timeout: 120000 }, async () => {
	const forms = ['DROP TABLE IF EXISTS never RESTRICT', 'drop table a restrict', 'DROP TABLE b CASCADE', 'DROP TABLES c, d'];
	const made = ['a', 'b', 'c', 'd'].map((t) => `CREATE TABLE ${t} (id int)`);
	const r = await run([...SETUP, ...made, ...forms, 'SHOW TABLES'], []);
	forms.forEach((sql, i) => assert.equal(r[SETUP.length + made.length + i].error, '', sql));
	assert.deepEqual(r.at(-1).rows.flatMap((row) => Object.values(row)), ['x']);
});

// pagefeather#5233: the driver reads a statement past its comments, so real-transactions.php has to.
const BEFORE = ['/* c */ ', '-- c\n', '#c\n', '  /* a */ -- b\n #c\n/* d */\t', '/*! */', '/*!40000 ', '/* DROP TABLE x */ ', '/* @MB@ */ '];
const closing = (before) => (before.startsWith('/*!4') ? ' */' : '');

test('$wpdb: a table change behind a comment commits the open transaction, and ROLLBACK after it does not fail', { skip, timeout: 120000 }, async () => {
	const changes = [
		['DROP TABLE t1'],
		['ALTER TABLE t1 CHANGE v w int'],
		['ALTER TABLE t1 DROP COLUMN v'],
		['DROP TABLE t1', 'CREATE TABLE t1 (other int)'],
		['CREATE TABLE made (id int)', 'DROP TABLE made'],
	];
	const statements = ['CREATE TABLE x (v int)', 'INSERT INTO x VALUES (7)'];
	const checks = [];
	for (const before of BEFORE) for (const change of changes) {
		statements.push('DROP TABLE IF EXISTS t1', 'CREATE TABLE t1 (id int, v int)', 'INSERT INTO t1 VALUES (1, 1)', 'UPDATE x SET v = 7', 'START TRANSACTION', 'UPDATE t1 SET v = 2', 'UPDATE x SET v = 9');
		for (const sql of change) statements.push(before + sql + closing(before));
		const from = statements.length;
		statements.push('ROLLBACK', 'SELECT v FROM x');
		checks.push([from, before + change.join('; ')]);
	}
	const r = await run(statements, []);
	for (const [at, name] of checks) {
		assert.equal(r[at].error, '', name);
		assert.deepEqual(r[at].messages.filter((m) => m.report), [], name);
		assert.deepEqual(r[at + 1].rows, [{ v: '9' }], name + ': committed, as MySQL');
	}
});

test('$wpdb: transaction statements with a comment before, inside or after them do what the driver does', { skip, timeout: 120000 }, async () => {
	const statements = ['CREATE TABLE x (v int)', 'INSERT INTO x VALUES (7)'];
	const checks = [];
	const add = (name, want, list) => {
		statements.push('UPDATE x SET v = 7', ...list, 'SELECT v FROM x');
		checks.push([statements.length - 1, name, want]);
	};
	const around = [...BEFORE.map((b) => (sql) => b + sql + closing(b)), (sql) => sql + ' /* c */', (sql) => sql + '; -- c', (sql) => sql + ' #c\n', (sql) => sql.replace(' ', ' /* c */ ')];
	for (const c of around) {
		add(c('START TRANSACTION') + ' and ROLLBACK', '7', [c('START TRANSACTION'), 'UPDATE x SET v = 9', c('ROLLBACK WORK')]);
		add(c('BEGIN WORK') + ' and ROLLBACK', '7', [c('BEGIN WORK'), 'UPDATE x SET v = 9', 'ROLLBACK']);
		add(c('COMMIT WORK'), '9', ['START TRANSACTION', 'UPDATE x SET v = 9', c('COMMIT WORK'), 'ROLLBACK']);
		add(c('SAVEPOINT a'), '8', ['START TRANSACTION', 'UPDATE x SET v = 8', c('SAVEPOINT a'), 'UPDATE x SET v = 9', c('ROLLBACK TO SAVEPOINT a'), c('RELEASE SAVEPOINT a'), 'COMMIT']);
	}
	const r = await run(statements, []);
	for (const [at, name, want] of checks) assert.deepEqual(r[at].rows, [{ v: want }], name);
});

test('$wpdb: a table change that the driver does not run commits nothing', { skip, timeout: 120000 }, async () => {
	const none = [
		'/* DROP TABLE x */ SELECT 1',
		'/* never closed DROP TABLE x',
		'--DROP TABLE x',
		'/*!99999 DROP TABLE x */',
		'-- DROP TABLE x',
		'CREATE /* @MB@ */ TEMPORARY TABLE u (id int)',
		'DROP -- c\n /*!32312 TEMPORARY*/ TABLE IF EXISTS never',
	];
	const statements = ['CREATE TABLE x (v int)', 'INSERT INTO x VALUES (7)'];
	const checks = [];
	for (const sql of none) {
		statements.push('UPDATE x SET v = 7', 'START TRANSACTION', 'UPDATE x SET v = 9', sql, 'ROLLBACK', 'SELECT v FROM x');
		checks.push([statements.length - 1, sql]);
	}
	const r = await run(statements, []);
	for (const [at, name] of checks) assert.deepEqual(r[at].rows, [{ v: '7' }], name);
});

test('D1_PDO refuses a temporary table that did not pass the driver, and sends nothing', { skip, timeout: 120000 }, async () => {
	const refused = [
		'CREATE TEMPORARY TABLE u (id int)',
		'  create temp table u (id int)',
		'/* a */ -- b\n CREATE /* c */ TEMPORARY /* d */ TABLE u (id int)',
	];
	const sent = ['CREATE TABLE temporary_table (id int)', "CREATE TABLE y (v text DEFAULT 'CREATE TEMPORARY TABLE z')"];
	// The first statement takes the messages of the connection, so each one after it has its own only.
	const r = (await run(['SELECT 1'], [...refused, ...sent])).slice(1);
	refused.forEach((sql, i) => {
		assert.match(r[i].error, CLEAR, sql);
		assert.deepEqual(r[i].messages, [], sql);
	});
	sent.forEach((sql, i) => assert.equal(r[refused.length + i].error, '', sql));
});
