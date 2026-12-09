// Test helper for remove-site-test.mjs (#1484): a preload (node --import) that replaces global fetch with a stand-in
// Cloudflare account, so the CLI can run as a real process and its exit code can be read. STUB_VECTORIZE = ok | denied | fail.
// The site acme exists (entry and site code) until deleted. Nothing leaves the machine.
const mode = process.env.STUB_VECTORIZE || 'ok';
const st = { entry: true, script: true };
const res = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) });
const okJ = (result) => res(200, { success: true, errors: [], result });
globalThis.fetch = async (url, init) => {
  const p = String(url).split('/client/v4')[1]; const m = init.method;
  if (m === 'GET' && /^\/zones\/[^/?]+$/.test(p)) return okJ({ name: 'skyphusionwp.dev' });
  if (m === 'GET' && /\/storage\/kv\/namespaces\/[0-9a-f]{32}\/keys/.test(p)) return okJ(st.entry ? [{ name: 'acme.skyphusionwp.dev' }] : []);
  if (/\/storage\/kv\/namespaces\/[0-9a-f]{32}\/values\//.test(p)) {
    if (m === 'GET') return st.entry ? { ok: true, status: 200, text: async () => JSON.stringify({ script: 'site-acme', kind: 'wp' }) } : res(404, { success: false, errors: [{ code: 10009, message: 'key not found' }] });
    if (m === 'DELETE') { st.entry = false; return okJ({}); }
  }
  if (m === 'GET' && /\/dispatch\/namespaces\/NS\/scripts\/site-acme\/bindings$/.test(p)) return st.script ? okJ([{ type: 'r2_bucket', name: 'MEDIA' }]) : res(404, { success: false, errors: [{ code: 10007, message: 'not found' }] }); // a b-dosql site (#2053)
  if (/\/dispatch\/namespaces\/NS\/scripts\/site-acme$/.test(p)) {
    if (m === 'GET') return st.script ? okJ({ script: { id: 'site-acme' } }) : res(404, { success: false, errors: [{ code: 10007, message: 'not found' }] });
    if (m === 'DELETE') { st.script = false; return okJ({}); }
  }
  if (m === 'DELETE' && /\/vectorize\/v2\/indexes\//.test(p)) {
    if (mode === 'denied') return res(403, { success: false, errors: [{ code: 10000, message: 'stand-in: no vectorize scope' }] });
    if (mode === 'fail') return res(500, { success: false, errors: [{ code: 10001, message: 'stand-in failure' }] });
    return okJ({});
  }
  if (m === 'GET' && /\?/.test(p)) return okJ([]);
  if (m === 'GET' && /\/objects/.test(p)) return res(404, { success: false, errors: [] });
  if (m === 'DELETE') return res(404, { success: false, errors: [] });
  return okJ({});
};
