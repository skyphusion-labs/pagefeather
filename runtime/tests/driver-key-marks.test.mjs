// node --test runtime/tests/driver-key-marks.test.mjs  (pagefeather#5263; needs the driver checkout build.sh fetches)
// A copy of the pinned driver gets every driver patch that build.sh applies, in that order. A second copy gets all of
// them but patch-key-marks.py. driver-rebuild-list.php runs the statements on D1_PDO; this process answers each message
// with index/php-message.mjs on node:sqlite, with rebuilds as one list and one statement at a time. The expected
// answers are those of MySQL 8.4.13.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createDbState, createFaultState, resettable } from '../index/db-bridge.mjs';
import { routePhpMessage } from '../index/php-message.mjs';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const plugin = here('../build/cache/sqlite-database-integration/packages/plugin-sqlite-database-integration');
const skip = existsSync(plugin) ? false : 'no driver checkout (run build.sh)';
if (skip && process.env.REQUIRE_REAL_DRIVER === '1') throw new Error('not there: ' + plugin);
const engineFile = 'wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php';
const patches = [...readFileSync(here('../build.sh'), 'utf8').matchAll(/^python3 php\/(patch-[\w-]+\.py) "[^"]*\/class-wp-mysql-on-sqlite\.php"$/gm)].map((m) => m[1]);

let work;
const drivers = {};
before(() => {
	if (skip) return;
	work = mkdtempSync(join(tmpdir(), 'key-marks-'));
	for (const [name, list] of [['patched', patches], ['without', patches.filter((p) => p !== 'patch-key-marks.py' && p !== 'patch-drop-add.py')]] /* patch-drop-add.py needs its text */) {
		drivers[name] = join(work, name);
		mkdirSync(drivers[name]);
		assert.equal(spawnSync('cp', ['-RL', plugin + '/.', drivers[name]]).status, 0, 'cp -RL'); // as build.sh does
		for (const p of list) assert.equal(spawnSync('python3', ['-I', here('../php/' + p), join(drivers[name], engineFile)]).status, 0, p);
	}
});
after(() => { if (work) rmSync(work, { recursive: true, force: true }); });

// A database with the object's sql.exec and storage shapes. In list mode a transaction opens at the first write and ends
// at sync(). In plain mode each statement commits by itself, as on D1.
function openObject(each) {
	const d = new DatabaseSync(':memory:', { limits: { sqlLength: 100000 } });
	const commit = () => { if (d.isTransaction) d.exec('COMMIT'); };
	const exec = (sql, ...params) => {
		if (!each && !/^\s*(SELECT|PRAGMA)\b/i.test(sql) && !d.isTransaction) d.exec('BEGIN');
		const st = d.prepare(sql);
		const cols = st.columns().map((c) => c.name);
		let rows = [];
		let changes = 0;
		if (cols.length) { st.setReturnArrays(true); rows = st.all(...params); } else changes = Number(st.run(...params).changes);
		return { columnNames: cols, rowsRead: rows.length, rowsWritten: changes, raw: () => rows[Symbol.iterator](), toArray: () => rows.map((r) => Object.fromEntries(cols.map((c, i) => [c, r[i]]))), one: () => Object.fromEntries(cols.map((c, i) => [c, rows[0][i]])) };
	};
	const storage = {
		async sync() { commit(); },
		transactionSync(fn) {
			const own = each && !d.isTransaction;
			if (!d.isTransaction) d.exec('BEGIN');
			d.exec('SAVEPOINT ts');
			try { const r = fn(); d.exec('RELEASE ts'); return r; } catch (e) { d.exec('ROLLBACK TO ts'); d.exec('RELEASE ts'); throw e; } finally { if (own) commit(); }
		},
	};
	resettable(storage, () => assert.fail('the object was reset'));
	return { d, storage, db: { exec, databaseSize: 4096 } };
}

// The statements in one PHP run on o. One answer for each statement: its rows, or the error text.
async function run(mode, o, statements, driver = 'patched') {
	const dbState = createDbState();
	Object.assign(dbState, { sqlDb: o.db, sqlStorage: o.storage, undoLog: null });
	const state = { runEpoch: 0, dbState, undo: () => null, fault: createFaultState(), stats: { calls: 0, ms: 0, log: [], rowsRead: 0, rowsWritten: 0, dbTables: {} }, ENV: {}, phpLock: { progress() {} }, mailState: {}, noteFailure() {} };
	const php = spawn('php', [here('./driver-rebuild-list.php'), drivers[driver], mode, JSON.stringify(statements), ''], { stdio: ['pipe', 'pipe', 'pipe'] });
	let err = '';
	php.stderr.on('data', (c) => { err += c; });
	php.stdin.on('error', () => {});
	const closed = new Promise((resolve) => php.on('close', resolve));
	const results = [];
	for await (const line of createInterface({ input: php.stdout })) {
		if (line.startsWith('@result ')) results.push(JSON.parse(line.slice(8)));
		else if (line.startsWith('@call ')) php.stdin.write((await routePhpMessage(state, line.slice(6), 0)).replace(/\n/g, ' ') + '\n');
		else if (line !== '@ready') err += line + '\n';
	}
	assert.equal(await closed, 0, err);
	assert.doesNotMatch(err, /(Warning|Notice|Deprecated): /, 'PHP said nothing');
	assert.equal(results.length, statements.length, err);
	return results.map((r) => (r.ok ? r.rows : r.error));
}

const ok = (answers) => { for (const a of answers) assert.ok(Array.isArray(a), String(a)); };
const open = (mode) => openObject(mode === 'plain');
// Name, Null and Key of each column.
const marks = async (mode, o, table = 't') => (await run(mode, o, [`SHOW COLUMNS FROM ${table}`]))[0].map((r) => [r[0], r[2], r[3]]);

const TWO = 'CREATE TABLE t (a int NOT NULL, b int NOT NULL, u int, m int, PRIMARY KEY (a, b), UNIQUE KEY u (u), KEY m (m))';
const CHANGES = ['ALTER TABLE t MODIFY a bigint', 'ALTER TABLE t CHANGE u u2 bigint', 'ALTER TABLE t MODIFY m bigint'];
const MARKS = [['a', 'NO', 'PRI'], ['b', 'NO', 'PRI'], ['u2', 'YES', 'UNI'], ['m', 'YES', 'MUL']];

for (const mode of ['list', 'plain']) {
	test(`MODIFY and CHANGE keep the Key mark and the NOT NULL of a primary key (${mode})`, { skip }, async () => {
		const o = open(mode);
		ok(await run(mode, o, [TWO, 'INSERT INTO t VALUES (1, 1, 1, 1)', ...CHANGES]));
		assert.deepEqual(await marks(mode, o), MARKS);
		for (const row of ['(NULL, 2, 2, 2)', '(2, NULL, 2, 2)']) {
			const [answer] = await run(mode, o, [`INSERT INTO t VALUES ${row}`]);
			assert.match(String(answer), /NOT NULL|cannot be null/, row);
		}
	});

	test(`a one-column primary key does not become the row id after MODIFY (${mode})`, { skip }, async () => {
		const a = await run(mode, open(mode), ['CREATE TABLE t (a int NOT NULL, b int, PRIMARY KEY (a))', 'ALTER TABLE t MODIFY a bigint', 'INSERT INTO t VALUES (NULL, 1)']);
		ok(a.slice(0, 2));
		assert.match(String(a[2]), /NOT NULL|cannot be null/);
	});

	test(`DROP PRIMARY KEY with MODIFY leaves the column nullable, in either order (${mode})`, { skip }, async () => {
		for (const actions of ['MODIFY a bigint, DROP PRIMARY KEY', 'DROP PRIMARY KEY, MODIFY a bigint']) {
			const o = open(mode);
			ok(await run(mode, o, [TWO, `ALTER TABLE t ${actions}`]));
			assert.deepEqual((await marks(mode, o)).slice(0, 2), [['a', 'YES', ''], ['b', 'NO', '']], actions);
		}
	});

	test(`LAST_INSERT_ID() answers after CHANGE of the AUTO_INCREMENT column (${mode})`, { skip }, async () => {
		const a = await run(mode, open(mode), [
			'CREATE TABLE t (id bigint NOT NULL AUTO_INCREMENT, k varchar(50) NOT NULL, v int, PRIMARY KEY (id), UNIQUE KEY k (k))',
			'ALTER TABLE t CHANGE COLUMN id id bigint(20) NOT NULL AUTO_INCREMENT',
			"INSERT INTO t (k, v) VALUES ('a', 1)",
			'SELECT LAST_INSERT_ID()',
			"INSERT INTO t (k, v) VALUES ('a', 2) ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id), v = 9",
			'SELECT LAST_INSERT_ID(), v FROM t',
		]);
		ok(a);
		assert.deepEqual([Number(a[3][0][0]), a[5].map((r) => r.map(Number))], [1, [[1, 9]]]);
	});

	test(`a table with the empty mark: LAST_INSERT_ID() answers, and the next MODIFY repairs it (${mode})`, { skip }, async () => {
		const o = open(mode);
		ok(await run(mode, o, ['CREATE TABLE t (id int NOT NULL AUTO_INCREMENT, b int, PRIMARY KEY (id))', 'ALTER TABLE t MODIFY id int AUTO_INCREMENT'], 'without'));
		assert.deepEqual((await marks(mode, o))[0], ['id', 'YES', ''], 'the wrong row of the old driver');
		const a = await run(mode, o, ['INSERT INTO t (b) VALUES (1)', 'SELECT LAST_INSERT_ID()']);
		ok(a);
		assert.equal(Number(a[1][0][0]), 1);
		ok(await run(mode, o, ['ALTER TABLE t MODIFY b bigint']));
		assert.deepEqual((await marks(mode, o))[0], ['id', 'NO', 'PRI']);
	});

	test(`NULL for a primary key column that stays is refused with 1171 (${mode})`, { skip }, async () => {
		const o = open(mode);
		ok(await run(mode, o, [TWO, 'INSERT INTO t VALUES (1, 1, 1, 1)']));
		const before = await marks(mode, o);
		for (const actions of ['MODIFY a bigint NULL', 'MODIFY b bigint DEFAULT NULL', 'CHANGE a a2 bigint NULL', 'MODIFY m bigint, MODIFY a bigint NULL']) {
			const [answer] = await run(mode, o, [`ALTER TABLE t ${actions}`]);
			assert.match(String(answer), /1171 All parts of a PRIMARY KEY must be NOT NULL/, actions);
			assert.deepEqual(await marks(mode, o), before, actions);
		}
		ok(await run(mode, o, ['ALTER TABLE t MODIFY a bigint NULL, DROP PRIMARY KEY']));
		assert.deepEqual((await marks(mode, o))[0], ['a', 'YES', '']);
	});

	test(`a row with NULL in a nullable primary key column is refused before the first write (${mode})`, { skip }, async () => {
		const o = open(mode);
		ok(await run(mode, o, [
			'CREATE TABLE t (n int NOT NULL AUTO_INCREMENT, a int NOT NULL, c int, PRIMARY KEY (a), UNIQUE KEY n (n))',
			'ALTER TABLE t MODIFY a bigint',
			'INSERT INTO t (a, c) VALUES (NULL, 1)',
		], 'without'));
		const state = async () => [
			await run(mode, o, ['SHOW COLUMNS FROM t', 'SELECT * FROM t']),
			o.d.prepare("SELECT name, sql FROM sqlite_master WHERE tbl_name LIKE '%t' ORDER BY name").all(),
		];
		const before = await state();
		const change = 'ALTER TABLE t CHANGE c d bigint';
		const [answer] = await run(mode, o, [change]);
		assert.match(String(answer), /1138 Invalid use of NULL value: a row of table 't' has NULL in primary key column 'a'/);
		assert.deepEqual(await state(), before);
		ok(await run(mode, o, ['UPDATE t SET a = 5 WHERE a IS NULL', change]));
		assert.deepEqual((await marks(mode, o)).map((r) => r.slice(0, 2)), [['n', 'NO'], ['a', 'NO'], ['d', 'YES']]);
	});

	test(`DROP PRIMARY KEY is not refused for a row with NULL in the column (${mode})`, { skip }, async () => {
		const o = open(mode);
		ok(await run(mode, o, ['CREATE TABLE t (a int NOT NULL, c int, PRIMARY KEY (a))', 'ALTER TABLE t MODIFY a bigint', 'INSERT INTO t (a, c) VALUES (NULL, 1)'], 'without'));
		ok(await run(mode, o, ['ALTER TABLE t MODIFY c bigint, DROP PRIMARY KEY']));
		assert.deepEqual((await marks(mode, o))[0], ['a', 'YES', '']);
	});

	test(`a name in double quotes with ANSI_QUOTES counts as the column (${mode})`, { skip }, async () => {
		const a = await run(mode, open(mode), [
			'CREATE TABLE t (id int NOT NULL AUTO_INCREMENT, a int NOT NULL, PRIMARY KEY (id))',
			"SET SESSION sql_mode = 'ANSI_QUOTES'",
			'INSERT INTO t (a) VALUES (1)',
			'INSERT INTO t (a, "id") VALUES (3, 70), (4, 60)',
			'SELECT LAST_INSERT_ID()',
		]);
		ok(a.slice(0, 4));
		assert.match(String(a[4]), /LAST_INSERT_ID\(\) after a statement whose insert id is not certain/);
	});
}

test('the patch stops when its text is not there', () => {
	const dir = mkdtempSync(join(tmpdir(), 'key-marks-stop-'));
	try {
		writeFileSync(join(dir, 'class-wp-sqlite-information-schema-builder.php'), '<?php\n');
		const got = spawnSync('python3', ['-I', here('../php/patch-key-marks.py'), join(dir, 'engine.php')], { encoding: 'utf8' });
		assert.notEqual(got.status, 0);
		assert.match(got.stderr, /patch-key-marks: expected 1 of/);
		assert.equal(readFileSync(join(dir, 'class-wp-sqlite-information-schema-builder.php'), 'utf8'), '<?php\n');
	} finally { rmSync(dir, { recursive: true, force: true }); }
});
