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
before(() => {
	if (skip) return;
	assert.ok(patches.includes('patch-not-null.py'), 'the build applies the patch');
	work = mkdtempSync(join(tmpdir(), 'not-null-'));
	driver = join(work, 'patched');
	mkdirSync(driver);
	assert.equal(spawnSync('cp', ['-RL', plugin + '/.', driver]).status, 0, 'cp -RL'); // as build.sh does
	for (const p of patches) assert.equal(spawnSync('python3', ['-I', here('../php/' + p), join(driver, engineFile)]).status, 0, p);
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
