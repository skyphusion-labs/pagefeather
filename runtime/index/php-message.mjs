// Routes messages from the current PHP run through the Worker’s handlers.
import { rendering, allowMessage, refusalReason, learnOption } from '../replica.mjs';
import { r2op, noteStorageFailure, recordNewFile } from './r2-ops.mjs';
import { httpOp } from './http-op.mjs';
import { cronMarkOf, cronFatalOf } from '../cron-health.mjs';
import { aiAltOp, purgeZoneOp, browserRenderOp, turnstileOp, analyticsOp } from './service-ops.mjs';
import { aiEmbedOp, vectorizeOp } from '../cf-bridge.mjs';
import { hostIsPublic } from '../dns-public.mjs';
import { sqlShape, acknowledgedLine, statementLine, failedLine } from '../write-loss.mjs';
import { savesWhenFailed } from '../mysql-fault.mjs';
import { MEMORY_RESET } from '../object-error.mjs';
import { objectCacheOp, ocReqBegin } from './object-cache.mjs';
import { countTable, txnOp, sqlStatement, sqlList, sqlChecksOff } from './db-bridge.mjs';
import { statementKind } from '../undo-log.mjs';
import { emailOp, mailDeadForHealth } from './email.mjs';
import { pluginSmtp } from '../plugin-smtp.mjs';
import { parseMessage } from '../runtime-guards.mjs';
import { __private__dont__use } from '@php-wasm/universal';
import { tablePrefix, RUN_ENDED_REPLY, b64encode, b64decode } from './pure.mjs';
import { progressWhileInFlight } from '../php-lock.mjs';

export async function routePhpMessage(workerState, raw, epoch) {
	const {
		dbState, fault, oc, versionsGuard, stats, rt, MEM_ID_RE, sqlMeter, dbClockOff, heapSnap,
		ledgerLog, ISOLATE_ID, phpLock, noteFailure, cron, turnstileSlot, r2State, purge, mailState,
		httpContext, undo,
	} = workerState;
	phpLock.progress(); // #1060: the running PHP run is working (slow is not stuck)
	// #452: a message that is not a JSON object is refused with an error PHP can read, never a throw.
	// Only its length is logged: the content may be anything PHP sent.
	const parsed = parseMessage(raw);
	if (!parsed.ok) {
		console.log(JSON.stringify({ m: 'message', refused: parsed.error, bytes: typeof raw === 'string' ? raw.length : null }));
		return JSON.stringify({ ok: false, error: parsed.error });
	}
	const m = parsed.m;
	const reader = dbState?.sqlDb && rendering.get(dbState.sqlDb);
	if (reader) {
		if (!allowMessage(m)) {
			reader.refused ||= refusalReason(m);
			return JSON.stringify({ ok: false, error: 'primary required' });
		}
		if (m.sql !== undefined) {
			reader.queries++;
			learnOption(reader, m.sql);
		}
		if (m.oc) {
			if (epoch !== workerState.runEpoch) return RUN_ENDED_REPLY;
			if (!reader.calls) ocReqBegin(reader.cache);
			const hits = stats.ocHits;
			const result = await objectCacheOp(m.oc, () => ({ OBJECT_CACHE_L2: 'off' }),
				reader.cache, stats, () => null, ISOLATE_ID, () => epoch === workerState.runEpoch);
			reader.calls++;
			reader.hits += stats.ocHits - hits;
			return JSON.stringify(result);
		}
	}
	if (m.pluginSmtp) {
		if (epoch !== workerState.runEpoch) return RUN_ENDED_REPLY;
		const stopKeep = progressWhileInFlight(() => { if (epoch === workerState.runEpoch) phpLock.progress(); });
		try { return JSON.stringify(await pluginSmtp(m.pluginSmtp, workerState.ENV, workerState.smtpDial, () => {
			try {
				if (dbState.undoLog) dbState.undoLog.markSentOutside(dbState.sqlDb);
			} catch (e) {
				noteStorageFailure(noteFailure, 'smtp', e, [], 'smtp-commit-point-failed'); // #4568: nothing is sent; a plugin can ignore that
				throw e;
			}
		})); } finally { stopKeep(); }
	}
	if (m.http) {
		// bd1201 (#1571, ruling on R1584-ERNST finding 3): an outbound call in flight is PROGRESS until its own timeout (httpOp's AbortSignal.timeout),
		// so a slow call that works (a download, a gateway, a model) is never ended by the lock; the stall clock starts when it settles.
		// Capped at 300 s (progressWhileInFlight), and only for the run that sent it: an ended run's call still in flight must not keep a NEW head alive.
		const stopKeep = progressWhileInFlight(() => { if (epoch === workerState.runEpoch) phpLock.progress(); });
		try {
			try { return JSON.stringify(await httpOp(m.http, httpContext)); } finally { stopKeep(); }
		} catch (e) {
			// #4901: httpOp throws only when the commit point before the send failed. Nothing was sent. A plugin can ignore the error.
			noteStorageFailure(noteFailure, 'http', e, [m.http.url], 'http-commit-point-failed');
			throw e;
		}
	}
	// #4863: PHP starts a statement and the one before it did not end (a fatal inside a DDL): undo what it logged.
	if (m.list_abort) {
		if (epoch !== workerState.runEpoch) return RUN_ENDED_REPLY;
		if (dbState.undoLog && dbState.sqlDb) dbState.undoLog.ddlUndo(dbState.sqlDb, dbState.sqlStorage);
		return '{"ok":true}';
	}
	if (m.txn) {
		if (epoch !== workerState.runEpoch) return RUN_ENDED_REPLY; // bd1201 (#1571)
		// bd1201 (#1577): a failed BEGIN, COMMIT or ROLLBACK is a statement failure like any other: counted, classed, answered.
		// WooCommerce ignores the result of its COMMIT, so nothing else would tell the request. The seam (fault-inject.mjs) is
		// the needle 'txn:commit' (or begin, rollback): the op fails with the armed message, once, and does not run.
		let tr;
		if (fault.sqlFailAt && String(fault.sqlFailAt).startsWith('txn:') && String(m.txn.op).toLowerCase() === String(fault.sqlFailAt).slice(4).toLowerCase()) {
			fault.sqlFailAt = null;
			console.log(JSON.stringify({ m: 'fault-inject', at: 'sql-fail', sql: 'txn:' + String(m.txn.op) }));
			tr = { ok: false, error: fault.sqlFailMsg };
		} else tr = dbState.sqlDb ? txnOp(dbState.sqlDb, dbState.sqlStorage, m.txn, undo) : { ok: false, error: 'no database in the object' };
		if (tr?.then) {
			tr = await tr; // #5194: a ROLLBACK that ran again with the keys off
			if (epoch !== workerState.runEpoch) return RUN_ENDED_REPLY;
		}
		if (tr && tr.ok === false) noteFailure({ sql: 'transaction ' + String(m.txn.op).slice(0, 20), error: String(tr.error || 'transaction failed'), src: 'storage' });
		return JSON.stringify(tr);
	}
	// #780: the whole database's size for SHOW TABLE STATUS (php/table-status-size.php). A Durable Object's SQLite
	// reports only that (no dbstat, no PRAGMA page_count). Without the object's database: no size.
	if (m.dbSize) return JSON.stringify(dbState.sqlDb ? { ok: true, bytes: dbState.sqlDb.databaseSize } : { ok: false, error: 'no database in the object' });
	if (m.oc) return JSON.stringify(await objectCacheOp(m.oc, () => workerState.ENV, oc, stats, () => dbState.undoLog, ISOLATE_ID, () => epoch === workerState.runEpoch));
	if (m.mailDead) return JSON.stringify(await mailDeadForHealth(workerState.ENV, mailState)); // #1057: Site Health
	if (m.probeMem) return JSON.stringify({ wasm: rt.lastBootedPhp ? rt.lastBootedPhp[__private__dont__use].HEAPU8.length : null });
	if (m.heapRead) return JSON.stringify(workerState.heapOk ? heapSnap() : { off: true }); // hb1202 (#1591): the live heap, operator requests only
	if (m.memTrace) { workerState.lastMemTrace = m.memTrace; return '1'; }
	if (m.r2Trace) { workerState.lastR2Trace = m.r2Trace; return '1'; }
	// #471: the job a cron leg is about to run (sent BEFORE it runs), and PHP's own fatal error. Logged
	// at once, so a leg the isolate kills still says what it was doing; also kept in the run record.
	if (m.cronMark) {
		const mk = cronMarkOf(m.cronMark);
		console.log(JSON.stringify({ m: 'cron', mark: 'start', ...mk }));
		if (mailState.cronRunSink) await mailState.cronRunSink({ lastMark: { t: Date.now(), ...mk } });
		return '1';
	}
	// #4568: a cron run starts its next job. Only for the run that sent it; outside a cron run the undo log does nothing.
	if (m.cronBoundary) {
		if (epoch !== workerState.runEpoch) return RUN_ENDED_REPLY;
		if (dbState.undoLog) dbState.undoLog.cronBoundary();
		return '1';
	}
	if (m.cronFatal) {
		const f = cronFatalOf(m.cronFatal);
		console.log(JSON.stringify({ m: 'cron', fatal: 'php', ...f }));
		if (mailState.cronRunSink) await mailState.cronRunSink({ lastFatal: { t: Date.now(), ...f } });
		return '1';
	}
	// One trace checkpoint as it happens (#434), so a request killed by an isolate reset still
	// leaves its marks in Workers Logs. Names and numbers only; mem-trace.php runs only for an
	// operator request.
	// #1120: the cron leg asks before each further Action Scheduler action: '1' runs it, 'budget' or 'heap' stops the leg.
	if (m.cronMore !== undefined) { const why = cron.cronMoreGate ? cron.cronMoreGate() : 'stop'; return why || '1'; }
	// #1153: a PHP fatal or a 500 wp_die (php/php-fatal-line.php: the message is scrubbed there, the path has no query).
	if (m.phpFatal) { const f = m.phpFatal || {}; const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : typeof v === 'number' ? v : null); console.log(JSON.stringify({ '@event': 'php-fatal', m: 'php-fatal', iso: ISOLATE_ID, ...(workerState.runCallId ? { call: workerState.runCallId } : {}), type: str(f.type, 10), msg: str(f.msg, 300), file: str(f.file, 160), line: Number(f.line) || 0, method: str(f.method, 10), path: str(f.path, 160), ...(f.status ? { status: Number(f.status) || null } : {}) })); return '1'; }
	// #1156: a host WordPress's URL check must resolve for real (the engine's DNS is synthetic): '1' when every address is public.
	if (m.dnsPublic) return (await hostIsPublic(m.dnsPublic && m.dnsPublic.host)) ? '1' : '0';
	// #1090: a cold isolate's option prime (php/option-prime.php): how many values and bytes it loaded. Numbers only.
	if (m.optionPrime) { const o = m.optionPrime; const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : null); console.log(JSON.stringify({ m: 'option-prime', iso: ISOLATE_ID, n: n(o.n), bytes: n(o.bytes), listed: n(o.listed) })); return '1'; }
	if (m.qtraceOn) return workerState.qtrace ? '1' : '0'; // #296 step 3: PHP asks once per request whether to send callers
	if (m.memMark) { console.log(JSON.stringify({ m: 'mem-mark', ...(typeof m.id === 'string' && MEM_ID_RE.test(m.id) ? { id: m.id } : {}), k: m.memMark })); return '1'; }
	if (m.r2) {
		if (epoch !== workerState.runEpoch) return RUN_ENDED_REPLY;
		return JSON.stringify(await r2op(m.r2, r2State, noteFailure, () => epoch === workerState.runEpoch)); // #4902: asked again after each wait
	}
	if (m.email) return JSON.stringify(await emailOp(m.email, workerState.ENV, mailState, stats));
	if (m.emailDue) { mailState.emailDueRequest = true; return '1'; }
	if (m.aiAlt) return JSON.stringify(await aiAltOp(m.aiAlt, workerState.ENV, stats));
	if (m.aiEmbed) return JSON.stringify(await aiEmbedOp(workerState.ENV && workerState.ENV.AI, m.aiEmbed));
	if (m.vectorize) return JSON.stringify(await vectorizeOp(workerState.ENV && workerState.ENV.SEARCH_INDEX, m.vectorize));
	if (m.turnstile) return JSON.stringify(await turnstileOp(m.turnstile, workerState.ENV, stats, turnstileSlot));
	if (m.analytics) return JSON.stringify(analyticsOp(m.analytics, workerState.ENV, stats));
	if (m.purgeZone) return JSON.stringify(await purgeZoneOp(m.purgeZone, workerState.ENV, stats));
	if (m.browserRender) return JSON.stringify(await browserRenderOp(m.browserRender, workerState.ENV, stats, (key) => recordNewFile(key, r2State, undefined, () => epoch === workerState.runEpoch))); // #4997; #4887: a refused record degrades the invoice, never the order
	if (m.cache === 'purge') {
		purge.purgeRequested = true;
		// #704: why edge-cache.php asked (a hook and a name only), once per distinct reason in a request.
		if (m.why) console.log(JSON.stringify({ m: 'purge-why', why: String(m.why).slice(0, 120) }));
		return '{}';
	}
	if (workerState.dbHandler && (m.mysql !== undefined || m.mysql_b64 !== undefined)) {
		stats.calls++;
		if (m.mysql !== undefined) countTable(String(m.mysql), stats);
		const sql = String(m.mysql !== undefined ? m.mysql : '(binary SQL)');
		// #1720: the versions read, with no versions table (1146 on that statement only), is not a failed statement.
		// pq1210 (#2099): the clock times the statement. Off (dbClockCur null) it is the old path, one stamp before and one after.
		// On, the wait, its histogram and the in-flight counts are recorded too (no timer: #2112); dbMs stays done - before in both modes.
		const timed = await (workerState.dbClockCur || dbClockOff).time(() => versionsGuard.run(sql, tablePrefix(workerState.ENV), () => workerState.dbHandler.query(workerState.ENV, m)), (v) => v.skipped);
		if (epoch !== workerState.runEpoch) return RUN_ENDED_REPLY; // #5033: the run ended while it waited; the counts are the next run's
		const verdict = timed.value;
		const reply = verdict.reply;
		stats.ms += timed.dbMs;
		if (workerState.qtrace && m.mysql !== undefined) workerState.qtrace.add(String(m.mysql), timed.dbMs, typeof m.c === 'string' ? m.c : undefined, { verdict, ...(timed.rec ? { waitMs: timed.rec.waitMs } : {}) });
		if (verdict.noTable) stats.log.push('ocv no versions table (' + (verdict.skipped ? 'read skipped' : 'probe') + '): options stay per request');
		else if (reply.ok) stats.log.push(acknowledgedLine(sql));
		else {
			// savedNothing: the statement was never sent, or it is the COMMIT of a transaction with nothing to save.
			noteFailure({ sql: sql.slice(0, 400), error: reply.error, ...(reply.commits ? { commits: true } : {}), ...(reply.savedNothing ? { savedNothing: true } : {}), ...(reply.noConnection ? { noConnection: true } : {}) });
			// answered: the server ran it and only the reply could not be read (mysql-bridge.js), so it counts as acknowledged.
			stats.log.push(reply.answered ? statementLine('ERR ', sql) : failedLine(sql, reply.error, !reply.savedNothing && savesWhenFailed(sql)));
		}
		return JSON.stringify(reply);
	}
	if (m.report) {
		noteFailure({ sql: m.sql.slice(0, 400), error: m.error, src: 'd1' }); // #4877: only d1-pdo.php reports
		stats.log.push('ERR ' + m.sql.slice(0, 160).replace(/\s+/g, ' ') + ' => ' + m.error.slice(0, 120));
		return '{}';
	}
	if (dbState.sqlDb) {
		// bd1201 (#1571): the stall seam, and the fence AFTER it: a run ended while this statement waited never executes it.
		// A list that sqlList() refuses can hold anything, so no item is read unchecked.
		const sqlText = () => (Array.isArray(m.list) ? m.list.map((s) => (s && s.sql) || '').filter(Boolean).join('\n') : String(m.sql || ''));
		if (fault.stallAt && sqlText().includes(fault.stallAt)) {
			const stallAtNeedle = fault.stallAt;
			const stallForMs = fault.stallAtMs;
			fault.stallAt = null;
			console.log(JSON.stringify({ m: 'fault-inject', at: 'stall', sql: sqlText().slice(0, 80) }));
			const needle = stallAtNeedle;
			await new Promise((res) => { fault.stallResumes.set(needle, res); if (stallForMs > 0) setTimeout(res, stallForMs); });
		}
		if (epoch !== workerState.runEpoch) { console.log(JSON.stringify({ m: 'php-lock', event: 'late-statement-refused', epoch: workerState.runEpoch })); return RUN_ENDED_REPLY; }
		let reply;
		if (m.list === undefined && m.keysOff !== true) reply = sqlStatement(dbState.sqlDb, m, dbState, fault, stats, noteFailure);
		else {
			// #4863: a list; pagefeather#5194: a statement of a session with FOREIGN_KEY_CHECKS = 0. Both can wait.
			const send = m.list === undefined ? sqlChecksOff : sqlList;
			reply = await send(dbState.sqlDb, m, dbState, fault, stats, noteFailure, () => epoch !== workerState.runEpoch, () => phpLock.progress());
			if (epoch !== workerState.runEpoch) return RUN_ENDED_REPLY;
		}
		const out = JSON.stringify(reply);
		if (workerState.ledgerActive) {
			sqlMeter.add(out.length);
			// #394: the write that hits the isolate limit. One snapshot per request, before PHP goes on.
			if (reply && reply.ok === false && MEMORY_RESET.test(String(reply.error || '')) && !workerState.ledgerFailLogged) {
				workerState.ledgerFailLogged = true;
				ledgerLog('sql-memory-fail', { sql1: sqlShape(String((m.list ? (m.list[reply.at || 0] || {}).sql : m.sql) || ''), workerState.tableNames) });
			}
		}
		return out;
	}
	// DB_IN_DO: the object's own SQLite is the only database; there is no D1 binding on a
	// b-dosql deploy. If a DB statement arrives with sqlDb unbound (null) we must NOT fall
	// through to ENV.DB below: ENV.DB is undefined there, so that path throws deep in the
	// driver and surfaces to the client as "Cannot escape data without an active database
	// connection" (issue #208). Fail loud and specific instead, so a future unbound path is
	// visible at once rather than masquerading as a connection fault.
	if ((m.sql !== undefined || m.list !== undefined || m.mysql !== undefined || m.mysql_b64 !== undefined) && workerState.ENV && workerState.ENV.DB_IN_DO === 'on')
		return JSON.stringify({ ok: false, error: 'DB_IN_DO: object SQLite not bound (dbState.sqlDb is null) for this PHP execution' });
	const t = Date.now();
	stats.calls++;
	try {
		// A BLOB does not survive JSON. PHP sends a string that is not UTF-8 as
		// {"$b": base64}; bind it as bytes. D1 returns a BLOB as an array of
		// numbers or an ArrayBuffer; send it back to PHP as {"$b": base64}.
		// (Found 2026-11-05: Wordfence stores its settings in a BLOB column and
		// read them back as a PHP array, a fatal error on activation.)
		const bound = (values) => (values || []).map((v) => (v && typeof v === 'object' && typeof v.$b === 'string' ? b64decode(v.$b).buffer : v));
		// pagefeather#5264: the writes of one ALTER TABLE. A D1 batch is one transaction: all run, or none.
		if (m.list !== undefined) {
			await workerState.ENV.DB.batch(m.list.map((s) => workerState.ENV.DB.prepare(s.sql).bind(...bound(s.params))));
			if (epoch !== workerState.runEpoch) return RUN_ENDED_REPLY;
			stats.ms += Date.now() - t;
			for (const s of m.list) stats.log.push(acknowledgedLine(s.sql));
			return '{"ok":true}';
		}
		const params = bound(m.params);
		const stmt = workerState.ENV.DB.prepare(m.sql).bind(...params);
		const returnsRows = statementKind(m.sql).rows;
		let reply;
		if (returnsRows) {
			const [columns, ...rows] = await stmt.raw({ columnNames: true });
			let blob = false;
			for (const row of rows)
				for (let i = 0; i < row.length; i++) {
					const v = row[i];
					if (v === null || typeof v !== 'object') continue;
					const bytes = v instanceof ArrayBuffer ? new Uint8Array(v) : ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : Uint8Array.from(v);
					row[i] = { $b: b64encode(bytes) };
					blob = true;
				}
			reply = { ok: true, columns: columns || [], rows, changes: 0, last_row_id: 0, blob };
		} else {
			const r = await stmt.run();
			reply = { ok: true, columns: [], rows: [], changes: r.meta.changes || 0, last_row_id: r.meta.last_row_id || 0 };
		}
		if (epoch !== workerState.runEpoch) return RUN_ENDED_REPLY; // #5033: as above
		stats.ms += Date.now() - t;
		stats.log.push(acknowledgedLine(m.sql));
		return JSON.stringify(reply);
	} catch (e) {
		if (epoch !== workerState.runEpoch) return RUN_ENDED_REPLY; // #5033: a late failure is not the next request's
		stats.ms += Date.now() - t;
		const error = String((e && e.message) || e);
		// A batch does not say which statement failed, so the DROP of the table stands for it: it names the table.
		const sql = m.list === undefined ? m.sql : 'DROP TABLE `' + String(m.table).replace(/`/g, '``') + '`';
		noteFailure({ sql: sql.slice(0, 400), error, src: 'd1' });
		stats.log.push('ERR ' + sql.slice(0, 160).replace(/\s+/g, ' ') + ' => ' + error.slice(0, 120));
		return JSON.stringify({ ok: false, error });
	}
}
