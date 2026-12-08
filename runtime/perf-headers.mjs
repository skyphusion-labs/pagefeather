// Per-request performance headers (x-oc-stats, x-d1-*, x-db-rows, x-php-ms, server-timing and
// the rest of the list below) describe the runtime: table and cache-group names, statement
// and row counts, per-request timing, the colo and isolate. They are for the operator who
// measures a deploy, so they leave the Worker only on a request that carries the valid
// x-spike-token, or on every request when PERF_HEADERS=on is set. A visitor gets none, and
// the edge cache never stores them with a page.

import { tokensEqual } from './token-equal.mjs';

export const PERF_HEADERS = [
	'x-php-object',
	'x-object-ms',
	'server-timing',
	'x-perf-worker',
	'x-perf-queue',
	'x-perf',
	'x-oc-stats',
	'x-d1-calls',
	'x-d1-ms',
	'x-d1-failures',
	'x-d1-first-failure',
	'x-db-rows',
	'x-db',
	'x-php-ms',
	'x-r2-ops',
	'x-boot',
	'x-boot-origin',
	'x-mem-trace',
	// #1424: the per-call R2 bridge trace (op, key shape, ms, PHP callers). Operator-only.
	'x-r2-trace',
	// PHP WebAssembly heap, in MiB. A visitor must not see how close the runtime is to the cap (#1271).
	'x-wasm-mib',
];

export async function perfHeadersAllowed(req, env) {
	if (env && env.PERF_HEADERS === 'on') return true;
	return tokensEqual(req.headers.get('x-spike-token'), env && env.SPIKE_TOKEN);
}

// Remove the headers above unless the request may see them. A response that carries none of
// them, or a WebSocket upgrade, is returned as is.
export function scrubPerfHeaders(res, allowed) {
	if (allowed || res.webSocket || !PERF_HEADERS.some((h) => res.headers.has(h))) return res;
	const out = new Response(res.body, res);
	for (const h of PERF_HEADERS) out.headers.delete(h);
	return out;
}

// An operator request carries the token header (valid or not). Its answer may carry the headers
// above, so no cache keeps it: not the edge (cloudflare-cdn-cache-control, which the edge obeys
// over cache-control), not a CDN (cdn-cache-control), not the browser. The page cache tag goes
// too, so a purge never counts it. Every status, a redirect included: the client that follows a
// redirect sends the same header again.
export const OPERATOR_HEADER = 'x-spike-token';

export function isOperatorRequest(req) {
	return req.headers.has(OPERATOR_HEADER);
}

export function noStoreAnywhere(headers) {
	headers.set('cache-control', 'private, no-store');
	headers.set('cloudflare-cdn-cache-control', 'no-store');
	headers.delete('cdn-cache-control');
	headers.delete('cache-tag');
}

// The answer to an operator request, marked so no cache keeps it. Any other answer, and a
// WebSocket upgrade, is returned as is.
export function operatorNoStore(res, req) {
	if (!isOperatorRequest(req) || res.webSocket) return res;
	const out = new Response(res.body, res);
	noStoreAnywhere(out.headers);
	return out;
}

// #716: the php and db entries of Server-Timing. phpMs is Date.now() around handler.request, and in a Worker or a
// Durable Object that clock moves only at I/O (developers.cloudflare.com/workers/reference/security-model). So it is
// PHP's WALL time at I/O points (R2, subrequests, storage at commit, the KV object cache), never its CPU: a CPU-bound
// render of seconds reads near 0 (measured on #716). The CPU figure is the invocation's $workers.cpuTimeMs in Workers
// Logs (docs/research/perf-dosql.md, "Citing CPU").
export function serverTimingPhp(p) {
	if (!p || p.phpMs === undefined) return [];
	return [`php;dur=${p.phpMs};desc="wall at I/O points, not CPU"`, `db;dur=${p.dbMs};desc="${p.dbN} statements"`];
}
