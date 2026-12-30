import { httpHostAllowed, resolveHttpAllowHosts } from '../http-allow.mjs';
import { httpBlocking, httpTimeoutMs } from '../http-nonblocking.mjs';
import { overflowSettings, overHeld } from '../overflow.mjs';
import { selfFetchRoute, selfFetchPoolAvailable, selfFetchCalls, selfFetchOutcome, SELF_FETCH_OBJECT, SELF_SAME_ISOLATE_HEADER, SELF_REFUSAL_SAME_ISOLATE, SELF_CACHE_ONLY_HEADER, SELF_CACHE_MISS_HEADER, httpErrorReply } from '../self-fetch.mjs';
import { pageCacheRoute } from '../page-copy.mjs';
import { pageVersionsOn } from '../page-versions.mjs';
import { schedulePurge, versionedPagesRequest } from './page-cache.mjs';
import { b64decode, b64encode } from './pure.mjs';
import { namesInternalPath, xmlrpcOff } from '../access-gate.mjs';
import { hostIsPublic, isPublicAddress, literalAddress } from '../dns-public.mjs';

// Outbound HTTP for PHP (php/http-bridge.php, issue #26). WordPress's wp_remote_*()
// requests come here and go out with fetch(). The design is WordPress
// Playground's; HostlessWP does the same (runtime/src/http.js).
// - timeout: one AbortSignal for the whole request, redirects included.
// - redirection: redirects are followed here, up to WordPress's count, so each
//   hop is checked like the first (loopback, allowlist). 303, and 301 or 302 on
//   a POST, become a GET without a body, as browsers do.
// - A redirect to another origin (scheme, host or port) keeps only accept, accept-language, user-agent and, while the body
//   goes, content-type (TM-MP1219 N2, pagefeather#3179). A literal non-public address is refused on every hop (N5).
// - limit: the body is read up to WordPress's limit_response_size, and never
//   past HTTP_MAX_BYTES (default 8 MB): the answer crosses the bridge as base64.
// - HTTP_ALLOW_HOSTS (comma list; a host or ".suffix"): unset uses the default
//   (.wordpress.org, .woocommerce.com, .gravatar.com). Empty denies every host.
//   "*" allows every http(s) host.
// - A request to the site's own host (#1157, self-fetch.mjs) never goes out through fetch(): Cloudflare does not
//   route a same-zone fetch() to a Worker (error 1042), and this isolate's one PHP runtime is the one asking. On
//   approach A with the overflow pool it runs on a pool object instead (stub.fetch through the binding); a request a
//   pool object runs never calls the pool again (the recursion guard). Anywhere else it is refused at once, and
//   WordPress treats the error like any failed request (Site Health's loopback check, the plugin editor's check).
const HTTP_MAX_BYTES = 8 * 1024 * 1024;
// TM-MP1219 N6: a constant ceiling on the chain, whatever PHP asks for (WordPress's own default is 5).
const HTTP_MAX_REDIRECTS = 10;
// TM-MP1219 N2: the headers a cross-origin hop keeps (an allow list, not a deny list). content-type stays only while the
// body does. Everything else PHP set (authorization, cookie, proxy-authorization, x-api-key and any custom header) is
// dropped, and a dropped header never comes back. Requests 2.0.21 (WordPress 7.2) re-sends every request header on a
// redirect, so this list is stricter than the library on purpose; the list wins.
const CROSS_ORIGIN_KEEP = ['accept', 'accept-language', 'user-agent'];
// SM-11: a refusal of a redirect is fixed text with a code, never an exception message.
const REDIRECT_BAD_LOCATION = 'Redirect refused: the Location is not a valid URL (pf_redirect_bad_location)';
const REDIRECT_DOWNGRADE_BODY = 'Redirect refused: https to http would send a body (pf_redirect_downgrade_body)';
const REFUSE_PRIVATE_ADDRESS = 'Refused: the host is a non-public address (pf_http_private_address)';
const REFUSE_PRIVATE_HOST = 'Refused: the host does not resolve to a public address (pf_http_private_host)';
function crossOriginHeaders(headers, keepBody) {
	for (const k of Array.from(headers.keys())) {
		if (CROSS_ORIGIN_KEEP.includes(k)) continue;
		if (k === 'content-type' && keepBody) continue;
		headers.delete(k);
	}
}
// TM-MP1219 N5(a): a literal address is named by an EXACT HTTP_ALLOW_HOSTS item to be sent to; "*" and ".suffix" never count.
function literalNamed(hostname, list) {
	const bare = hostname.replace(/^\[|\]$/g, '');
	return String(list == null ? '' : list).split(',').map((x) => x.trim().toLowerCase()).some((x) => x && x !== '*' && !x.startsWith('.') && (x === hostname || x === bare));
}
function isSelfHost(url, ctx) {
	return Boolean(ctx.bootOrigin) && url.hostname === new URL(ctx.bootOrigin).hostname;
}
// #1157: one same-host hop on a pool object. It counts toward this isolate's held overflow requests (#714), as a
// forwarded client request does, and a content change's purge handed back is scheduled by this Worker.
// #1170: always the one named object SELF_FETCH_OBJECT (kept warm by its own use), redirect: 'manual' (the bridge loop
// checks and sends each next hop), and one self-fetch line on every outcome, before any throw.
// #1170 lever: a guest self-GET from the front page cache (the gateway's own rule and cache key). A hit is answered here;
// a miss (Pages answers the cache-only marker before any PHP) or anything not cacheable returns null: ovf-self runs it.
async function selfFetchFromCache(url, method, headers, signal, ctx) {
	const { oc } = ctx;
	if (!oc.ocCtx || !oc.ocCtx.exports || !oc.ocCtx.exports.Pages) return null;
	const req = new Request(url, { method, headers, signal, redirect: 'manual' });
	if (!pageCacheRoute(req, url, ctx.env)) return null;
	const h = new Headers(req.headers);
	h.delete('cookie');
	h.delete('authorization');
	h.set(SELF_CACHE_ONLY_HEADER, '1');
	const t0 = Date.now();
	let r = null;
	try {
		const pages = pageVersionsOn(ctx.env, ctx.dbHandler) ? await versionedPagesRequest(req, h, ctx.env, ctx.dbHandler) : new Request(req, { headers: h });
		if (!pages) return null;
		r = await oc.ocCtx.exports.Pages.fetch(pages);
	} catch (e) {
		console.log(JSON.stringify({ m: 'self-fetch', iso: ctx.isolateId, method, path: url.pathname, outcome: 'cache-error', ms: Date.now() - t0, parent: ctx.runCallId, error: String((e && e.message) || e).slice(0, 160) }));
		return null;
	}
	if (r.headers.get(SELF_CACHE_MISS_HEADER) === '1') {
		await r.body?.cancel().catch(() => {});
		console.log(JSON.stringify({ m: 'self-fetch', iso: ctx.isolateId, method, path: url.pathname, outcome: 'cache-miss', ms: Date.now() - t0, parent: ctx.runCallId }));
		return null;
	}
	console.log(JSON.stringify({ m: 'self-fetch', iso: ctx.isolateId, method, path: url.pathname, outcome: 'cache-hit', status: r.status, ms: Date.now() - t0, parent: ctx.runCallId }));
	return r;
}
// #1157 after #1298: the 'cache' route (no pool, the Pages export): the cached copy, or the refusal a no-pool hop had
// before, logged on the same self-fetch line and thrown, so PHP gets the same error as from the hop check.
async function selfFetchCacheOrRefuse(url, method, headers, signal, missWhy, ctx) {
	const r = await selfFetchFromCache(url, method, headers, signal, ctx);
	if (r) return r;
	console.log(JSON.stringify({ m: 'self-fetch', outcome: 'refused', why: missWhy, method, path: url.pathname, iso: ctx.isolateId, parent: ctx.runCallId }));
	throw new Error(missWhy);
}
// PHP's request to its own site reaches a pool object without passing the public road (serve() in index.js), so each hop
// gets that road's checks here: no internal /_ path, the XML-RPC switch, and no header only the Worker may set.
const WORKER_ONLY_HEADERS = ['x-wp-public-origin', 'x-perf-sent', 'x-spike-token'];
function selfRefusal(url, env) {
	if (namesInternalPath(url.href)) return new Response('forbidden', { status: 403 });
	if (xmlrpcOff(url.href, env)) return new Response('XML-RPC is off', { status: 403 });
	return null;
}
function selfHeaders(headers) {
	const h = new Headers(headers);
	for (const k of Array.from(h.keys())) if (k.startsWith('x-pf-') || WORKER_ONLY_HEADERS.includes(k)) h.delete(k);
	return h;
}
async function selfFetchOnPool(url, method, headers, body, signal, ctx, beforeSend) {
	const { oc } = ctx;
	const refused = selfRefusal(url, ctx.env);
	if (refused) {
		console.log(JSON.stringify({ m: 'self-fetch-refused', method, path: url.pathname, iso: ctx.isolateId, parent: ctx.runCallId }));
		return refused;
	}
	beforeSend(); // #4549: the hop leaves here
	const ovs = overflowSettings(ctx.env);
	const callId = crypto.randomUUID();
	const t0 = Date.now();
	ctx.ovHeld++;
	selfFetchCalls.add(callId);
	let r = null;
	let err = null;
	try {
		r = await ctx.toPhpObject(new Request(url, { method, headers: selfHeaders(headers), body, signal, redirect: 'manual' }), ctx.env, url, null, { name: SELF_FETCH_OBJECT, hint: ovs.hint, overflow: true, callId });
	} catch (e) {
		err = e;
	} finally {
		selfFetchCalls.delete(callId);
		ctx.ovHeld--;
	}
	const sameIsolate = Boolean(r && r.status === 503 && r.headers.get(SELF_SAME_ISOLATE_HEADER) === '1');
	const outcome = selfFetchOutcome({ status: r ? r.status : null, aborted: signal.aborted, error: err, sameIsolate });
	console.log(JSON.stringify({ m: 'self-fetch', iso: ctx.isolateId, obj: SELF_FETCH_OBJECT, method, path: url.pathname, outcome, status: r ? r.status : null, ms: Date.now() - t0, call: callId, parent: ctx.runCallId, ...(err ? { error: String((err && err.message) || err).slice(0, 160) } : {}) }));
	if (outcome === 'timeout') throw signal.reason || err || new Error('timeout');
	if (err) throw err;
	if (sameIsolate) throw new Error(SELF_REFUSAL_SAME_ISOLATE);
	if (r.headers.get('x-cache-purge') === 'front' && oc.ocCtx) schedulePurge(oc.ocCtx, ctx.env, ctx.purge);
	return r;
}
function httpRefusal(url, ctx) {
	if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'only http and https';
	const raw = ctx.env && ctx.env.HTTP_ALLOW_HOSTS !== undefined ? ctx.env.HTTP_ALLOW_HOSTS : undefined;
	// TM-MP1219 N5(a): judged from url.hostname after parsing (2130706433 and 0x7f.1 are already 127.0.0.1), by the address bytes.
	const lit = literalAddress(url.hostname);
	if (lit !== null && !isPublicAddress(lit) && !literalNamed(url.hostname, resolveHttpAllowHosts(raw))) return REFUSE_PRIVATE_ADDRESS;
	if (!httpHostAllowed(url.hostname, resolveHttpAllowHosts(raw))) return 'host not in HTTP_ALLOW_HOSTS: ' + url.hostname;
	return null;
}
// #1157: one hop's route ('pool', 'out' or 'refuse', selfFetchRoute's) and its refusal, or why null to send it: the
// site's own host runs on a pool object or is refused. #1226 logs only a 'refuse' route as a refused self-fetch.
export function httpHop(url, ovs, ctx) {
	const { oc } = ctx;
	const self = selfFetchRoute({ sameHost: isSelfHost(url, ctx), inObject: Boolean(oc.ocCtx && oc.ocCtx.inObject), overflowed: Boolean(oc.ocCtx && oc.ocCtx.overflowed), poolAvailable: selfFetchPoolAvailable(ctx.env, ovs), capped: overHeld(ovs, ctx.ovHeld), cacheAvailable: Boolean(oc.ocCtx && !oc.ocCtx.inObject && oc.ocCtx.exports && oc.ocCtx.exports.Pages) });
	const why = self.route === 'refuse' ? self.why : self.route === 'out' ? httpRefusal(url, ctx) : (url.protocol === 'http:' || url.protocol === 'https:' ? null : 'only http and https');
	// #1326 live round 1: missWhy must travel with the route. Without it a cache-route miss threw new Error(undefined),
	// logged a refused line with no why, and the reply ("Error") was never marked self, so (d) never ran.
	return { route: self.route, why, missWhy: self.missWhy };
}
// #1215: a non-blocking request is refused, as a blocking one is, before anything is queued.
function httpFirstHopRefusal(op, ctx) {
	let url;
	try {
		url = new URL(op.url);
	} catch {
		return 'A valid URL was not provided.';
	}
	return httpHop(url, overflowSettings(ctx.env), ctx).why;
}
// #1225: blocking false is fire-and-forget, as in core (http-nonblocking.mjs), ONLY in the Worker: PHP gets its answer
// at once, and the request runs on in the Worker's waitUntil under its own cap, its body read and dropped (nothing reads
// it). Inside a Durable Object (a pool object, A_CRON, b-do, b-dosql) waitUntil does not keep the object alive at our
// compatibility date (2026-07-01, no durable_object_io_tasks_prevent_eviction; #185 measured sends abandoned), so there
// the request is awaited as a blocking one is (the caller's timeout, the 1 s floor), and PHP still returns core's empty
// non-blocking response. The lead's ruling on #1225: option 1.
export async function httpOp(op, ctx) {
	const { oc } = ctx;
	if (!httpBlocking(op)) {
		if (oc.ocCtx && oc.ocCtx.inObject) return httpOpRun({ ...op, blocking: true }, ctx);
		const why = httpFirstHopRefusal(op, ctx);
		if (why) return { error: why };
		const run = httpOpRun({ ...op, discard: true }, ctx).catch(() => {});
		if (oc.ocCtx && typeof oc.ocCtx.waitUntil === 'function') oc.ocCtx.waitUntil(run);
		return { queued: true };
	}
	return httpOpRun(op, ctx);
}
async function httpOpRun(op, ctx) {
	const { stats, dbState } = ctx;
	const epoch = ctx.runEpoch; // #5048: the run that sends, asked again after the waits before the send
	stats.httpCalls++;
	// #352: an outbound call that is not a read is seen by others: a commit point (keep what came before).
	// #4549: made once, just before the first hop that is really sent. A request refused or failed before that sends nothing,
	// so it splits nothing. A redirect only ever turns a POST into a GET, so the first hop carries the method that decides.
	let pointOwed = !/^(GET|HEAD|OPTIONS)$/i.test(String(op.method || 'GET'));
	let pointFailed = false;
	const beforeSend = () => {
		if (!pointOwed) return;
		// #5048: the run was ended in a wait. The open frame is the next run's now: close nothing and send nothing.
		// Not for a queued request (discard): PHP was told it is queued, it outlives its run by design, and it has no frame.
		if (!op.discard && ctx.runEpoch !== epoch) throw new Error('the run was ended, so the request was not sent');
		pointOwed = false;
		if (!dbState.undoLog || !dbState.sqlDb) return;
		try {
			dbState.undoLog.commitPoint(dbState.sqlDb, 'http');
		} catch (e) {
			pointFailed = true; // nothing is sent, and the storage error is not turned into an HTTP error for PHP
			throw e;
		}
	};
	const t0 = Date.now();
	let url;
	let out;
	try {
		url = new URL(op.url);
		const max = Number(ctx.env.HTTP_MAX_BYTES || HTTP_MAX_BYTES);
		const limit = op.limit > 0 ? Math.min(op.limit, max) : max;
		const timeoutMs = httpTimeoutMs(op);
		const signal = AbortSignal.timeout(timeoutMs);
		let method = op.method || 'GET';
		let body = op.body ? b64decode(op.body) : undefined;
		const headers = new Headers(op.headers || {});
		let redirects = 0;
		let res;
		const ovs = overflowSettings(ctx.env);
		for (;;) {
			// #1157: each hop (a redirect included) is checked again: the site's own host runs on a pool object or is refused.
			const self = httpHop(url, ovs, ctx);
			const why = self.why;
			if (why) {
				// #1226: a refused self-fetch returns here, before selfFetchOnPool.
				// Log one line, or 0 self-fetch lines cannot tell a refusal from a hop never sent.
				if (self.route === 'refuse') console.log(JSON.stringify({ m: 'self-fetch', outcome: 'refused', why, method, path: url.pathname, iso: ctx.isolateId, parent: ctx.runCallId }));
				out = httpErrorReply(why);
				return out;
			}
			// TM-MP1219 N5(b): PHP set reject_unsafe_urls, so every hop's host must resolve to public addresses only (a failed
			// lookup refuses). A literal address was judged by httpRefusal. DNS cannot pin what fetch() connects to (docs/limits).
			// A throw, not a second exit: the refusal exit above is pinned to one (self-fetch.test.mjs, #1226); the catch builds the reply.
			if (op.safe && self.route === 'out' && literalAddress(url.hostname) === null && !(await hostIsPublic(url.hostname))) throw new Error(REFUSE_PRIVATE_HOST);
			if (self.route === 'out') beforeSend(); // #4549: the hop leaves here (a pool hop: in selfFetchOnPool)
			res = self.route === 'pool' ? (await selfFetchFromCache(url, method, headers, signal, ctx)) || (await selfFetchOnPool(url, method, headers, body, signal, ctx, beforeSend)) : self.route === 'cache' ? await selfFetchCacheOrRefuse(url, method, headers, signal, self.missWhy, ctx) : await fetch(url, { method, headers, body, redirect: 'manual', signal });
			const loc = res.headers.get('location');
			if ([301, 302, 303, 307, 308].includes(res.status) && loc && (op.redirection || 0) > 0) {
				// As Requests does: redirection 0 returns the redirect itself; past the count is an error.
				if (redirects >= Math.min(op.redirection, HTTP_MAX_REDIRECTS)) {
					await res.body?.cancel().catch(() => {}); // discarding a body must not fail the request (it threw in the object)
					out = { error: 'Too many redirects' };
					return out;
				}
				await res.body?.cancel().catch(() => {}); // discarding a body must not fail the request (it threw in the object)
				// TM-MP1219 N4: the one parsed URL goes to fetch(); a Location that does not parse is a fixed-code refusal.
				let next;
				try {
					next = new URL(loc, url);
				} catch {
					out = httpErrorReply(REDIRECT_BAD_LOCATION);
					return out;
				}
				redirects++;
				if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
					method = 'GET';
					body = undefined;
					headers.delete('content-type');
					headers.delete('content-length');
				}
				// TM-MP1219 N3: an https to http hop never carries a body.
				if (url.protocol === 'https:' && next.protocol === 'http:' && body !== undefined) {
					out = httpErrorReply(REDIRECT_DOWNGRADE_BODY);
					return out;
				}
				// TM-MP1219 N1, N2: origin (scheme, host, port) is compared hop to hop on the parsed URLs; a header dropped on a
				// cross-origin hop is gone for the rest of the chain (A to B to A arrives at A bare).
				if (next.origin !== url.origin) crossOriginHeaders(headers, body !== undefined);
				url = next;
				continue;
			}
			break;
		}
		const chunks = [];
		let size = 0;
		let truncated = false;
		if (res.body && method !== 'HEAD') {
			const reader = res.body.getReader();
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (op.discard) continue; // #1225: a queued request's body: read to the end (its far end completes), never held
				const room = limit - size;
				if (value.length > room) {
					chunks.push(value.subarray(0, room));
					size += room;
					truncated = true;
					await reader.cancel().catch(() => {});
					break;
				}
				chunks.push(value);
				size += value.length;
			}
		}
		const bytes = new Uint8Array(size);
		let at = 0;
		for (const c of chunks) {
			bytes.set(c, at);
			at += c.length;
		}
		const hdrs = [];
		for (const [k, v] of res.headers) if (k !== 'set-cookie') hdrs.push([k, v]);
		for (const c of res.headers.getSetCookie ? res.headers.getSetCookie() : []) hdrs.push(['set-cookie', c]);
		out = { status: res.status, statusText: res.statusText, headers: hdrs, body: b64encode(bytes), redirects, url: url.href, truncated };
		return out;
	} catch (e) {
		if (pointFailed) throw e;
		const name = e && e.name;
		out = httpErrorReply(name === 'TimeoutError' || name === 'AbortError' ? `Operation timed out after ${Math.round(Number(op.timeout) * 1000) || 5000} milliseconds` : String((e && e.message) || e));
		return out;
	} finally {
		stats.httpMs += Date.now() - t0;
		// #1225: a queued (non-blocking) request's line also names that it was queued and the isolate it ran to its end in.
		console.log(JSON.stringify({ m: 'http', parent: ctx.runCallId, host: url ? url.hostname : null, status: out && out.status, error: out && out.error ? String(out.error).slice(0, 120) : undefined, ms: Date.now() - t0, ...(op.discard ? { queued: true, iso: ctx.isolateId } : {}) }));
	}
}
