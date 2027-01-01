// node --test runtime/tests/driver-orphan-check.test.mjs  (pagefeather#5246; needs the driver checkout build.sh fetches)
// A copy of the pinned driver gets every driver patch that build.sh applies. driver-rebuild-list.php runs the
// statements on D1_PDO one at a time, and each commits by itself; this process answers each message with
// index/php-message.mjs on node:sqlite. 'bunny' turns foreign keys off when asked, 'd1' does not. The expected answers
// are those of MySQL 8.4, by its documentation; no MySQL server ran them.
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
let without; // the driver with every patch but this one
before(() => {
	if (skip) return;
	assert.ok(patches.includes('patch-orphan-check.py'), 'the build applies the patch');
	work = mkdtempSync(join(tmpdir(), 'orphan-check-'));
	driver = join(work, 'patched');
	without = join(work, 'without');
	for (const [to, list] of [[driver, patches], [without, patches.filter((p) => p !== 'patch-orphan-check.py')]]) {
		mkdirSync(to);
		assert.equal(spawnSync('cp', ['-RL', plugin + '/.', to]).status, 0, 'cp -RL'); // as build.sh does
		for (const p of list) assert.equal(spawnSync('python3', ['-I', here('../php/' + p), join(to, engineFile)]).status, 0, p);
	}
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
		else if (line.startsWith('@call ')) php.stdin.write((await routePhpMessage(state, line.slice(6), 0)).replace(/\n/g, ' ') + '\n');
		else if (line !== '@ready') err += line + '\n';
	}
	assert.equal(await closed, 0, err);
	assert.doesNotMatch(err, /(Warning|Notice|Deprecated): /, 'PHP said nothing');
	assert.equal(results.length, statements.length, err);
	return results.map((r) => (r.ok ? r.rows : r.error));
}

// Every table with its schema text, its indexes and its rows, the driver's catalog too.
const snapshot = (o) => o.d.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY type, name").all()
	.map((x) => ({ ...x, rows: x.type === 'table' ? o.d.prepare(`SELECT * FROM "${x.name}"`).all().map((r) => JSON.stringify(r)).sort() : null }));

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

const D1_CANNOT = ['foreign_key_checks = 0', 'ADD COLUMN on a table that has an old orphan', 'a key from a table to itself, every row with its parent',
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

for (const mode of ['bunny', 'd1']) {
	test(`#5246 ${mode}: a parent table that is not there gets the answer it got without the check`, { skip }, async () => {
		const [was, is] = await both(mode, CHILD, ['ALTER TABLE c ADD FOREIGN KEY (pid) REFERENCES nothing (id)']);
		assert.deepEqual(is, was);
	});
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
	test(`#5246 ${mode}: a parent with no key on the columns gets the answer it got without the check`, { skip }, async () => {
		const setup = ['CREATE TABLE p (id int NOT NULL, n int)', 'INSERT INTO p VALUES (1, 1)', 'CREATE TABLE c (pid int)', 'INSERT INTO c VALUES (9)'];
		const [was, is] = await both(mode, setup, ['ALTER TABLE c ADD FOREIGN KEY (pid) REFERENCES p (n)']);
		assert.deepEqual(is, was);
		assert.match(String(is[0][0]), /mismatch/);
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
