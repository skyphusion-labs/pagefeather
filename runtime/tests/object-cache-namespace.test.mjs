// pagefeather#3357 and #3358 (epic #3356, ernst's threat model TM-CC1219, N1 to N9, SM-04/13/18/22): every persistent
// object-cache store (Workers KV and Upstash Redis) carries a per-site namespace. pagefeather#3369: options reach a store
// only under a versioned key, so the options drop (L1) leaves nothing to drop there. The stores here are FAKES that implement the real command semantics (KV get/put/list/delete; Redis HGET, HSETEX,
// HDEL over hashes). They prove the decision path; the first real run against both stores is docs/results.md.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { __private__dont__use } from '@php-wasm/universal';
import { handleInner } from '../index/php-request.mjs';
import { fileURLToPath } from 'node:url';
import { ocSettle, OBJECT_CACHE_BYTES, OC_TOKEN_STORAGE_KEY, attachOcToken, objectCacheBulkChange, ocL2LogReset, ocRedisLogReset, objectCacheOp, ocReqBegin, ocReqForget } from '../index/object-cache.mjs';
import { dropOptionsGroup } from '../index/db-bridge.mjs';
import { runSiteWpCli } from '../index/runtime-life.mjs';
import { runSettle } from '../db-lifecycle.mjs';
import { engineSrc } from './engine-src.mjs';
import { OC_L2_TTL_CEILING_S, ocL2Key, ocNamespace } from '../index/pure.mjs';
import { REDIS_MAX_BODY_BYTES, REDIS_MAX_REPLY_CHARS, REDIS_READ_BUDGET_MS, REDIS_READ_WORST_CASE_MS, REDIS_READS_PER_REQUEST, REDIS_TIMEOUT_MS } from '../index/redis-object-cache.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const ROOT = join(HERE, '..', '..');
const TOKEN = 'TOKEN-planted-4f9c1e7a';
const REDIS_URL = 'https://eager-hare-12345.upstash.io';

const kvStore = () => {
	const m = new Map(); const calls = [];
	return {
		m, calls,
		get: async (k) => { calls.push(['get', k]); return m.get(k) ?? null; },
		put: async (k, v, o) => { calls.push(['put', k, o]); m.set(k, v); },
		delete: async (k) => { calls.push(['del', k]); m.delete(k); },
		list: async ({ prefix, cursor }) => { calls.push(['list', prefix]); return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true, cursor }; },
	};
};
// A fake Upstash REST endpoint over hashes with per-field expiry (HSETEX). Installed as globalThis.fetch.
const fakeRedis = () => {
	const hashes = new Map(); const calls = []; const ttls = new Map();
	const state = { fail: null, reply: undefined, hashes, calls, ttls };
	const handler = async (url, init) => {
		const cmd = JSON.parse(init.body);
		calls.push({ url, init, cmd });
		if (state.fail) throw state.fail;
		if (state.status) return new Response('{}', { status: state.status });
		const [op, ...a] = cmd;
		let result = null;
		if (op === 'HGET') result = hashes.get(a[0])?.get(a[1]) ?? null;
		else if (op === 'HSETEX') { const [h, , ttl, , , f, v] = a; if (!hashes.has(h)) hashes.set(h, new Map()); hashes.get(h).set(f, v); ttls.set(h + '|' + f, ttl); result = 1; }
		else if (op === 'HDEL') { const h = hashes.get(a[0]); result = h && h.delete(a[1]) ? 1 : 0; if (h && !h.size) hashes.delete(a[0]); }
		else if (op === 'DEL') result = hashes.delete(a[0]) ? 1 : 0;
		else return new Response(JSON.stringify({ error: 'ERR unknown command' }), { status: 400 });
		if (state.reply !== undefined && op === 'HGET') result = state.reply;
		return new Response(JSON.stringify({ result }), { status: 200 });
	};
	return Object.assign(state, { handler });
};

const siteVars = (name, origin = `https://${name}.example.com`) => ({ SITE_NAME: name, SITE_ORIGIN: origin, OBJECT_CACHE_L2: 'on' });
const newOc = () => ({ objectCache: new Map(), objectCacheBytes: 0, objectCacheCap: OBJECT_CACHE_BYTES, ocReq: null, ocCtx: null, ocL2W: null, ocvMissLogged: false });
const newStats = () => ({ ocCalls: 0, ocHits: 0, ocGroups: {}, l2N: 0, l2Ms: 0, l2Hits: 0 });
// One isolate of one site: its own oc state, the env it is deployed with, and a request ctx that collects waitUntil promises.
const isolate = (env) => {
	const oc = newOc(); const waits = [];
	oc.ocCtx = { waitUntil: (p) => waits.push(p) };
	ocReqBegin(oc);
	const getEnv = () => env;
	return {
		oc, getEnv,
		op: (op) => objectCacheOp(op, getEnv, oc, newStats(), () => null, 'iso'),
		settle: async () => { await Promise.all(waits.splice(0)); },
	};
};
const withLogs = async (fn) => { const log = console.log; const lines = []; console.log = (...a) => lines.push(a.join(' ')); try { await fn(); } finally { console.log = log; } return lines; };
const realFetch = globalThis.fetch;
let redis;
beforeEach(() => { ocL2LogReset(); ocRedisLogReset(); redis = fakeRedis(); globalThis.fetch = redis.handler; });
test.after(() => { globalThis.fetch = realFetch; });

const KV = 'kv', RD = 'redis';
// env of a site on a backend, sharing the one store of that backend with every other site.
const envOn = (backend, shared, vars) => backend === KV
	? { ...vars, OC_KV: shared.kv }
	: { ...vars, OBJECT_CACHE_BACKEND: 'redis', UPSTASH_REDIS_REST_URL: REDIS_URL, UPSTASH_REDIS_REST_TOKEN: TOKEN };
const storeKeys = (backend, shared) => backend === KV ? [...shared.kv.m.keys()] : [...redis.hashes.entries()].flatMap(([h, f]) => [...f.keys()].map((k) => h + '|' + k));
const storeSize = (backend, shared) => storeKeys(backend, shared).length;
const l2Calls = (backend, shared) => backend === KV ? shared.kv.calls.length : redis.calls.length;

for (const backend of [KV, RD]) {
	test(`${backend}: two sites on one store see none of each other's keys (#3357)`, async () => {
		const shared = { kv: kvStore() };
		const A = isolate(envOn(backend, shared, siteVars('alpha'))), B = isolate(envOn(backend, shared, siteVars('bravo')));
		await A.op({ op: 'set', k: 'posts\0wp_1', v: 'ALPHA-POST', ttl: 120 });
		await A.settle();
		assert.equal(storeSize(backend, shared), 1);
		assert.ok(storeKeys(backend, shared).every((k) => k.startsWith('oc:alpha@alpha.example.com:')), 'every stored key carries the namespace: ' + storeKeys(backend, shared));
		const B2 = isolate(envOn(backend, shared, siteVars('bravo'))); // a cold isolate of site B
		assert.deepEqual(await B2.op({ op: 'get', k: ['posts\0wp_1'] }), { v: [null] }, 'site B misses the key of site A');
		const A2 = isolate(envOn(backend, shared, siteVars('alpha')));
		assert.deepEqual(await A2.op({ op: 'get', k: ['posts\0wp_1'] }), { v: ['ALPHA-POST'] }, 'site A still reads its own');
		// a write on one never changes a read on the other
		await B.op({ op: 'set', k: 'posts\0wp_1', v: 'BRAVO-POST', ttl: 120 }); await B.settle();
		const A3 = isolate(envOn(backend, shared, siteVars('alpha')));
		assert.deepEqual(await A3.op({ op: 'get', k: ['posts\0wp_1'] }), { v: ['ALPHA-POST'] });
		const B3 = isolate(envOn(backend, shared, siteVars('bravo')));
		assert.deepEqual(await B3.op({ op: 'get', k: ['posts\0wp_1'] }), { v: ['BRAVO-POST'] });
		// a delete on one never removes the other's
		await B.op({ op: 'del', k: ['posts\0wp_1'] }); await B.settle();
		const A4 = isolate(envOn(backend, shared, siteVars('alpha')));
		assert.deepEqual(await A4.op({ op: 'get', k: ['posts\0wp_1'] }), { v: ['ALPHA-POST'] });
	});

	test(`${backend}: the same SITE_NAME on a different SITE_ORIGIN host shares nothing (N4)`, async () => {
		const shared = { kv: kvStore() };
		const A = isolate(envOn(backend, shared, siteVars('one', 'https://one.example.com')));
		const B = isolate(envOn(backend, shared, siteVars('one', 'https://one.other.example.org')));
		await A.op({ op: 'set', k: 'posts\0wp_1', v: 'A-POST', ttl: 120 }); await A.settle();
		assert.equal(storeSize(backend, shared), 1);
		const B2 = isolate(envOn(backend, shared, siteVars('one', 'https://one.other.example.org')));
		assert.deepEqual(await B2.op({ op: 'get', k: ['posts\0wp_1'] }), { v: [null] });
		assert.equal(ocNamespace(siteVars('one', 'https://one.example.com')) === ocNamespace(siteVars('one', 'https://one.other.example.org')), false);
		void B;
	});

	test(`${backend}: a request header cannot choose the namespace (N1)`, async () => {
		const shared = { kv: kvStore() };
		const A = isolate(envOn(backend, shared, siteVars('alpha')));
		A.oc.ocCtx.request = new Request('https://alpha.example.com/', { headers: { 'x-site-name': 'other' } });
		A.oc.ocCtx.headers = { 'x-site-name': 'other' };
		await A.op({ op: 'set', k: 'posts\0wp_9', v: 'V', ttl: 120 }); await A.settle();
		assert.ok(storeKeys(backend, shared).every((k) => k.startsWith('oc:alpha@alpha.example.com:')), 'x-site-name changed nothing: ' + storeKeys(backend, shared));
		const src = readFileSync(join(HERE, '..', 'index', 'pure.mjs'), 'utf8') + readFileSync(join(HERE, '..', 'index', 'object-cache.mjs'), 'utf8') + readFileSync(join(HERE, '..', 'index', 'redis-object-cache.mjs'), 'utf8');
		assert.doesNotMatch(src, /x-site-name|headers\.get|\.headers\b/, 'the key path reads no request header');
	});

	const BAD = [['a:b'], ['*'], ['x'.repeat(31)], [''], [undefined], ['A'], ['-a'], ['a-'], ['a b'], ['a@b'], [7]];
	test(`${backend}: a bad or absent SITE_NAME gives zero L2 calls on get, set, del and forget; one fixed log line (N2, N5)`, async () => {
		for (const [bad] of BAD) {
			ocL2LogReset();
			const shared = { kv: kvStore() };
			const vars = siteVars('alpha'); if (bad === undefined) delete vars.SITE_NAME; else vars.SITE_NAME = bad;
			const S = isolate(envOn(backend, shared, vars));
			const lines = await withLogs(async () => {
				await S.op({ op: 'set', k: 'posts\0wp_1', v: 'V', ttl: 120 }); await S.settle();
				await S.op({ op: 'get', k: ['posts\0wp_2'] });
				await S.op({ op: 'del', k: ['posts\0wp_1'] }); await S.settle();
				ocReqForget(S.oc, S.getEnv); await S.settle();
			});
			assert.equal(l2Calls(backend, shared), 0, `SITE_NAME=${String(bad)}: no L2 call`);
			assert.deepEqual(lines, ['{"m":"oc-l2-off","code":"namespace"}'], `SITE_NAME=${String(bad)}: one fixed line, no value`);
		}
	});
	test(`${backend}: a bad or absent SITE_ORIGIN host gives zero L2 calls (N2)`, async () => {
		for (const bad of [undefined, '', 'not a url', 'https://-bad.example.com', 'https://a_b.example.com/', 'https://[::1]/', 'https://' + 'a'.repeat(260) + '.com']) {
			ocL2LogReset();
			const shared = { kv: kvStore() };
			const vars = siteVars('alpha'); if (bad === undefined) delete vars.SITE_ORIGIN; else vars.SITE_ORIGIN = bad;
			const S = isolate(envOn(backend, shared, vars));
			await withLogs(async () => {
				await S.op({ op: 'set', k: 'posts\0wp_1', v: 'V', ttl: 120 }); await S.settle();
				await S.op({ op: 'get', k: ['posts\0wp_2'] });
			});
			assert.equal(l2Calls(backend, shared), 0, `SITE_ORIGIN=${String(bad)}: no L2 call`);
		}
	});

	test(`${backend}: the TTL of every persistent set is capped (N6), with the 60 s floor kept`, async () => {
		const shared = { kv: kvStore() };
		const S = isolate(envOn(backend, shared, siteVars('alpha')));
		const seen = () => backend === KV ? shared.kv.calls.filter((c) => c[0] === 'put').map((c) => c[2].expirationTtl) : redis.calls.filter((c) => c.cmd[0] === 'HSETEX').map((c) => c.cmd[3]);
		await S.op({ op: 'set', k: 'posts\0a', v: 'v', ttl: 30 * 86400 }); await S.settle();
		await S.op({ op: 'set', k: 'posts\0b', v: 'v', ttl: 0 }); await S.settle();
		await S.op({ op: 'set', k: 'posts\0c', v: 'v', ttl: 300 }); await S.settle();
		assert.deepEqual(seen(), [OC_L2_TTL_CEILING_S, 60, 300]);
	});

	test(`${backend}: identity groups never reach the store (ocL2Allowed gates both backends)`, async () => {
		const shared = { kv: kvStore() };
		const S = isolate(envOn(backend, shared, siteVars('alpha')));
		await S.op({ op: 'set', k: 'user_meta\0wp_7', v: 'V', ttl: 120 }); await S.settle();
		await S.op({ op: 'get', k: ['user_meta\0wp_7'] });
		assert.equal(l2Calls(backend, shared), 0);
	});

	test(`${backend}: a late options set after an options drop is not read by a new instance (#3369)`, async () => {
		const shared = { kv: kvStore() };
		const A = isolate(envOn(backend, shared, siteVars('alpha'))), B = isolate(envOn(backend, shared, siteVars('alpha')));
		await A.op({ op: 'set', k: 'options\0alloptions', v: 'OLD', ttl: 0 }); await A.settle();
		dropOptionsGroup(A.oc);
		await B.op({ op: 'set', k: 'options\0alloptions', v: 'OLD', ttl: 0 }); await B.settle(); // an instance that read before the drop
		const C = isolate(envOn(backend, shared, siteVars('alpha')));
		assert.deepEqual(await C.op({ op: 'get', k: ['options\0alloptions'] }), { v: [null] });
	});

	test(`${backend}: options reach the store only under a versioned key (#3369)`, async () => {
		const shared = { kv: kvStore() };
		const S = isolate(envOn(backend, shared, siteVars('alpha')));
		await S.op({ op: 'set', k: 'options\0alloptions', v: 'O', ttl: 120 }); await S.settle();
		await S.op({ op: 'set', k: 'options\0v12x\0wp_user_roles', v: 'R', ttl: 120 }); await S.settle(); // not a version salt
		const cold = isolate(envOn(backend, shared, siteVars('alpha')));
		assert.deepEqual(await cold.op({ op: 'get', k: ['options\0alloptions', 'options\0v12x\0wp_user_roles'] }), { v: [null, null] });
		assert.equal(l2Calls(backend, shared), 0, 'no read and no write');
		await S.op({ op: 'set', k: 'options\0v12\0alloptions', v: 'VERSIONED', ttl: 120 }); await S.settle();
		const next = isolate(envOn(backend, shared, siteVars('alpha')));
		assert.deepEqual(await next.op({ op: 'get', k: ['options\0v12\0alloptions'] }), { v: ['VERSIONED'] });
	});
}

test('redis: the layout is one hash per group, a field per key, TTL per field', async () => {
	const shared = { kv: kvStore() };
	const A = isolate(envOn(RD, shared, siteVars('alpha')));
	await A.op({ op: 'set', k: 'options\0v1\0alloptions', v: 'O', ttl: 120 });
	await A.op({ op: 'set', k: 'options\0v1\0siteurl', v: 'S', ttl: 120 });
	await A.op({ op: 'set', k: 'posts\0wp_1', v: 'P', ttl: 120 }); await A.settle();
	assert.deepEqual([...redis.hashes.keys()].sort(), ['oc:alpha@alpha.example.com:options', 'oc:alpha@alpha.example.com:posts']);
	assert.deepEqual([...redis.hashes.get('oc:alpha@alpha.example.com:options').keys()].sort(), ['options%00v1%00alloptions', 'options%00v1%00siteurl']);
	assert.deepEqual(redis.calls[0].cmd.slice(0, 7), ['HSETEX', redis.calls[0].cmd[1], 'EX', 120, 'FIELDS', 1, redis.calls[0].cmd[6]]);
});

test('redis: the endpoint is a full match, the token is sent as a bearer, redirects are not followed (N8)', async () => {
	for (const url of ['http://a.upstash.io', 'https://a.upstash.io:8443', 'https://u:p@a.upstash.io', 'https://a.upstash.io/x', 'https://a.upstash.io?x=1', 'https://a.upstash.io.evil.com', 'https://evil.com/.upstash.io', 'https://A.upstash.io', undefined]) {
		const env = { ...siteVars('alpha'), OBJECT_CACHE_BACKEND: 'redis', UPSTASH_REDIS_REST_URL: url, UPSTASH_REDIS_REST_TOKEN: TOKEN };
		const S = isolate(env);
		await withLogs(async () => { await S.op({ op: 'get', k: ['posts\0wp_1'] }); });
		assert.equal(redis.calls.length, 0, 'no call for ' + String(url));
		ocL2LogReset();
	}
	const S = isolate({ ...siteVars('alpha'), OBJECT_CACHE_BACKEND: 'redis', UPSTASH_REDIS_REST_URL: REDIS_URL + '/', UPSTASH_REDIS_REST_TOKEN: TOKEN });
	await S.op({ op: 'get', k: ['posts\0wp_1'] });
	assert.equal(redis.calls.length, 1);
	assert.equal(redis.calls[0].init.redirect, 'manual');
	assert.equal(redis.calls[0].init.headers.Authorization, 'Bearer ' + TOKEN);
	assert.equal(redis.calls[0].url, REDIS_URL);
	// a redirect answer is a failure (a miss), never followed
	redis.status = 302;
	await withLogs(async () => { assert.deepEqual(await S.op({ op: 'get', k: ['posts\0wp_2'] }), { v: [null] }); });
});

test('redis: a numeric, array, object or oversize reply is a miss, not a hit (N8)', async () => {
	const shared = { kv: kvStore() };
	for (const bad of [42, ['a', 'b'], { a: 1 }, true, 'x'.repeat(REDIS_MAX_REPLY_CHARS + 1)]) {
		redis.reply = bad;
		const S = isolate(envOn(RD, shared, siteVars('alpha')));
		const out = await S.op({ op: 'get', k: ['posts\0wp_1'] });
		assert.deepEqual(out, { v: [null] }, 'a miss for ' + (typeof bad === 'string' ? 'an oversize string' : JSON.stringify(bad)));
		assert.equal(S.oc.objectCache.size, 0, 'nothing warmed L1');
	}
	redis.reply = 'fine';
	const S = isolate(envOn(RD, shared, siteVars('alpha')));
	assert.deepEqual(await S.op({ op: 'get', k: ['posts\0wp_1'] }), { v: ['fine'] });
});

test('redis: OBJECT_CACHE_BACKEND is a closed set: unset or kv is KV, redis is Redis, anything else is L2 off (N8)', async () => {
	for (const b of ['Redis', 'REDIS', 'redis ', 'memcached', '', 'valkey', 'off', 0]) {
		ocL2LogReset();
		const kv = kvStore();
		const env = { ...siteVars('alpha'), OC_KV: kv, OBJECT_CACHE_BACKEND: b, UPSTASH_REDIS_REST_URL: REDIS_URL, UPSTASH_REDIS_REST_TOKEN: TOKEN };
		const S = isolate(env);
		const lines = await withLogs(async () => {
			await S.op({ op: 'set', k: 'posts\0wp_1', v: 'V', ttl: 120 }); await S.settle();
			await S.op({ op: 'get', k: ['posts\0wp_2'] });
			await S.op({ op: 'del', k: ['posts\0wp_1'] }); await S.settle();
		});
		assert.equal(kv.calls.length + redis.calls.length, 0, `backend ${JSON.stringify(b)}: zero L2 calls on either store`);
		assert.deepEqual(lines, ['{"m":"oc-l2-off","code":"backend"}']);
	}
	const kv = kvStore();
	const S = isolate({ ...siteVars('alpha'), OC_KV: kv, OBJECT_CACHE_BACKEND: 'kv' });
	await S.op({ op: 'set', k: 'posts\0wp_1', v: 'V', ttl: 120 }); await S.settle();
	assert.equal(kv.calls.filter((c) => c[0] === 'put').length, 1, 'kv is KV');
	assert.equal(redis.calls.length, 0);
});

test('redis: a missing or malformed token or url is L2 off with one fixed log line (SM-13)', async () => {
	for (const [url, token] of [[REDIS_URL, undefined], [REDIS_URL, ''], [REDIS_URL, 'bad token with spaces'], [undefined, TOKEN]]) {
		ocL2LogReset();
		const S = isolate({ ...siteVars('alpha'), OBJECT_CACHE_BACKEND: 'redis', UPSTASH_REDIS_REST_URL: url, UPSTASH_REDIS_REST_TOKEN: token });
		const lines = await withLogs(async () => { await S.op({ op: 'get', k: ['posts\0wp_1'] }); });
		assert.equal(redis.calls.length, 0);
		assert.deepEqual(lines, ['{"m":"oc-l2-off","code":"redis-config"}']);
	}
});

test('redis: after one failure no more Redis call in that request; the next request tries again (SM-22)', async () => {
	const shared = { kv: kvStore() };
	const S = isolate(envOn(RD, shared, siteVars('alpha')));
	redis.fail = Object.assign(new Error('boom ' + TOKEN + ' ' + REDIS_URL), { name: 'TimeoutError' });
	await withLogs(async () => {
		const out = await S.op({ op: 'get', k: ['posts\0a', 'posts\0b', 'posts\0c', 'posts\0d'] });
		assert.deepEqual(out, { v: [null, null, null, null] }, 'a failed read is a miss');
		assert.equal(redis.calls.length, 1, 'one call, not four: the worst case of one get op is one call of REDIS_TIMEOUT_MS = ' + REDIS_TIMEOUT_MS + ' ms');
		redis.fail = null; // Redis is back: a failed READ must not stop a set or a delete (a deleted value must not stay readable elsewhere)
		redis.hashes.set('oc:alpha@alpha.example.com:posts', new Map([['posts%00e', 'STALE']]));
		await S.op({ op: 'get', k: ['posts\0g'] });
		assert.equal(redis.calls.length, 1, 'a read after the failure is still a miss without a call');
		await S.op({ op: 'set', k: 'posts\0h', v: 'V', ttl: 120 }); await S.settle();
		assert.equal(redis.hashes.get('oc:alpha@alpha.example.com:posts').get('posts%00h'), 'V', 'a set runs after the read failure');
		await S.op({ op: 'del', k: ['posts\0e'] }); await S.settle();
		assert.equal(redis.hashes.get('oc:alpha@alpha.example.com:posts').has('posts%00e'), false, 'a delete runs after the read failure');
		redis.fail = null;
		ocReqBegin(S.oc);
		await S.op({ op: 'get', k: ['posts\0f'] });
		assert.equal(redis.calls.filter((c) => c.cmd[0] === 'HGET').length, 2, 'the next request reads again');
	});
	assert.ok(REDIS_TIMEOUT_MS <= 1500);
});

test('redis: a failure logs a fixed code only: no token, key, URL or reply in any captured line (N8, SM-11)', async () => {
	const shared = { kv: kvStore() };
	const key = 'posts\0SECRETKEY-planted';
	const reasons = [
		new Error('connect to ' + REDIS_URL + ' with ' + TOKEN + ' key ' + encodeURIComponent(key)),
		Object.assign(new Error('x ' + TOKEN), { name: 'TimeoutError' }),
	];
	for (const err of reasons) {
		ocRedisLogReset();
		redis.fail = err;
		const S = isolate(envOn(RD, shared, siteVars('alpha')));
		const lines = await withLogs(async () => {
			await S.op({ op: 'get', k: [key] });
			await S.op({ op: 'set', k: 'posts\0' + 'SECRETKEY-planted', v: 'SECRETVALUE', ttl: 120 }); await S.settle();
		});
		assert.ok(lines.length >= 1);
		for (const l of lines) {
			for (const bad of [TOKEN, 'upstash.io', 'SECRETKEY', 'SECRETVALUE', 'alpha', 'example.com']) assert.ok(!l.includes(bad), `a log line holds ${bad}: ${l}`);
			assert.match(l, /^\{"m":"oc-redis-failed","code":"(timeout|network)"\}$/);
		}
	}
	// a non-ok HTTP answer and a body that is not JSON are codes too
	for (const [status, code] of [[500, 'http']]) {
		ocRedisLogReset(); redis.fail = null; redis.status = status;
		const S = isolate(envOn(RD, shared, siteVars('alpha')));
		const lines = await withLogs(async () => { await S.op({ op: 'get', k: ['posts\0z'] }); });
		assert.deepEqual(lines, [`{"m":"oc-redis-failed","code":"${code}"}`]);
	}
});

test('the namespace is read from env only and by full match (N2); old keys cannot equal new ones', () => {
	assert.equal(ocNamespace({ SITE_NAME: 'a', SITE_ORIGIN: 'https://a.io' }), 'a@a.io');
	assert.equal(ocNamespace({ SITE_NAME: 'a-b', SITE_ORIGIN: 'https://sub.a-b.example.com:8443/path?q=1' }), 'a-b@sub.a-b.example.com');
	assert.equal(ocNamespace({ SITE_NAME: 'a\n', SITE_ORIGIN: 'https://a.io' }), null, 'no trailing newline');
	assert.equal(ocNamespace({ SITE_NAME: 'a', SITE_ORIGIN: 'https://A.IO' }), 'a@a.io', 'the URL lower-cases the host');
	assert.equal(ocNamespace({ SITE_NAME: 'x'.repeat(30), SITE_ORIGIN: 'https://a.io' }), 'x'.repeat(30) + '@a.io');
	assert.equal(ocNamespace({ SITE_NAME: 'x'.repeat(31), SITE_ORIGIN: 'https://a.io' }), null);
	// a key with ':' in it is encoded, so no (ns, key) pair equals another
	const e1 = { SITE_NAME: 'a', SITE_ORIGIN: 'https://b.io' };
	assert.equal(ocL2Key(e1, 'x:y'), 'oc:a@b.io:x%3Ay');
	assert.equal((ocL2Key(e1, 'k').match(/:/g) || []).length, 2, 'exactly two colons: after oc and after the namespace');
	assert.notEqual(ocL2Key(e1, 'k'), 'oc:' + encodeURIComponent('k'), 'never an old un-namespaced key');
});

test('N3: no oc: key literal and no backend call outside the key function and the backend module (static)', () => {
	const dir = join(HERE, '..', 'index');
	for (const f of readdirSync(dir).filter((n) => n.endsWith('.mjs'))) {
		const src = readFileSync(join(dir, f), 'utf8').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/.*$/gm, '');
		if (f !== 'pure.mjs') assert.doesNotMatch(src, /['"`]oc:/, f + ' builds an oc: key');
		if (f !== 'redis-object-cache.mjs') assert.doesNotMatch(src, /\bUPSTASH_REDIS_REST|\bupstash\.io/, f + ' reaches Redis outside its module');
		if (f !== 'object-cache.mjs' && f !== 'db-bridge.mjs' && f !== 'r2-ops.mjs') assert.doesNotMatch(src, /\bOC_KV\b/, f + ' uses OC_KV');
	}
	for (const f of ['object-cache.mjs', 'db-bridge.mjs']) {
		const src = readFileSync(join(dir, f), 'utf8');
		assert.doesNotMatch(src, /ocKvKey/, f);
	}
});

test('N9: no deploy path renders OBJECT_CACHE_BACKEND or an Upstash name for a Workers site (static)', () => {
	const walk = (d) => readdirSync(d).flatMap((n) => { const p = join(d, n); if (n === 'node_modules' || n === '.terraform') return []; return statSync(p).isDirectory() ? walk(p) : [p]; });
	const deploy = join(ROOT, 'deploy');
	// #2648: an update must not turn off a site where the operator set up Redis, so this one line READS the
	// name. Only this exact line is removed before the check; any other use, and any render, stays red.
	const read = "const redis = live.some((b) => b.name === 'OBJECT_CACHE_BACKEND' && (b.type === 'secret_text' || (b.type === 'plain_text' && b.text === 'redis')));";
	let reads = 0;
	for (const f of walk(deploy)) {
		const rel = f.slice(ROOT.length + 1);
		let src = readFileSync(f, 'utf8');
		if (/(^|\/)wp-site-config\.mjs$/.test(rel) && src.includes(read)) {
			reads++;
			src = src.replace(read, '').replace('// Read only: no deploy path writes this name (N9).', '');
		}
		assert.ok(!/OBJECT_CACHE_BACKEND/.test(src), rel + ' names OBJECT_CACHE_BACKEND');
		if (!/bunny/i.test(rel)) assert.ok(!/UPSTASH_REDIS|OBJECT_CACHE_BACKEND/i.test(src), rel + ' names an Upstash variable (the Bunny runtime is a separate runtime, out of scope)');
	}
	assert.equal(reads, 2, 'the read line is in wp-site-config.mjs and its vendored copy');
	assert.ok(!/OBJECT_CACHE_BACKEND|UPSTASH/.test(readFileSync(join(ROOT, 'runtime', 'wrangler.toml'), 'utf8')), 'runtime/wrangler.toml renders neither');
});

test('redis: the reads of one request are bounded by a call count, whatever PHP sends (SM-22)', async () => {
	const shared = { kv: kvStore() };
	const S = isolate(envOn(RD, shared, siteVars('alpha')));
	const keys = Array.from({ length: 200 }, (_, i) => 'posts\0k' + i);
	const out = await S.op({ op: 'get', k: keys });
	assert.equal(out.v.length, 200);
	assert.ok(out.v.every((v) => v === null), 'past the bound a read is a miss');
	const reads = redis.calls.filter((c) => c.cmd[0] === 'HGET').length;
	assert.equal(reads, REDIS_READS_PER_REQUEST, 'exactly the constant, not one per key');
	assert.ok(REDIS_READ_WORST_CASE_MS <= 5000, 'the worst case computed from the constants is ' + REDIS_READ_WORST_CASE_MS + ' ms');
	assert.equal(REDIS_READ_WORST_CASE_MS, Math.min(REDIS_READS_PER_REQUEST * REDIS_TIMEOUT_MS, REDIS_READ_BUDGET_MS + REDIS_TIMEOUT_MS));
	ocReqBegin(S.oc); // the next request has its own bound
	await S.op({ op: 'get', k: ['posts\0again'] });
	assert.equal(redis.calls.filter((c) => c.cmd[0] === 'HGET').length, REDIS_READS_PER_REQUEST + 1, 'the bound is reset by ocReqBegin');
});

test('redis: a slow Redis spends at most the read time budget in one request (SM-22)', async () => {
	const shared = { kv: kvStore() };
	const S = isolate(envOn(RD, shared, siteVars('alpha')));
	const realNow = Date.now; let clock = 1_000_000;
	Date.now = () => clock;
	globalThis.fetch = async (u, i) => { clock += REDIS_TIMEOUT_MS - 1; return redis.handler(u, i); }; // each call is nearly as slow as the timeout
	try {
		await S.op({ op: 'get', k: Array.from({ length: 100 }, (_, i) => 'posts\0s' + i) });
	} finally { Date.now = realNow; }
	const reads = redis.calls.filter((c) => c.cmd[0] === 'HGET').length;
	assert.ok(reads * REDIS_TIMEOUT_MS >= 0 && reads <= Math.ceil(REDIS_READ_BUDGET_MS / (REDIS_TIMEOUT_MS - 1)), 'stopped by the time budget after ' + reads + ' calls');
	assert.ok(reads < REDIS_READS_PER_REQUEST, 'the time budget bites before the call count');
});

test('redis: a reply body over the cap is cut off while it is read, not read whole (SM-22)', async () => {
	const shared = { kv: kvStore() };
	const S = isolate(envOn(RD, shared, siteVars('alpha')));
	let pulled = 0;
	const chunk = 1 << 20;
	globalThis.fetch = async () => new Response(new ReadableStream({
		pull(c) { if (pulled >= 64) { c.close(); return; } pulled++; c.enqueue(new Uint8Array(chunk).fill(97)); },
	}), { status: 200 });
	const lines = await withLogs(async () => {
		const out = await S.op({ op: 'get', k: ['posts\0big'] });
		assert.deepEqual(out, { v: [null] }, 'an oversize body is a miss');
	});
	assert.ok(pulled * chunk <= REDIS_MAX_BODY_BYTES + 4 * chunk, 'the body was cut off: ' + pulled + ' MiB pulled of 64, cap ' + REDIS_MAX_BODY_BYTES);
	assert.equal(lines.length, 1);
	assert.match(lines[0], /"code":"reply"/);
});

test('redis: a fractional TTL is floored before HSETEX EX, and the KV and Redis TTL stay integers (N6)', async () => {
	const shared = { kv: kvStore() };
	const R = isolate(envOn(RD, shared, siteVars('alpha')));
	await R.op({ op: 'set', k: 'posts\0f1', v: 'V', ttl: 90.7 }); await R.settle();
	const cmd = redis.calls.find((c) => c.cmd[0] === 'HSETEX').cmd;
	assert.equal(cmd[3], 90);
	assert.ok(Number.isInteger(cmd[3]));
	const K = isolate(envOn(KV, shared, siteVars('alpha')));
	await K.op({ op: 'set', k: 'posts\0f2', v: 'V', ttl: 75.9 }); await K.settle();
	assert.equal(shared.kv.calls.find((c) => c[0] === 'put')[2].expirationTtl, 75);
});

// SM-18 (defence in depth): l2Get, l2Put and l2Del read the env again at the call (a flush runs after the op). A key built for
// one namespace is refused if the env is no longer that namespace, so a get, set or delete never touches a key of another site.
for (const what of ['get', 'set', 'del']) {
	for (const backend of [KV, RD]) {
		test(`${backend}: a ${what} whose key is not of the env at the store call never reaches the store (SM-18)`, async () => {
			const shared = { kv: kvStore() };
			const alpha = envOn(backend, shared, siteVars('alpha')), bravo = envOn(backend, shared, siteVars('bravo'));
			if (what !== 'set') {
				if (backend === KV) shared.kv.m.set('oc:alpha@alpha.example.com:posts%00x', 'KEEP');
				else redis.hashes.set('oc:alpha@alpha.example.com:posts', new Map([['posts%00x', 'KEEP']]));
			}
			const before = l2Calls(backend, shared);
			const oc = newOc(); const waits = [];
			oc.ocCtx = { waitUntil: (p) => waits.push(p) };
			ocReqBegin(oc);
			let n = 0;
			const getEnv = () => (n++ === 0 ? alpha : bravo); // the first read (the op) is alpha, every later one is bravo
			const op = what === 'set' ? { op: 'set', k: 'posts\0x', v: 'V', ttl: 120 } : what === 'del' ? { op: 'del', k: ['posts\0x'] } : { op: 'get', k: ['posts\0x'] };
			const out = await objectCacheOp(op, getEnv, oc, newStats(), () => null, 'iso');
			await Promise.all(waits);
			const dump = storeKeys(backend, shared);
			if (what === 'set') assert.deepEqual(dump, [], 'nothing was written under another namespace: ' + dump);
			else assert.equal(dump.length, 1, 'the other namespace entry was not deleted: ' + dump);
			if (what === 'get') { assert.deepEqual(out, { v: [null] }, 'the other namespace entry was not read'); assert.equal(l2Calls(backend, shared), before, 'no store call'); }
		});
	}
}

// pagefeather#3851: a site token in the object's storage is part of every L2 key. A bulk change of the database moves it.
const doStorage = () => {
	const m = new Map();
	const s = { m, fail: {} };
	for (const n of ['get', 'put', 'delete']) s[n] = async (k, v) => {
		if (s.fail[n]) throw new Error('storage ' + n + ' failed');
		if (n === 'get') return m.get(k);
		if (n === 'put') m.set(k, v); else m.delete(k);
	};
	return s;
};
// One object instance: the same storage, a new oc (empty memory).
const instance = async (env, storage) => {
	const i = isolate(env);
	await attachOcToken(i.oc, storage, env);
	return i;
};
const G = 'posts\0wp_1';
const BUILT_IN_DB = { PHP_IN_DO: 'on', DB_IN_DO: 'on' }; // the drop-in loads here, so the object has a site token
const readNew = async (env, storage, k = G) => (await (await instance(env, storage)).op({ op: 'get', k: [k] })).v[0];
const write = async (i, v, k = G) => { await i.op({ op: 'set', k, v, ttl: 120 }); await i.settle(); };

for (const backend of ['kv', 'redis']) {
	const setup = () => ({ shared: { kv: kvStore() }, storage: doStorage() });
	const on = (shared) => envOn(backend, shared, { ...siteVars('alpha'), ...BUILT_IN_DB });
	const off = (shared) => envOn(backend, shared, { ...siteVars('alpha'), ...BUILT_IN_DB, OBJECT_CACHE_L2: 'off' });

	test(`${backend}: an entry is read by the next instance until a bulk change, and not after it (#3851)`, async () => {
		const { shared, storage } = setup();
		const A = await instance(on(shared), storage);
		await write(A, 'OLD');
		assert.equal(await readNew(on(shared), storage), 'OLD', 'the token is kept in storage');
		assert.equal(await objectCacheBulkChange(A.oc), true);
		assert.deepEqual(await A.op({ op: 'get', k: [G] }), { v: [null] }, 'same instance, L1 cleared');
		assert.equal(await readNew(on(shared), storage), null, 'new instance');
	});

	test(`${backend}: flush and flush_group move the token (#3851)`, async () => {
		for (const op of [{ op: 'flush' }, { op: 'flush_group', g: 'posts\0' }]) {
			const { shared, storage } = setup();
			const A = await instance(on(shared), storage);
			await write(A, 'OLD');
			await A.op(op);
			assert.equal(await readNew(on(shared), storage), null, op.op);
		}
	});

	test(`${backend}: on, write, off, change, on, read gives nothing (#3851)`, async () => {
		const { shared, storage } = setup();
		await write(await instance(on(shared), storage), 'OLD');
		const B = await instance(off(shared), storage);
		assert.equal(storage.m.size, 0, 'a start with L2 off deletes the token');
		await objectCacheBulkChange(B.oc);
		assert.equal(await readNew(on(shared), storage), null);
	});

	test(`${backend}: a bulk change with L2 off deletes a stored token (#3851)`, async () => {
		const { shared, storage } = setup();
		const B = await instance(off(shared), storage);
		storage.m.set('oc-token', 'a'.repeat(16)); // any well-formed stored value
		assert.equal(await objectCacheBulkChange(B.oc), true);
		assert.equal(storage.m.size, 0);
	});

	test(`${backend}: a failed token delete at an L2-off start is logged and does not throw (#3851)`, async () => {
		const { shared, storage } = setup();
		storage.fail.delete = true;
		const logs = await withLogs(async () => { await instance(off(shared), storage); });
		assert.deepEqual(logs, ['{"m":"oc-token-failed","op":"delete"}']);
	});

	test(`${backend}: an unreadable token makes no store call, and the next good access mints a new one (#3851)`, async () => {
		const { shared, storage } = setup();
		await write(await instance(on(shared), storage), 'OLD');
		const before = l2Calls(backend, shared);
		storage.fail.get = storage.fail.put = true;
		const B = await instance(on(shared), storage);
		await withLogs(async () => {
			assert.deepEqual(await B.op({ op: 'get', k: [G] }), { v: [null] });
			await write(B, 'NEW', 'posts\0wp_2');
			await B.op({ op: 'del', k: [G] }); await B.settle(); // this delete reaches no store, so OLD must never be read again
		});
		assert.equal(l2Calls(backend, shared), before);
		storage.fail = {};
		assert.deepEqual(await B.op({ op: 'get', k: ['posts\0wp_3'] }), { v: [null] });
		assert.equal(await readNew(on(shared), storage), null);
	});

	test(`${backend}: a failed token change reports false and the old entry is not read (#3851)`, async () => {
		const { shared, storage } = setup();
		const A = await instance(on(shared), storage);
		await write(A, 'OLD');
		storage.fail.delete = true;
		await withLogs(async () => { assert.equal(await objectCacheBulkChange(A.oc), false); });
		storage.fail = {};
		assert.deepEqual(await A.op({ op: 'get', k: [G] }), { v: [null] });
		assert.equal(await readNew(on(shared), storage), null);
	});

	test(`${backend}: a set that is held over a bulk change stays under the old token (#3851)`, async () => {
		const { shared, storage } = setup();
		const A = await instance(on(shared), storage);
		let held = null;
		const undoLog = { touch() {}, pluginStatusHeld: () => false, cancelDeferred() {}, defer: (fn) => { held = fn; return true; } };
		await objectCacheOp({ op: 'set', k: G, v: 'OLD', ttl: 120 }, A.getEnv, A.oc, newStats(), () => undoLog, 'iso');
		await objectCacheBulkChange(A.oc);
		await write(A, 'OTHER', 'posts\0wp_2'); // the new token is in use
		held(); await A.settle();
		assert.equal(await readNew(on(shared), storage), null);
	});

	test(`${backend}: wp-cli moves the token before and after the run and clears the memory cache (#3851, #3965)`, async () => {
		const { shared, storage } = setup();
		const env = on(shared);
		const A = await instance(env, storage);
		await write(A, 'OLD');
		const seen = [];
		const php = { run: async () => {} };
		const deps = {
			oc: A.oc, dropRuntime() {}, dropRuntimeIdle() {},
			withPhp: (fn) => fn(),
			boot: async () => {
				seen.push((await A.op({ op: 'get', k: [G] })).v[0]); // the command's own PHP
				await write(A, 'DURING');
				return { php };
			},
		};
		await runSiteWpCli(['option', 'get', 'x'], {}, 'https://alpha.example.com', deps).catch(() => {}); // the fake PHP cannot run it
		assert.deepEqual(seen, [null], 'moved before the run');
		assert.deepEqual(await A.op({ op: 'get', k: [G] }), { v: [null] }, 'memory cleared after the run');
		assert.equal(await readNew(env, storage), null, 'moved after the run');
	});

	test(`${backend}: wp-cli does not run when the token cannot move (#3851)`, async () => {
		const { shared, storage } = setup();
		const A = await instance(on(shared), storage);
		storage.fail.delete = true;
		let booted = 0, out;
		await withLogs(async () => { out = await runSiteWpCli(['option', 'get', 'x'], {}, 'https://alpha.example.com', { oc: A.oc, dropRuntime() {}, dropRuntimeIdle() {}, withPhp: (fn) => fn(), boot: async () => { booted++; return {}; } }); });
		assert.equal(booted, 0);
		assert.equal(out.exit, 1);
	});
}

// #5027: approach A has no token in its L2 keys, so only the rollback itself takes back what a WP-CLI run cached.
test('#5027 wp-cli: a rolled back command keeps nothing in the persistent store', async (t) => {
	t.mock.method(console, 'log', () => {});
	const kv = kvStore();
	const del = kv.delete.bind(kv);
	kv.delete = async (k) => { await new Promise((done) => setTimeout(done, 20)); return del(k); }; // slow: the answer must wait for it
	const env = envOn(KV, { kv }, siteVars('alpha'));
	let cached = null;
	const oc = { objectCache: new Map(), objectCacheBytes: 0 };
	const G = 'options:alloptions';
	const op = (o) => objectCacheOp(o, () => env, oc, { ocCalls: 0, ocHits: 0, l2N: 0, l2Ms: 0, l2Hits: 0, ocGroups: {} }, () => null, 'i');
	const piece = () => new ReadableStream({ start(c) { c.close(); } });
	const cli = async () => {
		await op({ op: 'set', k: G, v: 'cm9sbGVkIGJhY2s=', ttl: 300 });
		await ocSettle(oc);
		cached = kv.m.size;
		return { stdout: piece(), stderr: piece(), exitCode: 0 };
	};
	await runSiteWpCli(['option', 'get', 'x'], {}, 'https://alpha.example.com', {
		oc, withPhp: (fn) => fn(), dropRuntime() {}, dropRuntimeIdle() {},
		takeSettle: () => runSettle({ settle: async () => ({ rolledBack: true }) }, () => ocReqForget(oc, () => env)),
		boot: async () => ({ php: { mkdir() {}, writeFile() {}, cli } }),
	});
	assert.equal(cached, 1, 'the run cached it');
	assert.equal(kv.m.size, 0);
});

test('#5027 wp-cli and cron take the same settle, which drops what a rolled back run cached', () => {
	const entry = engineSrc();
	assert.match(entry, /const takeSettle = \(\) => runSettle\(dbHandler, \(\) => ocReqForget\(oc, \(\) => ENV\)\);/);
	assert.match(entry, /const cronCtx = \{[\s\S]*?\n\ttakeSettle,[\s\S]*?\n\};/);
	assert.match(entry, /const wpCliRuntime = \{.*\btakeSettle \};/);
});

// pagefeather#4015: a start where the persistent cache is not in use drops the token, whatever the reason.
for (const backend of ['kv', 'redis']) {
	const on = (shared) => envOn(backend, shared, { ...siteVars('alpha'), ...BUILT_IN_DB });
	const NOT_IN_USE = {
		'OBJECT_CACHE=off': { OBJECT_CACHE: 'off' },
		'an unknown backend': { OBJECT_CACHE_BACKEND: 'other' },
		'no usable store': { OC_KV: undefined, UPSTASH_REDIS_REST_URL: undefined },
	};
	for (const [why, vars] of Object.entries(NOT_IN_USE)) {
		test(`${backend}: on, then ${why}, then on again reads nothing from before (#4015)`, async () => {
			const shared = { kv: kvStore() }, storage = doStorage();
			await write(await instance(on(shared), storage), 'OLD');
			assert.equal(await readNew(on(shared), storage), 'OLD', 'the entry is in the store');
			await withLogs(async () => { await instance({ ...on(shared), ...vars }, storage); });
			assert.equal(await readNew(on(shared), storage), null);
		});
	}
}
for (const [first, second] of [['kv', 'redis'], ['redis', 'kv']]) {
	test(`${first}, then ${second}, then ${first} again reads nothing from before (#4015)`, async () => {
		const shared = { kv: kvStore() }, storage = doStorage();
		const env = (b) => envOn(b, shared, { ...siteVars('alpha'), ...BUILT_IN_DB });
		await write(await instance(env(first), storage), 'OLD');
		assert.equal(await readNew(env(first), storage), 'OLD', 'the entry is in the store');
		await instance(env(second), storage); // no cache call at all: the start alone must do it
		assert.equal(await readNew(env(first), storage), null);
	});
}

// pagefeather#4016: a token change that fails is reported.
for (const op of [{ op: 'flush' }, { op: 'flush_group', g: 'posts\0' }]) {
	test(`${op.op} answers not ok when the token did not change (#4016)`, async () => {
		const shared = { kv: kvStore() }, storage = doStorage();
		const A = await instance(envOn('kv', shared, { ...siteVars('alpha'), ...BUILT_IN_DB }), storage);
		await write(A, 'OLD');
		assert.deepEqual(await A.op(op), { ok: true }, 'the control: a change that works');
		storage.fail.delete = true;
		let reply;
		await withLogs(async () => { reply = await A.op(op); });
		assert.deepEqual(reply, { ok: false });
	});
}
// pagefeather#4026: an object that wakes for its cron alarm has served no request, so there is no request context.
const quietTick = () => new Promise((ok) => setImmediate(ok));
const alarmInstance = async (env, storage) => { const i = await instance(env, storage); i.oc.ocCtx = null; i.oc.ocReq = null; return i; };
for (const backend of ['kv', 'redis']) {
	const setup = async () => {
		const shared = { kv: kvStore() }, storage = doStorage();
		const env = envOn(backend, shared, { ...siteVars('alpha'), ...BUILT_IN_DB });
		const A = await instance(env, storage);
		await write(A, 'OLD');
		assert.equal(await readNew(env, storage), 'OLD');
		return { env, storage, cron: await alarmInstance(env, storage) };
	};

	test(`${backend}: a delete with no request context reaches the store (#4026)`, async () => {
		const { env, storage, cron } = await setup();
		await cron.op({ op: 'del', k: [G] });
		await quietTick();
		assert.equal(await readNew(env, storage), null);
	});

	test(`${backend}: a set with no request context replaces the stored value (#4026)`, async () => {
		const { env, storage, cron } = await setup();
		await cron.op({ op: 'set', k: G, v: 'NEW', ttl: 120 });
		await quietTick();
		assert.equal(await readNew(env, storage), 'NEW');
	});

	test(`${backend}: a refused oversize set with no request context drops the stored value (#4026)`, async () => {
		const { env, storage, cron } = await setup();
		cron.oc.objectCacheCap = 64;
		assert.deepEqual(await cron.op({ op: 'set', k: G, v: 'B'.repeat(100), ttl: 120 }), { ok: false });
		await quietTick();
		assert.equal(await readNew(env, storage), null);
	});

	test(`${backend}: what a failed cron leg cached is dropped from the store with no request context (#4026)`, async () => {
		const { env, storage, cron } = await setup();
		ocReqBegin(cron.oc);
		await cron.op({ op: 'set', k: G, v: 'FROM-FAILED-LEG', ttl: 120 });
		await quietTick();
		ocReqForget(cron.oc, cron.getEnv);
		await quietTick();
		assert.equal(await readNew(env, storage), null);
	});

	test(`${backend}: a flush and a group flush with no request context move the token (#4026)`, async () => {
		for (const op of [{ op: 'flush' }, { op: 'flush_group', g: 'posts\0' }]) {
			const { env, storage, cron } = await setup();
			assert.deepEqual(await cron.op(op), { ok: true });
			assert.equal(await readNew(env, storage), null, op.op);
		}
	});
}

// pagefeather#4056: an in-memory put finishes without waitUntil, so the store here settles only when the test says.
const heldStore = () => {
	const open = [];
	const stay = () => new Promise((ok) => open.push(ok));
	return { kv: { ...kvStore(), put: stay, delete: stay }, release: () => { for (const ok of open.splice(0)) ok(); } };
};
const WRITES = [
	['a set', { op: 'set', k: G, v: 'NEW', ttl: 120 }, OBJECT_CACHE_BYTES],
	['a refused oversize set', { op: 'set', k: G, v: 'B'.repeat(100), ttl: 120 }, 64],
	['a delete', { op: 'del', k: [G] }, OBJECT_CACHE_BYTES],
];

test('a store write is given to the request waitUntil (#4056)', async () => {
	for (const [what, op, cap] of WRITES) {
		const store = heldStore(), given = [];
		const A = isolate(envOn(KV, store, siteVars('alpha')));
		A.oc.objectCacheCap = cap;
		A.oc.ocCtx = { waitUntil: (p) => given.push(p) };
		await A.op(op);
		assert.equal(given.length, 1, what);
		let done = false;
		const settled = given[0].then(() => { done = true; });
		await quietTick();
		assert.equal(done, false, what + ': the promise given is the write that is still open');
		store.release();
		await settled;
	}
});

test('a waitUntil that throws leaves the store write held (#4056)', async () => {
	for (const [what, op, cap] of WRITES) {
		const store = heldStore();
		const A = isolate(envOn(KV, store, siteVars('alpha')));
		A.oc.objectCacheCap = cap;
		A.oc.ocCtx = { waitUntil: () => { throw new Error('the request is over'); } };
		await A.op(op);
		let done = false;
		const settled = ocSettle(A.oc).then(() => { done = true; });
		await quietTick();
		assert.equal(done, false, what);
		store.release();
		await settled;
	}
});

// pagefeather#4048: one request may start 32 store writes. A set past that must not leave the older value readable.
const set = (k, v) => ({ op: 'set', k, v, ttl: 3600 });
const get = (k) => ({ op: 'get', k: [k] });
const key = (i) => 'posts:' + i;
const BACKENDS = [['kv', KV], ['redis', RD]];

for (const [name, backend] of BACKENDS) {
	test(`${name}: a set past the write cap does not leave the older value for another instance (#4048)`, async () => {
		const store = kvStore();
		const env = envOn(backend, { kv: store }, siteVars('alpha'));
		const A = isolate(env);
		await A.op(set(key('x'), 'OLD'));
		await A.settle();
		ocReqBegin(A.oc);
		A.oc.ocL2W.beginRequest();
		for (let i = 0; i < 32; i++) await A.op(set(key(i), 'v'));
		await A.op(set(key('x'), 'NEW'));
		await A.settle();
		assert.notDeepEqual((await isolate(env).op(get(key('x')))).v, ['OLD']);
	});

	test(`${name}: with a token, a request with many capped sets leaves every older value behind (#4048)`, async () => {
		const store = kvStore(), storage = doStorage(), N = 300;
		const env = envOn(backend, { kv: store }, { ...siteVars('alpha'), ...BUILT_IN_DB });
		const first = await instance(env, storage);
		for (let i = 0; i < N; i += 30) {
			ocReqBegin(first.oc);
			first.oc.ocL2W?.beginRequest();
			for (let j = i; j < i + 30; j++) await first.op(set(key(j), 'OLD'));
			await first.settle();
		}
		const A = await instance(env, storage); // another instance: it knows nothing of what the store holds
		const before = storage.m.get(OC_TOKEN_STORAGE_KEY);
		const lines = await withLogs(async () => { for (let i = N - 1; i >= 0; i--) await A.op(set(key(i), 'NEW')); });
		await A.settle();
		const B = await instance(env, storage);
		for (let i = 0; i < N; i++) assert.notDeepEqual((await B.op(get(key(i)))).v, ['OLD'], key(i));
		assert.notEqual(storage.m.get(OC_TOKEN_STORAGE_KEY), before);
		assert.equal(lines.filter((l) => l.includes('oc-l2-capped-token')).length, 1);
	});

	test(`${name}: a cold request that reads misses and sets many keys deletes nothing (#4048)`, async () => {
		const store = kvStore();
		const env = envOn(backend, { kv: store }, siteVars('alpha'));
		const A = isolate(env);
		for (let i = 0; i < 32; i++) await A.op(set(key(i), 'v')); // the write cap is spent
		for (let i = 32; i < 40; i++) { await A.op(get(key(i))); await A.op(set(key(i), 'v')); }
		await A.settle();
		assert.equal(A.oc.ocL2W.counts.capped, 8);
		assert.equal(A.oc.ocL2W.counts.dropped, 0);
	});
}

test('a store read that failed is not a miss: the capped set still deletes (#4048)', async () => {
	const store = kvStore();
	const env = envOn(KV, { kv: { ...store, get: async () => { throw new Error('KV GET failed'); } } }, siteVars('alpha'));
	const A = isolate(env);
	for (let i = 0; i < 32; i++) await A.op(set(key(i), 'v'));
	await A.op(get(key('x')));
	await A.op(set(key('x'), 'NEW'));
	await A.settle();
	assert.equal(A.oc.ocL2W.counts.dropped, 1);
});

test('a Redis read that was not made is not a miss: the capped set still deletes (#4048)', async () => {
	const env = envOn(RD, { kv: kvStore() }, siteVars('alpha'));
	const A = isolate(env);
	for (let i = 0; i < 32; i++) await A.op(set(key(i), 'v'));
	A.oc.redisDown = true;
	await A.op(get(key('x')));
	await A.op(set(key('x'), 'NEW'));
	await A.settle();
	assert.equal(A.oc.ocL2W.counts.dropped, 1);
});

test('wp_cache_flush and wp_cache_flush_group return false when the bridge says not ok (#4016)', () => {
	const code = `function post_message_to_js($j) { return json_encode(array('ok' => (bool) $GLOBALS['ok'])); }
		function is_multisite() { return false; } function get_current_blog_id() { return 1; } function wp_suspend_cache_addition() { return false; }
		require $argv[1]; $c = new JS_Object_Cache(); $out = array();
		foreach (array(1, 0) as $GLOBALS['ok']) { array_push($out, $c->flush(), $c->flush_group('posts')); }
		echo json_encode($out);`;
	const out = execFileSync('php', ['-r', code, '--', join(HERE, '..', 'php', 'object-cache-js.php')], { encoding: 'utf8' });
	assert.deepEqual(JSON.parse(out), [true, true, false, false]);
});
// A runtime where the WP-CLI command succeeds.
const fakeCli = () => ({ writeFile() {}, mkdir() {}, mkdirTree() {}, isDir: () => true, fileExists: () => true, cli: async () => ({ stdout: null, stderr: null, exitCode: Promise.resolve(0) }) });
test('wp-cli says so when the token does not change after the command (#4016)', async () => {
	const shared = { kv: kvStore() }, storage = doStorage();
	const A = await instance(envOn('kv', shared, { ...siteVars('alpha'), ...BUILT_IN_DB }), storage);
	const deps = {
		oc: A.oc, dropRuntime() {}, dropRuntimeIdle() {}, withPhp: (fn) => fn(),
		boot: async () => { storage.fail.delete = true; return { php: fakeCli() }; },
	};
	let out;
	await withLogs(async () => { out = await runSiteWpCli(['option', 'get', 'x'], {}, 'https://alpha.example.com', deps); });
	assert.notEqual(out.exit, 0, JSON.stringify(out));
	assert.match(out.stderr, /object cache token/);
});

// /_install on the real request handler, with a fake runtime.
const install = async (oc, storage, { failAfter = false } = {}) => {
	let runs = 0;
	const php = {
		writeFile() {},
		run: async () => { runs++; if (failAfter) storage.fail.delete = true; return { text: '{"installed":true}', errors: '' }; },
		[__private__dont__use]: { HEAPU8: { length: 0 } },
	};
	const state = {
		oc, rt: { bootOrigin: 'https://alpha.example.com', bootPromise: Promise.resolve({ php, handler: {}, bootMs: 0 }) },
		siteOrigin: (_env, url) => url.origin, dropRuntime() {}, dropRuntimeIdle() {}, runtimeDrops: 0,
		dbState: {}, sqlMeter: { reset() {} }, r2State: {}, packs: { storage: null }, lfs: {}, purge: {}, mailState: { pendingEmails: [] },
		stats: { calls: 0, ms: 0, failures: [], log: [], dbTables: {}, ocGroups: {}, inflates: 0, inflateBytes: 0, reinflates: 0, r2: {}, rowsRead: 0, rowsWritten: 0 },
	};
	const req = new Request('https://alpha.example.com/_install', { method: 'POST' });
	const res = await handleInner(state, req, {}, new URL(req.url), true, 0, { inObject: true, waitUntil() {} });
	return { runs, status: res.status, body: await res.json() };
};
test('/_install does not run the installer when the first token change fails (#4016)', async () => {
	const storage = doStorage();
	const A = await instance(envOn('kv', { kv: kvStore() }, { ...siteVars('alpha'), ...BUILT_IN_DB }), storage);
	const ok = await install(A.oc, storage);
	assert.deepEqual([ok.runs, ok.status], [1, 200], 'the control');
	storage.fail.delete = true;
	let r;
	await withLogs(async () => { r = await install(A.oc, storage); });
	assert.equal(r.runs, 0);
	assert.ok(r.status >= 500, String(r.status));
	assert.match(r.body.errors, /object cache token/);
});
test('/_install says so when the token does not change after the install (#4016)', async () => {
	const storage = doStorage();
	const A = await instance(envOn('kv', { kv: kvStore() }, { ...siteVars('alpha'), ...BUILT_IN_DB }), storage);
	let r;
	await withLogs(async () => { r = await install(A.oc, storage, { failAfter: true }); });
	assert.equal(r.runs, 1);
	assert.ok(r.status >= 500, String(r.status));
	assert.match(r.body.errors, /object cache token/);
});

test('the object attaches its storage, and import and install move the token (#3851)', () => {
	const read = (f) => readFileSync(join(HERE, '..', f), 'utf8');
	assert.match(read('index.js'), /if \(env\.DB_IN_DO === 'on'\) this\.#engine\.attachStorage\(ctx\.storage, env\);/);
	assert.match(read('index.js'), /const wpCliRuntime = \{[^}]*\boc\b[^}]*\};/);
	assert.match(read('index/object-request.mjs'), /if \(!\(await objectCacheBulkChange\(oc\)\)\) throw [^\n]*\n\s*const done = await importKeysOff\(sql, this\.ctx\.storage, \(\) => importInto\(/); // #5196: the load is inside importKeysOff
	assert.equal(read('index/php-request.mjs').split('await objectCacheBulkChange(oc)').length - 1, 2, 'before and after INSTALL');
});
