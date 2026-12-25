// #3828 trial entry. It exists only in a staged, throwaway tree (stage.py).
import site, { PhpRuntime as Runtime } from './index.js';
import { gate, alarmWithKill, emailFailures } from './woo-gate.mjs';
export { Pages } from './index.js';

export class PhpRuntime extends Runtime {
	instance = crypto.randomUUID();
	trialIdentity() { return this.instance; }
	trialAbort() { this.ctx.abort('trial restart'); }
	trialEmailFailures() { return emailFailures(this.ctx.storage.sql); }
	// Stored length of each queued email schedule. No payload leaves the object.
	trialScheduleBytes() {
		const rows = this.ctx.storage.sql.exec("SELECT action_id AS id, status, length(CAST(schedule AS BLOB)) AS bytes FROM wp_actionscheduler_actions WHERE hook='woocommerce_send_queued_transactional_email' ORDER BY action_id LIMIT 1001").toArray();
		return { rows: rows.slice(0, 1000), truncated: rows.length > 1000 };
	}
	alarm() { return alarmWithKill(() => this.ctx.abort(), () => super.alarm()); }
}

function same(supplied, expected) {
	if (typeof expected !== 'string' || expected.length < 32) return false;
	let diff = supplied.length ^ expected.length;
	for (let i = 0; i < expected.length; i++) diff |= supplied.charCodeAt(i) ^ expected.charCodeAt(i);
	return diff === 0;
}

const gated = gate(site);

export default { ...site, async fetch(request, env, ctx) {
	const url = new URL(request.url);
	if (url.protocol === 'https:' && request.method === 'POST') {
		// Setup: the gate 404s these two, and the store cannot be installed without them.
		const setup = url.pathname === '/_install' && !url.search ||
			url.pathname === '/_activate' && url.search === '?plugin=woocommerce/woocommerce.php';
		if (setup && same(request.headers.get('x-spike-token') ?? '', env.SPIKE_TOKEN)) {
			// Only the two headers the install and activate steps send, as the gate does for every other path.
			const headers = new Headers();
			for (const name of ['x-spike-token', 'x-admin-password']) {
				if (request.headers.has(name)) headers.set(name, request.headers.get(name));
			}
			return site.fetch(new Request(request.url, { method: 'POST', headers }), env, ctx);
		}
		if (url.pathname === '/schedule-bytes/primary' && !url.search && url.origin === env.SITE_ORIGIN &&
			same(request.headers.get('authorization') ?? '', 'Bearer ' + env.SPIKE_TOKEN)) {
			const ns = env.PHP_RUNTIME;
			const headers = { 'cache-control': 'private, no-store' };
			try {
				return Response.json(await ns.get(ns.idFromName('php-0')).trialScheduleBytes(), { headers });
			} catch {
				// The table is not there yet. The client records this as unreadable.
				return Response.json({ error: 'unreadable' }, { status: 503, headers });
			}
		}
	}
	return gated.fetch(request, env, ctx);
} };
