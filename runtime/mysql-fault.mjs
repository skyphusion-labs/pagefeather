import { HINT_SQL_MODES } from './versions-guard.mjs';

// #1178: a CONNECTION fault, as opposed to an error in the statement. The lean client's socket closed mid-packet on a warm
// isolate (cf759hl), and the request treated 5 failed statements as the statements' own errors.
// #4877: a query past the bound (connector.mjs QueryTimeout) was sent and its connection is dropped, so it is one too.
// "connect timed out" is not: nothing was sent.
export const CONNECTION_FAULT = /socket closed|mid-packet|connection (?:lost|reset|closed|refused)|network connection lost|ECONNRESET|EPIPE|broken pipe|stream (?:was )?(?:closed|cancelled|canceled)|lost earlier in this run|mysql: query timed out/i;

export function isConnectionFault(error) {
	return CONNECTION_FAULT.test(String(error || ''));
}

// A write, or any statement whose effect is not a pure read: never retried blind (it may have been applied).
export function isWriteSql(sql) {
	return /^\s*\(?\s*(INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|TRUNCATE|RENAME|LOCK|UNLOCK|CALL|DO|LOAD|GRANT|REVOKE|SET|START|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(String(sql || ''));
}

// #4877: whether a statement with no answer may have saved something. It decides only what the reply says, never a retry
// (those are below). It fails closed: a statement it does not know answers true, and so does an error in here. A comment does
// not hide the verb; an executable comment (/*! */, /*M! */) is code, and so is a second statement.
// LIMITS, stated: only the first 400 characters are read, as in the failure list (the whole text of a large statement
// overflows the regex stack), so a literal or a comment may have no end, and a long SELECT is read as a read although its
// end is not seen. A SELECT of a function that writes cannot be seen from the text.
const HEAD = 400;
const QUOTED_OR_COMMENT = /('(?:[^'\\]|\\[\s\S])*(?:'|\\?$)|"(?:[^"\\]|\\[\s\S])*(?:"|\\?$)|`(?:[^`]|``)*(?:`|$))|\/\*(?!M?!)[\s\S]*?(?:\*\/|$)|--(?=\s|$)[^\n]*|#[^\n]*/g;
const headOf = (sql) => String(sql || '').slice(0, HEAD);
const bare = (head) => head.replace(QUOTED_OR_COMMENT, (all, quoted) => (quoted ? "''" : ' ')).trim().replace(/[\s;]+$/, '');
const firstWord = (text) => /^[\s(]*([A-Za-z]+)/.exec(text)?.[1].toLowerCase();

export function mayHaveSaved(sql) {
	try {
		const head = headOf(sql);
		const cut = head.length >= HEAD;
		const text = bare(head);
		if (text.includes(';') || text.includes('/*')) return true;
		const words = (text.match(/[A-Za-z_]+/g) || []).map((w) => w.toLowerCase());
		const toFile = /\binto\s+(?:outfile|dumpfile)\b/i.test(text);
		switch (firstWord(text)) {
			case 'select': return toFile;
			case 'show': case 'use': case 'rollback': case 'savepoint': return false;
			case 'release': return words[1] !== 'savepoint';
			case 'explain': case 'describe': case 'desc': return words.includes('analyze');
			case 'begin': return words.length > 2 || (words.length === 2 && words[1] !== 'work');
			case 'start': return words[1] !== 'transaction';
			// A cut WITH may have lost its verb. FOR UPDATE locks and saves nothing.
			case 'with': return cut || toFile || /\b(?:insert|update|delete|replace)\b/i.test(text.replace(/\bfor\s+update\b/gi, ''));
			// Only these forms of SET save nothing. The last test reads the quoted text too: a name can be in backticks.
			case 'set': return cut || !/^set\s+(?:names\b|session\b|@(?!@))/i.test(text) || /\b(?:global|persist|persist_only|password|autocommit)\b/i.test(head);
			default: return true;
		}
	} catch {
		return true;
	}
}

// #4879: whether a statement that the database ACKNOWLEDGED can have saved something. mayHaveSaved() above is for a
// statement with NO answer and counts BEGIN, START, SET and SAVEPOINT; these save nothing by themselves (a commit that
// one of them makes is of writes that were counted when they were acknowledged). It reads the whole statement, in linear
// time. It fails closed: a word or a form that it does not know answers true, and so does an error in here.
// An executable comment (/*! */, /*M! */) is not in the lead: a server runs it, skips it or reads it with the rest.
const SAVE_LEAD = /^(?:\s+|\(|\/\*(?!M?!)[\s\S]*?\*\/|--(?=\s)[^\n]*|#[^\n]*)*/;
const EXECUTABLE = /^\/\*M?!\d*/;
// In one of these statements, an executable comment that is not in a string can hold the part that saves.
const CODE_CARRIERS = new Set(['begin', 'start', 'set', 'with', 'select', 'values', 'explain', 'describe', 'desc']);
const hasExecutable = (sql) => {
	for (const m of sql.matchAll(TXN_NOISE)) if (!m[1] && EXECUTABLE.test(m[0])) return true;
	return false;
};
const OUTFILE = /\binto\s+(?:outfile|dumpfile)\b/i;
// insert( and replace( are functions.
const WITH_WRITE = /\b(?:update|delete)\b|\b(?:insert|replace)\b(?!\s*\()/i;
// The only forms of these words that save nothing. They are matched with the comments away (txnCode).
const PLAIN_BEGIN = /^begin(?:\s+work)?\s*;?$/i;
const PLAIN_START = /^start\s+transaction(?:(?:\s*,)?\s+(?:read\s+(?:only|write)|with\s+consistent\s+snapshot))*\s*;?$/i;
const PLAIN_SET = /^set\s+(?:(?:names|charset|character\s+set)(?=[\s'"])|(?:(?:session|local)\s+)?transaction\s|@'[^']*'\s*:?=|(?:(?:session|local)\s+|@@(?:(?:session|local)\.)?|@)?(?!(?:statement|global|persist|persist_only|password|role|default|resource)\b)[\w$.]+\s*:?=)/i;
// The object's SQLite. These pragmas set the connection, and the SQLite driver sends some in each request. These others
// read with an argument. Any other pragma with a value can write the file (user_version, application_id).
const CONNECTION_PRAGMA = /^pragma\s+(?:\w+\s*\.\s*)?(?:foreign_keys|defer_foreign_keys|busy_timeout|synchronous|cache_size|cache_spill|temp_store|mmap_size|case_sensitive_like|ignore_check_constraints|recursive_triggers|reverse_unordered_selects|query_only|read_uncommitted|locking_mode|automatic_index|analysis_limit|trusted_schema|writable_schema|legacy_alter_table)\b(?:\s*(?:=\s*[\w'"-]+|\((?:\s*[\w'"-]+)?\s*\)))?(?:\s*;)?\s*$/i;
const READ_PRAGMA = /^pragma\s+(?:\w+\s*\.\s*)?(?:table_info|table_xinfo|table_list|index_list|index_info|index_xinfo|foreign_key_list|foreign_key_check|integrity_check|quick_check)\s*\([^();]*\)(?:\s*;)?\s*$/i;

function saves(sql) {
	const text = sql.replace(SAVE_LEAD, '');
	const open = EXECUTABLE.exec(text)?.[0];
	if (open) {
		// What is in the comment and what follows it: both must save nothing.
		const end = text.indexOf('*/', open.length);
		return end < 0 || [text.slice(open.length, end), text.slice(end + 2)].some((part) => /[^\s;)]/.test(part) && saves(part));
	}
	const word = /^[A-Za-z]+/.exec(text)?.[0].toLowerCase();
	if (CODE_CARRIERS.has(word) && hasExecutable(text)) return true;
	switch (word) {
		case 'select': case 'values': return OUTFILE.test(txnCode(text));
		case 'show': case 'use': case 'commit': case 'rollback': case 'savepoint': case 'release': case 'lock': case 'unlock': case 'prepare': case 'deallocate': return false;
		case 'begin': return !PLAIN_BEGIN.test(txnCode(text).trim());
		case 'start': return !PLAIN_START.test(txnCode(text).trim());
		case 'set': return /\b(?:global|persist|persist_only|password)\b/i.test(text) || !PLAIN_SET.test(txnCode(text).trim());
		case 'explain': case 'describe': case 'desc': return /\banalyze\b/i.test(text);
		case 'pragma': return /[=(]/.test(text) && !CONNECTION_PRAGMA.test(text) && !READ_PRAGMA.test(text);
		case 'with': {
			const code = txnCode(text);
			return OUTFILE.test(code) || WITH_WRITE.test(code.replace(/\bfor\s+update\b/gi, ''));
		}
		default: return true;
	}
}
export function savesWhenAcknowledged(sql) {
	try {
		return saves(String(sql));
	} catch {
		return true; // a regex can overflow on megabytes of escapes, and the server ran the statement
	}
}

// A statement of these kinds that the server refused left nothing, and so did a SET of the PLAIN_SET forms. DDL is not
// here: MariaDB keeps the finished part of a failed DROP of a list, and CREATE OR REPLACE can drop the old table first.
// A CALL, a compound statement, SET STATEMENT or a kind that is not here can have kept a part.
const ALL_OR_NOTHING = /^(?:select|insert|update|delete|replace|with|pragma)\b/i;
/** Whether a statement that FAILED can have saved something. In doubt, and on an error in here: true. */
export function savesWhenFailed(sql) {
	try {
		if (!savesWhenAcknowledged(sql)) return false;
		const text = String(sql).replace(SAVE_LEAD, '');
		if (ALL_OR_NOTHING.test(text)) return false;
		return !/^set\b/i.test(text) || hasExecutable(text) || !PLAIN_SET.test(txnCode(text).trim());
	} catch {
		return true;
	}
}

/**
 * #4879: whether the open transaction holds nothing that a COMMIT can save. The bridges call it before a statement goes
 * out (ok false) and after the server acknowledged it (ok true). It starts false and only a BEGIN makes it true.
 */
export function stillClean(clean, sql, ok) {
	try {
		if (!ok) return clean && !savesWhenAcknowledged(sql);
		if (opensTransaction(sql)) return true;
		return clean && txnAfter(sql, { open: true, manual: true }).open;
	} catch {
		return false;
	}
}
export const isCommit = (sql) => /^\s*commit\b/i.test(sql);

// #4899: what a statement that answered ok did to the transaction. The same rules as skyphusion_hd_txn_note() and
// skyphusion_hd_commits() (php/hyperdrive-db.php); tests/a2/txn-state-cases.json is run by both. In doubt it stays open.
const TXN_LEAD = /^(?:\s|\/\*(?!\+)[\s\S]*?\*\/|--[^\n]*(?:\n|$)|#[^\n]*(?:\n|$))*/;
// A comment between the words of a committing form counts as a space; the text of a /*! comment stays.
const TXN_GAPS = /\/\*!\d*|\*\/|\/\*(?!!)[\s\S]*?\*\/|--[^\n]*|#[^\n]*/g;
const TXN_COMMITS = /^(?:(?:create|alter|drop) (?:(?:or replace|unique|fulltext|spatial|online|offline|aggregate|algorithm ?= ?\w+|definer ?= ?(?:current_user(?: ?\( ?\))?|(?!current_user(?:[ (]|$))\S+)|sql security \w+) )*(?:table|view|index|database|schema|trigger|procedure|function|event|user|role|server|tablespace)\b|rename (?:tables?|user)\b|truncate\b|lock tables?\b)/i;

// Quoted strings and names, the marks of an executable comment (/*! */, MySQL runs what is inside) and comments.
// A string or comment with no end runs to the end of the text: a match that fails there would be tried again at every
// later quote, in quadratic time.
const TXN_NOISE = /('[^'\\]*(?:\\[\s\S][^'\\]*)*(?:'|\\?$)|"[^"\\]*(?:\\[\s\S][^"\\]*)*(?:"|\\?$)|`[^`]*(?:`|$))|\/\*!\d*|\*\/|\/\*[\s\S]*?(?:\*\/|$)|--(?=\s|$)[^\n]*|#[^\n]*/g;
// The code of a statement: a comment is a space; a string is emptied unless it is a value of autocommit.
const WORD = /[\w$]/;
const txnCode = (sql) => sql.replace(TXN_NOISE, (all, quoted, at) => {
	if (!quoted) return ' ';
	// A quoted name is a word of its own: UPDATE`t` must not read as one word.
	if (quoted[0] === '`') {
		const name = quoted.slice(1, -1).toLowerCase() === 'autocommit' ? 'autocommit' : 'x';
		return (WORD.test(sql[at - 1] ?? '') ? ' ' : '') + name + (WORD.test(sql[at + all.length] ?? '') ? ' ' : '');
	}
	return /^.(0|1|off|on|false|true).$/i.test(quoted) ? quoted : "''";
});
// Each parenthesised group becomes `_`, in one pass: a comma inside one does not end an assignment.
function ungroup(text) {
	const open = [], groups = [];
	for (const m of text.matchAll(/[()]/g)) {
		if (m[0] === '(') { open.push(m.index); continue; }
		if (!open.length) continue;
		const from = open.pop();
		while (groups.length && groups.at(-1)[0] > from) groups.pop();
		groups.push([from, m.index + 1]);
	}
	let out = '', at = 0;
	for (const [from, to] of groups) { out += text.slice(at, from) + '_'; at = to; }
	return out + text.slice(at);
}
// The session's autocommit after `SET <list>`: each assignment in order. GLOBAL, PERSIST and PERSIST_ONLY do not change
// the session, and the word holds for the names after it that have none (@@ does not). A session value that is not a
// complete literal leaves `manual` as 'doubt': it counts as off, but a later 1 is not taken to commit (it may have
// been on all along).
function txnSet(list, { open, manual }) {
	const s = ungroup(list);
	let word = 'session';
	for (let item of s.replace(/;\s*$/, '').split(',')) {
		const w = /^\s*(global|persist_only|persist|session|local)\s+/i.exec(item);
		if (w) { word = w[1].toLowerCase(); item = item.slice(w[0].length); }
		const v = /^\s*(?:@@\s*(?:(global|persist_only|persist|session|local)\s*\.\s*)?)?autocommit\s*:?=([\s\S]*)$/i.exec(item);
		if (!v) continue;
		const scope = v[1]?.toLowerCase() ?? (item.trimStart().startsWith('@@') ? 'session' : word);
		if (scope !== 'session' && scope !== 'local') continue;
		const literal = /^\s*(['"]?)(0|1|off|on|false|true)\1\s*$/i.exec(v[2]);
		if (!literal) { manual = 'doubt'; continue; }
		const off = ['0', 'off', 'false'].includes(literal[2].toLowerCase());
		// Turning autocommit back on commits; setting it to 1 when it is 1 does not.
		if (manual === true && !off) open = false;
		manual = off;
	}
	return { open, manual };
}
/** The state after `sql`: open (BEGIN) and manual (autocommit is off: false, true or 'doubt'). */
export function txnAfter(sql, { open, manual }) {
	try {
		return txnStep(sql, { open, manual });
	} catch {
		return { open, manual }; // an open transaction stays open
	}
}
function txnStep(sql, { open, manual }) {
	const text = String(sql).replace(TXN_LEAD, '');
	const m = /^(start|begin|commit|rollback|set|create|alter|drop|rename|truncate|lock)\b/i.exec(text);
	if (!m) return { open, manual };
	const word = m[1].toLowerCase();
	if (word === 'begin') return { open: true, manual };
	if (word === 'start' || word === 'commit' || word === 'rollback' || word === 'set') {
		const rest = txnCode(text.slice(m[0].length));
		if (word === 'set') return txnSet(rest, { open, manual });
		if (word === 'start') return { open: open || /^\s*transaction\b/i.test(rest), manual };
		if (word === 'rollback' && /^(\s+work)?\s+to\b/i.test(rest)) return { open, manual };
		return { open: /\band\s+chain\b/i.test(rest), manual };
	}
	const commits = TXN_COMMITS.test(text.slice(0, 600).replace(TXN_GAPS, ' ').replace(/\s+/g, ' '));
	return { open: commits ? false : open, manual };
}

/**
 * #5027: whether the open transaction is the drop-in's own after a statement that answered ok. m.ours marks its START
 * TRANSACTION (php/hyperdrive-db.php). A BEGIN of a plugin takes over, and whatever ends the transaction ends the claim.
 */
export function ownedAfter(owned, m) {
	if (m.ours) return true;
	return owned && !opensTransaction(m.mysql) && txnAfter(m.mysql, { open: true, manual: true }).open;
}

// #4879: a statement that was sent and got no MySQL answer is of unknown result, whatever the socket said. The client knows
// what it did: it handed the statement to the socket, and no OK, result or ERR packet came. No list of texts is needed for
// that. CONNECTION_FAULT still covers what this cannot: an ERR packet whose text says the connection went, the storage and
// D1 failures, a failed connect, and which lost reads are sent once more (mysql-lean-bridge.js).
// PHP gets one fixed text and errno (CR_SERVER_LOST) in place of the socket's own.
export const UNANSWERED_ERROR = 'mysql: connection lost after the statement was sent';
export const UNANSWERED_ERRNO = 2013;
// Errnos of an ERR packet that says the session is gone, not what became of the statement. Both paths use this set.
export const lostSession = new Set([1053, 1158, 1159, 1160, 1161, 1927, 2006, 2013, 2055, 4031]);
/**
 * An ERR packet: the lean client marks it (errPacket), mysql2 gives it sqlMessage. An errno alone is no proof: an
 * exception of a socket can carry one.
 */
export function serverAnswered(e) {
	return Boolean(e && (e.errPacket || e.sqlMessage !== undefined)) && Number(e.errno) > 0 && !lostSession.has(Number(e.errno));
}

/** #5027: the answer for a COMMIT that failed. unknown: the server did not say that it refused it, so it may have committed. */
export function commitFailure(reply) {
	const n = Number(reply.errno) || 0;
	const refused = !reply.timedOut && ((n >= 1000 && n < 2000) || n >= 3000) && !isConnectionFault(reply.error);
	return { failed: true, error: String(reply.error || 'COMMIT failed'), errno: reply.errno, unknown: !refused && !reply.savedNothing };
}

/** #4877: BEGIN or START TRANSACTION. MySQL commits an open transaction first, so with one open it may save. */
export function opensTransaction(sql) {
	const first = firstWord(bare(headOf(sql)));
	return (first === 'begin' || first === 'start') && !mayHaveSaved(sql);
}

// #1810: the retry decision FAILS CLOSED. LIMITS, stated: the classifier reads the statement TEXT only. It cannot see what a name
// is on the server (a view, a table whose rows are session-scoped); a statement is judged by its words. Rule 1's live arm today is
// "no connection was made" (c === null in mysql-lean-bridge.js): once query() is entered, querySent is already true, so the
// querySent === false arm is not reachable now and stays as the guard for a future client that can fault before write(). A statement is sent again after a connection fault in exactly two cases:
//  1. the client PROVES the query packet was never handed to the socket writer (the fault came at connect, before write()),
//     so the server never saw it and ANY statement is safe to send (mysql-lean.js querySent, read in mysql-lean-bridge.js);
//  2. the statement is a pure read, decided by ALLOW lists all the way down (retryVerdict below): the first word, every
//     reserved word, every called function. Nothing is decided by a deny list, by error text, or by a comment strip.
// A rejected write() is NOT proof the server did not get the packet (the client sets querySent BEFORE it calls write()).

// #1179 CodeQL: the SQL's tokens in source order. kind 'str' is a '...' or "..." literal, 'quoted' a backtick name (any
// characters, `` as one backtick), 'bare' a [A-Za-z0-9_$]+ word. start and end index into the SQL text. Names are compared as
// tokens, never built into a RegExp. A backslash escapes ANY next character, a newline too (a literal the scan ends early
// would hide the code after it).
// The tokenizer ASSUMES backslash escapes in literals (the server default; the WordPress sql_mode list never sets
// NO_BACKSLASH_ESCAPES). Under NO_BACKSLASH_ESCAPES a literal ends early in the server's view and the scan reads on: a stray
// quote then refuses ('unexpected-text'), so the text after it is never trusted.
const TOKEN_RE = /'(?:[^'\\]|\\[\s\S])*'|"(?:[^"\\]|\\[\s\S])*"|`((?:[^`]|``)*)`|([A-Za-z0-9_$]+)/g;
export function sqlTokens(sql) {
	const out = [];
	const s = String(sql || '');
	const re = new RegExp(TOKEN_RE.source, 'g');
	let m;
	while ((m = re.exec(s))) {
		const end = m.index + m[0].length;
		if (m[1] !== undefined) out.push({ kind: 'quoted', text: m[1].replace(/``/g, '`').toLowerCase(), start: m.index, end });
		else if (m[2] !== undefined) out.push({ kind: 'bare', text: m[2].toLowerCase(), start: m.index, end });
		else out.push({ kind: 'str', text: '', raw: m[0], start: m.index, end });
	}
	return out;
}
// The identifier tokens, lowercased (quoted or bare; literals are skipped).
export function sqlIdentifiers(sql) {
	return sqlTokens(sql).filter((t) => t.kind !== 'str').map((t) => t.text);
}

// Every MySQL 8.0 reserved word (the manual's keyword table, entries marked (R), fetched 2026-12-08), plus the MariaDB-only
// ones. A reserved word in a statement is refused unless CLAUSE_WORDS names it.
export const RESERVED_WORDS = new Set(`
	accessible
	add all alter analyze and as asc asensitive before between bigint binary blob both by call cascade case
	change char character check collate column condition constraint continue convert create cross cube cume_dist
	current_date current_role current_time current_timestamp current_user cursor database databases day_hour
	day_microsecond day_minute day_second dec decimal declare default delayed delete dense_rank desc describe
	deterministic distinct distinctrow div double drop dual each else elseif empty enclosed escaped except exists
	exit explain false fetch first_value float float4 float8 for force foreign from fulltext function generated
	get grant group grouping groups having high_priority hour_microsecond hour_minute hour_second if ignore in
	index infile inner inout insensitive insert int int1 int2 int3 int4 int8 integer intersect interval into
	io_after_gtids io_before_gtids is iterate join json_table key keys kill lag last_value lateral lead leading
	leave left like limit linear lines load localtime localtimestamp lock long longblob longtext loop
	low_priority master_bind master_ssl_verify_server_cert match maxvalue mediumblob mediumint mediumtext
	middleint minute_microsecond minute_second mod modifies natural no_write_to_binlog not nth_value ntile null
	numeric of on optimize optimizer_costs option optionally or order out outer outfile over partition
	percent_rank precision primary procedure purge range rank read read_write reads real recursive references
	regexp release rename repeat replace require resignal restrict return returning revoke right rlike row
	row_number rows schema schemas second_microsecond select sensitive separator set show signal smallint spatial
	specific sql sql_big_result sql_calc_found_rows sql_small_result sqlexception sqlstate sqlwarning ssl
	starting stored straight_join system table terminated then tinyblob tinyint tinytext to trailing trigger true
	undo union unique unlock unsigned update usage use using utc_date utc_time utc_timestamp values varbinary
	varchar varcharacter varying virtual when where while window with write xor year_month zerofill
`.split(/\s+/).filter(Boolean));

// Words that are not reserved in MySQL but name a sequence or a lookahead on a server we may deploy on (MariaDB NEXT VALUE FOR,
// PREVIOUS VALUE FOR, NEXTVAL(), LASTVAL(); Oracle-style s.nextval needs no parenthesis). A statement holding one as a bare
// word is refused: a read that advances a sequence is not a pure read. A backtick name is an identifier and passes.
export const DIALECT_WORDS = new Set(['next', 'nextval', 'lastval', 'previous', 'currval', 'setval']);

// The reserved words a pure read may use, taken from the WordPress and WooCommerce query log (tests/fixtures, see
// runtime/tests/fixtures/retry/README.md). Everything else reserved refuses: INSERT, UPDATE, DELETE, REPLACE, CREATE, DROP, SET,
// CALL, DO, LOAD, LOCK, FOR, INTO, ANALYZE, WITH (after the first word), TABLE, VALUES, PROCEDURE, OUTFILE, and the rest.
const CLAUSE_WORDS = new Set(`
	select from where and or not xor in is null like between join inner left right outer cross natural on using
	group by order asc desc limit having as distinct union all exists case when then else true false div mod
	regexp rlike interval binary collate unsigned char character decimal sql_calc_found_rows separator dual
	current_timestamp current_date current_time utc_timestamp utc_date utc_time
`.split(/\s+/).filter(Boolean));

// The functions a pure read may call (a name before "(", with or without a space), lowercased. From the same log. SLEEP,
// BENCHMARK, GET_LOCK, NEXTVAL, LAST_INSERT_ID, FOUND_ROWS, ROW_COUNT, DATABASE, USER and every stored function refuse by
// not being here: there is no deny list.
const FUNCTIONS = new Set(`
	count max min sum avg concat concat_ws coalesce ifnull nullif if lower upper length char_length substring
	substr trim ltrim rtrim replace left right cast convert now curdate date unix_timestamp from_unixtime
	date_format date_add date_sub datediff timestampdiff year month day hour floor ceil ceiling round abs
	group_concat locate instr rand greatest least isnull find_in_set
`.split(/\s+/).filter(Boolean));

// The SHOW kinds that answer the same on a new connection: schema questions. SHOW WARNINGS, ERRORS, STATUS, VARIABLES,
// PROCESSLIST, GRANTS and the rest are session or server state and refuse.
const SHOW_KINDS = new Set(['tables', 'columns', 'fields', 'index', 'indexes', 'keys', 'collation']);

// The one comment a pure read may carry: the optimizer hint php/hyperdrive-sql-mode.php (skyphusion_hd_hint) writes right
// after the first keyword, in exactly this form: `SELECT /*+ SET_VAR(sql_mode='<MODES>') */ ...`, every mode on the
// versions-guard allowlist (the copy of the provider list). Anything else in a comment position refuses: a comment is code.
const HINT_SELECT = /^([ \t\r\n]*(?:SELECT|select)) \/\*\+ SET_VAR\(sql_mode='([A-Z_,]*)'\) \*\//;
const HINT_MODE_SET = new Set(HINT_SQL_MODES);
function withoutHint(sql) {
	const m = HINT_SELECT.exec(sql);
	if (!m || !m[2] || !m[2].split(',').every((x) => HINT_MODE_SET.has(x))) return sql;
	return m[1] + sql.slice(m[0].length);
}

// What the text between the tokens may hold: whitespace, parentheses, the operators and punctuation a plain read uses. A
// comment start, a semicolon, an @ (user or system variable), a stray quote or backslash, a brace, a non-ASCII byte: refused.
const PLAIN_PUNCT = /^[ \t\r\n(),.*=<>!+\-/%&|^~]*$/;

const refuse = (reason) => ({ ok: false, reason });
const ok = { ok: true, reason: 'pure-read' };

// Is the token at i followed by "(" (a call)? Whitespace between is allowed (a stored function may be called with a space).
function isCall(sql, end) {
	let j = end;
	while (j < sql.length && (sql[j] === ' ' || sql[j] === '\t' || sql[j] === '\r' || sql[j] === '\n')) j++;
	return sql[j] === '(';
}
function dotBefore(sql, start) {
	let j = start - 1;
	while (j >= 0 && (sql[j] === ' ' || sql[j] === '\t' || sql[j] === '\r' || sql[j] === '\n')) j--;
	return sql[j] === '.';
}
const shortWord = (w) => String(w).slice(0, 32);

// The verdict for a statement: { ok, reason }. ok means a new connection answers it the same and it changes nothing.
// tempTables: the TEMPORARY tables this run created (a new connection does not have them).
export function retryVerdict(sql, tempTables = null) {
	const text = withoutHint(String(sql || ''));
	const toks = sqlTokens(text);
	// 1. the text between and around tokens: no comment, no variable, no second statement, no stray quote.
	let prev = 0;
	for (const t of toks) {
		const gap = text.slice(prev, t.start);
		if (!PLAIN_PUNCT.test(gap)) return refuse(gapReason(gap));
		if (gap.includes('--') || gap.includes('/*') || gap.includes('*/')) return refuse('comment');
		prev = t.end;
	}
	const tail = text.slice(prev);
	if (!PLAIN_PUNCT.test(tail)) return refuse(gapReason(tail));
	if (tail.includes('--') || tail.includes('/*') || tail.includes('*/')) return refuse('comment');
	const words = toks.filter((t) => t.kind !== 'str');
	// the first TOKEN (not the first word) decides: a literal or a quoted name before SELECT refuses
	if (!toks.length || toks[0].kind !== 'bare') return refuse('statement');
	// the first token follows only whitespace and "(" (a parenthesized SELECT)
	if (!/^[ \t\r\n(]*$/.test(text.slice(0, toks[0].start))) return refuse('statement');
	// A literal before "(" is never a function name, and under ANSI_QUOTES a "double-quoted" token is a NAME, so it counts for
	// the temporary-table check. A single-quoted literal is only a value.
	for (const t of toks) {
		if (t.kind !== 'str') continue;
		if (isCall(text, t.end)) return refuse('string-call');
		if (t.raw[0] !== '"') continue;
		const name = t.raw.slice(1, -1).replace(/""/g, '"').toLowerCase();
		if (tempTables?.has(name)) return refuse('temp-table');
		if (dotBefore(text, t.start) && DIALECT_WORDS.has(name)) return refuse('keyword:' + shortWord(name));
	}
	// 2. the first word, and how many head tokens it consumes.
	const first = words[0].text;
	let head = 0;
	if (first === 'select') head = 0;
	else if (first === 'with') head = 1; // the outer statement is a SELECT: any DML word after it is a reserved word and refuses below
	else if (first === 'describe' || first === 'desc') head = 1;
	else if (first === 'explain') {
		let i = 1;
		if (words[i] && words[i].kind === 'bare' && words[i].text === 'format') i += 2;
		if (!words[i] || words[i].kind !== 'bare' || words[i].text !== 'select') return refuse('explain-form'); // EXPLAIN ANALYZE runs the statement
		head = i;
	} else if (first === 'show') {
		let i = 1;
		if (words[i] && words[i].kind === 'bare' && (words[i].text === 'full' || words[i].text === 'extended')) i++;
		const k = words[i] && words[i].kind === 'bare' ? words[i].text : '';
		const k2 = words[i + 1] && words[i + 1].kind === 'bare' ? words[i + 1].text : '';
		if (SHOW_KINDS.has(k)) head = i + 1;
		else if ((k === 'table' && k2 === 'status') || (k === 'create' && k2 === 'table')) head = i + 2;
		else return refuse('show-kind');
	} else return refuse('statement:' + shortWord(first));
	if (first !== 'select' && text.slice(0, toks[0].start).includes('(')) return refuse('statement'); // "(" first only for SELECT
	// 3. every token after the head: a name of a TEMPORARY table of this run, a called function, a reserved word.
	for (let i = 0; i < words.length; i++) {
		const t = words[i];
		if (tempTables && tempTables.size && tempTables.has(t.text)) return refuse('temp-table');
		if (i < head) continue;
		const call = isCall(text, t.end);
		if (t.kind === 'quoted') {
			if (dotBefore(text, t.start) && DIALECT_WORDS.has(t.text)) return refuse('keyword:' + shortWord(t.text));
			if (call) return refuse('quoted-function'); // a backtick name before "(" is a stored function, never a built-in
			continue;
		}
		if (call && dotBefore(text, t.start)) return refuse('qualified-function');
		if (DIALECT_WORDS.has(t.text)) return refuse('keyword:' + shortWord(t.text));
		if (CLAUSE_WORDS.has(t.text)) continue;
		if (call) {
			if (!FUNCTIONS.has(t.text)) return refuse('function:' + shortWord(t.text));
			continue;
		}
		if (RESERVED_WORDS.has(t.text)) return refuse('keyword:' + shortWord(t.text));
	}
	return ok;
}
function gapReason(gap) {
	if (gap.includes('@')) return 'user-variable';
	if (gap.includes(';')) return 'multi-statement';
	if (gap.includes('#') || gap.includes('--') || gap.includes('/*')) return 'comment';
	return 'unexpected-text';
}

export function retryableRead(sql, tempTables = null) {
	return retryVerdict(sql, tempTables).ok;
}

// Recognize CREATE TEMPORARY TABLE even when comments separate the keywords.
export function isCreateTemporaryTable(sql) {
	const token = /\s+|\/\*[\s\S]*?\*\/|--[ \t][^\n]*|#[^\n]*|([A-Za-z0-9_$]+)/gy;
	for (const keyword of ['create', 'temporary', 'table']) {
		let match;
		do {
			match = token.exec(sql);
		} while (match && match[1] === undefined);
		if (match?.[1].toLowerCase() !== keyword) return false;
	}
	return true;
}

// Return the table name without its schema. Accept both SQL identifier quote styles.
const TEMP_TABLE_HEAD = /^\s*CREATE\s+TEMPORARY\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?/i;
const TEMP_TABLE_PART = /^`(?:[^`]|``)+`|^"(?:[^"]|"")+"|^[A-Za-z0-9_$]+/;

export function tempTableName(sql) {
	const text = String(sql || '');
	const head = TEMP_TABLE_HEAD.exec(text);
	if (!head) return null;
	const rest = text.slice(head[0].length);
	const first = TEMP_TABLE_PART.exec(rest);
	if (!first) return null;
	const suffix = rest.slice(first[0].length).trimStart();
	const name = suffix.startsWith('.') ? TEMP_TABLE_PART.exec(suffix.slice(1).trimStart())?.[0] : first[0];
	if (!name) return null;
	if (name.startsWith('`')) return name.slice(1, -1).replace(/``/g, '`').toLowerCase();
	if (name.startsWith('"')) return name.slice(1, -1).replace(/""/g, '"').toLowerCase();
	return name.toLowerCase();
}
