// node --test runtime/tests/driver-orphan-check.test.mjs  (pagefeather#5246; needs the driver checkout build.sh fetches)
// A copy of the pinned driver gets every driver patch that build.sh applies. driver-rebuild-list.php runs the
// statements on D1_PDO one at a time, and each commits by itself; this process answers each message with
// index/php-message.mjs on node:sqlite. 'bunny' turns foreign keys off when asked, 'd1' does not. The expected answers
// are those of MySQL 8.4, by its documentation; no MySQL server ran them.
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
let driver;
let without; // the driver with every patch but this one
let withoutNotIn; // this patch, with NOT EXISTS for every parent
before(() => {
	if (skip) return;
	assert.ok(patches.includes('patch-orphan-check.py'), 'the build applies the patch');
	work = mkdtempSync(join(tmpdir(), 'orphan-check-'));
	driver = join(work, 'patched');
	without = join(work, 'without');
	withoutNotIn = join(work, 'exists');
	// patch-charset.py needs the text of the patch that the control leaves out, so the control leaves it out too.
	// patch-not-null.py adds its check before the check of that patch, so the control leaves it out too.
	for (const [to, list] of [[driver, patches], [without, patches.filter((p) => !['patch-orphan-check.py', 'patch-charset.py', 'patch-not-null.py', 'patch-drop-add.py'].includes(p))], [withoutNotIn, patches]]) {
		mkdirSync(to);
		assert.equal(spawnSync('cp', ['-RL', plugin + '/.', to]).status, 0, 'cp -RL'); // as build.sh does
		for (const p of list) assert.equal(spawnSync('python3', ['-I', here('../php/' + p), join(to, engineFile)]).status, 0, p);
	}
	const file = join(withoutNotIn, engineFile);
	const source = readFileSync(file, 'utf8');
	assert.ok(source.includes('$missing = $by_list'), 'the choice to turn off is there');
	writeFileSync(file, source.replace('$missing = $by_list', '$missing = false'));
});
after(() => { if (work) rmSync(work, { recursive: true, force: true }); });

function openObject(mode) {
	const d = new DatabaseSync(':memory:', { limits: { sqlLength: 100000 } });
	const commit = () => { if (d.isTransaction) d.exec('COMMIT'); };
	const exec = (sql, ...params) => {
		const ignored = mode === 'd1' && /^\s*PRAGMA\s+foreign_keys\s*=\s*OFF/i.test(sql);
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
	return { d, storage, db: { exec, databaseSize: 4096 } };
}

// The statements in one PHP run on o. One answer for each: its rows, or the error text.
async function run(o, statements, from = driver) {
	const dbState = createDbState();
	Object.assign(dbState, { sqlDb: o.db, sqlStorage: o.storage, undoLog: null });
	const state = { runEpoch: 0, dbState, undo: () => null, fault: createFaultState(), stats: { calls: 0, ms: 0, log: [], rowsRead: 0, rowsWritten: 0, dbTables: {} }, ENV: {}, phpLock: { progress() {} }, mailState: {}, noteFailure() {} };
	const php = spawn('php', [here('./driver-rebuild-list.php'), from, 'plain', JSON.stringify(statements), ''], { stdio: ['pipe', 'pipe', 'pipe'] });
	let err = '';
	php.stderr.on('data', (c) => { err += c; });
	php.stdin.on('error', () => {});
	const closed = new Promise((resolve) => php.on('close', resolve));
	const results = [];
	for await (const line of createInterface({ input: php.stdout })) {
		if (line.startsWith('@result ')) results.push(JSON.parse(line.slice(8)));
		else if (line.startsWith('@call ')) {
			// D1, Bunny Database and Deno do not read the keysOff mark: only the object does.
			const { keysOff, ...sent } = JSON.parse(line.slice(6));
			php.stdin.write((await routePhpMessage(state, JSON.stringify(sent), 0)).replace(/\n/g, ' ') + '\n');
		}
		else if (line !== '@ready') err += line + '\n';
	}
	assert.equal(await closed, 0, err);
	assert.doesNotMatch(err, /(Warning|Notice|Deprecated): /, 'PHP said nothing');
	assert.equal(results.length, statements.length, err);
	return results.map((r) => (r.ok ? r.rows : r.error));
}

// The rows as sorted texts; a number past 2^53 stays exact.
const allRows = (o, sql) => {
	const st = o.d.prepare(sql);
	st.setReadBigInts(true);
	return st.all().map((r) => JSON.stringify(r, (k, v) => (typeof v === 'bigint' ? `${v}` : v))).sort();
};
// Every table with its schema text, its indexes and its rows, the driver's catalog too.
const snapshot = (o) => o.d.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY type, name").all()
	.map((x) => ({ ...x, rows: x.type === 'table' ? allRows(o, `SELECT * FROM "${x.name}"`) : null }));

const SELF = ['CREATE TABLE p (id int NOT NULL, up int, PRIMARY KEY (id), KEY u (up))', 'INSERT INTO p VALUES (1, 1), (2, 1), (3, 99)'];
const CHILD = ['CREATE TABLE p (id int NOT NULL, PRIMARY KEY (id))', 'INSERT INTO p VALUES (1)',
	'CREATE TABLE c (id int NOT NULL, pid int, PRIMARY KEY (id), KEY k (pid))', 'INSERT INTO c VALUES (1, 1), (2, 9), (3, NULL)'];
const ADD = 'ALTER TABLE c ADD CONSTRAINT fk FOREIGN KEY (pid) REFERENCES p (id)';
const REFUSED = {
	'a key from a table to itself': [SELF, 'ALTER TABLE p ADD CONSTRAINT zself FOREIGN KEY (up) REFERENCES p (id)'],
	'a key to another table': [CHILD, ADD],
	'a key with no name': [CHILD, 'ALTER TABLE c ADD FOREIGN KEY (pid) REFERENCES p (id)'],
	'with ADD COLUMN in the same statement': [CHILD, 'ALTER TABLE c ADD COLUMN w int, ADD FOREIGN KEY (pid) REFERENCES p (id)'],
	'on a column that the statement renames': [CHILD, 'ALTER TABLE c CHANGE pid parent int, ADD FOREIGN KEY (parent) REFERENCES p (id)'],
	'a new column with a default that has no parent': [CHILD, 'ALTER TABLE c ADD COLUMN q int DEFAULT 7, ADD FOREIGN KEY (q) REFERENCES p (id)'],
	'a key of two columns': [['CREATE TABLE p (a int NOT NULL, b int NOT NULL, PRIMARY KEY (a, b))', 'INSERT INTO p VALUES (1, 1), (2, 2)',
		'CREATE TABLE c (x int, y int)', 'INSERT INTO c VALUES (1, 2)'], 'ALTER TABLE c ADD FOREIGN KEY (x, y) REFERENCES p (a, b)'],
	'letter case that a binary parent column tells apart': [['CREATE TABLE p (id varbinary(5) NOT NULL, PRIMARY KEY (id))', "INSERT INTO p VALUES ('a')",
		'CREATE TABLE c (pid varbinary(5))', "INSERT INTO c VALUES ('A')"], ADD],
	'a temporary table of the parent name has the value, the real one has not': [CHILD, ADD, ['CREATE TEMP TABLE p (id int NOT NULL PRIMARY KEY)', 'INSERT INTO temp.p VALUES (1), (9)']],
};
// [setup, statement, statements past the driver, statements before it through the driver]
const ORPHAN = ['PRAGMA foreign_keys = OFF', 'INSERT INTO c VALUES (2, 9)', 'PRAGMA foreign_keys = ON'];
const HAS_KEY = [...CHILD.slice(0, 2), 'CREATE TABLE c (id int NOT NULL, pid int, PRIMARY KEY (id), KEY k (pid), CONSTRAINT fk FOREIGN KEY (pid) REFERENCES p (id))', 'INSERT INTO c VALUES (1, 1)'];
const TAKEN = {
	'every row has its parent': [[...CHILD, 'DELETE FROM c WHERE id = 2'], ADD],
	'the order of a dump: foreign_key_checks = 0, the child first, the key last': [['SET foreign_key_checks = 0',
		'CREATE TABLE c (id int NOT NULL, pid int, PRIMARY KEY (id), KEY k (pid))', 'CREATE TABLE p (id int NOT NULL, PRIMARY KEY (id))',
		'INSERT INTO c VALUES (1, 1)', 'INSERT INTO p VALUES (1)'], ADD, null, ['SET foreign_key_checks = 0']],
	'foreign_key_checks = 0': [CHILD, ADD, null, ['SET foreign_key_checks = 0']],
	'ADD COLUMN on a table that has an old orphan': [HAS_KEY, 'ALTER TABLE c ADD COLUMN w int', ORPHAN],
	"MODIFY that turns '01' into the parent 1": [['CREATE TABLE p (id int NOT NULL, PRIMARY KEY (id))', 'INSERT INTO p VALUES (1)',
		'CREATE TABLE c (pid varchar(5))', "INSERT INTO c VALUES ('01')"], 'ALTER TABLE c MODIFY pid int, ADD FOREIGN KEY (pid) REFERENCES p (id)'],
	'a new column with no default': [CHILD, 'ALTER TABLE c ADD COLUMN q int, ADD FOREIGN KEY (q) REFERENCES p (id)'],
	'NULL in one column of a key of two': [['CREATE TABLE p (a int NOT NULL, b int NOT NULL, PRIMARY KEY (a, b))', 'INSERT INTO p VALUES (1, 1)',
		'CREATE TABLE c (x int, y int)', 'INSERT INTO c VALUES (1, 1), (5, NULL), (NULL, 5), (NULL, NULL)'], 'ALTER TABLE c ADD FOREIGN KEY (x, y) REFERENCES p (a, b)'],
	'a key from a table to itself, every row with its parent': [[...SELF, 'DELETE FROM p WHERE id = 3', 'INSERT INTO p VALUES (4, NULL)'], 'ALTER TABLE p ADD FOREIGN KEY (up) REFERENCES p (id)'],
	'letter case that the parent column does not tell apart': [['CREATE TABLE p (id varchar(5) NOT NULL, PRIMARY KEY (id))', "INSERT INTO p VALUES ('a')",
		'CREATE TABLE c (pid varchar(5))', "INSERT INTO c VALUES ('A')"], ADD],
	"a text '01' that the parent column reads as 1": [['CREATE TABLE p (id int NOT NULL, PRIMARY KEY (id))', 'INSERT INTO p VALUES (1)',
		'CREATE TABLE c (pid varchar(5))', "INSERT INTO c VALUES ('01')"], ADD],
	'a temporary table of the parent name has not the value, the real one has': [[...CHILD, 'DELETE FROM c WHERE id = 2'], ADD, ['CREATE TEMP TABLE p (id int NOT NULL PRIMARY KEY)']],
};

// The values that the rebuild writes count, not the old ones.
const typed = (p, c, value = 'a') => [`CREATE TABLE p (id ${p} NOT NULL, PRIMARY KEY (id))`, "INSERT INTO p VALUES ('a')", `CREATE TABLE c (pid ${c})`, `INSERT INTO c VALUES ('${value}')`];
const KEY = 'ADD FOREIGN KEY (pid) REFERENCES p (id)';
Object.assign(TAKEN, {
	'MODIFY to the binary type of the parent': [typed('varbinary(5)', 'varchar(5)'), `ALTER TABLE c MODIFY pid varbinary(5), ${KEY}`],
	'MODIFY to the text type of the parent': [typed('varchar(5)', 'varbinary(5)'), `ALTER TABLE c MODIFY pid varchar(5), ${KEY}`],
	'CHANGE to the binary type of the parent': [typed('varbinary(5)', 'varchar(5)'), 'ALTER TABLE c CHANGE pid parent varbinary(5), ADD FOREIGN KEY (parent) REFERENCES p (id)'],
	'a parent column of the same table that the statement changes': [["CREATE TABLE p (id varchar(5) NOT NULL, up varchar(5), PRIMARY KEY (id))", "INSERT INTO p VALUES ('01', '01')"],
		'ALTER TABLE p MODIFY id int NOT NULL, ADD FOREIGN KEY (up) REFERENCES p (id)'],
	'a new binary column with a default that is a parent': [typed('varbinary(5)', 'int', '1'), "ALTER TABLE c ADD COLUMN q varbinary(5) DEFAULT 'a', ADD FOREIGN KEY (q) REFERENCES p (id)"],
	'DEFAULT NOW() on a new key column of an empty table': [['CREATE TABLE p (id datetime NOT NULL, PRIMARY KEY (id))', 'CREATE TABLE c (x int)'], 'ALTER TABLE c ADD COLUMN q datetime DEFAULT NOW(), ADD FOREIGN KEY (q) REFERENCES p (id)'],
	'DEFAULT CURRENT_TIMESTAMP() on a new key column of an empty table': [['CREATE TABLE p (id datetime NOT NULL, PRIMARY KEY (id))', 'CREATE TABLE c (x int)'], 'ALTER TABLE c ADD COLUMN q datetime DEFAULT CURRENT_TIMESTAMP(), ADD FOREIGN KEY (q) REFERENCES p (id)'],
	'MODIFY of a key column on a table with an old orphan': [HAS_KEY, 'ALTER TABLE c MODIFY pid bigint', ORPHAN],
	'the key is dropped in the same statement': [[...typed('varchar(5)', 'varchar(5)', 'A'), `ALTER TABLE c ADD CONSTRAINT fk ${KEY.slice(4)}`], 'ALTER TABLE c DROP FOREIGN KEY fk, MODIFY pid varbinary(5)'],
});
const HAS_TEXT_KEY = [...typed('varchar(5)', 'varchar(5)', 'A'), `ALTER TABLE c ADD CONSTRAINT fk ${KEY.slice(4)}`];
Object.assign(REFUSED, {
	'MODIFY of a column of a key that is there': [HAS_TEXT_KEY, 'ALTER TABLE c MODIFY pid varbinary(5)'],
	'MODIFY of the column that a key of another table points to': [HAS_TEXT_KEY, 'ALTER TABLE p MODIFY id varbinary(5) NOT NULL'],
});

// A parent column with a new definition is looked up with NOT IN: a NULL on either side must not change the answer.
const NULLS = (type) => `CREATE TABLE t (id int NOT NULL, u ${type}, up int, PRIMARY KEY (id), UNIQUE KEY u (u))`;
Object.assign(TAKEN, {
	'a NULL child and an empty parent whose column changes': [['CREATE TABLE p (id int NOT NULL, PRIMARY KEY (id))',
		'CREATE TABLE c (pid int, CONSTRAINT fk FOREIGN KEY (pid) REFERENCES p (id))', 'INSERT INTO c VALUES (NULL)'], 'ALTER TABLE p MODIFY id bigint NOT NULL'],
	'a child of two columns with one NULL and a parent whose column changes': [['CREATE TABLE p (a int NOT NULL, b int NOT NULL, PRIMARY KEY (a, b))', 'INSERT INTO p VALUES (2, 3)',
		'CREATE TABLE c (x int, y int, CONSTRAINT fk FOREIGN KEY (x, y) REFERENCES p (a, b))', 'INSERT INTO c VALUES (1, NULL)'], 'ALTER TABLE p MODIFY a bigint NOT NULL'],
});
Object.assign(REFUSED, {
	'a key from a table to itself, with a NULL in the parent column and one orphan': [[NULLS('int'), 'INSERT INTO t VALUES (1, NULL, NULL), (2, 5, 5), (3, 6, 9)'],
		'ALTER TABLE t MODIFY u bigint, ADD FOREIGN KEY (up) REFERENCES t (u)'],
});

const D1_CANNOT = ['a NULL child and an empty parent whose column changes', 'a child of two columns with one NULL and a parent whose column changes',
	'foreign_key_checks = 0', 'ADD COLUMN on a table that has an old orphan', 'a key from a table to itself, every row with its parent',
	'a parent column of the same table that the statement changes', 'MODIFY of a key column on a table with an old orphan'];

for (const mode of ['bunny', 'd1']) {
	for (const [name, [setup, statement, raw, first]] of Object.entries(REFUSED)) {
		// D1 cannot change a table that a key points to (error 1235).
		if (mode === 'd1' && (name === 'a key from a table to itself' || name.startsWith('MODIFY of the column that'))) continue;
		test(`#5246 ${mode}: refused before the first write: ${name}`, { skip }, async () => {
			const o = openObject(mode);
			for (const a of await run(o, setup)) assert.equal(typeof a, 'object', a);
			for (const sql of raw ?? []) o.d.exec(sql);
			const before = snapshot(o);
			const answer = (await run(o, [...(first ?? []), statement])).at(-1);
			assert.match(String(answer), /1452 Cannot add or update a child row/, JSON.stringify(answer));
			assert.deepEqual(snapshot(o), before);
		});
	}
	for (const [name, [setup, statement, raw, first]] of Object.entries(TAKEN)) {
		// D1 cannot copy a table that has an orphan, or change one that a key points to.
		if (mode === 'd1' && D1_CANNOT.includes(name)) continue;
		test(`#5246 ${mode}: taken: ${name}`, { skip }, async () => {
			const o = openObject(mode);
			for (const a of await run(o, setup)) assert.equal(typeof a, 'object', a);
			for (const sql of raw ?? []) o.d.exec(sql);
			for (const a of await run(o, [...(first ?? []), statement])) assert.equal(typeof a, 'object', a);
			// What the check lets through is what SQLite takes for the key afterwards.
			if (!raw && !first?.includes('SET foreign_key_checks = 0')) assert.deepEqual(o.d.prepare('PRAGMA foreign_key_check').all(), []);
		});
	}
}

// The names of copies and the times in the record differ from run to run.
const same = (v) => JSON.parse(JSON.stringify(v).replace(/_wp_sqlite_tmp_\w+/g, '_wp_sqlite_tmp_').replace(/\d{4}-\d\d-\d\d \d\d:\d\d:\d\d/g, 'then'));
// The answer and the state after the statement, without this patch and with it.
async function both(mode, setup, statement) {
	const answers = [];
	for (const from of [without, driver]) {
		const o = openObject(mode);
		await run(o, setup, from);
		answers.push(same([await run(o, statement, from), snapshot(o)]));
	}
	return answers;
}

const DATES = ['CREATE TABLE p (id datetime NOT NULL, PRIMARY KEY (id))', "INSERT INTO p VALUES ('2000-01-01 00:00:00')", 'CREATE TABLE c (x int)', 'INSERT INTO c VALUES (1)'];
const CANNOT_READ = {
	'DEFAULT CURRENT_TIMESTAMP on a new key column': [DATES, 'ALTER TABLE c ADD COLUMN q datetime DEFAULT CURRENT_TIMESTAMP, ADD FOREIGN KEY (q) REFERENCES p (id)'],
	'DEFAULT NOW() on a new key column': [DATES, 'ALTER TABLE c ADD COLUMN q datetime DEFAULT NOW(), ADD FOREIGN KEY (q) REFERENCES p (id)'],
	'a key of the table to a column that the statement adds': [['CREATE TABLE c (id int NOT NULL, up int, PRIMARY KEY (id))', 'INSERT INTO c VALUES (1, 1)'],
		'ALTER TABLE c ADD COLUMN q int UNIQUE, ADD FOREIGN KEY (up) REFERENCES c (q)'],
};
for (const [name, [setup, statement]] of Object.entries(CANNOT_READ)) {
	test(`#5246 bunny: 1235 before the first write: ${name}`, { skip }, async () => {
		const o = openObject('bunny');
		for (const a of await run(o, setup)) assert.equal(typeof a, 'object', a);
		const before = snapshot(o);
		assert.match(String((await run(o, [statement])).at(-1)), /1235 .*Use two statements/);
		assert.deepEqual(snapshot(o), before);
	});
}

for (const mode of ['bunny', 'd1']) {
	// pagefeather#5310: MySQL's 6125 comes first, before a write. Before, the record got the key and the table did not.
	test(`#5246 ${mode}: a parent with no key on the columns is 6125 before the first write`, { skip }, async () => {
		const o = openObject(mode);
		for (const a of await run(o, ['CREATE TABLE p (id int NOT NULL, n int)', 'INSERT INTO p VALUES (1, 1)', 'CREATE TABLE c (pid int)', 'INSERT INTO c VALUES (9)'])) assert.equal(typeof a, 'object', a);
		const before = snapshot(o);
		// Also with foreign_key_checks = 0: before, SQLite answered "foreign key mismatch" there too, after the writes.
		for (const statements of [[], ['SET foreign_key_checks = 0']]) {
			assert.match(String((await run(o, [...statements, 'ALTER TABLE c ADD FOREIGN KEY (pid) REFERENCES p (n)'])).at(-1)), /6125 /);
			assert.deepEqual(snapshot(o), before);
		}
	});
}

// A new type of the parent column that no stored child value matches: SQLite compares the two with no cast.
const REFERS = (type, value, child = type) => [`CREATE TABLE p (id ${type} NOT NULL, PRIMARY KEY (id))`, `INSERT INTO p VALUES (${value})`,
	`CREATE TABLE c (x ${child}, CONSTRAINT f FOREIGN KEY (x) REFERENCES p (id))`, `INSERT INTO c VALUES (${value})`];
const OWN_KEY = ['CREATE TABLE c (id varchar(9) NOT NULL, x varchar(9), PRIMARY KEY (id), CONSTRAINT f FOREIGN KEY (x) REFERENCES c (id))', "INSERT INTO c VALUES ('k', 'k')"];
const ANOTHER_TYPE = {
	'varchar to varbinary': [REFERS('varchar(9)', "'k'"), 'ALTER TABLE p MODIFY id varbinary(9) NOT NULL'],
	'varchar to binary, by CHANGE': [REFERS('varchar(4)', "'abcd'"), 'ALTER TABLE p CHANGE id id binary(4) NOT NULL'],
	'int to varbinary': [REFERS('int', '7'), 'ALTER TABLE p MODIFY id varbinary(9) NOT NULL'],
	'varbinary to varchar': [REFERS('varbinary(9)', "'k'"), 'ALTER TABLE p MODIFY id varchar(9) NOT NULL'],
	'bigint past 2^53 to double': [REFERS('bigint', '9007199254740993'), 'ALTER TABLE p MODIFY id double NOT NULL'],
	'bigint past 2^53 to decimal': [REFERS('bigint', '9007199254740993'), 'ALTER TABLE p MODIFY id decimal(20,0) NOT NULL'],
	'a key of the table to itself': [OWN_KEY, 'ALTER TABLE c MODIFY id varbinary(9) NOT NULL'],
	'a key to itself that the statement adds': [['CREATE TABLE c (id varchar(9) NOT NULL, x varchar(9), PRIMARY KEY (id))', "INSERT INTO c VALUES ('k', 'k')"],
		'ALTER TABLE c MODIFY id varbinary(9) NOT NULL, ADD CONSTRAINT f FOREIGN KEY (x) REFERENCES c (id)'],
};
for (const [name, [setup, statement]] of Object.entries(ANOTHER_TYPE)) {
	test(`#5246 bunny: 1452 for a new parent type that the child value does not match: ${name}`, { skip }, async () => {
		const o = openObject('bunny');
		for (const a of await run(o, setup)) assert.equal(typeof a, 'object', a);
		const before = snapshot(o);
		assert.match(String((await run(o, [statement])).at(-1)), /1452 /);
		assert.deepEqual(snapshot(o), before);
	});
}

// The DEFAULT of a new key column is the value that the rebuild writes, also when it is not one plain literal.
const LETTERS = (id, type = 'varchar(9)', rows = true) => [`CREATE TABLE p (id ${type} NOT NULL, PRIMARY KEY (id))`, `INSERT INTO p VALUES ('${id}')`,
	'CREATE TABLE c (n int)', ...(rows ? ['INSERT INTO c VALUES (1)'] : [])];
const WITH_DEFAULT = (value, type = 'varchar(9)') => `ALTER TABLE c ADD COLUMN q ${type} NOT NULL DEFAULT ${value}, ADD CONSTRAINT f FOREIGN KEY (q) REFERENCES p (id)`;
const DEFAULTS = {
	"_utf8mb4'a'": [LETTERS('a'), "_utf8mb4'a'"],
	"_latin1'a'": [LETTERS('a'), "_latin1'a'"],
	"_binary'a'": [LETTERS('a'), "_binary'a'"],
	'two texts side by side': [LETTERS('ab'), "'a' 'b'"],
	"_utf8mb4'a' on an empty table": [LETTERS('z', 'varchar(9)', false), "_utf8mb4'a'"],
	'hex bytes on a varbinary column': [LETTERS('ab', 'varbinary(9)'), '0x6162', 'varbinary(9)'],
};
// pagefeather#5292: on a text column a hex or bit literal is its bytes, here 'ab'.
const HEX_BYTES = { '0x6162': '0x6162', "x'6162'": "x'6162'", 'a bit literal': "b'0110000101100010'" };
for (const [name, value] of Object.entries(HEX_BYTES)) DEFAULTS[name] = [LETTERS('ab'), value];
for (const mode of ['bunny', 'd1']) {
	for (const [name, [setup, value, type]] of Object.entries(DEFAULTS)) {
		test(`#5246 ${mode}: taken with a DEFAULT: ${name}`, { skip }, async () => {
			const o = openObject(mode);
			for (const a of await run(o, setup)) assert.equal(typeof a, 'object', a);
			const answer = (await run(o, [WITH_DEFAULT(value, type)])).at(-1);
			assert.equal(typeof answer, 'object', String(answer));
			assert.deepEqual(o.d.prepare('PRAGMA foreign_key_check').all(), []);
		});
	}
	for (const [name, value] of Object.entries(HEX_BYTES)) {
		test(`#5246 ${mode}: refused before the first write with a DEFAULT: ${name}`, { skip }, async () => {
			const o = openObject(mode);
			for (const a of await run(o, LETTERS('zz'))) assert.equal(typeof a, 'object', a);
			const before = snapshot(o);
			assert.match(String((await run(o, [WITH_DEFAULT(value)])).at(-1)), /1452 /);
			assert.deepEqual(snapshot(o), before);
		});
	}
}

// A key of the table to a unique key that the same statement adds has no index yet.
const CODES = ['CREATE TABLE t (id int NOT NULL, code int NOT NULL, up int, PRIMARY KEY (id))', 'INSERT INTO t VALUES (1, 10, NULL), (2, 20, 10)'];
const ADD_CODES = 'ALTER TABLE t ADD UNIQUE KEY u (code), ADD CONSTRAINT f FOREIGN KEY (up) REFERENCES t (code)';
async function asks(mode, setup, statement) {
	const o = openObject(mode);
	for (const a of await run(o, setup)) assert.equal(typeof a, 'object', a);
	const asked = [];
	const exec = o.db.exec;
	o.db.exec = (sql, ...params) => { if (sql.includes('pf_k0')) asked.push(sql); return exec(sql, ...params); };
	const answer = String((await run(o, [statement])).at(-1));
	return { o, asked, answer };
}
test('#5246 bunny: a key to a unique key that the statement adds reads the parent once', { skip }, async () => {
	const { asked, answer } = await asks('bunny', CODES, ADD_CODES);
	assert.doesNotMatch(answer, /1452|1235/);
	assert.equal(asked.length, 1);
	assert.ok(asked[0].includes(' NOT IN ') && !asked[0].includes('NOT EXISTS'), asked[0]);
	const orphan = await asks('bunny', [...CODES, 'INSERT INTO t VALUES (3, 30, 99)'], ADD_CODES);
	assert.match(orphan.answer, /1452 /);
});
test('#5246 d1: 1235 for a key to a unique key that the statement adds, with no read of the rows', { skip }, async () => {
	const { asked, answer } = await asks('d1', [...CODES, 'INSERT INTO t VALUES (3, 30, 99)'], ADD_CODES);
	assert.match(answer, /1235 /);
	assert.deepEqual(asked, []);
});

// NOT IN and NOT EXISTS find the same rows. The query with NOT EXISTS comes from a copy of the patch that never takes NOT IN.
const ONE = (child, parent, to) => [[`CREATE TABLE p (id ${parent} NOT NULL, PRIMARY KEY (id))`, `CREATE TABLE c (pid ${child}, CONSTRAINT fk FOREIGN KEY (pid) REFERENCES p (id))`],
	`ALTER TABLE p MODIFY id ${to} NOT NULL`];
const TWO = (type) => [[`CREATE TABLE p (a ${type} NOT NULL, b ${type} NOT NULL, PRIMARY KEY (a, b))`,
	`CREATE TABLE c (x ${type}, y ${type}, CONSTRAINT fk FOREIGN KEY (x, y) REFERENCES p (a, b))`], `ALTER TABLE p MODIFY a char(5)${type.includes('bin') ? ' COLLATE utf8mb4_bin' : ''} NOT NULL`];
const OWN = (type, to) => [[`CREATE TABLE p (id ${type} NOT NULL, up ${type}, PRIMARY KEY (id), CONSTRAINT fk FOREIGN KEY (up) REFERENCES p (id))`], `ALTER TABLE p MODIFY id ${to} NOT NULL`];
const TEXTS = ["'1'", "'01'", "'1 '", "'1.0'", "'2'", "'2.5'", "'a'", "'A'", "'b'", "''"];
const INTS = ['1', '2', '3', '10', '0'];
const REALS = ['1.0', '2.0', '2.5', '10', '0'];
const BIG = ['9007199254740992', '9007199254740993', '7'];
const BYTES = ["X'31'", "X'32'", "X'61'", "X'41'", "X'62'", "X''"];
const EQUAL = {
	'int to bigint': [ONE('int', 'int', 'bigint'), { c: [INTS], p: [INTS] }],
	'int to varchar': [ONE('int', 'int', 'varchar(5)'), { c: [INTS], p: [INTS] }],
	'varchar to int': [ONE('varchar(5)', 'varchar(5)', 'int'), { c: [TEXTS], p: [TEXTS] }],
	'int to decimal': [ONE('int', 'int', 'decimal(10,2)'), { c: [INTS], p: [INTS] }],
	'decimal to int': [ONE('decimal(10,2)', 'decimal(10,2)', 'int'), { c: [REALS], p: [REALS] }],
	'a text child of an int parent': [ONE('varchar(5)', 'int', 'bigint'), { c: [TEXTS], p: [INTS] }],
	'an int child of a text parent': [ONE('int', 'varchar(5)', 'char(5)'), { c: [INTS], p: [TEXTS] }],
	'varchar to char': [ONE('varchar(5)', 'varchar(5)', 'char(5)'), { c: [TEXTS], p: [TEXTS] }],
	'varchar to varbinary': [ONE('varchar(5)', 'varchar(5)', 'varbinary(5)'), { c: [TEXTS], p: [TEXTS] }],
	'two columns, one changes': [TWO('varchar(5)'), { c: [TEXTS, TEXTS], p: [TEXTS, TEXTS] }],
	'two columns with a _bin collation': [TWO('varchar(5) COLLATE utf8mb4_bin'), { c: [TEXTS, TEXTS], p: [TEXTS, TEXTS] }],
	'two columns, the child ones binary in SQLite': [TWO('varchar(5)'), { c: [TEXTS, TEXTS], p: [TEXTS, TEXTS] }, 'CREATE TABLE c (x TEXT COLLATE BINARY, y TEXT COLLATE BINARY) STRICT'],
	'a key of the table to itself': [OWN('varchar(5)', 'char(5)'), { p: [TEXTS, TEXTS] }],
	'a key of the table to itself, to int': [OWN('varchar(5)', 'int'), { p: [TEXTS, TEXTS] }],
	'a key of the table to itself, to varbinary': [OWN('varchar(5)', 'varbinary(5)'), { p: [TEXTS, TEXTS] }],
	'varbinary to varchar': [ONE('varbinary(5)', 'varbinary(5)', 'varchar(5)'), { c: [BYTES], p: [BYTES] }],
	'int to varbinary': [ONE('int', 'int', 'varbinary(5)'), { c: [INTS], p: [INTS] }],
	'a text child of an int parent that becomes double': [ONE('varchar(5)', 'int', 'double'), { c: [TEXTS], p: [INTS] }],
	'bigint to double': [ONE('bigint', 'bigint', 'double'), { c: [BIG], p: [BIG] }],
	'bigint to decimal': [ONE('bigint', 'bigint', 'decimal(20,0)'), { c: [BIG], p: [BIG] }],
	'a unique key that the statement adds': [[['CREATE TABLE t (id int NOT NULL, code varchar(5), up varchar(5), PRIMARY KEY (id))'],
		'ALTER TABLE t ADD UNIQUE KEY u (code), ADD CONSTRAINT f FOREIGN KEY (up) REFERENCES t (code)'], { t: [['1', '2', '3', '4', '5', '6', '7', '8'], TEXTS, TEXTS] }],
};
for (const [name, [[setup, statement], rows, child]] of Object.entries(EQUAL)) {
	test(`#5246 NOT IN, NOT EXISTS and foreign_key_check find the same rows: ${name}`, { skip }, async () => {
		const asked = [];
		let o;
		for (const from of [withoutNotIn, driver]) {
			o = openObject('bunny');
			for (const a of await run(o, setup, from)) assert.equal(typeof a, 'object', a);
			const exec = o.db.exec;
			o.db.exec = (sql, ...params) => { if (sql.includes('pf_k0')) asked.push(sql); return exec(sql, ...params); };
			await run(o, [statement], from);
			o.db.exec = exec;
			o = undefined;
		}
		const [old, now] = asked;
		assert.equal(asked.length, 2);
		assert.ok(old.includes('NOT EXISTS') && !old.includes(' NOT IN ') && now.includes(' NOT IN '), now);
		// What SQLite itself says: the writes of the statement, made with no check, then foreign_key_check.
		const writes = [];
		o = openObject('bunny');
		await run(o, setup);
		const plain = o.db.exec;
		o.db.exec = (sql, ...params) => { if (!/^\s*(SELECT|PRAGMA)/i.test(sql)) writes.push([sql, params]); return plain(sql, ...params); };
		const answers = await run(o, ['SET foreign_key_checks = 0', statement]);
		assert.equal(typeof answers[1], 'object', String(answers[1]));
		assert.ok(writes.length > 2);
		o = openObject('bunny');
		await run(o, setup);
		o.d.exec('PRAGMA foreign_keys = OFF');
		if (child) o.d.exec(`DROP TABLE c; ${child}`);
		let seed = 5246;
		const random = (n) => { seed = (seed * 48271) % 2147483647; return seed % n; };
		const found = (sql) => allRows(o, sql.replace(/^SELECT 1 /, 'SELECT * ').replace(/ LIMIT 1$/, ''));
		// null: the rows stop the statement by themselves (a value that the new type cannot hold, or two equal keys).
		const checked = () => {
			o.d.exec('SAVEPOINT oracle');
			try {
				for (const [sql, params] of writes) o.d.prepare(sql).run(...params);
				return o.d.prepare('PRAGMA foreign_key_check').all().length;
			} catch (e) {
				assert.match(e.message, /cannot store|UNIQUE constraint|NOT NULL constraint|datatype mismatch/);
				return null;
			} finally {
				o.d.exec('ROLLBACK TO oracle');
				o.d.exec('RELEASE oracle');
			}
		};
		let proved = 0;
		let some = 0;
		let none = 0;
		// With the clause for rows that were broken before, and without it: a MODIFY that keeps every value leaves no row
		// for the whole query to find.
		const bare = (sql) => sql.replace(/ AND NOT \(c\.pf_o0 .*(?= LIMIT 1$)/, '');
		assert.equal(bare(old) !== old, bare(now) !== now);
		for (let round = 0; round < 80; round++) {
			for (const [table, pools] of Object.entries(rows).sort().reverse()) {
				o.d.exec(`DELETE FROM ${table}`);
				for (let i = random(table === 'p' ? 8 : 4); i > 0; i--) {
					const values = pools.map((pool) => (random(6) === 0 ? 'NULL' : pool[random(pool.length)]));
					o.d.exec(`INSERT OR IGNORE INTO ${table} VALUES (${values.join(', ')})`);
				}
			}
			assert.deepEqual(found(now), found(old), `round ${round}, the whole query`);
			const was = found(bare(old));
			assert.deepEqual(found(bare(now)), was, `round ${round}`);
			if (was.length) some++; else none++;
			// Not with a table of c from the case: it has no key for SQLite to check.
			const sqlite = child ? null : checked();
			if (sqlite !== null) { assert.equal(was.length, sqlite, `round ${round}, foreign_key_check`); proved++; }
		}
		assert.ok(some > 5 && none > 5, `${some} rounds with an orphan, ${none} without`);
		assert.ok(child || proved > 5, `${proved} rounds that SQLite answered`);
	});
}

test('#5246 d1: foreign_key_checks = 0 with an orphan gets the answer it got without the check', { skip }, async () => {
	const [was, is] = await both('d1', CHILD, ['SET foreign_key_checks = 0', ADD, 'SHOW CREATE TABLE c']);
	assert.deepEqual(is, was);
	const [, answer, record] = is[0];
	assert.match(answer, /FOREIGN KEY constraint failed/);
	// The record has the key that the table has not (pagefeather#5245).
	assert.match(JSON.stringify(record), /FOREIGN KEY/);
});

// pagefeather#5289. The error numbers are those of MySQL 8.4.13.
const P = ['CREATE TABLE p (id int NOT NULL, v int, PRIMARY KEY (id), UNIQUE KEY v (v))', 'INSERT INTO p VALUES (1, 1)'];
const C = 'CREATE TABLE c (x int, y int, KEY k (x), CONSTRAINT f FOREIGN KEY (x) REFERENCES p (id))';
const KEYED = [...P, C, 'INSERT INTO c VALUES (1, 1)'];
const ON_V = [...P, 'CREATE TABLE c (x int, CONSTRAINT f FOREIGN KEY (x) REFERENCES p (v))', 'INSERT INTO c VALUES (1)'];
const NO_PARENT = ['CREATE TABLE c (x int)', 'INSERT INTO c VALUES (1)'];
const AI = 'ALTER TABLE c MODIFY x int NOT NULL AUTO_INCREMENT PRIMARY KEY';
const NUMBERED = (parent, child) => ['CREATE TABLE p (id int NOT NULL, PRIMARY KEY (id))', `INSERT INTO p VALUES ${parent}`, 'CREATE TABLE c (x int)', `INSERT INTO c VALUES ${child}`];
const TEXT_PARENT = (type, value) => [`CREATE TABLE p (k ${type} NOT NULL, PRIMARY KEY (k))`, `INSERT INTO p VALUES ('${value}')`, 'CREATE TABLE c (n int, x double)', 'INSERT INTO c VALUES (1, 1)'];
const TO_BIGINT = 'ALTER TABLE c MODIFY x bigint, ADD CONSTRAINT f FOREIGN KEY (x) REFERENCES p (k)';
const drops = (code, column, of = '') => new RegExp(`${code} Cannot drop column '${column}': needed in a foreign key constraint 'f'${of}`);
const NOT_THERE = /1824 Failed to open the referenced table 'nop'/;
const SWAP = /1235 .*CHANGE to the name of a column that a later part of the statement renames or drops/;
const onXandY = (statement) => [['CREATE TABLE c (x int, y int)', 'INSERT INTO c VALUES (1, 2)'], `ALTER TABLE c ${statement}`];
// name => [setup, statement, answer]
const TWO_KEY = ['CREATE TABLE p (a int NOT NULL, b int NOT NULL, PRIMARY KEY (a, b))', 'CREATE TABLE c (x int, y int, CONSTRAINT f FOREIGN KEY (x, y) REFERENCES p (a, b))'];
const SELF_KEY = ['CREATE TABLE p (id int NOT NULL, up int, PRIMARY KEY (id), KEY u (up), CONSTRAINT f FOREIGN KEY (up) REFERENCES p (id))'];
const NUMBER_PARENT = (type, value, key) => [`CREATE TABLE p (k varchar(30) NOT NULL, PRIMARY KEY (k))`, `INSERT INTO p VALUES ('${key}')`, `CREATE TABLE c (n int, x ${type})`, `INSERT INTO c VALUES (1, ${value})`];
const REFUSED_5289 = {
	'a parent table that is not there': [NO_PARENT, 'ALTER TABLE c ADD FOREIGN KEY (x) REFERENCES nop (id)', NOT_THERE],
	'a parent table that is not there, no rows': [NO_PARENT.slice(0, 1), 'ALTER TABLE c ADD FOREIGN KEY (x) REFERENCES nop (id)', NOT_THERE],
	'a temporary table as the parent': [[...NO_PARENT, 'CREATE TEMPORARY TABLE nop (id int PRIMARY KEY)'], 'ALTER TABLE c ADD FOREIGN KEY (x) REFERENCES nop (id)', NOT_THERE],
	'DROP and ADD of a key column': [KEYED, 'ALTER TABLE c DROP COLUMN x, ADD COLUMN x int DEFAULT 9', drops(1828, 'x')],
	'DROP of a key column and CHANGE to its name': [KEYED, 'ALTER TABLE c DROP COLUMN x, CHANGE y x int', drops(1828, 'x')],
	'DROP of a key column': [KEYED, 'ALTER TABLE c DROP COLUMN x', drops(1828, 'x')],
	'DROP of a key column, no rows': [[...P, C], 'ALTER TABLE c DROP COLUMN X', drops(1828, 'X')],
	'DROP of a key column with foreign_key_checks = 0': [[...KEYED, 'SET foreign_key_checks = 0'], 'ALTER TABLE c DROP COLUMN x, ADD COLUMN x int', drops(1828, 'x')],
	'DROP and ADD of the parent column': [ON_V, 'ALTER TABLE p DROP COLUMN v, ADD COLUMN v int UNIQUE DEFAULT 7', drops(1829, 'v', " of table 'c'")],
	'DROP of the parent column': [ON_V, 'ALTER TABLE p DROP COLUMN v', drops(1829, 'v', " of table 'c'")],
	'a new key over a NULL that gets a number with no parent': [NUMBERED('(5)', '(NULL)'), `${AI}, ADD FOREIGN KEY (x) REFERENCES p (id)`, /1452 Cannot add or update a child row/],
	'AUTO_INCREMENT on the column of a key that is there': [[...P, C, 'INSERT INTO c VALUES (NULL, 1)'], AI, /1832 Cannot change column 'x': used in a foreign key constraint 'f'/],
	'AUTO_INCREMENT on the column of a key that is there, no rows': [[...P, C], AI, /1832 Cannot change column 'x'/],
	'a swap with CHANGE': [...onXandY('CHANGE x y int, CHANGE y x int'), SWAP],
	'a swap with CHANGE in other letter case': [...onXandY('CHANGE X Y int, CHANGE y x int'), SWAP],
	'a swap with CHANGE after another action': [...onXandY('ADD COLUMN w int, CHANGE x y int, CHANGE y x int'), SWAP],
	'a chain of CHANGE': [...onXandY('CHANGE x y int, CHANGE y z int'), SWAP],
	'CHANGE to the name of a column that is dropped later': [...onXandY('CHANGE x y int, DROP COLUMN y'), SWAP],
	'a swap with CHANGE of the column of a key': [KEYED, 'ALTER TABLE c CHANGE x y int, CHANGE y x int', SWAP],
	'a swap with RENAME COLUMN of the column of a key': [KEYED, 'ALTER TABLE c RENAME COLUMN x TO y, RENAME COLUMN y TO x', /1235 /],
	'CHANGE to a name that stays': [...onXandY('CHANGE x y int'), /1060 Duplicate column name 'y'/],
	'two CHANGE to one name': [...onXandY('CHANGE x z int, CHANGE y z int'), /1060 Duplicate column name 'z'/],
	'DROP of the parent column with foreign_key_checks = 0': [[...ON_V, 'SET foreign_key_checks = 0'], 'ALTER TABLE p DROP COLUMN v', drops(1829, 'v', " of table 'c'")],
	'DROP of a column of a key of two': [TWO_KEY, 'ALTER TABLE c DROP COLUMN y', drops(1828, 'y')],
	'DROP of a parent column of a key of two': [TWO_KEY, 'ALTER TABLE p DROP COLUMN b', drops(1829, 'b', " of table 'c'")],
	'AUTO_INCREMENT on a column of a key of two': [TWO_KEY, 'ALTER TABLE c MODIFY y int NOT NULL AUTO_INCREMENT PRIMARY KEY', /1832 Cannot change column 'y'/],
	'DROP of the column of a key to the table itself': [SELF_KEY, 'ALTER TABLE p DROP COLUMN up', drops(1828, 'up')],
	'DROP of the column that the table itself points to': [SELF_KEY, 'ALTER TABLE p DROP COLUMN id', drops(1829, 'id', " of table 'p'")],
	'AUTO_INCREMENT on the column of a key to the table itself': [SELF_KEY, 'ALTER TABLE p MODIFY up int NOT NULL AUTO_INCREMENT', /1832 Cannot change column 'up'/],
	'DROP of a key column after RENAME TABLE of the child': [[...KEYED, 'RENAME TABLE c TO d'], 'ALTER TABLE d DROP COLUMN x', drops(1828, 'x')],
	'DROP of the parent column after RENAME TABLE': [[...ON_V, 'RENAME TABLE p TO q'], 'ALTER TABLE q DROP COLUMN v', drops(1829, 'v', " of table 'c'")],
	'DROP of a key column after RENAME COLUMN': [[...KEYED, 'ALTER TABLE c RENAME COLUMN x TO z'], 'ALTER TABLE c DROP COLUMN z', drops(1828, 'z')],
	'a large number to an integer type, under a text parent with no such value': [NUMBER_PARENT('double', '1e18', '1.0e+18'), TO_BIGINT, /1452 Cannot add or update a child row/],
	'a number column to an integer type, under a text parent with no such value': [TEXT_PARENT('varchar(20)', '1.0'), TO_BIGINT, /1452 Cannot add or update a child row/],
};
const TAKEN_5289 = {
	'a double -0.0 to an integer type, under a text parent with 0': [NUMBER_PARENT('double', '-0.0', '0'), TO_BIGINT],
	'a decimal column to an integer type, under a text parent': [NUMBER_PARENT('decimal(10,2)', '1.00', '1'), TO_BIGINT],
	'a float column to an integer type, under a text parent': [NUMBER_PARENT('float', '1.0', '1'), TO_BIGINT],
	'a large number to an integer type, under a text parent': [NUMBER_PARENT('double', '1e18', '1000000000000000000'), TO_BIGINT],
	'AUTO_INCREMENT on a key column with foreign_key_checks = 0': [[...P, C, 'SET foreign_key_checks = 0'], AI],
	'a number column to an integer type, under a text parent with the value': [TEXT_PARENT('varchar(20)', '1'), TO_BIGINT],
	'a number column to an integer type, under an ENUM parent with the value': [TEXT_PARENT("enum('1','1.0')", '1'), TO_BIGINT],
	'a number column to an integer type, under an integer parent': [TEXT_PARENT('int', '1'), TO_BIGINT],
	'DROP of a key column with its key': [KEYED, 'ALTER TABLE c DROP FOREIGN KEY f, DROP COLUMN x, ADD COLUMN x int DEFAULT 9'],
	'DROP of a column that no key uses': [KEYED, 'ALTER TABLE c DROP COLUMN y'],
	'CHANGE down a chain, from its end': onXandY('CHANGE y z int, CHANGE x y int'),
	'CHANGE to the name of a column that was dropped before': onXandY('DROP COLUMN y, CHANGE x y int'),
	'a new key over numbers that have a parent, with AUTO_INCREMENT': [NUMBERED('(1), (2)', '(1), (2)'), `${AI}, ADD FOREIGN KEY (x) REFERENCES p (id)`],
	'a column that is AUTO_INCREMENT before, under a new key': [['CREATE TABLE p (id int NOT NULL, PRIMARY KEY (id))', 'INSERT INTO p VALUES (1)', 'CREATE TABLE c (x int NOT NULL AUTO_INCREMENT PRIMARY KEY)', 'INSERT INTO c VALUES (1)'], 'ALTER TABLE c MODIFY x int NOT NULL AUTO_INCREMENT, ADD FOREIGN KEY (x) REFERENCES p (id)'],
	'AUTO_INCREMENT on a column whose key is dropped': [[...P, C], 'ALTER TABLE c DROP FOREIGN KEY f, MODIFY x int NOT NULL AUTO_INCREMENT PRIMARY KEY'],
};
for (const mode of ['bunny', 'd1']) {
	for (const [name, [setup, statement, expected]] of Object.entries(REFUSED_5289)) {
		test(`#5289 ${mode}: refused before the first write: ${name}`, { skip }, async () => {
			const o = openObject(mode);
			const first = setup.filter((s) => s.startsWith('SET ') || s.startsWith('CREATE TEMPORARY '));
			for (const a of await run(o, setup.filter((s) => !first.includes(s)))) assert.equal(typeof a, 'object', a);
			const before = snapshot(o);
			const answer = (await run(o, [...first, statement])).at(-1);
			assert.match(String(answer), expected, JSON.stringify(answer));
			assert.deepEqual(snapshot(o), before);
		});
	}
	for (const [name, [setup, statement]] of Object.entries(TAKEN_5289)) {
		// D1 cannot change a table that a key points to (error 1235).
		test(`#5289 ${mode}: taken: ${name}`, { skip }, async () => {
			const o = openObject(mode);
			const first = setup.filter((s) => s.startsWith('SET '));
			for (const a of await run(o, setup.filter((s) => !first.includes(s)))) assert.equal(typeof a, 'object', a);
			const answer = (await run(o, [...first, statement])).at(-1);
			assert.equal(typeof answer, 'object', answer);
			assert.deepEqual(o.d.prepare('PRAGMA foreign_key_check').all(), []);
		});
	}
}

// D1 keeps foreign keys on and fails such a change.
test('#5289 bunny: taken with foreign_key_checks = 0: a key to a table that is not there', { skip }, async () => {
	const o = openObject('bunny');
	for (const a of await run(o, NO_PARENT)) assert.equal(typeof a, 'object', a);
	const answer = (await run(o, ['SET foreign_key_checks = 0', 'ALTER TABLE c ADD FOREIGN KEY (x) REFERENCES nop (id)'])).at(-1);
	assert.equal(typeof answer, 'object', answer);
});

for (const [name, [table, action]] of Object.entries({
	'an empty table': [['CREATE TABLE c (x int)'], 'ADD FOREIGN KEY (x) REFERENCES nop (id)'],
	'a new column': [NO_PARENT, 'ADD COLUMN y int, ADD FOREIGN KEY (y) REFERENCES nop (id)'],
})) {
	test(`#5289 d1: with foreign_key_checks = 0 a key to a table that is not there fails and stays in the record: ${name}`, { skip }, async () => {
		const o = openObject('d1');
		for (const a of await run(o, table)) assert.equal(typeof a, 'object', a);
		const answer = (await run(o, ['SET foreign_key_checks = 0', `ALTER TABLE c ${action}`])).at(-1);
		assert.match(String(answer), /no such table/);
		assert.equal(o.d.prepare("SELECT COUNT(*) AS n FROM _wp_sqlite_mysql_information_schema_key_column_usage WHERE referenced_table_name = 'nop'").get().n, 1);
	});
}
