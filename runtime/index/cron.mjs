// The cron leg of the engine (#1997, step of #1320; map: docs/engineering/engine-map.md, "Cron (#1997)").
// MOVED from runtime/index.js, bodies (including the embedded PHP template, byte for byte) unchanged except where module state or a
// stay-behind name became a parameter. Boot, the PHP lock and the alarm methods stay in index.js, so they come in as callbacks:
//   cron   the state object, created once in index.js: { cronMoreGate }. The #1120 gate of the running leg, read by the cronMore PHP op.
//   x      the injected context, created once in index.js (cronCtx). Accessors (a function) are READ LIVE at the point the old code read the
//          binding, never copied before an await (rule R2); the rest are references that are never rebound:
//            getEnv, runEpoch, failureSeq   accessors (ENV, runEpoch and failureSeq are rebound per request or per run)
//            withPhp, dropRuntime, undo, deleteFrameR2, setTickMail   callbacks that stay in index.js (setTickMail is `(m) => { mailState.tickMail = m; }`)
//            oc, fault, stats, lfs, packs   the state objects of the earlier moves and the isolate counters (packs fields are rebound inside it)
//            WRITE_LOSS_EVENT, ENGINE_RECYCLE_MIB, OPCACHE_BOOT, PRIVATE   the constants (PRIVATE is php-wasm's __private__dont__use key)
//   CRON_TEST_FATAL (#471): the old template read `typeof ENV !== 'undefined' && ENV && ENV.CRON_TEST_FATAL`, a guard that turns the hook
//   silently OFF if the name is out of scope. Here it reads x.getEnv(): a missing accessor throws, it cannot read as off.
import { importMarked } from '../import-hold.mjs';
import { phpRunFailed } from '../db-lifecycle.mjs';
import { noteStorageFailure } from './r2-ops.mjs';
import { cronBounds, cronAsBudgetMs, cronMore } from '../cron-bound.mjs';
import { approachACronEnabled } from '../a-cron.mjs';
import { heldRequestMail, platformFailures, frameProvesRollback } from '../write-loss.mjs';
import { recycleLine } from '../recycle-line.mjs';
import { DEDUPE_PREFIX } from '../email-handoff.mjs';
import { ocReqBegin, ocReqForget } from './object-cache.mjs';
import { txnEndStrict, txnRecover, undoOnceMore } from './db-bridge.mjs';
import { evictLazy } from './lazy-fs.mjs';
import { stopEndedRun } from './pure.mjs';
import { bindPackStorage, dropBootPack, endPackRequest } from './packs.mjs';

// #1120: the running cron leg's gate (cronMore with its clock, budget and heap), or null outside a leg.
export const createCronState = () => ({ cronMoreGate: null });

export const CRON_SKIP_KEY = 'cron-skip';
export const CRON_CLEAN_KEY = 'cron-cleaned-at';
// The start of the last cron leg (#470, cron-bound.mjs cronLegDue).
export const CRON_LAST_KEY = 'cron-last-start';
// #1152: a tick's build that differs from this object's (stored by the tick), and when this object last reset onto it.
export const CRON_VERSION_PENDING_KEY = 'cron-version-pending';
export const CRON_VERSION_ABORT_KEY = 'cron-version-abort';
export const CRON_ALARM_BUILD_KEY = 'cron-alarm-build'; // #1152: the build this object's last alarm ran on (its own BUILD_ID)
// #1120: the end of a leg that made progress with Action Scheduler work still due (cron-bound.mjs cronBacklogNext); the next leg is due by it.
export const CRON_BACKLOG_KEY = 'cron-backlog';
// #1120 review: { n, due }, the soon legs in a row without progress against as_due (cron-bound.mjs backlogStreak).
export const CRON_BACKLOG_STREAK_KEY = 'cron-backlog-streak';

// Delete expired #370 dedupe markers, at most limit per call. Errors are logged, never thrown.
export async function pruneDedupe(storage, now, ttlMs, limit = 128) {
	try {
		const old = [];
		for (const [k, t] of await storage.list({ prefix: DEDUPE_PREFIX, limit })) if (!(Number(t) > now - ttlMs)) old.push(k);
		if (old.length) await storage.delete(old);
		return old.length;
	} catch (e) {
		console.log(JSON.stringify({ m: 'email-dedupe', prune: 'failed', error: String((e && e.message) || e).slice(0, 120) }));
		return 0;
	}
}

// The reset counter and frame report can include the same failure (#4265).
export function cronLostWrites(leg, mail) {
	return Math.max(leg?.lostWrites ?? 0, mail.lostWritesSeen());
}

// runCron(getBooted): getBooted() resolves the runtime INSIDE the PHP lock (#603 B), so no cron boot starts outside
// it, and a runtime a request released while this leg waited for the lock is never the one it runs on. held (#720):
// the caller already holds the lock (/_runcron), so runCron's withPhp reuses it instead of waiting for itself.
// bd1201 (#1581, ernst R1582B finding 1): the cron leg's request frame is armed, judged and CLOSED inside the PHP lock, as one unit with
// the leg's PHP run. Outside the lock (the alarm's own code) a request queued behind a leg armed its frame before the leg's finally
// closed whatever was armed, so the request ended with no frame (and a killed GET that wrote was retried onto a kept part).
export async function cronFrame(frame, fn, x, mail = null) {
	if (!frame || !frame.realTxn) return fn();
	const myEpoch = x.runEpoch(); // bd1201 (#1571, R1584-ERNST finding 4): a leg the lock ENDED touches nothing of the next run
	// #3990: recover here, inside the lock. The alarm's own recovery runs before the wait for the lock, and the request that held the lock can
	// have failed its close since. The leg would read the failed values, and the /_frame probe could roll them back in the middle of it.
	await txnRecover(frame.sql, frame.storage, x.undo, x.deleteFrameR2);
	if (myEpoch !== x.runEpoch()) return { ended: true, cleaned: false };
	if (x.undo(frame.env).stranded()) {
		console.log(JSON.stringify({ m: 'cron', deferred: 'frame-stranded' }));
		return { deferred: 'frame-stranded' };
	}
	const seq0 = x.failureSeq();
	const pending = x.pendingMail?.();
	const first = pending?.length;
	let out;
	try {
		const undo = x.undo(frame.env);
		undo.arm(frame.sql, 'cron-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8), frame.storage);
		// #4887: old rows of this id could not be read or deleted, so no PHP runs under it.
		if (undo.blocked?.()) {
			undo.refused?.(); // #4887: the run is deferred and runs no PHP, so the block ends here
			console.log(JSON.stringify({ m: 'cron', deferred: 'frame-stranded' }));
			return { deferred: 'frame-stranded' };
		}
		undo.cronLeg(frame.storage); // #4568: a send of this run keeps what it wrote (undo-log.mjs)
		// #4568: a mail of the run is a send too (email-handoff.mjs calls it just before the handoff).
		if (mail) mail.sending = () => {
			if (myEpoch !== x.runEpoch()) return; // #4960: a leg the lock ended keeps nothing of the next run's frame
			try {
				x.undo().commitPoint(frame.sql, 'mail');
			} catch (e) {
				noteStorageFailure(x.noteFailure, 'mail', e, [], 'mail-commit-point-failed'); // a plugin can ignore wp_mail's false
				throw e;
			}
		};
	} catch (e) {
		// #4900: a left transaction could not be rolled back and the log is stranded. Nothing ran: a deferral, not a death.
		console.log(JSON.stringify({ m: 'arm-failed', at: 'cron', error: String((e && e.message) || e).slice(0, 160) }));
		return { deferred: 'frame-stranded' };
	}
	try {
		out = await fn();
		if (myEpoch !== x.runEpoch()) return { ended: true, cleaned: false };
		// A failure the PLATFORM caused inside the leg (the reset text, a storage reset, an unclassed storage text) rolls the leg back and is
		// logged as a counted write-loss event. The action stays pending and runs again; the leg counts as a death (back-off).
		const legLost = platformFailures(x.stats.failures.filter((f) => f.seq > seq0));
		if (legLost > 0) {
			// Before the undo: a run the lock ends in its wait leaves without this (index.js, resetIfForeignKeysOff).
			ocReqForget(x.oc, x.getEnv); // #766: what the leg cached after its failed statements is not kept (the unscheduled cron event would read as gone)
			let rb = null;
			try { rb = undoOnceMore(frame.sql, frame.storage, (retry) => x.undo().rollbackFrame(frame.sql, frame.storage, { retry })); if (rb?.then) rb = await rb; } catch (e) { console.log(JSON.stringify({ m: 'frame-rollback-failed', error: String((e && e.message) || e).slice(0, 160) })); }
			// #4997: the files the run made go with its rows, or "rolled back" is not claimed (as in php-request.mjs, #1039).
			let filesGone = true;
			try { if (rb?.r2?.length) filesGone = await x.deleteFrameR2(rb.req, rb.r2); } catch (e) { filesGone = false; console.log(JSON.stringify({ m: 'frame-r2-delete-failed', error: String((e && e.message) || e).slice(0, 160) })); }
			const ended = myEpoch !== x.runEpoch(); // the lock ended this run during the delete
			const fr = rb ? x.undo().status(frame.sql, rb.req) : null; // #4887: after the deletes, which name the row rolled back
			const rolledBack = !!filesGone && frameProvesRollback(fr);
			// An ended run is counted here too: nothing else writes its loss.
			console.log(JSON.stringify({ '@event': x.WRITE_LOSS_EVENT, m: x.WRITE_LOSS_EVENT, kind: 'cron', failed: legLost, rolledBack, undone: rb ? rb.undone : null, path: '(cron leg)', ...(ended ? { why: 'run-ended' } : {}) }));
			if (ended) return { ended: true, cleaned: false, lostWrites: legLost, rolledBack }; // #4997: counted as a death
			out = { ...(out || {}), cleaned: false, lostWrites: legLost, rolledBack };
			x.dropRuntime(); // the runtime saw the failure; the next leg boots a new one
		}
	} finally {
		if (mail) mail.sending = null; // #4568: after the run, a mail must not close a frame that another request armed
		// Close inside the lock. An ended leg no longer owns the frame or mail.
		let endErr = myEpoch === x.runEpoch() ? txnEndStrict(frame.sql, frame.storage, x.undo, x.fault) : null;
		if (endErr?.then) {
			endErr = await endErr; // #5194: an open transaction was undone with the keys off
			if (myEpoch !== x.runEpoch()) out = { ...out, ended: true, cleaned: false };
		}
		if (endErr !== null) {
			// #4157: recovery is still pending. Count one failed close, not a known number of statements.
			ocReqForget(x.oc, x.getEnv);
			console.log(JSON.stringify({ '@event': x.WRITE_LOSS_EVENT, m: x.WRITE_LOSS_EVENT, kind: 'cron', phase: 'frame-close', failed: 'unknown', rolledBack: false, path: '(cron leg)' }));
			out = { ...out, cleaned: false, lostWrites: (out?.lostWrites || 0) + 1, rolledBack: false };
			// Only queued messages can be held. A synchronous handoff has already happened.
			if (pending && pending === x.pendingMail()) {
				const plan = heldRequestMail(pending.splice(first), out.lostWrites, { why: 'frame-close', path: '(cron leg)' });
				for (const event of plan.events) console.log(JSON.stringify({ ...event, where: 'cron' }));
			}
			x.dropRuntime();
		}
	}
	return out;
}
export async function runCron(getBooted, cleanDue = false, mail = null, { held = false, frame = null } = {}, x) {
		const cron = x.cron;
		// A bounded tick (cron-bound.mjs, #291): our own claim/process loop, not the queue runner,
		// which grew the runtime past the 128 MiB isolate on a big store even for one action.
		const { actions, wpEvents } = cronBounds(x.getEnv(), { approachA: approachACronEnabled(x.getEnv()) });
		const asBudgetMs = cronAsBudgetMs(x.getEnv());
		return x.withPhp(async () => {
		if (frame && frame.sql && importMarked(frame.sql)) return { deferred: 'import' }; // #4984: an import opened while the leg waited for the lock
		if (frame && frame.ctx) bindPackStorage(x.packs, frame.ctx); // pagefeather#3221: the alarm's object, inside the lock (REVIEW-3255-ERNST F2)
		const runEpochAtStart = x.runEpoch();
		const leg = () => cronFrame(frame, async () => { // bd1201 (#1581): the leg's frame, inside this lock
		// #4026: the leg is its own object-cache request. Without this it kept the last request's state: a poisoned one stopped
		// every store write of the leg, and its PUT count could be used up.
		ocReqBegin(x.oc);
		x.oc.ocL2W?.beginRequest();
		const legT0 = Date.now(); // #1120: the leg's wall time and its PHP heap, on the cron line
		const settle = x.takeSettle?.(); // #5027
		const legMail = x.pendingMail?.(), legMailFirst = legMail?.length;
		const { php } = await getBooted();
		stopEndedRun(runEpochAtStart, x.runEpoch()); // #4960
		// The tick's mail handoff (#362) is live only for this PHP run.
		x.setTickMail(mail);
		let asN = 0;
		const lineMib = recycleLine(x.getEnv(), x.ENGINE_RECYCLE_MIB).mib;
		const heapNow = () => { try { return php[x.PRIVATE].HEAPU8.length / 1048576; } catch { return undefined; } };
		const startHeapMib = heapNow(); // #1120: the stop fires only on growth in THIS leg (the heap is a high-water mark)
		cron.cronMoreGate = () => cronMore({ n: ++asN, startedAt: legT0, now: Date.now(), budgetMs: asBudgetMs, heapMib: heapNow(), startHeapMib, lineMib });
		let r, commit;
		const failedRun = (run) => phpRunFailed(run, php[x.PRIVATE]?.pfGrowRefused);
		try {
		r = await php.run({ code: `<?php
			// #471: PHP's own fatal error, sent from a shutdown function (it runs after a fatal), and a
			// mark BEFORE each job, so a leg that dies says which job it was running.
			register_shutdown_function( function () {
				$e = error_get_last();
				if ( $e && in_array( $e['type'], array( E_ERROR, E_PARSE, E_CORE_ERROR, E_COMPILE_ERROR, E_USER_ERROR, E_RECOVERABLE_ERROR ), true ) && function_exists( 'post_message_to_js' ) ) {
					post_message_to_js( json_encode( array( 'cronFatal' => array( 'type' => (int) $e['type'], 'msg' => substr( (string) $e['message'], 0, 300 ), 'file' => substr( (string) $e['file'], 0, 160 ), 'line' => (int) $e['line'] ) ) ) );
				}
			} );
			$skyphusion_cron_mark = function ( $k, $hook, $id = 0 ) {
				if ( function_exists( 'post_message_to_js' ) ) { post_message_to_js( json_encode( array( 'cronMark' => array( 'k' => $k, 'hook' => substr( (string) $hook, 0, 120 ), 'id' => (int) $id ) ) ) ); }
			};
			// #4568: sent BEFORE each job, its bookkeeping included: a job that sent something ends here (undo-log.mjs).
			$skyphusion_cron_boundary = function () {
				if ( function_exists( 'post_message_to_js' ) ) { post_message_to_js( json_encode( array( 'cronBoundary' => 1 ) ) ); }
			};
			require '/wordpress/wp-load.php';
			$ran = array(); $released = 0; $as_n = 0; $as_hooks = array(); $as_dates = array(); $cleaned = 0; $as_stop = null;
			if ( class_exists( 'ActionScheduler' ) || function_exists( 'as_next_scheduled_action' ) ) {
				// Stale-claim recovery (the DO memory-recycle class). This alarm is the only Action
				// Scheduler runner and runs serialized (withPhp + the phpPending gate), so any claim on
				// a PENDING action at the start of a run is an orphan: the run that staked it recycled
				// mid-batch (the 128 MB isolate recycle) after claiming a batch and running only part,
				// leaving the rest claimed-but-unrun so no later claim re-picks them (a lost order
				// email on a quiet store). A never-started pending action is safe to unclaim (attempts
				// 0, it never ran, no duplicate send); native reset only recovers after a 300s timeout.
				global $wpdb;
				$as_t = $wpdb->prefix . 'actionscheduler_actions';
				$as_c = $wpdb->prefix . 'actionscheduler_claims';
				$released = (int) $wpdb->query( "UPDATE {$as_t} SET claim_id = 0 WHERE claim_id != 0 AND status = 'pending'" );
				$wpdb->query( "DELETE FROM {$as_c} WHERE claim_id NOT IN ( SELECT DISTINCT claim_id FROM {$as_t} WHERE claim_id != 0 )" );
				$as_store = ActionScheduler::store(); $as_runner = ActionScheduler::runner();
				// Pass 1 (#357): the woocommerce-emails group (WooCommerce's deferred order emails), NEWEST
				// first. The claim is oldest first by scheduled date, and a store's backlog (2609 attribute
				// lookups and 900 old emails on the sample store) put a new order email about 3492 actions
				// back, about 85 h at the measured 41 actions an hour (fdprobe1112j, 2026-11-12). Newest first
				// so an imported store's old emails cannot block a new one either. The order filter is for
				// this one claim only. stake_claim throws when the group does not exist yet (no email ever
				// queued): that is an empty pass 1.
				$as_pass = 'emails'; $claim = null;
				$as_ids = array();
				$as_newest = function ( $order_by ) { return 'ORDER BY priority ASC, scheduled_date_gmt DESC, action_id DESC'; };
				add_filter( 'action_scheduler_claim_actions_order_by', $as_newest, 10, 1 );
				try { $claim = $as_store->stake_claim( ${actions}, null, array(), 'woocommerce-emails' ); } catch ( Throwable $as_e ) { $claim = null; }
				remove_filter( 'action_scheduler_claim_actions_order_by', $as_newest, 10 );
				// stake_claim STORES the group it was given (ActionScheduler_DBStore::claim_actions,
				// set_claim_filter) and a later claim with no group reuses it: pass 2 then claimed only
				// emails, so a tick with no email due ran nothing (fdprobe1112j, 19:43:57Z, 2613 due).
				if ( method_exists( $as_store, 'set_claim_filter' ) ) { $as_store->set_claim_filter( 'group', '' ); }
				// #969: on cf759a (measured 2026-11-19) stake_claim of woocommerce-emails took nothing
				// while 59 due email actions sat pending, and the tick drained older lookups instead.
				// A direct read is the same rows the list table shows. It runs those before pass 2.
				if ( $claim && count( $claim->get_actions() ) ) {
					$as_ids = $claim->get_actions();
					// #1143: the claim TOOK the newest emails (the order_by above), but Action Scheduler hands the claimed
					// ids back oldest first (find_actions_by_claim_id), and a leg stops at its time budget (#1126). So a
					// leg ran the oldest of the newest batch and walked backwards through a backlog, never reaching a new
					// customer's email (strummer, cf759hx: 75 min). Run them newest first: one query, ids only.
					if ( count( $as_ids ) > 1 ) {
						$as_in     = implode( ',', array_map( 'intval', $as_ids ) );
						$as_sorted = array_values( array_filter( array_map( 'intval', (array) $wpdb->get_col( "SELECT action_id FROM {$as_t} WHERE action_id IN ({$as_in}) ORDER BY scheduled_date_gmt DESC, action_id DESC" ) ) ) );
						if ( count( $as_sorted ) === count( $as_ids ) ) { $as_ids = $as_sorted; }
					}
					// #1143 review: newest first alone is LIFO, so under a steady arrival the oldest due email could wait
					// forever. It gets the second slot of every leg (it is not in the claim, which holds the newest), so a
					// leg that runs two actions moves both ends of the queue. It is CLAIMED first, into this leg's claim, by
					// one atomic UPDATE (claim_id = 0): the alarm is the only regular runner (DISABLE_WP_CRON in
					// php/wp-config.php; php/action-scheduler-alarm-only.php turns off the async request runner and
					// action_scheduler_run_queue in every build; pool objects never run cron), but an operator's /_runcron
					// (spike token) runs this same leg in another isolate. A row another runner holds is skipped.
					$as_g_old  = ( isset( $wpdb->actionscheduler_groups ) && $wpdb->actionscheduler_groups ) ? $wpdb->actionscheduler_groups : $wpdb->prefix . 'actionscheduler_groups';
					$as_oldest = array_values( array_filter( array_map( 'intval', (array) $wpdb->get_col( $wpdb->prepare( "SELECT a.action_id FROM {$as_t} a INNER JOIN {$as_g_old} g ON a.group_id = g.group_id WHERE g.slug = %s AND a.status = %s AND a.claim_id = 0 AND a.scheduled_date_gmt <= %s ORDER BY a.scheduled_date_gmt ASC, a.action_id ASC LIMIT 1", 'woocommerce-emails', 'pending', gmdate( 'Y-m-d H:i:s' ) ) ) ) ) );
					$as_cid = method_exists( $claim, 'get_id' ) ? (int) $claim->get_id() : 0;
					if ( $as_oldest && $as_cid > 0 && ! in_array( $as_oldest[0], $as_ids, true )
						&& 1 === (int) $wpdb->query( $wpdb->prepare( "UPDATE {$as_t} SET claim_id = %d WHERE action_id = %d AND claim_id = 0 AND status = %s", $as_cid, $as_oldest[0], 'pending' ) ) ) {
						array_splice( $as_ids, 1, 0, array( $as_oldest[0] ) );
					}
				} else {
					if ( $claim ) { $as_store->release_claim( $claim ); $claim = null; }
					$as_g = ( isset( $wpdb->actionscheduler_groups ) && $wpdb->actionscheduler_groups ) ? $wpdb->actionscheduler_groups : $wpdb->prefix . 'actionscheduler_groups';
					$as_sql = $wpdb->prepare( "SELECT a.action_id FROM {$as_t} a INNER JOIN {$as_g} g ON a.group_id = g.group_id WHERE g.slug = %s AND a.status = %s AND a.scheduled_date_gmt <= %s ORDER BY a.scheduled_date_gmt DESC, a.action_id DESC LIMIT %d", 'woocommerce-emails', 'pending', gmdate( 'Y-m-d H:i:s' ), (int) ${actions} );
					$as_direct = array_values( array_filter( array_map( 'intval', (array) $wpdb->get_col( $as_sql ) ) ) );
					if ( count( $as_direct ) ) { $as_ids = $as_direct; $as_pass = 'emails-direct'; }
				}
				// Pass 2, only when no due email was found: everything else, oldest first, as before.
				if ( ! count( $as_ids ) ) {
					$as_pass = 'all';
					$claim = $as_store->stake_claim( ${actions} );
					$as_ids = $claim->get_actions();
				}
				foreach ( $as_ids as $as_id ) {
					// #1120: before each further action, the Worker says whether the leg's time budget and heap allow it.
					if ( $as_n > 0 ) { $as_more = function_exists( 'post_message_to_js' ) ? post_message_to_js( json_encode( array( 'cronMore' => $as_n ) ) ) : 'stop'; if ( '1' !== $as_more ) { $as_stop = $as_more; break; } }
					$as_a = $as_store->fetch_action( $as_id ); $as_h = $as_a ? $as_a->get_hook() : '?';
					$as_hooks[ $as_h ] = ( isset( $as_hooks[ $as_h ] ) ? $as_hooks[ $as_h ] : 0 ) + 1;
					// The claimed action's scheduled date (#357), so a tick shows WHICH email it sent: a new one or the backlog.
					$as_sd = ( $as_a && method_exists( $as_a, 'get_schedule' ) && $as_a->get_schedule() && method_exists( $as_a->get_schedule(), 'get_date' ) ) ? $as_a->get_schedule()->get_date() : null; $as_dates[] = $as_sd ? $as_sd->format( 'Y-m-d H:i:s' ) : '?';
					$skyphusion_cron_boundary();
					$skyphusion_cron_mark( 'as', $as_h, $as_id );
					$as_runner->process_action( $as_id, 'Skyphusion DO alarm' ); $as_n++;
					// Drop what the action loaded (orders, meta) from the in-request cache, as the queue
					// runner did per batch: without it memory grows with every action (#291).
					if ( function_exists( 'wp_cache_flush_runtime' ) ) { wp_cache_flush_runtime(); }
				}
				if ( $claim ) { $as_store->release_claim( $claim ); }
				// The cleaner (timeouts, failures) on a tick with nothing to do, and at least every
				// CRON_CLEAN_MS on a busy store (cronCleanDue), so a long backlog cannot starve it.
				$cleaned = 0;
				if ( 0 === $as_n || ${cleanDue ? 1 : 0} ) { $as_cleaner = new ActionScheduler_QueueCleaner( $as_store ); $as_cleaner->reset_timeouts(); $as_cleaner->mark_failures(); $cleaned = 1; }
				$ran[] = 'action_scheduler';
			}
			// The WP-Cron leg never runs Action Scheduler's queue runner (#335). Action Scheduler
			// schedules action_scheduler_run_queue every minute, so it was nearly always the earliest
			// due event and took the tick's one WP-Cron slot. Its runner is the unbounded one #323
			// replaced: on the sample store it grew the heap from 99.4 to 119.3 MiB and reset the
			// isolate in 19 of 19 ticks (fdprobe1112g, 2026-11-12). The bounded loop above is the
			// only Action Scheduler runner. So the hook is removed (as /_activate does, #289), and a
			// due run_queue event is skipped when the slot is picked, so the slot goes to the next
			// due event: with the hook removed alone, run_queue still took the slot in 21 of 21 ticks
			// and no other WP-Cron event ran. It is not unscheduled: Action Scheduler would only
			// schedule it again at init.
			remove_all_actions( 'action_scheduler_run_queue' );
			${x.getEnv() && x.getEnv().CRON_TEST_FATAL === '1' ? "$skyphusion_cron_mark( 'wp', 'skyphusion_test_fatal' ); skyphusion_undefined_function_471();" : '// CRON_TEST_FATAL (#471): a local test seam, off'}
			$events = 0; $wp_hooks = array(); $skipped = array(); $crons = function_exists( '_get_cron_array' ) ? _get_cron_array() : array();
			// The due WP-Cron hooks other than run_queue, before the leg runs: a tick that runs none
			// while this is not empty would be starving them (#335).
			$wp_due = array(); if ( is_array( $crons ) ) { foreach ( $crons as $dts => $dhooks ) { if ( $dts > time() ) break; foreach ( (array) $dhooks as $dh => $devs ) { if ( 'action_scheduler_run_queue' !== $dh ) { $wp_due[ $dh ] = 1; } } } }
			if ( ${wpEvents} > 0 && is_array( $crons ) ) { $now = time(); foreach ( $crons as $ts => $hooks ) { if ( $ts > $now ) break;
				foreach ( (array) $hooks as $hook => $evs ) { if ( 'action_scheduler_run_queue' === $hook ) { $skipped[ $hook ] = 1; continue; } foreach ( (array) $evs as $ev ) { $wp_hooks[] = $hook;
					// Whether this event's unschedule (and reschedule) was SAVED (#362): a mail the event sends
					// is then its only send, so the Worker hands it off even after a reset (wp_cron 1); when it
					// was not saved the event runs again and the Worker holds the mail (wp_cron -1).
					$skyphusion_cron_boundary(); // #4568: before the unschedule, or it is saved with no frame and a failed event is lost
					$wp_ok = true;
					if ( ! empty( $ev['schedule'] ) ) { $wp_r = wp_reschedule_event( $ts, $ev['schedule'], $hook, $ev['args'], isset($ev['interval']) ? $ev['interval'] : 0 ); if ( false === $wp_r || ( function_exists( 'is_wp_error' ) && is_wp_error( $wp_r ) ) ) { $wp_ok = false; } }
					$wp_r = wp_unschedule_event( $ts, $hook, $ev['args'] ); if ( false === $wp_r || ( function_exists( 'is_wp_error' ) && is_wp_error( $wp_r ) ) ) { $wp_ok = false; }
					$GLOBALS['skyphusion_mail_wp_cron'] = $wp_ok ? 1 : -1;
					$skyphusion_cron_mark( 'wp', $hook );
					do_action_ref_array( $hook, $ev['args'] ); $GLOBALS['skyphusion_mail_wp_cron'] = 0; if ( function_exists( 'wp_cache_flush_runtime' ) ) { wp_cache_flush_runtime(); } if ( ++$events >= ${wpEvents} ) { break 3; }
				} } } }
			$as_list = array(); foreach ( $as_hooks as $k => $v ) { $as_list[] = $k . ':' . $v; }
			// The backlog after this tick (#335): what the bounded loop has left to drain.
			$as_pending = null; $as_due = null;
			if ( isset( $as_t ) ) {
				$as_pending = (int) $wpdb->get_var( "SELECT COUNT(*) FROM {$as_t} WHERE status = 'pending'" );
				$as_due = (int) $wpdb->get_var( "SELECT COUNT(*) FROM {$as_t} WHERE status = 'pending' AND scheduled_date_gmt <= '" . gmdate( 'Y-m-d H:i:s' ) . "'" );
			}
			echo json_encode( array( 'ran' => $ran, 'wp_cron_events' => $events, 'wp_cron_hooks' => implode( ',', $wp_hooks ), 'wp_cron_skipped' => implode( ',', array_keys( $skipped ) ), 'wp_cron_due' => implode( ',', array_keys( $wp_due ) ), 'released' => $released, 'as_actions' => $as_n, 'as_stop' => $as_stop, 'as_pass' => isset( $as_pass ) ? $as_pass : null, 'as_dates' => implode( ',', $as_dates ), 'as_hooks' => implode( ',', $as_list ), 'as_pending' => $as_pending, 'as_due' => $as_due, 'cleaned' => $cleaned ) );` });
		// #5027: before the leg reports, and before its queued mail is sent.
		if (runEpochAtStart === x.runEpoch()) commit = await settle?.(failedRun(r));
		} catch (e) {
			if (runEpochAtStart === x.runEpoch()) await settle?.(failedRun(e)); // a plugin's exit(1) commits
			throw e;
		} finally {
			// #4966: the lock cleared the tick mail and the gate of an ended run; all of this is the next run's by then.
			if (runEpochAtStart === x.runEpoch()) {
				x.setTickMail(null);
				cron.cronMoreGate = null;
				evictLazy(x.lfs, x.packs);
				endPackRequest(x.packs, runEpochAtStart, x.runEpoch()); // #563, #569: held packs live for one request; the subrequest budget starts again
				dropBootPack(php[x.PRIVATE].FS, x.packs, x.OPCACHE_BOOT); // #394 L1: a cron run that booted drops the boot files too
			}
		}
		let out = {};
		try { out = JSON.parse(String(r.text).slice(String(r.text).lastIndexOf('{'))); } catch (e) { out = { parse: String(r.text).slice(-200) }; }
		out.legMs = Date.now() - legT0;
		if (commit && commit.failed) {
			// #5027: counted as a lost write, so the leg is not recorded as done. Mail it queued is held.
			console.log(JSON.stringify({ '@event': x.WRITE_LOSS_EVENT, m: x.WRITE_LOSS_EVENT, kind: 'cron', phase: 'commit', failed: 'unknown', rolledBack: false, path: '(cron leg)' }));
			out = { ...out, cleaned: false, lostWrites: 1, rolledBack: false };
			if (legMail && legMail === x.pendingMail()) {
				for (const event of heldRequestMail(legMail.splice(legMailFirst), 1, { why: 'statement-failure', path: '(cron leg)' }).events) console.log(JSON.stringify({ ...event, where: 'cron' }));
			}
		}
		try { out.wasmMib = Math.round(php[x.PRIVATE].HEAPU8.length / 1048576); } catch { /* no heap to read */ }
		return out;
		}, x, mail);
		// #4960, #4966: a leg the lock ended answers { ended }, however it came out. A throw would reach the alarm, which drops the
		// current runtime (the next run's) and records a cron error. The leg's own error goes to the log.
		let lost = 0; // #4997: the writes a leg lost before the lock ended it
		try {
			const out = await leg();
			if (runEpochAtStart === x.runEpoch()) return out;
			lost = out?.lostWrites || 0;
		} catch (e) {
			if (runEpochAtStart === x.runEpoch()) throw e;
			console.log(JSON.stringify({ m: 'cron-ended-run', error: String((e && e.message) || e).slice(0, 200) }));
		}
		return { ended: true, cleaned: false, ...(lost ? { lostWrites: lost } : {}) };
		}, { held });
	}
