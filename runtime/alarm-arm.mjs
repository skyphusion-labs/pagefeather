import { shedMsFor } from './php-lock.mjs';
import { startByMs } from './start-by.mjs';
import { objectCallDeadlineMs } from './object-deadline.mjs';

// When a request should (re)arm the site object's alarm (issue #291).
//
// The alarm is the ONLY runner of Action Scheduler and WP-Cron on b-dosql, and it also sends
// the coalesced page-cache purge. A request arms it only when there is none. But an alarm whose
// handler never completes (an isolate killed mid-run, every retry used up) can leave its time
// behind: storage.getAlarm() still returns it, long past. Measured on ggc.sh on 2026-11-11:
// getAlarm() returned 19:14:26Z at 21:15Z. Then "only when there is none" never arms again, and
// the cron stops for good, with nothing to say so outside /_purgestate.
//
// So an alarm more than STALE_MS in the past counts as none. A due alarm (just past, about to
// run) is left alone, so a request never pushes back a purge or cron tick that is about to fire.
export const STALE_MS = 5 * 60 * 1000;

/** Should a request set a new alarm? `at` is storage.getAlarm() (null when none). */
export function shouldArmAlarm(at, now, staleMs = STALE_MS) {
	if (at === null || at === undefined) return true;
	return Number(at) < now - staleMs;
}

// Arm the NEXT tick before this one does any work (issue #291, measured 2026-11-12). An alarm
// whose run is killed (exceededMemory: the isolate is reset) or throws outside alarm()'s own
// try/catch never reaches the re-arm at its end. Each failure is then a platform retry, and once
// the retries are used up the object gets no alarm at all: on ggc.sh 7 throws at 19:14 to 19:17Z
// (1 run + 6 retries), then no alarm invocation for 8 hours; on ggc-test 10 alarm OOMs at
// 03:10 to 03:16Z. Arming first means a killed run still leaves a future alarm, so the cron never
// depends on the retry budget. sync() flushes the write, so a reset right after cannot drop it.
// #291, Cloudflare case 02430361 (2026-11-16): support asks for the UTC time an alarm was SET, and getAlarm() says
// only when it is due. Every alarm this object sets goes through setAlarmRecorded, which also stores
// {at, setAt, by} under ALARM_SET_KEY (/_purgestate reports it; deploy/wfp/alarm-record.py prints it).
// by: tick (the alarm run arms the next), request, request-stale (a request armed a missing or stale one),
// purge-request, purge-retry, purge-budget (a purge waits on the account budget).
export const ALARM_SET_KEY = 'alarm-set';
export async function setAlarmRecorded(storage, at, now, by) {
	await storage.setAlarm(at);
	await storage.put(ALARM_SET_KEY, { at, setAt: now, by });
}

/** Set the next alarm at now + intervalMs and flush it, before the run. Returns the time set. */
export async function armBeforeRun(storage, now, intervalMs) {
	const at = now + intervalMs;
	await setAlarmRecorded(storage, at, now, 'tick');
	if (typeof storage.sync === 'function') await storage.sync();
	return at;
}

// #1059 review: the object has ONE alarm and several setters (the tick, a purge request or retry, the purge-budget
// wait, deferred mail, a request). The idle back-off (cron-idle.mjs) may move the alarm LATER only while it is still
// the tick this alarm armed (ourAt, from armBeforeRun): any other setter's time is kept, including one set while the
// idle gate awaited its database reads. With no alarm at all it arms the back-off. It never moves an alarm sooner.
export async function extendIfOurs(storage, ourAt, newAt, now, by) {
	const cur = await storage.getAlarm();
	if (cur !== null && cur !== undefined && Number(cur) !== Number(ourAt)) return false;
	if (cur !== null && cur !== undefined && Number(newAt) <= Number(cur)) return false;
	await setAlarmRecorded(storage, newAt, now, by);
	return true;
}

// #390: a request pulls an alarm that the idle back-off pushed past the normal interval (cron-idle.mjs) back to it,
// so work the request scheduled (a post, an order email) is not left behind the back-off. No alarm, or one within the
// interval: untouched (rearm handles none and stale).
// #1360: the deploy wake passes interval 0 and by cron-wake, so a parked alarm becomes due now. Already due, or none: untouched.
export async function pullIn(storage, now, intervalMs, by = 'request-pull') {
	const at = await storage.getAlarm();
	if (at === null || at === undefined || Number(at) <= now + intervalMs) return { pulled: false };
	await setAlarmRecorded(storage, now + intervalMs, now, by); // #1059: the approach A cron tick passes a-cron-tick
	return { pulled: true, was: Number(at) };
}

// Unstick an object whose alarm is stale (issue #291). On ggc-test a fresh setAlarm over a stale
// alarm was not delivered (set 03:19:21Z by a fetch, no alarm invocation after it, 2026-11-12).
// So a stale alarm is DELETED first, then set again: the platform gets a new alarm, not an edit
// of the one whose retries are used up. No alarm: just set. A future or just-due alarm: untouched.
/** Arm when shouldArmAlarm says so; a stale alarm is deleted first. Returns what it did. */
export async function rearm(storage, now, intervalMs, staleMs = STALE_MS) {
	const at = await storage.getAlarm();
	if (!shouldArmAlarm(at, now, staleMs)) return { armed: false };
	const stale = at !== null && at !== undefined;
	if (stale) await storage.deleteAlarm();
	await setAlarmRecorded(storage, now + intervalMs, now, stale ? 'request-stale' : 'request');
	return { armed: true, stale, was: stale ? Number(at) : null };
}

// An alarm that throws spends the platform's retry budget (1 run + 6 retries), and an object that
// used it up got NO alarm afterwards, even after deleteAlarm + setAlarm and a new script version
// (fdprobe1112c, 2026-11-12: 7 scriptThrewException 04:08 to 04:11Z, then none). So alarm() never
// lets an error out: the next tick is already armed (armBeforeRun), the error is stored here for
// /_purgestate, and the alarm returns normally. ALARM_FATAL_KEY holds the last one.
/**
 * #841: the daily /_dbsnapshot re-arms. It reaches every site's object, even a fully edge-cached site where no
 * request does, so a deleted alarm (Cloudflare case 02430361: past its retry budget) is back within a day. ONLY a
 * re-arm (rearm), never a cron run. Returns the state found BEFORE (ok, none, stale), and the alarm after, for the
 * snapshot's metadata (the freshness check goes red on none or stale).
 */
export async function snapshotRearm(storage, now, intervalMs, staleMs = STALE_MS) {
	const r = await rearm(storage, now, intervalMs, staleMs);
	const state = !r.armed ? 'ok' : r.stale ? 'stale' : 'none';
	const at = await storage.getAlarm();
	return { state, at: at === null || at === undefined ? null : Number(at) };
}

export const ALARM_FATAL_KEY = 'alarm-fatal';
/** Store the error an alarm run threw (time, message, the top of the stack) and return it. */
export async function recordAlarmFatal(storage, e, now) {
	const rec = { t: now, error: String((e && e.message) || e).slice(0, 300), stack: String((e && e.stack) || '').slice(0, 1200) };
	const prev = (await storage.get(ALARM_FATAL_KEY)) || {};
	rec.count = (prev.count || 0) + 1;
	await storage.put(ALARM_FATAL_KEY, rec);
	return rec;
}

// #5250: a due cron leg that only queued requests hold back for one interval takes its turn in the PHP queue.
// CRON_BLOCKED_KEY: since when (one write when that starts, one delete when it ends).
export const CRON_BLOCKED_KEY = 'cron-blocked-since';
// An alarm handler has 15 minutes of wall time, so the leg's wait stays far under that.
export const CRON_WAIT_MAX_MS = 120000;

/** True when the leg has been blocked for one interval. The slack covers the tick that wrote the mark a moment late. */
export function cronTurnDue(since, now, intervalMs) {
	// A mark from the future (a clock step) is due too, as in cronLegDue: it must not starve the leg.
	return since > 0 && (since > now || now - since >= intervalMs - Math.min(1000, intervalMs / 10));
}

/**
 * How long the leg waits for the PHP lock: the request queue's own limit (PHP_QUEUE_SHED_MS, else the start-by), 60 s
 * when both are off, and never more than CRON_WAIT_MAX_MS.
 */
export function cronWaitMs(env) {
	return Math.min(shedMsFor(env, true).ms || startByMs(env, objectCallDeadlineMs(env)) || 60000, CRON_WAIT_MAX_MS);
}

// #969: a request that stored a deferred Woo email. The alarm runs that leg
// before the normal interval, so the mail log row can land inside a 30s poll.
export const EMAIL_DUE_KEY = 'email-due';
export const EMAIL_RUSH_MS = 1500;
export const EMAIL_RETRY_MS = 2000;
export const EMAIL_DUE_MAX_MS = 3 * 60 * 1000;

/** True when a stored email-due time is still inside the rush window. */
export function emailRushDue(at, now, maxMs = EMAIL_DUE_MAX_MS) {
	const n = Number(at);
	return n > 0 && now >= n && now - n < maxMs;
}

/**
 * When to set the alarm so a queued email does not wait out the full interval.
 * Returns null when an alarm is already due sooner than soonMs.
 */
export function emailAlarmAt(current, now, soonMs = EMAIL_RUSH_MS) {
	if (current === null || current === undefined) return now + soonMs;
	if (Number(current) > now + soonMs) return now + soonMs;
	return null;
}

// #1164 lever: what the approach A Cron Trigger tick does with this object's alarm. Before, every tick pulled a far
// alarm in (pullIn), which undid the idle gate's backoff (#390): an idle store's alarm ran every minute.
// - keep: no alarm (snapshotRearm's job), or one already within one interval;
// - pull: a far alarm the idle gate did not set (idleStreak 0, as before), or work is due now, or the due state could
//   not be read (due null: the safe side);
// - earlier: idle, but the next due work comes before the backed-off alarm: move it to that time (never sooner than
//   one interval);
// - keep: idle, and the backed-off alarm already comes first.
// due is the alarm's own idle gate (cronIdle: { idle, alarmAt }), read only for an idle-backed-off far alarm.
export function tickAlarmPlan({ alarmAt, now, intervalMs, idleStreak, due }) {
	if (alarmAt === null || alarmAt === undefined || Number(alarmAt) <= now + intervalMs) return { action: 'keep' };
	if (!(idleStreak > 0)) return { action: 'pull' };
	if (!due || !due.idle) return { action: 'pull' };
	const at = Math.max(Number(due.alarmAt) || 0, now + intervalMs);
	if (at < Number(alarmAt)) return { action: 'earlier', at };
	return { action: 'keep' };
}
