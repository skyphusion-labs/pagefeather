// The local proof of tests/live/request-trace.mjs (pagefeather#4524): the real site check runs in a child process with the
// preload, against a local server whose first answer is an early one (404 without a mark). Run: node tests/live/request-trace.test.mjs
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const at = (p) => fileURLToPath(new URL(p, import.meta.url));
const preload = pathToFileURL(at('./request-trace.mjs')).href;
const check = pathToFileURL(at('../../deploy/provision/site-check.mjs')).href;

const serve = async (handler) => {
  const s = createServer(handler);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return { s, host: `127.0.0.1:${s.address().port}` };
};
let n = 0;
const site = await serve((req, res) => {
  if (++n === 1) { res.writeHead(404, { 'cf-ray': '0123456789abcdef-EWR' }); return res.end('REPLY-SECRET early'); }
  res.writeHead(200, { 'x-d1-failures': '0', 'x-pf-build': 'HEADER-VALUE', link: '<x>; rel="https://api.w.org/"' });
  res.end('REPLY-SECRET page');
});
const other = await serve((req, res) => res.end('ok'));
const dir = mkdtempSync(join(tmpdir(), 'request-trace-'));
const file = join(dir, 'trace.jsonl');
try {
  const script = `const { checkSite } = await import(${JSON.stringify(check)});
    await fetch('http://${other.host}/not-the-site');
    await checkSite({ origin: 'http://${site.host}', token: 'TOKEN-SECRET', kind: 'b-dosql', woo: false, waitMs: 2000, retryMs: 1, settleMs: 0, hitWaitMs: 0 });
    await fetch('http://${site.host}/q?a=QUERY-SECRET', { method: 'post', body: 'BODY-SECRET', headers: { cookie: 'COOKIE-SECRET' } });`;
  await run(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, NODE_OPTIONS: `--import ${preload}`, PF_TRACE_HOST: site.host, PF_TRACE_FILE: file },
  });
  const text = readFileSync(file, 'utf8');
  const [ready, ...rows] = text.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(ready.ready, site.host);
  const early = rows[0];
  assert.deepEqual(
    [early.method, early.path, early.status, early.bytes, early.marks, early.restLink, early.restNoRoute, early.colo],
    ['GET', '/', 404, 'REPLY-SECRET early'.length, [], false, false, 'EWR']);
  assert.deepEqual([rows[1].status, rows[1].marks.sort(), rows[1].restLink, rows[1].colo], [200, ['x-d1-failures', 'x-pf-build'], true, null]);
  assert.equal(rows.length, n, 'one row for each request that the site server got');
  assert.deepEqual([rows.at(-1).method, rows.at(-1).path], ['POST', '/q']);
  assert.doesNotMatch(text, /SECRET|HEADER-VALUE|not-the-site/);
  console.log('ok    an early answer and every later request to the site are recorded, and nothing else');

  const env = { ...process.env, NODE_OPTIONS: `--import ${preload}`, PF_TRACE_HOST: site.host };
  delete env.PF_TRACE_FILE;
  await assert.rejects(run(process.execPath, ['-e', ''], { env }), /set both PF_TRACE_HOST and PF_TRACE_FILE/);
  console.log('ok    with one setting missing the run stops, so a run cannot go on without a trace');
} finally {
  site.s.close();
  other.s.close();
  rmSync(dir, { recursive: true, force: true });
}
