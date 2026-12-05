// The versions read, judged on its own (#1720; threat model T6 on #1725).
//
// With OBJECT_CACHE_VERSIONS=on and no <prefix>skyph_cache_versions table (a provider without
// triggers, such as PlanetScale/Vitess), php/object-cache-js.php reads that table once per request.
// Each read was a failed statement, and pageCacheHeaders never edge-caches an answer made while a
// statement failed (#766), so every guest page was BYPASS.
//
// The exception is narrow on purpose. It covers ONE statement (the versions read, matched whole) and
// ONE error (errno 1146, no such table). A timeout, a lost connection or any other error on that read
// is still a failed statement. A missing wp_options is still a failed statement. No table means
// unversioned: the reply PHP gets holds no rows, so options stay per request (never "unchanged").
//
// A cached "no table" answer is per isolate and only ever SKIPS the read, for a short time. A "table
// present" answer is never cached, so a later failure is never hidden. Nothing here looks at triggers:
// a table with a row and no triggers is not judged by this file.
//
// Pure: query is async (sql) -> the dbHandler reply { ok, rows?, error?, errno? }.

export const NO_TABLE_ERRNO = 1146;
export const NO_TABLE_TTL_MS = 60000;

export function versionsReadSql(prefix) {
	return `SELECT grp, v FROM ${prefix}skyph_cache_versions`;
}
export function isVersionsRead(sql, prefix) {
	return typeof sql === 'string' && sql === versionsReadSql(prefix);
}
// errno 1146 only. A string "1146" from a driver counts; a missing errno (a timeout) never does.
export function isNoTable(reply) {
	return Boolean(reply) && reply.ok === false && reply.errno !== null && reply.errno !== '' && Number(reply.errno) === NO_TABLE_ERRNO;
}

export function createVersionsGuard({ now = Date.now, ttlMs = NO_TABLE_TTL_MS } = {}) {
	let absentUntil = 0;
	let absentSql = null;
	return {
		// Is the table known absent right now (for the operator header)?
		absent() { return absentUntil > now(); },
		// After /_ocversions install or remove: forget the answer.
		reset() { absentUntil = 0; absentSql = null; },
		// Run one statement. verdict.failed says whether the caller counts a failed statement.
		async run(sql, prefix, query) {
			if (!isVersionsRead(sql, prefix)) {
				const reply = await query(sql);
				return { reply, versions: false, skipped: false, noTable: false, failed: !reply.ok };
			}
			if (absentUntil > now() && absentSql === sql) {
				return { reply: { ok: true, rows: [] }, versions: true, skipped: true, noTable: true, failed: false };
			}
			const reply = await query(sql);
			if (isNoTable(reply)) {
				absentUntil = now() + ttlMs;
				absentSql = sql;
				return { reply, versions: true, skipped: false, noTable: true, failed: false };
			}
			absentUntil = 0;
			absentSql = null;
			return { reply, versions: true, skipped: false, noTable: false, failed: !reply.ok };
		},
	};
}
