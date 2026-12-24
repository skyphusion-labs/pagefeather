// Preload for one live run of the site check (pagefeather#4524). It writes one line of JSON for each request that fetch()
// makes to the test site, and nothing for any other host.
//   PF_TRACE_HOST=<site host> PF_TRACE_FILE=<new file> NODE_OPTIONS="--import /abs/path/tests/live/request-trace.mjs" pagefeather ...
// It records no request header, request body, query, cookie, token or reply text. It changes no request and no answer, but
// the caller gets an answer only after its body has arrived. A followed redirect gives a row with no answer fields.
// Each process that loads it writes a "ready" row first and an "end" row on exit, with its count of requests and of rows
// that were not written. request-trace-check.mjs says if a file is whole. If it is not, the run is a failed measurement.
import { randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';

const host = process.env.PF_TRACE_HOST;
const file = process.env.PF_TRACE_FILE;
if (!host || !file) throw new Error('request-trace: set both PF_TRACE_HOST and PF_TRACE_FILE');
// url.host below is in lower case and has no default port. A setting in another form would match no request.
const asHost = (scheme) => { try { return new URL(`${scheme}://${host}`).host; } catch { return null; } };
// The URL parser also takes an end dot, a wildcard, a comma or quote marks, and no request has such a host.
const LABEL = '[a-z0-9](?:[a-z0-9-]*[a-z0-9])?';
const HOST = new RegExp(`^(?:${LABEL}(?:\\.${LABEL})*|\\[[0-9a-f:]+\\])(?::[0-9]+)?$`);
if (!HOST.test(host) || asHost('http') !== host || asHost('https') !== host) {
  throw new Error('request-trace: PF_TRACE_HOST is a host name only, in lower case, with no scheme, path or default port');
}

// The same marks as deploy/provision/site-check.mjs: a header that only our Worker or its PHP writes, or the REST link.
const MARK = /^x-(d1|pf|php)-|^x-entrypoint$/;
const write = (row) => appendFileSync(file, JSON.stringify({ t: new Date().toISOString(), ...row }) + '\n', { mode: 0o600 });
const id = `${process.pid}-${randomBytes(4).toString('hex')}`;
write({ ready: host, id }); // a failure here stops the run at start
let requests = 0;
let lost = 0;
// After the start, a row that cannot be written must not change what the CLI gets.
const record = (row) => {
  try { write({ id, ...row }); }
  catch (e) { lost++; process.stderr.write(`request-trace: a row was not written (${e.code || 'error'})\n`); }
};
// A process that is killed writes no end row. If this write fails, there is no end row either.
process.on('exit', () => {
  try { write({ end: id, requests, lost }); }
  catch (e) { process.stderr.write(`request-trace: the end row was not written (${e.code || 'error'})\n`); }
});

const real = globalThis.fetch;
globalThis.fetch = async function tracedFetch(input, init) {
  let url;
  try { url = new URL(input instanceof Request ? input.url : input); } catch { return real(input, init); }
  if (url.host !== host) return real(input, init);
  const method = String(init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
  const row = { method, path: url.pathname };
  requests++; // counted before the request, so one that is still open at exit has a count and no row
  const t0 = Date.now();
  let res;
  try { res = await real(input, init); }
  catch (e) { record({ ...row, status: 0, ms: Date.now() - t0 }); throw e; }
  // The status, marks and length of a followed redirect belong to another path, so they are not put on this one.
  if (res.redirected) { record({ ...row, redirected: true, ms: Date.now() - t0 }); return res; }
  let body = null;
  try { body = Buffer.from(await res.clone().arrayBuffer()); } catch { /* bytes stays null: the body did not arrive */ }
  let restNoRoute = false;
  try { restNoRoute = JSON.parse(body.toString('utf8')).code === 'rest_no_route'; } catch { /* not that answer */ }
  record({
    ...row, status: res.status, ms: Date.now() - t0, bytes: body ? body.length : null, restNoRoute,
    marks: [...res.headers.keys()].filter((n) => MARK.test(n)),
    restLink: (res.headers.get('link') || '').includes('rel="https://api.w.org/"'),
    colo: /-([A-Z]{3})$/.exec(res.headers.get('cf-ray') || '')?.[1] || null,
  });
  return res;
};
