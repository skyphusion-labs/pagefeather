import { engineSrc } from './engine-src.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selfFetchRoute, selfFetchPoolAvailable, SELF_REFUSAL_GUARD, SELF_REFUSAL_OBJECT, SELF_REFUSAL_NO_POOL, SELF_REFUSAL_CAPPED } from '../self-fetch.mjs';

// #1157: url-details for the site's own URL answered 404 no_response on cf759hw, where stock passes.
const base = { sameHost: true, inObject: false, overflowed: false, poolAvailable: true, capped: false };
test('#1157 another host takes the normal path', () => {
	assert.equal(selfFetchRoute({ ...base, sameHost: false }).route, 'out');
	assert.equal(selfFetchRoute({ ...base, sameHost: false, inObject: true, poolAvailable: false }).route, 'out');
});
test('#1157 the site own host on the approach A Worker with the pool goes to a pool object', () => {
	assert.deepEqual(selfFetchRoute(base), { route: 'pool' });
});
test('#1157 recursion guard: a request a pool object runs never calls the pool again', () => {
	assert.deepEqual(selfFetchRoute({ ...base, inObject: true, overflowed: true }), { route: 'refuse', why: SELF_REFUSAL_GUARD });
});
test('#1157 in any other object (cron object, DO tier site object) a self-request is still refused', () => {
	assert.deepEqual(selfFetchRoute({ ...base, inObject: true }), { route: 'refuse', why: SELF_REFUSAL_OBJECT });
});
test('#1157 no pool, or the held cap reached: refused, never global fetch()', () => {
	assert.deepEqual(selfFetchRoute({ ...base, poolAvailable: false }), { route: 'refuse', why: SELF_REFUSAL_NO_POOL });
	assert.deepEqual(selfFetchRoute({ ...base, capped: true }), { route: 'refuse', why: SELF_REFUSAL_CAPPED });
});
test('#1157 the pool is available on the same condition as the overflow dispatch', () => {
	const env = { PHP_RUNTIME: {} };
	assert.equal(selfFetchPoolAvailable(env, { on: true }), true);
	assert.equal(selfFetchPoolAvailable(env, { on: false }), false);
	assert.equal(selfFetchPoolAvailable({}, { on: true }), false);
	assert.equal(selfFetchPoolAvailable({ ...env, PHP_IN_DO: 'on' }, { on: true }), false);
	assert.equal(selfFetchPoolAvailable({ ...env, DB_IN_DO: 'on' }, { on: true }), false);
});
test('#1157 index.js: every bridge hop asks selfFetchRoute, sends pool hops through toPhpObject, and logs self-fetch', () => {
	const src = engineSrc();
	assert.match(src, /const self = selfFetchRoute\(\{ sameHost: isSelfHost\(url, ctx\), inObject: Boolean\(oc\.ocCtx && oc\.ocCtx\.inObject\), overflowed: Boolean\(oc\.ocCtx && oc\.ocCtx\.overflowed\), poolAvailable: selfFetchPoolAvailable\(ctx\.env, ovs\), capped: overHeld\(ovs, ctx\.ovHeld\)(, cacheAvailable: Boolean\(oc\.ocCtx && !oc\.ocCtx\.inObject && oc\.ocCtx\.exports && oc\.ocCtx\.exports\.Pages\))? \}\);/); // #1157 after #1298: cacheAvailable is the one input added, last
	assert.match(src, /res = self\.route === 'pool' \? \(await selfFetchFromCache\(url, method, headers, signal, ctx\)\) \|\| \(await selfFetchOnPool\(url, method, headers, body, signal, ctx, beforeSend\)\) : (self\.route === 'cache' \? await selfFetchCacheOrRefuse\(url, method, headers, signal, self\.missWhy, ctx\) : )?await fetch\(url, \{ method, headers, body, redirect: 'manual', signal \}\);/); // #1170 lever: the cache first; #1157 after #1298: the cache route between
	assert.match(src, /toPhpObject\(new Request\(url, \{ method, headers: selfHeaders\(headers\), body, signal, redirect: 'manual' \}\), ctx\.env, url, null, \{ name: SELF_FETCH_OBJECT, hint: ovs\.hint, overflow: true, callId \}\)/);
	assert.match(src, /m: 'self-fetch'/);
	const refusal = src.match(/^function httpRefusal\(url, ctx\) \{\n[\s\S]*?^\}/m);
	assert.ok(refusal, 'httpRefusal exists');
	assert.doesNotMatch(refusal[0], /if \((?:(?:ctx|rt)\.)?bootOrigin && url\.hostname === new URL\((?:(?:ctx|rt)\.)?bootOrigin\)\.hostname\)/, 'the old blanket refusal is gone');
});
test('the Worker HTTP context reads live state and updates the shared held count', () => {
	const declaration = engineSrc().match(/^const httpContext = \{\n[\s\S]*?^\};/m);
	assert.ok(declaration, 'the Worker declares httpContext');
	// Evaluate the shipped declaration with stand-ins for the Worker bindings.
	const { ctx, replace, held } = new Function(`
		const oc = {}, dbState = {}, stats = {}, purge = {}, ISOLATE_ID = 'fixture';
		function toPhpObject() {}
		const rt = { bootOrigin: null };
		let ENV = {}, dbHandler = null, runCallId = null, ovHeld = 0;
		${declaration[0]}
		return {
			ctx: httpContext,
			replace(env, handler, origin, callId, count) {
				ENV = env;
				dbHandler = handler;
				rt.bootOrigin = origin;
				runCallId = callId;
				ovHeld = count;
			},
			held: () => ovHeld,
		};
	`)();

	const env = { PHP_RUNTIME: {} }, handler = {};
	replace(env, handler, 'https://shop.example', 'request-1', 2);
	assert.equal(ctx.env, env);
	assert.equal(ctx.dbHandler, handler);
	assert.equal(ctx.bootOrigin, 'https://shop.example');
	assert.equal(ctx.runCallId, 'request-1');
	assert.equal(ctx.ovHeld, 2);
	ctx.ovHeld++;
	assert.equal(held(), 3);
	ctx.ovHeld--;
	assert.equal(held(), 2);
});
test('#1157 same-isolate guard: an object finds an in-flight hop of its own isolate and answers at once', async () => {
	const { selfFetchCalls, selfFetchSameIsolate } = await import('../self-fetch.mjs');
	selfFetchCalls.add('c1');
	assert.equal(selfFetchSameIsolate(true, 'c1'), true);
	assert.equal(selfFetchSameIsolate(false, 'c1'), false, 'only an overflowed request');
	assert.equal(selfFetchSameIsolate(true, 'c2'), false, 'another isolate (the live pool) never has the id');
	assert.equal(selfFetchSameIsolate(true, null), false);
	selfFetchCalls.delete('c1');
	assert.equal(selfFetchSameIsolate(true, 'c1'), false);
	const src = engineSrc();
	assert.match(src, /if \(selfFetchSameIsolate\(overflowed, raw\.headers\.get\(CALL_HEADER\)\)\) \{\n\t+return new Response\(null, \{ status: 503, headers: \{ \[SELF_SAME_ISOLATE_HEADER\]: '1'/);
	assert.match(src, /selfFetchCalls\.add\(callId\);/);
	assert.match(src, /\} finally \{\n\t\tselfFetchCalls\.delete\(callId\);/);
});

// #1170 live (strummer, cf759hx at b234810): the routing worked, but each try picked a different COLD pool object (a boot
// plus two PHP runs for the 301), 5.8 to 8.6 s, past WordPress's 5 s timeout; and a timed-out hop left no self-fetch line.
test('#1170 self-fetches go to ONE named pool object, kept warm by its own use, outside the client picker', async () => {
	const { SELF_FETCH_OBJECT } = await import('../self-fetch.mjs');
	assert.equal(SELF_FETCH_OBJECT, 'ovf-self');
	const { overflowName } = await import('../overflow.mjs');
	for (let i = 0; i < 128; i++) assert.notEqual(overflowName(i), SELF_FETCH_OBJECT, 'never one the client overflow picks');
});
test('#1170 every self-fetch outcome is named for its log line', async () => {
	const { selfFetchOutcome } = await import('../self-fetch.mjs');
	assert.equal(selfFetchOutcome({ status: 200, aborted: false, error: null, sameIsolate: false }), 'ok');
	assert.equal(selfFetchOutcome({ status: 301, aborted: false, error: null, sameIsolate: false }), 'ok', 'a redirect is an answer; the bridge loop checks the next hop');
	assert.equal(selfFetchOutcome({ status: null, aborted: true, error: new Error('x'), sameIsolate: false }), 'timeout');
	assert.equal(selfFetchOutcome({ status: 200, aborted: true, error: null, sameIsolate: false }), 'timeout', 'aborted wins');
	assert.equal(selfFetchOutcome({ status: null, aborted: false, error: new Error('x'), sameIsolate: false }), 'error');
	assert.equal(selfFetchOutcome({ status: 503, aborted: false, error: null, sameIsolate: true }), 'same-isolate');
});
test('#1170 index.js: the self-fetch line is logged on EVERY path (before any throw), with the outcome', () => {
	const src = engineSrc();
	const f = src.slice(src.indexOf('async function selfFetchOnPool('), src.indexOf('function httpRefusal(url, ctx)'));
	const log = f.indexOf("m: 'self-fetch'");
	assert.ok(log > 0, 'logged');
	assert.equal((f.match(/m: 'self-fetch'/g) || []).length, 1, 'one line for every outcome');
	for (const t of ['throw signal.reason', 'throw err', 'throw new Error(SELF_REFUSAL_SAME_ISOLATE)']) assert.ok(f.indexOf(t) > log, t + ' comes after the line');
	assert.match(f, /outcome, status: r \? r\.status : null, ms: Date\.now\(\) - t0/);
	assert.doesNotMatch(f, /picker\.pick\(\)/, 'no random pool pick');
});

// #1170 lever (the lead's ruling): a guest self-GET (no WordPress cookie, no auth: url-details sends none) is served from
// the front page cache when the page is cached there. A cache MISS must not render through Pages: Pages would run PHP in
// this isolate, behind the request that asked. The hop carries SELF_CACHE_ONLY_HEADER; Pages answers it at once with a
// no-store miss before any PHP, and the hop goes to ovf-self as before. A hit never reaches code.
test('#1170 lever: the cache-only miss answer is fast, never stored, and marked', async () => {
	const { selfCacheMissResponse, SELF_CACHE_MISS_HEADER } = await import('../self-fetch.mjs');
	const r = selfCacheMissResponse();
	assert.equal(r.status, 504);
	assert.equal(r.headers.get(SELF_CACHE_MISS_HEADER), '1');
	assert.match(r.headers.get('cache-control') || '', /no-store/);
});
test('#1170 lever index.js: Pages answers a cache-only request before site.fetch; the gateway strips a client copy; the hop tries the cache first', () => {
	const src = engineSrc();
	// The whole Pages class (#1328 added a first line; a fixed 800-char window cut site.fetch off and read the order as -1).
	const pages = src.slice(src.indexOf('export class Pages extends WorkerEntrypoint {'), src.indexOf('export default {'));
	const only = pages.indexOf('if (req.headers.get(SELF_CACHE_ONLY_HEADER) === \'1\') return selfCacheMissResponse();');
	assert.ok(only > 0 && only < pages.indexOf('await site.fetch(req, this.env, this.ctx)'), 'before any PHP');
	assert.match(src, /if \(pageCacheRoute\(req, url, env\)\) \{\n\t+const h = new Headers\(req\.headers\);\n\t+h\.delete\('cookie'\);\n\t+h\.delete\('authorization'\);\n\t+h\.delete\(SELF_CACHE_ONLY_HEADER\);/, 'the gateway never forwards a client marker');
	assert.match(src, /res = self\.route === 'pool' \? \(await selfFetchFromCache\(url, method, headers, signal, ctx\)\) \|\| \(await selfFetchOnPool\(url, method, headers, body, signal, ctx, beforeSend\)\) :/);
	const f = src.slice(src.indexOf('async function selfFetchFromCache('), src.indexOf('async function selfFetchOnPool('));
	assert.match(f, /if \(!pageCacheRoute\(req, url, ctx\.env\)\) return null;/, 'the gateway rule decides eligibility');
	assert.match(f, /h\.set\(SELF_CACHE_ONLY_HEADER, '1'\);/);
	assert.match(f, /pageVersionsOn\(ctx\.env, ctx\.dbHandler\) \? await versionedPagesRequest\(req, h, ctx\.env, ctx\.dbHandler\)/, 'the same versioned cache key as the gateway');
	assert.match(f, /outcome: 'cache-hit'/);
});

// #1226: a refused self-fetch returns in the hop check, before selfFetchOnPool, so it logged no
// self-fetch line. A count of 0 lines could not tell a refusal from a hop never sent. Each same-host
// refusal exit (guard, object, no pool, held cap) logs exactly one line, with the reason, and with
// no body and no query string.
test('#1226 index.js: every hop-check refusal for the site own host logs one self-fetch line', () => {
	const src = engineSrc();
	const hopStart = src.indexOf('const self = selfFetchRoute({ sameHost: isSelfHost(url, ctx)');
	const hopEnd = src.indexOf("res = self.route === 'pool'", hopStart);
	assert.ok(hopStart > 0 && hopEnd > hopStart, 'the hop check');
	const hop = src.slice(hopStart, hopEnd);
	assert.equal((hop.match(/return out;/g) || []).length, 1, 'the four refusal reasons share one exit');
	const ret = hop.indexOf('return out;');
	const lines = hop.split('\n').filter((l) => l.includes("m: 'self-fetch'") && !l.trim().startsWith('//') && !l.trim().startsWith('*'));
	assert.equal(lines.length, 1, 'exactly one self-fetch line on that exit');
	const logAt = hop.indexOf(lines[0]);
	assert.ok(logAt > 0 && logAt < ret, 'the line is logged before the return');
	assert.match(lines[0], /self\.route === 'refuse'/);
	assert.match(lines[0], /console\.log\(JSON\.stringify\(\{ m: 'self-fetch', outcome: 'refused', why, method, path: url\.pathname, iso: ctx\.isolateId, parent: ctx\.runCallId \}\)\)/);
	assert.doesNotMatch(lines[0], /search|\.href|\bbody\b|query/, 'no body and no query string');
	// Each refusal reason is the why on that one line. An outbound host refusal is not a self-fetch.
	const exits = [
		[{ ...base, inObject: true, overflowed: true }, SELF_REFUSAL_GUARD],
		[{ ...base, inObject: true }, SELF_REFUSAL_OBJECT],
		[{ ...base, poolAvailable: false }, SELF_REFUSAL_NO_POOL],
		[{ ...base, capped: true }, SELF_REFUSAL_CAPPED],
	];
	for (const [input, why] of exits) {
		const r = selfFetchRoute(input);
		assert.equal(r.route, 'refuse', why);
		assert.equal(r.why, why);
	}
	assert.match(hop, /self\.route === 'refuse' \? self\.why/, 'the exit logs that why');
	assert.match(hop, /self\.route === 'out' \? httpRefusal\(url, ctx\)/, 'an outbound refusal stays on the http line only');
});

// #1157 after #1298 (the pool off by default): httpHop decided "refuse" before the cache was tried, so EVERY self-fetch
// was refused, a page already in the front page cache included. The cache path needs no pool (#1170: url-details 200
// in 1.3 to 1.6 s on cf759hx, every hop a cache hit, ovf-self never booted). With no pool but the Pages export, the hop
// tries the cache; only a miss is refused, with the same reason.
test('#1157 no pool but the Pages export: the cache route, and a miss keeps the no-pool reason', () => {
	assert.deepEqual(selfFetchRoute({ ...base, poolAvailable: false, cacheAvailable: true }), { route: 'cache', missWhy: SELF_REFUSAL_NO_POOL });
	assert.deepEqual(selfFetchRoute({ ...base, poolAvailable: false }), { route: 'refuse', why: SELF_REFUSAL_NO_POOL }, 'no Pages export: refused, as before');
	assert.deepEqual(selfFetchRoute({ ...base, cacheAvailable: true }), { route: 'pool' }, 'with the pool: the pool route, which tries the cache first');
});
test('#1157 the guards come first: in an object, or on a pool request, the cache route is never taken', () => {
	assert.deepEqual(selfFetchRoute({ ...base, poolAvailable: false, cacheAvailable: true, inObject: true }), { route: 'refuse', why: SELF_REFUSAL_OBJECT });
	assert.deepEqual(selfFetchRoute({ ...base, poolAvailable: false, cacheAvailable: true, inObject: true, overflowed: true }), { route: 'refuse', why: SELF_REFUSAL_GUARD });
	assert.equal(selfFetchRoute({ ...base, sameHost: false, cacheAvailable: true }).route, 'out');
});
test('#1157 index.js: the hop passes cacheAvailable from the Pages export, and a cache-route miss logs the refusal and throws it', () => {
	const src = engineSrc();
	assert.match(src, /selfFetchRoute\(\{ sameHost: isSelfHost\(url, ctx\),[^}]*cacheAvailable: Boolean\(oc\.ocCtx && !oc\.ocCtx\.inObject && oc\.ocCtx\.exports && oc\.ocCtx\.exports\.Pages\)/);
	assert.match(src, /: self\.route === 'cache' \? await selfFetchCacheOrRefuse\(url, method, headers, signal, self\.missWhy, ctx\) :/);
	const f = src.slice(src.indexOf('async function selfFetchCacheOrRefuse('), src.indexOf('async function selfFetchOnPool('));
	assert.ok(f.length > 0, 'the helper exists, beside selfFetchFromCache');
	assert.match(f, /const r = await selfFetchFromCache\(url, method, headers, signal, ctx\);/);
	assert.match(f, /if \(r\) return r;/);
	assert.match(f, /m: 'self-fetch', outcome: 'refused', why: missWhy, method, path: url\.pathname, iso: ctx\.isolateId, parent: ctx\.runCallId/);
	assert.match(f, /throw new Error\(missWhy\);/);
	assert.ok(f.indexOf("outcome: 'refused'") < f.indexOf('throw new Error(missWhy);'), 'logged before the throw');
});

// #1157 (strummer's export, 2026-11-22): the two failing url-details calls each matched ONE req line and no hop line,
// so a hop could not be tied to the request that asked. The self-fetch lines carry parent since #1170 and #1226; the
// bridge's own http line did not. Every http line now names the request it ran for.
test('#1157 index.js: the http bridge line names its parent request', () => {
	const src = engineSrc();
	const lines = src.split('\n').filter((l) => /console\.log\(JSON\.stringify\(\{ m: 'http',/.test(l));
	assert.ok(lines.length >= 1, 'the http line exists');
	for (const l of lines) assert.match(l, /parent: ctx\.runCallId/, l.trim().slice(0, 120));
});

// #1157 (d), Conrad's choice 2026-11-22: a refused request to the site's own host is marked "self" on the reply PHP
// gets, so the bridge can answer a url-details GET in-process (php/url-details-self.php). Every self refusal reason is
// marked; nothing else is (an outbound host refusal, a timeout, a fetch error stay plain errors).
test('#1157 (d) httpErrorReply marks every self refusal, and only those', async () => {
	const m = await import('../self-fetch.mjs');
	assert.equal(typeof m.httpErrorReply, 'function', 'self-fetch.mjs exports httpErrorReply');
	for (const why of [m.SELF_REFUSAL_OBJECT, m.SELF_REFUSAL_GUARD, m.SELF_REFUSAL_NO_POOL, m.SELF_REFUSAL_CAPPED, m.SELF_REFUSAL_SAME_ISOLATE]) {
		assert.deepEqual(m.httpErrorReply(why), { error: why, self: true }, why);
	}
	for (const why of ['host not in HTTP_ALLOW_HOSTS: x', 'Operation timed out after 5000 milliseconds', 'only http and https', 'Too many redirects', '']) {
		assert.deepEqual(m.httpErrorReply(why), { error: why }, 'not marked: ' + why);
	}
});
test('#1157 (d) index.js: the hop-check exit and the catch both build the reply with httpErrorReply', () => {
	const src = engineSrc();
	const hopStart = src.indexOf('const self = selfFetchRoute({ sameHost: isSelfHost(url, ctx)');
	const hopEnd = src.indexOf("res = self.route === 'pool'", hopStart);
	const hop = src.slice(hopStart, hopEnd);
	assert.match(hop, /out = httpErrorReply\(why\);\n\s*return out;/, 'the one refusal exit');
	assert.doesNotMatch(hop, /out = \{ error: why \}/);
	assert.match(src, /out = httpErrorReply\(name === 'TimeoutError' \|\| name === 'AbortError' \? `Operation timed out after/, 'the catch (a cache-route miss and a same-isolate hop throw their reason)');
});

// #1326 live round 1 (cf759hw, 2026-11-22): every no-pool cache-route miss logged a refused line with NO why, and the
// http line's error was the bare "Error". httpHop returned { route, why } and dropped selfFetchRoute's missWhy, so
// selfFetchCacheOrRefuse threw new Error(undefined). That reply was never marked self, so (d) never ran. This runs
// the shipped httpHop on stubs (the pins above match text, and one passed while the value was undefined).
test('#1326 httpHop carries the cache route missWhy, so a miss is refused WITH its reason and marked self', async () => {
	const m = await import('../self-fetch.mjs');
	const { httpHop } = await import('../index/http-op.mjs');
	const ocCtx = { inObject: false, overflowed: false, exports: { Pages: {} } };
	const ctx = { oc: { ocCtx }, bootOrigin: 'https://shop.example', env: {}, ovHeld: 0 };
	const hop = httpHop(new URL('https://shop.example/a-page'), { on: false }, ctx);
	assert.equal(hop.route, 'cache', 'no pool, the Pages export: the cache route');
	assert.equal(hop.missWhy, m.SELF_REFUSAL_NO_POOL, 'the miss keeps its reason');
	// what the catch then builds from the thrown Error
	const e = new Error(hop.missWhy);
	assert.deepEqual(m.httpErrorReply(String((e && e.message) || e)), { error: m.SELF_REFUSAL_NO_POOL, self: true }, 'marked self, so (d) can answer');
});

test('a failed pool hop releases the shared held count and the in-flight call ID', async () => {
	const { httpOp } = await import('../index/http-op.mjs');
	const { SELF_FETCH_OBJECT, selfFetchSameIsolate } = await import('../self-fetch.mjs');
	let held = 2;
	let forwarded;
	const ctx = {
		bootOrigin: 'https://shop.example',
		env: { PHP_OVERFLOW: 'on', PHP_RUNTIME: {} },
		oc: { ocCtx: null },
		dbState: {},
		stats: { httpCalls: 0, httpMs: 0 },
		get ovHeld() { return held; },
		set ovHeld(value) { held = value; },
		async toPhpObject(req, env, url, fields, options) {
			forwarded = { held, options, seen: selfFetchSameIsolate(true, options.callId) };
			throw new Error('pool unavailable');
		},
	};
	assert.deepEqual(await httpOp({ url: 'https://shop.example/a-page' }, ctx), { error: 'pool unavailable' });
	assert.equal(forwarded.options.name, SELF_FETCH_OBJECT);
	assert.equal(forwarded.held, 3);
	assert.equal(forwarded.seen, true);
	assert.equal(held, 2);
	assert.equal(selfFetchSameIsolate(true, forwarded.options.callId), false);
});

// #4447: every road to a pool object, PHP's own request included, marks the request overflowed.
test('#4447 a pool object never starts the upload sweep', () => {
	const src = engineSrc();
	assert.equal([...src.matchAll(/await uploadSweepThrottled\(/g)].length, 1, 'one place starts the sweep of a request');
	assert.match(src, /!\(ctx && ctx\.overflowed\) && isMediaUploadRequest\(req\.method, url\.pathname, url\.search\)\) await uploadSweepThrottled\(/);
});
