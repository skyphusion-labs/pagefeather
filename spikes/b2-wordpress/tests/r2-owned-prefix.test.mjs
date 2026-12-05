// node --test spikes/b2-wordpress/tests/r2-owned-prefix.test.mjs (#1729).
// The deploy tool owns _build/ (settings.json, inputs.json). The Worker R2 op path refuses every
// mutation under it. The second half runs the REAL r2opInner source from index.js against a fake bucket.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizeKey, isDeployOwned, mutatedKeys, refuseOp } from '../r2-owned-prefix.mjs';
import * as guard from '../r2-owned-prefix.mjs';

const SPELLINGS = [
	'_build/settings.json',
	'/_build/settings.json',
	'//_build//settings.json',
	'./_build/settings.json',
	'uploads/../_build/settings.json',
	'a/b/../../_build/inputs.json',
	'../_build/settings.json',
	'_BUILD/settings.json',
	'%5Fbuild/settings.json',
	'_build%2Fsettings.json',
	'%2F_build%2Fsettings.json',
	'%255Fbuild%252Fsettings.json',
	'_build\\settings.json',
	'uploads/%2e%2e/_build/settings.json',
	'_build',
];

test('every spelling of a _build key is deploy-owned', () => {
	for (const k of SPELLINGS) assert.equal(isDeployOwned(k), true, k);
});

test('normal media keys are not deploy-owned', () => {
	for (const k of ['uploads/2026/12/a.jpg', '_buildings/a.jpg', 'x_build/a', 'uploads/_build.txt', 'a/_build_x/b', '', 'uploads/..%zz/a']) {
		assert.equal(isDeployOwned(k), false, k);
	}
	assert.equal(normalizeKey(null), '');
});

test('mutatedKeys: reads change nothing, a move changes both ends', () => {
	assert.deepEqual(mutatedKeys({ op: 'get', key: '_build/settings.json' }), []);
	assert.deepEqual(mutatedKeys({ op: 'copy', from: '_build/settings.json', to: 'uploads/a' }), ['uploads/a']);
	assert.deepEqual(mutatedKeys({ op: 'copy', from: 'uploads/a', to: 'uploads/b', move: true }), ['uploads/b', 'uploads/a']);
});

// The real r2opInner, cut out of index.js, with its collaborators faked.
function loadInner(calls) {
	const src = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
	const a = src.indexOf('async function r2opInner(op) {');
	const b = src.indexOf('\n}\n', a);
	assert.ok(a > 0 && b > a, 'r2opInner found in index.js');
	const bucket = {
		get: async (k) => (calls.push(['get', k]), { body: 'x', httpMetadata: {}, size: 0, uploaded: new Date(0), arrayBuffer: async () => new ArrayBuffer(0) }),
		head: async (k) => (calls.push(['head', k]), null),
		put: async (k) => (calls.push(['put', k])),
		delete: async (k) => (calls.push(['delete', k])),
		list: async () => ({ objects: [], delimitedPrefixes: [] }),
	};
	const body = src.slice(a, b + 2);
	const ctx = {
		ENV: { MEDIA: bucket },
		undoLog: null,
		sqlDb: null,
		uploadIntentMark: async () => {},
		r2RecordIfNew: async () => {},
		releaseReservedKey: async () => {},
		b64decode: () => new Uint8Array(),
		b64encode: () => '',
		imageJob: async (B, j) => (j.dest && (await B.put(j.dest)), new Uint8Array()),
		refuseOp: guard.refuseOp,
	};
	const names = Object.keys(ctx);
	const mk = new Function(...names, body + '\nreturn r2opInner;');
	return mk(...names.map((n) => ctx[n]));
}

const mutations = (calls) => calls.filter((c) => c[0] === 'put' || c[0] === 'delete');

test('r2opInner refuses put, copy and delete under _build/ and writes nothing', async () => {
	for (const k of SPELLINGS) {
		const calls = [];
		const inner = loadInner(calls);
		const ops = [
			{ op: 'put', key: k, body: '' },
			{ op: 'copy', from: 'uploads/a.jpg', to: k },
			{ op: 'copy', from: k, to: 'uploads/b.jpg', move: true },
			{ op: 'delete', key: k },
			{ op: 'reserve', key: k },
			{ op: 'image', src: 'uploads/a.jpg', dest: k },
			{ op: 'images', jobs: [{ src: 'uploads/a.jpg', dest: k }] },
		];
		for (const op of ops) {
			const r = await inner(op);
			assert.equal(r.ok, false, JSON.stringify(op));
			assert.match(r.error, /deploy-owned/, JSON.stringify(op));
		}
		assert.deepEqual(mutations(calls), [], k);
	}
});

test('r2opInner still serves a normal media key, and reads under _build/', async () => {
	const calls = [];
	const inner = loadInner(calls);
	assert.deepEqual(await inner({ op: 'put', key: 'uploads/2026/12/a.jpg', body: '' }), { ok: true });
	assert.equal((await inner({ op: 'copy', from: 'uploads/a.jpg', to: 'uploads/b.jpg', move: true })).found, true);
	assert.deepEqual(await inner({ op: 'delete', key: 'uploads/a.jpg' }), { ok: true });
	assert.deepEqual(mutations(calls).map((c) => c.join(' ')), ['put uploads/2026/12/a.jpg', 'put uploads/b.jpg', 'delete uploads/a.jpg', 'delete uploads/a.jpg']);
	assert.equal((await inner({ op: 'head', key: '_build/settings.json' })).found, false);
	assert.equal((await inner({ op: 'get', key: '_build/settings.json' })).found, true);
	assert.equal((await inner({ op: 'copy', from: '_build/settings.json', to: 'uploads/c.json' })).found, true);
});

test('refuseOp is null for an unknown op and for no op', () => {
	assert.equal(refuseOp({ op: 'nope', key: '_build/x' }), null);
	assert.equal(refuseOp(undefined), null);
});
