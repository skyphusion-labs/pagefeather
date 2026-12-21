import site from './runtime/index-a-lean.js';

export default {
	async fetch(req,env,ctx) {
		const key = req.headers.get('authorization');
		const admin = env.SPIKE_TOKEN && key === 'Bearer ' + env.SPIKE_TOKEN;
		const load = env.LOAD_KEY && key === 'Bearer ' + env.LOAD_KEY;
		const url = new URL(req.url);
		const headers = new Headers({'cache-control':'no-cache'});
		if (req.method === 'POST' && url.pathname === '/_install' && admin) {
			headers.set('x-spike-token',env.SPIKE_TOKEN);
			headers.set('x-admin-password',crypto.randomUUID());
		} else if (req.method !== 'GET' || url.pathname !== '/' || url.search || !(load || admin)) {
			return new Response(null,{status:404});
		}
		const res = await site.fetch(new Request(url,{method:req.method,headers}),env,ctx);
		if (url.pathname === '/_install') return Response.json({installed:(await res.json()).out.includes('"installed":true')});
		return res;
	}
};
