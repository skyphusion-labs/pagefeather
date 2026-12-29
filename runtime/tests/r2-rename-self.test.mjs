// #4925: a move of an R2 file to its own name is a no-op, as on a file system. The real r2op with a fake bucket.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { r2op } from '../index/r2-ops.mjs';

const KEY = 'uploads/2026/12/a.jpg';

function world() {
	const files = new Map([[KEY, 'bytes']]);
	const changes = [];
	const MEDIA = {
		head: async (k) => (files.has(k) ? {} : null),
		get: async (k) => (files.has(k) ? { body: files.get(k), httpMetadata: {} } : null),
		put: async (k, body) => { changes.push('put ' + k); files.set(k, body); },
		delete: async (k) => { changes.push('delete ' + k); files.delete(k); },
	};
	// A move that changes nothing must not close the rollback frame either.
	const undoLog = { commitPoint: () => changes.push('commit-point'), r2Tracking: () => false, frameOpen: () => false };
	const state = { dbState: { undoLog, sqlDb: null }, stats: { r2: {} }, env: { MEDIA }, uploadRun: null };
	state.dbState.sqlDb = { exec: () => { changes.push('sql'); return { rowsWritten: 0, toArray: () => [] }; } };
	return { files, changes, state };
}

const SPELLINGS = {
	'the same name': KEY,
	'a doubled slash': 'uploads/2026//12/a.jpg',
	'a dot segment': 'uploads/./2026/12/a.jpg',
};

for (const [name, to] of Object.entries(SPELLINGS)) {
	for (const move of [true, false]) {
		test(`#4925 ${move ? 'move' : 'copy'} to ${name} writes and deletes nothing`, async () => {
			const w = world();
			const r = await r2op({ op: 'copy', from: KEY, to, move }, w.state);
			assert.deepEqual([r, [...w.files], w.changes], [{ ok: true, found: true }, [[KEY, 'bytes']], []]);
		});
	}
}

test('#4925 move of a missing file to its own name answers not found', async () => {
	const w = world();
	const r = await r2op({ op: 'copy', from: KEY + '.gone', to: KEY + '.gone', move: true }, w.state);
	assert.deepEqual([r, [...w.files], w.changes], [{ ok: true, found: false }, [[KEY, 'bytes']], []]);
});

test('#4925 control: a move to another name still moves', async () => {
	const w = world();
	const r = await r2op({ op: 'copy', from: KEY, to: KEY + '.moved', move: true }, w.state);
	assert.deepEqual([r.found, [...w.files.keys()]], [true, [KEY + '.moved']]);
});
