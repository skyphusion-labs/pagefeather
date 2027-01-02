// node --test runtime/tests/driver-not-null.test.mjs  (pagefeather#5300; needs the driver checkout build.sh fetches)
// A copy of the pinned driver gets every driver patch that build.sh applies. driver-rebuild-list.php runs the
// statements on D1_PDO, and this process answers each message with index/php-message.mjs on node:sqlite. 'bunny' and
// 'd1' commit each statement by itself ('d1' does not turn foreign keys off); 'list' sends the change as one commit.
// The expected answers are those of MySQL 8.4.13 in strict mode and with sql_mode = '', measured on a server.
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
let driver;
let without; // the same copy without this patch
before(() => {
	if (skip) return;
	assert.ok(patches.includes('patch-not-null.py'), 'the build applies the patch');
	work = mkdtempSync(join(tmpdir(), 'not-null-'));
	driver = join(work, 'patched');
	without = join(work, 'without');
	for (const [to, list] of [[driver, patches], [without, patches.filter((p) => p !== 'patch-not-null.py' && p !== 'patch-drop-add.py')]] /* patch-drop-add.py needs its text */) {
		mkdirSync(to);
		assert.equal(spawnSync('cp', ['-RL', plugin + '/.', to]).status, 0, 'cp -RL'); // as build.sh does
		for (const p of list) assert.equal(spawnSync('python3', ['-I', here('../php/' + p), join(to, engineFile)]).status, 0, p);
	}
});
after(() => { if (work) rmSync(work, { recursive: true, force: true }); });

// writes: each statement that reached the database and is not a read.
function openObject(mode) {
	const d = new DatabaseSync(':memory:', { limits: { sqlLength: 100000 } });
	const writes = [];
	const commit = () => { if (d.isTransaction) d.exec('COMMIT'); };
	const exec = (sql, ...params) => {
		const ignored = mode === 'd1' && /^\s*PRAGMA\s+foreign_keys\s*=\s*OFF/i.test(sql);
		if (/^\s*(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i.test(sql)) writes.push(sql);
		const st = d.prepare(ignored ? 'SELECT 1 WHERE 0' : sql);
		const cols = st.columns().map((c) => c.name);
		let rows = [];
		let changes = 0;
		if (cols.length) { st.setReturnArrays(true); rows = st.all(...params); } else changes = Number(st.run(...params).changes);
		return { columnNames: cols, rowsRead: rows.length, rowsWritten: changes, raw: () => rows[Symbol.iterator](), toArray: () => rows.map((r) => Object.fromEntries(cols.map((c, i) => [c, r[i]]))), one: () => Object.fromEntries(cols.map((c, i) => [c, rows[0][i]])) };
	};
	const storage = {
		async sync() { commit(); },
		transactionSync(fn) {
			const own = !d.isTransaction;
			if (own) d.exec('BEGIN');
			d.exec('SAVEPOINT ts');
			try { const r = fn(); d.exec('RELEASE ts'); return r; } catch (e) { d.exec('ROLLBACK TO ts'); d.exec('RELEASE ts'); throw e; } finally { if (own) commit(); }
		},
	};
	resettable(storage, () => assert.fail('the object was reset'));
	return { d, mode, writes, storage, db: { exec, databaseSize: 4096 } };
}

// The statements in one PHP run on o. One answer for each: its rows, or the error text.
async function run(o, statements) {
	const dbState = createDbState();
	Object.assign(dbState, { sqlDb: o.db, sqlStorage: o.storage, undoLog: null });
	const state = { runEpoch: 0, dbState, undo: () => null, fault: createFaultState(), stats: { calls: 0, ms: 0, log: [], rowsRead: 0, rowsWritten: 0, dbTables: {} }, ENV: {}, phpLock: { progress() {} }, mailState: {}, noteFailure() {} };
	const php = spawn('php', [here('./driver-rebuild-list.php'), driver, o.mode === 'list' ? 'list' : 'plain', JSON.stringify(statements), ''], { stdio: ['pipe', 'pipe', 'pipe'] });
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

// Every table with its schema text, its indexes and its rows, the driver's catalog too.
const allRows = (o, sql) => {
	const st = o.d.prepare(sql);
	st.setReadBigInts(true);
	return st.all().map((r) => JSON.stringify(r, (k, v) => (typeof v === 'bigint' ? `${v}` : v))).sort();
};
const snapshot = (o) => o.d.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY type, name").all()
	.map((x) => ({ ...x, rows: x.type === 'table' ? allRows(o, `SELECT * FROM "${x.name}"`) : null }));

const STRICT = "SET sql_mode = 'STRICT_TRANS_TABLES'";
const ZERO_DATE = "SET sql_mode = 'STRICT_TRANS_TABLES,NO_ZERO_DATE'";
const LOOSE = "SET sql_mode = ''";
const NUMBERS = ['CREATE TABLE t (a int, b varchar(9))', "INSERT INTO t VALUES (NULL, 'x'), (NULL, 'y')"];
const NUMBERED = [['1', 'x'], ['2', 'y']];
const Z = ['CREATE TABLE z (id int NOT NULL, a int, PRIMARY KEY (id))', 'INSERT INTO z VALUES (1, 1), (2, 2)'];
const one = (type, value) => [`CREATE TABLE z (id int NOT NULL, v ${type}, PRIMARY KEY (id))`, `INSERT INTO z VALUES (1, ${value})`];
const PARENT = (rows) => ['CREATE TABLE p (id int NOT NULL, PRIMARY KEY (id))', `INSERT INTO p VALUES ${rows}`];
const CHILD = [...PARENT('(1)'), 'CREATE TABLE c (id int NOT NULL, pid int, PRIMARY KEY (id), KEY k (pid))', 'INSERT INTO c VALUES (1, NULL)'];

// [sql_mode, setup, statement, the error]
const REFUSED = {
	'a new date column under NO_ZERO_DATE': [ZERO_DATE, Z, 'ALTER TABLE z ADD COLUMN e date NOT NULL', /1292 Incorrect date value: '0000-00-00' for column 'e'/],
	'a new datetime column under NO_ZERO_DATE': [ZERO_DATE, Z, 'ALTER TABLE z ADD COLUMN e datetime(3) NOT NULL', /1292 Incorrect datetime value: '0000-00-00 00:00:00' for column 'e'/],
	'MODIFY to NOT NULL over a NULL': [STRICT, one('varchar(9)', 'NULL'), 'ALTER TABLE z MODIFY v varchar(9) NOT NULL', /1138 Invalid use of NULL value/],
	'MODIFY to NOT NULL with a DEFAULT over a NULL': [STRICT, one('int', 'NULL'), 'ALTER TABLE z MODIFY v int NOT NULL DEFAULT 5', /1138 Invalid use of NULL value/],
	'CHANGE to NOT NULL over a NULL': [STRICT, one('int', 'NULL'), 'ALTER TABLE z CHANGE v w int NOT NULL', /1138 Invalid use of NULL value/],
	'a text that is no number, to int': [STRICT, one('varchar(9)', "'abc'"), 'ALTER TABLE z MODIFY v int', /1366 Incorrect integer value for column 'v'/],
	'a text that starts with a number, to int': [STRICT, one('varchar(9)', "'1a'"), 'ALTER TABLE z CHANGE v w int', /1366 Incorrect integer value for column 'w'/],
	'an empty text, to int': [STRICT, one('varchar(9)', "''"), 'ALTER TABLE z MODIFY v int', /1366 Incorrect integer value for column 'v'/],
	'a text that is no number, to double': [STRICT, one('varchar(9)', "'abc'"), 'ALTER TABLE z MODIFY v double', /1366 Incorrect double value for column 'v'/],
	'a text that is no number, to int, not strict': [LOOSE, one('varchar(9)', "'abc'"), 'ALTER TABLE z MODIFY v int', /1235 .*column 'v'/],
	'a text with a fraction, to int': [STRICT, one('varchar(9)', "'1.5'"), 'ALTER TABLE z MODIFY v int', /1235 .*column 'v'/],
	'a decimal with a fraction, to int': [STRICT, one('decimal(5,2)', '1.25'), 'ALTER TABLE z MODIFY v int', /1235 .*column 'v'/],
	'a number past the range of bigint': [STRICT, one('varchar(30)', "'99999999999999999999'"), 'ALTER TABLE z MODIFY v bigint', /1235 .*column 'v'/],
	'a binary value, to int': [STRICT, one('varbinary(9)', "'12'"), 'ALTER TABLE z MODIFY v int', /1235 .*column 'v'/],
	'a value that does not fit, with ADD UNIQUE KEY': [LOOSE, one('varchar(9)', "'abc'"), 'ALTER TABLE z MODIFY v int, ADD UNIQUE KEY (v)', /1235 .*column 'v'/],
	'a new primary key column on a table of two rows': [STRICT, ['CREATE TABLE z (id int NOT NULL, a int)', 'INSERT INTO z VALUES (1, 1), (2, 2)'],
		'ALTER TABLE z ADD COLUMN e int NOT NULL PRIMARY KEY', /1062 Duplicate entry '0' for key 'PRIMARY'/],
	'a new column and ADD PRIMARY KEY on it, two rows': [LOOSE, ['CREATE TABLE z (id int NOT NULL, a int)', 'INSERT INTO z VALUES (1, 1), (2, 2)'],
		'ALTER TABLE z ADD COLUMN e int, ADD PRIMARY KEY (e)', /1062 Duplicate entry '0' for key 'PRIMARY'/],
	'ADD PRIMARY KEY over a NULL': [STRICT, ['CREATE TABLE z (id int NOT NULL, a int)', 'INSERT INTO z VALUES (1, NULL)'],
		'ALTER TABLE z ADD PRIMARY KEY (a)', /1138 Invalid use of NULL value/],
	'a new NOT NULL key column with no parent 0': [STRICT, [...PARENT('(1)'), 'CREATE TABLE c (id int NOT NULL, PRIMARY KEY (id))', 'INSERT INTO c VALUES (1)'],
		'ALTER TABLE c ADD COLUMN q int NOT NULL, ADD FOREIGN KEY (q) REFERENCES p (id)', /1452 Cannot add or update a child row/],
	'a NULL that becomes 0 in a new foreign key with no parent 0': [LOOSE, CHILD, 'ALTER TABLE c MODIFY pid int NOT NULL, ADD FOREIGN KEY (pid) REFERENCES p (id)', /1452 Cannot add or update a child row/],
	'a number below the range of bigint': [STRICT, one('varchar(30)', "'-9223372036854775809'"), 'ALTER TABLE z MODIFY v bigint', /1235 .*column 'v'/],
	'NOT NULL DEFAULT NULL on a new column': [LOOSE, Z, 'ALTER TABLE z ADD COLUMN e int NOT NULL DEFAULT NULL', /1067 Invalid default value for 'e'/],
	'DEFAULT NULL NOT NULL on a new column': [STRICT, Z, 'ALTER TABLE z ADD COLUMN e int DEFAULT NULL NOT NULL', /1067 Invalid default value for 'e'/],
	'DEFAULT NULL PRIMARY KEY on a new column': [STRICT, ['CREATE TABLE z (id int NOT NULL)', 'INSERT INTO z VALUES (1)'],
		'ALTER TABLE z ADD COLUMN e int DEFAULT NULL PRIMARY KEY', /1067 Invalid default value for 'e'/],
	'a new spatial column': [LOOSE, Z, 'ALTER TABLE z ADD COLUMN e point NOT NULL', /1138 Invalid use of NULL value/],
	'a spatial column to NOT NULL over a NULL': [LOOSE, one('geometry', 'NULL'), 'ALTER TABLE z MODIFY v geometry NOT NULL', /1138 Invalid use of NULL value/],
	'a spatial column, CHANGE to NOT NULL over a NULL': [STRICT, one('polygon', 'NULL'), 'ALTER TABLE z CHANGE v w polygon NOT NULL', /1138 Invalid use of NULL value/],
	'MODIFY ... PRIMARY KEY over a NULL, not strict': [LOOSE, ['CREATE TABLE z (id int NOT NULL, a int)', 'INSERT INTO z VALUES (1, NULL), (2, NULL)'],
		'ALTER TABLE z MODIFY a int PRIMARY KEY', /1138 Invalid use of NULL value/],
	'two rows, a new NOT NULL column with ADD UNIQUE KEY': [STRICT, Z, 'ALTER TABLE z ADD COLUMN e int NOT NULL, ADD UNIQUE KEY (e)', /1062 /],
	'two rows, a new NOT NULL UNIQUE column, not strict': [LOOSE, Z, 'ALTER TABLE z ADD COLUMN e int NOT NULL UNIQUE', /1062 /],
};

// Point 1: one value in place of each NULL would make rows equal in a unique key. [setup, statement, an INSERT that the key refuses after]
const KEYED = (type, rows, key = 'UNIQUE KEY ua (a)') => [`CREATE TABLE t (id int NOT NULL, a ${type}, PRIMARY KEY (id), ${key})`, `INSERT INTO t VALUES ${rows}`];
const NULLS = '(1, NULL), (2, NULL)';
const PAIR = (rows) => ['CREATE TABLE t (id int NOT NULL, a int, b int, PRIMARY KEY (id), UNIQUE KEY u (a, b))', `INSERT INTO t VALUES ${rows}`];
const PLAIN = ['CREATE TABLE t (id int NOT NULL, a int, PRIMARY KEY (id))', `INSERT INTO t VALUES ${NULLS}`];
const UNIQUE = {
	int: [KEYED('int', '(1, NULL), (2, NULL), (3, 5)'), 'ALTER TABLE t MODIFY a int NOT NULL', 'INSERT INTO t VALUES (9, 5)'],
	varchar: [KEYED('varchar(9)', "(1, NULL), (2, NULL), (3, 'q')"), 'ALTER TABLE t MODIFY a varchar(9) NOT NULL', "INSERT INTO t VALUES (9, 'q')"],
	datetime: [KEYED('datetime', "(1, NULL), (2, NULL), (3, '2026-01-02 03:04:05')"), 'ALTER TABLE t MODIFY a datetime NOT NULL', "INSERT INTO t VALUES (9, '2026-01-02 03:04:05')"],
	timestamp: [KEYED('timestamp NULL', "(1, NULL), (2, NULL), (3, '2026-01-02 03:04:05')"), 'ALTER TABLE t MODIFY a timestamp NOT NULL', "INSERT INTO t VALUES (9, '2026-01-02 03:04:05')"],
	'CHANGE with a new name': [KEYED('int', '(1, NULL), (2, NULL), (3, 5)'), 'ALTER TABLE t CHANGE a z int NOT NULL', 'INSERT INTO t VALUES (9, 5)'],
	'a composite key, one column': [PAIR('(1, 1, NULL), (2, 2, NULL), (3, 5, 5)'), 'ALTER TABLE t MODIFY b int NOT NULL', 'INSERT INTO t VALUES (9, 5, 5)'],
	'a composite key, both columns': [PAIR('(1, NULL, NULL), (2, NULL, NULL), (3, 5, 5)'), 'ALTER TABLE t MODIFY a int NOT NULL, MODIFY b int NOT NULL', 'INSERT INTO t VALUES (9, 5, 5)'],
	'a prefix key': [KEYED('varchar(40)', "(1, NULL), (2, NULL), (3, 'q')", 'UNIQUE KEY ua (a(5))'), 'ALTER TABLE t MODIFY a varchar(40) NOT NULL', "INSERT INTO t VALUES (9, 'q')"],
	'NOT NULL DEFAULT 7': [KEYED('int', '(1, NULL), (2, NULL), (3, 5)'), 'ALTER TABLE t MODIFY a int NOT NULL DEFAULT 7', 'INSERT INTO t VALUES (9, 5)'],
	'one NULL beside a 0': [KEYED('int', '(1, NULL), (2, 0)'), 'ALTER TABLE t MODIFY a int NOT NULL', 'INSERT INTO t VALUES (9, 0)'],
	'MODIFY ... UNIQUE': [PLAIN, 'ALTER TABLE t MODIFY a int NOT NULL UNIQUE', null],
	'MODIFY and ADD UNIQUE KEY in other letter case': [PLAIN, 'ALTER TABLE t MODIFY a int NOT NULL, ADD UNIQUE KEY (A)', null],
	'CHANGE and ADD CONSTRAINT UNIQUE': [PLAIN, 'ALTER TABLE t CHANGE a z int NOT NULL, ADD CONSTRAINT c UNIQUE (z)', null],
};

const TYPES = [['int', '0'], ['bigint unsigned', '0'], ['decimal(6,2)', '0'], ['double', '0'], ['bit(4)', '0'], ['varchar(5)', ''], ['text', ''], ['blob', ''],
	['varbinary(3)', ''], ["enum('b','a')", 'b'], ["set('x','y')", ''], ['json', 'null'], ['date', '0000-00-00'], ['datetime', '0000-00-00 00:00:00'],
	['timestamp', '0000-00-00 00:00:00'], ['time', '00:00:00'], ['year', '0000']];
const EACH_TYPE = `ALTER TABLE z ADD (${TYPES.map(([type], i) => `c${i} ${type} NOT NULL`).join(', ')})`;
const EACH_SELECT = `SELECT ${TYPES.map((t, i) => `c${i}`).join(', ')} FROM z ORDER BY id`;
// A number column reads as a number of its own form: 0, 0.0, '0'.
const same = (got, want) => assert.deepEqual(got.map((v) => (/^0(\.0+)?$/.test(v) ? '0' : v)), want);

// [sql_mode, setup, statement, then, the answer of each of then (a regular expression for an error)]
const TAKEN = {
	'ADD COLUMN int NOT NULL': [STRICT, Z, 'ALTER TABLE z ADD COLUMN e int NOT NULL', ['SELECT id, a, e FROM z ORDER BY id'], [[['1', '1', '0'], ['2', '2', '0']]]],
	'a new primary key column on a table of one row': [STRICT, ['CREATE TABLE z (id int NOT NULL)', 'INSERT INTO z VALUES (1)'],
		'ALTER TABLE z ADD COLUMN e int NOT NULL PRIMARY KEY', ['SELECT id, e FROM z'], [[['1', '0']]]],
	'a new column and ADD PRIMARY KEY on it, one row': [STRICT, ['CREATE TABLE z (id int NOT NULL)', 'INSERT INTO z VALUES (1)'],
		'ALTER TABLE z ADD COLUMN e int, ADD PRIMARY KEY (e)', ['SELECT id, e FROM z'], [[['1', '0']]]],
	'a primary key of a column that is there and a new one': [STRICT, ['CREATE TABLE z (id int NOT NULL)', 'INSERT INTO z VALUES (1), (2)'],
		'ALTER TABLE z ADD COLUMN e int NOT NULL, ADD PRIMARY KEY (id, e)', ['SELECT id, e FROM z ORDER BY id'], [[['1', '0'], ['2', '0']]]],
	'ADD COLUMN NOT NULL with another change': [STRICT, Z, 'ALTER TABLE z ADD COLUMN e varchar(3) NOT NULL, MODIFY a int NOT NULL, ADD KEY k (a)', ['SELECT id, a, e FROM z ORDER BY id'], [[['1', '1', ''], ['2', '2', '']]]],
	'a new date column of an empty table under NO_ZERO_DATE': [ZERO_DATE, [Z[0]], 'ALTER TABLE z ADD COLUMN e date NOT NULL', ['SELECT * FROM z'], [[]]],
	'a new timestamp column under NO_ZERO_DATE': [ZERO_DATE, Z, 'ALTER TABLE z ADD COLUMN e timestamp NOT NULL', ['SELECT e FROM z ORDER BY id'], [[['0000-00-00 00:00:00'], ['0000-00-00 00:00:00']]]],
	'a new column with a DEFAULT': [STRICT, Z, 'ALTER TABLE z ADD COLUMN e int NOT NULL DEFAULT 7', ['SELECT e FROM z ORDER BY id'], [[['7'], ['7']]]],
	'MODIFY to NOT NULL with no NULL': [STRICT, one('int', '3'), 'ALTER TABLE z MODIFY v int NOT NULL', ['SELECT v FROM z'], [[['3']]]],
	'a text that is a whole number, to int': [STRICT, one('varchar(9)', "' 7 '"), 'ALTER TABLE z MODIFY v int', ['SELECT v FROM z'], [[['7']]]],
	'a text with an exponent, to int': [STRICT, one('varchar(9)', "'1e2'"), 'ALTER TABLE z MODIFY v int', ['SELECT v FROM z'], [[['100']]]],
	"the text '7.0', to int": [LOOSE, one('varchar(9)', "'7.0'"), 'ALTER TABLE z MODIFY v int', ['SELECT v FROM z'], [[['7']]]],
	'a double that is whole, to bigint': [STRICT, one('double', '2'), 'ALTER TABLE z MODIFY v bigint', ['SELECT v FROM z'], [[['2']]]],
	'an int, to varchar': [STRICT, one('int', '12'), 'ALTER TABLE z MODIFY v varchar(9)', ['SELECT v FROM z'], [[['12']]]],
	'a NULL that stays, to int': [STRICT, one('varchar(9)', 'NULL'), 'ALTER TABLE z MODIFY v int', ['SELECT v FROM z'], [[[null]]]],
	'MODIFY to NOT NULL over a NULL, not strict': [LOOSE, one('varchar(9)', 'NULL'), 'ALTER TABLE z MODIFY v varchar(9) NOT NULL', ['SELECT v FROM z'], [[['']]]],
	'MODIFY to NOT NULL with a DEFAULT over a NULL, not strict': [LOOSE, one('int', 'NULL'), 'ALTER TABLE z MODIFY v int NOT NULL DEFAULT 5', ['SELECT v FROM z', 'INSERT INTO z (id) VALUES (2)', 'SELECT v FROM z WHERE id = 2'], [[['0']], [], [['5']]]],
	'CHANGE to NOT NULL over a NULL, not strict': [LOOSE, one('datetime', 'NULL'), 'ALTER TABLE z CHANGE v w datetime NOT NULL', ['SELECT w FROM z'], [[['0000-00-00 00:00:00']]]],
	'MODIFY of an enum to NOT NULL over a NULL, not strict': [LOOSE, one("enum('b','a')", 'NULL'), "ALTER TABLE z MODIFY v enum('b','a') NOT NULL", ['SELECT v FROM z'], [[['']]]],
	'a NULL that becomes 0 in a new foreign key with a parent 0': [LOOSE, [...PARENT('(0), (1)'), ...CHILD.slice(2)], 'ALTER TABLE c MODIFY pid int NOT NULL, ADD FOREIGN KEY (pid) REFERENCES p (id)', ['SELECT pid FROM c'], [[['0']]]],
	'a new NOT NULL key column with a parent 0': [STRICT, [...PARENT('(0)'), 'CREATE TABLE c (id int NOT NULL, PRIMARY KEY (id))', 'INSERT INTO c VALUES (1)'],
		'ALTER TABLE c ADD COLUMN q int NOT NULL, ADD FOREIGN KEY (q) REFERENCES p (id)', ['SELECT q FROM c'], [[['0']]]],
	'MODIFY to AUTO_INCREMENT and ADD PRIMARY KEY over NULLs': [LOOSE, NUMBERS, 'ALTER TABLE t MODIFY a int NOT NULL AUTO_INCREMENT, ADD PRIMARY KEY (a)', ['SELECT a, b FROM t ORDER BY a'], [NUMBERED]],
	'ADD PRIMARY KEY written before MODIFY to AUTO_INCREMENT': [STRICT, NUMBERS, 'ALTER TABLE t ADD PRIMARY KEY (a), MODIFY a int NOT NULL AUTO_INCREMENT', ['SELECT a, b FROM t ORDER BY a'], [NUMBERED]],
	'CHANGE to AUTO_INCREMENT and ADD PRIMARY KEY over NULLs': [LOOSE, NUMBERS, 'ALTER TABLE t CHANGE a z bigint NOT NULL AUTO_INCREMENT, ADD PRIMARY KEY (z)', ['SELECT z, b FROM t ORDER BY z'], [NUMBERED]],
	'MODIFY to SERIAL and ADD PRIMARY KEY over NULLs': [STRICT, NUMBERS, 'ALTER TABLE t MODIFY a SERIAL, ADD PRIMARY KEY (a)', ['SELECT a, b FROM t ORDER BY a'], [NUMBERED]],
	'DROP PRIMARY KEY, CHANGE to AUTO_INCREMENT, ADD PRIMARY KEY': [LOOSE, ['CREATE TABLE t (id int NOT NULL, a int, PRIMARY KEY (id))', 'INSERT INTO t VALUES (1, NULL), (2, NULL)'],
		'ALTER TABLE t DROP PRIMARY KEY, CHANGE a z int NOT NULL AUTO_INCREMENT, ADD PRIMARY KEY (z)', ['SELECT id, z FROM t ORDER BY id'], [[['1', '1'], ['2', '2']]]],
	'a negative zero text, to int': [STRICT, one('varchar(9)', "'-0.00'"), 'ALTER TABLE z MODIFY v int', ['SELECT v FROM z'], [[['0']]]],
	'a negative zero decimal, to int': [STRICT, one('decimal(5,2)', '-0.0'), 'ALTER TABLE z MODIFY v int', ['SELECT v FROM z'], [[['0']]]],
	'a negative zero double, to bigint': [LOOSE, one('double', '-0.0'), 'ALTER TABLE z MODIFY v bigint', ['SELECT v FROM z'], [[['0']]]],
	'the lowest bigint, as a text': [STRICT, one('varchar(30)', "'-9223372036854775808'"), 'ALTER TABLE z MODIFY v bigint', ['SELECT CAST(v AS CHAR) FROM z'], [[['-9223372036854775808']]]],
	'NOT NULL DEFAULT NULL on an empty table': [STRICT, [Z[0]], 'ALTER TABLE z ADD COLUMN e int NOT NULL DEFAULT NULL', ['SELECT * FROM z'], [[]]],
	'a default that is an expression with NULL in it': [STRICT, Z, 'ALTER TABLE z ADD COLUMN e int NOT NULL DEFAULT (IFNULL(NULL, 4))', ['SELECT e FROM z ORDER BY id'], [[['4'], ['4']]]],
	'a new spatial column on an empty table': [STRICT, [Z[0]], 'ALTER TABLE z ADD COLUMN e point NOT NULL', ['SELECT * FROM z'], [[]]],
	'a NULL in a column with a key that is not unique': [LOOSE, ['CREATE TABLE t (id int NOT NULL, a int, PRIMARY KEY (id), KEY k (a))', 'INSERT INTO t VALUES (1, NULL), (2, NULL)'],
		'ALTER TABLE t MODIFY a int NOT NULL', ['SELECT a FROM t'], [[['0'], ['0']]]],
	'one row, a new NOT NULL column with ADD UNIQUE KEY': [STRICT, one('int', '1'), 'ALTER TABLE z ADD COLUMN e int NOT NULL, ADD UNIQUE KEY (e)', ['SELECT e FROM z'], [[['0']]]],
	'one row, a new NOT NULL UNIQUE column': [LOOSE, one('int', '1'), 'ALTER TABLE z ADD COLUMN e int NOT NULL UNIQUE', ['SELECT e FROM z'], [[['0']]]],
	'a unique column with no NULL': [LOOSE, KEYED('int', '(1, 1), (2, 2)'), 'ALTER TABLE t MODIFY a int NOT NULL', ['SELECT a FROM t ORDER BY a'], [[['1'], ['2']]]],
};

for (const mode of ['bunny', 'd1', 'list']) {
	for (const [name, [sqlMode, setup, statement, error]] of Object.entries(REFUSED)) {
		test(`#5300 ${mode}: refused before the first write: ${name}`, { skip }, async () => {
			const o = openObject(mode);
			for (const a of await run(o, setup)) assert.equal(typeof a, 'object', a);
			const before = snapshot(o);
			o.writes.length = 0;
			const answer = (await run(o, [sqlMode, statement])).at(-1);
			// With one list the object checks the foreign keys itself, at the commit, and takes the list back.
			const byObject = mode === 'list' && /1452/.test(error.source);
			assert.match(String(answer), byObject ? /FOREIGN KEY constraint failed/ : error, JSON.stringify(answer));
			if (!byObject) assert.deepEqual(o.writes, []);
			assert.deepEqual(snapshot(o), before);
		});
	}
	for (const [name, [sqlMode, setup, statement, then, answers]] of Object.entries(TAKEN)) {
		test(`#5300 ${mode}: taken: ${name}`, { skip }, async () => {
			const o = openObject(mode);
			for (const a of await run(o, setup)) assert.equal(typeof a, 'object', a);
			const [, answer, ...rest] = await run(o, [sqlMode, statement, ...then]);
			assert.equal(typeof answer, 'object', answer);
			assert.deepEqual(rest.map((r, i) => (Array.isArray(answers[i]) && answers[i].length === 0 && then[i].startsWith('INSERT') ? [] : r)), answers);
		});
	}
	for (const [sqlModeName, sqlMode] of [['strict', STRICT], ['not strict', LOOSE]]) {
		test(`#5300 ${mode}: taken: a new NOT NULL column of each type, ${sqlModeName}`, { skip }, async () => {
			const o = openObject(mode);
			const [, , , added, rows] = await run(o, [...Z, sqlMode, EACH_TYPE, EACH_SELECT]);
			assert.equal(typeof added, 'object', added);
			assert.equal(rows.length, 2, rows);
			for (const row of rows) same(row, TYPES.map(([, want]) => (/^0(\.0+)?$/.test(want) ? '0' : want)));
		});
	}
	for (const [name, [setup, statement, duplicate]] of Object.entries(UNIQUE)) {
		for (const [sqlModeName, sqlMode] of [['strict', STRICT], ['not strict', LOOSE]]) {
			test(`#5300 ${mode}: a NULL in a unique key, ${sqlModeName}: ${name}`, { skip }, async () => {
				const o = openObject(mode);
				for (const a of await run(o, setup)) assert.equal(typeof a, 'object', a);
				const before = snapshot(o);
				o.writes.length = 0;
				const [, answer] = await run(o, [sqlMode, statement]);
				assert.match(String(answer), /1138 Invalid use of NULL value/, JSON.stringify(answer));
				assert.deepEqual(o.writes, []);
				assert.deepEqual(snapshot(o), before);
				if (duplicate) assert.match(String((await run(o, [duplicate]))[0]), /UNIQUE|Duplicate/);
			});
		}
	}
	test(`#5300 ${mode}: a text that another request writes after the check is not written as 0`, { skip }, async () => {
		const o = openObject(mode);
		await run(o, one('varchar(9)', "'7'"));
		const exec = o.db.exec;
		let added = 0;
		o.db.exec = (sql, ...params) => {
			if (/^\s*INSERT INTO .*_wp_sqlite_tmp/.test(sql) && !added) added = o.d.prepare("INSERT INTO z VALUES (2, 'abc')").run().changes;
			return exec(sql, ...params);
		};
		const [answer] = await run(o, ['ALTER TABLE z MODIFY v int']);
		o.db.exec = exec;
		assert.equal(added, 1, 'the row was added during the statement');
		assert.match(String(answer), /cannot store/, JSON.stringify(answer));
		assert.ok(o.d.prepare('SELECT v FROM z').all().every((r) => '0' !== String(r.v)));
	});
	// [SQL mode, the key of the column, the value of b in the row that comes after the check, null when the copy fails]
	const LATE = {
		'strict, a plain column': [STRICT, '', null],
		'strict, a unique column': [STRICT, ', UNIQUE KEY ub (b)', null],
		'not strict, a unique column': [LOOSE, ', UNIQUE KEY ub (b)', null],
		'not strict, a plain column': [LOOSE, '', '0'],
	};
	for (const [name, [sqlMode, key, written]] of Object.entries(LATE)) {
		test(`#5300 ${mode}: a NULL that another request writes after the check: ${name}`, { skip }, async () => {
			const o = openObject(mode);
			await run(o, [`CREATE TABLE t (id int NOT NULL, b int, PRIMARY KEY (id)${key})`, 'INSERT INTO t VALUES (1, 7)']);
			const exec = o.db.exec;
			let added = 0;
			o.db.exec = (sql, ...params) => {
				if (/^\s*INSERT INTO .*_wp_sqlite_tmp/.test(sql) && !added) added = o.d.prepare('INSERT INTO t VALUES (2, NULL)').run().changes;
				return exec(sql, ...params);
			};
			const [, answer] = await run(o, [sqlMode, 'ALTER TABLE t MODIFY b int NOT NULL']);
			o.db.exec = exec;
			assert.equal(added, 1, 'the row was added during the statement');
			const rows = o.d.prepare('SELECT id, b FROM t ORDER BY id').all().map((r) => [String(r.id), null === r.b ? null : String(r.b)]);
			if (null === written) assert.match(String(answer), /NOT NULL constraint failed/, JSON.stringify(answer));
			else assert.equal(typeof answer, 'object', String(answer));
			// With one list, the failure also takes back the row that this test wrote inside it.
			assert.deepEqual(rows, null === written && 'list' === mode ? [['1', '7']] : [['1', '7'], ['2', written]]);
		});
	}
	test(`#5300 ${mode}: a later INSERT without the new column is as before`, { skip }, async () => {
		const o = openObject(mode);
		const a = await run(o, [...Z, LOOSE, 'ALTER TABLE z ADD COLUMN e int NOT NULL', 'INSERT INTO z (id, a) VALUES (8, 8)', 'SELECT e FROM z WHERE id = 8', STRICT, 'INSERT INTO z (id, a) VALUES (9, 9)', 'ALTER TABLE z ADD COLUMN f int']);
		assert.deepEqual(a[5], [['0']], JSON.stringify(a));
		assert.match(String(a[7]), /constraint|default value/i, JSON.stringify(a));
		assert.equal(typeof a[8], 'object', a[8]);
	});
	test(`#5300 ${mode}: MODIFY of a timestamp to NOT NULL over a NULL writes the time now, not strict`, { skip }, async () => {
		const o = openObject(mode);
		const a = await run(o, [...one('timestamp NULL', 'NULL'), LOOSE, 'ALTER TABLE z MODIFY v timestamp NOT NULL', 'SELECT v FROM z']);
		assert.equal(typeof a[3], 'object', a[3]);
		assert.match(a[4][0][0], /^20\d\d-\d\d-\d\d \d\d:\d\d:\d\d$/);
	});
}

// The repairs in docs/guide/limits.md. The driver without this patch makes the broken table, the driver with it runs the
// repair. With one list nothing was broken, so only the plain modes are here. [the failed statement, the repair]
const BROKEN = ['CREATE TABLE p (id int NOT NULL, PRIMARY KEY (id))', 'INSERT INTO p VALUES (1)',
	'CREATE TABLE t (id int NOT NULL, a int, b int, v varchar(9), PRIMARY KEY (id), KEY kb (b))', "INSERT INTO t VALUES (1, NULL, 5, 'abc'), (2, 3, 6, '4')"];
const REPAIRS = {
	'two new columns': ['ALTER TABLE t ADD x int NOT NULL, ADD y int', 'ALTER TABLE t DROP COLUMN x, DROP COLUMN y'],
	'a new column with a unique key': ['ALTER TABLE t ADD x int NOT NULL, ADD UNIQUE KEY ux (x)', 'ALTER TABLE t DROP INDEX ux, DROP COLUMN x'],
	'a new column with a foreign key': ['ALTER TABLE t ADD x int NOT NULL, ADD CONSTRAINT fx FOREIGN KEY (x) REFERENCES p (id)', 'ALTER TABLE t DROP FOREIGN KEY fx, DROP COLUMN x'],
	'MODIFY to NOT NULL': ['ALTER TABLE t MODIFY a int NOT NULL', 'ALTER TABLE t MODIFY a int NULL'],
	'MODIFY to NOT NULL and a new column': ['ALTER TABLE t MODIFY a int NOT NULL, ADD x int NOT NULL', 'ALTER TABLE t MODIFY a int NULL, DROP COLUMN x'],
	'CHANGE and a new column': ['ALTER TABLE t CHANGE b c int, ADD x int NOT NULL', 'ALTER TABLE t CHANGE c b int, DROP COLUMN x'],
	'a number type over a text': ['ALTER TABLE t MODIFY v int', 'ALTER TABLE t MODIFY v varchar(9)'],
};
for (const mode of ['bunny', 'd1']) {
	for (const [name, [failed, repair]] of Object.entries(REPAIRS)) {
		test(`#5300 ${mode}: the repair in limits.md: ${name}`, { skip }, async () => {
			const o = openObject(mode);
			const patched = driver;
			try {
				driver = without;
				await run(o, BROKEN);
				assert.equal(typeof (await run(o, [STRICT, failed]))[1], 'string', 'the old driver fails');
			} finally {
				driver = patched;
			}
			// The repair can answer "no such column" and still repair the record, so the next statements are the test.
			await run(o, [repair]);
			const [columns, later, rows] = await run(o, ['SHOW COLUMNS FROM t', 'ALTER TABLE t ADD z int', 'SELECT id, a, b, v FROM t ORDER BY id']);
			assert.deepEqual(columns.map((c) => c[0]), ['id', 'a', 'b', 'v'], JSON.stringify(columns));
			assert.equal(typeof later, 'object', later);
			assert.deepEqual(rows, [['1', null, '5', 'abc'], ['2', '3', '6', '4']]);
		});
	}
}
