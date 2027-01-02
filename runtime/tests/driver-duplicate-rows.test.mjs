// node --test runtime/tests/driver-duplicate-rows.test.mjs  (pagefeather#5253; needs the driver checkout build.sh fetches)
// A change that would give a unique or primary key two equal values is refused before the first write. A copy of the
// pinned driver gets every driver patch that build.sh applies. driver-rebuild-list.php runs the statements on D1_PDO;
// this process answers each message with index/php-message.mjs on node:sqlite. In plain mode each statement commits by
// itself, as on D1. The expected answers are those of MySQL 8.4, by its documentation; no MySQL server ran them. The
// prefix cases are the exception: MySQL refuses them, and the driver indexes the whole column.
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
let older; // the driver from before the repair: it leaves what a change left then
before(() => {
	if (skip) return;
	work = mkdtempSync(join(tmpdir(), 'duplicate-rows-'));
	const make = (name, list) => {
		const dir = join(work, name);
		mkdirSync(dir);
		assert.equal(spawnSync('cp', ['-RL', plugin + '/.', dir]).status, 0, 'cp -RL'); // as build.sh does
		for (const p of list) assert.equal(spawnSync('python3', ['-I', here('../php/' + p), join(dir, engineFile)]).status, 0, p);
		return dir;
	};
	driver = make('patched', patches);
	// patch-not-null.py refuses a NULL that the older driver took, so the older driver is without it too.
	// patch-drop-add.py needs the text of both.
	older = make('older', patches.filter((p) => p !== 'patch-unique-keys.py' && p !== 'patch-not-null.py' && p !== 'patch-drop-add.py'));
});
after(() => { if (work) rmSync(work, { recursive: true, force: true }); });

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

// The statements in one PHP run on o. One answer for each: its rows, or the error text.
async function run(o, mode, statements, from = driver) {
	const dbState = createDbState();
	Object.assign(dbState, { sqlDb: o.db, sqlStorage: o.storage, undoLog: null });
	const state = { runEpoch: 0, dbState, undo: () => null, fault: createFaultState(), stats: { calls: 0, ms: 0, log: [], rowsRead: 0, rowsWritten: 0, dbTables: {} }, ENV: {}, phpLock: { progress() {} }, mailState: {}, noteFailure() {} };
	const php = spawn('php', [here('./driver-rebuild-list.php'), from, mode, JSON.stringify(statements), ''], { stdio: ['pipe', 'pipe', 'pipe'] });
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

const T = (columns, rows) => [`CREATE TABLE t (${columns})`, `INSERT INTO t VALUES ${rows}`];
const TWICE = T('id int, v int', '(1, 1), (2, 1)');
const DUPLICATE = /1062|Duplicate entry/;
const REFUSED = {
	// ADD a unique key over duplicates
	'ADD UNIQUE KEY': [TWICE, 'ALTER TABLE t ADD UNIQUE KEY uv (v)'],
	'ADD UNIQUE without a name': [TWICE, 'ALTER TABLE t ADD UNIQUE (v)'],
	'ADD CONSTRAINT UNIQUE': [TWICE, 'ALTER TABLE t ADD CONSTRAINT uv UNIQUE KEY (v)'],
	'CREATE UNIQUE INDEX': [TWICE, 'CREATE UNIQUE INDEX uv ON t (v)'],
	'a key of two columns': [T('id int, a int, b int', '(1, 1, 2), (2, 1, 2)'), 'ALTER TABLE t ADD UNIQUE KEY ab (a, b)'],
	'letter case in a ci column': [T('id int, v varchar(20)', "(1, 'a'), (2, 'A')"), 'ALTER TABLE t ADD UNIQUE KEY uv (v)'],
	'with ADD COLUMN in the same statement': [TWICE, 'ALTER TABLE t ADD COLUMN w int, ADD UNIQUE KEY uv (v)'],
	'with DROP INDEX in the same statement': [[...TWICE, 'ALTER TABLE t ADD KEY k (v)'], 'ALTER TABLE t DROP INDEX k, ADD UNIQUE KEY k (v)'],
	// a column definition
	'MODIFY UNIQUE': [TWICE, 'ALTER TABLE t MODIFY v int UNIQUE'],
	'CHANGE UNIQUE': [TWICE, 'ALTER TABLE t CHANGE v w int UNIQUE'],
	'ADD COLUMN UNIQUE with a default': [TWICE, 'ALTER TABLE t ADD COLUMN w int NOT NULL DEFAULT 7 UNIQUE'],
	'ADD COLUMN NOT NULL UNIQUE with no default': [TWICE, 'ALTER TABLE t ADD COLUMN w int NOT NULL UNIQUE'],
	// a unique key that is there
	'DROP COLUMN of a part of a unique key': [T('id int, a int, b int, UNIQUE KEY ab (a, b)', '(1, 1, 1), (2, 1, 2)'), 'ALTER TABLE t DROP COLUMN b'],
	'MODIFY that makes two values of a unique key equal': [T('id int, s varchar(10), UNIQUE KEY us (s)', "(1, '1'), (2, '01')"), 'ALTER TABLE t MODIFY s int'],
	// the primary key
	'ADD PRIMARY KEY': [T('id int, v int', '(1, 1), (1, 2)'), 'ALTER TABLE t ADD PRIMARY KEY (id)'],
	'ADD PRIMARY KEY of two columns': [T('a int, b int', '(1, 1), (1, 1)'), 'ALTER TABLE t ADD PRIMARY KEY (a, b)'],
	'DROP PRIMARY KEY, ADD PRIMARY KEY': [T('id int NOT NULL, v int, PRIMARY KEY (id)', '(1, 5), (2, 5)'), 'ALTER TABLE t DROP PRIMARY KEY, ADD PRIMARY KEY (v)'],
};
const NULLS = {
	'ADD PRIMARY KEY over a NULL': [T('id int, v int', '(1, 1), (NULL, 2)'), 'ALTER TABLE t ADD PRIMARY KEY (id)'],
	'ADD PRIMARY KEY of two columns over a NULL': [T('a int, b int', '(1, NULL), (2, 1)'), 'ALTER TABLE t ADD PRIMARY KEY (a, b)'],
	'MODIFY to PRIMARY KEY over a NULL': [T('id int, v int', '(1, 1), (NULL, 2)'), 'ALTER TABLE t MODIFY id int PRIMARY KEY'],
};
const TAKEN = {
	'distinct values': [T('id int, v int', '(1, 1), (2, 2)'), 'ALTER TABLE t ADD UNIQUE KEY uv (v)'],
	'NULL two times': [T('id int, v int', '(1, NULL), (2, NULL)'), 'ALTER TABLE t ADD UNIQUE KEY uv (v)'],
	'a pair that differs in one part': [T('id int, a int, b int', '(1, 1, 1), (2, 1, 2)'), 'ALTER TABLE t ADD UNIQUE KEY ab (a, b)'],
	'a nullable new column': [TWICE, 'ALTER TABLE t ADD COLUMN w int UNIQUE'],
	'DROP COLUMN of the only column of a unique key': [T('id int, v int, UNIQUE KEY uv (v)', '(1, 1), (2, 2)'), 'ALTER TABLE t DROP COLUMN v'],
	'ADD PRIMARY KEY': [T('id int, v int', '(1, 1), (2, 1)'), 'ALTER TABLE t ADD PRIMARY KEY (id)'],
	'a new column that is NULL in every row': [TWICE, 'ALTER TABLE t ADD COLUMN w int, ADD UNIQUE KEY uw (w)'],
	'a new column that is NULL, with an old one': [TWICE, 'ALTER TABLE t ADD COLUMN w int, ADD UNIQUE KEY vw (v, w)'],
	'a new column with DEFAULT NULL': [TWICE, 'ALTER TABLE t ADD COLUMN w int DEFAULT NULL UNIQUE'],
	'rows with NULL in one part of the key': [T('id int, a int, b int', '(1, 1, NULL), (2, 1, NULL)'), 'ALTER TABLE t ADD UNIQUE KEY ab (a, b)'],
	// the index is on the whole column, also with a prefix length, so the check is too
	'equal prefixes, different values': [T('id int, v varchar(20)', "(1, 'abcx'), (2, 'abcy')"), 'ALTER TABLE t ADD UNIQUE KEY uv (v(3))'],
	'CREATE UNIQUE INDEX with equal prefixes': [T('id int, v varchar(20)', "(1, 'abcx'), (2, 'abcy')"), 'CREATE UNIQUE INDEX uv ON t (v(3))'],
	'the duplicate column is one of two in the key': [T('id int, v int', '(1, 1), (2, 1)'), 'ALTER TABLE t ADD UNIQUE KEY iv (id, v)'],
	'DROP INDEX, and the same name on other columns': [[...TWICE, 'ALTER TABLE t ADD KEY k (v)'], 'ALTER TABLE t DROP INDEX k, ADD UNIQUE KEY k (id)'],
	// letter case counts only for a primary key that is an index of its own
	'_bin primary key of its own': [['CREATE TABLE t (n int NOT NULL AUTO_INCREMENT, s varchar(10) COLLATE utf8mb4_bin NOT NULL, KEY kn (n))', "INSERT INTO t (s) VALUES ('a'), ('A')"], 'ALTER TABLE t ADD PRIMARY KEY (s)'],
};

for (const mode of ['list', 'plain']) {
	for (const [cases, error] of [[REFUSED, DUPLICATE], [NULLS, /1138|Invalid use of NULL/]]) {
		for (const [name, [setup, statement]] of Object.entries(cases)) {
			test(`#5253 ${mode}: refused before the first write: ${name}`, { skip }, async () => {
				const o = openObject(mode === 'plain');
				for (const a of await run(o, mode, setup)) assert.equal(typeof a, 'object', a);
				const before = snapshot(o);
				const [answer] = await run(o, mode, [statement]);
				assert.match(String(answer), error, JSON.stringify(answer));
				assert.deepEqual(snapshot(o), before);
				assert.deepEqual((await run(o, mode, ['ALTER TABLE t ADD COLUMN later int']))[0], []);
			});
		}
	}
	for (const [name, [setup, statement]] of Object.entries(TAKEN)) {
		test(`#5253 ${mode}: taken: ${name}`, { skip }, async () => {
			const o = openObject(mode === 'plain');
			for (const a of await run(o, mode, [...setup, statement])) assert.equal(typeof a, 'object', a);
		});
	}
}

for (const mode of ['list', 'plain']) {
	test(`#5253 ${mode}: the message names the key, with the suffix the catalog gives`, { skip }, async () => {
		const o = openObject(mode === 'plain');
		await run(o, mode, [...T('id int, v int', '(1, 1), (2, 2)'), 'ALTER TABLE t ADD KEY v (id)', 'UPDATE t SET v = 7']);
		const [answer] = await run(o, mode, ['ALTER TABLE t ADD UNIQUE (v)']);
		assert.match(String(answer), /Duplicate entry '7' for key 'v_2'/);
	});

	// A key can be in the catalog with no index, from a change that failed before this repair.
	test(`#5253 ${mode}: a key with no index is read again before a rebuild`, { skip }, async () => {
		const o = openObject(mode === 'plain');
		await run(o, mode, T('id int, v int, UNIQUE KEY uv (v)', '(1, 1), (2, 2)'));
		const index = o.d.prepare("SELECT name FROM pragma_index_list('t') WHERE \"unique\" = 1").get().name;
		o.d.exec(`DROP INDEX "${index}"; UPDATE t SET v = 1`);
		const before = snapshot(o);
		const [answer] = await run(o, mode, ['ALTER TABLE t ADD COLUMN w int']);
		assert.match(String(answer), /Duplicate entry '1' for key 'uv'/);
		assert.deepEqual(snapshot(o), before);
	});
}

const FIVE = T('id int, a int, b int, c int, d int', '(1, 1, 1, 7, 1), (2, 2, 2, 7, 2)');
const ABSENT = {
	'a dropped column': ["ADD UNIQUE KEY x1 (c, d), DROP COLUMN d", 'd', FIVE],
	'a dropped column, no value twice': ["ADD UNIQUE KEY x1 (c, d), DROP COLUMN d", 'd', T('id int, a int, b int, c int, d int', '(1, 1, 1, 1, 1), (2, 2, 2, 2, 2)')],
	'a name that is no column, after a good key': ["ADD UNIQUE KEY (a), ADD UNIQUE KEY (nope)", 'nope', FIVE],
	'a column that the statement renames': ["CHANGE a q int, ADD UNIQUE KEY (a)", 'a', FIVE],
};
for (const [name, [actions, column, setup]] of Object.entries(ABSENT)) {
	test(`#5253 plain: an added unique key names ${name}: 1072 before the first write`, { skip }, async () => {
		const o = openObject(true);
		await run(o, 'plain', setup);
		const before = snapshot(o);
		const [answer] = await run(o, 'plain', [`ALTER TABLE t ${actions}`]);
		assert.match(String(answer), new RegExp(`1072 Key column '${column}' doesn't exist in table`), JSON.stringify(answer));
		assert.deepEqual(snapshot(o), before);
	});
}

for (const actions of ['DROP COLUMN d', 'DROP INDEX cd, ADD UNIQUE KEY cd (b), DROP COLUMN d']) {
	test(`#5253 plain: a key that loses a column is taken: ${actions}`, { skip }, async () => {
		const o = openObject(true);
		const made = T('id int, a int, b int, c int, d int, UNIQUE KEY cd (c, d)', '(1, 1, 1, 1, 1), (2, 2, 2, 2, 2)');
		for (const a of await run(o, 'plain', [...made, `ALTER TABLE t ${actions}`])) assert.equal(typeof a, 'object', a);
	});
}

// A primary key that the catalog lists and the table does not have.
async function left(rows) {
	const o = openObject(true);
	const answers = await run(o, 'plain', [...T('id int, v int', rows), 'ALTER TABLE t ADD PRIMARY KEY (id)'], older);
	assert.equal(typeof answers.at(-1), 'string', 'the older driver failed');
	const [record] = await run(o, 'plain', ['SHOW CREATE TABLE t'], older);
	assert.match(JSON.stringify(record), /PRIMARY KEY/);
	assert.equal(o.d.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('t') WHERE pk > 0").get().n, 0);
	return o;
}
for (const [name, rows, error] of [['a value two times', '(1, 1), (1, 2)', /1062 Duplicate entry '1' for key 'PRIMARY'/], ['a NULL', '(2, 1), (NULL, 2)', /1138 Invalid use of NULL/]]) {
	test(`#5253 plain: a primary key that was left out, with ${name}`, { skip }, async () => {
		const o = await left(rows);
		const before = snapshot(o);
		const [answer] = await run(o, 'plain', ['ALTER TABLE t ADD later int']);
		assert.match(String(answer), error, JSON.stringify(answer));
		assert.deepEqual(snapshot(o), before);
		for (const a of await run(o, 'plain', ['DELETE FROM t WHERE v = 2', 'ALTER TABLE t ADD later int'])) assert.equal(typeof a, 'object', a);
	});
}
for (const actions of ['DROP PRIMARY KEY', 'DROP PRIMARY KEY, ADD later int']) {
	test(`#5253 plain: a primary key that was left out is dropped: ${actions}`, { skip }, async () => {
		const o = await left('(1, 1), (1, 2)');
		const [answer] = await run(o, 'plain', [`ALTER TABLE t ${actions}`]);
		assert.equal(typeof answer, 'object', String(answer));
	});
}

for (const [name, setup] of [
	['on an AUTO_INCREMENT column', ['CREATE TABLE t (id int NOT NULL AUTO_INCREMENT PRIMARY KEY, v int)', 'INSERT INTO t (v) VALUES (1), (1)']],
	['an index of its own, _bin', ['CREATE TABLE t (n int NOT NULL AUTO_INCREMENT, s varchar(10) COLLATE utf8mb4_bin NOT NULL, KEY kn (n), PRIMARY KEY (s))', "INSERT INTO t (s) VALUES ('a'), ('A')"]],
	['an index of its own, two columns', ['CREATE TABLE t (n int NOT NULL AUTO_INCREMENT, s int NOT NULL, PRIMARY KEY (n, s))', 'INSERT INTO t (s) VALUES (1), (1)']],
]) {
	test(`#5253 plain: a primary key that is there is not read as left out: ${name}`, { skip }, async () => {
		const o = openObject(true);
		for (const a of await run(o, 'plain', [...setup, 'ALTER TABLE t ADD later int', 'ALTER TABLE t MODIFY later bigint'])) assert.equal(typeof a, 'object', a);
	});
}

for (const actions of ['DROP PRIMARY KEY', 'DROP PRIMARY KEY, ADD later int']) {
	test(`#5253 plain: a primary key that was left out over a NULL is not dropped before the row goes: ${actions}`, { skip }, async () => {
		const o = await left('(1, 1), (NULL, 2)');
		const before = snapshot(o);
		const [answer] = await run(o, 'plain', [`ALTER TABLE t ${actions}`]);
		assert.match(String(answer), /1138 Invalid use of NULL/, JSON.stringify(answer));
		assert.deepEqual(snapshot(o), before);
		for (const a of await run(o, 'plain', ['DELETE FROM t WHERE v = 2', `ALTER TABLE t ${actions}`])) assert.equal(typeof a, 'object', a);
		assert.equal(o.d.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('t') WHERE name = 'later'").get().n, actions.includes('later') ? 1 : 0);
	});
}
for (const actions of ['DROP PRIMARY KEY, MODIFY id int NULL', 'DROP PRIMARY KEY, DROP COLUMN id']) {
	test(`#5253 plain: a primary key that was left out over a NULL: ${actions}`, { skip }, async () => {
		const o = await left('(1, 1), (NULL, 2)');
		const [answer] = await run(o, 'plain', [`ALTER TABLE t ${actions}`]);
		assert.equal(typeof answer, 'object', String(answer));
	});
}

// CHANGE gives the column its new name: the definition is the one of that name.
for (const actions of ['CHANGE id z int', 'CHANGE ID z int NULL', 'CHANGE id z int, CHANGE v id int NOT NULL']) {
	test(`#5253 plain: a primary key that was left out over a NULL: DROP PRIMARY KEY, ${actions}`, { skip }, async () => {
		const o = await left('(1, 1), (NULL, 2)');
		const [answer] = await run(o, 'plain', [`ALTER TABLE t DROP PRIMARY KEY, ${actions}`]);
		assert.equal(typeof answer, 'object', String(answer));
		assert.equal(o.d.prepare('SELECT COUNT(*) AS n FROM t WHERE z IS NULL').get().n, 1);
	});
}
test('#5253 plain: CHANGE to a NOT NULL name over a left-out primary key with a NULL: 1138 before the first write', { skip }, async () => {
	const o = await left('(1, 1), (NULL, 2)');
	const before = snapshot(o);
	const [answer] = await run(o, 'plain', ['ALTER TABLE t DROP PRIMARY KEY, CHANGE id z int NOT NULL']);
	assert.match(String(answer), /1138 Invalid use of NULL/, JSON.stringify(answer));
	assert.deepEqual(snapshot(o), before);
});
