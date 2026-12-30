// #5018: a b-dosql site at a storage limit. The platform refuses the commit and resets the object, and stub.fetch() throws one
// of two texts (measured 2026-12-30, the live check on pull request 4929). No SQL statement fails, so only the front Worker
// can see it. The texts below are the platform's, exactly.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toPhpObject } from '../index/object-transport.mjs';
import { classifyObjectError, fetchWithMemoryRetry, isResetKind } from '../object-error.mjs';
import { askPurgeAfterAnswer } from '../purge-after-php.mjs';
import { writeLossResponse, rolledBackResponse, lossKindOf, failedStatements } from '../write-loss.mjs';

const OBJECT_FULL = 'Exceeded the maximum database size.';
const ACCOUNT_FULL = 'Exceeded allowed bytes stored in Durable Objects free tier. Only writes shrinking your database size are allowed.';
const TEXTS = [OBJECT_FULL, ACCOUNT_FULL];

/**
 * One request through the front Worker. The object throws `text` for the request. `probe` is what /_frame does: a frame (or
 * null) as the answer, or 'fails' to throw the same text.
 */
async function ask({ text, method = 'GET', query = '', headers = {}, probe = null, frames = 'on' }) {
	let sends = 0;
	let probes = 0;
	const env = {
		DB_IN_DO: 'on',
		OBJECT_CALL_DEADLINE_S: 'off',
		REQUEST_FRAMES: frames,
		PHP_RUNTIME: {
			idFromName: (name) => name,
			get: () => ({
				async fetch(req) {
					if (new URL(req.url).pathname === '/_frame') {
						probes++;
						if (probe === 'fails') throw new Error(text);
						return Response.json({ frame: probe });
					}
					sends++;
					throw new Error(text);
				},
			}),
		},
	};
	const req = new Request('https://site.example/wp-json/wp/v2/posts/1' + query, { method, headers });
	const lines = [];
	const log = console.log;
	console.log = (line) => lines.push(JSON.parse(line));
	try {
		const res = await toPhpObject({ siteOrigin: () => 'https://site.example', memIdOf: async () => ({}) }, req, env, new URL(req.url));
		return { res, body: await res.text(), sends, probes, lines };
	} finally {
		console.log = log;
	}
}

function assertFull503({ res, body, sends, lines }, what) {
	assert.equal(sends, 1, what + ': sent once, no retry');
	assert.equal(res.status, 503, what);
	assert.equal(res.headers.get('retry-after'), null, what);
	assert.equal(res.headers.get('cache-control'), 'no-store', what);
	assert.equal(res.headers.get('x-platform-error'), 'storage-full', what);
	assert.equal(res.headers.get('x-isolate-reset'), null, what);
	assert.equal(res.headers.get('x-isolate-retry'), null, what);
	assert.equal(res.headers.get('x-overloaded'), null, what);
	assert.equal(res.headers.get('x-write-loss'), null, what);
	assert.match(body, /storage of the site is full/i, what);
	assert.doesNotMatch(body, /try again|few seconds/i, what);
	assert.equal(lines.filter((l) => l.m === 'storage-full' && l.kind === 'storage-full').length, 1, what + ': one log line names the kind');
}

function assertWriteLoss({ res, body, sends, lines }, state, what) {
	assert.match(body, /storage of the site is full/i, what + ': a closed site must name the cause');
	assert.doesNotMatch(body, /few seconds/i, what);
	assert.equal(sends, 1, what + ': sent once, no retry');
	assert.equal(res.status, 500, what);
	assert.equal(res.headers.get('x-write-loss'), state, what);
	assert.equal(res.headers.get('retry-after'), null, what);
	assert.equal(res.headers.get('x-platform-error'), 'storage-full', what);
	assert.equal(res.headers.get('x-isolate-reset'), null, what);
	assert.equal(lines.filter((l) => l.m === 'storage-full' && l.kind === 'storage-full').length, 1, what + ': one log line names the kind');
	assert.equal(lines.find((l) => l.m === 'write-loss')?.kind, 'storage-full', what);
}

test('#5018: both platform texts are the kind storage-full, which is not a kind to retry', async () => {
	for (const text of TEXTS) {
		assert.equal(classifyObjectError(new Error(text)), 'storage-full', text);
		assert.equal(classifyObjectError(Object.assign(new Error(text), { overloaded: true })), 'storage-full', text);
		assert.equal(isResetKind('storage-full'), false);
		for (const method of ['GET', 'HEAD', 'OPTIONS', 'POST']) {
			let sends = 0;
			const res = await fetchWithMemoryRetry(async () => { sends++; throw new Error(text); }, new Request('https://site.example/', { method }));
			assert.equal(res.kind, 'storage-full', method);
			assert.equal(sends, 1, method + ': no retry');
		}
	}
});

test('#5018: a read that wrote nothing gets a 503 that says the storage is full, with no retry advice', async () => {
	for (const text of TEXTS) {
		for (const method of ['GET', 'HEAD', 'OPTIONS']) {
			const r = await ask({ text, method });
			// A HEAD answer has no body on the wire; this is the Response the Worker builds.
			assertFull503(r, method + ' ' + text);
		}
		assertFull503(await ask({ text, frames: 'off' }), 'frames off ' + text);
		assertFull503(await ask({ text, probe: { state: 'rolled-back', points: 0, undone: 3 } }), 'proven rolled back ' + text);
	}
});

test('#5018: a POST takes the write-loss path: unknown without proof, rolled-back with it', async () => {
	for (const text of TEXTS) {
		assertWriteLoss(await ask({ text, method: 'POST', probe: null }), 'unknown', 'no frame ' + text);
		assertWriteLoss(await ask({ text, method: 'POST', probe: { state: 'open', points: 2 } }), 'unknown', 'open frame ' + text);
		assertWriteLoss(await ask({ text, method: 'POST', probe: { state: 'rolled-back', points: 1, undone: 2 } }), 'unknown', 'a commit point is kept ' + text);
		assertWriteLoss(await ask({ text, method: 'POST', frames: 'off' }), 'unknown', 'frames off ' + text);
		assertWriteLoss(await ask({ text, method: 'POST', probe: { state: 'rolled-back', points: 0, undone: 4 } }), 'rolled-back', 'proven ' + text);
	}
});

test('#5018: a GET that can write, or did write, takes the write-loss path', async () => {
	for (const text of TEXTS) {
		assertWriteLoss(await ask({ text, query: '?_method=DELETE' }), 'unknown', 'query override ' + text);
		assertWriteLoss(await ask({ text, headers: { 'x-http-method-override': 'DELETE' } }), 'unknown', 'header override ' + text);
		assertWriteLoss(await ask({ text, probe: { state: 'open', points: 0 } }), 'unknown', 'a GET with an open frame ' + text);
	}
});

test('#5018: a frame probe that fails with the same text ends in unknown, never in a thrown error', async () => {
	for (const text of TEXTS) {
		for (const method of ['GET', 'POST']) {
			const r = await ask({ text, method, probe: 'fails' });
			assert.ok(r.probes >= 1, 'the probe was asked');
			assertWriteLoss(r, 'unknown', method + ' ' + text);
		}
	}
});

test('#5018: the write-loss answers carry the kind from the object to the front', () => {
	for (const answer of [writeLossResponse('unknown', false, 'storage-full'), rolledBackResponse(true, 'storage-full', 1)]) {
		const headers = new Headers(answer.headers);
		assert.equal(headers.get('x-platform-error'), 'storage-full');
		assert.equal(headers.get('x-isolate-reset'), null);
		assert.equal(lossKindOf(headers), 'storage-full');
	}
	assert.equal(lossKindOf(new Headers({ 'x-platform-error': 'internal' })), 'internal');
	assert.equal(failedStatements([{ sql: 'INSERT INTO t VALUES (1)', error: OBJECT_FULL }])[0].c, 'storage-full');
});

test('#5018: a purge ask that dies on a full storage is a platform reset: the runtime is dropped and the ask is logged', async () => {
	for (const text of TEXTS) {
		const lines = [];
		const got = await askPurgeAfterAnswer({ requestPurge: async () => { throw new Error(text); } }, '/x', (o) => lines.push(o));
		assert.equal(got.resetKind, 'storage-full');
		assert.equal(typeof got.retry, 'function');
		assert.equal(lines[0].kind, 'storage-full');
	}
});
