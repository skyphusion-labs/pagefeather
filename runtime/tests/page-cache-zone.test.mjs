// #5069: cdn-cache-control for a zone cache (deploy/zone). Only on an answer the Worker stores, only when
// PAGE_CACHE_ZONE_TTL is set, and a plugin's own header never goes out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pageCacheHeaders } from '../index/page-cache.mjs';
import { zoneTtl } from '../page-cache-ttl.mjs';

function run({ env = {}, status = 200, php = {}, cookie, failed = 0 } = {}) {
	const req = new Request('https://shop.example/hello-world/', cookie ? { headers: { cookie } } : {});
	// The Worker copies PHP's headers to the answer before pageCacheHeaders; a plugin set its own zone header.
	const out = new Headers({ 'cdn-cache-control': 'max-age=31536000' });
	if (php['cache-control']) out.set('cache-control', php['cache-control']);
	pageCacheHeaders(req, new URL(req.url), { httpStatusCode: status, headers: php }, out, env, failed);
	return out.get('cdn-cache-control');
}
const ON = { PAGE_CACHE_ZONE_TTL: '3600' };
const PRODUCT = { 'x-pf-page': ['product'] };

test('off by default: no cdn-cache-control, a plugin header included', () => {
	assert.equal(run(), null);
});

test('on: a stored 200, 301 and 404 get the zone life', () => {
	for (const status of [200, 301, 404]) assert.equal(run({ env: ON, status }), 'max-age=3600', String(status));
});

test('an answer the Worker does not store has no cdn-cache-control', () => {
	const no = {
		'no-store': { php: { 'cache-control': 'no-store' } },
		private: { php: { 'cache-control': 'private' } },
		'set cookie': { php: { 'set-cookie': ['a=1'] } },
		'logged in': { cookie: 'wordpress_logged_in_x=1' },
		'failed statement': { failed: 1 },
		'status 500': { status: 500 },
		'Worker page cache off': { env: { ...ON, PAGE_CACHE_TTL: '0' } },
	};
	for (const [name, c] of Object.entries(no)) assert.equal(run({ env: ON, ...c }), null, name);
});

test('a product page gets the smaller of the zone life and PAGE_CACHE_PRODUCT_TTL', () => {
	const env = { PAGE_CACHE_ZONE_TTL: '31536000', PAGE_CACHE_PRODUCT_TTL: '30' };
	assert.equal(run({ env, php: PRODUCT }), 'max-age=30');
	assert.equal(run({ env }), 'max-age=31536000', 'another page keeps the zone life');
	assert.equal(run({ env: { ...env, PAGE_CACHE_ZONE_TTL: '10' }, php: PRODUCT }), 'max-age=10');
});

test('PAGE_CACHE_ZONE_TTL: whole seconds from 1 to 31536000, anything else is off', () => {
	assert.equal(zoneTtl({ PAGE_CACHE_ZONE_TTL: '1' }), 1);
	assert.equal(zoneTtl({ PAGE_CACHE_ZONE_TTL: '31536000' }), 31536000);
	const lines = [];
	const log = console.log;
	console.log = (l) => lines.push(l);
	try {
		for (const v of ['0', '31536001', '-1', '1.5', '007', '60s', ' 60', 'abc', 60]) assert.equal(zoneTtl({ PAGE_CACHE_ZONE_TTL: v }), null, String(v));
		assert.equal(zoneTtl({}), null);
		assert.equal(zoneTtl({ PAGE_CACHE_ZONE_TTL: '' }), null);
	} finally {
		console.log = log;
	}
	assert.equal(lines.length, 1, 'one log line for all the bad values');
});
