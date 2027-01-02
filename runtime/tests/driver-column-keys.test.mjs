// node --test runtime/tests/driver-column-keys.test.mjs  (pagefeather#5243; needs the driver checkout build.sh fetches)
// A copy of the pinned driver gets every driver patch that build.sh applies, in that order. A second copy gets all of
// them but patch-column-keys.py. driver-rebuild-list.php runs the statements on D1_PDO; this process answers each
// message with index/php-message.mjs on node:sqlite, with rebuilds as one list and one statement at a time. The
// expected answers are those of MySQL 8.4.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
	work = mkdtempSync(join(tmpdir(), 'column-keys-'));
	// patch-charset.py, patch-unique-keys.py and patch-drop-add.py need the text of the patch that the control leaves out, so it leaves them out too.
	for (const [name, list] of [['patched', patches], ['without', patches.filter((p) => !['patch-column-keys.py', 'patch-charset.py', 'patch-unique-keys.py', 'patch-drop-add.py'].includes(p))]]) {
		drivers[name] = join(work, name);
		mkdirSync(drivers[name]);
		assert.equal(spawnSync('cp', ['-RL', plugin + '/.', drivers[name]]).status, 0, 'cp -RL'); // as build.sh does
		for (const p of list) assert.equal(spawnSync('python3', ['-I', here('../php/' + p), join(drivers[name], engineFile)]).status, 0, p);
	}
});
after(() => { if (work) rmSync(work, { recursive: true, force: true }); });

// A database with the object's sql.exec and storage shapes. In list mode a transaction opens at the first write and ends at
// sync(). In plain mode each statement commits by itself, as on D1: a held transaction would hide what a failed rebuild leaves.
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

// The statements in one PHP run, on a new database or on o. One answer for each statement: its rows, or the error text.
async function run(mode, statements, driver = 'patched', o = openObject(mode === 'plain'), log = '') {
	const dbState = createDbState();
	Object.assign(dbState, { sqlDb: o.db, sqlStorage: o.storage, undoLog: null });
	const state = { runEpoch: 0, dbState, undo: () => null, fault: createFaultState(), stats: { calls: 0, ms: 0, log: [], rowsRead: 0, rowsWritten: 0, dbTables: {} }, ENV: {}, phpLock: { progress() {} }, mailState: {}, noteFailure() {} };
	const env = { ...process.env, PF_TEST_ERROR_INFO: '1' };
	const php = spawn('php', [here('./driver-rebuild-list.php'), drivers[driver], mode, JSON.stringify(statements), log], { stdio: ['pipe', 'pipe', 'pipe'], env });
	let err = '';
	php.stderr.on('data', (c) => { err += c; });
	php.stdin.on('error', () => {});
	const closed = new Promise((resolve) => php.on('close', resolve));
	const results = [];
	run.sql = [];
	for await (const line of createInterface({ input: php.stdout })) {
		if (line.startsWith('@result ')) results.push(JSON.parse(line.slice(8)));
		else if (line.startsWith('@call ')) php.stdin.write((await routePhpMessage(state, line.slice(6), 0)).replace(/\n/g, ' ') + '\n');
		else if (line.startsWith('@sql ')) run.sql.push(JSON.parse(line.slice(5)));
		else if (line !== '@ready') err += line + '\n';
	}
	assert.equal(await closed, 0, err);
	assert.doesNotMatch(err, /(Warning|Notice|Deprecated): /, 'PHP said nothing');
	assert.equal(results.length, statements.length, err);
	run.info = results.map((r) => r.info);
	return results.map((r) => (r.ok ? r.rows : r.error));
}

// A database with rows that the driver without this patch made, in an own PHP run.
async function seeded(mode, statements, driver = 'without') {
	const o = openObject(mode === 'plain');
	ok(await run(mode, statements, driver, o));
	return o;
}
// The tables and indexes of SQLite, and the catalog.
const dump = (o) => ['sqlite_master', ...['columns', 'statistics', 'table_constraints'].map((t) => '_wp_sqlite_mysql_information_schema_' + t)]
	.map((t) => JSON.stringify(o.d.prepare(`SELECT * FROM ${t}`).all()));
// The SQL that reaches the database.
function record(o) {
	const seen = [];
	const { exec } = o.db;
	o.db.exec = (sql, ...params) => { seen.push(sql); return exec(sql, ...params); };
	return seen;
}
const READ = /HAVING COUNT\(\*\) > 1|LIMIT 1 OFFSET 1/;
// A primary key on a and an AUTO_INCREMENT column n. The driver without the patch lets a row take a key two times.
const LOST = 'CREATE TABLE p (a int NOT NULL, n int NOT NULL AUTO_INCREMENT, e varchar(20), PRIMARY KEY (a), UNIQUE KEY n (n), UNIQUE KEY e (e, n))';
const TWICE = "INSERT INTO p (a, e) VALUES (1, 'x'), (1, 'y'), (2, 'z')";
const ER_1062 = /1062 Duplicate entry '1' for key 'PRIMARY'/;

// "index column sub_part", with a "+" before a unique index, in the order of SHOW INDEX.
const INDEXES = 'SHOW INDEX FROM p';
const indexes = (rows) => rows.map((r) => `${r[1] === '0' ? '+' : ''}${r[2]} ${r[4]}${r[7] === null ? '' : ' ' + r[7]}`);
// "column null key"
const COLUMNS = "SELECT column_name, is_nullable, column_key, extra FROM information_schema.columns WHERE table_name = 'p' ORDER BY ordinal_position";
const columns = (rows) => rows.map((r) => r.filter(Boolean).join(' '));
const ok = (answers, from = 0) => { for (const a of answers.slice(from)) assert.ok(Array.isArray(a), String(a)); };
const DUPLICATE = /UNIQUE constraint failed|Duplicate entry/;
const PK = 'CREATE TABLE p (id int NOT NULL, v int, PRIMARY KEY (id))';

for (const mode of ['list', 'plain']) {
	test(`UNIQUE KEY in CREATE TABLE is UNIQUE, with and without a primary key (${mode})`, { skip }, async () => {
		let a = await run(mode, ['CREATE TABLE p (id int NOT NULL, x int, n int NOT NULL UNIQUE KEY, v int UNIQUE KEY, PRIMARY KEY (id), KEY x (x))', INDEXES, COLUMNS]);
		ok(a);
		assert.deepEqual(indexes(a[1]), ['+PRIMARY id', '+n n', '+v v', 'x x']);
		assert.deepEqual(columns(a[2]), ['id NO PRI', 'x YES MUL', 'n NO UNI', 'v YES UNI']);
		a = await run(mode, ['CREATE TABLE p (v int UNIQUE KEY)', INDEXES, COLUMNS, 'INSERT INTO p VALUES (1)', 'INSERT INTO p VALUES (1)', 'INSERT INTO p VALUES (NULL)']);
		assert.deepEqual(indexes(a[1]), ['+v v']);
		assert.deepEqual(columns(a[2]), ['v YES UNI']);
		assert.match(a[4], DUPLICATE);
		ok(a, 5);
	});

	test(`UNIQUE KEY in ADD COLUMN, MODIFY and CHANGE (${mode})`, { skip }, async () => {
		for (const [change, key, column] of [
			['ALTER TABLE p ADD COLUMN w int UNIQUE KEY', '+w w', 'w YES UNI'],
			['ALTER TABLE p ADD w int NOT NULL DEFAULT 0 UNIQUE KEY', '+w w', 'w NO UNI'],
			['ALTER TABLE p MODIFY v int UNIQUE KEY', '+v v', 'v YES UNI'],
			['ALTER TABLE p CHANGE v w int UNIQUE KEY', '+w w', 'w YES UNI'],
		]) {
			const a = await run(mode, [PK, change, INDEXES, COLUMNS]);
			ok(a);
			assert.deepEqual(indexes(a[2]), ['+PRIMARY id', key], change);
			assert.equal(columns(a[3]).at(-1), column, change);
		}
	});

	test(`KEY and PRIMARY KEY in a column definition stay a primary key (${mode})`, { skip }, async () => {
		for (const statements of [['CREATE TABLE p (id int KEY)'], ['CREATE TABLE p (id int PRIMARY KEY)'], ['CREATE TABLE p (x int)', 'ALTER TABLE p ADD id int PRIMARY KEY', 'ALTER TABLE p DROP x'], ['CREATE TABLE p (id int)', 'ALTER TABLE p MODIFY id int KEY']]) {
			const a = await run(mode, [...statements, INDEXES, COLUMNS]);
			ok(a);
			assert.deepEqual(indexes(a.at(-2)), ['+PRIMARY id'], statements.join('; '));
			assert.deepEqual(columns(a.at(-1)), ['id NO PRI'], statements.join('; '));
		}
	});

	test(`a second primary key answers 1068 and writes nothing (${mode})`, { skip }, async () => {
		for (const create of ['CREATE TABLE p (a int KEY, b int PRIMARY KEY)', 'CREATE TABLE p (a int KEY, b int, PRIMARY KEY (b))']) {
			const a = await run(mode, [create, 'SHOW TABLES', 'CREATE TABLE p (a int KEY)']);
			assert.match(a[0], /1068 Multiple primary key defined/, create);
			assert.deepEqual(a[1], [], create);
			ok(a, 2);
		}
		for (const change of [
			'ALTER TABLE p ADD COLUMN w int KEY',
			'ALTER TABLE p ADD w int NOT NULL PRIMARY KEY',
			'ALTER TABLE p ADD PRIMARY KEY (v)',
			'ALTER TABLE p ADD x int, MODIFY v int NOT NULL KEY',
			'ALTER TABLE p MODIFY id int PRIMARY KEY',
		]) {
			const a = await run(mode, [PK, INDEXES, COLUMNS, change, INDEXES, COLUMNS]);
			assert.match(a[3], /1068 Multiple primary key defined/, change);
			assert.deepEqual([a[4], a[5]], [a[1], a[2]], change);
		}
		for (const change of ['ALTER TABLE p DROP PRIMARY KEY, ADD w int PRIMARY KEY', 'ALTER TABLE p DROP COLUMN id, ADD w int PRIMARY KEY']) {
			const a = await run(mode, [PK, change, INDEXES]);
			ok(a);
			assert.deepEqual(indexes(a[2]), ['+PRIMARY w'], change);
		}
	});

	test(`SERIAL makes its unique key, and the primary key of the table stays (${mode})`, { skip }, async () => {
		let a = await run(mode, ['CREATE TABLE p (id SERIAL, v int)', INDEXES, 'INSERT INTO p (v) VALUES (1), (2)', 'INSERT INTO p (id, v) VALUES (1, 3)']);
		assert.deepEqual(indexes(a[1]), ['+id id']);
		ok([a[0], a[2]]);
		assert.match(a[3], DUPLICATE);
		for (const change of [['ALTER TABLE p ADD COLUMN w SERIAL'], ['ALTER TABLE p ADD w int', 'ALTER TABLE p MODIFY w SERIAL']]) {
			a = await run(mode, [PK, ...change, INDEXES, COLUMNS, 'INSERT INTO p (id) VALUES (7)', 'INSERT INTO p (id) VALUES (7)', 'INSERT INTO p (id) VALUES (8)', 'SELECT COUNT(DISTINCT w) FROM p']);
			const n = change.length + 1;
			assert.deepEqual(indexes(a[n]), ['+PRIMARY id', '+w w'], change.join('; '));
			assert.equal(columns(a[n + 1]).at(-1), 'w NO UNI auto_increment', change.join('; '));
			assert.match(a[n + 3], DUPLICATE, change.join('; '));
			assert.deepEqual(a.at(-1), [['2']], change.join('; '));
		}
	});

	test(`a primary key stays when the AUTO_INCREMENT column is a different column (${mode})`, { skip }, async () => {
		const create = 'CREATE TABLE p (a int NOT NULL, n int NOT NULL AUTO_INCREMENT, PRIMARY KEY (a), UNIQUE KEY n (n))';
		for (const change of ['SELECT 1', 'ALTER TABLE p ADD x int', 'RENAME TABLE p TO r']) {
			const table = change.startsWith('RENAME') ? 'r' : 'p';
			const a = await run(mode, [create, change, `INSERT INTO ${table} (a) VALUES (1)`, `INSERT INTO ${table} (a) VALUES (1)`, `SELECT a, n FROM ${table}`]);
			assert.match(a[3], DUPLICATE, change);
			assert.deepEqual(a[4], [['1', '1']], change);
		}
	});

	test(`rows that take the primary key two times answer 1062 and change nothing (${mode})`, { skip }, async () => {
		for (const change of [
			'ALTER TABLE p ADD z int',
			'ALTER TABLE p MODIFY e varchar(30)',
			'ALTER TABLE p CHANGE a aa int NOT NULL',
			'ALTER TABLE p DROP COLUMN e',
			"ALTER TABLE p ALTER e SET DEFAULT 'q'",
			'ALTER TABLE p CONVERT TO CHARACTER SET utf8mb4',
			'ALTER TABLE p ADD KEY k (e)',
			'ALTER TABLE p RENAME TO r',
			'RENAME TABLE p TO r',
			'OPTIMIZE TABLE p',
			'REPAIR TABLE p',
		]) {
			const o = await seeded(mode, [LOST, TWICE]);
			const before = dump(o);
			const a = await run(mode, [change], 'patched', o);
			assert.match(JSON.stringify(a[0]), ER_1062, change);
			assert.deepEqual(dump(o), before, change);
			const table = / TO r$/.test(change) ? 'r' : 'p';
			const b = await run(mode, ["DELETE FROM p WHERE e = 'y'", change, `SHOW INDEX FROM ${table}`], 'patched', o);
			assert.doesNotMatch(JSON.stringify(b), /1062|Error|UNIQUE constraint/, change);
			assert.ok(indexes(b[2]).some((i) => i.startsWith('+PRIMARY ')), change);
		}
	});

	test(`a statement that adds the primary key or the AUTO_INCREMENT reads the rows first (${mode})`, { skip }, async () => {
		for (const [create, change] of [
			['CREATE TABLE p (a int NOT NULL, b int NOT NULL)', 'ALTER TABLE p ADD n int NOT NULL AUTO_INCREMENT UNIQUE, ADD PRIMARY KEY (a)'],
			['CREATE TABLE p (a int NOT NULL, b int NOT NULL)', 'ALTER TABLE p MODIFY b int NOT NULL AUTO_INCREMENT, ADD UNIQUE KEY (b), ADD PRIMARY KEY (a)'],
			['CREATE TABLE p (a int NOT NULL, b int NOT NULL, PRIMARY KEY (b))', 'ALTER TABLE p DROP PRIMARY KEY, ADD n int AUTO_INCREMENT UNIQUE, ADD PRIMARY KEY (a)'],
		]) {
			const o = await seeded(mode, [create, 'INSERT INTO p VALUES (1, 1), (1, 2)']);
			const before = dump(o);
			const a = await run(mode, [change], 'patched', o);
			assert.match(a[0], ER_1062, change);
			assert.deepEqual(dump(o), before, change);
		}
		// A composite key: one column of it leaves, or the key is a prefix.
		let o = await seeded(mode, ['CREATE TABLE p (a int NOT NULL, b int NOT NULL, n int NOT NULL AUTO_INCREMENT, PRIMARY KEY (a, b), UNIQUE KEY n (n))', 'INSERT INTO p (a, b) VALUES (1, 1), (1, 2)']);
		let before = dump(o);
		let a = await run(mode, ['ALTER TABLE p DROP b'], 'patched', o);
		assert.match(a[0], ER_1062);
		assert.deepEqual(dump(o), before);
		ok(await run(mode, ['ALTER TABLE p ADD w int', 'OPTIMIZE TABLE p'], 'patched', o));
		o = await seeded(mode, ['CREATE TABLE p (s varchar(10) NOT NULL, n int NOT NULL AUTO_INCREMENT, PRIMARY KEY (s(3)), UNIQUE KEY n (n))', "INSERT INTO p (s) VALUES ('abcd'), ('abce')"]);
		ok(await run(mode, ['ALTER TABLE p ADD w int', 'RENAME TABLE p TO r'], 'patched', o));
		// No row, and a key that the statement drops.
		o = await seeded(mode, [LOST]);
		ok(await run(mode, ['ALTER TABLE p ADD z int', 'OPTIMIZE TABLE p', 'RENAME TABLE p TO r'], 'patched', o));
		for (const change of ['ALTER TABLE p DROP a', 'ALTER TABLE p DROP PRIMARY KEY', 'ALTER TABLE p DROP PRIMARY KEY, ADD PRIMARY KEY (n)']) {
			ok(await run(mode, [change], 'patched', await seeded(mode, [LOST, TWICE])));
		}
	});

	test(`only such a table is read, and its primary index is made last (${mode})`, { skip }, async () => {
		const changes = ['ALTER TABLE p ADD w int', 'ALTER TABLE p MODIFY w bigint', 'OPTIMIZE TABLE p', 'RENAME TABLE p TO r'];
		for (const create of ['CREATE TABLE p (a int NOT NULL, PRIMARY KEY (a))', 'CREATE TABLE p (a int NOT NULL AUTO_INCREMENT, PRIMARY KEY (a))', 'CREATE TABLE p (a int AUTO_INCREMENT, UNIQUE KEY (a))']) {
			const o = await seeded(mode, [create]);
			const seen = record(o);
			ok(await run(mode, changes, 'patched', o));
			assert.deepEqual(seen.filter((sql) => READ.test(sql)), [], create);
		}
		const o = await seeded(mode, [LOST]);
		const seen = record(o);
		for (const change of changes) {
			seen.length = 0;
			ok(await run(mode, [change], 'patched', o));
			assert.equal(seen.filter((sql) => READ.test(sql)).length, 1, change);
			const made = seen.join('\n').match(/CREATE (UNIQUE )?INDEX [^\n]+/g);
			assert.match(made.at(-1), /primary/, change);
		}
	});

	test(`the primary key of a _bin column keeps letter case (${mode})`, { skip }, async () => {
		const a = await run(mode, [
			'CREATE TABLE p (s varchar(20) COLLATE utf8mb4_bin NOT NULL, n int NOT NULL AUTO_INCREMENT, PRIMARY KEY (s), UNIQUE KEY n (n))',
			"INSERT INTO p (s) VALUES ('abc')",
			"REPLACE INTO p (s) VALUES ('ABC')",
			'ALTER TABLE p ADD w int',
			'OPTIMIZE TABLE p',
			'RENAME TABLE p TO r',
			"REPLACE INTO r (s) VALUES ('Abc')",
			'SELECT s FROM r ORDER BY n',
		]);
		assert.deepEqual(a.at(-1), [['abc'], ['ABC'], ['Abc']]);
		// A MODIFY to _bin, on rows that differ in letter case only.
		const rows = ['CREATE TABLE p (s varchar(20) COLLATE utf8mb4_bin NOT NULL, n int NOT NULL AUTO_INCREMENT, PRIMARY KEY (s), UNIQUE KEY n (n))', "INSERT INTO p (s) VALUES ('abc'), ('ABC')"];
		const modify = 'ALTER TABLE p MODIFY s varchar(20) NOT NULL';
		const o = await seeded(mode, rows, 'patched');
		ok(await run(mode, ['ALTER TABLE p ADD w int', 'OPTIMIZE TABLE p'], 'patched', o));
		const b = await run(mode, [modify], 'patched', o);
		assert.match(b[0], /1062 Duplicate entry/);
		// A table of an older driver records _bin for the table too, so the column keeps it: the rows stay two.
		const old = await seeded(mode, rows);
		ok(await run(mode, [modify], 'patched', old));
		assert.equal(old.d.prepare('SELECT count(*) AS n FROM p').get().n, 2);
	});

	test(`MODIFY and CHANGE add no second unique key to a column (${mode})`, { skip }, async () => {
		const create = 'CREATE TABLE p (id int NOT NULL, v int, PRIMARY KEY (id), UNIQUE KEY v (v))';
		for (const [change, key] of [
			['ALTER TABLE p MODIFY v int UNIQUE', '+v v'],
			['ALTER TABLE p CHANGE v w int UNIQUE KEY', '+v w'],
			['ALTER TABLE p DROP INDEX v, MODIFY v int UNIQUE', '+v v'],
		]) {
			const a = await run(mode, [create, change, change.includes(' w ') ? 'SELECT 1' : change, INDEXES]);
			ok(a);
			assert.deepEqual(indexes(a[3]), ['+PRIMARY id', key], change);
		}
		for (const change of ['ALTER TABLE p MODIFY v int UNIQUE, DROP INDEX v', 'ALTER TABLE p CHANGE v w int UNIQUE, DROP KEY V, ADD z int']) {
			const a = await run(mode, [create, INDEXES, COLUMNS, change, INDEXES, COLUMNS]);
			assert.match(a[3], change.includes(' w ') ? /1235 .*use separate statements/ : /1235 .*put the DROP INDEX first/, change);
			assert.deepEqual([a[4], a[5]], [a[1], a[2]], change);
		}
		const a = await run(mode, ['CREATE TABLE p (id SERIAL)', 'ALTER TABLE p CHANGE id id SERIAL', 'ALTER TABLE p MODIFY id SERIAL', INDEXES]);
		ok(a);
		assert.deepEqual(indexes(a[3]), ['+id id']);
	});

	test(`an automatic key name is a free one, and never PRIMARY (${mode})`, { skip }, async () => {
		for (const [statements, names] of [
			[['CREATE TABLE p (w int, x int, UNIQUE KEY x (w))', 'ALTER TABLE p MODIFY x int UNIQUE'], ['+x w', '+x_2 x']],
			[['CREATE TABLE p (w int, UNIQUE KEY x (w))', 'ALTER TABLE p ADD x SERIAL'], ['+x w', '+x_2 x']],
			[['CREATE TABLE p (`primary` int UNIQUE)', 'ALTER TABLE p ADD q varchar(5) UNIQUE', 'ALTER TABLE p ADD UNIQUE KEY (`primary`)'], ['+primary_2 primary', '+primary_3 primary', '+q q']],
			[['CREATE TABLE p (`PRIMARY` int, KEY (`PRIMARY`))'], ['PRIMARY_2 PRIMARY']],
			[['CREATE TABLE p (x int)', 'ALTER TABLE p ADD `Primary` int UNIQUE'], ['+Primary_2 Primary']],
		]) {
			const a = await run(mode, [...statements, INDEXES]);
			ok(a);
			assert.deepEqual(indexes(a.at(-1)).sort(), names, statements.join('; '));
		}
	});

	test(`more on the keys of a column definition (${mode})`, { skip }, async () => {
		let a = await run(mode, ['CREATE TABLE p (id int KEY)', "SELECT constraint_type, constraint_name FROM information_schema.table_constraints WHERE table_name = 'p'"]);
		assert.deepEqual(a[1], [['PRIMARY KEY', 'PRIMARY']]);
		for (const change of ['ALTER TABLE p DROP INDEX `PRIMARY`, ADD PRIMARY KEY (v)', 'ALTER TABLE p DROP ID, ADD w int PRIMARY KEY']) {
			ok(await run(mode, [PK, change]));
		}
		a = await run(mode, ['CREATE TABLE p (a int, b int, PRIMARY KEY (a, b))', 'ALTER TABLE p DROP a, ADD w int PRIMARY KEY']);
		assert.match(a[1], /1068 /);
		a = await run(mode, [PK, 'ALTER TABLE p ADD w int PRIMARY KEY']);
		assert.deepEqual(run.info[1], ['42000', ['42000', 1068, 'Multiple primary key defined']]);
		// D1 and the Durable Object refuse a temporary table. The dump import makes them, on PDO SQLite.
		a = await run('native', ['CREATE TEMPORARY TABLE p (id int KEY, v int)', 'ALTER TABLE p ADD w int PRIMARY KEY']);
		assert.match(a[1], /1068 /);
		a = await run(mode, [PK, 'ALTER TABLE p ADD w int NOT NULL DEFAULT 0 UNIQUE KEY', INDEXES]);
		assert.equal(a[2].at(-1)[9], '');
		a = await run(mode, ['CREATE TABLE p (t text, KEY t (t(65535)))', INDEXES]);
		assert.deepEqual(indexes(a[1]), ['t t 65535']);
	});

	test(`a prefix that is the whole column is stored as no prefix (${mode})`, { skip }, async () => {
		const a = await run(mode, [
			'CREATE TABLE p (v varchar(191), c char(10), b varbinary(8), t text, l varchar(200), UNIQUE KEY u (v(191)), KEY m (c(10), b(8)), KEY t (t(100)), KEY l (l(191)))',
			'ALTER TABLE p ADD KEY d (v(191))',
			'CREATE INDEX e ON p (v(191))',
			INDEXES,
		]);
		ok(a);
		assert.deepEqual(indexes(a[3]).sort(), ['+u v', 'd v', 'e v', 'l l 191', 'm b', 'm c', 't t 100']);
	});

	test(`a UNIQUE column with DROP INDEX and a column drop or rename answers 1235 and writes nothing (${mode})`, { skip }, async () => {
		for (const change of [
			'ALTER TABLE p DROP x, MODIFY v int UNIQUE, DROP INDEX k',
			'ALTER TABLE p DROP COLUMN x, CHANGE v v SERIAL, DROP KEY k',
			'ALTER TABLE p CHANGE v w int, MODIFY x int UNIQUE, DROP INDEX k',
			'ALTER TABLE p RENAME COLUMN x TO y, MODIFY v int UNIQUE, DROP INDEX k',
		]) {
			const a = await run(mode, ['CREATE TABLE p (v int, x int, UNIQUE KEY k (v, x))', INDEXES, COLUMNS, change, INDEXES, COLUMNS]);
			assert.match(a[3], /1235 .*use separate statements/, change);
			assert.deepEqual([a[4], a[5]], [a[1], a[2]], change);
		}
		// MODIFY names a column as it was before the statement, so a new name is no column (pagefeather#5262).
		const a = await run(mode, ['CREATE TABLE p (v int, x int, UNIQUE KEY k (v, x))', INDEXES, COLUMNS, 'ALTER TABLE p CHANGE v w int, MODIFY w int UNIQUE, DROP INDEX k', INDEXES, COLUMNS]);
		assert.match(a[3], /1054 Unknown column 'w'/);
		assert.deepEqual([a[4], a[5]], [a[1], a[2]]);
		ok(await run(mode, ['CREATE TABLE p (v int, x int, KEY k (x))', 'ALTER TABLE p CHANGE v v int UNIQUE, DROP INDEX k']));
	});

	test(`a new type or collation decides which rows take the primary key two times (${mode})`, { skip }, async () => {
		const table = (type) => `CREATE TABLE p (s ${type} NOT NULL, n int NOT NULL AUTO_INCREMENT, PRIMARY KEY (s), UNIQUE KEY n (n))`;
		for (const [type, values, change] of [
			['varchar(10)', "('1'), ('01')", 'ALTER TABLE p MODIFY s int NOT NULL'],
			['varchar(10) COLLATE utf8mb4_bin', "('abc'), ('ABC')", 'ALTER TABLE p MODIFY s varchar(10) NOT NULL'],
		]) {
			// With _bin the older driver records it for the table too, and the column then keeps it.
			const o = await seeded(mode, [table(type), `INSERT INTO p (s) VALUES ${values}`], type.endsWith('_bin') ? 'patched' : 'without');
			const before = dump(o);
			const a = await run(mode, [change], 'patched', o);
			assert.match(a[0], /1062 Duplicate entry/, change);
			assert.deepEqual(dump(o), before, change);
		}
		// Bytes: two values that differ in letter case only are two keys.
		const o = await seeded(mode, [table('varchar(10) COLLATE utf8mb4_bin'), "INSERT INTO p (s) VALUES ('abc'), ('ABC')"]);
		ok(await run(mode, ['ALTER TABLE p MODIFY s varbinary(10) NOT NULL'], 'patched', o));
	});

	test(`to remove AUTO_INCREMENT reads the rows first (${mode})`, { skip }, async () => {
		for (const change of ['ALTER TABLE p DROP COLUMN n', 'ALTER TABLE p MODIFY n int NOT NULL']) {
			const o = await seeded(mode, [LOST, TWICE]);
			const before = dump(o);
			const a = await run(mode, [change], 'patched', o);
			assert.match(a[0], ER_1062, change);
			assert.deepEqual(dump(o), before, change);
			ok(await run(mode, ["DELETE FROM p WHERE e = 'y'", change], 'patched', o));
		}
	});

	test(`a unique column named primary that the driver without this patch made (${mode})`, { skip }, async () => {
		const o = await seeded(mode, ['CREATE TABLE p (`primary` int UNIQUE)', 'INSERT INTO p VALUES (1)']);
		const a = await run(mode, ['ALTER TABLE p ADD q int UNIQUE', INDEXES, COLUMNS, 'ALTER TABLE p ADD w int', 'SELECT COUNT(*) FROM p'], 'patched', o);
		ok(a);
		assert.deepEqual(indexes(a[1]).sort(), ['+primary primary', '+q q']);
		assert.deepEqual(columns(a[2]), ['primary YES UNI', 'q YES UNI']);
	});

	test(`a free key name is compared in lower case (${mode})`, { skip }, async () => {
		const a = await run(mode, ['CREATE TABLE p (`primary` int UNIQUE, Primary_2 int, KEY (Primary_2))', INDEXES]);
		ok(a);
		assert.equal(new Set(indexes(a[1]).map((i) => i.split(' ')[0].replace('+', '').toLowerCase())).size, 2);
	});

	test(`the 1062 text holds 64 characters of a value, and bytes in hex (${mode})`, { skip }, async () => {
		for (const [type, values, entry] of [
			['varchar(200)', `('${'é'.repeat(100)}'), ('${'é'.repeat(100)}')`, `Duplicate entry '${'é'.repeat(64)}' for`],
			['varbinary(40)', "(X'FF00FE'), (X'FF00FE')", "Duplicate entry '0xff00fe' for"],
		]) {
			const o = await seeded(mode, [`CREATE TABLE p (s ${type} NOT NULL, n int NOT NULL AUTO_INCREMENT, PRIMARY KEY (s), UNIQUE KEY n (n))`, `INSERT INTO p (s) VALUES ${values}`]);
			const a = await run(mode, ['ALTER TABLE p ADD w int'], 'patched', o);
			assert.ok(a[0].includes(entry), String(a[0]));
		}
	});

	test(`the key columns are read from statistics, so MODIFY and CHANGE do not lose them (${mode})`, { skip }, async () => {
		const wide = 'CREATE TABLE p (id int NOT NULL AUTO_INCREMENT, st int NOT NULL, PRIMARY KEY (id, st))';
		const change = 'ALTER TABLE p CHANGE COLUMN id id bigint(20) unsigned NOT NULL AUTO_INCREMENT';
		// By the driver with the patch, and a table whose catalog row is wrong already.
		ok(await run(mode, [change, 'ALTER TABLE p ADD COLUMN z int'], 'patched', await seeded(mode, [wide, 'INSERT INTO p (st) VALUES (1), (1)'])));
		ok(await run(mode, ['ALTER TABLE p ADD COLUMN z int'], 'patched', await seeded(mode, [wide, 'INSERT INTO p (st) VALUES (1), (1)', change])));
		const two = 'CREATE TABLE p (a int NOT NULL, b int NOT NULL, n int NOT NULL AUTO_INCREMENT, PRIMARY KEY (a, b), UNIQUE KEY n (n))';
		const a = await run(mode, ['ALTER TABLE p CHANGE b c int NOT NULL', 'ALTER TABLE p DROP COLUMN n', INDEXES], 'patched', await seeded(mode, [two, 'INSERT INTO p (a, b) VALUES (1, 1), (1, 2)']));
		ok(a);
		assert.deepEqual(indexes(a[2]), ['+PRIMARY a', '+PRIMARY c']);
		// A key of one column, after a MODIFY emptied the key mark.
		const o = await seeded(mode, ['CREATE TABLE p (s varchar(10) NOT NULL, n int NOT NULL AUTO_INCREMENT, PRIMARY KEY (s), UNIQUE KEY n (n))', "INSERT INTO p (s) VALUES ('1'), ('01')"]);
		ok(await run(mode, ['ALTER TABLE p MODIFY s varchar(30) NOT NULL'], 'patched', o));
		const before = dump(o);
		const b = await run(mode, ['ALTER TABLE p MODIFY s int NOT NULL'], 'patched', o);
		assert.match(b[0], /1062 Duplicate entry '1' for/);
		assert.deepEqual(dump(o), before);
	});

	test(`a number key compares what the copy writes, not what CAST gives (${mode})`, { skip }, async () => {
		for (const type of ['int', 'double']) {
			const o = await seeded(mode, ['CREATE TABLE p (s varchar(10) NOT NULL, n int NOT NULL AUTO_INCREMENT, PRIMARY KEY (s), UNIQUE KEY n (n))', "INSERT INTO p (s) VALUES ('1'), ('1e3')"]);
			const a = await run(mode, [`ALTER TABLE p MODIFY s ${type} NOT NULL`, 'SELECT s + 0 FROM p ORDER BY n'], 'patched', o);
			ok(a);
			assert.deepEqual(a[1].map((r) => Number(r[0])), [1, 1000], type);
		}
	});

	test(`a DROP CONSTRAINT of a check does not set off the UNIQUE rule (${mode})`, { skip }, async () => {
		ok(await run(mode, ['CREATE TABLE p (v int, x int, CONSTRAINT c CHECK (x > 0))', 'ALTER TABLE p DROP CONSTRAINT c, MODIFY v int UNIQUE, CHANGE x y int']));
	});

	test(`a column name in another letter case keeps the _bin key (${mode})`, { skip }, async () => {
		const o = await seeded(mode, ['CREATE TABLE p (s varchar(20) COLLATE utf8mb4_bin NOT NULL, n int NOT NULL AUTO_INCREMENT, PRIMARY KEY (s), UNIQUE KEY n (n))', "INSERT INTO p (s) VALUES ('abc'), ('ABC')"]);
		ok(await run(mode, ['ALTER TABLE p MODIFY S varchar(30) COLLATE utf8mb4_bin NOT NULL'], 'patched', o));
		ok(await run(mode, ["INSERT INTO p (s) VALUES ('Abc')"], 'patched', o));
		assert.match((await run(mode, ["INSERT INTO p (s) VALUES ('abc')"], 'patched', o))[0], /UNIQUE|1062|constraint/i);
	});

	test(`a key that goes back into the table compares as its column does (${mode})`, { skip }, async () => {
		const table = 'CREATE TABLE p (id int NOT NULL AUTO_INCREMENT, a varchar(20) COLLATE utf8mb4_bin NOT NULL, b int NOT NULL, KEY (id), PRIMARY KEY (a, b))';
		for (const change of ['ALTER TABLE p MODIFY id int NOT NULL', 'ALTER TABLE p DROP COLUMN id']) {
			const o = await seeded(mode, ['SELECT 1']);
			ok(await run(mode, [table, "INSERT INTO p (a, b) VALUES ('x', 1), ('X', 1)"], 'patched', o));
			const before = dump(o);
			assert.match((await run(mode, [change], 'patched', o))[0], /1062 Duplicate entry/, change);
			assert.deepEqual(dump(o), before, change);
			ok(await run(mode, ['DELETE FROM p WHERE id = 2', change], 'patched', o));
		}
	});

	test(`LAST_INSERT_ID() answers for an AUTO_INCREMENT column that has another key (${mode})`, { skip }, async () => {
		for (const statements of [
			['CREATE TABLE p (id int NOT NULL AUTO_INCREMENT UNIQUE KEY, v int)'],
			['CREATE TABLE p (v int)', 'ALTER TABLE p ADD COLUMN id SERIAL'],
		]) {
			const a = await run(mode, [...statements, 'INSERT INTO p (v) VALUES (1)', 'INSERT INTO p (v) VALUES (2)', 'SELECT LAST_INSERT_ID()']);
			ok(a);
			assert.equal(Number(a.at(-1)[0][0]), 2, statements.at(-1));
		}
	});

	test(`DROP CONSTRAINT of a foreign key with a key of the same name is not a key drop (${mode})`, { skip }, async () => {
		ok(await run(mode, [
			'CREATE TABLE q (id int PRIMARY KEY)',
			'CREATE TABLE p (b int, d int, KEY fk_b (b), CONSTRAINT fk_b FOREIGN KEY (b) REFERENCES q (id))',
			'ALTER TABLE p DROP CONSTRAINT fk_b, ADD COLUMN c int UNIQUE, DROP COLUMN d',
		]));
	});
}

test('RENAME TABLE reads the table that it renames, not a temporary one, on native PDO', { skip }, async () => {
	for (const to of ['r', 'P']) {
		const a = await run('native', [
			'CREATE TABLE p (s int NOT NULL, n int NOT NULL AUTO_INCREMENT, PRIMARY KEY (s), UNIQUE KEY n (n))',
			'INSERT INTO p (s) VALUES (1), (2)',
			'CREATE TEMPORARY TABLE p (s int NOT NULL)',
			'INSERT INTO p (s) VALUES (1), (1)',
			`RENAME TABLE p TO ${to}`,
			'DROP TEMPORARY TABLE p',
			`INSERT INTO ${to} (s) VALUES (3)`,
			`SELECT s, n FROM ${to} ORDER BY s`,
		], 'patched', openObject(false), 'log');
		ok(a);
		assert.deepEqual(a[7], [['1', '1'], ['2', '2'], ['3', '3']], to);
		// SQLite before 3.55 refuses the rename while the indexes are there, so they are dropped first.
		const drop = run.sql.findIndex((q) => q.startsWith('DROP INDEX IF EXISTS main.'));
		const rename = run.sql.findIndex((q) => q.startsWith('ALTER TABLE main.'));
		assert.ok(drop >= 0 && drop < rename, `${to}: drop ${drop}, rename ${rename}`);
	}
});

test('the control: without the patch, UNIQUE KEY is read as a primary key', { skip }, async () => {
	const a = await run('list', ['CREATE TABLE p (id int NOT NULL, v int UNIQUE KEY, PRIMARY KEY (id))'], 'without');
	assert.match(a[0], /1061 Duplicate key name 'PRIMARY'|UNIQUE constraint failed: _wp_sqlite_mysql_information_schema_statistics/);
});

test('build.sh applies the patch, after patch-rename.py', () => {
	assert.ok(patches.indexOf('patch-column-keys.py') > patches.indexOf('patch-rename.py') && patches.includes('patch-rename.py'), patches.join(' '));
});

// pagefeather#5287: with a column list, the SELECT of CREATE TABLE was ignored and the answer was ok.
const FROM_SELECT = [
	'CREATE TABLE h (a int, b int) AS SELECT a FROM t',
	'CREATE TABLE h (x int) SELECT a, b FROM t',
	'CREATE TABLE h (x int) AS SELECT nocol FROM notable',
	'CREATE TABLE h (x int) IGNORE (SELECT a FROM t)',
	'CREATE TABLE IF NOT EXISTS h (x int) SELECT a FROM t',
	'CREATE TEMPORARY TABLE h (x int) SELECT a FROM t',
];
for (const mode of ['list', 'plain', 'native']) {
	test(`#5287 ${mode}: CREATE TABLE with a SELECT is refused, and is ok on a table that is there`, { skip, timeout: 120000 }, async () => {
		// Native PDO keeps its database in the PHP process, so the setup and the statements are one run.
		const setup = ['CREATE TABLE t (a int, b int)', 'INSERT INTO t VALUES (1, 2)', 'CREATE TABLE g (a int)'];
		const there = ['CREATE TABLE IF NOT EXISTS g (a int) SELECT a FROM t', 'CREATE TABLE IF NOT EXISTS g SELECT a FROM t'];
		const a = (await run(mode, [...setup, ...FROM_SELECT, ...there, 'SELECT * FROM g',
			"SELECT table_name FROM information_schema.tables WHERE table_name IN ('g', 'h', 't') ORDER BY table_name"])).slice(setup.length);
		FROM_SELECT.forEach((sql, i) => {
			// D1_PDO refuses each temporary table before this.
			const temporary = mode !== 'native' && sql.includes('TEMPORARY');
			assert.match(String(a[i]), temporary ? /not supported/i : /CREATE TABLE \.\.\. \[AS\] SELECT is currently not supported/, sql);
		});
		const [listed, unlisted, rows, tables] = a.slice(FROM_SELECT.length);
		ok([listed, unlisted]);
		assert.deepEqual([rows, tables.map((r) => r[0])], [[], ['g', 't']]);
	});
}

// pagefeather#5302: a key that names its column in another letter case. The names are those of the column definition,
// as MySQL 8.4 shows them.
const CASED = 'CREATE TABLE a (id int NOT NULL AUTO_INCREMENT, UserId int, Name varchar(50), Body text, PRIMARY KEY (ID), KEY user_id (userid), UNIQUE KEY u (USERID), KEY (userid), UNIQUE (USERID, name), FULLTEXT KEY f (body), KEY p (NAME(10), userID DESC))';
const KEYS_OF = (t) => [
	`SELECT index_name, seq_in_index, column_name FROM information_schema.statistics WHERE table_name = '${t}' ORDER BY index_name, seq_in_index`,
	`SELECT constraint_name, column_name FROM information_schema.key_column_usage WHERE table_name = '${t}' ORDER BY constraint_name, ordinal_position`,
	`SHOW CREATE TABLE ${t}`,
];
const parts = (rows) => rows.map((r) => r.join(' '));

for (const mode of ['list', 'plain']) {
	test(`a key in CREATE TABLE finds its column in any letter case (${mode})`, { skip }, async () => {
		const a = await run(mode, [CASED, ...KEYS_OF('a'), 'SHOW INDEX FROM a', "INSERT INTO a (UserId, Name) VALUES (1, 'x')", "INSERT INTO a (UserId, Name) VALUES (1, 'y')", 'SELECT id FROM a']);
		ok(a.slice(0, 6));
		assert.deepEqual(parts(a[1]), ['f 1 Body', 'p 1 Name', 'p 2 UserId', 'PRIMARY 1 id', 'u 1 UserId', 'user_id 1 UserId', 'UserId 1 UserId', 'UserId_2 1 UserId', 'UserId_2 2 Name']);
		assert.deepEqual(parts(a[2]), ['PRIMARY id', 'u UserId', 'UserId_2 UserId', 'UserId_2 Name']);
		for (const key of ['PRIMARY KEY (`id`)', 'KEY `user_id` (`UserId`)', 'UNIQUE KEY `u` (`UserId`)', 'KEY `UserId` (`UserId`)', 'UNIQUE KEY `UserId_2` (`UserId`, `Name`)', 'FULLTEXT KEY `f` (`Body`)', 'KEY `p` (`Name`(10), `UserId` DESC)']) {
			assert.ok(a[3][0][1].includes(key), key + ' in ' + a[3][0][1]);
		}
		assert.deepEqual([...new Set(a[4].map((r) => r[4]))].sort(), ['Body', 'Name', 'UserId', 'id']);
		assert.match(a[6], DUPLICATE, 'the unique key holds');
		assert.deepEqual(a[7], [['1']]);
	});

	test(`CREATE INDEX and ADD KEY find the column in any letter case (${mode})`, { skip }, async () => {
		const a = await run(mode, [
			'CREATE TABLE b (id int NOT NULL, UserId int, Body text)',
			'CREATE INDEX c1 ON b (userid)', 'ALTER TABLE b ADD KEY (USERID)', 'ALTER TABLE b ADD UNIQUE KEY c3 (userid)',
			'ALTER TABLE b ADD FULLTEXT KEY c4 (BODY)', 'ALTER TABLE b ADD PRIMARY KEY (Id)', 'ALTER TABLE b ADD CONSTRAINT c5 UNIQUE (userid)',
			...KEYS_OF('b'), 'ALTER TABLE b MODIFY UserId bigint', 'INSERT INTO b (id, UserId) VALUES (1, 5)', 'INSERT INTO b (id, UserId) VALUES (2, 5)',
		]);
		ok(a.slice(0, 11));
		assert.deepEqual(parts(a[7]), ['c1 1 UserId', 'c3 1 UserId', 'c4 1 Body', 'c5 1 UserId', 'PRIMARY 1 id', 'UserId 1 UserId']);
		assert.deepEqual(parts(a[8]), ['c3 UserId', 'c5 UserId', 'PRIMARY id']);
		assert.match(a[12], DUPLICATE);
	});

	test(`a key with a column of the same ALTER TABLE, the column first (${mode})`, { skip }, async () => {
		for (const change of [
			'ALTER TABLE c ADD COLUMN n int, ADD KEY k (N)',
			'ALTER TABLE c ADD (n int, KEY k (N))',
			'ALTER TABLE c ADD COLUMN n int, ADD UNIQUE KEY k (N)',
		]) {
			const a = await run(mode, ['CREATE TABLE c (id int NOT NULL PRIMARY KEY)', change, ...KEYS_OF('c'), 'ALTER TABLE c ADD COLUMN z int']);
			ok(a);
			assert.deepEqual(parts(a[2]), ['k 1 n', 'PRIMARY 1 id'], change);
		}
		let a = await run(mode, ['CREATE TABLE c (id int NOT NULL)', 'ALTER TABLE c ADD COLUMN n int NOT NULL DEFAULT 0, ADD PRIMARY KEY (ID, N)', ...KEYS_OF('c')]);
		ok(a);
		assert.deepEqual(parts(a[2]), ['PRIMARY 1 id', 'PRIMARY 2 n']);
		// The names of MySQL 8.4 for the same statement.
		a = await run(mode, ['CREATE TABLE c (id int NOT NULL PRIMARY KEY, v int)', 'ALTER TABLE c ADD COLUMN n int UNIQUE, ADD KEY (N), ADD UNIQUE (V), ADD KEY k (N)', 'SHOW CREATE TABLE c']);
		ok(a);
		for (const key of ['UNIQUE KEY `n` (`n`)', 'UNIQUE KEY `v` (`v`)', 'KEY `n_2` (`n`)', 'KEY `k` (`n`)']) {
			assert.ok(a[2][0][1].includes(key), key + ' in ' + a[2][0][1]);
		}
	});

	test(`a key written before its new column is refused and changes nothing (${mode})`, { skip }, async () => {
		for (const change of [
			'ALTER TABLE c ADD KEY k (n), ADD COLUMN n int',
			'ALTER TABLE c ADD KEY k (N), ADD COLUMN n int',
			'ALTER TABLE c ADD UNIQUE KEY k (N), ADD (n int)',
			'ALTER TABLE c ADD PRIMARY KEY (ID, N), ADD COLUMN n int',
			'ALTER TABLE c ADD KEY (N), ADD KEY (ID), ADD COLUMN n int',
			'ALTER TABLE c ADD KEY (zz), ADD KEY (ID)', // the refused key first
			'ALTER TABLE c ADD KEY k (n, zz), ADD COLUMN n int',
			'ALTER TABLE c ADD KEY id (id, n), ADD COLUMN n int, ADD UNIQUE KEY (id)',
		]) {
			const o = openObject(mode === 'plain');
			ok(await run(mode, ['CREATE TABLE c (id int NOT NULL)', 'INSERT INTO c VALUES (1)'], 'patched', o));
			const before = dump(o);
			assert.match((await run(mode, [change], 'patched', o))[0], /1072 Key column/, change);
			assert.deepEqual(dump(o), before, change);
			ok(await run(mode, ['ALTER TABLE c ADD COLUMN n int', 'INSERT INTO c VALUES (2, 2)'], 'patched', o));
		}
	});

	test(`one column two times in one key, in two letter cases (${mode})`, { skip }, async () => {
		for (const [create, name] of [['CREATE TABLE d (a int, KEY k (a, A))', 'A'], ['CREATE TABLE d (a int, KEY k (A, a))', 'a']]) {
			assert.match((await run(mode, [create]))[0], new RegExp(`1060 Duplicate column name '${name}'`), create);
		}
		// The key parts are checked in order, as on MySQL 8.4.
		assert.match((await run(mode, ['CREATE TABLE d (a int, KEY k (zz, a, A))']))[0], /1072 Key column 'zz'/);
		assert.match((await run(mode, ['CREATE TABLE d (a int, KEY k (a, A, zz))']))[0], /1060 Duplicate column name 'A'/);
		const a = await run(mode, ['CREATE TABLE d (a int)', 'ALTER TABLE d ADD UNIQUE KEY k (a, A)', ...KEYS_OF('d')]);
		assert.match(a[1], /1060 Duplicate column name 'A'/);
		assert.deepEqual(a[2], []);
	});

	test(`a key that names no column is still refused (${mode})`, { skip }, async () => {
		const a = await run(mode, ['CREATE TABLE d (a int, KEY k (B))', 'CREATE TABLE d (a int)', 'ALTER TABLE d ADD KEY k (B), ADD COLUMN c int']);
		assert.match(a[0], /1072 Key column 'B' doesn't exist/);
		assert.match(a[2], /1072 Key column 'B' doesn't exist/);
	});

	test(`the row checks read the column when the letter case differs (${mode})`, { skip }, async () => {
		// A primary key that becomes an index of its own: the rows are read before the first write (pagefeather#5249).
		const a = await run(mode, ['CREATE TABLE p (a int NOT NULL, b int NOT NULL)', 'INSERT INTO p VALUES (1, 1), (1, 2)',
			'ALTER TABLE p ADD n int NOT NULL AUTO_INCREMENT UNIQUE, ADD PRIMARY KEY (A)', 'SELECT a, b FROM p', ...KEYS_OF('p')]);
		assert.match(a[2], ER_1062);
		assert.deepEqual(a[3], [['1', '1'], ['1', '2']]);
		assert.deepEqual(a[4], []);
		const b = await run(mode, ['CREATE TABLE p (a int NOT NULL, n int NOT NULL AUTO_INCREMENT, PRIMARY KEY (A), UNIQUE KEY n (N))', 'INSERT INTO p (a) VALUES (1)', 'INSERT INTO p (a) VALUES (1)', 'SELECT a, n FROM p']);
		assert.match(b[2], DUPLICATE, 'the primary key holds');
		assert.deepEqual(b[3], [['1', '1']]);
		// Every other key: the answer, the rows and the record are those of the exact name.
		const plain = (text) => String(text).replace(/_wp_sqlite_tmp_e_\w+/, 'tmp').toLowerCase();
		for (const [written, exact] of [
			['ALTER TABLE e ADD PRIMARY KEY (ID)', 'ALTER TABLE e ADD PRIMARY KEY (id)'],
			['ALTER TABLE e ADD UNIQUE KEY k (ID)', 'ALTER TABLE e ADD UNIQUE KEY k (id)'],
			['CREATE UNIQUE INDEX k ON e (ID)', 'CREATE UNIQUE INDEX k ON e (id)'],
		]) {
			const answers = [];
			for (const change of [written, exact]) {
				const c = await run(mode, ['CREATE TABLE e (id int NOT NULL, v int)', 'INSERT INTO e VALUES (1, NULL), (1, NULL)', change, 'SELECT id, v FROM e', ...KEYS_OF('e')]);
				assert.match(c[2], DUPLICATE, change);
				assert.deepEqual(c[3], [['1', null], ['1', null]], change);
				answers.push([plain(c[2]), ...c.slice(3)]);
			}
			assert.deepEqual(answers[0], answers[1], written);
		}
	});
}

// Without the statement list the driver reads the rows before it adds a foreign key (pagefeather#5246).
test('the foreign key row check reads the column when the letter case differs (plain)', { skip }, async () => {
	const a = await run('plain', [
		'CREATE TABLE pa (Id int NOT NULL, PRIMARY KEY (ID))', 'CREATE TABLE ch (pid int)', 'INSERT INTO ch VALUES (7)',
		'ALTER TABLE ch ADD FOREIGN KEY (PID) REFERENCES pa (iD)', 'SELECT constraint_name FROM information_schema.key_column_usage WHERE table_name = \'ch\'',
		'INSERT INTO pa VALUES (7)', 'ALTER TABLE ch ADD FOREIGN KEY (PID) REFERENCES pa (iD)', 'INSERT INTO ch VALUES (8)',
	]);
	assert.match(a[3], /1452/);
	assert.deepEqual(a[4], []);
	ok(a.slice(5, 7));
	assert.match(a[7], /FOREIGN KEY constraint failed|1452/);
});

// D1 and the Durable Object refuse a temporary table. The dump import makes them, on PDO SQLite.
test('a key of a temporary table finds its column in any letter case, on native PDO', { skip }, async () => {
	const a = await run('native', [
		'CREATE TABLE t (other int)', 'CREATE TEMPORARY TABLE t (id int NOT NULL, UserId int, n int, PRIMARY KEY (ID), KEY (userid), UNIQUE KEY u (USERID))',
		'CREATE INDEX c ON t (N)', 'ALTER TABLE t ADD COLUMN M int, ADD KEY k (m)', 'SHOW CREATE TABLE t', 'INSERT INTO t (id, UserId) VALUES (1, 5)',
		'INSERT INTO t (id, UserId) VALUES (2, 5)',
	]);
	ok(a.slice(0, 6));
	for (const key of ['PRIMARY KEY (`id`)', 'KEY `UserId` (`UserId`)', 'UNIQUE KEY `u` (`UserId`)', 'KEY `c` (`n`)', 'KEY `k` (`M`)']) {
		assert.ok(a[4][0][1].includes(key), key + ' in ' + a[4][0][1]);
	}
	assert.match(a[6], DUPLICATE);
});
