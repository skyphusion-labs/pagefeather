// The versions read, judged on its own (#1720; threat model T6 on #1725).
//
// With OBJECT_CACHE_VERSIONS=on and no <prefix>skyph_cache_versions table (a provider without
// triggers, such as PlanetScale/Vitess), php/object-cache-js.php reads that table once per request.
// Each read was a failed statement, and pageCacheHeaders never edge-caches an answer made while a
// statement failed (#766), so every guest page was BYPASS.
//
// The exception is narrow on purpose. It covers ONE statement (the versions read, matched whole, plain or with the one SET_VAR hint the Worker adds) and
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
// The ONE hint form the PHP side adds when HYPERDRIVE_SQL_MODE is set (php/hyperdrive-sql-mode.php skyphusion_hd_hint):
// `SELECT /*+ SET_VAR(sql_mode='<MODE>') */ grp, v FROM ...`, MODE a comma list of names, upper case. Without this form the
// read of a site with a sql_mode (PlanetScale, Azure) never matched and stayed a failed statement (#1720 reopened). It is
// matched whole: the mode names must all be in the allowlist, and nothing else may be in the statement. The list is a copy of
// ALLOWED_SQL_MODES (deploy/provision/provider-caps.mjs; this file is bundled alone); versions-guard.test.mjs fails if they differ.
export const HINT_SQL_MODES = Object.freeze([
	'ALLOW_INVALID_DATES', 'ERROR_FOR_DIVISION_BY_ZERO', 'NO_AUTO_VALUE_ON_ZERO', 'NO_DIR_IN_CREATE', 'NO_ENGINE_SUBSTITUTION',
	'NO_UNSIGNED_SUBTRACTION', 'NO_ZERO_DATE', 'NO_ZERO_IN_DATE', 'ONLY_FULL_GROUP_BY', 'PAD_CHAR_TO_FULL_LENGTH', 'REAL_AS_FLOAT',
	'STRICT_ALL_TABLES', 'STRICT_TRANS_TABLES', 'TIME_TRUNCATE_FRACTIONAL', 'TRADITIONAL',
]);
const HINT_MODES = new Set(HINT_SQL_MODES);
const HINT_HEAD = "SELECT /*+ SET_VAR(sql_mode='";
const HINT_MID = "') */ ";
// The seqlock reader (runtime/seqlock.mjs seqReadSql, skyphusion-labs/pagefeather#2153) is the same case: a missing table means no
// signal, so the group is read per request, and it is not a failed statement. Same two forms, with its own body (a copy of
// seqReadSql's text; versions-guard.test.mjs fails if they differ).
const seqBody = (prefix) => `grp, v, (hot_until > CAST(UNIX_TIMESTAMP(NOW(3)) * 1000 AS UNSIGNED)) AS hot FROM ${prefix}skyph_cache_seq`;
function hintedMode(sql, prefix, body = `grp, v FROM ${prefix}skyph_cache_versions`) {
	if (!sql.startsWith(HINT_HEAD)) return null;
	const tail = `${HINT_MID}${body}`;
	if (!sql.endsWith(tail)) return null;
	const modes = sql.slice(HINT_HEAD.length, sql.length - tail.length);
	if (!modes || !modes.split(',').every((m) => HINT_MODES.has(m))) return null;
	return modes;
}
export function isVersionsRead(sql, prefix) {
	if (typeof sql !== 'string') return false;
	if (sql === versionsReadSql(prefix) || hintedMode(sql, prefix) !== null) return true;
	return sql === `SELECT ${seqBody(prefix)}` || hintedMode(sql, prefix, seqBody(prefix)) !== null;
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
