// Disposable Path A probe, based on #3795. Never mount this on a customer site.
import site from './runtime/index-a-lean.js';
import { tokensEqual } from './runtime/token-equal.mjs';

function hidden() {
  return new Response(null, {status: 404, headers: {'cache-control': 'private, no-store'}});
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const install = req.method === 'POST' && url.pathname === '/_install';
    if (env.THROWAWAY !== '1' || url.search || url.origin !== env.TRIAL_ORIGIN ||
        (!install && !(req.method === 'GET' && url.pathname === '/'))) return hidden();
    if (!env.SPIKE_TOKEN || !env.LOAD_KEY || env.SPIKE_TOKEN === env.LOAD_KEY) return hidden();
    const expected = install ? env.SPIKE_TOKEN : env.LOAD_KEY;
    if (!await tokensEqual(req.headers.get('authorization'), 'Bearer ' + expected)) return hidden();
    const headers = new Headers({'cache-control': 'no-cache'});
    if (install) {
      headers.set('x-spike-token', env.SPIKE_TOKEN);
      headers.set('x-admin-password', crypto.randomUUID());
    }
    const result = await site.fetch(new Request(url, {method: req.method, headers}), env, ctx);
    const safe = new Headers({'cache-control': 'private, no-store'});
    if (install) {
      let installed = false;
      try {
        const report = await result.json();
        installed = result.ok && JSON.parse(report.out).installed === true;
      } catch {
        // Do not forward PHP output, install diagnostics or credentials.
      }
      return Response.json({installed}, {headers: safe, status: installed ? 200 : 502});
    }
    for (const key of ['content-type', 'x-trial']) {
      if (result.headers.has(key)) safe.set(key, result.headers.get(key));
    }
    return new Response(result.body, {status: result.status, headers: safe});
  }
};
