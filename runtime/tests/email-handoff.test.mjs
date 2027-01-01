// A cron tick killed by an isolate reset must not lose an order email, or send one twice (#362).
//
// The tick here is a model of the real one, step for step: runCron's stale-claim release and claim,
// then Action Scheduler's process_action as WooCommerce 11.4.2 ships it (get_status, begin_execute,
// log_execution, which THROWS when its UPDATE fails, execute, after_execute, mark_complete, and
// mark_failure on any throw), then the WP-Cron leg (reschedule, unschedule, run). Every statement
// goes through one counter, and the isolate memory reset is injected at EVERY statement position:
//   soft  the reset fails that statement and every later one, and PHP keeps running (path B);
//   hard  the reset kills the whole alarm invocation at that statement (path A).
// The mail goes through the REAL createTickMail and tickEmailDecision (email-handoff.mjs). Later
// ticks run with no reset until nothing is left to do, and the cleaner marks an orphaned
// in-progress action failed, as ActionScheduler_QueueCleaner::mark_failures does.
//
// - The reproduction (the pre-#362 drain: the op only collects, the alarm sends after runCron): a
//   hard reset after an email action completed leaves it complete with its mail never sent.
// - The fix: the op hands the mail off before PHP goes on, and holds only a mail whose work will
//   run again. At every reset position, in both modes: no mail is sent twice, and no action ends
//   complete without its mail.
import { engineSrc } from './engine-src.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createTickMail, tickEmailDecision, emailActionId, emailDedupeKey, DEDUPE_PREFIX, HANDOFF, HOLD } from '../email-handoff.mjs';

const RESET = "Durable Object's isolate exceeded its memory limit and was reset.";
class Killed extends Error {}

// The durable state that survives a reset: actions, the WP-Cron schedule, and what was delivered.
function newSite({ emails = 2, wpCronMail = true } = {}) {
	const actions = new Map();
	for (let i = 1; i <= emails; i++) actions.set(100 + i, { status: 'pending', claim: 0 });
	return { actions, cron: wpCronMail ? ['wc_admin_digest'] : [], delivered: [] };
}

// One tick. resetAt: the statement number (1-based) where the reset hits, or Infinity. legacy: the
// pre-#362 mail path (collect, then drain after runCron).
async function runTick(site, { resetAt = Infinity, mode = 'soft', legacy = false } = {}) {
	let n = 0;
	let lost = 0;
	let dead = false;
	const stmt = (apply) => {
		n++;
		if (n >= resetAt) {
			if (mode === 'hard') throw new Killed('reset at ' + n);
			dead = true;
		}
		if (dead) {
			lost++;
			return false;
		}
		const r = apply();
		return r === undefined ? true : r;
	};
	// The durable queue: a send that returned is delivered whatever happens to the tick after it.
	const handoff = async (email) => {
		site.delivered.push(email);
		return 1;
	};
	const pending = [];
	const mail = createTickMail({ handoff, lostWrites: () => lost });
	const ctx = { as_action: 0, wp_cron: 0 };
	const wpMail = async (subject) => {
		const email = { to: ['a@example.com'], subject, as_action: ctx.as_action, wp_cron: ctx.wp_cron };
		if (legacy) pending.push(email);
		else await mail.op(email);
	};
	const fail = (id) => stmt(() => { site.actions.get(id).status = 'failed'; });

	// runCron: release stale claims on PENDING actions only, then claim the pending ones.
	stmt(() => { for (const a of site.actions.values()) if (a.status === 'pending') a.claim = 0; });
	const claimed = [];
	stmt(() => { for (const [id, a] of site.actions) if (a.status === 'pending' && !a.claim) { a.claim = 1; claimed.push(id); } });
	for (const id of claimed) {
		// ActionScheduler_Abstract_QueueRunner::process_action, WooCommerce 11.4.2.
		try {
			let status = null;
			stmt(() => { status = site.actions.get(id).status; });
			if (status === null) throw new Error('Invalid action ID. No status found.');
			if (status !== 'pending') continue;
			ctx.as_action = id; // action_scheduler_begin_execute (wp-mail-queue.php)
			if (!stmt(() => { const a = site.actions.get(id); a.status = 'in-progress'; })) throw new Error('Unable to update the status of action ' + id);
			stmt(() => {}); // the email action loads the order
			await wpMail('Order ' + id);
			ctx.as_action = 0; // action_scheduler_after_execute
			if (!stmt(() => { site.actions.get(id).status = 'complete'; })) throw new Error('unable to mark complete');
		} catch (e) {
			if (e instanceof Killed) throw e;
			fail(id);
			ctx.as_action = 0; // action_scheduler_failed_execution
		}
	}
	stmt(() => { for (const a of site.actions.values()) a.claim = 0; }); // release_claim
	// The WP-Cron leg: unschedule first, then run. The tag says whether the unschedule was saved.
	for (const hook of [...site.cron]) {
		const ok = stmt(() => { site.cron = site.cron.filter((h) => h !== hook); });
		ctx.wp_cron = ok ? 1 : -1;
		await wpMail('Digest ' + hook);
		ctx.wp_cron = 0;
	}
	stmt(() => {}); // the backlog count
	// The alarm after runCron returned. The legacy drain sent everything it collected.
	if (legacy) for (const e of pending) site.delivered.push(e);
	return { lost, counts: mail.counts };
}

// Ticks until nothing is left. The first may reset; a hard reset kills that tick. Between ticks the
// cleaner marks an orphaned in-progress action failed (it is never retried).
async function runSite(site, first) {
	try {
		await runTick(site, first);
	} catch (e) {
		if (!(e instanceof Killed)) throw e;
	}
	for (const a of site.actions.values()) if (a.status === 'in-progress') a.status = 'failed';
	for (let i = 0; i < 5; i++) await runTick(site, { legacy: first.legacy });
	return site;
}

const sends = (site, subject) => site.delivered.filter((e) => e.subject === subject).length;

// The statements of one tick with no reset: the positions to inject a reset at.
async function statementCount() {
	let max = 0;
	for (let r = 1; r < 100; r++) {
		const site = newSite();
		try {
			await runTick(site, { resetAt: r, mode: 'hard' });
			max = r - 1;
			break;
		} catch (e) {
			if (!(e instanceof Killed)) throw e;
		}
	}
	return max;
}

test('the model tick has the statements the reset is injected at', async () => {
	// 2 claim statements, 4 per email action (2), release_claim, the unschedule, the backlog count.
	assert.equal(await statementCount(), 13);
});

test('THE REPRODUCTION (path A): with the pre-#362 drain, a hard reset after the action completed loses its mail', async () => {
	// Statements: 1 release, 2 claim, 3 status 101, 4 in-progress 101, 5 load, 6 complete 101, 7 status 102 ...
	const site = await runSite(newSite(), { resetAt: 7, mode: 'hard', legacy: true });
	assert.equal(site.actions.get(101).status, 'complete');
	assert.equal(sends(site, 'Order 101'), 0, 'complete, never sent: the #362 loss');
});

test('THE REPRODUCTION (path B): with the pre-#362 drain, a soft reset before the WP-Cron unschedule sends its mail twice', async () => {
	const site = newSite({ emails: 0 });
	// 1 release, 2 claim, 3 release_claim, 4 unschedule.
	await runSite(site, { resetAt: 4, mode: 'soft', legacy: true });
	assert.equal(sends(site, 'Digest wc_admin_digest'), 2);
});

test('FIXED (path A): a mail handed off before a hard reset is delivered, once', async () => {
	const site = await runSite(newSite(), { resetAt: 7, mode: 'hard' });
	assert.equal(site.actions.get(101).status, 'complete');
	assert.equal(sends(site, 'Order 101'), 1);
	assert.equal(sends(site, 'Order 102'), 1, 'the next tick runs the other action');
});

test('FIXED (path B): no send from a tick whose writes were lost when the work runs again', async () => {
	const site = newSite({ emails: 0 });
	await runSite(site, { resetAt: 4, mode: 'soft' });
	assert.equal(sends(site, 'Digest wc_admin_digest'), 1, 'held in the reset tick, sent by the rerun');
});

test('FIXED (A does not open B): an order email whose in-progress write landed is handed off after a soft reset', async () => {
	// Reset at 5 (the order load): the in-progress write (4) landed, PHP goes on, mark_complete fails.
	const site = await runSite(newSite(), { resetAt: 5, mode: 'soft' });
	assert.equal(site.actions.get(101).status, 'failed', 'never retried: the cleaner fails it');
	assert.equal(sends(site, 'Order 101'), 1, 'its one send; holding it would lose it');
});

test('FIXED: at every reset position, soft and hard, no mail is sent twice and no action is complete without its mail', async () => {
	const max = await statementCount();
	let cases = 0;
	for (const mode of ['soft', 'hard'])
		for (let r = 1; r <= max + 1; r++) {
			const site = await runSite(newSite(), { resetAt: r, mode });
			for (const [id, a] of site.actions) {
				const s = sends(site, 'Order ' + id);
				assert.ok(s <= 1, `${mode} reset at ${r}: action ${id} sent ${s} times`);
				if (a.status === 'complete') assert.equal(s, 1, `${mode} reset at ${r}: action ${id} complete, sent ${s}`);
			}
			assert.ok(sends(site, 'Digest wc_admin_digest') <= 1, `${mode} reset at ${r}: digest sent twice`);
			if (mode === 'soft') assert.equal(sends(site, 'Digest wc_admin_digest'), 1, `soft reset at ${r}: digest lost`);
			cases++;
		}
	assert.equal(cases, 28, 'ran ' + cases + ' cases: 14 positions (13 statements and none), 2 modes');
});

test('the one loss left (parked): a hard reset inside an action before its mail fails the action, visibly', async () => {
	// Reset at 5: in-progress landed, the isolate dies before the mail. The cleaner fails the action.
	const site = await runSite(newSite(), { resetAt: 5, mode: 'hard' });
	assert.equal(site.actions.get(101).status, 'failed');
	assert.equal(sends(site, 'Order 101'), 0);
});

test('tickEmailDecision: an action mail is always handed off; a WP-Cron mail by its tag; other mail held after a reset', () => {
	assert.equal(tickEmailDecision({ as_action: 7 }, 0), HANDOFF);
	assert.equal(tickEmailDecision({ as_action: 7 }, 3), HANDOFF);
	assert.equal(tickEmailDecision({ wp_cron: 1 }, 3), HANDOFF);
	assert.equal(tickEmailDecision({ wp_cron: -1 }, 0), HOLD);
	assert.equal(tickEmailDecision({}, 0), HANDOFF);
	assert.equal(tickEmailDecision({}, 1), HOLD);
	assert.equal(tickEmailDecision(null, 0), HANDOFF);
	assert.equal(emailActionId({ as_action: '12' }), 12);
	assert.equal(emailActionId({ as_action: -1 }), 0);
	assert.equal(emailActionId(undefined), 0);
});

test('createTickMail counts and logs each decision; a handoff that throws is reported, not swallowed', async () => {
	const lines = [];
	let lost = 0;
	const sent = [];
	const m = createTickMail({ handoff: async (e) => { if (e.subject === 'boom') throw new Error('queue down'); sent.push(e); return e.subject === 'slow' ? 'bounded' : 1; }, lostWrites: () => lost, log: (o) => lines.push(o) });
	assert.deepEqual(await m.op({ subject: 'a', as_action: 5 }), { ok: true, queued: true });
	assert.deepEqual(await m.op({ subject: 'slow' }), { ok: true, queued: true });
	lost = 2;
	assert.deepEqual(await m.op({ subject: 'b' }), { ok: true, queued: false, held: true });
	const f = await m.op({ subject: 'boom', as_action: 6 });
	assert.equal(f.ok, false);
	assert.deepEqual(m.counts, { handedOff: 2, held: 1, failed: 1, bounded: 1, deduped: 0, sendFailed: 0, droppedUndeliverable: 0, refusedAllowlist: 0 });
	assert.equal(m.lostWritesSeen(), 2);
	assert.deepEqual(sent.map((e) => e.subject), ['a', 'slow']);
	assert.deepEqual(lines.map((l) => l['@event']), ['email-handoff', 'email-handoff', 'email-held', 'email-handoff']);
	assert.equal(lines[0].as_action, 5, 'the dedupe key is logged');
});

// The glue in index.js: the op goes to the tick's handoff, and only for runCron's own PHP run.
const src = engineSrc();
const fnBody = (name) => {
	const a = src.indexOf('function ' + name + '(');
	assert.ok(a >= 0, name + ' is in index.js');
	return src.slice(a, src.indexOf('\n}\n', a));
};
test('index.js: in a tick the email op hands off before it would collect; a request still collects', () => {
	const op = fnBody('emailOp');
	// #1135: the recipients are pre-checked first; then a tick hands off (tickMail.op) before a request would collect.
	assert.ok(op.indexOf('tickMail.op(toSend)') >= 0);
	assert.ok(op.indexOf('tickMail.op(toSend)') < op.indexOf('pendingEmails.push(toSend)'));
	assert.ok(src.includes('if (m.email) return JSON.stringify(await emailOp(m.email, workerState.ENV, mailState, stats));'), 'PHP waits for the handoff');
});
test('index.js: runCron sets the tick mail inside its withPhp turn and always clears it; the alarm and /_runcron pass one', () => {
	const rc = src.slice(src.indexOf('async function runCron('), src.indexOf('}, { held });', src.indexOf('async function runCron(')) + '}, { held });'.length);
	const w = rc.indexOf('return x.withPhp(async () => {');
	assert.ok(w >= 0);
	assert.ok(rc.indexOf('x.setTickMail(mail);') > w);
	assert.ok(/\} finally \{[^{}]*if \(runEpochAtStart === x\.runEpoch\(\)\) \{\s*x\.setTickMail\(null\);/.test(rc)); // #4966: not for an ended run
	// #603 (B): both pass a function, so the runtime is resolved inside runCron's PHP lock; #720: /_runcron holds it
	assert.ok(src.includes('cr = await runCron(() => (rt.bootPromise ??= boot(cronOrigin)), cleanDue, mail, { frame: { env: this.env, sql, storage: this.ctx.storage, realTxn, ctx: this.ctx } }, x);'), 'the alarm'); // #5250: x is cronCtx, with the lock replaced for a leg that waits
	assert.ok(src.includes('const r = await runCron(() => (rt.bootPromise ??= boot(origin)), false, mail, { held: true }, cronCtx);'), '/_runcron');
	assert.ok(src.includes('resetFailTotal += resetFailures([f]);'));
	assert.equal((src.match(/stats\.failures\.push\(/g) || []).length, 1, 'every failure is counted through noteFailure');
});

// wp-mail-queue.php: the real mu-plugin, run by the php CLI with a stub hook API, tags each message.
test('wp-mail-queue.php tags a mail with the running action, and with the WP-Cron saved flag', (t) => {
	if (spawnSync('php', ['-v']).status !== 0) return t.skip('php CLI not found');
	const dir = mkdtempSync(join(tmpdir(), 'mailq-'));
	try {
		const plugin = new URL('../php/wp-mail-queue.php', import.meta.url).pathname;
		const php = `<?php
			$hooks = array(); $sent = array();
			function add_action( $h, $f, $p = 10, $n = 1 ) { global $hooks; $hooks[ $h ][] = $f; }
			function apply_filters( $h, $v, ...$a ) { return $v; }
			function do_action( $h, ...$a ) { global $hooks; foreach ( isset( $hooks[ $h ] ) ? $hooks[ $h ] : array() as $f ) { $f( ...$a ); } }
			function wp_json_encode( $v ) { return json_encode( $v ); }
			function post_message_to_js( $m ) { global $sent; $sent[] = json_decode( $m, true )['email']; return '{}'; }
			define( 'SKYPHUSION_ASYNC_EMAIL', true );
			require ${JSON.stringify(plugin)};
			wp_mail( 'a@example.com', 'outside', 'x' );
			do_action( 'action_scheduler_begin_execute', 55, 'ctx' );
			wp_mail( 'a@example.com', 'inside', 'x' );
			do_action( 'action_scheduler_after_execute', 55, null, 'ctx' );
			wp_mail( 'a@example.com', 'after', 'x' );
			do_action( 'action_scheduler_begin_execute', 56, 'ctx' );
			do_action( 'action_scheduler_failed_execution', 56, null, 'ctx' );
			wp_mail( 'a@example.com', 'afterfail', 'x' );
			$GLOBALS['skyphusion_mail_wp_cron'] = -1; wp_mail( 'a@example.com', 'cron', 'x' ); $GLOBALS['skyphusion_mail_wp_cron'] = 0;
			echo json_encode( $sent );`;
		const f = join(dir, 't.php');
		writeFileSync(f, php);
		const r = spawnSync('php', [f], { encoding: 'utf8' });
		assert.equal(r.status, 0, r.stderr + r.stdout);
		const got = JSON.parse(r.stdout).map((e) => [e.subject, e.as_action, e.wp_cron]);
		assert.deepEqual(got, [['outside', 0, 0], ['inside', 55, 0], ['after', 0, 0], ['afterfail', 0, 0], ['cron', 0, -1]]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// runCron's WP-Cron leg: the REAL rendered script, run by the php CLI against stubs (as
// cron-run-queue.test.mjs does). The event sees the saved flag its mail will carry.
const rcAt = src.indexOf('async function runCron(');
const tplOpen = src.indexOf('php.run({ code: `', rcAt) + 'php.run({ code: `'.length;
const tpl = src.slice(tplOpen, src.indexOf('` });', tplOpen));
const renderCron = () => new Function('actions', 'wpEvents', 'cleanDue', 'x', 'return `' + tpl + '`;')(1, 1, false, { getEnv: () => ({}) });
const CRON_STUBS = `<?php
$GLOBALS['seen'] = array(); $GLOBALS['mailq_hooks'] = array();
function add_action( $h, $f ) { $GLOBALS['mailq_hooks'][ $h ][] = $f; }
function remove_all_actions( $h ) { unset( $GLOBALS['mailq_hooks'][ $h ] ); }
function add_filter( $h, $f ) {}
function remove_filter( $h, $f ) {}
function do_action_ref_array( $h, $args ) { foreach ( isset( $GLOBALS['mailq_hooks'][ $h ] ) ? $GLOBALS['mailq_hooks'][ $h ] : array() as $f ) { call_user_func_array( $f, $args ); } }
function wp_cache_flush_runtime() {}
function wp_unschedule_event( $ts, $h, $a ) { return '1' === getenv( 'STUB_UNSCHED_OK' ); }
function wp_reschedule_event( $ts, $s, $h, $a, $i = 0 ) { return '1' === getenv( 'STUB_RESCHED_OK' ); }
function _get_cron_array() { return array( time() - 60 => array( 'wc_admin_digest' => array( 'k' => array( 'schedule' => getenv( 'STUB_SCHEDULE' ) ?: false, 'args' => array() ) ) ) ); }
add_action( 'wc_admin_digest', function () { $GLOBALS['seen'][] = $GLOBALS['skyphusion_mail_wp_cron']; } );
register_shutdown_function( function () { $GLOBALS['seen'][] = $GLOBALS['skyphusion_mail_wp_cron']; fwrite( STDERR, json_encode( $GLOBALS['seen'] ) ); } );
`;
function runCronLeg(envs) {
	const d = mkdtempSync(join(tmpdir(), 'mail-cron-'));
	try {
		writeFileSync(join(d, 'stubs.php'), CRON_STUBS);
		writeFileSync(join(d, 'cron.php'), renderCron().replace("require '/wordpress/wp-load.php';", "require '" + join(d, 'stubs.php') + "';"));
		const r = spawnSync('php', ['-n', join(d, 'cron.php')], { env: { ...process.env, ...envs }, encoding: 'utf8' });
		assert.equal(r.status, 0, r.stderr + r.stdout);
		return JSON.parse(r.stderr);
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
}
test('runCron: an event whose unschedule was saved runs with wp_cron 1, and the flag is cleared after it', (t) => {
	if (spawnSync('php', ['-v']).status !== 0) return t.skip('php CLI not found');
	assert.deepEqual(runCronLeg({ STUB_UNSCHED_OK: '1' }), [1, 0]);
});
test('runCron: an event whose unschedule failed (a reset) runs with wp_cron -1, so its mail is held', (t) => {
	if (spawnSync('php', ['-v']).status !== 0) return t.skip('php CLI not found');
	assert.deepEqual(runCronLeg({ STUB_UNSCHED_OK: '0' }), [-1, 0]);
});
test('runCron: a recurring event whose reschedule failed runs with wp_cron -1', (t) => {
	if (spawnSync('php', ['-v']).status !== 0) return t.skip('php CLI not found');
	assert.deepEqual(runCronLeg({ STUB_UNSCHED_OK: '1', STUB_RESCHED_OK: '0', STUB_SCHEDULE: 'hourly' }), [-1, 0]);
	assert.deepEqual(runCronLeg({ STUB_UNSCHED_OK: '1', STUB_RESCHED_OK: '1', STUB_SCHEDULE: 'hourly' }), [1, 0]);
});

// The dedupe key is ENFORCED at the handoff (#370). A Map stands in for the object's durable storage.
const store = () => { const m = new Map(); return { m, seen: async (k) => m.has(k), mark: async (k) => { m.set(k, Date.now()); } }; };
const order = (subject, to = 'c@example.com', as_action = 9) => ({ subject, to: [to], as_action });
test('THE RETRY CASE: a second handoff of the same action and message is dropped (enforced)', async () => {
	const st = store(); const sent = [];
	const m1 = createTickMail({ handoff: async (e) => { sent.push(e); return 1; }, lostWrites: () => 0, seen: st.seen, mark: st.mark });
	assert.deepEqual(await m1.op(order('Your order')), { ok: true, queued: true });
	// A later tick (a retry of the same action, as #367 would do) with the same durable storage.
	const m2 = createTickMail({ handoff: async (e) => { sent.push(e); return 1; }, lostWrites: () => 0, seen: st.seen, mark: st.mark });
	assert.deepEqual(await m2.op(order('Your order')), { ok: true, queued: false, deduped: true });
	assert.equal(sent.length, 1);
	assert.equal(m2.counts.deduped, 1);
});
test('one action sends two mails (admin new-order and customer processing): both go, neither is a duplicate', async () => {
	const st = store(); const sent = [];
	const m = createTickMail({ handoff: async (e) => { sent.push(e); return 1; }, lostWrites: () => 0, seen: st.seen, mark: st.mark });
	await m.op(order('[Store]: New order #3517', 'admin@example.com'));
	await m.op(order('Your Store order has been received!', 'buyer@example.com'));
	assert.equal(sent.length, 2);
	assert.equal(st.m.size, 2);
});
test('a mail with no action id is never deduped, and has no key', async () => {
	const st = store(); const sent = [];
	const m = createTickMail({ handoff: async (e) => { sent.push(e); return 1; }, lostWrites: () => 0, seen: st.seen, mark: st.mark });
	await m.op({ subject: 'digest', to: ['a@example.com'], wp_cron: 1 });
	await m.op({ subject: 'digest', to: ['a@example.com'], wp_cron: 1 });
	assert.equal(sent.length, 2);
	assert.equal(await emailDedupeKey({ subject: 'digest', to: ['a@example.com'] }), null);
});
test('a storage error never stops a send: seen throws -> sent; mark throws -> still ok', async () => {
	const sent = []; const lines = [];
	const m = createTickMail({ handoff: async (e) => { sent.push(e); return 1; }, lostWrites: () => 0, log: (o) => lines.push(o),
		seen: async () => { throw new Error("Durable Object's isolate exceeded its memory limit and was reset."); }, mark: async () => { throw new Error('reset'); } });
	assert.deepEqual(await m.op(order('Your order')), { ok: true, queued: true });
	assert.equal(sent.length, 1);
	assert.deepEqual(lines.filter((l) => l['@event'] === 'email-dedupe').map((l) => l.error.split(':')[0]), ['seen', 'mark']);
});
test('the key: mail-sent:<action id>:<16 hex>, the same for reordered or re-cased recipients, different for another subject', async () => {
	const k1 = await emailDedupeKey({ as_action: 42, to: ['B@x.com', 'a@x.com'], subject: 's' });
	const k2 = await emailDedupeKey({ as_action: 42, to: ['a@x.com', 'b@x.com'], subject: 's' });
	const k3 = await emailDedupeKey({ as_action: 42, to: ['a@x.com', 'b@x.com'], subject: 't' });
	assert.match(k1, /^mail-sent:42:[0-9a-f]{16}$/);
	assert.equal(k1, k2);
	assert.notEqual(k1, k3);
	assert.ok(k1.startsWith(DEDUPE_PREFIX));
});
test('the queue consumer does not dedupe: the handoff does, before the queue (a queue redelivery is not covered)', () => {
	const consumer = readFileSync(new URL('../email-queue.mjs', import.meta.url), 'utf8') + fnBody('deliverQueuedEmail') + fnBody('consumeEmailQueue');
	assert.ok(!consumer.includes('as_action'));
});
test('index.js: the tick handoff dedupes on the object storage, the alarm and /_runcron pass it, and the markers are pruned', () => {
	const tm = fnBody('tickMailFor');
	assert.ok(tm.includes('seen: st ? async (key) => (await st.get(key)) !== undefined : null'));
	assert.ok(tm.includes('mark: st ? (key) => st.put(key, Date.now()) : null'));
	// #5250: a leg that waited in the queue counts from its own start (failFrom), 0 otherwise
	assert.ok(src.includes('mail = tickMailFor(this.env, this.ctx.storage, () => (failFrom === null ? 0 : workerState.resetFailTotal - failFrom), stats, mailState);'));
	assert.ok(src.includes('const mail = tickMailFor(env, dbState.sqlStorage, () => workerState.resetFailTotal, stats, mailState);'));
	assert.ok(src.includes('await pruneDedupe(this.ctx.storage, Date.now(), Number(this.env.DEDUPE_TTL_MS || 14 * 86400000));'));
});
test('pruneDedupe (the real function from index.js): deletes expired markers only, at most 128, and never throws', async () => {
	const body = src.slice(src.indexOf('async function pruneDedupe('), src.indexOf('\n}\n', src.indexOf('async function pruneDedupe(')) + 2);
	const prune = new Function('DEDUPE_PREFIX', body + '\nreturn pruneDedupe;')(DEDUPE_PREFIX);
	const now = 10 * 86400000, ttl = 86400000;
	const m = new Map([['mail-sent:1:a', now - 2 * ttl], ['mail-sent:2:b', now - 1000], ['other', 0]]);
	const st = { list: async ({ prefix, limit }) => { assert.ok(limit <= 128); return new Map([...m].filter(([k]) => k.startsWith(prefix)).slice(0, limit)); }, delete: async (ks) => { assert.ok(ks.length <= 128); ks.forEach((k) => m.delete(k)); } };
	assert.equal(await prune(st, now, ttl), 1);
	assert.deepEqual([...m.keys()], ['mail-sent:2:b', 'other']);
	assert.equal(await prune({ list: async () => { throw new Error('reset'); } }, now, ttl), 0);
});
test('the residual, stated for #367: when a soft reset fails the mark write, a later retry of that action sends again', async () => {
	// The mail left, but the storage was already dead, so the marker never landed. A retry that #367
	// adds must therefore also require evidence the mail did NOT leave, not only the missing marker.
	const st = store(); const sent = [];
	const dead = createTickMail({ handoff: async (e) => { sent.push(e); return 1; }, lostWrites: () => 3, seen: st.seen, mark: async () => { throw new Error('reset'); } });
	await dead.op(order('Your order'));
	const retry = createTickMail({ handoff: async (e) => { sent.push(e); return 1; }, lostWrites: () => 0, seen: st.seen, mark: st.mark });
	await retry.op(order('Your order'));
	assert.equal(sent.length, 2, 'the known window: a duplicate, never a loss');
});

// strummer on cf759hx (#1088 B, A_CRON=1): the order email's leg logged "email send: 1 of 1 failed", while the tick's mail
// summary said handedOff 1, failed 0. The handoff resolved (the failed recipient went to the #1057 retry store, durably),
// so createTickMail counted it as handed off and never said the send failed. The reason was not logged at all (#104: a
// loud failure, with its reason; #856: a refused send is logged and counted). A handoff that resolves { sendFailed: n }
// now counts it separately and says so on its line; the message is still handed off (it is in the retry store).
test('#1088 B: a handoff whose send failed (into the retry store) counts sendFailed and says so; handedOff stays true', async () => {
	const lines = [];
	const tm = createTickMail({ handoff: async () => ({ sent: 0, sendFailed: 1 }), lostWrites: () => 0, log: (o) => lines.push(o) });
	const r = await tm.op({ to: ['a@example.org'], subject: 's', message: 'm', wp_cron: 1 });
	assert.equal(r.ok, true, 'the mail is durable (retry store): PHP is not told it failed');
	assert.equal(tm.counts.handedOff, 1);
	assert.equal(tm.counts.sendFailed, 1);
	assert.equal(tm.counts.failed, 0, 'failed stays the count of handoffs that threw');
	const h = lines.find((o) => o.m === 'email-handoff');
	assert.equal(h.sendFailed, 1);
});
test('#1088 B: a plain numeric handoff result (the old shape) still counts as before', async () => {
	const tm = createTickMail({ handoff: async () => 1, lostWrites: () => 0 });
	await tm.op({ to: ['a@example.org'], subject: 's', message: 'm', wp_cron: 1 });
	assert.equal(tm.counts.handedOff, 1);
	assert.equal(tm.counts.sendFailed, 0);
});
test('#1088 B index.js: each failed recipient is logged with its reason (scrubbed) and domain; the tick handoff passes sendFailed', () => {
	const src = engineSrc();
	assert.match(src, /'@event': 'email-send-failed', m: 'email-send-failed', reason: scrub\(f\.error\), domain: domainOfAddress\(f\.to\),(?: ms: f\.ms,)? retry: permanentRefusal\(f\.code \? \{ code: f\.code, message: f\.error \} : f\.error\) \? 'dead' : 'queued'/);
	assert.match(src, /const sp = sendListOutcome\(env, \[email\], stats, mail\);/);
	assert.match(src, /return \{ sent: o\.sent, sendFailed: o\.failed[,}]/);
});

// #1135: a refused send must reach WordPress (wp_mail returns false and fires wp_mail_failed, php/wp-mail-queue.php), so
// the op's reply to PHP carries the refusal: how many recipients were refused, of how many, and the scrubbed reason.
test('#1135 a refused send: the reply to PHP says refused, of how many, and why; a clean send says nothing extra', async () => {
	const tm = createTickMail({ handoff: async () => ({ sent: 1, sendFailed: 1, of: 2, reason: 'destination address is not allowed' }), lostWrites: () => 0 });
	const r = await tm.op({ to: ['a@example.com', 'b@example.com'], subject: 's', message: 'm' });
	assert.deepEqual(r, { ok: true, queued: true, refused: 1, of: 2, reason: 'destination address is not allowed', retry: true });
	const ok = createTickMail({ handoff: async () => ({ sent: 1, sendFailed: 0, of: 1, reason: null }), lostWrites: () => 0 });
	assert.deepEqual(await ok.op({ to: ['a@example.com'], subject: 's', message: 'm' }), { ok: true, queued: true });
	const bounded = createTickMail({ handoff: async () => 'bounded', lostWrites: () => 0 });
	assert.deepEqual(await bounded.op({ to: ['a@example.com'], subject: 's', message: 'm' }), { ok: true, queued: true }, 'in flight at the bound: not known refused');
});
test('#1135 the tick handoff passes the outcome on: index.js tickMailFor returns of and reason, and sendListOutcome scrubs the reason', async () => {
	const { readFileSync } = await import('node:fs');
	const src = engineSrc();
	assert.match(src, /return \{ sent: o\.sent, sendFailed: o\.failed, of: o\.sent \+ o\.failed, reason: o\.reason, retry: o\.retry \};/);
	assert.match(src, /return \{ sent: rs\.length - failures\.length, failed: failures\.length, reason: failures\.length \? scrub\(failures\[0\]\.error\) : null, retry: failures\.length \? retry : undefined \};/);
});

// #1135 (the lead's ruling (a)) with #198 folded in: ONE pre-check, in the email op, before anything is queued. A
// recipient #198 calls undeliverable, or one outside MAIL_ALLOWED_TO (the binding's own allowlist), is refused there:
// never queued, never sent, never retried. PHP hears it (wp_mail false, wp_mail_failed, retry false). The leg counts
// each class. A binding refusal of a recipient that passed the pre-check is still the #1057 retry path (retry true).
test('#1138 a handoff that dead-lettered the refusal tells PHP retry is false', async () => {
	const tm = createTickMail({ handoff: async () => ({ sent: 0, sendFailed: 1, of: 1, reason: 'email to [address] not allowed', retry: false }), lostWrites: () => 0 });
	assert.deepEqual(await tm.op({ to: ['customer@shop.example'], subject: 'Password Reset', message: 'm' }), { ok: true, queued: true, refused: 1, of: 1, reason: 'email to [address] not allowed', retry: false });
});
test('#1135 the tick op: a binding refusal says retry true; the counters for the pre-check classes exist', async () => {
	const tm = createTickMail({ handoff: async () => ({ sent: 0, sendFailed: 1, of: 1, reason: 'quota' }), lostWrites: () => 0 });
	assert.deepEqual(await tm.op({ to: ['a@skyphusion.org'], subject: 's', message: 'm' }), { ok: true, queued: true, refused: 1, of: 1, reason: 'quota', retry: true });
	assert.equal(tm.counts.droppedUndeliverable, 0);
	assert.equal(tm.counts.refusedAllowlist, 0);
});
test('#1135 index.js: emailOp pre-checks the recipients before the tick op or the request queue, one path for both classes', async () => {
	const { readFileSync } = await import('node:fs');
	const src = engineSrc();
	const at = src.indexOf('function emailOp(email, env, mail, stats) {');
	const body = src.slice(at, src.indexOf('\n}\n', at));
	assert.match(body, /const pc = precheckRecipients\(env, email && email\.to\);/);
	assert.ok(body.indexOf('precheckRecipients') < body.indexOf('tickMail.op') && body.indexOf('precheckRecipients') < body.indexOf('pendingEmails.push'), 'before both');
	assert.match(body, /if \(!pc\.send\.length\) return \{ ok: true, queued: false, \.\.\.refusal \};/, 'nothing left to send: nothing queued');
	assert.match(body, /mail\.tickMail\.counts\.droppedUndeliverable \+= nUndeliverable; mail\.tickMail\.counts\.refusedAllowlist \+= nNotAllowed;/);
	assert.doesNotMatch(src, /const dropped = toSend\.reduce/, 'the after-the-handoff count (#1142 draft) is gone: one path');
});

// #4568: the boundary goes out before the reschedule and the unschedule. After them it would leave them saved with no
// frame, and an event that then failed would not run again.
test('runCron: each WP-Cron event starts with a boundary, before its reschedule and unschedule', (t) => {
	if (spawnSync('php', ['-v']).status !== 0) return t.skip('no php CLI');
	const stubs = CRON_STUBS
		.replace("function wp_unschedule_event( $ts, $h, $a ) { ", "function wp_unschedule_event( $ts, $h, $a ) { fwrite( STDERR, \"unschedule\\n\" ); ")
		.replace("function wp_reschedule_event( $ts, $s, $h, $a, $i = 0 ) { ", "function wp_reschedule_event( $ts, $s, $h, $a, $i = 0 ) { fwrite( STDERR, \"reschedule\\n\" ); ")
		+ "function post_message_to_js( $m ) { fwrite( STDERR, key( json_decode( $m, true ) ) . \"\\n\" ); return '1'; }\n";
	const d = mkdtempSync(join(tmpdir(), 'cron-boundary-'));
	try {
		writeFileSync(join(d, 'stubs.php'), stubs);
		writeFileSync(join(d, 'cron.php'), renderCron().replace("require '/wordpress/wp-load.php';", "require '" + join(d, 'stubs.php') + "';"));
		const r = spawnSync('php', ['-n', join(d, 'cron.php')], { env: { ...process.env, STUB_UNSCHED_OK: '1', STUB_RESCHED_OK: '1', STUB_SCHEDULE: 'hourly' }, encoding: 'utf8' });
		assert.equal(r.status, 0, r.stderr + r.stdout);
		assert.deepEqual(r.stderr.split('\n').slice(0, 4), ['cronBoundary', 'reschedule', 'unschedule', 'cronMark']);
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});
