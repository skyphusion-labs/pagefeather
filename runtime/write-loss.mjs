import { isConnectionFault, isWriteSql, mayHaveSaved, savesWhenAcknowledged } from './mysql-fault.mjs'; // #1178
// A request whose writes were lost to an isolate memory reset must never answer success (#350).
//
// When the PHP object's isolate exceeds its memory and the platform resets it in the middle of a
// request, every storage statement after that point fails with "Durable Object's isolate exceeded
// its memory limit and was reset." PHP does not stop: WordPress sees a failed query, carries on, and
// the request answered success. Seen live on fdprobe1112h (2026-11-12): a login answered 302 with its
// auth cookies, but the session_tokens write had failed (x-d1-failures 3, x-db-rows written=0), so
// the next request asked to log in again. A checkout can lose its writes the same way.
//
// Measured on the same site: the statements that ran BEFORE the reset are durable (a marker row
// written first survived, the one written after did not). So the state may be partly saved, and a
// blind retry can repeat what was saved (a second order). The answer is therefore a 500 that says
// so, with no Retry-After and no Set-Cookie: never a 503 "try again", never PHP's own answer.
import { MEMORY_RESET, classifyObjectError, mayWrite } from './object-error.mjs';

// #4879: a line of the statement log. The line is cut, so whether an acknowledged statement can have saved something is
// decided here, from the whole statement, and marked at its end.
const SAVED = ' [saved]';
export const statementLine = (head, sql) => head + sql.slice(0, 160).replace(/\s+/g, ' ') + (savesWhenAcknowledged(sql) ? SAVED : '');
export const acknowledgedLine = (sql) => statementLine('ok  ', sql);
// A failed statement that can have kept a part (saved) is marked too.
export const failedLine = (sql, error, saved) => 'ERR ' + sql.slice(0, 160).replace(/\s+/g, ' ') + ' => ' + String(error).slice(0, 120) + (saved ? SAVED : '');
/** Whether a statement in this log can have saved something: acknowledged, or failed with a part kept. */
export const wroteAcknowledged = (log) => log.some((l) => l.endsWith(SAVED));

/** How many of a run's statement failures are the isolate memory reset. */
export function resetFailures(failures) {
	let n = 0;
	for (const f of failures || []) if (f && MEMORY_RESET.test(String(f.error || ''))) n++;
	return n;
}

export const WRITE_LOSS_MESSAGE = 'The request did not complete, and some changes may have been saved. Check before you try again.';
export const WRITE_LOSS_BODY = WRITE_LOSS_MESSAGE + '\n';
// #5018: a site that the storage limit keeps closed answers each request from the write-loss path, so these answers name the cause.
const withCause = (message, kind) => (kind === 'storage-full' ? message + ' The storage of the site is full.' : message);
export const WRITE_LOSS_CODE = 'skyphusion_write_loss';
// #352: the request frame was rolled back, PROVEN by the object's /_frame probe (state rolled-back, no
// commit point passed). This says nothing about an external effect of an outbound GET (#3852).
export const ROLLED_BACK_MESSAGE = 'The request did not complete. Nothing was saved in the site database. Check external services before you try again.';
// kind 'memory' and 'storage' are isolate resets (#398). kind 'internal' is a platform
// fault (#976, #1004): the same marker objectErrorHeaders uses, and no x-isolate-reset.
// A false x-isolate-reset: memory would be counted with the real memory resets.
function lossKindHeaders(kind) {
	if (kind === 'internal' || kind === 'storage-full' || kind === 'overloaded') return { 'x-platform-error': kind };
	return { 'x-isolate-reset': kind === 'storage' || kind === 'table-change' ? kind : 'memory' };
}
/**
 * #1617: the kind of a write-loss the OBJECT answered, read from the markers the object put on it (lossKindHeaders): a memory
 * or storage reset carries x-isolate-reset; an internal-kind loss (run ended, frame-close, request killed) carries
 * x-platform-error: internal and no x-isolate-reset; a full storage (#5018) carries x-platform-error: storage-full. Anything unmarked is internal: the front Worker never invents a memory reset.
 * @param {{ get(name: string): string | null }} headers
 */
export function lossKindOf(headers) {
	const reset = headers.get('x-isolate-reset');
	if (reset === 'storage' || reset === 'table-change') return reset;
	if (reset === 'memory') return 'memory';
	if (headers.get('x-platform-error') === 'storage-full') return 'storage-full';
	if (headers.get('x-platform-error') === 'overloaded') return 'overloaded';
	return 'internal';
}
/**
 * #1631 (RV-1622 N1): whether the front Worker asks the new isolate if the object's answer was rolled back (#352) and may then
 * rewrite it as a rollback. That is only for a 500 write-loss answer the object left open. A refused
 * write or read (x-sql-refused, #1579, #836) is the object's own final answer: the same statement is refused again, so a retry
 * label is wrong and the header is dropped by the rewrite. It passes through unchanged.
 * @param {number} status
 * @param {{ get(name: string): string | null }} headers
 */
export function frontProbesAnswer(status, headers) {
	const wl = headers.get('x-write-loss');
	if (status !== 500 || !wl || wl === 'rolled-back') return false;
	if (headers.get('x-sql-refused')) return false;
	return true;
}
/** The #352 answer when the frame is proven rolled back: still a 500, never a 302 with half a save. */
export function rolledBackResponse(json = false, kind = 'memory', undone = 0) {
	const headers = {
		'content-type': json ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
		'cache-control': 'no-store',
		...lossKindHeaders(kind),
		'x-write-loss': 'rolled-back',
		'x-write-undone': String(Number(undone) || 0),
	};
	const message = withCause(ROLLED_BACK_MESSAGE, kind);
	const body = json ? JSON.stringify({ code: WRITE_LOSS_CODE, message, data: { status: 500, rolledBack: true } }) : message + '\n';
	return { status: 500, headers, body };
}
/**
 * #795, the lead's ruling: a failure is classed by WHAT FAILED, not where. A PLATFORM failure is something our platform
 * did TO the statement (the memory reset, which resetFailures counts and the write-loss path answers; the database busy
 * or locked; out of memory; the disk or storage full; an I/O error; a timeout or a lost connection; no reply from the
 * Worker): PHP saw an empty or unapplied result that was not the truth, so the request answers a visible, retryable
 * failure. Anything else is a DETERMINISTIC statement error (no such table, a syntax or constraint error, the LIKE
 * pattern cap, a dialect miss): the statement itself is wrong and fails again on a retry, so it goes back to WordPress
 * through wpdb's error path (the SQLite integration's _do_query sets last_error), as MySQL's errors do. An unknown
 * message is deterministic: a retry loop is worse than WordPress's own handling, and the log line names its class.
 */
// #1178: the lean bridge's connection faults (socket closed mid-packet, connection lost or reset) belong here too.
export const PLATFORM_FAILURE = /socket closed|mid-packet|connection (?:lost|reset|closed|refused)|ECONNRESET|EPIPE|broken pipe|lost earlier in this run|exceeded its memory limit|SQLITE_BUSY|database is locked|SQLITE_NOMEM|out of memory|SQLITE_FULL|database or disk is full|SQLITE_IOERR|disk I\/O error|timed out|timeout|network connection lost|overloaded|no reply from the Worker|storage (?:reset|limit)|Durable Object storage caused object to be reset|^internal error; reference = [a-z0-9]+|reset because its code was updated/i;
/**
 * #1178: a write that failed on a CONNECTION fault may have been applied (the packet can reach MySQL before the socket
 * dies), so the answer must say "check before you try again", never "nothing was saved". A write MySQL refused was not.
 */
export function writeOutcomeUnknown(failures) {
	for (const f of failures || []) if (f && !f.savedNothing && (f.commits || (f.src ? isWriteSql(f.sql) : mayHaveSaved(f.sql))) && isConnectionFault(f.error)) return true; // #4877: a src is storage or d1
	return false;
}
/** The statements of a run that failed by the platform's hand (the reset among them). */
export function platformFailures(failures) {
	let n = 0;
	for (const f of failures || []) if (f && isPlatformFailure(f)) n++;
	return n;
}
/**
 * bd1201 (#1578): the classifier FAILS CLOSED for the storage layer. The platform's own texts are named (PLATFORM_FAILURE,
 * which now holds the #398 storage reset, the #976 internal error and the code-updated reset, the three the front Worker
 * already knew). A failure raised by the object's SQL storage (src 'storage') is DETERMINISTIC only when SQLite names a
 * statement error (DETERMINISTIC_FAILURE); any other text is a platform fault nobody has classed, and the request fails
 * instead of answering PHP's 2xx. A failure PHP reported itself (a dialect miss, src unset) keeps wpdb's path.
 */
export const DETERMINISTIC_FAILURE = /SQLITE_(?:ERROR|CONSTRAINT\w*|MISMATCH|RANGE|TOOBIG|MISUSE|AUTH|NOTFOUND|FORMAT|SCHEMA|NOTADB)|no such (?:table|column|function|index|collation|savepoint)|syntax error|incomplete input|ambiguous column|has no column|datatype mismatch|(?:UNIQUE|NOT NULL|FOREIGN KEY|CHECK|PRIMARY KEY) constraint|already exists|duplicate column|too many (?:terms|columns|SQL variables)|pattern too complex|Expression tree is too large|parser stack overflow|string or blob too big|reserved recovery table|injected statement failure|SAVEPOINT .{0,80} does not exist|no such savepoint|no transaction is active|cannot (?:start|commit|rollback) a transaction|Wrong number of parameter bindings|SQL code did not contain a statement|only the last statement can have parameters/i;
// #5043: a refusal that SQL gives again on every try, for a held option that is put back. An allow list: an unknown
// text is not lasting. workerd ends a constraint failure with its code, and a trigger's words stand before it, so that
// code is read first. SQLite's own words for a missing name come next, since the name can hold a platform word
// ("wp_login_timeout"); then the platform's texts. So an SQL error that no list here names (malformed JSON, integer
// overflow, a wrong number of values) keeps the site closed.
const CONSTRAINT_CODE = /: SQLITE_CONSTRAINT(?: \(extended: SQLITE_CONSTRAINT\w*\))?$/;
const MISSING_NAME = /^(?:no such (?:table|column): |table [^ ]+ has no column named ).*: SQLITE_ERROR$/s;
const LASTING_REFUSAL = /constraint failed|SQLITE_CONSTRAINT|SQLITE_MISMATCH|datatype mismatch|SQLITE_TOOBIG|string or blob too big|no such (?:table|column|function|collation|index)|has no column|because it is a view|cannot (?:UPDATE|INSERT into) generated column/i;
export function lastingRefusal(error) {
	if (CONSTRAINT_CODE.test(error) || MISSING_NAME.test(error)) return true;
	return !PLATFORM_FAILURE.test(error) && LASTING_REFUSAL.test(error);
}
export function isPlatformFailure(f) {
	const e = String((f && f.error) || '');
	if ((f && f.noConnection) || PLATFORM_FAILURE.test(e)) return true; // #5064: the bridge had no connection, under any text
	return Boolean(f && f.src === 'storage') && !DETERMINISTIC_FAILURE.test(e);
}
/**
 * #795: the answer to a request in which a SQL statement failed by the PLATFORM's hand, other than the isolate memory reset
 * (resetFailures counts those). Never a plausible wrong answer: PHP saw a failed read as an empty result, so its own
 * 200 or 404 would look like the truth. saved says whether the request may have kept a write:
 *   false (no database write kept): 503. Omit the request only for the stranded-frame refusal before PHP runs.
 *         After PHP runs, an outbound call may already have taken effect (#3852). Only GET, HEAD and OPTIONS
 *         without a method override receive retry advice (#3969, #4019).
 *   true  (a write may have been kept): 500 with no Retry-After, as writeLossResponse: "check before you try again".
 * Both are no-store, carry x-sql-failure (the count), and claim no isolate reset (there was none).
 */
export function statementFailureResponse(n, json = false, saved = false, request = null) {
	const headers = {
		'content-type': json ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
		'cache-control': 'no-store',
		'x-sql-failure': String(n),
		'x-write-loss': saved ? 'unknown' : 'none',
	};
	const retry = !saved && (request === null || !mayWrite(request)); // #4037: the same test as the gateway retry
	if (retry) headers['retry-after'] = '5';
	const message = saved ? WRITE_LOSS_MESSAGE : retry
		? 'The request did not complete. Nothing was saved in the site database. Please try again in a few seconds.'
		: ROLLED_BACK_MESSAGE;
	const status = saved ? 500 : 503;
	const body = json ? JSON.stringify({ code: WRITE_LOSS_CODE, message, data: { status, statementFailure: true } }) : message + '\n';
	return { status, headers, body };
}
/**
 * #836, the lead's ruling (option 2, 2026-11-20): a DETERMINISTIC refusal on a READ answers a non-retryable 500 that
 * names the refusal, for every request, visitors included. A plausible wrong 200 (an empty result that looks like
 * "nothing matched") is the worse error. A refusal is a limit of the platform's SQLite that MySQL does not have, so the
 * same query worked on the site's old host: the LIKE pattern cap, the bound-variable cap, the expression depth, the
 * statement or value size. An error MySQL raises too (no such table or column, syntax, a constraint) is NOT a refusal and
 * stays on wpdb's error path: WordPress relies on it (no such table is how it finds a site that is not installed yet).
 * Keep shrinking this class at the root (d1-dialect rewrites, #805 and #836 (a)), so this 500 stays rare.
 */
export const SQL_REFUSALS = [
	[/LIKE or GLOB pattern too complex/i, 'like-pattern'],
	[/too many SQL variables/i, 'too-many-variables'],
	[/Expression tree is too large|parser stack overflow/i, 'expression-depth'],
	[/string or blob too big|SQLITE_TOOBIG/i, 'too-big'],
];
export const SQL_REFUSED_CODE = 'skyphusion_sql_refused';
export const SQL_REFUSED_MESSAGE = 'The database refused a query this page needs. Nothing was changed. The same request will be refused again.';
/** The refusal a statement error names, or null when it is not one. */
export function sqlRefusal(error) {
	const e = String(error || '');
	if (!e) return null;
	for (const [re, kind] of SQL_REFUSALS) if (re.test(e)) return kind;
	return null;
}
/** The first refusal among the run's failed READS (SELECT or WITH), or null. A refused write stays on wpdb's path. */
export function readRefusal(failures) {
	for (const f of failures || []) {
		if (!f || !/^\s*(SELECT|WITH)\b/i.test(String(f.sql || ''))) continue;
		const kind = sqlRefusal(f.error);
		if (kind) return kind;
	}
	return null;
}
/**
 * The #836 answer: 500, no Retry-After (the same query is refused again), never cached, x-sql-refused names the
 * refusal. wrote says a write in the same request may have been kept: then the message is write-loss's "check before
 * you try again" and x-write-loss is unknown.
 */
export function refusedReadResponse(kind, json = false, wrote = false) {
	const headers = {
		'content-type': json ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
		'cache-control': 'no-store',
		'x-sql-refused': String(kind),
		'x-write-loss': wrote ? 'unknown' : 'none',
	};
	const message = wrote ? WRITE_LOSS_MESSAGE : SQL_REFUSED_MESSAGE;
	const body = json ? JSON.stringify({ code: SQL_REFUSED_CODE, message, data: { status: 500, refused: String(kind) } }) : message + '\n';
	return { status: 500, headers, body };
}
/** bd1201 (#1579): the first refusal among the run's failed WRITES (not SELECT or WITH), or null. Reads keep #836's own path. */
export function writeRefusal(failures) {
	for (const f of failures || []) {
		if (!f || /^\s*(SELECT|WITH)\b/i.test(String(f.sql || ''))) continue;
		const kind = sqlRefusal(f.error);
		if (kind) return kind;
	}
	return null;
}
/** Whether a /_frame answer PROVES the request kept nothing: rolled back, and no commit point passed. */
export function frameProvesRollback(frame) {
	return !!(frame && frame.state === 'rolled-back' && Number(frame.points) === 0);
}

/**
 * An API call gets JSON (the lead's ruling): a REST route or a client that asks for JSON.
 * The Store API checkout client then shows the message instead of failing to parse a text body.
 * Pretty permalinks use /wp-json/. Plain permalinks use /index.php/wp-json/ (#959).
 * A check that only starts with /wp-json/ misses that root.
 * Gutenberg's REST helper does not ask for JSON. The path has to match.
 */
function isRestPathname(pathname) {
	const path = String(pathname || '');
	const at = path.indexOf('/wp-json');
	if (at < 0) return false;
	const rest = path.slice(at + '/wp-json'.length);
	return rest === '' || rest.startsWith('/');
}
export function wantsJson(pathname, search, accept) {
	if (isRestPathname(pathname)) return true;
	if (/(^|[?&])rest_route=/.test(String(search || ''))) return true;
	return /application\/json/i.test(String(accept || ''));
}

/**
 * The answer for a request whose writes may be partly saved: status, headers, body. n is the
 * number of statements that failed in the reset, or 'unknown' when the reset killed the whole
 * request (the object answered nothing). kind is the reset (object-error.mjs): 'memory', or
 * 'storage' for a storage reset (#398). 'internal' is a platform fault (#1004): x-platform-error,
 * and no x-isolate-reset. 'storage-full' (#5018): x-platform-error: storage-full. No Retry-After, no Set-Cookie, never cached.
 *
 * phpStatus is PHP's own status on the write-loss log line (index.js), read before this
 * guard replaces the answer. It is not the status the client got: that is `answered`
 * (this status, or rolledBackResponse's). A phpStatus of 200 is still a lost write.
 */
export function writeLossResponse(n, json = false, kind = 'memory') {
	const headers = {
		'content-type': json ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
		'cache-control': 'no-store',
		...lossKindHeaders(kind),
		'x-write-loss': String(n),
	};
	const message = withCause(WRITE_LOSS_MESSAGE, kind);
	const body = json ? JSON.stringify({ code: WRITE_LOSS_CODE, message, data: { status: 500 } }) : message + '\n';
	return { status: 500, headers, body };
}

/**
 * The mail a request collected, when the request's writes may be partly lost (#368, the lead's
 * ruling: HOLD). With lostWrites > 0 nothing is sent: the client gets the #353 500 ("check before
 * you try again"), so a mail must not confirm a change that may not be saved, and a client retry
 * must not send a second one. The cost, accepted: a change that WAS saved loses its mail. Each held
 * mail is one structured event (never silent); it names the subject and the recipient count, never
 * an address (Workers Logs is not a mail log). Returns { send: [...], events: [...] }.
 */
export function heldRequestMail(pending, lostWrites, req = {}) {
	const list = Array.isArray(pending) ? pending : [];
	if (!(Number(lostWrites) > 0)) return { send: list, events: [] };
	const events = list.map((e) => ({
		'@event': 'email-held',
		m: 'email-held',
		where: 'request',
		lostWrites: Number(lostWrites),
		...(req.why ? { why: String(req.why).slice(0, 40) } : {}), // #1633: why a request with no counted write loss is held
		method: req.method || null,
		path: req.path || null,
		subject: String((e && e.subject) || '').slice(0, 80),
		recipients: (Array.isArray(e && e.to) ? e.to : [e && e.to]).filter(Boolean).length,
	}));
	return { send: [], events };
}

/**
 * The statements that failed in a request, for the write-loss event (#1619): the verb and the table
 * (sqlShape, never a value) and the error CLASS (memory, storage, internal, overloaded, or other), never the
 * error text, which can carry a value. At most max entries, so one event stays small; the caller logs the
 * full count beside it.
 */
export function failedStatements(failures, max = 8, tables = tableProvider) {
	const out = [];
	for (const f of failures || []) {
		if (out.length >= max) break;
		out.push({ s: sqlShape(f && f.sql, tables), c: classifyObjectError({ message: String((f && f.error) || '') }) || 'other' });
	}
	return out;
}

// The SQL text a log shape ever looks at (#1619, ernst RV-1620 r2 finding 3): every noteFailure already slices to 400, this makes the
// bound local, so a huge statement costs nothing after a memory failure.
const SHAPE_MAX = 400;
// The site's real table names (lowercase), from a provider the Worker registers (sqlite_master on b-dosql, read once and cached).
// No provider, or no names yet: no table can be named, so a shape is "VERB ?".
let tableProvider = () => null;
export function setShapeTables(provider) { tableProvider = typeof provider === 'function' ? provider : () => null; }

/**
 * The tokens of the first SHAPE_MAX characters, with every VALUE gone: string literals, comments and numbers are dropped.
 * Returns [{ t: 'w'|'i'|'q'|'p', v }]: a word, a backtick name, a double-quoted run, a punctuation char. A value can still
 * land in a 'w', 'i' or 'q' token when the dialect reads a quote differently than this scanner does; that is harmless
 * only because sqlShape trusts such a token as a table NAME solely when it is one of the site's real table names.
 */
function sqlTokens(s) {
	const out = [];
	for (let i = 0; i < s.length; ) {
		const c = s[i];
		if (/\s/.test(c)) { i++; continue; }
		if (c === '-' && s[i + 1] === '-') { const e = s.indexOf('\n', i); i = e < 0 ? s.length : e + 1; continue; }
		if (c === '#') { const e = s.indexOf('\n', i); i = e < 0 ? s.length : e + 1; continue; }
		if (c === '/' && s[i + 1] === '*') { const e = s.indexOf('*/', i + 2); i = e < 0 ? s.length : e + 2; continue; }
		if (c === "'" || c === '"' || c === '`') {
			let j = i + 1;
			while (j < s.length) {
				if (s[j] === '\\' && c !== '`') { j += 2; continue; }
				if (s[j] === c) { if (s[j + 1] === c) { j += 2; continue; } break; }
				j++;
			}
			out.push({ t: c === '`' ? 'i' : c === '"' ? 'q' : 's', v: c === "'" ? '' : s.slice(i + 1, j) });
			i = j + 1;
			continue;
		}
		if (/[A-Za-z_$]/.test(c)) { let j = i + 1; while (j < s.length && /[A-Za-z0-9_$]/.test(s[j])) j++; out.push({ t: 'w', v: s.slice(i, j) }); i = j; continue; }
		if (/[0-9]/.test(c)) { let j = i + 1; while (j < s.length && /[A-Za-z0-9_.]/.test(s[j])) j++; out.push({ t: 'n', v: '' }); i = j; continue; }
		out.push({ t: 'p', v: c });
		i++;
	}
	return out;
}
/**
 * The verb and the table of a SQL statement, for a log line: never its values. It FAILS CLOSED: the table is named only
 * when (1) the keyword that introduces it (FROM, INTO, UPDATE) stands at parenthesis depth 0, (2) the next token is a
 * name (a word, a backtick name or a double-quoted name, with an optional db. prefix), and (3) that name is one of the
 * site's real table names (setShapeTables). Anything else is "VERB ?", so no value can become the table unless a table
 * has that name, and the text printed is the table's own spelling from the list, never the token. A statement that
 * the two dialects read differently (a backslash before a quote, a -- with no space after it) is "VERB ?" too.
 * "OTHER" when the verb is not SELECT, INSERT, UPDATE, DELETE or REPLACE (the binary form, an empty string).
 */
export function sqlShape(sql, tables = tableProvider) {
	const text = String(sql || '').slice(0, SHAPE_MAX);
	const tok = sqlTokens(text);
	const first = tok[0];
	if (!first || first.t !== 'w') return 'OTHER';
	const verb = first.v.toUpperCase();
	if (!['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'REPLACE'].includes(verb)) return 'OTHER';
	if (/\\['"]/.test(text) || /--[^\s]/.test(text)) return verb + ' ?';
	let names = null;
	try { names = tables(); } catch { names = null; }
	if (!names || typeof names.get !== 'function') return verb + ' ?';
	const key = verb === 'UPDATE' ? 'UPDATE' : verb === 'INSERT' || verb === 'REPLACE' ? 'INTO' : 'FROM';
	let depth = 0;
	for (let k = 0; k < tok.length; k++) {
		const t = tok[k];
		if (t.t === 'p' && t.v === '(') depth++;
		else if (t.t === 'p' && t.v === ')') depth = Math.max(0, depth - 1);
		else if (depth === 0 && t.t === 'w' && t.v.toUpperCase() === key) {
			let n = tok[k + 1];
			if (n && tok[k + 2] && tok[k + 2].t === 'p' && tok[k + 2].v === '.' && tok[k + 3]) n = tok[k + 3];
			if (!n || (n.t !== 'w' && n.t !== 'i' && n.t !== 'q')) continue;
			const real = names.get(String(n.v).toLowerCase());
			if (real) return verb + ' ' + real;
		}
	}
	return verb + ' ?';
}

// The Worker reserves these labels for its own decisions about failures and rollback.
const LOSS_RESPONSE_HEADERS = new Set([
	'x-write-loss', 'x-isolate-reset', 'x-sql-refused', 'x-sql-failure', 'x-write-undone', 'x-platform-error',
]);
export function phpCanSetLossHeader(name) {
	return !LOSS_RESPONSE_HEADERS.has(name.toLowerCase());
}
