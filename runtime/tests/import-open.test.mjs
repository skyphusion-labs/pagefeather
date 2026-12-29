// node --test runtime/tests/import-open.test.mjs (#4984).
// A database import has one request per part. Between two parts the database is half imported, so a request
// that would run PHP is refused from the first part until the part with the end line.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { importOpen, forgetImportOpen, IMPORT_OPEN_TABLE } from '../import-hold.mjs';
import { dumpTo, importInto, tableCounts } from '../index/db-bridge.mjs';
import { fetchRuntimeObject } from '../index/object-request.mjs';

function site() {
	const d = new DatabaseSync(':memory:');
	const exec = (sql, ...params) => {
		const st = d.prepare(sql);
		const names = st.columns().map((c) => c.name);
		let rows = [];
		if (names.length) { st.setReturnArrays(true); rows = st.all(...params); } else st.run(...params);
		return { raw: () => rows[Symbol.iterator](), toArray: () => rows, columnNames: names, rowsRead: 0, rowsWritten: 0 };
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
const END = '{"end":true}';
const FIRST = [line('CREATE TABLE wp_options (name TEXT)'), line('INSERT INTO wp_options VALUES (?)', ['a'])].join('\n');
const MORE = line('INSERT INTO wp_options VALUES (?)', ['b']);

test('#4984: a first part with no end line opens the import; the end line closes it and answers with the counts', () => {
	const s = site();
	const first = importInto(s.db, s.storage, FIRST, false, false);
	assert.equal(first.rows, undefined);
	assert.equal(s.open(), true);
	importInto(s.db, s.storage, MORE, false, true);
	assert.equal(s.open(), true);
	const last = importInto(s.db, s.storage, `${MORE}\n${END}`, false, true);
	assert.equal(s.open(), false);
	assert.deepEqual({ ...last.rows }, { wp_options: 3 });
});

test('#4984: one part with the end line never opens the import, and nor does an append with no first part', () => {
	const s = site();
	assert.deepEqual({ ...importInto(s.db, s.storage, `${FIRST}\n${END}`, false, false).rows }, { wp_options: 1 });
	assert.equal(s.open(), false);
	importInto(s.db, s.storage, MORE, false, true);
	assert.equal(s.open(), false);
});

test('#4984: a first part that fails opens nothing; a later part that fails leaves the import open; replace=1 starts again', () => {
	const s = site();
	assert.throws(() => importInto(s.db, s.storage, `${FIRST}\nnot json`, false, false));
	assert.equal(s.open(), false);
	importInto(s.db, s.storage, FIRST, false, false);
	assert.throws(() => importInto(s.db, s.storage, `${MORE}\nnot json\n${END}`, false, true));
	assert.equal(s.open(), true);
	assert.throws(() => importInto(s.db, s.storage, FIRST, false, false), /tables or indexes exist/);
	importInto(s.db, s.storage, FIRST, true, false);
	assert.equal(s.open(), true);
	importInto(s.db, s.storage, `${FIRST}\n${END}`, true, false);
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
	return { object, ask, writes, phpRuns };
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
	const last = await (await o.ask('/_dbimport?append=1', post(`${MORE}\n${END}`))).json();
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
