// Preload for one live run of the site check (pagefeather#4524). It writes one line of JSON for each request that fetch()
// makes to the test site, and nothing for any other host.
//   PF_TRACE_HOST=<site host> PF_TRACE_FILE=<new file> NODE_OPTIONS="--import /abs/path/tests/live/request-trace.mjs" pagefeather ...
// It records no request header, request body, query, cookie, token or reply text. It changes no request and no answer.
// Each process that loads it first writes a "ready" line, so a file with no request line means that none was made.
import { appendFileSync } from 'node:fs';

const host = process.env.PF_TRACE_HOST;
const file = process.env.PF_TRACE_FILE;
if (!host || !file) throw new Error('request-trace: set both PF_TRACE_HOST and PF_TRACE_FILE');

// The same marks as deploy/provision/site-check.mjs: a header that only our Worker or its PHP writes, or the REST link.
const MARK = /^x-(d1|pf|php)-|^x-entrypoint$/;
const write = (row) => appendFileSync(file, JSON.stringify({ t: new Date().toISOString(), ...row }) + '\n', { mode: 0o600 });
write({ ready: host });

const real = globalThis.fetch;
globalThis.fetch = async function tracedFetch(input, init) {
  let url;
  try { url = new URL(input instanceof Request ? input.url : input); } catch { return real(input, init); }
  if (url.host !== host) return real(input, init);
  const method = String(init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
  const row = { method, path: url.pathname };
  const t0 = Date.now();
  let res;
  try { res = await real(input, init); }
  catch (e) { write({ ...row, status: 0, ms: Date.now() - t0 }); throw e; }
  let body = null;
  try { body = Buffer.from(await res.clone().arrayBuffer()); } catch { /* bytes stays null: the body did not arrive */ }
  let restNoRoute = false;
  try { restNoRoute = JSON.parse(body.toString('utf8')).code === 'rest_no_route'; } catch { /* not that answer */ }
  write({
    ...row, status: res.status, ms: Date.now() - t0, bytes: body ? body.length : null, restNoRoute,
    marks: [...res.headers.keys()].filter((n) => MARK.test(n)),
    restLink: (res.headers.get('link') || '').includes('rel="https://api.w.org/"'),
    colo: /-([A-Z]{3})$/.exec(res.headers.get('cf-ray') || '')?.[1] || null,
  });
  return res;
};
