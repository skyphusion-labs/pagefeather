// The email area of the engine (#1996, step 4 of #1320; map: docs/engineering/engine-map.md, "Email").
// MOVED from runtime/index.js, bodies unchanged except where module state became a parameter:
//   env    the Worker env. It was the module binding ENV. A caller passes the env it held at the call.
//   stats  the isolate's counters object (index.js creates it once; it is mutated, never rebound).
//   mail   the mail state object, created once in index.js (mailState there):
//          { tickMail, cronRunSink, objStorage, inCronLeg, pendingEmails, emailDueRequest }.
//          Read as mail.field at the point of use, never copied across an await.
// A missing env has no sender: emailOp refuses the message (#4870).
import { sender, replyTo, deliverableRecipients, bindingAddress, precheckRecipients } from '../mail-from.mjs';
import { emailQueueEnabled, chunkBatch, isDeadLetterQueue, handleQueuedEmail } from '../email-queue.mjs';
import { boundedWait, TIMED_OUT } from '../promise-bound.mjs';
import { setAlarmRecorded } from '../alarm-arm.mjs';
import { EMAIL_DUE_PATH, EMAIL_DUE_HEADER, approachACronEnabled, CRON_OBJECT_NAME } from '../a-cron.mjs';
import { domainOfAddress } from './pure.mjs';
import { createTickMail } from '../email-handoff.mjs';
import { drainRetries, DEAD_PREFIX, scrub, permanentRefusal, splitFailures, storeFirstFailures } from '../email-retry.mjs';
import { demoLocked } from '../site-lock.mjs';
import { emailFaultRejects } from '../fault-inject.mjs';
import { smtpPluginRelay } from '../plugin-smtp.mjs';

// The alarm waits at most this long for the deferred-email sends, so a stuck or throttled
// env.EMAIL.send cannot hold the alarm until the DO wall-clock kills it (#194).
export const SEND_TIMEOUT_MS = 5000;

// #4870: can the mail queue send from this site? The one condition: emailOp and both send legs use it, so wp_mail
// is never told "sent" for a message that a send leg drops.
export function hasQueueSender(env) {
	return Boolean(env && env.EMAIL && sender(env));
}
// #4870: a site whose WordPress mail has no way out, for Site Health. A demo site sends none on purpose; with
// SMTP_PLUGIN_RELAY the SMTP plugin sends, so wp_mail never comes to the queue (wp-mail-queue.php).
export function siteHasNoSender(env) {
	return !demoLocked(env) && !hasQueueSender(env) && !smtpPluginRelay(env);
}

// Async email (issue #185): PHP's wp_mail hands the message here (the isolate has no
// mail transport). Record it fast and return so checkout never waits on the send. The
// send leg (a Queue producer, or ctx.waitUntil to the Email REST API, pending the WfP
// queue-binding decision and a verified sender domain) lands next; a consumer then
// delivers via Cloudflare Email Service.
//
// In a cron tick (tickMail set, #362, email-handoff.mjs) the op hands the message to the durable path
// and waits for that before PHP goes on, so an isolate reset later in the tick cannot lose it. A
// request still collects the messages and sends them after the response.
export function emailOp(email, env, mail, stats, current = () => true) {
	stats.email = (stats.email || 0) + 1;
	// #1135 (the lead's ruling (a)), #198 folded in: the recipients the platform can never deliver to are refused here, in
	// 0 ms, before anything is queued, so #368's HOLD still decides the rest at the request end. Never sent, never retried.
	const pc = precheckRecipients(env, email && email.to);
	const total = pc.send.length + pc.refused.length;
	let refusal = null;
	if (pc.refused.length) {
		const nUndeliverable = pc.refused.filter((x) => x.why === 'undeliverable').length;
		const nNotAllowed = pc.refused.length - nUndeliverable;
		stats.emailRefused = (stats.emailRefused || 0) + pc.refused.length;
		if (mail.tickMail) { mail.tickMail.counts.droppedUndeliverable += nUndeliverable; mail.tickMail.counts.refusedAllowlist += nNotAllowed; }
		console.log(JSON.stringify({ '@event': 'email-refused', m: 'email-refused', at: 'precheck', undeliverable: nUndeliverable, notAllowed: nNotAllowed, of: total }));
		refusal = { refused: pc.refused.length, of: total, reason: pc.reason, retry: false };
	}
	if (!pc.send.length) return { ok: true, queued: false, ...refusal };
	// #4870: with no sender the send leg drops the message, so wp_mail returns false. A count, never an address.
	if (!demoLocked(env) && !hasQueueSender(env)) {
		if (mail.tickMail) mail.tickMail.counts.failed++;
		console.log(JSON.stringify({ '@event': 'email-no-sender', m: 'email-no-sender', recipients: pc.send.length }));
		return { ok: false, error: 'this site has no mail sender' };
	}
	const toSend = refusal ? { ...email, to: pc.send } : email;
	if (mail.tickMail) {
		return Promise.resolve(mail.tickMail.op(toSend, current)).then((r) => {
			if (!refusal || !r || r.ok === false) return r;
			const rr = Number(r.refused) || 0;
			return { ...r, refused: rr + refusal.refused, of: total, reason: r.reason || refusal.reason, retry: Boolean(r.retry) };
		});
	}
	mail.pendingEmails.push(toSend);
	return { ok: true, queued: true, ...refusal };
}

// A tick's handoff: one message to the durable path (sendList), bounded like the alarm drain.
// Resolves to 'bounded' when the send was still in flight at SEND_TIMEOUT_MS. storage is the PHP
// object's durable storage: the dedupe markers of #370 live there (key -> the time it was sent).
// No storage, no dedupe (a mail is never held for want of it).
export function tickMailFor(env, storage, failTotal, stats, mail) {
	const base = failTotal();
	const st = storage && typeof storage.get === 'function' ? storage : null;
	return createTickMail({
		seen: st ? async (key) => (await st.get(key)) !== undefined : null,
		mark: st ? (key) => st.put(key, Date.now()) : null,
		handoff: async (email) => {
			// #1088 B: the outcome, so a send that failed into the retry store is counted (sendFailed), not just handed off.
			const sp = sendListOutcome(env, [email], stats, mail);
			if (!sp) return 0;
			const r = await boundedWait(sp, SEND_TIMEOUT_MS);
			if (r === TIMED_OUT) return 'bounded';
			const o = r;
			return { sent: o.sent, sendFailed: o.failed, of: o.sent + o.failed, reason: o.reason, retry: o.retry }; // #1135, #1138: the reason and whether a retry was queued
		},
		lostWrites: () => failTotal() - base,
		log: (o) => console.log(JSON.stringify(o)),
	});
}

// Send a wp_mail message through the send_email binding (issue #185). Transactional
// mail. The From address is this site's MAIL_FROM, or wordpress@<its host> when
// that host can send (mail-from.mjs). It is not a shared WooCommerce address.
// A From the message asked for, when it is a different real address, becomes
// the Reply-To. Returns [] when the site has no sender or no binding.
export function sendEmail(env, email, stats) {
	// A demo site sends no mail (site-lock.mjs).
	if (demoLocked(env)) return [];
	const from = sender(env);
	if (!from || !env || !env.EMAIL) return [];
	const { deliverable, dropped } = deliverableRecipients(email.to);
	if (dropped) {
		stats.emailDropped = (stats.emailDropped || 0) + dropped;
		console.log('email send: ' + dropped + ' undeliverable recipient(s) dropped');
	}
	if (!deliverable.length) return [];
	const body = String(email.message || '');
	const looksHtml = /<[a-z!\/]/i.test(body) || /text\/html/i.test(String(email.headers || ''));
	const esc = (t) => t.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
	const html = looksHtml ? body : '<pre>' + esc(body) + '</pre>';
	const text = looksHtml ? body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : body;
	const subject = String(email.subject || '(no subject)');
	const msg = { to: null, from: bindingAddress(from), subject, html, text }; // #1096: the shape the binding accepts
	const rt = replyTo(from.email, email.headers);
	if (rt) msg.replyTo = bindingAddress(rt); // #1096
	// Each promise carries its recipient (#1057): a rejected one is retried for that recipient only.
	return deliverable.map((to) => Object.assign(sendTimed(() => (emailFaultRejects(env) ? Promise.reject(new Error('EMAIL_FAULT: injected rejection (#1057, a measurement)')) : env.EMAIL.send({ ...msg, to })), stats), { to }));
}
// #1135: every env.EMAIL.send is timed (the lead's condition for a synchronous request-path send: its live p95). A
// success logs email-sent with ms; a refusal carries pfSendMs on the rejection, which email-send-failed logs.
export function sendTimed(p, stats) {
	const t0 = Date.now();
	let pr;
	try { pr = Promise.resolve(p()); } catch (e) { pr = Promise.reject(e); }
	return pr.then(
		(r) => ((stats.emailSent = (stats.emailSent || 0) + 1), console.log(JSON.stringify({ m: 'email-sent', n: stats.emailSent, ms: Date.now() - t0 })), r),
		(e) => {
			if (e && typeof e === 'object') e.pfSendMs = Date.now() - t0;
			throw e;
		},
	);
}

// #1057 (email-retry.mjs, the lead's ruling): the durable store for rejected sends. The PHP object whose alarm drains it:
// the site object (PHP in a Durable Object: b-dosql, b-do), or approach A's "cron" object during its own leg. Set by
// the object's fetch and alarm. Anywhere else (the approach A Worker, an overflow pool object) a failure is handed to
// the cron object (MAIL_RETRY_PATH), whose alarm drains it; with no cron object it is logged as before (unavailable).
export const MAIL_RETRY_PATH = '/_mail-retry';
export const MAIL_RETRY_HEADER = 'x-pf-mail-retry';
export function mailStoreFor(env, mail) {
	if (!mail.objStorage) return null;
	if (env && env.PHP_IN_DO === 'on') return mail.objStorage;
	return mail.inCronLeg ? mail.objStorage : null;
}
export async function mailRetryArm(storage, next) {
	if (next === null || next === undefined) return;
	const now = Date.now();
	const at = Math.max(Number(next), now + 1000);
	const cur = await storage.getAlarm();
	if (cur === null || cur === undefined || Number(cur) > at) await setAlarmRecorded(storage, at, now, 'email-retry');
}
export async function mailRetryStore(storage, records) {
	let next = null;
	for (const [k, rec] of records) {
		const had = await storage.get(k);
		if (had) continue; // already queued (one record per message and recipient)
		await storage.put(k, rec);
		if (next === null || rec.next < next) next = rec.next;
	}
	await mailRetryArm(storage, next);
}
// #1215: hand the #969 email-due wake to the cron object. #1238 (the #1225 rule): from the Worker it goes to the
// request's waitUntil, so the order answers without it (live, awaited, it cost 215 to 441 ms per order); from an object
// (an overflow pool object) it is AWAITED, since waitUntil does not keep an object alive at our compatibility date.
// Bounded at EMAIL_DUE_SEND_MS either way; a failure is logged, and the minute tick remains.
export const EMAIL_DUE_SEND_MS = 2000;
export async function emailDueToCron(env) {
	const t0 = Date.now();
	try {
		const stub = env.PHP_RUNTIME.get(env.PHP_RUNTIME.idFromName(CRON_OBJECT_NAME));
		const res = await stub.fetch(new Request('https://do.internal' + EMAIL_DUE_PATH, { method: 'POST', headers: { [EMAIL_DUE_HEADER]: '1' }, signal: AbortSignal.timeout(EMAIL_DUE_SEND_MS) }));
		const j = res.ok ? await res.json().catch(() => null) : null;
		console.log(JSON.stringify({ m: 'email-due', routed: 'a-cron', status: res.status, armed: j ? j.armed : null, inMs: j ? j.inMs : null, ms: Date.now() - t0 }));
	} catch (e) {
		console.log(JSON.stringify({ m: 'email-due', routed: 'a-cron', error: String((e && e.message) || e).slice(0, 160), ms: Date.now() - t0 }));
	}
}
export async function mailRetryPut(env, failures, mail) {
	const now = Date.now();
	const split = splitFailures(failures, now);
	const n = split.retry.length + split.dead.length;
	if (!n) return;
	const log = (o) => console.log(JSON.stringify(o));
	try {
		const st = mailStoreFor(env, mail);
		if (st) {
			const out = await storeFirstFailures({ storage: st, failures, now, log });
			await mailRetryArm(st, out.next);
			return;
		}
		if (approachACronEnabled(env) && env.PHP_RUNTIME) {
			const stub = env.PHP_RUNTIME.get(env.PHP_RUNTIME.idFromName(CRON_OBJECT_NAME));
			const res = await stub.fetch(new Request('https://do.internal' + MAIL_RETRY_PATH, { method: 'POST', headers: { [MAIL_RETRY_HEADER]: '1', 'content-type': 'application/json' }, body: JSON.stringify([...split.retry, ...split.dead]) }));
			if (res.ok) return; // the cron object stores them and logs email-dead for a new permanent refusal
			throw new Error('cron object answered ' + res.status);
		}
		console.log(JSON.stringify({ m: 'email-retry', unavailable: n, why: 'no durable store here (approach A needs A_CRON)' }));
	} catch (e) {
		console.log(JSON.stringify({ m: 'email-retry', unstored: n, error: String((e && e.message) || e).slice(0, 160) }));
	}
}
// The drain, from the object's alarm: no PHP. A retry is one message to its one recipient through sendEmail.
export async function mailRetryDrain(env, storage, stats) {
	const out = await drainRetries({
		storage,
		now: Date.now(),
		send: async (email) => {
			const ps = sendEmail(env, email, stats);
			if (!ps.length) throw new Error('not sendable (no sender, no binding, or no deliverable recipient)');
			await ps[0];
		},
		log: (o) => console.log(JSON.stringify(o)),
	});
	await mailRetryArm(storage, out.next);
	return out;
}
// noSender (#4870) is its own field: it says nothing about the count of dead letters.
export async function mailDeadForHealth(env, mail) {
	const out = await deadForHealth(env, mail);
	return siteHasNoSender(env) ? { ...out, noSender: true } : out;
}
async function deadForHealth(env, mail) {
	try {
		const st = env && env.PHP_IN_DO === 'on' ? mail.objStorage : null;
		if (st) return { ok: true, dead: await mailDeadCount(st) };
		if (approachACronEnabled(env) && env.PHP_RUNTIME) {
			const stub = env.PHP_RUNTIME.get(env.PHP_RUNTIME.idFromName(CRON_OBJECT_NAME));
			const r = await stub.fetch(new Request('https://do.internal' + MAIL_RETRY_PATH + '?count=1', { headers: { [MAIL_RETRY_HEADER]: '1' } }));
			if (r.ok) return { ok: true, dead: Number((await r.json()).dead) || 0 };
		}
		return { ok: false, why: 'no durable mail store' };
	} catch (e) {
		return { ok: false, why: String((e && e.message) || e).slice(0, 120) };
	}
}
export async function mailDeadCount(storage) {
	// #1062 review: only dead letters inside their expiry count (the drain prunes the rest).
	const now = Date.now();
	let n = 0;
	for (const [, d] of await storage.list({ prefix: DEAD_PREFIX, limit: 1000 })) if (!(d && Number.isFinite(d.expiresAt)) || d.expiresAt > now) n++;
	return n;
}

// Drain the queued wp_mail messages (emailOp) and send them through the send_email binding.
// Both the request path and the DO alarm call this, so the deferred WC order emails are actually
// SENT even when no request follows on a low-traffic store (#185): emailOp only enqueues into the
// pendingEmails module global, so without a drain the queued mails were lost on the next isolate
// recycle. Returns a promise resolving to the count sent, or null when nothing is queued; the
// caller waitUntil's it (request/alarm, non-blocking) or awaits it (a manual /_runcron).
export function sendPending(env, stats, mail) {
	if (!mail.pendingEmails.length) return null;
	const toSend = mail.pendingEmails;
	mail.pendingEmails = [];
	return sendList(env, toSend, stats, mail);
}

// Send a list of wp_mail messages: to the durable queue when it is on (#190), else straight
// through the send_email binding. Returns a promise of { sent, failed }, or null for an empty list.
export function sendListOutcome(env, toSend, stats, mail) {
	if (!toSend.length) return null;
	if (!hasQueueSender(env)) {
		console.log('email send: ' + toSend.length + ' dropped, MAIL_FROM or the send_email binding is not set');
		return Promise.resolve({ sent: 0, failed: 0 });
	}
	// Durable path (#190): hand the drain to the queue; the consumer delivers with retry.
	if (emailQueueEnabled(env)) return enqueueEmails(env, toSend, stats).then((n) => ({ sent: n, failed: 0 }));
	const items = toSend.flatMap((e) => sendEmail(env, e, stats).map((p) => ({ e, p })));
	return Promise.allSettled(items.map((x) => x.p)).then(async (rs) => {
		const failures = [];
		rs.forEach((x, i) => {
			if (x.status === 'rejected') failures.push({ email: items[i].e, to: items[i].p.to, error: String((x.reason && x.reason.message) || x.reason), code: x.reason && x.reason.code ? String(x.reason.code) : '', ms: x.reason && Number.isFinite(x.reason.pfSendMs) ? x.reason.pfSendMs : null });
		});
		if (failures.length) {
			console.log('email send: ' + failures.length + ' of ' + rs.length + ' failed');
			// #1088 B (#104, #856): each refused send is logged loudly WITH its reason (addresses and URLs scrubbed) and the
			// recipient's domain only. #1138: a permanent refusal is dead-lettered, not queued for retry.
			for (const f of failures) console.log(JSON.stringify({ '@event': 'email-send-failed', m: 'email-send-failed', reason: scrub(f.error), domain: domainOfAddress(f.to), ms: f.ms, retry: permanentRefusal(f.code ? { code: f.code, message: f.error } : f.error) ? 'dead' : 'queued' }));
			await mailRetryPut(env, failures, mail); // #1057 retries a transient refusal; #1138 dead-letters a permanent one
		}
		const retry = failures.some((f) => !permanentRefusal(f.code ? { code: f.code, message: f.error } : f.error));
		return { sent: rs.length - failures.length, failed: failures.length, reason: failures.length ? scrub(failures[0].error) : null, retry: failures.length ? retry : undefined };
	});
}
// The sent count only (the request path's flush).
export function sendList(env, toSend, stats, mail) {
	const p = sendListOutcome(env, toSend, stats, mail);
	return p ? p.then((o) => o.sent) : null;
}

// Producer: hand the drained wp_mail messages to the durable queue (#190). The
// consumer (the queue() export) delivers them with retry + backoff + dead-letter.
// On a queue outage, fall back to a best-effort direct send so a transient Queues
// failure does not lose the mail; the fallback is the v1 path.
export async function enqueueEmails(env, emails, stats) {
	try {
		for (const chunk of chunkBatch(emails, 100)) {
			await env.EMAIL_QUEUE.sendBatch(chunk.map((body) => ({ body })));
		}
		stats.emailQueued = (stats.emailQueued || 0) + emails.length;
		return emails.length;
	} catch (e) {
		console.log('email queue: enqueue failed (' + String((e && e.message) || e).slice(0, 120) + '), direct send fallback');
		const rs = await Promise.allSettled(emails.flatMap((em) => sendEmail(env, em, stats)));
		return rs.filter((x) => x.status === 'fulfilled').length;
	}
}

// Consumer: deliver one queued wp_mail message. Ack on success (or when there is
// nothing deliverable), retry with backoff on a send failure. After the consumer's
// max_retries the runtime routes the message to the dead-letter queue (#190). The
// ack/retry/backoff control flow is handleQueuedEmail (email-queue.mjs), unit-tested.
export async function deliverQueuedEmail(msg, env, stats) {
	return handleQueuedEmail(
		msg,
		async (email) => {
			if (!hasQueueSender(env)) {
				// #4870: queued before the site lost its sender. Acked (a retry cannot send it either), and said.
				const to = email && email.to;
				if (!demoLocked(env)) console.log(JSON.stringify({ '@event': 'email-queue-no-sender', m: 'email-queue-no-sender', recipients: (Array.isArray(to) ? to : [to]).filter(Boolean).length }));
				return { attempted: 0, failed: 0 };
			}
			const results = sendEmail(env, email, stats);
			if (!results.length) return { attempted: 0, failed: 0 };
			const rs = await Promise.allSettled(results);
			const failed = rs.filter((x) => x.status === 'rejected').length;
			if (failed) stats.emailQueueFailed = (stats.emailQueueFailed || 0) + 1;
			else stats.emailQueueSent = (stats.emailQueueSent || 0) + rs.length;
			return { attempted: rs.length, failed };
		},
		{ onRetry: (delaySeconds) => console.log(JSON.stringify({ m: 'email-queue-retry', attempts: msg.attempts, delaySeconds })) }
	);
}

// A dead-lettered message has exhausted its retries. Log and meter it for operator
// visibility, then ack so it does not loop.
export function deadLetterEmail(msg, stats) {
	stats.emailDead = (stats.emailDead || 0) + 1;
	const to = msg.body && msg.body.to;
	// A recipient count, never an address: Workers Logs is not a mail log.
	console.log(JSON.stringify({ m: 'email-dead-letter', recipients: (Array.isArray(to) ? to : [to]).filter(Boolean).length, subject: String((msg.body && msg.body.subject) || '').slice(0, 80) || null }));
	msg.ack();
}

// The queue() consumer. One handler serves both the email queue and its dead-letter
// queue (the "-dlq" suffix). b-dosql only; harmless when no consumer is configured,
// since the runtime never calls it then.
export async function consumeEmailQueue(batch, env, stats) {
	if (isDeadLetterQueue(batch && batch.queue)) {
		for (const msg of batch.messages) deadLetterEmail(msg, stats);
		return;
	}
	for (const msg of batch.messages) await deliverQueuedEmail(msg, env, stats);
}
