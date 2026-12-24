// The approach A part of the #3827 trial gate. It admits the ledger writes, the audit and the product read,
// and it builds the inner request with its own headers only, so the runtime sees no client header.
// GATE_CLIENT_SIGNAL unset: no client disconnect signal either, the form of the failed run of #4377.
// GATE_CLIENT_SIGNAL "on": the inner request follows the client's signal, as a real client's request does (#4404).
// GATE_PAGES "on" (#4408): the gate also admits the load key's guest page view "/?pf4408=<32 hex>", which the runtime
// sends to the cached Pages entrypoint. Each URL is new, so each one misses the page cache.
export function gate(site) {
	return {
		async fetch(req, env, ctx) {
			const url = new URL(req.url);
			const auth = req.headers.get('authorization');
			const admin = env.SPIKE_TOKEN && auth === 'Bearer ' + env.SPIKE_TOKEN;
			const load = env.LOAD_KEY && auth === 'Bearer ' + env.LOAD_KEY;
			const miss = () => new Response(null, { status: 404 });
			const pages = env.GATE_PAGES === 'on';
			const pageView = pages && load && req.method === 'GET' && url.pathname === '/' && /^\?pf4408=[0-9a-f]{32}$/.test(url.search);
			if ((!admin && !load) || (url.search && !pageView)) return miss();
			const headers = new Headers({ 'cache-control': 'no-cache' });
			if (req.method === 'POST') {
				const tx = url.pathname.match(/^\/(commit|abort|savepoint)\/([1-9][0-9]{0,4})\/([0-7])$/);
				if (!tx && !(admin && url.pathname === '/audit')) return miss();
				headers.set('x-trial-op', tx?.[1] || 'audit');
				headers.set('x-trial-id', tx?.[2] || '0');
				headers.set('x-trial-slot', tx?.[3] || '0');
				url.pathname = '/';
			} else if (!pageView && (req.method !== 'GET' || !/^\/wp-json\/wc\/store\/v1\/products\/\d+$/.test(url.pathname))) return miss();
			// The probe's two headers. No credential goes to the runtime.
			for (const name of pages ? ['x-perf-id', 'x-pf-beat'] : []) if (req.headers.has(name)) headers.set(name, req.headers.get(name));
			const signal = env.GATE_CLIENT_SIGNAL === 'on' ? { signal: req.signal } : {};
			const result = await site.fetch(new Request(url, { method: req.method, headers, ...signal }), env, ctx);
			if (admin && req.headers.get('x-discard-response') === '1' && result.ok && req.method === 'POST') {
				await result.arrayBuffer();
				return new Response(null, { status: 504 });
			}
			return result;
		},
	};
}
