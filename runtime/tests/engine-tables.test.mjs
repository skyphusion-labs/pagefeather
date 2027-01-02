// node --test runtime/tests/engine-tables.test.mjs (#3807).
// A new site can make the engine's own tables before a restore sends its first part: PHP makes them on
// an empty database at the first page it serves. Those tables alone do not make the database "not empty".
// A real table is never dropped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { CATALOG_PREFIX, DUMP_SKIPPED_TABLES, ENGINE_TABLES, PLATFORM_TABLES } from '../../deploy/provision/engine-tables.mjs';
import { importInto } from '../index/db-bridge.mjs';
import { fetchRuntimeObject } from '../index/object-request.mjs';
import { importOpen, IMPORT_OPEN_TABLE } from '../import-hold.mjs';

function site() {
	const d = new DatabaseSync(':memory:');
	const exec = (sql, ...params) => {
		const st = d.prepare(sql);
		let rows = [];
		if (st.columns().length) { st.setReturnArrays(true); rows = st.all(...params); } else st.run(...params);
		return { raw: () => rows[Symbol.iterator](), toArray: () => rows };
	};
	const storage = {
		sync: async () => {},
		transactionSync(fn) {
			d.exec('BEGIN');
			try { const r = fn(); d.exec('COMMIT'); return r; } catch (e) { d.exec('ROLLBACK'); throw e; }
		},
	};
	const schema = () => d.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all().map((r) => ({ ...r }));
	const rows = (table) => d.prepare(`SELECT * FROM "${table}"`).all().map((r) => ({ ...r }));
	return { db: { exec }, storage, d, schema, rows };
}

// Every engine table, with a row, an index on one, and a trigger on one.
function engineOnly() {
	const s = site();
	for (const name of ENGINE_TABLES) s.d.exec(`CREATE TABLE ${name} (name TEXT PRIMARY KEY, value TEXT); INSERT INTO ${name} VALUES ('old', '1')`);
	s.d.exec('CREATE INDEX engine_index ON _wp_frame (value)');
	s.d.exec("CREATE TRIGGER _wp_undo_abc_i AFTER INSERT ON _wp_sqlite_global_variables BEGIN INSERT INTO _wp_undo VALUES (NEW.name, NEW.value); END");
	return s;
}

const line = (sql, params = []) => JSON.stringify({ sql, params });
const DUMP = [
	line('CREATE TABLE _wp_sqlite_global_variables (name TEXT PRIMARY KEY, value TEXT)'),
	line('INSERT INTO _wp_sqlite_global_variables VALUES (?, ?)', ['new', '2']),
	line('CREATE TABLE wp_options (option_name TEXT, option_value TEXT)'),
	line('INSERT INTO wp_options VALUES (?, ?)', ['blogname', 'restored']),
	'{"end":true,"rows":2}',
].join('\n');

test('#3807: a database with only the engine tables takes the first part, and holds only what the part made', () => {
	const s = engineOnly();
	const done = importInto(s.db, s.storage, DUMP, false, false);
	assert.equal(done.ok, true);
	assert.equal(done.engineDropped, true);
	assert.deepEqual(s.schema().filter((r) => r.sql).map((r) => r.name), ['_wp_sqlite_global_variables', 'wp_options']);
	assert.deepEqual(s.rows('_wp_sqlite_global_variables'), [{ name: 'new', value: '2' }]);
	assert.deepEqual(s.rows('wp_options'), [{ option_name: 'blogname', option_value: 'restored' }]);
});

test('#3807: an empty database, and a part after the first, drop nothing', () => {
	const s = site();
	assert.equal(importInto(s.db, s.storage, DUMP, false, false).engineDropped, undefined);
	const more = importInto(s.db, s.storage, line('INSERT INTO wp_options VALUES (?, ?)', ['b', 'c']), false, true);
	assert.equal(more.engineDropped, undefined);
	assert.equal(s.rows('wp_options').length, 2);
});

const REAL = {
	'a WordPress table': 'CREATE TABLE wp_posts (v TEXT)',
	'a table with a different prefix': 'CREATE TABLE abc_options (v TEXT)',
	'a table named like the driver (_wp_sqlite_mine)': 'CREATE TABLE _wp_sqlite_mine (v TEXT)',
	'a table named like the undo log (_wp_frame_mine)': 'CREATE TABLE _wp_frame_mine (v TEXT)',
	'an engine name in other letters': 'CREATE TABLE _WP_SQLITE_EXTRA (v TEXT)',
	'a view': 'CREATE VIEW pf_view AS SELECT name FROM _wp_frame',
};
for (const [what, sql] of Object.entries(REAL)) {
	test(`#3807: engine tables and ${what}: refused, and nothing changed`, () => {
		const s = engineOnly();
		s.d.exec(sql);
		const table = sql.match(/TABLE (\w+)/i)?.[1];
		if (table) s.d.exec(`INSERT INTO ${table} VALUES ('keep')`);
		const before = s.schema();
		assert.throws(() => importInto(s.db, s.storage, DUMP, false, false), /exist; import with replace=1/);
		assert.deepEqual(s.schema(), before);
		if (table) assert.deepEqual(s.rows(table), [{ v: 'keep' }]);
		assert.deepEqual(s.rows('_wp_frame'), [{ name: 'old', value: '1' }]);
	});
}

test('#3807: a failure in the middle of the part leaves the engine tables as they were', () => {
	const s = engineOnly();
	const before = s.schema();
	const bad = [...DUMP.split('\n').slice(0, 3), line('INSERT INTO no_such_table VALUES (1)')].join('\n');
	assert.throws(() => importInto(s.db, s.storage, bad, false, false), /no such table/);
	assert.deepEqual(s.schema(), before);
	for (const name of ENGINE_TABLES) assert.deepEqual(s.rows(name), [{ name: 'old', value: '1' }], name);
});

// workerd under wrangler dev keeps a table of its own, and the undo log puts triggers on it.
test('#3807: the local platform table is left in place, with an engine-only database around it', () => {
	const s = engineOnly();
	s.d.exec("CREATE TABLE __miniflare_do_name (v TEXT); INSERT INTO __miniflare_do_name VALUES ('php')");
	s.d.exec('CREATE TRIGGER _wp_undo_def_i AFTER INSERT ON __miniflare_do_name BEGIN DELETE FROM _wp_undo; END');
	assert.equal(importInto(s.db, s.storage, DUMP, false, false).engineDropped, true);
	assert.deepEqual(s.rows('__miniflare_do_name'), [{ v: 'php' }]);
	assert.equal(s.schema().some((r) => r.type === 'trigger'), false);
});

test('#3807: every table that undo-log.mjs creates is on the list', async () => {
	const src = await readFile(new URL('../undo-log.mjs', import.meta.url), 'utf8');
	const made = [...src.matchAll(/'CREATE TABLE (?:IF NOT EXISTS )?(\w+)/g)].map((m) => m[1]);
	assert.ok(made.length >= 5, 'the source was read');
	for (const name of made) assert.ok(ENGINE_TABLES.includes(name), name);
});

// The route itself. A left transaction that is not resolved stops the import (the gate of every operator
// route), and a drop of the engine tables resets the undo log as replace=1 does.
async function route(s, log, part = DUMP) {
	const dbState = { undoLog: log };
	const storage = { ...s.storage, sql: s.db, get: async () => null, put: async () => {}, delete: async () => {}, getAlarm: async () => null, setAlarm: async () => {} };
	const object = { env: { DB_IN_DO: 'on', SITE_ORIGIN: 'https://site.example', SPIKE_TOKEN: 't' }, ctx: { storage, waitUntil: (p) => p.catch(() => {}) }, requestPurge: async () => 'none' };
	const state = { ORIGIN_HEADER: 'x-wp-public-origin', mailState: {}, dbState, packs: { storage: null }, phpLock: { configure() {}, progress() {} }, undo: () => log,
		siteOrigin: () => 'https://site.example', rt: {}, phpPending: 0, runEpoch: 1, evictDrain: { draining: false }, async withPhp(fn) { return fn(); }, fault: { stallResumes: [] },
		turnstileSlot: { set() {}, clear() {} }, phpShedMs: () => 0, memIdOf: async () => ({}), dropRuntime() {}, stats: {}, oc: { env: {}, objectCache: new Map() } };
	const response = await fetchRuntimeObject.call(object, state, new Request('https://site.example/_dbimport', { method: 'POST', body: part, headers: { 'x-wp-public-origin': 'https://site.example', 'x-spike-token': 't' } }));
	return { response, body: await response.json(), dbState };
}
// What the operator gate reads. blocked() follows stranded here: recover() does not clear the stub (#4908).
const undoStub = (stranded) => ({ recover: () => null, stranded: () => stranded, blocked: () => stranded, clearForgotten: () => {}, frameOpen: () => false, phpTxnOpen: () => false });

test('#3807 /_dbimport: a left transaction that is not resolved refuses, and nothing is dropped', async () => {
	const s = engineOnly();
	const before = s.schema();
	const { response, body } = await route(s, undoStub(true));
	assert.equal(response.status, 503);
	assert.equal(body.error, 'recovery-pending');
	assert.deepEqual(s.schema(), before);
});

test('#3807 /_dbimport: the drop of the engine tables resets the undo log state; a plain import keeps it', async () => {
	const dropped = await route(engineOnly(), undoStub(false));
	assert.equal(dropped.response.status, 200, JSON.stringify(dropped.body));
	assert.equal(dropped.body.engineDropped, true);
	assert.equal(dropped.dbState.undoLog, null);
	const plain = await route(site(), undoStub(false));
	assert.equal(plain.response.status, 200, JSON.stringify(plain.body));
	assert.notEqual(plain.dbState.undoLog, null);
});

// The two rules together (#3807 and #4984). A visit makes the engine tables, never the mark of an open import.
function visitedOnly() {
	const s = engineOnly();
	s.d.exec(`DROP TABLE ${IMPORT_OPEN_TABLE}`);
	return s;
}
const PART = DUMP.split('\n').slice(0, -1).join('\n'); // no end line
const open = (s) => importOpen({}, s.db); // a new key: read from the database, not from the cache

test('#4984 /_dbimport: a first part on a database with only the engine tables opens the import', async () => {
	const s = visitedOnly();
	const { response, body } = await route(s, undoStub(false), PART);
	assert.equal(response.status, 200, JSON.stringify(body));
	assert.equal(body.engineDropped, true);
	assert.equal(open(s), true);
});

test('#4984 /_dbimport: a refused first part opens no import', async () => {
	const stranded = visitedOnly();
	assert.equal((await route(stranded, undoStub(true), PART)).response.status, 503);
	assert.equal(open(stranded), false);
	const real = visitedOnly();
	real.d.exec('CREATE TABLE wp_posts (v TEXT)');
	assert.equal((await route(real, undoStub(false), PART)).response.status, 400);
	assert.equal(open(real), false);
});

test('#5152: the Python list of the platform tables is the list of engine-tables.mjs', async () => {
	const src = await readFile(new URL('../../deploy/lib/engine_tables.py', import.meta.url), 'utf8');
	assert.deepEqual(/PLATFORM_TABLES = \(([^)]*)\)/.exec(src)?.[1].match(/__\w+/g), [...PLATFORM_TABLES]);
});

test('#4984 / #3793: Python and JavaScript share the dump-skipped table order', async () => {
	const tables = await readFile(new URL('../../deploy/lib/engine_tables.py', import.meta.url), 'utf8');
	const names = /RUNTIME_TABLES = \(([^)]*)\)/.exec(tables)?.[1].match(/_wp_\w+/g);
	assert.deepEqual(names, [...DUMP_SKIPPED_TABLES]);
	const transfer = await readFile(new URL('../../deploy/import/sqlite-transfer.py', import.meta.url), 'utf8');
	assert.match(transfer, /engine_tables\.skipped\(name\)/, 'transfer uses the shared Python list');
	assert.ok(ENGINE_TABLES.includes('_wp_replica_dirty'), 'the reader journal alone is an empty target');
});

// #4863: the undo log tells a catalog write from a write to a site table by this prefix.
test('the catalog prefix names exactly the catalog tables of the list', () => {
	const catalog = ENGINE_TABLES.filter((n) => n.startsWith(CATALOG_PREFIX));
	assert.equal(catalog.length, 8);
	assert.ok(catalog.includes(CATALOG_PREFIX + 'columns'));
	assert.ok(!ENGINE_TABLES.some((n) => n.includes('information_schema') && !n.startsWith(CATALOG_PREFIX)));
});
