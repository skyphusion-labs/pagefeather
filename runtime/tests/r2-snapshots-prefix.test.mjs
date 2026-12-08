// node --test runtime/tests/r2-snapshots-prefix.test.mjs (#1651).
// _snapshots/ holds the site's own database backups. The Worker (db-snapshot.mjs) and the deploy tool
// (deploy/wfp/snapshot.py, over S3) are the only readers and writers. The R2 op path that site PHP
// drives refuses every op kind on it, in every spelling, and a listing never names it.
// The second half runs the REAL r2opInner source from index.js against a fake bucket.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as guard from '../r2-owned-prefix.mjs';
import { isDeployOwned, isReadGuarded, readKeys, refuseOp, filterListing } from '../r2-owned-prefix.mjs';
import { SNAPSHOT_PREFIX, snapshotKey } from '../db-snapshot.mjs';

const SPELLINGS = [
	'_snapshots/auto/20261208T000000Z.ndjson.gz',
	'/_snapshots/auto/a.gz',
	'//_snapshots//auto/a.gz',
	'./_snapshots/auto/a.gz',
	'uploads/../_snapshots/auto/a.gz',
	'a/b/../../_snapshots/seed-x.txt',
	'../_snapshots/auto/a.gz',
	'_SNAPSHOTS/auto/a.gz',
	'_Snapshots/auto/a.gz',
	'%5Fsnapshots/auto/a.gz',
	'_snapshots%2Fauto%2Fa.gz',
	'%2F_snapshots%2Fauto%2Fa.gz',
	'%255Fsnapshots%252Fauto%252Fa.gz',
	'_snapshots\\auto\\a.gz',
	'uploads/%2e%2e/_snapshots/auto/a.gz',
	'_snapshots',
	'_snapshots/',
	// The key as written: R2 keys are literal, so these are objects under _snapshots/.
	'_snapshots/../x',
	'_snapshots/%2e%2e/x',
];

test('every spelling of a _snapshots key is guarded, read and write', () => {
	for (const k of SPELLINGS) {
		assert.equal(isReadGuarded(k), true, k);
		assert.equal(isDeployOwned(k), true, k);
	}
});

test('normal media keys, near names and _build are not read-guarded', () => {
	for (const k of ['uploads/2026/12/a.jpg', '_snapshotsx/a', 'x_snapshots/a', 'uploads/_snapshots.txt', 'a/_snapshots_x/b', '', 'uploads/..%zz/a', '_build/settings.json', '_snap']) {
		assert.equal(isReadGuarded(k), false, k);
	}
	assert.equal(isDeployOwned('_build/settings.json'), true, '_build stays mutation-guarded');
	assert.equal(isDeployOwned('_snapshotsx/a'), false);
});

test('the guarded prefix is the one the Worker snapshots under', () => {
	assert.ok(snapshotKey(new Date(0)).startsWith(SNAPSHOT_PREFIX));
	assert.equal(isReadGuarded(SNAPSHOT_PREFIX), true);
	assert.equal(isReadGuarded(snapshotKey(new Date(0))), true);
});

test('readKeys names the source of every read', () => {
	assert.deepEqual(readKeys({ op: 'get', key: 'k' }), ['k']);
	assert.deepEqual(readKeys({ op: 'info', key: 'k' }), ['k']);
	assert.deepEqual(readKeys({ op: 'copy', from: 'a', to: 'b' }), ['a']);
	assert.deepEqual(readKeys({ op: 'list', prefix: 'p' }), ['p']);
	assert.deepEqual(readKeys({ op: 'image', src: 's', dest: 'd' }), ['s']);
	assert.deepEqual(readKeys({ op: 'images', jobs: [{ src: 's1', dest: 'd1' }, { src: 's2' }] }), ['s1', 's2']);
	assert.deepEqual(readKeys({ op: 'put', key: 'k' }), []);
});

test('filterListing drops keys and folders at or under _snapshots/ and keeps the rest', () => {
	const out = filterListing({ ok: true, keys: ['a.txt', '_snapshots', '_snapshots/x'], prefixes: ['_snapshots/', '_build/', 'uploads/'], truncated: false });
	assert.deepEqual(out, { ok: true, keys: ['a.txt'], prefixes: ['_build/', 'uploads/'], truncated: false });
});

// The real r2opInner, cut out of index.js, with its collaborators faked.
function loadInner(calls, listing) {
	const src = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
	const a = src.indexOf('async function r2opInner(op) {');
	const b = src.indexOf('\n}\n', a);
	assert.ok(a > 0 && b > a, 'r2opInner found in index.js');
	const obj = (k) => (calls.push(['get', k]), { body: 'x', httpMetadata: {}, size: 0, uploaded: new Date(0), arrayBuffer: async () => new ArrayBuffer(0) });
	const bucket = {
		get: async (k) => obj(k),
		head: async (k) => (calls.push(['head', k]), null),
		put: async (k) => calls.push(['put', k]),
		delete: async (k) => calls.push(['delete', k]),
		list: async (o) => (calls.push(['list', o.prefix]), listing || { objects: [], delimitedPrefixes: [] }),
	};
	const ctx = {
		ENV: { MEDIA: bucket, IMAGES: { info: async (b) => (calls.push(['info']), { format: 'png', width: 1, height: 1, fileSize: 1 }) } },
		undoLog: null,
		sqlDb: null,
		uploadIntentMark: async () => {},
		r2RecordIfNew: async () => {},
		releaseReservedKey: async () => {},
		b64decode: () => new Uint8Array(),
		b64encode: () => '',
		imageJob: async (B, j) => (j.src && (await B.get(j.src)), j.dest && (await B.put(j.dest)), new Uint8Array()),
		refuseOp: guard.refuseOp,
		filterListing: guard.filterListing,
	};
	const names = Object.keys(ctx);
	return new Function(...names, src.slice(a, b + 2) + '\nreturn r2opInner;')(...names.map((n) => ctx[n]));
}

test('r2opInner refuses every op kind on _snapshots/ in every spelling and touches nothing', async () => {
	for (const k of SPELLINGS) {
		const calls = [];
		const inner = loadInner(calls);
		const ops = [
			{ op: 'get', key: k },
			{ op: 'head', key: k },
			{ op: 'info', key: k },
			{ op: 'put', key: k, body: '' },
			{ op: 'delete', key: k },
			{ op: 'reserve', key: k },
			{ op: 'copy', from: k, to: 'uploads/b.jpg' },
			{ op: 'copy', from: k, to: 'uploads/b.jpg', move: true },
			{ op: 'copy', from: 'uploads/a.jpg', to: k },
			{ op: 'image', src: k, dest: 'uploads/b.jpg' },
			{ op: 'image', src: 'uploads/a.jpg', dest: k },
			{ op: 'images', jobs: [{ src: k, dest: 'uploads/b.jpg' }] },
			{ op: 'images', jobs: [{ src: 'uploads/a.jpg', dest: k }] },
			{ op: 'list', prefix: k },
		];
		for (const op of ops) {
			const r = await inner(op);
			assert.equal(r.ok, false, JSON.stringify(op));
			assert.match(r.error, /deploy-owned/, JSON.stringify(op));
		}
		assert.deepEqual(calls, [], k);
	}
});

test('a list whose prefix is under _snapshots/ is refused, and one above it never yields a _snapshots/ key or folder', async () => {
	for (const p of ['_snapshots/', '_snapshots/auto/', '_snapshots/au', '_SNAPSHOTS/', '%5Fsnapshots/']) {
		const calls = [];
		const r = await loadInner(calls)({ op: 'list', prefix: p });
		assert.equal(r.ok, false, p);
		assert.deepEqual(calls, [], p);
	}
	// What the bucket would return for a prefix above the guarded one.
	const listing = { objects: [{ key: '_snapshots' }, { key: '_snapshots/auto/a.gz' }, { key: '_snap.txt' }], delimitedPrefixes: ['_snapshots/', '_snapx/'], truncated: false };
	for (const p of ['', '_', '_snap', '_snapshot']) {
		const r = await loadInner([], listing)({ op: 'list', prefix: p });
		assert.equal(r.ok, true, p);
		assert.deepEqual(r.keys, ['_snap.txt'], p);
		assert.deepEqual(r.prefixes, ['_snapx/'], p);
		assert.equal(r.truncated, false, p);
	}
});

test('r2opInner still serves normal keys and leaves _build/ reads and mutation rules as they were', async () => {
	const calls = [];
	const inner = loadInner(calls);
	assert.deepEqual(await inner({ op: 'put', key: 'uploads/a.jpg', body: '' }), { ok: true });
	assert.equal((await inner({ op: 'get', key: 'uploads/a.jpg' })).found, true);
	assert.equal((await inner({ op: 'copy', from: 'uploads/a.jpg', to: 'uploads/b.jpg' })).found, true);
	assert.equal((await inner({ op: 'get', key: '_build/settings.json' })).found, true);
	assert.equal((await inner({ op: 'head', key: '_build/settings.json' })).found, false);
	assert.equal((await inner({ op: 'list', prefix: 'uploads/' })).ok, true);
	assert.equal((await inner({ op: 'put', key: '_build/settings.json', body: '' })).ok, false);
	assert.equal((await inner({ op: 'delete', key: '_BUILD/settings.json' })).ok, false);
	assert.equal((await inner({ op: 'copy', from: '_build/settings.json', to: 'uploads/c.json' })).found, true);
});

test('the Worker snapshot writer and the op path are separate: the op path source has no snapshot call', () => {
	const src = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
	const a = src.indexOf('async function r2opInner(op) {');
	const body = src.slice(a, src.indexOf('\n}\n', a));
	assert.doesNotMatch(body, /takeSnapshot|SNAPSHOT_PREFIX|dbimport/);
	assert.match(readFileSync(new URL('../db-snapshot.mjs', import.meta.url), 'utf8'), /await media\.put\(key, bytes/);
});

// aiAltOp reads an image from R2 by a key PHP sends, outside r2opInner.
function loadAiAlt(calls) {
	const src = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
	const a = src.indexOf('async function aiAltOp(op) {');
	const b = src.indexOf('\n}\n', a);
	assert.ok(a > 0 && b > a, 'aiAltOp found in index.js');
	const ctx = {
		stats: {},
		ENV: {
			AI: { run: async () => ({ description: 'a red barn' }) },
			MEDIA: { get: async (k) => (calls.push(['get', k]), { arrayBuffer: async () => new ArrayBuffer(4), httpMetadata: {} }) },
		},
		AI_ALT_DEFAULT_MODEL: 'm',
		captionLength: () => 'medium',
		b64encode: () => '',
		isReadGuarded: guard.isReadGuarded,
	};
	const names = Object.keys(ctx);
	return new Function(...names, src.slice(a, b + 2) + '\nreturn aiAltOp;')(...names.map((n) => ctx[n]));
}

test('aiAltOp refuses a _snapshots/ key in every spelling and reads nothing, and still reads a normal key', async () => {
	for (const k of SPELLINGS) {
		const calls = [];
		const r = await loadAiAlt(calls)({ key: k });
		assert.equal(r.ok, false, k);
		assert.match(r.error, /deploy-owned/, k);
		assert.deepEqual(calls, [], k);
	}
	const calls = [];
	await loadAiAlt(calls)({ key: 'uploads/2026/12/a.jpg' });
	assert.deepEqual(calls, [['get', 'uploads/2026/12/a.jpg']]);
});
