import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import worker, { WooLedger } from './woo-sink.mjs';

function fixture() {
	const stores = new Map();
	const env = {
		WOO_KEY: randomBytes(32).toString('hex'),
		LEDGER: {
			idFromName: name => name,
			get(name) {
				if (!stores.has(name)) stores.set(name, new DatabaseSync(':memory:'));
				// A new instance on every request, backing store shared only within a run.
				const sql = { exec: (query, ...args) => stores.get(name).prepare(query).all(...args) };
				return new WooLedger({ storage: { sql } });
			}
		}
	};
	return (path = '', method = 'GET', key = env.WOO_KEY, run = '0123456789abcdef') =>
		worker.fetch(new Request('https://sink.example/v1/' + run + path, {
			method, headers: { 'X-PF-Woo-Key': key }
		}), env);
}

test('isolated append-only ledger keeps duplicates, even after restart', async () => {
	const call = fixture();
	const requests = Array.from({ length: 20 }, () => call('/payment/1/3', 'POST'));
	for (const r of await Promise.all(requests)) assert.equal(r.status, 204);
	const snapshot = await call();
	assert.equal(snapshot.headers.get('cache-control'), 'no-store');
	assert.deepEqual(await snapshot.json(), Array(20).fill({ kind: 'payment', intent: 1, order: 3 }));
	assert.deepEqual(await (await call('', 'GET', undefined, 'fedcba9876543210')).json(), []);
});

test('only the intended reservation accepts GET, all methods need the key', async () => {
	const call = fixture();
	for (const path of ['', '/reserve-get/2/4']) assert.equal((await call(path, 'GET', 'bad')).status, 403);
	assert.equal((await call('/payment/1/2', 'POST', '0'.repeat(64))).status, 403);
	for (const path of ['/payment/1/3', '/reserve-post/1/3', '/notification/1/3']) {
		assert.equal((await call(path)).status, 400);
		assert.equal((await call(path, 'POST')).status, 204);
	}
	for (const path of ['/reserve-get/1/3', '/wrong/1/3', '/payment/0/3', '/payment/1/3?x', '/payment/1/3/']) {
		assert.equal((await call(path, 'POST')).status, 400);
	}
	assert.equal((await call('/reserve-get/2/4')).status, 204);
	assert.deepEqual((await (await call()).json()).map(r => r.kind),
		['payment', 'reserve-post', 'notification', 'reserve-get']);
});

test('the ledger object gets the event path and method, never the key or other input', async () => {
	const seen = [];
	const env = { WOO_KEY: randomBytes(32).toString('hex'), LEDGER: {
		idFromName: name => name,
		get: () => ({ fetch(request) { seen.push(request); return new Response(null, { status: 204 }); } })
	} };
	await worker.fetch(new Request('https://sink.example/v1/0123456789abcdef/payment/1/3', {
		method: 'POST', body: 'caller body',
		headers: { 'X-PF-Woo-Key': env.WOO_KEY, authorization: 'Bearer caller', cookie: 'a=b', 'x-caller': 'x' }
	}), env);
	assert.equal(seen.length, 1);
	assert.equal(seen[0].url, 'https://ledger.invalid/payment/1/3');
	assert.equal(seen[0].method, 'POST');
	assert.deepEqual([...seen[0].headers], []);
	assert.equal(seen[0].body, null);
});

test('only the first kill marker signals the alarm to abort', async () => {
	const call = fixture();
	assert.equal((await call('/kill/1/1', 'POST')).status, 205);
	assert.equal((await call('/kill/1/1', 'POST')).status, 204);
	assert.equal((await (await call()).json()).length, 2);
});
