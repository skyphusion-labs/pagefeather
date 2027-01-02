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
	const cut = { left: Infinity }; // the writes that still work
	const exec = (sql, ...params) => {
		if (!/^\s*(SELECT|PRAGMA)\b/i.test(sql) && cut.left-- <= 0) throw new Error('network connection lost');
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
	return { d, storage, cut, db: { exec, databaseSize: 4096 } };
}

// The statements in one PHP run on o. One answer for each statement: its rows, or the error text.
// meanwhile: what another request does at '@do:other'.
async function run(mode, o, statements, meanwhile = [], log = null) {
	const dbState = createDbState();
	Object.assign(dbState, { sqlDb: o.db, sqlStorage: o.storage, undoLog: null });
	const state = { runEpoch: 0, dbState, undo: () => null, fault: createFaultState(), stats: { calls: 0, ms: 0, log: [], rowsRead: 0, rowsWritten: 0, dbTables: {} }, ENV: {}, phpLock: { progress() {} }, mailState: {}, noteFailure() {} };
	const php = spawn('php', [here('./driver-rebuild-list.php'), driver, mode, JSON.stringify(statements), log ? 'log' : ''], { stdio: ['pipe', 'pipe', 'pipe'] });
	let err = '';
	php.stderr.on('data', (c) => { err += c; });
	php.stdin.on('error', () => {});
	const closed = new Promise((resolve) => php.on('close', resolve));
	const results = [];
	for await (const line of createInterface({ input: php.stdout })) {
		if (line.startsWith('@result ')) results.push(JSON.parse(line.slice(8)));
		else if (line.startsWith('@call ') && line.startsWith('@call {"test_do"')) { ok(await run(mode, o, meanwhile)); php.stdin.write('{}\n'); }
		else if (line.startsWith('@call ')) php.stdin.write((await routePhpMessage(state, line.slice(6), 0)).replace(/\n/g, ' ') + '\n');
		else if (log && line.startsWith('@sql ')) log.push(JSON.parse(line.slice(5)));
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
const NO_DROP = (name) => new RegExp(`1091 Can't DROP '${name}'; check that column/key exists`);
const NO_KEY = (name) => new RegExp(`1176 Key '${name}' doesn't exist in table 't'`);
const ALONE = /1235 .*RENAME COLUMN with another change/;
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
	// A column name with a table name.
	...['MODIFY t.b bigint', 'CHANGE t.b b2 int', 'DROP t.b', 'ALTER COLUMN t.b SET DEFAULT 1', 'RENAME COLUMN t.b TO z', 'MODIFY .b int', 'ADD c int, MODIFY wp.t.b bigint'].map((a) => [a, /1064 You have an error in your SQL syntax/]),
	// All names before SET INVISIBLE.
	['ALTER b SET INVISIBLE, MODIFY nope int', NO_COLUMN('nope')],
	['ADD c int, ALTER nope SET VISIBLE', NO_COLUMN('nope')],
	[`ADD c int, COMMENT='${'x'.repeat(2049)}'`, /1628 Comment for table 't' is too long \(max = 2048\)/],
	// DROP of a column that is not there, or of one twice.
	['DROP nope', NO_DROP('nope')],
	['DROP COLUMN b, DROP COLUMN B', NO_DROP('B')],
	['ADD e int, DROP e', NO_DROP('e')],
	['DROP nope, MODIFY b bigint, ADD e int, ADD KEY k2 (e)', NO_DROP('nope')],
	['MODIFY nope int, DROP nope2', NO_COLUMN('nope')],
	// ALTER INDEX of a key that the table does not have when the statement starts, or that it drops.
	['ALTER INDEX nope INVISIBLE', NO_KEY('nope')],
	['ALTER INDEX nope VISIBLE', NO_KEY('nope')],
	['ADD e int, MODIFY b bigint, ADD KEY k2 (e), ALTER INDEX nope INVISIBLE', NO_KEY('nope')],
	['ADD KEY k2 (a), ALTER INDEX k2 INVISIBLE', NO_KEY('k2')],
	['DROP KEY k, ALTER INDEX k INVISIBLE', NO_KEY('k')],
	// RENAME COLUMN.
	['RENAME COLUMN nope TO z', NO_COLUMN('nope')],
	['RENAME COLUMN b TO A', /1060 Duplicate column name 'A'/],
	// RENAME COLUMN with any other part.
	...['MODIFY a bigint', 'CHANGE c z int', 'ADD z int', 'ADD c int AFTER nope', 'ADD e int UNIQUE KEY', 'ADD KEY k2 (b)', 'ADD CHECK (b > 0)', 'DROP a', 'DROP KEY k', 'DROP CONSTRAINT nope', 'RENAME INDEX k TO k2', 'ALTER COLUMN b SET DEFAULT 1', "COMMENT='new'", 'ENGINE=InnoDB'].map((a) => [`RENAME COLUMN b TO y, ${a}`, ALONE]),
	['MODIFY b bigint, RENAME COLUMN b TO c', ALONE],
	['RENAME COLUMN b TO `z `', /1166 Incorrect column name 'z '/],
];

// A table with two CHECKs and a foreign key. ch is not enforced and one row breaks it.
const CHECKED = [
	'CREATE TABLE p (id int PRIMARY KEY)',
	'INSERT INTO p VALUES (1), (2)',
	'CREATE TABLE t (a int NOT NULL PRIMARY KEY, b int, c int, d int, KEY k (b), CONSTRAINT ch CHECK (b > 0) NOT ENFORCED, CONSTRAINT good CHECK (c > 0), CONSTRAINT f FOREIGN KEY (d) REFERENCES p (id))',
	'INSERT INTO t VALUES (1, -5, 1, 1), (2, 2, 2, 2)',
	'CREATE TABLE u (a int)',
];
async function checked(mode, statements = CHECKED) {
	const o = openObject(mode === 'plain');
	ok(await run(mode === 'native' ? 'native' : mode, o, statements));
	return o;
}
const VIOLATED = /3819 Check constraint 'ch' is violated\./;
const USES = (check, column) => new RegExp(`3959 Check constraint '${check}' uses column '${column}', hence column cannot be dropped or renamed\\.`);
const CHECKED_REFUSED = [
	['ALTER CHECK ch ENFORCED', VIOLATED],
	['ALTER CONSTRAINT CH ENFORCED', VIOLATED],
	['ADD e int, ADD KEY k2 (e), MODIFY c bigint, ALTER CHECK ch ENFORCED', VIOLATED],
	['ALTER CHECK nope ENFORCED', /3821 Check constraint 'nope' is not found in the table\./],
	['ADD e int, ALTER CHECK nope NOT ENFORCED', /3821 /],
	['MODIFY nope int, ALTER CHECK nope ENFORCED', /3821 /],
	['ALTER CHECK f NOT ENFORCED', /3821 Check constraint 'f'/],
	['DROP CHECK ch, ALTER CHECK ch ENFORCED', /3821 /],
	['DROP b, ALTER CHECK ch NOT ENFORCED', /3821 /],
	['ADD CONSTRAINT n CHECK (c < 100), ALTER CHECK n NOT ENFORCED', /3821 /],
	['ALTER CONSTRAINT nope ENFORCED', /3940 Constraint 'nope' does not exist\./],
	['ALTER CONSTRAINT k ENFORCED', /3940 /],
	['ALTER CONSTRAINT f NOT ENFORCED', /3941 Altering constraint enforcement is not supported for the constraint 'f'\./],
	['ADD e int, ALTER CONSTRAINT `PRIMARY` NOT ENFORCED', /3941 /],
	['ALTER CHECK ch ENFORCED, MODIFY b bigint', /1235 .*ENFORCED with a change of a column of the CHECK/],
	['ALTER CHECK good NOT ENFORCED, CHANGE c z int', USES('good', 'c')],
	['RENAME COLUMN b TO z', USES('ch', 'b')],
	['ADD e int, RENAME COLUMN c TO z', ALONE],
	['DROP CHECK good, RENAME COLUMN c TO d', ALONE],
	['RENAME COLUMN c TO z', USES('good', 'c')],
];
// A table with no CHECK and no foreign key, for the renames that work.
const PLAIN_TABLE = ['CREATE TABLE t (a int PRIMARY KEY, b int, c int, d int, KEY k (b))', 'INSERT INTO t VALUES (1, 2, 3, 4)'];
// [actions, columns after, the row after, true: a swap or a chain, which takes two writes of the record]
const RENAMED = [
	['RENAME COLUMN b TO z', 'a z c d', '1 2 3 4'],
	['RENAME COLUMN B TO B', 'a B c d', '1 2 3 4'],
	['RENAME COLUMN b TO y, RENAME COLUMN c TO z', 'a y z d', '1 2 3 4'],
	['RENAME COLUMN a TO z, ALGORITHM=INPLACE, LOCK=NONE', 'z b c d', '1 2 3 4'],
	['RENAME COLUMN b TO c, RENAME COLUMN c TO b', 'a c b d', '1 2 3 4', true],
	['RENAME COLUMN b TO c, RENAME COLUMN c TO z', 'a c z d', '1 2 3 4', true],
];
const row = (r) => r.map((v) => v ?? '-').join(' ');

test('build.sh runs the patch after patch-rename.py, whose pf_rename_name it calls', () => {
	assert.ok(patches.includes('patch-rename.py') && patches.indexOf('patch-alter-answers.py') > patches.indexOf('patch-rename.py'), patches.join(' '));
});

test('build.sh runs the charset patch after the patch that it must follow', () => {
	assert.ok(patches.includes('patch-alter-answers.py') && patches.indexOf('patch-charset.py') > patches.indexOf('patch-alter-answers.py'), patches.join(' '));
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

for (const mode of ['list', 'plain']) {
	test(`ENFORCED is refused before the first write (${mode})`, { skip, timeout: 120000 }, async () => {
		const o = await checked(mode);
		const before = dump(o);
		for (const [action, error] of CHECKED_REFUSED) {
			const [answer] = await run(mode, o, [`ALTER TABLE t ${action}`]);
			assert.match(String(answer), error, action);
			assert.deepEqual(dump(o), before, action);
		}
		const [referenced] = await run(mode, o, ['ALTER TABLE p RENAME COLUMN id TO pid']);
		assert.match(String(referenced), /1235 .*foreign key of t points to/);
		assert.deepEqual(dump(o), before);
	});
}

for (const mode of ['list', 'plain', 'native']) {
	// Native PDO keeps its database in the PHP process, so the setup and the statements are one run.
	const after = async (setup, statements) => (await run(mode, openObject(mode === 'plain'), [...setup, ...statements])).slice(setup.length);

	test(`RENAME COLUMN keeps the rows and the keys (${mode})`, { skip, timeout: 120000 }, async () => {
		for (const [actions, columns, values, moved] of RENAMED) {
			if (moved && mode === 'plain') {
				const a = await after(PLAIN_TABLE, [`ALTER TABLE t ${actions}`, 'SELECT * FROM t']);
				assert.match(String(a[0]), /1235 .*old name of another column/, actions);
				assert.equal(row(a[1][0]), values, actions);
				continue;
			}
			const a = await after(PLAIN_TABLE, [`ALTER TABLE t ${actions}`, 'SELECT * FROM t', COLUMNS,
				"SELECT COUNT(*) FROM information_schema.statistics s WHERE table_name = 't' AND NOT EXISTS (SELECT 1 FROM information_schema.columns c WHERE c.table_name = s.table_name AND c.column_name = s.column_name)",
				'ALTER TABLE t ADD last int']);
			ok(a);
			assert.equal(row(a[1][0]), values, actions);
			assert.equal(a[2].map((r) => r[0]).join(' '), columns, actions);
			assert.deepEqual(a[3], [['0']], actions);
		}
	});

	test(`RENAME COLUMN of the column of a foreign key keeps the key (${mode})`, { skip }, async () => {
		const a = await after(CHECKED, ['ALTER TABLE t RENAME COLUMN d TO z', 'SHOW CREATE TABLE t',
			"SELECT column_name FROM information_schema.key_column_usage WHERE table_name = 't' AND referenced_table_name = 'p'",
			'DELETE FROM p WHERE id = 2', 'SELECT z FROM t ORDER BY a']);
		ok([a[0], a[1], a[2], a[4]]);
		assert.match(a[1][0][1], /FOREIGN KEY \(`z`\) REFERENCES `p` \(`id`\)/);
		assert.deepEqual(a[2], [['z']]);
		// The row of t still points to the row of p, so that row stays. The list object of this test holds no key, also with no ALTER.
		if (mode !== 'list') assert.match(String(a[3]), /FOREIGN KEY|foreign key/);
		assert.deepEqual(a[4], [['1'], ['2']]);
	});

	test(`[NOT] ENFORCED is recorded and the rows are held to it (${mode})`, { skip }, async () => {
		const a = await after(CHECKED, [
			'ALTER TABLE t ALTER CHECK good NOT ENFORCED, MODIFY d bigint, ADD e int, ADD KEY k2 (e)',
			'INSERT INTO t (a, c) VALUES (3, -1)',
			'DELETE FROM t WHERE a <> 2',
			'INSERT INTO t (a, b) VALUES (4, NULL)',
			'ALTER TABLE t ALTER CONSTRAINT ch ENFORCED, ADD f int',
			'INSERT INTO t (a, b) VALUES (5, -1)',
			'SHOW CREATE TABLE t',
			'ALTER TABLE t ALTER CHECK good ENFORCED, ALTER CHECK good NOT ENFORCED',
			'ALTER TABLE t ALTER CHECK ch ENFORCED, ALTER CHECK ch NOT ENFORCED',
			'INSERT INTO t (a, b) VALUES (6, -1)',
			'SELECT a FROM t ORDER BY a',
		]);
		ok([a[0], a[1], a[4], a[6], a[7], a[8], a[9]]);
		assert.match(String(a[5]), /[Cc]heck constraint|CHECK constraint/);
		assert.match(a[6][0][1], /CONSTRAINT `ch` CHECK \(b > 0\),\n/);
		assert.match(a[6][0][1], /CONSTRAINT `good` CHECK \(c > 0\) \/\*!80016 NOT ENFORCED \*\//);
		assert.deepEqual(a[10], [['2'], ['4'], ['6']]);
	});
}

test('the charset patch stops when its line is not there', () => {
	const dir = mkdtempSync(join(tmpdir(), 'charset-stop-'));
	try {
		for (const f of ['class-wp-mysql-on-sqlite.php', 'class-wp-sqlite-information-schema-builder.php']) writeFileSync(join(dir, f), '<?php\n');
		const got = spawnSync('python3', ['-I', here('../php/patch-charset.py'), join(dir, 'class-wp-mysql-on-sqlite.php')], { encoding: 'utf8' });
		assert.notEqual(got.status, 0);
		assert.match(got.stderr, /patch-charset: expected 1 of/);
		assert.equal(readFileSync(join(dir, 'class-wp-mysql-on-sqlite.php'), 'utf8'), '<?php\n');
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

// pagefeather#5188, pagefeather#5258: the record of the character set and collation. The expected values are those of MySQL 8.4.
const CS_TABLE = ["CREATE TABLE t (v varchar(100), e enum('a','b'), b varbinary(5), k varchar(9) CHARACTER SET ascii COLLATE ascii_bin)", "INSERT INTO t VALUES ('A', 'b', 'x', 'y')"];
const CS_RECORD = [
	"SELECT table_collation FROM information_schema.tables WHERE table_name = 't'",
	"SELECT column_name, character_set_name, collation_name, character_octet_length FROM information_schema.columns WHERE table_name = 't' AND character_set_name IS NOT NULL ORDER BY ordinal_position",
];
const V = 'v utf8mb4 utf8mb4_0900_ai_ci 400';
const E = 'e utf8mb4 utf8mb4_0900_ai_ci 4';
const K = 'k ascii ascii_bin 9';
const CONVERTED = (set, collation, bytes) => [`v ${set} ${collation} ${100 * bytes}`, `e ${set} ${collation} ${bytes}`, `k ${set} ${collation} ${9 * bytes}`];
// The ALTER TABLE, the table collation, and the string columns.
const CS_ALTERED = [
	['DEFAULT CHARACTER SET latin1', 'latin1_swedish_ci', [V, E, K]],
	['COLLATE utf8mb4_bin', 'utf8mb4_bin', [V, E, K]],
	['AUTO_INCREMENT=5, CHARSET=utf8mb3', 'utf8_general_ci', [V, E, K]],
	['DISABLE KEYS, CHARACTER SET latin1', 'latin1_swedish_ci', [V, E, K]],
	['DEFAULT CHARACTER SET latin1, ADD n varchar(3), MODIFY v varchar(50)', 'latin1_swedish_ci', ['v latin1 latin1_swedish_ci 50', E, K, 'n latin1 latin1_swedish_ci 3']],
	['ADD n varchar(3) COLLATE latin1_bin', 'utf8mb4_0900_ai_ci', [V, E, K, 'n latin1 latin1_bin 3']],
	['CONVERT TO CHARACTER SET latin1', 'latin1_swedish_ci', CONVERTED('latin1', 'latin1_swedish_ci', 1)],
	['CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci, ADD n varchar(3) COLLATE latin1_bin', 'utf8mb4_unicode_ci', [...CONVERTED('utf8mb4', 'utf8mb4_unicode_ci', 4), 'n utf8mb4 utf8mb4_unicode_ci 12']],
	['CONVERT TO CHARACTER SET DEFAULT', 'utf8mb4_0900_ai_ci', CONVERTED('utf8mb4', 'utf8mb4_0900_ai_ci', 4)],
];
const CS_REFUSED = [
	['CONVERT TO CHARACTER SET nope', /1115 Unknown character set: 'nope'/],
	['COLLATE nope_ci', /1273 Unknown collation: 'nope_ci'/],
	['ADD n int, CHARACTER SET latin1 COLLATE utf8mb4_bin', /1253 COLLATION 'utf8mb4_bin' is not valid for CHARACTER SET 'latin1'/],
	['COLLATE utf8mb4_bin, COLLATE latin1_bin', /1253 COLLATION 'latin1_bin' is not valid/],
	['CHARACTER SET latin1, CHARACTER SET utf8mb4', /1302 Conflicting declarations: 'CHARACTER SET latin1' and 'CHARACTER SET utf8mb4'/],
	['CONVERT TO CHARACTER SET binary', /1235 This version of MySQL doesn't yet support 'CONVERT TO CHARACTER SET binary'/],
	['CONVERT TO CHARACTER SET latin1, COLLATE latin1_bin', /1235 .*with a CHARACTER SET or COLLATE table option/],
	['CHARACTER SET utf8mb4, CONVERT TO CHARACTER SET utf8mb4', /1235 .*with a CHARACTER SET or COLLATE table option/],
	['CONVERT TO CHARACTER SET latin1, ADD n varchar(3) BINARY', /1235 .*with a BINARY column/],
];
// CREATE TABLE, the table collation, and the string columns.
const CS_CREATED = [
	['(id int, k varchar(9) CHARACTER SET ascii COLLATE ascii_bin, b varchar(9)) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_520_ci', 'utf8mb4_unicode_520_ci', ['k ascii ascii_bin 9', 'b utf8mb4 utf8mb4_unicode_520_ci 36']],
	['(v varchar(3) COLLATE utf8mb4_bin, w varchar(3), y varchar(3) BINARY) CHARSET=latin1', 'latin1_swedish_ci', ['v utf8mb4 utf8mb4_bin 12', 'w latin1 latin1_swedish_ci 3', 'y latin1 latin1_bin 3']],
	// A character set that MySQL does not have: ok, and it is not recorded.
	['(v varchar(9)) CHARSET=nope', 'utf8mb4_0900_ai_ci', ['v utf8mb4 utf8mb4_0900_ai_ci 36']],
];
// A primary key that is an index of its own, because the AUTO_INCREMENT column is another one. It keeps letter case for a
// _bin column, and the two rows differ only there.
const CS_KEYED = (column, options) => [`CREATE TABLE t (name varchar(20)${column} NOT NULL, id int NOT NULL AUTO_INCREMENT, PRIMARY KEY (name), UNIQUE KEY id (id))${options}`, "INSERT INTO t (name) VALUES ('a'), ('A')"];
// Before the ALTER TABLE in the same request: nothing, or a CREATE TABLE whose collation must not be taken.
const CS_OTHER = 'CREATE TABLE z (v varchar(9)) COLLATE utf8mb4_bin';
const CS_LOSSES = [
	['CONVERT TO', CS_KEYED(' COLLATE utf8mb4_bin', ''), 'ALTER TABLE t CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci'],
	['MODIFY after another CREATE TABLE', [...CS_KEYED(' COLLATE utf8mb4_bin', ''), CS_OTHER], 'ALTER TABLE t MODIFY name varchar(50) NOT NULL'],
];

for (const mode of ['list', 'plain', 'native']) {
	const after = async (setup, statements) => (await run(mode, openObject(mode === 'plain'), [...setup, ...statements])).slice(setup.length);
	const recorded = (a) => [a[0][0][0], a[1].map(row)];

	test(`ALTER TABLE records the character set and collation (${mode})`, { skip, timeout: 120000 }, async () => {
		for (const [actions, table, columns] of CS_ALTERED) {
			const a = await after(CS_TABLE, [`ALTER TABLE t ${actions}`, ...CS_RECORD, 'SELECT v, k FROM t']);
			ok(a);
			assert.deepEqual(recorded(a.slice(1)), [table, columns], actions);
			assert.deepEqual(a[3], [['A', 'y']], actions);
		}
	});

	test(`CREATE TABLE records the character set and collation (${mode})`, { skip }, async () => {
		for (const [definition, table, columns] of CS_CREATED) {
			const a = await after([`CREATE TABLE t ${definition}`], CS_RECORD);
			ok(a);
			assert.deepEqual(recorded(a), [table, columns], definition);
		}
	});

	test(`a wrong character set or collation changes nothing (${mode})`, { skip, timeout: 120000 }, async () => {
		for (const [actions, error] of CS_REFUSED) {
			const a = await after(CS_TABLE, [`ALTER TABLE t ${actions}`, ...CS_RECORD]);
			assert.match(String(a[0]), error, actions);
			assert.deepEqual(recorded(a.slice(1)), ['utf8mb4_0900_ai_ci', [V, E, K]], actions);
		}
	});

	// An older record: the table has another character set, its columns have utf8mb4.
	test(`a new column of an older table stays utf8mb4 (${mode})`, { skip }, async () => {
		for (const [set, collation] of [['ascii', 'ascii_general_ci'], ['latin1', 'latin1_swedish_ci'], ['utf8', 'utf8_general_ci']]) {
			const a = await after([`CREATE TABLE t (v varchar(9) COLLATE utf8mb4_0900_ai_ci) CHARSET=${set}`, 'ALTER TABLE t ADD n varchar(3)'], CS_RECORD);
			ok(a);
			assert.deepEqual(recorded(a), [collation, ['v utf8mb4 utf8mb4_0900_ai_ci 36', 'n utf8mb4 utf8mb4_0900_ai_ci 12']], set);
		}
	});

	// The statement, then a second 'a'. The primary key is still there and still refuses it.
	const keyed = async (setup, alter) => {
		const o = openObject(mode === 'plain');
		const a = (await run(mode, o, [...setup, alter, "INSERT INTO t (name) VALUES ('a')", 'SELECT name FROM t ORDER BY id'])).slice(setup.length);
		assert.match(String(a[1]), /Duplicate entry|UNIQUE constraint failed/, alter);
		assert.deepEqual(a[2], [['a'], ['A']], alter);
		if (mode !== 'native') assert.equal(o.d.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'index' AND name = '_wp_sqlite_t__primary'").get().n, 1, alter);
		return a[0];
	};

	for (const [label, setup, alter] of CS_LOSSES) {
		test(`${label}: a collation that breaks the primary key is refused before the first write (${mode})`, { skip }, async () => {
			assert.match(String(await keyed(setup, alter)), /1062 Duplicate entry '[aA]' for key 'PRIMARY'/);
		});
	}

	// The table is _bin. Its record does not give that to a column of the key, so the column stays as the record of an
	// unpatched driver has it. The other CREATE TABLE has the default collation.
	test(`a column of a key of its own does not take the _bin collation of its table (${mode})`, { skip }, async () => {
		const made = [CS_KEYED('', ' COLLATE=utf8mb4_bin')[0], "INSERT INTO t (name) VALUES ('a')", 'CREATE TABLE z (v varchar(9))'];
		const a = await after(made, ['ALTER TABLE t MODIFY name varchar(50) NOT NULL', "INSERT INTO t (name) VALUES ('A')", 'SELECT name FROM t', CS_RECORD[1]]);
		assert.deepEqual(a[0], []);
		assert.match(String(a[1]), /Duplicate entry|UNIQUE constraint failed/);
		assert.deepEqual(a[2], [['a']]);
		assert.deepEqual(a[3].map(row), ['name utf8mb4 utf8mb4_0900_ai_ci 200']);
	});

	// A column that is recorded _bin keeps that: its index keeps the case, and rows that differ only there stay.
	test(`a _bin column of a key of its own keeps its collation in a _bin table (${mode})`, { skip, timeout: 120000 }, async () => {
		for (const alter of ['ALTER TABLE t MODIFY name varchar(50) NOT NULL', 'ALTER TABLE t CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_bin']) {
			const a = await after(CS_KEYED(' COLLATE utf8mb4_bin', ' COLLATE=utf8mb4_bin'), [alter, 'ALTER TABLE t ADD z int', 'SELECT name FROM t ORDER BY id', CS_RECORD[1]]);
			assert.deepEqual(a.slice(0, 3), [[], [], [['a'], ['A']]], alter);
			assert.deepEqual(a[3].map(row), ['name utf8mb4 utf8mb4_bin 200'].map((r) => (alter.includes('MODIFY') ? r : r.replace('200', '80'))), alter);
		}
	});

	// The repair that docs/guide/limits.md gives. An older record holds the collation of the one column as the one of the
	// table, so a new column takes it.
	if (mode !== 'native') test(`COLLATE repairs an old table whose only text column names its own collation (${mode})`, { skip }, async () => {
		const o = openObject(mode === 'plain');
		ok(await run(mode, o, ['CREATE TABLE t (v varchar(9) COLLATE latin1_bin)']));
		o.d.exec("UPDATE _wp_sqlite_mysql_information_schema_tables SET table_collation = 'latin1_bin' WHERE table_name = 't'");
		const a = await run(mode, o, ['ALTER TABLE t ADD before_ varchar(3)', 'ALTER TABLE t COLLATE utf8mb4_unicode_ci', 'ALTER TABLE t ADD after_ varchar(3)', CS_RECORD[1]]);
		ok(a);
		assert.deepEqual(a[3].map(row), ['v latin1 latin1_bin 9', 'before_ latin1 latin1_bin 3', 'after_ utf8mb4 utf8mb4_unicode_ci 12']);
	});

	// A parent key and its child key, converted in both directions. MySQL 8.4 answers 3780 to each of these. This
	// database answers ok, and each write to the two tables still works.
	if (mode !== 'native') test(`CONVERT TO on the two sides of a foreign key (${mode})`, { skip, timeout: 120000 }, async () => {
		const [bin, ci] = ['utf8mb4_bin', 'utf8mb4_unicode_ci'];
		// The key that the child points at: a unique key, or a primary key that is an index of its own.
		const keys = { unique: 'PRIMARY KEY (id), UNIQUE KEY name (name)', own: 'PRIMARY KEY (name), UNIQUE KEY id (id)' };
		for (const [kind, key] of Object.entries(keys)) {
			for (const [from, to] of [[bin, ci], [ci, bin]]) {
				for (const table of ['p', 'c']) {
					// A _bin primary key of its own does not work with a foreign key here, so its child cannot be rebuilt.
					if (kind === 'own' && from === bin && table === 'c') continue;
					const label = `${kind} key, ${table}: ${from} to ${to}`;
					const o = openObject(mode === 'plain');
					ok(await run(mode, o, [
						`CREATE TABLE p (name varchar(20) COLLATE ${from} NOT NULL, id int NOT NULL AUTO_INCREMENT, ${key})`,
						"INSERT INTO p (name) VALUES ('a')",
						`CREATE TABLE c (id int NOT NULL PRIMARY KEY, n varchar(20) COLLATE ${from}, FOREIGN KEY (n) REFERENCES p (name))`,
					]));
					const [alter] = await run(mode, o, [`ALTER TABLE ${table} CONVERT TO CHARACTER SET utf8mb4 COLLATE ${to}`]);
					assert.deepEqual(alter, [], label);
					const a = await run(mode, o, ["INSERT INTO c VALUES (1, 'a')", "INSERT INTO p (name) VALUES ('b')"]);
					assert.deepEqual(a, [[], []], label);
					// CONVERT TO does not make a column of a key of its own keep the case.
					const now = o.d.prepare("SELECT collation_name AS c FROM _wp_sqlite_mysql_information_schema_columns WHERE table_name = 'p' AND column_name = 'name'").get().c;
					assert.equal(now, table === 'p' && !(kind === 'own' && to === bin) ? to : from, label);
				}
			}
		}
	});

	test(`SHOW CREATE TABLE names the collation of a column that differs (${mode})`, { skip }, async () => {
		const [a] = await after([...CS_TABLE, 'ALTER TABLE t DEFAULT CHARACTER SET latin1, ADD n varchar(3)'], ['SHOW CREATE TABLE t']);
		assert.match(a[0][1], /`v` varchar\(100\) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci DEFAULT NULL/);
		assert.match(a[0][1], /`k` varchar\(9\) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL/);
		assert.match(a[0][1], /`n` varchar\(3\) DEFAULT NULL/);
		assert.match(a[0][1], /`b` varbinary\(5\) DEFAULT NULL/);
		assert.match(a[0][1], /DEFAULT CHARSET=latin1 COLLATE=latin1_swedish_ci/);
	});

	// pagefeather#5298: the collation is the table's, and the text still names it. Without that name the key of the table
	// that the text makes ignores the case, and a restore refuses the second row.
	test(`the text of SHOW CREATE TABLE makes a table that takes the same rows (${mode})`, { skip }, async () => {
		for (const [set, collation] of [['utf8mb4', 'utf8mb4_bin'], ['utf8mb4', 'utf8mb4_0900_as_cs'], ['latin1', 'latin1_bin']]) {
			const made = `CREATE TABLE t (name varchar(20) COLLATE ${collation} NOT NULL, id int NOT NULL AUTO_INCREMENT, v text COLLATE ${collation}, e enum('a','b') COLLATE ${collation}, s set('a','b') COLLATE ${collation}, b varbinary(5), PRIMARY KEY (name), UNIQUE KEY id (id)) DEFAULT CHARSET=${set} COLLATE=${collation}`;
			const [[[, text]]] = await after([made], ['SHOW CREATE TABLE t']);
			for (const column of ['`name` varchar(20)', '`v` text', "`e` enum('a','b')", "`s` set('a','b')"]) {
				assert.ok(text.includes(`${column} COLLATE ${collation}`), `${column}: ${text}`);
			}
			assert.match(text, /`b` varbinary\(5\) DEFAULT NULL/);
			const [a, A, again, now] = await after([text], ["INSERT INTO t (name) VALUES ('a')", "INSERT INTO t (name) VALUES ('A')", "INSERT INTO t (name) VALUES ('a')", 'SHOW CREATE TABLE t']);
			assert.deepEqual([a, A], [[], []], collation);
			assert.match(String(again), /Duplicate entry|UNIQUE constraint failed/, collation);
			assert.equal(now[0][1].replace(/ AUTO_INCREMENT=\d+/, ''), text, collation);
		}
	});

	// A key that a foreign key points at and that keeps the case fails each write (#5295). The text of an older table of
	// this shape must make tables that load.
	test(`SHOW CREATE TABLE does not name the _bin collation of a key that a foreign key points at (${mode})`, { skip }, async () => {
		const parent = (more = '') => `CREATE TABLE p (name varchar(20) COLLATE utf8mb4_bin NOT NULL, id int NOT NULL AUTO_INCREMENT${more}, PRIMARY KEY (name), UNIQUE KEY id (id)) COLLATE=utf8mb4_bin`;
		const child = 'CREATE TABLE c (id int NOT NULL PRIMARY KEY, n varchar(20), FOREIGN KEY (n) REFERENCES P (NAME)) COLLATE=utf8mb4_bin';
		const named = /`name` varchar\(20\) COLLATE utf8mb4_bin NOT NULL/;
		const bare = /`name` varchar\(20\) NOT NULL/;
		const row = "INSERT INTO p (name) VALUES ('a')";
		for (const [tables, setup, writes] of [
			[['p', 'c'], [parent(), row, child], [row, "INSERT INTO c VALUES (1, 'a')"]],
			[['p'], [parent(', up varchar(20), FOREIGN KEY (up) REFERENCES p (name)')], [row, "INSERT INTO p (name, up) VALUES ('b', 'a')"]],
			// The key names its database.
			...['wp.p', '`WP`.`p`'].map((p) => [['p', 'c'], [parent(), row, child.replace('P (NAME)', `${p} (name)`)], [row, "INSERT INTO c VALUES (1, 'a')"]]),
		]) {
			const texts = (await after(setup, tables.map((t) => `SHOW CREATE TABLE ${t}`))).map((r) => r[0][1]);
			assert.match(texts[0], bare);
			ok(await after(texts, writes));
		}
		const [alone] = await after([parent()], ['SHOW CREATE TABLE p']);
		assert.match(alone[0][1], named);
		// A temporary table of the same name: no foreign key points at it. The bridge has no temporary tables.
		if (mode === 'native') {
			const [temporary] = await after([parent(), child, parent().replace('TABLE', 'TEMPORARY TABLE')], ['SHOW CREATE TABLE p']);
			assert.match(temporary[0][1], named);
		}
	});

	// Column names that read as the same number: the two lists of names must still compare as text.
	test(`SHOW CREATE TABLE compares the names of key columns as text (${mode})`, { skip }, async () => {
		const setup = [
			'CREATE TABLE p (`1e1` varchar(20) COLLATE utf8mb4_bin NOT NULL, `10` varchar(20) COLLATE utf8mb4_bin NOT NULL, id int NOT NULL AUTO_INCREMENT, PRIMARY KEY (`1e1`, `10`), UNIQUE KEY id (id)) COLLATE=utf8mb4_bin',
			'CREATE TABLE c (id int NOT NULL PRIMARY KEY, a varchar(20), b varchar(20), FOREIGN KEY (a, b) REFERENCES p (`10`, `1e1`)) COLLATE=utf8mb4_bin',
		];
		const texts = (await after(setup, ['SHOW CREATE TABLE p', 'SHOW CREATE TABLE c'])).map((r) => r[0][1]);
		assert.doesNotMatch(texts[0], /COLLATE utf8mb4_bin NOT NULL/);
		ok(await after(texts, ["INSERT INTO p (`1e1`, `10`) VALUES ('a', 'b')", "INSERT INTO c VALUES (1, 'b', 'a')"]));
	});

	// The foreign key takes the other unique key, so the primary key can keep the case, and the rows need it.
	test(`SHOW CREATE TABLE names a _bin key when a foreign key points at more columns (${mode})`, { skip }, async () => {
		const setup = [
			'CREATE TABLE p (a varchar(20) COLLATE utf8mb4_bin NOT NULL, b varchar(20) NOT NULL, id int NOT NULL AUTO_INCREMENT, PRIMARY KEY (a), UNIQUE KEY ab (a, b), UNIQUE KEY id (id)) COLLATE=utf8mb4_bin',
			'CREATE TABLE c (id int NOT NULL PRIMARY KEY, x varchar(20), y varchar(20), FOREIGN KEY (x, y) REFERENCES p (a, b)) COLLATE=utf8mb4_bin',
		];
		const texts = (await after(setup, ['SHOW CREATE TABLE p', 'SHOW CREATE TABLE c'])).map((r) => r[0][1]);
		assert.match(texts[0], /`a` varchar\(20\) COLLATE utf8mb4_bin NOT NULL/);
		ok(await after(texts, ["INSERT INTO p (a, b) VALUES ('A', 'x')", "INSERT INTO p (a, b) VALUES ('a', 'y')", "INSERT INTO c VALUES (1, 'a', 'y')"]));
	});

	test(`SHOW CREATE TABLE leaves out the collation of the table, and utf8mb4_0900_ai_ci (${mode})`, { skip }, async () => {
		const [a, b] = await after(
			['CREATE TABLE t (v varchar(5)) COLLATE=utf8mb4_unicode_ci', 'CREATE TABLE u (v varchar(5) COLLATE utf8mb4_0900_ai_ci) COLLATE=utf8mb4_bin'],
			['SHOW CREATE TABLE t', 'SHOW CREATE TABLE u'],
		);
		assert.match(a[0][1], /`v` varchar\(5\) DEFAULT NULL/);
		assert.match(b[0][1], /`v` varchar\(5\) DEFAULT NULL/);
	});
}

// pagefeather#5188: a primary key that is an index of its own, with a foreign key that points at it. SQLite refuses each
// write to the two tables when the index keeps the case of the letters, so no statement may make it do that. Plain mode:
// there the foreign keys are on in each run.
const OWN_P = (extra = '', options = '') => `CREATE TABLE p (name varchar(20) NOT NULL, id int NOT NULL AUTO_INCREMENT${extra}, PRIMARY KEY (name), UNIQUE KEY id (id))${options}`;
const OWN_C = "CREATE TABLE c (id int NOT NULL PRIMARY KEY, n varchar(20), FOREIGN KEY (n) REFERENCES p (name))";
const OWN_ROWS = ["INSERT INTO p (name) VALUES ('a')", "INSERT INTO c VALUES (1, 'a')"];
const OWN_WRITES = ["INSERT INTO c VALUES (2, 'a')", "INSERT INTO p (name) VALUES ('b')", "UPDATE p SET name = 'k' WHERE name = 'b'", "DELETE FROM p WHERE name = 'k'"];
// An older record: the table holds this collation, and its columns do not.
const OLD_RECORD = "UPDATE _wp_sqlite_mysql_information_schema_tables SET table_collation = 'utf8mb4_bin' WHERE table_name = 'p'";
const MODIFY_NAME = 'ALTER TABLE p MODIFY name varchar(50) NOT NULL';
const OWN_FORMS = [
	['a new table of a _bin collation', [OWN_P('', ' COLLATE=utf8mb4_bin'), OWN_C + ' COLLATE=utf8mb4_bin'], false, []],
	['MODIFY on an older _bin table', [OWN_P(), OWN_C], true, [MODIFY_NAME]],
	['CHANGE on an older _bin table', [OWN_P(), OWN_C], true, ['ALTER TABLE p CHANGE name name varchar(50) NOT NULL']],
	['MODIFY where only another column is _bin', [OWN_P(', tok varchar(32) COLLATE utf8mb4_bin'), OWN_C], true, [MODIFY_NAME]],
	['COLLATE with MODIFY', [OWN_P(), OWN_C], false, ['ALTER TABLE p COLLATE utf8mb4_bin, ' + MODIFY_NAME.slice('ALTER TABLE p '.length)]],
	['CONVERT TO and a later rebuild', [OWN_P(), OWN_C], false, ['ALTER TABLE p CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_bin', 'ALTER TABLE p ADD z int']],
];
for (const [label, tables, old, alters] of OWN_FORMS) {
	test(`${label}: the two tables of a foreign key still take writes (plain)`, { skip }, async () => {
		const o = openObject(true);
		ok(await run('plain', o, [...tables, ...OWN_ROWS]));
		if (old) o.d.exec(OLD_RECORD);
		ok(await run('plain', o, [...alters, ...OWN_WRITES]));
		const [taken, record] = await run('plain', o, ["INSERT INTO p (name) VALUES ('A')", "SHOW FULL COLUMNS FROM p LIKE 'name'"]);
		assert.match(String(taken), /Duplicate entry|UNIQUE constraint failed/);
		assert.equal(record[0][2], 'utf8mb4_0900_ai_ci');
	});
}

// The key would start to keep the case while a foreign key points at it.
test('a primary key that a foreign key points at does not start to keep the case (plain)', { skip, timeout: 120000 }, async () => {
	const REFUSED_KEY = /1235 This version of MySQL doesn't yet support 'a case-sensitive primary key of p, which a foreign key of c points to'/;
	const named = 'MODIFY name varchar(20) COLLATE utf8mb4_bin NOT NULL';
	const bin = 'name varchar(20) COLLATE utf8mb4_bin NOT NULL';
	const AUTO = 'ADD id int NOT NULL AUTO_INCREMENT, ADD UNIQUE KEY id (id)';
	for (const [table, alter] of [
		[OWN_P(), `ALTER TABLE p ${named}`],
		// The index is new.
		[`CREATE TABLE p (${bin}, id int NOT NULL AUTO_INCREMENT, UNIQUE KEY id (id), UNIQUE KEY name (name))`, 'ALTER TABLE p ADD PRIMARY KEY (name)'],
		[`CREATE TABLE p (${bin} PRIMARY KEY)`, `ALTER TABLE p ${AUTO}`],
	]) {
		const o = openObject(true);
		ok(await run('plain', o, [table, OWN_C, ...OWN_ROWS]));
		const state = () => ['sqlite_master', 'p', 'c', '_wp_sqlite_mysql_information_schema_columns', '_wp_sqlite_mysql_information_schema_statistics'].map((t) => JSON.stringify(o.d.prepare(`SELECT * FROM ${t}`).all()));
		const before = state();
		const [a] = await run('plain', o, [alter]);
		assert.match(String(a), REFUSED_KEY, alter);
		assert.deepEqual(state(), before, alter);
	}
	// A foreign key to another unique key, and a temporary table with the name of the parent, are not looked at.
	const o = openObject(true);
	ok(await run('plain', o, [OWN_P(), 'CREATE TABLE c (id int NOT NULL PRIMARY KEY, n int, FOREIGN KEY (n) REFERENCES p (id))', `ALTER TABLE p ${named}`]));
	// Temporary tables are only on native PDO.
	ok(await run('native', openObject(false), [OWN_P(), OWN_C, OWN_P().replace('CREATE TABLE', 'CREATE TEMPORARY TABLE'), `ALTER TABLE p ${named}`]));
});

// pagefeather#5354: a foreign key can name its database (REFERENCES wp.p). The record keeps that word as written, and
// SQLite points the key at the table here, so each check answers as it does for REFERENCES p.
const NUMBERS = 'CREATE TABLE p (`1e1` varchar(20) NOT NULL, `10` varchar(20) NOT NULL, id int NOT NULL AUTO_INCREMENT, PRIMARY KEY (`1e1`, `10`), UNIQUE KEY id (id))';
const NAMED = {
	'a key that would keep the case': [(p) => [OWN_P(), OWN_C.replace('REFERENCES p', `REFERENCES ${p}`), ...OWN_ROWS],
		'ALTER TABLE p MODIFY name varchar(20) COLLATE utf8mb4_bin NOT NULL', /1235 .*a case-sensitive primary key of p, which a foreign key of c points to/],
	'a key of columns that read as numbers': [(p) => [NUMBERS, `CREATE TABLE c (id int NOT NULL PRIMARY KEY, a varchar(20), b varchar(20), FOREIGN KEY (a, b) REFERENCES ${p} (\`10\`, \`1e1\`))`],
		'ALTER TABLE p MODIFY `1e1` varchar(20) COLLATE utf8mb4_bin NOT NULL, MODIFY `10` varchar(20) COLLATE utf8mb4_bin NOT NULL', /1235 .*a case-sensitive primary key of p, which a foreign key of c points to/],
	'RENAME COLUMN': [(p) => [OWN_P(), OWN_C.replace('REFERENCES p', `REFERENCES ${p}`), ...OWN_ROWS],
		'ALTER TABLE p RENAME COLUMN name TO nm', /1235 .*RENAME of a column of p that a foreign key of c points to/],
	// The statement drops the key of the table to itself, so only the check of the name that CHANGE takes again sees it.
	'CHANGE to the name of a dropped column': [(p) => [`CREATE TABLE p (id int NOT NULL PRIMARY KEY, k int NOT NULL, m int NOT NULL, up int, UNIQUE KEY k (k), UNIQUE KEY m (m), CONSTRAINT f FOREIGN KEY (up) REFERENCES ${p} (k))`, 'INSERT INTO p VALUES (1, 5, 6, 5)'],
		'ALTER TABLE p DROP FOREIGN KEY f, DROP COLUMN k, CHANGE m k int NOT NULL', /1235 .*CHANGE to the name of a dropped column with a CHECK or a foreign key/],
};
const everything = (o) => [o.d.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all(),
	...o.d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map(({ name }) => o.d.prepare(`SELECT * FROM "${name}"`).all())].map((rows) => JSON.stringify(rows));
for (const mode of ['list', 'plain']) {
	for (const [label, [setup, alter, refused]] of Object.entries(NAMED)) {
		test(`${label}: a foreign key that names its database counts (${mode})`, { skip, timeout: 120000 }, async () => {
			const answers = [];
			for (const parent of ['p', 'wp.p', 'WP.p']) {
				const o = openObject(mode === 'plain');
				ok(await run(mode, o, setup(parent)));
				const before = everything(o);
				const [a] = await run(mode, o, [alter]);
				assert.match(String(a), refused, parent);
				assert.deepEqual(everything(o), before, parent);
				answers.push(a);
			}
			assert.deepEqual(answers.slice(1), [answers[0], answers[0]]);
		});
	}
}

// pagefeather#5354: DROP FOREIGN KEY removes the key_column_usage rows also when the key names its database. A database
// that dropped such a key before holds a row with no FOREIGN KEY row, and no check counts it.
const GONE_SETUP = (parent, childKeys = '') => [
	'CREATE TABLE p (name varchar(20) NOT NULL, id int NOT NULL AUTO_INCREMENT, PRIMARY KEY (name), UNIQUE KEY id (id))',
	`CREATE TABLE c (id int NOT NULL PRIMARY KEY, n varchar(20), v int, ${childKeys}CONSTRAINT f FOREIGN KEY (n) REFERENCES ${parent} (name))`,
	"INSERT INTO p (name) VALUES ('1')", "INSERT INTO c VALUES (1, '1', 1)",
];
const GONE_AFTER = [
	'ALTER TABLE p RENAME COLUMN name TO nm',
	'ALTER TABLE p MODIFY name varchar(20) COLLATE utf8mb4_bin NOT NULL',
	'ALTER TABLE p MODIFY name int NOT NULL',
	'ALTER TABLE c DROP COLUMN n',
	'ALTER TABLE p DROP PRIMARY KEY',
	'ALTER TABLE p DROP PRIMARY KEY, DROP COLUMN name',
	'SHOW CREATE TABLE p',
	'SHOW CREATE TABLE c',
	'DROP TABLE p',
	'DROP TABLE c, p',
];
const AGAIN = (parent) => `CREATE TABLE c2 (id int NOT NULL PRIMARY KEY, n varchar(20), CONSTRAINT f FOREIGN KEY (n) REFERENCES ${parent} (name))`;
const KCU = '_wp_sqlite_mysql_information_schema_key_column_usage';
const usageRows = (o) => o.d.prepare(`SELECT TABLE_NAME, CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME FROM ${KCU} ORDER BY 1, 2, 3, 4`).all().map((r) => Object.values(r).join(' ')).sort();
const pointers = (o) => usageRows(o).filter((r) => !r.endsWith(' '));
for (const mode of ['list', 'plain']) {
	for (const drop of ['DROP FOREIGN KEY f', 'DROP CONSTRAINT f']) {
		test(`a dropped foreign key that names its database leaves no row: ${drop} (${mode})`, { skip, timeout: 600000 }, async () => {
			for (const action of [...GONE_AFTER, null]) {
				const answers = [];
				for (const parent of ['p', 'wp.p', 'WP.p']) {
					const o = openObject(mode === 'plain');
					ok(await run(mode, o, [...GONE_SETUP(parent), `ALTER TABLE c ${drop}`]));
					assert.deepEqual(pointers(o).filter((r) => r.startsWith('c ')), [], parent);
					const [a] = await run(mode, o, [action ?? AGAIN(parent)]);
					assert.ok(Array.isArray(a), `${action} ${parent}: ${a}`);
					answers.push({ a, rows: usageRows(o) });
				}
				assert.deepEqual(answers.slice(1), [answers[0], answers[0]], String(action));
			}
		});
	}
	test(`DROP FOREIGN KEY keeps the key rows of a UNIQUE key of the same name and column, and of a key to itself (${mode})`, { skip, timeout: 120000 }, async () => {
		for (const parent of ['p', 'wp.p']) {
			const o = openObject(mode === 'plain');
			ok(await run(mode, o, [...GONE_SETUP(parent, 'UNIQUE KEY f (n), '), 'ALTER TABLE c DROP FOREIGN KEY f']));
			assert.deepEqual(usageRows(o).filter((r) => r.startsWith('c ')), ['c PRIMARY id ', 'c f n '].sort(), parent);
		}
		for (const self of ['s', 'wp.s']) {
			const o = openObject(mode === 'plain');
			ok(await run(mode, o, [`CREATE TABLE s (id int NOT NULL PRIMARY KEY, k int NOT NULL, up int, UNIQUE KEY k (k), UNIQUE KEY up (up), CONSTRAINT f FOREIGN KEY (up) REFERENCES ${self} (k))`, 'ALTER TABLE s DROP FOREIGN KEY f']));
			assert.deepEqual(usageRows(o), ['s PRIMARY id ', 's k k ', 's up up '].sort(), self);
			ok(await run(mode, o, ['ALTER TABLE s DROP COLUMN up']));
		}
	});
	test(`a row that an earlier DROP FOREIGN KEY left is counted by no check (${mode})`, { skip, timeout: 600000 }, async () => {
		for (const action of GONE_AFTER) {
			const answers = [];
			for (const stale of [false, true]) {
				const o = openObject(mode === 'plain');
				ok(await run(mode, o, GONE_SETUP('wp.p')));
				const left = o.d.prepare(`SELECT * FROM ${KCU} WHERE REFERENCED_TABLE_NAME IS NOT NULL`).all();
				assert.deepEqual(left.map((r) => r.REFERENCED_TABLE_SCHEMA), ['wp']);
				ok(await run(mode, o, ['ALTER TABLE c DROP FOREIGN KEY f']));
				if (stale) {
					for (const r of left) o.d.prepare(`INSERT INTO ${KCU} VALUES (${Object.keys(r).map(() => '?').join(', ')})`).run(...Object.values(r));
				}
				const [a] = await run(mode, o, [action]);
				assert.ok(Array.isArray(a), `${action} stale=${stale}: ${a}`);
				answers.push(a);
			}
			assert.deepEqual(answers[1], answers[0], action);
		}
	});
}

// A new foreign key that points at a primary key of its own which keeps the case already.
const CASED_P = (column = '', options = '') => `CREATE TABLE p (name varchar(20)${column} NOT NULL, id int NOT NULL)${options}`;
const CASED_KEYS = ['ALTER TABLE p ADD PRIMARY KEY (name), ADD UNIQUE KEY id (id)', 'ALTER TABLE p MODIFY id int NOT NULL AUTO_INCREMENT'];
const CASED_C = 'CREATE TABLE c (id int NOT NULL PRIMARY KEY, n varchar(20))';
const ADD_KEY = 'ALTER TABLE c ADD CONSTRAINT f FOREIGN KEY (n) REFERENCES p (name)';
const SELF = (column) => `CREATE TABLE s (name varchar(20)${column} NOT NULL, id int NOT NULL, boss varchar(20), KEY boss (boss))`;
const SELF_KEYS = 'ADD PRIMARY KEY (name), ADD UNIQUE KEY id (id)';
const SELF_KEY = 'ADD FOREIGN KEY (boss) REFERENCES s (name)';
const BIN = ' COLLATE utf8mb4_bin';
for (const mode of ['list', 'plain']) {
	test(`a new foreign key to a case-sensitive primary key of its own is refused before the first write (${mode})`, { skip, timeout: 120000 }, async () => {
		for (const [table, tables, alter] of [
			['p', [CASED_P('', ' COLLATE=utf8mb4_bin'), "INSERT INTO p VALUES ('a', 1)", ...CASED_KEYS, CASED_C + ' COLLATE=utf8mb4_bin', "INSERT INTO c VALUES (1, 'a')"], ADD_KEY],
			['p', [CASED_P(BIN), ...CASED_KEYS, CASED_C], ADD_KEY],
			['p', [CASED_P(BIN), ...CASED_KEYS, CASED_C], 'SET foreign_key_checks = 0; ' + ADD_KEY],
			['s', [SELF(BIN), `ALTER TABLE s ${SELF_KEYS}`, 'ALTER TABLE s MODIFY id int NOT NULL AUTO_INCREMENT'], `ALTER TABLE s ${SELF_KEY}`],
			['s', [SELF(BIN).replace('id int NOT NULL', 'id int NOT NULL AUTO_INCREMENT, UNIQUE KEY id (id)')], `ALTER TABLE s ADD PRIMARY KEY (name), ${SELF_KEY}`],
		]) {
			const o = openObject(mode === 'plain');
			ok(await run(mode, o, tables));
			const state = () => ['sqlite_master', table, '_wp_sqlite_mysql_information_schema_columns', '_wp_sqlite_mysql_information_schema_statistics', '_wp_sqlite_mysql_information_schema_key_column_usage'].map((t) => JSON.stringify(o.d.prepare(`SELECT * FROM ${t}`).all()));
			const before = state();
			const answers = await run(mode, o, alter.split('; '));
			assert.match(String(answers.at(-1)), /1235 This version of MySQL doesn't yet support 'a foreign key that points at a case-sensitive primary key of [ps]'/, alter);
			assert.deepEqual(state(), before, alter);
		}
	});
}

// SQLite takes a unique index that ignores the case, so these keys work.
test('a new foreign key with a unique index that ignores the case still works (plain)', { skip, timeout: 120000 }, async () => {
	for (const tables of [
		[CASED_P(BIN), ...CASED_KEYS, 'ALTER TABLE p ADD UNIQUE KEY second (name)', CASED_C, ADD_KEY],
		[CASED_P(), ...CASED_KEYS, CASED_C, ADD_KEY],
	]) {
		const o = openObject(true);
		ok(await run('plain', o, tables));
		const [, , refused] = await run('plain', o, ["INSERT INTO p (name) VALUES ('a')", "INSERT INTO c VALUES (1, 'a')", "INSERT INTO c VALUES (2, 'none')"]);
		assert.match(String(refused), /FOREIGN KEY|1452/);
	}
	const o = openObject(true);
	ok(await run('plain', o, [SELF(BIN).replace('id int NOT NULL', 'id int NOT NULL AUTO_INCREMENT, UNIQUE KEY id (id)'), `ALTER TABLE s ADD PRIMARY KEY (name), ADD UNIQUE KEY second (name), ${SELF_KEY}`, "INSERT INTO s (name) VALUES ('a')", "INSERT INTO s (name, boss) VALUES ('b', 'a')"]));
});

// The check of the rows compares as the key will: without the case, where the column of the key keeps ignoring it.
for (const mode of ['list', 'plain']) {
	test(`MODIFY of a parent column in a _bin table compares as the key will (${mode})`, { skip, timeout: 120000 }, async () => {
		const rows = ["INSERT INTO p (name) VALUES ('a')", "INSERT INTO c VALUES (1, 'A')"];
		const o = openObject(mode === 'plain');
		ok(await run(mode, o, [OWN_P('', ' COLLATE=utf8mb4_bin'), OWN_C + ' COLLATE=utf8mb4_bin', ...rows]));
		ok(await run(mode, o, [MODIFY_NAME]));
		assert.doesNotMatch(o.d.prepare("SELECT sql FROM sqlite_master WHERE name = '_wp_sqlite_p__primary'").get().sql, /COLLATE BINARY/);
		// With a list the object checks the keys itself.
		if (mode !== 'plain') return;
		// A unique key in such a table keeps the case here: 1452.
		const u = openObject(mode === 'plain');
		ok(await run(mode, u, ['CREATE TABLE p (id int NOT NULL AUTO_INCREMENT, name varchar(20) NOT NULL, PRIMARY KEY (id), UNIQUE KEY name (name)) COLLATE=utf8mb4_bin', OWN_C + ' COLLATE=utf8mb4_bin', ...rows]));
		const [a] = await run(mode, u, [MODIFY_NAME]);
		assert.match(String(a), /1452 Cannot add or update a child row/);
	});

	test(`CONVERT TO another character set converts the column of a key of its own (${mode})`, { skip, timeout: 120000 }, async () => {
		const o = openObject(mode === 'plain');
		ok(await run(mode, o, ['CREATE TABLE cv (k varchar(20) NOT NULL, id bigint NOT NULL AUTO_INCREMENT, PRIMARY KEY (k), UNIQUE KEY id (id)) DEFAULT CHARSET=utf8']));
		for (const collation of ['utf8mb4_bin', 'utf8mb4_unicode_ci']) {
			const [, record] = await run(mode, o, [`ALTER TABLE cv CONVERT TO CHARACTER SET utf8mb4 COLLATE ${collation}`, "SHOW FULL COLUMNS FROM cv LIKE 'k'"]);
			// The first statement takes the default of utf8mb4, which ignores the case.
			assert.equal(record[0][2], collation === 'utf8mb4_bin' ? 'utf8mb4_0900_ai_ci' : collation);
		}
	});
}

test('ASCII and UNICODE give a column their character set (plain)', { skip }, async () => {
	const [, record] = await run('plain', openObject(true), ['CREATE TABLE t (a varchar(9) ASCII, b varchar(9) UNICODE, c varchar(9) ASCII BINARY, d varchar(9) BINARY UNICODE) COLLATE=utf8mb4_bin', 'SHOW FULL COLUMNS FROM t']);
	assert.deepEqual(record.map((r) => r[2]), ['latin1_swedish_ci', 'ucs2_general_ci', 'latin1_bin', 'ucs2_bin']);
});

// pagefeather#5273 reviews. One database over several runs, so not on native PDO.
for (const mode of ['list', 'plain']) {
	const base = 'CREATE TABLE t (a int PRIMARY KEY, b int, c int, d int';
	const made = (table) => checked(mode, ['CREATE TABLE p (id int PRIMARY KEY)', 'INSERT INTO p VALUES (1)', 'CREATE TABLE u (a int)', table, 'INSERT INTO t VALUES (1, 2, 3, 1)']);

	test(`a CHANGE or a DROP that would move or lose a CHECK or a foreign key is refused (${mode})`, { skip, timeout: 120000 }, async () => {
		const REUSED = /1235 .*to the name of a dropped column/;
		const FIRST = /1235 .*drop the CHECK first/;
		const NEEDED = /1828 Cannot drop column 'd': needed in a foreign key constraint 'f'/; // pagefeather#5289
		const CHECK = `${base}, CONSTRAINT k CHECK (d > 0))`;
		const KEY = `${base}, CONSTRAINT f FOREIGN KEY (d) REFERENCES p (id))`;
		for (const [table, action, answer] of [
			[CHECK, 'DROP COLUMN d', FIRST],
			[`${base}, CONSTRAINT k CHECK (d > 0 AND c > 0))`, 'DROP COLUMN d', FIRST],
			[CHECK, 'DROP COLUMN d, CHANGE c d int', FIRST],
			[CHECK, 'DROP CHECK k, DROP COLUMN d, CHANGE c d int', REUSED],
			[CHECK, 'DROP CONSTRAINT k, DROP COLUMN d, CHANGE c d int', REUSED],
			[KEY, 'DROP COLUMN d, CHANGE c d int', NEEDED],
			[KEY, 'DROP FOREIGN KEY f, DROP COLUMN d, CHANGE c d int', REUSED],
			[KEY, 'DROP KEY f, DROP COLUMN d, CHANGE c d int', NEEDED],
			[`${base}, CONSTRAINT k CHECK (b > 0))`, 'CHANGE b z int', /3959 Check constraint 'k' uses column 'b'/],
		]) {
			const o = await made(table);
			const before = dump(o);
			const [a] = await run(mode, o, [`ALTER TABLE t ${action}`]);
			assert.match(String(a), answer, action);
			assert.deepEqual(dump(o), before, action);
		}
		let o = await made(CHECK);
		let a = await run(mode, o, ['ALTER TABLE t DROP CHECK k, DROP COLUMN d', 'ALTER TABLE t CHANGE c d int', 'SELECT * FROM t']);
		ok(a);
		assert.deepEqual(a[2].map(row), ['1 2 3']);
		o = await made(`${base})`);
		a = await run(mode, o, ['ALTER TABLE t DROP COLUMN d, CHANGE c d int', 'SELECT * FROM t']);
		ok(a);
		assert.deepEqual(a[1].map(row), ['1 2 3']);
	});

	test(`#5289: the error numbers of a column of a foreign key and of CHANGE to a name that is taken (${mode})`, { skip, timeout: 120000 }, async () => {
		for (const [action, answer] of [
			['DROP COLUMN v', /1829 Cannot drop column 'v': needed in a foreign key constraint 'f' of table 't'/],
			['CHANGE id v int', /1060 Duplicate column name 'v'/],
			['CHANGE id v int, CHANGE v id int', /1235 .*a later part of the statement renames or drops/],
		]) {
			const o = await checked(mode, ['CREATE TABLE p (id int PRIMARY KEY, v int UNIQUE)', 'CREATE TABLE t (d int, CONSTRAINT f FOREIGN KEY (d) REFERENCES p (v))', 'CREATE TABLE u (a int)']);
			const before = dump(o);
			const [got] = await run(mode, o, [`ALTER TABLE p ${action}`]);
			assert.match(String(got), answer, action);
			assert.deepEqual(dump(o), before, action);
		}
	});

	test(`a key and a CHECK of one name are two things, and a foreign key is not an index (${mode})`, { skip, timeout: 120000 }, async () => {
		const table = `${base}, KEY ch (b), CONSTRAINT ch CHECK (b > 0))`;
		let o = await made(table);
		const before = dump(o);
		const [a] = await run(mode, o, ['ALTER TABLE t DROP KEY ch, RENAME COLUMN b TO z']);
		assert.match(String(a), ALONE);
		assert.deepEqual(dump(o), before);
		ok(await run(mode, o, ['ALTER TABLE t DROP KEY ch, ALTER CHECK ch NOT ENFORCED']));
		o = await made(table);
		ok(await run(mode, o, ['ALTER TABLE t DROP CHECK ch, ALTER INDEX ch INVISIBLE']));
		o = await made(`${base}, KEY f (d), CONSTRAINT f FOREIGN KEY (d) REFERENCES p (id))`);
		ok(await run(mode, o, ['ALTER TABLE t DROP FOREIGN KEY f, ALTER INDEX f INVISIBLE']));
	});

	test(`CHANGE renames a column beside a CHECK of a column definition (${mode})`, { skip }, async () => {
		const o = await made(`${base})`);
		const a = await run(mode, o, ['ALTER TABLE t ADD e int CHECK (e > 0)', 'ALTER TABLE t CHANGE b z int', 'SELECT a, z FROM t']);
		ok(a);
		assert.deepEqual(a[2].map(row), ['1 2']);
	});

	// pagefeather#5278: a column named rowid keeps its values, and the row id of SQLite does not get into it.
	test(`a column named rowid keeps its values (${mode})`, { skip, timeout: 120000 }, async () => {
		const table = ['CREATE TABLE t (id int NOT NULL AUTO_INCREMENT PRIMARY KEY, rowid int, x int)', 'INSERT INTO t VALUES (5, 7, 1), (9, 7, 2)'];
		for (const [actions, columns, values] of [
			['RENAME COLUMN rowid TO z', 'id, z, x', ['5 7 1', '9 7 2']],
			['CHANGE ROWID z int', 'id, z, x', ['5 7 1', '9 7 2']],
			['MODIFY rowid bigint', 'id, rowid, x', ['5 7 1', '9 7 2']],
			['DROP COLUMN rowid', 'id, x', ['5 1', '9 2']],
		]) {
			const o = await checked(mode, table);
			const a = await run(mode, o, [`ALTER TABLE t ${actions}`, `SELECT ${columns} FROM t ORDER BY id`, 'INSERT INTO t (x) VALUES (3)', 'SELECT id FROM t WHERE x = 3']);
			ok(a);
			assert.deepEqual([a[1].map(row), a[3]], [values, [['10']]], actions);
		}
		for (const actions of ['ADD COLUMN rowid int', 'RENAME COLUMN x TO rowid', 'CHANGE x RowId int']) {
			const o = await checked(mode, ['CREATE TABLE t (id int NOT NULL AUTO_INCREMENT PRIMARY KEY, x int)', 'INSERT INTO t VALUES (5, 1), (9, 1)']);
			const a = await run(mode, o, [`ALTER TABLE t ${actions}`, 'SELECT id, rowid FROM t ORDER BY id']);
			ok(a);
			assert.deepEqual(a[1].map(row), actions.startsWith('ADD') ? ['5 -', '9 -'] : ['5 1', '9 1'], actions);
		}
	});

	// pagefeather#5278: the row id of SQLite does not go into a column of its name, and a name that the record has and the
	// table does not is no such column.
	test(`the copy names the row id with a name that no column has (${mode})`, { skip, timeout: 120000 }, async () => {
		for (const [statements, query, rows] of [
			[['CREATE TABLE t (a int)', 'INSERT INTO t VALUES (5), (6)', 'ALTER TABLE t ADD COLUMN rowid int, DROP COLUMN a'], 'SELECT rowid FROM t', ['-', '-']],
			[['CREATE TABLE t (rowid int)', 'INSERT INTO t VALUES (7), (7)', 'ALTER TABLE t DROP COLUMN rowid, ADD COLUMN a int'], 'SELECT a FROM t', ['-', '-']],
			[['CREATE TABLE t (rowid int, _rowid_ int)', 'INSERT INTO t VALUES (7, 8), (7, 8)', 'ALTER TABLE t ADD x int'], 'SELECT rowid, _rowid_, x FROM t', ['7 8 -', '7 8 -']],
		]) {
			const o = await checked(mode, statements.slice(0, 2));
			const a = await run(mode, o, [statements[2], query]);
			ok(a);
			assert.deepEqual(a[1].map(row), rows, statements[2]);
		}
	});

	// Both RENAME parts name a column as it was before the statement (pagefeather#5243 reads the rows first).
	test(`two columns that change names keep their places in the primary key (${mode})`, { skip, timeout: 120000 }, async () => {
		for (const actions of ['RENAME COLUMN b TO c, RENAME COLUMN c TO b', 'RENAME COLUMN c TO b, RENAME COLUMN b TO c']) {
			const o = await checked(mode, ['CREATE TABLE p (a int NOT NULL, b int NOT NULL, c int NOT NULL, i int NOT NULL AUTO_INCREMENT, PRIMARY KEY (a, c), KEY i (i))', 'INSERT INTO p (a, b, c) VALUES (1, 10, 1), (1, 20, 2)']);
			const a = await run(mode, o, [`ALTER TABLE p ${actions}`, 'SELECT a, b, c FROM p ORDER BY i']);
			if (mode === 'plain') {
				assert.match(String(a[0]), /1235 .*use separate statements/, actions);
				continue;
			}
			ok(a);
			assert.deepEqual(a[1].map(row), ['1 1 10', '1 2 20'], actions);
		}
	});

	// A meeting point: the inline key of pagefeather#5243 and RENAME COLUMN, and a copy that a stopped change left (#5245).
	test(`RENAME COLUMN, then an inline UNIQUE KEY, beside a leftover copy (${mode})`, { skip }, async () => {
		const o = await checked(mode, PLAIN_TABLE);
		o.d.exec('CREATE TABLE _wp_sqlite_tmp_t_0000000000001 (a int)');
		ok(await run(mode, o, ['ALTER TABLE t RENAME COLUMN b TO z', 'ALTER TABLE t ADD e int UNIQUE KEY']));
		const a = await run(mode, o, ['SELECT a, z, c, d, e FROM t', "SELECT index_name, column_name FROM information_schema.statistics WHERE table_name = 't' ORDER BY 1"]);
		ok(a);
		assert.deepEqual(a[0].map(row), ['1 2 3 4 -']);
		assert.deepEqual(a[1].map(row), ['e e', 'k z', 'PRIMARY a']);
	});
}

// A change that stopped between its writes: the record has the new name and the table the old one. Only a database
// where each statement commits by itself can be in this state. The repair step of docs/guide/limits.md answers "no such
// column", keeps the rows and repairs the record.
const STOPPED = ['CREATE TABLE t (n int NOT NULL, i int NOT NULL AUTO_INCREMENT, v int, PRIMARY KEY (n), KEY i (i))', 'INSERT INTO t (n, v) VALUES (4, 1), (5, 2)'];
const UNKEYED = ['CREATE TABLE t (n int NOT NULL, i int, v int)', 'INSERT INTO t VALUES (4, 1, 1), (5, 2, 2)'];
const stop = (o, tables, from, to) => {
	for (const t of tables) assert.ok(o.d.prepare(`UPDATE _wp_sqlite_mysql_information_schema_${t} SET column_name = ? WHERE table_name = 't' AND column_name = ?`).run(to, from).changes, t);
};
for (const [name, statements, tables, to, repair] of [
	['RENAME COLUMN, columns written', STOPPED, ['columns'], 'm', 'RENAME COLUMN m TO n'],
	['RENAME COLUMN, columns and statistics written', STOPPED, ['columns', 'statistics'], 'm', 'RENAME COLUMN m TO n'],
	['CHANGE, columns written', STOPPED, ['columns'], 'm', 'CHANGE m n int NOT NULL'],
	['CHANGE to rowid', UNKEYED, ['columns'], 'rowid', 'CHANGE rowid n int NOT NULL'],
	['RENAME COLUMN to oid', UNKEYED, ['columns'], 'oid', 'RENAME COLUMN oid TO n'],
]) {
	test(`the repair step after a stopped change keeps the values: ${name}`, { skip, timeout: 120000 }, async () => {
		const o = await checked('plain', statements);
		stop(o, tables, 'n', to);
		const a = await run('plain', o, [`ALTER TABLE t ${repair}`, COLUMNS, 'ALTER TABLE t ADD z int', 'SELECT n, v, z FROM t ORDER BY v']);
		assert.match(String(a[0]), new RegExp(`no such column: ${to}`));
		ok(a.slice(1));
		assert.deepEqual([a[1].map(row), a[3].map(row)], [['n', 'i', 'v'], ['4 1 -', '5 2 -']]);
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

// pagefeather#5274 and pagefeather#5310. The record of each foreign key and the table itself stay equal.
const POINTED = 'SELECT table_name, column_name, referenced_table_name, referenced_column_name FROM information_schema.key_column_usage WHERE referenced_table_name IS NOT NULL ORDER BY table_name, constraint_name, ordinal_position';
const recorded = (rows) => rows.map(([t, c, p, r]) => `${t}.${c}>${p}.${r}`).sort().join(' ');
const held = (o) => o.d.prepare("SELECT m.name t, f.\"from\" c, f.\"table\" p, f.\"to\" r FROM sqlite_master m, pragma_foreign_key_list(m.name) f WHERE m.type = 'table'").all().map((k) => `${k.t}.${k.c}>${k.p}.${k.r}`).sort().join(' ');
const TWO_CHILDREN = [
	'CREATE TABLE p (id int NOT NULL PRIMARY KEY, w int)', 'INSERT INTO p VALUES (1, 1), (2, 2)',
	'CREATE TABLE t (a int PRIMARY KEY, x int, CONSTRAINT f FOREIGN KEY (x) REFERENCES p (id))', 'INSERT INTO t VALUES (1, 1)',
	'CREATE TABLE u (x int, CONSTRAINT g FOREIGN KEY (x) REFERENCES p (id))', 'INSERT INTO u VALUES (2)',
];
const SELF_UP = ['CREATE TABLE t (id int NOT NULL PRIMARY KEY, up int, CONSTRAINT s FOREIGN KEY (up) REFERENCES t (id))', 'INSERT INTO t VALUES (1, NULL), (2, 1)', 'CREATE TABLE u (a int)'];
const COMPOSITE = [
	'CREATE TABLE p (a int NOT NULL, b int NOT NULL, PRIMARY KEY (a, b))', 'INSERT INTO p VALUES (1, 2)',
	'CREATE TABLE t (x int, y int, CONSTRAINT f FOREIGN KEY (x, y) REFERENCES p (a, b))', 'INSERT INTO t VALUES (1, 2)', 'CREATE TABLE u (a int)',
];
const PARENT_CHILD = [
	'CREATE TABLE p (id int NOT NULL PRIMARY KEY, v int, w int, KEY kv (v))', 'INSERT INTO p VALUES (1, 1, 1), (2, 2, 2)',
	'CREATE TABLE c (a int PRIMARY KEY, x int, z int, KEY kx (x), CONSTRAINT f FOREIGN KEY (x) REFERENCES p (id) ON DELETE CASCADE)',
	'INSERT INTO c VALUES (1, 1, 1), (2, 2, 2)', 'CREATE TABLE t (a int)', 'CREATE TABLE u (a int)',
];
const failingParts = (key) => [
	'ADD INDEX nk (nope)', 'ADD UNIQUE KEY nu (nope)', 'ADD INDEX (nope)', 'ADD FULLTEXT (nope)', 'ALTER COLUMN nope SET DEFAULT 1',
	`ADD INDEX ${key} (a_none)`, 'DROP FOREIGN KEY nope', 'DROP CHECK nope',
];
// table, CHANGE, FOREIGN_KEY_CHECKS, the parts that fail
const FAILING = [
	['p', 'CHANGE id k int NOT NULL', 1, failingParts('kv')],
	['p', 'CHANGE id k int NOT NULL', 0, ['ADD CONSTRAINT f FOREIGN KEY (v) REFERENCES p (k)']],
	['c', 'CHANGE x q int', 1, failingParts('kx')],
	['c', 'CHANGE x q int', 0, ['ADD CONSTRAINT f FOREIGN KEY (z) REFERENCES p (id)']],
];
const whole = (o) => o.d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((t) => t.name)
	.concat('sqlite_master').map((t) => `${t} ${JSON.stringify(o.d.prepare(`SELECT * FROM "${t}"`).all())}`);
// setup, statement, the keys afterwards, an INSERT that the key refuses
const CHANGED = [
	[TWO_CHILDREN, 'ALTER TABLE t CHANGE x q int', 't.q>p.id u.x>p.id', 'INSERT INTO t (a, q) VALUES (9, 99)'],
	[TWO_CHILDREN, 'ALTER TABLE T CHANGE X X int', 't.X>p.id u.x>p.id', 'INSERT INTO t (a, X) VALUES (9, 99)'],
	[TWO_CHILDREN, 'ALTER TABLE p CHANGE ID id2 int NOT NULL', 't.x>p.id2 u.x>p.id2', 'INSERT INTO u VALUES (99)'],
	[TWO_CHILDREN, 'ALTER TABLE p CHANGE id old int NOT NULL, ADD COLUMN id int UNIQUE', 't.x>p.old u.x>p.old', 'INSERT INTO u VALUES (99)'],
	[TWO_CHILDREN, 'ALTER TABLE t CHANGE x old int, ADD COLUMN x int', 't.old>p.id u.x>p.id', 'INSERT INTO t (a, old) VALUES (9, 99)'],
	[SELF_UP, 'ALTER TABLE t CHANGE id k int NOT NULL, CHANGE up boss int', 't.boss>t.k', 'INSERT INTO t (k, boss) VALUES (3, 99)'],
	[SELF_UP, 'ALTER TABLE t CHANGE id k int NOT NULL', 't.up>t.k', 'INSERT INTO t (k, up) VALUES (3, 99)'],
	[COMPOSITE, 'ALTER TABLE p CHANGE b c int NOT NULL, CHANGE a b int NOT NULL', 't.x>p.b t.y>p.c', 'INSERT INTO t (x, y) VALUES (9, 9)'],
	[COMPOSITE, 'ALTER TABLE t CHANGE y y2 int, CHANGE x x2 int', 't.x2>p.a t.y2>p.b', 'INSERT INTO t (x2, y2) VALUES (9, 9)'],
];
for (const mode of ['list', 'plain']) {
	test(`#5274: CHANGE of a column of a foreign key renames it in the key (${mode})`, { skip, timeout: 300000 }, async () => {
		for (const checks of [1, 0]) {
			for (const [setup, statement, keys, orphan] of CHANGED) {
				const o = await checked(mode, setup);
				const table = /TABLE (\w+)/.exec(statement)[1].toLowerCase();
				// The one chain of the list: refused where each statement commits by itself.
				if (mode === 'plain' && statement.endsWith('CHANGE a b int NOT NULL')) {
					assert.match(String((await run(mode, o, [statement]))[0]), /1235 .*use one CHANGE in each statement/);
					continue;
				}
				const a = await run(mode, o, [`SET FOREIGN_KEY_CHECKS = ${checks}`, statement, POINTED, `ALTER TABLE ${table} ADD extra int`, 'SET FOREIGN_KEY_CHECKS = 1', POINTED]);
				ok(a);
				assert.equal(recorded(a[2]), keys, statement);
				assert.equal(recorded(a[5]), keys, statement);
				assert.equal(held(o).toLowerCase(), keys.toLowerCase(), statement);
				// The list object of this test holds no key.
				if (mode !== 'list') assert.match(String((await run(mode, o, [orphan]))[0]), /FOREIGN KEY|foreign key/, statement);
			}
		}
	});

	test(`#5274: a CHANGE in a statement that fails leaves the foreign keys as they were (${mode})`, { skip, timeout: 600000 }, async () => {
		for (const [table, change, orphanChecks, failing] of FAILING) {
			// A key on the new name before its CHANGE fails too. After the CHANGE it works, so that order is not here.
			const name = table === 'p' ? 'k' : 'q';
			const early = orphanChecks ? [`ADD INDEX nk (${name})`, `ADD UNIQUE KEY nu (${name})`, `ADD INDEX (${name})`, `ADD FULLTEXT (${name})`] : [];
			for (const part of [...failing, ...early]) {
				for (const partFirst of early.includes(part) ? [true] : [true, false]) {
					const statement = `ALTER TABLE ${table} ${partFirst ? `${part}, ${change}` : `${change}, ${part}`}`;
					const o = await checked(mode, PARENT_CHILD);
					const before = whole(o);
					const keys = held(o);
					const [, a] = await run(mode, o, [`SET FOREIGN_KEY_CHECKS = ${orphanChecks}`, statement]);
					assert.ok(!Array.isArray(a), statement);
					// A second key of one name writes a constraint row before it fails, also with no CHANGE.
					if (partFirst && orphanChecks) assert.deepEqual(whole(o), before, statement);
					assert.equal(held(o), keys, statement);
					const [rows] = await run(mode, o, [POINTED]);
					assert.equal(recorded(rows), 'c.x>p.id', statement);
					// A part after the CHANGE can leave the record of the renamed column, as before. The child of the parent stays usable.
					if (partFirst || table === 'p') {
						ok(await run(mode, o, ['ALTER TABLE c ADD COLUMN e int', 'INSERT INTO c (a, x) VALUES (3, 2)', 'DELETE FROM p WHERE v = 2']));
					}
				}
			}
		}
	});

	test(`#5274: a parent column cannot take the name of a column that the statement drops (${mode})`, { skip }, async () => {
		const o = await checked(mode, TWO_CHILDREN);
		const before = dump(o);
		const [a] = await run(mode, o, ['ALTER TABLE p DROP COLUMN w, CHANGE id w int NOT NULL']);
		assert.match(String(a), /1235 .*to the name of a column that the statement drops/);
		assert.deepEqual(dump(o), before);
	});

	test(`#5310: ADD and CHANGE answer MySQL's numbers before the first write (${mode})`, { skip, timeout: 300000 }, async () => {
		const setup = [
			'CREATE TABLE p (id int NOT NULL PRIMARY KEY, w int, n int, v int UNIQUE, KEY n (n))',
			'CREATE TABLE t (x int, y int)', 'CREATE TABLE u (a int)',
			'CREATE TABLE s (id int NOT NULL PRIMARY KEY, up int, v int UNIQUE)', 'CREATE TABLE c2 (a int NOT NULL, b int NOT NULL, PRIMARY KEY (a, b))',
		];
		const o = await checked(mode, setup);
		const before = dump(o);
		const add = (from, to) => `ADD CONSTRAINT g FOREIGN KEY (${from}) REFERENCES ${to}`;
		for (const checks of [1, 0]) {
			for (const [statement, code] of [
				[`ALTER TABLE t ${add('y', 'p (w)')}`, 6125],
				[`ALTER TABLE t ${add('y', 'p (n)')}`, 6125],
				[`ALTER TABLE t ${add('y', 'P (nope)')}`, 3734],
				[`ALTER TABLE t ${add('y', 'p (id)')}, DROP COLUMN y`, 1072],
				[`ALTER TABLE t CHANGE y z int, ${add('y', 'p (id)')}`, 1072],
				[`ALTER TABLE t ${add('nope', 'p (id)')}`, 1072],
				[`ALTER TABLE t ADD FOREIGN KEY (x, y) REFERENCES c2 (a, a)`, 6125],
				[`ALTER TABLE t ADD FOREIGN KEY (x) REFERENCES c2 (a)`, 6125],
				[`ALTER TABLE s DROP INDEX v, ${add('up', 's (v)')}`, 6125],
				[`ALTER TABLE s DROP PRIMARY KEY, ${add('up', 's (id)')}`, 6125],
				[`ALTER TABLE s CHANGE v v2 int, ${add('up', 's (v)')}`, 3734],
				['ALTER TABLE t ADD COLUMN n int, CHANGE y n int', 1060],
				['ALTER TABLE t CHANGE y n int, ADD COLUMN n int', 1060],
				['ALTER TABLE t ADD COLUMN x int', 1060],
				['ALTER TABLE t ADD COLUMN q int, ADD COLUMN Q int', 1060],
				['ALTER TABLE t ADD (q int, x int)', 1060],
				// MySQL does these. The record takes the actions in order.
				['ALTER TABLE t ADD COLUMN x int, CHANGE x old int', 1235],
				['ALTER TABLE s ADD COLUMN id int UNIQUE, CHANGE id old int NOT NULL', 1235],
				// A DROP COLUMN after the ADD of its name, also with another ADD before it.
				['ALTER TABLE t ADD COLUMN e int, ADD COLUMN y int, DROP COLUMN y', 1235],
				['ALTER TABLE t ADD COLUMN Y int, DROP COLUMN y', 1235],
			]) {
				const a = await run(mode, o, [`SET FOREIGN_KEY_CHECKS = ${checks}`, statement]);
				assert.match(String(a[1]), new RegExp(`\\b${code}\\b`), `${statement} ${checks}`);
				assert.deepEqual(dump(o), before, statement);
			}
		}
		// These work, as on MySQL.
		ok(await run(mode, o, [
			'ALTER TABLE t DROP COLUMN y, ADD COLUMN y int, ADD FOREIGN KEY (y) REFERENCES p (id)',
			'SET FOREIGN_KEY_CHECKS = 0', 'ALTER TABLE t ADD FOREIGN KEY (x, y) REFERENCES c2 (b, a)', 'SET FOREIGN_KEY_CHECKS = 1',
			'ALTER TABLE t ADD COLUMN k int, ADD FOREIGN KEY (k) REFERENCES p (v)',
			'ALTER TABLE s ADD COLUMN m int UNIQUE, ADD FOREIGN KEY (up) REFERENCES s (m)',
			'ALTER TABLE p DROP COLUMN w, ADD COLUMN w int',
			// DROP CHECK takes no key, also when the CHECK has the name of one.
			'CREATE TABLE c3 (x int, v int, UNIQUE KEY qty (v), CONSTRAINT qty CHECK (x > 0))',
			'ALTER TABLE c3 DROP CHECK qty, ADD FOREIGN KEY (x) REFERENCES c3 (v)',
			'CREATE TABLE c4 (id int NOT NULL PRIMARY KEY, up int, CONSTRAINT `primary` CHECK (up > 0))',
			'ALTER TABLE c4 DROP CHECK `primary`, ADD FOREIGN KEY (up) REFERENCES c4 (id)',
		]));
	});
}

// pagefeather#5274: a stop after each write of a CHANGE that gives one column the name of another, and the way back.
const SWAPPING = [
	'CREATE TABLE p (id int NOT NULL PRIMARY KEY, w int)', 'INSERT INTO p VALUES (1, 10), (2, 20)',
	'CREATE TABLE t (a int PRIMARY KEY, x int, CONSTRAINT f FOREIGN KEY (x) REFERENCES p (id))', 'INSERT INTO t VALUES (1, 1), (2, 2)',
	'CREATE TABLE u (a int)',
];
const FORWARD = 'ALTER TABLE p CHANGE w n int, CHANGE id w int NOT NULL';
const BACK = ['ALTER TABLE p CHANGE w id int NOT NULL, CHANGE n w int', 'ALTER TABLE p CHANGE w id int NOT NULL', 'ALTER TABLE p CHANGE n w int'];
const values = (o) => o.d.prepare('SELECT * FROM p').all().map((r) => Object.entries(r).map(([k, v]) => `${k}=${v}`).sort().join()).sort().join(' ');
test('#5274: after a stop at any write, the way back does not move a value to another column (plain)', { skip, timeout: 900000 }, async () => {
	let writes = 0;
	const wrong = [];
	for (let stopped = true; stopped; writes++) {
		for (const back of [BACK, BACK.slice(1)]) {
			const o = await checked('plain', SWAPPING);
			o.cut.left = writes;
			const [a] = await run('plain', o, [FORWARD]);
			stopped = !Array.isArray(a);
			o.cut.left = Infinity;
			// Between DROP TABLE and RENAME of a rebuild there is no table p: an older limit of plain mode, not of this change.
			if (!o.d.prepare("SELECT 1 FROM sqlite_master WHERE name = 'p'").get()) continue;
			const answers = await run('plain', o, [...back, POINTED, "SELECT column_name FROM information_schema.columns WHERE table_name = 'p'"]);
			const got = `${values(o)} / ${held(o)} / ${recorded(answers.at(-2))} / ${answers.at(-1).map(row).sort()}`;
			if (got !== 'id=1,w=10 id=2,w=20 / t.x>p.id / t.x>p.id / id,w') wrong.push(`stop at write ${writes + 1}, ${back.length} statements: ${got} :: ${answers.slice(0, -2).map((x) => (Array.isArray(x) ? 'ok' : x.slice(0, 120))).join(' | ')}`);
		}
	}
	assert.deepEqual(wrong, []);
	assert.ok(writes > 5, String(writes));
});

// Native PDO keeps its database in the PHP process, and it has temporary tables.
test('#5274, #5310 native: CHANGE keeps the keys, and a temporary table changes as before', { skip, timeout: 120000 }, async () => {
	const statements = [...TWO_CHILDREN, 'ALTER TABLE t CHANGE x q int', POINTED, 'INSERT INTO t (a, q) VALUES (9, 99)',
		'CREATE TEMPORARY TABLE tt (a int)', 'ALTER TABLE tt CHANGE a b int', 'ALTER TABLE tt ADD COLUMN b int', 'INSERT INTO tt (b) VALUES (1)', 'SELECT b FROM tt'];
	const a = (await run('native', openObject(false), statements)).slice(TWO_CHILDREN.length);
	ok([a[0], a[1], a[3], a[4], a[6]]);
	assert.equal(recorded(a[1]), 't.q>p.id u.x>p.id');
	assert.match(String(a[2]), /FOREIGN KEY|foreign key/);
	assert.match(String(a[5]), /1060 Duplicate column name 'b'/);
	assert.deepEqual(a[7].map(row), ['1']);
});

// pagefeather#5274: CHANGE of several columns of one composite key, each taking the name that the next one leaves.
const KEYS3 = (cols) => [
	'CREATE TABLE p (a int NOT NULL, b int NOT NULL, d int NOT NULL, PRIMARY KEY (a, b, d), UNIQUE KEY ab (a, b))', 'INSERT INTO p VALUES (1, 2, 3)',
	`CREATE TABLE c (k int NOT NULL PRIMARY KEY, x int, y int, z int, ${cols})`, 'INSERT INTO c (k, x, y, z) VALUES (1, 1, 2, 3)',
];
const CHILD2 = KEYS3('w int, KEY kxy (x, y), CONSTRAINT f FOREIGN KEY (x, y) REFERENCES p (a, b)');
const CHILD3 = KEYS3('CONSTRAINT f FOREIGN KEY (x, y, z) REFERENCES p (a, b, d)');
const PARENT3 = [
	'CREATE TABLE p (x int NOT NULL, y int NOT NULL, z int NOT NULL, PRIMARY KEY (x, y, z))', 'INSERT INTO p VALUES (1, 2, 3)',
	'CREATE TABLE c (a int, b int, d int, CONSTRAINT f FOREIGN KEY (a, b, d) REFERENCES p (x, y, z))', 'INSERT INTO c VALUES (1, 2, 3)',
];
const SELF2 = ['CREATE TABLE p (a int NOT NULL, b int NOT NULL, x int, y int, PRIMARY KEY (a, b), CONSTRAINT s FOREIGN KEY (x, y) REFERENCES p (a, b))', 'INSERT INTO p VALUES (1, 2, 1, 2)'];
// A chain in the order that works: the end first.
const chain = (table, names, type = 'int') => `ALTER TABLE ${table} ${names.slice(1).map((to, i) => `CHANGE ${names[names.length - 2 - i]} ${names[names.length - 1 - i]} ${type}`).join(', ')}`;
const CHAINS = [
	[CHILD2, chain('c', ['x', 'y', 'r']), 'c.r>p.b c.y>p.a'],
	[CHILD2, 'ALTER TABLE c CHANGE z q int, CHANGE y z int, CHANGE x y int', 'c.y>p.a c.z>p.b'],
	[CHILD2, 'ALTER TABLE c DROP COLUMN z, CHANGE y z int, CHANGE x y int', 'c.y>p.a c.z>p.b'],
	[CHILD3, chain('c', ['x', 'y', 'z', 'q']), 'c.q>p.d c.y>p.a c.z>p.b'],
	[PARENT3, chain('p', ['y', 'z', 'q'], 'int NOT NULL'), 'c.a>p.x c.b>p.z c.d>p.q'],
	[PARENT3, chain('p', ['x', 'y', 'z', 'q'], 'int NOT NULL'), 'c.a>p.y c.b>p.z c.d>p.q'],
	[SELF2, chain('p', ['x', 'y', 'q']), 'p.q>p.b p.y>p.a'],
	[SELF2, chain('p', ['a', 'b', 'q'], 'int NOT NULL'), 'p.x>p.b p.y>p.q'],
];
const keyRows = (rows) => rows.map(([t, n, c]) => `${t}.${n}.${c}`.toLowerCase()).sort().join(' ');
const ALL_KEYS = 'SELECT table_name, constraint_name, column_name FROM information_schema.key_column_usage';
test('#5274: a chain of CHANGE over the columns of one composite foreign key (list)', { skip, timeout: 600000 }, async () => {
	for (const [setup, statement, keys] of CHAINS) {
		const o = await checked('list', setup);
		const a = await run('list', o, [statement, POINTED]);
		ok(a);
		assert.equal(recorded(a[1]), keys, statement);
		assert.equal(held(o), keys, statement);
		// In the other written order a name is not free, and nothing is written.
		const table = /TABLE (\w+)/.exec(statement)[1];
		const parts = statement.slice(`ALTER TABLE ${table} `.length).split(', ').reverse();
		if (parts.some((p) => p.startsWith('DROP'))) continue;
		const other = await checked('list', setup);
		const before = whole(other);
		const [refused] = await run('list', other, [`ALTER TABLE ${table} ${parts.join(', ')}`]);
		assert.match(String(refused), /1235 .*a later part of the statement renames/, statement);
		assert.deepEqual(whole(other), before, statement);
	}
});

const Q = ['CREATE TABLE q (id int NOT NULL PRIMARY KEY)', 'INSERT INTO q VALUES (2), (4)'];
const OF_Q = (cols) => [...Q, `CREATE TABLE c (k int NOT NULL PRIMARY KEY, x int, y int, z int, ${cols})`, 'INSERT INTO c (k, x, y, z) VALUES (10, 4, 2, 7), (20, 2, 4, 8)'];
const ON = (col) => `CONSTRAINT g FOREIGN KEY (${col}) REFERENCES q (id) ON DELETE CASCADE`;
const TAKEN = /1235 .*CHANGE of a column of a foreign key while another CHANGE takes its old name; use one CHANGE in each statement/;
test('#5274: where each statement commits by itself, no CHANGE takes the old name of a foreign key column (plain)', { skip, timeout: 600000 }, async () => {
	for (const [setup, statement] of [...CHAINS, [OF_Q(ON('y')), 'ALTER TABLE c CHANGE y r int, CHANGE x y int']]) {
		const o = await checked('plain', setup);
		const before = whole(o);
		const [refused] = await run('plain', o, [statement]);
		assert.match(String(refused), TAKEN, statement);
		assert.deepEqual(whole(o), before, statement);
	}
	// One CHANGE in each statement does what the chain means.
	const one = await checked('plain', OF_Q(ON('y')));
	ok(await run('plain', one, ['ALTER TABLE c CHANGE y r int', 'ALTER TABLE c CHANGE x y int']));
	assert.equal(held(one), 'c.r>q.id');
	// A change of letter case only takes no name.
	const o = await checked('plain', OF_Q(ON('y')));
	ok(await run('plain', o, ['ALTER TABLE c CHANGE y Y int, CHANGE x w int']));
	assert.equal(held(o), 'c.Y>q.id');
	// The key is dropped by the statement: no record of it is renamed.
	const dropped = await checked('plain', OF_Q(ON('y')));
	ok(await run('plain', dropped, ['ALTER TABLE c DROP FOREIGN KEY g, CHANGE y r int, CHANGE x y int']));
});

for (const mode of ['list', 'plain']) {
	test(`#5274: the row of a new key stays when the key of a dropped column had its name (${mode})`, { skip, timeout: 300000 }, async () => {
		for (const [create, statement, keys] of [
			['CREATE TABLE t (a int, y int, z int, UNIQUE KEY uz (z))', 'ALTER TABLE t DROP COLUMN z, CHANGE y z int, ADD UNIQUE KEY uz (z)', 't.uz.z'],
			['CREATE TABLE t (a int NOT NULL, z int NOT NULL, PRIMARY KEY (a))', 'ALTER TABLE t DROP COLUMN a, CHANGE z a int NOT NULL, ADD PRIMARY KEY (a)', 't.primary.a'],
			['CREATE TABLE t (v int, w int, UNIQUE KEY v (v))', 'ALTER TABLE t DROP COLUMN v, CHANGE w v int, ADD UNIQUE KEY (v)', 't.v.v'],
			['CREATE TABLE t (x int, y int, z int, UNIQUE KEY u (y, z))', 'ALTER TABLE t DROP COLUMN z, CHANGE y z int', 't.u.z'],
			['CREATE TABLE t (a int NOT NULL, b int NOT NULL, PRIMARY KEY (a, b))', 'ALTER TABLE t DROP COLUMN b, CHANGE a b int NOT NULL', 't.primary.b'],
			['CREATE TABLE t (x int, y int, z int, UNIQUE KEY u (x, y))', 'ALTER TABLE t CHANGE y r int, CHANGE x y int', 't.u.r t.u.y'],
		]) {
			const o = await checked(mode, [create]);
			const a = await run(mode, o, [statement, ALL_KEYS, 'ALTER TABLE t ADD extra int', ALL_KEYS]);
			ok(a);
			assert.equal(keyRows(a[1]), keys, statement);
			assert.equal(keyRows(a[3]), keys, statement);
		}
	});

	test(`#5274: a key that was dropped and added again keeps its own column (${mode})`, { skip, timeout: 300000 }, async () => {
		const o = await checked(mode, ['CREATE TABLE t (x int, y int, z int, UNIQUE KEY u (x))']);
		const a = await run(mode, o, ['ALTER TABLE t DROP INDEX u', 'ALTER TABLE t ADD UNIQUE KEY u (y)', 'ALTER TABLE t CHANGE z q int', ALL_KEYS]);
		ok(a);
		assert.equal(keyRows(a[3]), 't.u.y');
		// One column and then two, in one statement and over a key of two.
		const two = await checked(mode, ['CREATE TABLE t (x int, y int, z int, UNIQUE KEY u (x, y))']);
		const b = await run(mode, two, ['ALTER TABLE t DROP INDEX u', 'ALTER TABLE t ADD UNIQUE KEY u (y)', 'ALTER TABLE t CHANGE z q int', ALL_KEYS]);
		ok(b);
		assert.equal(keyRows(b[3]), 't.u.y');
	});
}

test('#5274: CHANGE that keeps the name reads and writes no key row', { skip, timeout: 300000 }, async () => {
	for (const mode of ['list', 'plain']) {
		// The column is `a`: CHANGE A a writes its name as it is.
		for (const [statement, renamed] of [['CHANGE a a bigint', false], ['CHANGE A a bigint', false], ['CHANGE a A bigint', true]]) {
			const o = await checked(mode, ['CREATE TABLE t (a int NOT NULL, b int, PRIMARY KEY (a), UNIQUE KEY u (b))']);
			const log = [];
			ok(await run(mode, o, [`ALTER TABLE t ${statement}`], [], log));
			assert.ok(log.length > 0);
			const own = log.filter((sql) => /SELECT rowid, table_name, constraint_name|(DELETE FROM|UPDATE) \S*key_column_usage\S* (SET column_name = \(SELECT|WHERE table_schema = \? AND table_name = \? AND referenced_table_name IS NULL)/.test(sql));
			assert.equal(own.length > 0, renamed, `${mode} ${statement}: ${own.join(' ; ')}`);
		}
	}
});

test('#5274: two indexes that swap their names keep their columns when CHANGE renames one (list)', { skip, timeout: 300000 }, async () => {
	const o = await checked('list', ['CREATE TABLE t (x int, y int, UNIQUE KEY a (x), UNIQUE KEY b (y))']);
	const a = await run('list', o, ['ALTER TABLE t RENAME INDEX a TO b, RENAME INDEX b TO a, CHANGE x q int', ALL_KEYS]);
	ok(a);
	assert.equal(keyRows(a[1]), 't.a.y t.b.q');
});

// pagefeather#5274: a stop after each write, and the repair of docs/guide/limits.md.
const realCols = (o, table) => o.d.prepare(`SELECT name FROM pragma_table_info('${table}')`).all().map((c) => c.name).join();
const indexed = (o, table) => o.d.prepare('SELECT i.name, group_concat(c.name) cols FROM pragma_index_list(?) i, pragma_index_info(i.name) c GROUP BY i.name ORDER BY i.name').all(table).map((i) => `${i.name}(${i.cols})`).join(' ');
// The real tables with their keys, indexes and rows, and the record of the keys.
const state = (o) => [
	...['p', 'q', 'c'].filter((t) => realCols(o, t)).map((t) => `${t}[${realCols(o, t)}] ${o.d.prepare(`SELECT "table" t, "from" f, "to" g, on_delete d FROM pragma_foreign_key_list('${t}')`).all().map((r) => `${r.f}>${r.t}.${r.g}:${r.d}`).sort().join(' ')} ${indexed(o, t)} ${JSON.stringify(o.d.prepare(`SELECT * FROM ${t} ORDER BY 1`).all())}`),
	o.d.prepare('SELECT * FROM _wp_sqlite_mysql_information_schema_key_column_usage').all().filter((r) => !r.TABLE_NAME.startsWith('_wp_sqlite_tmp_'))
		.map((r) => `${r.TABLE_NAME}.${r.CONSTRAINT_NAME}.${r.ORDINAL_POSITION}.${r.COLUMN_NAME}>${r.REFERENCED_TABLE_NAME}.${r.REFERENCED_COLUMN_NAME}`).sort().join(' '),
];
const PQ = [...Q, 'CREATE TABLE p (a int NOT NULL, b int NOT NULL, PRIMARY KEY (a, b))', 'INSERT INTO p VALUES (4, 2), (2, 4)'];
const TWO_KEYS = [...PQ, `CREATE TABLE c (k int NOT NULL PRIMARY KEY, x int, y int, z int, KEY xy (x, y), CONSTRAINT f FOREIGN KEY (x, y) REFERENCES p (a, b), ${ON('y')})`, 'INSERT INTO c (k, x, y, z) VALUES (10, 4, 2, 7), (20, 2, 4, 8)'];
const POINTED_AT = [
	'CREATE TABLE p (a int NOT NULL, b int NOT NULL, PRIMARY KEY (a, b))', 'INSERT INTO p VALUES (1, 2)',
	'CREATE TABLE c (x int, y int, CONSTRAINT f FOREIGN KEY (x, y) REFERENCES p (a, b))', 'INSERT INTO c VALUES (1, 2)',
];
// [ setup, table, the change, the reverse CHANGE, the change again when its DROP COLUMN is done ]
const REPAIRED = [
	[OF_Q(ON('y')), 'c', 'CHANGE y r int', 'CHANGE r y int'],
	[OF_Q(ON('y')), 'c', 'CHANGE y r int, CHANGE x s int', 'CHANGE s x int, CHANGE r y int'],
	[TWO_KEYS, 'c', 'CHANGE y r int', 'CHANGE r y int'],
	[OF_Q(ON('y')), 'c', 'DROP COLUMN z, CHANGE y z int', 'CHANGE z y int', 'CHANGE y z int'],
	[OF_Q('UNIQUE KEY u (y, z)'), 'c', 'DROP COLUMN z, CHANGE y z int', 'CHANGE z y int', 'CHANGE y z int'],
	[OF_Q(`UNIQUE KEY u (y), ${ON('y')}`), 'c', 'CHANGE y r int', 'CHANGE r y int'],
	[OF_Q('UNIQUE KEY u (y)'), 'c', 'CHANGE y r int, CHANGE x y int', 'CHANGE y x int, CHANGE r y int'],
	[[...Q, 'INSERT INTO q VALUES (7), (8)', ...OF_Q(`UNIQUE KEY u (x, y), ${ON('z')}`).slice(Q.length)], 'c', 'CHANGE y r int, CHANGE x y int', 'CHANGE y x int, CHANGE r y int'],
	[OF_Q(`UNIQUE KEY u (x, y), ${ON('x')}`), 'c', 'CHANGE y r int, CHANGE x y int', 'CHANGE y x int, CHANGE r y int'],
	[POINTED_AT, 'p', 'CHANGE a m int NOT NULL, CHANGE b n int NOT NULL', 'CHANGE n b int NOT NULL, CHANGE m a int NOT NULL'],
];
test('#5274: after a stop at any write once the table has the new names, the documented repair gives the same result (plain)', { skip, timeout: 900000 }, async () => {
	const wrong = [];
	for (const [setup, table, change, back, again = change] of REPAIRED) {
		const alter = (part) => `ALTER TABLE ${table} ${part}`;
		const full = await checked('plain', setup);
		const old = realCols(full, table);
		ok(await run('plain', full, [alter(change)]));
		const want = state(full);
		let stops = 0;
		let stopped = true;
		for (let writes = 0; stopped; writes++) {
			const o = await checked('plain', setup);
			o.cut.left = writes;
			await run('plain', o, [alter(change)]);
			stopped = o.cut.left < 0;
			o.cut.left = Infinity;
			// No table: the stop of every rebuild here, see "A copy table that a stopped table change left".
			if (!stopped || !realCols(o, table) || realCols(o, table) === old) continue;
			stops++;
			let [a] = await run('plain', o, [alter(back)]);
			if (/1235 .*use one CHANGE in each statement/.test(String(a))) {
				for (const one of back.split(', ')) [a] = await run('plain', o, [alter(one)]);
			}
			const [b] = await run('plain', o, [alter(again)]);
			const got = state(o);
			if (!Array.isArray(a) || !Array.isArray(b) || got.join('\n') !== want.join('\n')) wrong.push(`${change}, write ${writes + 1}: ${String(a).slice(0, 150)} / ${String(b).slice(0, 150)}\n${got.join('\n')}`);
		}
		assert.ok(stops > 0, change);
	}
	assert.deepEqual(wrong, []);
});

// The limits.md sentences about DROP COLUMN z, CHANGE y z.
const DZ = (key) => [...Q, `CREATE TABLE c (k int NOT NULL PRIMARY KEY, x int, y int, z int, ${key})`, 'INSERT INTO c (k, x, y, z) VALUES (10, 4, 2, 7), (20, 2, 4, 8)'];
const cValues = (o, table = 'c') => JSON.stringify(o.d.prepare(`SELECT * FROM "${table}" ORDER BY k`).all().map((r) => Object.values(r)));
// Each stop of `statement` after `before`: the object as the stop left it.
async function* stopsOf(setup, before, statement) {
	for (let writes = 0; ; writes++) {
		const o = await checked('plain', setup);
		if (before.length) ok(await run('plain', o, before));
		o.cut.left = writes;
		await run('plain', o, [statement]);
		const stopped = o.cut.left < 0;
		o.cut.left = Infinity;
		if (!stopped) return;
		yield [writes + 1, o];
	}
}

test('#5274: #5349, a stop in DROP COLUMN z, CHANGE y z in one statement can lose the values of y (plain)', { skip, timeout: 600000 }, async () => {
	let lost = 0;
	for await (const [, o] of stopsOf(DZ('UNIQUE KEY u (y, z)'), [], 'ALTER TABLE c DROP COLUMN z, CHANGE y z int')) {
		if (!realCols(o, 'c')) continue;
		await run('plain', o, ['ALTER TABLE c CHANGE z y int']);
		await run('plain', o, ['ALTER TABLE c CHANGE y z int']);
		// The values of y are 2 and 4, those of the dropped z are 7 and 8.
		if (realCols(o, 'c') === 'k,x,z' && o.d.prepare('SELECT z FROM c ORDER BY k').all().map((r) => r.z).join() === '7,8') lost++;
	}
	assert.ok(lost > 0);
});

const answer = async (o, sql) => (await run('plain', o, [sql]))[0];

// An earlier CHANGE of the statement takes the old name out of the list of columns: the table is still healthy.
const orders = (list) => (list.length < 2 ? [list] : list.flatMap((x, i) => orders([...list.slice(0, i), ...list.slice(i + 1)]).map((rest) => [x, ...rest])));
for (const mode of ['list', 'plain']) {
	test(`#5274: CHANGE of a referenced column to the name of a dropped one is refused next to an earlier rename, in each order (${mode})`, { skip, timeout: 600000 }, async () => {
		for (const [setup, parts] of [
			[['CREATE TABLE p (a int NOT NULL PRIMARY KEY, b int, w int, v int, UNIQUE KEY ub (b))', 'CREATE TABLE c (k int NOT NULL PRIMARY KEY, x int, KEY kx (x), CONSTRAINT f FOREIGN KEY (x) REFERENCES p (a))'],
				['DROP COLUMN w', 'CHANGE a r int NOT NULL', 'CHANGE v w int', 'CHANGE b a int']],
			[['CREATE TABLE p (a int NOT NULL, b int NOT NULL, w int, v int, PRIMARY KEY (a, b), KEY kb (b))', 'CREATE TABLE c (k int NOT NULL PRIMARY KEY, x int, y int, KEY kx (x, y), CONSTRAINT f FOREIGN KEY (x, y) REFERENCES p (a, b))'],
				['DROP COLUMN w', 'CHANGE a r int NOT NULL', 'CHANGE v w int']],
		]) {
			const o = await checked(mode, setup);
			const before = whole(o);
			for (const order of orders(parts)) {
				const statement = `ALTER TABLE p ${order.join(', ')}`;
				o.cut.left = 0;
				const [a] = await run(mode, o, [statement]);
				assert.match(String(a), /1235 /, statement);
				assert.equal(o.cut.left, 0, statement);
				o.cut.left = Infinity;
				assert.deepEqual(whole(o), before, statement);
			}
		}
	});
}
test('#5274: after a stop in RENAME INDEX, CHANGE of another column leaves the rows of the key (plain)', { skip, timeout: 600000 }, async () => {
	const setup = ['CREATE TABLE t (k int NOT NULL PRIMARY KEY, y int, z int, n int, UNIQUE KEY u (y, z))', 'INSERT INTO t (k, y, z, n) VALUES (1, 2, 3, 4)'];
	const rows = (o) => JSON.stringify(o.d.prepare("SELECT constraint_name, ordinal_position, column_name FROM _wp_sqlite_mysql_information_schema_key_column_usage WHERE table_name = 't' ORDER BY 1, 2").all());
	let stops = true;
	let tried = 0;
	for (let writes = 0; stops; writes++) {
		const after = async (change) => {
			const o = await checked('plain', setup);
			o.cut.left = writes;
			await run('plain', o, ['ALTER TABLE t RENAME INDEX u TO r1']);
			stops = o.cut.left < 0;
			o.cut.left = Infinity;
			if (change) ok([await answer(o, 'ALTER TABLE t CHANGE n m int')]);
			const stoppedRows = rows(o);
			const name = o.d.prepare("SELECT DISTINCT index_name n FROM _wp_sqlite_mysql_information_schema_statistics WHERE table_name = 't' AND index_name <> 'PRIMARY'").all();
			if (name.length === 1 && name[0].n !== 'u') {
				tried++;
				await answer(o, `ALTER TABLE t RENAME INDEX ${name[0].n} TO u`);
			}
			return [stoppedRows, rows(o)];
		};
		assert.deepEqual(await after(true), await after(false), `write ${writes}`);
	}
	assert.ok(tried > 0);
});

// The two statements of docs/guide/limits.md in place of DROP COLUMN z, CHANGE y z.
const TWO_STEPS = ['ALTER TABLE c DROP COLUMN z', 'ALTER TABLE c CHANGE y z int'];
// D1 leaves PRAGMA foreign_keys = OFF without effect.
function openFor(database) {
	const o = openObject(true);
	const { exec } = o.db;
	if (database === 'd1') o.db.exec = (sql, ...params) => exec(/^\s*PRAGMA\s+foreign_keys\s*=\s*OFF/i.test(sql) ? 'SELECT 1 WHERE 0' : sql, ...params);
	return o;
}
// SHOW INDEX as { name: [columns] }.
async function shown(o) {
	const out = {};
	for (const row of await answer(o, 'SHOW INDEX FROM c')) {
		const [, , name, , column] = Object.values(row);
		(out[name] ??= []).push(column);
	}
	return out;
}
// The primary key with z takes the place of the one of k.
const dzSetup = (key) => (key.startsWith('PRIMARY') ? DZ(key).map((s) => s.replace('k int NOT NULL PRIMARY KEY, x', 'k int NOT NULL, x')) : DZ(key));
const DZ_KEYS = ['KEY own (x)', 'UNIQUE KEY u (y)', 'UNIQUE KEY u (z)', 'UNIQUE KEY u (x, z)', 'UNIQUE KEY u (y, z)', 'PRIMARY KEY (k, z)',
	'CONSTRAINT g FOREIGN KEY (y) REFERENCES q (id)', 'UNIQUE KEY u (y, z), CONSTRAINT g FOREIGN KEY (y) REFERENCES q (id)'];
for (const database of ['bunny', 'd1']) {
	test(`#5274: DROP COLUMN z, then CHANGE y z: the result with no stop, and no stop answers ok (${database})`, { skip, timeout: 900000 }, async () => {
		for (const key of DZ_KEYS) {
			const start = async (before) => {
				const o = openFor(database);
				ok(await run('plain', o, [...dzSetup(key), ...before]));
				return o;
			};
			const full = await start([]);
			// MySQL takes z out of each index, and CHANGE then gives y the name.
			const want = Object.fromEntries(Object.entries(await shown(full))
				.map(([name, columns]) => [name, columns.filter((c) => c !== 'z').map((c) => (c === 'y' ? 'z' : c))])
				.filter(([, columns]) => columns.length));
			ok([await answer(full, TWO_STEPS[0])]);
			assert.equal(realCols(full, 'c'), 'k,x,y', key);
			ok([await answer(full, TWO_STEPS[1])]);
			assert.equal(realCols(full, 'c'), 'k,x,z', key);
			assert.equal(cValues(full), '[[10,4,2],[20,2,4]]', key);
			assert.deepEqual(await shown(full), want, key);
			for (const at of [0, 1]) {
				let stops = true;
				for (let writes = 0; stops; writes++) {
					const o = await start(TWO_STEPS.slice(0, at));
					o.cut.left = writes;
					const a = await answer(o, TWO_STEPS[at]);
					stops = o.cut.left < 0;
					assert.equal(Array.isArray(a), !stops, `${key}, statement ${at + 1}, write ${writes}: ${a}`);
				}
			}
		}
	});
}
const INDEXED = OF_Q(`KEY i (y), ${ON('y')}`);
test('#5274: what a stop leaves, and that a column with the old name stops the repair (plain)', { skip, timeout: 600000 }, async () => {
	const full = await checked('plain', INDEXED);
	ok(await run('plain', full, ['ALTER TABLE c CHANGE y r int']));
	const seen = { unknown: false, index: false, blocked: false };
	let stopped = true;
	for (let writes = 0; stopped; writes++) {
		const stop = async () => {
			const o = await checked('plain', INDEXED);
			o.cut.left = writes;
			await run('plain', o, ['ALTER TABLE c CHANGE y r int']);
			stopped = o.cut.left < 0;
			o.cut.left = Infinity;
			return o;
		};
		const o = await stop();
		if (!stopped || realCols(o, 'c') !== 'k,x,r,z') continue;
		seen.index ||= indexed(o, 'c') !== indexed(full, 'c');
		const [later] = await run('plain', o, ['ALTER TABLE c ADD COLUMN e int']);
		seen.unknown ||= /unknown column "y" in foreign key definition/.test(String(later));
		const added = await stop();
		const [add, back] = await run('plain', added, ['ALTER TABLE c ADD COLUMN y int', 'ALTER TABLE c CHANGE r y int']);
		seen.blocked ||= Array.isArray(add) && /1060 Duplicate column name 'y'/.test(String(back));
	}
	assert.deepEqual(seen, { unknown: true, index: true, blocked: true });
});

// Native PDO keeps its database in the PHP process: the setup and the chain are one run.
test('#5274 native: a chain of CHANGE over the columns of one composite foreign key', { skip, timeout: 300000 }, async () => {
	// Native refuses a change of a table that a foreign key points to.
	for (const [setup, statement, keys] of CHAINS.filter(([setup]) => setup === CHILD2 || setup === CHILD3)) {
		const a = (await run('native', openObject(false), [...setup, statement, POINTED])).slice(setup.length);
		ok(a);
		assert.equal(recorded(a[1]), keys, statement);
	}
});

// pagefeather#5311: DROP COLUMN a with ADD COLUMN a in one statement.
// SHOW INDEX of t as { name: [columns, with a prefix length] }.
async function keysOfT(mode, o) {
	const [rows] = await run(mode, o, ['SHOW INDEX FROM t']);
	const out = {};
	for (const row of rows) {
		const [, , name, , column, , , part] = Object.values(row);
		(out[name] ??= []).push(part == null ? column : `${column}(${part})`);
	}
	return out;
}
const valuesOfT = (o, columns) => JSON.stringify(o.d.prepare(`SELECT ${columns} FROM t ORDER BY 1`).all().map((r) => Object.values(r)));
const READDED = ['CREATE TABLE t (id int NOT NULL, a varchar(20), UserId int, KEY k0 (a(5)), KEY k1 (id, a))', "INSERT INTO t VALUES (1, 'x', 3)"];
// [actions, keys afterwards]
const KEPT_KEYS = [
	['DROP COLUMN a, ADD COLUMN a varchar(20)', { k0: ['a(5)'], k1: ['id', 'a'] }],
	['DROP A, ADD A varchar(20) FIRST', { k0: ['A(5)'], k1: ['id', 'A'] }],
	['DROP a, ADD (a varchar(20), e int)', { k0: ['a(5)'], k1: ['id', 'a'] }],
	['ADD KEY k (a), DROP a, ADD a varchar(20)', { k: ['a'], k0: ['a(5)'], k1: ['id', 'a'] }],
	['CHANGE a b varchar(20), ADD a varchar(20), ADD KEY k (a)', { k: ['a'], k0: ['b(5)'], k1: ['id', 'b'] }],
];
// [actions, error] on READDED: refused before the first write.
const NOT_THERE = [
	['ADD KEY k (a), CHANGE a b varchar(20)', /1072 Key column 'a' doesn't exist/],
	['ADD KEY k (id, UserId), DROP COLUMN UserId', /1072 Key column 'UserId' doesn't exist/],
	['ADD PRIMARY KEY (UserId), DROP COLUMN UserId', /1072 Key column 'UserId' doesn't exist/],
	['ADD FULLTEXT f (a), DROP a', /1072 Key column 'a' doesn't exist/],
	['ADD KEY (nope)', /1072 Key column 'nope' doesn't exist/],
	['ADD KEY k (a), CHANGE a b varchar(20), ADD COLUMN a varchar(20)', /1235 .*put the key last/],
];
const ROWS3 = 'INSERT INTO t (id) VALUES (1), (2), (3)';
// [table, rows, actions, error or the keys afterwards]
const NEW_VALUES = [
	['id int NOT NULL, a int, KEY a (a)', ROWS3, 'DROP a, ADD a int UNIQUE', { a: ['a'], a_2: ['a'] }],
	['id int NOT NULL, a int, KEY a (a)', ROWS3, 'DROP a, ADD a int NOT NULL UNIQUE', /1062 Duplicate entry '0' for key 'a_2'/],
	['id int NOT NULL, a int, UNIQUE KEY u (a)', ROWS3, 'DROP a, ADD a int', { u: ['a'] }],
	['id int NOT NULL, a int, UNIQUE KEY u (a)', ROWS3, 'DROP a, ADD a int NOT NULL', /1062 Duplicate entry '0' for key 'u'/],
	['id int NOT NULL, a int, UNIQUE KEY u (a)', ROWS3, 'DROP a, ADD a int DEFAULT 7', /1062 Duplicate entry '7' for key 'u'/],
	['id int NOT NULL, a int, UNIQUE KEY u (a)', 'INSERT INTO t VALUES (1, 1)', 'DROP a, ADD a int NOT NULL', { u: ['a'] }],
	['id int NOT NULL, a int, UNIQUE KEY u (id, a)', ROWS3, 'DROP a, ADD a int NOT NULL', { u: ['id', 'a'] }],
	['id int NOT NULL, v int, PRIMARY KEY (id)', 'INSERT INTO t VALUES (5, 1), (6, 2)', 'DROP id, ADD id int', /1062 Duplicate entry '0' for key 'PRIMARY'/],
	['id int NOT NULL, v int, PRIMARY KEY (id)', 'INSERT INTO t VALUES (5, 1)', 'DROP id, ADD id int NULL', /1171 /],
	['id int NOT NULL, v int, PRIMARY KEY (id)', 'INSERT INTO t VALUES (5, 1)', 'DROP id, ADD id int DEFAULT NULL', /1171 /],
	['id int NOT NULL, v int, PRIMARY KEY (id)', 'INSERT INTO t VALUES (5, 1)', 'DROP id, ADD id int PRIMARY KEY', /1068 /],
	['id int NOT NULL, v int NOT NULL, PRIMARY KEY (id, v)', 'INSERT INTO t VALUES (5, 1), (6, 2)', 'DROP id, ADD id int', { PRIMARY: ['id', 'v'] }],
];
// The texts and names that MySQL 8.4.13 gives.
const TWO = 'INSERT INTO t (id) VALUES (1), (2)';
const AS_MYSQL = [
	['id int NOT NULL, a int, b int, UNIQUE KEY k (a, b)', 'INSERT INTO t VALUES (1, 1, 7), (2, 2, 7)', 'DROP a, ADD a int NOT NULL', /1062 Duplicate entry '0-7' for key 'k'/],
	['id int NOT NULL, a varchar(9), UNIQUE KEY k (a)', TWO, 'DROP a, ADD a varchar(9) NOT NULL', /1062 Duplicate entry '' for key 'k'/],
	['id int NOT NULL, a int, UNIQUE KEY k (a)', TWO, 'DROP a, ADD a int DEFAULT 5', /1062 Duplicate entry '5' for key 'k'/],
	['id int NOT NULL, a int, UNIQUE KEY a (a)', TWO, 'DROP KEY a, DROP a, ADD a int UNIQUE', /1235 .*a UNIQUE column, DROP INDEX, and a column drop/],
	['id int NOT NULL, a int, KEY a (a)', TWO, 'DROP KEY a, ADD UNIQUE (a)', { a: ['a'] }],
	// A kept prefix: 1089 when the new column cannot have it.
	['id int NOT NULL, a varchar(50), KEY k (a(20))', TWO, 'DROP a, ADD a varchar(10)', /1089 Incorrect prefix key/],
	['id int NOT NULL, a varchar(50), UNIQUE KEY k (a(20))', TWO, 'DROP a, ADD a varchar(10)', /1089 Incorrect prefix key/],
	['id int NOT NULL, a varchar(50), KEY k (a(20))', TWO, 'DROP a, ADD a int', /1089 Incorrect prefix key/],
	['id int NOT NULL, a varchar(50), KEY k (a(20))', TWO, 'DROP a, ADD a varchar(20)', { k: ['a'] }],
	['id int NOT NULL, a varchar(50), KEY k (a(20))', TWO, 'DROP a, ADD a text', { k: ['a(20)'] }],
	['id int NOT NULL, a varchar(50), KEY k (a)', TWO, 'DROP a, ADD a text', { k: ['a(50)'] }],
	['id int NOT NULL, a varchar(50), KEY k (a(20))', TWO, 'DROP KEY k, DROP a, ADD a int', {}],
	// An expression default under a unique key. MySQL 8.4 answers 1062, or 1674 for uuid().
	['id int NOT NULL, a int, UNIQUE KEY u (a)', 'INSERT INTO t VALUES (1, 1)', 'DROP a, ADD a int DEFAULT (1+1)', { u: ['a'] }],
	['id int NOT NULL, a int, UNIQUE KEY u (id, a)', TWO, 'DROP a, ADD a int DEFAULT (1+1)', { u: ['id', 'a'] }],
];
// [actions]: two rows and an expression default. One write for each statement refuses first; a list is taken back.
const COMPUTED = ['DROP a, ADD a int DEFAULT (1+1)', 'DROP a, ADD a int NOT NULL DEFAULT (1+1)'];
// The forms that number the rows again. They have DROP PRIMARY KEY.
const NUMBERED = [
	'DROP PRIMARY KEY, DROP id, ADD id int NOT NULL AUTO_INCREMENT PRIMARY KEY FIRST',
	'DROP PRIMARY KEY, DROP id, ADD id int NOT NULL AUTO_INCREMENT FIRST, ADD PRIMARY KEY (id)',
];
const REFERRED = [
	'CREATE TABLE p (id int NOT NULL PRIMARY KEY, w int)', 'INSERT INTO p VALUES (1, 1)',
	'CREATE TABLE t (x int, a int, CONSTRAINT f FOREIGN KEY (a) REFERENCES p (id))', 'INSERT INTO t VALUES (1, 1)',
];
for (const mode of ['list', 'plain']) {
	test(`#5311: a column that a statement drops and adds again keeps its keys (${mode})`, { skip, timeout: 300000 }, async () => {
		for (const [actions, keys] of KEPT_KEYS) {
			const o = await checked(mode, READDED);
			ok(await run(mode, o, [`ALTER TABLE t ${actions}`]));
			assert.deepEqual(await keysOfT(mode, o), keys, actions);
			assert.equal(valuesOfT(o, 'id, UserId'), '[[1,3]]', actions);
			// The record is whole: the next ALTER TABLE keeps the keys.
			ok(await run(mode, o, ['ALTER TABLE t ADD z int', "INSERT INTO t (id, a) VALUES (2, 'y')"]));
			assert.deepEqual(await keysOfT(mode, o), keys, actions);
			assert.equal(indexed(o, 't').split(') ').length, Object.keys(keys).length, actions);
		}
	});

	test(`#5311: a key on a column that the table will not have is refused before the first write (${mode})`, { skip, timeout: 300000 }, async () => {
		const o = await checked(mode, READDED);
		const before = whole(o);
		for (const [actions, error] of NOT_THERE) {
			const [a] = await run(mode, o, [`ALTER TABLE t ${actions}`]);
			assert.match(String(a), error, actions);
			assert.deepEqual(whole(o), before, actions);
		}
	});

	test(`#5311: unique and primary keys see the values of the new column (${mode})`, { skip, timeout: 600000 }, async () => {
		for (const [table, rows, actions, want] of NEW_VALUES) {
			const o = await checked(mode, [`CREATE TABLE t (${table})`, rows]);
			const before = whole(o);
			const [a] = await run(mode, o, [`ALTER TABLE t ${actions}`]);
			if (want instanceof RegExp) {
				assert.match(String(a), want, `${table}: ${actions}`);
				assert.deepEqual(whole(o), before, `${table}: ${actions}`);
				continue;
			}
			ok([a]);
			assert.deepEqual(await keysOfT(mode, o), want, `${table}: ${actions}`);
		}
	});

	test(`#5311: error texts, key names and prefixes are as in MySQL (${mode})`, { skip, timeout: 600000 }, async () => {
		for (const [table, rows, actions, want] of AS_MYSQL) {
			const o = await checked(mode, [`CREATE TABLE t (${table})`, rows]);
			const before = whole(o);
			const [a] = await run(mode, o, [`ALTER TABLE t ${actions}`]);
			if (want instanceof RegExp) {
				assert.match(String(a), want, `${table}: ${actions}`);
				assert.deepEqual(whole(o), before, `${table}: ${actions}`);
				continue;
			}
			ok([a]);
			assert.deepEqual(await keysOfT(mode, o), want, `${table}: ${actions}`);
		}
	});

	test(`#5311: an expression default under a kept unique key leaves nothing behind (${mode})`, { skip, timeout: 300000 }, async () => {
		for (const actions of COMPUTED) {
			const o = await checked(mode, ['CREATE TABLE t (id int NOT NULL, a int, UNIQUE KEY u (a))', 'INSERT INTO t VALUES (1, 1), (2, 2)']);
			const before = whole(o);
			const [a] = await run(mode, o, [`ALTER TABLE t ${actions}`]);
			assert.match(String(a), mode === 'plain' ? /1235 .*expression default/ : /1062|UNIQUE constraint/, actions);
			assert.deepEqual(whole(o), before, actions);
		}
	});

	test(`#5311: one row of a primary key that is added again gets 0 (${mode})`, { skip }, async () => {
		const o = await checked(mode, ['CREATE TABLE t (id int NOT NULL, v int, PRIMARY KEY (id))', 'INSERT INTO t VALUES (5, 1)']);
		ok(await run(mode, o, ['ALTER TABLE t DROP id, ADD id int']));
		assert.equal(valuesOfT(o, 'id, v'), '[[0,1]]');
		assert.deepEqual(await keysOfT(mode, o), { PRIMARY: ['id'] });
		const [a] = await run(mode, o, ['INSERT INTO t (id, v) VALUES (NULL, 2)']);
		assert.ok(!Array.isArray(a), 'the column is NOT NULL');
	});

	test(`#5311: DROP PRIMARY KEY with a column that numbers the rows again (${mode})`, { skip, timeout: 600000 }, async () => {
		for (const actions of NUMBERED) {
			for (const count of [0, 1, 3]) {
				const rows = [1, 2, 3].slice(0, count).map((n) => `INSERT INTO t (v) VALUES (${n * 10})`);
				const o = await checked(mode, ['CREATE TABLE t (id int NOT NULL AUTO_INCREMENT, v int, PRIMARY KEY (id))', ...rows]);
				ok(await run(mode, o, [`ALTER TABLE t ${actions}`, 'INSERT INTO t (v) VALUES (99)']));
				assert.deepEqual(await keysOfT(mode, o), { PRIMARY: ['id'] }, `${count}: ${actions}`);
				const ids = o.d.prepare('SELECT id FROM t').all().map((r) => r.id);
				assert.equal(new Set(ids).size, count + 1, `${count}: ${actions}`);
			}
		}
	});

	test(`#5311: a column of a foreign key cannot be dropped and added again (${mode})`, { skip, timeout: 300000 }, async () => {
		const o = await checked(mode, REFERRED);
		const before = whole(o);
		for (const checks of [1, 0]) {
			for (const [statement, error] of [['ALTER TABLE t DROP a, ADD a int', /1828 /], ['ALTER TABLE p DROP id, ADD id int', /1829 /]]) {
				const [, a] = await run(mode, o, [`SET FOREIGN_KEY_CHECKS = ${checks}`, statement]);
				assert.match(String(a), error, `${checks}: ${statement}`);
				assert.deepEqual(whole(o), before, `${checks}: ${statement}`);
			}
		}
		const keys = await keysOfT(mode, o);
		ok(await run(mode, o, ['ALTER TABLE t DROP FOREIGN KEY f, DROP a, ADD a int']));
		assert.equal(held(o), '');
		assert.deepEqual(await keysOfT(mode, o), keys);
	});
}

// A column of the final primary key is NOT NULL, also for the unique keys that use it.
const IN_PK = (type, more) => `id int NOT NULL, a ${type} NOT NULL, ${more}`;
const PAIR = 'INSERT INTO t VALUES (1, 1), (2, 2)';
const FINAL_KEY = [
	['id int NOT NULL, a int NOT NULL, b int NOT NULL, PRIMARY KEY (id, a), UNIQUE KEY k (b, a)', 'INSERT INTO t VALUES (1, 1, 1), (2, 2, 1)', 'DROP a, ADD a int', /1062 Duplicate entry '1-0' for key 'k'/],
	[IN_PK('int', 'PRIMARY KEY (id, a), UNIQUE KEY k (a)'), PAIR, 'DROP a, ADD a int', /1062 Duplicate entry '0' for key 'k'/],
	[IN_PK('varchar(20)', 'PRIMARY KEY (id, a), UNIQUE KEY k (a)'), PAIR, 'DROP a, ADD a varchar(20)', /1062 Duplicate entry '' for key 'k'/],
	['a int NOT NULL, v int NOT NULL, PRIMARY KEY (a, v)', PAIR, 'DROP a, ADD a int UNIQUE', /1062 Duplicate entry '0' for key 'a'/],
	['a int NOT NULL, v int NOT NULL, PRIMARY KEY (a, v)', PAIR, 'DROP a, ADD a int, ADD UNIQUE z (a)', /1062 Duplicate entry '0' for key 'z'/],
	['id int NOT NULL, a int, UNIQUE KEY k (a)', PAIR, 'DROP a, ADD a int, ADD PRIMARY KEY (id, a)', /1062 Duplicate entry '0' for key 'k'/],
	['b int NOT NULL, a int NOT NULL, PRIMARY KEY (a), UNIQUE KEY k (a)', PAIR, 'DROP PRIMARY KEY, DROP a, ADD a int, ADD PRIMARY KEY (b, a)', /1062 Duplicate entry '0' for key 'k'/],
	// An old fault of main: the new column x is no column of the statement's DROP, so the text has no value.
	['id int NOT NULL, PRIMARY KEY (id)', 'INSERT INTO t VALUES (1), (2)', 'ADD x int, DROP PRIMARY KEY, ADD PRIMARY KEY (id, x), ADD UNIQUE KEY u (x)', /1062 Duplicate entry '' for key 'u'/],
	[IN_PK('int', 'PRIMARY KEY (id, a), UNIQUE KEY k (a)'), 'INSERT INTO t VALUES (1, 1)', 'DROP a, ADD a int', { k: ['a'], PRIMARY: ['id', 'a'] }],
	[IN_PK('int', 'PRIMARY KEY (id, a), UNIQUE KEY k (a)'), PAIR, 'DROP PRIMARY KEY, DROP a, ADD a int', { k: ['a'] }],
];
for (const mode of ['list', 'plain']) {
	test(`#5311: a unique key sees a column of the final primary key as NOT NULL (${mode})`, { skip, timeout: 600000 }, async () => {
		for (const [table, rows, actions, want] of FINAL_KEY) {
			const o = await checked(mode, [`CREATE TABLE t (${table})`, rows]);
			const before = whole(o);
			const [a] = await run(mode, o, [`ALTER TABLE t ${actions}`]);
			if (want instanceof RegExp) {
				assert.match(String(a), want, `${table}: ${actions}`);
				assert.deepEqual(whole(o), before, `${table}: ${actions}`);
				continue;
			}
			ok([a]);
			assert.deepEqual(await keysOfT(mode, o), want, `${table}: ${actions}`);
		}
	});
}

// [primary key, rows, default, true when one write for each statement refuses it with 1235]
const KEPT_PRIMARY = [
	['a', '(1, 10), (2, 20)', '(1+1)', true],
	['a, v', '(1, 10), (2, 10)', '(1+1)', true],
	['a', '(1, 10)', '(NULL)', true],
	['a, v', '(1, 10), (2, 20)', '(NULL)', true],
	['a', '', '(1+1)', false],
	['a', '', '(NULL)', false],
	['a', '(1, 10)', '(1+1)', false],
	['a, v', '(1, 10), (2, 20)', '(1+1)', false],
];
for (const mode of ['list', 'plain']) {
	test(`#5311: an expression default in the kept primary key leaves nothing behind (${mode})`, { skip, timeout: 600000 }, async () => {
		for (const [key, rows, value, refused] of KEPT_PRIMARY) {
			const what = `PRIMARY KEY (${key}), rows ${rows}, DEFAULT ${value}`;
			const o = await checked(mode, [`CREATE TABLE t (a int NOT NULL, v int NOT NULL, PRIMARY KEY (${key}))`, ...(rows ? [`INSERT INTO t VALUES ${rows}`] : [])]);
			const before = whole(o);
			const [a] = await run(mode, o, [`ALTER TABLE t DROP a, ADD a int DEFAULT ${value}`]);
			if (refused) {
				assert.ok(!Array.isArray(a), what);
				if (mode === 'plain') assert.match(String(a), /1235 .*expression default/, what);
				assert.deepEqual(whole(o), before, what);
			} else {
				ok([a]);
			}
			ok(await run(mode, o, ['INSERT INTO t (a, v) VALUES (77, 77)']));
		}
	});
}

// The native mode keeps nothing from one run() to the next, so each case is one run.
test('#5311 native: the final primary key and the kept one are checked too', { skip, timeout: 600000 }, async () => {
	const all = 'SELECT * FROM t';
	const index = 'SHOW INDEX FROM t';
	const cases = [
		...FINAL_KEY.map(([table, rows, actions, want]) => [table, rows, actions, want]),
		...KEPT_PRIMARY.map(([key, rows, value, refused]) => [`a int NOT NULL, v int NOT NULL, PRIMARY KEY (${key})`, rows && `INSERT INTO t VALUES ${rows}`, `DROP a, ADD a int DEFAULT ${value}`, refused ? false : null]),
	];
	for (const [table, rows, actions, want] of cases) {
		const what = `${table}: ${rows}: ${actions}`;
		const [, , held, indexes, answer, after, kept] = await run('native', openObject(false), [`CREATE TABLE t (${table})`, rows || all, all, index, `ALTER TABLE t ${actions}`, all, index]);
		if (want === false || want instanceof RegExp) {
			assert.ok(!Array.isArray(answer), what);
			if (want) assert.match(String(answer), want, what);
			assert.deepEqual([after, kept], [held, indexes], what);
		} else {
			ok([answer, after, kept]);
		}
	}
});

test('#5311 native: keys stay on a column that is added again, and 1072 comes before the first write', { skip, timeout: 300000 }, async () => {
	const show = 'SHOW INDEX FROM t';
	const answers = await run('native', openObject(false), [...READDED, 'ALTER TABLE t DROP a, ADD a varchar(20)', show, 'ALTER TABLE t ADD KEY (id), DROP COLUMN id', show]);
	const [, , added, kept, refused, after] = answers;
	ok([added, kept, after]);
	assert.deepEqual(kept.map((r) => `${Object.values(r)[2]}.${Object.values(r)[4]}`).sort(), ['k0.a', 'k1.a', 'k1.id']);
	assert.match(String(refused), /1072 /);
	assert.deepEqual(after, kept);
});
