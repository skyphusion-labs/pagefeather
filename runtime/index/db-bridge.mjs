import { discardReplicaJournal } from '../replica.mjs';
// The database bridge of the engine (#1999, step of #1320; map: docs/engineering/engine-map.md, "Database bridge").
// MOVED from runtime/index.js, bodies unchanged except where module state became a parameter:
//   dbState  the state object, created once in index.js: { sqlDb, shapeTables, sqlStorage, undoLog, undoFailOn }. The old module lets are
//            its fields, read and written as dbState.field at the point of use (sqlDb and sqlStorage are rebound per PHP run).
//   fault    the fault-injection state, created once in index.js: the eleven seams armed in PhpRuntime.fetch (which stays) and read here.
//            Every read is fault.field, live, at the point the old code read the let; never a copy taken before an await.
//   dbHandler  a VALUE, named as the old binding: index.js keeps `let dbHandler` (only setDbHandler rebinds it, once, at import; sqlImport,
//            pageVersions and the page cache read it there). d1ping, d1pingRun and dbConnStats read it as a parameter.
//   getEnv   an accessor, () => ENV in index.js: ENV is rebound per request, so a read after an await goes through it (rule R2).
//   undo     a function parameter of txnOp, txnRecover, txnEndStrict and txnEnd: index.js's own undo(env = ENV), which calls undoFor here.
//   deleteFrameR2, withPhp, noteFailure   callbacks: they stay in index.js (R2 and run control are later steps).
//   stats    the isolate counters object (mutated, never rebound).
import { runBound } from '../db-lifecycle.mjs';
import { createUndoLog, isDdl, statementKind, REFUSED_BY_KEY, UNDO_REFUSED } from '../undo-log.mjs';
import { acknowledgedLine } from '../write-loss.mjs';
import { isFaultTarget, exhaustMemory, UNDO_FAIL_MESSAGE, END_FAIL_MESSAGE } from '../fault-inject.mjs';
import { objectCacheDrop, ocReqForget } from './object-cache.mjs';
import { ocGroupOf, dbTableOf, sqlParams, sqlRow, sqlChanges, quoteId } from './pure.mjs';
import { DUMP_SKIPPED_TABLES, PLATFORM_TABLES, isDumpSkipped, isEngineTable, isPlatformTable, isReplicaWatch } from '../../deploy/provision/engine-tables.mjs';
import { IMPORT_OPEN_TABLE } from '../import-hold.mjs';
import { FOREIGN_KEYS_RESET_TEXT } from '../object-error.mjs';

// DB_IN_DO=on (issue #2, docs/research/approach-b.md 8j): the PHP object's own SQLite
// (ctx.storage.sql). The object sets it for each PHP run, under the PHP lock.
// In the Worker it is always null and every statement goes to D1.
// #1619 (ernst RV-1620 r2): a log shape names a table only if it is one of the site's real tables, read once from sqlite_master
// and cached. A table made later (DDL) shows as "?" until the isolate restarts; a read that fails leaves it unset (no table named).
// The object's storage, for transactionSync (real transactions, #60). Set with sqlDb.
// Real SQL transactions for PHP with the database in the object (#60) and the REQUEST FRAME on the
// same undo log (#352, REQUEST_FRAMES=on): undo-log.mjs, where the design and the tests live
// (tests/undo-log.test.mjs). One instance per SQLite actor: recover() runs once, in the PhpRuntime
// constructor, before anything reads the database.
// #1999: the state of the object's database, made once by index.js and passed in as `dbState`.
export function createDbState() {
	return {
		sqlDb: null,
		shapeTables: null,
		sqlStorage: null,
		undoLog: null,
		undoFailOn: false, // #809's seam (fault-inject.mjs undoFailSet): throwaway and local sites only
	};
}
// #730 (#589 B): this object request asked for the post-INSERT fault (fault-inject.mjs: the site var, the spike
// token and x-pf-fault, all three). One shot: sqlStatement clears it when it fires; the run clears it at the end.
// #1999: the fault-injection state, made once by index.js and passed in as `fault`. Armed in PhpRuntime.fetch, read by sqlStatement and the txn closes.
export function createFaultState() {
	return {
		faultPending: false,
		faultReq: null, // its x-pf-req, for the log line
		sqlFailAt: null, // #766: the piece of SQL whose first statement this request fails (fault-inject.mjs sqlFailNeedle)
		sqlFailMsg: '', // #766: and the message it throws (sqlFailMessage)
		stallAtMs: 0, // x-pf-fault-stall-ms: the stalled statement resumes on its own after this long (0: only a release resumes it)
		stallAt: null, // bd1201 (#1571): the armed stall needle (fault-inject.mjs stallNeedle)
		stallResumes: new Map(), // and the resolvers of the statements that stalled, by needle
		sqlFailCron: false, // bd1201 (#1581): the armed failure outlives its request, for the next cron leg (fault-inject.mjs sqlFailSticky)
		endFailOn: false, // bd1201 (#1576): this request's frame close fails (fault-inject.mjs endFailNow)
		killMsg: null, // bd1201 (#1580): this attempt is killed after PHP answers, before its frame closes, with this platform text (killNow)
		faultHeld: [], // the memory the kill holds, so nothing can be collected before the platform resets
	};
}
// #1169: the lean bridge's connect counts ({ n, ms }), or null on a bridge without them.
export function dbConnStats(dbHandler) {
	return dbHandler && typeof dbHandler.connStats === 'function' ? dbHandler.connStats() : null;
}
export function shapeTableNames(dbState) {
	if (dbState.shapeTables) return dbState.shapeTables;
	if (!dbState.sqlDb) return null;
	try {
		const m = new Map();
		for (const r of dbState.sqlDb.exec("SELECT name FROM sqlite_master WHERE type = 'table'").raw()) if (typeof r[0] === 'string') m.set(r[0].toLowerCase(), r[0]);
		if (m.size) dbState.shapeTables = m;
	} catch { /* no names: a shape is VERB ? */ }
	return dbState.shapeTables;
}
export function countTable(sql, stats) { const t = dbTableOf(sql); stats.dbTables[t] = (stats.dbTables[t] || 0) + 1; }
// Spike: time N sequential D1 statements from where this code runs.
export async function d1ping(req, env, url, ctx, dbHandler, withPhp) {
	// #1087: on approach A the reads run under the PHP lock, on a connection of their own (withPhp's withDbRun).
	return dbHandler ? withPhp(() => d1pingRun(req, env, url, ctx, dbHandler)) : d1pingRun(req, env, url, ctx, dbHandler);
}
export async function d1pingRun(req, env, url, ctx, dbHandler) {
	const n = Math.min(50, Number(url.searchParams.get('n') || 20));
	const ms = [];
	// Approach A: the same 20 reads through Hyperdrive (the first one opens the connection).
	const db = runBound(dbHandler); // #1359: none is sent after this run was ended
	let connectMs = null;
	for (let i = 0; i < n; i++) {
		const t = Date.now();
		if (dbHandler) {
			const r = await db.query(env, { mysql: "SELECT option_value FROM wp_options WHERE option_name = 'siteurl'" });
			if (!r.ok) return Response.json({ error: r.error }, { status: 500 });
		} else await env.DB.prepare('SELECT option_value FROM wp_options WHERE option_name = ?').bind('siteurl').first();
		if (i === 0 && dbHandler) connectMs = Date.now() - t;
		else ms.push(Date.now() - t);
	}
	const n2 = ms.length;
	ms.sort((a, b) => a - b);
	return Response.json({ n: n2, first: connectMs, min: ms[0], median: ms[n2 >> 1], max: ms[n2 - 1], colo: req.cf && req.cf.colo });
}
export function dropOptionsGroup(oc) {
	// #954: the options group holds alloptions, which carries active_plugins. Drop the Map now.
	// L2 holds no options of this engine (ocL2Allowed, #3369), so there is nothing to drop there.
	for (const k of [...oc.objectCache.keys()]) if (ocGroupOf(k) === 'options') objectCacheDrop(k, oc);
}
export function undoFor(dbState, stats, oc, getEnv, env = getEnv()) {
	// frames is asked at each arm, from the env of the call or ENV: the first undo() of a deployed object is
	// the constructor's recovery, before any fetch has set ENV (pf352f, 2026-11-14: no frame ever armed).
	if (!dbState.undoLog) dbState.undoLog = createUndoLog({ stats, objectCacheDrop: (k) => objectCacheDrop(k, oc), log: (o) => console.log(JSON.stringify(o)), frames: () => !!((env || getEnv()) && (env || getEnv()).REQUEST_FRAMES === 'on'), undoFault: () => (dbState.undoFailOn ? UNDO_FAIL_MESSAGE : null), dropOptionsCache: () => dropOptionsGroup(oc), forgetRequestCache: () => ocReqForget(oc, getEnv) });
	return dbState.undoLog;
}
// pagefeather#5194: an undo that the keys refuse runs once more with them off, before any failure path of the log
// decides. attempt(retry) makes the call of the log. The answer is that call's, or a promise of it when it ran again:
// null when the run ended in the wait, and then nothing ran.
export function undoOnceMore(db, storage, attempt) {
	const out = attempt(typeof storage?.sync === 'function');
	return out === UNDO_REFUSED ? undoKeysOff(db, storage, attempt) : out;
}
async function undoKeysOff(db, storage, attempt) {
	const ends = endedRuns.get(storage);
	let off = false;
	try {
		await storage.sync(); // SQLite ignores the PRAGMA while a write is not yet committed
		if (endedRuns.get(storage) !== ends) return null;
		if (!keysOff.has(storage)) {
			keysOff.add(storage);
			off = true;
			db.exec('PRAGMA foreign_keys = OFF');
		}
	} catch (e) {
		console.error(JSON.stringify({ m: 'txn', keysNotOff: String((e && e.message) || e).slice(0, 200) }));
		if (endedRuns.get(storage) !== ends) return null; // a sync that rejects ends the run too
	}
	let out;
	try {
		out = attempt(false); // the last try: a failure takes the path it has always had
	} finally {
		if (off && !(await foreignKeysOn(db, storage))) throw new Error(FOREIGN_KEYS_RESET_TEXT);
	}
	return out;
}
export function txnOp(db, storage, op, undo) {
	return undoOnceMore(db, storage, (retry) => undo().txnOp(db, storage, op, retry));
}
export async function txnRecover(db, storage, undo, deleteFrameR2) {
	try {
		const log = undo();
		// #5194: the recovery replays with foreign keys off where it can, so that no action runs at all.
		const off = replayMeetsKeys(db, storage, log) && (await keysOffForRecovery(db, storage, log));
		if (off === null) return null; // the run ended in that wait: the next one recovers
		let r;
		let keysAreOff = off;
		try {
			try {
				r = log.recover(db, storage);
			} catch (e) {
				// #5194: the keys stayed on, for a table whose actions they alone put back, and they refused both tries of the
				// replay. A site that opens is worth more than the action rows of that table: keys off, last.
				if (keysAreOff || typeof storage?.sync !== 'function' || !REFUSED_BY_KEY.test(String((e && e.message) || e))) throw e;
				const last = await keysOffForRecovery(db, storage, log);
				if (last === null) return null;
				if (!last) throw e;
				keysAreOff = true;
				console.log(JSON.stringify({ m: 'replay-keys-off', error: String((e && e.message) || e).slice(0, 160) }));
				r = log.recover(db, storage);
			}
		} finally {
			if (keysAreOff) await foreignKeysOn(db, storage);
		}
		// #4997: in the PhpRuntime constructor dbState has no database yet, so the label is set on this one.
		if (r && r.r2 && r.r2.length && (await deleteFrameR2(r.req, r.r2))) undo().r2Deleted(db, r.req); // #1039: the dead request's files go with its rows
		return r;
	} catch (e) {
		console.error(JSON.stringify({ m: 'txn', recoverFailed: String((e && e.message) || e).slice(0, 200) }));
		return null;
	}
}
// bd1201 (#1576): the same close, but its failure is RETURNED. The request that answered 2xx cannot keep a frame it failed to
// close: the next isolate's recover() undoes it. txnEnd (below) stays for the request finally, after the answer is decided.
// #5194: a close whose undo the keys refused answers a promise of the same; the caller waits for it only then.
export function txnEndStrict(db, storage, undo, fault) {
	const failed = (e) => {
		const msg = String((e && e.message) || e).slice(0, 200);
		console.error(JSON.stringify({ m: 'txn', endFailed: msg }));
		undo().closeFailed(e); // #3990: the object can live on, so the next request recovers first
		return msg;
	};
	try {
		if (fault.endFailOn) throw new Error(END_FAIL_MESSAGE);
		const ran = undoOnceMore(db, storage, (retry) => undo().end(db, storage, retry));
		return ran?.then ? ran.then(() => null, failed) : null;
	} catch (e) {
		return failed(e);
	}
}
// After a PHP run: a PHP transaction still open is rolled back (MySQL on connection close), and a frame is
// KEPT. A run that saw an isolate reset cannot write any more: the frame stays open in storage, and the
// next isolate rolls it back (that is the point), so a failure here is logged, never thrown.
export function txnEnd(db, storage, undo, fault) {
	const failed = (e) => {
		console.error(JSON.stringify({ m: 'txn', endFailed: String((e && e.message) || e).slice(0, 200) }));
		undo().closeFailed(e); // #3990
	};
	try {
		if (fault.endFailOn) throw new Error(END_FAIL_MESSAGE); // bd1201 (#1576): the seam, the frame stays open
		const ran = undoOnceMore(db, storage, (retry) => undo().end(db, storage, retry));
		if (ran?.then) return ran.then(() => {}, failed);
	} catch (e) {
		failed(e);
	}
}
// Spike: time N statements on the object's SQLite (db=object) or on D1 (db=d1),
// from inside the object. A Worker's clock does not move during CPU work, so on
// Cloudflare the object numbers may read 0: read CPU time in wrangler tail.
export async function dbping(env, url, sql) {
	const db = url.searchParams.get('db') || (sql ? 'object' : 'd1');
	const n = Math.min(5000, Number(url.searchParams.get('n') || 20));
	const q = "SELECT option_value FROM wp_options WHERE option_name = 'siteurl'";
	const t0 = Date.now();
	if (db === 'object') {
		if (!sql) return new Response('DB_IN_DO is off', { status: 409 });
		for (let i = 0; i < n; i++) sql.exec(q).toArray();
	} else {
		if (!env.DB) return new Response('no DB binding', { status: 409 });
		for (let i = 0; i < n; i++) await env.DB.prepare(q).first();
	}
	const ms = Date.now() - t0;
	return Response.json({ db, n, totalMs: ms, perStatementMs: ms / n, databaseBytes: sql ? sql.databaseSize : null });
}
// PHP in a Durable Object (issue #28). The design is from HostlessWP
// (github.com/hostlesswp/hostlesswp, GPL-2.0-or-later, runtime/src/index.js,
// PhpRuntime and render()). On Workers Free a Worker request stops at about 2 s
// of CPU, less than a cold WordPress start. A Durable Object request may use
// 30 s. With PHP_IN_DO=on the Worker keeps static assets, R2 uploads and the
// page cache, and sends every request that needs PHP to this object. The object
// runs the same code as the Worker (handle, withPhp, handleMessage), with its
// own bindings (DB, MEDIA, IMAGES) from the same wrangler env.
// One statement on the object's SQLite, in the reply form of the D1 path
// (handleMessage). exec() is synchronous and returns a cursor. Differences from
// D1 handled here:
// - changes and last_row_id: D1 returns them in meta. Here they come from
//   changes() and last_insert_rowid(), read in the same synchronous turn.
//   total_changes() before and after tells if this statement changed rows, so
//   a statement that changes nothing reports 0, as D1 does.
// - A BLOB comes back as an ArrayBuffer; it goes to PHP as {"$b": base64}, and
//   {"$b"} parameters are bound as bytes, as on the D1 path.
// - Booleans are bound as 1 and 0.
// BEGIN, COMMIT and SAVEPOINT never reach here: d1-pdo.php answers them in PHP,
// as for D1 (sql.exec() refuses them).
// The driver often inlines values. Only tokenize statements containing a
// candidate name. SQLite also accepts single quotes in table-name slots.
export function namesRecoveryTable(sql) {
	if (!/_wp_(?:undo|frame|plugin_hold|replica_dirty|replica_watch_)/i.test(sql)) return false;
	// The pinned driver's version upgrade reconstructs its information
	// schema from exactly these read-only catalog requests.
	if (/^PRAGMA (?:table_xinfo|index_list|index_info)\(`[a-z0-9_]+`\)$/i.test(sql)) return false;
	const reserved = /^_wp_(?:undo|frame|plugin_hold$|replica_dirty$|replica_watch_)/i;
	const from = [];
	let depth = 0, previous = '';
	for (let i = 0; i < sql.length;) {
		const c = sql[i++];
		if (/\s/.test(c)) continue;
		if (c === '-' && sql[i] === '-') {
			const end = sql.indexOf('\n', i + 1);
			if (end < 0) break;
			i = end + 1;
			continue;
		}
		if (c === '/' && sql[i] === '*') {
			const end = sql.indexOf('*/', i + 1);
			if (end < 0) break;
			i = end + 2;
			continue;
		}
		if (c === "'" || c === '"' || c === '`' || c === '[') {
			const close = c === '[' ? ']' : c;
			const start = i;
			while (i < sql.length) {
				if (sql[i] === close) {
					if (close === ']' || sql[i + 1] !== close) break;
					i++;
				}
				i++;
			}
			const identifier = c !== "'" || /^(?:TABLE|VIEW|TRIGGER|INDEX|EXISTS|FROM|JOIN|INTO|UPDATE|IGNORE|REPLACE|ROLLBACK|ABORT|FAIL|ON|REFERENCES|REINDEX|ANALYZE|TO|\.)$/.test(previous) ||
				(previous === ',' && from[depth]);
			if (identifier && reserved.test(sql.slice(start, i))) return true;
			i++;
			previous = 'quoted';
			continue;
		}
		if (c === '(') from[++depth] = false;
		if (c === ')' && depth) depth--;
		if (c === ';') from[depth] = false;
		if (!/[a-z0-9_$\u0080-\uffff]/i.test(c)) { previous = c; continue; }
		const start = i - 1;
		while (i < sql.length && /[a-z0-9_$\u0080-\uffff]/i.test(sql[i])) i++;
		previous = sql.slice(start, i).toUpperCase();
		if (reserved.test(previous)) return true;
		if (previous === 'FROM') from[depth] = true;
		if (/^(?:WHERE|GROUP|ORDER|LIMIT|UNION|EXCEPT|INTERSECT|RETURNING|SET)$/.test(previous)) from[depth] = false;
	}
	return false;
}

export function sqlStatement(db, m, dbState, fault, stats, noteFailure) {
	const t = Date.now();
	stats.calls++;
	try {
		// Only the engine issues SQL against its recovery journal. Check the
		// PHP statement before even a DDL commit point. Bound values are data.
		if (namesRecoveryTable(m.sql)) {
			throw new Error('reserved recovery table');
		}
		// #766: the injected statement failure (a measurement; fault-inject.mjs). It throws before the statement runs,
		// so nothing of it reaches the storage, and the catch below records it as the platform's reset would be.
		if (fault.sqlFailAt && String(m.sql).includes(fault.sqlFailAt)) {
			fault.sqlFailAt = null;
			console.log(JSON.stringify({ m: 'fault-inject', at: 'sql-fail', sql: String(m.sql).slice(0, 160) }));
			throw new Error(fault.sqlFailMsg);
		}
		const params = sqlParams(m.params);
		// #352: the statement runs through the undo log. The request frame opens with the first statement that
		// changes a row, in one storage transaction with it; a statement that changes nothing takes the open
		// back (a DDL is a commit point). The bound params go too, so a plugin status write can be held (#938).
		const run = () => sqlRun(db, m, params, dbState, stats);
		const { reply } = dbState.undoLog ? dbState.undoLog.statement(db, dbState.sqlStorage, m.sql, run, params) : run();
		// #730: the statement, and the frame's opening transaction with it, has returned. The request's INSERT into
		// wp_posts is the point to kill, so every injected kill is post-write. The kill is a memory reset by the platform.
		if (fault.faultPending && isFaultTarget(m.sql, reply)) {
			fault.faultPending = false;
			console.log(JSON.stringify({ m: 'fault-inject', at: 'after-insert', req: fault.faultReq }));
			const r = exhaustMemory({ held: fault.faultHeld });
			console.log(JSON.stringify({ m: 'fault-not-killed', ...r }));
		}
		stats.ms += Date.now() - t;
		stats.log.push(acknowledgedLine(m.sql));
		return reply;
	} catch (e) {
		stats.ms += Date.now() - t;
		const error = String((e && e.message) || e);
		noteFailure({ sql: m.sql.slice(0, 400), error, src: 'storage' }); // bd1201 (#1578): src storage: an unclassed text fails closed
		stats.log.push('ERR ' + m.sql.slice(0, 160).replace(/\s+/g, ' ') + ' => ' + error.slice(0, 120));
		return { ok: false, error };
	}
}
// #4863: a table rebuild, CREATE TABLE, DROP TABLE or index change of the driver comes as ONE list
// (php/patch-rebuild-list.py marks it) and runs in one transaction, so no stop or refusal between two statements leaves
// the site without the table. The undo log sees the list as it sees its first DDL statement: a commit point, or 'kept'.
const resets = new WeakMap(); // ctx.storage -> the reset of its object
export function resettable(storage, reset) { resets.set(storage, reset); }
// Set from before PRAGMA foreign_keys = OFF until ON is read back. By storage, so a new object is never marked.
const keysOff = new WeakSet();
// #5194: how many runs were ended, by storage, so that a run that waited can tell that it is one of them.
const endedRuns = new WeakMap();
function resetObject(storage) {
	console.error(JSON.stringify({ m: 'sql-list', reset: FOREIGN_KEYS_RESET_TEXT }));
	const reset = resets.get(storage);
	if (reset) reset(FOREIGN_KEYS_RESET_TEXT);
}
/** True when a table rebuild has foreign keys off now: the object is reset, and the caller must not let another run start. */
export function resetIfForeignKeysOff(storage) {
	endedRuns.set(storage, (endedRuns.get(storage) || 0) + 1);
	if (!keysOff.has(storage)) return false;
	resetObject(storage);
	return true;
}
const foreignKeys = (db) => [...db.exec('PRAGMA foreign_keys').raw()][0][0];
// The broken foreign keys of the table and of the tables that point to it, counted per key, not per row: a rebuild can
// change rowids and the case of a name. A child that SQLite cannot check (its key no longer matches the parent) is in
// `unchecked`. A database with no foreign key pays one read of sqlite_master.
function violations(db, table) {
	const rows = (sql) => [...db.exec(sql).raw()];
	const keys = new Map(); // child, its columns with the parent's, parent -> { child, n broken rows }
	const unchecked = new Set();
	for (const [name] of rows("SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE '%REFERENCES%'")) {
		const child = String(name).toLowerCase();
		const list = rows(`PRAGMA foreign_key_list(${quoteId(name)})`); // id, seq, parent, from
		if (child !== table && !list.some((r) => String(r[2]).toLowerCase() === table)) continue;
		let broken;
		try {
			broken = rows(`PRAGMA foreign_key_check(${quoteId(name)})`); // table, rowid, parent, key id
		} catch {
			unchecked.add(child);
			continue;
		}
		for (const [, , parent, id] of broken) {
			const columns = list.filter((r) => r[0] === id).map((r) => [String(r[3]).toLowerCase(), String(r[4]).toLowerCase()]); // from, to
			const key = JSON.stringify([child, columns, String(parent).toLowerCase()]);
			if (!keys.has(key)) keys.set(key, { child, n: 0 });
			keys.get(key).n++;
		}
	}
	return { keys, unchecked };
}
// More broken rows than before the list, or a child that could be checked and no longer can.
function broke(before, after) {
	if ([...after.unchecked].some((child) => !before.unchecked.has(child))) return true;
	return [...after.keys].some(([key, k]) => !before.unchecked.has(k.child) && k.n > (before.keys.get(key)?.n || 0));
}
// The rebuild turned foreign keys off. SQLite ignores the PRAGMA inside an open transaction, so wait first. With them
// still off, later writes would skip their cascades: reset the object. A sync() that fails leaves the outcome of the
// rebuild unknown, so that resets the object too: the reply must never say ok.
async function foreignKeysOn(db, storage) {
	try {
		await storage.sync();
		db.exec('PRAGMA foreign_keys = ON');
		if (foreignKeys(db) === 1) {
			keysOff.delete(storage);
			return true;
		}
	} catch (e) {
		console.error(JSON.stringify({ m: 'sql-list', onFailed: String((e && e.message) || e).slice(0, 200) }));
	}
	resetObject(storage);
	return false;
}
// #5194: a recovery is due, its log is open, and the database has a foreign key, with an action or without: with the keys
// on, SQLite refuses even the DELETE of a child row whose parent table is missing, and the site would stay closed. No log
// table: no.
function replayMeetsKeys(db, storage, log) {
	if (typeof storage?.sync !== 'function' || !log.recoveryPending?.()) return false;
	try {
		if ([...db.exec('SELECT active FROM _wp_undo_state WHERE id = 1').raw()][0]?.[0] !== 1) return false;
		// A child without a rowid gets its rows back only from an action, so keys off would leave them wrong.
		return hasForeignKeys(db) && !log.unreachable?.(db);
	} catch {
		return false; // recover() reads it again, and reports what is wrong
	}
}
// True when foreign keys are off now, and were on before. False: they stay on, and the replay repairs the actions.
// Null: this run ended while it waited, and it must not go on.
async function keysOffForRecovery(db, storage, log) {
	const ends = endedRuns.get(storage);
	try {
		await storage.sync(); // SQLite ignores the PRAGMA while a write is not yet committed
		if (endedRuns.get(storage) !== ends) return null;
		if (!log.recoveryPending() || keysOff.has(storage) || foreignKeys(db) !== 1) return false;
		keysOff.add(storage);
		db.exec('PRAGMA foreign_keys = OFF');
		if (foreignKeys(db) === 0) return true;
	} catch (e) {
		console.error(JSON.stringify({ m: 'txn', keysNotOff: String((e && e.message) || e).slice(0, 200) }));
		if (endedRuns.get(storage) !== ends) return null; // a sync that rejects ends the run too
	}
	if (keysOff.has(storage)) await foreignKeysOn(db, storage);
	return false;
}
// pagefeather#5194: SET FOREIGN_KEY_CHECKS = 0 lives in PHP, and a message of it says so (keysOff). The connection of the
// object never keeps it: the keys are off for one statement or list only, and only where a foreign key can be met.
const hasForeignKeys = (db) => [...db.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND sql LIKE '%REFERENCES%' LIMIT 1").raw()].length > 0;
const SPACE = String.raw`(?:\s|--[^\n]*\n|/\*[\s\S]*?\*/)`;
const NAME = '(`(?:[^`]|``)+`|"(?:[^"]|"")+"|\\[[^\\]]+\\]|[^\\s(;]+)';
const WRITES = new RegExp(`^${SPACE}*(?:INSERT(?:\\s+OR\\s+(\\w+))?\\s+INTO|REPLACE\\s+INTO|UPDATE(?:\\s+OR\\s+\\w+)?|DELETE\\s+FROM|DROP\\s+TABLE(?:\\s+IF\\s+EXISTS)?)\\s+(?:(?:\`main\`|"main"|main)\\s*\\.\\s*)?${NAME}`, 'i');
// A write that the setting can change: its table (null when the text does not say it), and whether it is an INSERT
// with no action to run, which may run with the keys on first. Null: any other statement.
function writeOf(sql) {
	const found = WRITES.exec(sql);
	if (!found) return /^\s*WITH\b/i.test(sql) && /\b(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql) ? { table: null, insert: false } : null;
	const name = found[2];
	const table = /^[`"[]/.test(name) ? name.slice(1, -1).replaceAll(name[0] + name[0], name[0]) : name;
	const insert = /^[^A-Za-z]*INSERT/i.test(found[0].replace(new RegExp(SPACE, 'g'), ' '))
		&& (!found[1] || /^(IGNORE|ABORT)$/i.test(found[1])) && !/\bON\s+CONFLICT\b[\s\S]*\bDO\s+UPDATE\b/i.test(sql);
	return { table: table.toLowerCase(), insert };
}
// A trigger of the site can write anywhere. Those of the undo log write only its own table.
const siteTrigger = (db, table) => [...db.exec("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND lower(tbl_name) = ? AND name NOT LIKE '\\_wp\\_undo\\_%' ESCAPE '\\' AND name NOT LIKE '\\_wp\\_replica\\_watch\\_%' ESCAPE '\\' LIMIT 1", table).raw()].length > 0;
// The table has a foreign key, or one points to it.
function inForeignKey(db, table) {
	for (const [child] of [...db.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE '%REFERENCES%'").raw()]) {
		const parents = [...db.exec(`PRAGMA foreign_key_list(${quoteId(child)})`).raw()].map((r) => String(r[2]).toLowerCase());
		if (parents.length && (String(child).toLowerCase() === table || parents.includes(table))) return true;
	}
	return false;
}
// run() with the keys off, and on again after it. Null: the run ended before, and nothing ran. SQLite ignores the PRAGMA
// inside an open transaction, so wait first (#5149).
async function withKeysOff(db, storage, ended, progress, run, failed, notOff) {
	try {
		await storage.sync(); // ends the implicit transaction of this turn's earlier writes
	} catch (e) {
		return failed(e);
	}
	if (ended()) return null;
	let reply;
	keysOff.add(storage);
	try {
		db.exec('PRAGMA foreign_keys = OFF');
		reply = foreignKeys(db) !== 0 ? failed(notOff) : run();
	} catch (e) {
		reply = failed(e);
	}
	progress(); // it ran without one message from PHP: the second sync() must not count as a stall
	return (await foreignKeysOn(db, storage)) ? reply : failed(FOREIGN_KEYS_RESET_TEXT);
}
// A first try that the keys refused: the row that the setting lets in, a parent table that is not there yet, or a parent
// column that has no unique key yet.
/**
 * One statement of a session with FOREIGN_KEY_CHECKS = 0. The reply, or null when the run ended before it ran.
 * UPDATE, DELETE, REPLACE and DROP TABLE of a table with a foreign key run with the keys off: with them on, an action
 * would change other rows. A plain INSERT runs as always first, and again with the keys off only when a key refuses it.
 */
export async function sqlChecksOff(db, m, dbState, fault, stats, noteFailure, ended, progress = () => {}) {
	const storage = dbState.sqlStorage;
	const run = () => sqlStatement(db, m, dbState, fault, stats, noteFailure);
	const failed = (e) => {
		const error = String((e && e.message) || e);
		noteFailure({ sql: m.sql.slice(0, 400), error, src: 'storage' });
		stats.log.push('ERR ' + m.sql.slice(0, 160).replace(/\s+/g, ' ') + ' => ' + error.slice(0, 120));
		return { ok: false, error };
	};
	if (keysOff.has(storage)) return failed('another statement has foreign keys off, so this one did not run');
	let write;
	try {
		write = writeOf(String(m.sql));
		if (!write) return run();
		if (write.insert && !siteTrigger(db, write.table)) {
			// What the first try says is kept back: a refusal of the key is not a failed statement.
			const notes = [];
			const first = { calls: 0, ms: 0, log: [], rowsRead: 0, rowsWritten: 0 };
			const reply = sqlStatement(db, m, dbState, fault, first, (note) => notes.push(note));
			if (reply.ok || !REFUSED_BY_KEY.test(reply.error)) {
				for (const k of ['calls', 'ms', 'rowsRead', 'rowsWritten']) stats[k] += first[k];
				stats.log.push(...first.log);
				notes.forEach(noteFailure);
				return reply;
			}
		} else if (!hasForeignKeys(db) || (write.table !== null && !siteTrigger(db, write.table) && !inForeignKey(db, write.table))) {
			return run();
		}
		if (foreignKeys(db) !== 1) return run();
	} catch (e) {
		return failed(e);
	}
	return withKeysOff(db, storage, ended, progress, run, failed, 'foreign keys could not be turned off, so the statement did not run');
}
/**
 * The reply, or null when the run ended before the list: then nothing of the table changed. progress() tells the PHP lock
 * that the run is at work.
 */
export async function sqlList(db, m, dbState, fault, stats, noteFailure, ended, progress = () => {}) {
	const list = Array.isArray(m.list) ? m.list : [];
	if (!list.length || list.some((s) => !s || typeof s.sql !== 'string')) return { ok: false, error: 'a statement list is not valid' };
	const storage = dbState.sqlStorage;
	const first = list.find((s) => isDdl(s.sql)) || list[0];
	const failed = (s, e) => {
		const error = String((e && e.message) || e);
		noteFailure({ sql: s.sql.slice(0, 400), error, src: 'storage' });
		stats.log.push('ERR ' + s.sql.slice(0, 160).replace(/\s+/g, ' ') + ' => ' + error.slice(0, 120));
		return { ok: false, error, at: list.indexOf(s) };
	};
	// It would read foreign_keys = 0 as the setting of the site, and skip the check.
	if (keysOff.has(storage)) return failed(first, 'another table rebuild has foreign keys off, so this list did not run');
	// #4863: with the mark of txn 'ddl', the frame commits inside the transaction of the list. Without it (WP-CLI, an
	// operator run), the commit point is before the list, and PHP puts the catalog back.
	const frame = dbState.undoLog;
	const marked = !!(frame && frame.ddlPending());
	// A rebuild list with no DDL is the TRUNCATE of #5242. A list that is no rebuild and has no DDL puts the catalog back
	// after a refused change: it must not be undone, so it keeps no frame open.
	const rowWrites = !!m.rebuild && !list.some((s) => isDdl(s.sql));
	try {
		if (marked) frame.listCheck();
		// statement() closes again a frame whose statement wrote nothing. The rows of a row write list come after it, so
		// the TRUNCATE list reports a write: the frame stays open and the undo log has each row. Every other list reports none.
		else if (frame) frame.statement(db, storage, first.sql, () => (rowWrites ? { rowsWritten: 1 } : null));
	} catch (e) {
		return failed(first, e);
	}
	const table = String(m.table || '').toLowerCase();
	const plain = { ...dbState, undoLog: null };
	const run = (check) => {
		let refused = null;
		let committed = null;
		try {
			storage.transactionSync(() => {
				const before = check ? violations(db, table) : null;
				for (let at = 0; at < list.length; at++) {
					const r = sqlStatement(db, list[at], plain, fault, stats, noteFailure);
					if (r.ok) continue;
					refused = { ok: false, error: r.error, at };
					throw new Error(r.error);
				}
				if (check && broke(before, violations(db, table))) {
					refused = failed(first, 'FOREIGN KEY constraint failed');
					throw new Error(refused.error);
				}
				frame?.listEnd?.(db);
				if (marked) committed = frame.ddlCommit(db); // last: only a list that ran commits the frame
			});
		} catch (e) {
			return refused || failed(first, e);
		}
		if (committed) committed();
		return { ok: true };
	};
	const send = async () => {
		try {
			// A plain DROP TABLE of a parent keeps foreign keys on, as MySQL refuses it, unless the session has them off.
			const off = !!m.keysOff && hasForeignKeys(db);
			if ((!m.rebuild && !off) || foreignKeys(db) !== 1) return run(false);
		} catch (e) {
			return failed(first, e);
		}
		const refusal = 'foreign keys could not be turned off, so the table was not rebuilt';
		// For a TRUNCATE, PHP answers this refusal itself (a plain DELETE, or error 1701): it is no failure of the request.
		const refused = (e) => (rowWrites && e === refusal ? { ok: false, error: e } : failed(first, e));
		// With the checks off, MySQL does not check the rows of the new table.
		return withKeysOff(db, storage, ended, progress, () => run(!m.keysOff), refused, refusal);
	};
	const reply = await send();
	// A list that ran has ended the mark. PHP must not write the catalog again when the undo restored it.
	// The mark of a nested list is that of the unfinished change around it: PHP puts the nested catalog rows back itself.
	if (marked && !m.nested && reply && !reply.ok && frame.ddlUndo(db, storage)) reply.catalogUndone = true;
	return reply;
}
// One statement and its reply; rowsWritten is what the storage counted, for the undo log's no-op check.
export function sqlRun(db, m, params, dbState, stats) {
	const kind = statementKind(m.sql);
	let reply;
	let rowsWritten = 0;
	if (kind.rows) {
		const cur = db.exec(m.sql, ...params);
		const rows = [...cur.raw()];
		// Billed units (Durable Objects pricing): rows read and written.
		stats.rowsRead += cur.rowsRead;
		stats.rowsWritten += cur.rowsWritten;
		rowsWritten = cur.rowsWritten;
		if (dbState.undoLog) dbState.undoLog.afterStatement(db, m.sql, cur.rowsWritten);
		let blob = false;
		for (const row of rows) blob = sqlRow(row) || blob;
		reply = { ok: true, columns: cur.columnNames || [], rows, changes: 0, last_row_id: 0, blob };
	} else {
		let changes = 0;
		changes = sqlChanges(db, () => {
			const cur = db.exec(m.sql, ...params);
			cur.toArray();
			stats.rowsRead += cur.rowsRead;
			stats.rowsWritten += cur.rowsWritten;
			rowsWritten = cur.rowsWritten;
			if (dbState.undoLog) dbState.undoLog.afterStatement(db, m.sql, cur.rowsWritten);
		});
		const insert = changes > 0 && kind.insert;
		reply = { ok: true, columns: [], rows: [], changes, last_row_id: insert ? db.exec('SELECT last_insert_rowid()').raw().next().value[0] : 0 };
	}
	return { reply, rowsWritten };
}
// Move a site in or out (DB_IN_DO). The dump is JSON lines: {"sql"} for each
// table, then {"sql"} for each UNIQUE index, then {"sql","params"} for each row,
// then {"sql"} for each other index, trigger and view, then {"end":true,"rows":N,"ints":"exact"}. A dump without the end line is
// incomplete. Tables of SQLite and of Cloudflare (sqlite_*, _cf_*) are left out.
// Source: the object's SQLite, or ?from=d1 for the DB binding (moving a B site
// from D1). It runs under the PHP lock, so no PHP request writes meanwhile.
const DUMP_PAGE = 500;
// #5084: JSON cannot carry a 64-bit integer (JavaScript rounds it) or an infinite REAL (it becomes null), so the
// integers, infinities and whole REALs of a row are SQL terms in its INSERT, and the end line says so (ints: "exact"). A REAL keeps a point
// or an exponent, so that it stays a REAL. 9e999 is too large for a double, and SQLite reads it as infinity.
// Older SQLite (3.42) reads some decimal literals one last place off. So a REAL that is not a whole number goes as a
// parameter. A whole REAL is a literal, or it would load as an integer. Above 2^53 an older SQLite reads some of those
// wrong too, so the literal there is a product of factors that are each exact. Above 1e30 it goes as a parameter, as
// before. Infinity has no JSON form and comes as text (see taggedColumn).
const asParam = (v) => !Number.isInteger(v) || Math.abs(v) > 1e30;
function realLiteral(v) {
	if (Object.is(v, -0)) return '-0.0'; // String(-0) is "0"
	if (Math.abs(v) <= 2 ** 53) return `${v}.0`;
	let m = v;
	let power = 0;
	for (; !Number.isSafeInteger(m); power++) m /= 2;
	const factors = [`${m}.0`];
	for (; power > 0; power -= 52) factors.push(`${2 ** Math.min(power, 52)}.0`);
	return `(${factors.join('*')})`;
}
// One result column for one table column: SQLite in a Durable Object allows 100 columns in a result. A text value
// comes with the tag t. An integer comes as text with the tag n, and so does an infinite REAL, which D1 gives as
// null. So a number in the result is always a finite REAL. A column is named here by a short alias: its name six
// times each, for 100 long names, passes the 100 KB limit of one statement (SQLITE_TOOBIG).
const taggedColumn = (id) => `CASE typeof(${id}) WHEN 'integer' THEN 'n'||${id} WHEN 'text' THEN 't'||${id} `
	+ `WHEN 'real' THEN CASE ${id} WHEN 9e999 THEN 'n9e999' WHEN -9e999 THEN 'n-9e999' ELSE ${id} END ELSE ${id} END`;
// The rows of one page. The CTE has one reference, so SQLite reads the table through it and does not copy it. Its
// name must not be the name of the table, which would make it refer to itself.
// With bytes, a TEXT value of those columns comes as a BLOB of its stored bytes (see readPage).
// stored is the columns that are read: '*', or a list without the generated columns (#5147).
function pageSelect(table, width, bytes, stored = '*') {
	const cte = table.toLowerCase() === '_pf_page' ? '_pf_rows' : '_pf_page';
	const alias = Array.from({ length: width }, (_, i) => `c${i}`);
	const column = (id, i) => (bytes?.has(i) ? `CASE typeof(${id}) WHEN 'text' THEN CAST(${id} AS BLOB) ELSE ${taggedColumn(id)} END` : taggedColumn(id));
	return `WITH ${cte}(${alias.join(',')}) AS (SELECT ${stored} FROM ${quoteId(table)}) SELECT ${alias.map(column).join(', ')} FROM ${cte} LIMIT ? OFFSET ?`;
}
// #5156: D1 and the Durable Object give a TEXT value that is not valid UTF-8 as a string with U+FFFD in place of the
// bad bytes, and CAST(x AS BLOB) gives the bytes as they are stored. A row with such a string is read a second time,
// with those columns as bytes, in groups of READ_AGAIN bytes at most: an object has 128 MB, so the page is not read
// twice. The second read is used only if each row of it agrees with the first: every other value is the same, and the
// bytes read as the same string. A value that has other bytes than its string is then sent as CAST(? AS TEXT). A
// U+FFFD that is stored as such stays a string.
const LOSSY = '\uFFFD';
export const READ_AGAIN = 1 << 20;
const UTF8 = new TextDecoder('utf-8', { ignoreBOM: true });
const UTF8_BYTES = new TextEncoder();
const bytesOf = (v) => (v instanceof ArrayBuffer ? new Uint8Array(v) : new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
const isBytes = (v) => v !== null && typeof v === 'object';
const sameBytes = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const sameCell = (a, b) => Object.is(a, b) || (isBytes(a) && isBytes(b) && sameBytes(bytesOf(a), bytesOf(b)));
const isLossy = (v) => typeof v === 'string' && v[0] === 't' && v.includes(LOSSY);
const sizeOf = (row) => row.reduce((n, v) => n + (typeof v === 'string' ? v.length : isBytes(v) ? v.byteLength : 8), 0);
// Puts { text: bytes } in place of each string of rows[from..] that does not say its bytes, if every row of `again`
// agrees. Returns null, or the column where the two reads do not agree; then no row is changed.
function takeStoredText(rows, from, again, columns) {
	const found = [];
	for (let r = 0; r < again.length; r++) {
		const row = rows[from + r];
		for (let i = 0; i < row.length; i++) {
			const first = row[i];
			const second = again[r][i];
			if (!columns.has(i) || typeof first !== 'string' || first[0] !== 't') {
				if (!sameCell(first, second)) return i;
				continue;
			}
			const text = first.slice(1);
			if (!isBytes(second) || UTF8.decode(bytesOf(second)) !== text) return i;
			if (!sameBytes(bytesOf(second), UTF8_BYTES.encode(text))) found.push([row, i, bytesOf(second)]);
		}
	}
	for (const [row, i, text] of found) row[i] = { text };
	return null;
}
// The next rows to read again, from a row with such a string: [from, end, columns]. It ends at such a row, too.
function nextGroup(rows, start, budget) {
	let from = start;
	while (from < rows.length && !rows[from].some(isLossy)) from++;
	if (from === rows.length) return null;
	const columns = new Set();
	let end = from;
	for (let r = from, size = 0; r < rows.length; r++) {
		size += sizeOf(rows[r]);
		if (r > from && size > budget) break;
		let lossy = false;
		rows[r].forEach((v, i) => { if (isLossy(v)) { columns.add(i); lossy = true; } });
		if (lossy) end = r + 1;
	}
	return [from, end, columns];
}
// Returns null, or { column, changed } for the first group that does not agree.
async function readStoredText(q, name, width, off, rows, budget, stored) {
	for (let group = nextGroup(rows, 0, budget); group; group = nextGroup(rows, group[1], budget)) {
		const [from, end, columns] = group;
		const window = [end - from, off + from];
		const again = (await q(pageSelect(name, width, columns, stored), window)).rows;
		const column = again.length === end - from ? takeStoredText(rows, from, again, columns) : columns.values().next().value;
		if (column === null) continue;
		// A write on D1 between the two reads does this too. Read once more as the first time, to tell which it was.
		const now = (await q(pageSelect(name, width, null, stored), window)).rows;
		const changed = now.length !== end - from || now.some((row, r) => row.some((v, i) => !sameCell(v, rows[from + r][i])));
		return { column, changed };
	}
	return null;
}
export async function readPage(q, name, columns, off, budget = READ_AGAIN, stored = '*') {
	for (let attempt = 0; ; attempt++) {
		const { rows } = await q(pageSelect(name, columns.length, null, stored), [DUMP_PAGE, off]);
		const bad = await readStoredText(q, name, columns.length, off, rows, budget, stored);
		if (!bad) return rows;
		// One more try, then stop: no value goes out changed.
		if (attempt) {
			throw new Error(`table ${name}, column ${columns[bad.column]}: ` + (bad.changed
				? 'its rows changed while the export read them; run the export again'
				: 'it holds a TEXT value that is not valid UTF-8, and its bytes could not be read'));
		}
	}
}
// A name or a definition with such bytes cannot go into an SQL statement as it is. The export stops.
async function checkSchemaText(q, sql, rows) {
	if (!rows.some((row) => row.some((v) => v.includes(LOSSY)))) return;
	const stored = await q(`SELECT CAST(type AS BLOB), CAST(name AS BLOB), CAST(sql AS BLOB), CAST(tbl_name AS BLOB) ${sql}`);
	const exact = (row, r) => row.every((v, i) => sameBytes(bytesOf(stored.rows[r][i]), UTF8_BYTES.encode(v)));
	const bad = stored.rows.length === rows.length ? rows.find((row, r) => !exact(row, r)) : rows[0];
	if (bad) throw new Error(`${bad[0]} ${bad[1]}: its name or its definition holds bytes that are not valid UTF-8; the export cannot keep them`);
}
export function dumpSource(env, from, dbState) {
	if (from === 'd1') {
		if (!env.DB) throw new Error('no DB binding');
		return async (sql, params = []) => {
			const [columns, ...rows] = await env.DB.prepare(sql).bind(...params).raw({ columnNames: true });
			for (const row of rows)
				for (let i = 0; i < row.length; i++) {
					const v = row[i];
					if (v !== null && typeof v === 'object') row[i] = v instanceof ArrayBuffer ? v : ArrayBuffer.isView(v) ? v : Uint8Array.from(v).buffer;
				}
			return { columns: columns || [], rows };
		};
	}
	return async (sql, params = []) => {
		const cur = dbState.sqlDb.exec(sql, ...params);
		const rows = [...cur.raw()];
		return { columns: cur.columnNames, rows };
	};
}
export async function dumpTo(writer, env, from, dbState, progress = () => true, withCounts = false) {
	const enc = new TextEncoder();
	const line = async (o) => {
		if (!progress()) throw new Error('dump interrupted');
		await writer.write(enc.encode(JSON.stringify(o) + '\n'));
		if (!progress()) throw new Error('dump interrupted');
	};
	try {
		const source = dumpSource(env, from, dbState);
		const q = (...args) => {
			if (!progress()) throw new Error('dump interrupted');
			return source(...args);
		};
		// The undo log of real transactions (_wp_undo*: its tables and triggers) is not data:
		// the target makes its own on the first BEGIN (8l), so it is not in the dump.
		const schema = "FROM sqlite_master WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE '\\_wp\\_undo%' ESCAPE '\\' AND sql IS NOT NULL ORDER BY rowid";
		const master = await q(`SELECT type, name, sql, tbl_name ${schema}`);
		await checkSchemaText(q, schema, master.rows);
		// #4984, #5152: the request-frame tables and the table of `wrangler dev` (and anything on one) are not data either.
		const kept = master.rows.filter((r) => !isDumpSkipped(r[3]) && !isPlatformTable(r[3])
			&& !(r[0] === 'trigger' && isReplicaWatch(r[1])));
		const tables = kept.filter((r) => r[0] === 'table');
		for (const [, , sql] of tables) await line({ sql });
		// #5135: a foreign key can point at a UNIQUE index that is not the primary key. SQLite needs that index
		// before the first child row, or it refuses the row ("foreign key mismatch").
		const early = new Set(kept.filter((r) => r[0] === 'index' && /^CREATE\s+UNIQUE\s+INDEX\b/i.test(r[2])));
		for (const [, , sql] of early) await line({ sql });
		let total = 0;
		for (const [, name] of tables) {
			// The columns, also of an empty table. A generated column takes no value: the target computes it again, and
			// SQLite refuses it in an INSERT (#5147). hidden is the 7th field of table_xinfo.
			const info = (await q(`PRAGMA table_xinfo(${quoteId(name)})`)).rows;
			const columns = info.filter((c) => !Number(c[6])).map((c) => c[1]);
			const quoted = columns.map(quoteId);
			// '*' when no column is left out, so that SQLite reads such a table as before.
			const stored = columns.length === info.length ? '*' : quoted.join(', ');
			for (let off = 0; ; off += DUMP_PAGE) {
				const rows = await readPage(q, name, columns, off, READ_AGAIN, stored);
				for (const row of rows) {
					const params = [];
					const values = Array.from(row, (cell) => {
						if (typeof cell === 'number' && !asParam(cell)) return realLiteral(cell);
						if (cell && cell.text) { params.push(cell.text); return 'CAST(? AS TEXT)'; } // #5156
						if (typeof cell !== 'string') { params.push(cell); return '?'; } // NULL, BLOB or such a REAL
						if (cell[0] === 'n') return cell.slice(1);
						params.push(cell.slice(1));
						return '?';
					});
					sqlRow(params);
					await line({ sql: `INSERT INTO ${quoteId(name)} (${quoted.join(', ')}) VALUES (${values.join(', ')})`, params });
				}
				total += rows.length;
				if (rows.length < DUMP_PAGE) break;
			}
		}
		for (const [, , sql] of kept.filter((r) => r[0] !== 'table' && !early.has(r))) await line({ sql });
		// #4869: a COUNT of each table, asked for by the backup. It is made under the same lock as the rows above, so it
		// is of the same copy, and it is not a tally of the lines sent, so a short export does not agree with it.
		let counts;
		if (withCounts) {
			counts = Object.create(null);
			for (const [, name] of tables) counts[name] = Number((await q(`SELECT COUNT(*) FROM ${quoteId(name)}`)).rows[0][0]);
		}
		await line({ end: true, rows: total, counts, ints: 'exact' });
	} catch (e) {
		if (!progress()) return writer.abort(new Error('dump interrupted')).catch(() => {});
		await line({ error: String((e && e.message) || e) }).catch(() => {});
	}
	await writer.close().catch(() => {});
}
// Import a dump, or part of one, into the object's SQLite: all lines of one
// request in one transaction. A failing line rolls the request back.
// The object must hold no tables, unless replace is set: then every table,
// index, trigger and view (not sqlite_* or _cf_*) is dropped first, in the same
// transaction. Any PHP request to an empty object makes the engine create its own
// tables. So a first part without replace also takes a database that holds only
// those (engine-tables.mjs, #3807), and drops them in its transaction.
// append is for the second and later parts of one dump (dbmove.py): the tables
// of the first part exist, so the check and the drop are skipped. replace and
// append together are refused.
const USER_OBJECTS = `SELECT type, name, tbl_name FROM sqlite_master WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT IN (${PLATFORM_TABLES.map((n) => `'${n}'`).join(', ')}) AND sql IS NOT NULL`;
// #3807: a table of the engine, or an index or trigger ON one. A platform table (PLATFORM_TABLES) is never
// counted and never dropped; the undo log puts its own triggers on it.
const engineOwn = ([type, name, table]) => {
	if (type === 'table') return isEngineTable(name);
	if (type === 'view') return false;
	if (isEngineTable(table)) return true;
	return type === 'trigger' && isPlatformTable(table) && name.startsWith('_wp_undo_');
};
// The rows of each data table (#165): the answer of /_dbcounts and of the last import part.
export function tableCounts(db, names = [...db.exec("SELECT name FROM sqlite_master WHERE type = 'table'").raw()].map((r) => r[0])) {
	const rows = Object.create(null); // #4869: a table may be named __proto__
	for (const name of names) {
		if (name.startsWith('sqlite_') || name.startsWith('_cf_') || name.startsWith('_wp_undo') || isDumpSkipped(name) || isPlatformTable(name)) continue;
		rows[name] = Number(db.exec(`SELECT COUNT(*) FROM ${quoteId(name)}`).raw().next().value[0]);
	}
	return rows;
}

// The exact lines an older dumpTo wrote for a table it now leaves out. They are not run. Any other line that
// names a reserved table is refused.
const SKIPPED_NAME = `(?:${DUMP_SKIPPED_TABLES.join('|')})`;
const SKIPPED_CREATE = new RegExp(`^CREATE TABLE "?${SKIPPED_NAME}"? \\((?:[\\w ,]|\\([\\w ,]*\\))*\\)$`, 'i');
const SKIPPED_INSERT = new RegExp(`^INSERT INTO "${SKIPPED_NAME}" \\("\\w+"(?:, "\\w+")*\\) VALUES \\(\\?(?:, \\?)*\\)$`, 'i');
// The first reader research build exported its journal and watchers. Its fixed DDL is engine state, never site data.
const LEGACY_REPLICA_CREATE = /^CREATE TABLE _wp_replica_dirty\(slot INTEGER PRIMARY KEY, dirty INTEGER NOT NULL, rid INTEGER\)$/;
const LEGACY_REPLICA_WATCH = /^CREATE TRIGGER _wp_replica_watch_[0-9]+_(INSERT|UPDATE|DELETE) AFTER \1 ON /;

export function importInto(db, storage, text, replace, append, replicaState) {
	if (replace && append) throw new Error('replace=1 and append=1 together: replace is for the first part, append for the others');
	let n = 0;
	let end = null;
	let engineDropped = false;
	let rows = null;
	storage.transactionSync(() => {
		// A reader can install watchers between restore parts. Drop only our validated journal in this part's rollback boundary.
		if (append && db.exec("SELECT 1 FROM sqlite_master WHERE name = '_wp_replica_dirty' COLLATE NOCASE OR (type = 'trigger' AND name GLOB '_wp_replica_watch_*') LIMIT 1").toArray().length) discardReplicaJournal(db);
		let inserts = 0; // the INSERT lines of this part, the skipped ones too: the end line counts them
		const existing = append ? [] : [...db.exec(USER_OBJECTS).raw()];
		// #3807: only the engine's own objects (a visit made them) is an empty database for a first part.
		// They are dropped here, in the transaction of the part, so a part that fails leaves them.
		if (existing.length && !replace) {
			if (!existing.every(engineOwn)) throw new Error(existing.length + ' tables or indexes exist; import with replace=1 to drop them first');
			for (const [type, name] of existing) if (type === 'trigger') db.exec(`DROP TRIGGER IF EXISTS ${quoteId(name)}`);
			for (const [type, name] of existing) if (type === 'table') db.exec(`DROP TABLE IF EXISTS ${quoteId(name)}`);
			engineDropped = true;
		}
		if (replace) for (const [type, name] of existing) if (type === 'table' || type === 'view') db.exec(`DROP ${type.toUpperCase()} IF EXISTS ${quoteId(name)}`);
		for (const raw of text.split('\n')) {
			if (!raw.trim()) continue;
			const o = JSON.parse(raw);
			if (o.error) throw new Error('the dump has an error line: ' + o.error);
			if (o.end) {
				end = o;
				continue;
			}
			const sql = String(o.sql);
			if (SKIPPED_INSERT.test(sql)) { inserts++; continue; }
			if (SKIPPED_CREATE.test(sql)) continue;
			if (LEGACY_REPLICA_CREATE.test(sql) || LEGACY_REPLICA_WATCH.test(sql)) continue;
			// The same token check as PHP's SQL (bound values are data).
			if (namesRecoveryTable(sql)) throw new Error('the dump names a reserved table');
			db.exec(o.sql, ...sqlParams(o.params)).toArray();
			n++;
			if (/^\s*(?:INSERT|REPLACE)\b/i.test(sql)) inserts++;
		}
		// #4984: a first part opens the import and counts its INSERT lines in the mark, in this transaction. The end
		// line closes it only when its rows are that count, and the row counts are read before any request can write.
		// An append with no first part opens nothing and is not checked.
		const mark = quoteId(IMPORT_OPEN_TABLE);
		const opened = append && db.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", IMPORT_OPEN_TABLE).toArray().length > 0;
		const loaded = opened ? Number(db.exec(`SELECT loaded FROM ${mark}`).raw().next().value[0]) + inserts : inserts;
		if (end) {
			if ((opened || !append) && end.rows !== loaded) {
				throw new Error(`the end line does not have the number of rows that were loaded (${loaded}): the import stays open`);
			}
			db.exec(`DROP TABLE IF EXISTS ${mark}`);
			rows = tableCounts(db);
		} else if (opened) db.exec(`UPDATE ${mark} SET loaded = ?`, loaded);
		else if (!append) {
			db.exec(`CREATE TABLE ${mark} (loaded INTEGER NOT NULL)`);
			db.exec(`INSERT INTO ${mark} VALUES (?)`, loaded);
		}
	});
	// A failed part leaves the old image. A committed part cannot be served by a reader until it is rebuilt.
	if (replicaState) {
		replicaState.image = null;
		delete replicaState.oversizedAt;
	}
	return { ok: true, statements: n, end, ...(rows && { rows }), ...(engineDropped && { engineDropped }) };
}

// pagefeather#5196: an export holds the tables in sqlite_master order, so a child table can load before its parent (a
// rebuild moves the parent to the end), in another part, or with rows that have no parent at all. With foreign keys on,
// SQLite refuses that load, and a DROP of replace=1 cascades. An import copies the database as it is: keys off for one
// part, as for a table rebuild. The PRAGMA is ignored after a write of this turn, so sync() first. ended(): the lock ended
// this run while it waited, so a later run can be at work; then load nothing. progress() keeps the last sync() from
// counting as a stall.
export const IMPORT_RUN_ENDED = 'PF_IMPORT_RUN_ENDED'; // nothing was loaded: the same part can be sent again
export async function importKeysOff(db, storage, load, ended = () => false, progress = () => {}) {
	if (keysOff.has(storage)) throw new Error('a table rebuild has foreign keys off, so nothing was imported');
	await storage.sync();
	if (ended()) throw Object.assign(new Error('the run of this import ended, so nothing was imported'), { code: IMPORT_RUN_ENDED });
	let done;
	let failed = null;
	keysOff.add(storage);
	try {
		db.exec('PRAGMA foreign_keys = OFF');
		if (foreignKeys(db) !== 0) throw new Error('foreign keys could not be turned off, so nothing was imported');
		done = load();
	} catch (e) {
		failed = e;
	}
	progress();
	if (!(await foreignKeysOn(db, storage))) throw new Error(FOREIGN_KEYS_RESET_TEXT);
	if (failed) throw failed;
	return done;
}
