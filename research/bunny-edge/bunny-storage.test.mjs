import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBunnyStorage, serveBunnyUpload } from './bunny-storage.mjs';

const endpoint = 'https://ny.storage.bunnycdn.com/test-media/';
const accessKey = 'test-zone-key';

test('uploads and fonts share an encoded, authenticated storage namespace', async () => {
	const calls = [];
	const bytes = Uint8Array.of(119, 79, 70, 50);
	const bucket = createBunnyStorage(endpoint, accessKey, async (url, options) => {
		calls.push({ url: String(url), ...options });
		return new Response(null, { status: 201 });
	});
	await bucket.put('uploads/fonts/a #.woff2', bytes, { httpMetadata: { contentType: 'font/woff2' } });
	assert.equal(calls[0].url, endpoint + 'uploads/fonts/a%20%23.woff2');
	assert.equal(calls[0].headers.get('AccessKey'), accessKey);
	assert.equal(calls[0].headers.get('Content-Type'), 'font/woff2');
	assert.deepEqual(calls[0].body, bytes);
	assert.equal(calls[0].redirect, 'error');
	for (const key of ['uploads/../assets/test', 'uploads//test', 'uploads/sub\\test', 'uploads/', '_snapshots/file', 'staging/file']) {
		await assert.rejects(bucket.delete(key), /storage key/);
	}
	assert.equal(calls.length, 1);
});

test('the public Bunny route refuses aliases of reserved WooCommerce folders before reading storage', async () => {
	const seen = [];
	const storage = { get: async (key) => { seen.push(key); return null; } };
	for (const folder of ['woocommerce_uploads', 'WooCommerce_Uploads . ', 'wc-logs.', 'ｗｃ-ｌｏｇｓ', 'woocommerce_transient_files　']) {
		const request = new Request('https://test.bunny.run/wp-content/uploads/' + encodeURIComponent(folder) + '/sample');
		assert.equal((await serveBunnyUpload(request, storage, new URL(request.url))).status, 403);
	}
	assert.deepEqual(seen, []);
	const request = new Request('https://test.bunny.run/wp-content/uploads/fonts/%EF%BC%A1.woff2');
	assert.equal((await serveBunnyUpload(request, storage, new URL(request.url))).status, 404);
	assert.deepEqual(seen, ['uploads/fonts/Ａ.woff2']);
});

test('storage range metadata supports stat, browser range responses and validation', async () => {
	const ranges = [];
	const bucket = createBunnyStorage(endpoint, accessKey, async (_url, { headers }) => {
		ranges.push(headers.get('Range'));
		if (headers.get('If-None-Match') === '"font"') {
			return new Response(null, { status: 304, headers: { ETag: '"font"' } });
		}
		return new Response('f', { status: 206, headers: {
			'Content-Range': 'bytes 0-0/450', 'Content-Length': '1', 'Content-Type': 'font/woff2',
			'Last-Modified': 'Sun, 13 Dec 2026 09:43:44 GMT', ETag: '"font"',
		} });
	});
	assert.equal((await bucket.head('uploads/fonts/a.woff2')).size, 450);
	const result = await bucket.get('uploads/fonts/a.woff2', { range: { offset: 0, length: 1 } });
	assert.deepEqual(result.range, { offset: 0, length: 1 });
	assert.deepEqual(new Uint8Array(await result.arrayBuffer()), Uint8Array.of(102));
	const cached = await bucket.get('uploads/fonts/a.woff2', { onlyIf: new Headers({ 'If-None-Match': '"font"' }) });
	assert.equal(cached.httpEtag, '"font"');
	assert.equal(cached.body, undefined);
	assert.deepEqual(ranges, ['bytes=0-0', 'bytes=0-0', null]);
});

test('lists immediate children with truthful truncation and deletes individual files', async () => {
	const calls = [];
	const bucket = createBunnyStorage(endpoint, accessKey, async (url, { method }) => {
		calls.push([method, String(url)]);
		if (method === 'DELETE') return new Response(null, { status: 404 });
		return Response.json([
			{ ObjectName: 'fonts', IsDirectory: true },
			{ ObjectName: 'image.png', IsDirectory: false },
		]);
	});
	assert.deepEqual(await bucket.list({ prefix: 'uploads/', delimiter: '/', limit: 1 }), {
		objects: [], delimitedPrefixes: ['uploads/fonts/'], truncated: true,
	});
	await bucket.delete('uploads/image.png');
	assert.deepEqual(calls, [['GET', endpoint + 'uploads/'], ['DELETE', endpoint + 'uploads/image.png']]);
});
