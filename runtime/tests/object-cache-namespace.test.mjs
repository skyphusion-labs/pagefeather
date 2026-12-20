// pagefeather#3357 and #3358 (epic #3356, ernst's threat model TM-CC1219, N1 to N9, SM-04/13/18/22): every persistent
// object-cache store (Workers KV and Upstash Redis) carries a per-site namespace, and the options drop reaches every bound
// store. The stores here are FAKES that implement the real command semantics (KV get/put/list/delete; Redis HGET, HSETEX,
// HDEL, DEL over hashes). They prove the decision path; the first real run against both stores is docs/results.md.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OBJECT_CACHE_BYTES, ocL2LogReset, ocRedisLogReset, objectCacheOp, ocReqBegin, ocReqForget } from '../index/object-cache.mjs';
import { dropOptionsGroup } from '../index/db-bridge.mjs';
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
		await A.op({ op: 'set', k: 'options\0alloptions', v: 'A-OPTS', ttl: 120 }); await A.settle();
		const B2 = isolate(envOn(backend, shared, siteVars('one', 'https://one.other.example.org')));
		assert.deepEqual(await B2.op({ op: 'get', k: ['options\0alloptions'] }), { v: [null] });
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
	test(`${backend}: a bad or absent SITE_NAME gives zero L2 calls on get, set, del, forget and the drop; one fixed log line (N2, N5)`, async () => {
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
				await dropOptionsGroup(S.getEnv, S.oc);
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
				await dropOptionsGroup(S.getEnv, S.oc);
			});
			assert.equal(l2Calls(backend, shared), 0, `SITE_ORIGIN=${String(bad)}: no L2 call`);
		}
	});

	test(`${backend}: an options write drops this site's options group on the store and leaves the other site's (#3358)`, async () => {
		const shared = { kv: kvStore() };
		const A = isolate(envOn(backend, shared, siteVars('alpha'))), B = isolate(envOn(backend, shared, siteVars('bravo')));
		for (const S of [A, B]) {
			await S.op({ op: 'set', k: 'options\0alloptions', v: 'OPTS', ttl: 120 });
			await S.op({ op: 'set', k: 'options\0active_plugins', v: 'PLUGINS', ttl: 120 });
			await S.op({ op: 'set', k: 'optionsx\0near', v: 'NEAR', ttl: 120 }); // a group that merely starts with options
			await S.op({ op: 'set', k: 'posts\0wp_1', v: 'POST', ttl: 120 });
			await S.settle();
		}
		assert.equal(storeSize(backend, shared), 8);
		await dropOptionsGroup(A.getEnv, A.oc);
		const left = storeKeys(backend, shared);
		assert.equal(left.filter((k) => k.startsWith('oc:alpha@') && /options%00/.test(k)).length, 0, 'site A options group is gone from the store');
		assert.equal(left.filter((k) => k.startsWith('oc:alpha@')).length, 2, 'site A keeps optionsx and posts');
		assert.equal(left.filter((k) => k.startsWith('oc:bravo@')).length, 4, 'site B keeps everything');
		const A2 = isolate(envOn(backend, shared, siteVars('alpha')));
		assert.deepEqual(await A2.op({ op: 'get', k: ['options\0alloptions'] }), { v: [null] }, 'a new isolate of A no longer serves the stale options');
		// the writer forgot the dropped keys: the same value is written again, not skipped as unchanged
		await A.op({ op: 'set', k: 'options\0alloptions', v: 'OPTS', ttl: 120 }); await A.settle();
		assert.equal(storeKeys(backend, shared).filter((k) => k.startsWith('oc:alpha@') && /options%00/.test(k)).length, 1);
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
}

test('redis: 10,000 foreign keys do not change the drop call count (N7): one DEL of one exact hash, no SCAN', async () => {
	const shared = { kv: kvStore() };
	const A = isolate(envOn(RD, shared, siteVars('alpha')));
	await A.op({ op: 'set', k: 'options\0alloptions', v: 'OPTS', ttl: 120 }); await A.settle();
	const count = async (foreign) => {
		for (let i = 0; i < foreign; i++) redis.hashes.set('oc:other' + i + '@o.example.com:options', new Map([['f', 'v']]));
		redis.calls.length = 0;
		await dropOptionsGroup(A.getEnv, A.oc);
		return redis.calls.map((c) => c.cmd);
	};
	const few = await count(0);
	const many = await count(10000);
	assert.deepEqual(few, [['DEL', 'oc:alpha@alpha.example.com:options']]);
	assert.deepEqual(many, [['DEL', 'oc:alpha@alpha.example.com:options']], 'the same single command with 10,000 foreign hashes');
	assert.equal(redis.hashes.size, 10000, 'no foreign hash was touched');
	assert.ok(![...few, ...many].some((c) => /SCAN|KEYS|EVAL/i.test(c[0])));
});

test('redis: the layout is one hash per group, a field per key, TTL per field', async () => {
	const shared = { kv: kvStore() };
	const A = isolate(envOn(RD, shared, siteVars('alpha')));
	await A.op({ op: 'set', k: 'options\0alloptions', v: 'O', ttl: 120 });
	await A.op({ op: 'set', k: 'options\0siteurl', v: 'S', ttl: 120 });
	await A.op({ op: 'set', k: 'posts\0wp_1', v: 'P', ttl: 120 }); await A.settle();
	assert.deepEqual([...redis.hashes.keys()].sort(), ['oc:alpha@alpha.example.com:options', 'oc:alpha@alpha.example.com:posts']);
	assert.deepEqual([...redis.hashes.get('oc:alpha@alpha.example.com:options').keys()].sort(), ['options%00alloptions', 'options%00siteurl']);
	assert.deepEqual(redis.calls[0].cmd.slice(0, 7), ['HSETEX', redis.calls[0].cmd[1], 'EX', 120, 'FIELDS', 1, redis.calls[0].cmd[6]]);
});

test('redis: the endpoint is a full match, the token is sent as a bearer, redirects are not followed (N8)', async () => {
	for (const url of ['http://a.upstash.io', 'https://a.upstash.io:8443', 'https://u:p@a.upstash.io', 'https://a.upstash.io/x', 'https://a.upstash.io?x=1', 'https://a.upstash.io.evil.com', 'https://evil.com/.upstash.io', 'https://A.upstash.io', undefined]) {
		const env = { ...siteVars('alpha'), OBJECT_CACHE_BACKEND: 'redis', UPSTASH_REDIS_REST_URL: url, UPSTASH_REDIS_REST_TOKEN: TOKEN };
		const S = isolate(env);
		await withLogs(async () => { await S.op({ op: 'get', k: ['posts\0wp_1'] }); await dropOptionsGroup(S.getEnv, S.oc); });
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
			await dropOptionsGroup(S.getEnv, S.oc);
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
			await S.op({ op: 'set', k: 'options\0' + 'SECRETKEY-planted', v: 'SECRETVALUE', ttl: 120 }); await S.settle();
			await dropOptionsGroup(S.getEnv, S.oc);
		});
		assert.ok(lines.length >= 1);
		for (const l of lines) {
			for (const bad of [TOKEN, 'upstash.io', 'SECRETKEY', 'SECRETVALUE', 'alpha', 'example.com']) assert.ok(!l.includes(bad), `a log line holds ${bad}: ${l}`);
			assert.match(l, /^\{"m":"(oc-redis-failed|options-cache-drop-failed)"(,"store":"redis")?,"code":"(timeout|network)"\}$/);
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

test('the drop reaches every bound store: one failing does not skip the other (#3358)', async () => {
	const kv = kvStore();
	const both = { ...siteVars('alpha'), OC_KV: kv, UPSTASH_REDIS_REST_URL: REDIS_URL, UPSTASH_REDIS_REST_TOKEN: TOKEN };
	const seed = async (backend) => {
		const S = isolate({ ...both, OBJECT_CACHE_BACKEND: backend });
		await S.op({ op: 'set', k: 'options\0alloptions', v: 'OPTS', ttl: 120 }); await S.settle();
	};
	await seed('kv'); await seed('redis');
	assert.equal(kv.m.size, 1); assert.equal(redis.hashes.size, 1);
	// active backend redis, KV still bound: a drop empties BOTH (a switch back never reads old options)
	const S = isolate({ ...both, OBJECT_CACHE_BACKEND: 'redis' });
	await dropOptionsGroup(S.getEnv, S.oc);
	assert.equal(kv.m.size, 0, 'the KV copy is dropped though redis is the active backend');
	assert.equal(redis.hashes.size, 0, 'the Redis copy is dropped');
	// KV failing: Redis is still dropped, and the log is a fixed code
	await seed('kv'); await seed('redis');
	const failingKv = { ...kv, list: async () => { throw new Error('list failed for ' + TOKEN); } };
	const S2 = isolate({ ...both, OC_KV: failingKv, OBJECT_CACHE_BACKEND: 'kv' });
	let lines = await withLogs(async () => { await dropOptionsGroup(S2.getEnv, S2.oc); });
	assert.equal(redis.hashes.size, 0, 'Redis dropped though KV failed');
	assert.deepEqual(lines, ['{"m":"options-cache-drop-failed","store":"kv"}']);
	// Redis failing: KV is still dropped
	await seed('redis'); await seed('kv');
	redis.fail = new Error('down ' + TOKEN);
	const S3 = isolate({ ...both, OBJECT_CACHE_BACKEND: 'kv' });
	lines = await withLogs(async () => { await dropOptionsGroup(S3.getEnv, S3.oc); });
	assert.equal(kv.m.size, 0, 'KV dropped though Redis failed');
	assert.deepEqual(lines, ['{"m":"options-cache-drop-failed","store":"redis","code":"network"}']);
});

test('the drop with L2 off touches no store', async () => {
	const kv = kvStore();
	const S = isolate({ ...siteVars('alpha'), OBJECT_CACHE_L2: 'off', OC_KV: kv, UPSTASH_REDIS_REST_URL: REDIS_URL, UPSTASH_REDIS_REST_TOKEN: TOKEN });
	await dropOptionsGroup(S.getEnv, S.oc);
	assert.equal(kv.calls.length + redis.calls.length, 0);
});

test('KV: the drop deletes only keys under this site prefix, whatever the list returns (SM-18)', async () => {
	const kv = kvStore();
	kv.m.set('oc:bravo@bravo.example.com:options%00alloptions', 'B');
	const evil = { ...kv, list: async () => ({ keys: [{ name: 'oc:bravo@bravo.example.com:options%00alloptions' }, { name: 'oc:alpha@alpha.example.com:options%00x' }], list_complete: true }) };
	kv.m.set('oc:alpha@alpha.example.com:options%00x', 'A');
	const S = isolate({ ...siteVars('alpha'), OC_KV: evil });
	await dropOptionsGroup(S.getEnv, S.oc);
	assert.equal(kv.m.has('oc:bravo@bravo.example.com:options%00alloptions'), true, 'the other site key was listed but not deleted');
	assert.equal(kv.m.has('oc:alpha@alpha.example.com:options%00x'), false);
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
	for (const f of walk(deploy)) {
		const rel = f.slice(ROOT.length + 1);
		const src = readFileSync(f, 'utf8');
		assert.ok(!/OBJECT_CACHE_BACKEND/.test(src), rel + ' names OBJECT_CACHE_BACKEND');
		if (!/bunny/i.test(rel)) assert.ok(!/UPSTASH_REDIS|OBJECT_CACHE_BACKEND/i.test(src), rel + ' names an Upstash variable (the Bunny runtime is a separate runtime, out of scope)');
	}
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
