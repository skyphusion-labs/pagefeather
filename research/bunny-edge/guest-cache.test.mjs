import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allowGuestResponse, guestCache, guestHeaders, guestRequest, guestResponse } from './guest-cache.mjs';

const url = new URL('https://test.bunny.run/post/');

test('guest page lookup skips credentials, sessions, query strings and non-GET requests', () => {
	assert.equal(guestRequest(new Request(url), url), true);
	for (const headers of [
		{ Cookie: 'woocommerce_items_in_cart=1' }, { Authorization: 'Basic fixture' },
		{ 'X-WP-Nonce': 'fixture' }, { 'Cart-Token': 'fixture' }, { Nonce: 'fixture' },
		{ 'X-Method-Override': 'POST' }, { Range: 'bytes=0-50' }, { 'Cache-Control': 'no-cache' },
	]) assert.equal(guestRequest(new Request(url, { headers }), url), false);
	assert.equal(guestRequest(new Request(url, { method: 'POST' }), url), false);
	const preview = new URL('?preview=1', url);
	assert.equal(guestRequest(new Request(preview), preview), false);
});

test('guest requests with an unrecognized application header bypass the cache', () => {
	assert.equal(guestRequest(new Request(url, { headers: { 'X-Forwarded-Host': 'fixture.example' } }), url), false);
	for (const name of ['referer', 'origin', 'x-original-url', 'x-api-key']) {
		assert.equal(guestRequest(new Request(url, { headers: { [name]: 'fixture' } }), url), false);
	}
	const browser = new Request(url, { headers: {
		Accept: 'text/html', 'Sec-Fetch-Dest': 'document', 'CDN-RequestId': 'fixture', 'X-Forwarded-Proto': 'https',
	} });
	assert.equal(guestRequest(browser, url), true);
	assert.deepEqual(guestHeaders(browser.headers), { accept: 'text/html' });
});

test('guest page storage requires an eligible HTML response from WordPress', () => {
	const headers = new Headers({ 'Content-Type': 'text/html; charset=UTF-8', 'X-Pagefeather-Guest-Cacheable': '1' });
	assert.equal(allowGuestResponse(200, headers, 1024), true);
	assert.equal(allowGuestResponse(404, headers, 1024), false);
	for (const headersToBlock of [
		{ 'Set-Cookie': 'cart=1' }, { 'Cache-Control': 'private, no-store' }, { Vary: 'Cookie' },
		{ 'Content-Type': 'application/json' }, { 'X-Pagefeather-Guest-Cacheable': '0' },
	]) {
		const response = new Headers(headers);
		for (const [name, value] of Object.entries(headersToBlock)) response.set(name, value);
		assert.equal(allowGuestResponse(200, response, 1024), false);
	}
	assert.equal(allowGuestResponse(200, headers, 256 * 1024 + 1), false);
	const hit = guestResponse(new Response('page', { headers }), 'hit');
	assert.equal(hit.headers.get('cache-control'), 'private, no-store');
	assert.equal(hit.headers.has('x-pagefeather-guest-cacheable'), false);
});

test('publishing invalidates shared HTML and prevents an in-flight miss restoring an old page', async () => {
	const values = new Map();
	const config = { origin: url.origin, salt: 'fixture', cacheRelease: 'release-1',
		redis: { endpoint: 'https://test.upstash.io', token: 'fixture' } };
	const redis = async (_url, req) => {
		const [command, key, value, option, ttl] = JSON.parse(req.body);
		if (command === 'GET') return Response.json({ result: values.get(key) ?? null });
		if (option === 'NX' && values.has(key)) return Response.json({ result: null });
		if (option === 'EX') assert.equal(ttl, 30);
		values.set(key, value);
		return Response.json({ result: 'OK' });
	};
	const cache = await guestCache(config, redis);
	const another = await guestCache(config, redis);
	const request = new Request(url);
	const headers = new Headers({ 'Content-Type': 'text/html' });
	const encode = (value) => new TextEncoder().encode(value);
	const cold = await cache.lookup(url, request.headers);
	await cold.store(headers, encode('before'));
	assert.equal(await (await another.lookup(url, request.headers)).response.text(), 'before');
	const namespace = 'pf-edge-' + '1'.repeat(16) + ':' + 'a'.repeat(32);
	const isolated = await guestCache({ ...config, redis: { ...config.redis, namespace } }, redis);
	const miss = await isolated.lookup(url, request.headers);
	assert.equal(miss.response, undefined);
	await miss.store(headers, encode('isolated'));
	const prefix = 'pagefeather:bunny:' + namespace + ':guest';
	assert.ok(values.has(prefix));
	assert.ok([...values.keys()].some(key => key.startsWith(prefix + ':')));
	await another.invalidate();
	assert.equal(await (await isolated.lookup(url, request.headers)).response.text(), 'isolated');
	await cold.store(headers, encode('late old response'));
	for (const instance of [cache, another]) assert.equal((await instance.lookup(url, request.headers)).response, undefined);
});

test('guest variants share 32 slots without returning the wrong page', async () => {
	const values = new Map();
	const config = { origin: url.origin, salt: 'fixture', cacheRelease: 'release-1',
		redis: { endpoint: 'https://test.upstash.io', token: 'fixture' } };
	const redis = async (_url, req) => {
		const [command, key, value] = JSON.parse(req.body);
		if (command === 'GET') return Response.json({ result: values.get(key) ?? null });
		values.set(key, value);
		return Response.json({ result: 'OK' });
	};
	const cache = await guestCache(config, redis);
	const headers = new Headers({ 'Content-Type': 'text/html' });
	const clients = Array.from({ length: 96 }, (_, i) => new Headers({ 'User-Agent': `Guest fixture ${i}` }));
	for (const [i, client] of clients.entries()) {
		if (i === 48) await cache.invalidate();
		const page = await cache.lookup(url, client);
		assert.equal(page.response, undefined);
		assert.equal(await page.store(headers, new TextEncoder().encode(String(i))), true);
	}
	assert.ok(values.size <= 33, `stored ${values.size} Redis keys including the epoch`);
	let hits = 0;
	for (const [i, client] of clients.entries()) {
		const { response } = await cache.lookup(url, client);
		if (response) {
			assert.ok(i >= 48);
			assert.equal(await response.text(), String(i));
			hits++;
		}
	}
	assert.ok(hits > 0);
});
