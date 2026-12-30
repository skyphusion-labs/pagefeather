// node --test runtime/tests/driver-temp-table.test.mjs  (pagefeather#5165; needs the driver checkout build.sh fetches
// and class-wpdb.php: WPDB=/path, else runtime/build/wordpress).
// A copy of the pinned driver is patched with php/patch-temp-table.py, as build.sh does. driver-temp-table.php runs
// $wpdb on it through D1_PDO; this process runs each statement with index/db-bridge.mjs on node:sqlite. node:sqlite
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
import { createDbState, createFaultState, sqlStatement } from '../index/db-bridge.mjs';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const plugin = here('../build/cache/sqlite-database-integration/packages/plugin-sqlite-database-integration');
const wpdb = process.env.WPDB || here('../build/wordpress/wp-includes/class-wpdb.php');
const missing = [plugin, wpdb].filter((p) => !existsSync(p));
if (missing.length && process.env.REQUIRE_REAL_WPDB === '1') throw new Error('not there: ' + missing.join(', '));
const skip = missing.length ? 'no driver checkout or class-wpdb.php (run build.sh, or set WPDB)' : false;
const driverFile = 'plugins/sqlite-database-integration/wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php';

// The Durable Object's ctx.storage.sql shape, as tests/db-bridge.test.mjs has it.
// The Durable Object's limits, so a statement it refuses is refused here too.
const LIMITS = { sqlLength: 100000, variableNumber: 100, exprDepth: 100 };
function objectSql() {
	const d = new DatabaseSync(':memory:', { limits: LIMITS });
	assert.throws(() => d.prepare('SELECT ' + '1'.repeat(LIMITS.sqlLength)), /too big/, 'the limits are set');
	const exec = (sql, ...params) => {
		const st = d.prepare(sql);
		const cols = st.columns().map((c) => c.name);
		let rows = [];
		let changes = 0;
		if (cols.length) { st.setReturnArrays(true); rows = st.all(...params); } else changes = Number(st.run(...params).changes);
		return { columnNames: cols, rowsRead: rows.length, rowsWritten: changes, raw: () => rows[Symbol.iterator](), toArray: () => rows.map((r) => Object.fromEntries(cols.map((c, i) => [c, r[i]]))), one: () => Object.fromEntries(cols.map((c, i) => [c, rows[0][i]])) };
	};
	return { d, exec, databaseSize: 4096 };
}

function patch(file) {
	return spawnSync('python3', ['-I', here('../php/patch-temp-table.py'), file], { encoding: 'utf8' }).status;
}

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

async function run(statements, direct) {
	const content = mkdtempSync(join(tmpdir(), 'temp-table-'));
	try {
		// cp -RL as build.sh does: wp-includes/database is a link.
		mkdirSync(join(content, 'plugins'));
		assert.equal(spawnSync('cp', ['-RL', plugin, join(content, 'plugins/sqlite-database-integration')]).status, 0, 'cp -RL');
		assert.equal(patch(join(content, driverFile)), 0, 'the patch applies to the pinned driver');
		assert.notEqual(patch(join(content, driverFile)), 0, 'and stops when its text is not there (a second run)');

		const db = objectSql();
		const dbState = createDbState();
		const fault = createFaultState();
		const stats = { calls: 0, ms: 0, log: [], rowsRead: 0, rowsWritten: 0, dbTables: {} };
		const php = spawn('php', [here('./driver-temp-table.php'), content, wpdb, JSON.stringify(statements), JSON.stringify(direct)], { stdio: ['pipe', 'pipe', 'pipe'] });
		let err = '';
		php.stderr.on('data', (c) => { err += c; });
		const closed = new Promise((resolve) => php.on('close', resolve));
		const results = [];
		let messages = [];
		for await (const line of createInterface({ input: php.stdout })) {
			if (line.startsWith('@call ')) {
				const m = JSON.parse(line.slice(6));
				messages.push(m);
				const reply = m.sql !== undefined && !m.report ? sqlStatement(db, m, dbState, fault, stats, () => {}) : {};
				php.stdin.write(JSON.stringify(reply) + '\n');
			} else if (line.startsWith('@result ')) {
				results.push({ ...JSON.parse(line.slice(8)), messages, db: snapshot(db.d) });
				messages = [];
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
	for (const [name, got] of [['IF EXISTS x', ifExists], ['IF EXISTS never', never], ['x', plain]]) assert.equal(got.db, before.db, name);
	assert.deepEqual([ifExists.return, ifExists.error], [true, '']);
	assert.deepEqual([never.return, never.error], [true, '']);
	assert.equal(plain.return, false);
	assert.deepEqual(read.rows, [{ id: '1', v: '7' }]);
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
