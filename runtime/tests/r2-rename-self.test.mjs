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

// #4949: R2 keys are literal, so a '..' part names an object that no uploads URL reaches. PHP and the sweep keep
// '..' as written, so the Worker does not resolve it either: it refuses the op.
const DOTDOT = 'uploads/2026/x/../12/a.jpg';
const REFUSED = { ok: false, error: 'r2 key has a .. part' };

for (const [name, op] of Object.entries({
	'a write': { op: 'put', key: DOTDOT, body: 'eA==' },
	'a rename to it': { op: 'copy', from: KEY, to: DOTDOT, move: true },
	'a rename from it': { op: 'copy', from: DOTDOT, to: KEY + '.moved', move: true },
	'a delete': { op: 'delete', key: DOTDOT },
	'a head': { op: 'head', key: DOTDOT },
	'a listing': { op: 'list', prefix: 'uploads/2026/..' },
	'a release of its name': { op: 'release', key: DOTDOT }, // #4919: the op of a failed upload
})) {
	test(`#4949 ${name} with a .. part is refused and changes nothing`, async () => {
		const w = world();
		const r = await r2op(op, w.state);
		assert.deepEqual([r, [...w.files], w.changes], [REFUSED, [[KEY, 'bytes']], []]);
	});
}

test('#4949 a name that only holds two dots is a name', async () => {
	const w = world();
	const r = await r2op({ op: 'copy', from: KEY, to: 'uploads/2026/12/a..b.jpg', move: true }, w.state);
	assert.deepEqual([r.found, [...w.files.keys()]], [true, ['uploads/2026/12/a..b.jpg']]);
});

test('#4949 a deploy-owned key with a .. part is still refused as deploy-owned', async () => {
	for (const key of ['_build/x/../inputs.json', 'uploads/../_snapshots/s.sql']) {
		const r = await r2op({ op: 'delete', key }, world().state);
		assert.equal(r.error, 'r2 key is deploy-owned', key);
	}
});
