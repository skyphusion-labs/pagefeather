// The /_sqlimport route on approach A (kind a, Hyperdrive): what it refuses and how it runs (#1478, #1498).
// Kept out of index.js (cloudflare:workers) so a test can drive it with a real lock and a fake socket.
//
// A real kind a site carries the HYPERDRIVE binding and has NO PHP_IN_DO (measured on a deployed site, 2026-11-28; the
// renderer writes PHP_IN_DO only for b-do and b-dosql). So the #1498 guard keyed on PHP_IN_DO never fired there.
//
// replace=1 drops the site's tables, then applies the dump part by part. A later part that fails leaves a partial
// database and no way back, so it is refused on approach A: load the dump with a MySQL client against the provider
// database. A body that holds a DROP statement is refused the same way (decision B1a on #1478, ernst E1): sql-import.js
// allows DROP TABLE IF EXISTS in the body of an append load, and a normal mysqldump has one before every CREATE, so a
// part that fails after the drops leaves the same partial database. Only a load with no DROP is allowed: it can add
// rows and tables but cannot remove a table, so a failed part leaves the old tables as they were (rows already
// inserted by earlier parts stay).
import { runBound } from './db-lifecycle.mjs';
import { tokensEqual } from './token-equal.mjs';

const REFUSAL = 'bulk MySQL import through /_sqlimport is unavailable on this approach A deployment; use a MySQL client connected directly to the provider database. See deploy/import/README.md#approach-a-on-wfp';

export function sqlImportRefusal(env, url, method = 'GET') {
	// Legacy shape (#1498): PHP_IN_DO=on with the client in the object. The renderer never makes it for kind a. It keeps
	// the old guard's one exception, a GET with grants=1 (a read-only privilege check, #1710), so nothing changes there.
	const legacy = env.PHP_IN_DO === 'on' && env.DB_IN_DO !== 'on' && !(method === 'GET' && url.searchParams.get('grants') === '1');
	// The real shape: a Hyperdrive binding. replace=1 is refused here; a DROP in the body is refused in serveSqlImport.
	const replace = (Boolean(env.HYPERDRIVE) || env.MYSQL_TRANSPORT === 'direct') && url.searchParams.get('replace') === '1';
	if (!legacy && !replace) return null;
	return new Response(REFUSAL, { status: 409, headers: { 'cache-control': 'no-store' } });
}

// True when a body of JSON lines {"sql": "..."} has a DROP statement. sql-import.js accepts a statement only if it
// matches DROP TABLE IF EXISTS exactly, so a statement that starts with DROP (any case, after blanks) is the whole class.
export function bodyHasDrop(text) {
	for (const line of text.split('\n')) {
		if (!line.trim()) continue;
		let o;
		try { o = JSON.parse(line); } catch { continue; } // not JSON: sqlImport answers 400
		if (o && typeof o.sql === 'string' && /^\s*DROP\b/i.test(o.sql)) return true;
	}
	return false;
}

// lock(fn) is index.js withPhp: it serializes runs and gives fn a MySQL connection of its own that ends with the run
// (db-lifecycle.mjs withDbRun, #1087). Without it the lean client's module-level connection is shared across
// requests: "Cannot perform I/O on behalf of a different request".
export async function serveSqlImport(req, env, url, db, lock, sqlImport) {
	// The token first: a stranger gets 403 whatever the query, never a 409 that tells him the shape of the site.
	if (!(await tokensEqual(req.headers.get('x-spike-token'), env.SPIKE_TOKEN))) return new Response('forbidden', { status: 403 });
	const refused = sqlImportRefusal(env, url, req.method);
	if (refused) return refused;
	// Approach A (Hyperdrive) only; the body is read from a clone so sqlImport still reads it, and before the lock.
	if ((env.HYPERDRIVE || env.MYSQL_TRANSPORT === 'direct') && req.method === 'POST' && bodyHasDrop(await req.clone().text())) {
		return new Response(REFUSAL, { status: 409, headers: { 'cache-control': 'no-store' } });
	}
	// #1359: an ended import sends nothing more; a caller that left while this waited gets PHP_SHED (a symbol), not a Response.
	const out = await lock(() => sqlImport(req, env, url, runBound(db, 'sqlimport')));
	return typeof out === 'symbol' ? new Response('busy', { status: 503, headers: { 'cache-control': 'no-store' } }) : out;
}
