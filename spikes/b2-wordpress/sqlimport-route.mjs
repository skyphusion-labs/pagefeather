// The /_sqlimport route on approach A (kind a, Hyperdrive): what it refuses and how it runs (#1478, #1498).
// Kept out of index.js (cloudflare:workers) so a test can drive it with a real lock and a fake socket.
//
// A real kind a site carries the HYPERDRIVE binding and has NO PHP_IN_DO (measured on a deployed site, 2026-11-28; the
// renderer writes PHP_IN_DO only for b-do and b-dosql). So the #1498 guard keyed on PHP_IN_DO never fired there.
//
// replace=1 drops the site's tables, then applies the dump part by part. A later part that fails leaves a partial
// database and no way back, so it is refused on approach A: load the dump with a MySQL client against the provider
// database. Append loads (no replace) are allowed.
import { tokensEqual } from './token-equal.mjs';

const REFUSAL = 'bulk MySQL import through /_sqlimport is unavailable on this approach A deployment; use a MySQL client connected directly to the provider database. See deploy/import/README.md#approach-a-on-wfp';

export function sqlImportRefusal(env, url) {
	// Legacy shape (#1498): PHP_IN_DO=on with the client in the object. The renderer never makes it for kind a.
	const legacy = env.PHP_IN_DO === 'on' && env.DB_IN_DO !== 'on';
	// The real shape: a Hyperdrive binding. Only replace is refused; an append load cannot leave a dropped table behind.
	const replace = Boolean(env.HYPERDRIVE) && url.searchParams.get('replace') === '1';
	if (!legacy && !replace) return null;
	return new Response(REFUSAL, { status: 409, headers: { 'cache-control': 'no-store' } });
}

// lock(fn) is index.js withPhp: it serializes runs and gives fn a MySQL connection of its own that ends with the run
// (db-lifecycle.mjs withDbRun, #1087). Without it the lean client's module-level connection is shared across
// requests: "Cannot perform I/O on behalf of a different request".
export async function serveSqlImport(req, env, url, db, lock, sqlImport) {
	// The token first: a stranger gets 403 whatever the query, never a 409 that tells him the shape of the site.
	if (!(await tokensEqual(req.headers.get('x-spike-token'), env.SPIKE_TOKEN))) return new Response('forbidden', { status: 403 });
	const refused = sqlImportRefusal(env, url);
	if (refused) return refused;
	return lock(() => sqlImport(req, env, url, db));
}
