import { tokensEqual } from './token-equal.mjs';

// Import an existing site's MySQL dump into variant a's database (issue #31,
// deploy/import.sh, deploy/import/mysql-prepare.py). Variant a only: MySQL
// (MariaDB, or PlanetScale for a2) through Hyperdrive. The caller passes the
// MySQL client. With PHP_IN_DO=on that client lives in the PhpRuntime object,
// and index.js sends /_sqlimport there (#551). No client: 404.
//
//   GET  /_sqlimport?info=1    {version, flavour, max_allowed_packet, sql_mode, prefix}
//   GET  /_sqlimport?grants=1  {grants: [lines of SHOW GRANTS FOR CURRENT_USER()], database, version, databases: [SHOW DATABASES]} (#1545, #1710)
//   GET  /_sqlimport?counts=1  {tables: {name: {rows, min_pk}}} for the site's own tables (#487);
//                              a count that is not an integer is a 500, not a null
//   POST /_sqlimport[?replace=1]  JSON lines {"sql": "..."}, in order
//   POST /_sqlimport?preflight=1  JSON lines of CREATE TABLE: each one runs
//        under a scratch name (<prefix>impchk_<n>) in the DDL mode below, then is
//        dropped. No other table is touched. deploy/import/sqlimport.py runs
//        it for every CREATE of a dump before replace=1 empties the site.
//
// DDL mode: a CREATE runs as BEGIN; SET SESSION sql_mode='NO_AUTO_VALUE_ON_ZERO';
// CREATE; COMMIT (COMMIT whenever BEGIN ran). Hyperdrive and Vitess do not keep
// a SET from one statement to the next outside a transaction, and a SET_VAR
// hint cannot go on DDL; inside a transaction the SET holds for the DDL
// (docs/research/approach-a2.md, probe E2; php/hyperdrive-db.php does the same).
// Without it PlanetScale's strict default mode refused Action Scheduler's
// DEFAULT '0000-00-00 00:00:00' (errno 1067, wp-a2, 2026-11-06). Four calls,
// not one round trip: the bridge runs one statement per call.
//
// It needs the SPIKE_TOKEN secret and its x-spike-token header (no token set:
// refused, unlike other spike endpoints). Every statement must pass
// checkStatement() before any runs: only DROP TABLE IF EXISTS, CREATE TABLE,
// INSERT ... VALUES, and one narrow UPDATE (sample-store admin password on the
// site's users table, ID 1 only), on one of the site's own tables (#487).
// Nothing else (no GRANT, SET, LOAD DATA, SELECT, INTO OUTFILE, a function in
// VALUES, a comment, a second statement). replace=1 first drops the site's own
// tables. MySQL commits DDL on its own, so a part that fails leaves what ran
// before it.
//
// The site's tables (#487): several stores can share one MySQL database, each with its own
// WP_TABLE_PREFIX (the one-click manager makes wp_<name>_, #431). The prefix is the site's own, read
// from env.PHP_ENV (the WP_TABLE_PREFIX that php/wp-config.php reads), never from the request. A
// table is the site's when it starts with the prefix AND no LONGER installation prefix in the same
// database claims it: an installation is a prefix Q with both Q+options and Q+posts. So the default
// wp_ never reaches wp_ggc_posts. Every statement's table, the scratch tables, replace and counts
// keep to that set, and a load with any other table is refused before anything runs.

const NAME = '[A-Za-z0-9_]{1,64}';
const MODE = "sql_mode='NO_AUTO_VALUE_ON_ZERO'";
const DROP_RE = new RegExp(`^DROP TABLE IF EXISTS \`(${NAME})\`$`);
const CREATE_RE = new RegExp(`^CREATE TABLE \`(${NAME})\` \\(`);
const INSERT_RE = new RegExp(`^(SET STATEMENT ${MODE} FOR )?INSERT (/\\*\\+ SET_VAR\\(${MODE}\\) \\*/ )?INTO \`(${NAME})\` (\\(\`[A-Za-z0-9_]+\`(, ?\`[A-Za-z0-9_]+\`)*\\) )?VALUES `);
// Sample-store admin password only: one row, two columns, literals only. No other UPDATE.
const UPDATE_ADMIN_RE = new RegExp(
	`^UPDATE \`(${NAME})\` SET \`user_pass\` = '((?:[^']|'')*)', \`user_activation_key\` = '' WHERE \`ID\` = 1$`,
);
const PREFIX_RE = /^[A-Za-z0-9_]{1,40}$/;
/** The site's WP_TABLE_PREFIX, from env.PHP_ENV (as wp-config.php reads it); default wp_. Throws on a bad one. */
export function tablePrefix(env) {
	let p = 'wp_';
	if (env && env.PHP_ENV) {
		let o;
		try {
			o = JSON.parse(env.PHP_ENV);
		} catch {
			throw new Error('PHP_ENV is not JSON: the table prefix cannot be read');
		}
		if (o && o.WP_TABLE_PREFIX !== undefined && o.WP_TABLE_PREFIX !== '') p = String(o.WP_TABLE_PREFIX);
	}
	if (!PREFIX_RE.test(p)) throw new Error('WP_TABLE_PREFIX is not 1 to 40 of A-Z a-z 0-9 _');
	return p;
}

/** The table a checked statement names. */
export function tableOf(sql) {
	if (sql.endsWith(';')) sql = sql.slice(0, -1);
	const m = sql.match(DROP_RE) || sql.match(CREATE_RE) || sql.match(UPDATE_ADMIN_RE);
	if (m) return m[1];
	const i = sql.match(INSERT_RE);
	return i ? i[3] : null;
}

/** The installation prefixes in a list of table names: Q with both Q+options and Q+posts. */
export function installPrefixes(names) {
	const set = new Set(names);
	return names.filter((t) => t.endsWith('options')).map((t) => t.slice(0, -'options'.length)).filter((q) => q && set.has(q + 'posts'));
}

/** Is table t the site's (prefix p), given the database's installation prefixes? */
export function ownTable(t, p, installs) {
	if (typeof t !== 'string' || !new RegExp(`^${NAME}$`).test(t) || !t.startsWith(p)) return false;
	return !installs.some((q) => q.length > p.length && q.startsWith(p) && t.startsWith(q));
}
const TABLE_OPTIONS = new Set(['ENGINE', 'DEFAULT', 'CHARSET', 'CHARACTER', 'SET', 'COLLATE', 'AUTO_INCREMENT', 'ROW_FORMAT', 'COMMENT', 'STATS_PERSISTENT', 'PACK_KEYS', 'KEY_BLOCK_SIZE', 'AVG_ROW_LENGTH']);

// Split SQL into the parts outside string literals: [{text, depth}] runs of
// code with the parenthesis depth at their start, plus the strings. Single
// and double quoted strings may use backslash escapes (mode is fixed per
// INSERT by its hint) or doubled quotes. Backticked names are code.
function scan(sql, { backslash, mark = false }) {
	const code = [];
	const strings = [];
	let depth = 0;
	let buf = '';
	let bufDepth = 0;
	let maxGroups = 0;
	for (let i = 0; i < sql.length; i++) {
		const c = sql[i];
		if (c === "'" || c === '"') {
			if (buf) code.push({ text: buf, depth: bufDepth }), (buf = '');
			let j = i + 1;
			let s = '';
			for (;;) {
				if (j >= sql.length) return { error: 'a string does not end' };
				const d = sql[j];
				if (d === '\\') {
					if (!backslash) return { error: 'a backslash in a string (not allowed in this statement)' };
					s += sql[j + 1] === undefined ? '' : sql[j + 1];
					j += 2;
					continue;
				}
				if (d === c) {
					if (sql[j + 1] === c) {
						s += c;
						j += 2;
						continue;
					}
					break;
				}
				s += d;
				j++;
			}
			strings.push({ quote: c, depth, value: s });
			// mark: leave a word where the string was, so a reader of the code can find the value that sat there.
			if (mark) code.push({ text: `\x01${strings.length - 1}`, depth });
			i = j;
			bufDepth = depth;
			continue;
		}
		if (c === '`') {
			const j = sql.indexOf('`', i + 1);
			if (j < 0) return { error: 'a name does not end' };
			buf += sql.slice(i, j + 1);
			i = j;
			continue;
		}
		if (c === '(') {
			if (depth === 0) maxGroups++;
			depth++;
		} else if (c === ')') {
			depth--;
			if (depth < 0) return { error: 'unbalanced parentheses' };
		}
		if (!buf) bufDepth = depth;
		buf += c;
	}
	if (buf) code.push({ text: buf, depth: bufDepth });
	if (depth !== 0) return { error: 'unbalanced parentheses' };
	return { code: code.map((x) => x.text).join(' '), parts: code, strings, groups: maxGroups };
}

// null when the statement may run, else the reason it may not. prefix: the site's table prefix;
// a statement on a table outside it is refused here too (#487; sqlImport also checks that no other
// installation in the database owns it).
export function checkStatement(sql, prefix = 'wp_') {
	if (typeof sql !== 'string' || !sql) return 'not a statement';
	if (sql.endsWith(';')) sql = sql.slice(0, -1);
	if (/[\u0000]/.test(sql)) return 'a NUL byte';
	const named = tableOf(sql);
	if (named !== null && !named.startsWith(prefix)) return `table ${named} is outside the prefix ${prefix}`;
	if (DROP_RE.test(sql)) return null;
	const admin = sql.match(UPDATE_ADMIN_RE);
	if (admin) {
		// Only the site's users table (…users under the prefix). Password hash is a
		// single-quoted literal (doubled quotes allowed). No backslash escapes.
		if (!admin[1].endsWith('users')) return 'UPDATE is only for the site users table (admin password)';
		if (/\\/.test(admin[2])) return 'a backslash in user_pass (not allowed)';
		return null;
	}
	const create = CREATE_RE.test(sql);
	// A control byte (not tab, LF, CR) has no place in a DDL, and 0x01 is the word this rule leaves where a string was.
	if (create && /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(sql)) return 'a control byte in CREATE TABLE';
	const insert = sql.match(INSERT_RE);
	if (!create && !insert) return 'not DROP TABLE IF EXISTS, CREATE TABLE, INSERT ... VALUES, or the admin password UPDATE';
	// CREATE: no backslash and no double quote in its strings, so the server
	// reads them the same way in every sql_mode (NO_BACKSLASH_ESCAPES,
	// ANSI_QUOTES). INSERT: backslashes are how mysqldump escapes; they are read as
	// escapes only when the session sql_mode has no NO_BACKSLASH_ESCAPES, which
	// sqlImport reads and checks before any statement runs (the hint does not help).
	const rest = create ? sql.slice(sql.indexOf('(')) : sql.slice(insert[0].length);
	const s = scan(rest, { backslash: !!insert });
	if (s.error) return s.error;
	if (/;|\/\*|\*\/|--|#/.test(s.code)) return 'a ; or a comment outside a string';
	if (create) {
		if (s.strings.some((x) => x.quote === '"')) return 'a double-quoted string in CREATE TABLE';
		if (s.groups !== 1) return 'CREATE TABLE has more than one parenthesis group';
		// Column definitions may hold expressions (DEFAULT (...), GENERATED AS):
		// none that reads data, files or time.
		const bad = s.code.replace(/`[^`]*`/g, '``').match(/\b(SELECT|LOAD_FILE|INTO|OUTFILE|DUMPFILE|SLEEP|BENCHMARK|LIKE|AS)\b/i);
		if (bad) return `"${bad[1]}" in CREATE TABLE`;
		// After the column list: table options only, as NAME[=]VALUE.
		// A REFERENCES (foreign key) may name only a table of the site: a constraint on another store's table
		// would let it refuse that table's rows and its DROP. The name is backticked, not qualified, and starts with the prefix.
		for (const m of s.code.matchAll(/(`[^`]*`)|\bREFERENCES\b(\s*`([^`]*)`(\s*\.)?)?/gi)) {
			if (m[1]) continue;
			if (m[3] === undefined || m[4] || !m[3].startsWith(prefix)) return `a REFERENCES (foreign key) outside the prefix ${prefix}`;
		}
		const close = matchingParen(rest);
		const tail = scan(rest.slice(close + 1), { backslash: false, mark: true });
		if (tail.error) return tail.error;
		const words = tail.code.replace(/=/g, ' = ').split(/\s+/).filter(Boolean);
		let expectValue = false;
		let opt = '';
		for (const w of words) {
			if (w === '=') continue;
			const up = w.toUpperCase();
			if (TABLE_OPTIONS.has(up)) {
				expectValue = !['DEFAULT', 'CHARACTER'].includes(up);
				opt = up;
				continue;
			}
			// A quoted value: ENGINE='CSV' means ENGINE=CSV to the server, so the InnoDB rule reads the string too.
			if (/^\x01[0-9]+$/.test(w)) {
				if (!expectValue) return 'a string after the column list of CREATE TABLE where no option value is expected';
				if (opt === 'ENGINE' && tail.strings[Number(w.slice(1))].value.toUpperCase() !== 'INNODB') return 'ENGINE (quoted) is not InnoDB';
				expectValue = false;
				continue;
			}
			if (expectValue && /^[A-Za-z0-9_]+$/.test(w)) {
				// InnoDB only: the dump path emits no other engine, and CSV, BLACKHOLE, MyISAM, FEDERATED, MEMORY have no place in a site.
				if (opt === 'ENGINE' && up !== 'INNODB') return `ENGINE ${w.slice(0, 20)} is not InnoDB`;
				expectValue = false;
				continue;
			}
			return `"${w.slice(0, 40)}" after the column list of CREATE TABLE`;
		}
		return null;
	}
	// INSERT: VALUES (...), (...): commas between the groups at depth 0, and
	// only literals in the groups (numbers, NULL, 0x hex, strings).
	const flat = s.code;
	// Depth-0 code: only "(", ")", commas and spaces.
	let depth = 0;
	let token = '';
	const tokens = [];
	for (const c of flat) {
		if (c === '(' || c === ')' || c === ',' || /\s/.test(c)) {
			if (token) tokens.push({ token, depth }), (token = '');
			if (c === '(') depth++;
			if (c === ')') depth--;
			continue;
		}
		token += c;
	}
	if (token) tokens.push({ token, depth });
	for (const { token: t, depth: d } of tokens) {
		if (d === 0) return `"${t.slice(0, 40)}" between the VALUES groups`;
		if (!/^(NULL|[-+]?[0-9]+(\.[0-9]+)?([eE][-+]?[0-9]+)?|0x[0-9A-Fa-f]*)$/i.test(t)) return `"${t.slice(0, 40)}" in VALUES: only literals are allowed`;
	}
	return null;
}

function matchingParen(s) {
	let depth = 0;
	let q = null;
	for (let i = 0; i < s.length; i++) {
		const c = s[i];
		if (q) {
			if (c === q && s[i + 1] === q) i++;
			else if (c === q) q = null;
			continue;
		}
		if (c === "'" || c === '"' || c === '`') q = c;
		else if (c === '(') depth++;
		else if (c === ')' && --depth === 0) return i;
	}
	return -1;
}

// A cell as text. mysql-bridge.js returns a column with the binary character
// set (63) as {"$b": base64}: MariaDB reports COUNT(*) and MIN() of an integer
// that way (measured 2026-11-06 on wp-ref-a, 10.11.14; VERSION() came as text),
// so every read here decodes it.
export function cell(v) {
	if (v === null || v === undefined) return null;
	if (typeof v === 'object' && typeof v.$b === 'string') return new TextDecoder().decode(Uint8Array.from(atob(v.$b), (c) => c.charCodeAt(0)));
	return String(v);
}
// An integer cell, or an error: never a NaN that JSON turns into null.
export function int(v, what) {
	const t = cell(v);
	if (t === null || !/^-?[0-9]+$/.test(t)) throw new Error(`${what}: not an integer (${JSON.stringify(v)})`);
	return Number(t);
}

async function one(db, env, sql) {
	const r = await db.query(env, { mysql: sql });
	if (!r.ok) throw new Error(r.error);
	return r;
}

// One CREATE TABLE in the DDL mode. Returns the CREATE's reply.
async function ddl(db, env, sql) {
	const begin = await db.query(env, { mysql: 'BEGIN' });
	let r;
	try {
		if (begin.ok) {
			const set = await db.query(env, { mysql: `SET SESSION ${MODE}` });
			if (!set.ok) return set;
		}
		r = await db.query(env, { mysql: sql });
	} finally {
		if (begin.ok) await db.query(env, { mysql: 'COMMIT' });
	}
	return r;
}
const run = (db, env, sql) => (CREATE_RE.test(sql) ? ddl(db, env, sql) : db.query(env, { mysql: sql }));

// Every table of the database, and the site's own among them (#487).
async function tablesOf(db, env, prefix) {
	const r = await one(db, env, 'SHOW TABLES');
	const all = (r.rows || []).map((x) => cell(x[0])).filter((t) => typeof t === 'string');
	const installs = installPrefixes(all);
	return { all, installs, own: all.filter((t) => ownTable(t, prefix, installs)) };
}

// max_allowed_packet as the server reports it. Through Vitess a SELECT of a
// system variable can return no row (seen for @@sql_mode, #50), so SHOW
// VARIABLES is tried next. No value: an error, not a guess.
async function packet(db, env) {
	const a = await db.query(env, { mysql: 'SELECT @@max_allowed_packet' });
	if (a.ok && a.rows && a.rows.length && /^[1-9][0-9]*$/.test(cell(a.rows[0][0]) || '')) return { bytes: int(a.rows[0][0], 'max_allowed_packet'), via: 'SELECT @@max_allowed_packet' };
	const b = await db.query(env, { mysql: "SHOW VARIABLES LIKE 'max_allowed_packet'" });
	if (b.ok && b.rows && b.rows.length && /^[1-9][0-9]*$/.test(cell(b.rows[0][1]) || '')) return { bytes: int(b.rows[0][1], 'max_allowed_packet'), via: 'SHOW VARIABLES' };
	return { bytes: null, via: null, error: (a.ok ? 'no row' : a.error) + '; ' + (b.ok ? 'no row' : b.error) };
}

// character_set_client as the server reports it for this connection, or null when it cannot be read.
async function clientCharset(db, env) {
	const a = await db.query(env, { mysql: 'SELECT @@character_set_client' });
	if (a.ok && a.rows && a.rows.length && cell(a.rows[0][0])) return cell(a.rows[0][0]).toLowerCase();
	const b = await db.query(env, { mysql: "SHOW VARIABLES LIKE 'character_set_client'" });
	if (b.ok && b.rows && b.rows.length && cell(b.rows[0][1])) return cell(b.rows[0][1]).toLowerCase();
	return null;
}

// The session sql_mode ("" is a valid answer), or null when it cannot be read. SELECT first; through Vitess it can return no row,
// so SHOW VARIABLES follows.
async function sessionSqlMode(db, env) {
	const a = await db.query(env, { mysql: 'SELECT @@SESSION.sql_mode' });
	if (a.ok && a.rows && a.rows.length && cell(a.rows[0][0]) !== null) return cell(a.rows[0][0]);
	const b = await db.query(env, { mysql: "SHOW VARIABLES LIKE 'sql_mode'" });
	if (b.ok && b.rows && b.rows.length && cell(b.rows[0][1]) !== null) return cell(b.rows[0][1]);
	return null;
}

export async function sqlImport(req, env, url, db) {
	if (!db) return new Response('/_sqlimport is for variant a only (MySQL through Hyperdrive)', { status: 404 });
	if (!(await tokensEqual(req.headers.get('x-spike-token'), env.SPIKE_TOKEN))) return new Response('forbidden', { status: 403 });
	const json = (o, status = 200) => Response.json(o, { status, headers: { 'cache-control': 'private, no-store' } });
	let prefix;
	try {
		prefix = tablePrefix(env);
	} catch (e) {
		return json({ ok: false, error: 'refused: ' + e.message }, 500);
	}
	try {
		if (req.method === 'GET' && url.searchParams.get('info') === '1') {
			const v = await one(db, env, 'SELECT VERSION()');
			const version = String(v.rows && v.rows[0] && cell(v.rows[0][0]));
			const p = await packet(db, env);
			// The server's default sql_mode, to see whether it is strict (Vitess
			// returns no row for it: null there, #50).
			const m = await db.query(env, { mysql: 'SELECT @@SESSION.sql_mode' });
			const sql_mode = m.ok && m.rows && m.rows.length ? cell(m.rows[0][0]) : null;
			return json({ version, flavour: /mariadb/i.test(version) ? 'mariadb' : 'mysql', max_allowed_packet: p.bytes, packet_via: p.via, packet_error: p.error, sql_mode, prefix });
		}
		// The grant check of `deploy/wfp/site add --kind a` (#1545): the grants of the database user this Worker
		// connects as, and the database it is on. Read only, no caller input, nothing is logged. The caller refuses
		// a user whose grants reach past its own database (deploy/wfp/grants_check.py).
		if (req.method === 'GET' && url.searchParams.get('grants') === '1') {
			// version and databases (#1710): on Vitess (PlanetScale) SHOW GRANTS describes Vitess's own app user, so
			// the guard judges SHOW DATABASES there instead.
			const g = await one(db, env, 'SHOW GRANTS FOR CURRENT_USER()');
			const d = await one(db, env, 'SELECT DATABASE()');
			const v = await one(db, env, 'SELECT VERSION()');
			// SHOW DATABASES can be refused (MariaDB skip-show-database): answer null, which only the Vitess branch reads.
			let s = { rows: null };
			try { s = await one(db, env, 'SHOW DATABASES'); } catch { s = { rows: null }; }
			const grants = (g.rows || []).map((x) => cell(x[0]));
			const database = d.rows && d.rows[0] ? cell(d.rows[0][0]) : null;
			const version = v.rows && v.rows[0] ? cell(v.rows[0][0]) : null;
			const databases = Array.isArray(s.rows) ? s.rows.map((x) => cell(x[0])) : null;
			return json({ grants, database, version, databases });
		}
		if (req.method === 'GET' && url.searchParams.get('counts') === '1') {
			const tables = {};
			for (const t of (await tablesOf(db, env, prefix)).own) {
				const n = await one(db, env, `SELECT COUNT(*) FROM \`${t}\``);
				let min_pk = null;
				const col = await db.query(env, { mysql: `SHOW COLUMNS FROM \`${t}\` WHERE Extra LIKE '%auto_increment%'` });
				const pk = col.ok && col.rows && col.rows.length ? cell(col.rows[0][0]) : null;
				if (pk && /^[A-Za-z0-9_]+$/.test(pk)) {
					const m = await one(db, env, `SELECT MIN(\`${pk}\`) FROM \`${t}\``);
					// NULL only for an empty table.
					min_pk = m.rows[0][0] === null ? null : int(m.rows[0][0], `MIN(${pk}) of ${t}`);
				}
				tables[t] = { rows: int(n.rows[0][0], `COUNT(*) of ${t}`), min_pk };
			}
			return json({ tables });
		}
		if (req.method !== 'POST') return new Response('GET ?info=1, GET ?counts=1, or POST', { status: 405 });
		const lines = (await req.text()).split('\n').filter((l) => l.trim());
		const sqls = [];
		for (let i = 0; i < lines.length; i++) {
			let o;
			try {
				o = JSON.parse(lines[i]);
			} catch {
				return json({ ok: false, line: i + 1, error: 'not JSON' }, 400);
			}
			const why = checkStatement(o.sql, prefix);
			if (why) return json({ ok: false, line: i + 1, error: 'refused: ' + why, ran: 0 }, 400);
			sqls.push(o.sql);
		}
		// The rule above reads the statements as utf8mb4. A server that sets another session character set (an
		// init_connect of SET NAMES sjis) reads the same bytes differently: a multibyte lead byte swallows a
		// backslash and a quote can end a string early. Read it on this connection before any statement runs;
		// unreadable stops the import. (Vitess may return no row for a system variable, so SHOW VARIABLES follows.)
		const csc = await clientCharset(db, env);
		if (csc !== 'utf8mb4') return json({ ok: false, error: `refused: the session character_set_client is ${csc === null ? 'unreadable' : csc}, not utf8mb4`, ran: 0 }, 400);
		// The same for the string rule: it reads a backslash in an INSERT string as an escape. Under NO_BACKSLASH_ESCAPES
		// (the server's own mode, which the hint of an INSERT does not change for how a string is read) \' ENDS a string,
		// so a second expression can follow. An empty mode is a valid answer; no answer stops the import.
		const sqm = await sessionSqlMode(db, env);
		if (sqm === null) return json({ ok: false, error: 'refused: the session sql_mode is unreadable, so NO_BACKSLASH_ESCAPES cannot be ruled out', ran: 0 }, 400);
		if (sqm.toUpperCase().split(',').includes('NO_BACKSLASH_ESCAPES')) return json({ ok: false, error: `refused: the session sql_mode holds NO_BACKSLASH_ESCAPES (${sqm}): a backslash does not escape a quote there`, ran: 0 }, 400);
		// #487: every statement's table, and every scratch name, must be the site's own before anything
		// runs (the drop of replace included).
		const db0 = await tablesOf(db, env, prefix);
		for (let i = 0; i < sqls.length; i++) {
			const t = tableOf(sqls[i]);
			if (!ownTable(t, prefix, db0.installs)) return json({ ok: false, line: i + 1, error: `refused: table ${t} is not this site's (prefix ${prefix})`, ran: 0 }, 400);
			if (url.searchParams.get('preflight') === '1' && !ownTable(`${prefix}impchk_${i}`, prefix, db0.installs)) return json({ ok: false, line: i + 1, error: "refused: the scratch table name is not this site's", ran: 0 }, 400);
		}
		if (url.searchParams.get('preflight') === '1') {
			db.progress?.(0, sqls.length); // #4412: how far an ended run got
			for (let i = 0; i < sqls.length; i++) {
				if (!CREATE_RE.test(sqls[i])) return json({ ok: false, line: i + 1, error: 'preflight takes CREATE TABLE only' }, 400);
				const scratch = `${prefix}impchk_${i}`;
				const sql = sqls[i].replace(/^CREATE TABLE `[^`]+`/, `CREATE TABLE \`${scratch}\``);
				await one(db, env, `DROP TABLE IF EXISTS \`${scratch}\``);
				const r = await ddl(db, env, sql);
				await db.query(env, { mysql: `DROP TABLE IF EXISTS \`${scratch}\`` });
				if (!r.ok) return json({ ok: false, line: i + 1, error: r.error, errno: r.errno, preflight: true }, 400);
				db.progress?.(i + 1, sqls.length);
			}
			return json({ ok: true, preflight: sqls.length });
		}
		let dropped = 0;
		if (url.searchParams.get('replace') === '1') {
			for (const t of db0.own) {
				await one(db, env, `DROP TABLE IF EXISTS \`${t}\``);
				dropped++;
			}
		}
		db.progress?.(0, sqls.length);
		for (let i = 0; i < sqls.length; i++) {
			const r = await run(db, env, sqls[i]);
			if (!r.ok) return json({ ok: false, line: i + 1, ran: i, dropped, error: r.error, errno: r.errno }, 400);
			db.progress?.(i + 1, sqls.length);
		}
		return json({ ok: true, statements: sqls.length, dropped });
	} catch (e) {
		return json({ ok: false, error: String((e && e.message) || e) }, 500);
	}
}
