// node --test runtime/tests/driver-plan.test.mjs  (pagefeather#5264; needs the driver checkout build.sh fetches).
// A copy of the pinned driver gets every patch of build.sh, in its order. driver-rebuild-list.php runs it on D1_PDO; this
// process answers each message with index/php-message.mjs on a D1 binding made of node:sqlite: each statement commits
// alone, a batch is one transaction, and foreign keys stay on.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createDbState, createFaultState } from '../index/db-bridge.mjs';
import { routePhpMessage } from '../index/php-message.mjs';
import { connectBunnyHttpSql } from '../deno/http-sql.mjs';
import { sqlBatchDefine } from '../sql-batch-wiring.mjs';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const plugin = here('../build/cache/sqlite-database-integration/packages/plugin-sqlite-database-integration');
const skip = existsSync(plugin) ? false : 'no driver checkout (run build.sh)';
if (skip && process.env.REQUIRE_REAL_DRIVER === '1') throw new Error('not there: ' + plugin);

let work;
let driver;
before(() => {
	if (skip) return;
	work = mkdtempSync(join(tmpdir(), 'plan-'));
	driver = join(work, 'driver');
	mkdirSync(driver);
	assert.equal(spawnSync('cp', ['-RL', plugin + '/.', driver]).status, 0, 'cp -RL'); // as build.sh: wp-includes/database is a link
	const patches = [...readFileSync(here('../build.sh'), 'utf8').matchAll(/^python3 php\/(patch-[a-z0-9-]+\.py) "\$wp\/wp-content\/plugins\/sqlite-database-integration\/([^"]+)"$/gm)];
	assert.ok(patches.some(([, name]) => name === 'patch-plan.py'), 'build.sh applies patch-plan.py');
	for (const [, name, file] of patches) {
		const run = spawnSync('python3', ['-I', here('../php/' + name), join(driver, file)], { encoding: 'utf8' });
		assert.equal(run.status, 0, name + ': ' + run.stderr);
	}
});
after(() => { if (work) rmSync(work, { recursive: true, force: true }); });

test('JS_SQL_BATCH is defined for a D1 binding only: not for Bunny, Deno, the object or an external MySQL', () => {
	const d1 = { batch() {} };
	assert.equal(sqlBatchDefine({ DB: d1 }, false), "define('JS_SQL_BATCH', true);");
	const bunny = connectBunnyHttpSql('https://x.lite.bunnydb.net/v2/pipeline', () => {}, { token: 't' });
	for (const env of [{ DB: bunny }, {}, { DB: d1, DB_IN_DO: 'on' }]) assert.equal(sqlBatchDefine(env, false), '', JSON.stringify(Object.keys(env)));
	assert.equal(sqlBatchDefine({ DB: d1 }, true), '');
	// Deno writes its own wp-runtime.php, and boot.mjs asks the function above.
	assert.doesNotMatch(readFileSync(here('../deno/serve.mjs'), 'utf8'), /JS_SQL_BATCH/);
	assert.match(readFileSync(here('../index/boot.mjs'), 'utf8'), /sqlBatchDefine\(ctx\.env, Boolean\(ctx\.dbHandler\)\)/);
});

// The D1 binding. o.onBatch(at, sql) runs before statement number `at` of a batch and may throw; o.before() before a batch.
function openD1(file) {
	const d = new DatabaseSync(file, { limits: { sqlLength: 100000 } });
	const o = { d, file, onBatch: null, before: null, batches: [], alone: [] };
	const run = (sql, params) => {
		if (/^\s*PRAGMA\s+foreign_keys\s*=/i.test(sql)) return { columns: [], rows: [], changes: 0, last: 0 }; // D1 does not take it
		const st = d.prepare(sql);
		const values = params.map((v) => (v instanceof ArrayBuffer ? new Uint8Array(v) : v));
		const columns = st.columns().map((c) => c.name);
		if (columns.length) { st.setReturnArrays(true); return { columns, rows: st.all(...values), changes: 0, last: 0 }; }
		const r = st.run(...values);
		return { columns, rows: [], changes: Number(r.changes), last: Number(r.lastInsertRowid) };
	};
	o.DB = {
		prepare: (sql) => ({
			bind: (...params) => ({
				sql,
				params,
				async raw() { o.alone.push(sql); const r = run(sql, params); return [r.columns, ...r.rows]; },
				async run() { o.alone.push(sql); const r = run(sql, params); return { meta: { changes: r.changes, last_row_id: r.last } }; },
			}),
		}),
		async batch(statements) {
			if (o.before) o.before(statements);
			o.batches.push(statements.map((s) => s.sql));
			d.exec('BEGIN');
			try {
				statements.forEach((s, at) => { if (o.onBatch) o.onBatch(at, s.sql); run(s.sql, s.params); });
				d.exec('COMMIT');
			} catch (e) {
				d.exec('ROLLBACK');
				throw e;
			}
		},
	};
	o.close = () => d.close();
	return o;
}

// One PHP run. mode 'batch' or 'plain'. stopAt: PHP dies before message number stopAt reaches the database.
// onMessage(number, text) runs before each message reaches the database, as another request would.
async function run(o, statements, { mode = 'batch', stopAt = 0, onMessage = null, send = null } = {}) {
	const state = { runEpoch: 0, dbState: createDbState(), undo: () => null, fault: createFaultState(), stats: { calls: 0, ms: 0, log: [], rowsRead: 0, rowsWritten: 0, dbTables: {} }, ENV: { DB: o.DB }, phpLock: { progress() {} }, mailState: {}, noteFailure(f) { noted.push(f); } };
	const noted = [];
	const php = spawn('php', [here('./driver-rebuild-list.php'), driver, mode, JSON.stringify(statements), ''], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, PF_TEST_ERROR_INFO: '1' } });
	let err = '';
	const complaints = [];
	php.stderr.on('data', (c) => { err += c; });
	php.stdin.on('error', () => {});
	const closed = new Promise((resolve) => php.on('close', resolve));
	const results = [];
	let ready = false;
	let count = 0;
	let stopped = false;
	for await (const line of createInterface({ input: php.stdout })) {
		if (line === '@ready') ready = true;
		else if (line.startsWith('@result ')) results.push(JSON.parse(line.slice(8)));
		else if (line.startsWith('@call ')) {
			if (ready && ++count === stopAt) { stopped = true; php.kill('SIGKILL'); break; }
			if (ready && onMessage) await onMessage(count, line);
			const reply = send ? await send(line.slice(6)) : await routePhpMessage(state, line.slice(6), 0);
			php.stdin.write(reply.replace(/\n/g, ' ') + '\n');
		} else {
			err += line + '\n';
			if (/(Warning|Notice|Deprecated): /.test(line)) complaints.push(line);
		}
	}
	const status = await closed;
	assert.deepEqual(complaints, [], 'PHP said nothing');
	if (!stopped) assert.equal(status, 0, err);
	return { results, count, noted, log: state.stats.log };
}

const q = (name) => '"' + String(name).replace(/"/g, '""') + '"';
// The whole database: every schema object and every row with its rowid.
const dump = (o) => {
	const schema = o.d.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name').all();
	const rows = {};
	for (const t of schema.filter((s) => s.type === 'table')) rows[t.name] = o.d.prepare(`SELECT rowid AS "#rowid", * FROM ${q(t.name)}`).all().map((r) => JSON.stringify(r)).sort();
	return { schema: schema.map((s) => JSON.stringify(s).replace(/(_wp_sqlite_tmp_[a-z_]*?)[0-9a-f]{13}/g, '$1X')), rows };
};

const SETUP = [
	"CREATE TABLE t (id bigint unsigned NOT NULL AUTO_INCREMENT, v varchar(40) NOT NULL DEFAULT '', n int, e text, PRIMARY KEY (id), KEY kv (v), CONSTRAINT tc CHECK (id > 0)) COMMENT='first'",
	"INSERT INTO t (v, n, e) VALUES ('a', 1, 'x'), ('b', 2, 'y'), ('gone', 3, 'z')",
	"DELETE FROM t WHERE v = 'gone'",
	'CREATE TABLE p (id int PRIMARY KEY, v text)',
	"INSERT INTO p VALUES (1, 'one')",
	'CREATE TABLE c (id int PRIMARY KEY, pid int, CONSTRAINT cp FOREIGN KEY (pid) REFERENCES p (id))',
	'INSERT INTO c VALUES (1, 1)',
];
const ALTERS = [
	'ALTER TABLE t ADD COLUMN w int, DROP COLUMN e',
	'ALTER TABLE t CHANGE n m bigint',
	'ALTER TABLE t RENAME COLUMN n TO n2',
	'ALTER TABLE t ADD KEY kn (n), ADD UNIQUE KEY ue (v)',
	'ALTER TABLE t DROP KEY kv',
	"ALTER TABLE t ADD COLUMN w int DEFAULT 4, AUTO_INCREMENT = 50, COMMENT = 'second'",
	"ALTER TABLE t MODIFY v varchar(80) NOT NULL DEFAULT '-' COMMENT 'c'",
	'ALTER TABLE t ADD CONSTRAINT more CHECK (n > 0), DROP CONSTRAINT tc',
	'ALTER TABLE c ADD COLUMN y int, DROP FOREIGN KEY cp',
	'ALTER TABLE t CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_bin',
	'ALTER TABLE t DISABLE KEYS, ADD COLUMN w int',
	// Refused while the record is written, and by the rows.
	'ALTER TABLE t ADD KEY k1 (id), ADD KEY k2 (missing)',
	'ALTER TABLE t ADD COLUMN v int',
	'ALTER TABLE t ADD UNIQUE KEY same (e), ADD COLUMN v int',
];

const seeds = new Map();
let files = 0;
async function site(extra = []) {
	const key = JSON.stringify(extra);
	if (!seeds.has(key)) {
		const file = join(work, `seed${++files}.db`);
		const o = openD1(file);
		const r = await run(o, [...SETUP, ...extra], { mode: 'plain' });
		assert.deepEqual(r.results.filter((x) => !x.ok), [], 'the setup');
		o.close();
		seeds.set(key, file);
	}
	const file = join(work, `site${++files}.db`);
	copyFileSync(seeds.get(key), file);
	return openD1(file);
}

test('an ALTER TABLE in one batch leaves the database and the answer that the statements one by one leave', { skip }, async () => {
	for (const sql of ALTERS) {
		const one = await site();
		const plain = await run(one, [sql], { mode: 'plain' });
		const two = await site();
		const old = dump(two);
		const batch = await run(two, [sql]);
		assert.deepEqual(batch.results, plain.results, sql);
		// A refusal leaves the database as it was.
		assert.deepEqual(dump(two), batch.results[0].ok ? dump(one) : old, sql);
		const writes = two.alone.filter((s) => !/^\s*(SELECT|PRAGMA)\b/i.test(s));
		assert.deepEqual(writes, [], sql + ': no write outside the batch');
		assert.equal(two.batches.length, batch.results[0].ok ? 1 : two.batches.length, sql);
		console.log(`# queries plain ${plain.count} batch ${batch.count} (${batch.results[0].ok ? 'ok' : 'refused'}) ${sql}`);
		one.close();
		two.close();
	}
});

test('a batch that fails at any statement leaves the database as it was', { skip }, async () => {
	for (const sql of [ALTERS[0], ALTERS[5]]) {
		const first = await site();
		await run(first, [sql]);
		const length = first.batches[0].length;
		first.close();
		for (let fail = 0; fail < length; fail++) {
			const o = await site();
			const old = dump(o);
			o.onBatch = (at) => { if (at === fail) throw new Error('made to fail'); };
			const r = await run(o, [sql]);
			assert.equal(r.results[0].ok, false, `statement ${fail} of ${sql}`);
			assert.match(r.results[0].error, /made to fail/);
			assert.deepEqual(dump(o), old, `statement ${fail} of ${sql}`);
			o.close();
		}
	}
});

test('a request that stops at any message leaves the database as before or as after', { skip }, async () => {
	for (const sql of [ALTERS[0], ALTERS[5]]) {
		const whole = await site();
		const old = dump(whole);
		const { count } = await run(whole, [sql]);
		const done = dump(whole);
		assert.notDeepEqual(done, old);
		whole.close();
		for (let stopAt = 1; stopAt <= count; stopAt++) {
			const o = await site();
			await run(o, [sql], { stopAt });
			const now = dump(o);
			assert.deepEqual(now, JSON.stringify(now) === JSON.stringify(done) ? done : old, `stop at ${stopAt} of ${sql}`);
			o.close();
		}
	}
});

test('a row that another request adds before the batch stays', { skip }, async () => {
	const o = await site();
	o.before = () => o.d.exec("INSERT INTO t (v, n, e) VALUES ('late', 9, 'l')");
	const r = await run(o, [ALTERS[0]]);
	assert.deepEqual(r.results, [{ ok: true, rows: [] }]);
	assert.equal(o.d.prepare("SELECT count(*) AS n FROM t WHERE v = 'late'").get().n, 1);
	o.close();
});

test('a table or a record that another request changed stops the batch with error 1213', { skip }, async () => {
	const changes = [
		'ALTER TABLE t ADD COLUMN other int',
		'CREATE INDEX other ON t (n)',
		"UPDATE _wp_sqlite_mysql_information_schema_columns SET column_comment = 'later' WHERE table_name = 't' AND column_name = 'n'",
		"UPDATE _wp_sqlite_mysql_information_schema_tables SET table_comment = 'later' WHERE table_name = 't'",
	];
	for (const change of changes) {
		const o = await site();
		let changed;
		o.before = () => { o.d.exec(change); changed = dump(o); };
		const r = await run(o, [ALTERS[0]]);
		assert.equal(r.results[0].ok, false, change);
		assert.deepEqual(r.results[0].info, ['40001', ['40001', 1213, 'Deadlock found when trying to get lock; try restarting transaction']], change);
		assert.deepEqual(dump(o), changed, change);
		o.close();
	}
});

test('a statement over the limits of D1 is refused before anything is sent', { skip }, async () => {
	// Two long defaults make a CREATE TABLE just under 90,000 bytes. The column that the change adds makes it longer.
	const long = 'x'.repeat(44600);
	const extra = [`CREATE TABLE big (id int PRIMARY KEY, a varchar(50000) DEFAULT '${long}', b varchar(50000) DEFAULT '${long}')`];
	const o = await site(extra);
	const old = dump(o);
	const r = await run(o, [`ALTER TABLE big ADD COLUMN d varchar(2000) DEFAULT '${'y'.repeat(1500)}'`]);
	assert.equal(r.results[0].ok, false);
	assert.equal(r.results[0].info[1][1], 1235);
	assert.match(r.results[0].error, /over the limits/);
	assert.deepEqual(o.batches, []);
	assert.deepEqual(dump(o), old);
	o.close();
});

test('the repair of a record that a stopped change left answers and repairs as it does one statement at a time', { skip }, async () => {
	const statements = ['ALTER TABLE t RENAME COLUMN m TO n', 'ALTER TABLE t ADD z int', 'SHOW COLUMNS FROM t'];
	const both = [];
	for (const mode of ['plain', 'batch']) {
		const o = await site();
		o.d.exec("UPDATE _wp_sqlite_mysql_information_schema_columns SET column_name = 'm' WHERE table_name = 't' AND column_name = 'n'");
		const r = await run(o, statements, { mode });
		assert.match(r.results[0].error, /no such column: m/, mode);
		assert.deepEqual(r.results.slice(1).map((x) => x.ok), [true, true], mode);
		both.push([r.results, dump(o)]);
		o.close();
	}
	assert.deepEqual(both[1], both[0]);
});

test('a rebuild of a table with children is still refused', { skip }, async () => {
	const o = await site();
	const old = dump(o);
	const r = await run(o, ['ALTER TABLE p ADD COLUMN x int']);
	assert.equal(r.results[0].info[1][1], 1235);
	assert.deepEqual(o.batches, []);
	assert.deepEqual(dump(o), old);
	o.close();
});

// The names of the columns and of the keys of t, as the table has them and as the record has them.
const names = (o) => ({
	columns: o.d.prepare("SELECT name FROM pragma_table_info('t') ORDER BY 1").all().map((r) => r.name),
	record: o.d.prepare("SELECT column_name AS name FROM _wp_sqlite_mysql_information_schema_columns WHERE table_name = 't' ORDER BY 1").all().map((r) => r.name),
	indexes: o.d.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'index' AND tbl_name = 't' AND sql IS NOT NULL").get().n,
	keys: o.d.prepare("SELECT count(DISTINCT index_name) AS n FROM _wp_sqlite_mysql_information_schema_statistics WHERE table_name = 't' AND index_name <> 'PRIMARY'").get().n,
});

test('an ALTER TABLE of another request before any message of an ALTER TABLE loses no row and leaves no record without its table', { skip }, async () => {
	const pairs = [
		{ a: 'ALTER TABLE t ADD COLUMN y int', b: 'ALTER TABLE t ADD COLUMN b2 int', refused: [1213] },
		{ a: 'ALTER TABLE t ADD KEY k1 (v), ADD KEY k2 (n)', b: 'ALTER TABLE t DROP COLUMN n', refused: [1213, 1072] },
	];
	for (const { a, b, refused } of pairs) {
		const alone = await site();
		const { count } = await run(alone, [a]);
		alone.close();
		for (let at = 1; at <= count; at++) {
			const o = await site();
			let other;
			let late = 0;
			const r = await run(o, [a], {
				onMessage: async (number, text) => {
					if (number === at) other = await run(o, [b]);
					// A row of a third request, just before the table is dropped.
					if (!late && other && /DROP TABLE [`\\"]{0,3}t[`\\"]/.test(text)) { late = 1; o.d.exec("INSERT INTO t (v) VALUES ('late')"); }
				},
			});
			const label = `${b} before message ${at} of ${a}`;
			assert.deepEqual(other.results, [{ ok: true, rows: [] }], label);
			const now = names(o);
			assert.deepEqual(now.record, now.columns, label);
			assert.equal(now.keys, now.indexes, label);
			assert.equal(o.d.prepare("SELECT count(*) AS n FROM t WHERE v = 'late'").get().n, late, label);
			if (r.results[0].ok) {
				assert.ok(now.columns.includes('y') && now.columns.includes('b2'), label);
			} else {
				assert.ok(refused.includes(r.results[0].info[1][1]), label + ': ' + r.results[0].error);
				assert.ok(!now.columns.includes('y') && now.indexes === 1, label);
			}
			o.close();
		}
	}
});

test('a name or a text of a user that holds the name of a record table changes nothing', { skip }, async () => {
	const cases = [];
	const table = 'my_wp_sqlite_mysql_information_schema_x';
	for (const alter of ['ADD COLUMN b int', 'ADD UNIQUE KEY u (a)']) cases.push({ setup: [`CREATE TABLE ${table} (id int PRIMARY KEY, a varchar(10))`, `INSERT INTO ${table} VALUES (1, 'q')`], alter: `ALTER TABLE ${table} ${alter}` });
	// The last one is exactly the name of a record table.
	for (const col of ['my_wp_sqlite_mysql_information_schema_x', '_wp_sqlite_mysql_information_schema_x', '_wp_sqlite_mysql_information_schema_columns']) {
		for (const shape of [`(id int NOT NULL, \`${col}\` int NOT NULL, PRIMARY KEY (id, \`${col}\`))`, `(id int NOT NULL, \`${col}\` int NULL, KEY z (id))`]) {
			for (const alter of ['ADD COLUMN b int', 'ENGINE=InnoDB, ADD KEY k (id)', `MODIFY \`${col}\` int NOT NULL`, `ADD UNIQUE KEY u (\`${col}\`)`, 'ADD PRIMARY KEY (id)']) {
				cases.push({ setup: [`CREATE TABLE w ${shape}`, 'INSERT INTO w VALUES (1, 5)'], alter: `ALTER TABLE w ${alter}` });
			}
		}
	}
	const text = "UPDATE _wp_sqlite_mysql_information_schema_columns FROM _wp_sqlite_mysql_information_schema_tables";
	cases.push({ setup: [`CREATE TABLE w (id int PRIMARY KEY, a varchar(200) NOT NULL DEFAULT '${text}') COMMENT = '${text}'`, 'INSERT INTO w (id) VALUES (1)'], alter: 'ALTER TABLE w ADD COLUMN b int' });
	let changed = 0;
	for (const { setup, alter } of cases) {
		const one = await site(setup);
		const plain = await run(one, [alter], { mode: 'plain' });
		const two = await site(setup);
		const old = dump(two);
		const batch = await run(two, [alter]);
		const label = setup[0] + ' ; ' + alter;
		assert.deepEqual(batch.results, plain.results, label);
		assert.deepEqual(dump(two), batch.results[0].ok ? dump(one) : old, label);
		if (batch.results[0].ok) changed++;
		one.close();
		two.close();
	}
	assert.ok(changed > cases.length / 2, `${changed} of ${cases.length} changed the table`);
});

test('the constraints that a failed change of an older version left are dropped in one ALTER TABLE', { skip }, async () => {
	const o = await site();
	const left = await run(o, ['ALTER TABLE t ADD CONSTRAINT x1 CHECK (n > 5), ADD CONSTRAINT x2 CHECK (n < 0)'], { mode: 'plain' });
	assert.equal(left.results[0].ok, false);
	const old = dump(o);
	const one = await run(o, ['ALTER TABLE t DROP CONSTRAINT x1']);
	assert.equal(one.results[0].ok, false, 'the other constraint refuses the rebuild');
	assert.deepEqual(dump(o), old);
	const both = await run(o, ['ALTER TABLE t DROP CONSTRAINT x1, DROP CONSTRAINT x2', 'SHOW CREATE TABLE t']);
	assert.deepEqual(both.results.map((r) => r.ok), [true, true], JSON.stringify(both.results));
	assert.doesNotMatch(JSON.stringify(both.results[1].rows), /x1|x2/);
	o.close();
});

test('a batch that fails is reported with the name of the table, not of the guard', { skip }, async () => {
	const o = await site();
	o.onBatch = (at, sql) => { if (/^CREATE TABLE `_wp_sqlite_tmp/.test(sql)) throw new Error('made to fail'); };
	const r = await run(o, ['ALTER TABLE t ADD COLUMN w int', '@failures']);
	assert.deepEqual(r.noted.map((f) => f.sql), ['DROP TABLE `t`']);
	assert.deepEqual(r.log.filter((l) => l.startsWith('ERR ')), ['ERR DROP TABLE `t` => made to fail']);
	assert.deepEqual(r.results[1].rows.map((f) => f.sql), ['DROP TABLE `t`']);
	o.close();
});

test('a change with a CREATE TABLE of 100,000 bytes is sent, and one of 100,001 bytes is refused', { skip }, async () => {
	// 'é' is two bytes: the statement is over the limit in bytes, and far under it in characters.
	const base = (k) => [`CREATE TABLE big (id int PRIMARY KEY, ${Array.from({ length: k }, (_, i) => `c${i} varchar(600) DEFAULT '${'é'.repeat(450)}'`).join(', ')})`];
	const add = async (k, n) => {
		const o = await site(base(k));
		const old = dump(o);
		const r = await run(o, [`ALTER TABLE big ADD COLUMN d varchar(1000) DEFAULT '${'y'.repeat(900)}', ADD COLUMN e varchar(2000) DEFAULT '${'y'.repeat(n)}'`]);
		const create = o.batches[0]?.find((sql) => /^CREATE TABLE `_wp_sqlite_tmp/.test(sql));
		const done = { result: r.results[0], batches: o.batches.length, same: JSON.stringify(dump(o)) === JSON.stringify(old), create };
		o.close();
		return done;
	};
	const bytes = (done) => Buffer.byteLength(done.create);
	const one = bytes(await add(50, 1));
	const column = bytes(await add(51, 1)) - one;
	const k = 50 + Math.floor((99999 - one) / column);
	const n = 100001 - bytes(await add(k, 1));
	assert.ok(n >= 1 && n < 1000, String(n));
	// Far over 90,000 bytes: the change works, as it does one statement at a time.
	const works = await add(k - 2, 1);
	assert.deepEqual(works.result, { ok: true, rows: [] });
	assert.ok(bytes(works) > 95000 && works.create.length < 90000, `${bytes(works)} ${works.create.length}`);
	// At the limit the batch goes to the database. This one then refuses it: it keeps the statement quoted, which is longer.
	const at = await add(k, n);
	assert.equal(at.batches, 1);
	assert.equal(bytes(at), 100000);
	assert.ok(at.same);
	const over = await add(k, n + 1);
	assert.equal(over.result.info[1][1], 1235);
	assert.equal(over.batches, 0);
	assert.ok(over.same);
	// Under the limit, but one text of 1,024 bytes or more is moved to a parameter, and a CREATE takes none.
	const text = await add(k - 2, 1022);
	assert.equal(text.result.info[1][1], 1235);
	assert.equal(text.batches, 0);
	assert.ok(text.same);
});

test('of the columns and keys in the record, the copy has those of the tables the statement can read', { skip }, async () => {
	const extra = ['CREATE TABLE lone (id int PRIMARY KEY, x int, KEY x (x))', 'CREATE TABLE apart (id int PRIMARY KEY, y int, KEY y (y))'];
	const cases = [
		['ALTER TABLE t ADD COLUMN w int', ['t']],
		['ALTER TABLE c ADD COLUMN w int', ['c', 'p']], // c references p
		['ALTER TABLE p ADD COLUMN w int', ['c', 'p']], // p has the child c: refused, after the copy
		['ALTER TABLE lone ADD FOREIGN KEY (x) REFERENCES p (id)', ['c', 'lone', 'p']],
	];
	for (const [sql, tables] of cases) {
		const o = await site(extra);
		const copied = {};
		const r = await run(o, [sql], {
			onMessage: async (number, text) => {
				const m = JSON.parse(text.slice(6));
				const found = /information_schema_(columns|statistics)` WHERE lower\(table_name\) IN/.exec(m.sql ?? '');
				if (found) copied[found[1]] = JSON.parse(m.params[0]).sort();
			},
		});
		assert.deepEqual(copied, { columns: tables, statistics: tables }, sql);
		assert.equal(r.results[0].ok, !sql.startsWith('ALTER TABLE p '), sql + ': ' + r.results[0].error);
		o.close();
	}
});

test('a table with a column whose name starts with _cf_ or _r2_ is changed in one batch', { skip }, async () => {
	for (const name of ['_cf_x', '_r2_x']) {
		const setup = [`CREATE TABLE cf (id int PRIMARY KEY, \`${name}\` int)`, 'INSERT INTO cf VALUES (1, 2)'];
		const sql = 'ALTER TABLE cf ADD COLUMN w int';
		const one = await site(setup);
		const plain = await run(one, [sql], { mode: 'plain' });
		const two = await site(setup);
		const batch = await run(two, [sql]);
		assert.deepEqual(batch.results, [{ ok: true, rows: [] }], name);
		assert.deepEqual(batch.results, plain.results, name);
		assert.deepEqual(dump(two), dump(one), name);
		assert.equal(two.batches.length, 1, name);
		one.close();
		two.close();
	}
});

test('names with a schema that the driver takes give the answer and the database of the statements one by one', { skip }, async () => {
	const setup = ['CREATE TABLE k (id int PRIMARY KEY, pid int)', 'INSERT INTO k VALUES (1, 1)', 'CREATE TABLE tables (id int PRIMARY KEY)', 'INSERT INTO tables VALUES (1)'];
	const cases = [
		'ADD COLUMN w int REFERENCES other.p (id)',
		'ADD COLUMN w int REFERENCES WP.p (id)',
		'ADD CONSTRAINT f FOREIGN KEY (pid) REFERENCES WP.p (id)',
		'ADD CONSTRAINT f FOREIGN KEY (pid) REFERENCES other.p (id)',
		'ADD COLUMN h int, UNION=(other.x)',
		'ADD CONSTRAINT f FOREIGN KEY (pid) REFERENCES information_schema.tables (id)',
		'ADD CONSTRAINT f FOREIGN KEY (pid) REFERENCES other.nope (id)',
	];
	for (const change of cases) {
		const sql = `ALTER TABLE k ${change}`;
		const one = await site(setup);
		const plain = await run(one, [sql], { mode: 'plain' });
		const two = await site(setup);
		const old = dump(two);
		const batch = await run(two, [sql]);
		assert.deepEqual(batch.results, plain.results, sql);
		const ok = !change.includes('nope');
		assert.equal(batch.results[0].ok, ok, JSON.stringify(batch.results));
		if (!ok) assert.equal(batch.results[0].info[1][1], 1824);
		assert.deepEqual(dump(two), ok ? dump(one) : old, sql);
		assert.equal(two.batches.length, ok ? 1 : 0, sql);
		one.close();
		two.close();
	}
});

// No statement of SQL makes the driver read such a table during a change, so the read goes to the connection itself.
test('a read of columns or statistics outside the tables of the change throws, and does not answer no rows', { skip }, () => {
	const code = `
		require $argv[1] . '/wp-includes/database/load.php';
		$c = ( new WP_MySQL_On_SQLite( 'mysql-on-sqlite:path=:memory:;dbname=wp' ) )->get_connection();
		$c->pf_plan = new PDO( 'sqlite::memory:' );
		$c->pf_plan->setAttribute( PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION );
		$c->pf_near = array( 'in' => true );
		foreach ( array( 'columns', 'statistics' ) as $record ) {
			$t = "_wp_sqlite_mysql_information_schema_$record";
			$c->pf_plan->exec( "CREATE TABLE $t (table_schema text, table_name text)" );
			foreach ( array(
				array( "SELECT * FROM $t WHERE table_name = ?", array( 'IN' ) ),
				array( "SELECT * FROM $t WHERE table_name = ?", array( 'out' ) ),
				array( "SELECT * FROM $t WHERE table_name = ? AND \`table_name\` = ?", array( 'in', 'out' ) ),
				array( "SELECT * FROM $t WHERE table_schema = ?", array( 'wp' ) ),
			) as list( $sql, $params ) ) {
				try {
					$c->query( $sql, $params );
					echo "answered\\n";
				} catch ( PDOException $e ) {
					echo $e->getMessage(), "\\n";
				}
			}
		}`;
	const r = spawnSync('php', ['-r', code, '--', driver], { encoding: 'utf8' });
	const no = 'D1: a read of the record outside the tables of the change';
	assert.equal(r.stdout, `answered\n${no}\n${no}\n${no}\n`.repeat(2), r.stderr);
});

// pagefeather#5349 on the batch of #5264: both statements of the issue that lose values when each write commits by itself.
const ROWS = 'INSERT INTO d VALUES (10, 4, 2, 7), (20, 2, 4, 8)';
const COLUMNS = 'k int NOT NULL PRIMARY KEY, x int, y int, z int';
const REUSE = {
	'a unique key over (y, z)': [`CREATE TABLE d (${COLUMNS}, UNIQUE KEY u (y, z))`, ROWS],
	'a foreign key on y': ['CREATE TABLE rr (id int PRIMARY KEY)', 'INSERT INTO rr VALUES (2), (4)', `CREATE TABLE d (${COLUMNS}, CONSTRAINT cy FOREIGN KEY (y) REFERENCES rr (id))`, ROWS],
};

test('a stopped change that gives a dropped column name to another column leaves the table, and runs again (#5349)', { skip }, async () => {
	for (const [name, setup] of Object.entries(REUSE)) {
		for (const statements of [['ALTER TABLE d DROP COLUMN z, CHANGE y z int'], ['ALTER TABLE d DROP COLUMN z', 'ALTER TABLE d CHANGE y z int']]) {
			for (let i = 0; i < statements.length; i++) {
				const before = [...setup, ...statements.slice(0, i)];
				const first = await site(before);
				const whole = await run(first, [statements[i]]);
				assert.deepEqual(whole.results, [{ ok: true, rows: [] }], `${name}: ${statements[i]}`);
				assert.equal(first.batches.length, 1);
				const length = first.batches[0].length;
				first.close();
				for (let fail = 0; fail < length; fail++) {
					const where = `${name}: statement ${fail} of ${statements[i]}`;
					const o = await site(before);
					const old = dump(o);
					o.onBatch = (at) => { if (at === fail) throw new Error('made to fail'); };
					const stopped = await run(o, [statements[i]]);
					assert.match(String(stopped.results[0].error), /made to fail/, where);
					assert.deepEqual(dump(o), old, where);
					o.onBatch = null;
					const rest = statements.slice(i);
					const again = await run(o, [...rest, 'SELECT z FROM d ORDER BY k']);
					assert.deepEqual(again.results.map((r) => r.ok), [...rest.map(() => true), true], where + ' ' + JSON.stringify(again.results));
					assert.deepEqual(again.results.at(-1).rows, [['2'], ['4']], where);
					o.close();
				}
			}
		}
	}
});

test('PHP that stops at any message of such a change leaves the table as it was or changed (#5349)', { skip }, async () => {
	for (const [name, setup] of Object.entries(REUSE)) {
		for (const statements of [['ALTER TABLE d DROP COLUMN z, CHANGE y z int'], ['ALTER TABLE d DROP COLUMN z', 'ALTER TABLE d CHANGE y z int']]) {
			for (let i = 0; i < statements.length; i++) {
				const before = [...setup, ...statements.slice(0, i)];
				const first = await site(before);
				const old = dump(first);
				const whole = await run(first, [statements[i]]);
				const made = dump(first);
				first.close();
				for (let stopAt = 1; stopAt <= whole.count; stopAt++) {
					const o = await site(before);
					await run(o, [statements[i]], { stopAt });
					const now = dump(o);
					assert.ok([old, made].some((d) => isDeepStrictEqual(now, d)), `${name}: message ${stopAt} of ${statements[i]}`);
					o.close();
				}
			}
		}
	}
});

// pagefeather#5274 on the batch of #5264.
const KID = [
	'CREATE TABLE par (id int NOT NULL PRIMARY KEY)', 'INSERT INTO par VALUES (1), (2)',
	'CREATE TABLE kid (a int, b int, CONSTRAINT fa FOREIGN KEY (a) REFERENCES par (id), UNIQUE KEY ub (b))', 'INSERT INTO kid VALUES (1, 7), (2, 8)',
];
const CHAIN = 'ALTER TABLE kid CHANGE a c int, CHANGE b a int';

test('a CHANGE chain over a foreign key column is one batch, and 1235 only when the statement is not planned (#5274)', { skip }, async () => {
	const o = await site(KID);
	const r = await run(o, [CHAIN, 'SELECT c, a FROM kid ORDER BY c', 'INSERT INTO kid VALUES (9, 9)']);
	assert.deepEqual(r.results.map((x) => x.ok), [true, true, false], JSON.stringify(r.results));
	assert.deepEqual(r.results[1].rows, [['1', '7'], ['2', '8']]);
	assert.equal(o.batches.length, 1);
	o.close();
	// A column that the record does not name: the statement runs one by one.
	const damaged = await site(KID);
	damaged.d.exec('ALTER TABLE kid ADD COLUMN extra int');
	const old = dump(damaged);
	const refused = await run(damaged, [CHAIN]);
	assert.match(String(refused.results[0].error), /1235 .*while another CHANGE takes its old name/);
	assert.deepEqual(dump(damaged), old);
	assert.equal(damaged.batches.length, 0);
	damaged.close();
});

// pagefeather#5354: the checks read the copy of the record. A key that names its database (wp.kp) counts there too.
const NAMED_KP = (p) => [
	'CREATE TABLE kp (name varchar(20) NOT NULL, id int NOT NULL AUTO_INCREMENT, PRIMARY KEY (name), UNIQUE KEY id (id))',
	`CREATE TABLE kc (id int NOT NULL PRIMARY KEY, n varchar(20), FOREIGN KEY (n) REFERENCES ${p} (name))`,
	"INSERT INTO kp (name) VALUES ('a')", "INSERT INTO kc VALUES (1, 'a')",
];
const NAMED_KS = (p) => [`CREATE TABLE ks (id int NOT NULL PRIMARY KEY, k int NOT NULL, m int NOT NULL, up int, UNIQUE KEY k (k), UNIQUE KEY m (m), CONSTRAINT f FOREIGN KEY (up) REFERENCES ${p} (k))`, 'INSERT INTO ks VALUES (1, 5, 6, 5)'];
for (const [label, table, setup, alter, refused] of [
	['a key that would keep the case', 'kp', NAMED_KP, 'ALTER TABLE kp MODIFY name varchar(20) COLLATE utf8mb4_bin NOT NULL', /a case-sensitive primary key of kp, which a foreign key of kc points to/],
	['RENAME COLUMN', 'kp', NAMED_KP, 'ALTER TABLE kp RENAME COLUMN name TO nm', /RENAME of a column of kp that a foreign key of kc points to/],
	['CHANGE to the name of a dropped column', 'ks', NAMED_KS, 'ALTER TABLE ks DROP FOREIGN KEY f, DROP COLUMN k, CHANGE m k int NOT NULL', /CHANGE to the name of a dropped column with a CHECK or a foreign key/],
]) {
	test(`${label}: a foreign key that names its database counts (batch, #5354)`, { skip, timeout: 120000 }, async () => {
		const answers = [];
		for (const parent of [table, `wp.${table}`, `WP.${table}`]) {
			const o = await site(setup(parent));
			const old = dump(o);
			const r = await run(o, [alter]);
			assert.equal(r.results[0].ok, false, parent);
			assert.equal(r.results[0].info[1][1], 1235, parent);
			assert.match(r.results[0].error, refused, parent);
			assert.deepEqual(o.batches, [], parent);
			assert.deepEqual(dump(o), old, parent);
			answers.push(r.results[0].error);
			o.close();
		}
		assert.deepEqual(answers.slice(1), [answers[0], answers[0]]);
	});
}

// pagefeather#5354: DROP FOREIGN KEY of such a key leaves no row, and a row that an earlier one left counts in no check.
for (const stale of [false, true]) {
	test(`a dropped foreign key that names its database stops no ALTER TABLE (batch${stale ? ', with the row of an earlier DROP' : ''}, #5354)`, { skip, timeout: 120000 }, async () => {
		for (const alter of ['ALTER TABLE kp RENAME COLUMN name TO nm', 'ALTER TABLE kp MODIFY name varchar(20) COLLATE utf8mb4_bin NOT NULL', 'ALTER TABLE kc DROP COLUMN n', 'ALTER TABLE kp DROP PRIMARY KEY']) {
			const o = await site(NAMED_KP('wp.kp'));
			const table = '_wp_sqlite_mysql_information_schema_key_column_usage';
			const left = o.d.prepare(`SELECT * FROM ${table} WHERE TABLE_NAME = 'kc' AND REFERENCED_TABLE_NAME IS NOT NULL`).all();
			assert.equal(left.length, 1);
			const name = left[0].CONSTRAINT_NAME;
			assert.equal((await run(o, [`ALTER TABLE kc DROP FOREIGN KEY ${name}`])).results[0].ok, true);
			assert.deepEqual(o.d.prepare(`SELECT * FROM ${table} WHERE TABLE_NAME = 'kc' AND REFERENCED_TABLE_NAME IS NOT NULL`).all(), []);
			if (stale) {
				o.d.prepare(`INSERT INTO ${table} VALUES (${Object.keys(left[0]).map(() => '?').join(', ')})`).run(...Object.values(left[0]));
			}
			const r = await run(o, [alter]);
			assert.equal(r.results[0].ok, true, `${alter}: ${r.results[0].error}`);
			o.close();
		}
	});
}

test('the key rows of a renamed column go into the batch after the writes of the record (#5274)', { skip }, async () => {
	// A name on the way in `statistics`, as a stopped RENAME INDEX leaves it: a key row without a partner stays.
	for (const moving of [false, true]) {
		const ends = [];
		for (const mode of ['plain', 'batch']) {
			const o = await site(KID);
			if (moving) o.d.exec("UPDATE _wp_sqlite_mysql_information_schema_statistics SET index_name = '_wp_tmp_index_0' WHERE table_name = 'kid' AND index_name = 'ub'");
			const r = await run(o, ['ALTER TABLE kid CHANGE b b2 int'], { mode });
			assert.deepEqual(r.results, [{ ok: true, rows: [] }], mode);
			const keys = o.d.prepare("SELECT constraint_name AS c, column_name AS n FROM _wp_sqlite_mysql_information_schema_key_column_usage WHERE table_name = 'kid' ORDER BY 1").all().map((k) => [k.c, k.n]);
			assert.deepEqual(keys, [['fa', 'a'], ['ub', moving ? 'b' : 'b2']], mode);
			ends.push(dump(o));
			if (mode === 'batch') {
				const [batch] = o.batches;
				const at = (re) => batch.findIndex((sql) => re.test(sql));
				const record = batch.reduce((last, sql, i) => (/^\s*(UPDATE|INSERT INTO|DELETE FROM)\s+[`"]?_wp_sqlite_mysql_information_schema_(columns|statistics)/i.test(sql) ? i : last), -1);
				const gone = at(/^DELETE FROM `_wp_sqlite_mysql_information_schema_key_column_usage`.* rowid NOT IN/s);
				const named = at(/^UPDATE `_wp_sqlite_mysql_information_schema_key_column_usage` SET column_name = \(SELECT/);
				assert.ok(record >= 0 && record < gone && gone < named, JSON.stringify([record, gone, named]));
				assert.deepEqual(o.alone.filter((sql) => !/^\s*(SELECT|PRAGMA|WITH)/i.test(sql)), []);
			}
			o.close();
		}
		assert.deepEqual(ends[1], ends[0], String(moving));
	}
});

test('the same change on an empty table, beside an old copy that was left, is all or nothing on D1 (#5349)', { skip }, async () => {
	const statement = 'ALTER TABLE d DROP COLUMN z, CHANGE y z int';
	for (const [name, setup] of Object.entries(REUSE)) {
		const empty = setup.filter((sql) => sql !== ROWS);
		const start = async () => {
			const o = await site(empty);
			o.d.exec("CREATE TABLE _wp_sqlite_tmp_d_0000000012345 (k int, y int, z int); INSERT INTO _wp_sqlite_tmp_d_0000000012345 VALUES (1, 2, 3)");
			return o;
		};
		const first = await start();
		assert.deepEqual((await run(first, [statement])).results, [{ ok: true, rows: [] }], name);
		assert.equal(first.batches.length, 1, name);
		assert.deepEqual(first.d.prepare("SELECT name FROM pragma_table_info('d')").all().map((c) => c.name), ['k', 'x', 'z'], name);
		assert.equal(first.d.prepare('SELECT count(*) AS n FROM _wp_sqlite_tmp_d_0000000012345').get().n, 1, name);
		const length = first.batches[0].length;
		first.close();
		for (let fail = 0; fail < length; fail++) {
			const o = await start();
			const old = dump(o);
			o.onBatch = (at) => { if (at === fail) throw new Error('made to fail'); };
			await run(o, [statement]);
			assert.deepEqual(dump(o), old, `${name}: statement ${fail}`);
			o.close();
		}
		// A record with other column names than the table: one statement at a time, so the warning of limits.md stays.
		const damaged = await start();
		damaged.d.exec('ALTER TABLE d ADD COLUMN extra int');
		await run(damaged, [statement]);
		assert.equal(damaged.batches.length, 0, name);
		damaged.close();
	}
});

// A Hrana pipeline server on one node:sqlite connection, with the conditions of a batch. o.before() runs before a batch,
// o.onStep(at, sql) before step `at` and may throw, and with o.lose the answer to a batch is lost after it ran.
function openBunny(file) {
	const d = new DatabaseSync(file);
	const o = { d, batches: [], before: null, onStep: null, lose: false };
	const argument = (a) => (a.type === 'null' ? null : a.type === 'integer' ? BigInt(a.value) : a.type === 'blob' ? Buffer.from(a.base64, 'base64') : a.value);
	const cell = (v) => (v === null ? { type: 'null' } : typeof v === 'string' ? { type: 'text', value: v }
		: v instanceof Uint8Array ? { type: 'blob', base64: Buffer.from(v).toString('base64') }
			: Number.isInteger(v) ? { type: 'integer', value: String(v) } : { type: 'float', value: v });
	const execute = ({ sql, args }) => {
		const st = d.prepare(sql);
		const cols = st.columns().map((c) => ({ name: c.name }));
		const values = args.map(argument);
		if (cols.length) { st.setReturnArrays(true); return { cols, rows: st.all(...values).map((r) => r.map(cell)), affected_row_count: 0, last_insert_rowid: null }; }
		const r = st.run(...values);
		return { cols, rows: [], affected_row_count: Number(r.changes), last_insert_rowid: String(r.lastInsertRowid) };
	};
	const batch = ({ steps }) => {
		if (o.before) o.before(steps);
		o.batches.push(steps);
		const step_results = steps.map(() => null);
		const step_errors = steps.map(() => null);
		const holds = (c) => (c.type === 'ok' ? step_results[c.step] !== null : c.type === 'not' ? !holds(c.cond) : c.conds.every(holds));
		steps.forEach((step, at) => {
			if (step.condition && !holds(step.condition)) return;
			try {
				if (o.onStep) o.onStep(at, step.stmt.sql);
				step_results[at] = execute(step.stmt);
			} catch (e) {
				step_errors[at] = { message: e.message };
			}
		});
		return { step_results, step_errors };
	};
	o.client = () => connectBunnyHttpSql('https://x.lite.bunnydb.net/v2/pipeline', (_url, { body }) => {
		const { requests } = JSON.parse(body);
		let lost = false;
		const results = requests.map((request) => {
			let result;
			try {
				if (request.type === 'execute') result = execute(request.stmt);
				else if (request.type === 'batch') { result = batch(request.batch); lost = o.lose; }
				else { if (d.isTransaction) d.exec('ROLLBACK'); d.exec('PRAGMA foreign_keys = ON'); }
			} catch (e) {
				return { type: 'error', error: { message: e.message } };
			}
			return { type: 'ok', response: { type: request.type, result } };
		});
		if (lost) throw new Error('the answer is lost');
		return Response.json({ baton: requests.at(-1).type === 'close' ? null : 'baton', results });
	}, { token: 't' });
	o.keys = () => d.prepare('PRAGMA foreign_keys').get().foreign_keys;
	o.close = () => d.close();
	return o;
}

// One PHP run on Bunny Database, through the real adapter. mode 'plain' is one statement at a time, as before.
async function bunny(o, statements, mode = 'bunny') {
	const sql = o.client();
	const raw = [];
	const r = await run({}, statements, { mode, send: (line) => sql.message(line, () => { raw.push(line); return '{}'; }) });
	let ended = null;
	await sql.endRequest().catch((e) => { ended = e; });
	assert.deepEqual(raw, [], 'no message that the adapter does not take');
	return { ...r, ended };
}

async function bunnySite(extra = []) {
	const made = await site(extra);
	made.close();
	return openBunny(made.file);
}

const ADD_W = 'ALTER TABLE t ADD COLUMN w int DEFAULT 4';

test('Bunny Database: an ALTER TABLE in one batch leaves the database and the answer of the statements one by one', { skip }, async () => {
	for (const sql of ALTERS) {
		const one = await bunnySite();
		const plain = await bunny(one, [sql], 'plain');
		const two = await bunnySite();
		const old = dump(two);
		const batch = await bunny(two, [sql]);
		assert.deepEqual(batch.results, plain.results, sql);
		assert.deepEqual(dump(two), batch.results[0].ok ? dump(one) : old, sql);
		assert.equal(two.keys(), 1, sql);
		one.close();
		two.close();
	}
});

test('Bunny Database: a batch that fails at any step leaves the database as it was', { skip }, async () => {
	const first = await bunnySite();
	await bunny(first, [ADD_W]);
	const length = first.batches[0].length;
	first.close();
	// The last two steps are the ROLLBACK, which runs only after a failed step, and the keys on again.
	for (let fail = 0; fail < length - 2; fail++) {
		const o = await bunnySite();
		const old = dump(o);
		o.onStep = (at) => { if (at === fail) throw new Error('made to fail'); };
		const r = await bunny(o, [ADD_W]);
		assert.equal(r.results[0].ok, false, `step ${fail}`);
		assert.match(r.results[0].error, /made to fail/);
		assert.deepEqual(dump(o), old, `step ${fail}`);
		assert.equal(r.ended, null);
		o.close();
	}
});

test('Bunny Database: a row of another request stays, and a changed table gives error 1213', { skip }, async () => {
	const o = await bunnySite();
	o.before = () => o.d.exec("INSERT INTO t (v, n, e) VALUES ('late', 9, 'l')");
	assert.equal((await bunny(o, [ADD_W])).results[0].ok, true);
	assert.equal(o.d.prepare("SELECT count(*) AS n FROM t WHERE v = 'late'").get().n, 1);
	let changed;
	o.before = () => { o.d.exec('ALTER TABLE t ADD COLUMN other int'); changed = dump(o); };
	const r = await bunny(o, ['ALTER TABLE t ADD COLUMN x int']);
	assert.equal(r.results[0].info[1][1], 1213);
	assert.deepEqual(dump(o), changed);
	o.close();
});

test('Bunny Database: a table that a key points to is changed, and the rows that point to it stay', { skip }, async () => {
	const actions = ['ON DELETE CASCADE', 'ON DELETE SET NULL', 'ON DELETE RESTRICT', ''];
	const cases = actions.map((action) => [
		`CREATE TABLE k (id int PRIMARY KEY, pid int, CONSTRAINT kp FOREIGN KEY (pid) REFERENCES p (id) ${action})`,
		'INSERT INTO k VALUES (1, 1)',
	].concat('ALTER TABLE p ADD COLUMN w int'));
	cases.push([
		'CREATE TABLE k (id int PRIMARY KEY, up int, CONSTRAINT ku FOREIGN KEY (up) REFERENCES k (id) ON DELETE CASCADE)',
		'INSERT INTO k VALUES (1, NULL), (2, 1)',
		'ALTER TABLE k ADD COLUMN w int',
	]);
	for (const [create, rows, alter] of cases) {
		const o = await bunnySite([create, rows]);
		const kept = () => JSON.stringify([o.d.prepare('SELECT * FROM c').all(), o.d.prepare('SELECT id, ' + (alter.includes(' k ') ? 'up' : 'pid') + ' FROM k').all()]);
		const before = kept();
		const r = await bunny(o, [alter]);
		assert.equal(r.results[0].ok, true, create + ': ' + r.results[0].error);
		assert.equal(kept(), before, create);
		assert.equal(o.batches.length, 1, create);
		assert.equal(o.batches[0][0].stmt.sql, 'PRAGMA foreign_keys = OFF', create);
		assert.equal(o.keys(), 1, create);
		const old = dump(o);
		o.onStep = (at, sql) => { if (/^DROP TABLE `?"?k|^DROP TABLE `?"?p/.test(sql)) throw new Error('made to fail'); };
		assert.equal((await bunny(o, [alter.replace(' w ', ' x ')])).results[0].ok, false, create);
		assert.deepEqual(dump(o), old, create);
		assert.equal(o.keys(), 1, create);
		o.close();
	}
	// A table that no key points to: the keys are off there too, as one statement at a time.
	const o = await bunnySite();
	await bunny(o, [ADD_W]);
	assert.equal(o.batches[0][0].stmt.sql, 'PRAGMA foreign_keys = OFF');
	assert.equal(o.keys(), 1);
	o.close();
});

// A row that no key check let in: as another request, or as an import with FOREIGN_KEY_CHECKS = 0.
const unchecked = (o, sql) => { o.d.exec('PRAGMA foreign_keys = OFF'); o.d.exec(sql); o.d.exec('PRAGMA foreign_keys = ON'); };
const G = ['CREATE TABLE g (id int PRIMARY KEY)', 'INSERT INTO g VALUES (1)'];
const H = 'CREATE TABLE h (id int PRIMARY KEY, gid int, oid int)';
const HK = 'CREATE TABLE hk (id int PRIMARY KEY, hid int, CONSTRAINT hh FOREIGN KEY (hid) REFERENCES h (id))';
const OLD = 'CREATE TABLE h (id int PRIMARY KEY, gid int, oid int, CONSTRAINT ho FOREIGN KEY (oid) REFERENCES g (id))';
const NEW_KEY = 'ALTER TABLE h ADD CONSTRAINT hg FOREIGN KEY (gid) REFERENCES g (id)';
const OFF = 'SET FOREIGN_KEY_CHECKS = 0';

// An older key on the same columns to the same parent, but to other parent columns. Each: the setup, a row that is bad
// under the older key only, a row that is bad under the new key only, and the statement.
const P = [
	'CREATE TABLE p2 (id int PRIMARY KEY, x int, y int, UNIQUE KEY ux (x), UNIQUE KEY uy (y), UNIQUE KEY uxy (x, y))',
	'INSERT INTO p2 VALUES (1, 1, 5), (2, 2, 6)',
];
const child = (columns, to) => [...P, `CREATE TABLE c2 (id int PRIMARY KEY, a int, b int, CONSTRAINT o FOREIGN KEY (${columns}) REFERENCES p2 (${to}))`];
const addKey = (columns, to) => `ALTER TABLE c2 ADD CONSTRAINT n FOREIGN KEY (${columns}) REFERENCES p2 (${to})`;
const SELF = ['CREATE TABLE s2 (id int PRIMARY KEY, x int, y int, UNIQUE KEY uy (y), CONSTRAINT o FOREIGN KEY (x) REFERENCES s2 (id))'];
const SAME_CHILD = {
	'an older key to another column': [child('a', 'x'), 'INSERT INTO c2 VALUES (1, 5, NULL)', 'INSERT INTO c2 VALUES (1, 1, NULL)', addKey('a', 'y')],
	'an older composite key, the columns turned': [child('a, b', 'x, y'), 'INSERT INTO c2 VALUES (1, 5, 1)', 'INSERT INTO c2 VALUES (1, 1, 5)', addKey('b, a', 'x, y')],
	'an older composite key, the parent columns turned': [child('a, b', 'x, y'), 'INSERT INTO c2 VALUES (1, 5, 1)', 'INSERT INTO c2 VALUES (1, 1, 5)', addKey('a, b', 'y, x')],
	'an older key to itself': [SELF, 'INSERT INTO s2 VALUES (1, 7, 7)', 'INSERT INTO s2 VALUES (1, 1, 7)', 'ALTER TABLE s2 ADD CONSTRAINT n FOREIGN KEY (x) REFERENCES s2 (y)'],
	'an older key to itself, the new parent column renamed': [SELF, 'INSERT INTO s2 VALUES (1, 7, 7)', 'INSERT INTO s2 VALUES (1, 1, 7)', 'ALTER TABLE s2 CHANGE y z int, ADD CONSTRAINT n FOREIGN KEY (x) REFERENCES s2 (z)'],
};

test('Bunny Database: a row with no parent under the new key only, after the first check, gives error 1452', { skip }, async (t) => {
	for (const [name, [setup, , row, alter]] of Object.entries(SAME_CHILD)) {
		await t.test(name, async () => {
			const o = await bunnySite(setup);
			let old;
			o.before = () => { unchecked(o, row); old = dump(o); };
			const r = await bunny(o, [alter]);
			assert.equal(r.results[0].info?.[1][1], 1452, r.results[0].error);
			assert.equal(o.batches.length, 1);
			assert.deepEqual(dump(o), old);
			o.close();
		});
	}
});

test('Bunny Database: a row with no parent stops the batch only where it stops the statements one by one', { skip }, async (t) => {
	const cases = {
		'checks off, a new key, no key points to the table': [[...G, H], 'INSERT INTO h VALUES (1, 99, NULL)', [OFF, NEW_KEY]],
		'checks off, a new key, a key points to the table': [[...G, H, HK], 'INSERT INTO h VALUES (1, 99, NULL)', [OFF, NEW_KEY]],
		'a later ADD COLUMN': [[...G, OLD], 'INSERT INTO h VALUES (1, NULL, 99)', ['ALTER TABLE h ADD COLUMN w int']],
		'a good new key, and a row with no parent under an older key': [[...G, OLD], 'INSERT INTO h VALUES (1, 1, 99)', [NEW_KEY]],
		'the same, on a table that a key points to': [[...G, OLD, HK], 'INSERT INTO h VALUES (1, 1, 99)', [NEW_KEY]],
		...Object.fromEntries(Object.entries(SAME_CHILD).map(([name, [setup, row, , alter]]) => [name, [setup, row, [alter]]])),
	};
	for (const [name, [setup, row, statements]] of Object.entries(cases)) {
		await t.test(name, async () => {
			const one = await bunnySite(setup);
			unchecked(one, row);
			const plain = await bunny(one, statements, 'plain');
			const two = await bunnySite(setup);
			unchecked(two, row);
			const batch = await bunny(two, statements);
			assert.ok(plain.results.every((r) => r.ok), name + ': ' + JSON.stringify(plain.results));
			assert.deepEqual(batch.results, plain.results, name);
			assert.deepEqual(dump(two), dump(one), name);
			assert.equal(two.batches.length, 1, name);
			assert.equal(two.keys(), 1, name);
			one.close();
			two.close();
		});
	}
});

test('Bunny Database: a row with no parent under a new key, before or after the first check, gives error 1452', { skip }, async () => {
	const early = await bunnySite([...G, H]);
	unchecked(early, 'INSERT INTO h VALUES (1, 99, NULL)');
	let old = dump(early);
	let r = await bunny(early, [NEW_KEY]);
	assert.equal(r.results[0].info[1][1], 1452, r.results[0].error);
	assert.deepEqual(dump(early), old);
	early.close();

	// Two new keys. Only the second gets a row with no parent, after the first check.
	const o = await bunnySite([...G, H]);
	o.before = () => { unchecked(o, 'INSERT INTO h VALUES (1, 1, 99)'); old = dump(o); };
	r = await bunny(o, [NEW_KEY + ', ADD CONSTRAINT ho FOREIGN KEY (oid) REFERENCES g (id)']);
	assert.equal(r.results[0].info[1][1], 1452, r.results[0].error);
	assert.equal(o.batches.length, 1);
	assert.deepEqual(dump(o), old);
	assert.equal(o.keys(), 1);
	o.close();
});

test('Bunny Database: a new key of a table that a key points to is checked again in the batch', { skip }, async () => {
	const o = await bunnySite([
		'CREATE TABLE g (id int PRIMARY KEY)',
		'CREATE TABLE h (id int PRIMARY KEY, gid int)',
		'CREATE TABLE hk (id int PRIMARY KEY, hid int, CONSTRAINT hh FOREIGN KEY (hid) REFERENCES h (id))',
	]);
	let changed;
	o.before = () => { o.d.exec('INSERT INTO h (id, gid) VALUES (2, 99)'); changed = dump(o); };
	const r = await bunny(o, ['ALTER TABLE h ADD CONSTRAINT hg FOREIGN KEY (gid) REFERENCES g (id)']);
	assert.equal(r.results[0].info[1][1], 1452, r.results[0].error);
	assert.deepEqual(dump(o), changed);
	assert.equal(o.keys(), 1);
	o.close();
});

test('Bunny Database: a lost answer is error 2013, the batch is sent once, and the request fails', { skip }, async () => {
	const o = await bunnySite();
	o.lose = true;
	const r = await bunny(o, [ADD_W, 'SELECT count(*) FROM t']);
	assert.equal(r.results[0].info[1][1], 2013, r.results[0].error);
	assert.equal(r.results[1].ok, false, 'no later statement');
	assert.equal(o.batches.length, 1);
	assert.match(String(r.ended), /the answer is lost/);
	assert.ok(o.d.prepare('SELECT w FROM t').all().length, 'the change was done');
	o.close();
});

// pagefeather#5311: the record of a column that is dropped and added again is planned on the copy.
test('DROP COLUMN with ADD COLUMN of the same name keeps the keys, in one batch as one by one', { skip }, async () => {
	const extra = ['CREATE TABLE r (id int NOT NULL, a int, v int, PRIMARY KEY (id), KEY k0 (a), KEY k1 (v, a))', 'INSERT INTO r VALUES (5, 2, 3)'];
	const keys = (o) => o.d.prepare("SELECT index_name AS n, column_name AS c FROM _wp_sqlite_mysql_information_schema_statistics WHERE table_name = 'r' ORDER BY index_name, seq_in_index").all().map((r) => `${r.n}.${r.c}`).join(' ');
	for (const [sql, want] of [
		['ALTER TABLE r DROP a, ADD a int', 'k0.a k1.v k1.a PRIMARY.id'],
		['ALTER TABLE r DROP id, ADD id int', 'k0.a k1.v k1.a PRIMARY.id'],
		['ALTER TABLE r DROP PRIMARY KEY, DROP id, ADD id int NOT NULL AUTO_INCREMENT PRIMARY KEY FIRST', 'k0.a k1.v k1.a PRIMARY.id'],
		['ALTER TABLE r ADD KEY k2 (a), CHANGE a b int, ADD a int', null],
	]) {
		const one = await site(extra);
		const plain = await run(one, [sql], { mode: 'plain' });
		const two = await site(extra);
		const old = dump(two);
		const batch = await run(two, [sql]);
		assert.deepEqual(batch.results, plain.results, sql);
		assert.equal(batch.results[0].ok, want !== null, sql);
		assert.deepEqual(dump(two), want === null ? old : dump(one), sql);
		assert.deepEqual(two.alone.filter((s) => !/^\s*(SELECT|PRAGMA)\b/i.test(s)), [], sql + ': no write outside the batch');
		if (want !== null) assert.equal(keys(two), want, sql);
		one.close();
		two.close();
	}
});

test('a refused DROP with ADD of a key column leaves nothing behind, in one batch and one by one', { skip }, async () => {
	const unique = ['CREATE TABLE r (id int NOT NULL, a int, UNIQUE KEY u (a))', 'INSERT INTO r VALUES (1, 1), (2, 2)'];
	const primary = ['CREATE TABLE r (a int NOT NULL, v int NOT NULL, PRIMARY KEY (a))', 'INSERT INTO r VALUES (1, 10), (2, 20)'];
	const both = ['CREATE TABLE r (id int NOT NULL, a int NOT NULL, PRIMARY KEY (id, a), UNIQUE KEY u (a))', 'INSERT INTO r VALUES (1, 1), (2, 2)'];
	const computed = 'ALTER TABLE r DROP a, ADD a int DEFAULT (1+1)';
	for (const [extra, sql, errors] of [
		[unique, computed, { batch: /1062|UNIQUE constraint/, plain: /1235/ }],
		[primary, computed, { batch: /1062|UNIQUE constraint/, plain: /1235/ }],
		[both, 'ALTER TABLE r DROP a, ADD a int', { batch: /1062/, plain: /1062/ }],
	]) {
		for (const [mode, error] of Object.entries(errors)) {
			const o = await site(extra);
			const old = dump(o);
			const answer = await run(o, [sql], { mode });
			assert.equal(answer.results[0].ok, false, `${mode}: ${extra[0]}`);
			assert.match(JSON.stringify(answer.results[0]), error, `${mode}: ${extra[0]}`);
			assert.deepEqual(dump(o), old, `${mode}: ${extra[0]}`);
			if (mode === 'batch') assert.deepEqual(o.alone.filter((x) => !/^\s*(SELECT|PRAGMA)\b/i.test(x)), [], 'no write outside the batch');
			o.close();
		}
	}
});

// pagefeather#5311: Bunny Database sends the ALTER TABLE as one batch.
const recordedKeys = (o) => o.d.prepare("SELECT index_name AS n, column_name AS c FROM _wp_sqlite_mysql_information_schema_statistics WHERE table_name = 'r' ORDER BY index_name, seq_in_index").all().map((r) => `${r.n}.${r.c}`).join(' ');

test('Bunny Database: a re-added key column that makes two rows equal gives error 1062, and nothing is sent', { skip }, async () => {
	for (const create of [
		'CREATE TABLE r (id int NOT NULL, a int NOT NULL, UNIQUE KEY u (a))',
		'CREATE TABLE r (id int NOT NULL, a int NOT NULL, PRIMARY KEY (id, a), UNIQUE KEY u (a))',
	]) {
		const o = await bunnySite([create, 'INSERT INTO r VALUES (1, 1), (2, 2)']);
		const old = dump(o);
		const r = await bunny(o, ['ALTER TABLE r DROP a, ADD a int NOT NULL']);
		assert.equal(r.results[0].info?.[1][1], 1062, create + ': ' + r.results[0].error);
		assert.equal(o.batches.length, 0, create);
		assert.deepEqual(dump(o), old, create);
		o.close();
	}
});

test('Bunny Database: an expression default under a kept key that the other columns cannot tell apart leaves nothing behind', { skip }, async () => {
	for (const [create, rows] of [
		['CREATE TABLE r (a int NOT NULL, v int NOT NULL, PRIMARY KEY (a))', 'INSERT INTO r VALUES (1, 10), (2, 20)'],
		['CREATE TABLE r (a int NOT NULL, v int NOT NULL, PRIMARY KEY (a, v))', 'INSERT INTO r VALUES (1, 10), (2, 10)'],
		['CREATE TABLE r (a int, v int NOT NULL, UNIQUE KEY u (a))', 'INSERT INTO r VALUES (1, 10), (2, 20)'],
		['CREATE TABLE r (a int, v int NOT NULL, UNIQUE KEY u (a, v))', 'INSERT INTO r VALUES (1, 10), (2, 10)'],
	]) {
		const o = await bunnySite([create, rows]);
		const old = dump(o);
		const r = await bunny(o, ['ALTER TABLE r DROP a, ADD a int DEFAULT (1+1)']);
		// The values are not known before the batch, so the copy in it stops on the key. The batch answers with the
		// error of the database, which the driver gives as 1105.
		assert.equal(r.results[0].info?.[1][1], 1105, create + ': ' + r.results[0].error);
		assert.match(r.results[0].error, /UNIQUE constraint failed/, create);
		assert.equal(o.batches.length, 1, create);
		assert.deepEqual(dump(o), old, create);
		assert.equal(o.keys(), 1, create);
		o.close();
	}
});

test('Bunny Database: an expression default under a kept key works when the other columns tell the rows apart', { skip }, async () => {
	for (const [create, keys] of [
		['CREATE TABLE r (a int NOT NULL, v int NOT NULL, PRIMARY KEY (a, v))', 'PRIMARY.a PRIMARY.v'],
		['CREATE TABLE r (a int, v int NOT NULL, UNIQUE KEY u (a, v))', 'u.a u.v'],
	]) {
		const extra = [create, 'INSERT INTO r VALUES (1, 10), (2, 20)'];
		const sql = 'ALTER TABLE r DROP a, ADD a int DEFAULT (1+1)';
		const one = await bunnySite(extra);
		const plain = await bunny(one, [sql], 'plain');
		const two = await bunnySite(extra);
		const batch = await bunny(two, [sql]);
		assert.equal(batch.results[0].ok, true, create + ': ' + batch.results[0].error);
		assert.deepEqual(batch.results, plain.results, create);
		assert.deepEqual(dump(two), dump(one), create);
		assert.equal(two.batches.length, 1, create);
		assert.deepEqual(two.d.prepare('SELECT a, v FROM r ORDER BY v').all().map((r) => [r.a, r.v]), [[2, 10], [2, 20]], create);
		assert.equal(recordedKeys(two), keys, create);
		// The key is there in the table too.
		assert.throws(() => two.d.exec('INSERT INTO r (a, v) VALUES (2, 10)'), /UNIQUE constraint failed/, create);
		one.close();
		two.close();
	}
});
