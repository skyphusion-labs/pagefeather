// Operator data routes: one event per destructive call, and a switch that turns them off (#1521, threat T1 of #1519).
//
// The site operator token (SPIKE_TOKEN) is one static bearer. With it, /_dbexport reads the whole database and
// /_dbimport or /_sqlimport?replace=1 replaces it. This module is the one place that names those routes, so the
// event and the switch cannot drift apart. It runs AFTER the token check (a stranger still gets 403 with no event and
// no hint that the route exists) and BEFORE the route's own work.
//
//   export  GET  /_dbexport, GET /_mysqlexport
//   import  POST /_dbimport, POST /_sqlimport   (a restore is /_dbimport; replace=1 and append=1 are recorded as flags)
//
// The event is `@event operator-call {json}`. It carries the kind, the route, the method, the two flags and the
// outcome (allowed or refused). It never carries SQL, a cookie, a header or a body, and no address (the token is a
// bearer and names no one; the platform's own request log has the caller's address).
//
// OPERATOR_DATA_ROUTES: unset or `on` leaves the routes as they were (the deploy, update and restore tooling uses
// them). Anything else turns them off, so a mistyped value fails closed (deploy validates it too and names it). Off, the
// routes answer 403 `operator-data-routes-off`, for every method of those paths, and the refusal is logged too.
export const DATA_ROUTES = ['/_dbexport', '/_mysqlexport', '/_dbimport', '/_sqlimport'];

/** The destructive kind a request is ('export' or 'import'), or null. A read of /_sqlimport metadata is not one. */
export function operatorKind(method, pathname) {
	if (method === 'GET' && (pathname === '/_dbexport' || pathname === '/_mysqlexport')) return 'export';
	if (method === 'POST' && (pathname === '/_dbimport' || pathname === '/_sqlimport')) return 'import';
	return null;
}

/** The data routes are off: any OPERATOR_DATA_ROUTES value but unset, empty or exactly `on`. */
export function dataRoutesOff(env) {
	const v = env && env.OPERATOR_DATA_ROUTES;
	return v !== undefined && v !== null && String(v) !== '' && String(v) !== 'on';
}

const flag = (url, k) => url.searchParams.get(k) === '1';

/**
 * The gate. Returns a 403 Response when the routes are off and this is one of them; otherwise null (the caller goes on).
 * Writes exactly one event per destructive call (and per refused call of any method on a data route).
 */
export function operatorGate(req, url, env, log = (line) => console.log(line)) {
	const onDataRoute = DATA_ROUTES.includes(url.pathname);
	if (!onDataRoute) return null;
	const kind = operatorKind(req.method, url.pathname);
	const off = dataRoutesOff(env);
	if (!kind && !off) return null;
	const route = url.pathname;
	log('@event operator-call ' + JSON.stringify({ kind: kind || 'read', route, method: req.method, replace: flag(url, 'replace'), append: flag(url, 'append'), outcome: off ? 'refused' : 'allowed' }));
	if (!off) return null;
	return new Response(JSON.stringify({ ok: false, error: 'operator-data-routes-off' }), { status: 403, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}
