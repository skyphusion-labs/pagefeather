// Approach A database bridge on the lean MySQL client (mysql-lean.js) instead
// of mysql2. Drop-in for mysql-bridge.js: same exports (mysqlQuery / mysqlEnd /
// mysqlReset) and the same wire shape back to php/hyperdrive-db.php, so the PHP
// side and index.js cannot tell which client ran. mysql2 is never imported, so
// with ENGINE=a DB_CLIENT=lean it is absent from the bundle and from the
// isolate's JS heap (issue #218: reclaim the headroom the Woo write needs).
//
// Values come back as php/hyperdrive-db.php expects: a text column as a UTF-8
// string, a binary-charset column (63) as {"$b": base64}, NULL as null.
import { connect } from 'cloudflare:sockets';
import { mysqlTransport, connectDirect, directFailure, noteUnknownWrite } from './mysql-transport.mjs';
import { LeanMysql } from './mysql-lean.js';
import { Buffer } from 'node:buffer';

import { createConnector, boundedQuery, queryTimeoutMs, CAP_ERRNOS } from './connector.mjs';
import { isConnectionFault, mayHaveSaved, opensTransaction, retryableRead, retryVerdict, tempTableName, isCreateTemporaryTable, txnAfter, ownedAfter, commitFailure, serverAnswered, lostSession, UNANSWERED_ERROR, UNANSWERED_ERRNO, stillClean, isCommit, savesWhenAcknowledged, savesWhenFailed } from './mysql-fault.mjs';

// #1101: approach A's DEFAULT bridge (index-a-lean.js). One connection per PHP run (#1087), opened on first use. A rejected
// connect is retried once and never cached; the connect is bounded (3 s) and end() too (2 s, then destroy()), so a dead
// socket can neither poison a run's statements nor hang the post-response waitUntil (cf759hx, #1101).
const log = (o) => console.log(JSON.stringify(o));
const openLean = (env) => () => {
	const mode = mysqlTransport(env);
	if (!mode) throw directFailure();
	if (mode === 'direct') return connectDirect(env, LeanMysql, connect);
	return LeanMysql.connect({
		host: env.HYPERDRIVE.host,
		user: env.HYPERDRIVE.user,
		password: env.HYPERDRIVE.password,
		database: env.HYPERDRIVE.database,
		port: env.HYPERDRIVE.port,
	}, connect);
};
let ENV_FOR_CONNECT = null;
// #1169: the run connections' opens, counted for the perf line (dbConnN, dbConnMs: the first MySQL connect of a booted
// isolate hid inside its first statement's time).
const connCount = { n: 0, ms: 0 };
export function mysqlConnStats() {
	return { n: connCount.n, ms: connCount.ms };
}
const connector = createConnector(() => openLean(ENV_FOR_CONNECT)(), { log, onOpen: (ms) => { connCount.n++; connCount.ms += ms; } });
function connection(env) {
	ENV_FOR_CONNECT = env;
	return connector.get();
}

// #1178: this run's transaction state, and whether its connection died inside one (then nothing reconnects until the
// run ends: a later write on a new connection would land outside the lost transaction).
let inTx = false;
let manualCommit = false;
let lostInTx = false;
let clean = false; // #4879: the open transaction holds nothing that a COMMIT can save (stillClean)
let owned = false; // #5027: the open transaction is the drop-in's own (autocommit off)
// The PHP lock serialises these runs. Cron may run without a fetch context.
// Never open another direct socket in this run after a failed open or query.
let directFailed = false;
// #1179 review: the TEMPORARY tables this run created: a new connection does not have them, so their reads are not retried.
const tempTables = new Set();
let unknownTempTable = false;
const LOST_IN_TX = 'mysql: connection lost earlier in this run (in a transaction): not reconnected';

// The reply of one statement, in the shape php/hyperdrive-db.php expects (one function for the run's statements, the one-shot's
// and the boot prefetch's, so a prefetched answer has exactly the shape of a live one).
function replyOf(res) {
	if (res.kind === 'ok') return { ok: true, affected: res.affectedRows || 0, insert_id: res.insertId || 0 };
	const binary = res.columns.map((f) => f.characterSet === 63);
	const rows = res.rows.map((r) => r.map((v, i) => (v === null ? null : binary[i] ? { $b: Buffer.from(v).toString('base64') } : Buffer.from(v).toString('utf8'))));
	return { ok: true, columns: res.columns.map((f) => f.name), rows };
}

// #4323. WordPress handles missing tables and duplicate keys itself.
// Server shutdown, network, lost-session and capacity errors end the run.
function statementError(e) {
	if (!LeanMysql.isStatementError(e) || CAP_ERRNOS.has(e.errno) || lostSession.has(e.errno)) return null;
	return { ok: false, errno: e.errno, error: 'MYSQL_STATEMENT_ERROR (errno ' + e.errno + ')' };
}

// A refused connect can reach the run and one-shot bridges through the
// request guard. Report the underlying failure once, never the peer text.
const reported = new WeakSet();
function reportFailure(e) {
	const error = directFailure(e, 'query_failed');
	if (!reported.has(error)) {
		reported.add(error);
		log({ '@event': 'mysql-direct-failure', reason: error.reason, errno: error.errno });
	}
	return error;
}

// #1359: moves at every reset, so a statement knows that the run that sent it is over: it is then not sent, not retried,
// and it touches no state and no connection of the run that followed.
let generation = 0;
const RUN_OVER = 'mysql: this PHP run was ended';

async function runOnce(env, sql) {
	let c = null;
	const gen = generation;
	try {
		c = await connection(env);
		if (gen !== generation) {
			try { c.destroy?.(); } catch { /* already closed */ }
			return { ok: false, error: RUN_OVER, errno: 2013, statement: true, savedNothing: true };
		}
		const res = await boundedQuery(c.query(sql), queryTimeoutMs(env)); // #1359 (a)
		return replyOf(res);
	} catch (e) {
		// #4877: with a transaction open, a BEGIN that was sent commits it first, so "nothing was saved" is not certain.
		// The bridge knows one only from a BEGIN or SET autocommit that starts the statement (recordSessionState).
		const commits = Boolean(c && c.querySent !== false && (inTx || manualCommit) && opensTransaction(sql));
		// #4879: never handed to the writer, or the COMMIT of a transaction with nothing to save.
		const emptyCommit = clean && isCommit(sql);
		// #5064: no connection is said by a flag, not by the connect text: a text no list knows still fails the request.
		const nothing = { ...(c === null || c?.querySent === false || emptyCommit ? { savedNothing: true } : {}), ...(c === null ? { noConnection: true } : {}) };
		if (env.MYSQL_TRANSPORT === 'direct') {
			const statement = c && statementError(e);
			if (statement) {
				if (savesWhenFailed(sql)) noteUnknownWrite();
				return { ...statement, statement: true };
			}
			// #4877: a capacity errno is the server's own refusal, so nothing was saved.
			if (c && c.querySent !== false && !emptyCommit && !CAP_ERRNOS.has(e && e.errno) && (commits || mayHaveSaved(sql))) noteUnknownWrite();
			const err = reportFailure(e);
			return { ok: false, error: err.message, errno: err.errno, conn: c, ...nothing };
		}
		const error = String((e && e.message) || e);
		// #1810: unsent is true only on proof the query packet never reached writer.write(): no connection was made, or the
		// client says so (querySent === false). A client that does not report the flag is never taken as proof.
		const unsent = c === null || (c !== undefined && c.querySent === false);
		// #4879: a row of 16 MiB or more. The client cannot read on, so the connection goes. A read outside a transaction
		// fails the same way each time: it keeps its text. Anything else is a statement with no answer (below).
		const tooBig = Boolean(e && e.tooBig);
		if (tooBig && !inTx && !manualCommit && !mayHaveSaved(sql)) return { ok: false, error, conn: c, tooBig };
		// #4879: sent, and no answer, under a text no list knows. A partial send counts as sent.
		if (c && !unsent && !(e && e.timedOut) && !serverAnswered(e) && !isConnectionFault(error)) {
			return { ok: false, error: UNANSWERED_ERROR, errno: UNANSWERED_ERRNO, conn: c, unsent, unlisted: error, ...(commits ? { commits } : {}), ...nothing };
		}
		return { ok: false, error, errno: e && e.errno, conn: c, timedOut: !!(e && e.timedOut), ms: e && e.ms, unsent, ...(commits ? { commits } : {}), ...nothing };
	}
}

// #1178: a connection fault drops the dead connection (destroyed, never reused by the run's later statements). A plain
// read is then sent ONCE more on a new connection; a write is never retried blind; inside a transaction the run fails.
function dropDead(conn) {
	connector.reset();
	try {
		if (conn && typeof conn.destroy === 'function') conn.destroy();
	} catch {
		// already closed
	}
}

function recordSessionState(m) {
	const sql = m.mysql;
	owned = ownedAfter(owned, m);
	clean = stillClean(clean, sql, true);
	const next = txnAfter(sql, { open: inTx, manual: manualCommit });
	inTx = next.open;
	manualCommit = next.manual;
	const tmp = tempTableName(sql);
	if (tmp) tempTables.add(tmp);
	else if (isCreateTemporaryTable(sql)) unknownTempTable = true;
}

export async function mysqlQuery(env, m) {
	if (m.mysql_b64 !== undefined) return { ok: false, error: 'mysql_b64 is not supported: send binary string literals as hex literals', errno: 2000 };
	const sql = m.mysql;
	// #4879: not sent, so it saved nothing. A refused COMMIT still stands for the writes of the transaction.
	if (lostInTx) return { ok: false, error: LOST_IN_TX, errno: 2013, ...(clean || !isCommit(sql) ? { savedNothing: true } : {}) };
	if (!mysqlTransport(env)) return { ok: false, error: 'MYSQL_TRANSPORT_INVALID' };
	if (directFailed) return { ok: false, error: 'MYSQL_DIRECT_UNAVAILABLE' };
	const gen = generation;
	clean = stillClean(clean, sql, false);
	const first = await runOnce(env, sql);
	if (first.ok) {
		if (gen === generation) recordSessionState(m);
		// The guard of the direct transport answers a lost connection itself. It reads this to say "unknown".
		if (env.MYSQL_TRANSPORT === 'direct' && savesWhenAcknowledged(sql)) noteUnknownWrite();
		// #5027: a direct connection keeps the session, so the drop-in does not open a transaction for autocommit off.
		if (env.MYSQL_TRANSPORT === 'direct' && /autocommit/i.test(sql)) first.held = true;
		return first;
	}
	const { conn, timedOut, ms, unsent, statement, unlisted, tooBig, ...reply } = first;
	if (statement) return reply;
	if (gen !== generation) return reply; // #1359: an ended run's COMMIT stays of unknown result
	// #1359 (a): a query past the bound. Its connection is destroyed and never reused; the statement is never retried (it
	// could wait the bound again); inside a transaction the run fails, as for a lost connection.
	if (env.MYSQL_TRANSPORT === 'direct') {
		directFailed = true;
		if (conn) dropDead(conn);
		return reply;
	}
	if (timedOut) {
		dropDead(conn);
		log({ '@event': 'query-timeout', m: 'query-timeout', ms, inTx: Boolean(inTx || manualCommit), write: !retryableRead(sql, tempTables) });
		if (inTx || manualCommit) {
			lostInTx = true;
			inTx = false;
		}
		return reply;
	}
	if (tooBig) dropDead(conn);
	if (!isConnectionFault(reply.error)) return reply;
	dropDead(conn);
	if (inTx || manualCommit) {
		lostInTx = true;
		inTx = false;
		log({ '@event': 'db-connection-fault', m: 'db-connection-fault', action: 'lost-in-transaction', error: (unlisted ?? reply.error).slice(0, 120) });
		return reply;
	}
	// #4879: the socket's text is in this log line only. No statement is sent again for it that was not before.
	if (unlisted !== undefined) {
		log({ '@event': 'db-connection-fault', m: 'db-connection-fault', action: 'not-retried', reason: 'unlisted-error', error: unlisted.slice(0, 120) });
		return reply;
	}
	// #1810: fail closed. Sent again only when the client proves the packet never reached the writer (any statement), or
	// the statement is a pure read by the allow lists (mysql-fault.mjs retryVerdict). The reason is logged either way.
	let verdict;
	if (unknownTempTable) verdict = { ok: false, reason: 'unknown-temp-table' };
	else if (unsent) verdict = { ok: true, reason: 'unsent' };
	else verdict = retryVerdict(sql, tempTables);
	if (!verdict.ok) {
		log({ '@event': 'db-connection-fault', m: 'db-connection-fault', action: 'not-retried', reason: verdict.reason, error: reply.error.slice(0, 120) });
		return reply;
	}
	const second = await runOnce(env, sql);
	if (second.ok && gen === generation) recordSessionState(m);
	const { conn: conn2, unsent: _unsent2, unlisted: unlisted2, tooBig: tooBig2, ...reply2 } = second;
	if (gen === generation && !reply2.ok && (tooBig2 || isConnectionFault(reply2.error))) dropDead(conn2);
	log({ '@event': 'db-connection-fault', m: 'db-connection-fault', action: 'retried', reason: verdict.reason, ok: reply2.ok, error: reply.error.slice(0, 120), ...(reply2.ok ? {} : { retryError: String(unlisted2 ?? reply2.error).slice(0, 120) }) });
	return reply2;
}

/**
 * #5027: the PHP run is over. COMMIT the drop-in's own transaction, or after a fatal error ROLLBACK it. null: there was
 * none, or it committed; {rolledBack}; or commitFailure() for the request to answer.
 */
export async function mysqlSettle(fatal) {
	if (!owned) return null;
	owned = false;
	const reply = await mysqlQuery(ENV_FOR_CONNECT, { mysql: fatal ? 'ROLLBACK' : 'COMMIT' });
	manualCommit = false; // the run's autocommit setting ends with it
	if (fatal) return { rolledBack: true };
	if (reply.ok) return null;
	const failure = commitFailure(reply);
	log({ '@event': 'db-commit-failed', m: 'db-commit-failed', errno: failure.errno, unknown: failure.unknown, error: failure.error.slice(0, 120) });
	return failure;
}

// One query on its OWN connection, opened and closed here (#296 step 1: the gateway reads the page
// version before it calls the cached Pages entrypoint, and must share no connection with it). The
// same reply shape as mysqlQuery.
export async function mysqlOneShot(env, sql) {
	// #1101: its own connector, so its connect and its end are bounded too (the page-version read, the idle cron gate and
	// the upload sweep call this).
	const one = createConnector(openLean(env), { log });
	try {
		const c = await one.get();
		let res;
		try {
			res = await boundedQuery(c.query(sql), queryTimeoutMs(env)); // #1359 (a)
		} catch (e) {
			if (env.MYSQL_TRANSPORT === 'direct') {
				const statement = statementError(e);
				if (statement) return statement;
			}
			if (e && e.timedOut) {
				if (env.MYSQL_TRANSPORT !== 'direct') log({ '@event': 'query-timeout', m: 'query-timeout', ms: e.ms, oneShot: true });
				one.reset();
				try { if (typeof c.destroy === 'function') c.destroy(); } catch { /* already closed */ }
			}
			throw e;
		}
		return replyOf(res);
	} catch (e) {
		if (env.MYSQL_TRANSPORT === 'direct') e = reportFailure(e);
		return { ok: false, error: String((e && e.message) || e), errno: e && e.errno };
	} finally {
		await one.end();
	}
}

// skyphusion-labs/pagefeather#2201: a connection of its own for the boot prefetch (boot-prefetch.mjs), opened and closed by the caller.
// Its own connector: the connect and the close are bounded (3 s, 2 s) as everywhere; it never touches the run's connection. query()
// answers the reply shape of mysqlQuery and never throws (a failure is { ok: false }); a timed out query destroys the connection.
export async function mysqlOpenAux(env) {
	if (mysqlTransport(env) !== 'hyperdrive') throw new Error('MYSQL_AUX_UNAVAILABLE');
	const one = createConnector(openLean(env), { log });
	const c = await one.get();
	let closed = false;
	return {
		async query(sql) {
			try {
				return replyOf(await boundedQuery(c.query(sql), queryTimeoutMs(env)));
			} catch (e) {
				if (e && e.timedOut) {
					one.reset();
					try { if (typeof c.destroy === 'function') c.destroy(); } catch { /* already closed */ }
				}
				return { ok: false, error: String((e && e.message) || e), errno: e && e.errno };
			}
		},
		async end() {
			if (closed) return;
			closed = true;
			await one.end();
		},
		destroy() {
			closed = true;
			one.reset();
			try { if (typeof c.destroy === 'function') c.destroy(); } catch { /* already closed */ }
		},
	};
}

// Forget a connection another request opened (a Worker request cannot touch another request's I/O). Not closed here.
export function mysqlReset() {
	generation++;
	connector.reset();
	inTx = false;
	manualCommit = false;
	lostInTx = false;
	clean = false;
	owned = false;
	directFailed = false;
	tempTables.clear();
	unknownTempTable = false;
}

// #1359: the run was ended: its connection is destroyed, so the server rolls back what it had not committed.
export function mysqlAbandon() {
	connector.abandon();
	mysqlReset();
}

// The end of a PHP run: references cleared first, then a bounded close (destroy() past the bound).
export async function mysqlEnd() {
	inTx = false;
	manualCommit = false;
	lostInTx = false;
	clean = false;
	owned = false;
	directFailed = false;
	tempTables.clear();
	unknownTempTable = false;
	await connector.end();
}
