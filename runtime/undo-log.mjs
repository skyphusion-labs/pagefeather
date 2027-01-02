// The undo log of the PHP object's SQLite (#60) and the REQUEST FRAME on it (#352).
//
// #60, moved here from index.js unchanged in behavior (docs/research/approach-b.md 8l): the object's SQLite
// refuses BEGIN and SAVEPOINT, so while a transaction is open, per-table triggers write the inverse
// SQL of each row change to _wp_undo (SQLite's "Automatic Undo/Redo"), and a ROLLBACK replays it,
// newest first. _wp_undo_state.active is STORED, so an isolate that died with it set is rolled back
// by the next one (recover()). PHP's own BEGIN, COMMIT, ROLLBACK and savepoints reach txnOp() through
// php/real-transactions.php.
//
// #352, the request frame (frames = REQUEST_FRAMES=on): a request is armed (arm()) before PHP runs.
// The frame OPENS LAZILY, at the request's first statement that CHANGES a row (statement(), which
// index.js sqlStatement runs every PHP statement through): the open, the statement and its first undo
// row run in ONE storage transaction, and a statement that may write but changed no row (an UPDATE or
// DELETE matching nothing, an INSERT OR IGNORE that conflicts) takes the open back, so a request that
// changes nothing commits nothing durable for the frame (counts.noop).
// It closes KEPT when the request ends (end()), a PHP fatal included: the frame hides OUR platform's
// failure (an isolate reset), not WordPress's (autocommit semantics). It closes ROLLED BACK only by
// recover() in the next isolate. Inside a frame:
// - a PHP BEGIN is a savepoint of the frame, its COMMIT a release, its ROLLBACK undoes only its part;
// - a COMMIT POINT (DDL, an outbound non-GET HTTP call, an R2 delete or copy) closes the frame KEPT
//   just before the effect: a rollback never erases a row an outside party may already know about. The
//   next write opens a new frame. A plugin status row is the exception (#938): the frame saves the old
//   active_plugins or active_sitewide_plugins value and writes it back on write-loss or on recovery.
//   A request that finishes keeps the new value.
//   An options-cache set taken while that hold is open waits for the request end (#954). A commit point
//   does not publish it. A restore drops the options cache. The next read uses the restored row.
// - defer(fn) holds work that must not outlive a rollback (the KV L2 cache sets) until the frame is kept.
// _wp_frame keeps the outcome per request id (a short history) for the Worker's /_frame probe, so a
// client is only told "nothing was saved" when it is proven.
//
// #577: _wp_undo.seq is INTEGER PRIMARY KEY, not AUTOINCREMENT. AUTOINCREMENT updates sqlite_sequence
// on every insert, and the object's rowsWritten bills that extra row (one per undo row, about 3 per
// framed save). Replay stays ORDER BY seq DESC. A reused seq cannot pass a live savepoint: undoTo
// deletes only seq > s, and every savepoint still live has recorded a seq at or below the log's top.
// A site that already has the AUTOINCREMENT table is rebuilt on first use, when the log is empty.
// recover() (the constructor, inside blockConcurrencyWhile) undoes an open frame first, then rebuilds.
// undoSetup rebuilds too, if it finds the old table and the log is already empty. A non-empty log stays
// on the old table until the next empty point, and still replays. The rebuild (trigger drop, rename,
// create, copy, drop, the sqlite_sequence delete, and the trigger recreate) is one
// storage.transactionSync, so it commits whole or not at all. The trigger bodies insert into
// _wp_undo by name, so they do not change.

import { replayLegacyUndo } from './undo-legacy.mjs';
import { isDeployOwned } from './r2-owned-prefix.mjs'; // #1729
import { lastingRefusal } from './write-loss.mjs'; // #5043
import { CATALOG_PREFIX } from '../deploy/provision/engine-tables.mjs'; // #4863

const UNDO_TABLES = new Set(['_wp_undo', '_wp_undo_state', '_wp_frame', '_wp_plugin_hold', '_wp_frame_r2', '_wp_frame_mark', '_wp_undo_import', '_wp_replica_dirty']);
// #1039: the R2 keys an armed request CREATED (a put of a key that did not exist), so a proven rollback of its frame can
// delete them. Outside the undo triggers (UNDO_TABLES): a rollback must not erase its own record.
const R2_DDL = 'CREATE TABLE IF NOT EXISTS _wp_frame_r2 (req TEXT NOT NULL, key TEXT NOT NULL, PRIMARY KEY (req, key))';
// #4887: the mark of a request that deleted, moved away or overwrote a file that it did not create itself, or that made a
// file with no record. With the mark, a rollback or a recovery deletes no file of the request, and the frame is no proof.
const MARK_DDL = 'CREATE TABLE IF NOT EXISTS _wp_frame_mark (req TEXT PRIMARY KEY)';
const FRAME_DDL = 'CREATE TABLE IF NOT EXISTS _wp_frame (req TEXT PRIMARY KEY, state TEXT NOT NULL, points INTEGER NOT NULL, kinds TEXT NOT NULL, undone INTEGER NOT NULL, t INTEGER NOT NULL)';
const FRAME_HISTORY = 32;

/**
 * #5090: what an SQLite statement answers, by its words. rows: it returns rows (a row verb, or a RETURNING clause).
 * insert: it can set an insert id. String literals, quoted names and comments are not words: the driver writes values
 * into the SQL, so a customer's text is in it. Behind WITH, the first verb outside parentheses decides.
 * Quoted text and comments are skipped with indexOf, so a large value costs one pass. A doubled quote closes a literal
 * and opens the next one, which skips the same text.
 */
export function statementKind(sql) {
	const s = String(sql || '');
	const marks = /['"`[()]|--|\/\*|[A-Za-z0-9_$\u0080-\uffff]+/g;
	const closes = { "'": "'", '"': '"', '`': '`', '[': ']', '--': '\n', '/*': '*/' };
	let verb = '';
	let depth = 0;
	let returning = false;
	const named = /returning/i.test(s); // without the word there is no clause: stop at the verb (WITH reads on)
	for (let m; !returning && (named || !verb || verb === 'WITH') && (m = marks.exec(s));) {
		const t = m[0];
		if (t === '(') depth++;
		else if (t === ')') depth--;
		else if (closes[t]) {
			const end = s.indexOf(closes[t], marks.lastIndex);
			if (end < 0) break;
			marks.lastIndex = end + closes[t].length;
		} else {
			const word = t.toUpperCase();
			if (!verb || (verb === 'WITH' && depth === 0 && /^(SELECT|VALUES|INSERT|UPDATE|DELETE|REPLACE)$/.test(word))) verb = word;
			returning = word === 'RETURNING';
		}
	}
	return { rows: returning || /^(SELECT|PRAGMA|WITH|VALUES|EXPLAIN)$/.test(verb), insert: verb === 'INSERT' || verb === 'REPLACE', returning };
}
/**
 * A statement that may change a row the undo triggers cover. Conservative: everything may, except a plain
 * SELECT or EXPLAIN and the statements that change no covered row: any PRAGMA (a setter too), VACUUM,
 * ANALYZE and REINDEX. Those must also never run inside the frame's opening transaction (SQLite ignores
 * PRAGMA foreign_keys in one, VACUUM refuses one). CI at 105776b: a PRAGMA opened 10 of 10 public frames.
 */
export function mayWrite(sql) {
	const s = String(sql || '');
	if (/\bRETURNING\b/i.test(s) && statementKind(s).returning) return true;
	if (/^\s*(SELECT|EXPLAIN|PRAGMA|VACUUM|ANALYZE|REINDEX)\b/i.test(s)) return false;
	return true;
}
/**
 * #4162: REPLACE INTO, INSERT OR REPLACE and UPDATE OR REPLACE delete the rows they displace, and SQLite fires no delete
 * trigger for those rows unless PRAGMA recursive_triggers is on. Without the trigger the undo log never holds the old row,
 * and a rollback deletes it. Quoted text is not looked at: a value or the REPLACE() function is not this statement.
 */
export function displacesRows(sql) {
	const s = String(sql || '');
	if (!/\breplace\b/i.test(s)) return false;
	const bare = s.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?\*\//g, ' x ');
	return /\breplace\s+(?:x\s+)*into\b|\bor\s+(?:x\s+)*replace\b/i.test(bare);
}
/** The verb and the first table of a statement, for a log or x-perf: never its values. */
export function shapeOf(sql) {
	const s = String(sql || '').replace(/\s+/g, ' ').trim();
	const verb = (s.match(/^(\w+)/) || [, '?'])[1].toUpperCase();
	const t = s.match(/\b(?:INTO|FROM|UPDATE|TABLE|PRAGMA)\s+[`"]?([A-Za-z0-9_]+)/i);
	const or = s.match(/^\w+\s+OR\s+(\w+)/i);
	const onc = /\bON\s+CONFLICT\b/i.test(s) ? ' ON CONFLICT' : '';
	return verb + (or ? ' OR ' + or[1].toUpperCase() : '') + (t ? ' ' + t[1] : '') + onc;
}
/** DDL: MySQL's implicit commit, a commit point of the frame. */
export function isDdl(sql) {
	return /^\s*(CREATE|ALTER|DROP|RENAME|TRUNCATE)\b/i.test(String(sql || ''));
}

// #5194: the tables with a foreign key action, from their stored SQL, as [name, sql]. One read.
const FK_ACTION = /\bON\s+(?:DELETE|UPDATE)\s+(?:CASCADE|SET\s+(?:NULL|DEFAULT))/i;
// The text only says which tables to ask about: a DEFAULT text or a comment can name an action that the table does not
// have, and a later clause can cancel one. A comment can also split a clause, so a text with one is asked about too.
const COMMENT = /\/\*|--/;
const acts = (rule) => rule !== 'NO ACTION' && rule !== 'RESTRICT';
const keysAct = (db, name) => [...db.exec(`PRAGMA foreign_key_list(${sqlId(name)})`).raw()].some((r) => acts(r[5]) || acts(r[6]));
export function actionTables(db) {
	return [...db.exec("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND sql LIKE '%REFERENCES%'").raw()].filter(([name, sql]) => (FK_ACTION.test(sql) || COMMENT.test(sql)) && keysAct(db, name));
}
const REPLAY_DEPTH_MAX = 16;
// The tables without a rowid, which get no undo triggers. SQLite says which: the words in a stored statement can be a
// comment or a DEFAULT text.
function withoutRowid(db) {
	return new Set([...db.exec('PRAGMA table_list').raw()].filter((r) => r[0] === 'main' && r[4]).map((r) => fold(r[1])));
}
// SQLite folds A to Z only in a name: "É" and "é" are two tables.
const fold = (name) => String(name).replace(/[A-Z]+/g, (c) => c.toLowerCase());
// #5194: a child without a rowid has no undo triggers, so what an action does to it cannot be put back. That matters only
// when the replay can reach it: a replayed table, or a table that actions from one change, is a parent of it.
// updates: for a recovery, which asks whether a replay with the keys off leaves such a child worse than one with them on.
// That is so after an ON UPDATE action of an UPDATE in the log, and where the log deletes a parent row (the undo of an
// INSERT) under a child without a rowid that has an ON DELETE action and a row: with the keys off, that row stays.
// The limit: a parent INSERT in the log, plus any row in such a child (one that points elsewhere too), gives the replay
// of the earlier releases, which can also remove old orphans in other tables. Never worse off than with those releases.
function unreachableByLog(db, actions, rows, updates = false) {
	const bare = withoutRowid(db);
	if (!actions.some(([name]) => bare.has(fold(name)))) return null;
	const reach = new Set();
	const gone = new Set(); // for a recovery: the tables that the replay deletes rows of
	let unknown = false;
	for (const [stmt] of rows) {
		const { t, op } = undoShape(stmt);
		if (t === null) unknown ||= !String(stmt).startsWith(SLOT); // an oversized legacy row: its table is not read
		else if (!updates || op === 'update') reach.add(fold(t));
		else if (op === 'delete') gone.add(fold(t));
	}
	// SQLite reads the parent names: a quoted one can hold a space.
	const keys = new Map(actions.map(([name]) => [name, [...db.exec(`PRAGMA foreign_key_list(${sqlId(name)})`).raw()].map((r) => ({ parent: fold(r[2]), update: r[5], remove: r[6] }))]));
	const held = new Map(); // a table is read once, the empty one too
	const hasRow = (name) => {
		if (!held.has(name)) held.set(name, [...db.exec(`SELECT 1 FROM ${sqlId(name)} LIMIT 1`).raw()].length > 0);
		return held.get(name);
	};
	if (updates) {
		for (let size = -1; size !== gone.size + reach.size;) {
			size = gone.size + reach.size;
			for (const [name] of actions) {
				for (const k of keys.get(name)) {
					if (!acts(k.remove) || !(unknown || gone.has(k.parent))) continue;
					if (bare.has(fold(name)) && hasRow(name)) return String(name);
					(k.remove === 'CASCADE' ? gone : reach).add(fold(name));
				}
			}
		}
	}
	const hit = (name) => keys.get(name).some((k) => (!updates || acts(k.update)) && (unknown || reach.has(k.parent)));
	for (let size = -1; size !== reach.size;) {
		size = reach.size;
		for (const [name] of actions) if (hit(name)) reach.add(fold(name));
	}
	const blind = actions.find(([name]) => bare.has(fold(name)) && hit(name));
	return blind ? String(blind[0]) : null;
}

// #4863: the table that one statement of the driver writes.
const WRITE_TARGET = /^\s*(?:(?:INSERT|REPLACE)(?:\s+OR\s+\w+)?\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM|CREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE(?:\s+IF\s+NOT\s+EXISTS)?|DROP\s+TABLE(?:\s+IF\s+EXISTS)?)\s+(?:[`"]?(?:main|temp)[`"]?\s*\.\s*)?[`"[]?(\w+)/i;
// The driver renumbers an index with WITH ... UPDATE: there the write is the first write word after WITH.
// Only the driver's own WITH: in any other one a write word can stand in a string, and its target is not read.
function writeTarget(sql) {
	let s = String(sql || '');
	if (/^\s*WITH\b/i.test(s)) s = /^\s*WITH renumbered AS \(/i.test(s) ? s.slice(Math.max(0, s.search(/\bUPDATE\b/i))) : '';
	return ((WRITE_TARGET.exec(s) || [])[1] || '').toLowerCase();
}

const PLUGIN_STATUS_KEYS = new Set(['active_plugins', 'active_sitewide_plugins']);

function isOptionsTable(name) {
	return /(^|_)options$/i.test(String(name || ''));
}

// Split a SQL list on commas that are not inside quotes. A doubled quote stays inside the string.
function splitSqlList(list) {
	const out = [];
	let cur = '';
	let q = null;
	for (let i = 0; i < list.length; i++) {
		const c = list[i];
		if (q) {
			cur += c;
			if (c === q) {
				if (list[i + 1] === q) { cur += list[++i]; continue; }
				q = null;
			}
			continue;
		}
		if (c === "'" || c === '"') { q = c; cur += c; continue; }
		if (c === ',') { out.push(cur); cur = ''; continue; }
		cur += c;
	}
	out.push(cur);
	return out;
}

/**
 * A write of plugin status in the options table (#938).
 * The name is the option_name argument, never a value that happens to equal that string.
 * Returns { table, key } or null.
 */
export function pluginStatusWrite(sql, params) {
	const s = String(sql || '');
	if (!/^\s*(INSERT|REPLACE|UPDATE|DELETE)\b/i.test(s)) return null;
	const tm = s.match(/\b(?:INTO|UPDATE|FROM)\s+[`"]?([A-Za-z0-9_]+)/i);
	if (!tm || !isOptionsTable(tm[1])) return null;
	const key = optionNameArg(s, params);
	if (!key || !PLUGIN_STATUS_KEYS.has(key)) return null;
	return { table: tm[1], key };
}

function optionNameArg(sql, params) {
	const re = /[`"]?\boption_name\b[`"]?\s*=\s*(\?|'([^']*)')/gi;
	let m;
	let last = null;
	while ((m = re.exec(sql))) last = m;
	if (last) {
		if (last[2] !== undefined) return last[2];
		const qpos = last.index + last[0].lastIndexOf('?');
		const idx = (sql.slice(0, qpos).match(/\?/g) || []).length;
		const v = params && params[idx];
		return typeof v === 'string' ? v : null;
	}
	const cols = /(?:insert|replace)\s+(?:or\s+\w+\s+)?into\s+[`"]?[A-Za-z0-9_]+[`"]?\s*\(([^)]*)\)/i.exec(sql);
	const vals = /values\s*\(([^)]*)\)/i.exec(sql);
	if (!cols || !vals) return null;
	const names = cols[1].split(',').map((c) => c.replace(/[`"\s]/g, '').toLowerCase());
	const i = names.indexOf('option_name');
	if (i < 0) return null;
	const parts = splitSqlList(vals[1]);
	if (!parts[i]) return null;
	const part = parts[i].trim();
	const lit = part.match(/^'([^']*)'$/);
	if (lit) return lit[1];
	if (part === '?') {
		let q = (sql.slice(0, vals.index).match(/\?/g) || []).length;
		for (let j = 0; j < i; j++) q += (parts[j].match(/\?/g) || []).length;
		const v = params && params[q];
		return typeof v === 'string' ? v : null;
	}
	return null;
}


function sqlId(name) {
	return '"' + String(name).replace(/"/g, '""') + '"';
}
function sqlLit(text) {
	return "'" + String(text).replace(/'/g, "''") + "'";
}
// #4338, #4339, #4343, #4344. Keep values inside SQLite. Untyped columns
// preserve the storage class, even for non-UTF-8 TEXT and 64-bit integers.
// seq, sql and req leave 97 columns under the Durable Object limit of 100.
// The last one to three values go in the immediately preceding log row.
// A trigger runs atomically, so a savepoint cannot split the pair.
const VALUE_COLUMNS = 97;
const DATA_ROW = ' /*undo-data*/';
const WIDE_ROW = ' /*undo-wide*/';
const OVERFLOW = '/*undo-overflow*/';
const SLOT = "SELECT 'pf-slot "; // a place in the log that nothing has filled; it does nothing when it is replayed
// The rows of the log whose text starts with a prefix, as terms that the index of the unfilled places can answer.
const startsAs = (prefix) => `sql >= ${sqlLit(prefix)} AND sql < ${sqlLit(prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1))}`;
const UNFILLED = startsAs(SLOT);
// #5194: the tables that an ON UPDATE action can come back to: a self reference, or a cycle of such keys.
function slottedTables(db, tables) {
	const children = new Map(); // parent -> the tables that an UPDATE of it can change
	for (const [name, sql] of tables) {
		if (!/\bON\s+UPDATE\s+(?:CASCADE|SET\s+(?:NULL|DEFAULT))/i.test(sql || '') && !COMMENT.test(sql || '')) continue;
		for (const r of db.exec(`PRAGMA foreign_key_list(${sqlId(name)})`).raw()) {
			if (!acts(r[5])) continue;
			const parent = fold(r[2]);
			if (!children.has(parent)) children.set(parent, new Set());
			children.get(parent).add(fold(name));
		}
	}
	const comesBack = (start) => {
		const seen = new Set();
		const next = [...children.get(start)];
		while (next.length) {
			const name = next.pop();
			if (name === start) return true;
			if (seen.has(name)) continue;
			seen.add(name);
			next.push(...(children.get(name) || []));
		}
		return false;
	};
	return new Set([...children.keys()].filter(comesBack));
}
function valueTriggers(t, columns, when, writer, slotted) {
	const names = columns.map(sqlId);
	const old = names.map(name => 'old.' + name);
	const wide = names.length > VALUE_COLUMNS;
	const full = names.length === 100;
	const slots = names.map((_, i) => 'v' + (i % VALUE_COLUMNS));
	const source = names.map((_, i) => (i < VALUE_COLUMNS ? 'a.' : 'b.') + slots[i]);
	const from = ' FROM _wp_undo AS a' + (wide ? ' JOIN _wp_undo AS b ON b.seq = a.seq - 1' : '') + ' WHERE a.seq = ?1';
	const tag = wide ? WIDE_ROW : DATA_ROW;
	// Reserve space below 2 MB for the statement, header and request id.
	// ABORT cancels the entire statement, including earlier trigger writes.
	// Group the sum to stay below SQLite's expression depth limit of 100.
	const sums = [];
	for (let i = 0; i < old.length; i += 16) {
		sums.push('(' + old.slice(i, i + 16).map(v => `coalesce(octet_length(${v}),0)`).join('+') + ')');
	}
	const guard = `SELECT RAISE(ABORT,'undo row too large: SQLITE_TOOBIG') WHERE ${sums.join('+')} > 1950000; `;
	function store(statement, start, end) {
		return `INSERT INTO _wp_undo (sql, req, ${slots.slice(start, end)}) VALUES (${statement}, ${writer}, ${old.slice(start, end)}); `;
	}
	function record(statement, overflow = sqlLit(OVERFLOW)) {
		const tail = wide ? store(overflow, VALUE_COLUMNS) : '';
		return tail + store(statement, 0, VALUE_COLUMNS);
	}
	// A 100-column table fills the entire SET list and result set. Move
	// a changed hidden rowid separately, and use VALUES with scalar reads
	// for the INSERT so the hidden rowid still fits. No UPDATE FROM here:
	// SQLite adds an internal rowid column to its result set.
	const move = full
		? `CASE WHEN old.rowid != new.rowid THEN ${sqlLit(OVERFLOW + `UPDATE ${t} SET rowid = `)} || old.rowid || ' WHERE rowid = ' || new.rowid ELSE ${sqlLit(OVERFLOW)} END`
		: sqlLit(OVERFLOW);
	const set = `(${names}) = (SELECT ${source}${from}) WHERE rowid = `;
	const update = (full ? sqlLit(`UPDATE ${t} SET ${set}`) : `${sqlLit(`UPDATE ${t} SET rowid = `)} || old.rowid || ${sqlLit(', ' + set)}`) + ` || new.rowid || ${sqlLit(tag)}`;
	const select = full
		? slots.map((slot, i) => `(SELECT ${slot} FROM _wp_undo WHERE seq = ?1${i < VALUE_COLUMNS ? '' : ' - 1'})`).join(',') + ')'
		: source.join(',') + from;
	const insert = `${sqlLit(`INSERT INTO ${t} (rowid, ${names}) ${full ? 'VALUES (' : 'SELECT '}`)} || old.rowid || ${sqlLit(', ' + select + tag)}`;
	const deleted = (more) => `AFTER DELETE ON ${t} ${when} BEGIN ${guard}${record(insert)}${more}END`;
	if (!slotted) return { u: `AFTER UPDATE ON ${t} ${when} BEGIN ${guard}${record(update, move)}END`, d: deleted('') };
	// #5194: an action of this UPDATE can change its own row again, and the trigger of that change runs first. So the
	// place in the log is taken BEFORE the actions, and filled after them: newest first then ends on the values from
	// before the statement. An UPDATE that does not happen leaves the slot, a statement that does nothing.
	const mark = (kind) => `${sqlLit(`${SLOT}${shortHash(t)}${kind}:`)} || old.rowid || ''''`;
	const slot = `(SELECT seq FROM _wp_undo WHERE sql = ${mark('')} ORDER BY seq DESC LIMIT 1)`;
	const fill = (statement, start, end, at) => `UPDATE _wp_undo SET sql = ${statement}, ${slots.slice(start, end).map((c, i) => `${c} = ${old[start + i]}`)} WHERE seq = ${at}; `;
	const take = (kind) => `INSERT INTO _wp_undo (sql, req) VALUES (${mark(kind)}, ${writer}); `;
	// An UPDATE OR REPLACE deletes the rows that it displaces after it took its place. The place goes behind them, so that
	// newest first frees the key before a displaced row comes back. In a DELETE of its own there is no unfilled place.
	const behind = (kind) => `UPDATE _wp_undo SET seq = (SELECT MAX(seq) FROM _wp_undo) + 1 WHERE seq = (SELECT seq FROM _wp_undo WHERE ${UNFILLED} AND ${startsAs(`${SLOT}${shortHash(t)}${kind}:`)} ORDER BY +seq DESC LIMIT 1); `;
	return {
		b: `BEFORE UPDATE ON ${t} ${when} BEGIN ${wide ? take('o') : ''}${take('')}END`,
		u: `AFTER UPDATE ON ${t} ${when} BEGIN ${guard}${wide ? fill(move, VALUE_COLUMNS, names.length, slot + ' - 1') : ''}${fill(update, 0, VALUE_COLUMNS, slot)}END`,
		d: deleted((wide ? behind('o') : '') + behind('')),
	};
}
function shortHash(text) {
	let h = 5381;
	for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
	return h.toString(16).padStart(8, '0');
}
// A signature of sqlite_master (entries, the length of their SQL, and which table each one is on): any DDL changes it.
// The names are in it because a rename to a name of the same length changes neither count (pagefeather#5188). PRAGMA
// schema_version would be the direct way, but the object's SQLite refuses it (SQLITE_AUTH).
// The names are joined here: as one value from SQL, a large schema is over the value limit (SQLITE_TOOBIG).
function schemaSig(db) {
	let n = 0;
	let l = 0;
	let o = '';
	for (const [name, table, length] of db.exec('SELECT name, tbl_name, LENGTH(sql) FROM sqlite_master').raw()) {
		n++;
		l += length || 0;
		o += name + '\u0001' + table + '\u0002';
	}
	return n + ':' + l + ':' + o;
}
// #684 (measure only): each undo row records the request it was WRITTEN under (_wp_undo.req, copied by the
// triggers from _wp_undo_state.req, which holds the request now writing), so a recovery can name a row
// another request wrote. A database from a build before this gets the columns on first use.
function hasCol(db, table, col) {
	return [...db.exec(`PRAGMA table_info(${table})`).raw()].some((r) => r[1] === col);
}
function ensureReqCols(db) {
	if (!hasCol(db, '_wp_undo', 'req')) db.exec('ALTER TABLE _wp_undo ADD COLUMN req TEXT');
	if (!hasCol(db, '_wp_undo_state', 'req')) db.exec('ALTER TABLE _wp_undo_state ADD COLUMN req TEXT');
}
// The shape of one replay statement (the trigger bodies below write it): its verb, table and rowid. Never values.
export function undoShape(stmt) {
	const s = typeof stmt === 'string' ? stmt.replace(/ \/\*undo-(?:data|wide)\*\/$/, '') : '';
	const m = s.match(/^(DELETE FROM|UPDATE|INSERT INTO) "((?:[^"]|"")*)"/);
	if (!m) return { t: null, op: '?', rowid: null };
	const op = m[1].split(' ')[0].toLowerCase();
	const r = op === 'insert' ? s.match(/\) (?:VALUES \(|SELECT )(-?\d+),/) : s.match(/WHERE rowid = (-?\d+)$/);
	return { t: m[2].replace(/""/g, '"'), op, rowid: r ? Number(r[1]) : null };
}
const RECOVER_ROWS_MAX = 64;

// frames: a boolean, or a function asked each time it matters (index.js: the undo log may be made by the
// PhpRuntime constructor's recovery before any fetch has set ENV, so a value fixed at creation was wrong).
// #809: the refusal's message. It names a storage failure, so #795 classes it a PLATFORM failure (a retryable answer).
// pagefeather#5194: what SQLite says when a foreign key refuses a statement: a broken key, or a parent that it cannot use.
export const REFUSED_BY_KEY = /FOREIGN KEY constraint failed|no such table: main\.|foreign key mismatch/;
// An undo that the keys refused, answered to a caller that can run it again with them off (`retry`). Nothing of it applied.
export const UNDO_REFUSED = Symbol('undo refused by a foreign key');
const refusedUndo = (retry, e) => !!retry && REFUSED_BY_KEY.test(String((e && e.message) || e));
export const STRANDED_ERROR = 'storage reset pending: a request frame is stranded until its recovery succeeds (#809)';
const COMMAND_TXN_ERROR = 'the transaction of this command did not close: the write is refused (ROLLBACK, or run the command again)';

export function createUndoLog({ stats, objectCacheDrop = () => {}, dropOptionsCache = () => {}, forgetRequestCache = () => {}, log = () => {}, frames = false, undoFault = () => null } = {}) {
	let hasPlaces = false; // #5194: a table takes places in the log (undoTriggers)
	let hasBare = false; // #5194: a table has no rowid, so no undo triggers
	const framesOn = () => !!(typeof frames === 'function' ? frames() : frames);
	let undoSchemaSig = null;
	let setupDone = false;
	let txnFrames = null; // PHP's transaction and its savepoints: [{ name, seq }]
	const txnTouched = new Set();
	let inCommand = false; // #5109: since clearForgotten(), until the next arm(): an operator command runs
	let lostClose = false; // #4862: a close of the PHP transaction failed, and the transaction is still held
	let txnForgot = false; // #4862: it was forgotten: end() puts the stored active flag off
	let clearOwed = false; // #4908: the log of a forgotten transaction could not be cleared: writes wait for it
	let armedReq = null; // the request id a frame may open for
	let owedReq = null; // #5070: the request that ended while a clear was owed: clearForgotten() finishes its end()
	let pluginHeld = false; // #954: a plugin-status hold is open, so options-cache sets wait for the request end
	// #809: a frame is STRANDED when its rollback failed and no recovery has succeeded since. It is still stored open
	// (active 1, its undo rows), and no write may land under it: an unarmed write would be logged into it and erased at
	// the recovery, and a later frame kept, a commit point or a PHP transaction would wipe its undo and keep the
	// write it exists to undo. Writes are refused until recover() succeeds; index.js answers a retryable 503 first.
	let stranded = false;
	let armBlocked = false; // #4887: an old row of the armed id could not be deleted, so no PHP runs under that id
	let frameOpen = false;
	let frameStorage = null;
	// #4863: the mark of a DDL that PHP announced (txn 'ddl'): seq is the last undo row from before that statement.
	// Its list commits the frame. A refused or abandoned statement is undone to the mark. A write to a table that is not
	// of the catalog drops the mark, and that write is never undone by it.
	let ddl = null; // null, or { temp } : temp: a temporary catalog table was written, which the undo does not restore
	let points = 0;
	let boundaryPoints = 0; // #4997: the points at the last job boundary of a cron run, whose job runs again from there
	let sentOutside = false; // #4543
	let legStorage = null; // #4568: the storage of a cron run's frame, or null
	let held = false; // #4568: the run sent something, so no frame opens until its next job
	let ddlEarly = false; // #4569: a DDL ran before the frame opened; it stays, so it counts as a point
	const pointsNow = () => points + (ddlEarly ? 1 : 0);
	let kinds = [];
	let deferred = [];
	let recovered = false;
	let stateReq = null; // the request _wp_undo_state.req names now (#684); null after a frame or txn closes
	let lastUndone = null; // the shapes of the rows undoTo replayed, when asked (recover)
	let asMain = false; // #5194: recover() only: replay without the repair of foreign key actions
	let repaired = null; // #5194: the action tables of the last replay that used the repair
	const counts = { opened: 0, kept: 0, points: 0, miss: 0, noop: 0, own: 0 };
	// The rows the undo log and the frame write THEMSELVES (state, frame rows, the log cleared or replayed),
	// which x-db-rows never sees: it counts PHP's statements, their undo-trigger rows included.
	const own = (cur) => { counts.own += (cur && cur.rowsWritten) || 0; return cur; };
	const noTable = (e) => /no such table/i.test(String((e && e.message) || e));
	// #1039: the R2 keys a request created, read and forgotten by request id. A missing table is an empty list.
	// #4997: another failure is thrown, so that the close or the recovery that reads the list does not commit without it.
	const r2KeysOf = (db, req) => {
		if (!req) return [];
		try {
			return [...db.exec('SELECT key FROM _wp_frame_r2 WHERE req = ? ORDER BY key', req).raw()].map((r) => r[0]);
		} catch (e) {
			if (!noTable(e)) throw e;
			return [];
		}
	};
	const r2ForgetOf = (db, req) => {
		if (!req) return;
		try {
			own(db.exec('DELETE FROM _wp_frame_r2 WHERE req = ?', req));
		} catch {
			// no table yet: nothing was recorded
		}
	};
	const markForgetOf = (db, req) => {
		if (!req) return;
		if (markStored === req) markStored = null; // also when the delete is rolled back: the mark is then stored again
		try {
			own(db.exec('DELETE FROM _wp_frame_mark WHERE req = ?', req));
		} catch {
			// no table yet: nothing was marked
		}
	};
	// Another failure than a missing table is thrown, as for r2KeysOf.
	const r2MarkedOf = (db, req) => {
		if (!req) return false;
		if (markedReq === req) return true;
		try {
			return [...db.exec('SELECT 1 FROM _wp_frame_mark WHERE req = ?', req).raw()].length > 0;
		} catch (e) {
			if (!noTable(e)) throw e;
			return false;
		}
	};
	// Memory first: r2Unrecorded() keeps it when the store fails and the put goes on.
	const storeMark = (db) => {
		markedReq = armedReq;
		if (markStored === armedReq) return; // #4997: 100 files of one request cost these statements once
		own(db.exec(MARK_DDL));
		absent.delete('_wp_frame_mark');
		own(db.exec('INSERT OR IGNORE INTO _wp_frame_mark (req) VALUES (?)', armedReq));
		markStored = armedReq;
	};
	let openedBy = null; // the shape (verb and table, never values) of the statement that opened the last frame
	let owedFiles = null; // #4997: the files of a recovery that committed and then failed: the next one hands them over
	let markedReq = null; // #4887: the mark in memory, also when it could not be stored
	let markStored = null; // #4997: the request whose mark row this isolate knows is stored
	const absent = new Set(); // #4997: the frame tables that a delete of arm() found missing, until this isolate makes them
	const armForget = (db, table, req) => {
		if (absent.has(table)) return;
		try {
			own(db.exec(`DELETE FROM ${table} WHERE req = ?`, req));
		} catch (e) {
			if (noTable(e)) return void absent.add(table);
			log({ m: 'frame-row-forget-failed', table, error: String((e && e.message) || e).slice(0, 160) });
			// A full database refuses the DELETE of no rows too, and an id with no old row runs as usual.
			try {
				if ([...db.exec(`SELECT 1 FROM ${table} WHERE req = ?`, req).raw()].length > 0) armBlocked = true;
			} catch (err) {
				if (!noTable(err)) armBlocked = true; // not known, so it counts
			}
		}
	};

	// One-time rebuild of a _wp_undo left by a build that used AUTOINCREMENT (#577). Only when the log
	// is empty and no frame is active: a non-empty log is mid-frame, or leftover rows this call must
	// not rewrite. The swap, triggers included, is one storage transaction: a throw anywhere in it
	// leaves the old table and its triggers. Move the old table aside, create the plain one under the
	// same name, copy, drop the old table, drop its sqlite_sequence row, then put the triggers back.
	function migrateUndo(db, storage) {
		let sql = '';
		try {
			sql = db.exec("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = '_wp_undo'").one().sql || '';
		} catch {
			return false;
		}
		if (!/autoincrement/i.test(sql)) return false;
		if (db.exec('SELECT COUNT(*) AS n FROM _wp_undo').one().n !== 0) return false;
		try {
			if (db.exec('SELECT active FROM _wp_undo_state WHERE id = 1').one().active) return false;
		} catch {
			// no state row yet: nothing is mid-frame
		}
		// Drop the undo triggers first. Renaming or dropping _wp_undo while they still name it makes
		// SQLite recompile them against a missing table ("no such table: main._wp_undo"). They are
		// recreated below, same bodies: the body hashes to the same name, and it inserts into _wp_undo
		// by name, so the new table needs no trigger edit. The drop and the recreate are in the same
		// transaction, so a failure cannot leave the table with no triggers.
		const swap = () => {
			const triggers = [...db.exec("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '\\_wp\\_undo\\_%' ESCAPE '\\'").raw()].map((r) => r[0]);
			for (const name of triggers) db.exec(`DROP TRIGGER IF EXISTS ${sqlId(name)}`);
			db.exec('ALTER TABLE _wp_undo RENAME TO _wp_undo_old');
			db.exec('CREATE TABLE _wp_undo (seq INTEGER PRIMARY KEY, sql TEXT NOT NULL, req TEXT)');
			db.exec('INSERT INTO _wp_undo (seq, sql) SELECT seq, sql FROM _wp_undo_old');
			db.exec('DROP TABLE _wp_undo_old');
			try {
				db.exec("DELETE FROM sqlite_sequence WHERE name = '_wp_undo' OR name = '_wp_undo_old'");
			} catch {
				// the drop already removed the row, or this database has no sequence table
			}
			undoSchemaSig = null; // sqlite_master changed; put the same triggers back on the new table
			undoTriggers(db);
		};
		try {
			if (storage && typeof storage.transactionSync === 'function') storage.transactionSync(swap);
			else swap();
		} catch (e) {
			undoSchemaSig = null; // the swap did not commit; drop any sig taken inside it
			throw e;
		}
		return true;
	}
	function undoSetup(db, storage) {
		if (setupDone) return;
		migrateUndo(db, storage);
		db.exec('CREATE TABLE IF NOT EXISTS _wp_undo (seq INTEGER PRIMARY KEY, sql TEXT NOT NULL, req TEXT)');
		db.exec('CREATE TABLE IF NOT EXISTS _wp_undo_state (id INTEGER PRIMARY KEY CHECK (id = 1), active INTEGER NOT NULL, req TEXT)');
		ensureReqCols(db);
		own(db.exec('INSERT OR IGNORE INTO _wp_undo_state (id, active) VALUES (1, 0)'));
		if (framesOn()) {
			db.exec(FRAME_DDL);
			absent.delete('_wp_frame');
			db.exec('CREATE TABLE IF NOT EXISTS _wp_plugin_hold (req TEXT NOT NULL, option_key TEXT NOT NULL, tbl TEXT NOT NULL, existed INTEGER NOT NULL, option_value TEXT, autoload TEXT, PRIMARY KEY (req, option_key))');
		}
		setupDone = true;
	}
	// #4891: the first setup on the BEGIN path, in one storage transaction. No storage inside it: migrateUndo must not nest.
	function setupAtOnce(db, storage) {
		if (setupDone) return;
		try {
			atOnce(storage, () => undoSetup(db, null));
		} catch (e) {
			setupDone = false;
			undoSchemaSig = null;
			throw e;
		}
	}
	function undoTriggers(db) {
		if (schemaSig(db) === undoSchemaSig) return;
		ensureReqCols(db);
		const all = [...db.exec("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'").raw()].filter(([name]) => !UNDO_TABLES.has(name));
		const bare = withoutRowid(db);
		const tables = all.filter(([name]) => !bare.has(fold(name)));
		hasBare = tables.length < all.length;
		const existing = new Map([...db.exec("SELECT name, tbl_name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '\\_wp\\_undo\\_%' ESCAPE '\\'").raw()]);
		const want = new Set();
		const present = new Set([...db.exec('PRAGMA table_info(_wp_undo)').raw()].map(r => r[1]));
		const when = 'WHEN (SELECT active FROM _wp_undo_state WHERE id = 1) = 1';
		const writer = '(SELECT req FROM _wp_undo_state WHERE id = 1)';
		const slotted = slottedTables(db, all); // a cycle can pass through a table without a rowid
		hasPlaces = slotted.size > 0;
		if (hasPlaces) db.exec(`CREATE INDEX IF NOT EXISTS _wp_undo_slot ON _wp_undo (sql) WHERE ${UNFILLED}`);
		for (const [table] of tables) {
			const cols = [...db.exec(`PRAGMA table_info(${sqlId(table)})`).raw()].map((r) => r[1]);
			if (!cols.length) continue;
			for (let i = 0; i < Math.min(cols.length, VALUE_COLUMNS); i++) {
				const slot = 'v' + i;
				if (!present.has(slot)) {
					db.exec('ALTER TABLE _wp_undo ADD COLUMN ' + slot);
					present.add(slot);
				}
			}
			// The name hashes the whole trigger body, so a changed body (a new release, a new column) gets a new
			// name: the old trigger is dropped below and the new one is created. Never keep a trigger by table name alone.
			const t = sqlId(table);
			const bodies = {
				i: `AFTER INSERT ON ${t} ${when} BEGIN INSERT INTO _wp_undo (sql, req) VALUES (${sqlLit(`DELETE FROM ${t} WHERE rowid = `)} || new.rowid, ${writer}); END`,
				...valueTriggers(t, cols, when, writer, slotted.has(fold(table))),
			};
			for (const [kind, generated] of Object.entries(bodies)) {
				// Long identifiers can fit CREATE TABLE but exceed the SQL limit
				// when repeated in a trigger. Refuse only the affected operation.
				let body = generated;
				if (body.length > 24000 && new TextEncoder().encode(body).length > 99900) {
					const op = { i: 'INSERT', b: 'UPDATE', u: 'UPDATE', d: 'DELETE' }[kind];
					body = `BEFORE ${op} ON ${t} ${when} BEGIN SELECT RAISE(ABORT,'undo statement too large: SQLITE_TOOBIG'); END`;
				}
				const name = `_wp_undo_${shortHash(table + '\u0000' + body)}_${kind}`;
				want.add(name);
				// pagefeather#5188: SQLite moves a trigger with its table. After RENAME a TO a_old, a_new TO a, the
				// trigger of this name is on a_old, so the table it is on counts too.
				if (existing.get(name) === table) continue;
				if (existing.has(name)) db.exec(`DROP TRIGGER ${name}`);
				db.exec(`CREATE TRIGGER ${name} ${body}`);
			}
		}
		for (const name of existing.keys()) if (!want.has(name)) db.exec(`DROP TRIGGER IF EXISTS ${sqlId(name)}`);
		undoSchemaSig = schemaSig(db);
	}
	// #5194: an unfilled place must not live longer than its statement. A later DELETE would move it above the mark of a
	// savepoint, and the next write would take a number under that mark. Only a site with such places pays.
	function dropPlaces(db) {
		// The log is on with a frame, and with a PHP transaction that has none (a command, a cron run after a send, frames off).
		if (hasPlaces && (frameOpen || txnFrames)) own(db.exec(`DELETE FROM _wp_undo WHERE ${UNFILLED}`));
	}
	// After a statement, a refused clear is only logged: the statement's own answer stays the answer. BEGIN, the savepoint
	// and listEnd() call dropPlaces(), which throws, so no mark is taken over a place that was left.
	function tryDropPlaces(db) {
		try {
			dropPlaces(db);
		} catch (e) {
			log({ m: 'undo-places-kept', req: armedReq, error: String((e && e.message) || e).slice(0, 160) });
		}
	}
	const undoSeq = (db) => db.exec('SELECT COALESCE(MAX(seq), 0) AS s FROM _wp_undo').one().s;
	const setActive = (db, on) => own(db.exec('UPDATE _wp_undo_state SET active = ? WHERE id = 1', on ? 1 : 0));
	// Off at a frame's or a transaction's close, in the same one-row write: the writer goes too (#684).
	const setIdle = (db) => { stateReq = null; return own(db.exec('UPDATE _wp_undo_state SET active = 0, req = NULL WHERE id = 1')); };
	// The request now writing, before its statement (#684): one state write, only when the writer changes.
	function tagWriter(db) {
		if (!armedReq || !frameOpen || stateReq === armedReq) return;
		own(db.exec('UPDATE _wp_undo_state SET req = ? WHERE id = 1', armedReq));
		stateReq = armedReq;
	}
	// #4164: the replay goes row by row, so a foreign key can be broken between two of its rows (the new parent of a
	// REPLACE is deleted before the old one is back) though the state it ends in is the one that was there before. An
	// immediate check refuses that, in every later recovery too. So the checks wait until the replay is done. The setting
	// lasts until the OUTER transaction commits, and in a Durable Object that one also holds the statements after this:
	// it goes off here, or a site's own bad write would pass its check and fail the commit. One already on is not ours.
	// #5194: with foreign keys on, a replayed statement also runs their actions, which changes rows that the request never
	// touched (an earlier orphan of a parent that goes again is deleted). So each replayed statement may have only its own
	// effect: the triggers go on logging, and everything an action did is put back at once, by the same rule. With foreign
	// keys off (the recovery at a start, index/db-bridge.mjs) no action runs, and the replay is the plain one.
	function replay(db, rows) {
		const actions = actionTables(db);
		const repair = actions.length > 0 && !asMain && db.exec('PRAGMA foreign_keys').one().foreign_keys === 1;
		const defer = !db.exec('PRAGMA defer_foreign_keys').one().defer_foreign_keys;
		if (defer) db.exec('PRAGMA defer_foreign_keys = 1');
		try {
			if (repair) replayOwn(db, actions, rows);
			else for (const [stmt, id, , move] of rows) {
				runRow(db, stmt, id);
				if (move) own(db.exec(move));
			}
		} finally {
			if (defer) db.exec('PRAGMA defer_foreign_keys = 0');
		}
	}
	function runRow(db, stmt, id) {
		if (typeof stmt !== 'string') own(replayLegacyUndo(db, stmt));
		else if (stmt.endsWith(DATA_ROW) || stmt.endsWith(WIDE_ROW)) own(db.exec(stmt, id));
		else own(db.exec(stmt)); // old plain SQL, or an inverse that needs only rowids
	}
	// A failure here is taken back by the caller's transaction: the triggers, the active flag and the rows.
	function replayOwn(db, actions, rows) {
		repaired = actions.map(([name]) => name);
		const blind = unreachableByLog(db, actions, rows);
		if (blind !== null) throw new Error(`table ${blind} has a foreign key action and no rowid: the rows it changes cannot be put back`);
		// A trigger of the site (ON UPDATE CURRENT_TIMESTAMP) must not run over the values that the log puts back: what it
		// wrote in the request is in the log itself. It also keeps the log of one statement to that statement and its actions.
		const triggers = [...db.exec("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY rowid").raw()];
		const isSite = ([name]) => !/^_wp_(?:undo_|replica_watch_)/i.test(name);
		const tables = new Set(triggers.filter(isSite).map(([, table]) => fold(table)));
		for (const [name] of triggers.filter(isSite)) db.exec(`DROP TRIGGER ${sqlId(name)}`);
		setActive(db, true);
		// The tables whose UPDATE takes its place in the log before its actions (the _b trigger).
		const early = new Set(triggers.filter(([name]) => /^_wp_undo_\w+_b$/.test(name)).map(([, table]) => fold(table)));
		for (const row of rows) replayRow(db, row, early, 0);
		setActive(db, false);
		// SQLite runs the newest trigger of a table first, and the log is right only in the order that it had: a site trigger
		// that moves in front of the undo trigger makes the next rollback keep the write. So every trigger of such a table is
		// made again, the undo triggers too, in the order before.
		const again = triggers.filter(([, table]) => tables.has(fold(table)));
		for (const [name] of again.filter((t) => !isSite(t))) db.exec(`DROP TRIGGER ${sqlId(name)}`);
		for (const [, , sql] of again) db.exec(sql);
	}
	function replayRow(db, [stmt, id, , move], early, depth) {
		const { t, op } = undoShape(stmt);
		const first = op === 'update' && early.has(fold(t));
		ownEffect(db, () => runRow(db, stmt, id), first, early, depth);
		if (move) ownEffect(db, () => own(db.exec(move)), first, early, depth);
	}
	function ownEffect(db, run, first, early, depth) {
		const mark = undoSeq(db);
		run();
		const logged = readRows(db, mark);
		if (!logged.length) return;
		// An unfilled place does nothing: it is not the statement's own row.
		const made = logged.filter(([stmt]) => !(typeof stmt === 'string' && stmt.startsWith(SLOT)));
		// Newest first. SQLite runs the actions before the AFTER triggers of the row that started them, so the newest row is
		// the statement's own, also when an action changed that same row. With an early place (first) it is the oldest one.
		// The others are what the actions did.
		if (made.length > 1 && depth >= REPLAY_DEPTH_MAX) throw new Error('foreign key actions go too deep to be put back');
		for (const row of first ? made.slice(0, -1) : made.slice(1)) replayRow(db, row, early, depth + 1);
		own(db.exec('DELETE FROM _wp_undo WHERE seq > ?', mark));
	}
	// The log rows after seq as [stmt, seq, req, move], newest first.
	function readRows(db, seq, detail = false) {
		// Pass oversized legacy inverses to the parser as bytes. New rows
		// contain only a short statement, never the values it restores.
		const raw = db.exec(`SELECT CASE WHEN octet_length(sql) >= 100000 THEN CAST(sql AS BLOB) ELSE sql END, seq${detail ? ', req' : ''} FROM _wp_undo WHERE seq > ? ORDER BY seq DESC`, seq).raw();
		const rows = [];
		let pending = null;
		for (const [stmt, id, req] of raw) {
			const text = typeof stmt === 'string';
			if (pending) {
				if (id !== pending[1] - 1 || !text || !stmt.startsWith(OVERFLOW)) throw new Error('Missing undo overflow');
				if (stmt !== OVERFLOW) pending[3] = stmt;
				pending = null;
				continue;
			}
			if (text && stmt.startsWith(OVERFLOW)) throw new Error('Unpaired undo overflow');
			const row = [stmt, id, req];
			rows.push(row);
			if (text && stmt.endsWith(WIDE_ROW)) pending = row;
		}
		if (pending) throw new Error('Missing undo overflow');
		return rows;
	}
	// Undo every change after seq, newest first, in one storage transaction.
	// faultable: the frame rollback and the recovery only (#809's seam, fault-inject.mjs); a PHP ROLLBACK never.
	// stay (#4862): logging goes on after the undo (a PHP ROLLBACK inside a frame).
	function undoTo(db, storage, seq, detail = false, faultable = false, stay = false) {
		const rows = readRows(db, seq, detail);
		if (detail) lastUndone = rows.map(([stmt, , req]) => ({ ...undoShape(stmt), req: req ?? null }));
		// #794 review: the stored active flag goes off INSIDE the transaction (the triggers must not log the undo
		// itself). An undo that fails takes it back with everything else, so a recovery still sees the open frame.
		const apply = () => {
			setActive(db, false);
			if (rows.length) replay(db, rows);
			own(db.exec('DELETE FROM _wp_undo WHERE seq > ?', seq));
			const injected = faultable ? undoFault() : null;
			if (injected) throw new Error(injected); // #809's seam: after the statements, so the transaction takes them back
			// #4862: the last statement, in the same transaction. Alone, its failure left an open frame that logged nothing.
			if (stay) setActive(db, true);
		};
		if (storage && typeof storage.transactionSync === 'function') storage.transactionSync(apply);
		else apply();
		stats.undoRows += rows.length;
		for (const k of txnTouched) objectCacheDrop(k);
		txnTouched.clear();
		return rows.length;
	}
	// #4862: the statements of a close commit whole or not at all. No storage: the caller holds the transaction.
	function atOnce(storage, fn) {
		if (storage && typeof storage.transactionSync === 'function') storage.transactionSync(fn);
		else fn();
	}
	// The PHP transaction is over: no close of it is owed.
	function dropTxn() {
		txnFrames = null;
		txnTouched.clear();
		lostClose = false;
	}
	// #4862: after a send or a commit point, a transaction whose close failed is forgotten: an end() that undid it would
	// take the writes PHP makes from here, which can be the only record of the send. Its rows are kept.
	function forgetLostTxn() {
		if (!lostClose) return;
		dropTxn();
		txnForgot = true;
	}
	// #4862: PHP's COMMIT or ROLLBACK, or a BEGIN over an open transaction, failed. Remember it: a later send forgets the
	// transaction. With frames off no send is noted, so a failed COMMIT forgets at once and its rows stay. A failed
	// ROLLBACK (rollingBack) keeps the transaction there, and the end rolls it back.
	function closeTxnFailed(rollingBack = false) {
		if (!txnFrames) return;
		lostClose = true;
		if (sentOutside || points || (!framesOn() && !rollingBack)) forgetLostTxn();
	}
	// #4908: a forgotten transaction can leave the stored log active. A command calls no end(), so the log is cleared
	// before the next run writes into it: a recovery would take those writes back. It is not replayed: its rows are kept.
	function clearForgotten(db, storage) {
		if (!txnForgot || frameOpen) return;
		try {
			atOnce(storage, () => {
				setIdle(db);
				own(db.exec('DELETE FROM _wp_undo'));
				if (!owedReq) return;
				// #5070: the rest of end() for that request, in the same transaction.
				if (points > 0) frameRow(db, owedReq, 'kept');
				else keptForFiles(db, owedReq);
				discardPluginHolds(db, owedReq);
				r2ForgetOf(db, owedReq);
				markForgetOf(db, owedReq);
			});
		} catch (e) {
			clearOwed = true;
			log({ m: 'txn', clearFailed: String((e && e.message) || e).slice(0, 160) });
			throw e;
		}
		if (markedReq === owedReq) markedReq = null;
		owedReq = null;
		txnForgot = false;
		clearOwed = false;
	}
	// #4863: null when a log that a failed clear left cannot go first: the DDL then runs without a mark, and an owed
	// clear stays owed as it was, so that its writes are not refused.
	function ddlMark(db, storage) {
		const owed = clearOwed;
		try {
			clearForgotten(db, storage);
		} catch {
			clearOwed = owed; // clearForgotten() logged it, and the next BEGIN or arm() tries again
			return null;
		}
		try {
			return { temp: false, seq: undoSeq(db) };
		} catch (e) {
			if (noTable(e)) return { temp: false, seq: 0 };
			throw e;
		}
	}
	// #5086: the row outlives the file record, so that a later read of the id is not told that nothing ran.
	function keptForFiles(db, req) {
		if (!r2MarkedOf(db, req) && !r2KeysOf(db, req).length) return; // a mark: a file was overwritten or deleted
		db.exec(FRAME_DDL);
		absent.delete('_wp_frame');
		frameRow(db, req, 'kept');
		trimFrames(db);
	}
	// #5070: a request that ended with a clear owed takes no later write. Its counters stay for the owed clear.
	function oweEnd() {
		if (!armedReq) return;
		owedReq = armedReq;
		armedReq = null;
	}
	// #5070: the state of one run, gone before the next one, with arm() or without (an operator command).
	function resetRun() {
		armedReq = null;
		ddl = null;
		points = 0;
		boundaryPoints = 0;
		kinds = [];
		deferred = [];
		sentOutside = false;
		legStorage = null; // #4568: cronLeg() sets it, after arm()
		held = false;
		ddlEarly = false;
		markStored = null;
		pluginHeld = false;
	}
	// #4900, #4475: a transaction that an earlier run left open (the PHP lock ended it, or a WP-CLI command finished
	// inside it) is ended as a lost MySQL connection ends it. Left in memory, the next end() rolls back to its BEGIN and
	// takes the next request's writes. A rollback that fails strands, so the recovery does it.
	// #5194: arm() and clearForgotten() are synchronous, so they have no retry: the recovery of the strand does the undo.
	function endLeftTxn(db, storage, retry = false) {
		if (!txnFrames) return;
		let undone;
		try {
			atOnce(storage, () => {
				undone = undoTo(db, null, txnFrames[0].seq, false, false, frameOpen);
				phpClose(db, null);
			});
		} catch (e) {
			if (refusedUndo(retry, e)) return UNDO_REFUSED;
			strand(e);
			throw e;
		}
		log({ m: 'txn', rolledBackLeftOpen: true, undone });
	}
	// PHP's transaction ends; the frame, if open, goes on (active stays 1).
	function phpClose(db, storage) {
		// #4862: the statements in one transaction, and the memory state last. A close that fails leaves no old undo row for
		// the next frame to replay. The transaction stays open, so the end rolls it back, unless closeTxnFailed forgets it.
		if (!frameOpen) {
			try {
				atOnce(storage, () => {
					own(db.exec('DELETE FROM _wp_undo'));
					setIdle(db);
				});
			} catch (e) {
				closeTxnFailed();
				throw e;
			}
		}
		dropTxn();
	}
	function frameRow(db, req, state, count = pointsNow(), list = ddlEarly ? ['ddl', ...kinds] : kinds) {
		own(db.exec('INSERT INTO _wp_frame (req, state, points, kinds, undone, t) VALUES (?, ?, ?, ?, 0, ?) ON CONFLICT (req) DO UPDATE SET state = excluded.state, points = excluded.points, kinds = excluded.kinds, t = excluded.t', req, state, count, list.join(','), Date.now()));
	}
	function frameOpenNow(db, sql, storage) {
		// #4997: a mark that is only in memory is stored with the open. When it cannot be, the frame does not open.
		if (markedReq && markedReq === armedReq) storeMark(db);
		openedBy = sql ? shapeOf(sql) : 'php-begin';
		frameStorage = storage; // #4862: a commit point closes this frame in one transaction of it
		undoSetup(db, storage);
		undoTriggers(db);
		own(db.exec('UPDATE _wp_undo_state SET active = 1, req = ? WHERE id = 1', armedReq));
		stateReq = armedReq;
		frameOpen = true;
		counts.opened++;
		frameRow(db, armedReq, 'open');
		trimFrames(db);
	}
	function trimFrames(db) {
		own(db.exec('DELETE FROM _wp_frame WHERE req NOT IN (SELECT req FROM _wp_frame ORDER BY t DESC LIMIT ?)', FRAME_HISTORY));
	}
	// #4997: with no frame open at a recovery, every request with a mark or a file record is dead. Each gets a
	// 'files-left' row where it has none (#5086), so that no probe reads its request as undone, and the rows of both tables go. A failure is logged and
	// the rows stay for the next recovery: it must not keep a full database closed.
	function settleDeadFiles(db, storage) {
		try {
			atOnce(storage, () => {
				const dead = new Set();
				for (const table of ['_wp_frame_mark', '_wp_frame_r2']) {
					try {
						for (const [req] of db.exec(`SELECT DISTINCT req FROM ${table}`).raw()) dead.add(req);
					} catch (e) {
						if (!noTable(e)) throw e;
					}
				}
				if (dead.size) {
					db.exec(FRAME_DDL);
					absent.delete('_wp_frame');
					for (const req of dead) own(db.exec("INSERT INTO _wp_frame (req, state, points, kinds, undone, t) VALUES (?, 'files-left', 0, '', 0, ?) ON CONFLICT (req) DO UPDATE SET state = 'files-left' WHERE state = 'rolled-back'", req, Date.now()));
					trimFrames(db);
				}
				for (const table of ['_wp_frame_mark', '_wp_frame_r2']) {
					try {
						own(db.exec(`DELETE FROM ${table}`));
					} catch (e) {
						if (!noTable(e)) throw e;
					}
				}
			});
		} catch (e) {
			log({ m: 'frame-r2-settle-failed', error: String((e && e.message) || e).slice(0, 160) });
		}
	}
	// At recovery, no request of THIS isolate runs yet, so a frame row still 'open' belongs to a request a dead
	// isolate was running: one killed after a commit point with nothing active since (the lead's ruling,
	// pf352f point case). It gets 'ended-at-reset': a write only after a reset, never on the normal path.
	// Both callers run it after their transaction. The label is only a label, so a failure that leaves the transaction in
	// place does not close the site (#5043). RAISE(ROLLBACK) is the exception: workerd takes back the whole recovery.
	function relabelEnded(db) {
		try {
			return own(db.exec("UPDATE _wp_frame SET state = 'ended-at-reset' WHERE state = 'open'")).rowsWritten || 0;
		} catch (e) {
			if (!noTable(e)) log({ m: 'frame-relabel-failed', error: String((e && e.message) || e).slice(0, 160) }); // no table: frames were never on here
			return 0;
		}
	}
	// Close the frame KEPT: its rows stay, the log goes, deferred work runs.
	// runHeld false: a commit point. An options-cache set taken during a plugin hold stays deferred (#954).
	function flushDeferred(runHeld) {
		const work = deferred;
		deferred = [];
		const again = [];
		for (const item of work) {
			const { fn, hold } = item;
			if (!runHeld && hold) { again.push(item); continue; }
			try { fn(); } catch (e) { log({ m: 'frame-deferred-failed', error: String((e && e.message) || e).slice(0, 160) }); }
		}
		deferred = again.concat(deferred);
	}
	// The file records go with the rows kept here, at every point (#4997): a record that stayed would let a later rollback
	// delete a file that a kept row names. inRun (#4568): a send of a cron run, which drops its plugin holds too.
	function frameKeep(db, state, storage, logOn = false, inRun = false) {
		atOnce(storage, () => {
			// The row holds the point count, which a proof of rollback reads.
			frameRow(db, armedReq, state);
			if (inRun) trimFrames(db); // #4997: a cron run that only deletes files opens no frame, which else trims
			setIdle(db);
			own(db.exec('DELETE FROM _wp_undo'));
			if (inRun) own(db.exec('DELETE FROM _wp_plugin_hold WHERE req = ?', armedReq));
			try {
				own(db.exec('DELETE FROM _wp_frame_r2 WHERE req = ?', armedReq));
			} catch (e) {
				if (!noTable(e)) throw e; // no table yet: nothing was recorded
			}
			if (logOn) setActive(db, true);
		});
		// #4862: memory follows the commit. A failed close leaves the frame as it was: open, and logging.
		frameClosed();
	}
	function frameClosed() {
		frameOpen = false;
		ddl = null;
		if (txnFrames) txnFrames = txnFrames.map((f) => ({ ...f, seq: 0 })); // a PHP txn spanning a commit point keeps what came before it
	}
	// A rollback or a close failed: the frame must never be KEPT. Forget it in memory only (storage is failing; no write
	// here), so end() has nothing to keep, and run recover() again, which every request calls before PHP. What the
	// request cached is forgotten too: this object lives on, and its rows are going back (#3990).
	function strand(e) {
		frameOpen = false;
		dropTxn();
		txnForgot = false;
		clearOwed = false;
		deferred = [];
		pluginHeld = false;
		armedReq = null;
		owedReq = null;
		stateReq = null;
		recovered = false;
		stranded = true;
		ddl = null;
		counts.stranded = (counts.stranded || 0) + 1;
		try { forgetRequestCache(); } catch (err) { log({ m: 'request-cache-forget-failed', error: String((err && err.message) || err).slice(0, 160) }); }
		log({ m: 'frame-stranded', error: String((e && e.message) || e).slice(0, 160) });
	}


	// #938: the old plugin-status value. A commit point keeps every other row. It must not keep
	// active_plugins. The hold survives the commit point. Write-loss and recovery put the old value
	// back. end() drops the hold after the frame is kept, so a finished request stays active.
	// #954: an options-cache set taken while the hold is open is not published at a commit point.
	// The request end publishes it. A restore drops that cache so the next read uses the row.
	function capturePluginStatus(db, sql, params) {
		if (!armedReq || held || !framesOn()) return; // #4568: a write that no frame covers is not restored
		const w = pluginStatusWrite(sql, params);
		if (!w) return;
		let already = [];
		try {
			already = [...db.exec('SELECT 1 AS n FROM _wp_plugin_hold WHERE req = ? AND option_key = ?', armedReq, w.key).raw()];
		} catch {
			return; // the hold table is created with the frame
		}
		if (already.length) { pluginHeld = true; return; }
		let rows = [];
		try {
			rows = [...db.exec(`SELECT option_value, autoload FROM ${sqlId(w.table)} WHERE option_name = ?`, w.key).raw()];
		} catch {
			return;
		}
		const existed = rows.length ? 1 : 0;
		const value = existed ? rows[0][0] : null;
		const autoload = existed ? rows[0][1] : null;
		own(db.exec('INSERT INTO _wp_plugin_hold (req, option_key, tbl, existed, option_value, autoload) VALUES (?, ?, ?, ?, ?, ?)', armedReq, w.key, w.table, existed, value, autoload));
		pluginHeld = true;
	}
	function syncPluginHeld(db) {
		if (!armedReq) { pluginHeld = false; return; }
		try {
			pluginHeld = db.exec('SELECT COUNT(*) AS n FROM _wp_plugin_hold WHERE req = ?', armedReq).one().n > 0;
		} catch {
			pluginHeld = false;
		}
	}
	function noteOptionsDrop() {
		try {
			dropOptionsCache();
		} catch (e) {
			log({ m: 'options-cache-drop-failed', error: String((e && e.message) || e).slice(0, 160) });
		}
	}
	function frameKept(db, req) {
		try {
			const r = [...db.exec('SELECT state FROM _wp_frame WHERE req = ?', req).raw()];
			return r.length > 0 && r[0][0] === 'kept';
		} catch (e) {
			if (!noTable(e)) throw e;
			return false;
		}
	}
	// #5043: true when an option could not be put back and was dropped: the request is then not fully rolled back, and the
	// caller ends its transaction with keptForDropped().
	function restorePluginHolds(db, req, storage) {
		if (!req) return false;
		let rows;
		try {
			rows = [...db.exec('SELECT option_key, tbl, existed, option_value, autoload FROM _wp_plugin_hold WHERE req = ?', req).raw()];
		} catch (e) {
			if (!noTable(e)) throw e;
			return false;
		}
		if (!rows.length) return false;
		if (frameKept(db, req)) {
			discardPluginHolds(db, req);
			return false;
		}
		let restored = 0;
		let dropped = false;
		// #5043: a trigger with RAISE(ROLLBACK) ends the whole transaction, reads as RAISE(ABORT) does, and a later
		// statement is kept on its own (measured in workerd). This mark in the held rows is undone with the transaction.
		// It flips 0 and 1, so the row keeps its size and a full database can still write it. Without transactionSync
		// nothing would take a mark back, so none is written.
		const marked = !!(storage && typeof storage.transactionSync === 'function');
		if (marked) own(db.exec('UPDATE _wp_plugin_hold SET existed = 1 - existed WHERE req = ?', req));
		for (const [key, tbl, existed, value, autoload] of rows) {
			if (!isOptionsTable(tbl)) continue;
			const t = sqlId(tbl);
			try {
				const have = [...db.exec(`SELECT 1 AS n FROM ${t} WHERE option_name = ?`, key).raw()];
				if (existed) {
					if (have.length) own(db.exec(`UPDATE ${t} SET option_value = ?, autoload = ? WHERE option_name = ?`, value, autoload, key));
					else own(db.exec(`INSERT INTO ${t} (option_name, option_value, autoload) VALUES (?, ?, ?)`, key, value, autoload));
				} else if (have.length) {
					own(db.exec(`DELETE FROM ${t} WHERE option_name = ?`, key));
				}
				restored++;
			} catch (e) {
				// #5043: FIRST, and a read. With the transaction gone, any write here would be kept outside of it.
				if (marked) {
					const now = [...db.exec('SELECT existed FROM _wp_plugin_hold WHERE req = ? AND option_key = ?', req, key).raw()];
					if (!now.length || now[0][0] === existed) throw e;
				}
				// #5036: the table that held the value was dropped or renamed since. There is nothing to put it back in.
				const error = String((e && e.message) || e);
				if (new RegExp(`no such table: (main\\.)?${tbl}(:|$)`, 'i').test(error)) log({ m: 'plugin-hold-table-gone', req, table: tbl });
				// #5043: SQL refuses it and will the next time too. A storage failure throws, and a recovery tries again.
				else if (lastingRefusal(error)) log({ m: 'plugin-hold-refused', req, option: key, error: error.slice(0, 160) });
				else throw e;
				dropped = true;
			}
		}
		discardPluginHolds(db, req);
		noteOptionsDrop();
		if (restored) log({ m: 'plugin-status-restored', req, n: restored });
		return dropped;
	}
	// #5043: a dropped option stays at its newer value, so the row of its request is no proof of rollback. Written last
	// in the caller's transaction, over what the close or the recovery named it.
	function keptForDropped(db, req) {
		db.exec(FRAME_DDL);
		absent.delete('_wp_frame');
		own(db.exec("INSERT INTO _wp_frame (req, state, points, kinds, undone, t) VALUES (?, 'kept', 0, '', 0, ?) ON CONFLICT (req) DO UPDATE SET state = 'kept'", req, Date.now()));
		trimFrames(db);
	}
	function restoreAllPluginHolds(db, storage) {
		let reqs;
		try {
			reqs = [...db.exec('SELECT DISTINCT req FROM _wp_plugin_hold').raw()];
		} catch (e) {
			if (!noTable(e)) throw e;
			return [];
		}
		return reqs.map(([req]) => req).filter((req) => restorePluginHolds(db, req, storage));
	}
	function discardPluginHolds(db, req) {
		if (!req) return;
		try {
			own(db.exec('DELETE FROM _wp_plugin_hold WHERE req = ?', req));
		} catch (e) {
			if (!noTable(e)) throw e; // no hold table yet
		}
		pluginHeld = false;
	}

	return {
		/** Start a request: end a transaction left open, then arm a frame (frames on). It opens at the first write. */
		arm(db, req, storage) {
			endLeftTxn(db, storage); // #4900: with frames off too
			clearForgotten(db, storage); // #4908
			inCommand = false;
			armBlocked = false;
			resetRun();
			if (!framesOn() || stranded) return; // #809: no frame opens over a stranded one
			armedReq = String(req || 'req-' + Date.now());
			// #4913: a retry keeps its id; an old record could name a file written since. #4997: an earlier attempt's row must
			// not speak for this one.
			// #4887: the first row that stays stops the deletes. _wp_frame is last, so the refused answer can still read it.
			for (const table of ['_wp_frame_r2', '_wp_frame_mark', '_wp_frame']) if (!armBlocked) armForget(db, table, armedReq);
			if (markedReq === armedReq && !armBlocked) markedReq = null;
			if (armBlocked) armedReq = null; // nothing is recorded, and no frame opens, under the old id
		},
		frameOpen: () => frameOpen,
		/**
		 * #4568: the frame just armed is a cron run's (index/cron.mjs). In it, a send keeps what the run wrote so far, the record
		 * of an earlier job with it, and no new frame opens until cronBoundary(): the record of the send is autocommitted.
		 */
		cronLeg(storage) {
			if (armedReq) legStorage = storage || null;
		},
		/** #4568: the run starts its next job, so its next write opens a frame again. A PHP transaction open now keeps the hold. */
		cronBoundary() {
			if (!txnFrames) {
				held = false; // held is set only in a cron run, so a page request is not affected
				boundaryPoints = points;
			}
		},
		/** #4543: true after this request sent something that a rollback cannot undo (an outbound write, an R2 copy or delete). */
		sentOutside: () => sentOutside,
		/** #4543: a send that is not a commit point (the SMTP bridge). */
		markSentOutside(db) {
			if (!armedReq) return;
			if (legStorage && db) return this.commitPoint(db, 'smtp'); // #4568: in a cron run a mail is a send like any other
			sentOutside = true;
			forgetLostTxn();
		},
		/** #4569: true after a DDL statement of this request ran with no frame open. No rollback takes it back. */
		ddlStayed: () => ddlEarly,
		/** #809: true while a stranded frame waits for a recovery that succeeds; writes are refused meanwhile. */
		stranded: () => stranded,
		/** #4908, #4887: no PHP may run: stranded, a log that must be cleared first, or old rows of the armed id (until the next arm()). */
		blocked: () => stranded || clearOwed || armBlocked,
		phpTxnOpen: () => !!txnFrames,
		counts: () => ({ ...counts }),
		openedBy: () => openedBy,
		touch(k) {
			if (txnFrames) txnTouched.add(k);
		},
		/** #4863: true while a DDL that PHP announced has not ended. */
		ddlPending: () => !!ddl,
		/** #4863: the refusals of statement(), for a list that does not go through it. */
		listCheck() {
			if (stranded || clearOwed || armBlocked) throw new Error(STRANDED_ERROR);
			if (inCommand && lostClose && txnFrames) throw new Error(COMMAND_TXN_ERROR);
		},
		/** #5194: after the statements of a list, which do not go through statement(). Inside their transaction. */
		listEnd(db) {
			dropPlaces(db);
		},
		/** #4863: the DDL commit point, inside the transaction of the list. Run the result only after it committed. */
		ddlCommit(db) {
			if (!ddl || !armedReq) return () => { ddl = null; };
			const list = [...(ddlEarly ? ['ddl', ...kinds] : kinds), 'ddl'];
			if (!frameOpen) {
				if (held || pointsNow()) return () => { ddl = null; };
				db.exec(FRAME_DDL);
				frameRow(db, armedReq, 'kept', 1, ['ddl']);
				return () => { ddl = null; ddlEarly = true; absent.delete('_wp_frame'); };
			}
			frameRow(db, armedReq, 'open', pointsNow() + 1, list);
			setIdle(db);
			own(db.exec('DELETE FROM _wp_undo'));
			try {
				own(db.exec('DELETE FROM _wp_frame_r2 WHERE req = ?', armedReq));
			} catch (e) {
				if (!noTable(e)) throw e;
			}
			return () => {
				points++;
				kinds.push('ddl');
				counts.points++;
				frameClosed();
				forgetLostTxn();
				flushDeferred(false);
			};
		},
		/**
		 * #4863: undo what the pending DDL logged, and keep the frame open. True when its catalog rows are as before it.
		 * A failure leaves the mark and the frame: end() tries once more. It never strands: a refused DDL on a full
		 * database must not close a site that served it before.
		 */
		ddlUndo(db, storage) {
			if (!ddl || !frameOpen) return false;
			try {
				undoTo(db, storage, ddl.seq, false, false, true);
			} catch (e) {
				log({ m: 'ddl-undo-failed', req: armedReq, error: String((e && e.message) || e).slice(0, 160) });
				return false;
			}
			return !ddl.temp;
		},
		/** Before every PHP statement: open the frame just before the first one that may write; a DDL is a commit point. */
		beforeStatement(db, sql, storage) {
			if (!armedReq) return;
			// #4863: a temporary catalog table is made inside the marked part. It is no commit point.
			if (frameOpen && ddl && isDdl(sql) && writeTarget(sql).startsWith(CATALOG_PREFIX)) return;
			if (!frameOpen && isDdl(sql)) {
				// #5086: the DDL stays, and no frame opens for it. The row says so to a later read of this id.
				// After a commit point the row of the id already stands, and 'kept' there would discard a plugin hold (#938).
				if (!ddlEarly) {
					ddlEarly = true;
					if (!points) {
						try {
							db.exec(FRAME_DDL);
							absent.delete('_wp_frame');
							frameRow(db, armedReq, 'kept');
						} catch (e) {
							ddlEarly = false; // the next one writes the row
							throw e;
						}
					}
				}
			}
			if (frameOpen && isDdl(sql)) return this.commitPoint(db, 'ddl');
			if (!frameOpen && !held && mayWrite(sql) && !isDdl(sql)) frameOpenNow(db, sql, storage);
		},
		/**
		 * Run one PHP statement (fn runs it and returns its result). When it would open the frame, the open,
		 * the statement and its first undo row run in one storage transaction; if the statement left no undo
		 * row and reported no row written, the transaction is rolled back, so the open is never committed.
		 * The statement itself changed nothing, so rolling it back loses nothing: fn's result is returned as
		 * is (changes 0). An undo row decides, not the reported count alone (a counter may under-report).
		 */
		statement(db, storage, sql, fn, params) {
			if ((stranded || clearOwed || armBlocked) && mayWrite(sql)) throw new Error(STRANDED_ERROR);
			// #5109: no end() follows a command, and the next one undoes what its held transaction logged.
			if (inCommand && lostClose && txnFrames && mayWrite(sql)) throw new Error(COMMAND_TXN_ERROR);
			if (ddl && (mayWrite(sql) || isDdl(sql))) {
				const target = writeTarget(sql);
				if (!target.startsWith(CATALOG_PREFIX)) ddl = null; // #4863: TRUNCATE and the like, or code after a fatal
				else if (target.startsWith(CATALOG_PREFIX + 'tmp_')) ddl.temp = true;
			}
			if (displacesRows(sql)) {
				// #4162: on for this statement only. Left on, a site's own trigger that updates its own table would call itself.
				const bare = fn;
				fn = () => {
					db.exec('PRAGMA recursive_triggers = 1');
					try { return bare(); } finally { db.exec('PRAGMA recursive_triggers = 0'); }
				};
			}
			const opens = armedReq && !frameOpen && !held && mayWrite(sql) && !isDdl(sql) && storage && typeof storage.transactionSync === 'function';
			if (!opens) {
				const was = frameOpen;
				this.beforeStatement(db, sql, storage);
				capturePluginStatus(db, sql, params);
				if (was && frameOpen && mayWrite(sql) && !isDdl(sql)) tagWriter(db);
				if (!was && frameOpen) log({ m: 'frame-open', req: armedReq, by: openedBy, tx: false });
				if (!mayWrite(sql)) return fn();
				let out;
				try {
					out = fn();
				} catch (e) {
					// An OR FAIL keeps what it did before its error, its place too.
					tryDropPlaces(db);
					throw e;
				}
				tryDropPlaces(db);
				return out;
			}
			const NOOP = {};
			const own0 = counts.own;
			const stored0 = markStored;
			let result;
			try {
				storage.transactionSync(() => {
					frameOpenNow(db, sql, storage);
					capturePluginStatus(db, sql, params);
					const seq = undoSeq(db);
					result = fn();
					const { n: rows, filled } = db.exec(`SELECT COUNT(*) AS n, COUNT(*) FILTER (WHERE NOT (${UNFILLED})) AS filled FROM _wp_undo WHERE seq > ?`, seq).one();
					const written = result && typeof result.rowsWritten === 'number' ? result.rowsWritten : 0;
					// A place that stayed unfilled is no change (#5194), and its own row is counted as written. Not with a table
					// without a rowid: a site trigger can have written to it, and the log does not see that.
					if (filled === 0 && (written === 0 || (rows > 0 && !hasBare))) throw NOOP;
					dropPlaces(db);
				});
			} catch (e) {
				frameOpen = false;
				counts.opened--;
				openedBy = null;
				// undoTriggers may have created triggers inside the rolled-back transaction: check again next time.
				undoSchemaSig = null;
				setupDone = false;
				counts.own = own0; // the rolled-back transaction wrote nothing
				syncPluginHeld(db); // a hold insert inside the open rolled back with it
				markStored = stored0; // and so did a mark that the open stored
				if (e !== NOOP) throw e;
				counts.noop++;
				return result;
			}
			log({ m: 'frame-open', req: armedReq, by: openedBy, tx: true });
			return result;
		},
		/** After a statement: a write while armed with no frame open is a MISS, counted and logged. */
		afterStatement(db, sql, rowsWritten) {
			if (armedReq && !frameOpen && !held && rowsWritten > 0 && !isDdl(sql)) {
				counts.miss++;
				log({ m: 'frame-miss', req: armedReq, verb: (String(sql).match(/^\s*(\w+)/) || [, '?'])[1].toUpperCase(), rows: rowsWritten });
			}
		},
		/** Close the frame KEPT just before an effect that cannot be undone. */
		commitPoint(db, kind) {
			if (!armedReq) return;
			const sends = kind !== 'ddl';
			const inLeg = sends && !!legStorage;
			if (!frameOpen && !inLeg) {
				if (sends) {
					sentOutside = true; // #4543: noted with no frame open too (a POST before the first write)
					forgetLostTxn();
				}
				return;
			}
			// #4568: in a cron run the row is written with no frame open too, as 'kept', so no probe reads the run as undone.
			// A PHP transaction open now stays logged, so its ROLLBACK still works.
			// The run's plugin-status holds go in the same transaction: what they would restore is kept now, also after
			// cronBoundary() opens the next frame of this run.
			if (inLeg) setupAtOnce(db, legStorage);
			points++;
			kinds.push(kind);
			try {
				frameKeep(db, inLeg ? 'kept' : 'open', inLeg ? legStorage : frameStorage, inLeg && !!txnFrames, inLeg);
			} catch (e) {
				points--; // the caller does not send: the throw stops it
				kinds.pop();
				throw e;
			}
			if (sends) sentOutside = true;
			if (inLeg) {
				held = true;
				pluginHeld = false; // after the commit: a failed one leaves the hold, and the held sets, as they were
			}
			counts.points++;
			forgetLostTxn();
			flushDeferred(inLeg); // in a cron run no hold is left, so a held options-cache set is true now
		},
		/**
		 * #1039: an armed request created this R2 key (index.js asks only for a key that did not exist, BEFORE the put).
		 * A proven rollback of its frame then names it for deletion; end() and a commit point forget it. True when
		 * recorded. Frames off, unarmed, or stranded: not recorded (and no frame will roll it back).
		 */
		r2Created(db, key) {
			if (!framesOn() || !armedReq || held || stranded) return false;
			if (isDeployOwned(key)) return false; // never recorded, so never named for deletion
			if (r2MarkedOf(db, armedReq)) return false; // #4997: no file of a marked request is deleted, so none is recorded
			if (points > boundaryPoints) {
				const before = markedReq;
				try {
					storeMark(db); // #4997: a row that a point kept may come to name this file, so no rollback deletes it
				} catch (e) {
					markedReq = before; // #4887: not stored, so the next file does not read it as marked; r2Unrecorded() decides
					throw e;
				}
				return false;
			}
			own(db.exec(R2_DDL));
			absent.delete('_wp_frame_r2');
			own(db.exec('INSERT OR IGNORE INTO _wp_frame_r2 (req, key) VALUES (?, ?)', armedReq, String(key)));
			return true;
		},
		/**
		 * #4997: a file of the armed request could not be recorded. A rollback of it is then no proof (#4887, the mark). Throws
		 * when the mark cannot be stored either and a reset could lose it with something to roll back: a frame is open, or a
		 * file of the request is recorded. The caller then refuses the change. Without both, the mark stays in memory.
		 */
		r2Unrecorded(db) {
			if (!armedReq) return;
			const before = markedReq;
			try {
				storeMark(db);
			} catch (e) {
				log({ m: 'frame-r2-mark-failed', error: String((e && e.message) || e).slice(0, 160) });
				let records = true; // a record that cannot be read counts
				try {
					records = r2KeysOf(db, armedReq).length > 0;
				} catch {}
				if (frameOpen || records) {
					markedReq = before;
					throw e;
				}
			}
		},
		/**
		 * #4887: did the armed request create this file itself: it is in its record now, or it is a staged upload. Asked BEFORE
		 * the commit point of a delete or a copy, because that point drops the record.
		 */
		r2Own(db, key) {
			if (String(key).startsWith('staging/')) return true;
			try {
				return [...db.exec('SELECT 1 FROM _wp_frame_r2 WHERE req = ? AND key = ?', armedReq, String(key)).raw()].length > 0;
			} catch {
				return false; // not known, so the mark
			}
		},
		/**
		 * #4887: the armed request deletes, moves away or overwrites a file that it did not create. Store the mark before the
		 * change in R2. It stays through commit points and cron boundaries, until the request finishes. Throws when it cannot
		 * be stored (the mark is then in memory only).
		 */
		r2Mark(db) {
			if (!framesOn() || !armedReq) return;
			const before = markedReq;
			try {
				storeMark(db);
			} catch (e) {
				markedReq = before; // the change is refused, so nothing is to be marked
				throw e;
			}
		},
		/** #1039: whether files of an armed request are followed (so index.js pays its head() only then). */
		r2Tracking() {
			return framesOn() && !!armedReq;
		},
		/** #1039: the R2 keys recorded for a request. */
		r2Keys(db, req) {
			return r2KeysOf(db, req);
		},
		/** #1039: every file of a request's record was deleted. Forget them, and name a rolled-back frame so (#4887). */
		r2Deleted(db, req) {
			try {
				if (r2MarkedOf(db, req)) return;
				atOnce(null, () => {
					r2ForgetOf(db, req);
					own(db.exec("UPDATE _wp_frame SET state = 'rolled-back' WHERE req = ? AND state = 'files-left'", req));
				});
			} catch (e) {
				if (!noTable(e)) log({ m: 'frame-r2-relabel-failed', error: String((e && e.message) || e).slice(0, 160) });
			}
		},
		/**
		 * #4887: the files of the armed request when no frame is open (none opened yet, or a commit point closed it), for a
		 * failure that saved nothing. null when there is nothing to say.
		 */
		r2Unframed(db) {
			if (!framesOn() || !armedReq || frameOpen || stranded) return null;
			const marked = r2MarkedOf(db, armedReq);
			const r2 = marked ? [] : r2KeysOf(db, armedReq);
			return marked || r2.length ? { req: armedReq, r2, marked } : null;
		},
		/** #4997: a commit point of the armed request kept a frame, so rows of it are saved, whatever its SQL text says. */
		keptByPoint: () => points > 0,
		/** #4997: the armed request has a recorded or a marked file, frame open or not. A list that cannot be read counts. */
		r2Touched(db) {
			if (!armedReq) return false;
			try {
				return r2MarkedOf(db, armedReq) || r2KeysOf(db, armedReq).length > 0;
			} catch {
				return true;
			}
		},
		/** Run fn when the frame is kept; returns false (fn not taken) when no frame is open. */
		defer(fn, hold = false, key) {
			if (!frameOpen) return false;
			deferred.push({ fn, hold, key });
			return true;
		},
		/** Cancel deferred cache writes whose keys match the invalidation. */
		cancelDeferred(matches) {
			deferred = deferred.filter(({ key }) => key === undefined || !matches(key));
		},
		/** #954: true after this request saved a plugin-status hold that end() has not dropped. */
		pluginStatusHeld: () => pluginHeld,
		/** The request ended (PHP finished, a fatal included): a PHP transaction still open is rolled back, the frame kept. */
		/**
		 * #794: roll the open frame back NOW, in the request that met a reset-class storage failure in an isolate that
		 * survives. #352 keeps a frame at the request's end because the frame hides OUR platform's failure, not
		 * WordPress's; a storage failure at the memory ceiling is the platform's, and recover() rolls it back only in the
		 * NEXT isolate, which never comes when the object goes on. So it is undone here, as recover() would: back to the
		 * last commit point (what was kept at a point stays kept), the frame marked rolled-back (what /_frame proves), the
		 * deferred work (L2 sets) dropped, never run. Returns { undone, points } or null when no frame is open.
		 */
		// keepOnFailure (#4543, a failed write): the whole rollback is one storage transaction. When it throws (a full
		// database: the restored rows and their undo copies are there together), nothing of it applied and the frame is
		// NOT stranded: it stays open, and end() keeps it.
		// ended (#5037, the lock ended the run): end() is not called for it, so a row that a commit point left 'open' is
		// closed here as 'kept', and its file records go: the rows of those files stay.
		rollbackFrame(db, storage, { keepOnFailure = false, ended = false, retry = false } = {}) {
			armBlocked = false; // #4887: it ends with its request, and end() is not called for one the lock ended
			ddl = null; // #4863: the whole frame goes back
			// No open segment: a commit point already kept the earlier rows. Plugin status is still put back (#938).
			if (!frameOpen) {
				deferred = []; // a held options-cache set must not run from a later end()
				if (!stranded) {
					// #4900: a send closed the frame, the PHP transaction is still held
					if (endLeftTxn(db, storage, retry) === UNDO_REFUSED) return UNDO_REFUSED;
					try {
						atOnce(storage, () => {
							if (restorePluginHolds(db, armedReq, storage)) keptForDropped(db, armedReq); // every row written below is 'kept' too
							if (!ended || !armedReq) return;
							if (points > 0) frameRow(db, armedReq, 'kept');
							else {
								try {
									keptForFiles(db, armedReq);
								} catch (e) {
									// It wrote nothing in the database: the mark and the records stay, and a recovery makes the row.
									log({ m: 'frame-file-row-failed', error: String((e && e.message) || e).slice(0, 160) });
									return;
								}
							}
							try {
								own(db.exec('DELETE FROM _wp_frame_r2 WHERE req = ?', armedReq));
							} catch (e) {
								if (!noTable(e)) throw e; // no table yet: nothing was recorded
							}
							try {
								own(db.exec('DELETE FROM _wp_frame_mark WHERE req = ?', armedReq));
							} catch (e) {
								if (!noTable(e)) throw e;
							}
							if (txnForgot) {
								// #5070: a forgotten transaction can leave the log active. Off now, as end() does.
								setIdle(db);
								own(db.exec('DELETE FROM _wp_undo'));
							}
						});
					} catch (e) {
						// #5070, #4908: a forgotten log is never replayed, so its clear is owed. No end() follows any other
						// run, so the recovery finishes it.
						if (ended && txnForgot) {
							clearOwed = true;
							oweEnd();
						} else if (ended) strand(e);
						throw e;
					}
					if (ended && armedReq) {
						txnForgot = false;
						clearOwed = false;
						armedReq = null;
					}
				}
				return null;
			}
			let n;
			let r2;
			const close = () => {
				setIdle(db);
				own(db.exec('DELETE FROM _wp_undo'));
				const dropped = restorePluginHolds(db, armedReq, storage); // active is 0, so the undo triggers do not log this write
				const marked = r2MarkedOf(db, armedReq);
				r2 = marked ? [] : r2KeysOf(db, armedReq); // #4997: with the close, so that a list that cannot be read closes nothing
				// #4568: a cron run that sent keeps the rows up to its last send and after it, so it is never named rolled back.
				// #4887: 'files-left' is no proof of rollback: the rows went, and the files are not known to be gone. r2Deleted()
				// names the frame rolled back after the deletes.
				frameRow(db, armedReq, legStorage && sentOutside ? 'kept' : marked || r2.length ? 'files-left' : 'rolled-back');
				own(db.exec('UPDATE _wp_frame SET undone = ? WHERE req = ?', n, armedReq));
				if (marked) { r2ForgetOf(db, armedReq); markForgetOf(db, armedReq); } // the row says it: no file of this request is deleted
				if (dropped) keptForDropped(db, armedReq);
			};
			try {
				// #4908: the undo and the close commit together. A close that failed after the undo left a frame open in
				// memory that logged nothing.
				atOnce(storage, () => {
					n = undoTo(db, null, 0, false, true);
					close();
				});
			} catch (e) {
				// #5194: before keepOnFailure and strand(): the caller runs it again with the keys off, and then they apply.
				if (refusedUndo(retry, e)) {
					syncPluginHeld(db);
					return UNDO_REFUSED;
				}
				if (keepOnFailure) {
					syncPluginHeld(db); // the hold rows came back with the transaction
					throw e;
				}
				// #794 review: the undo met the same ceiling (likely: the request just failed there). Inside
				// transactionSync nothing of it applied, and the stored frame is intact (active = 1, its undo rows, its
				// row 'open'): the next request in this isolate, or the next isolate, rolls it back.
				strand(e);
				throw e;
			}
			dropTxn();
			txnForgot = false;
			clearOwed = false;
			owedReq = null;
			frameOpen = false;
			counts.rolledBack = (counts.rolledBack || 0) + 1;
			deferred = [];
			const out = { undone: n, points: pointsNow(), req: armedReq, r2 };
			armedReq = null; // end() must not mark it again
			return out;
		},
		/** #4887: the request that arm() blocked is refused and runs no PHP, so the block ends with it. */
		refused() {
			armBlocked = false;
		},
		end(db, storage, retry = false) {
			armBlocked = false; // #4887: it ends with its request; an operator command after it is not refused
			// #4908: no PHP ran since a clear became owed, so there is nothing to close, and the next arm() clears. A close
			// that tried here and failed would strand, and the recovery would take the kept rows back.
			if (clearOwed) return oweEnd();
			// #4863: PHP died between the catalog writes of a DDL and its list. When this fails too, the frame is kept as
			// before, with the catalog ahead of the table.
			this.ddlUndo(db, storage);
			ddl = null;
			// #3990: the close is ONE storage transaction. In parts, a failure after the active flag or the undo rows went
			// left a write that was answered 500 and that no recovery could undo. A failed close strands the frame (closeFailed).
			let undone = null;
			const wasOpen = frameOpen;
			// #4935: with no transaction and no frame open, a forgotten log holds only rows that are kept.
			const onlyKept = txnForgot && !wasOpen && !txnFrames;
			const writes = !!txnFrames || txnForgot || frameOpen || (armedReq && points > 0);
			let noFileRow = false;
			const close = () => {
				if (txnFrames) {
					undone = undoTo(db, null, txnFrames[0].seq); // no storage: this is already inside the transaction
					phpClose(db, null);
					if (frameOpen) setActive(db, true);
				}
				const keptHere = frameOpen; // frameKeep drops the file records itself
				if (frameOpen) frameKeep(db, 'kept', null); // already inside the transaction
				else if (armedReq && points > 0) frameRow(db, armedReq, 'kept');
				// #4862: a forgotten transaction can leave the log active (a ROLLBACK TO after a commit point). Off now, or a
				// later recovery undoes what was written since.
				if (txnForgot && !wasOpen) {
					setIdle(db);
					own(db.exec('DELETE FROM _wp_undo'));
				}
				// The frame is kept, or this request never opened one. Drop the snapshot so recovery does not undo a finish.
				try {
					discardPluginHolds(db, armedReq);
				} catch (e) {
					// #4997: a request that wrote nothing holds nothing, so a failure here must not fail it.
					if (writes) throw e;
					log({ m: 'plugin-hold-discard-failed', error: String((e && e.message) || e).slice(0, 160) });
				}
				if (!keptHere) {
					try {
						if (!points) keptForFiles(db, armedReq);
						r2ForgetOf(db, armedReq); // #1039: a finished request keeps its files
					} catch (e) {
						if (writes) throw e; // else the mark and the records stay, and a recovery makes the row
						noFileRow = true;
						log({ m: 'frame-file-row-failed', error: String((e && e.message) || e).slice(0, 160) });
					}
				}
				if (!noFileRow && markedReq && markedReq === armedReq) markForgetOf(db, armedReq); // #4887: a finished request clears its mark
			};
			try {
				if (writes && storage && typeof storage.transactionSync === 'function') storage.transactionSync(close);
				else close();
			} catch (e) {
				if (refusedUndo(retry, e)) return UNDO_REFUSED; // #5194: an open transaction, and the frame is as it was
				if (onlyKept) {
					clearOwed = true; // #4935: closeFailed() must not strand it: a recovery replays the log
					oweEnd();
				}
				throw e;
			}
			if (undone !== null) log({ m: 'txn', rolledBackAtEnd: true, undone });
			if (!noFileRow && markedReq === armedReq) markedReq = null; // #4887: after the commit, so that a failed close keeps the mark
			if (wasOpen) counts.kept++;
			flushDeferred(true); // after the commit only: a finished request publishes its held sets too
			txnForgot = false;
			armedReq = null;
		},
		/**
		 * #3990: end() threw, or a fault stood in for it. The next recover(), in this object or the next, rolls the frame back.
		 * #4935: not when only the clear of a forgotten log is owed. A restart before that clear still replays the log.
		 */
		closeFailed(e) {
			if (!stranded && !clearOwed) strand(e); // #4935: an owed clear blocks PHP and writes until arm() does it
		},
		/** #4908, #5070, #5109: before a run that calls no arm() (an operator command). Throws when it cannot. */
		clearForgotten(db, storage) {
			endLeftTxn(db, storage); // a transaction that an earlier command left open
			clearForgotten(db, storage);
			inCommand = true;
			if (!frameOpen && !txnFrames) resetRun(); // nothing is recorded under an earlier request's id
		},
		/** PHP's transaction ops (php/real-transactions.php). */
		txnOp(db, storage, op, retry = false) {
			stats.txnOps++;
			try {
				const kind = op.op;
				if (!op.nested) this.ddlUndo(db, storage); // #4863: the DDL before this one did not end
				ddl = null;
				if (kind === 'begin') {
					if (stranded) return { ok: false, error: STRANDED_ERROR }; // #809: its close would wipe the stranded undo
					// #4935: an end() that fails with this transaction open strands it, and the replay starts at the first stored row.
					clearForgotten(db, storage);
					try {
						if (txnFrames && !frameOpen) phpClose(db, storage); // MySQL commits an open transaction first
						setupAtOnce(db, storage); // the frame's own setup below is then a no-op
						if (armedReq && !frameOpen && !held) {
							frameOpenNow(db, undefined, storage);
							log({ m: 'frame-open', req: armedReq, by: openedBy, tx: false });
						}
						undoTriggers(db);
						dropPlaces(db); // as before a savepoint: one that a failed clear left must not be under the mark
						txnFrames = [{ name: null, seq: undoSeq(db) }];
						txnTouched.clear();
						setActive(db, true);
					} catch (e) {
						closeTxnFailed(); // MySQL commits an open transaction first, so this is a failed close too
						throw e;
					}
					lostClose = false;
					return { ok: true };
				}
				if (kind === 'commit' || kind === 'ddl') {
					if (kind === 'ddl' && frameOpen) {
						try {
							this.commitPoint(db, 'ddl'); // part of the implicit commit: a failure is a failed close
						} catch (e) {
							closeTxnFailed();
							throw e;
						}
					}
					if (txnFrames) phpClose(db, storage); // DDL: MySQL's implicit commit
					if (kind === 'ddl' && armedReq && !op.nested) ddl = ddlMark(db, storage); // #4863
					return { ok: true };
				}
				if (kind === 'rollback') {
					if (!txnFrames) return { ok: true };
					let n;
					try {
						n = undoTo(db, storage, txnFrames[0].seq, false, false, frameOpen);
					} catch (e) {
						if (!refusedUndo(retry, e)) closeTxnFailed(true); // #5194: not before the try with the keys off
						throw e;
					}
					phpClose(db, storage);
					return { ok: true, undone: n };
				}
				if (!txnFrames) return { ok: true }; // a savepoint outside a transaction does nothing (MySQL autocommit)
				const at = txnFrames.findIndex((f, i) => i > 0 && f.name === op.name);
				if (kind === 'savepoint') {
					dropPlaces(db); // one that a failed statement left must not be under the mark
					if (at > 0) txnFrames.splice(at, 1); // MySQL: the same name replaces the old savepoint
					txnFrames.push({ name: op.name, seq: undoSeq(db) });
					return { ok: true };
				}
				if (at < 0) return { ok: false, error: `SAVEPOINT ${op.name} does not exist` };
				if (kind === 'rollback_to') {
					const n = undoTo(db, storage, txnFrames[at].seq, false, false, true);
					txnFrames.length = at + 1; // the savepoint stays, later ones go
					return { ok: true, undone: n };
				}
				if (kind === 'release') {
					txnFrames.length = at; // it and the later ones go; their changes stay in the transaction
					return { ok: true };
				}
				return { ok: false, error: 'unknown transaction op ' + kind };
			} catch (e) {
				if ((op.op === 'rollback' || op.op === 'rollback_to') && refusedUndo(retry, e)) return UNDO_REFUSED;
				return { ok: false, error: String((e && e.message) || e) };
			}
		},
		/** #5194: true until recover() succeeded in this object. */
		recoveryPending: () => !recovered,
		/** #5194: the log holds a row that reaches a table whose actions it cannot put back. */
		unreachable(db) {
			return unreachableByLog(db, actionTables(db), readRows(db, 0), true) !== null;
		},
		/** Once per isolate, before anything reads the database: undo what an isolate that died left open. */
		recover(db, storage) {
			if (recovered) return null;
			// #3826: the bridge catches storage errors. Keep the write gate closed and
			// recovery retryable until the entire recovery path has succeeded.
			stranded = true;
			let active;
			try {
				active = db.exec('SELECT active FROM _wp_undo_state WHERE id = 1').one().active;
			} catch (error) {
				// A dump omits the undo tables and the frame tables (#4984), so a restored database has none of them.
				// Either undo table still requires a readable marker.
				const tables = db.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name COLLATE NOCASE IN ('_wp_undo_state', '_wp_undo')").one();
				if (tables.n !== 0) throw error;
				settleDeadFiles(db, storage);
				log({ m: 'frame-recover', active: 0, tables: false, frames: framesOn() });
				recovered = true;
				stranded = false;
				return null;
			}
			if (!active) {
				const rebuilt = migrateUndo(db, storage);
				// #5043: one transaction, so that a restore that cannot be made leaves the rows of the frames as they were.
				atOnce(storage, () => {
					restoreAllPluginHolds(db, storage).forEach((r) => keptForDropped(db, r)); // a commit point then a dead isolate: active is 0, the plugin status hold remains
				});
				const relabeled = relabelEnded(db);
				log({ m: 'frame-recover', active: 0, tables: true, frames: framesOn(), relabeled, rebuilt });
				settleDeadFiles(db, storage);
				const owed = owedFiles;
				owedFiles = null;
				recovered = true;
				stranded = false;
				return owed;
			}
			ensureReqCols(db);
			let n = 0;
			let req = null;
			let writer = null;
			let r2 = [];
			// #4997: one transaction. In parts, a failed restore left the undo done, so the next recovery took the dead run
			// for one that ended at a point: it named the row 'ended-at-reset' and handed over no files to delete.
			const back = () => atOnce(storage, () => {
				// #5037: the request that wrote the rows of this log. Another row that is still 'open' is an older request's.
				writer = db.exec('SELECT req FROM _wp_undo_state WHERE id = 1').one().req;
				n = undoTo(db, null, 0, true, true);
				own(db.exec('DELETE FROM _wp_undo'));
				txnFrames = null;
				// #4568: before the rows are relabelled. A hold that is left is of the job after the last send, so it is restored,
				// also when the row is then named 'kept' for what an earlier point kept (a DDL, #938).
				const dropped = restoreAllPluginHolds(db, storage);
				try {
					const r = writer == null ? [] : [...db.exec("SELECT req FROM _wp_frame WHERE req = ? AND state = 'open'", writer).raw()];
					if (r.length) {
						req = r[0][0];
						// #4568: a cron run (req cron-...) with points kept rows before this frame, so it is not named rolled back.
						own(db.exec("UPDATE _wp_frame SET state = CASE WHEN req LIKE 'cron-%' AND points > 0 THEN 'kept' ELSE 'rolled-back' END, undone = ? WHERE req = ?", n, req));
					}
				} catch (e) {
					if (!noTable(e)) throw e; // #4997: the transaction rolls back, and the next recovery runs whole
					// frames were never on here
				}
				const marked = r2MarkedOf(db, req);
				r2 = marked ? [] : r2KeysOf(db, req); // #4997: with the recovery, so that a list that cannot be read recovers nothing
				if (marked || r2.length) {
					own(db.exec("UPDATE _wp_frame SET state = 'files-left' WHERE req = ? AND state = 'rolled-back'", req));
					if (marked) { r2ForgetOf(db, req); markForgetOf(db, req); }
				}
				for (const r of dropped) keptForDropped(db, r);
			});
			repaired = null;
			try {
				back();
			} catch (e) {
				// #5194: the repair could not be made (keys that stayed on, and a child without a rowid, a chain too deep, or a
				// full database). A closed site is worse than the replay of the earlier releases: run that, and say which tables.
				// Only where the transaction took the first try back.
				if (!repaired || !(storage && typeof storage.transactionSync === 'function')) throw e;
				log({ m: 'replay-actions-not-repaired', tables: repaired.slice(0, 8), error: String((e && e.message) || e).slice(0, 160) });
				req = null;
				r2 = [];
				asMain = true;
				try {
					back();
				} finally {
					asMain = false;
				}
			}
			if (r2.length) owedFiles = { undone: n, req, r2 }; // the log is off now: a retry would not find the list again
			const relabeled = relabelEnded(db);
			const rebuilt = migrateUndo(db, storage);
			log({ m: 'txn', recovered: true, undone: n, req });
			// #684: what this recovery undid, per row: table, replayed op, rowid, and the request that wrote it.
			const shapes = lastUndone || [];
			lastUndone = null;
			const byReq = {};
			for (const r of shapes) byReq[r.req ?? 'null'] = (byReq[r.req ?? 'null'] || 0) + 1;
			log({ m: 'frame-recover-rows', frameReq: writer, undone: n, rows: shapes.slice(0, RECOVER_ROWS_MAX), truncated: shapes.length > RECOVER_ROWS_MAX, byReq, cross: shapes.filter((r) => r.req !== writer).length });
			log({ m: 'frame-recover', active: 1, tables: true, frames: framesOn(), undone: n, req, relabeled, rebuilt });
			owedFiles = null;
			recovered = true;
			stranded = false;
			return { undone: n, req, r2 };
		},
		/**
		 * The outcome of a request, for the Worker's /_frame probe. null says that the request never wrote: the read worked
		 * and there is no row, or there is no table. The retry gate runs the request again on it, so a table that cannot be
		 * read answers 'unknown' instead, which proves nothing.
		 */
		status(db, req) {
			// #4887: a mark says that files of this request may be gone, whatever a missing or 'rolled-back' row says.
			let marked = true; // a mark table that cannot be read counts
			let known = false;
			try {
				marked = known = r2MarkedOf(db, String(req));
			} catch (e) {
				log({ m: 'frame-mark-unread', error: String((e && e.message) || e).slice(0, 160) });
			}
			const noRow = (state) => ({ req: String(req), points: 0, kinds: '', undone: 0, t: 0, state });
			const filesLeft = (row) => ({ ...noRow(), ...row, state: 'files-left' });
			try {
				const r = [...db.exec('SELECT req, state, points, kinds, undone, t FROM _wp_frame WHERE req = ?', String(req)).raw()];
				// #5086: a new file of a request with no row is in the file record only.
				if (!r.length) return marked || r2KeysOf(db, String(req)).length ? filesLeft() : null;
				const [q, state, p, k, undone, t] = r[0];
				const row = { req: q, state, points: p, kinds: k, undone, t };
				return marked && state === 'rolled-back' ? filesLeft(row) : row;
			} catch (e) {
				let why = e;
				if (noTable(e)) {
					try {
						return marked || r2KeysOf(db, String(req)).length ? filesLeft() : null;
					} catch (unread) {
						why = unread;
					}
				}
				log({ m: 'frame-status-unread', error: String((why && why.message) || why).slice(0, 160) });
				return known ? filesLeft() : noRow('unknown');
			}
		},
	};
}
