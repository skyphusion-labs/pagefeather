// node --test runtime/tests/driver-alter-answers.test.mjs  (pagefeather#5188; needs the driver checkout build.sh fetches)
// A copy of the pinned driver gets every driver patch that build.sh applies, in that order. driver-rebuild-list.php runs
// the statements on D1_PDO; this process answers each message with index/php-message.mjs on node:sqlite, with rebuilds
// as one list and one statement at a time. The expected answers are those of MySQL 8.4, except 1235: a limit of the driver.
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
const apply = (file) => spawnSync('python3', ['-I', here('../php/patch-alter-answers.py'), file], { encoding: 'utf8' });

let work;
let driver;
before(() => {
	if (skip) return;
	work = mkdtempSync(join(tmpdir(), 'alter-answers-'));
	driver = join(work, 'driver');
	mkdirSync(driver);
	assert.equal(spawnSync('cp', ['-RL', plugin + '/.', driver]).status, 0, 'cp -RL'); // as build.sh does
	for (const p of patches) assert.equal(spawnSync('python3', ['-I', here('../php/' + p), join(driver, engineFile)]).status, 0, p);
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
// meanwhile: what another request does at '@do:other'.
async function run(mode, o, statements, meanwhile = []) {
	const dbState = createDbState();
	Object.assign(dbState, { sqlDb: o.db, sqlStorage: o.storage, undoLog: null });
	const state = { runEpoch: 0, dbState, undo: () => null, fault: createFaultState(), stats: { calls: 0, ms: 0, log: [], rowsRead: 0, rowsWritten: 0, dbTables: {} }, ENV: {}, phpLock: { progress() {} }, mailState: {}, noteFailure() {} };
	const php = spawn('php', [here('./driver-rebuild-list.php'), driver, mode, JSON.stringify(statements), ''], { stdio: ['pipe', 'pipe', 'pipe'] });
	let err = '';
	php.stderr.on('data', (c) => { err += c; });
	php.stdin.on('error', () => {});
	const closed = new Promise((resolve) => php.on('close', resolve));
	const results = [];
	for await (const line of createInterface({ input: php.stdout })) {
		if (line.startsWith('@result ')) results.push(JSON.parse(line.slice(8)));
		else if (line.startsWith('@call ') && line.startsWith('@call {"test_do"')) { ok(await run(mode, o, meanwhile)); php.stdin.write('{}\n'); }
		else if (line.startsWith('@call ')) php.stdin.write((await routePhpMessage(state, line.slice(6), 0)).replace(/\n/g, ' ') + '\n');
		else if (line !== '@ready') err += line + '\n';
	}
	assert.equal(await closed, 0, err);
	assert.doesNotMatch(err, /(Warning|Notice|Deprecated): /, 'PHP said nothing');
	assert.equal(results.length, statements.filter((s) => !s.startsWith('@do:')).length, err);
	return results.map((r) => (r.ok ? r.rows : r.error));
}

const ok = (answers) => { for (const a of answers) assert.ok(Array.isArray(a), String(a)); };
// The tables of SQLite, their rows, and the catalog.
const dump = (o) => ['sqlite_master', 't', 'u', ...['tables', 'columns', 'statistics'].map((t) => '_wp_sqlite_mysql_information_schema_' + t)]
	.map((t) => JSON.stringify(o.d.prepare(`SELECT * FROM ${t}`).all()));

const SEED = [
	"CREATE TABLE t (a int NOT NULL, b int, PRIMARY KEY (a), KEY k (b)) COMMENT='old'",
	'CREATE TABLE u (a int)',
	'INSERT INTO t VALUES (1, 2), (3, 4)',
];
async function seeded(mode) {
	const o = openObject(mode === 'plain');
	ok(await run(mode, o, SEED));
	return o;
}
const COMMENT = (table) => `SELECT table_comment FROM information_schema.tables WHERE table_name = '${table}'`;
const COLUMNS = "SELECT column_name FROM information_schema.columns WHERE table_name = 't' ORDER BY ordinal_position";

const NO_PARTITION = /1505 Partition management on a not partitioned table is not possible/;
const NO_COLUMN = (name) => new RegExp(`1054 Unknown column '${name}' in 't'`);
const REFUSED = [
	...['DROP PARTITION p0', 'TRUNCATE PARTITION ALL', 'EXCHANGE PARTITION p0 WITH TABLE u', 'DISCARD PARTITION p0 TABLESPACE', 'IMPORT PARTITION p0 TABLESPACE', 'ALGORITHM=INPLACE, LOCK=NONE, DROP PARTITION p0'].map((a) => [a, NO_PARTITION]),
	['DISCARD TABLESPACE', /1235 This version of MySQL doesn't yet support 'DISCARD TABLESPACE'/],
	['IMPORT TABLESPACE', /1235 This version of MySQL doesn't yet support 'IMPORT TABLESPACE'/],
	['SECONDARY_LOAD', /3889 Secondary engine operation failed/],
	['SECONDARY_UNLOAD', /3889 Secondary engine operation failed/],
	// With another action in one statement: nothing of it is done.
	['ADD c int, ALTER COLUMN b SET INVISIBLE', /1235 This version of MySQL doesn't yet support 'SET INVISIBLE'/],
	['ADD c int, ALTER nope SET INVISIBLE', NO_COLUMN('nope')],
	['MODIFY nope int', NO_COLUMN('nope')],
	['ADD c int, MODIFY COLUMN nope int', NO_COLUMN('nope')],
	['DROP b, CHANGE nope z int', NO_COLUMN('nope')],
	["CHANGE COLUMN nope z int, COMMENT='new'", NO_COLUMN('nope')],
	['ADD x int, MODIFY x bigint', NO_COLUMN('x')],
	// A column that one action took is not there for the next one; the DROPs are first, wherever they stand.
	['CHANGE b x varchar(20), CHANGE b y int', NO_COLUMN('b')],
	['CHANGE b x int, DROP b', NO_COLUMN('b')],
	['DROP b, MODIFY B bigint', NO_COLUMN('B')],
	['RENAME COLUMN b TO c, MODIFY b int', NO_COLUMN('b')],
	['MODIFY b bigint, RENAME COLUMN b TO c', NO_COLUMN('b')],
	// A column name with a table name.
	...['MODIFY t.b bigint', 'CHANGE t.b b2 int', 'DROP t.b', 'ALTER COLUMN t.b SET DEFAULT 1', 'RENAME COLUMN t.b TO z', 'MODIFY .b int', 'ADD c int, MODIFY wp.t.b bigint'].map((a) => [a, /1064 You have an error in your SQL syntax/]),
	// All names before SET INVISIBLE.
	['ALTER b SET INVISIBLE, MODIFY nope int', NO_COLUMN('nope')],
	['ADD c int, ALTER nope SET VISIBLE', NO_COLUMN('nope')],
	[`ADD c int, COMMENT='${'x'.repeat(2049)}'`, /1628 Comment for table 't' is too long \(max = 2048\)/],
];

test('build.sh runs the patch after patch-rename.py, whose pf_rename_name it calls', () => {
	assert.ok(patches.includes('patch-rename.py') && patches.indexOf('patch-alter-answers.py') > patches.indexOf('patch-rename.py'), patches.join(' '));
});

test('the patch stops when its line is not there', () => {
	const dir = mkdtempSync(join(tmpdir(), 'alter-answers-stop-'));
	try {
		writeFileSync(join(dir, 'engine.php'), '<?php\n');
		const got = apply(join(dir, 'engine.php'));
		assert.notEqual(got.status, 0);
		assert.match(got.stderr, /patch-alter-answers: expected 1 of/);
		assert.equal(readFileSync(join(dir, 'engine.php'), 'utf8'), '<?php\n');
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const mode of ['list', 'plain']) {
	test(`an action that cannot be done is refused before the first write (${mode})`, { skip, timeout: 120000 }, async () => {
		const o = await seeded(mode);
		const before = dump(o);
		for (const [action, error] of REFUSED) {
			const [answer] = await run(mode, o, [`ALTER TABLE t ${action}`]);
			assert.match(String(answer), error, action);
			assert.deepEqual(dump(o), before, action);
		}
		const [whole] = await run(mode, o, ['ALTER TABLE t MODIFY nope int']);
		assert.equal(whole, "SQLSTATE[42S22]: Column not found: 1054 Unknown column 'nope' in 't'");
		const [gone] = await run(mode, o, ['ALTER TABLE nothing DROP PARTITION p0']);
		assert.match(String(gone), /nothing.*doesn't exist/);
		const [, qualified] = await run(mode, o, ['USE information_schema', 'ALTER TABLE wp.t DROP PARTITION p0']);
		assert.match(String(qualified), NO_PARTITION);
		assert.deepEqual(dump(o), before);
	});

	test(`ANALYZE, CHECK, OPTIMIZE and REPAIR PARTITION answer rows, as MySQL (${mode})`, { skip }, async () => {
		const o = await seeded(mode);
		const before = dump(o);
		const actions = ['ANALYZE PARTITION p0', 'CHECK PARTITION p0', 'OPTIMIZE PARTITION ALL', 'REPAIR PARTITION p0'];
		const a = await run(mode, o, actions.map((action) => `@assoc:ALTER TABLE t ${action}`));
		for (const [i, operation] of ['analyze', 'check', 'optimize', 'repair'].entries()) {
			assert.ok(Array.isArray(a[i]), String(a[i]));
			assert.deepEqual(a[i], [
				{ Table: 'wp.t', Op: operation, Msg_type: 'Error', Msg_text: 'Partition management on a not partitioned table is not possible' },
				{ Table: 'wp.t', Op: operation, Msg_type: 'status', Msg_text: 'Operation failed' },
			]);
		}
		assert.deepEqual(dump(o), before);
	});

	test(`ALTER TABLE COMMENT is recorded, also with other changes (${mode})`, { skip }, async () => {
		const o = await seeded(mode);
		let a = await run(mode, o, ["ALTER TABLE t COMMENT = 'new'", COMMENT('t')]);
		ok(a);
		assert.deepEqual(a[1], [['new']]);
		a = await run(mode, o, ["ALTER TABLE t ADD c int, COMMENT='first' COMMENT 'it''s'", COMMENT('t'), COLUMNS]);
		ok(a);
		assert.deepEqual(a[1], [["it's"]]);
		assert.deepEqual(a[2], [['a'], ['b'], ['c']]);
		a = await run(mode, o, ['ALTER TABLE t DROP c', COMMENT('t'), "ALTER TABLE t COMMENT ''", COMMENT('t'), "ALTER TABLE t RENAME TO v, COMMENT='moved'", COMMENT('v')]);
		ok(a);
		assert.deepEqual([a[1], a[3], a[5]], [[["it's"]], [['']], [['moved']]]);
	});

	test(`DROP FOREIGN KEY keeps the column that has the name of the key (${mode})`, { skip }, async () => {
		for (const [key, action, type, nullable] of [
			['pid', 'DROP FOREIGN KEY pid', 'int', ''],
			['pid', 'DROP FOREIGN KEY pid, MODIFY pid bigint', 'bigint', ''],
			['pid', 'DROP FOREIGN KEY pid', 'int', 'NOT NULL'],
			['fk_pid', 'DROP FOREIGN KEY fk_pid', 'int', ''],
		]) {
			const a = await run(mode, openObject(mode === 'plain'), [
				'CREATE TABLE p (id int PRIMARY KEY)',
				`CREATE TABLE c (id int PRIMARY KEY, pid int ${nullable}, KEY pid (pid), CONSTRAINT ${key} FOREIGN KEY (pid) REFERENCES p (id))`,
				'INSERT INTO p VALUES (1)',
				'INSERT INTO c VALUES (1, 1)',
				`ALTER TABLE c ${action}`,
				'SELECT pid FROM c',
				"SELECT column_type FROM information_schema.columns WHERE table_name = 'c' AND column_name = 'pid'",
				'INSERT INTO c VALUES (2, 7)',
			]);
			ok(a);
			assert.deepEqual([a[5], a[6]], [[['1']], [[type]]], action);
		}
	});

	test(`a long table comment is cut in a mode that is not strict (${mode})`, { skip }, async () => {
		const o = await seeded(mode);
		const a = await run(mode, o, ["SET sql_mode=''", `ALTER TABLE t COMMENT='${'\u00e9'.repeat(2049)}'`, COMMENT('t')]);
		ok(a);
		assert.deepEqual(a[2], [['\u00e9'.repeat(2048)]]);
	});

	test(`the actions that change no row and no answer stay ok, and MODIFY of a real column works (${mode})`, { skip }, async () => {
		const o = await seeded(mode);
		ok(await run(mode, o, [
			'ALTER TABLE t ALTER INDEX k INVISIBLE',
			'ALTER TABLE t ALTER COLUMN b SET VISIBLE',
			'ALTER TABLE t PARTITION BY HASH(a)',
			'ALTER TABLE t ADD PARTITION (PARTITION p1 VALUES LESS THAN (10))',
			'ALTER TABLE t COALESCE PARTITION 2',
			'ALTER TABLE t REORGANIZE PARTITION p0 INTO (PARTITION p1 VALUES LESS THAN (1))',
			'ALTER TABLE t REBUILD PARTITION p0',
			'ALTER TABLE t REMOVE PARTITIONING',
			'ALTER TABLE t ADD iv int INVISIBLE',
			'ALTER TABLE t MODIFY iv int INVISIBLE',
			'ALTER TABLE t CHANGE iv iv int INVISIBLE',
			`ALTER TABLE t COMMENT='${'\u00e9'.repeat(2048)}'`,
			'ALTER TABLE t MODIFY B bigint',
			'ALTER TABLE t CHANGE b b2 bigint',
			'CREATE TABLE w (id int NOT NULL AUTO_INCREMENT /*!80023 INVISIBLE */, x int, PRIMARY KEY (id))',
		]));
		const [rows] = await run(mode, o, ['SELECT a, b2 FROM t ORDER BY a']);
		assert.deepEqual(rows, [['1', '2'], ['3', '4']]);
	});
	test(`a change of another request is seen (${mode})`, { skip }, async () => {
		const o = await seeded(mode);
		let a = await run(mode, o, ['ALTER TABLE t MODIFY x bigint', '@do:other', 'ALTER TABLE t MODIFY x bigint'], ['ALTER TABLE t ADD x int']);
		assert.match(String(a[0]), NO_COLUMN('x'));
		ok([a[1]]);
		a = await run(mode, o, ['ALTER TABLE t ANALYZE PARTITION p0', '@do:other', 'ALTER TABLE t MODIFY x bigint'], ['ALTER TABLE t DROP x']);
		ok([a[0]]);
		assert.match(String(a[1]), NO_COLUMN('x'));
	});
}

test('a temporary table hides the permanent one, on native PDO', { skip }, async () => {
	const a = await run('native', openObject(false), [
		"CREATE TABLE t (a int) COMMENT='permanent'",
		'CREATE TEMPORARY TABLE t (z int)',
		'ALTER TABLE t MODIFY a int',
		"ALTER TABLE t MODIFY z bigint, COMMENT='temporary'",
		'SHOW CREATE TABLE t',
		'DROP TEMPORARY TABLE t',
		'SHOW CREATE TABLE t',
	]);
	assert.match(String(a[2]), NO_COLUMN('a'));
	ok([a[3]]);
	assert.match(a[4][0][1], /`z` bigint[^]*COMMENT='temporary'/);
	assert.match(a[6][0][1], /`a` int[^]*COMMENT='permanent'/);
});

// pagefeather#5282: the driver made a plain column for a generated one, and it read NULL.
const GENERATED = [
	'CREATE TABLE g (a int, b int GENERATED ALWAYS AS (a + 1) VIRTUAL)',
	'CREATE TABLE g (a int, b int GENERATED ALWAYS AS (a + 1) STORED)',
	'CREATE TABLE g (a int, b int AS (a + 1))',
	'CREATE TABLE IF NOT EXISTS g (a int, b int AS (a + 1) STORED)',
	'ALTER TABLE t ADD c int AS (a + 1) VIRTUAL',
	'ALTER TABLE t ADD COLUMN c int GENERATED ALWAYS AS (a + 1) STORED',
	'ALTER TABLE t ADD (c int, d int AS (a))',
	'ALTER TABLE t ADD c int, ADD d int AS (a)',
	'ALTER TABLE t MODIFY b int AS (a + 1)',
	'ALTER TABLE t CHANGE b c int GENERATED ALWAYS AS (a) VIRTUAL',
];
for (const mode of ['list', 'plain', 'native']) {
	test(`#5282 ${mode}: a generated column is refused and nothing is written`, { skip, timeout: 120000 }, async () => {
		const o = openObject(mode === 'plain');
		// Native PDO keeps its database in the PHP process, so the setup and the statements are one run.
		const statements = [...SEED, ...GENERATED, 'CREATE TABLE IF NOT EXISTS t (a int, b int AS (a))', COLUMNS, 'SELECT a, b FROM t ORDER BY a',
			"SELECT table_name FROM information_schema.tables WHERE table_name IN ('g', 't', 'u') ORDER BY table_name"];
		const a = (await run(mode, o, statements)).slice(SEED.length);
		GENERATED.forEach((sql, i) => assert.match(String(a[i]), /1235 This version of MySQL doesn't yet support 'generated columns'/, sql));
		const [stays, columns, rows, tables] = a.slice(GENERATED.length);
		ok([stays]);
		assert.deepEqual(columns.map((r) => r[0]), ['a', 'b']);
		assert.deepEqual(rows.map((r) => r.map(Number)), [[1, 2], [3, 4]]);
		assert.deepEqual(tables.map((r) => r[0]), ['t', 'u']);
	});
}
