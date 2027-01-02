// node --test runtime/tests/driver-rebuild-list.test.mjs  (pagefeather#4863, pagefeather#5149; needs the driver checkout
// build.sh fetches).
// A copy of the pinned driver is patched with php/patch-rebuild-list.py, as build.sh does. driver-rebuild-list.php runs
// it on D1_PDO; this process answers each message with index/php-message.mjs on node:sqlite. The fake storage opens a
// transaction at the first write and ends it at sync(), as a Durable Object does: SQLite then ignores PRAGMA foreign_keys.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createDbState, createFaultState, resettable, resetIfForeignKeysOff } from '../index/db-bridge.mjs';
import { classifyObjectError, isResetKind, objectErrorOutcome, shouldRetryObjectError, FOREIGN_KEYS_RESET_TEXT } from '../object-error.mjs';
import { lossKindOf, writeLossResponse } from '../write-loss.mjs';
import { routePhpMessage } from '../index/php-message.mjs';
import { RUN_ENDED_REPLY } from '../index/pure.mjs';
import { createUndoLog } from '../undo-log.mjs';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const plugin = here('../build/cache/sqlite-database-integration/packages/plugin-sqlite-database-integration');
const skip = existsSync(plugin) ? false : 'no driver checkout (run build.sh)';
if (skip && process.env.REQUIRE_REAL_DRIVER === '1') throw new Error('not there: ' + plugin);
const engineFile = 'wp-includes/database/sqlite/class-wp-mysql-on-sqlite.php';
const patch = (file, name = 'patch-rebuild-list') => spawnSync('python3', ['-I', here(`../php/${name}.py`), file], { encoding: 'utf8' }).status;

let work;
const drivers = {};
before(() => {
	if (skip) return;
	work = mkdtempSync(join(tmpdir(), 'rebuild-list-'));
	// 'raw' has no patch: it leaves the key rows that a site can hold today (pagefeather#5181).
	// 'prior' is 'patched' without the leftover copy patch (pagefeather#5245).
	for (const name of ['unpatched', 'patched', 'raw', 'prior']) {
		drivers[name] = join(work, name);
		mkdirSync(drivers[name]);
		// cp -RL as build.sh does: wp-includes/database is a link.
		assert.equal(spawnSync('cp', ['-RL', plugin + '/.', drivers[name]]).status, 0, 'cp -RL');
	}
	// As build.sh: the refusal of a temporary table (#5180) goes on before the list.
	for (const name of ['unpatched', 'patched', 'prior']) assert.equal(patch(join(drivers[name], engineFile), 'patch-temp-table'), 0, 'the temporary table patch applies');
	for (const name of ['patched', 'prior']) assert.equal(patch(join(drivers[name], engineFile)), 0, 'the patch applies to the pinned driver');
	// Both drivers get the CHECK patch (pagefeather#5169): 'unpatched' is the driver without the list.
	for (const name of ['unpatched', 'patched', 'prior']) assert.equal(patch(join(drivers[name], engineFile), 'patch-check-rows'), 0, 'the CHECK patch applies too');
	for (const name of ['unpatched', 'patched', 'prior']) assert.equal(patch(join(drivers[name], engineFile), 'patch-column-order'), 0, 'the column order patch applies too');
	for (const name of ['patched', 'prior']) assert.equal(patch(join(drivers[name], engineFile), 'patch-drop-self-ref'), 0, 'the drop patch applies too');
	for (const name of ['patched', 'prior']) assert.equal(patch(join(drivers[name], engineFile), 'patch-rename'), 0, 'the rename patch applies too');
	for (const name of ['patched', 'prior']) assert.equal(patch(join(drivers[name], engineFile), 'patch-fk-index'), 0, 'the foreign key index patch applies too');
	// 'answers' also has the patch that gives RENAME COLUMN its rebuild (pagefeather#5188). Other tests of this file want
	// the ALTER answers of the driver without it.
	drivers.answers = join(work, 'answers');
	assert.equal(spawnSync('cp', ['-R', drivers.patched, drivers.answers]).status, 0, 'cp -R');
	assert.equal(patch(join(drivers.answers, engineFile), 'patch-alter-answers'), 0, 'the ALTER answer patch applies too');
	for (const name of ['patched', 'answers']) assert.equal(patch(join(drivers[name], engineFile), 'patch-leftover-copies'), 0, 'the leftover copy patch applies too');
	for (const name of ['patched', 'answers']) assert.equal(patch(join(drivers[name], engineFile), 'patch-fk-checks'), 0, 'the foreign key checks patch applies too');
});
after(() => { if (work) rmSync(work, { recursive: true, force: true }); });

// A database file with the object's sql.exec and storage shapes. onWrite sees each statement that is not a read, onRead
// each read; both may throw.
function openObject(file) {
	const d = new DatabaseSync(file, { limits: { sqlLength: 100000 } }); // the object refuses a longer statement
	const o = { d, onWrite: null, onRead: null, onSync: null, syncs: 0, resets: [] };
	const commit = () => { if (d.isTransaction) d.exec('COMMIT'); };
	const exec = (sql, ...params) => {
		if (!/^\s*(SELECT|PRAGMA)\b/i.test(sql)) {
			if (!d.isTransaction) d.exec('BEGIN');
			if (o.onWrite) o.onWrite(sql);
		} else if (o.onRead) o.onRead(sql);
		const st = d.prepare(sql);
		const cols = st.columns().map((c) => c.name);
		let rows = [];
		let changes = 0;
		if (cols.length) { st.setReturnArrays(true); rows = st.all(...params); } else changes = Number(st.run(...params).changes);
		return { columnNames: cols, rowsRead: rows.length, rowsWritten: changes, raw: () => rows[Symbol.iterator](), toArray: () => rows.map((r) => Object.fromEntries(cols.map((c, i) => [c, r[i]]))), one: () => Object.fromEntries(cols.map((c, i) => [c, rows[0][i]])) };
	};
	o.storage = {
		async sync() { o.syncs++; if (o.onSync) await o.onSync(o.syncs); commit(); },
		transactionSync(fn) {
			if (!d.isTransaction) d.exec('BEGIN'); // the object's implicit transaction holds it until the next sync()
			d.exec('SAVEPOINT ts');
			try { const r = fn(); d.exec('RELEASE ts'); return r; } catch (e) { d.exec('ROLLBACK TO ts'); d.exec('RELEASE ts'); throw e; }
		},
	};
	o.db = { exec, databaseSize: 4096 };
	o.close = () => { commit(); d.close(); };
	resettable(o.storage, (why) => o.resets.push(why));
	return o;
}

function workerState(o, undoLog = null) {
	const dbState = createDbState();
	Object.assign(dbState, { sqlDb: o.db, sqlStorage: o.storage, undoLog });
	return { runEpoch: 0, dbState, undo: () => dbState.undoLog, fault: createFaultState(), stats: { calls: 0, ms: 0, log: [], rowsRead: 0, rowsWritten: 0, dbTables: {} }, ENV: {}, phpLock: { progress() {} }, mailState: {}, noteFailure() {} };
}

// One PHP run. stopAt: PHP dies before message number stopAt (counted from the first statement) reaches the object.
async function run(o, statements, { mode = 'list', driver = 'patched', stopAt = 0, state = workerState(o), epoch = 0, wpdb = false, fatalAt = () => false, stopWith = '@fatal', nest = null, hooks = {}, known = null } = {}) {
	const php = spawn('php', [here('./driver-rebuild-list.php'), drivers[driver], mode, JSON.stringify(statements), wpdb ? 'wpdb' : ''], { stdio: ['pipe', 'pipe', 'pipe'] });
	let err = '';
	const complaints = []; // a warning inside a statement leaves its reply ok
	php.stderr.on('data', (c) => { err += c; });
	php.stdin.on('error', () => {});
	const closed = new Promise((resolve) => php.on('close', resolve));
	const results = [];
	const nested = [];
	const messages = [];
	let ready = false;
	let count = 0;
	let stopped = false;
	for await (const line of createInterface({ input: php.stdout })) {
		if (line === '@ready') ready = true;
		else if (line.startsWith('@result ')) results.push(JSON.parse(line.slice(8)));
		else if (line.startsWith('@nested ')) nested.push(JSON.parse(line.slice(8)));
		else if (line.startsWith('@call ')) {
			if (ready && ++count === stopAt) { stopped = true; php.kill('SIGKILL'); break; }
			const raw = line.slice(6);
			const sent = JSON.parse(raw);
			if (sent.test_do) { count--; hooks[sent.test_do](); php.stdin.write('{}\n'); continue; }
			if (ready) messages.push(sent);
			if (ready && fatalAt(JSON.parse(raw))) { fatalAt = () => false; php.stdin.write(stopWith + '\n'); continue; }
			const reply = await routePhpMessage(state, raw, epoch);
			if (nest && ready && count === nest.at) php.stdin.write('@nest ' + JSON.stringify(nest.statements) + '\n');
			php.stdin.write(reply.replace(/\n/g, ' ') + '\n');
		} else {
			err += line + '\n';
			if (/(Warning|Notice|Deprecated): /.test(line) && !known?.test(line)) complaints.push(line);
		}
	}
	const status = await closed;
	assert.deepEqual(complaints, [], 'PHP said nothing');
	if (!stopped) assert.equal(status, statements.includes('@fatal') || statements.includes('@throw') ? 255 : 0, err);
	return { results, messages, count, nested };
}

const q = (name) => '"' + String(name).replace(/"/g, '""') + '"';
const stable = (s) => String(s).replace(/(_wp_sqlite_tmp_|\btmp_)[0-9a-z_]*?[0-9a-f]{8,}/g, '$1X');
// The user's tables as the database holds them: schema text, columns, indexes, and every row with its rowid.
function tables(o) {
	const out = {};
	for (const t of o.d.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name").all()) {
		out[t.name] = {
			sql: stable(t.sql),
			indexes: o.d.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? ORDER BY name").all(t.name).map((r) => stable(r.sql)),
			rows: o.d.prepare(`SELECT rowid AS "#rowid", * FROM ${q(t.name)} ORDER BY rowid`).all().map((r) => JSON.stringify(r)),
		};
	}
	out['#sequence'] = o.d.prepare("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_sequence'").get()
		? o.d.prepare("SELECT name, seq FROM sqlite_sequence WHERE name NOT LIKE '\\_%' ESCAPE '\\' ORDER BY name").all().map((r) => r.name + ':' + r.seq) : [];
	return out;
}
const foreignKeys = (o) => o.d.prepare('PRAGMA foreign_keys').get().foreign_keys;

const SETUP = [
	"CREATE TABLE p (id bigint unsigned NOT NULL AUTO_INCREMENT, v varchar(40) DEFAULT '_wp_sqlite_mysql_information_schema_' COMMENT '_wp_sqlite_mysql_information_schema_', n int, PRIMARY KEY (id), KEY k (v))",
	"INSERT INTO p (v, n) VALUES ('a', 1), ('a', 2), ('b', 3), ('gone', 4)",
	"DELETE FROM p WHERE v = 'gone'",
	'CREATE TABLE q (id int PRIMARY KEY, v text)',
	"INSERT INTO q VALUES (1, 'one'), (2, 'two')",
];
const CHILDREN = [
	'CREATE TABLE cascade_child (id int PRIMARY KEY, pid bigint unsigned, FOREIGN KEY (pid) REFERENCES p (id) ON DELETE CASCADE)',
	'INSERT INTO cascade_child VALUES (1, 1), (2, 2)',
	'CREATE TABLE plain_child (id int PRIMARY KEY, pid bigint unsigned, FOREIGN KEY (pid) REFERENCES p (id))',
	'INSERT INTO plain_child VALUES (1, 3)',
];
const seeds = new Map();
let files = 0;
// A fresh copy of a database after the setup statements. The driver builds it once for each setup.
async function seeded(statements) {
	const key = JSON.stringify(statements);
	if (!seeds.has(key)) {
		const file = join(work, 'seed-' + seeds.size);
		const o = openObject(file);
		const r = await run(o, statements);
		assert.deepEqual(r.results.filter((x) => !x.ok), [], 'the setup runs');
		o.close();
		seeds.set(key, file);
	}
	const file = join(work, 'case-' + ++files);
	copyFileSync(seeds.get(key), file);
	return openObject(file);
}

// name -> [statements, setup]
const CHANGES = {
	'add column': [['ALTER TABLE p ADD COLUMN extra int']],
	'modify column': [['ALTER TABLE p MODIFY n bigint']],
	'rename column': [['ALTER TABLE p CHANGE n amount int']],
	'drop column': [['ALTER TABLE p DROP COLUMN n']],
	'add unique, duplicates': [['ALTER TABLE p ADD UNIQUE KEY uv (v)']],
	'drop primary key': [['ALTER TABLE q DROP PRIMARY KEY']],
	'rename table': [['RENAME TABLE q TO q2']],
	'rename to a name of the same length': [['RENAME TABLE p TO r']],
	'rename two tables': [['RENAME TABLE p TO p_old, q TO p']],
	'alter rename': [['ALTER TABLE p RENAME TO p2'], [...SETUP, ...CHILDREN]],
	'rename index': [['ALTER TABLE p RENAME INDEX k TO k2']],
	'truncate': [['TRUNCATE TABLE p']],
	'create table': [['CREATE TABLE made (id int NOT NULL AUTO_INCREMENT, a varchar(10), PRIMARY KEY (id), KEY a (a), UNIQUE KEY u (a)) AUTO_INCREMENT=50']],
	'create index': [['CREATE INDEX nn ON p (n)']],
	'drop index': [['DROP INDEX k ON p']],
	'drop two tables': [['DROP TABLE p, q']],
	'optimize two tables': [['OPTIMIZE TABLE p, q']],
	'repair': [['REPAIR TABLE p']],
};
const READ_BACK = ['SHOW TABLES', 'SHOW CREATE TABLE p', 'SHOW CREATE TABLE q'];
const answers = (r) => stable(JSON.stringify(r.results.map((x) => (x.ok ? x.rows : x.error))));

test('build.sh runs the patch on the driver it ships', () => {
	assert.match(readFileSync(here('../build.sh'), 'utf8'), /^python3 php\/patch-rebuild-list\.py "\$wp\/wp-content\/plugins\/sqlite-database-integration\/wp-includes\/database\/sqlite\/class-wp-mysql-on-sqlite\.php"$/m);
	assert.match(readFileSync(here('../index/boot.mjs'), 'utf8'), /PHP_IN_DO === 'on' && ctx\.env\.DB_IN_DO === 'on'\) lines\.push\(`define\('JS_SQL_LIST', true\);`\)/);
});

// On the site, PHP prints a notice into the response: login and every header after it fail. run() below masks
// deprecations and reads only its own lines, so no other test sees one.
test('the patched driver and the PHP beside it load with no message at E_ALL', { skip }, () => {
	for (const driver of ['unpatched', 'patched']) {
		const files = [join(drivers[driver], 'wp-includes/database/load.php'), here('../php/d1-dialect.php'), here('../php/d1-pdo.php')];
		const code = files.map((f) => `require ${JSON.stringify(f)};`).join('') + 'new ReflectionClass("WP_MySQL_On_SQLite");';
		const r = spawnSync('php', ['-d', 'error_reporting=-1', '-d', 'display_errors=1', '-r', code], { encoding: 'utf8' });
		assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', ''], driver);
	}
});

test('the patch stops when its text is not there', { skip }, () => {
	const file = join(drivers.patched, engineFile);
	const patched = readFileSync(file, 'utf8');
	assert.notEqual(patch(file), 0);
	assert.equal(readFileSync(file, 'utf8'), patched);
});

test('a connection without the list sends the same statements as the unpatched driver (D1, Bunny, Deno)', { skip, timeout: 60000 }, async () => {
	// The last three: a temporary drop reads no key of the permanent table of that name. RENAME is refused unpatched (#5188),
	// and TRUNCATE of a parent only by the patch (#5242).
	const statements = [...SETUP, ...Object.values(CHANGES).flatMap(([s]) => (s[0].startsWith('DROP TABLE') || /\bRENAME\b|^TRUNCATE/.test(s[0]) ? [] : s)), SELF, SELF_ROWS, 'DROP TEMPORARY TABLE IF EXISTS s', 'DROP TEMPORARY TABLE s'];
	const sent = [];
	for (const driver of ['unpatched', 'prior']) {
		const o = openObject(':memory:');
		const r = await run(alone(o), statements, { mode: 'plain', driver });
		// The reads of the 1553 check (pagefeather#5236) come before a dropped key: they change nothing.
		const read = /^SELECT (table_name, constraint_name, column_name, referenced_table_name|column_name, character_maximum_length|index_name, column_name, non_unique)/;
		// And the probes of a referenced table (pagefeather#5230): the catalog, then SQLite's keys, then for a parent read, OFF, read, ON.
		const probe = /^SELECT r\.table_name FROM .*referential_constraints|^SELECT m\.name, f\."table" FROM sqlite_master/;
		const kept = [];
		for (let i = 0; i < r.messages.length; i++) {
			const m = r.messages[i];
			if (driver === 'prior' && probe.test(m.sql)) {
				const next = r.messages.slice(i + 1, i + 5).map((x) => x.sql.trim());
				if (next.join('|') === 'PRAGMA foreign_keys|PRAGMA foreign_keys = OFF|PRAGMA foreign_keys|PRAGMA foreign_keys = ON') i += 4;
				continue;
			}
			// After a refused step the patched driver puts the setting back and the pinned one leaves it off, so from there
			// on only one of them checks and turns it on. Neither message is compared.
			if (m.sql === 'PRAGMA foreign_key_check' || m.sql === 'PRAGMA foreign_keys = ON') continue;
			if (!(driver === 'prior' && read.test(m.sql))) kept.push(stable(JSON.stringify(m)));
		}
		sent.push(kept);
		o.close();
	}
	assert.ok(sent[0].length > 200);
	assert.deepEqual(sent[1], sent[0]);
});

test('each table change gives the same answers, tables and rows as one statement at a time', { skip, timeout: 60000 }, async () => {
	for (const [name, [statements]] of Object.entries(CHANGES)) {
		const got = [];
		for (const mode of ['plain', 'list']) {
			const o = await seeded(SETUP);
			const before = tables(o);
			const r = await run(o, [...statements, ...READ_BACK], { mode });
			// One statement at a time, the driver's PRAGMA ON after a write is ignored and foreign keys stay off.
			if (mode === 'list') assert.equal(foreignKeys(o), 1, name);
			got.push({ before, answers: answers(r), after: tables(o), lists: r.messages.filter((m) => m.list).length });
			o.close();
		}
		const [plain, list] = got;
		assert.equal(plain.lists, 0, name);
		// TRUNCATE is one DELETE: nothing to join.
		assert.equal(list.lists > 0, name !== 'truncate', name + ' sends a list');
		if (name === 'add unique, duplicates') {
			// One at a time, the refused index leaves the rebuilt table with no index, and the catalog with the refused
			// key. The list leaves both as they were.
			assert.notDeepEqual(plain.after.p, plain.before.p);
			assert.deepEqual(list.after, list.before, name);
			assert.match(plain.answers, /UNIQUE KEY `uv`/);
			assert.doesNotMatch(list.answers, /UNIQUE KEY `uv`/);
		} else {
			assert.deepEqual(list.answers, plain.answers, name);
			assert.deepEqual(list.after, plain.after, name);
		}
	}
});

test('a fault at each write, and a PHP stop at each message, leave each table whole', { skip, timeout: 120000 }, async () => {
	for (const name of ['add column', 'add unique, duplicates', 'create table', 'optimize two tables', 'drop two tables']) {
		const [statements] = CHANGES[name];
		const clean = await seeded(SETUP);
		const before = tables(clean);
		const messages = (await run(clean, statements)).count;
		const done = tables(clean);
		clean.close();
		// A statement of the list can change more than one table only for DROP of two tables, which the driver sends as one list.
		const whole = (o, at) => {
			const now = tables(o);
			for (const table of new Set([...Object.keys(before), ...Object.keys(done)])) {
				if (table === '#sequence') continue;
				const is = JSON.stringify(now[table]);
				assert.ok(is === JSON.stringify(before[table]) || is === JSON.stringify(done[table]), `${name}, ${at}: ${table} is ${is}`);
			}
			assert.equal(foreignKeys(o), 1, `${name}, ${at}`);
		};
		for (let k = 1; k <= messages; k++) {
			const o = await seeded(SETUP);
			await run(o, statements, { stopAt: k });
			whole(o, 'PHP stop at message ' + k);
			o.close();
		}
		for (let k = 1; ; k++) {
			const o = await seeded(SETUP);
			let writes = 0;
			o.onWrite = () => { if (++writes === k) throw new Error('injected fault'); };
			await run(o, statements);
			o.onWrite = null;
			const hit = writes >= k;
			whole(o, 'fault at write ' + k);
			o.close();
			if (!hit) break;
		}
	}
});

test('pagefeather#5149: a rebuild of a parent keeps the child rows, and foreign keys are on again', { skip, timeout: 60000 }, async () => {
	const changes = ['ALTER TABLE p ADD COLUMN extra int', 'ALTER TABLE p MODIFY n bigint', 'OPTIMIZE TABLE p', 'REPAIR TABLE p'];
	for (const change of changes) {
		for (const children of [CHILDREN.slice(0, 2), CHILDREN.slice(2)]) {
			for (const first of [[], ["INSERT INTO q VALUES (3, 'three')"]]) {
				const o = await seeded([...SETUP, ...children]);
				const before = tables(o);
				const r = await run(o, [...first, change]);
				const last = r.results.at(-1);
				assert.ok(last.ok && !JSON.stringify(last.rows).includes('"Error"'), change + ' ' + JSON.stringify(last));
				const table = children[0].includes('cascade_child') ? 'cascade_child' : 'plain_child';
				assert.deepEqual(tables(o)[table], before[table], change);
				assert.equal(foreignKeys(o), 1, change);
				o.close();
			}
		}
	}
});

test('a plain DROP TABLE of a parent is refused or cascades as before', { skip, timeout: 60000 }, async () => {
	const got = [];
	for (const mode of ['plain', 'list']) {
		const o = await seeded([...SETUP, ...CHILDREN]);
		const r = await run(o, ['DROP TABLE p'], { mode });
		got.push([answers(r), tables(o), foreignKeys(o)]);
		o.close();
	}
	assert.equal(got[0][2], 1);
	assert.deepEqual(got[1], got[0]);
});

test('the foreign key check refuses a rebuild that breaks a key, and only that', { skip, timeout: 60000 }, async () => {
	const orphans = ['CREATE TABLE loose (id int PRIMARY KEY, pid bigint unsigned)', 'INSERT INTO loose VALUES (1, 1), (2, 99)'];
	const o = await seeded([...SETUP, ...orphans]);
	const before = tables(o);
	const refused = await run(o, ['ALTER TABLE loose ADD FOREIGN KEY (pid) REFERENCES p (id)']);
	assert.equal(refused.results[0].ok, false);
	assert.match(refused.results[0].error, /FOREIGN KEY constraint failed/);
	assert.deepEqual(tables(o), before);
	assert.equal(foreignKeys(o), 1);
	o.close();

	// Old orphans: written with foreign keys off, as an import does.
	const old = await seeded([...SETUP, ...CHILDREN]);
	old.d.exec('PRAGMA foreign_keys = OFF; INSERT INTO cascade_child VALUES (9, 99); PRAGMA foreign_keys = ON');
	for (const change of ['ALTER TABLE cascade_child ADD COLUMN extra int', 'ALTER TABLE p ADD COLUMN extra int']) {
		const r = await run(old, [change]);
		assert.equal(r.results[0].ok, true, change + ' ' + r.results[0].error);
	}
	assert.equal(old.d.prepare('SELECT COUNT(*) AS n FROM cascade_child').get().n, 3);
	old.close();

	// A child that points at the rebuilt parent: the parent column it needs goes away.
	const gone = await seeded([...SETUP, ...CHILDREN]);
	const kept = tables(gone);
	const r = await run(gone, ['ALTER TABLE p CHANGE id other bigint unsigned NOT NULL AUTO_INCREMENT']);
	assert.equal(foreignKeys(gone), 1);
	if (!r.results[0].ok) assert.deepEqual(tables(gone), kept);
	else assert.equal(gone.d.prepare('PRAGMA foreign_key_check').all().length, 0);
	gone.close();
});

test('the stall seam reads no item of a list unchecked, and the list is refused with its own text', async () => {
	for (const list of [[], [null], [null, { sql: 'CREATE TABLE stall_here (a)' }], 5]) {
		const o = openObject(':memory:');
		const state = workerState(o);
		Object.assign(state.fault, { stallAt: 'stall_here', stallAtMs: 1 });
		const reply = JSON.parse(await routePhpMessage(state, JSON.stringify({ list }), 0));
		assert.deepEqual(reply, { ok: false, error: 'a statement list is not valid' }, JSON.stringify(list));
		o.close();
	}
});

test('a long list runs, and a statement over 100 KB refuses the whole list', { skip, timeout: 60000 }, async () => {
	const o = await seeded(SETUP);
	const keys = Array.from({ length: 150 }, (_, i) => `KEY k${i} (a)`).join(', ');
	const many = await run(o, [`CREATE TABLE many (a int, ${keys})`]);
	assert.equal(many.results[0].ok, true, many.results[0].error);
	assert.equal(many.messages.find((m) => m.list).list.length, 151);
	const before = tables(o);
	const long = await run(o, [`ALTER TABLE p ADD COLUMN big varchar(100) DEFAULT '${'x'.repeat(100001)}'`]);
	assert.equal(long.results[0].ok, false);
	// D1_Dialect moves a long literal into a parameter, which CREATE TABLE cannot take: a syntax error, as before.
	assert.deepEqual(tables(o), before);
	assert.equal(foreignKeys(o), 1);
	o.close();
});

test('a second sync() that fails is never ok, and a database with foreign keys off stays off', { skip, timeout: 60000 }, async () => {
	for (const committedFirst of [false, true]) {
		const o = await seeded([...SETUP, ...CHILDREN]);
		o.onSync = (n) => { if (n === 2) { if (committedFirst) o.d.exec('COMMIT'); throw new Error('sync failed'); } };
		const r = await run(o, ['ALTER TABLE p ADD COLUMN extra int']);
		// The outcome on disk is unknown, so the object resets and the reply is not ok.
		assert.equal(o.resets.length, 1);
		assert.equal(r.results[0].ok, false);
		o.close();
	}

	// The driver turns foreign keys on when it starts, so this list goes to the handler with no driver.
	const off = openObject(':memory:');
	off.d.exec('PRAGMA foreign_keys = OFF');
	const list = [{ sql: 'CREATE TABLE z (a)', params: [] }];
	assert.equal(JSON.parse(await routePhpMessage(workerState(off), JSON.stringify({ list, rebuild: true, table: 'z' }), 0)).ok, true);
	assert.equal(foreignKeys(off), 0, 'a database with foreign keys off stays off');
	assert.equal(off.syncs, 0);
	off.close();
});

test('a run that ended changes nothing before the list, and after it says nothing of a rollback', { skip, timeout: 60000 }, async () => {
	for (const at of [1, 2]) {
		const o = await seeded([...SETUP, ...CHILDREN]);
		const before = tables(o);
		const state = workerState(o);
		o.onSync = (n) => { if (n === at) state.runEpoch++; };
		const r = await run(o, ['ALTER TABLE p ADD COLUMN extra int'], { state });
		assert.equal(r.results[0].ok, false);
		assert.ok(r.results[0].error.includes(JSON.parse(RUN_ENDED_REPLY).error), r.results[0].error);
		assert.equal(foreignKeys(o), 1);
		if (at === 1) assert.deepEqual(tables(o), before);
		else assert.ok(tables(o).p.sql.includes('extra'), 'the list was committed');
		assert.doesNotMatch(r.results[0].error, /rolled back/i);
		o.close();
	}
});

test('the undo log sees a list as it sees its first DDL statement', { skip, timeout: 60000 }, async () => {
	const got = [];
	for (const mode of ['plain', 'list']) {
		const o = await seeded(SETUP);
		const undo = createUndoLog({ stats: { txnOps: 0, undoRows: 0 }, log: () => {}, frames: true, forgetRequestCache: () => {} });
		undo.arm(o.db, 'req-1', o.storage);
		await run(o, ["INSERT INTO q VALUES (3, 'three')", 'ALTER TABLE p ADD COLUMN extra int', "INSERT INTO q VALUES (4, 'four')"], { mode, state: workerState(o, undo) });
		const status = undo.status(o.db, 'req-1');
		// One list is one commit point where three DDL statements were three; the readers ask only whether there is one.
		got.push([status && status.state, status && Number(status.points) > 0]);
		o.close();
	}
	assert.deepEqual(got[1], got[0]);
});

// ---- #4863: the repairs of the review of pagefeather#5162 ----
const CATALOG = ['tables', 'columns', 'statistics', 'table_constraints', 'referential_constraints', 'key_column_usage', 'check_constraints'];
const catalog = (o) => Object.fromEntries(CATALOG.map((t) => [t, o.d.prepare(`SELECT rowid AS "#rowid", * FROM _wp_sqlite_mysql_information_schema_${t} ORDER BY rowid`).all().map((r) => JSON.stringify(r))]));
const okOf = (r) => r.results.map((x) => (x.ok ? 'ok' : 'no'));

const REFUSED = {
	'ADD UNIQUE with duplicates': [['CREATE TABLE u (id int PRIMARY KEY, v int)', 'INSERT INTO u VALUES (1, 7), (2, 7)'], 'ALTER TABLE u ADD UNIQUE KEY uu (v)'],
	'ADD FOREIGN KEY with an orphan': [['CREATE TABLE fa (id int PRIMARY KEY)', 'CREATE TABLE u (id int PRIMARY KEY, v int)', 'INSERT INTO u VALUES (1, 7), (2, 7)'], 'ALTER TABLE u ADD CONSTRAINT uf FOREIGN KEY (v) REFERENCES fa (id)'],
	'CREATE UNIQUE INDEX with duplicates': [['CREATE TABLE u (id int PRIMARY KEY, v int)', 'INSERT INTO u VALUES (1, 7), (2, 7)'], 'CREATE UNIQUE INDEX uu ON u (v)'],
	'a CHECK added with the refused key': [['CREATE TABLE u (id int PRIMARY KEY, v int, CONSTRAINT kept CHECK (v > 0))', 'INSERT INTO u VALUES (1, 7), (2, 7)'], 'ALTER TABLE u ADD CONSTRAINT more CHECK (v > 1), ADD UNIQUE KEY uu (v)'],
};
for (const [name, [setup, refused]] of Object.entries(REFUSED)) {
	test(`a refused statement leaves the catalog as it was: ${name}`, { skip }, async () => {
		const o = await seeded(setup);
		const [before, wasTables] = [catalog(o), tables(o)];
		const r = await run(o, [refused]);
		assert.deepEqual(okOf(r), ['no']);
		assert.deepEqual(catalog(o), before);
		assert.deepEqual(tables(o), wasTables);
		const next = await run(o, ['ALTER TABLE u ADD COLUMN y int', 'INSERT INTO u (id, v, y) VALUES (3, 7, 1)', 'ALTER TABLE u ADD COLUMN w int', 'ALTER TABLE u DROP COLUMN y', 'OPTIMIZE TABLE u']);
		assert.deepEqual(next.results.filter((x) => !x.ok), []);
		assert.deepEqual(next.results.at(-1).rows.map((row) => row[2]), ['status']);
		o.close();
	});
}

// pagefeather#5242: the list that puts the catalog back is no change to undo. Sent to the driver object, not through $wpdb.
for (const [name, [setup, refused]] of Object.entries(REFUSED)) {
	for (const how of ['recover()', 'rollbackFrame()']) {
		test(`the catalog stays put back after ${how}: ${name}`, { skip }, async () => {
			const o = await seeded(setup);
			const [before, wasTables] = [catalog(o), tables(o)];
			const { undo, state } = armed(o);
			assert.deepEqual(okOf(await run(o, [refused], { state })), ['no']);
			if (how === 'rollbackFrame()') undo.rollbackFrame(o.db, o.storage);
			else createUndoLog({ stats: { txnOps: 0, undoRows: 0 }, log: () => {}, frames: true, forgetRequestCache: () => {} }).recover(o.db, o.storage);
			assert.deepEqual(catalog(o), before);
			assert.deepEqual(tables(o), wasTables);
			assert.deepEqual(okOf(await run(o, ['ALTER TABLE u ADD COLUMN y int'])), ['ok']);
			o.close();
		});
	}
}

test('a refused DROP TABLE of two tables keeps both in the catalog', { skip }, async () => {
	const o = await seeded(SETUP);
	const before = catalog(o);
	const r = await run(o, ['DROP TABLE p, nope, q', 'SHOW TABLES', 'SELECT COUNT(*) FROM p', 'CREATE TABLE IF NOT EXISTS p (id int)', 'SHOW COLUMNS FROM p']);
	assert.deepEqual(okOf(r), ['no', 'ok', 'ok', 'ok', 'ok']);
	assert.deepEqual(r.results[1].rows.flat(), ['p', 'q']);
	assert.deepEqual(r.results[4].rows.map((row) => row[0]), ['id', 'v', 'n']);
	assert.deepEqual(catalog(o), before);
	o.close();
});

const ORPHANS = ['CREATE TABLE fa (id int PRIMARY KEY)', 'CREATE TABLE fb (id int PRIMARY KEY)', 'INSERT INTO fa VALUES (1)', 'INSERT INTO fb VALUES (2)',
	'CREATE TABLE c (id int NOT NULL, a int, b int, PRIMARY KEY (id), CONSTRAINT k FOREIGN KEY (a) REFERENCES fa (id))'];
// An orphan from before: written with foreign keys off, as an import leaves it.
async function orphaned(setup, rows) {
	const o = await seeded(setup);
	o.d.exec('PRAGMA foreign_keys = OFF');
	for (const row of rows) o.d.exec(row);
	o.d.exec('PRAGMA foreign_keys = ON');
	return o;
}
test('an old orphan does not stop a change of rowid or of letter case', { skip }, async () => {
	for (const change of ['ALTER TABLE c MODIFY id int NOT NULL AUTO_INCREMENT', 'ALTER TABLE C ADD COLUMN z int']) {
		const o = await orphaned(ORPHANS, ['INSERT INTO c (id, a, b) VALUES (10, 9, 2)', 'INSERT INTO c (id, a, b) VALUES (20, 1, 2)']);
		const r = await run(o, [change]);
		assert.deepEqual(r.results.filter((x) => !x.ok), [], change);
		o.close();
	}
});
test('a swap of one broken key for another is refused', { skip }, async () => {
	const o = await orphaned(ORPHANS, ['INSERT INTO c (id, a, b) VALUES (10, 9, 9)']);
	const before = tables(o);
	const r = await run(o, ['ALTER TABLE c DROP FOREIGN KEY k, ADD CONSTRAINT k2 FOREIGN KEY (b) REFERENCES fb (id)']);
	assert.deepEqual(okOf(r), ['no']);
	assert.deepEqual(tables(o), before);
	o.close();
});
test('a child with a mismatched key does not stop the statement that repairs it', { skip }, async () => {
	const o = await seeded(['CREATE TABLE fa (id int)', 'CREATE TABLE c (id int PRIMARY KEY, a int)']);
	o.d.exec('DROP TABLE c');
	o.d.exec('CREATE TABLE c (id INTEGER PRIMARY KEY, a INTEGER REFERENCES fa (id))'); // no unique key on fa.id
	const r = await run(o, ['ALTER TABLE fa ADD PRIMARY KEY (id)']);
	assert.deepEqual(r.results.filter((x) => !x.ok), []);
	o.close();
});

test('OPTIMIZE TABLE of a table the dialect cannot rewrite gives an error row', { skip }, async () => {
	const o = await seeded(['CREATE TABLE u (id int PRIMARY KEY, v text)']);
	o.d.exec("UPDATE _wp_sqlite_mysql_information_schema_columns SET COLUMN_DEFAULT = 'lower(x) REGEXP 1', EXTRA = 'DEFAULT_GENERATED' WHERE TABLE_NAME = 'u' AND COLUMN_NAME = 'v'");
	const r = await run(o, ['OPTIMIZE TABLE u']);
	assert.deepEqual(r.results.map((x) => x.ok), [true], JSON.stringify(r.results));
	assert.match(JSON.stringify(r.results[0].rows), /"Error","D1 dialect: /);
	o.close();
});

const REBUILD = JSON.stringify({ list: [{ sql: 'CREATE TABLE t2 (id int)', params: [] }, { sql: 'DROP TABLE t', params: [] }, { sql: 'ALTER TABLE t2 RENAME TO t', params: [] }], rebuild: true, table: 't' });
function rebuilt() {
	const o = openObject(':memory:');
	o.d.exec('CREATE TABLE t (id int)');
	const state = workerState(o);
	const noted = [];
	state.noteFailure = (f) => noted.push(f.error);
	return { o, state, noted, send: () => routePhpMessage(state, REBUILD, 0).then(JSON.parse) };
}
test('a throw at the foreign key pragmas is answered, noted, and leaves them on', async () => {
	for (const at of ['PRAGMA foreign_keys', 'PRAGMA foreign_keys = OFF', 'read after OFF']) {
		const { o, state, noted, send } = rebuilt();
		const exec = o.db.exec;
		let off = false;
		let thrown = false;
		state.dbState.sqlDb = { exec(sql, ...params) {
			const hit = at === 'read after OFF' ? off && sql === 'PRAGMA foreign_keys' : sql === at;
			if (sql === 'PRAGMA foreign_keys = OFF') off = true;
			if (hit && !thrown) { thrown = true; throw new Error('boom at ' + at); }
			return exec(sql, ...params);
		} };
		const reply = await send();
		assert.equal(reply.ok, false, at);
		assert.match(reply.error, /^boom/, at);
		assert.deepEqual(noted, ['boom at ' + at]);
		assert.equal(foreignKeys(o), 1, at);
		assert.equal(resetIfForeignKeysOff(o.storage), false, at);
		o.close();
	}
});
test('a second sync() that fails resets the object and is never ok', async () => {
	const { o, send } = rebuilt();
	o.onSync = (n) => { if (n === 2) throw new Error('sync failed'); };
	const reply = await send();
	assert.deepEqual([reply.ok, reply.error], [false, FOREIGN_KEYS_RESET_TEXT]);
	assert.deepEqual(o.resets, [FOREIGN_KEYS_RESET_TEXT]);
	o.close();
});
test('the PHP lock hears of progress after the list, before the second sync()', async () => {
	const { o, state, send } = rebuilt();
	const seen = [];
	state.phpLock = { progress: () => seen.push('progress') };
	o.onSync = (n) => seen.push('sync ' + n);
	assert.equal((await send()).ok, true);
	assert.deepEqual(seen, ['progress', 'sync 1', 'progress', 'sync 2']);
	o.close();
});
test('the reset text is a reset kind: a POST is told the change may be saved, a GET is sent once more', () => {
	const kind = classifyObjectError(new Error(FOREIGN_KEYS_RESET_TEXT));
	assert.equal(kind, 'table-change');
	assert.equal(isResetKind(kind), true);
	const request = (method) => new Request('https://x.test/', { method });
	assert.equal(objectErrorOutcome(kind, request('POST')), 'write-loss');
	assert.equal(shouldRetryObjectError(kind, request('GET'), 0), true);
	const loss = writeLossResponse('unknown', true, kind);
	assert.equal(lossKindOf(new Headers(loss.headers)), kind);
});

// ---- #4863: the recheck of the catalog put-back ----
const CHECKED = ['CREATE TABLE a (id int PRIMARY KEY, v int, CONSTRAINT ca CHECK (v > 0))', 'INSERT INTO a VALUES (1, 1)', 'CREATE TABLE b (id int)'];
const CHECK_REFUSED = {
	'DROP TABLE with a named CHECK': [CHECKED, 'DROP TABLE a, nope'],
	'DROP TABLE with an unnamed CHECK': [['CREATE TABLE a (id int PRIMARY KEY, v int CHECK (v > 0))', 'INSERT INTO a VALUES (1, 1)'], 'DROP TABLE a, nope'],
	'DROP of a parent with a CHECK and child rows': [['CREATE TABLE a (id int PRIMARY KEY, v int, CONSTRAINT ca CHECK (v > 0))', 'INSERT INTO a VALUES (1, 1)', 'CREATE TABLE c (id int PRIMARY KEY, a int, FOREIGN KEY (a) REFERENCES a (id))', 'INSERT INTO c VALUES (1, 1)'], 'DROP TABLE a'],
	'CREATE TABLE with the CHECK name of another table': [CHECKED, 'CREATE TABLE d (id int, v int, CONSTRAINT ca CHECK (v > 1))'],
	'ADD CONSTRAINT with the CHECK name of another table': [CHECKED, 'ALTER TABLE b ADD CONSTRAINT ca CHECK (id > 1)'],
};
for (const [name, [setup, refused]] of Object.entries(CHECK_REFUSED)) {
	test(`a refused statement keeps every CHECK row: ${name}`, { skip }, async () => {
		const o = await seeded(setup);
		const [before, wasTables] = [catalog(o), tables(o)];
		const r = await run(o, [refused]);
		assert.deepEqual(okOf(r), ['no'], JSON.stringify(r.results));
		assert.deepEqual(catalog(o), before);
		assert.deepEqual(tables(o), wasTables);
		const next = await run(o, ['ALTER TABLE a ADD COLUMN z int', 'INSERT INTO a (id, v) VALUES (5, -5)']);
		assert.deepEqual(okOf(next), ['ok', 'no'], JSON.stringify(next.results));
		assert.match(next.results[1].error, /CHECK/i);
		o.close();
	});
}

test('some hundreds of CHECK rows are put back', { skip, timeout: 60000 }, async () => {
	const checks = (t) => Array.from({ length: 30 }, (_, i) => `CONSTRAINT c${t}_${i} CHECK (v > -${i + 1})`).join(', ');
	const o = await seeded(Array.from({ length: 12 }, (_, t) => `CREATE TABLE t${t} (id int PRIMARY KEY, v int, ${checks(t)})`));
	const before = catalog(o);
	assert.equal(before.check_constraints.length, 360);
	const r = await run(o, ['DROP TABLE t0, t1, t2, nope']);
	assert.deepEqual(okOf(r), ['no']);
	assert.deepEqual(catalog(o), before);
	// One DELETE of the CHECK rows, and each row once, however many tables the statement names.
	const put = r.messages.filter((m) => m.list).at(-1).list;
	assert.equal(put.filter((s) => /^DELETE FROM .*check_constraints/.test(s.sql)).length, 1);
	assert.equal(put.filter((s) => /^INSERT INTO .*check_constraints/.test(s.sql)).length, 360);
	o.close();
});

// The write of the new AUTO_INCREMENT value comes after the list, on its own. Fail that one.
function failSequence(o) {
	let inList = false;
	const state = workerState(o);
	const transactionSync = o.storage.transactionSync;
	o.storage.transactionSync = (fn) => { inList = true; try { return transactionSync(fn); } finally { inList = false; } };
	state.dbState.sqlDb = { exec(sql, ...params) {
		if (!inList && /^\s*(INSERT|UPDATE)\b[^]*sqlite_sequence/i.test(sql)) throw new Error('boom at the sequence');
		return o.db.exec(sql, ...params);
	} };
	return state;
}
test('a failure after the list was saved keeps the new catalog: CREATE TABLE', { skip }, async () => {
	const o = await seeded([]);
	const r = await run(o, ['CREATE TABLE s (id int NOT NULL AUTO_INCREMENT PRIMARY KEY, v int) AUTO_INCREMENT=50'], { state: failSequence(o) });
	assert.deepEqual(okOf(r), ['no']);
	assert.match(r.results[0].error, /boom at the sequence/);
	const next = await run(o, ['SHOW TABLES', 'INSERT INTO s (v) VALUES (1)']);
	assert.deepEqual(okOf(next), ['ok', 'ok'], JSON.stringify(next.results));
	assert.deepEqual(next.results[0].rows.flat(), ['s']);
	o.close();
});
test('a failure after the list was saved keeps the new catalog: ADD COLUMN', { skip }, async () => {
	const o = await seeded(['CREATE TABLE s (id int NOT NULL AUTO_INCREMENT PRIMARY KEY, v int)', 'INSERT INTO s (v) VALUES (1)']);
	const r = await run(o, ['ALTER TABLE s ADD COLUMN z int, AUTO_INCREMENT=50'], { state: failSequence(o) });
	assert.match(r.results[0].error || '', /boom at the sequence/);
	const next = await run(o, ['UPDATE s SET z = 7', 'ALTER TABLE s ADD COLUMN w int', 'SELECT z FROM s']);
	assert.deepEqual(okOf(next), ['ok', 'ok', 'ok'], JSON.stringify(next.results));
	assert.deepEqual(next.results[2].rows.flat().map(Number), [7]);
	o.close();
});

test('a broken row for another parent column does not pass for the old one', { skip }, async () => {
	const o = await orphaned(['CREATE TABLE fa (id int PRIMARY KEY, u int, UNIQUE KEY u (u))', 'INSERT INTO fa VALUES (1, 2)',
		'CREATE TABLE c (id int PRIMARY KEY, a int, CONSTRAINT k FOREIGN KEY (a) REFERENCES fa (id))'], ['INSERT INTO c (id, a) VALUES (10, 9)']);
	const before = tables(o);
	const r = await run(o, ['ALTER TABLE c DROP FOREIGN KEY k, ADD CONSTRAINT k2 FOREIGN KEY (a) REFERENCES fa (u)']);
	assert.deepEqual(okOf(r), ['no'], JSON.stringify(r.results));
	assert.deepEqual(tables(o), before);
	o.close();
});

test('a second list is refused while a rebuild has foreign keys off', async () => {
	const { o, send, noted } = rebuilt();
	let letGo;
	o.onSync = (n) => (n === 2 ? new Promise((r) => { letGo = r; }) : undefined);
	const first = send();
	while (!letGo) await new Promise((r) => setImmediate(r));
	const second = await send();
	assert.equal(second.ok, false);
	assert.match(second.error, /another table rebuild/);
	assert.equal(noted.length, 1);
	letGo();
	assert.equal((await first).ok, true);
	o.close();
});

// ---- #4863, the second part: the frame commits inside the list, and the catalog stays in step ----
const NEW_ROW = "INSERT INTO q VALUES (9, 'nine')";
// A request with an armed undo log, as b-dosql runs it: $wpdb announces each DDL with txn 'ddl'.
function armed(o, log = () => {}) {
	const undo = createUndoLog({ stats: { txnOps: 0, undoRows: 0 }, log, frames: true, forgetRequestCache: () => {} });
	undo.arm(o.db, 'req-1', o.storage);
	const state = workerState(o, undo);
	state.noted = [];
	state.noteFailure = (f) => state.noted.push(f.error);
	return { undo, state };
}
const nines = (o) => o.d.prepare('SELECT COUNT(*) AS n FROM q WHERE id = 9').get().n;
const logged = (o) => o.d.prepare('SELECT COUNT(*) AS n FROM _wp_undo').get().n;
const isPutBack = (m) => !!m.list && /^DELETE FROM .*check_constraints/.test(m.list[0].sql);
const ADD = 'ALTER TABLE p ADD COLUMN extra int';
const DUP = 'ALTER TABLE p ADD UNIQUE KEY uv (v)';
async function states(statement) {
	const o = await seeded(SETUP);
	const before = { catalog: catalog(o), tables: tables(o) };
	await run(o, [statement]);
	const after = { catalog: catalog(o), tables: tables(o) };
	o.close();
	return { before, after };
}
const listMessage = async (statements, options) => {
	const o = await seeded(SETUP);
	const r = await run(o, statements, { ...options, state: armed(o).state, wpdb: true });
	o.close();
	return r.messages.findIndex((m) => m.list) + 1;
};

test('the frame commits with the list, and a DDL still is one commit point', { skip }, async () => {
	const o = await seeded(SETUP);
	const { undo, state } = armed(o);
	let open = null;
	const transactionSync = o.storage.transactionSync;
	o.storage.transactionSync = (fn) => transactionSync(() => { fn(); if (logged(o) === 0 && open === null) open = false; });
	const r = await run(o, [NEW_ROW, ADD], { state, wpdb: true });
	assert.deepEqual(okOf(r), ['ok', 'ok']);
	assert.equal(undo.ddlPending(), false);
	assert.equal(logged(o), 0);
	assert.equal(Number(undo.status(o.db, 'req-1').points), 2); // txn 'ddl' closed the frame of the row, then the DDL
	o.close();
});

test('a refused list is undone in the object, and PHP writes no catalog again', { skip }, async () => {
	const { before } = await states(DUP);
	const o = await seeded(SETUP);
	const { undo, state } = armed(o);
	const r = await run(o, [NEW_ROW, DUP], { state, wpdb: true });
	assert.deepEqual(okOf(r), ['ok', 'no']);
	assert.equal(r.messages.filter(isPutBack).length, 0);
	assert.deepEqual(catalog(o), before.catalog);
	undo.rollbackFrame(o.db, o.storage); // the row before the DDL is kept, as MySQL's implicit commit keeps it
	assert.equal(nines(o), 1);
	o.close();
});

test('a commit of the frame that fails takes the whole DDL back', { skip }, async () => {
	const { before } = await states(ADD);
	const o = await seeded(SETUP);
	const { undo, state } = armed(o);
	let inList = false;
	const transactionSync = o.storage.transactionSync;
	o.storage.transactionSync = (fn) => { try { return transactionSync(fn); } finally { inList = false; } };
	state.dbState.sqlDb = { exec(sql, ...params) {
		if (/^\s*ALTER TABLE `_wp_sqlite_tmp_/.test(sql)) inList = true;
		if (inList && /^\s*INSERT INTO _wp_frame /.test(sql)) throw new Error('boom at the commit');
		return o.db.exec(sql, ...params);
	} };
	const r = await run(o, [ADD], { state, wpdb: true });
	assert.deepEqual(okOf(r), ['no']);
	assert.match(state.noted.join(), /boom at the commit/);
	assert.deepEqual({ catalog: catalog(o), tables: tables(o) }, before);
	assert.equal(Number(undo.status(o.db, 'req-1').points), 0);
	o.close();
});

test('a PHP stop between the catalog writes and the list: the end of the request undoes them', { skip }, async () => {
	const { before } = await states(ADD);
	const at = await listMessage([NEW_ROW, ADD]);
	const o = await seeded(SETUP);
	const { undo, state } = armed(o);
	await run(o, [NEW_ROW, ADD], { state, wpdb: true, stopAt: at });
	assert.notDeepEqual(catalog(o), before.catalog, 'the catalog was written');
	undo.end(o.db, o.storage);
	assert.deepEqual(catalog(o), before.catalog);
	assert.equal(nines(o), 1);
	o.close();
});

// The driver renumbers the index of a dropped column with WITH ... UPDATE, which keeps the mark too.
test('a PHP stop before the list of a dropped indexed column: the end of the request undoes its catalog writes', { skip }, async () => {
	const statement = 'ALTER TABLE p DROP COLUMN v';
	const { before } = await states(statement);
	const at = await listMessage([statement]);
	const o = await seeded(SETUP);
	const { undo, state } = armed(o);
	const r = await run(o, [statement], { state, wpdb: true, stopAt: at });
	assert.ok(r.messages.some((m) => /^\s*WITH\b/.test(String(m.sql))), 'the index is renumbered');
	undo.end(o.db, o.storage);
	assert.deepEqual(catalog(o), before.catalog);
	o.close();
});

test('shutdown code after a fatal inside a DDL: the catalog is undone first, its rows stay', { skip }, async () => {
	const { before } = await states(ADD);
	const o = await seeded(SETUP);
	const { undo, state } = armed(o);
	await run(o, [ADD, NEW_ROW, '@fatal'], { state, wpdb: true, fatalAt: (m) => !!m.list });
	assert.deepEqual(catalog(o), before.catalog);
	undo.end(o.db, o.storage);
	assert.equal(nines(o), 1);
	assert.deepEqual(catalog(o), before.catalog);
	o.close();
});

// The statements that are announced as DDL and send no list: the mark is dropped or has nothing to undo.
for (const sql of ['TRUNCATE TABLE p', 'ALTER TABLE p AUTO_INCREMENT=90', "ALTER TABLE p COMMENT = 'x'", 'ALTER TABLE p ENGINE=InnoDB', 'CREATE TABLE IF NOT EXISTS p (id int)', 'DROP VIEW nothing']) {
	test('a DDL with no list is kept by the end of the request: ' + sql, { skip }, async () => {
		const plain = await seeded(SETUP);
		await run(plain, [sql]);
		const want = { catalog: catalog(plain), tables: tables(plain) };
		plain.close();
		const o = await seeded(SETUP);
		const { undo, state } = armed(o);
		const r = await run(o, [sql, NEW_ROW], { state, wpdb: true });
		assert.equal(r.messages.filter((m) => m.list).length, 0);
		undo.end(o.db, o.storage);
		assert.equal(nines(o), 1);
		o.d.exec('DELETE FROM q WHERE id = 9');
		assert.deepEqual({ catalog: catalog(o), tables: tables(o) }, want);
		o.close();
	});
}

test('a restart between the first sync() and the transaction goes back to the txn ddl, and no further', { skip }, async () => {
	const { before } = await states(ADD);
	const file = join(work, 'restart-' + ++files);
	const o = await seeded(SETUP);
	const main = o.d.prepare('PRAGMA database_list').get().file;
	const { state } = armed(o);
	o.onSync = () => { o.d.exec('COMMIT'); copyFileSync(main, file); state.runEpoch++; o.d.exec('BEGIN'); };
	await run(o, [NEW_ROW, ADD], { state, wpdb: true });
	o.close();
	const next = openObject(file);
	assert.notDeepEqual(catalog(next), before.catalog, 'the catalog writes are on disk');
	createUndoLog({ stats: { txnOps: 0, undoRows: 0 }, log: () => {}, frames: true, forgetRequestCache: () => {} }).recover(next.db, next.storage);
	assert.deepEqual(catalog(next), before.catalog);
	assert.deepEqual(tables(next).p, before.tables.p);
	assert.equal(nines(next), 1);
	next.close();
});

test('a run that the lock ended while it waited for sync() changes nothing and leaves no mark', { skip }, async () => {
	const { before } = await states(ADD);
	const o = await seeded(SETUP);
	const { undo, state } = armed(o);
	o.onSync = () => { undo.rollbackFrame(o.db, o.storage, { ended: true }); state.runEpoch++; o.onSync = null; };
	const r = await run(o, [NEW_ROW, ADD], { state, wpdb: true });
	assert.equal(r.results.at(-1).ok, false);
	assert.equal(undo.ddlPending(), false);
	assert.deepEqual(catalog(o), before.catalog);
	assert.deepEqual(tables(o).p, before.tables.p);
	assert.equal(nines(o), 1);
	o.close();
});

test('an undo to the mark that fails does not strand: end() tries again, then keeps the frame', { skip }, async () => {
	const o = await seeded(SETUP);
	const lines = [];
	const { undo, state } = armed(o, (l) => lines.push(l.m));
	o.onWrite = (sql) => { if (/^\s*DELETE FROM _wp_undo WHERE seq >/.test(sql)) throw new Error('database or disk is full'); };
	const r = await run(o, [DUP], { state, wpdb: true });
	assert.deepEqual(okOf(r), ['no']);
	undo.end(o.db, o.storage);
	o.onWrite = null;
	assert.ok(lines.includes('ddl-undo-failed'));
	assert.equal(undo.blocked(), false);
	assert.deepEqual(okOf(await run(o, ['SELECT * FROM p', NEW_ROW])), ['ok', 'ok']);
	o.close();
});

// A PHP stop at each message, then a restart from the same file: the catalog must say what the table is.
test('a stop at each message of each change, then a restart: the catalog is that of the table', { skip, timeout: 600000 }, async () => {
	// The catalog keeps the time a table was made, which differs from one run to the next.
	const same = (a, b) => [a, b].map((v) => JSON.stringify(v).replace(/(CREATE_TIME\\?":\\?")[^"\\]*/g, '$1')).reduce((x, y) => x === y);
	const wrong = [];
	let stops = 0;
	for (const [name, [statements]] of Object.entries(CHANGES)) {
		if (name === 'temporary table') continue;
		const whole = await seeded(SETUP);
		const all = await run(whole, [NEW_ROW, ...statements], { state: armed(whole).state, wpdb: true });
		whole.close();
		const { before, after } = await states(statements[0]);
		// One past the last message: the whole change runs, and the request dies after it.
		for (let at = 2; at <= all.count + 1; at++) {
			const o = await seeded(SETUP);
			await run(o, [NEW_ROW, ...statements], { state: armed(o).state, wpdb: true, stopAt: at });
			createUndoLog({ stats: { txnOps: 0, undoRows: 0 }, log: () => {}, frames: true, forgetRequestCache: () => {} }).recover(o.db, o.storage);
			stops++;
			const now = tables(o);
			delete now.q;
			const old = { ...before.tables };
			const done = { ...after.tables };
			delete old.q;
			delete done.q;
			const cat = catalog(o);
			// A change that leaves the catalog as it was (OPTIMIZE) can show either table.
			const sides = [[before.catalog, old], [after.catalog, done]].filter(([c]) => same(cat, c)).map(([, t]) => t);
			const sqlOf = (t) => Object.keys(t).filter((k) => k !== '#sequence').map((k) => [k, t[k].sql]);
			const side = sides.find((t) => same(sqlOf(now), sqlOf(t))) || null;
			// A change of several tables is one list, so the tables are all old or all new.
			if (!side) wrong.push(name + ' @' + at);
			triggersAtNextWrite(o);
			wrong.push(...wrongTriggers(o).map((w) => name + ' @' + at + ': ' + w));
			o.close();
		}
	}
	assert.ok(stops > 40, 'stops: ' + stops);
	assert.deepEqual(wrong, []);
});

// ---- #4863: statements and sends from inside a running table change ----
// The catalog keeps the time a table was made, which differs from one run to the next.
const timeless = (v) => JSON.stringify(v).replace(/\d{4}-\d\d-\d\d \d\d:\d\d:\d\d/g, 'T');
const shapes = (o) => Object.entries(tables(o)).filter(([name]) => name !== 'q' && name !== '#sequence').map(([name, t]) => [name, t.sql, t.indexes]);
const picture = (o) => timeless([catalog(o), shapes(o)]);
const INSIDE = {
	'ADD COLUMN': ADD,
	'DROP COLUMN': 'ALTER TABLE p DROP COLUMN n',
	'CREATE INDEX': 'CREATE INDEX nn ON p (n)',
	'DROP TABLE': 'DROP TABLE p',
	'CREATE TABLE': 'CREATE TABLE made (id int PRIMARY KEY, a varchar(10), KEY a (a))',
};
// Run `statement` once for each of its messages, with `inner` run from inside it at that message.
async function atEachMessage(statement, inner, check) {
	const clean = await seeded(SETUP);
	const before = picture(clean);
	const want = await run(clean, [statement], { state: armed(clean).state, wpdb: true });
	const after = picture(clean);
	clean.close();
	assert.notEqual(after, before);
	for (let at = 1; at <= want.count; at++) {
		const o = await seeded(SETUP);
		const { undo, state } = armed(o);
		const hooks = { http: () => undo.commitPoint(o.db, 'http') };
		const r = await run(o, [statement], { state, wpdb: true, nest: { at, statements: inner }, hooks });
		undo.end(o.db, o.storage);
		check({ at, o, r, before, after });
		o.close();
	}
}
for (const [name, statement] of Object.entries(INSIDE)) {
	for (const [kind, inner] of [['SELECT', 'SELECT COUNT(*) FROM q'], ['INSERT', NEW_ROW]]) {
		test(`a ${kind} from inside ${name}, at each message`, { skip, timeout: 600000 }, async () => {
			const wrong = [];
			await atEachMessage(statement, [inner], ({ at, o, r, after }) => {
				const ok = r.results[0].ok && r.nested[0]?.ok && picture(o) === after && !r.messages.some((m) => m.list_abort) && (kind === 'SELECT' || nines(o) === 1);
				if (!ok) wrong.push(at);
			});
			assert.deepEqual(wrong, []);
		});
	}
}
for (const [kind, statement] of [['accepted', ADD], ['refused', DUP]]) {
	test(`an HTTP send from inside a change that is then ${kind}: the catalog is that of the table`, { skip, timeout: 600000 }, async () => {
		const clean = await seeded(SETUP);
		const before = picture(clean);
		const want = await run(clean, [statement], { state: armed(clean).state, wpdb: true });
		const after = picture(clean);
		clean.close();
		const wrong = [];
		for (let at = 1; at <= want.count; at++) {
			const o = await seeded(SETUP);
			const { undo, state } = armed(o);
			const hooks = { http: () => undo.commitPoint(o.db, 'http') };
			const r = await run(o, [statement], { state, wpdb: true, nest: { at, statements: ['@do:http'] }, hooks });
			undo.end(o.db, o.storage);
			if (r.results[0].ok !== (kind === 'accepted') || picture(o) !== (kind === 'accepted' ? after : before)) wrong.push(at);
			o.close();
		}
		assert.deepEqual(wrong, []);
	});
}
test('a CREATE TABLE from inside a change does not undo that change', { skip, timeout: 600000 }, async () => {
	const wrong = [];
	await atEachMessage(ADD, ['CREATE TABLE inner_t (id int)'], ({ at, o, r }) => {
		const columns = o.d.prepare("SELECT name FROM pragma_table_info('p')").all().map((c) => c.name);
		const listed = o.d.prepare("SELECT COLUMN_NAME AS name FROM _wp_sqlite_mysql_information_schema_columns WHERE TABLE_NAME = 'p' ORDER BY ORDINAL_POSITION").all().map((c) => c.name);
		const inner = o.d.prepare("SELECT COUNT(*) AS n FROM _wp_sqlite_mysql_information_schema_tables WHERE TABLE_NAME = 'inner_t'").get().n;
		if (!r.results[0].ok || !r.nested[0]?.ok || !columns.includes('extra') || listed.join() !== columns.join() || Number(inner) !== 1) wrong.push(at);
	});
	assert.deepEqual(wrong, []);
});

// A list that runs inside an unfinished table change, and is refused, must not undo what that change wrote.
for (const [name, statement] of [['ADD COLUMN', ADD], ['CREATE TABLE', 'CREATE TABLE made (id int PRIMARY KEY, a varchar(9), KEY a (a))']]) {
	for (const verb of ['OPTIMIZE', 'REPAIR']) {
		test(`a refused ${verb} from inside ${name}, at each message, leaves the catalog of that change`, { skip, timeout: 600000 }, async () => {
			const setup = [...SETUP, 'CREATE TABLE q3 (id int PRIMARY KEY, v text)', "INSERT INTO q3 VALUES (1, 'x')"];
			const clean = await seeded(setup);
			const want = await run(clean, [statement], { state: armed(clean).state, wpdb: true });
			const after = picture(clean);
			clean.close();
			const wrong = [];
			let refusals = 0;
			for (let at = 1; at <= want.count; at++) {
				const o = await seeded(setup);
				const { undo, state } = armed(o);
				o.onWrite = (sql) => {
					if (!/^INSERT INTO .*_wp_sqlite_tmp_.*FROM .q3./s.test(sql)) return;
					o.onWrite = null;
					refusals++;
					throw new Error('database or disk is full');
				};
				const r = await run(o, [statement], { state, wpdb: true, nest: { at, statements: [`${verb} TABLE q3`] } });
				undo.end(o.db, o.storage);
				if (!r.results[0].ok || picture(o) !== after) wrong.push(at);
				o.close();
			}
			assert.ok(refusals > 0, 'the nested list was refused');
			assert.deepEqual(wrong, []);
		});
	}
}

// #5180: the object has no temporary table. CREATE is refused before the driver writes anything, and DROP TEMPORARY
// sends nothing: a list would count as DDL, a commit point of the request.
const TEMPORARY = ['DROP TEMPORARY TABLE IF EXISTS tt', 'DROP TEMPORARY TABLE p', 'CREATE TEMPORARY TABLE tt (id int)'];
const sendsNoChange = (r) => r.messages.filter((m) => m.list || m.txn?.op === 'ddl' || /^\s*DROP TABLE/.test(m.sql || ''));
test('a temporary table statement sends no list and no DDL, and p stays', { skip }, async () => {
	const o = await seeded(SETUP);
	const before = { catalog: catalog(o), tables: tables(o) };
	const { undo, state } = armed(o);
	const r = await run(o, TEMPORARY, { state, wpdb: true });
	assert.deepEqual(okOf(r), ['ok', 'no', 'no'], JSON.stringify(r.results));
	assert.deepEqual(sendsNoChange(r), []);
	assert.equal(Number(undo.status(o.db, 'req-1')?.points || 0), 0);
	assert.deepEqual({ catalog: catalog(o), tables: tables(o) }, before);
	o.close();
});
test('a temporary table statement from inside a table change, at each message, leaves that change whole', { skip, timeout: 600000 }, async () => {
	const wrong = [];
	await atEachMessage(ADD, TEMPORARY, ({ at, o, r, after }) => {
		const ok = r.results[0].ok && r.nested.map((x) => x.ok).join() === 'true,false,false' && picture(o) === after && !r.messages.some((m) => m.list_abort);
		if (!ok) wrong.push(at);
	});
	assert.deepEqual(wrong, []);
});
test('a temporary table statement in shutdown code after a fatal inside a DDL', { skip }, async () => {
	const { before } = await states(ADD);
	const o = await seeded(SETUP);
	const { undo, state } = armed(o);
	const r = await run(o, [ADD, ...TEMPORARY, NEW_ROW, '@fatal'], { state, wpdb: true, fatalAt: (m) => !!m.list });
	assert.equal(r.messages.filter((m) => m.list && /temp/i.test(m.list[0].sql)).length, 0);
	undo.end(o.db, o.storage);
	assert.equal(nines(o), 1);
	assert.deepEqual(catalog(o), before.catalog);
	o.close();
});

test('a normal request sends no list_abort, with a shutdown function registered', { skip }, async () => {
	const o = await seeded(SETUP);
	const r = await run(o, [ADD, DUP, NEW_ROW], { state: armed(o).state, wpdb: true });
	assert.equal(r.messages.filter((m) => m.list_abort).length, 0);
	o.close();
});

// PHP ends inside the change; then shutdown code sends before any statement.
for (const [how, stopWith] of [['an out of memory fatal', '@fatal'], ['exit() in an error handler', '@exit'], ['an uncaught exception from a handler', '@throw']]) {
	for (const kind of ['http', 'r2-delete']) {
		test(`${how}, then a ${kind} commit point with no statement first`, { skip }, async () => {
			const o = await seeded(SETUP);
			const before = picture(o);
			const { undo, state } = armed(o);
			const hooks = { send: () => undo.commitPoint(o.db, kind) };
			await run(o, [ADD, '@do:send', 'SELECT 1', stopWith], { state, wpdb: true, hooks, stopWith, fatalAt: (m) => !!m.list });
			undo.end(o.db, o.storage);
			assert.equal(picture(o), before);
			const file = o.d.prepare('PRAGMA database_list').get().file;
			o.close();
			const next = openObject(file);
			const again = armed(next);
			again.undo.recover(next.db, next.storage);
			assert.equal(picture(next), before);
			assert.deepEqual(okOf(await run(next, [NEW_ROW], { state: again.state, wpdb: true })), ['ok']);
			again.undo.end(next.db, next.storage);
			assert.equal(picture(next), before);
			assert.equal(nines(next), 1);
			next.close();
		});
	}
}

test('a log that a failed clear left does not go back with a refused change', { skip }, async () => {
	const o = await seeded(SETUP);
	const { undo, state } = armed(o);
	undo.cronLeg(o.storage);
	const hooks = {
		send: () => undo.commitPoint(o.db, 'http'),
		fail: () => { o.onWrite = (sql) => { if (/^\s*DELETE FROM _wp_undo\s*$/.test(sql)) throw new Error('database or disk is full'); }; },
		boundary: () => { o.onWrite = null; undo.cronBoundary(); },
	};
	const r = await run(o, ['BEGIN', "INSERT INTO q VALUES (5, 'five')", '@do:send', "INSERT INTO q VALUES (6, 'six')", '@do:fail', 'COMMIT', '@do:boundary', DUP], { state, wpdb: true, hooks });
	assert.equal(r.results.at(-1).ok, false);
	undo.end(o.db, o.storage);
	assert.equal(Number(o.d.prepare('SELECT COUNT(*) AS n FROM q WHERE id IN (5, 6)').get().n), 2);
	o.close();
});

const LITERAL = "WITH c AS (SELECT 'DELETE FROM _wp_sqlite_mysql_information_schema_tables' AS x) ";
for (const [name, ddl, sql, count] of [
	['an UPDATE after a change that left the mark', null, "UPDATE q SET v = 'changed' WHERE id = 1", "SELECT COUNT(*) AS n FROM q WHERE v = 'changed'"],
	['a DELETE after an accepted ALTER COMMENT', "ALTER TABLE p COMMENT = 'x'", 'DELETE FROM q WHERE id = 1', 'SELECT COUNT(*) = 0 AS n FROM q WHERE id = 1'],
]) {
	test(`a WITH statement with a write word in a string: ${name}`, { skip }, async () => {
		const o = await seeded(SETUP);
		const { undo, state } = armed(o);
		if (ddl) await run(o, [ddl], { state, wpdb: true });
		else undo.txnOp(o.db, o.storage, { op: 'ddl' });
		assert.equal(undo.ddlPending(), true);
		undo.statement(o.db, o.storage, LITERAL + sql, () => o.db.exec(LITERAL + sql));
		undo.end(o.db, o.storage);
		assert.equal(Number(o.d.prepare(count).get().n), 1);
		o.close();
	});
}

// ---- #5169: the CHECK rows of the catalog go with their table ----
const checkRows = (o) => o.d.prepare('SELECT CONSTRAINT_NAME AS n FROM _wp_sqlite_mysql_information_schema_check_constraints ORDER BY n').all().map((r) => r.n);
const withCheck = async (statements) => {
	const o = await seeded(SETUP);
	const r = await run(o, statements, { state: armed(o).state, wpdb: true });
	return { o, ok: okOf(r), results: r.results };
};

test('b-dosql: the build applies the CHECK patch', () => {
	assert.match(readFileSync(here('../build.sh'), 'utf8'), /^python3 php\/patch-check-rows\.py "\$wp\/wp-content\/plugins\/sqlite-database-integration\/wp-includes\/database\/sqlite\/class-wp-mysql-on-sqlite\.php"$/m);
});

for (const [kind, table] of [['named', 'CREATE TABLE a (id int, v int, CONSTRAINT ca CHECK (v > 0))'], ['unnamed', 'CREATE TABLE a (id int, v int CHECK (v > 0))']]) {
	test(`a table with a ${kind} CHECK is dropped and made again`, { skip }, async () => {
		const { o, ok } = await withCheck([table, 'DROP TABLE a', table, 'INSERT INTO a VALUES (1, -1)']);
		assert.deepEqual(ok, ['ok', 'ok', 'ok', 'no']);
		assert.equal(checkRows(o).length, 1);
		o.close();
	});
}

test('a CHECK row that an earlier DROP left does not stop CREATE TABLE or ADD CONSTRAINT', { skip }, async () => {
	for (const statements of [['CREATE TABLE a (id int, v int, CONSTRAINT ca CHECK (v > 0))'], ['CREATE TABLE a (id int, v int)', 'ALTER TABLE a ADD CONSTRAINT ca CHECK (v > 0)']]) {
		const o = await seeded(SETUP);
		o.d.exec("INSERT INTO _wp_sqlite_mysql_information_schema_check_constraints (CONSTRAINT_SCHEMA, CONSTRAINT_NAME, CHECK_CLAUSE) SELECT TABLE_SCHEMA, 'ca', '( 1 )' FROM _wp_sqlite_mysql_information_schema_tables LIMIT 1");
		const r = await run(o, [...statements, 'INSERT INTO a VALUES (1, -1)'], { state: armed(o).state, wpdb: true });
		assert.deepEqual(okOf(r), [...statements.map(() => 'ok'), 'no']);
		assert.deepEqual(checkRows(o), ['ca']);
		o.close();
	}
});

const TWO = ['CREATE TABLE a (id int, v int, CONSTRAINT k CHECK (v > 0))', 'CREATE TABLE b (c int)'];
for (const statement of ['ALTER TABLE b DROP CHECK k', 'ALTER TABLE b CHANGE missing c bigint, DROP CHECK k']) {
	test('a CHECK of another table is not dropped: ' + statement, { skip }, async () => {
		const { o, ok } = await withCheck([...TWO, statement, 'ALTER TABLE a ADD COLUMN w int', 'INSERT INTO a (id, v) VALUES (1, -1)']);
		assert.deepEqual(ok, ['ok', 'ok', 'no', 'ok', 'no']);
		assert.deepEqual(checkRows(o), ['k']);
		o.close();
	});
}

test('a key with the name of a CHECK of another table does not take that CHECK', { skip }, async () => {
	const { o, ok } = await withCheck([TWO[0], 'CREATE TABLE b (v int)', 'ALTER TABLE b ADD UNIQUE KEY k (v)', 'INSERT INTO b VALUES (-1)']);
	assert.deepEqual(ok, ['ok', 'ok', 'ok', 'ok']);
	o.close();
});

// A refused CREATE TABLE b keeps b's table_constraints row in plain mode, under the name of the CHECK of a.
const LEFT = ['CREATE TABLE a (id int, v int, CONSTRAINT k CHECK (v > 0))', 'CREATE TABLE b (id int, CONSTRAINT k CHECK (id > 5))'];
const KEEPS_CHECK = ['ALTER TABLE a ADD COLUMN w int', 'INSERT INTO a (id, v) VALUES (1, -1)'];
const withLeftRow = async () => {
	const o = await seeded(SETUP);
	const r = await run(o, LEFT, { mode: 'plain' });
	assert.deepEqual(okOf(r), ['ok', 'no'], JSON.stringify(r.results));
	assert.equal(o.d.prepare("SELECT COUNT(*) AS n FROM _wp_sqlite_mysql_information_schema_table_constraints WHERE TABLE_NAME = 'b'").get().n, 1, 'the row is left');
	return o;
};

for (const mode of ['plain', 'list']) {
	for (const drop of ['DROP TABLE b', 'DROP TABLE IF EXISTS b']) {
		test(`${drop} keeps a CHECK of the same name on another table (${mode})`, { skip }, async () => {
			const o = await withLeftRow();
			// DROP TABLE without IF EXISTS needs a table b in the database.
			if (drop === 'DROP TABLE b') o.d.exec('CREATE TABLE b (id int)');
			const r = await run(o, [drop, ...KEEPS_CHECK], { mode });
			assert.deepEqual(okOf(r), ['ok', 'ok', 'no'], JSON.stringify(r.results));
			assert.deepEqual(checkRows(o), ['k']);
			o.close();
		});
	}
}

test('the start after a version change keeps a CHECK of the same name as a left-over row', { skip }, async () => {
	const o = await withLeftRow();
	assert.equal(Number(o.d.prepare("UPDATE _wp_sqlite_global_variables SET value = '0.0.1' WHERE name = '_wp_sqlite_driver_version'").run().changes), 1);
	const r = await run(o, KEEPS_CHECK, { mode: 'plain' });
	assert.deepEqual(okOf(r), ['ok', 'no'], JSON.stringify(r.results));
	assert.deepEqual(checkRows(o), ['k']);
	assert.equal(o.d.prepare("SELECT COUNT(*) AS n FROM _wp_sqlite_mysql_information_schema_table_constraints WHERE TABLE_NAME = 'b'").get().n, 0, 'the start dropped the row');
	o.close();
});

test('DROP CHECK of a left-over row keeps the CHECK of another table', { skip }, async () => {
	const o = await seeded(SETUP);
	// The row is left by a failed change of a build before pagefeather#5245.
	const made = await run(o, [LEFT[0], 'CREATE TABLE b (id int)', 'ALTER TABLE b ADD CONSTRAINT k CHECK (id > 5)'], { mode: 'plain', driver: 'prior' });
	assert.deepEqual(okOf(made), ['ok', 'ok', 'no'], JSON.stringify(made.results));
	const r = await run(o, ['ALTER TABLE b DROP CHECK k', ...KEEPS_CHECK], { mode: 'plain' });
	assert.deepEqual(okOf(r), ['ok', 'ok', 'no'], JSON.stringify(r.results));
	assert.deepEqual(checkRows(o), ['k']);
	o.close();
});

test('a temporary table after the rollback of the first one, on PDO SQLite', { skip }, async () => {
	const o = openObject(':memory:');
	const statements = ['START TRANSACTION', 'CREATE TEMPORARY TABLE t1 (id int)', 'ROLLBACK', 'CREATE TEMPORARY TABLE t2 (id int, CONSTRAINT k CHECK (id > 0))', 'INSERT INTO t2 VALUES (1)'];
	const r = await run(o, statements, { mode: 'native' });
	assert.deepEqual(okOf(r), statements.map(() => 'ok'), JSON.stringify(r.results));
	o.close();
});

// ---- #5181 and #5182: the rows of a foreign key go with their table, and a key delete takes its own type ----
const rowsOf = (o, sql) => o.d.prepare(sql).all().map((r) => r.k);
// The foreign keys the catalog holds, as table:name, from each of its three tables.
const keyRows = (o) => ({
	constraints: rowsOf(o, "SELECT TABLE_NAME || ':' || CONSTRAINT_NAME AS k FROM _wp_sqlite_mysql_information_schema_table_constraints WHERE CONSTRAINT_TYPE = 'FOREIGN KEY' ORDER BY k"),
	referential: rowsOf(o, "SELECT TABLE_NAME || ':' || CONSTRAINT_NAME AS k FROM _wp_sqlite_mysql_information_schema_referential_constraints ORDER BY k"),
	columns: rowsOf(o, "SELECT TABLE_NAME || ':' || CONSTRAINT_NAME AS k FROM _wp_sqlite_mysql_information_schema_key_column_usage WHERE REFERENCED_TABLE_SCHEMA IS NOT NULL ORDER BY k"),
});
const sameInAll = (...keys) => ({ constraints: keys, referential: keys, columns: keys });
const PARENT = 'CREATE TABLE fp (id int PRIMARY KEY)';
const fkRun = async (o, statements, options = {}) => {
	const r = await run(o, statements, { state: armed(o).state, wpdb: true, ...options });
	return { ok: okOf(r), results: r.results };
};
const orphan = (table, column = 'pid') => `INSERT INTO ${table} (${column}) VALUES (77)`;

for (const mode of ['plain', 'list']) {
	for (const [kind, key] of [['named', 'CONSTRAINT f FOREIGN KEY'], ['unnamed', 'FOREIGN KEY']]) {
		test(`a table with a ${kind} foreign key is dropped and made again, and without the key has none (${mode})`, { skip }, async () => {
			const o = await seeded(SETUP);
			const made = `CREATE TABLE fa (pid int, ${key} (pid) REFERENCES fp (id))`;
			const r = await fkRun(o, [PARENT, made, 'DROP TABLE fa', made, orphan('fa'), 'DROP TABLE fa', 'CREATE TABLE fa (pid int)', 'ALTER TABLE fa ADD COLUMN w int', orphan('fa')], { mode });
			assert.deepEqual(r.ok, ['ok', 'ok', 'ok', 'ok', 'no', 'ok', 'ok', 'ok', 'ok'], JSON.stringify(r.results));
			assert.deepEqual(keyRows(o), sameInAll());
			o.close();
		});
	}
}

// 'native': on D1_PDO the pinned driver does not make a temporary table again, with a key or without one.
test('a temporary table with a foreign key is dropped and made again', { skip }, async () => {
	const o = await seeded(SETUP);
	const made = 'CREATE TEMPORARY TABLE ft (pid int, CONSTRAINT tf FOREIGN KEY (pid) REFERENCES fp (id))';
	const r = await run(o, [PARENT, made, 'DROP TEMPORARY TABLE ft', made], { mode: 'native' });
	assert.deepEqual(okOf(r), ['ok', 'ok', 'ok', 'ok'], JSON.stringify(r.results));
	o.close();
});

test('two tables with one key name, one dropped: the other keeps its key', { skip }, async () => {
	const o = await seeded(SETUP);
	// In plain mode the refused CREATE TABLE fb leaves its table_constraints row, under the name of the key of fa.
	const left = await fkRun(o, [PARENT, 'CREATE TABLE fa (pid int, CONSTRAINT f FOREIGN KEY (pid) REFERENCES fp (id))', 'CREATE TABLE fb (pid int, CONSTRAINT f FOREIGN KEY (pid) REFERENCES fp (id))'], { mode: 'plain' });
	assert.deepEqual(left.ok, ['ok', 'ok', 'no'], JSON.stringify(left.results));
	o.d.exec('CREATE TABLE fb (pid int)');
	const r = await fkRun(o, ['DROP TABLE fb', 'ALTER TABLE fa ADD COLUMN w int', orphan('fa')], { mode: 'plain' });
	assert.deepEqual(r.ok, ['ok', 'ok', 'no'], JSON.stringify(r.results));
	assert.deepEqual(keyRows(o), sameInAll('fa:f'));
	// The name is free again for another table once its owner is dropped.
	const next = await fkRun(o, ['DROP TABLE fa', 'CREATE TABLE fc (pid int, CONSTRAINT f FOREIGN KEY (pid) REFERENCES fp (id))', orphan('fc')]);
	assert.deepEqual(next.ok, ['ok', 'ok', 'no'], JSON.stringify(next.results));
	assert.deepEqual(keyRows(o), sameInAll('fc:f'));
	o.close();
});

test('the rows of a key are found with another letter case and with a quote in the names', { skip }, async () => {
	const o = await seeded(SETUP);
	const made = "CREATE TABLE `Fa't` (pid int, CONSTRAINT `a'B` FOREIGN KEY (pid) REFERENCES fp (id))";
	const r = await fkRun(o, [PARENT, made, "DROP TABLE `fa't`", made, "ALTER TABLE `FA'T` ADD COLUMN w int", orphan("`fa't`"), "ALTER TABLE `fa't` DROP FOREIGN KEY `A'b`", orphan("`fa't`")]);
	assert.deepEqual(r.ok, ['ok', 'ok', 'ok', 'ok', 'ok', 'no', 'ok', 'ok'], JSON.stringify(r.results));
	assert.deepEqual(keyRows(o), sameInAll());
	o.close();
});

test('a table with a key to itself is dropped and made again, and IF NOT EXISTS does not touch its rows', { skip }, async () => {
	const o = await seeded(SETUP);
	const made = 'CREATE TABLE fs (id int PRIMARY KEY, up int, FOREIGN KEY (up) REFERENCES fs (id))';
	const r = await fkRun(o, [made, 'DROP TABLE fs', made, 'INSERT INTO fs VALUES (1, NULL), (2, 1)']);
	assert.deepEqual(r.ok, ['ok', 'ok', 'ok', 'ok'], JSON.stringify(r.results));
	const before = catalog(o);
	const again = await fkRun(o, ['CREATE TABLE IF NOT EXISTS fs (id int PRIMARY KEY)']);
	assert.deepEqual(again.ok, ['ok']);
	assert.deepEqual(catalog(o), before);
	assert.deepEqual(keyRows(o), sameInAll('fs:fs_ibfk_1'));
	const still = await fkRun(o, ['ALTER TABLE fs ADD COLUMN w int', orphan('fs', 'up')]);
	assert.deepEqual(still.ok, ['ok', 'no'], JSON.stringify(still.results));
	o.close();
});

// The driver accepts this; MySQL refuses it (3730). The key of the child and its rows stay as they are.
test('a child whose parent is dropped keeps its rows', { skip }, async () => {
	const o = await seeded(SETUP);
	const r = await fkRun(o, [PARENT, 'CREATE TABLE fa (pid int, CONSTRAINT f FOREIGN KEY (pid) REFERENCES fp (id))', 'DROP TABLE fp']);
	assert.deepEqual(r.ok, ['ok', 'ok', 'ok'], JSON.stringify(r.results));
	assert.deepEqual(keyRows(o), sameInAll('fa:f'));
	o.close();
});

test('every form that makes a key keeps it through ALTER TABLE', { skip }, async () => {
	const forms = [
		['CREATE TABLE fa (pid int, FOREIGN KEY (pid) REFERENCES fp (id))'],
		['CREATE TABLE fa (pid int, CONSTRAINT f FOREIGN KEY ix (pid) REFERENCES fp (id))'],
		['CREATE TABLE fa (pid int REFERENCES fp (id))'],
		['CREATE TABLE fa (pid int)', 'ALTER TABLE fa ADD FOREIGN KEY (pid) REFERENCES fp (id)'],
		['CREATE TABLE fa (pid int)', 'ALTER TABLE fa ADD CONSTRAINT f FOREIGN KEY (pid) REFERENCES fp (id)'],
	];
	for (const statements of forms) {
		const o = await seeded(SETUP);
		const r = await fkRun(o, [PARENT, ...statements, 'ALTER TABLE fa ADD COLUMN w int', 'ALTER TABLE fa ADD KEY w (w)', orphan('fa')]);
		assert.deepEqual(r.ok, [...[PARENT, ...statements, 'w', 'k'].map(() => 'ok'), 'no'], statements.join('; ') + JSON.stringify(r.results));
		o.close();
	}
});

// The pinned driver refuses these forms, so no table holds such a key. On b-dosql nothing of the refused statement stays.
// The refusal: the driver writes a key with no column into its statement, with two warnings, and SQLite refuses it.
const NO_KEY_COLUMN = /Undefined array key "fa_ibfk_1"|foreach\(\) argument must be of type array\|object, null given/;
test('a CREATE TABLE with REFERENCES on a PRIMARY KEY or UNIQUE column is refused and leaves nothing', { skip }, async () => {
	for (const column of ['pid int PRIMARY KEY REFERENCES fp (id)', 'pid int UNIQUE REFERENCES fp (id)']) {
		const o = await seeded(SETUP);
		await fkRun(o, [PARENT], { mode: 'list' });
		const before = catalog(o);
		const r = await fkRun(o, [`CREATE TABLE fa (v int, ${column})`], { mode: 'list', known: NO_KEY_COLUMN });
		assert.deepEqual(r.ok, ['no'], column);
		assert.deepEqual(catalog(o), before, column);
		o.close();
	}
});

test('a table that was made again on the unpatched driver loses the old key at its next ALTER TABLE', { skip }, async () => {
	const o = await seeded(SETUP);
	const old = await run(o, [PARENT, 'CREATE TABLE fa (pid int, FOREIGN KEY (pid) REFERENCES fp (id))', 'DROP TABLE fa', 'CREATE TABLE fa (pid int)', orphan('fa')], { mode: 'plain', driver: 'raw' });
	assert.deepEqual(okOf(old), ['ok', 'ok', 'ok', 'ok', 'no'], 'the old key is enforced: ' + JSON.stringify(old.results));
	const r = await fkRun(o, ['ALTER TABLE fa ADD COLUMN w int', orphan('fa')]);
	assert.deepEqual(r.ok, ['ok', 'ok'], JSON.stringify(r.results));
	assert.deepEqual(keyRows(o), sameInAll());
	o.close();
});

// pagefeather#5182.
for (const mode of ['plain', 'list']) {
	test(`a key delete keeps a CHECK of the same name (${mode})`, { skip }, async () => {
		for (const [table, statement] of [
			['CREATE TABLE fa (v int, pid int, CONSTRAINT k CHECK (v > 0), CONSTRAINT k FOREIGN KEY (pid) REFERENCES fp (id))', 'ALTER TABLE fa DROP FOREIGN KEY k'],
			['CREATE TABLE fa (id int PRIMARY KEY, v int, CONSTRAINT `PRIMARY` CHECK (v > 0))', 'ALTER TABLE fa DROP PRIMARY KEY'],
		]) {
			const o = await seeded(SETUP);
			const r = await fkRun(o, [PARENT, table, statement, 'ALTER TABLE fa ADD COLUMN w int', 'INSERT INTO fa (v) VALUES (-1)'], { mode });
			assert.deepEqual(r.ok, ['ok', 'ok', 'ok', 'ok', 'no'], statement + JSON.stringify(r.results));
			assert.equal(checkRows(o).length, 1);
			o.close();
		}
	});
}

test('DROP FOREIGN KEY of a name that is no foreign key is refused with 1091', { skip }, async () => {
	for (const name of ['nope', 'c']) {
		const o = await seeded(SETUP);
		const r = await fkRun(o, ['CREATE TABLE fa (v int, CONSTRAINT c CHECK (v > 0))', 'ALTER TABLE fa DROP FOREIGN KEY ' + name, 'ALTER TABLE fa ADD COLUMN w int', 'INSERT INTO fa (v) VALUES (-1)']);
		assert.deepEqual(r.ok, ['ok', 'no', 'ok', 'no'], JSON.stringify(r.results));
		assert.match(r.results[1].error, new RegExp(`1091 Can't DROP '${name}'; check that column/key exists`));
		o.close();
	}
});

test('a stop at each message of DROP TABLE and CREATE TABLE with foreign keys, then a restart: all old or all new', { skip, timeout: 600000 }, async () => {
	const setup = [...SETUP, ...CHILDREN, 'CREATE TABLE fs (id int PRIMARY KEY, up int, FOREIGN KEY (up) REFERENCES fs (id))'];
	const picture = (o) => timeless([catalog(o), Object.entries(tables(o)).filter(([name]) => name !== 'q' && name !== '#sequence').map(([name, t]) => [name, t.sql, t.indexes])]);
	const wrong = [];
	for (const statement of ['DROP TABLE cascade_child', 'DROP TABLE fs, plain_child', 'CREATE TABLE made (id int PRIMARY KEY, pid bigint unsigned, up int, FOREIGN KEY (pid) REFERENCES p (id), FOREIGN KEY (up) REFERENCES made (id))']) {
		const whole = await seeded(setup);
		const before = picture(whole);
		const all = await run(whole, [NEW_ROW, statement], { state: armed(whole).state, wpdb: true });
		assert.deepEqual(okOf(all), ['ok', 'ok'], statement);
		const after = picture(whole);
		assert.notEqual(after, before);
		whole.close();
		for (let at = 2; at <= all.count; at++) {
			const o = await seeded(setup);
			await run(o, [NEW_ROW, statement], { state: armed(o).state, wpdb: true, stopAt: at });
			createUndoLog({ stats: { txnOps: 0, undoRows: 0 }, log: () => {}, frames: true, forgetRequestCache: () => {} }).recover(o.db, o.storage);
			if (![before, after].includes(picture(o))) wrong.push(statement + ' @' + at);
			o.close();
		}
	}
	assert.deepEqual(wrong, []);
});

// ---- #5192: ALTER TABLE ... FIRST and AFTER. Each order, and each 1054, is what MySQL 8.4.13 answered. ----
const PLACES = [
	["ADD COLUMN w int FIRST", "w,a,b,c"],
	["ADD COLUMN w int AFTER a", "a,w,b,c"],
	["ADD w int AFTER b", "a,b,w,c"],
	["ADD w int AFTER c", "a,b,c,w"],
	["MODIFY c int FIRST", "c,a,b"],
	["MODIFY a int NOT NULL AFTER b", "b,a,c"],
	["CHANGE c d int AFTER a", "a,d,b"],
	["MODIFY b bigint", "a,b,c"],
	["MODIFY b bigint, ADD w int FIRST", "w,a,b,c"],
	["ADD w int FIRST, ADD x int AFTER b", "w,a,b,x,c"],
	["MODIFY c int FIRST, MODIFY a int NOT NULL AFTER b", "c,b,a"],
	["ADD w int AFTER a, ADD x int AFTER w", "a,w,x,b,c"],
	["ADD x int AFTER w, ADD w int", 1054],
	["CHANGE b bb int, ADD w int AFTER bb", "a,bb,w,c"],
	["ADD w int AFTER bb, CHANGE b bb int", "a,bb,w,c"],
	["CHANGE b bb int, ADD w int AFTER b", 1054],
	["MODIFY c int FIRST, ADD w int AFTER c", "c,w,a,b"],
	["ADD w int AFTER c, MODIFY c int FIRST", "c,a,b,w"],
	["MODIFY b int AFTER b", 1054],
	["DROP b, ADD w int AFTER b", 1054],
	["DROP a, ADD w int AFTER b", "b,w,c"],
	["ADD w int AFTER nope", 1054],
	["ADD y int, MODIFY c int FIRST, ADD w int AFTER nope", 1054],
	["ADD w int AFTER B", "a,b,w,c"],
	["ADD y int, ADD w int FIRST, ADD z int", "w,a,b,c,y,z"],
	["ADD (y int, z int), ADD w int AFTER a", "a,w,b,c,y,z"],
	["ADD w int FIRST, MODIFY c int FIRST", "c,w,a,b"],
	["MODIFY c int FIRST, ADD w int FIRST", "w,c,a,b"],
	["ADD w int AFTER b, MODIFY c int AFTER b", "a,b,c,w"],
	["MODIFY a int AFTER w, ADD w int", 1054],
	["ADD w int, MODIFY a int AFTER w", "b,c,w,a"],
	["ADD w int FIRST, MODIFY a int AFTER w", "w,a,b,c"],
	["MODIFY a int AFTER b, MODIFY b int AFTER c", "a,c,b"],
	["MODIFY b int AFTER c, MODIFY a int AFTER b", "c,b,a"],
	["MODIFY c int AFTER b, MODIFY b int AFTER a", "a,b,c"],
	["MODIFY a int AFTER c, ADD w int AFTER a, MODIFY c int AFTER b", "b,c,a,w"],
	["ADD x int AFTER c, ADD w int AFTER x, MODIFY c int FIRST", "c,a,b,x,w"],
	["ADD x int, MODIFY c int AFTER x", "a,b,x,c"],
	["ADD x int AFTER a, MODIFY c int AFTER x, ADD y int AFTER c", "a,x,c,y,b"],
	["ADD (y int), MODIFY c int FIRST", "c,a,b,y"],
	["ADD x int AFTER c, DROP b, CHANGE c cc int FIRST", 1054],
	["ADD x int AFTER cc, CHANGE c cc int FIRST", "cc,a,b,x"],
	["CHANGE c cc int FIRST, CHANGE a aa int AFTER cc", "cc,aa,b"],
];
const PLACE_SETUP = ['CREATE TABLE t (a int NOT NULL, b int, c int)', 'INSERT INTO t VALUES (1, 2, 3)'];
const names = (result) => result.rows.map((r) => r[0]).join(',');

test('ALTER TABLE puts each column where MySQL does, and keeps its values', { skip, timeout: 600000 }, async () => {
	const wrong = [];
	for (const [actions, want] of PLACES) {
		const o = await seeded(SETUP);
		const r = await run(o, [...PLACE_SETUP, 'ALTER TABLE t ' + actions, 'SHOW COLUMNS FROM t', 'SELECT * FROM t'], { mode: 'native' });
		const [, , alter, columns, selected] = r.results;
		o.close();
		if (want === 1054) {
			if (alter.ok || !/1054 Unknown column/.test(alter.error) || names(columns) !== 'a,b,c') wrong.push([actions, alter.error, columns]);
			continue;
		}
		// The values of a, b and c stay with their columns, by the old or the new name.
		const held = { a: '1', aa: '1', b: '2', bb: '2', c: '3', cc: '3', d: '3' };
		const row = names(columns).split(',').map((name) => held[name] ?? null);
		if (!alter.ok || names(columns) !== want || JSON.stringify(selected.rows) !== JSON.stringify([row])) wrong.push([actions, alter.error, names(columns), selected.rows]);
	}
	assert.deepEqual(wrong, []);
});

for (const mode of ['list', 'plain']) {
	test(`a moved column: INSERT with no column list, SELECT * and a restore from SHOW CREATE TABLE follow the new order (${mode})`, { skip }, async () => {
		const o = await seeded(SETUP);
		const r = await fkRun(o, [...PLACE_SETUP, 'ALTER TABLE t ADD w int AFTER a, MODIFY c int FIRST', 'INSERT INTO t VALUES (13, 11, 14, 12)', 'SELECT * FROM t ORDER BY a', 'SELECT a, b, c, w FROM t ORDER BY a', 'SHOW CREATE TABLE t'], { mode });
		assert.deepEqual(r.ok, r.ok.map(() => 'ok'), JSON.stringify(r.results));
		const [, , , , all, named, show] = r.results;
		assert.deepEqual(all.rows, [['3', '1', null, '2'], ['13', '11', '14', '12']]);
		assert.deepEqual(named.rows, [['1', '2', '3', null], ['11', '12', '13', '14']]);
		const restored = await seeded(SETUP);
		const values = all.rows.map((row) => `INSERT INTO t VALUES (${row.map((v) => v ?? 'NULL').join(', ')})`);
		const again = await fkRun(restored, [show.rows[0][1], ...values, 'SELECT a, b, c, w FROM t ORDER BY a'], { mode });
		assert.deepEqual(again.results.at(-1).rows, named.rows, JSON.stringify(again.results));
		o.close();
		restored.close();
	});
}

test('an AFTER of a column that is not there changes nothing, without a transaction too', { skip }, async () => {
	for (const mode of ['list', 'plain']) {
		const o = await seeded(SETUP);
		await fkRun(o, PLACE_SETUP, { mode });
		const before = [catalog(o), tables(o)];
		const r = await fkRun(o, ['ALTER TABLE t ADD y int, MODIFY c int FIRST, ADD w int AFTER nope'], { mode });
		assert.match(r.results[0].error, /1054 Unknown column 'nope' in 't'/);
		assert.deepEqual([catalog(o), tables(o)], before, mode);
		o.close();
	}
});

// MySQL 8.4.13 answers the same: the order v,id,w,pid, and 1062, 1452 and 1451 from the keys.
test('a moved column in a table with indexes, foreign keys and data', { skip }, async () => {
	const o = await seeded(SETUP);
	const r = await fkRun(o, [
		'CREATE TABLE fp (id int PRIMARY KEY)',
		'INSERT INTO fp VALUES (1), (2)',
		"CREATE TABLE t (id int PRIMARY KEY AUTO_INCREMENT, pid int, v varchar(10) NOT NULL DEFAULT 'x', KEY k (pid, v), UNIQUE KEY u (v), CONSTRAINT f FOREIGN KEY (pid) REFERENCES fp (id))",
		'CREATE TABLE ch (tid int, FOREIGN KEY (tid) REFERENCES t (id))',
		"INSERT INTO t (pid, v) VALUES (1, 'a'), (2, 'b')",
		'INSERT INTO ch VALUES (2)',
		"ALTER TABLE t ADD COLUMN w int DEFAULT 7 AFTER id, MODIFY v varchar(20) NOT NULL DEFAULT 'x' FIRST",
		"INSERT INTO t VALUES ('c', 3, 9, 1)",
		"INSERT INTO t VALUES ('a', 4, 9, 1)",
		"INSERT INTO t VALUES ('d', 5, 9, 77)",
		'DELETE FROM t WHERE id = 2',
		'SELECT * FROM t ORDER BY id',
		'SHOW INDEX FROM t',
	], { mode: 'list' });
	assert.deepEqual(r.ok.slice(0, 11), [...Array(8).fill('ok'), 'no', 'no', 'no'], JSON.stringify(r.results));
	assert.deepEqual(r.results[11].rows, [['a', '1', '7', '1'], ['b', '2', '7', '2'], ['c', '3', '9', '1']]);
	assert.deepEqual([...new Set(r.results[12].rows.map((row) => row[2]))].sort(), ['PRIMARY', 'k', 'u']);
	o.close();
});

test('a temporary table moves a column too', { skip }, async () => {
	const o = await seeded(SETUP);
	const r = await run(o, ['CREATE TEMPORARY TABLE tt (a int, b int)', 'ALTER TABLE tt ADD w int FIRST', 'INSERT INTO tt VALUES (1, 2, 3)', 'SELECT w, a, b FROM tt'], { mode: 'native' });
	assert.deepEqual(r.results[3].rows, [['1', '2', '3']], JSON.stringify(r.results));
	o.close();
});

// ---- #5189: DROP TABLE of a table with a key on itself. ----
const SELF = 'CREATE TABLE s (id int PRIMARY KEY, up int, FOREIGN KEY (up) REFERENCES s (id))';
const SELF_ROWS = 'INSERT INTO s VALUES (1, NULL), (2, 1)';

for (const mode of ['list', 'plain']) {
	test(`DROP TABLE works for a table whose rows its own key points at (${mode})`, { skip }, async () => {
		const wrong = [];
		for (const setup of [
			[SELF, SELF_ROWS],
			['CREATE TABLE s (id int PRIMARY KEY, up int NOT NULL, FOREIGN KEY (up) REFERENCES s (id))', 'INSERT INTO s VALUES (1, 1), (2, 1)'],
			['CREATE TABLE s (a int, b int, pa int, pb int, PRIMARY KEY (a, b), FOREIGN KEY (pa, pb) REFERENCES s (a, b))', 'INSERT INTO s VALUES (1, 1, NULL, NULL), (2, 2, 1, 1)'],
		]) {
			const o = await seeded(SETUP);
			const r = await fkRun(o, [...setup, 'DROP TABLE s', SELF, SELF_ROWS], { mode });
			if (!r.ok.every((ok) => ok === 'ok')) wrong.push([setup[0], r.results]);
			o.close();
		}
		assert.deepEqual(wrong, []);
	});

	test(`DROP TABLE takes the parent before the child, and a chain in any order (${mode})`, { skip }, async () => {
		const o = await seeded(SETUP);
		const r = await fkRun(o, [
			'CREATE TABLE s (id int PRIMARY KEY)',
			'CREATE TABLE m (id int PRIMARY KEY, sid int NOT NULL, FOREIGN KEY (sid) REFERENCES s (id))',
			'CREATE TABLE l (mid int NOT NULL, FOREIGN KEY (mid) REFERENCES m (id))',
			'INSERT INTO s VALUES (1)', 'INSERT INTO m VALUES (1, 1)', 'INSERT INTO l VALUES (1)',
			'DROP TABLE s, m, l',
			'CREATE TABLE s (id int PRIMARY KEY)',
		], { mode });
		assert.deepEqual(r.ok, r.ok.map(() => 'ok'), JSON.stringify(r.results));
		o.close();
	});

	test(`a DROP TABLE that another table refuses leaves the rows as they were (${mode})`, { skip }, async () => {
		const o = await seeded(SETUP);
		await fkRun(o, [SELF, SELF_ROWS, 'CREATE TABLE c (sid int, FOREIGN KEY (sid) REFERENCES s (id))', 'INSERT INTO c VALUES (1)'], { mode });
		const r = await fkRun(o, ['DROP TABLE s', 'SELECT id, up FROM s ORDER BY id'], { mode });
		assert.deepEqual([r.ok[0], r.results[1].rows], ['no', [['1', null], ['2', '1']]], JSON.stringify(r.results));
		o.close();
	});
}

test('DROP TABLE of a temporary table leaves the rows of a table of the same name', { skip }, async () => {
	const o = await seeded(SETUP);
	const r = await run(o, [SELF, SELF_ROWS, 'CREATE TEMPORARY TABLE s (x int)', 'DROP TABLE s', 'SELECT id, up FROM s ORDER BY id'], { mode: 'native' });
	assert.deepEqual(r.results[4].rows, [['1', null], ['2', '1']], JSON.stringify(r.results));
	o.close();
});

test('DROP TEMPORARY TABLE leaves a table of the same name, its rows and its key on itself', { skip }, async () => {
	const o = await seeded(SETUP);
	const r = await run(o, [
		SELF, SELF_ROWS, 'CREATE TEMPORARY TABLE s (x int)', 'DROP TEMPORARY TABLE s', 'DROP TEMPORARY TABLE IF EXISTS s',
		'SELECT id, up FROM s ORDER BY id', 'INSERT INTO s VALUES (3, 99)', 'DROP TABLE s', "SHOW TABLES LIKE 's'",
	], { mode: 'native' });
	assert.deepEqual(okOf(r), ['ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'no', 'ok', 'ok'], JSON.stringify(r.results));
	assert.deepEqual([r.results[5].rows, r.results[8].rows], [[['1', null], ['2', '1']], []], JSON.stringify(r.results));
	o.close();
});

// D1_PDO answers that no temporary table exists, so only the word TEMPORARY says which table is meant.
for (const mode of ['list', 'plain']) {
	test(`DROP TEMPORARY TABLE of the name of a permanent table sends nothing and changes no row (${mode})`, { skip }, async () => {
		const o = await seeded(SETUP);
		await fkRun(o, [SELF, SELF_ROWS], { mode });
		const r = await run(o, ['DROP TEMPORARY TABLE IF EXISTS s', 'DROP TEMPORARY TABLE s'], { mode, wpdb: true, state: armed(o).state });
		assert.deepEqual(okOf(r), ['ok', 'no'], JSON.stringify(r.results));
		assert.deepEqual(r.messages.filter((m) => m.list || /^\s*(UPDATE|DELETE|INSERT|DROP)\b|key_column_usage/.test(m.sql || '')), []);
		assert.deepEqual(o.d.prepare('SELECT id, up FROM s ORDER BY id').all().map((x) => [x.id, x.up]), [[1, null], [2, 1]]);
		o.close();
	});
}

// Without a transaction an UPDATE is kept when a later statement is refused: no row may change unless its table goes.
for (const mode of ['list', 'plain']) {
	test(`a refused DROP TABLE of a circle changes no row (${mode})`, { skip }, async () => {
		const o = await seeded(SETUP);
		await fkRun(o, [
			'CREATE TABLE a (id int PRIMARY KEY, b int)',
			'CREATE TABLE b (id int PRIMARY KEY, a int, up int, FOREIGN KEY (a) REFERENCES a (id), FOREIGN KEY (up) REFERENCES b (id))',
			'ALTER TABLE a ADD FOREIGN KEY (b) REFERENCES b (id)',
			'INSERT INTO a VALUES (1, NULL)', 'INSERT INTO b VALUES (1, 1, NULL), (2, 1, 1)', 'UPDATE a SET b = 1',
			// The circle needs a change of a referenced table, which not every database takes (pagefeather#5230).
		], { mode: 'list' });
		const r = await fkRun(o, ['DROP TABLE a, b', 'SELECT id, a, up FROM b ORDER BY id'], { mode });
		assert.deepEqual([r.ok[0], r.results[1].rows], ['no', [['1', '1', null], ['2', '1', '1']]], JSON.stringify(r.results));
		o.close();
	});

	test(`a DROP TABLE that a CHECK refuses changes no row of a table with two keys on itself (${mode})`, { skip }, async () => {
		const o = await seeded(SETUP);
		await fkRun(o, [
			'CREATE TABLE s (id int PRIMARY KEY, up int, u2 int NOT NULL, CHECK (u2 <> id OR id = 1), FOREIGN KEY (up) REFERENCES s (id), FOREIGN KEY (u2) REFERENCES s (id))',
			'INSERT INTO s VALUES (1, NULL, 1)', 'INSERT INTO s VALUES (2, 1, 1)',
		], { mode });
		const r = await fkRun(o, ['DROP TABLE s', 'SELECT id, up, u2 FROM s ORDER BY id'], { mode });
		assert.deepEqual([r.ok[0], r.results[1].rows], ['no', [['1', null, '1'], ['2', '1', '1']]], JSON.stringify(r.results));
		o.close();
	});
}

// ---- #5188: RENAME ----
const FAMILY = [
	'CREATE TABLE t (id int PRIMARY KEY AUTO_INCREMENT, up int, v int, UNIQUE KEY u (v), KEY k (up), FOREIGN KEY (up) REFERENCES t (id), CHECK (v > 0))',
	'INSERT INTO t (up, v) VALUES (NULL, 1), (1, 2)',
	'CREATE TABLE c (id int PRIMARY KEY, tid int, FOREIGN KEY (tid) REFERENCES t (id) ON DELETE CASCADE)',
	'INSERT INTO c VALUES (1, 2)',
];
const show = (r, i) => r.results[i].rows[0][1];
const errorOf = (r, i) => r.results[i].error || '';

for (const mode of ['list', 'plain']) {
	test(`pagefeather#5188: ALTER TABLE ... RENAME moves the rows, the keys and the generated names (${mode})`, { skip }, async () => {
		const o = await seeded(SETUP);
		await fkRun(o, FAMILY, { mode });
		const r = await fkRun(o, ['ALTER TABLE t RENAME TO u', 'SHOW CREATE TABLE u', 'SHOW CREATE TABLE c', 'SELECT id, up, v FROM u ORDER BY id',
			// The old name is free, with the same key names.
			FAMILY[0], 'INSERT INTO u (up, v) VALUES (9, 3)', 'INSERT INTO u (up, v) VALUES (1, 2)', 'UPDATE u SET v = v', 'DELETE FROM u WHERE id = 2', 'SELECT COUNT(*) FROM c'], { mode });
		assert.deepEqual(okOf(r), ['ok', 'ok', 'ok', 'ok', 'ok', 'no', 'no', 'ok', 'ok', 'ok'], JSON.stringify(r.results.filter((x) => !x.ok)));
		assert.match(show(r, 1), /`u_ibfk_1` FOREIGN KEY \(`up`\) REFERENCES `u`[\s\S]*`u_chk_1`/);
		assert.match(show(r, 2), /`c_ibfk_1` FOREIGN KEY \(`tid`\) REFERENCES `u`/);
		assert.deepEqual(r.results[3].rows, [['1', null, '1'], ['2', '1', '2']]);
		assert.deepEqual(r.results[9].rows, [['0']], 'the cascade follows the new name');
		o.close();
	});

	test(`pagefeather#5188: RENAME TABLE takes the pairs in order (${mode})`, { skip }, async () => {
		const o = await seeded(SETUP);
		await fkRun(o, FAMILY, { mode });
		const r = await fkRun(o, ['CREATE TABLE n (id int PRIMARY KEY)', 'RENAME TABLE t TO old, n TO t', 'SHOW CREATE TABLE c', 'SHOW CREATE TABLE old', 'SELECT COUNT(*) FROM old', 'SELECT COUNT(*) FROM t', 'RENAME TABLE old TO OLD', 'SHOW TABLES'], { mode });
		assert.deepEqual(r.ok, Array(8).fill('ok'), JSON.stringify(r.results.filter((x) => !x.ok)));
		assert.match(show(r, 2), /REFERENCES `old`/);
		assert.match(show(r, 3), /`old_ibfk_1`/);
		assert.deepEqual([r.results[4].rows, r.results[5].rows], [[['2']], [['0']]]);
		assert.ok(r.results[7].rows.flat().includes('OLD'));
		o.close();
	});

	test(`pagefeather#5188: a RENAME that MySQL refuses changes nothing (${mode})`, { skip }, async () => {
		const o = await seeded(SETUP);
		await fkRun(o, [...FAMILY, 'CREATE TABLE d (id int, CONSTRAINT x_ibfk_1 FOREIGN KEY (id) REFERENCES t (id))'], { mode });
		const [before, wasTables] = [catalog(o), tables(o)];
		const refused = [
			['RENAME TABLE t TO u, c TO d', /1050/],
			['RENAME TABLE t TO t', /1050/],
			['RENAME TABLE t TO u, nope TO z', /1146|not found|doesn't exist/i],
			['ALTER TABLE t RENAME TO c', /1050/],
			['ALTER TABLE t RENAME TO x', /1826/],
			['ALTER TABLE t ADD COLUMN z int, RENAME TO u', /RENAME of a table with another change/],
			['ALTER TABLE t RENAME TO other.u', /another database/],
			['ALTER TABLE t RENAME INDEX nope TO z', /1176/],
			['ALTER TABLE t RENAME INDEX k TO u', /1061/],
		];
		const r = await fkRun(o, refused.map(([sql]) => sql), { mode });
		refused.forEach(([sql, error], i) => assert.match(errorOf(r, i), error, sql));
		assert.deepEqual(catalog(o), before);
		assert.deepEqual(tables(o), wasTables);
		o.close();
	});

	test(`pagefeather#5188: RENAME INDEX renames a key and a unique key (${mode})`, { skip }, async () => {
		const o = await seeded(SETUP);
		await fkRun(o, FAMILY, { mode });
		const r = await fkRun(o, ['ALTER TABLE t RENAME INDEX k TO k2, RENAME KEY u TO u2', 'SHOW CREATE TABLE t', 'ALTER TABLE t RENAME INDEX u2 TO U2', 'ALTER TABLE t RENAME INDEX k2 TO x, RENAME INDEX U2 TO k2', 'SHOW CREATE TABLE t'], { mode });
		assert.deepEqual(r.ok, Array(5).fill('ok'), JSON.stringify(r.results.filter((x) => !x.ok)));
		assert.match(show(r, 1), /UNIQUE KEY `u2` \(`v`\)[\s\S]*KEY `k2` \(`up`\)/);
		assert.match(show(r, 4), /UNIQUE KEY `k2` \(`v`\)[\s\S]*KEY `x` \(`up`\)/);
		const indexes = tables(o).t.indexes.join('\n');
		assert.match(indexes, /UNIQUE INDEX .t__k2. ON .t. \(.v.\)/);
		assert.match(indexes, /INDEX .t__x. ON .t. \(.up.\)/);
		assert.equal(tables(o).t.indexes.length, 2);
		o.close();
	});
}

// Temporary tables are refused on the object and D1 (#5180); PDO SQLite has them. 'native' starts with an empty database.
test('pagefeather#5188: a temporary table takes a new name, and the table it hides keeps its own, on PDO SQLite', { skip }, async () => {
	const o = openObject(':memory:');
	const statements = ['CREATE TABLE q (id int)', 'INSERT INTO q VALUES (1), (2)',
		'CREATE TEMPORARY TABLE q (id int, v text, KEY v (v))', "INSERT INTO q VALUES (9, 'temp')", 'ALTER TABLE q RENAME TO tq', 'SELECT v FROM tq', 'SELECT COUNT(*) FROM q',
		'ALTER TABLE tq RENAME INDEX v TO w', 'SHOW CREATE TABLE tq', 'RENAME TABLE q TO q9', 'SELECT COUNT(*) FROM q9', 'DROP TEMPORARY TABLE tq', 'SHOW COLUMNS FROM q9'];
	const r = await run(o, statements, { mode: 'native' });
	assert.deepEqual(okOf(r), statements.map(() => 'ok'), JSON.stringify(r.results));
	assert.deepEqual([5, 6, 10].map((i) => String(r.results[i].rows)), ['temp', '2', '2']);
	assert.match(r.results[8].rows[0][1], /KEY `w`/);
	o.close();
});

// pagefeather#5189: MySQL refuses a name that a DROP TABLE holds twice (1066) and drops nothing.
// 'native' (PDO SQLite) is a new database in memory, so its setup is part of each run.
const TWICE = ['DROP TABLE q, q', 'DROP TABLE q, `Q`', 'DROP TABLE wp.q, q', 'DROP TABLE q, r, q', 'DROP TABLE IF EXISTS q, q'];
const WITH_R = [...SETUP, 'CREATE TABLE r (id int)', 'INSERT INTO r VALUES (1)'];
const KEPT = ['SHOW TABLES', 'SHOW CREATE TABLE q', 'SHOW INDEX FROM q', 'SELECT id, v FROM q ORDER BY id', 'SELECT id FROM r'];
for (const mode of ['list', 'plain', 'native']) {
	const setup = mode === 'native' ? WITH_R : [];
	const open = () => seeded(mode === 'native' ? SETUP : WITH_R);
	test(`a DROP TABLE with a name twice is refused and drops nothing (${mode})`, { skip, timeout: 60000 }, async () => {
		const o = await open();
		const [before, wasTables] = [catalog(o), tables(o)];
		const r = await run(o, [...setup, ...KEPT, ...TWICE, ...KEPT, 'DROP TABLE q, r', 'SHOW TABLES'], { mode });
		const got = r.results.slice(setup.length);
		const [was, refused, is, after] = [got.slice(0, KEPT.length), got.slice(KEPT.length, -KEPT.length - 2), got.slice(-KEPT.length - 2, -2), got.slice(-2)];
		assert.deepEqual(okOf({ results: was }), KEPT.map(() => 'ok'), JSON.stringify(was));
		assert.deepEqual(okOf({ results: refused }), TWICE.map(() => 'no'), JSON.stringify(refused));
		for (const x of refused) assert.match(x.error, /1066 Not unique table\/alias: 'q'/i);
		assert.deepEqual(is.map((x) => x.rows), was.map((x) => x.rows));
		assert.deepEqual(okOf({ results: after }), ['ok', 'ok'], JSON.stringify(after));
		assert.deepEqual(after[1].rows.flat(), ['p']);
		if (mode !== 'native') {
			assert.deepEqual(Object.keys(tables(o)).sort(), ['#sequence', 'p']);
			assert.deepEqual(tables(o).p, wasTables.p);
			assert.notDeepEqual(catalog(o), before); // the last statement ran on this file
		}
		o.close();
	});

	test(`a refused DROP TABLE with a name twice writes nothing (${mode === 'native' ? 'native, temporary' : mode})`, { skip }, async () => {
		const o = await open();
		const [before, wasTables] = [catalog(o), tables(o)];
		const made = mode === 'native' ? [...setup, 'CREATE TEMPORARY TABLE tt (x int)', 'INSERT INTO tt VALUES (7)'] : [];
		const refused = mode === 'native' ? ['DROP TEMPORARY TABLE tt, TT', 'DROP TEMPORARY TABLE IF EXISTS tt, tt'] : [...TWICE, 'DROP TEMPORARY TABLE q, Q', 'DROP TEMPORARY TABLE IF EXISTS q, q'];
		const after = mode === 'native' ? ['SELECT x FROM tt', 'DROP TEMPORARY TABLE tt'] : [];
		const r = await run(o, [...made, ...refused, ...after], { mode });
		assert.deepEqual(okOf(r), [...made.map(() => 'ok'), ...refused.map(() => 'no'), ...after.map(() => 'ok')], JSON.stringify(r.results));
		if (after.length) assert.deepEqual(r.results.at(-2).rows.flat(), ['7']);
		assert.deepEqual(catalog(o), before);
		assert.deepEqual(tables(o), wasTables);
		o.close();
	});
}

// ---- #5188: the undo triggers after a rename, the put-back, and what is refused before the first write ----
const newLog = () => createUndoLog({ stats: { txnOps: 0, undoRows: 0 }, log: () => {}, frames: true, forgetRequestCache: () => {} });
// What the first write of a later request does before it is logged.
function triggersAtNextWrite(o) {
	const undo = newLog();
	undo.arm(o.db, 'req-check', o.storage);
	undo.txnOp(o.db, o.storage, { op: 'begin' });
	undo.txnOp(o.db, o.storage, { op: 'commit' });
	undo.end(o.db, o.storage);
}
const userTables = (o) => o.d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'").all().map((r) => r.name);
// Each user table has its three undo triggers, and each of them writes its undo row for that table.
function wrongTriggers(o) {
	const wrong = [];
	for (const table of userTables(o)) {
		const triggers = o.d.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? AND name LIKE '\\_wp\\_undo\\_%' ESCAPE '\\'").all(table);
		if (triggers.length !== 3) wrong.push(`${table} has ${triggers.length} triggers`);
		for (const { sql } of triggers) {
			for (const [, named] of sql.matchAll(/'(?:DELETE FROM|UPDATE|INSERT INTO) "([^"]+)"/g)) {
				if (named !== table) wrong.push(`a trigger on ${table} undoes into ${named}`);
			}
		}
	}
	return wrong;
}
const dataOf = (o) => Object.fromEntries(userTables(o).sort().map((t) => [t, o.d.prepare(`SELECT id, v FROM ${q(t)} ORDER BY id`).all().map((r) => r.id + ':' + r.v)]));
// name -> [the tables before, the rename]
const RENAMES = {
	'the same length': [['pp'], 'RENAME TABLE pp TO px'],
	'another length': [['pp'], 'ALTER TABLE pp RENAME TO longer'],
	'a swap': [['t1', 't2'], 'RENAME TABLE t1 TO tx, t2 TO t1, tx TO t2'],
	'a three-way swap': [['t1', 't2', 't3'], 'RENAME TABLE t1 TO tx, t2 TO t1, t3 TO t2, tx TO t3'],
	'a_old and a_new': [['aa', 'aa_new'], 'RENAME TABLE aa TO aa_old, aa_new TO aa'],
	// pagefeather#5233: a comment in front does not hide the rename from the commit point.
	'a new name behind a comment': [['pp'], '/* migrate */ RENAME TABLE pp TO px'],
	'a swap behind a line comment': [['t1', 't2'], '-- migrate\n# again\nRENAME TABLE t1 TO tx, t2 TO t1, tx TO t2'],
};
for (const [name, [names, rename]] of Object.entries(RENAMES)) {
	for (const how of ['ROLLBACK', 'a failed request', 'recover() in a new isolate', 'a later request in the same isolate']) {
		test(`pagefeather#5188: ${how} after a rename to ${name} undoes into the right tables`, { skip, timeout: 60000 }, async () => {
			const o = await seeded(names.flatMap((t, i) => [`CREATE TABLE ${t} (id int PRIMARY KEY, v int)`, `INSERT INTO ${t} VALUES (1, ${10 * (i + 1)}), (2, ${10 * (i + 1) + 1})`]));
			const undo = newLog();
			undo.arm(o.db, 'req-1', o.storage);
			const state = workerState(o, undo);
			// Each table has its triggers before the rename, as on a site that has run.
			const first = await run(o, [...names.map((t) => `UPDATE ${t} SET v = v + 100`), rename], { state, wpdb: true });
			assert.deepEqual(okOf(first), okOf(first).map(() => 'ok'), JSON.stringify(first.results));
			if (how === 'a later request in the same isolate') {
				undo.end(o.db, o.storage);
				undo.arm(o.db, 'req-2', o.storage);
			}
			const was = dataOf(o);
			const writes = userTables(o).flatMap((t) => [`UPDATE ${t} SET v = v + 1`, `DELETE FROM ${t} WHERE id = 1`, `INSERT INTO ${t} VALUES (7, 7)`]);
			const statements = how === 'ROLLBACK' ? ['START TRANSACTION', ...writes, 'ROLLBACK'] : writes;
			const second = await run(o, statements, { state, wpdb: true });
			assert.deepEqual(okOf(second), statements.map(() => 'ok'), JSON.stringify(second.results));
			assert.deepEqual(wrongTriggers(o), []);
			if (how === 'recover() in a new isolate') newLog().recover(o.db, o.storage);
			else if (how !== 'ROLLBACK') undo.rollbackFrame(o.db, o.storage);
			assert.deepEqual(dataOf(o), was);
			o.close();
		});
	}
}

// pagefeather#5188 with pagefeather#5194: a rename of tables with foreign key actions, then a rollback. The rename is a
// commit point (MySQL's implicit commit), so the rows and the names of that point come back. cyc and cyd change their own
// rows (ON UPDATE CASCADE), so their UPDATE takes its place in the log before its actions.
const cyc = (t, n) => [`CREATE TABLE ${t} (id int PRIMARY KEY, up int, v int, FOREIGN KEY (up) REFERENCES ${t} (id) ON UPDATE CASCADE ON DELETE CASCADE)`, `INSERT INTO ${t} VALUES (1, NULL, ${n + 1}), (2, 1, ${n + 2}), (3, 3, ${n + 3})`];
const ACTIONS = [
	'CREATE TABLE par (id int PRIMARY KEY, v int)',
	'INSERT INTO par VALUES (1, 1), (2, 2), (3, 3)',
	'CREATE TABLE kid (id int PRIMARY KEY, pid int, v int, FOREIGN KEY (pid) REFERENCES par (id) ON UPDATE CASCADE ON DELETE CASCADE)',
	'INSERT INTO kid VALUES (1, 1, 1), (2, 2, 2), (3, 3, 3)',
	...cyc('cyc', 0),
	...cyc('cyd', 100),
];
const ACTION_RENAMES = {
	'a parent and its child': ['RENAME TABLE par TO par2, kid TO kid2', { par: 'par2' }],
	'a parent and its child behind a comment': ['/* both */ RENAME TABLE par TO par2, kid TO kid2', { par: 'par2' }],
	'a table with places': ['ALTER TABLE cyc RENAME TO cyc2', { cyc: 'cyc2' }],
	'a swap of two tables with places': ['RENAME TABLE cyc TO tx, cyd TO cyc, tx TO cyd', {}],
};
const everyRow = (o) => Object.fromEntries(userTables(o).sort().map((t) => [t, o.d.prepare(`SELECT * FROM ${q(t)} ORDER BY id`).all().map((r) => Object.values(r).join(':'))]));
const triggerCounts = (o) => Object.fromEntries(userTables(o).sort().map((t) => [t, o.d.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?").get(t).n]));
const changes = (names) => {
	const par = names.par || 'par';
	const self = [names.cyc || 'cyc', 'cyd'];
	return [
		`UPDATE ${par} SET id = id + 100 WHERE id = 1`,
		`DELETE FROM ${par} WHERE id = 2`,
		...self.flatMap((t) => [`UPDATE ${t} SET id = 103 WHERE id = 3`, `UPDATE ${t} SET id = 101 WHERE id = 1`, `DELETE FROM ${t} WHERE id = 101`, `INSERT INTO ${t} VALUES (7, 7, 7)`]),
	];
};
for (const [name, [rename, names]] of Object.entries(ACTION_RENAMES)) {
	for (const how of ['ROLLBACK', 'a failed request', 'recover() in a new isolate']) {
		test(`pagefeather#5188: ${how} after a rename of ${name} puts back every row, actions too`, { skip, timeout: 60000 }, async () => {
			const o = await seeded(ACTIONS);
			const undo = newLog();
			undo.arm(o.db, 'req-1', o.storage);
			const state = workerState(o, undo);
			const before = ['UPDATE par SET v = v + 10', 'UPDATE par SET id = 9 WHERE id = 3', 'UPDATE cyc SET v = v + 10', 'UPDATE cyd SET v = v + 10'];
			const first = await run(o, ['START TRANSACTION', ...before, rename], { state, wpdb: true });
			assert.deepEqual(okOf(first), okOf(first).map(() => 'ok'), JSON.stringify(first.results));
			const was = everyRow(o);
			assert.equal(Object.values(was).flat().length, 12);
			const writes = changes(names);
			const statements = how === 'ROLLBACK' ? ['START TRANSACTION', ...writes, 'ROLLBACK'] : writes;
			const second = await run(o, statements, { state, wpdb: true });
			assert.deepEqual(okOf(second), statements.map(() => 'ok'), JSON.stringify(second.results));
			// cyc and cyd have four triggers (the place too), the others three.
			assert.deepEqual(triggerCounts(o), Object.fromEntries(userTables(o).sort().map((t) => [t, t.startsWith('cy') ? 4 : 3])));
			if (how === 'recover() in a new isolate') newLog().recover(o.db, o.storage);
			else if (how !== 'ROLLBACK') undo.rollbackFrame(o.db, o.storage);
			assert.deepEqual(everyRow(o), was);
			assert.deepEqual(o.d.prepare('PRAGMA foreign_key_check').all(), []);
			o.close();
		});
	}
	test(`pagefeather#5188: a PHP stop before the list of a rename of ${name} leaves every row and the schema`, { skip, timeout: 60000 }, async () => {
		const probe = await seeded(ACTIONS);
		const at = (await run(probe, [rename], { state: armed(probe).state, wpdb: true })).messages.findIndex((m) => m.list) + 1;
		probe.close();
		assert.ok(at > 0, 'the rename sends a list');
		const o = await seeded(ACTIONS);
		const { undo, state } = armed(o);
		const was = [catalog(o), userTables(o).sort(), everyRow(o)];
		await run(o, [rename], { state, wpdb: true, stopAt: at });
		undo.end(o.db, o.storage);
		assert.deepEqual([catalog(o), userTables(o).sort(), everyRow(o)], was);
		o.close();
	});
}

// pf_put_back runs only where the list does. With no armed frame, nothing else puts the catalog back.
for (const [name, statement] of [['ALTER TABLE ... RENAME', 'ALTER TABLE p RENAME TO p2'], ['RENAME TABLE', 'RENAME TABLE q TO q2'], ['RENAME TABLE of two', 'RENAME TABLE p TO p_old, q TO p']]) {
	test(`pagefeather#5188: a storage error at each write of ${name} leaves the catalog that of the tables`, { skip, timeout: 120000 }, async () => {
		const setup = [...SETUP, ...CHILDREN];
		const sides = [await seeded(setup)];
		sides.push(await seeded(setup));
		await run(sides[1], [statement]);
		const side = (o) => timeless([catalog(o), userTables(o).sort()]);
		const whole = sides.map(side);
		sides.forEach((o) => o.close());
		for (let k = 1; ; k++) {
			const o = await seeded(setup);
			let writes = 0;
			o.onWrite = () => { if (++writes === k) throw new Error('database or disk is full'); };
			await run(o, [statement]);
			o.onWrite = null;
			assert.ok(whole.includes(side(o)), `write ${k}: ${side(o)}`);
			o.close();
			if (writes < k) break;
		}
	});
}

const OWN_NAMES = [
	'CREATE TABLE o1 (id int, v int, CONSTRAINT o1_chk_1 CHECK (v > 0), CONSTRAINT o2_chk_1 CHECK (id > 0))',
	'CREATE TABLE o3 (id int PRIMARY KEY, a int, b int, CONSTRAINT o3_ibfk_1 FOREIGN KEY (a) REFERENCES t (id), CONSTRAINT o4_ibfk_1 FOREIGN KEY (b) REFERENCES t (id))',
];
const REFUSED_BEFORE_A_WRITE = [
	['ALTER TABLE t RENAME TO sqlite_foo', /not supported/i],
	['RENAME TABLE t TO ``', /1103/],
	['ALTER TABLE t RENAME TO ``', /1103/],
	['RENAME TABLE t TO ` `', /1103/],
	['ALTER TABLE t RENAME INDEX k TO ``', /1280/],
	['ALTER TABLE t RENAME INDEX k TO `k `', /1280/],
	['RENAME TABLE c TO z, t TO SQLite_a', /not supported/i],
	['RENAME TABLE o1 TO o2', /3822 Duplicate check constraint name 'o2_chk_1'/],
	['ALTER TABLE o3 RENAME TO o4', /1826 Duplicate foreign key constraint name 'o4_ibfk_1'/],
	['ALTER TABLE t RENAME INDEX k TO k9, RENAME INDEX nope TO k3', /1176/],
	['ALTER TABLE t RENAME INDEX k TO k9, RENAME INDEX k9 TO k8', /1176/],
	['ALTER TABLE t RENAME INDEX k TO k9, DROP INDEX k9', /1091/],
	['ALTER TABLE t RENAME INDEX u TO x, DROP INDEX x', /1091/],
	['ALTER TABLE t RENAME INDEX k TO a1, RENAME INDEX u TO a1', /1061/],
	['ALTER TABLE t RENAME INDEX k TO a1, ADD INDEX a1 (v)', /1061/],
	// Names that an added constraint or column takes, given or made up.
	['ALTER TABLE t RENAME INDEX k TO u1, ADD CONSTRAINT u1 UNIQUE (up)', /1061/],
	['ALTER TABLE t RENAME INDEX k TO v, ADD KEY (v)', /1061/],
	['ALTER TABLE t RENAME INDEX k TO v, ADD UNIQUE (v)', /1061/],
	['ALTER TABLE t RENAME INDEX k TO c, ADD COLUMN c int UNIQUE', /1061/],
];
// The driver has no 1060 here: its catalog refuses a second column of the name.
const DUPLICATE_COLUMN = /UNIQUE constraint failed: _wp_sqlite_mysql_information_schema_columns\./;
// The names of the indexes and of the constraints that the catalog holds for t.
const indexRows = (o) => ['statistics:index_name', 'table_constraints:constraint_name', 'key_column_usage:constraint_name'].map((part) => {
	const [table, column] = part.split(':');
	return o.d.prepare(`SELECT ${column} AS n FROM _wp_sqlite_mysql_information_schema_${table} WHERE table_name = 't' ORDER BY 1`).all().map((x) => x.n);
});

for (const mode of ['list', 'plain']) {
	test(`pagefeather#5188: a RENAME that is refused is refused before the first write (${mode})`, { skip }, async () => {
		const o = await seeded(SETUP);
		await fkRun(o, [...FAMILY, ...OWN_NAMES], { mode });
		const [before, wasTables] = [catalog(o), tables(o)];
		const writes = [];
		o.onWrite = (sql) => { if (!/^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(sql)) writes.push(sql); };
		const r = await fkRun(o, REFUSED_BEFORE_A_WRITE.map(([sql]) => sql), { mode });
		o.onWrite = null;
		const mixed = (sql) => mode === 'plain' && /RENAME INDEX .*, (ADD|DROP) /.test(sql);
		REFUSED_BEFORE_A_WRITE.forEach(([sql, error], i) => assert.match(errorOf(r, i), mixed(sql) ? /1235/ : error, sql));
		if (mode === 'plain') assert.deepEqual(writes.filter((sql) => /^\s*(UPDATE|INSERT|ALTER|DROP)\b[^;]*?(_wp_sqlite_mysql_information_schema_|TABLE |INDEX )/i.test(sql)), []);
		assert.deepEqual(catalog(o), before);
		assert.deepEqual(tables(o), wasTables);
		o.close();
	});

	test(`pagefeather#5188: a refused clause beside RENAME INDEX leaves no temporary name (${mode})`, { skip }, async () => {
		const o = await seeded(SETUP);
		await fkRun(o, ['CREATE TABLE t (id int PRIMARY KEY, up int, v int, UNIQUE KEY u (v), KEY k (up))'], { mode });
		const names = () => o.d.prepare("SELECT DISTINCT index_name AS n FROM _wp_sqlite_mysql_information_schema_statistics WHERE table_name = 't'").all().map((r) => r.n).sort();
		const before = names();
		const r = await fkRun(o, ['ALTER TABLE t RENAME INDEX k TO k9, ADD COLUMN v int'], { mode });
		const refusal = (error) => (mode === 'plain' ? /1235.*use two statements/ : error);
		assert.match(errorOf(r, 0), refusal(DUPLICATE_COLUMN));
		assert.deepEqual(names(), before);
		// A clause of the same statement took the old name: its index goes, and the old one is back.
		const shape = () => catalog(o);
		const was = shape();
		for (const [sql, error] of [
			['ALTER TABLE t RENAME INDEX k TO k9, ADD KEY k (v), ADD COLUMN v int', DUPLICATE_COLUMN],
			['ALTER TABLE t RENAME INDEX k TO u, ADD KEY u (v), DROP KEY nokey, DROP KEY u', /./],
			['ALTER TABLE t RENAME INDEX k TO k9, ADD UNIQUE KEY k (v), DROP FOREIGN KEY nofk', /./],
			['ALTER TABLE t RENAME INDEX k TO u, ADD KEY k (v), DROP CHECK nock, DROP KEY u', /./],
		]) {
			const taken = await fkRun(o, [sql], { mode });
			assert.match(errorOf(taken, 0), refusal(error), sql);
			assert.deepEqual(names(), before, sql);
			assert.deepEqual(shape(), was, sql);
		}
		o.close();
	});

	test(`pagefeather#5188: RENAME INDEX takes a name that the statement frees (${mode})`, { skip }, async () => {
		const o = await seeded(SETUP);
		await fkRun(o, ['CREATE TABLE t (id int PRIMARY KEY, x int, y int, z int, UNIQUE KEY u (y), KEY a (z), KEY j (y, z), KEY k (x))'], { mode });
		if (mode === 'plain') {
			const was = catalog(o);
			const both = await fkRun(o, ['ALTER TABLE t DROP COLUMN x, RENAME INDEX j TO k'], { mode });
			assert.match(errorOf(both, 0), /1235/);
			assert.deepEqual(catalog(o), was);
			o.close();
			return;
		}
		const r = await fkRun(o, ['ALTER TABLE t DROP COLUMN x, RENAME INDEX j TO k', 'ALTER TABLE t DROP CONSTRAINT u, RENAME INDEX a TO u', 'SHOW CREATE TABLE t'], { mode });
		assert.deepEqual(r.ok, Array(3).fill('ok'), JSON.stringify(r.results.filter((x) => !x.ok)));
		assert.match(show(r, 2), /KEY `k` \(`y`, `z`\)/);
		assert.match(show(r, 2), /\n  KEY `u` \(`z`\)/);
		assert.doesNotMatch(show(r, 2), /UNIQUE/);
		// An index with a column that stays is not free.
		const part = await fkRun(o, ['ALTER TABLE t DROP COLUMN y, RENAME INDEX u TO k'], { mode });
		assert.match(errorOf(part, 0), /1061/);
		o.close();
	});

	test(`pagefeather#5188: one failed catalog write while the old name goes back keeps the UNIQUE index (${mode})`, { skip: skip || mode === 'plain' }, async () => {
		for (const part of ['statistics', 'table_constraints', 'key_column_usage', 'referential_constraints']) {
			const o = await seeded(SETUP);
			await fkRun(o, ['CREATE TABLE t (id int PRIMARY KEY, v int, UNIQUE KEY u (v))', 'INSERT INTO t VALUES (1, 1)'], { mode });
			const was = indexRows(o);
			let updates = 0;
			// The first UPDATE moves u aside, the second one puts it back.
			o.onWrite = (sql) => { if (new RegExp(`^\\s*UPDATE\\s+\\S*information_schema_${part}\\b`).test(sql) && ++updates === 2) throw new Error('Network connection lost.'); };
			const r = await fkRun(o, ['ALTER TABLE t RENAME INDEX u TO u2, ADD COLUMN v int'], { mode });
			o.onWrite = null;
			assert.deepEqual(r.ok, ['no'], part);
			assert.ok(updates >= 2, part + ' was not written');
			assert.deepEqual(indexRows(o), was, part);
			const next = await fkRun(o, ['ALTER TABLE t ADD COLUMN w int', 'INSERT INTO t (id, v) VALUES (2, 1)'], { mode });
			assert.deepEqual(next.ok, ['ok', 'no'], part + JSON.stringify(next.results));
			o.close();
		}
	});

	test(`pagefeather#5188: one failed catalog write of a new index name puts every old name back (${mode})`, { skip }, async () => {
		for (const part of ['statistics', 'table_constraints', 'key_column_usage', 'referential_constraints']) {
			const o = await seeded(SETUP);
			await fkRun(o, ['CREATE TABLE t (id int PRIMARY KEY, up int, v int, UNIQUE KEY u (v), UNIQUE KEY k (up))'], { mode });
			const was = indexRows(o);
			let updates = 0;
			// Two writes move the swap aside; the fourth is the second new name.
			o.onWrite = (sql) => { if (new RegExp(`^\\s*UPDATE\\s+\\S*information_schema_${part}\\b`).test(sql) && ++updates === 4) throw new Error('Network connection lost.'); };
			const r = await fkRun(o, ['ALTER TABLE t RENAME INDEX k TO u, RENAME INDEX u TO k'], { mode });
			o.onWrite = null;
			assert.deepEqual(r.ok, ['no'], part);
			assert.deepEqual(indexRows(o), was, part);
			o.close();
		}
	});

	test(`pagefeather#5188: a lost read of the undo stops neither the undo nor the first error (${mode})`, { skip }, async () => {
		for (const lost of [1, 2]) {
			const o = await seeded(SETUP);
			await fkRun(o, ['CREATE TABLE t (id int PRIMARY KEY, up int, v int, UNIQUE KEY u (v), UNIQUE KEY k (up))'], { mode });
			const was = indexRows(o);
			let [updates, reads] = [0, 0];
			// Two writes move the swap aside; the fourth is the second new name.
			o.onWrite = (sql) => { if (/^\s*UPDATE\s+\S*information_schema_statistics\b/.test(sql) && ++updates === 4) throw new Error('Network connection lost.'); };
			o.onRead = (sql) => { if (updates >= 4 && /SELECT COUNT\(\*\) FROM \S*information_schema_statistics\b/.test(sql) && ++reads <= lost) throw new Error('the read was lost'); };
			const r = await fkRun(o, ['ALTER TABLE t RENAME INDEX k TO u, RENAME INDEX u TO k'], { mode });
			[o.onWrite, o.onRead] = [null, null];
			assert.match(errorOf(r, 0), /Network connection lost/, String(lost));
			assert.ok(reads >= lost, `${reads} reads`);
			assert.deepEqual(indexRows(o), was, String(lost));
			o.close();
		}
	});

	// Each answer is MySQL 8.4.13's, but for the first one: there it is 1054.
	test(`pagefeather#5188: RENAME INDEX does not take the name of an index that keeps a column (${mode})`, { skip }, async () => {
		const made = 'CREATE TABLE t (id int PRIMARY KEY, x int, y int, KEY k (x), KEY a (y))';
		for (const [sql, error] of [
			['ALTER TABLE t CHANGE x xx int, DROP COLUMN x, RENAME INDEX a TO k', /1061/],
			['ALTER TABLE t DROP COLUMN x, ADD COLUMN x int, RENAME INDEX a TO k', /1061/],
			['ALTER TABLE t DROP COLUMN x, RENAME INDEX k TO n1', /1176/],
		]) {
			const o = await seeded(SETUP);
			await fkRun(o, [made, 'INSERT INTO t VALUES (1, 7, 8)'], { mode });
			const [was, shape] = [catalog(o), tables(o)];
			const r = await fkRun(o, [sql], { mode });
			assert.match(errorOf(r, 0), mode === 'plain' ? /1235/ : error, sql);
			assert.deepEqual(catalog(o), was, sql);
			assert.deepEqual(tables(o), shape, sql);
			o.close();
		}
	});

	test(`pagefeather#5188: DROP CONSTRAINT of a name that two constraints have is 3939 beside RENAME INDEX (${mode})`, { skip }, async () => {
		for (const second of ['CONSTRAINT j CHECK (x > 0)', 'CONSTRAINT j FOREIGN KEY (z) REFERENCES fp (id)']) {
			const o = await seeded(SETUP);
			const made = await fkRun(o, [PARENT, `CREATE TABLE t (id int PRIMARY KEY, x int, y int, z int, UNIQUE KEY j (y), ${second})`], { mode });
			assert.deepEqual(made.ok, ['ok', 'ok'], JSON.stringify(made.results));
			const [was, shape] = [catalog(o), tables(o)];
			const r = await fkRun(o, ['ALTER TABLE t DROP CONSTRAINT j, RENAME INDEX j TO n1'], { mode });
			assert.match(errorOf(r, 0), mode === 'plain' ? /1235/ : /3939/, second);
			assert.deepEqual(catalog(o), was, second);
			assert.deepEqual(tables(o), shape, second);
			o.close();
		}
	});

	test(`pagefeather#5188: a CHANGE to the name of a dropped column does not keep its index (${mode})`, { skip }, async () => {
		for (const [sql, ok] of [
			['ALTER TABLE t DROP COLUMN x, CHANGE y x int, RENAME INDEX a TO k', true],
			['ALTER TABLE t DROP COLUMN x, CHANGE y x int, RENAME INDEX k TO n1', false],
		]) {
			const o = await seeded(SETUP);
			await fkRun(o, ['CREATE TABLE t (id int PRIMARY KEY, x int, y int, KEY k (x), KEY a (y))', 'INSERT INTO t VALUES (1, 7, 8)'], { mode });
			const was = catalog(o);
			const r = await fkRun(o, [sql, 'SHOW CREATE TABLE t'], { mode });
			if (mode === 'plain' || !ok) {
				assert.match(errorOf(r, 0), mode === 'plain' ? /1235/ : /1176/, sql);
				assert.deepEqual(catalog(o), was, sql);
			} else {
				assert.deepEqual(r.ok, ['ok', 'ok'], JSON.stringify(r.results));
				assert.match(show(r, 1), /KEY `k` \(`x`\)/);
				assert.doesNotMatch(show(r, 1), /KEY `a`/);
			}
			o.close();
		}
	});

	test(`pagefeather#5188: a leftover temporary name does not cost an index (${mode})`, { skip }, async () => {
		const o = await seeded(SETUP);
		await fkRun(o, ['CREATE TABLE t (id int PRIMARY KEY, b int, c int, UNIQUE KEY v (b), UNIQUE KEY _wp_tmp_index_0 (c))', 'INSERT INTO t VALUES (1, 1, 1)'], { mode });
		const r = await fkRun(o, ['ALTER TABLE t RENAME INDEX v TO v9', 'ALTER TABLE t ADD COLUMN w int', 'INSERT INTO t (id, b, c) VALUES (2, 1, 2)', 'SHOW CREATE TABLE t'], { mode });
		assert.deepEqual(r.ok, ['ok', 'ok', 'no', 'ok'], JSON.stringify(r.results));
		assert.match(show(r, 3), /UNIQUE KEY `v9` \(`b`\)/);
		assert.match(show(r, 3), /UNIQUE KEY `_wp_tmp_index_0` \(`c`\)/);
		o.close();
	});

	test(`pagefeather#5188: no lost write of the undo leaves a child's foreign key at a temporary name (${mode})`, { skip: skip || mode === 'plain' }, async () => {
		const o = await seeded(SETUP);
		const made = await fkRun(o, ['CREATE TABLE t (id int PRIMARY KEY, v int, UNIQUE KEY u (v))', 'CREATE TABLE kid (id int, p int, CONSTRAINT kid_fk FOREIGN KEY (p) REFERENCES t (v))'], { mode });
		assert.deepEqual(made.ok, ['ok', 'ok'], JSON.stringify(made.results));
		const was = catalog(o);
		let updates = 0;
		// The first write moves u aside; every later one is of the undo.
		o.onWrite = (sql) => { if (/^\s*UPDATE\s+\S*information_schema_referential_constraints\b/.test(sql) && ++updates > 1) throw new Error('Network connection lost.'); };
		const r = await fkRun(o, ['ALTER TABLE t RENAME INDEX u TO u2, ADD COLUMN v int'], { mode });
		o.onWrite = null;
		assert.deepEqual(r.ok, ['no']);
		assert.ok(updates > 1);
		assert.deepEqual(catalog(o), was);
		o.close();
	});

	test(`pagefeather#5188: a refused RENAME INDEX keeps the letters of the old name (${mode})`, { skip }, async () => {
		const o = await seeded(SETUP);
		await fkRun(o, ['CREATE TABLE t (id int PRIMARY KEY, v int, KEY `x y` (v))'], { mode });
		const r = await fkRun(o, ['ALTER TABLE t RENAME INDEX `X Y` TO q, ADD COLUMN v int'], { mode });
		assert.match(errorOf(r, 0), mode === 'plain' ? /1235/ : DUPLICATE_COLUMN);
		assert.deepEqual(o.d.prepare("SELECT index_name AS n FROM _wp_sqlite_mysql_information_schema_statistics WHERE table_name = 't' ORDER BY 1").all().map((x) => x.n), ['PRIMARY', 'x y']);
		o.close();
	});

	test(`pagefeather#5188: RENAME INDEX reads the names from before the statement (${mode})`, { skip }, async () => {
		const o = await seeded(SETUP);
		// No table points at t: a rebuild of a parent has its own limits without the list.
		await fkRun(o, ['CREATE TABLE t (id int PRIMARY KEY, up int, v int, UNIQUE KEY u (v), KEY k (up))'], { mode });
		const r = await fkRun(o, ['ALTER TABLE t RENAME INDEX k TO u, RENAME INDEX u TO k', 'SHOW CREATE TABLE t'], { mode });
		assert.deepEqual(r.ok, Array(2).fill('ok'), JSON.stringify(r.results.filter((x) => !x.ok)));
		assert.match(show(r, 1), /UNIQUE KEY `k` \(`v`\)[\s\S]*KEY `u` \(`up`\)/);
		const dropped = await fkRun(o, ['ALTER TABLE t RENAME INDEX k TO u, DROP INDEX u', 'SHOW CREATE TABLE t'], { mode });
		if (mode === 'plain') assert.match(errorOf(dropped, 0), /1235/);
		else {
			assert.deepEqual(dropped.ok, ['ok', 'ok'], JSON.stringify(dropped.results));
			assert.match(show(dropped, 1), /PRIMARY KEY \(`id`\),\n  UNIQUE KEY `u` \(`v`\)\n\)/);
			// The primary key and the unique key on v. The key on up is dropped.
			assert.deepEqual(tables(o).t.indexes.filter((sql) => sql !== 'null'), ['CREATE UNIQUE INDEX `t__u` ON `t` (`v`)']);
		}
		o.close();
	});

	test(`pagefeather#5188: a RENAME changes only the generated names of its own table (${mode})`, { skip }, async () => {
		const o = await seeded(SETUP);
		await fkRun(o, [...FAMILY,
			'CREATE TABLE other (id int, v int, w int, UNIQUE KEY t_ibfk_1 (v))',
			// A FOREIGN KEY of this name does not block a CHECK of it.
			'CREATE TABLE f (id int, CONSTRAINT u_chk_1 FOREIGN KEY (id) REFERENCES t (id))',
			'CREATE TABLE g (id int, v int, CONSTRAINT g_ibfk_01 CHECK (v > 0), CONSTRAINT g_ibfk_text FOREIGN KEY (id) REFERENCES t (id))',
		], { mode });
		const r = await fkRun(o, ['ALTER TABLE t RENAME TO u', 'SHOW CREATE TABLE other', 'ALTER TABLE other ADD UNIQUE KEY u_ibfk_1 (w)', 'SHOW CREATE TABLE u', 'RENAME TABLE g TO h', 'SHOW CREATE TABLE h'], { mode });
		assert.deepEqual(r.ok, Array(6).fill('ok'), JSON.stringify(r.results.filter((x) => !x.ok)));
		assert.match(show(r, 1), /UNIQUE KEY `t_ibfk_1`/);
		assert.match(show(r, 3), /`u_chk_1` CHECK/);
		assert.match(show(r, 5), /`h_ibfk_text` FOREIGN KEY/);
		assert.match(show(r, 5), /`g_ibfk_01` CHECK/);
		o.close();
	});
}

// pagefeather#5236: MySQL 8.4 refuses these with 1553 and keeps the key.
const NEEDED = [
	'CREATE TABLE t (id int PRIMARY KEY, v int, UNIQUE KEY u (v), KEY k (v))',
	'CREATE TABLE kid (id int, p int, KEY p (p), CONSTRAINT kid_fk FOREIGN KEY (p) REFERENCES t (v))',
];
// Each statement is one transaction of its own, as D1 and Bunny Database run them.
const alone = (o) => {
	o.db.exec = (sql, ...params) => {
		const statement = o.d.prepare(sql);
		const columns = statement.columns().map((c) => c.name);
		let rows = [], changes = 0;
		if (columns.length) { statement.setReturnArrays(true); rows = statement.all(...params); } else changes = Number(statement.run(...params).changes);
		return { columnNames: columns, rowsRead: rows.length, rowsWritten: changes, raw: () => rows[Symbol.iterator](), toArray: () => rows.map((r) => Object.fromEntries(columns.map((c, i) => [c, r[i]]))), one: () => Object.fromEntries(columns.map((c, i) => [c, rows[0][i]])) };
	};
	o.storage.sync = async () => {};
	o.d.exec('PRAGMA foreign_keys = ON');
	return o;
};
const needed = async (mode, setup) => {
	const o = await seeded(setup);
	if (mode === 'plain') alone(o);
	// As D1: the foreign keys are on, and the setting cannot be changed.
	if (mode === 'd1') o.d.exec('PRAGMA foreign_keys = ON; BEGIN');
	return o;
};
const answer = (r) => (r.results[0].ok ? 'ok' : /\b\d{4}\b.*/.exec(r.results[0].error)?.[0] ?? r.results[0].error);
const everything = (o) => ({ catalog: catalog(o), tables: tables(o), foreignKeys: foreignKeys(o) });
const FK_NEEDS = (name) => `1553 Cannot drop index '${name}': needed in a foreign key constraint`;

for (const mode of ['list', 'plain', 'd1']) {
	const as = mode === 'd1' ? 'plain' : mode;
	test(`#5236 ${mode}: a key that a foreign key needs is not dropped, and nothing changes`, { skip }, async () => {
		for (const rows of [['INSERT INTO t VALUES (1,1)', 'INSERT INTO kid VALUES (1,1)'], ['INSERT INTO t VALUES (1,1)']]) {
			const o = await needed(mode, [...NEEDED, ...rows]);
			const before = everything(o);
			for (const [statement, name] of [['ALTER TABLE t DROP INDEX u', 'u'], ['DROP INDEX u ON t', 'u'], ['ALTER TABLE t DROP KEY U, ADD COLUMN z int', 'U'], ['ALTER TABLE kid DROP INDEX p', 'p'], ['DROP INDEX p ON kid', 'p'], ['ALTER TABLE t DROP INDEX u, ADD KEY u2 (v)', 'u']]) {
				const r = await run(o, [statement], { mode: as });
				assert.equal(answer(r), FK_NEEDS(name), statement);
				assert.deepEqual(everything(o), before, statement);
			}
			assert.match(answer(await run(o, ['INSERT INTO t (id,v) VALUES (2,1)'], { mode: as })), /UNIQUE/);
			assert.match(answer(await run(o, ['INSERT INTO kid VALUES (2,5)'], { mode: as })), /FOREIGN KEY/);
			o.close();
		}
	});

	test(`#5236 ${mode}: the drop is made when another key serves the foreign key, or none is left to serve`, { skip }, async () => {
		const rows = ['INSERT INTO t VALUES (1,1)', 'INSERT INTO kid VALUES (1,1)'];
		for (const [extra, statement] of [
			[[], 'ALTER TABLE t DROP INDEX k'],
			[[], 'DROP INDEX k ON t'],
			[['CREATE UNIQUE INDEX u2 ON t (v)'], 'ALTER TABLE t DROP INDEX u'],
			[['CREATE UNIQUE INDEX u2 ON t (v)'], 'DROP INDEX u ON t'],
			[[], 'ALTER TABLE t DROP INDEX u, ADD UNIQUE KEY u2 (v)'],
			[['CREATE INDEX p2 ON kid (p, id)'], 'ALTER TABLE kid DROP INDEX p'],
			[[], 'ALTER TABLE kid DROP INDEX p, DROP FOREIGN KEY kid_fk'],
		]) {
			const o = await needed(mode, [...NEEDED, ...extra, ...rows]);
			const table = statement.includes('kid') ? 'kid' : 't';
			const name = /DROP (?:INDEX|KEY) (\w+)/.exec(statement)[1];
			// On D1 an ALTER TABLE of the referenced table is refused (pagefeather#5230).
			if (mode === 'd1' && statement.startsWith('ALTER TABLE t ')) {
				const before = everything(o);
				assert.match(answer(await run(o, [statement], { mode: as })), /^1235 /, statement);
				assert.deepEqual(everything(o), before, statement);
				o.close();
				continue;
			}
			assert.equal(answer(await run(o, [statement], { mode: as })), 'ok', statement);
			assert.equal(o.d.prepare('SELECT COUNT(*) AS n FROM _wp_sqlite_mysql_information_schema_statistics WHERE table_name = ? AND index_name = ?').get(table, name).n, 0, statement);
			assert.equal(o.d.prepare('SELECT COUNT(*) AS n FROM kid').get().n, 1, statement);
			o.close();
		}
	});
}

test('#5236 plain: foreign keys are on again when the check after a rebuild fails', { skip }, async () => {
	// SQLite cannot check a key on a column with no unique index: the check of the rebuild fails.
	const o = alone(await seeded(['CREATE TABLE a (id int PRIMARY KEY, v int, KEY k (v))', 'CREATE TABLE b (p int, KEY p (p), CONSTRAINT b_fk FOREIGN KEY (p) REFERENCES a (v))']));
	const r = await run(o, ['ALTER TABLE a ADD COLUMN z int'], { mode: 'plain' });
	assert.match(String(r.results[0].error), /foreign key mismatch/);
	assert.equal(o.d.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
	o.close();
});

// pagefeather#5230: without a list, a rebuild of a parent is made only when the foreign keys can be turned off.
const PARENT_ROW = ['CREATE TABLE parent (id int PRIMARY KEY, v int, n int, UNIQUE KEY u (v))', 'INSERT INTO parent VALUES (1,1,1)'];
const POINTING = {
	...Object.fromEntries([['cascade', ' ON DELETE CASCADE'], ['set null', ' ON DELETE SET NULL'], ['no action', '']].map(([name, action]) => [name,
		[...PARENT_ROW, `CREATE TABLE child (id int PRIMARY KEY, pid int, KEY p (pid), CONSTRAINT child_fk FOREIGN KEY (pid) REFERENCES parent (id)${action})`, 'INSERT INTO child VALUES (1,1)']])),
	self: ['CREATE TABLE parent (id int PRIMARY KEY, v int, n int, up int, UNIQUE KEY u (v), KEY up (up), CONSTRAINT parent_fk FOREIGN KEY (up) REFERENCES parent (id) ON DELETE CASCADE)', 'INSERT INTO parent VALUES (1,1,1,NULL), (2,2,2,1)'],
};
const REBUILDS = ['ALTER TABLE parent DROP INDEX u', 'ALTER TABLE parent MODIFY n bigint', 'ALTER TABLE parent ADD COLUMN c int', 'OPTIMIZE TABLE parent'];

test('#5230 plain: where foreign keys stay on, a rebuild of a parent is refused and nothing changes', { skip, timeout: 120000 }, async () => {
	for (const [name, setup] of Object.entries(POINTING)) {
		for (const statement of REBUILDS) {
			const o = await seeded(setup);
			o.d.exec('PRAGMA foreign_keys = ON');
			const before = everything(o);
			// In an open transaction SQLite ignores the setting, as a database that always enforces its keys does.
			o.d.exec('BEGIN');
			const r = await run(o, [statement], { mode: 'plain' });
			const said = JSON.stringify(r.results[0]);
			assert.match(said, /1235 This version of MySQL doesn't yet support 'a table change of parent/, `${name}: ${statement}`);
			assert.deepEqual(everything(o), before, `${name}: ${statement}`);
			o.close();
		}
	}
});

test('#5230 plain: where foreign keys can be turned off, the rebuild is made and no row changes', { skip, timeout: 120000 }, async () => {
	const rows = (o) => ['parent', 'child'].map((t) => (o.d.prepare('SELECT 1 FROM sqlite_master WHERE name = ?').get(t) ? o.d.prepare(`SELECT id, ${t === 'child' ? 'pid' : 'v'} FROM ${t} ORDER BY id`).all().map((r) => Object.values(r)) : null));
	for (const [name, setup] of Object.entries(POINTING)) {
		for (const statement of REBUILDS) {
			const o = alone(await seeded(setup));
			const before = rows(o);
			const r = await run(o, [statement], { mode: 'plain' });
			assert.equal(r.results[0].ok, true, `${name}: ${statement}: ${r.results[0].error}`);
			assert.deepEqual(rows(o), before, `${name}: ${statement}`);
			assert.equal(o.d.prepare('PRAGMA foreign_keys').get().foreign_keys, 1, `${name}: ${statement}`);
			o.close();
		}
	}
});

test('#5230 plain: foreign keys are on again when a step of a rebuild fails', { skip }, async () => {
	const o = alone(await seeded(['CREATE TABLE a (id int PRIMARY KEY, v int)', 'INSERT INTO a VALUES (1, NULL)']));
	const r = await run(o, ['ALTER TABLE a MODIFY v int NOT NULL'], { mode: 'plain' });
	assert.match(String(r.results[0].error), /NOT NULL/);
	assert.equal(o.d.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
	o.close();
});

// pagefeather#5230: a key that the statement adds, or that only SQLite still has, makes a parent too.
const P_ROWS = ['CREATE TABLE p (id int PRIMARY KEY, up int, n int, KEY up (up))', 'INSERT INTO p VALUES (1,NULL,1), (2,1,2)'];
const refusesThe = async (o, statement, mode = 'plain') => {
	const before = everything(o);
	assert.match(answer(await run(o, [statement], { mode })), /^1235 /, statement);
	assert.deepEqual(everything(o), before, statement);
};
const makes = async (o, statement, mode = 'plain') => assert.equal(answer(await run(o, [statement], { mode })), 'ok', statement);

test('#5230 D1: a foreign key from a table to itself that the statement adds is refused', { skip }, async () => {
	for (const statement of [
		'ALTER TABLE p ADD CONSTRAINT s FOREIGN KEY (up) REFERENCES p (id) ON DELETE CASCADE',
		'ALTER TABLE wp.p ADD FOREIGN KEY (up) REFERENCES P (id) ON DELETE SET NULL',
		'ALTER TABLE p ADD COLUMN z int, ADD FOREIGN KEY (up) REFERENCES wp.p (id)',
		'ALTER TABLE p ADD FOREIGN KEY (up) REFERENCES WP.p (id)',
	]) {
		const o = await needed('d1', P_ROWS);
		await refusesThe(o, statement);
		o.close();
	}
	// A REFERENCES on a column makes no key.
	for (const statement of ['ALTER TABLE p ADD COLUMN z int REFERENCES p (id)', 'ALTER TABLE p ADD (z int REFERENCES WP.p (id))']) {
		const k = await needed('d1', P_ROWS);
		await makes(k, statement);
		k.close();
	}
	// A key to another table makes a child, not a parent.
	const o = await needed('d1', [...P_ROWS, 'CREATE TABLE q (id int PRIMARY KEY)', 'INSERT INTO q VALUES (1), (2)']);
	await makes(o, 'ALTER TABLE p ADD FOREIGN KEY (up) REFERENCES q (id)');
	o.close();
});

test('#5230 D1: a key that SQLite has and the catalog has lost still makes its parent one', { skip }, async () => {
	const o = await needed('d1', ['CREATE TABLE p (id int PRIMARY KEY)', 'CREATE TABLE ch (id int, n int, pid int, KEY pid (pid), CONSTRAINT f FOREIGN KEY (pid) REFERENCES p (id) ON DELETE CASCADE)',
		'CREATE TABLE other (id int PRIMARY KEY)', 'INSERT INTO p VALUES (1)', 'INSERT INTO ch VALUES (1, NULL, 1)']);
	o.d.exec("DELETE FROM _wp_sqlite_mysql_information_schema_referential_constraints WHERE table_name = 'ch'");
	await refusesThe(o, 'ALTER TABLE P ADD COLUMN z int');
	await makes(o, 'ALTER TABLE other ADD COLUMN z int');
	assert.equal(o.d.prepare('SELECT COUNT(*) AS n FROM ch').get().n, 1);
	o.close();
});

test('#5230 D1: DROP INDEX `PRIMARY` of a referenced table is refused, and DROP PRIMARY KEY answers 1553', { skip }, async () => {
	const setup = ['CREATE TABLE p (id int, u int NOT NULL, PRIMARY KEY (id), UNIQUE KEY id2 (id))', 'CREATE TABLE c (pid int, KEY pid (pid), FOREIGN KEY (pid) REFERENCES p (id) ON DELETE CASCADE)', 'INSERT INTO p VALUES (1,1)', 'INSERT INTO c VALUES (1)'];
	const o = await needed('d1', setup);
	await refusesThe(o, 'DROP INDEX `PRIMARY` ON p');
	o.close();
	const k = await needed('d1', setup.map((s) => s.replace(', UNIQUE KEY id2 (id)', '')));
	const before = everything(k);
	assert.equal(answer(await run(k, ['ALTER TABLE p DROP PRIMARY KEY'], { mode: 'plain' })), FK_NEEDS('PRIMARY'));
	assert.deepEqual(everything(k), before);
	k.close();
});

test('#5230 D1: DISABLE KEYS and ENABLE KEYS of a referenced table change nothing', { skip }, async () => {
	const o = await needed('d1', POINTING.cascade);
	const before = everything(o);
	for (const statement of ['ALTER TABLE parent DISABLE KEYS', 'ALTER TABLE parent ENABLE KEYS', 'ALTER TABLE parent DISABLE KEYS, ENABLE KEYS']) await makes(o, statement);
	assert.deepEqual(everything(o), before);
	await refusesThe(o, 'ALTER TABLE parent DISABLE KEYS, ADD COLUMN z int');
	o.close();
});

for (const mode of ['list', 'plain']) {
	const sides = async (setup, taken, refused) => {
		for (const [extra, statement] of taken) {
			const o = await needed(mode, [...setup, ...extra]);
			await makes(o, statement, mode);
			o.close();
		}
		for (const [statement, name] of refused) {
			const o = await needed(mode, setup);
			const before = everything(o);
			assert.equal(answer(await run(o, [statement], { mode })), FK_NEEDS(name), statement);
			assert.deepEqual(everything(o), before, statement);
			o.close();
		}
	};

	test(`#5236 ${mode}: DROP CONSTRAINT drops an index only for a UNIQUE or PRIMARY KEY constraint`, { skip }, async () => {
		await sides([
			'CREATE TABLE t (id int PRIMARY KEY, v int, UNIQUE KEY u (v))',
			'CREATE TABLE kid (p int, q int, KEY f (p), KEY q (q), CONSTRAINT g FOREIGN KEY (p) REFERENCES t (v), CONSTRAINT f FOREIGN KEY (q) REFERENCES t (id), CONSTRAINT q CHECK (q > 0))',
		], [
			[[], 'ALTER TABLE kid DROP CONSTRAINT f'],
			[[], 'ALTER TABLE kid DROP CONSTRAINT q'],
			[['CREATE UNIQUE INDEX u2 ON t (v)'], 'ALTER TABLE t DROP CONSTRAINT u'],
		], [['ALTER TABLE t DROP CONSTRAINT u', 'u']]);
	});

	test(`#5236 ${mode}: a prefix as long as the column is the whole column`, { skip }, async () => {
		await sides([
			'CREATE TABLE t (a varchar(191), s varchar(50), UNIQUE KEY u (a(191)), UNIQUE KEY w (s))',
			'CREATE TABLE kid (a varchar(191), s varchar(50), KEY a (a), KEY k (s), FOREIGN KEY (a) REFERENCES t (a), FOREIGN KEY (s) REFERENCES t (s))',
		], [
			[['CREATE UNIQUE INDEX u2 ON t (a)'], 'ALTER TABLE t DROP INDEX u'],
			[[], 'ALTER TABLE t DROP INDEX u, ADD UNIQUE KEY u2 (a(191))'],
			[[], 'ALTER TABLE kid DROP INDEX k, ADD INDEX k (s(50))'],
			[[], 'ALTER TABLE kid DROP INDEX k, ADD INDEX k2 (s(60)), MODIFY s varchar(60)'],
		], [
			['ALTER TABLE t DROP INDEX u', 'u'],
			['DROP INDEX u ON t', 'u'],
			['ALTER TABLE kid DROP INDEX k, ADD INDEX k (s(10))', 'k'],
		]);
	});

	test(`#5236 ${mode}: DROP CONSTRAINT checks the unique key when another constraint has its name`, { skip }, async () => {
		await sides(['CREATE TABLE t (v int, UNIQUE KEY x (v), CONSTRAINT x CHECK (v > 0))', 'CREATE TABLE kid (p int, KEY p (p), FOREIGN KEY (p) REFERENCES t (v))'],
			[], [['ALTER TABLE t DROP CHECK x, DROP CONSTRAINT x', 'x']]);
	});

	test(`#5236 ${mode}: the length of a column named by a number, and of CHAR with no length`, { skip }, async () => {
		await sides(['CREATE TABLE t (`2024` varchar(50), c char, UNIQUE KEY u (`2024`), UNIQUE KEY w (c))',
			'CREATE TABLE kid (`2024` varchar(50), c char, KEY k (`2024`), KEY j (c), FOREIGN KEY (`2024`) REFERENCES t (`2024`), FOREIGN KEY (c) REFERENCES t (c))'], [
			[[], 'ALTER TABLE kid DROP INDEX k, ADD INDEX k2 (`2024`(50))'],
			[[], 'ALTER TABLE kid DROP INDEX j, ADD INDEX j2 (c(1)), MODIFY c char'],
		], []);
	});

	test(`#5236 ${mode}: CHAR in its national forms and BINARY with no length have length 1`, { skip }, async () => {
		for (const type of ['nchar', 'national char', 'national character', 'char', 'binary']) {
			const column = type === 'binary' ? 'binary' : 'char';
			await sides([`CREATE TABLE t (c ${column}, UNIQUE KEY w (c))`, `CREATE TABLE kid (c ${column}, KEY j (c), FOREIGN KEY (c) REFERENCES t (c))`],
				[[[], `ALTER TABLE kid DROP INDEX j, ADD INDEX j2 (c(1)), MODIFY c ${type}`]], []);
		}
	});

	test(`#5236 ${mode}: a key that the statement adds as a column attribute serves a foreign key`, { skip }, async () => {
		await sides(['CREATE TABLE t (v int NOT NULL, UNIQUE KEY u (v))', 'CREATE TABLE kid (p int NOT NULL, KEY p (p), FOREIGN KEY (p) REFERENCES t (v))'], [
			[[], 'ALTER TABLE t DROP INDEX u, MODIFY v int UNIQUE'],
			[[], 'ALTER TABLE kid DROP INDEX p, MODIFY p int NOT NULL UNIQUE'],
		], [
			['ALTER TABLE t DROP INDEX u, MODIFY v int NOT NULL', 'u'],
			['ALTER TABLE t DROP INDEX u, ADD COLUMN x int UNIQUE', 'u'],
			// The driver does not make the right key from these.
			['ALTER TABLE t DROP INDEX u, MODIFY v int NOT NULL UNIQUE KEY', 'u'],
			['ALTER TABLE t DROP INDEX u, CHANGE v v int NOT NULL PRIMARY KEY', 'u'],
			['ALTER TABLE kid DROP INDEX p, MODIFY p int NOT NULL KEY', 'p'],
			['ALTER TABLE kid DROP INDEX p, MODIFY p SERIAL', 'p'],
		]);
	});
}

// pagefeather#5245: what a failed table change leaves behind without the list.
const LEFT_SETUP = [
	'CREATE TABLE p (id int NOT NULL PRIMARY KEY, u int, UNIQUE KEY u (u))',
	'CREATE TABLE ch (id int, n int, pid int, KEY k (pid), CHECK (id > 0), FOREIGN KEY (pid) REFERENCES p (u))',
	'INSERT INTO p VALUES (1, 1)',
	'INSERT INTO ch VALUES (1, NULL, 1)',
];
// ADD COLUMN w goes into the catalog, then the copy of the rows fails on the NULL.
const STOPS = 'ALTER TABLE ch ADD COLUMN w int, MODIFY n int NOT NULL';
const copies = (o) => o.d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 15) = '_wp_sqlite_tmp_' ORDER BY name").all().map((r) => r.name);
const columns = (o, table) => o.d.prepare('SELECT name FROM pragma_table_info(?)').all(table).map((r) => r.name);
const listed = (o, table) => o.d.prepare('SELECT column_name AS c FROM _wp_sqlite_mysql_information_schema_columns WHERE table_name = ? ORDER BY ordinal_position').all(table).map((r) => r.c);
// A copy as a change that started `seconds` ago leaves it: uniqid() is 8 hex digits of time and 5 more.
const leftover = (o, table, seconds, rows = false) => {
	const name = `_wp_sqlite_tmp_${table}_${(Math.floor(Date.now() / 1000) - seconds).toString(16).padStart(8, '0')}abcde`;
	o.d.exec(`CREATE TABLE ${q(name)} (x int)` + (rows ? `; INSERT INTO ${q(name)} VALUES (1)` : ''));
	return name;
};
const plainRun = async (o, statement, more = {}) => {
	const r = (await run(o, [statement], { mode: 'plain', ...more })).results[0];
	return r.ok ? 'ok' : r.error;
};
// Each statement that the object gets passes here. fault(sql, real) runs it or not, and may throw.
const faulty = (o, fault) => {
	const real = o.db.exec;
	o.db.exec = (sql, ...params) => fault(sql, () => real(sql, ...params));
	return () => { o.db.exec = real; };
};
const lose = (pattern) => (sql, real) => {
	const reply = real();
	if (pattern.test(sql)) throw new Error('the answer was lost');
	return reply;
};
const refuse = (pattern) => (sql, real) => {
	if (pattern.test(sql)) throw new Error('refused by the test');
	return real();
};

test('#5245 the build applies the patch last, and the patch stops where its text is not there', () => {
	const build = readFileSync(here('../build.sh'), 'utf8');
	assert.match(build, /^python3 php\/patch-leftover-copies\.py "\$wp\/wp-content\/plugins\/sqlite-database-integration\/wp-includes\/database\/sqlite\/class-wp-mysql-on-sqlite\.php"$/m);
	assert.ok(build.indexOf('python3 php/patch-leftover-copies.py') > build.indexOf('python3 php/patch-fk-index.py'));
	const other = here('../php/patch-leftover-copies.py');
	const r = spawnSync('python3', ['-I', other, other], { encoding: 'utf8' });
	assert.equal(r.status, 1);
	assert.match(r.stderr, /anchor not found once/);
});

for (const mode of ['plain', 'd1']) {
	test(`#5245 ${mode}: a change that fails leaves no copy, and the rest as the driver without the patch`, { skip }, async () => {
		for (const statement of [STOPS, STOPS.replace('TABLE ch', 'TABLE CH')]) {
			const got = [];
			for (const driver of ['prior', 'patched']) {
				const o = await needed(mode, LEFT_SETUP);
				const error = (await plainRun(o, statement, { driver })).replace(/_[0-9a-f]{13}/g, '_X');
				got.push([error, everything(o).catalog, columns(o, 'ch'), copies(o).length]);
				o.close();
			}
			assert.notEqual(got[0][0], 'ok', statement);
			assert.equal(got[0][3], 1, statement);
			assert.deepEqual(got[1], [...got[0].slice(0, 3), 0], statement);
		}
	});
	test(`#5245 ${mode}: after a failed change of a child, its parent takes writes whatever happens to the two`, { skip }, async () => {
		for (const next of [
			['DROP TABLE ch', 'ALTER TABLE p DROP INDEX u', 'INSERT INTO p VALUES (2, 2)', 'DELETE FROM p WHERE id = 2'],
			['DROP TABLE ch', 'DROP TABLE p', 'CREATE TABLE p (id int, u int)', 'INSERT INTO p VALUES (2, 2)', 'DELETE FROM p WHERE id = 2'],
			['DROP TABLE ch', 'ALTER TABLE p DROP PRIMARY KEY', 'INSERT INTO p VALUES (2, 2)', 'DELETE FROM p WHERE id = 2'],
		]) {
			const o = await needed(mode, LEFT_SETUP);
			assert.notEqual(await plainRun(o, STOPS), 'ok');
			for (const statement of next) assert.equal(await plainRun(o, statement), 'ok', `${next[1]}: ${statement}`);
			o.close();
		}
	});
	test(`#5245 ${mode}: a lost answer after the DROP or the RENAME drops nothing`, { skip }, async () => {
		for (const [pattern, original] of [[/^DROP TABLE [`"]ch[`"]/, false], [/^ALTER TABLE [`"]_wp_sqlite_tmp_/, true]]) {
			for (const rows of [true, false]) {
				const o = await needed(mode, rows ? LEFT_SETUP : LEFT_SETUP.slice(0, 3));
				const stop = faulty(o, lose(pattern));
				assert.match(await plainRun(o, 'ALTER TABLE ch ADD COLUMN w int'), /the answer was lost/);
				stop();
				const held = original ? 'ch' : copies(o)[0];
				assert.equal(copies(o).length, original ? 0 : 1, `${pattern} ${rows}`);
				assert.deepEqual([columns(o, held), listed(o, 'ch')], [['id', 'n', 'pid', 'w'], ['id', 'n', 'pid', 'w']]);
				o.close();
			}
		}
	});
	test(`#5245 ${mode}: a copy with rows stays when its change fails`, { skip }, async () => {
		const o = await needed(mode, LEFT_SETUP);
		const stop = faulty(o, refuse(/^DROP TABLE [`"]ch[`"]/));
		assert.match(await plainRun(o, 'ALTER TABLE ch ADD COLUMN w int'), /refused by the test/);
		stop();
		assert.equal(copies(o).length, 1);
		assert.deepEqual(columns(o, 'ch'), ['id', 'n', 'pid']);
		o.close();
	});
	test(`#5245 ${mode}: a read or a DROP of the cleanup that fails drops nothing and keeps the first error`, { skip }, async () => {
		for (const pattern of [/^SELECT 1 FROM [`"]_wp_sqlite_tmp_/, /^DROP TABLE [`"]_wp_sqlite_tmp_/]) {
			const o = await needed(mode, LEFT_SETUP);
			const stop = faulty(o, refuse(pattern));
			assert.match(await plainRun(o, STOPS), /NOT NULL constraint failed/);
			assert.equal(copies(o).length, 1);
			const old = leftover(o, 'ch', 7200);
			assert.equal(await plainRun(o, 'CREATE INDEX i ON ch (id)'), 'ok');
			assert.ok(copies(o).includes(old));
			stop();
			o.close();
		}
		const o = await needed(mode, LEFT_SETUP);
		const old = leftover(o, 'ch', 7200);
		const stop = faulty(o, refuse(/substr\(name, 1, 15\)/));
		assert.equal(await plainRun(o, 'ALTER TABLE ch ADD COLUMN z int'), 'ok');
		assert.deepEqual(copies(o), [old]);
		stop();
		o.close();
	});
	test(`#5245 ${mode}: a later change of the table drops its empty copies that are over an hour old`, { skip }, async () => {
		for (const statement of ['ALTER TABLE ch ADD COLUMN z int', 'CREATE INDEX i ON ch (n)', 'DROP INDEX k ON ch', 'OPTIMIZE TABLE ch', 'DROP TABLE ch']) {
			const o = await needed(mode, LEFT_SETUP);
			const gone = leftover(o, 'ch', 3660);
			const stay = [leftover(o, 'ch', 3540), leftover(o, 'ch', 7200, true), leftover(o, 'p', 7200), leftover(o, 'ch_x', 7200), leftover(o, 'c', 7200)];
			await run(o, [statement], { mode: 'plain' });
			assert.deepEqual(copies(o), stay.sort(), `${statement}: ${gone}`);
			o.close();
		}
	});
	test(`#5245 ${mode}: a copy belongs to a table by its whole name`, { skip }, async () => {
		const names = ['wp_t', 'wp_t_meta', 'wp2_t', 'wpxt', 'a%b.c', 'axb.c'];
		const o = await needed(mode, names.map((name) => `CREATE TABLE \`${name}\` (id int)`));
		for (const name of names) {
			const made = Object.fromEntries(names.map((other) => [other, leftover(o, other, 7200)]));
			assert.equal(await plainRun(o, `ALTER TABLE \`${name.toUpperCase()}\` ADD COLUMN z int`), 'ok', name);
			assert.deepEqual(copies(o), Object.values(made).filter((c) => c !== made[name]).sort(), name);
			for (const copy of copies(o)) o.d.exec(`DROP TABLE ${q(copy)}`);
		}
		const odd = [`_wp_sqlite_tmp_wp_t_${'0'.repeat(12)}`, `_wp_sqlite_tmp_wp_t_${'0'.repeat(13)}x`, `_wp_sqlite_tmp_wp_t_${'g'.repeat(13)}`];
		for (const name of odd) o.d.exec(`CREATE TABLE ${q(name)} (x int)`);
		assert.equal(await plainRun(o, 'ALTER TABLE wp_t ADD COLUMN y int'), 'ok');
		assert.deepEqual(copies(o), odd.sort());
		o.close();
	});
	test(`#5245 ${mode}: a copy stays when its table is not there`, { skip }, async () => {
		const o = await needed(mode, LEFT_SETUP);
		const alone_ = leftover(o, 'gone', 7200);
		await run(o, ['DROP TABLE IF EXISTS gone', 'ALTER TABLE gone ADD COLUMN z int'], { mode: 'plain' });
		assert.deepEqual(copies(o), [alone_]);
		o.close();
	});
	test(`#5245 ${mode}: DROP TABLE of two tables drops the old copies of both`, { skip }, async () => {
		const o = await needed(mode, LEFT_SETUP);
		leftover(o, 'ch', 7200);
		leftover(o, 'p', 7200);
		o.d.exec('CREATE TABLE other (id int)');
		leftover(o, 'other', 7200);
		await run(o, ['DROP TABLE ch, other'], { mode: 'plain' });
		assert.deepEqual(copies(o).map((name) => name.slice(15, -14)), ['p']);
		o.close();
	});
	test(`#5245 ${mode}: the statements in limits.md repair the record after a failed change`, { skip }, async () => {
		const SET = ['CREATE TABLE t (id int, n int)', 'INSERT INTO t VALUES (1, NULL)'];
		const stopped = async (statement, pattern) => {
			const o = await needed(mode, SET);
			const stop = pattern ? faulty(o, refuse(pattern)) : () => {};
			assert.notEqual(await plainRun(o, statement), 'ok', statement);
			stop();
			return o;
		};
		const works = async (o, statements) => {
			for (const statement of statements) assert.equal(await plainRun(o, statement), 'ok', statement);
		};
		let o = await stopped('ALTER TABLE t ADD COLUMN w int', /^DROP TABLE [`"]t[`"]/);
		assert.notEqual(await plainRun(o, 'INSERT INTO t VALUES (2, 2)'), 'ok');
		await works(o, ['ALTER TABLE t DROP COLUMN w', 'ALTER TABLE t ADD COLUMN w int', 'INSERT INTO t VALUES (3, 3, 3)']);
		o.close();
		o = await stopped('ALTER TABLE t ADD COLUMN w int, MODIFY n int NOT NULL');
		await works(o, ['ALTER TABLE t MODIFY n int, DROP COLUMN w', 'ALTER TABLE t ADD COLUMN w int', 'INSERT INTO t VALUES (3, 3, 3)']);
		o.close();
		// The comparison of limits.md: the real columns against the record.
		const compare = /`(SELECT name FROM pragma_table_info\('t'\);)`/.exec(readFileSync(here('../../docs/guide/limits.md'), 'utf8'))[1];
		const real = (db) => db.d.prepare(compare).all().map((r) => r.name);
		// A duplicate ADD COLUMN: both lists are the same, so there is no step, and the values stay.
		o = await needed(mode, SET);
		o.d.exec('UPDATE t SET n = 7');
		assert.notEqual(await plainRun(o, 'ALTER TABLE t ADD COLUMN n int'), 'ok');
		assert.deepEqual([real(o), listed(o, 't')], [['id', 'n'], ['id', 'n']]);
		await works(o, ['ALTER TABLE t ADD COLUMN y int']);
		assert.equal(o.d.prepare('SELECT n FROM t').get().n, 7);
		o.close();
		// One statement that adds and drops: the dropped values are exported first and put back last.
		o = await needed(mode, SET);
		o.d.exec('UPDATE t SET n = 7');
		const stop = faulty(o, refuse(/^DROP TABLE [`"]t[`"]/));
		assert.notEqual(await plainRun(o, 'ALTER TABLE t ADD COLUMN w int, DROP COLUMN n'), 'ok');
		stop();
		assert.deepEqual([real(o), listed(o, 't')], [['id', 'n'], ['id', 'w']]);
		const saved = o.d.prepare('SELECT id, n FROM t').all();
		await works(o, ['ALTER TABLE t DROP COLUMN w', 'ALTER TABLE t ADD COLUMN n int', ...saved.map((r) => `UPDATE t SET n = ${r.n} WHERE id = ${r.id}`)]);
		assert.deepEqual([real(o), listed(o, 't')], [['id', 'n'], ['id', 'n']]);
		assert.equal(o.d.prepare('SELECT n FROM t').get().n, 7);
		o.close();
		// A new name, also one in another letter case: the reverse statement, and the column keeps its values and its key.
		const text = readFileSync(here('../../docs/guide/limits.md'), 'utf8');
		for (const [change, back, answer] of [
			['CHANGE n m int', 'CHANGE m n int', /no such column: m/],
			['CHANGE n N int', 'CHANGE N n int', /^ok$/],
			['RENAME COLUMN n TO m', 'RENAME COLUMN m TO n', /no such column: m/],
			['ADD COLUMN w int, CHANGE n m int', 'CHANGE m n int, DROP COLUMN w', /no such column: m/],
		]) {
			o = await needed(mode, ['CREATE TABLE t (id int PRIMARY KEY, n int, KEY k (n))', 'INSERT INTO t VALUES (1, 7)']);
			const by = { driver: change.startsWith('RENAME') ? 'answers' : 'patched' };
			const stopChange = faulty(o, refuse(/^DROP TABLE [`"]t[`"]/));
			assert.notEqual(await plainRun(o, `ALTER TABLE t ${change}`, by), 'ok', change);
			stopChange();
			assert.deepEqual(real(o), ['id', 'n'], change);
			assert.notDeepEqual(listed(o, 't'), ['id', 'n'], change);
			assert.match(await plainRun(o, `ALTER TABLE t ${back}`, by), answer, back);
			assert.deepEqual([real(o), listed(o, 't')], [['id', 'n'], ['id', 'n']], back);
			assert.equal(o.d.prepare('SELECT n FROM t').get().n, 7);
			assert.equal(o.d.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'index' AND tbl_name = 't' AND sql LIKE '%`n`%'").get().c, 1, back);
			o.close();
		}
		for (const statement of ['ALTER TABLE t CHANGE m n int', 'ALTER TABLE t CHANGE m n int, DROP COLUMN w', 'ALTER TABLE t RENAME COLUMN m TO n']) assert.ok(text.includes(`\`${statement}\``), statement);
		// A dropped name that is used again: the undo leaves x with the values of n, so each named column is compared.
		o = await needed(mode, ['CREATE TABLE t (id int PRIMARY KEY, n int, x int)', 'INSERT INTO t VALUES (1, 7, 8)']);
		const stopReuse = faulty(o, refuse(/^DROP TABLE [`"]t[`"]/));
		assert.notEqual(await plainRun(o, 'ALTER TABLE t DROP COLUMN n, CHANGE x n int'), 'ok');
		stopReuse();
		const exported = { ...o.d.prepare('SELECT n, x FROM t').get() };
		await works(o, ['ALTER TABLE t CHANGE n x int', 'ALTER TABLE t ADD COLUMN n int']);
		assert.notDeepEqual({ ...o.d.prepare('SELECT n, x FROM t').get() }, exported);
		await works(o, [`UPDATE t SET n = ${exported.n}, x = ${exported.x} WHERE id = 1`]);
		assert.deepEqual({ ...o.d.prepare('SELECT n, x FROM t').get() }, { n: 7, x: 8 });
		assert.deepEqual([real(o).toSorted(), listed(o, 't').toSorted()], [['id', 'n', 'x'], ['id', 'n', 'x']]);
		for (const statement of ['ALTER TABLE t RENAME TO t2', 'RENAME TABLE t TO t2']) {
			o = await stopped(statement, /^ALTER TABLE [`"]t[`"] RENAME/);
			assert.match(await plainRun(o, 'ALTER TABLE t2 RENAME TO t'), /no such table/);
			await works(o, ['ALTER TABLE t ADD COLUMN y int']);
			assert.deepEqual(columns(o, 't'), ['id', 'n', 'y']);
			o.close();
		}
	});
	test(`#5245 ${mode}: the steps for the owner in limits.md bring a table back or remove the copy`, { skip }, async () => {
		const sql = [...readFileSync(here('../../docs/guide/limits.md'), 'utf8').split('## A copy table that a stopped table change left')[1].split('\n## ')[0].matchAll(/```sql\n(.*?)\n```/gs)].map((m) => m[1]);
		assert.equal(sql.length, 4);
		const o = await needed(mode, [...LEFT_SETUP.slice(0, 2), 'INSERT INTO p VALUES (1, 1)', 'INSERT INTO ch VALUES (1, 2, 1)']);
		// PHP stops between DROP and RENAME.
		const stop = faulty(o, refuse(/^ALTER TABLE [`"]_wp_sqlite_tmp_/));
		assert.notEqual(await plainRun(o, 'ALTER TABLE ch ADD COLUMN w int'), 'ok');
		stop();
		const [list, look, back, remove] = sql;
		const found = o.d.prepare(list).all();
		assert.deepEqual(found.map((r) => [r.of_table, r.table_is_there]), [['ch', 0]]);
		const put = (statement) => statement.replaceAll('COPY_NAME', found[0].name).replaceAll('TABLE_NAME', 'ch');
		for (const statement of put(look).split('\n')) assert.ok(o.d.prepare(statement).all().length > 0, statement);
		o.d.exec(put(back));
		assert.equal(await plainRun(o, 'OPTIMIZE TABLE ch'), 'ok');
		assert.deepEqual([copies(o), columns(o, 'ch'), o.d.prepare('SELECT * FROM ch').all().length], [[], ['id', 'n', 'pid', 'w'], 1]);
		assert.equal(o.d.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'index' AND tbl_name = 'ch'").get().n, 1);
		assert.equal(await plainRun(o, 'ALTER TABLE ch ADD COLUMN z int'), 'ok');
		const spare = leftover(o, 'ch', 10, true);
		o.d.exec(remove.replaceAll('COPY_NAME', spare));
		assert.deepEqual(copies(o), []);
		o.close();
	});
}

test('#5245 the statements that a change now adds: none with the list, and one read without it', { skip }, async () => {
	const count = {};
	for (const mode of ['list', 'plain']) {
		for (const driver of ['prior', 'patched']) {
			const o = await needed(mode, LEFT_SETUP);
			const r = await run(o, ['ALTER TABLE ch ADD COLUMN z int'], { mode, driver });
			assert.equal(r.results[0].ok, true);
			count[`${mode} ${driver}`] = r.messages.length;
			o.close();
		}
	}
	assert.equal(count['list patched'], count['list prior']);
	assert.equal(count['plain patched'] - count['plain prior'], 1, JSON.stringify(count));
});

// Only PDO SQLite alone takes a temporary table. The copy is made and looked for on its own connection.
test('#5245 a change or a DROP of a temporary table keeps the old copy of the real table', { skip }, async () => {
	const old = `_wp_sqlite_tmp_t_${(Math.floor(Date.now() / 1000) - 7200).toString(16).padStart(8, '0')}abcde`;
	const kept = `@raw:SELECT COUNT(*) FROM main.sqlite_master WHERE name = '${old}'`;
	const o = openObject(':memory:');
	const statements = ['CREATE TABLE t (id int)', `@raw:CREATE TABLE ${old} (x int)`, 'CREATE TEMPORARY TABLE t (id int, v int)',
		'ALTER TABLE t ADD COLUMN w int', kept, 'CREATE INDEX i ON t (v)', kept, 'DROP INDEX i ON t', kept, 'DROP TEMPORARY TABLE t', kept,
		'CREATE TEMPORARY TABLE t (id int)', 'DROP TABLE t', kept,
		// A change of the real table drops it: the cleanup does run here.
		'ALTER TABLE t ADD COLUMN y int', kept];
	const r = await run(o, statements, { mode: 'native' });
	assert.deepEqual(okOf(r), statements.map(() => 'ok'), JSON.stringify(r.results));
	assert.deepEqual(r.results.filter((x, i) => statements[i] === kept).map((x) => Number(x.rows[0][0])), [1, 1, 1, 1, 1, 0]);
	o.close();
});

test('the foreign key patch leaves the driver as it was when it cannot be applied', { skip }, () => {
	const dir = mkdtempSync(join(tmpdir(), 'fk-twice-'));
	const file = join(dir, 'driver.php');
	copyFileSync(join(drivers.patched, engineFile), file);
	const before = readFileSync(file, 'utf8');
	assert.notEqual(patch(file, 'patch-fk-index'), 0);
	assert.equal(readFileSync(file, 'utf8'), before);
	rmSync(dir, { recursive: true });
});

test('#5230 D1: a copy that a stopped table change left counts only when it has rows', { skip }, async () => {
	const LEFT = 'CREATE TABLE _wp_sqlite_tmp_left (pid int REFERENCES p (id) ON DELETE CASCADE)';
	const o = await needed('d1', ['CREATE TABLE p (id int PRIMARY KEY)', 'INSERT INTO p VALUES (1)']);
	o.d.exec(LEFT);
	await makes(o, 'ALTER TABLE p ADD COLUMN y int');
	// An empty copy does not hide a real child after it.
	o.d.exec('CREATE TABLE ch (pid int REFERENCES p (id) ON DELETE CASCADE)');
	const real = answer(await run(o, ['ALTER TABLE p ADD COLUMN z int'], { mode: 'plain' }));
	assert.match(real, /^1235 .*a foreign key of ch points to; drop that foreign key first/);
	o.d.exec('DROP TABLE ch; INSERT INTO _wp_sqlite_tmp_left VALUES (1)');
	const before = everything(o);
	const copy = answer(await run(o, ['ALTER TABLE p ADD COLUMN z int'], { mode: 'plain' }));
	assert.match(copy, /^1235 .*a copy of an earlier, stopped table change \(_wp_sqlite_tmp_left\) points to/);
	assert.doesNotMatch(copy, /drop that foreign key/);
	assert.deepEqual(everything(o), before);
	assert.equal(o.d.prepare('SELECT COUNT(*) AS n FROM _wp_sqlite_tmp_left').get().n, 1);
	o.close();
});

test('#5230 D1: when only the copy of a stopped change points to the table, the error says so', { skip }, async () => {
	const SETUP = ['CREATE TABLE p (id int PRIMARY KEY)', 'INSERT INTO p VALUES (1)', 'CREATE TABLE ch (pid int, KEY k (pid), FOREIGN KEY (pid) REFERENCES p (id) ON DELETE CASCADE)', 'INSERT INTO ch VALUES (1)'];
	// Stops the statement before the write that puts the copy back under the table's name.
	for (const [statement, last, text] of [
		['ALTER TABLE ch ADD COLUMN w int', /_wp_sqlite_tmp_ch_\w+\W+RENAME TO \W*ch\b/, /a copy of an earlier, stopped table change \(_wp_sqlite_tmp_ch_[0-9a-f]+\) points to/],
		['RENAME TABLE ch TO CH', /_wp_sqlite_tmp_\w+\W+RENAME TO \W*CH\b/, /a copy of an earlier, stopped table change \(_wp_sqlite_tmp_[0-9a-f]+\) points to/],
	]) {
		const dry = await needed('d1', SETUP);
		const at = (await run(dry, [statement], { mode: 'plain' })).messages.findIndex((m) => last.test(JSON.stringify(m))) + 1;
		assert.ok(at > 0, statement);
		dry.close();
		const o = await needed('d1', SETUP);
		await run(o, [statement], { mode: 'plain', stopAt: at });
		assert.equal(o.d.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'ch' COLLATE NOCASE").get().n, 0, statement);
		const before = everything(o);
		const got = answer(await run(o, ['ALTER TABLE p ADD COLUMN z int'], { mode: 'plain' }));
		assert.match(got, /^1235 /);
		assert.match(got, text);
		assert.doesNotMatch(got, /drop that foreign key/);
		assert.deepEqual(everything(o), before, statement);
		o.close();
	}
});

test('#5230 D1: a child that the catalog names and SQLite does not have', { skip }, async () => {
	const P = ['CREATE TABLE p (id int PRIMARY KEY)', 'INSERT INTO p VALUES (1)'];
	const CHILD = (name) => `CREATE TABLE ${name} (pid int, KEY k (pid), FOREIGN KEY (pid) REFERENCES p (id) ON DELETE CASCADE)`;
	const names = /^1235 .*a foreign key of ch points to; drop that foreign key first/;
	// A CREATE that the database refuses leaves only its catalog rows. Nothing points to p.
	const refused = await needed('d1', P);
	const wide = Array.from({ length: 2001 }, (_, i) => `c${i} int`).join(', ');
	assert.notEqual(answer(await run(refused, [`CREATE TABLE ch (pid int, ${wide}, FOREIGN KEY (pid) REFERENCES p (id))`], { mode: 'plain' })), 'ok');
	assert.equal(refused.d.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'ch'").get().n, 0);
	await makes(refused, 'ALTER TABLE p ADD COLUMN z int');
	assert.equal(refused.d.prepare('SELECT COUNT(*) AS n FROM p').get().n, 1);
	refused.close();
	// A RENAME that stopped before the SQLite ALTER: the catalog names dh, the table is still ch.
	const dry = await needed('d1', [...P, CHILD('ch')]);
	const at = (await run(dry, ['RENAME TABLE ch TO dh'], { mode: 'plain' })).messages.findIndex((m) => /RENAME TO \W*dh\b/.test(JSON.stringify(m))) + 1;
	assert.ok(at > 0);
	dry.close();
	const stopped = await needed('d1', [...P, CHILD('ch')]);
	await run(stopped, ['RENAME TABLE ch TO dh'], { mode: 'plain', stopAt: at });
	assert.match(answer(await run(stopped, ['ALTER TABLE p ADD COLUMN z int'], { mode: 'plain' })), names);
	stopped.close();
	// The missing child is the first one that the catalog gives. It does not hide the real one.
	const two = await needed('d1', [...P, CHILD('aa'), CHILD('ch')]);
	two.d.exec('DROP TABLE aa');
	assert.match(answer(await run(two, ['ALTER TABLE p ADD COLUMN z int'], { mode: 'plain' })), names);
	two.close();
});

test('#5230 D1: the key of a table to itself that only the catalog has is not hidden by a missing child', { skip }, async () => {
	const SETUP = ['CREATE TABLE p (id int NOT NULL, up int, PRIMARY KEY (id), KEY u (up))', 'INSERT INTO p VALUES (1,1),(2,1),(3,99)'];
	const ADD = 'ALTER TABLE p ADD CONSTRAINT zself FOREIGN KEY (up) REFERENCES p (id) ON DELETE CASCADE';
	const wide = Array.from({ length: 2001 }, (_, i) => `c${i} int`).join(', ');
	const dry = await needed('plain', SETUP);
	const at = (await run(dry, [ADD], { mode: 'plain' })).messages.findIndex((m) => /CREATE TABLE \W*_wp_sqlite_tmp_p_/.test(JSON.stringify(m))) + 1;
	assert.ok(at > 0);
	dry.close();
	for (const statement of ['ALTER TABLE p ADD COLUMN w int', 'OPTIMIZE TABLE p']) {
		// The ADD stops after the catalog has the key and before SQLite has it. Then the database is as D1.
		const o = await needed('plain', SETUP);
		await run(o, [ADD], { mode: 'plain', stopAt: at });
		o.d.exec('PRAGMA foreign_keys = ON; BEGIN');
		// A refused CREATE leaves a child in the catalog, before the table itself in its answer.
		assert.notEqual(answer(await run(o, [`CREATE TABLE ch (pid int, ${wide}, FOREIGN KEY (pid) REFERENCES p (id))`], { mode: 'plain' })), 'ok');
		await makes(o, 'DELETE FROM p WHERE id = 3');
		const rows = () => JSON.stringify(o.d.prepare('SELECT * FROM p ORDER BY id').all());
		const before = rows();
		const got = JSON.stringify((await run(o, [statement], { mode: 'plain' })).results[0]);
		assert.equal(rows(), before, statement);
		assert.match(got, /which has a foreign key to itself/, statement);
		o.close();
	}
});

// pagefeather#5242. TRUNCATE is a DELETE in the driver. 'list' is the Durable Object, 'plain' a database that can turn
// the keys off (Bunny, Deno), 'd1' one that cannot.
const NO_CHECKS = 'SET FOREIGN_KEY_CHECKS = 0';
const TRUNCATE_REFUSED = /^1701 Cannot truncate a table referenced in a foreign key constraint/;
for (const mode of ['list', 'plain', 'd1']) {
	const go = async (o, statements) => {
		const r = (await run(o, statements, { mode: mode === 'list' ? 'list' : 'plain' })).results.at(-1);
		return r.ok ? 'ok' : /\b\d{4}\b.*/.exec(r.error)?.[0] ?? r.error;
	};
	const ids = (o, table) => o.d.prepare(`SELECT * FROM ${table} ORDER BY 1`).all().map((r) => Object.values(r).join(':'));
	const P = ['CREATE TABLE p (id int NOT NULL AUTO_INCREMENT PRIMARY KEY, n int)', 'INSERT INTO p (n) VALUES (1), (2)'];
	const ch = (action) => [...P, `CREATE TABLE ch (id int, pid int, KEY k (pid), FOREIGN KEY (pid) REFERENCES p (id) ${action})`];
	const restarts = async (o, table) => {
		assert.equal(await go(o, [`INSERT INTO ${table} (n) VALUES (7)`]), 'ok');
		assert.deepEqual(o.d.prepare(`SELECT id FROM ${table}`).all().map((r) => Number(r.id)), [1]);
	};
	for (const action of ['ON DELETE CASCADE', 'ON DELETE SET NULL', '']) {
		const label = `#5242 ${mode} ${action || 'no action'}`;
		test(`${label}: a table that another table points to`, { skip }, async () => {
			for (const rows of [['INSERT INTO ch VALUES (1, 1)'], []]) {
				const o = await needed(mode, [...ch(action), ...rows]);
				const before = everything(o);
				for (const statements of [['TRUNCATE TABLE p'], ['TRUNCATE P'], [NO_CHECKS, 'SET FOREIGN_KEY_CHECKS = 1', 'TRUNCATE TABLE p'], ['BEGIN', 'TRUNCATE TABLE p']]) {
					assert.match(await go(o, statements), TRUNCATE_REFUSED, statements.join('; '));
					assert.deepEqual(everything(o), before, statements.join('; '));
				}
				o.close();
			}
		});
		test(`${label}: FOREIGN_KEY_CHECKS = 0`, { skip }, async () => {
			for (const name of ['p', 'P']) {
				const empty = await needed(mode, ch(action));
				assert.equal(await go(empty, [NO_CHECKS, `TRUNCATE TABLE ${name}`]), 'ok');
				assert.deepEqual(ids(empty, 'p'), []);
				await restarts(empty, 'p');
				empty.close();
				const o = await needed(mode, [...ch(action), 'INSERT INTO ch VALUES (1, 1)']);
				const before = everything(o);
				const got = await go(o, [NO_CHECKS, `TRUNCATE TABLE ${name}`]);
				if (mode === 'd1') {
					assert.match(got, TRUNCATE_REFUSED);
					assert.deepEqual(everything(o), before);
				} else {
					assert.equal(got, 'ok');
					assert.deepEqual([ids(o, 'p'), ids(o, 'ch'), foreignKeys(o)], [[], ['1:1'], 1]);
					await restarts(o, 'p');
				}
				o.close();
			}
		});
		test(`${label}: a key of the table to itself, and no key`, { skip }, async () => {
			const o = await needed(mode, [
				`CREATE TABLE s (id int NOT NULL AUTO_INCREMENT PRIMARY KEY, n int, up int, KEY u (up), FOREIGN KEY (up) REFERENCES s (id) ${action})`,
				'INSERT INTO s (n, up) VALUES (1, NULL)', 'INSERT INTO s (n, up) VALUES (2, 1)',
				'CREATE TABLE free (id int NOT NULL AUTO_INCREMENT PRIMARY KEY, n int)', 'INSERT INTO free (n) VALUES (1), (2)',
			]);
			// D1 cannot turn the keys off: without an action, rows that point to each other stop the DELETE, as before #5242.
			const held = mode === 'd1' && action === '';
			if (held) {
				const before = ids(o, 's');
				assert.match(await go(o, ['TRUNCATE TABLE s']), /FOREIGN KEY constraint failed/);
				assert.deepEqual(ids(o, 's'), before);
			}
			for (const table of held ? ['free'] : ['s', 'free']) {
				assert.equal(await go(o, [`TRUNCATE TABLE ${table}`]), 'ok', table);
				assert.deepEqual(ids(o, table), []);
				await restarts(o, table);
				assert.equal(await go(o, [`TRUNCATE TABLE ${table.toUpperCase()}`]), 'ok', table);
				await restarts(o, table);
			}
			o.close();
		});
	}
	test(`#5242 ${mode}: a key that only SQLite has counts, and an empty copy does not`, { skip }, async () => {
		const o = await needed(mode, P);
		o.d.exec('CREATE TABLE _wp_sqlite_tmp_left (pid int REFERENCES p (id) ON DELETE CASCADE)');
		assert.equal(await go(o, ['TRUNCATE TABLE p']), 'ok');
		o.d.exec('INSERT INTO p (id, n) VALUES (1, 1); INSERT INTO _wp_sqlite_tmp_left VALUES (1)');
		assert.match(await go(o, ['TRUNCATE TABLE p']), /^1701 .*a copy of an earlier, stopped table change \(_wp_sqlite_tmp_left\) points to p/);
		o.d.exec('DROP TABLE _wp_sqlite_tmp_left; CREATE TABLE ch (pid int REFERENCES p (id) ON DELETE CASCADE)');
		assert.match(await go(o, ['TRUNCATE TABLE p']), /^1701 .*a foreign key of ch points to p/);
		assert.deepEqual(ids(o, 'p'), ['1:1']);
		o.close();
	});
	test(`#5242 ${mode}: FOREIGN_KEY_CHECKS = 0 after a write of the same request`, { skip }, async () => {
		const o = await needed(mode, ch('ON DELETE CASCADE'));
		const got = await go(o, [NO_CHECKS, 'INSERT INTO ch VALUES (1, 1)', 'TRUNCATE TABLE p']);
		if (mode === 'd1') assert.match(got, TRUNCATE_REFUSED);
		else assert.deepEqual([got, ids(o, 'p'), ids(o, 'ch'), foreignKeys(o)], ['ok', [], ['1:1'], 1]);
		o.close();
	});
	test(`#5242 ${mode}: FOREIGN_KEY_CHECKS = 0 in a transaction`, { skip }, async () => {
		const o = await needed(mode, [...ch('ON DELETE CASCADE'), 'INSERT INTO ch VALUES (1, 1)']);
		const before = everything(o);
		const got = await go(o, [NO_CHECKS, 'BEGIN', 'TRUNCATE TABLE p']);
		if (mode === 'd1') {
			assert.match(got, TRUNCATE_REFUSED);
			assert.deepEqual(everything(o), before);
		} else {
			// BEGIN is local on these connections, so the database holds no transaction and the keys turn off.
			assert.deepEqual([got, ids(o, 'p'), ids(o, 'ch')], ['ok', [], ['1:1']]);
		}
		assert.equal(foreignKeys(o), 1);
		o.close();
	});
}

// A child table with rows and an empty one before it in the catalog: both must be read.
const TWO_CHILDREN = [
	'CREATE TABLE p (id int NOT NULL AUTO_INCREMENT PRIMARY KEY, n int)', 'INSERT INTO p (n) VALUES (1), (2)',
	'CREATE TABLE a (pid int, KEY k (pid), FOREIGN KEY (pid) REFERENCES p (id) ON DELETE CASCADE)',
	'CREATE TABLE b (pid int, KEY k (pid), FOREIGN KEY (pid) REFERENCES p (id) ON DELETE CASCADE)',
	'CREATE TABLE w (id int)',
];
const pIds = (o) => o.d.prepare('SELECT id FROM p ORDER BY id').all().map((r) => Number(r.id));
const childRows = (o, table) => o.d.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const noOff = (o) => ({ exec: (sql, ...params) => (/foreign_keys = OFF/.test(sql) ? o.db.exec('SELECT 1') : o.db.exec(sql, ...params)) });

for (const mode of ['list', 'plain']) {
	for (const full of ['a', 'b']) {
		for (const off of ['0', "'0'"]) {
			test(`#5242 ${mode}: two children, only ${full} has rows, FOREIGN_KEY_CHECKS = ${off}`, { skip }, async () => {
				const o = await needed(mode, [...TWO_CHILDREN, `INSERT INTO ${full} VALUES (1)`]);
				const r = await run(o, [`SET FOREIGN_KEY_CHECKS = ${off}`, 'TRUNCATE TABLE p'], { mode });
				assert.deepEqual(okOf(r), ['ok', 'ok'], JSON.stringify(r.results));
				assert.deepEqual([pIds(o), childRows(o, full), foreignKeys(o)], [[], 1, 1]);
				o.close();
			});
		}
	}
	test(`#5242 ${mode}: a DELETE that fails leaves foreign keys on and gives its own error`, { skip }, async () => {
		const o = await needed(mode, [...TWO_CHILDREN, 'INSERT INTO a VALUES (1)']);
		o.d.exec("CREATE TRIGGER no_delete BEFORE DELETE ON p BEGIN SELECT RAISE(ABORT, 'the delete was refused'); END");
		const r = await run(o, [NO_CHECKS, 'TRUNCATE TABLE p'], { mode });
		assert.match(r.results.at(-1).error, /the delete was refused/);
		assert.deepEqual([pIds(o), childRows(o, 'a'), foreignKeys(o)], [[1, 2], 1, 1]);
		o.close();
	});
	test(`#5242 ${mode}: a key that only the catalog has counts`, { skip }, async () => {
		const o = await needed(mode, [...TWO_CHILDREN, 'INSERT INTO a VALUES (1)']);
		o.d.exec('PRAGMA foreign_keys = OFF; ALTER TABLE a RENAME TO old; CREATE TABLE a (pid int); INSERT INTO a VALUES (1); DROP TABLE old; DROP TABLE b; PRAGMA foreign_keys = ON');
		const r = await run(o, ['TRUNCATE TABLE p'], { mode });
		assert.match(r.results.at(-1).error, /1701 .*a foreign key of a points to p/);
		assert.deepEqual(pIds(o), [1, 2]);
		o.close();
	});
	test(`#5242 ${mode}: a key to a table that is not there, or to a view, is no refusal`, { skip }, async () => {
		for (const view of ['', 'CREATE VIEW p AS SELECT 1 AS id; ']) {
			const o = await needed(mode, TWO_CHILDREN);
			o.d.exec(`PRAGMA foreign_keys = OFF; DROP TABLE p; ${view}PRAGMA foreign_keys = ON`);
			const got = (await run(o, ['TRUNCATE TABLE p'], { mode })).results[0];
			assert.equal(got.ok, false);
			assert.doesNotMatch(got.error, /1701/, got.error);
			assert.match(got.error, view ? /view/i : /1146|no such table/i, got.error);
			o.close();
		}
	});
}

test('#5242 list: a database that does not turn keys off: no failure is recorded for a TRUNCATE, one is for a rebuild', { skip }, async () => {
	for (const [rows, statements, expected] of [
		[['INSERT INTO w VALUES (1)'], [NO_CHECKS, 'TRUNCATE TABLE p'], 'ok'],
		[['INSERT INTO a VALUES (1)'], [NO_CHECKS, 'TRUNCATE TABLE p'], 'no'],
		[['INSERT INTO a VALUES (1)'], ['ALTER TABLE p MODIFY n bigint'], 'rebuild'],
		// With an action: SQLite empties the table with the keys on too.
		[[`${SELF.slice(0, -1)} ON DELETE CASCADE)`, SELF_ROWS], [NO_CHECKS, 'TRUNCATE TABLE s'], 'self'],
	]) {
		const o = await needed('list', [...TWO_CHILDREN, ...rows]);
		const { state } = armed(o);
		state.dbState.sqlDb = noOff(o);
		const r = await run(o, statements, { state });
		const last = r.results.at(-1);
		if (expected === 'rebuild') {
			assert.match(state.noted.join(), /foreign keys could not be turned off/);
		} else {
			assert.deepEqual(state.noted, [], statements.join('; '));
			if (expected === 'ok') assert.deepEqual([last.ok, pIds(o)], [true, []]);
			else if (expected === 'self') assert.deepEqual([last.ok, childRows(o, 's')], [true, 0], last.error);
			else assert.match(last.error, /1701 /);
		}
		assert.equal(foreignKeys(o), 1);
		o.close();
	}
});

// A TRUNCATE that does not pass $wpdb is no announced DDL: the undo log must hold its rows.
test('#5242 list: TRUNCATE sent to the driver as the first write can be undone', { skip }, async () => {
	for (const [before, after] of [[[], []], [[], ['INSERT INTO w VALUES (5)']], [[NO_CHECKS], ['INSERT INTO w VALUES (5)']]]) {
		// With checks on, a child refuses the TRUNCATE: only p and w then.
		const o = await needed('list', before.length ? [...TWO_CHILDREN, 'INSERT INTO a VALUES (1)'] : [TWO_CHILDREN[0], TWO_CHILDREN[1], TWO_CHILDREN[4]]);
		const held = tables(o);
		const { undo, state } = armed(o);
		const r = await run(o, [...before, 'TRUNCATE TABLE p', ...after], { state });
		assert.deepEqual(okOf(r), [...before, 1, ...after].map(() => 'ok'), JSON.stringify(r.results));
		assert.deepEqual(pIds(o), []);
		assert.equal(Number(undo.status(o.db, 'req-1').points), 0);
		undo.rollbackFrame(o.db, o.storage);
		assert.deepEqual([tables(o).p, tables(o).a, tables(o).w], [held.p, held.a, held.w]);
		o.close();
	}
});

test('#5242: on PDO SQLite a temporary table hides neither the rows of a child nor is taken for a parent', { skip }, async () => {
	const o = openObject(':memory:');
	const made = ['CREATE TABLE p (id int PRIMARY KEY)', 'INSERT INTO p VALUES (1)', 'CREATE TABLE c (pid int, FOREIGN KEY (pid) REFERENCES p (id) ON DELETE CASCADE)', 'INSERT INTO c VALUES (1)'];
	const r = await run(o, [...made, NO_CHECKS, 'CREATE TEMPORARY TABLE c (pid int)', 'TRUNCATE TABLE p', 'SELECT COUNT(*) AS n FROM p', 'DROP TEMPORARY TABLE c', 'SELECT COUNT(*) AS n FROM c',
		'SET FOREIGN_KEY_CHECKS = 1', 'CREATE TEMPORARY TABLE p (id int)', 'INSERT INTO p VALUES (9)', 'TRUNCATE TABLE p', 'SELECT COUNT(*) AS n FROM p'], { mode: 'native' });
	// PDO SQLite holds a transaction here, so the keys stay on and the first TRUNCATE is refused: no row of c may go.
	assert.deepEqual(okOf(r), r.results.map((x, i) => (i === 6 ? 'no' : 'ok')), JSON.stringify(r.results));
	assert.match(r.results[6].error, /1701 /);
	const n = (i) => Number(Object.values(r.results[i].rows[0])[0]);
	assert.deepEqual([n(7), n(9), n(14)], [1, 1, 0]);
	o.close();
});

// pagefeather#5194: SET FOREIGN_KEY_CHECKS = 0.
const OFF = 'SET FOREIGN_KEY_CHECKS = 0';
const ON = 'SET FOREIGN_KEY_CHECKS = 1';
const READ = 'SELECT @@FOREIGN_KEY_CHECKS';
const FK_PARENT = 'CREATE TABLE par (id int PRIMARY KEY)';
const FK_CHILD = 'CREATE TABLE chi (id int PRIMARY KEY, pid int, FOREIGN KEY (pid) REFERENCES par (id) ON DELETE CASCADE)';
const failedResults = (r) => r.results.filter((x) => !x.ok).map((x) => x.error);
const ids = (o, table) => o.d.prepare(`SELECT id FROM ${table} ORDER BY id`).all().map((r) => r.id);

test('build.sh runs the foreign key checks patch on the driver it ships', () => {
	assert.match(readFileSync(here('../build.sh'), 'utf8'), /^python3 php\/patch-fk-checks\.py "\$wp\/wp-content\/plugins\/sqlite-database-integration\/wp-includes\/database\/sqlite\/class-wp-mysql-on-sqlite\.php"$/m);
});

for (const mode of ['list', 'plain']) {
	const runOn = async (setup, statements) => {
		const o = await seeded(setup);
		return { o, r: await run(o, statements, { mode }) };
	};
	const select = (table) => `SELECT id FROM ${table} ORDER BY id`;
	const column = (result) => result.rows.map((row) => Number(row[0]));

	test(`FOREIGN_KEY_CHECKS = 0, ${mode}: a load in the order of a dump, then the checks are on again`, { skip }, async () => {
		const { o, r } = await runOn([FK_PARENT, FK_CHILD, 'INSERT INTO par VALUES (9)'], [
			READ,
			'SET @OLD_FOREIGN_KEY_CHECKS=@@FOREIGN_KEY_CHECKS, FOREIGN_KEY_CHECKS=0',
			READ,
			'DROP TABLE IF EXISTS par',
			'DROP TABLE IF EXISTS chi',
			FK_CHILD,
			'INSERT INTO chi VALUES (1, 1)', // no parent table yet
			FK_PARENT,
			'INSERT INTO chi VALUES (2, 7)', // no parent row
			'INSERT INTO par VALUES (1), (2)',
			'INSERT INTO chi VALUES (3, 2)',
			'SET FOREIGN_KEY_CHECKS=@OLD_FOREIGN_KEY_CHECKS',
			READ,
			'INSERT INTO chi VALUES (4, 8)',
			select('par'),
			select('chi'),
		]);
		const errors = failedResults(r);
		assert.equal(errors.length, 1, errors.join('\n'));
		assert.match(errors[0], /FOREIGN KEY/);
		assert.deepEqual([r.results[0].rows, r.results[2].rows, r.results[12].rows], [[['1']], [['0']], [['1']]]);
		assert.deepEqual([column(r.results.at(-2)), column(r.results.at(-1))], [[1, 2], [1, 2, 3]]);
		assert.equal(foreignKeys(o), 1);
		o.close();
	});

	test(`FOREIGN_KEY_CHECKS = 0, ${mode}: writes of a parent run no action`, { skip }, async () => {
		// D1 and Bunny Database cannot change a table that a key points to (pagefeather#5230), with or without this.
		const change = mode === 'plain' ? [] : ['TRUNCATE TABLE par', 'ALTER TABLE par ADD COLUMN v int'];
		const { o, r } = await runOn(
			[FK_PARENT, FK_CHILD, 'INSERT INTO par VALUES (1), (2)', 'INSERT INTO chi VALUES (1, 1), (2, 2)'],
			[OFF, 'DELETE FROM par WHERE id = 1', ...change, 'DELETE FROM par', 'DROP TABLE par', 'ALTER TABLE chi ADD COLUMN w int', ON, select('chi')],
		);
		assert.deepEqual(failedResults(r), []);
		assert.deepEqual(column(r.results.at(-1)), [1, 2]);
		assert.equal(foreignKeys(o), 1);
		o.close();
	});
}

for (const mode of ['list', 'plain']) {
	const passes = async (statements) => {
		const o = await seeded([]);
		const r = await run(o, statements, { mode });
		assert.deepEqual(failedResults(r), []);
		assert.equal(foreignKeys(o), 1);
		return { o, r };
	};
	test(`FOREIGN_KEY_CHECKS = 0, ${mode}: TRUNCATE of a child with no parent table, and of a parent with no unique key`, { skip }, async () => {
		(await passes([OFF, FK_CHILD, 'TRUNCATE TABLE chi'])).o.close();
		(await passes([OFF, 'CREATE TABLE par (id int)', FK_CHILD, 'TRUNCATE TABLE par', 'TRUNCATE TABLE chi'])).o.close();
	});
	test(`FOREIGN_KEY_CHECKS = 0, ${mode}: TRUNCATE of a parent whose empty child also names a missing table`, { skip }, async () => {
		const child = 'CREATE TABLE chi (id int PRIMARY KEY, pid int, qid int, FOREIGN KEY (pid) REFERENCES par (id) ON DELETE CASCADE, FOREIGN KEY (qid) REFERENCES par2 (id))';
		const { o } = await passes([OFF, FK_PARENT, child, 'INSERT INTO par VALUES (1), (2)', 'TRUNCATE TABLE par']);
		assert.deepEqual(ids(o, 'par'), []);
		o.close();
	});
	test(`FOREIGN_KEY_CHECKS = 0, ${mode}: a plain INSERT under a key with no unique parent column`, { skip }, async () => {
		const { o } = await passes([OFF, 'CREATE TABLE par (id int)', FK_CHILD, 'INSERT INTO chi VALUES (1, 1)']);
		assert.deepEqual(ids(o, 'chi'), [1]);
		o.close();
	});
	for (const set of ['SET LOCAL FOREIGN_KEY_CHECKS = 0', 'SET @@LOCAL.foreign_key_checks = 0']) {
		test(`${mode}: ${set} takes effect (SET LOCAL is SET SESSION)`, { skip }, async () => {
			const { o, r } = await passes([FK_PARENT, FK_CHILD, 'INSERT INTO par VALUES (1)', 'INSERT INTO chi VALUES (1, 1)', set, 'SELECT @@LOCAL.foreign_key_checks', 'DELETE FROM par']);
			assert.deepEqual(r.results.at(-2).rows, [['0']]);
			assert.deepEqual(ids(o, 'chi'), [1]);
			o.close();
		});
	}
	test(`${mode}: SET LOCAL and @@LOCAL answer as SESSION for each variable`, { skip }, async () => {
		const answers = async (scope) => {
			const { o, r } = await passes([
				`SET ${scope} wait_timeout = 5`,
				`SET @@${scope}.net_read_timeout = 6`,
				`SET ${scope} no_such_variable = 1`,
				`SET ${scope} sql_mode = ''`,
				`SET @@${scope}.sql_mode = 'ANSI_QUOTES'`,
				`SELECT @@${scope}.wait_timeout, @@${scope}.net_read_timeout, @@${scope}.no_such_variable, @@${scope}.never_set, @@${scope}.sql_mode`,
			]);
			o.close();
			return r.results.at(-1).rows;
		};
		const local = await answers('LOCAL');
		assert.deepEqual(local, await answers('SESSION'));
		assert.deepEqual(local, [['5', '6', '1', null, 'ANSI_QUOTES']]);
	});
}

test('a session that never sets the checks marks no message', { skip }, async () => {
	const o = await seeded([FK_PARENT, FK_CHILD]);
	const r = await run(o, ['INSERT INTO par VALUES (1)', OFF, ON, 'INSERT INTO chi VALUES (1, 1)', 'DELETE FROM par'], { mode: 'plain' });
	assert.deepEqual(failedResults(r), []);
	assert.deepEqual(r.messages.filter((m) => m.keysOff), []);
	assert.deepEqual(ids(o, 'chi'), []);
	o.close();
});

// pagefeather#5194: what docs/guide/limits.md says about the child of a dropped parent.
test('#5194: after DROP TABLE of a parent, INSERT, DELETE and a change of the key column of its child fail', { skip }, async () => {
	const o = await seeded(['CREATE TABLE par (id int PRIMARY KEY)', 'CREATE TABLE chi (id int PRIMARY KEY, pid int, v int, FOREIGN KEY (pid) REFERENCES par (id))', 'INSERT INTO par VALUES (1)', 'INSERT INTO chi VALUES (1, 1, 0)']);
	const r = await run(o, ['SET FOREIGN_KEY_CHECKS = 0', 'DROP TABLE par', 'SET FOREIGN_KEY_CHECKS = 1', 'INSERT INTO chi VALUES (2, 1, 0)', 'INSERT INTO chi VALUES (3, NULL, 0)', 'DELETE FROM chi WHERE id = 1', 'UPDATE chi SET pid = 2 WHERE id = 1', 'UPDATE chi SET v = 5 WHERE id = 1']);
	for (const failed of r.results.slice(3, 7)) {
		assert.equal(failed.ok, false);
		assert.match(failed.error, /no such table: main\.par$/);
	}
	assert.equal(r.results[7].ok, true, r.results[7].error);
	o.close();
});

// pagefeather#5274: on the object, which holds the keys, CHANGE of a parent column takes the children along.
test('CHANGE of a column that a foreign key points to keeps the children, their rows and their actions', { skip, timeout: 60000 }, async () => {
	const o = await seeded([...SETUP, ...CHILDREN]);
	const rows = () => ['p', 'cascade_child', 'plain_child'].map((t) => o.d.prepare(`SELECT * FROM ${t}`).all().map((r) => JSON.stringify(Object.values(r))));
	const before = rows();
	const r = await run(o, ['ALTER TABLE p CHANGE id pid bigint unsigned NOT NULL AUTO_INCREMENT'], { driver: 'answers' });
	assert.deepEqual(r.results.filter((x) => !x.ok), []);
	assert.deepEqual(rows(), before);
	for (const child of ['cascade_child', 'plain_child']) assert.equal(o.d.prepare(`SELECT "to" AS c FROM pragma_foreign_key_list('${child}')`).get().c, 'pid', child);
	assert.equal(foreignKeys(o), 1);
	const after = await run(o, ['DELETE FROM p WHERE pid = 2', 'INSERT INTO plain_child VALUES (9, 999)'], { driver: 'answers' });
	assert.deepEqual(after.results.map((x) => x.ok), [true, false]);
	assert.equal(o.d.prepare('SELECT count(*) AS n FROM cascade_child').get().n, 1);
	o.close();
});

test('CHANGE of a parent column that the object refuses for an orphan leaves the catalog as it was', { skip, timeout: 60000 }, async () => {
	const o = await orphaned(['CREATE TABLE p (id int NOT NULL PRIMARY KEY)', 'INSERT INTO p VALUES (1)', 'CREATE TABLE c (x int, CONSTRAINT f FOREIGN KEY (x) REFERENCES p (id))'], ['INSERT INTO c VALUES (9)']);
	const keys = () => JSON.stringify(o.d.prepare('SELECT * FROM _wp_sqlite_mysql_information_schema_key_column_usage ORDER BY table_name, constraint_name').all());
	const before = keys();
	const r = await run(o, ['ALTER TABLE p CHANGE id id2 int NOT NULL'], { driver: 'answers' });
	assert.match(String(r.results[0].error), /FOREIGN KEY constraint failed/);
	assert.equal(keys(), before);
	assert.equal(o.d.prepare("SELECT name FROM pragma_table_info('p')").get().name, 'id');
	o.close();
});

// The batch of pagefeather#5264 is the other side: driver-plan.test.mjs has it, with the plan patch.
test('a list that is not a batch and fails with no statement number is reported with its first statement', { skip }, async () => {
	const o = await seeded(['CREATE TABLE t (id int PRIMARY KEY, v int)']);
	let first;
	const fatalAt = (m) => { if (m.list !== undefined) first = m.list[0].sql; return m.list !== undefined; };
	const r = await run(o, ['ALTER TABLE t ADD COLUMN w int', '@failures'], { fatalAt, stopWith: '{"ok":false,"error":"made to fail"}' });
	assert.deepEqual(r.results[1].rows.map((f) => f.sql), [first]);
	o.close();
});
