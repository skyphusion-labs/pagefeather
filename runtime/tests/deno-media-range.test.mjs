// node --test runtime/tests/deno-media-range.test.mjs
// #4969: the Deno media store answers a Range header as R2 does. R2 reads the whole object for a header that is malformed
// or names several ranges (developers.cloudflare.com/r2/api/workers/workers-api-reference/#ranged-reads).
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { sqliteMedia } from '../deno/media.mjs';
import { serveUpload } from '../upload-scope.mjs';

async function upload(range, body = 'hello') {
	const media = sqliteMedia(new DatabaseSync(':memory:'));
	media.put('uploads/2026/11/a.txt', new TextEncoder().encode(body));
	const url = new URL('https://x.example/wp-content/uploads/2026/11/a.txt');
	const res = await serveUpload(new Request(url, { headers: { range } }), { MEDIA: media }, url);
	return { status: res.status, contentRange: res.headers.get('content-range'), body: await res.text() };
}

for (const [what, range] of [
	['a list of ranges', 'bytes=0-1,3-4'],
	['another unit', 'items=0-1'],
	['bad text', 'nonsense'],
	['no numbers', 'bytes=-'],
	['letters', 'bytes=a-b'],
	['an end before the start', 'bytes=3-1'],
	['a trailing comma', 'bytes=0-1,'],
]) {
	test(`#4969: ${what} gets the whole file`, async () => {
		assert.deepEqual(await upload(range), { status: 200, contentRange: null, body: 'hello' });
	});
}
test('#4969: a list of ranges on an empty file gets the whole file', async () => {
	assert.deepEqual(await upload('bytes=0-1,3-4', ''), { status: 200, contentRange: null, body: '' });
});
test('#4969: one range that can be read is still served', async () => {
	assert.deepEqual(await upload('bytes=1-2'), { status: 206, contentRange: 'bytes 1-2/5', body: 'el' });
	assert.deepEqual(await upload('bytes=-2'), { status: 206, contentRange: 'bytes 3-4/5', body: 'lo' });
});
for (const [range, body] of [['bytes=900-', 'hello'], ['bytes=-0', 'hello'], ['bytes=0-', '']]) {
	test(`#4969: ${range} on a file of ${body.length} bytes is still 416`, async () => {
		assert.equal((await upload(range, body)).status, 416);
	});
}

// #4969: on Node 22.24.0 (the CI version) node:sqlite binds some empty arrays, TextEncoder's among them, as NULL.
for (const [what, bytes] of [['a TextEncoder array', new TextEncoder().encode('')], ['a new array', new Uint8Array(0)]]) {
	test(`#4969: a file of 0 bytes from ${what} is stored and read back`, async () => {
		const media = sqliteMedia(new DatabaseSync(':memory:'));
		media.put('uploads/empty.txt', bytes);
		assert.equal(media.head('uploads/empty.txt').size, 0);
		const object = media.get('uploads/empty.txt');
		assert.equal(object.size, 0);
		assert.deepEqual(object.body, new Uint8Array(0));
		assert.equal((await object.arrayBuffer()).byteLength, 0);
	});
}
test('#4969: a put with no body is refused and stores nothing', () => {
	const media = sqliteMedia(new DatabaseSync(':memory:'));
	for (const none of [null, undefined]) assert.throws(() => media.put('uploads/none.txt', none));
	assert.equal(media.head('uploads/none.txt'), null);
});
