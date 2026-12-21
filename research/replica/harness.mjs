// Gated disposable fixture. Only the operator may send writes. The load client
// can select from a fixed series of synthetic transactions.
import site from '../../runtime/index.js';
export { PhpRuntime, Pages } from '../../runtime/index.js';

export default {
	async fetch(req,env,ctx) {
		const key = req.headers.get('authorization');
		const admin = env.SPIKE_TOKEN && key === 'Bearer ' + env.SPIKE_TOKEN;
		const load = env.LOAD_KEY && key === 'Bearer ' + env.LOAD_KEY;
		const url = new URL(req.url);
		if ((!admin && !load) || url.search) return new Response(null,{status:404});
		const headers = new Headers({'cache-control':'no-cache'});
		if (req.method === 'POST' && url.pathname === '/_install' && admin) {
			headers.set('x-spike-token',env.SPIKE_TOKEN);
			headers.set('x-admin-password',crypto.randomUUID());
		} else if (admin && req.method === 'POST' && url.pathname==='/_activate') {
			headers.set('x-spike-token',env.SPIKE_TOKEN);
			url.searchParams.set('plugin','woocommerce/woocommerce.php');
		} else if (admin && req.method === 'POST' && /^\/catalog\/[0-9]$/.test(url.pathname)) {
			headers.set('x-trial-op','catalog');
			headers.set('x-trial-id',url.pathname.split('/')[2]);
			url.pathname='/';
		} else if (admin && req.method === 'POST' && ['/inflate','/shrink'].includes(url.pathname)) {
			headers.set('x-trial-op',url.pathname.slice(1));
			headers.set('x-trial-id','0');
			url.pathname='/';
		} else if (req.method === 'POST' && /^\/(commit|abort|savepoint|delete|insert)\/[0-9]{1,5}$/.test(url.pathname)) {
			const [,op,n] = url.pathname.split('/');
			headers.set('x-trial-op',op);
			headers.set('x-trial-id',n);
			url.pathname='/';
		} else if (req.method !== 'GET' || !/^\/wp-json\/wc\/store\/v1\/products\/[0-9]+$/.test(url.pathname) && !['/','/wp-json/wp/v2/posts/1','/wp-json/wp/v2/posts','/primary'].includes(url.pathname)) {
			return new Response(null,{status:404});
		}
		if (admin && req.headers.get('x-probe-primary')==='1') headers.set('cookie','probe=primary');
		if (url.pathname==='/primary') {
			url.pathname='/';
			headers.set('cookie','probe=primary');
		}
		const response=await site.fetch(new Request(url,{method:req.method,headers}),env,ctx);
		if (url.pathname==='/_activate') return Response.json({active:(await response.json()).out.includes('"active":true')});
		if (url.pathname==='/_install') return Response.json({installed: (await response.json()).out.includes('"installed":true')});
		return response;
	}
};
