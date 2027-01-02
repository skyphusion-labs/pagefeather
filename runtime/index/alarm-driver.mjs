// Runs the Durable Object alarm with the live Worker state.
import { boundedWait, TIMED_OUT } from '../promise-bound.mjs';
import { IDLE_KEY } from '../cron-idle.mjs';
import { rearm, extendIfOurs, setAlarmRecorded, emailRushDue, emailAlarmAt, cronTurnDue, cronWaitMs, CRON_BLOCKED_KEY, EMAIL_DUE_KEY, EMAIL_RETRY_MS } from '../alarm-arm.mjs';
import { IMPORT_HOLD_KEY, cronHeld, importOpen } from '../import-hold.mjs';
import { MOVE_HOLD_KEY } from '../move-hold.mjs';
import { cronCleanDue, cronLegDue, cronBacklogNext, cronBacklogDue, cronBacklogGapMs, backlogStreak } from '../cron-bound.mjs';
import { CRON_RUN_KEY, cronBackoff, cronRunStart, cronRunDone, cronRunDeferred } from '../cron-health.mjs';
import { approachACronEnabled } from '../a-cron.mjs';
import { cronFailureLine } from '../cron-error.mjs';
import { cronLostWrites, runCron, pruneDedupe, CRON_SKIP_KEY, CRON_CLEAN_KEY, CRON_LAST_KEY, CRON_BACKLOG_KEY, CRON_BACKLOG_STREAK_KEY } from './cron.mjs';
import { txnRecover } from './db-bridge.mjs';
import { SEND_TIMEOUT_MS, tickMailFor, sendPending } from './email.mjs';
import { ocSettle } from './object-cache.mjs';
import { PHP_SHED } from '../php-lock.mjs';
import { ISOLATE_PHP_SHED } from '../isolate-php-gate.mjs';
import { purgeEarliest, onAsk, PURGE_GAP_MS } from '../purge-state.mjs';

const PURGE_POLL_MS = 1000;

// #5250: the alarm stays open while the leg waits in the PHP queue, so no other alarm can send a purge. This sends each
// purge when it is due, until stop(). stop() answers with the send that may still be out.
function purgeWhileWaiting(object, key) {
	let waiting = true, timer = null, notBefore = 0, last;
	const send = async () => {
		try {
			const st = await object.ctx.storage.get(key);
			if (st && st.pending && Date.now() >= Math.max(notBefore, purgeEarliest(st))) notBefore = (await object.sendDuePurge()) || 0;
		} catch (e) {
			console.log(JSON.stringify({ m: 'cron', purgeError: String((e && e.message) || e).slice(0, 200) }));
		}
		if (waiting) timer = setTimeout(() => { last = send(); }, PURGE_POLL_MS);
	};
	last = send();
	return () => { waiting = false; clearTimeout(timer); return last; };
}

// An isolate lease refusal runs no PHP. If this alarm had already consumed
// its due marks, restore them and pull the next attempt forward.
export async function retryIsolateBusyCron(storage, { begun, emailRush, emailDueAt, env, now = Date.now() }) {
	if (begun) {
		if (emailRush) await storage.put(EMAIL_DUE_KEY, emailDueAt);
		await storage.put(CRON_BACKLOG_KEY, now - cronBacklogGapMs(env));
	}
	const at = now + EMAIL_RETRY_MS;
	const current = await storage.getAlarm();
	if (current === null || current === undefined || Number(current) > at)
		await setAlarmRecorded(storage, at, now, 'isolate-busy');
}

export async function runRuntimeAlarm(workerState) {
	const {
		dbState, stats, rt, dropRuntime, sqlMeter, ledgerLog, SPIKE_CRON_GRACE_MS, lfs, cronCtx, boot,
		mailState, PURGE_STATE_KEY, ORIGIN_KEY, deleteFrameR2, undo, withPhp,
	} = workerState;
	// Phase 2 (#185): run due background work (Action Scheduler + WP-Cron) off the request
	// path, so deferred WC order emails fire with no traffic. DISABLE_WP_CRON stays on; this
	// alarm is the only cron driver. One alarm also coalesces purges, below.
	let polled = null; // #5250: the last send of purgeWhileWaiting
	try {
		// A hibernated DO wakes into a fresh isolate: the request-captured module globals
		// (lastOrigin, ENV) are gone and only ctx.storage survives, so an idle low-traffic site
		// would skip cron forever and its deferred WC order emails would never fire (#191). Use
		// this.env (always present on the DO) and SITE_ORIGIN (deploy.sh always emits it), with
		// the persisted origin as a fallback, and gate on the resolved values, not the globals.
		workerState.ENV = this.env;
		// A test seam (CRON_SIMULATE_COLD=1): a real Cloudflare alarm wakes a hibernated DO into a
		// fresh isolate where the module globals are gone, which no single persistent local isolate
		// reproduces. Nulling them here makes the local alarm take the same cold path, so the bind
		// below (issue #208) is exercised by tests/cron-cold.py. Off by default; prod never sets it.
		if (this.env.CRON_SIMULATE_COLD === '1') { dbState.sqlDb = null; dbState.sqlStorage = null; dropRuntime(); }
		const cronOrigin = workerState.lastOrigin || this.env.SITE_ORIGIN || (await this.ctx.storage.get(ORIGIN_KEY));
		// A database import in progress holds the cron off (import-hold.mjs): a cron run between two
		// import parts boots WordPress on a half-loaded database, in the same isolate, and the next
		// part ran out of memory (fdprobe1112a, 2026-11-12).
		const importHeld = cronHeld(await this.ctx.storage.get(IMPORT_HOLD_KEY), Date.now()) || importOpen(this, this.env.DB_IN_DO === 'on' ? this.ctx.storage.sql : null); // #4984: or an import is open
		if (importHeld) console.log(JSON.stringify({ m: 'cron', held: 'import' }));
		// A store move holds the cron for its copy (#479, move-hold.mjs).
		let moveHeld = cronHeld(await this.ctx.storage.get(MOVE_HOLD_KEY), Date.now());
		if (moveHeld) console.log(JSON.stringify({ m: 'cron', held: 'move' }));
		// A purge alarm (every PURGE_GAP_MS under writes) runs the cron leg only when the last one
		// started at least CRON_INTERVAL_MS ago (#470): the purge still goes out below either way.
		const lastCron = await this.ctx.storage.get(CRON_LAST_KEY);
		const legDue = cronLegDue(lastCron, Date.now(), Number(this.env.CRON_INTERVAL_MS || 60000)) || cronBacklogDue(await this.ctx.storage.get(CRON_BACKLOG_KEY), Date.now(), cronBacklogGapMs(this.env));
		// #969: a request that just queued a Woo email pulls this leg forward. The conformance
		// poll is 30s. The default interval is 60s, and a busy poll used to skip the leg.
		const emailDueAt = Number(await this.ctx.storage.get(EMAIL_DUE_KEY) || 0);
		const emailRush = emailRushDue(emailDueAt, Date.now());
		// A leg that keeps dying waits before it tries again (#471, cron-health.mjs): 2, 4, 8 ... min.
		const prevRun = await this.ctx.storage.get(CRON_RUN_KEY);
		const bo = cronBackoff(prevRun, Date.now());
		// #390: the idle gate, from the site's own state and BEFORE any PHP boot (cron-idle.mjs). Nothing due in WP-Cron
		// or Action Scheduler: no leg, and the alarm backs off. Unreadable state runs the leg. CRON_IDLE_GATE=off: as before.
		const idle = legDue && !emailRush && this.env.CRON_IDLE_GATE !== 'off' ? await this.cronIdle(Date.now()) : null;
		if (idle && idle.idle) {
			// #1059 review: only the tick this alarm armed is extended; a purge retry, a budget wait or deferred mail keeps its time.
			const backedOff = await extendIfOurs(this.ctx.storage, this.tickAt, idle.alarmAt, Date.now(), 'idle');
			await this.ctx.storage.put(IDLE_KEY, { n: idle.streak + 1, t: Date.now() });
			console.log(JSON.stringify({ m: 'cron', skipped: 'idle', streak: idle.streak + 1, nextInMs: idle.alarmAt - Date.now(), backedOff, wpNext: idle.wp && idle.wp.next, asNext: idle.as && idle.as.next }));
		}
		// #2598: cronIdle can wait on MySQL while the operator sets a move hold.
		if (!moveHeld && (legDue || emailRush) && !(idle && idle.idle)) {
			moveHeld = cronHeld(await this.ctx.storage.get(MOVE_HOLD_KEY), Date.now());
			if (moveHeld) console.log(JSON.stringify({ m: 'cron', held: 'move' }));
		}
		// #3294 (REVIEW-3312-ERNST F7): no leg STARTS while the object drains for /_evict. The next tick is armed already, so the
		// leg runs at the next alarm, and the drain never waits on a leg to its bound.
		const evicting = !!(workerState.evictDrain && workerState.evictDrain.draining);
		if (evicting && (legDue || emailRush)) console.log(JSON.stringify({ m: 'cron', skipped: 'evict-drain' }));
		// #5250: requests that stay queued would hold the leg off with no end. The mark is written once and deleted once.
		const interval = Number(this.env.CRON_INTERVAL_MS || 60000);
		const wanted = (legDue || emailRush) && !(idle && idle.idle);
		let blockedSince = Number(await this.ctx.storage.get(CRON_BLOCKED_KEY) || 0);
		// Only queued requests stand in the way (the grace after a spike op is 2 s, and checked again at the turn).
		const onlyQueued = wanted && workerState.phpPending > 0 && !this.cronWaiting && !bo.waitMs && !importHeld && !moveHeld && !evicting && !!cronOrigin;
		// The time is kept here too: a leg that starts in this same run then deletes the mark.
		if (onlyQueued && !blockedSince) await this.ctx.storage.put(CRON_BLOCKED_KEY, (blockedSince = Date.now()));
		else if (!wanted && blockedSince) await this.ctx.storage.delete(CRON_BLOCKED_KEY);
		const takeTurn = onlyQueued && cronTurnDue(blockedSince, Date.now(), interval);
		const cronGo = (legDue || emailRush) && !bo.waitMs && !importHeld && !moveHeld && !this.cronWaiting && (workerState.phpPending === 0 || takeTurn) && Date.now() - workerState.lastSpikeEndAt > SPIKE_CRON_GRACE_MS && cronOrigin && this.env && !(idle && idle.idle) && !evicting;
		// Why a tick skipped the cron, for /_purgestate cronSkip (#291: a skip was invisible).
		if (!cronGo) await this.ctx.storage.put(CRON_SKIP_KEY, { t: Date.now(), notDue: !legDue, sinceLastMs: lastCron ? Date.now() - Number(lastCron) : null, backoff: bo.waitMs ? { deaths: bo.deaths, waitMs: bo.waitMs } : null, importHeld, moveHeld, evicting, phpPending: workerState.phpPending, sinceSpikeMs: Date.now() - workerState.lastSpikeEndAt, origin: !!cronOrigin });
		if (!legDue && !emailRush) console.log(JSON.stringify({ m: 'cron', skipped: 'not-due', sinceLastMs: Date.now() - Number(lastCron) }));
		else if (bo.waitMs) console.log(JSON.stringify({ m: 'cron', skipped: 'backoff', deaths: bo.deaths, waitMs: bo.waitMs, lastMark: (prevRun && prevRun.lastMark) || null, lastFatal: (prevRun && prevRun.lastFatal) || null }));
		// The poll holds the PHP lock. Try again in a moment instead of waiting out the full interval (#969).
		if (!cronGo && emailRush && workerState.phpPending > 0 && !importHeld && !moveHeld && !bo.waitMs) {
			const at = emailAlarmAt(await this.ctx.storage.getAlarm(), Date.now(), EMAIL_RETRY_MS); // never later than set
			if (at !== null) await setAlarmRecorded(this.ctx.storage, at, Date.now(), 'email-due');
		}
		leg: if (cronGo) {
			const sql = this.env.DB_IN_DO === 'on' ? this.ctx.storage.sql : null;
			const realTxn = sql && this.env.REAL_TRANSACTIONS !== 'off';
			let runStart;
			let begun = false;
			// #5250: the leg's mail counts the writes lost from its own start, not those of requests it waited behind.
			let failFrom = takeTurn ? null : 0;
			// Everything that changes state for this leg. With takeTurn it runs inside the leg's PHP lock turn (#5250).
			const begin = async () => {
				if (takeTurn) failFrom = workerState.resetFailTotal;
				// The run record (#471), synced before PHP runs, so a leg the isolate kills is counted.
				runStart = cronRunStart(takeTurn ? await this.ctx.storage.get(CRON_RUN_KEY) : prevRun, Date.now()); // #5250: /_runcron may have run while this waited
				if (runStart.died) console.log(JSON.stringify({ m: 'cron', died: runStart.rec.deaths, lastMark: runStart.rec.prevMark, lastFatal: runStart.rec.prevFatal }));
				await this.ctx.storage.put(CRON_RUN_KEY, runStart.rec);
				if (emailRush) await this.ctx.storage.delete(EMAIL_DUE_KEY);
				if (idle && idle.streak) await this.ctx.storage.delete(IDLE_KEY); // #390: work again, the back-off starts over
				// Stored BEFORE the run (#470): a run an isolate reset kills still counts as the last one.
				await this.ctx.storage.put(CRON_LAST_KEY, Date.now());
				await this.ctx.storage.delete(CRON_BACKLOG_KEY); // #1120: consumed by this leg; a leg that dies leaves no mark behind
				begun = true;
				if (blockedSince) await this.ctx.storage.delete(CRON_BLOCKED_KEY); // #5250
				if (typeof this.ctx.storage.sync === 'function') await this.ctx.storage.sync();
				// #394: the ledger at the start of a cron leg, when MEM_LEDGER=on (a cron leg has no operator header).
				workerState.heapOk = false; workerState.dbClockCur = null; workerState.ledgerActive = this.env.MEM_LEDGER === 'on'; workerState.ledgerId = null; workerState.ledgerFailLogged = false; sqlMeter.reset();
				workerState.ledgerInfl0 = { n: stats.inflates, b: stats.inflateBytes, r: stats.reinflates, ae: lfs.inflateArena ? lfs.inflateArena.counts.evicts : 0 };
				if (workerState.ledgerActive) ledgerLog('cron-start');
				const runStorage = this.ctx.storage;
				mailState.cronRunSink = async (patch) => {
					const cur = (await runStorage.get(CRON_RUN_KEY)) || {};
					await runStorage.put(CRON_RUN_KEY, { ...cur, ...patch });
				};
				// DB_IN_DO: bind the object's own SQLite as WordPress's database before the cron runtime
				// loads WP. The fetch path sets this per request (sqlDb = sql); the alarm runs on a woken
				// isolate where the module globals are gone, so without this sqlDb is null and every cron
				// DB query misses the object store. A b-dosql deploy has NO D1 binding, so handleMessage
				// then falls through to an undefined ENV.DB and the driver connect fatals with "Cannot
				// escape data without an active database connection" (the exact wrangler tail error). The
				// alarm/fetch race on wake is why it is intermittent, not constant (issue #208).
				dbState.sqlDb = sql;
				dbState.sqlStorage = sql ? this.ctx.storage : null;
			};
			if (!takeTurn) {
				await begin();
				// #4951: under the PHP lock, as the leg's own recovery is (cronFrame): it deletes files.
				if (realTxn) await withPhp(async () => {
					await txnRecover(sql, this.ctx.storage, undo, deleteFrameR2);
				}, { gate: false });
			}
			// #5250: the leg waits in the PHP queue like a request, for at most cronWaitMs; a waiter shed there never runs.
			let queuedAt = 0, stopPurges = null;
			const x = !takeTurn ? cronCtx : { ...cronCtx, withPhp: (fn) => withPhp(async () => {
				stopPurges(); // from here the leg runs; not awaited under the lock
				const waitedMs = Date.now() - queuedAt;
				// Holds can be set while the leg waits.
				const stop = cronHeld(await this.ctx.storage.get(IMPORT_HOLD_KEY), Date.now()) || importOpen(this, sql) ? 'import'
					: cronHeld(await this.ctx.storage.get(MOVE_HOLD_KEY), Date.now()) ? 'move'
						: workerState.evictDrain && workerState.evictDrain.draining ? 'evict-drain'
							: Date.now() - workerState.lastSpikeEndAt <= SPIKE_CRON_GRACE_MS ? 'spike' : null;
				if (stop) return { notRun: stop, waitedMs };
				console.log(JSON.stringify({ m: 'cron', turn: 'taken', waitedMs, blockedMs: Date.now() - blockedSince }));
				await begin();
				return fn();
			}, { shedMs: cronWaitMs(this.env) }) };
			let cr;
			let mail = null;
			try {
				const cleanDue = cronCleanDue(await this.ctx.storage.get(CRON_CLEAN_KEY), Date.now());
				mail = tickMailFor(this.env, this.ctx.storage, () => (failFrom === null ? 0 : workerState.resetFailTotal - failFrom), stats, mailState);
				try {
					// #809: no cron write under a stranded frame (it would be erased at the recovery). The leg is
					// deferred, as a refused boot is; the next tick is already armed (armBeforeRun) and recovers first.
					// With takeTurn, cronFrame recovers and checks this inside the lock.
					if (!takeTurn && realTxn && undo().stranded()) {
						console.log(JSON.stringify({ m: 'cron', deferred: 'frame-stranded' }));
						cr = { deferred: 'frame-stranded' };
					} else {
						if (takeTurn) {
							this.cronWaiting = true;
							stopPurges = purgeWhileWaiting(this, PURGE_STATE_KEY); // purges do not wait behind the queue too
							queuedAt = Date.now();
						}
						cr = await runCron(() => (rt.bootPromise ??= boot(cronOrigin)), cleanDue, mail, { frame: { env: this.env, sql, storage: this.ctx.storage, realTxn, ctx: this.ctx } }, x); // bd1201 (#1581): the leg's frame lives inside runCron's lock
					}
				} catch (e) {
					if (!(e && e.bootRefused)) throw e;
					// #598 part 2: the leg is deferred, not a death: it ran nothing, the run record closes as done
					// below, and the next leg comes at the usual interval (CRON_LAST_KEY was stored before it).
					// boot() has already dropped the refused promise.
					console.log(JSON.stringify({ m: 'cron', deferred: 'boot-refused', ...e.bootRefused }));
					cr = { deferred: 'boot-refused' };
				}
				// #5250: no turn, or a hold at the turn. Nothing ran and no run record was written; the mark stays, the next tick is armed.
				if (cr === PHP_SHED || cr === ISOLATE_PHP_SHED || (cr && cr.notRun)) {
					const skip = cr === ISOLATE_PHP_SHED ? { skipped: 'isolate-busy', waitedMs: queuedAt ? Date.now() - queuedAt : 0 }
						: cr === PHP_SHED ? { skipped: 'no-turn', waitedMs: queuedAt ? Date.now() - queuedAt : 0 }
							: { skipped: cr.notRun, waitedMs: cr.waitedMs };
					console.log(JSON.stringify({ m: 'cron', ...skip }));
					await this.ctx.storage.put(CRON_SKIP_KEY, { t: Date.now(), ...skip, phpPending: workerState.phpPending });
					// With no turn to wait for, the run record is written before the lock. Closed here, or the next leg counts a death.
					if (runStart) await this.ctx.storage.put(CRON_RUN_KEY, cronRunDeferred(await this.ctx.storage.get(CRON_RUN_KEY), Date.now(), skip.skipped));
					if (cr === ISOLATE_PHP_SHED) await retryIsolateBusyCron(this.ctx.storage,
						{ begun, emailRush, emailDueAt, env: this.env });
					break leg;
				}
				if (cr && cr.ended) cr = { deferred: 'ended', ...(cr.lostWrites > 0 ? { lostWrites: cr.lostWrites } : {}) }; // bd1201 (#1571): the lock ended this leg; it touched nothing of the next run, and closes as a deferral
				if (cr && cr.cleaned) await this.ctx.storage.put(CRON_CLEAN_KEY, Date.now());
				// Finished (#471): the death count resets. A throw above leaves it unfinished, so it counts. A
				// deferred leg ran nothing: closed, the deaths kept, the deferral recorded (#705 second review, 7).
				mailState.cronRunSink = null;
				const runRec = await this.ctx.storage.get(CRON_RUN_KEY);
				// bd1201 (#1581): a leg that LOST a write (rolled back above) is left unfinished on purpose: the next leg counts it as a
				// death, so a leg that fails every time backs off 2, 4, 8 ... minutes (cron-health.mjs) instead of rolling back each tick.
				if (!(cr && cr.lostWrites > 0)) await this.ctx.storage.put(CRON_RUN_KEY, cr && cr.deferred ? cronRunDeferred(runRec, Date.now(), cr.deferred) : cronRunDone(runRec, Date.now()));
			} finally {
				if (stopPurges) polled = stopPurges(); // not awaited here: a failed boot must be dropped at once, below
				if (takeTurn) this.cronWaiting = false;
				mailState.cronRunSink = null;
				// #1589: no frame or PHP-transaction close here any more. A PHP transaction the leg left open is rolled back, and the leg's
				// frame kept, by cronFrame's txnEnd INSIDE runCron's PHP lock (a close out here could only hit the transaction of a request
				// that had already queued behind the leg).
			}
			// Keep the ended leg's completion in the log even if a later tick replaces its run record (#2179).
			if (cr && cr.deferred === 'ended') console.log(JSON.stringify({ m: 'cron', deferred: 'ended', startedAt: runStart.rec.startedAt }));
			// Send what runCron just enqueued (the deferred WC order mails). The request path drains
			// pendingEmails at the end of a request; the alarm is the ONLY drain when no request
			// follows (a low-traffic store), so without this the queued order emails sit in the
			// module global and are lost on the next isolate recycle (#185). AWAIT the sends, NOT
			// this.ctx.waitUntil: DurableObjectState.waitUntil does not keep work alive past the alarm
			// returning (CF docs: it exists mainly for API compatibility), so a send handed to it was
			// abandoned and never delivered on the real DO (box: drained but sent:0). Awaiting makes the
			// send part of the promise alarm() returns, which the runtime is guaranteed to wait on. The
			// wait is BOUNDED (SEND_TIMEOUT_MS): a stuck or throttled env.EMAIL.send must not hold the
			// alarm until the DO wall-clock kills it, which drops the whole cron record (#194); a send
			// still in flight at the bound finishes during the rest of the alarm, or the DO alarm retry
			// is the backstop.
			// #4966: not after an ended leg. The list is the next run's by then (abandonRun held the ended run's own mail).
			const ended = cr && cr.deferred === 'ended';
			const drained = ended ? 0 : mailState.pendingEmails.length;
			const sp = ended ? null : sendPending(this.env, stats, mailState);
			if (sp) await boundedWait(sp, SEND_TIMEOUT_MS);
			const cst = (await this.ctx.storage.get(PURGE_STATE_KEY)) || {};
			// queued = cumulative wp_mail messages enqueued; sent = cumulative actually delivered (now
			// current, since the alarm awaits the sends); drained = handed off this tick. The old single
			// 'emails' field counted ENQUEUES and read as delivery, which it was not (#185).
			// handedOff/held/lostWrites (#362): this tick's mail, handed off from inside the op, and the
			// writes it lost to a reset. A tick the reset kills writes no record; its email-handoff lines
			// in Workers Logs are the count.
			if (cr && cr.deferred) {
				// #705 second review, finding 7: no cron work ran; the summary and the log say so, and keep the last
				// leg that did run (lastRan) instead of claiming a completed tick.
				cst.cron = { t: Date.now(), deferred: cr.deferred, lastRan: cst.cron && cst.cron.lastRan, drained, queued: (stats.email || 0), sent: (stats.emailSent || 0), ...(cr.lostWrites > 0 ? { lostWrites: cr.lostWrites } : {}) };
			} else {
			cst.cron = { t: Date.now(), ...cr, lastRan: cr.ran, drained, queued: (stats.email || 0), sent: (stats.emailSent || 0), ...mail.counts, lostWrites: cronLostWrites(cr, mail) };
			// One line per completed tick (#335): the backlog it left and the WP-Cron event it ran, so
			// the drain rate and WP-Cron starvation can be read from Workers Logs (/_purgestate keeps
			// only the last tick).
			console.log(JSON.stringify({ m: 'cron', done: 1, as_actions: cr.as_actions, as_stop: cr.as_stop, as_pass: cr.as_pass, as_dates: cr.as_dates, as_hooks: cr.as_hooks, as_pending: cr.as_pending, as_due: cr.as_due, legMs: cr.legMs, wasmMib: cr.wasmMib, wp_cron_hooks: cr.wp_cron_hooks, wp_cron_skipped: cr.wp_cron_skipped, wp_cron_due: cr.wp_cron_due, mail: mail.counts, lostWrites: cronLostWrites(cr, mail) }));
			// #1120: a leg that made progress with work still due brings the next one in CRON_BACKLOG_GAP_MS, not the interval. The soon
			// alarm only moves an alarm EARLIER (a sooner purge or mail alarm keeps its time); every gate above still applies.
			const streak = backlogStreak(await this.ctx.storage.get(CRON_BACKLOG_STREAK_KEY), cr.as_due);
			const backlogArgs = { approachA: approachACronEnabled(this.env), asDue: cr.as_due, asStop: cr.as_stop, asActions: cr.as_actions, gapMs: cronBacklogGapMs(this.env) };
			const backlogIn = cronBacklogNext({ ...backlogArgs, streak: streak.n });
			if (backlogIn) {
				await this.ctx.storage.put(CRON_BACKLOG_KEY, Date.now());
				await this.ctx.storage.put(CRON_BACKLOG_STREAK_KEY, streak);
				const at = Date.now() + backlogIn;
				const cur = await this.ctx.storage.getAlarm();
				if (cur === null || cur === undefined || Number(cur) > at) await setAlarmRecorded(this.ctx.storage, at, Date.now(), 'as-backlog');
				console.log(JSON.stringify({ m: 'cron', backlog: cr.as_due, nextInMs: backlogIn, stop: cr.as_stop || 'none', noProgress: streak.n }));
			} else {
				await this.ctx.storage.delete(CRON_BACKLOG_KEY);
				// Capped (work due and actions ran, but as_due has not fallen for BACKLOG_MAX_LEGS legs): keep the record, so the
				// interval holds until as_due falls (which resets it).
				if (cronBacklogNext({ ...backlogArgs, streak: 0 })) { await this.ctx.storage.put(CRON_BACKLOG_STREAK_KEY, streak); console.log(JSON.stringify({ m: 'cron', backlogCapped: streak.n, backlog: cr.as_due })); }
				else await this.ctx.storage.delete(CRON_BACKLOG_STREAK_KEY);
			}
			}
			// Read again: a send of purgeWhileWaiting may still be out, and it writes the purge state too.
			await this.ctx.storage.put(PURGE_STATE_KEY, { ...((await this.ctx.storage.get(PURGE_STATE_KEY)) || {}), cron: cst.cron });
			// The #370 dedupe markers expire after DEDUPE_TTL_MS (14 days by default: past any Action
			// Scheduler retry). Bounded: at most 128 a tick (the storage delete limit), so a big backlog cannot hold the alarm.
			await pruneDedupe(this.ctx.storage, Date.now(), Number(this.env.DEDUPE_TTL_MS || 14 * 86400000));
		}
	} catch (e) {
		// A thrown runCron (a transient boot failure, a runtime recycle, a 1101) leaves bootPromise
		// pointing at a failed boot; without this reset the next tick's `bootPromise ??=` reuses the
		// failure and every later tick throws too, so a low-traffic store's deferred order emails
		// never drain until a request reboots the runtime (#191). Reset so the next tick reboots fresh.
		dropRuntime();
		mailState.cronRunSink = null; // #471: no cron leg is running any more
		// #348: the thrown message starts with WordPress's HTML error page, so the
		// first 200 characters never reach the fatal. Log the fatal from stderr.
		const detail = cronFailureLine(e);
		console.log(JSON.stringify({ m: 'cron', error: detail.error, errMsg: detail.errMsg, errFile: detail.errFile, errLine: detail.errLine, stderrHead: detail.stderrHead }));
		// Visible in /_purgestate too (#291): wrangler tail shows nothing for a dispatch script's alarm.
		const cst = (await this.ctx.storage.get(PURGE_STATE_KEY)) || {};
		cst.cron = { t: Date.now(), error: detail.error, errMsg: detail.errMsg, errFile: detail.errFile, errLine: detail.errLine, stderrHead: detail.stderrHead, stack: detail.stack };
		await this.ctx.storage.put(PURGE_STATE_KEY, cst);
	}
	// #4026: the writes to the persistent object cache that the leg started (deletes above all) end before the alarm does.
	// Bounded as the mail drain is: a store that does not answer must not hold the alarm.
	await boundedWait(ocSettle(workerState.oc), SEND_TIMEOUT_MS);
	// #5250: the poller's send ends before the alarm does. After it the next send keeps the gap and the back-off: the alarm waits.
	const late = !!polled && (await boundedWait(polled, SEND_TIMEOUT_MS)) === TIMED_OUT;
	// A send that is still out is stored as sent. Ask again: if this object goes away before the answer, a later alarm sends it.
	if (late) await this.ctx.storage.put(PURGE_STATE_KEY, onAsk(await this.ctx.storage.get(PURGE_STATE_KEY), Date.now()).st);
	const st = polled ? await this.ctx.storage.get(PURGE_STATE_KEY) : null;
	let early = st && st.pending ? purgeEarliest(st) : 0;
	if (late) early = Math.max(early, Date.now() + PURGE_GAP_MS);
	if (early > Date.now()) {
		const cur = Number(await this.ctx.storage.getAlarm());
		// An earlier alarm stays, also one that is due already.
		if (!(cur > 0 && cur <= early)) await setAlarmRecorded(this.ctx.storage, early, Date.now(), 'purge-retry');
		// #699: the purge block, shared with the #837 purge-only object (sendDuePurge).
	} else await this.sendDuePurge();
	// Keep the cron cadence unless the purge logic set a sooner retry alarm.
	await rearm(this.ctx.storage, Date.now(), Number((workerState.ENV && workerState.ENV.CRON_INTERVAL_MS) || 60000));
}
