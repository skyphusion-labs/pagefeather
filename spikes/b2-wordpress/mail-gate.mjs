// #1633 (TM-WC1202-T3): a request's wp_mail is decided AFTER the request's last failure point, not before it.
//
// #368 ruled HOLD: a request that fails (the client gets a failure answer, and may retry) sends no mail, because a mail
// would confirm a change that was rolled back, and the retry would send a second one. index.js decided the mail right
// after the numeric memory loss was counted, so every other failure that comes later (a platform statement failure that
// is not the memory text, a refused write or read, a failed frame close, an ended run) still sent it.
//
// In an object request the mail is now DEFERRED where it used to be sent; the object releases it after the frame closed
// (the request's last failure point), and holds it (one email-held event per mail, as #368) on every failure return.
import { heldRequestMail } from './write-loss.mjs';

/**
 * One gate per object request. Adapters keep it pure and testable:
 *   peek()  the collected mails, clear()  drop them, send()  the send promise (or null), waitUntil(p).
 */
export function createMailGate({ peek, clear, send, waitUntil, log }) {
	let deferred = false;
	return {
		/** handle() calls this where it used to send: the mails stay collected until the request's fate is known. */
		defer() { deferred = true; },
		get deferred() { return deferred; },
		/** The request ended well: send what was collected. Returns true when it handed a send off. */
		release() {
			if (!deferred) return false;
			deferred = false;
			const p = send();
			if (p) waitUntil(p);
			return true;
		},
		/** The request failed (why: run-ended, frame-close, threw): every collected mail is held, one event each. */
		hold(why, req = {}) {
			deferred = false;
			const plan = heldRequestMail(peek(), 1, { ...req, why });
			for (const e of plan.events) log(e);
			clear();
			return plan.events.length;
		},
	};
}

/**
 * How many of a run's failed statements make the request answer a FAILURE other than the numeric memory loss, so its mail
 * is held: a platform failure that is not the memory text, a refused read (#836), a refused write (#1579). A deterministic
 * error that goes back to WordPress through wpdb's error path (MySQL raises it too) is PHP's own answer: its mail is sent.
 * Pure: the three classifiers are write-loss.mjs's.
 */
export function failedAnswerCount(failures, { platformFailures, readRefusal, writeRefusal }) {
	const list = Array.isArray(failures) ? failures : [];
	if (!list.length) return 0;
	return platformFailures(list) > 0 || !!readRefusal(list) || !!writeRefusal(list) ? list.length : 0;
}
