// Issue #946. A deleted upload must free its row in _r2_reserved.
// index.js cannot be imported (cloudflare:workers, the wasm build), so the
// delete and move branches are checked as shipped source. The reserve and
// release functions run here against a SQL driver.
//   node --test runtime/tests/r2-reserve.test.mjs
import { r2op } from '../index/r2-ops.mjs';
import { engineSrc } from './engine-src.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { releaseReservedName, releaseReservedD1, tryReserveName, RESERVE_DDL, RESERVE_INSERT, RESERVE_DELETE } from '../r2-reserve.mjs';

const src = engineSrc();
const KEY = 'uploads/2026/11/image-01.jpg';
const OTHER = 'uploads/2026/11/image-02.png';

function between(startMark, endMark) {
	const s = src.indexOf(startMark);
	const e = src.indexOf(endMark, s + startMark.length);
	assert.ok(s >= 0 && e > s, 'missing ' + startMark + ' .. ' + endMark);
	return src.slice(s, e);
}

// The same changes count index.js sqlChanges uses. A duplicate INSERT OR IGNORE is 0.
function sqlChanges(db, run) {
	const before = db.exec('SELECT total_changes()').raw().next().value[0];
	run();
	const after = db.exec('SELECT total_changes()').raw().next().value[0];
	return after === before ? 0 : db.exec('SELECT changes()').raw().next().value[0];
}

function cursor(rows) {
	return { raw() { return rows.values(); } };
}

// Applies the reservation statements. Unexpected SQL throws, so a drifted string fails.
function memorySql() {
	let table = null;
	let total = 0;
	let last = 0;
	const seen = [];
	return {
		seen,
		exec(sql, ...params) {
			const s = String(sql).replace(/\s+/g, ' ').trim();
			seen.push(s);
			if (s === 'SELECT total_changes()') return cursor([[total]]);
			if (s === 'SELECT changes()') return cursor([[last]]);
			if (s === RESERVE_DDL) {
				if (!table) table = new Map();
				last = 0;
				return cursor([]);
			}
			if (s === RESERVE_INSERT) {
				if (!table) throw new Error('no such table: _r2_reserved');
				if (table.has(params[0])) {
					last = 0;
				} else {
					table.set(params[0], params[1]);
					last = 1;
					total += 1;
				}
				return cursor([]);
			}
			if (s === RESERVE_DELETE) {
				if (!table) throw new Error('no such table: _r2_reserved');
				if (table.delete(params[0])) {
					last = 1;
					total += 1;
				} else {
					last = 0;
				}
				return cursor([]);
			}
			throw new Error('unexpected sql: ' + s);
		},
	};
}

function reserve(db, key, exists) {
	return tryReserveName(db, key, exists, 1, sqlChanges);
}

test('a row whose object is gone is free, and a different name stays reserved', () => {
	const db = memorySql();
	assert.equal(reserve(db, KEY, false), true);
	assert.equal(reserve(db, OTHER, false), true);
	assert.equal(reserve(db, KEY, false), true);
	assert.equal(reserve(db, OTHER, true), false);
});

test('a second caller does not get a name while its object is still in R2', () => {
	const db = memorySql();
	assert.equal(reserve(db, KEY, false), true);
	assert.equal(reserve(db, KEY, true), false);
});

test('delete releases that name and leaves a different row in place', () => {
	const db = memorySql();
	assert.equal(reserve(db, KEY, false), true);
	assert.equal(reserve(db, OTHER, false), true);
	releaseReservedName(db, KEY);
	assert.ok(db.seen.includes(RESERVE_DELETE), 'release did not delete the row');
	assert.equal(reserve(db, KEY, false), true);
	const deletes = db.seen.filter((s) => s === RESERVE_DELETE).length;
	assert.equal(reserve(db, OTHER, false), true);
	assert.equal(db.seen.filter((s) => s === RESERVE_DELETE).length, deletes + 1);
});

test('an object that is still in R2 is not reserved, and a later upload can take the name', () => {
	const db = memorySql();
	assert.equal(reserve(db, KEY, true), false);
	assert.equal(reserve(db, KEY, false), true);
});

test('release before any reserve does not throw, and the name can then be reserved', () => {
	const db = memorySql();
	releaseReservedName(db, KEY);
	assert.equal(reserve(db, KEY, false), true);
});

test('D1 release deletes the bound key, ignores a missing table, and rethrows other errors', async () => {
	const ran = [];
	const db = {
		prepare(sql) {
			assert.equal(sql, RESERVE_DELETE);
			return { bind(key) { return { async run() { ran.push(key); } }; } };
		},
	};
	await releaseReservedD1(db, KEY);
	assert.deepEqual(ran, [KEY]);
	const missing = {
		prepare() {
			return { bind() { return { async run() { throw new Error('no such table: _r2_reserved'); } }; } };
		},
	};
	await releaseReservedD1(missing, KEY);
	const other = {
		prepare() {
			return { bind() { return { async run() { throw new Error('D1 is down'); } }; } };
		},
	};
	await assert.rejects(() => releaseReservedD1(other, KEY), /D1 is down/);
});

test('the worker frees the name before it deletes the object, on delete and on move', () => {
	const del = between("if (op.op === 'delete')", "if (op.op === 'info')");
	const delRel = del.indexOf('await releaseReservedKey(op.key, state)');
	const delGone = del.indexOf('await sendDelete(op.key, state)');
	assert.ok(delRel >= 0 && delGone > delRel, 'delete does not free the name before it removes the object');
	const copy = between("if (op.op === 'copy')", "if (op.op === 'delete')");
	const moveRel = copy.indexOf('await releaseReservedKey(op.from, state)');
	const moveGone = copy.indexOf('await sendDelete(op.from, state)');
	assert.ok(moveRel >= 0 && moveGone > moveRel, 'a move does not free the old name before it removes the old object');
	const fn = between('async function releaseReservedKey', '// GET/HEAD /skyphusion-invoice');
	assert.match(fn, /releaseReservedName\(dbState\.sqlDb, key\)/);
	assert.match(fn, /releaseReservedD1\(state\.env\.DB, key\)/);
	const reserve = between("if (op.op === 'reserve' && dbState.sqlDb)", "if (op.op === 'reserve')");
	assert.match(reserve, /tryReserveName\(dbState\.sqlDb/);
	const php = readFileSync(new URL('../php/r2-uploads.php', import.meta.url), 'utf8');
	const hook = php.match(/add_filter\(\s*'wp_unique_filename',[\s\S]*?(\d+),\s*3\s*\);/);
	assert.equal(hook && hook[1], '100', 'the reserve filter must run after the WordPress 7.1 sub-size filter');
});

test('release (#4919): the name is freed only when a head answers and finds no object, and nothing is deleted', async () => {
	for (const [label, head, released] of [
		['no object', async () => null, true],
		['the object is there', async () => ({ size: 1 }), false],
		['the head fails', async () => { throw new Error('timed out'); }, null],
	]) {
		const db = memorySql();
		assert.equal(reserve(db, KEY, false), true);
		const deleted = [];
		const state = { env: { MEDIA: { head, delete: async (k) => deleted.push(k) } }, dbState: { sqlDb: db }, stats: { r2: {} } };
		const out = await r2op({ op: 'release', key: KEY }, state);
		assert.equal(out.ok, released !== null, label);
		if (released !== null) assert.equal(out.released, released, label);
		assert.equal(db.seen.includes(RESERVE_DELETE), released === true, label);
		assert.deepEqual(deleted, [], label);
	}
});

test('release (#4919): D1 frees the row, and a site with no database says it has no reservation', async () => {
	const bound = [];
	const DB = { prepare: (sql) => ({ bind: (k) => ({ run: async () => { bound.push([sql, k]); } }) }) };
	const state = { env: { DB, MEDIA: { head: async () => null } }, dbState: {}, stats: { r2: {} } };
	assert.deepEqual(await r2op({ op: 'release', key: KEY }, state), { ok: true, released: true });
	assert.deepEqual(bound, [[RESERVE_DELETE, KEY]]);
	const none = { env: { MEDIA: { head: async () => null } }, dbState: {}, stats: { r2: {} } };
	assert.equal((await r2op({ op: 'release', key: KEY }, none)).ok, false);
});

test('images (#4919): the reply names the destinations that failed, and keeps the error texts', async () => {
	const stream = () => new Response('x').body;
	const image = { transform: () => image, output: async () => ({ response: () => new Response('out') }) };
	const state = {
		env: {
			MEDIA: { get: async () => ({ body: stream() }), head: async () => null, put: async (k) => { if (k === OTHER) throw new Error('refused'); } },
			IMAGES: { input: () => image },
		},
		dbState: {},
		stats: { r2: {} },
	};
	const out = await r2op({ op: 'images', jobs: [{ src: 'a.jpg', dest: KEY, format: 'image/jpeg' }, { src: 'a.jpg', dest: OTHER, format: 'image/jpeg' }] }, state);
	assert.deepEqual(out, { ok: true, failed: ['Error: refused'], failedKeys: [OTHER] });
});

// The same cases on node:sqlite when this Node has the builtin. The memory driver above is the gate.
let DatabaseSync = null;
try {
	({ DatabaseSync } = await import('node:sqlite'));
} catch {
	DatabaseSync = null;
}

function nodeSqlite() {
	const raw = new DatabaseSync(':memory:');
	return {
		exec(sql, ...params) {
			const stmt = raw.prepare(sql);
			if (String(sql).trim().toUpperCase().startsWith('SELECT')) {
				const rows = stmt.all(...params).map((row) => Object.values(row));
				return cursor(rows);
			}
			stmt.run(...params);
			return cursor([]);
		},
	};
}

test('node:sqlite: a missing object frees the name, and a present object does not', { skip: DatabaseSync ? false : 'this Node has no node:sqlite' }, () => {
	const db = nodeSqlite();
	assert.equal(reserve(db, KEY, false), true);
	assert.equal(reserve(db, KEY, false), true);
	assert.equal(reserve(db, KEY, true), false);
	assert.equal(reserve(db, OTHER, false), true);
	releaseReservedName(db, KEY);
	assert.equal(reserve(db, OTHER, true), false);
});
