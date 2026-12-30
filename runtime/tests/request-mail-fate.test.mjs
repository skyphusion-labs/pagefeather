// #1633 (TM-WC1202-T3): a request's mail is decided AFTER its last failure point. #368 ruled HOLD (a mail must not confirm a
// change that was rolled back, and a retry must not send a second one), but index.js only held for the numeric memory loss.
// One test per row of the issue's table. Each row proves its FAULT FIRED (the answer is a failure, and an `email-held` event is
// the proof) and that 0 mails reach the send binding (a counting stub). The old decision (heldRequestMail with the numeric loss
// only, 0 here) is run on the same inputs to show it WOULD have sent: that is what the fault is.
import { engineSrc } from './engine-src.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMailGate, failedAnswerCount, holdPending } from '../mail-gate.mjs';
import { heldRequestMail, resetFailures, platformFailures, readRefusal, writeRefusal } from '../write-loss.mjs';

const MAILS = () => [{ to: ['a@example.com'], subject: 'Password Reset Request', as_action: 0 }];
const classify = { platformFailures, readRefusal, writeRefusal };
const INSERT = 'INSERT INTO wp_users (user_login) VALUES (?)';
const SELECT = 'SELECT option_value FROM wp_options WHERE option_name = ?';

// A request's gate over a counting send binding.
function rig(list = { pending: MAILS() }) {
	const sent = [];
	const events = [];
	const waited = [];
	const gate = createMailGate({
		peek: () => list.pending,
		clear: () => { list.pending = []; },
		send: () => { if (!list.pending.length) return null; const l = list.pending; list.pending = []; return Promise.resolve(sent.push(...l)); },
		waitUntil: (p) => waited.push(p),
		log: (e) => events.push(e),
	});
	return { gate, sent, events, waited, list, pending: () => list.pending };
}
// handle()'s decision, as index.js writes it: the numeric loss, then the answered-failure count.
function decide(failures, { sentOnce = false } = {}) {
	const lost = resetFailures(failures);
	const failedAnswer = lost ? 0 : failedAnswerCount(failures, classify);
	return { lost, failedAnswer, plan: heldRequestMail(MAILS(), lost || failedAnswer, { method: 'POST', path: '/wp-login.php', ...(lost ? {} : { why: 'statement-failure' }) }) };
}
// What index.js did before #1633 with the same failures: held only for the numeric memory loss.
const oldPlan = (failures) => heldRequestMail(MAILS(), resetFailures(failures), { method: 'POST', path: '/wp-login.php' });

const rows = [
	['platform statement failure that is not memory (storage reset text)', [{ sql: INSERT, error: 'Durable Object storage caused object to be reset' }]],
	['platform statement failure: busy / timeout', [{ sql: INSERT, error: 'SQLITE_BUSY: database is locked' }]],
	['refused write (#1579)', [{ sql: INSERT, error: 'string or blob too big' }]],
	['refused read (#836)', [{ sql: SELECT, error: 'LIKE or GLOB pattern too complex' }]],
];
for (const [name, failures] of rows) {
	test('#1633 row: ' + name + ': the fault fires, the old decision sent, the new one holds (0 mails, an email-held event)', () => {
		assert.equal(resetFailures(failures), 0, 'not the numeric memory loss, so the old path counted 0');
		assert.equal(oldPlan(failures).send.length, 1, 'THE FAULT: the old decision would send this mail');
		const { plan, failedAnswer } = decide(failures);
		assert.ok(failedAnswer > 0, 'the request answers a failure');
		assert.equal(plan.send.length, 0, '0 mails to the send binding');
		assert.equal(plan.events.length, 1);
		assert.equal(plan.events[0]['@event'], 'email-held');
		assert.equal(plan.events[0].why, 'statement-failure');
		assert.ok(!JSON.stringify(plan.events).includes('@example.com'), 'no address in the event');
	});
}
test('#1633 row: the numeric memory loss stays held as before (today behaviour, no why field)', () => {
	const failures = [{ sql: INSERT, error: 'Durable Object exceeded its memory limit' }];
	assert.ok(resetFailures(failures) > 0);
	const { plan } = decide(failures);
	assert.equal(plan.send.length, 0);
	assert.equal(plan.events[0].why, undefined);
	assert.equal(plan.events[0].lostWrites, resetFailures(failures));
});
test('#1633 a deterministic error that goes back to WordPress (no 5xx) keeps its mail; so does a request with no failure', () => {
	assert.equal(decide([{ sql: INSERT, error: 'no such table: wp_nope' }]).plan.send.length, 1);
	assert.equal(decide([]).plan.send.length, 1);
	assert.equal(failedAnswerCount([], classify), 0);
});

// The rows after handle(): the frame close and an ended run. handle() defers; the object releases or holds.
test('#1633 row: frame close fails (#1576): the fault fires, 0 mails sent, one email-held event', () => {
	const r = rig();
	r.gate.defer(); // handle() decided "send" and deferred it
	assert.equal(r.gate.deferred, true);
	// the fault: txnEndStrict failed, the request answers 500. index.js calls hold at that return.
	assert.equal(r.gate.hold('frame-close', { method: 'POST', path: '/wp-login.php' }), 1);
	assert.equal(r.gate.release(), false, 'a later release has nothing to send');
	assert.equal(r.pending().length, 0, 'the held mail is GONE from the list, so a later cron drain finds nothing (RV-1642 B2)');
	assert.equal(r.sent.length, 0, '0 mails to the send binding');
	assert.equal(r.events.length, 1);
	assert.equal(r.events[0]['@event'], 'email-held');
	assert.equal(r.events[0].why, 'frame-close');
});
test('#1633 row: the run ended (#1571), before or after handle returned: held', () => {
	for (const where of ['threw-in-handle', 'epoch-mismatch']) {
		const r = rig();
		if (where === 'epoch-mismatch') r.gate.defer();
		assert.equal(r.gate.hold('run-ended', { method: 'POST', path: '/x' }), 1, where);
		assert.equal(r.pending().length, 0, where + ': the list is empty after the hold');
		assert.equal(r.sent.length, 0, where);
		assert.equal(r.events[0].why, 'run-ended');
	}
});
test('#1633 row: the kill seam throws after handle (#1580): the finally holds a deferred mail', () => {
	const r = rig();
	r.gate.defer();
	// index.js finally: if (gate.deferred) hold('threw')
	if (r.gate.deferred) r.gate.hold('threw', { method: 'POST', path: '/x' });
	assert.equal(r.pending().length, 0, 'the list is empty after the hold');
	assert.equal(r.sent.length, 0);
	assert.equal(r.events[0].why, 'threw');
});
test('#1633 the success path: after the frame closed the deferred mail is released and sent once', async () => {
	const r = rig();
	r.gate.defer();
	assert.equal(r.gate.release(), true);
	assert.equal(r.waited.length, 1, 'the send promise was handed to waitUntil (RV-1642 G1)');
	await r.waited[0];
	assert.equal(r.sent.length, 1);
	assert.equal(r.gate.release(), false, 'not sent twice');
	assert.equal(r.events.length, 0, 'no hold event on a success');
});

// The wiring in index.js, one assertion per failure return (the unit rows above are only as good as these).
const src = engineSrc();
test('#1633 index.js: handle defers in an object and holds the answered-failure classes', () => {
	assert.match(src, /const failedAnswer = lost \? 0 : failedAnswerCount\(d\.failures, \{ platformFailures, readRefusal, writeRefusal \}\);/);
	assert.match(src, /heldRequestMail\(mailState\.pendingEmails, lost \|\| failedAnswer \|\| \(commitFailed \? 1 : 0\),/);
	assert.match(src, /else if \(ctx && ctx\.mailGate\) ctx\.mailGate\.defer\(\);/);
});
test('#1633 index.js: the object fetch creates a gate, holds on every failure return and releases after the frame close', () => {
	assert.match(src, /ctx\.mailGate = createMailGate\(\{/);
	assert.match(src, /ctx\.mailGate\.hold\(e && e\.runEnded \? 'run-ended' : 'threw'/);
	assert.match(src, /if \(myEpoch !== workerState\.runEpoch\) \{ ctx\.mailGate\.hold\('run-ended'/);
	assert.match(src, /ctx\.mailGate\.hold\('frame-close'/);
	assert.match(src, /if \(ctx\.mailGate\.deferred\) ctx\.mailGate\.hold\('threw'/);
	const holdAt = src.indexOf("ctx.mailGate.hold('frame-close'");
	const relAt = src.indexOf('ctx.mailGate.release();');
	assert.ok(holdAt > 0 && relAt > holdAt, 'the release comes after the frame-close failure return');
});

// RV-1642 B1: pendingEmails is the ISOLATE's list. A run the lock ended settles late, when the next run can already hold the list.
test('#1633 B1: an ended run\'s LATE settle does not clear the next request\'s mail (two gates over one list)', async () => {
	const list = { pending: [] };
	const A = rig(list);
	const B = rig(list);
	list.pending = MAILS(); // A called wp_mail, stalled, and was ended by the lock; abandonRun held A's mail (below), so the list is empty
	assert.equal(holdPending({ peek: () => list.pending, clear: () => { list.pending = []; }, log: () => {} }, 'run-ended', {}), 1, 'abandonRun holds the ended run\'s mail where it is ended');
	assert.equal(list.pending.length, 0);
	list.pending = [{ to: ['b@example.com'], subject: 'B: password reset', as_action: 0 }]; // B runs, calls wp_mail
	B.gate.defer();
	A.gate.defer();
	// A wakes late (RunEnded): the epoch moved, so it does not own the list.
	assert.equal(A.gate.hold('run-ended', { path: '/a' }, { owns: false }), 0, 'a late hold of an ended run logs and clears nothing');
	assert.equal(A.events.length, 0);
	assert.equal(list.pending.length, 1, 'B\'s mail is still in the list');
	assert.equal(B.gate.release(), true);
	await B.waited[0];
	assert.equal(B.sent.length, 1, 'B\'s mail is sent exactly once');
	assert.equal(B.events.length, 0);
});
test('#1633 B1: the OLD shape (a late hold that owns the list) drops the next request\'s mail: the fault, shown', () => {
	const list = { pending: [{ to: ['b@example.com'], subject: 'B: password reset', as_action: 0 }] };
	const A = rig(list);
	A.gate.defer();
	assert.equal(A.gate.hold('run-ended', { path: '/a' }), 1, 'owns by default: it clears B\'s mail');
	assert.equal(list.pending.length, 0);
	assert.equal(A.events[0].subject, 'B: password reset');
});
test('#1633 B1: an ended run\'s mail is held in abandonRun, so a cron drain cannot send it', () => {
	const at = src.indexOf('async function abandonRun(');
	const body = src.slice(at, src.indexOf('freeHead({ epoch: runEpoch });', at));
	assert.match(body, /runEpoch\+\+;\n\tholdEndedRunMail\(\);/, 'held right after the epoch moves, before any await');
	assert.match(src, /holdPending\(\{ peek: \(\) => mailState\.pendingEmails, clear: \(\) => \{ mailState\.pendingEmails = \[\]; \}/);
});
test('#1633 B1: the late paths do not own the list when the epoch moved', () => {
	assert.match(src, /ctx\.mailGate\.hold\(e && e\.runEnded \? 'run-ended' : 'threw', \{ method: req\.method, path: url\.pathname \}, \{ owns: myEpoch === workerState\.runEpoch \}\)/);
	assert.match(src, /ctx\.mailGate\.hold\('run-ended', \{ method: req\.method, path: url\.pathname \}, \{ owns: false \}\)/);
	assert.match(src, /if \(ctx\.mailGate\.deferred\) ctx\.mailGate\.hold\('threw', \{ method: req\.method, path: url\.pathname \}, \{ owns: myEpoch === workerState\.runEpoch \}\)/);
});

test('request mail state is guarded after the body read and before the mail decision', () => {
	const src = engineSrc();
	assert.match(src, /body = await phpRequestBody\(req\);[^\n]*\n\s*\}\n\s*if \(runEpochAtStart !== workerState\.runEpoch\) throw new RunEnded\(\);\n[^]*?mailState\.pendingEmails = \[\];/);
	assert.match(src, /if \(runEpochAtStart !== workerState\.runEpoch\) throw new RunEnded\(\);\n\s*if \(mailState\.pendingEmails\.length\) \{/);
});
