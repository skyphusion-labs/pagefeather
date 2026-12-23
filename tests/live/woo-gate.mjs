// Disposable b-dosql entry only. Do not bind static assets ahead of this gate.
export function gate(site) {
	return { async fetch(request, env, ctx) {
		const miss = () => new Response(null, { status: 404 });
		const url = new URL(request.url);
		const { method } = request;
		const key = request.headers.get('authorization');
		const secrets = [env.SPIKE_TOKEN, env.LOAD_KEY, env.WOO_KEY];
		if (env.CRON_INTERVAL_MS !== undefined || env.CRON_AS_ACTIONS !== undefined) return miss();
		if (secrets.some(v => typeof v !== 'string' || v.length < 32) || new Set(secrets).size !== 3 ||
			!/^([a-f0-9]{64})$/.test(env.WOO_KEY) || env.DB_IN_DO !== 'on' || url.search || url.protocol !== 'https:') return miss();
		const admin = key === 'Bearer ' + env.SPIKE_TOKEN;
		if (!admin && key !== 'Bearer ' + env.LOAD_KEY) return miss();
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
