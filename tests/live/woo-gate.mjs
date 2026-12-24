// Every character is read, so a reply time does not show how much of a key matched.
function same(supplied, expected) {
	let diff = supplied.length ^ expected.length;
	for (let i = 0; i < expected.length; i++) diff |= supplied.charCodeAt(i) ^ expected.charCodeAt(i);
	return diff === 0;
}

// Disposable b-dosql entry only. Do not bind static assets ahead of this gate.
export function gate(site) {
	return { async fetch(request, env, ctx) {
		const miss = () => new Response(null, { status: 404 });
		const url = new URL(request.url);
		const { method } = request;
		const key = request.headers.get('authorization') ?? '';
		const secrets = [env.SPIKE_TOKEN, env.LOAD_KEY, env.WOO_KEY];
		if (env.CRON_INTERVAL_MS !== undefined || env.CRON_AS_ACTIONS !== undefined) return miss();
		if (secrets.some(v => typeof v !== 'string' || v.length < 32) || new Set(secrets).size !== 3 ||
			!/^([a-f0-9]{64})$/.test(env.WOO_KEY) || env.DB_IN_DO !== 'on' || url.search || url.protocol !== 'https:') return miss();
		const admin = same(key, 'Bearer ' + env.SPIKE_TOKEN);
		const load = same(key, 'Bearer ' + env.LOAD_KEY);
		if (!admin && !load) return miss();
		if (url.pathname === '/diagnostics/email') {
			if (!admin || method !== 'POST' || url.origin !== env.SITE_ORIGIN) return miss();
			return emailReport(env.PHP_RUNTIME);
		}
		if (admin && method === 'POST' && ['/restart/primary', '/identity/primary'].includes(url.pathname)) {
			const ns = env.PHP_RUNTIME;
			const object = ns.get(ns.idFromName('php-0'));
			if (url.pathname === '/identity/primary') return Response.json({ id: await object.trialIdentity() });
			try { await object.trialAbort(); } catch { return Response.json({ disconnected: true }); }
			return Response.json({ disconnected: false });
		}
		const control = /^\/wp-json\/pf-woo\/v1\/run\/[0-9a-f]{16}$/.test(url.pathname);
		const cart = '/wp-json/wc/store/v1/cart';
		const checkout = url.pathname === '/wp-json/wc/store/v1/checkout';
		if (control ? !admin || !['POST', 'GET'].includes(method) :
			!(method === 'GET' && url.pathname === cart ||
				method === 'POST' && (url.pathname === cart + '/add-item' || checkout))) return miss();
		const headers = new Headers({ accept: 'application/json', 'cache-control': 'no-store' });
		if (method === 'POST') headers.set('content-type', 'application/json');
		if (control) headers.set('x-pf-woo-key', env.WOO_KEY);
		else for (const name of ['cart-token', 'nonce', 'cookie']) {
			if (request.headers.has(name)) headers.set(name, request.headers.get(name));
		}
		const fault = request.headers.get('x-trial-fault');
		if (fault && (!admin || !checkout || method !== 'POST')) return miss();
		if (fault === 'end') {
			if (env.FAULT_INJECT !== 'sql-fail') return miss();
			headers.set('x-spike-token', env.SPIKE_TOKEN);
			headers.set('x-pf-fault', 'sql-fail');
			headers.set('x-pf-fault-sql', 'zzz-no-match');
			headers.set('x-pf-fault-end', 'on');
		} else if (fault && fault !== 'discard') return miss();
		const result = await site.fetch(new Request(url, { method, headers, body: request.body }), env, ctx);
		if (fault === 'discard' && result.ok) {
			await result.arrayBuffer();
			return new Response(null, { status: 504, headers: { 'x-trial-discarded': '1' } });
		}
		return result;
	} };
}


// Bind only during a disposable primary alarm. In the staged HTTP bridge,
// call afterSinkResponse directly after fetch, before PHP resumes.
let active;
export async function alarmWithKill(abort, run) {
	if (active) throw new Error('Overlapping trial alarms');
	active = abort;
	try { return await run(); }
	finally { active = undefined; }
}

export function afterSinkResponse(url, response, sink) {
	if (active && response.status === 205 && url.origin === sink &&
		/^\/v1\/[a-f0-9]{16}\/kill\/1\/1$/.test(url.pathname) && !url.search) {
		console.log(JSON.stringify({ m: 'woo-kill', phase: 'after-sink-ack' }));
		active();
	}
}

// #4319. Decode in the primary only. No logs, payloads or IDs cross the RPC.
const lengths = ['full', 'prefix', 'other'];
const lengthCode = n => n === 147 ? 'full' : n === 47 ? 'prefix' : 'other';
const fields = {
	sqlBytes:lengths, sqlText:lengths, jsLength:lengths, phpBytes:[...lengths, 'unobserved'],
	phpArgs:['valid', 'invalid', 'unobserved'],
	state:['failed', 'canceled', 'complete', 'other'],
	event:['processing', 'other', 'unknown'],
	reason:['corrupt_before_attempt', 'corrupt', 'canceled', 'sink_refused', 'timeout',
		'missing_callback', 'execution', 'unclassified', 'none'],
	fetch:['invalid_arguments', 'invalid_schedule', 'other', 'mixed', 'no_failure_hook', 'unobserved'],
	source:['args', 'extended_args'],
	data:['array', 'object', 'scalar', 'invalid'],
	schedule:['simple', 'truncated_at_nul', 'escaped_nul', 'other', 'empty']
};

function scheduleShape(hex) {
	// hex() keeps protected/private property names intact across the SQL boundary.
	if (!hex) return 'empty';
	const value = hex.replace(/../g, pair => String.fromCharCode(parseInt(pair, 16)));
	const start = 'O:30:"ActionScheduler_SimpleSchedule":2:{s:22:"';
	if (value === start) return 'truncated_at_nul';
	if (!value.startsWith(start)) return 'other';
	if (/^O:30:"ActionScheduler_SimpleSchedule":2:\{s:22:"\x00\*\x00scheduled_timestamp";i:(\d{10});s:41:"\x00ActionScheduler_SimpleSchedule\x00timestamp";i:\1;\}$/.test(value)) return 'simple';
	return value.startsWith(start + '\\0') ? 'escaped_nul' : 'other';
}

function classify(sql, row) {
	const state = fields.state.includes(row.status) ? row.status : 'other';
	// DBStore uses !empty(extended_args), then json_decode(..., true).
	const source = row.extended_args && row.extended_args !== '0' ? 'extended_args' : 'args';
	let data = 'invalid', event = 'unknown';
	try {
		const args = JSON.parse(row[source] ?? '');
		data = Array.isArray(args) ? 'array' : args && typeof args === 'object' ? 'object' : 'scalar';
		if (data === 'array' || data === 'object') {
			event = typeof args[0] === 'string' &&
				/^woocommerce_order_status_(?:pending|failed|cancelled|on-hold)_to_processing$/.test(args[0])
				? 'processing' : 'other';
		}
	} catch { /* Invalid JSON. */ }
	let reason = 'none', fetch = 'unobserved', phpBytes = 'unobserved', phpArgs = 'unobserved';
	if (state === 'failed' || state === 'canceled') {
		const messages = sql.exec('SELECT message FROM wp_actionscheduler_logs WHERE action_id=? ORDER BY log_id DESC LIMIT 20',
			row.action_id).toArray().map(r => r.message);
		fetch = fields.fetch.find(code => messages.includes('pf-woo-fetch ' + code)) ?? 'unobserved';
		const read = messages.map(value => /^pf-woo-read (full|prefix|other) (valid|invalid)$/.exec(value)).find(Boolean);
		if (read) [, phpBytes, phpArgs] = read;
		const text = messages.join(' ').toLowerCase();
		reason = text.includes('this action data appears to be corrupt.') ?
			(row.attempts === 0 ? 'corrupt_before_attempt' : 'corrupt') :
			text.includes('action canceled') ? 'canceled' :
			text.includes('fixture sink refused') ? 'sink_refused' :
			text.includes('in-progress for at least') ? 'timeout' :
			text.includes('no callbacks') ? 'missing_callback' :
			text.includes('action failed') ? 'execution' : 'unclassified';
	}
	return {state, event, reason, fetch, source, data, schedule:scheduleShape(row.shape),
		sqlBytes:lengthCode(row.bytes), sqlText:lengthCode(row.chars), jsLength:lengthCode(row.schedule?.length),
		phpBytes, phpArgs};
}

export function emailFailures(sql) {
	try {
		const rows = sql.exec("SELECT action_id,status,attempts,args,extended_args,schedule,length(schedule) AS chars,length(CAST(schedule AS BLOB)) AS bytes,hex(substr(CAST(schedule AS BLOB),1,256)) AS shape FROM wp_actionscheduler_actions WHERE hook='woocommerce_send_queued_transactional_email' LIMIT 101").toArray();
		if (rows.length > 100) return null;
		const groups = new Map();
		for (const row of rows) {
			const entry = classify(sql, row);
			const key = JSON.stringify(entry);
			if (!groups.has(key)) groups.set(key, {...entry, count:0});
			groups.get(key).count++;
		}
		return [...groups.values()];
	} catch {
		return null;
	}
}

async function emailReport(ns) {
	const headers = { 'cache-control':'private, no-store' };
	try {
		const rows = await ns.get(ns.idFromName('php-0')).trialEmailFailures();
		if (Array.isArray(rows) && rows.every(row => Object.entries(fields).every(([k, allowed]) =>
			allowed.includes(row[k])) && Number.isSafeInteger(row.count) && row.count > 0)) {
			const groups = rows.map(row => Object.fromEntries([...Object.keys(fields), 'count'].map(k => [k, row[k]])));
			return Response.json({groups}, {headers});
		}
	} catch {
		// No RPC or database error details in the response.
	}
	return Response.json({error:'unavailable'}, {headers, status:503});
}
