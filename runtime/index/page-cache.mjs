import { createGatewayPurger, aPurgeRoute, PURGE_OBJECT_NAME } from '../a-purge.mjs'; // #837
import { storeRequestSide } from '../page-copy.mjs';
import { PRODUCT_PAGE_HEADER, productTtl, isProductPage, edgeCacheControl, zoneTtl, zoneCacheControl } from '../page-cache-ttl.mjs';
import * as pageVersions from '../page-versions.mjs';
import { disposeRpc, tablePrefix } from './pure.mjs';

// #837: approach A's purge (a-purge.mjs). With the site cron object (A_CRON=on), each ask goes to its requestPurge(),
// which coalesces, keeps a refused purge pending and retries it (#699). Without one, this isolate retries in waitUntil
// and its next request sends a purge still pending. A refused purge (1134) is never dropped before purgeWindowMs.
export function purgeCtx(ctx, ENV) {
	const env = ENV || {};
	return {
		waitUntil: (p) => ctx.waitUntil(p),
		purge: () => ctx.exports.Pages.purge(['wp-pages']),
		handOff: aPurgeRoute(env) === 'object' ? () => env.PHP_RUNTIME.get(env.PHP_RUNTIME.idFromName(PURGE_OBJECT_NAME)).requestPurge({ purgeOnly: true }) : undefined,
	};
}
export function schedulePurge(ctx, ENV, purge) {
	if (!purge.gatewayPurger) purge.gatewayPurger = createGatewayPurger({ env: ENV, dispose: disposeRpc });
	purge.gatewayPurger.ask(purgeCtx(ctx, ENV));
}
// The isolate's next request sends a local purge a refusal left pending (a no-op otherwise).
export function kickPurge(ctx, ENV, purge) {
	if (purge.gatewayPurger && ctx && ctx.exports && purge.gatewayPurger.state().pending) purge.gatewayPurger.kick(purgeCtx(ctx, ENV));
}

// #5069: an answer that no cache may store, at the Workers Cache or at a zone cache. One place for every return.
// `wpCc` is WordPress's own cache-control, for an answer that does not hold it yet.
export function notStored(out, wpCc = '') {
	out.delete(PRODUCT_PAGE_HEADER);
	out.delete('cdn-cache-control'); // it ranks above cache-control at a zone cache
	out.delete('surrogate-control');
	out.set('cloudflare-cdn-cache-control', 'no-store');
	const cc = String(out.get('cache-control') || wpCc || '');
	if (!cc) out.set('cache-control', 'private, no-store');
	else if (!/no-store/i.test(cc)) out.set('cache-control', cc + ', no-store');
}

// Page cache (Workers Cache, issue #63): the request conditions (what can be stored, what goes to the cached Pages
// entrypoint, the store decision's request side) live in page-copy.mjs, the one copy of them (#1328).
export function pageCacheHeaders(req, url, r, out, env, failed = 0) {
	const ttl = Number(env.PAGE_CACHE_TTL || 120);
	const wpCc = String([].concat(r.headers['cache-control'] || []).join(','));
	const cacheable =
		storeRequestSide(req, url, env) && // page-copy.mjs: a GET or HEAD, the cache on, no excluded path or param, no WP cookie or authorization
		failed === 0 && // #766: an answer made while a statement failed (a read that came back empty) is never stored
		[200, 301, 404].includes(r.httpStatusCode) &&
		!r.headers['set-cookie'] &&
		!/no-cache|no-store|private/i.test(wpCc);
	// #628 C2: edge-cache.php marks product, shop and category pages for the Worker only. The mark
	// never leaves, cached or not (page-cache-ttl.mjs).
	out.delete(PRODUCT_PAGE_HEADER);
	// #5069: it ranks above cache-control at a zone cache, so only the Worker sets it (a plugin's own is removed).
	out.delete('cdn-cache-control');
	out.delete('surrogate-control');
	if (cacheable) {
		const zone = zoneTtl(env);
		if (zone) out.set('cdn-cache-control', zoneCacheControl(zone, productTtl(env), isProductPage(r.headers)));
		// The edge keeps it (cloudflare-cdn-cache-control, consumed by Cloudflare and
		// not sent on). The browser must ask again (no-cache): there is no Vary: Cookie
		// now, so a browser that kept the page would show the logged-out copy after a login.
		// PAGE_CACHE_PRODUCT_TTL (#628 C2, off by default) gives product pages a shorter TTL.
		out.set('cloudflare-cdn-cache-control', edgeCacheControl(ttl, productTtl(env), isProductPage(r.headers)));
		out.set('cache-control', 'no-cache');
		out.set('cache-tag', 'wp-pages');
	} else {
		// Not stored at the edge, also when WordPress sent its own no-cache (which the
		// cache would store as stale).
		// #759: WordPress sends no-cache, private on logged-in and 404 pages. The browser
		// must not keep them without no-store (wordpress-develop cache-control-headers-directives).
		notStored(out, wpCc);
	}
}

// #296 step 1 (PAGE_CACHE_VERSIONS=on): read the page version on the gateway's OWN connection, then
// send the request to Pages with the version SET on its URL, which is the cache key. A write bumps
// the version in the same statement (page-versions.mjs triggers), so the next request of any
// isolate asks for a new key. A failed or slow read returns null: the gateway serves the request
// uncached, never from an old key. One log line per read (m: pcv), so a run can measure its cost.
const PCV_TIMEOUT_MS = 3000;
export async function versionedPagesRequest(req, h, env, dbHandler) {
	const t0 = Date.now();
	const read = await Promise.race([
		pageVersions.readPageVersion((sql) => dbHandler.oneShot(env, sql), tablePrefix(env)).catch((e) => ({ ok: false, error: String(e) })),
		new Promise((res) => setTimeout(() => res({ ok: false, error: 'timeout' }), PCV_TIMEOUT_MS)),
	]);
	const ms = Date.now() - t0;
	console.log(JSON.stringify(read.ok ? { m: 'pcv', ok: true, ms, v: read.v } : { m: 'pcv', ok: false, ms, error: String(read.error).slice(0, 200) }));
	if (!read.ok) return null;
	return new Request(pageVersions.versionedUrl(req.url, read.v), new Request(req, { headers: h }));
}
