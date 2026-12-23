// Disposable Path A probe, based on #3795. Never mount this on a customer site.
import site from './runtime/index-a-lean.js';
import { tokensEqual } from './runtime/token-equal.mjs';

function hidden() {
  return new Response(null, {status: 404, headers: {'cache-control': 'private, no-store'}});
}

// The runtime returns an envelope with a second JSON document in out.
// A response that reports a write is not proof that setup completed.
async function setup(request, env, ctx, headers) {
  const fail = reason => Response.json({installed:false, reason}, {status:502, headers});
  let result;
  try {
    result = await site.fetch(request, env, ctx);
  } catch {
    return fail('no_reply');
  }
  const ok = result.status === 200;
  let report;
  try {
    report = await result.json();
  } catch {
    return fail(ok ? 'invalid_envelope' : 'upstream_status');
  }
  if (typeof report?.out !== 'string') return fail(ok ? 'invalid_envelope' : 'upstream_status');
  let detail;
  try {
    detail = JSON.parse(report.out);
  } catch {
    return fail(ok ? 'invalid_output' : 'upstream_status');
  }
  if (!ok) {
    return fail(detail?.installed === true || detail?.installed === 'already'
      ? 'upstream_reported_installed' : 'upstream_status');
  }
  if (detail?.installed === 'already') return fail('already_installed');
  if (detail?.installed === false) return fail('install_refused');
  if (detail?.installed !== true) return fail('unexpected_result');
  if (detail.password_set === false) return fail('password_not_set');
  if ('password_set' in detail && detail.password_set !== true) return fail('unexpected_result');
  return Response.json({installed:true}, {headers});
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
    const safe = new Headers({'cache-control': 'private, no-store'});
    if (install) {
      if (env.TRIAL_INSTALL !== 'on') return hidden();
      headers.set('x-spike-token', env.SPIKE_TOKEN);
      headers.set('x-admin-password', crypto.randomUUID());
      return setup(new Request(url, {method:'POST', headers}), env, ctx, safe);
    }
    const result = await site.fetch(new Request(url, {headers}), env, ctx);
    for (const key of ['content-type', 'x-trial']) {
      if (result.headers.has(key)) safe.set(key, result.headers.get(key));
    }
    return new Response(result.body, {status: result.status, headers: safe});
  }
};
