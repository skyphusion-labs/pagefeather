import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allowGuestResponse, guestCache, guestRequest, guestResponse } from './guest-cache.mjs';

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
	await another.invalidate();
	await cold.store(headers, encode('late old response'));
	for (const instance of [cache, another]) assert.equal((await instance.lookup(url, request.headers)).response, undefined);
});
