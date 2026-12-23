import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from './conformance-assets.mjs';

test('the Azion archive streams all chunks in order without passing request headers', async () => {
	// Node has no Workers FixedLengthStream. Model its byte-count contract.
	globalThis.FixedLengthStream = class extends TransformStream {
		constructor(size) {
			super({
				transform(chunk, controller) {
					size -= chunk.byteLength;
					if (size < 0) throw new Error('long archive');
					controller.enqueue(chunk);
				},
				flush() {
					if (size) throw new Error('short archive');
				},
			});
		}
	};
	const calls = [];
	const env = {
		PARTS: '3', ARCHIVE_BYTES: '3',
		ASSETS: {
			async fetch(url) {
				assert.equal(typeof url, 'string');
				calls.push(url);
				return new Response(Uint8Array.of(calls.length));
			},
		},
	};
	const base = 'https://fixture.example.workers.dev';
	const reply = await worker.fetch(new Request(base + '/wordpress.zip', { headers: { range: 'bytes=0-1' } }), env);
	assert.equal(reply.status, 200);
	assert.equal(reply.headers.get('cache-control'), 'no-transform');
	assert.deepEqual([...new Uint8Array(await reply.arrayBuffer())], [1, 2, 3]);
	assert.deepEqual(calls, [0, 1, 2].map(i => base + '/part-' + i + '.bin'));
	assert.equal((await worker.fetch(new Request(base + '/part-1.bin'), env)).status, 404);
	assert.equal((await worker.fetch(new Request(base + '/wordpress.zip', { method: 'POST' }), env)).status, 404);
	for (const bytes of ['', 'garbage', '0', '-1', '1.5', '83886081']) {
		const bad = await worker.fetch(new Request(base + '/wordpress.zip'), { ...env, ARCHIVE_BYTES: bytes });
		assert.equal(bad.status, 500);
	}
	for (const [bytes, error] of [['4', /short archive/], ['2', /long archive/]]) {
		const bad = await worker.fetch(new Request(base + '/wordpress.zip'), { ...env, ARCHIVE_BYTES: bytes });
		await assert.rejects(bad.arrayBuffer(), error);
	}
	env.ASSETS.fetch = async () => new Response('missing', { status: 404 });
	assert.equal((await worker.fetch(new Request(base + '/wordpress.zip'), env)).status, 502);
});
