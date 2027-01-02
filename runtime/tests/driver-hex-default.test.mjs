// node --test runtime/tests/driver-hex-default.test.mjs  (pagefeather#5292; needs the driver checkout build.sh fetches)
// A hex or bit literal as a column DEFAULT. A copy of the pinned driver gets every driver patch that build.sh applies,
// and driver-rebuild-list.php runs the statements on D1_PDO over node:sqlite, as in driver-not-null.test.mjs. The
// expected records and values are those of MySQL 8.4.13, measured on a server.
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
	assert.ok(patches.includes('patch-hex-default.py'), 'the build applies the patch');
	work = mkdtempSync(join(tmpdir(), 'hex-default-'));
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

const MODES = ['bunny', 'd1', 'list'];
const record = (column) => `SELECT COLUMN_DEFAULT FROM information_schema.columns WHERE table_name = 'z' AND column_name = '${column}'`;

// [column type, the DEFAULT, the record, the value that an INSERT without the column writes]
const CREATE = [
	['varchar(9)', '0x6162', 'ab', 'ab'],
	['varchar(9)', "x'6162'", 'ab', 'ab'],
	['varchar(9)', "X'6162'", 'ab', 'ab'],
	['varchar(9)', "b'0110000101100010'", 'ab', 'ab'],
	['varchar(9)', '0b0110000101100010', 'ab', 'ab'],
	['varchar(9)', "x''", '', ''],
	['varchar(9)', "b''", '', ''],
	['varchar(9)', '0x162', '\x01b', '\x01b'],
	['varchar(9)', '0x612020', 'a  ', 'a  '],
	['varchar(9)', '0x27', "'", "'"],
	['varchar(9)', '0x5C', '\\', '\\'],
	['varchar(9)', '0xC3A9', '\u00e9', '\u00e9'],
	['varchar(9)', '0xF09F9880', '\u{1F600}', '\u{1F600}'],
	['varchar(9)', '0x313233', '123', '123'],
	['char(3)', '0x612020', 'a', 'a'],
	['varchar(9) CHARACTER SET latin1', '0x6162', 'ab', 'ab'],
	["enum('ab','cd')", '0x6364', 'cd', 'cd'],
	["set('ab','cd')", '0x6162', 'ab', 'ab'],
	['tinyint', '0x41', '65', '65'],
	['tinyint', "b'101'", '5', '5'],
	['tinyint', '0x00', '0', '0'],
	['tinyint unsigned', '0xFF', '255', '255'],
	['int', '0x100', '256', '256'],
	['bigint', '0x1FFFFFFFFFFFFF', '9007199254740991', '9007199254740991'],
	['bit(1)', '0x01', "b'1'", '1'],
	['bit(4)', "x'0F'", "b'1111'", '15'],
	['bit(4)', '0x0000000F', "b'1111'", '15'],
	['bit(64)', "b'10000'", "b'10000'", '16'],
	['binary(3)', '0x414243', '0x414243', 'ABC'],
	['varbinary(3)', "b'01000001'", '0x41', 'A'],
];

// The record and the value are those of the same number in base 10.
const AS_NUMBER = [['decimal(6,2)', '0x41', '65'], ['double', '0x100', '256'], ['float', "b'101'", '5']];

// A DEFAULT that MySQL 8.4 refuses, and a NUL byte on a character column, which the SQLite table cannot hold. Each is
// recorded as its text, as before, so that a file that loads still loads.
const AS_BEFORE = [
	['varchar(9)', '0xE9', '0xE9'],
	['varchar(9)', '0x00', '0x00'],
	['char(3)', '0x610062', '0x610062'],
	['int', "x''", "x''"],
	['int', '0x010000000000000000', '0x010000000000000000'],
];

for (const mode of MODES) {
	test(`CREATE TABLE records and writes the value of the literal (${mode})`, { skip }, async () => {
		for (const [type, literal, recorded, written] of CREATE) {
			const r = await run(openObject(mode), [`CREATE TABLE z (id int NOT NULL, c ${type} DEFAULT ${literal}, PRIMARY KEY (id))`, record('c'), 'INSERT INTO z (id) VALUES (1)', 'SELECT c FROM z']);
			assert.deepEqual([r[1], r[3]], [[[recorded]], [[written]]], `${type} DEFAULT ${literal}: ${JSON.stringify(r)}`);
		}
	});
}

test('a decimal or floating column takes the number', { skip }, async () => {
	for (const [type, literal, number] of AS_NUMBER) {
		const both = [];
		for (const value of [literal, number]) {
			const r = await run(openObject('bunny'), [`CREATE TABLE z (id int NOT NULL, c ${type} DEFAULT ${value}, PRIMARY KEY (id))`, record('c'), 'INSERT INTO z (id) VALUES (1)', 'SELECT c FROM z']);
			both.push([r[1], r[3]]);
		}
		assert.deepEqual(both[0], both[1], `${type} DEFAULT ${literal}`);
		assert.deepEqual(both[0][0], [[number]], `${type} DEFAULT ${literal}`);
	}
});

test('a literal that MySQL refuses is recorded as before', { skip }, async () => {
	for (const [type, literal, recorded] of AS_BEFORE) {
		const r = await run(openObject('bunny'), [`CREATE TABLE z (id int NOT NULL, c ${type} DEFAULT ${literal}, PRIMARY KEY (id))`, record('c')]);
		assert.deepEqual(r[1], [[recorded]], `${type} DEFAULT ${literal}: ${JSON.stringify(r)}`);
	}
});

// hexdec() and decbin() lose bits past PHP_INT_MAX, which is 2^31 - 1 where PHP has 32 bit integers.
test('a long bit default keeps all its bits in the record', { skip }, async () => {
	const r = await run(openObject('bunny'), ['CREATE TABLE z (c bit(64) DEFAULT 0x7FFFFFFFFFFFFFFF)', record('c')]);
	assert.deepEqual(r[1], [[`b'${'1'.repeat(63)}'`]]);
});

test('SHOW CREATE TABLE shows the value', { skip }, async () => {
	const r = await run(openObject('bunny'), ["CREATE TABLE z (a varchar(9) DEFAULT 0x6162, b int DEFAULT 0x41, c bit(8) DEFAULT 0x41, d varchar(9) DEFAULT 0x27)", 'SHOW CREATE TABLE z']);
	const text = JSON.stringify(r[1]);
	for (const part of ["`a` varchar(9) DEFAULT 'ab'", "`b` int DEFAULT '65'", "`c` bit(8) DEFAULT b'1000001'", "`d` varchar(9) DEFAULT ''''"]) {
		assert.ok(text.includes(part), `${part} in ${text}`);
	}
});

for (const mode of MODES) {
	test(`ALTER TABLE: ADD, MODIFY, CHANGE and SET DEFAULT (${mode})`, { skip }, async () => {
		const r = await run(openObject(mode), [
			'CREATE TABLE z (id int NOT NULL, a varchar(9), b int, PRIMARY KEY (id))',
			"INSERT INTO z VALUES (1, 'q', 1)",
			'ALTER TABLE z ADD COLUMN c varchar(9) NOT NULL DEFAULT 0x6162',
			"ALTER TABLE z MODIFY a varchar(9) DEFAULT x'6364'",
			"ALTER TABLE z CHANGE b d int DEFAULT b'11'",
			'INSERT INTO z (id) VALUES (2)',
			'ALTER TABLE z ALTER a SET DEFAULT 0x6566, ALTER d SET DEFAULT 0x07',
			'INSERT INTO z (id) VALUES (3)',
			'SELECT id, a, d, c FROM z ORDER BY id',
			record('a'),
			record('d'),
		]);
		assert.deepEqual(r.slice(8), [[['1', 'q', '1', 'ab'], ['2', 'cd', '3', 'ab'], ['3', 'ef', '7', 'ab']], [['ef']], [['7']]], JSON.stringify(r));
	});

	test(`a new column with a hex default that a foreign key checks (${mode})`, { skip }, async () => {
		const r = await run(openObject(mode), [
			'CREATE TABLE p (k varchar(9) NOT NULL, PRIMARY KEY (k))',
			"INSERT INTO p VALUES ('ab')",
			'CREATE TABLE z (id int NOT NULL, PRIMARY KEY (id))',
			'INSERT INTO z VALUES (1)',
			'ALTER TABLE z ADD COLUMN q varchar(9) NOT NULL DEFAULT 0x6162, ADD FOREIGN KEY (q) REFERENCES p (k)',
			'SELECT id, q FROM z',
		]);
		assert.deepEqual(r[5], [['1', 'ab']], JSON.stringify(r));
	});
}

// SQLite holds no integer of 2^63 or more, and ADD COLUMN writes the default into each row after the record.
const PAST_BIGINT = [
	'c bit(64) DEFAULT 0x8000000000000000',
	"c bit(64) DEFAULT x'FFFFFFFFFFFFFFFF'",
	'c bit(64) NOT NULL DEFAULT 0xFFFFFFFFFFFFFFFF',
	`c bit(64) DEFAULT b'${'1'.repeat(64)}'`,
	'c bit(8) DEFAULT 0x010000000000000000',
	'c bit(1) DEFAULT 0xFFFFFFFFFFFFFFFF',
	'c bigint unsigned DEFAULT 0x8000000000000000',
	'c bigint unsigned DEFAULT 0xFFFFFFFFFFFFFFFF',
	'c bigint unsigned DEFAULT 9223372036854775808',
	"c bigint unsigned DEFAULT '18446744073709551615'",
	'c int DEFAULT 0xFFFFFFFFFFFFFFFF',
	'c bigint unsigned DEFAULT _utf8mb4 0xFFFFFFFFFFFFFFFF',
	// Forms of a number in base 10 that the SQLite table reads as a floating number.
	'c bigint unsigned DEFAULT 1e19',
	"c bigint unsigned DEFAULT '1.0e+19'",
	'c bigint unsigned DEFAULT .95e19',
	'c bigint unsigned DEFAULT 92233720368547758080e-1',
	"c bigint unsigned DEFAULT ' 9223372036854775808 '",
	"c bigint unsigned DEFAULT '\t9223372036854775808'",
	'c bigint DEFAULT 9223372036854775807.5',
	'c bigint unsigned DEFAULT ((9223372036854775808))',
	'c bigint unsigned DEFAULT (1e19)',
	"c bigint unsigned DEFAULT ('9223372036854775808')",
	// A BIT column casts these to 2^63-1.
	'c bit(64) DEFAULT 9223372036854775808',
	'c bit(64) DEFAULT 18446744073709551615',
];
const ADDS = [
	...PAST_BIGINT.map((column) => `ALTER TABLE z ADD COLUMN ${column}`),
	'ALTER TABLE z ADD (e int, c bigint unsigned DEFAULT 0xFFFFFFFFFFFFFFFF)',
	'ALTER TABLE z ADD COLUMN e int, ADD c bit(64) DEFAULT 0x8000000000000000',
];

// Each table of the database: its SQL and its rows.
function dump(d) {
	const tables = d.prepare("SELECT name, sql FROM sqlite_master WHERE type IN ('table', 'index', 'trigger') ORDER BY name").all();
	return tables.map(({ name, sql }) => [name, sql, /^CREATE TABLE/i.test(sql ?? '') ? JSON.stringify(d.prepare(`SELECT * FROM "${name}"`).all(), (k, v) => (typeof v === 'bigint' ? String(v) : v)) : null]);
}

for (const mode of MODES) {
	test(`ADD COLUMN over rows refuses a default of 2^63 or more before the first write (${mode})`, { skip }, async () => {
		for (const add of ADDS) {
			const o = openObject(mode);
			await run(o, ['CREATE TABLE z (id int NOT NULL, PRIMARY KEY (id))', 'INSERT INTO z VALUES (1)']);
			const before = dump(o.d);
			const [error] = await run(o, [add]);
			assert.match(String(error), /1235 .*2\^63 or more for the new column 'c'/, add);
			assert.deepEqual(dump(o.d), before, add);
			const r = await run(o, ['ALTER TABLE z ADD COLUMN ok int DEFAULT 1', 'SELECT id, ok FROM z']);
			assert.deepEqual(r[1], [['1', '1']], `${add}: ${JSON.stringify(r)}`);
		}
	});

	test(`a default below 2^63, and an ADD to an empty table, are accepted (${mode})`, { skip }, async () => {
		const r = await run(openObject(mode), [
			'CREATE TABLE z (id int NOT NULL, PRIMARY KEY (id))',
			'ALTER TABLE z ADD COLUMN e bigint unsigned DEFAULT 0xFFFFFFFFFFFFFFFF',
			'INSERT INTO z (id, e) VALUES (1, NULL)',
			'ALTER TABLE z ADD COLUMN c bit(64) DEFAULT 0x7FFFFFFFFFFFFFFF, ADD d bigint unsigned DEFAULT 9223372036854775807',
			'SELECT column_name FROM information_schema.columns WHERE table_name = \'z\' ORDER BY ordinal_position',
		]);
		assert.deepEqual(r[4], [['id'], ['e'], ['c'], ['d']], JSON.stringify(r));
	});
}

// An expression that only starts with a long literal is not a number of 2^63 or more.
test('ADD COLUMN takes an expression that starts with a long literal', { skip }, async () => {
	for (const column of [
		'c int DEFAULT (0x616263646566676869 IS NULL)',
		"c int DEFAULT (x'616263646566676869' LIKE 'abc%')",
		'c int DEFAULT (0xFFFFFFFFFFFFFFFF % 5)',
	]) {
		const r = await run(openObject('list'), ['CREATE TABLE z (id int NOT NULL, PRIMARY KEY (id))', 'INSERT INTO z VALUES (1)', `ALTER TABLE z ADD COLUMN ${column}`, 'SELECT count(c) FROM z']);
		assert.deepEqual(r[3], [['1']], `${column}: ${JSON.stringify(r)}`);
	}
});

test('an ADD that the early check cannot read gives the error of the statement', { skip }, async () => {
	const [error] = await run(openObject('bunny'), ['ALTER TABLE nope ADD c bit DEFAULT -1']);
	assert.match(String(error), /1146|doesn't exist|no such table/);
});

test('a bit or char column reads the bytes of a literal with an introducer', { skip }, async () => {
	for (const [type, recorded] of [['bit(16)', "b'11000100110010'"], ['char(3)', '12']]) {
		const r = await run(openObject('bunny'), [`CREATE TABLE z (c ${type} DEFAULT _utf8mb4 0x3132)`, record('c')]);
		assert.deepEqual(r[1], [[recorded]], `${type}: ${JSON.stringify(r)}`);
	}
});

test('a number column keeps a literal with a character set introducer as before', { skip }, async () => {
	for (const type of ['int', 'decimal(6,2)', 'double']) {
		const r = await run(openObject('bunny'), [`CREATE TABLE z (id int NOT NULL, c ${type} DEFAULT _utf8mb4 0x3132, PRIMARY KEY (id))`, record('c'), 'INSERT INTO z (id) VALUES (1)', 'SELECT count(*) FROM z']);
		assert.deepEqual([r[1], r[3]], [[['0x3132']], [['0']]], `${type}: ${JSON.stringify(r)}`);
		assert.equal(typeof r[2], 'string', `${type}: the INSERT is refused`);
	}
});
