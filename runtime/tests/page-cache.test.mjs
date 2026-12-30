// node --test runtime/tests/page-cache.test.mjs (#1998)
// runtime/index/page-cache.mjs holds the edge-cache header decision, the gateway purge scheduling and the versioned
// pages request, moved out of index.js. State comes in as parameters: the purge object, ENV, the db handler.
import test from 'node:test';
import { engineSrc } from './engine-src.mjs';
import assert from 'node:assert/strict';
import * as mod from '../index/page-cache.mjs';
import { purgeCtx, schedulePurge, kickPurge, pageCacheHeaders, versionedPagesRequest } from '../index/page-cache.mjs';

const get = (url, init) => new Request(url, init);
const run = (req, r, env = {}, failed) => {
	const out = new Headers();
	pageCacheHeaders(req, new URL(req.url), r, out, env, failed);
	return out;
};
const ok200 = { httpStatusCode: 200, headers: {} };

test('the module exports exactly the moved functions', () => {
	assert.deepEqual(Object.keys(mod).sort(), ['kickPurge', 'notStored', 'pageCacheHeaders', 'purgeCtx', 'schedulePurge', 'versionedPagesRequest']);
});

test('pageCacheHeaders: a guest 200 is stored at the edge (gate ON)', () => {
	const out = run(get('https://shop.example/'), ok200);
	assert.match(out.get('cloudflare-cdn-cache-control'), /^max-age=120, /);
	assert.equal(out.get('cache-control'), 'no-cache');
	assert.equal(out.get('cache-tag'), 'wp-pages');
});

test('pageCacheHeaders: each condition that must keep a page out of the cache does (gate OFF)', () => {
	const noStore = (out) => assert.equal(out.get('cloudflare-cdn-cache-control'), 'no-store');
	noStore(run(get('https://shop.example/'), ok200, {}, 1));
	noStore(run(get('https://shop.example/'), ok200, {}, 3));
	noStore(run(get('https://shop.example/'), { httpStatusCode: 500, headers: {} }));
	noStore(run(get('https://shop.example/'), { httpStatusCode: 200, headers: { 'set-cookie': 'a=b' } }));
	noStore(run(get('https://shop.example/'), { httpStatusCode: 200, headers: { 'cache-control': 'no-cache, private' } }));
	noStore(run(get('https://shop.example/', { headers: { cookie: 'wordpress_logged_in_x=1' } }), ok200));
	noStore(run(get('https://shop.example/', { headers: { authorization: 'Bearer x' } }), ok200));
	noStore(run(get('https://shop.example/', { method: 'POST' }), ok200));
	noStore(run(get('https://shop.example/'), ok200, { PAGE_CACHE_TTL: '0' }));
	for (const status of [301, 404]) assert.match(run(get('https://shop.example/x'), { httpStatusCode: status, headers: {} }).get('cloudflare-cdn-cache-control'), /^max-age=/);
});

test('pageCacheHeaders: the browser is never left a copy of a page the edge refused', () => {
	assert.equal(run(get('https://shop.example/'), ok200, {}, 1).get('cache-control'), 'private, no-store');
	const out = new Headers({ 'cache-control': 'no-cache, private' });
	pageCacheHeaders(get('https://shop.example/'), new URL('https://shop.example/'), { httpStatusCode: 200, headers: { 'cache-control': 'no-cache, private' } }, out, {}, 0);
	assert.equal(out.get('cache-control'), 'no-cache, private, no-store');
});

test('pageCacheHeaders: the product mark is removed from every answer, cached or not', async () => {
	const { PRODUCT_PAGE_HEADER } = await import('../page-cache-ttl.mjs');
	for (const failed of [0, 1]) {
		const out = new Headers({ [PRODUCT_PAGE_HEADER]: '1' });
		pageCacheHeaders(get('https://shop.example/'), new URL('https://shop.example/'), ok200, out, {}, failed);
		assert.equal(out.has(PRODUCT_PAGE_HEADER), false);
	}
});

const fakeCtx = () => {
	const c = { waits: [], purges: 0, waitUntil(p) { c.waits.push(p); }, exports: { Pages: { purge: async (tags) => { c.purges++; c.tags = tags; return { ok: true }; } } } };
	return c;
};

test('schedulePurge: makes the purger once, on the object it is given, and asks it', async () => {
	const purge = { purgeRequested: false, gatewayPurger: null };
	const ctx = fakeCtx();
	schedulePurge(ctx, {}, purge);
	const first = purge.gatewayPurger;
	assert.ok(first && typeof first.ask === 'function');
	await Promise.all(ctx.waits);
	assert.equal(ctx.purges, 1);
	assert.deepEqual(ctx.tags, ['wp-pages']);
	schedulePurge(ctx, {}, purge);
	assert.equal(purge.gatewayPurger, first, 'the purger is kept on the object');
	assert.equal(purge.purgeRequested, false, 'schedulePurge does not touch purgeRequested');
	const other = { purgeRequested: false, gatewayPurger: null };
	schedulePurge(fakeCtx(), {}, other);
	assert.notEqual(other.gatewayPurger, first, 'no state is held in the module: another object gets its own purger');
});

test('kickPurge: reads the live purger on the object; sends only a pending purge, and only with exports', () => {
	let kicked = 0, state = { pending: true }, got = null;
	const purge = { gatewayPurger: null };
	const ctx = fakeCtx();
	kickPurge(ctx, {}, purge);
	assert.equal(kicked, 0, 'no purger yet: nothing');
	purge.gatewayPurger = { state: () => state, kick: (c) => { kicked++; got = c; } };
	kickPurge(ctx, {}, purge);
	assert.equal(kicked, 1);
	assert.equal(typeof got.waitUntil, 'function');
	assert.equal(typeof got.purge, 'function');
	state = { pending: false };
	kickPurge(ctx, {}, purge);
	assert.equal(kicked, 1, 'not pending: nothing');
	state = { pending: true };
	kickPurge({ waitUntil() {} }, {}, purge);
	kickPurge(null, {}, purge);
	assert.equal(kicked, 1, 'no ctx.exports: nothing');
	purge.gatewayPurger = { state: () => ({ pending: true }), kick: () => { kicked += 10; } };
	kickPurge(ctx, {}, purge);
	assert.equal(kicked, 11, 'a purger swapped in after the first call is the one read');
});

test('purgeCtx: purges the wp-pages tag; hands off to the purge object only on the object route', async () => {
	const ctx = fakeCtx();
	const local = purgeCtx(ctx, undefined);
	assert.equal(local.handOff, undefined);
	await local.purge();
	assert.deepEqual(ctx.tags, ['wp-pages']);
	assert.equal(purgeCtx(ctx, null).handOff, undefined);
	let named = null, asked = null;
	const env = { A_CRON: 'on', PHP_RUNTIME: { idFromName: (n) => { named = n; return 'id'; }, get: (id) => ({ requestPurge: async (o) => { asked = { id, o }; return 'object'; } }) } };
	const routed = purgeCtx(ctx, env);
	assert.equal(typeof routed.handOff, 'function');
	assert.equal(await routed.handOff(), 'object');
	assert.equal(named, 'purge');
	assert.deepEqual(asked, { id: 'id', o: { purgeOnly: true } });
	assert.equal(purgeCtx(ctx, { PHP_RUNTIME: env.PHP_RUNTIME }).handOff, undefined, 'A_CRON off: local route');
});

test('versionedPagesRequest: the version is set on the URL; a failed read is null', async () => {
	const lines = [];
	const log = console.log;
	console.log = (s) => lines.push(JSON.parse(s));
	try {
		const seen = [];
		const db = { oneShot: async (env, sql) => { seen.push({ env, sql }); return { ok: true, rows: [['41']] }; } };
		const env = { PHP_ENV: JSON.stringify({ WP_TABLE_PREFIX: 'shop_' }) };
		const h = new Headers({ 'x-keep': '1' });
		const r = await versionedPagesRequest(get('https://shop.example/a?b=1'), h, env, db);
		assert.equal(new URL(r.url).searchParams.get('__pcv'), '41');
		assert.equal(new URL(r.url).searchParams.get('b'), '1');
		assert.equal(r.headers.get('x-keep'), '1');
		assert.equal(seen[0].env, env);
		assert.match(seen[0].sql, /shop_skyph_page_version/);
		assert.equal(lines.at(-1).m, 'pcv');
		assert.equal(lines.at(-1).ok, true);
		assert.equal(lines.at(-1).v, '41');
		const bad = { oneShot: async () => ({ ok: false, error: 'down' }) };
		assert.equal(await versionedPagesRequest(get('https://shop.example/'), h, {}, bad), null);
		assert.equal(lines.at(-1).ok, false);
		const throws = { oneShot: async () => { throw new Error('boom'); } };
		assert.equal(await versionedPagesRequest(get('https://shop.example/'), h, {}, throws), null);
		assert.match(lines.at(-1).error, /boom/);
		const empty = { oneShot: async () => ({ ok: true, rows: [] }) };
		assert.equal(await versionedPagesRequest(get('https://shop.example/'), h, {}, empty), null);
	} finally { console.log = log; }
});

test('pageCacheHeaders: each of no-cache, no-store and private alone keeps the page out of the edge cache', () => {
	for (const cc of ['no-cache', 'no-store', 'private']) {
		const out = run(get('https://shop.example/'), { httpStatusCode: 200, headers: { 'cache-control': cc } });
		assert.equal(out.get('cloudflare-cdn-cache-control'), 'no-store', cc + ' alone');
	}
	assert.match(run(get('https://shop.example/'), { httpStatusCode: 200, headers: { 'cache-control': 'public, max-age=60' } }).get('cloudflare-cdn-cache-control'), /^max-age=120/, 'control: a public answer is stored');
});

test('index.js: every call of the moved functions passes ENV and the purge object, and the per-request reset stays', () => {
	const src = engineSrc();
	const calls = (name) => [...src.matchAll(new RegExp('(?<!function )\\b' + name + '\\(([^;\\n]*)', 'g'))].map((m) => m[1]);
	const sp = calls('schedulePurge');
	assert.equal(sp.length, 3, 'three schedulePurge calls: ' + JSON.stringify(sp));
	assert.equal(sp.filter((a) => /^ctx, ENV, purge\)/.test(a)).length, 1);
	assert.equal(sp.filter((a) => /^ctx, workerState\.ENV, purge\)/.test(a)).length, 1);
	assert.equal(sp.filter((a) => /^oc\.ocCtx, ctx\.env, ctx\.purge\)/.test(a)).length, 1);
	assert.deepEqual(calls('kickPurge').map((a) => a.replace(/\).*$/, '')), ['ctx, worker.ENV, worker.purge']);
	const vp = calls('versionedPagesRequest');
	assert.equal(vp.length, 2);
	assert.equal(vp.filter((a) => /^req, h, env, dbHandler\)/.test(a)).length, 1);
	assert.equal(vp.filter((a) => /^req, h, ctx\.env, ctx\.dbHandler\)/.test(a)).length, 1);
	// handleMessage sets the flag; handleInner clears it once per request, after the body-size refusal and before PHP runs.
	assert.equal(src.split('purge.purgeRequested = true;').length - 1, 1);
	assert.equal(src.split('purge.purgeRequested = false;').length - 1, 1);
	assert.match(src, /status: 413 \}\);\n\t+purge\.purgeRequested = false;\n\t+mailState\.pendingEmails = \[\];\n\t+mailState\.emailDueRequest = false;/, 'the reset is in the per-request setup');
});
