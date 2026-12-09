// Test seam for preflight-cli-test.mjs: preloaded with `node --import`, it replaces the global fetch with a fake Cloudflare
// API, so the REAL cli.mjs main() runs with no network. Every request is logged to stderr as `STUBCALL <method> <path>`
// (never a header, so never the token). The zone's DNS read answers 403 when STUB_ZONE_STATUS=403.
const J = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(String(url));
  const path = u.pathname.replace('/client/v4', '') + u.search;
  process.stderr.write(`STUBCALL ${init.method || 'GET'} ${path}\n`);
  if (/^\/accounts\?/.test(path)) return J(200, { success: true, result: [{ id: 'a'.repeat(32), name: 'stub' }], result_info: { total_count: 1 } });
  if (/\/storage\/kv\/namespaces\?/.test(path)) return J(200, { success: true, result: [{ id: 'b'.repeat(32), title: 'wp-wfp-sites' }] });
  if (/\/workers\/dispatch\/namespaces\/[^/?]+$/.test(path)) return J(200, { success: true, result: {} });
  if (/^\/zones\/[^/?]+$/.test(path)) return J(200, { success: true, result: { name: 'example.dev' } });
  if (/\/zones\/[^/]+\/dns_records/.test(path)) {
    return process.env.STUB_ZONE_STATUS === '403'
      ? J(403, { success: false, errors: [{ code: 10000, message: 'Authentication error' }] })
      : J(200, { success: true, result: [] });
  }
  return J(404, { success: false, errors: [{ code: 7003, message: 'stub: no route' }] });
};
