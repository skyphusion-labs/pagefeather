// node --test runtime/tests/import-open.test.mjs (#4984).
// A database import has one request per part. Between two parts the database is half imported, so a request
// that would run PHP is refused from the first part until the part with the end line.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { importOpen, forgetImportOpen, importGate, IMPORT_OPEN_TABLE } from '../import-hold.mjs';
import { dumpTo, importInto, tableCounts } from '../index/db-bridge.mjs';
import { fetchRuntimeObject } from '../index/object-request.mjs';
import { runCron } from '../index/cron.mjs';
import { createUndoLog } from '../undo-log.mjs';
import { DUMP_SKIPPED_TABLES, ENGINE_TABLES } from '../../deploy/provision/engine-tables.mjs';

function site() {
	const d = new DatabaseSync(':memory:');
	const exec = (sql, ...params) => {
		const st = d.prepare(sql);
		const names = st.columns().map((c) => c.name);
		let rows = [];
		if (names.length) { st.setReturnArrays(true); rows = st.all(...params); } else st.run(...params);
		return { raw: () => rows[Symbol.iterator](), toArray: () => rows, columnNames: names, one: () => Object.fromEntries(names.map((n, i) => [n, rows[0][i]])), [Symbol.iterator]: () => rows.map((r) => Object.fromEntries(names.map((n, i) => [n, r[i]])))[Symbol.iterator](), rowsRead: 0, rowsWritten: 0 };
	};
	const storage = {
		sql: { exec, databaseSize: 0 },
		transactionSync(fn) {
			d.exec('BEGIN');
			try { const r = fn(); d.exec('COMMIT'); return r; } catch (e) { d.exec('ROLLBACK'); throw e; }
		},
	};
	const open = () => importOpen({}, storage.sql); // a new key: read from the database, not from the cache
	return { d, db: storage.sql, storage, open };
}

const line = (sql, params = []) => JSON.stringify({ sql, params });
const end = (rows) => JSON.stringify({ end: true, rows });
const FIRST = [line('CREATE TABLE wp_options (name TEXT)'), line('INSERT INTO wp_options VALUES (?)', ['a'])].join('\n');
const MORE = line('INSERT INTO wp_options VALUES (?)', ['b']);

test('#4984: a first part with no end line opens the import; the end line closes it and answers with the counts', () => {
	const s = site();
	const first = importInto(s.db, s.storage, FIRST, false, false);
	assert.equal(first.rows, undefined);
	assert.equal(s.open(), true);
	importInto(s.db, s.storage, MORE, false, true);
	assert.equal(s.open(), true);
	const last = importInto(s.db, s.storage, `${MORE}\n${end(3)}`, false, true);
	assert.equal(s.open(), false);
	assert.deepEqual({ ...last.rows }, { wp_options: 3 });
});

test('#4984: one part with the end line never opens the import, and nor does an append with no first part', () => {
	const s = site();
	assert.deepEqual({ ...importInto(s.db, s.storage, `${FIRST}\n${end(1)}`, false, false).rows }, { wp_options: 1 });
	assert.equal(s.open(), false);
	importInto(s.db, s.storage, MORE, false, true);
	assert.equal(s.open(), false);
});

test('#4984: a first part that fails opens nothing; a later part that fails leaves the import open; replace=1 starts again', () => {
	const s = site();
	assert.throws(() => importInto(s.db, s.storage, `${FIRST}\nnot json`, false, false));
	assert.equal(s.open(), false);
	importInto(s.db, s.storage, FIRST, false, false);
	assert.throws(() => importInto(s.db, s.storage, `${MORE}\nnot json\n${end(2)}`, false, true));
	assert.equal(s.open(), true);
	assert.throws(() => importInto(s.db, s.storage, FIRST, false, false), /tables or indexes exist/);
	importInto(s.db, s.storage, FIRST, true, false);
	assert.equal(s.open(), true);
	importInto(s.db, s.storage, `${FIRST}\n${end(1)}`, true, false);
	assert.equal(s.open(), false);
});

test('#4984: the mark is not data: it is not counted and not exported', async () => {
	const s = site();
	importInto(s.db, s.storage, FIRST, false, false);
	assert.deepEqual({ ...tableCounts(s.db) }, { wp_options: 1 });
	let out = '';
	const writer = { write: async (b) => { out += typeof b === 'string' ? b : new TextDecoder().decode(b); }, close: async () => {}, abort: async (e) => { throw e; } };
	await dumpTo(writer, { DB_IN_DO: 'on' }, 'object', { sqlDb: s.db, sqlStorage: s.storage });
	assert.match(out, /CREATE TABLE wp_options/);
	assert.ok(!out.includes(IMPORT_OPEN_TABLE), out);
});

// The Durable Object's request function, on the database of `s`.
function objectOf(s, { beforeTurn } = {}) {
	const writes = [];
	const phpRuns = [];
	const note = (what) => async () => { writes.push(what); };
	const storage = { ...s.storage, getAlarm: async () => null, get: async () => null, put: note('put'), delete: note('delete'), setAlarm: note('setAlarm'), sync: async () => {} };
	const object = { env: { DB_IN_DO: 'on', REAL_TRANSACTIONS: 'off', SPIKE_TOKEN: 'test-token', SITE_ORIGIN: 'https://site.example', CRON_INTERVAL_MS: '60000' }, ctx: { storage, waitUntil: (p) => p.catch(() => {}) }, requestPurge: async () => 'ok' };
	const state = { ORIGIN_HEADER: 'x-wp-public-origin', mailState: {}, dbState: {}, oc: { objectCache: new Map() }, packs: { storage: null }, phpLock: { configure() {}, progress() {}, running: 0, waiting: 0 }, undo: () => ({}),
		siteOrigin: () => 'https://site.example', rt: {}, phpPending: 0, runEpoch: 1, evictDrain: { draining: false }, async withPhp(fn) { beforeTurn?.(object); return fn(); }, fault: { stallResumes: [] }, turnstileSlot: { set() {}, clear() {} },
		phpShedMs: () => 0, memIdOf: async () => ({}), handle: async () => { phpRuns.push(1); return new Response('page'); }, runEndedResponse() {}, dropRuntime() {}, stats: {} };
	const ask = (path, init = {}) => fetchRuntimeObject.call(object, state, new Request('https://site.example' + path, {
		...init, headers: { 'x-wp-public-origin': 'https://site.example', ...(path.startsWith('/_') ? { 'x-spike-token': 'test-token' } : {}) } }));
	return { object, ask, writes, phpRuns, state };
}
const post = (body) => ({ method: 'POST', body });

test('#4984: between two parts a visit gets 503 with Retry-After, runs no PHP and writes nothing; operator routes work', async () => {
	const s = site();
	const o = objectOf(s);
	const started = await o.ask('/_dbimport', post(FIRST));
	assert.equal(started.status, 200, await started.clone().text());
	o.writes.length = 0;
	const visit = await o.ask('/robots.txt');
	assert.equal(visit.status, 503);
	assert.equal(visit.headers.get('retry-after'), '5');
	assert.equal(visit.headers.get('x-pf-importing'), '1');
	assert.deepEqual(o.writes, [], 'no origin write and no alarm');
	assert.equal(o.phpRuns.length, 0);
	assert.deepEqual((await (await o.ask('/_dbcounts')).json()).rows, { wp_options: 1 });
	const last = await (await o.ask('/_dbimport?append=1', post(`${MORE}\n${end(2)}`))).json();
	assert.deepEqual(last.rows, { wp_options: 2 });
	assert.equal((await o.ask('/robots.txt')).status, 200);
	assert.equal(o.phpRuns.length, 1);
});

test('#4984: a visit that already waits for the PHP lock when the first part lands is refused too', async () => {
	const s = site();
	// The first part takes the lock while the visit waits for it.
	const o = objectOf(s, { beforeTurn: (object) => { importInto(s.db, s.storage, FIRST, false, false); forgetImportOpen(object); } });
	const visit = await o.ask('/');
	assert.equal(visit.status, 503);
	assert.equal(visit.headers.get('x-pf-importing'), '1');
	assert.equal(o.phpRuns.length, 0);
});

test('#4984: the cron and the snapshot ask for an open import', async () => {
	const read = async (f) => readFile(new URL(f, import.meta.url), 'utf8');
	assert.match(await read('../index/alarm-driver.mjs'), /const importHeld = [^\n]*\|\| importOpen\(this, /);
	assert.match(await read('../index/object-request.mjs'), /const held = [^\n]*\|\| importOpen\(this, sql\)/);
});

const writerInto = (out) => ({ write: async (b) => { out.push(new TextDecoder().decode(b)); }, close: async () => {}, abort: async (e) => { throw e; } });
const dump = async (s) => {
	const out = [];
	await dumpTo(writerInto(out), { DB_IN_DO: 'on' }, 'object', { sqlDb: s.db, sqlStorage: s.storage }, undefined, true);
	return out.join('');
};

test('#4984: the mark has a reserved name that no undo setup touches', () => {
	assert.equal(IMPORT_OPEN_TABLE, '_wp_undo_import');
	assert.ok(ENGINE_TABLES.includes(IMPORT_OPEN_TABLE));
	const s = site();
	importInto(s.db, s.storage, FIRST, false, false);
	const u = createUndoLog({ stats: { txnOps: 0, undoRows: 0 }, frames: () => true });
	u.arm(s.db, 'r1', s.storage);
	u.statement(s.db, s.storage, 'UPDATE wp_options SET name = name', () => { s.db.exec('UPDATE wp_options SET name = name'); return { changes: 1 }; }, []);
	assert.deepEqual(s.d.prepare('SELECT name FROM sqlite_master WHERE tbl_name = ?').all(IMPORT_OPEN_TABLE).map((r) => r.name), [IMPORT_OPEN_TABLE]);
	assert.equal(s.open(), true);
});

for (const [what, sql] of [
	['a DROP', 'DROP TABLE _wp_frame'],
	['a read into another table', 'INSERT INTO wp_options SELECT req FROM _wp_frame'],
	['CREATE TABLE AS SELECT', 'CREATE TABLE _wp_frame AS SELECT name FROM wp_options'],
	['a copy of a skipped table', 'CREATE TABLE pf_copy AS SELECT * FROM _wp_plugin_hold'],
	['a second statement', 'INSERT INTO "_wp_frame" ("req") VALUES (?); DELETE FROM wp_options'],
	['an INSERT of another shape', 'INSERT OR REPLACE INTO _wp_frame_r2 VALUES (?, ?)'],
	['the mark', 'DELETE FROM _wp_undo_import'],
	['the undo log', 'CREATE TABLE _wp_undo (seq INTEGER)'],
	['a trigger', 'CREATE TRIGGER t AFTER INSERT ON wp_options BEGIN DELETE FROM _wp_plugin_hold; END'],
	['a view', 'CREATE VIEW v AS SELECT * FROM _wp_frame'],
	['an index', 'CREATE INDEX i ON _wp_frame (state)'],
]) {
	test(`#4984: a dump line with ${what} on a reserved table is refused and the part is rolled back`, () => {
		const s = site();
		importInto(s.db, s.storage, FIRST, false, false);
		assert.throws(() => importInto(s.db, s.storage, `${MORE}\n${line(sql)}`, false, true), /reserved table/);
		assert.deepEqual({ ...tableCounts(s.db) }, { wp_options: 1 });
		assert.equal(s.open(), true);
	});
}

test('#4984: a post whose text holds a reserved name imports', () => {
	const s = site();
	importInto(s.db, s.storage, `${FIRST}\n${line('INSERT INTO wp_options VALUES (?)', ['DROP TABLE _wp_frame; _wp_undo_import'])}\n${line("INSERT INTO wp_options VALUES ('_wp_plugin_hold')")}\n${end(3)}`, false, false);
	assert.deepEqual({ ...tableCounts(s.db) }, { wp_options: 3 });
});

// An old dump: the writer before this change sent the three tables, with their rows.
const OLD_DDL = {
	_wp_frame: 'CREATE TABLE _wp_frame (req TEXT PRIMARY KEY, state TEXT NOT NULL, points INTEGER NOT NULL, kinds TEXT NOT NULL, undone INTEGER NOT NULL, t INTEGER NOT NULL)',
	_wp_frame_r2: 'CREATE TABLE _wp_frame_r2 (req TEXT NOT NULL, key TEXT NOT NULL, PRIMARY KEY (req, key))',
	_wp_plugin_hold: 'CREATE TABLE _wp_plugin_hold (req TEXT NOT NULL, option_key TEXT NOT NULL, tbl TEXT NOT NULL, existed INTEGER NOT NULL, option_value TEXT, autoload TEXT, PRIMARY KEY (req, option_key))',
};
const OLD = [
	...Object.values(OLD_DDL).map((sql) => line(sql)),
	line('INSERT INTO "_wp_frame" ("req", "state", "points", "kinds", "undone", "t") VALUES (?, ?, ?, ?, ?, ?)', ['r', 'open', 0, '', 0, 1]),
	line('INSERT INTO "_WP_FRAME_R2" ("req", "key") VALUES (?, ?)', ['r', 'k']),
	line('INSERT INTO "_wp_plugin_hold" ("req", "option_key", "tbl", "existed", "option_value", "autoload") VALUES (?, ?, ?, ?, ?, ?)', ['r', 'o', 't', 0, null, null]),
];

test('#4984: an old dump with rows in the three tables restores, and none of those rows lands', () => {
	const s = site();
	importInto(s.db, s.storage, [FIRST, ...OLD].join('\n'), false, false);
	const done = importInto(s.db, s.storage, `${MORE}\n${end(5)}`, false, true);
	assert.deepEqual({ ...done.rows }, { wp_options: 2 });
	assert.deepEqual(s.d.prepare("SELECT name FROM sqlite_master WHERE name LIKE '\\_wp%' ESCAPE '\\'").all(), []);
});

test('#4984: a new dump leaves the three tables out of its lines, rows and counts', async () => {
	const s = site();
	importInto(s.db, s.storage, `${FIRST}\n${end(1)}`, false, false);
	for (const sql of Object.values(OLD_DDL)) s.db.exec(sql);
	s.db.exec("INSERT INTO _wp_frame VALUES ('r', 'open', 0, '', 0, 1)");
	const out = await dump(s);
	for (const name of DUMP_SKIPPED_TABLES) assert.ok(!out.includes(name), out);
	assert.deepEqual(JSON.parse(out.trim().split('\n').at(-1)), { end: true, rows: 1, counts: { wp_options: 1 }, ints: 'exact' });
	assert.deepEqual({ ...tableCounts(s.db) }, { wp_options: 1 });
});

test('#4984: the end line closes the import only when its rows are the INSERT lines since the first part', () => {
	for (const last of [end(3), end(1), '{"end":true}', end('2'), end(-1), end(2.5)]) {
		const s = site();
		importInto(s.db, s.storage, FIRST, false, false);
		assert.throws(() => importInto(s.db, s.storage, `${MORE}\n${last}`, false, true), /end line/, last);
		assert.equal(s.open(), true, last);
		assert.deepEqual({ ...tableCounts(s.db) }, { wp_options: 1 }, last);
		importInto(s.db, s.storage, `${MORE}\n${end(2)}`, false, true);
		assert.equal(s.open(), false, last);
	}
	const one = site();
	assert.throws(() => importInto(one.db, one.storage, `${FIRST}\n${end(2)}`, false, false), /end line/);
	assert.throws(() => importInto(one.db, one.storage, `${FIRST}\n{"end":true}`, false, false), /end line/);
	// An append with no first part is not checked.
	importInto(one.db, one.storage, `${FIRST}\n${end(1)}`, false, false);
	importInto(one.db, one.storage, `${MORE}\n{"end":true}`, false, true);
	// A part with no INSERT does not reset the count.
	const s = site();
	importInto(s.db, s.storage, FIRST, false, false);
	importInto(s.db, s.storage, line('CREATE TABLE wp_a (v TEXT)'), false, true);
	importInto(s.db, s.storage, end(1), false, true);
	assert.equal(s.open(), false);
});

test('#4984: no operator path runs PHP while an import is open', async () => {
	const s = site();
	const o = objectOf(s);
	assert.equal((await o.ask('/_dbimport', post(FIRST))).status, 200);
	for (const path of ['/_runcron', '/_install', '/_activate', '/_mem', '/_heap', '/_peak', '/_memprobe', '/_opcache-dump', '/_admin-password', '/_frame-probe']) {
		const answer = await o.ask(path);
		assert.equal(answer.status, 503, path);
		assert.equal(answer.headers.get('x-pf-importing'), '1', path);
	}
	assert.equal(o.phpRuns.length, 0);
});

test('#4984: WP-CLI and the cron ask again with the PHP lock held', async () => {
	const s = site();
	let ran = 0;
	const gate = importGate({}, s.db, async (work) => work());
	assert.equal(await gate(() => ++ran), 1);
	importInto(s.db, s.storage, FIRST, false, false);
	const gate2 = importGate({}, s.db, async (work) => work());
	const refused = await gate2(() => ++ran);
	assert.equal(refused.status, 503);
	assert.equal(ran, 1);
	const x = { cron: {}, getEnv: () => ({}), withPhp: async (fn) => fn() };
	const half = site();
	importInto(half.db, half.storage, FIRST, false, false);
	const r = await runCron(() => assert.fail('PHP booted'), false, null, { frame: { sql: half.db } }, x);
	assert.deepEqual(r, { deferred: 'import' });
	const read = async (f) => readFile(new URL(f, import.meta.url), 'utf8');
	assert.match(await read('../index/object-request.mjs'), /runSiteWpCli\([^\n]*withPhp: importGate\(this, sql, operator\)/);
});

test('#4984: /_dbexport and /_mysqlexport answer 409 while an import is open', async () => {
	const s = site();
	const o = objectOf(s);
	assert.equal((await o.ask('/_dbimport', post(FIRST))).status, 200);
	for (const path of ['/_dbexport', '/_mysqlexport?table=wp_options']) assert.equal((await o.ask(path)).status, 409, path);
	// An export that waited for the lock while the first part landed is refused too.
	const w = site();
	const late = objectOf(w, { beforeTurn: (object) => { importInto(w.db, w.storage, FIRST, false, false); forgetImportOpen(object); } });
	assert.equal((await late.ask('/_dbexport')).status, 409);
});

// pagefeather#5196: the run of an import can end while it waits. Nothing is loaded, so the answer is one a restore sends again.
test('#5196: a part whose run ended answers 503 with Retry-After, for a first part and for an append part', async () => {
	const s = site();
	const o = objectOf(s);
	const endRun = () => { o.object.ctx.storage.sync = async () => { o.state.runEpoch++; }; };
	const keepRun = () => { o.object.ctx.storage.sync = async () => {}; };
	const refused = async (path, body) => {
		const answer = await o.ask(path, post(body));
		assert.equal(answer.status, 503, path);
		assert.equal(answer.headers.get('retry-after'), '1', path);
		assert.match((await answer.json()).error, /the run of this import ended/);
	};
	endRun();
	await refused('/_dbimport?replace=1', FIRST);
	assert.equal(s.open(), false);
	keepRun();
	assert.equal((await o.ask('/_dbimport?replace=1', post(FIRST))).status, 200);
	endRun();
	await refused('/_dbimport?append=1', MORE);
	assert.equal(s.d.prepare('SELECT count(*) n FROM wp_options').get().n, 1);
	keepRun();
	assert.equal((await o.ask('/_dbimport?append=1', post(MORE))).status, 200);
});

test('#5196: a part that the database refuses still answers 400 with no Retry-After', async () => {
	const s = site();
	const o = objectOf(s);
	const answer = await o.ask('/_dbimport?replace=1', post(`${FIRST}\n${line('INSERT INTO wp_none VALUES (1)')}`));
	assert.equal(answer.status, 400);
	assert.equal(answer.headers.get('retry-after'), null);
});
