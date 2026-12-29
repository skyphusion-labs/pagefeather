// node --test runtime/tests/upload-scope.test.mjs
// GET /wp-content/uploads/<path> is served from R2 by serveUpload with no PHP and no login check. A stock install's web
// server refuses the upload folders WooCommerce writes "deny from all" into; this engine must refuse them too, to a
// guest and to anyone else, without reading R2.
import { engineSrc } from './engine-src.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { serveUpload, protectedUploadKey, PROTECTED_UPLOAD_DIRS } from '../upload-scope.mjs';

function fakeEnv() {
	const gets = [];
	return {
		gets,
		MEDIA: {
			async get(key) {
				gets.push(key);
				return { size: 3, httpEtag: '"e"', body: new Blob(['abc']).stream(), writeHttpMetadata(h) { h.set('content-type', 'image/png'); } };
			},
		},
	};
}
async function guestGet(path, method = 'GET') {
	const env = fakeEnv();
	const url = new URL('https://site.example' + path);
	const res = await serveUpload(new Request(url, { method }), env, url);
	return { status: res.status, gets: env.gets };
}

test('a guest GET of a file in a folder WooCommerce protects is refused, and R2 is never read', async () => {
	for (const p of [
		'/wp-content/uploads/woocommerce_uploads/2026/11/paid-download.zip',
		'/wp-content/uploads/woocommerce_uploads/reports/orders.csv',
		'/wp-content/uploads/wc-logs/fatal-errors-2026-11-23.log',
		'/wp-content/uploads/woocommerce_transient_files/2026-11-30/abc',
	]) {
		const r = await guestGet(p);
		assert.equal(r.status, 403, p);
		assert.deepEqual(r.gets, [], p + ': no R2 read');
	}
	assert.equal((await guestGet('/wp-content/uploads/woocommerce_uploads/2026/11/x.png', 'HEAD')).status, 403, 'HEAD too');
});
test('an encoded or doubled spelling of a protected folder is refused too', async () => {
	for (const p of [
		'/wp-content/uploads/woocommerce_uploads%2F2026%2F11%2Fx.png',
		'/wp-content/uploads/%2Fwoocommerce_uploads/x.png',
		'/wp-content/uploads/.%2Fwoocommerce_uploads/x.png',
		'/wp-content/uploads/WooCommerce_Uploads/x.png',
		'/wp-content/uploads/woocommerce%5Fuploads/x.png',
	]) assert.equal((await guestGet(p)).status, 403, p);
});
test('ordinary uploads are still served', async () => {
	for (const p of ['/wp-content/uploads/2026/11/photo.jpg', '/wp-content/uploads/product-feeds/feed.json', '/wp-content/uploads/woocommerce_uploads_public/x.png', '/wp-content/uploads/2026/11/woocommerce_uploads.png']) {
		const r = await guestGet(p);
		assert.equal(r.status, 200, p);
		assert.equal(r.gets.length, 1, p);
	}
});
test('the protected folders are the three WooCommerce denies', () => {
	assert.deepEqual([...PROTECTED_UPLOAD_DIRS].sort(), ['wc-logs', 'woocommerce_transient_files', 'woocommerce_uploads']);
	assert.equal(protectedUploadKey('uploads/woocommerce_uploads/a'), true);
	assert.equal(protectedUploadKey('uploads/2026/11/a'), false);
});
test('index.js serves uploads through this module, and nowhere else reads an uploads key for the web', () => {
	const src = engineSrc();
	assert.ok(src.includes("import { serveUpload } from './upload-scope.mjs';"));
	assert.ok(!src.includes('async function serveUpload('), 'no second copy left in index.js');
});

// #4968: only a range R2 cannot serve is 416. R2 ends that error message with (10039)
// (developers.cloudflare.com/r2/api/error-codes/); any other read error is a server error.
const CUSTOMER = 'quarterly-salaries.pdf';
async function failedGet(message, headers = {}, method = 'GET') {
	const url = new URL('https://x.example/wp-content/uploads/2026/11/' + CUSTOMER);
	const lines = [];
	const log = console.log;
	console.log = (line) => lines.push(String(line));
	try {
		const res = await serveUpload(new Request(url, { method, headers }), { MEDIA: { get() { throw new Error(message); } } }, url);
		return { res, lines };
	} finally {
		console.log = log;
	}
}
const UNSATISFIABLE = 'get: The requested range is not satisfiable (10039)';

test('#4968: a range R2 cannot serve is 416, with no log line', async () => {
	const { res, lines } = await failedGet(UNSATISFIABLE, { range: 'bytes=900-' });
	assert.equal(res.status, 416);
	assert.deepEqual(lines, []);
});
for (const [what, message, headers, method] of [
	['a storage error with no Range header', 'get: The specified bucket does not exist. (10006)', {}, 'GET'],
	['a storage error on a request that has a Range header', 'get: We encountered an internal error. Please try again. (10001)', { range: 'bytes=0-1' }, 'GET'],
	['a storage error on HEAD', 'Network connection lost.', {}, 'HEAD'],
	['the range code on a request with no Range header', UNSATISFIABLE, {}, 'GET'],
]) {
	test(`#4968: ${what} is 503, not cached, and logged once`, async () => {
		const { res, lines } = await failedGet(message, headers, method);
		assert.equal(res.status, 503);
		assert.equal(res.headers.get('cache-control'), 'no-store');
		assert.equal(lines.length, 1);
		assert.deepEqual(JSON.parse(lines[0]), { '@event': 'upload-read-failed', m: 'upload-read-failed', error: message });
	});
}
test('#4968: the log line holds no file name and is cut to 200 characters', async () => {
	const { lines } = await failedGet(`get: uploads/2026/11/${CUSTOMER} and "${CUSTOMER}" and ${CUSTOMER} failed ` + 'x'.repeat(400));
	const { error } = JSON.parse(lines[0]);
	assert.doesNotMatch(error, /salaries/);
	assert.match(error, /^get: \? and /);
	assert.equal(error.length, 200);
});
test('#4968: the Deno media store ends a range it cannot serve the same way', async () => {
	const { DatabaseSync } = await import('node:sqlite');
	const { sqliteMedia } = await import('../deno/media.mjs');
	const media = sqliteMedia(new DatabaseSync(':memory:'));
	media.put('uploads/2026/11/a.txt', new TextEncoder().encode('hello'));
	const url = new URL('https://x.example/wp-content/uploads/2026/11/a.txt');
	const res = await serveUpload(new Request(url, { headers: { range: 'bytes=900-' } }), { MEDIA: media }, url);
	assert.equal(res.status, 416);
});
