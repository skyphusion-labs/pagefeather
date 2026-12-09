// Loaded with node --import before deploy/provision/cli.mjs (#328 PR 0). It puts the stand-in API
// of capture.mjs in place of the global fetch, so the CLI runs unchanged and makes no network
// call. At exit it writes the recorded calls to the file GOLDEN_CAPTURE names.
import { writeFileSync } from 'node:fs';
import { makeRecorder, stable } from './capture.mjs';

const rec = makeRecorder();
// #1813: the cli waits for a public resolver (DoH) before its first request to a new host. The stand-in answers that GET at once
// and does not record it: the golden records what the cli uploads, and the Worker path has no such wait.
const DOH = /^https:\/\/cloudflare-dns\.com\/dns-query\?/;
// pagefeather#1781: the cli reads the SaaS zone's name to check the site host name against it. The stand-in answers with the
// parent of WP_HOSTNAME and the golden does not record it.
const ZONE_READ = /^https:\/\/api\.cloudflare\.com\/client\/v4\/zones\/[^/?]+$/;
globalThis.fetch = (url, init) => (ZONE_READ.test(String(url)) && (!init || !init.method || init.method === 'GET')
  ? Promise.resolve(new Response(JSON.stringify({ success: true, errors: [], result: { name: String(process.env.WP_HOSTNAME).split('.').slice(1).join('.') } }), { status: 200, headers: { 'content-type': 'application/json' } }))
  : DOH.test(String(url))
  ? Promise.resolve(new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: '192.0.2.1' }, { type: 28, data: '2001:db8::1' }] }), { status: 200, headers: { 'content-type': 'application/dns-json' } }))
  : rec.fetchImpl(url, init));
// The cli's preflight (#1777) makes four kinds of READ before it makes a site. The stand-in answers each, and the golden does
// not record them: it records what the cli uploads, and the Worker path (which has no preflight) must stay comparable.
// preflight-cli-test.mjs covers the preflight's own requests.
const PREFLIGHT_READ = /^\/(accounts\?|storage\/kv\/namespaces\?|accounts\/[^/]+\/(storage\/kv\/namespaces\?|workers\/dispatch\/namespaces\/[^/]+$)|zones\/[^/]+\/dns_records\?per_page=1$)/;
const isPreflight = (c) => c.method === 'GET' && PREFLIGHT_READ.test(c.path);
process.on('exit', () => {
  if (process.env.GOLDEN_CAPTURE) writeFileSync(process.env.GOLDEN_CAPTURE, stable(rec.calls.filter((c) => !isPreflight(c))));
});
