import assert from 'node:assert/strict';
import { test } from 'node:test';
import { qstashConfig, qstashJob, wakeCron } from './qstash.mjs';
import { createRedisObjectCache, redisCacheConfig } from './redis-cache.mjs';

const redis = { endpoint: 'https://test-cache.upstash.io', token: 'test-token' };
const origin = 'https://example.bunny.run';
const field = `theme_json\0${'1'.repeat(32)}\0global_stylesheet`;
const other = `theme_json\0${'2'.repeat(32)}\0global_stylesheet`;
const mutable = 'options\0alloptions';
const unsalted = 'theme_json\0global_stylesheet';

test('Redis requires both credentials and keeps its token on the Upstash HTTPS origin', () => {
	assert.equal(redisCacheConfig(new Map()), null);
	for (const url of ['http://test-cache.upstash.io', 'https://test-cache.upstash.io.example.org', 'https://test-cache.upstash.io/extra']) {
		assert.throws(() => redisCacheConfig(new Map([
			['UPSTASH_REDIS_REST_URL', url], ['UPSTASH_REDIS_REST_TOKEN', redis.token],
		])), /requires an Upstash/);
	}
	assert.throws(() => redisCacheConfig(new Map([['UPSTASH_REDIS_REST_URL', redis.endpoint]])), /requires an Upstash/);
	assert.deepEqual(redisCacheConfig(new Map([
		['UPSTASH_REDIS_REST_URL', redis.endpoint + '/'], ['UPSTASH_REDIS_REST_TOKEN', redis.token],
	])), redis);
});

test('Redis shares salted theme values and flushes the hash for a single site', async () => {
	const calls = [];
	const hashes = new Map();
	const rest = async (url, request) => {
		assert.equal(url, redis.endpoint);
		assert.equal(request.redirect, 'error');
		assert.ok(request.signal instanceof AbortSignal);
		assert.equal(request.headers.Authorization, 'Bearer test-token');
		const [command, key, ...args] = JSON.parse(request.body);
		calls.push([command, ...args]);
		const hash = hashes.get(key) ?? new Map();
		if (command === 'HSETEX') {
			assert.deepEqual(args.slice(0, 4), ['EX', 300, 'FIELDS', 1]);
			hash.set(args[4], args[5]);
			hashes.set(key, hash);
			return Response.json({ result: 1 });
		}
		if (command === 'HMGET') return Response.json({ result: args.map((arg) => hash.get(arg) ?? null) });
		if (command === 'HDEL') return Response.json({ result: args.filter((arg) => hash.delete(arg)).length });
		assert.equal(command, 'DEL');
		return Response.json({ result: Number(hashes.delete(key)) });
	};
	const site = [origin, 'asset-sha', 'site-salt'];
	const first = (await createRedisObjectCache(redis, site, rest))();
	const second = (await createRedisObjectCache(redis, site, rest))();
	const separate = (await createRedisObjectCache(redis, ['https://other.bunny.run', ...site.slice(1)], rest))();
	assert.deepEqual(await first({ op: 'set', k: field, v: 'YQ==', ttl: 600 }), { ok: true });
	await separate({ op: 'set', k: field, v: 'Yg==' });
	await first({ op: 'set', k: mutable, v: 'Yw==' });
	await first({ op: 'set', k: unsalted, v: 'Yw==' });
	assert.equal(calls.length, 2);
	assert.deepEqual(await second({ op: 'get', k: [field, mutable, other, unsalted, field] }), { v: ['YQ==', null, null, null, 'YQ=='] });
	assert.deepEqual(calls.at(-1), ['HMGET', field, other, field]);
	await second({ op: 'flush_group', g: 'options\0' });
	assert.deepEqual(await first({ op: 'get', k: [field] }), { v: ['YQ=='] });
	assert.deepEqual(await first({ op: 'set', k: field, v: 'A'.repeat(256 * 1024 + 4) }), { ok: false });
	assert.deepEqual(calls.at(-1), ['HDEL', field]);
	assert.deepEqual(await second({ op: 'get', k: [field] }), { v: [null] });
	await first({ op: 'set', k: field, v: 'YQ==' });
	await second({ op: 'flush_group', g: 'theme_json\0' });
	assert.deepEqual(await first({ op: 'get', k: [field] }), { v: [null] });
	assert.deepEqual(await separate({ op: 'get', k: [field] }), { v: ['Yg=='] });
});

test('Redis faults become misses and a later PHP invocation can use Redis again', async () => {
	let calls = 0;
	const start = await createRedisObjectCache(redis, [origin], async () => {
		calls++;
		return calls === 1 ? new Response('Unavailable', { status: 503 }) : Response.json({ result: ['YQ=='] });
	});
	const operation = { op: 'get', k: [field] };
	const first = start();
	assert.deepEqual(await first(operation), { v: [] });
	assert.deepEqual(await first(operation), { v: [] });
	assert.equal(calls, 1);
	assert.deepEqual(await start()(operation), { v: ['YQ=='] });
});

test('QStash wake requires signing keys and sends only a job name', async () => {
	const env = new Map([['QSTASH_WAKE_TOKEN', 'fixture-wake-token']]);
	assert.throws(() => qstashConfig(env, false), /both QStash signing keys/);
	env.set('QSTASH_CURRENT_SIGNING_KEY', 'current');
	env.set('QSTASH_NEXT_SIGNING_KEY', 'next');
	env.set('QSTASH_REGION', 'eu-central-1');
	const settings = { origin, ...qstashConfig(env, false) };
	const seen = [];
	const publish = async (url, request) => {
		assert.equal(url, `https://qstash-eu-central-1.upstash.io/v2/publish/${origin}/_jobs/tick`);
		assert.equal(request.headers.Authorization, 'Bearer fixture-wake-token');
		assert.equal(request.redirect, 'error');
		assert.deepEqual(JSON.parse(request.body), { job: 'wp-cron' });
		seen.push(request.headers['Upstash-Deduplication-Id']);
		return new Response(null, { status: 202 });
	};
	assert.equal(await wakeCron(settings, publish, 5000), true);
	assert.equal(await wakeCron(settings, publish, 9999), true);
	assert.equal(seen[0], seen[1]);
});

test('QStash verifies the original body and destination before dispatching a named job', async () => {
	const url = new URL('/_jobs/tick', origin);
	const raw = '{ "job": "wp-cron" }';
	const make = (destination, body, headers) => new Request(destination, { method: 'POST', body, headers });
	assert.deepEqual(await qstashJob(make(url, raw), url, origin, assert.fail), { error: 'invalid-signature', status: 401 });
	const other = new URL('/_jobs/tick?extra=1', origin);
	const signed = { 'upstash-signature': 'synthetic-signature' };
	const get = new Request(url, { headers: signed });
	assert.deepEqual(await qstashJob(get, url, origin, async () => true), { error: 'not-found', status: 404 });
	assert.deepEqual(await qstashJob(make(other, raw, signed), other, origin, assert.fail), { error: 'not-found', status: 404 });
	assert.deepEqual(await qstashJob(make(url, 'x'.repeat(1025), signed), url, origin, assert.fail), { error: 'body-too-large', status: 413 });
	assert.deepEqual(await qstashJob(make(url, raw, signed), url, origin, async (payload) => {
		assert.deepEqual(payload, { signature: 'synthetic-signature', body: raw, url: url.href });
		return true;
	}), { snapshot: false });
	const rejected = { error: 'invalid-signature', status: 401 };
	assert.deepEqual(await qstashJob(make(url, raw, signed), url, origin, async () => false), rejected);
	assert.deepEqual(await qstashJob(make(url, raw, signed), url, origin, async () => {
		throw new Error('Signature verification failed');
	}), rejected);
	assert.deepEqual(await qstashJob(make(url, '{"job":"snapshot"}', signed), url, origin, async () => true),
		{ error: 'invalid-job', status: 400 });
	assert.deepEqual(await qstashJob(make(url, '{"job":"wp-cron","extra":true}', signed), url, origin, async () => true),
		{ error: 'invalid-job', status: 400 });
});

test('managed Redis isolates identical sites and preserves release separation', async () => {
	const hashes = new Map();
	const rest = async (_, request) => {
		const [op, key, ...args] = JSON.parse(request.body);
		if (op === 'HMGET') return Response.json({ result: [hashes.get(key)?.get(args[0]) ?? null] });
		assert.equal(op, 'HSETEX');
		if (!hashes.has(key)) hashes.set(key, new Map());
		hashes.get(key).set(args[4], args[5]);
		return Response.json({ result: 1 });
	};
	const config = id => redisCacheConfig(new Map([
		['UPSTASH_REDIS_REST_URL', redis.endpoint], ['UPSTASH_REDIS_REST_TOKEN', redis.token],
		['BUNNY_CACHE_NAMESPACE', 'pf-edge-' + id.repeat(16) + ':' + 'a'.repeat(32)],
	]));
	assert.throws(() => config('*'));
	const open = async (id, version) => (await createRedisObjectCache(config(id), [origin, version, 'salt'], rest))();
	for (const id of ['1', '2']) {
		const cache = await open(id, 'v1');
		assert.deepEqual(await cache({ op: 'get', k: [field] }), { v: [null] });
		await cache({ op: 'set', k: field, v: id });
		assert.deepEqual(await (await open(id, 'v2'))({ op: 'get', k: [field] }), { v: [null] });
		assert.deepEqual(await cache({ op: 'get', k: [field] }), { v: [id] });
	}
	assert.deepEqual([...hashes.keys()], ['1', '2'].map(id => 'pagefeather:bunny:' + config(id).namespace + ':theme-json'));
});
