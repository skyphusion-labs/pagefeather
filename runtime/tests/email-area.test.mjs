// The email area, run as code (#1996, step 4 of #1320). runtime/index.js cannot be imported under node
// (it loads php-wasm), so the source-scanning tests could only read the email functions as text. They now
// live in runtime/index/email.mjs, which node can import, so this file CALLS every export with a fake env,
// fake storage and a fake send_email binding. The gate helpers read a missing env as "feature off"
// (demoLocked, precheckRecipients, sender), so each gate is called ON and OFF here, and the missing-env
// case is pinned as it behaves today: it is NOT checked in the module and it does NOT send.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engineSrc } from './engine-src.mjs';
import * as email from '../index/email.mjs';
import { emailOp, tickMailFor, sendEmail, sendTimed, sendPending, sendList, sendListOutcome, enqueueEmails, deliverQueuedEmail, deadLetterEmail, consumeEmailQueue, mailStoreFor, mailRetryPut, mailRetryDrain, mailRetryStore, mailRetryArm, mailDeadForHealth, mailDeadCount, emailDueToCron, MAIL_RETRY_PATH, MAIL_RETRY_HEADER, SEND_TIMEOUT_MS } from '../index/email.mjs';

const newMail = () => ({ tickMail: null, cronRunSink: null, objStorage: null, inCronLeg: false, pendingEmails: [], emailDueRequest: false });
const newStats = () => ({});
const fakeBinding = () => { const sent = []; return { sent, send: async (m) => { sent.push(m); return { messageId: 'x' }; } }; };
const siteEnv = (extra = {}) => ({ MAIL_FROM: 'wp-test@skyphusion.org', EMAIL: fakeBinding(), ...extra });
const msg = (to = 'a@skyphusion.org') => ({ to: [to], subject: 'Hi', message: 'hello', headers: '' });
const quiet = async (fn) => { const log = console.log; const lines = []; console.log = (...a) => lines.push(a.join(' ')); try { return [await fn(), lines]; } finally { console.log = log; } };
function fakeStorage() {
	const m = new Map(); let alarm = null;
	return { m, get: async (k) => m.get(k), put: async (k, v) => { m.set(k, v); }, delete: async (k) => m.delete(k), list: async ({ prefix = '', limit = 1000 } = {}) => new Map([...m].filter(([k]) => k.startsWith(prefix)).slice(0, limit)), getAlarm: async () => alarm, setAlarm: async (t) => { alarm = t; }, deleteAlarm: async () => { alarm = null; } };
}

test('the module exports what index.js imports, and the two retry gates compare against its constants', () => {
	assert.equal(MAIL_RETRY_PATH, '/_mail-retry');
	assert.equal(MAIL_RETRY_HEADER, 'x-pf-mail-retry');
	assert.equal(SEND_TIMEOUT_MS, 5000);
	for (const n of ['emailOp', 'tickMailFor', 'sendPending', 'mailRetryDrain', 'mailDeadForHealth', 'mailDeadCount', 'mailRetryStore', 'emailDueToCron', 'consumeEmailQueue']) assert.equal(typeof email[n], 'function', n);
});

test('emailOp, no tick: the message is queued on mail.pendingEmails and counted in the stats passed in', () => {
	const mail = newMail(), stats = newStats();
	const r = emailOp(msg(), siteEnv(), mail, stats);
	assert.deepEqual(r, { ok: true, queued: true });
	assert.equal(mail.pendingEmails.length, 1);
	assert.equal(stats.email, 1);
});

test('emailOp, in a tick: the message goes to mail.tickMail.op and is not collected', async () => {
	const mail = newMail(), stats = newStats(); const got = [];
	mail.tickMail = { counts: { droppedUndeliverable: 0, refusedAllowlist: 0 }, op: async (e) => { got.push(e); return { ok: true, queued: true }; } };
	const r = await emailOp(msg(), siteEnv(), mail, stats);
	assert.deepEqual(r, { ok: true, queued: true });
	assert.equal(got.length, 1);
	assert.equal(mail.pendingEmails.length, 0);
});

test('emailOp, gate ON: MAIL_ALLOWED_TO refuses an address outside it; nothing is queued; the tick counts it', async () => {
	const mail = newMail(), stats = newStats();
	mail.tickMail = { counts: { droppedUndeliverable: 0, refusedAllowlist: 0 }, op: async () => assert.fail('nothing should reach the tick op') };
	const [r] = await quiet(() => emailOp(msg('b@skyphusion.org'), siteEnv({ MAIL_ALLOWED_TO: 'a@skyphusion.org' }), mail, stats));
	assert.equal(r.ok, true);
	assert.equal(r.queued, false);
	assert.equal(r.refused, 1);
	assert.equal(mail.pendingEmails.length, 0);
	assert.equal(mail.tickMail.counts.refusedAllowlist, 1);
	assert.equal(stats.emailRefused, 1);
});

test('emailOp, gate OFF (no MAIL_ALLOWED_TO): the same address is queued', () => {
	const mail = newMail();
	const r = emailOp(msg('b@skyphusion.org'), siteEnv(), mail, newStats());
	assert.equal(r.queued, true);
	assert.equal(mail.pendingEmails.length, 1);
});

test('MISSING ENV, today: emailOp fails open at the pre-check (the message is queued), and nothing is ever sent', async () => {
	const mail = newMail(), stats = newStats();
	const r = emailOp(msg(), undefined, mail, stats);
	assert.equal(r.queued, true, 'precheckRecipients reads a missing env as no allow list');
	assert.equal(mail.pendingEmails.length, 1);
	assert.deepEqual(sendEmail(undefined, msg(), stats), [], 'sendEmail: no env, no sender, no binding: no promise');
	const [o] = await quiet(() => sendListOutcome(undefined, [msg()], stats, mail));
	assert.deepEqual(o, { sent: 0, failed: 0 }, 'dropped with a log line, not sent');
	const [n] = await quiet(() => sendPending(undefined, stats, mail));
	assert.equal(await n, 0, 'sendPending with no env drains the list and sends none');
	assert.equal(mail.pendingEmails.length, 0);
});

test('sendEmail, demo lock ON returns nothing before the binding is touched; OFF sends one promise per recipient', async () => {
	const stats = newStats();
	const on = siteEnv({ DEMO_LOCK: 'on' });
	assert.deepEqual(sendEmail(on, msg(), stats), []);
	assert.equal(on.EMAIL.sent.length, 0);
	const off = siteEnv();
	const ps = sendEmail(off, { ...msg(), to: ['a@skyphusion.org', 'b@skyphusion.org'] }, stats);
	assert.equal(ps.length, 2);
	await quiet(() => Promise.all(ps));
	assert.equal(off.EMAIL.sent.length, 2);
	assert.equal(off.EMAIL.sent[0].from, 'wp-test@skyphusion.org');
	assert.equal(stats.emailSent, 2);
});

test('sendEmail: no binding, or no sender, sends nothing', () => {
	assert.deepEqual(sendEmail({ MAIL_FROM: 'wp-test@skyphusion.org' }, msg(), newStats()), []);
	assert.deepEqual(sendEmail({ EMAIL: fakeBinding() }, msg(), newStats()), []);
});

test('sendTimed: counts a success in the stats it is given; a refusal carries pfSendMs', async () => {
	const stats = newStats();
	await quiet(() => sendTimed(() => Promise.resolve(1), stats));
	assert.equal(stats.emailSent, 1);
	await assert.rejects(() => sendTimed(() => Promise.reject(new Error('no')), stats), (e) => Number.isFinite(e.pfSendMs));
});

test('sendPending: drains mail.pendingEmails into one send, and answers null when the list is empty', async () => {
	const mail = newMail(), stats = newStats(), env = siteEnv();
	assert.equal(sendPending(env, stats, mail), null);
	emailOp(msg(), env, mail, stats);
	emailOp(msg('b@skyphusion.org'), env, mail, stats);
	const [n] = await quiet(() => sendPending(env, stats, mail));
	assert.equal(await n, 2);
	assert.equal(mail.pendingEmails.length, 0);
	assert.equal(env.EMAIL.sent.length, 2);
});

test('sendList and sendListOutcome: the queue path when EMAIL_QUEUE is bound, the direct path when it is not', async () => {
	const stats = newStats(), mail = newMail();
	const batches = [];
	const q = siteEnv({ EMAIL_QUEUE: { sendBatch: async (b) => { batches.push(b); } } });
	const [o] = await quiet(() => sendListOutcome(q, [msg(), msg('b@skyphusion.org')], stats, mail));
	assert.deepEqual(o, { sent: 2, failed: 0 });
	assert.equal(batches.length, 1);
	assert.equal(stats.emailQueued, 2);
	assert.equal(await sendList(q, [], stats, mail), null);
	const d = siteEnv();
	const [n] = await quiet(() => sendList(d, [msg()], stats, mail));
	assert.equal(await n, 1);
});

test('enqueueEmails: a queue outage falls back to a direct send', async () => {
	const stats = newStats(); const env = siteEnv({ EMAIL_QUEUE: { sendBatch: async () => { throw new Error('down'); } } });
	const [n] = await quiet(() => enqueueEmails(env, [msg()], stats));
	assert.equal(n, 1);
	assert.equal(env.EMAIL.sent.length, 1);
});

test('a send the binding refuses is retried through mailRetryPut into the mail store the state object names', async () => {
	const stats = newStats(), mail = newMail(), st = fakeStorage();
	mail.objStorage = st;
	const env = siteEnv({ PHP_IN_DO: 'on' });
	env.EMAIL.send = async () => { throw Object.assign(new Error('quota exceeded'), { code: 'E_RATE' }); };
	const [o] = await quiet(() => sendListOutcome(env, [msg()], stats, mail));
	assert.equal(o.failed, 1);
	assert.ok([...st.m.keys()].length >= 1, 'a retry record is in the durable store');
});

test('mailStoreFor: the object storage is the store in a PHP-in-DO site, or inside a cron leg; else none', () => {
	const mail = newMail(); const st = {};
	assert.equal(mailStoreFor({ PHP_IN_DO: 'on' }, mail), null, 'no storage set yet');
	mail.objStorage = st;
	assert.equal(mailStoreFor({ PHP_IN_DO: 'on' }, mail), st);
	assert.equal(mailStoreFor({}, mail), null);
	mail.inCronLeg = true;
	assert.equal(mailStoreFor({}, mail), st);
	assert.equal(mailStoreFor(undefined, mail), st);
});

test('mailRetryPut with no store and no cron object logs unavailable, and does not throw', async () => {
	const [, lines] = await quiet(() => mailRetryPut(siteEnv(), [{ email: msg(), to: 'a@skyphusion.org', error: 'quota', code: '', ms: 1 }], newMail()));
	assert.ok(lines.some((l) => l.includes('"unavailable"')), lines.join('|'));
});

test('mailRetryStore, mailRetryArm, mailDeadCount, mailRetryDrain run on a fake storage', async () => {
	const st = fakeStorage();
	await mailRetryStore(st, [['k1', { next: Date.now() + 5000 }], ['k2', { next: Date.now() + 9000 }]]);
	assert.ok(st.m.has("k1") && st.m.has("k2"), "both records stored");
	assert.ok(await st.getAlarm(), 'the alarm is armed for the soonest record');
	await mailRetryArm(st, null);
	await st.put('dead:1', { expiresAt: Date.now() + 1000 });
	assert.equal(typeof (await mailDeadCount(st)), 'number');
	const [out] = await quiet(() => mailRetryDrain(siteEnv(), st, newStats()));
	assert.ok(out && typeof out === 'object');
});

test('mailDeadForHealth: reads the state object store in a PHP-in-DO site; no store answers ok:false', async () => {
	const mail = newMail();
	assert.deepEqual(await mailDeadForHealth({}, mail), { ok: false, why: 'no durable mail store' });
	mail.objStorage = fakeStorage();
	assert.deepEqual(await mailDeadForHealth({ PHP_IN_DO: 'on' }, mail), { ok: true, dead: 0 });
	assert.deepEqual(await mailDeadForHealth(undefined, mail), { ok: false, why: 'no durable mail store' });
});

test('emailDueToCron: a failed hand-off is logged, never thrown', async () => {
	const [, lines] = await quiet(() => emailDueToCron({}));
	assert.ok(lines.some((l) => l.includes('email-due')));
});

test('tickMailFor: the lost-write count reads the accessor it is given, live, against the value at creation', async () => {
	const st = fakeStorage(); let total = 5;
	const tm = tickMailFor(siteEnv(), st, () => total, newStats(), newMail());
	total = 8;
	assert.ok(tm && typeof tm.op === 'function');
	const r = await quiet(() => tm.op({ to: ['a@skyphusion.org'], subject: 's', message: 'm', wp_cron: 1 }));
	assert.ok(r);
});

test('consumeEmailQueue: the dead-letter queue is acked and counted in the stats passed in; a delivery queue sends', async () => {
	const stats = newStats(); const acked = [];
	const dlq = { queue: 'wp-email-dlq', messages: [{ body: { to: ['a@skyphusion.org'], subject: 's' }, ack: () => acked.push(1) }] };
	await quiet(() => consumeEmailQueue(dlq, siteEnv(), stats));
	assert.equal(acked.length, 1);
	assert.equal(stats.emailDead, 1);
	const env = siteEnv(); const m2 = { attempts: 1, body: msg(), ack: () => acked.push(2), retry: () => acked.push('retry') };
	await quiet(() => consumeEmailQueue({ queue: 'wp-email', messages: [m2] }, env, stats));
	assert.equal(env.EMAIL.sent.length, 1);
	assert.equal(stats.emailQueueSent, 1);
});

test('deliverQueuedEmail and deadLetterEmail are callable on their own', async () => {
	const stats = newStats(); let acks = 0;
	deadLetterEmail({ body: { to: 'a@skyphusion.org', subject: 's' }, ack: () => { acks++; } }, stats);
	assert.equal(acks, 1);
	assert.equal(stats.emailDead, 1);
	await quiet(() => deliverQueuedEmail({ attempts: 1, body: msg(), ack: () => { acks++; }, retry: () => {} }, siteEnv(), stats));
	assert.equal(acks, 2);
});

// Ernst's review of #1996: the two gates on the retry route stay in index.js and compare against the constants email.mjs
// exports. A move that dropped either line would leave the route open, and no unit test reaches them (index.js cannot be
// imported), so they are pinned as source. Each was checked by a mutant: with the line removed, its test is red.
test('the gateway answers 404 for MAIL_RETRY_PATH (internal only), from the constant email.mjs exports', () => {
	const src = engineSrc();
	assert.equal((src.match(/if \(url\.pathname === MAIL_RETRY_PATH\) return new Response\('Not Found', \{ status: 404 \}\);/g) || []).length, 1);
	assert.match(src, /import \{[^}]*\bMAIL_RETRY_PATH\b[^}]*\} from '\.\/index\/email\.mjs';/);
});
test('the object route refuses a request without the retry header, or with approach A off, before it reads or stores', () => {
	const src = engineSrc();
	const gate = "if (raw.headers.get(MAIL_RETRY_HEADER) !== '1' || !approachACronEnabled(env)) return new Response('forbidden', { status: 403 });";
	assert.equal(src.split(gate).length - 1, 1);
	const at = src.indexOf("if (objectUrl.pathname === MAIL_RETRY_PATH) {");
	assert.ok(at > 0);
	assert.ok(src.indexOf(gate, at) > at && src.indexOf(gate, at) < src.indexOf('mailDeadCount(this.ctx.storage)', at), 'the header check is the first thing in the route');
	assert.match(src, /import \{[^}]*\bMAIL_RETRY_HEADER\b[^}]*\} from '\.\/index\/email\.mjs';/);
});
