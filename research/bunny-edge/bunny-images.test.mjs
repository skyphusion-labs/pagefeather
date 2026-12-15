import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { createBunnyImages, optimizerPasses } from './bunny-images.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==', 'base64');
const origin = 'https://test.b-cdn.net';
const tokenKey = 'test-only-bunny-signing-key';
const job = { src: 'uploads/2026/12/source.png', dest: 'uploads/2026/12/source-1x1.png', sourceFormat: 'image/png',
	format: 'image/png', width: 1, height: 1, ops: [{ trim: { left: 0, top: 0, width: 1, height: 1 } }] };

test('Optimizer stages a private source and writes only a valid transformed result', async () => {
	const operations = [];
	let staged;
	const source = () => ({ size: png.length, body: new Response(png).body });
	const staging = {
		async put(key, bytes) { staged = key; operations.push('stage'); assert.deepEqual(Buffer.from(bytes), png); },
		async delete(key) { assert.equal(key, staged); operations.push('cleanup'); },
	};
	const media = {
		async get(key) { assert.equal(key, job.src); return source(); },
		async put(key, bytes, options) {
			assert.equal(key, job.dest);
			assert.deepEqual(Buffer.from(bytes), png);
			assert.equal(options.httpMetadata.contentType, 'image/png');
			operations.push('save');
		},
	};
	const fetcher = async (url, options) => {
		assert.equal(url.origin, origin);
		assert.equal(options.redirect, 'error');
		if (!url.searchParams.has('token')) return new Response(null, { status: 403 });
		assert.equal(url.pathname, '/' + staged);
		const { searchParams } = url;
		const signed = searchParams.get('token');
		const expires = searchParams.get('expires');
		const payload = url.pathname + expires + 'crop=1,1,0,0&format=png';
		assert.equal(signed, 'HS256-' + createHmac('sha256', tokenKey).update(payload).digest('base64url'));
		operations.push('transform');
		return new Response(png, { headers: { 'content-type': 'image/png' } });
	};
	const transform = createBunnyImages(origin, tokenKey, staging, media, fetcher);
	assert.deepEqual(await transform(job), { ok: true, size: png.length });
	assert.deepEqual(operations, ['stage', 'transform', 'cleanup', 'save']);
	await assert.rejects(transform({ ...job, width: 2 }), /unexpected image dimensions/);
	assert.deepEqual(operations.slice(4), ['stage', 'transform', 'cleanup']);
	await assert.rejects(transform({ ...job, src: 'uploads/woocommerce_uploads/sample.png' }), /Invalid Bunny image job/);
});

test('Optimizer verifies token protection before staging and respects WordPress transform order', async () => {
	const storage = {
		async put() { assert.fail('staging must require tokens'); },
		async get() { assert.fail('source must stay private'); },
	};
	const transform = createBunnyImages(origin, tokenKey, storage, storage,
		async () => new Response(null, { status: 404 }));
	await assert.rejects(transform(job), /must require access tokens/);
	const passes = optimizerPasses([{ rotate: 90 },
		{ trim: { left: 0, top: 0, width: 24, height: 32 } }, { fit: 'squeeze', width: 12, height: 16 }, { flip: 'h' }]);
	assert.deepEqual(passes.map((params) => Object.fromEntries(params)), [
		{ rotate: '90' }, { crop: '24,32,0,0', width: '12', height: '16', flop: 'true' },
	]);
});
