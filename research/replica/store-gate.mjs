// Isolated #3827 rehearsal only. Deployment supplies the entry and credentials.
export function gate(site) {
  return {async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const auth = req.headers.get('authorization');
    const admin = env.SPIKE_TOKEN && auth === 'Bearer ' + env.SPIKE_TOKEN;
    const load = env.LOAD_KEY && auth === 'Bearer ' + env.LOAD_KEY;
    const miss = () => new Response(null,{status:404});
    if ((!admin && !load) || url.search) return miss();
    const headers = new Headers({'cache-control':'no-cache'});
    if (req.method === 'POST') {
      if (admin && env.DB_IN_DO === 'on' && /^\/seed\/(first|append)$/.test(url.pathname)) {
        const append = url.pathname.endsWith('append');
        url.pathname = '/_dbimport';
        if (append) url.searchParams.set('append','1');
        headers.set('x-spike-token',env.SPIKE_TOKEN);
        return site.fetch(new Request(url,{method:'POST',headers,body:req.body}),env,ctx);
      }
      if (admin && env.DB_IN_DO === 'on' && /^\/(restart|identity)\/(primary|0)$/.test(url.pathname)) {
        const [,op,target] = url.pathname.split('/');
        const ns = env.PHP_RUNTIME;
        const obj = ns.get(ns.idFromName(target==='primary'?'php-0':'pf-reader-0'));
        if (op==='restart') {
          try { await obj.trialAbort(); } catch { return Response.json({disconnected:true}); }
          return Response.json({disconnected:false});
        }
        return Response.json({id:await obj.trialIdentity()});
      }
      const tx = url.pathname.match(/^\/(commit|abort|savepoint)\/([1-9][0-9]{0,4})\/([0-7])$/);
      if (!tx && !(admin && url.pathname==='/audit')) return miss();
      headers.set('x-trial-op',tx?.[1] || 'audit');
      headers.set('x-trial-id',tx?.[2] || '0');
      headers.set('x-trial-slot',tx?.[3] || '0');
      url.pathname='/';
    } else if (req.method !== 'GET' || !/^\/wp-json\/wc\/store\/v1\/products\/\d+$/.test(url.pathname)) return miss();
    if (admin && req.headers.get('x-probe-primary')==='1') headers.set('cookie','probe=primary');
    const result = await site.fetch(new Request(url,{method:req.method,headers}),env,ctx);
    if (admin && req.headers.get('x-discard-response')==='1' && result.ok && req.method==='POST') {
      await result.arrayBuffer();
      return new Response(null,{status:504});
    }
    return result;
  }};
}
