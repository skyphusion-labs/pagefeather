import { setAlarmRecorded } from '../alarm-arm.mjs';
import { siteHost } from '../turnstile.mjs';
import { disposeRpc } from './pure.mjs';
import { purgeWindowMs, onAsk, onDue, onResult } from '../purge-state.mjs';
import { budgetAcquire, budgetRefused } from '../purge-budget-client.mjs';

// Workers Cache purges always have Free-tier limits: 5 a minute, bursts of 25,
// per account (#699). The object keeps a refused purge pending and retries it (#699); approach A's gateway hands
// its purges to the site purge object or retries them itself (a-purge.mjs, #837).
// The object's purge state (issue #78, #699): purge-state.mjs, in its storage.
export const PURGE_STATE_KEY = 'skyphusion-purge';
// #837: set on approach A's purge object (requestPurge with purgeOnly): its alarm only sends purges.
export const PURGE_ONLY_KEY = 'skyphusion-purge-only';

// Page cache purges for the whole site (issue #78). PHP runs in this one
// object (PHP_DO_POOL=1), so every change of content passes here. The
// Worker's PURGE_GAP_MS was per isolate: a burst of parallel writes reached
// several isolates and each purged (measured on wp-perf-dosql: 20 purges in
// 32 s). Here one alarm sends one purge for everything asked since the last
// purge, at most one per PURGE_GAP_MS, as c1 does in its Store object. The
// state is stored, so a purge asked for survives an evicted object. A
// refused purge stays pending and is retried with a back-off until no cached
// copy can still be served (#699, purge-state.mjs). With a pool of more than
// one object, each object coalesces on its own.
export async function requestPurge(ctx, opts) {
	const now = Date.now();
	// #837: approach A's gateway asks with purgeOnly. This object is then the site's purge object: its alarm sends
	// purges and nothing else (no cron leg, no cron cadence), so a write never starts WP-Cron (a-cron-e2e.sh CONTROL).
	if (opts && opts.purgeOnly) await ctx.storage.put(PURGE_ONLY_KEY, 1);
	// #699: the rules are purge-state.mjs onAsk. A purge already pending (or waiting out a refusal) covers this change.
	const a = onAsk(await ctx.storage.get(PURGE_STATE_KEY), now);
	await ctx.storage.put(PURGE_STATE_KEY, a.st);
	if (a.alarmAt != null) await setAlarmRecorded(ctx.storage, a.alarmAt, now, 'purge-request');
	console.log(JSON.stringify({ m: 'purge', asked: 1, t: now, coalesced: a.coalesced ? 1 : 0, waitMs: a.alarmAt != null ? a.alarmAt - now : 0, where: 'object' }));
	return a.coalesced ? 'coalesced' : 'scheduled';
}

// #699 (moved here by #837, unchanged): send a due purge, with the budget, the back-off and the expiry.
export async function sendDuePurge(ctx, env) {
	// #699: purge-state.mjs. A refused purge stays pending and is retried with a back-off (12, 24, 48 s) until no
	// cached copy can still be served (PAGE_CACHE_TTL + stale-while-revalidate, purgeWindowMs); then it expires.
	let due = onDue(await ctx.storage.get(PURGE_STATE_KEY), Date.now(), purgeWindowMs(env));
	// #699 part B: before a send, ask the account's purge budget (pf-purge-budget) for a token. Fail-open: with no
	// binding, or a budget that cannot answer, the send goes ahead as part A (purge-budget-client.mjs).
	const budgetSite = due.action === 'send' ? siteHost(env.SITE_ORIGIN) : '';
	const gate = due.action === 'send' ? await budgetAcquire(env, budgetSite) : null;
	// #5250: the budget answer can take a while, and other writes of this state go on. Read it again.
	if (gate) due = onDue(await ctx.storage.get(PURGE_STATE_KEY), Date.now(), purgeWindowMs(env));
	if (gate && gate.via === 'budget' && !gate.grant) {
		// Not now: the stored state is untouched (still pending, no attempt counted); come back when the budget says.
		const now = Date.now();
		await setAlarmRecorded(ctx.storage, gate.retryAt, now, 'purge-budget');
		console.log(JSON.stringify({ m: 'purge-budget', grant: false, waitMs: gate.retryAt - now, where: 'object' }));
		return gate.retryAt; // #5250: a sender that polls waits until then
	} else if (due.action === 'expire') {
		await ctx.storage.put(PURGE_STATE_KEY, due.st);
		// Not an m: purge line: doctor's guard counts every m: purge line as asked or sent (#688).
		console.log(JSON.stringify({ m: 'purge-expired', expired: due.st.expired, where: 'object' }));
	} else if (due.action === 'send') {
		// Cleared before the purge: a change during the purge asks for the next one.
		await ctx.storage.put(PURGE_STATE_KEY, due.st);
		let r;
		try {
			r = await ctx.exports.Pages.purge(['wp-pages']);
		} catch (e) {
			r = { ok: false, errors: [String((e && e.message) || e).slice(0, 200)] };
		}
		const ok = !!(r && r.ok);
		const errors = (r && r.errors) || [];
		const error = (r && r.error) || null;
		disposeRpc(r); // #510: its fields are copied above
		const now = Date.now();
		// A change during the purge may have asked again: onResult reads the current state.
		const res = onResult(await ctx.storage.get(PURGE_STATE_KEY), now, { ok, errors, error }, due.covered);
		const sent = { t: due.st.lastSent, ok, errors, error, attempt: due.covered.attempts + 1, ageMs: due.st.lastSent - due.covered.firstAsked, outcome: res.outcome, retryMs: res.alarmAt != null ? res.alarmAt - now : 0, budget: gate ? gate.via : null };
		console.log(JSON.stringify({ m: 'purge', sent: 1, ...sent, where: 'object' }));
		// The last 20 sends, for /_purgestate: wrangler tail does not show alarm runs.
		res.st.sends = [...(res.st.sends || []), sent].slice(-20);
		await ctx.storage.put(PURGE_STATE_KEY, res.st);
		if (res.alarmAt != null) await setAlarmRecorded(ctx.storage, res.alarmAt, now, 'purge-retry');
		// Refused although the budget granted it: another user spent the account bucket. The budget empties itself.
		if (res.outcome === 'refused' && gate && gate.via === 'budget') await budgetRefused(env, budgetSite);
	}
}
