// Gated disposable fixture. Only the operator may send writes. The load client
// can select from a fixed series of synthetic transactions.
import site, {PhpRuntime as Runtime} from '../../runtime/index.js';
import { explain } from './probe.mjs';
export { Pages } from '../../runtime/index.js';

// Fault injection is confined to this private research Worker.
export class PhpRuntime extends Runtime {
	instance = crypto.randomUUID();
	async fetch(request) {
		const result = await super.fetch(request);
		if (request.method!=='POST' || !['commit','savepoint','abort'].includes(request.headers.get('x-trial-op'))) return result;
		// Keep only numeric timing fields for synthetic writes. Never pass
		// operator credentials to the load client or enable operator mode.
		const q = JSON.parse(result.headers.get('x-perf-queue') || '{}');
		const out = new Response(result.body,result);
		const timing = {waitMs:q.waitMs,inMs:q.inMs,inboxMs:q.inboxMs,ahead:q.ahead};
		for (const field of ['x-php-ms','x-d1-ms']) if (result.headers.has(field)) timing[field] = Number(result.headers.get(field));
		out.headers.set('x-trial-timing',JSON.stringify(timing));
		out.headers.set('x-trial-status',String(result.status));
		if (request.headers.get('x-pf-req')) out.headers.set('x-pf-req',request.headers.get('x-pf-req'));
		return out;
	}
	trialIdentity() { return this.instance; }
	trialAbort() { this.ctx.abort('trial restart'); }
	trialInterrupt() { this.interrupt = true; }
	async committedImage(version) {
		const patch = await super.committedImage(version);
		if (this.interrupt) this.ctx.abort('trial interrupted transfer');
		return patch;
	}
}

export default {
	async fetch(req,env,ctx) {
		const key = req.headers.get('authorization');
		const admin = env.SPIKE_TOKEN && key === 'Bearer ' + env.SPIKE_TOKEN;
		const load = env.LOAD_KEY && key === 'Bearer ' + env.LOAD_KEY;
		const url = new URL(req.url);
		if ((!admin && !load) || url.search) return new Response(null,{status:404});
		const headers = new Headers({'cache-control':'no-cache'});
		if (admin && req.method==='POST' && /^\/(restart|identity|interrupt)\/(primary|0)$/.test(url.pathname)) {
			const [,op,who]=url.pathname.split('/');
			const obj=env.PHP_RUNTIME.get(env.PHP_RUNTIME.idFromName(who==='primary'?'php-0':'pf-reader-0'));
			if (op==='restart') {
				try { await obj.trialAbort(); } catch { return Response.json({disconnected:true}); }
				return Response.json({disconnected:false});
			}
			if (op==='interrupt') await obj.trialInterrupt();
			return Response.json({id:await obj.trialIdentity()});
		}
		if (admin && req.method==='GET' && /^\/direct\/[0-9]+\/[01]$/.test(url.pathname)) {
			const [,,pid,slot]=url.pathname.split('/');
			url.pathname='/wp-json/wc/store/v1/products/'+pid;
			const obj=env.PHP_RUNTIME.get(env.PHP_RUNTIME.idFromName('pf-reader-'+slot));
			headers.set('x-wp-public-origin',env.SITE_ORIGIN);
			const read=await obj.replicaPage(new Request(url,{headers}));
			if (!read) return new Response(null,{status:503});
			return Response.json({product:await read.response.json(),metrics:read.metrics});
		}
		if (req.method === 'POST' && url.pathname === '/_install' && admin) {
			headers.set('x-spike-token',env.SPIKE_TOKEN);
			headers.set('x-admin-password',crypto.randomUUID());
		} else if (admin && req.method === 'POST' && url.pathname==='/_activate') {
			headers.set('x-spike-token',env.SPIKE_TOKEN);
			url.searchParams.set('plugin','woocommerce/woocommerce.php');
		} else if (admin && req.method === 'POST' && /^\/catalog\/(?:[0-9]|[1-3][0-9])$/.test(url.pathname)) {
			headers.set('x-trial-op','catalog');
			headers.set('x-trial-id',url.pathname.split('/')[2]);
			url.pathname='/';
		} else if (admin && req.method === 'POST' && ['/inflate','/shrink'].includes(url.pathname)) {
			headers.set('x-trial-op',url.pathname.slice(1));
			headers.set('x-trial-id','0');
			url.pathname='/';
		} else if (req.method === 'POST' && /^\/(commit|abort|savepoint|delete|insert)\/[0-9]{1,5}(?:\/[0-7])?$/.test(url.pathname)) {
			const [,op,n,slot] = url.pathname.split('/');
			headers.set('x-trial-op',op);
			headers.set('x-trial-id',n);
			headers.set('x-trial-slot',slot || '0');
			url.pathname='/';
		} else if (admin && req.method==='POST' && /^\/audit\/[0-9]{1,8}$/.test(url.pathname)) {
			headers.set('x-trial-op','audit');
			headers.set('x-trial-id',url.pathname.split('/')[2]);
			url.pathname='/';
		} else if (admin && (req.method==='GET' && url.pathname==='/cart' ||
				req.method==='POST' && ['/cart/add-item','/checkout'].includes(url.pathname))) {
			for (const key of ['nonce','cart-token','content-type']) if (req.headers.has(key)) headers.set(key,req.headers.get(key));
			url.searchParams.set('rest_route','/wc/store/v1'+url.pathname);
			url.pathname='/';
			return site.fetch(new Request(url,{method:req.method,headers,body:req.body}),env,ctx);
		} else if (req.method !== 'GET' || !/^\/wp-json\/wc\/store\/v1\/products\/[0-9]+$/.test(url.pathname) && !['/','/wp-json/wp/v2/posts/1','/wp-json/wp/v2/posts','/primary'].includes(url.pathname)) {
			return new Response(null,{status:404});
		}
		if (admin && req.headers.get('x-probe-primary')==='1') headers.set('cookie','probe=primary');
		if (url.pathname==='/primary') {
			url.pathname='/';
			headers.set('cookie','probe=primary');
		}
		const response=await site.fetch(new Request(url,{method:req.method,headers}),env,ctx);
		if (['commit','savepoint','abort'].includes(headers.get('x-trial-op'))) return explain(response,env);
		if (url.pathname==='/_activate') return Response.json({active:(await response.json()).out.includes('"active":true')});
		if (url.pathname==='/_install') return Response.json({installed: (await response.json()).out.includes('"installed":true')});
		return response;
	}
};
