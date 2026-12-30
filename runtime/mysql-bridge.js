// Approach A: run WordPress's MySQL queries on the Hyperdrive binding.
// php/hyperdrive-db.php sends {mysql: sql}, always valid UTF-8 (binary string
// literals as hex literals, issue #79), through post_message_to_js. One connection per Worker request: a
// Worker cannot use an I/O object from another request, and Hyperdrive pools
// the real connections to the database.
//
// Values come back the way mysqli returns them: strings, or null. typeCast is
// off, so mysql2 gives raw bytes; a column with the binary character set (63:
// BLOB, BINARY, VARBINARY) is sent as {"$b": base64}, text as a string. (B
// lost BLOBs in JSON; found 2026-11-05 with Wordfence.)
import { mysqlTransport } from './mysql-transport.mjs';
import { ownedAfter, commitFailure, isConnectionFault, serverAnswered, UNANSWERED_ERROR, UNANSWERED_ERRNO, stillClean, isCommit } from './mysql-fault.mjs';
import { createConnection } from 'mysql2/promise';
import { Buffer } from 'node:buffer';

import { createConnector, boundedQuery, queryTimeoutMs } from './connector.mjs';

// #1101: one connection per PHP run (#1087), opened on first use; a rejected connect is retried once, never cached.
let ENV_FOR_CONNECT = null;
// connect-timeout and db-end-timeout lines go to the Worker log (bounded awaits under the PHP lock, #1101).
const connector = createConnector(() =>
	createConnection({
		host: ENV_FOR_CONNECT.HYPERDRIVE.host,
		user: ENV_FOR_CONNECT.HYPERDRIVE.user,
		password: ENV_FOR_CONNECT.HYPERDRIVE.password,
		database: ENV_FOR_CONNECT.HYPERDRIVE.database,
		port: ENV_FOR_CONNECT.HYPERDRIVE.port,
		disableEval: true, // Workers do not allow eval()
		multipleStatements: false,
		charset: 'utf8mb4',
	}),
	{ log: (o) => console.log(JSON.stringify(o)) },
);
function connection(env) {
	ENV_FOR_CONNECT = env;
	return connector.get();
}

let generation = 0; // #1359: moves at every reset (mysql-lean-bridge.js)
let owned = false; // #5027: the open transaction is the drop-in's own (autocommit off)
let lostInTx = false; // #5027: that transaction went with its connection: nothing more runs in this run
let clean = false; // #4879: as mysql-lean-bridge.js
const LOST_IN_TX = 'mysql: connection lost earlier in this run (in a transaction): not reconnected';

export async function mysqlQuery(env, m) {
	if (mysqlTransport(env) !== 'hyperdrive') return { ok: false, error: 'MYSQL_TRANSPORT_INVALID' };
	// SQL comes as JSON text. php/hyperdrive-literals.php sends binary string
	// literals as hex literals. The old {mysql_b64} form was decoded as latin1
	// and stored every byte above 0x7F as two (issue #79): refused, not decoded.
	if (m.mysql_b64 !== undefined) return { ok: false, error: 'mysql_b64 is not supported: send binary string literals as hex literals', errno: 2000 };
	const sql = m.mysql;
	// #4879: not sent, so it saved nothing. A refused COMMIT still stands for the writes of the transaction.
	if (lostInTx) return { ok: false, error: LOST_IN_TX, errno: 2013, ...(clean || !isCommit(sql) ? { savedNothing: true } : {}) };
	clean = stillClean(clean, sql, false);
	let sent = false; // #4879: the statement was handed to mysql2, which does not say how much of it went out
	let answered = false; // the server's answer came: a later error is not a lost connection
	try {
		const gen = generation; // #1359
		const c = await connection(env);
		if (gen !== generation) {
			try { c.destroy?.(); } catch { /* already closed */ }
			return { ok: false, error: 'mysql: this PHP run was ended', errno: 2013, savedNothing: true };
		}
		let result, fields;
		try {
			sent = true;
			[result, fields] = await boundedQuery(c.query({ sql, rowsAsArray: true, typeCast: false }), queryTimeoutMs(env)); // #1359 (a)
			answered = true;
		} catch (e) {
			if (e && e.timedOut) {
				// Destroyed and never reused; the statement is not retried.
				console.log(JSON.stringify({ '@event': 'query-timeout', m: 'query-timeout', ms: e.ms }));
				if (gen === generation) {
					lostInTx = owned;
					connector.reset();
				}
				try { if (typeof c.destroy === 'function') c.destroy(); } catch { /* already closed */ }
			}
			throw e;
		}
		if (gen === generation) {
			owned = ownedAfter(owned, m);
			clean = stillClean(clean, sql, true);
		}
		if (!Array.isArray(result)) return { ok: true, affected: result.affectedRows || 0, insert_id: result.insertId || 0 };
		const binary = (fields || []).map((f) => f.characterSet === 63);
		const rows = result.map((r) => r.map((v, i) => (v === null ? null : binary[i] ? { $b: Buffer.from(v).toString('base64') } : Buffer.from(v).toString('utf8'))));
		return { ok: true, columns: (fields || []).map((f) => f.name), rows };
	} catch (e) {
		const error = String((e && e.message) || e);
		if (answered) return { ok: false, error, errno: e && e.errno, answered };
		// #4879: as mysql-lean-bridge.js. mysql2 refuses a statement on a closed connection and does not send it.
		const closed = /connection is in closed state/i.test(error);
		// #5064, #5127: there was no connection, or it was closed. A flag says so, and the request fails as a platform failure.
		const nothing = { ...(!sent || closed || (clean && isCommit(sql)) ? { savedNothing: true } : {}), ...(!sent || closed ? { noConnection: true } : {}) };
		if (sent && !(e && e.timedOut) && !serverAnswered(e) && !isConnectionFault(error) && !closed) {
			console.log(JSON.stringify({ '@event': 'db-connection-fault', m: 'db-connection-fault', action: 'not-retried', reason: 'unlisted-error', error: error.slice(0, 120) }));
			return { ok: false, error: UNANSWERED_ERROR, errno: UNANSWERED_ERRNO, ...nothing };
		}
		return { ok: false, error, errno: e && e.errno, ...nothing };
	}
}

// #5027: as mysqlSettle() in mysql-lean-bridge.js.
export async function mysqlSettle(fatal) {
	if (!owned) return null;
	owned = false;
	const reply = await mysqlQuery(ENV_FOR_CONNECT, { mysql: fatal ? 'ROLLBACK' : 'COMMIT' });
	if (fatal) return { rolledBack: true };
	if (reply.ok) return null;
	const failure = commitFailure(reply);
	console.log(JSON.stringify({ '@event': 'db-commit-failed', m: 'db-commit-failed', errno: failure.errno, unknown: failure.unknown, error: failure.error.slice(0, 120) }));
	return failure;
}

// At the start of a PHP run (db-lifecycle.mjs withDbRun): forget a connection another context opened. It is not closed
// or awaited here: a Worker request cannot touch another request's I/O, and awaiting it hangs (measured 2026-11-05).
export function mysqlReset() {
	generation++;
	clean = false;
	owned = false;
	lostInTx = false;
	connector.reset();
}

// #1359: the run was ended: its connection is destroyed.
export function mysqlAbandon() {
	generation++;
	clean = false;
	owned = false;
	lostInTx = false;
	connector.abandon();
}

// At the end of each PHP run: the references are cleared first, so the next run opens its own connection even while this
// one closes.
export async function mysqlEnd() {
	clean = false;
	owned = false;
	lostInTx = false;
	await connector.end();
}
