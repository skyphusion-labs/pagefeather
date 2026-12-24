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
const { traceProblems } = await import('./request-trace-check.mjs');
const check = pathToFileURL(at('../../deploy/provision/site-check.mjs')).href;

const serve = async (handler) => {
  const s = createServer(handler);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return { s, host: `127.0.0.1:${s.address().port}` };
};
let n = 0;
const site = await serve((req, res) => {
  if (req.url === '/go') { res.writeHead(302, { location: '/end' }); return res.end(); }
  if (req.url === '/end') { res.writeHead(200, { 'x-pf-build': '1' }); return res.end('end'); }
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
  const end = rows.pop();
  assert.deepEqual([end.end, end.requests, end.lost], [ready.id, rows.length, 0]);
  assert.deepEqual(traceProblems(text), []);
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

  for (const bad of ['Site.example.invalid', 'site.example.invalid:443', 'site.example.invalid:80', 'https://site.example.invalid', 'site.example.invalid/',
    'site.example.invalid.', '*.example.invalid', 'a.example.invalid,b.example.invalid', '"site.example.invalid"', "'site.example.invalid'"]) {
    await assert.rejects(run(process.execPath, ['-e', ''], { env: { ...env, PF_TRACE_FILE: join(dir, 'bad.jsonl'), PF_TRACE_HOST: bad } }),
      /PF_TRACE_HOST is a host name only/, bad);
  }
  for (const good of ['site.example.invalid', 'a-1.b.example.invalid:8443', '[::1]:8080']) {
    await run(process.execPath, ['-e', ''], { env: { ...env, PF_TRACE_FILE: join(dir, 'good.jsonl'), PF_TRACE_HOST: good } });
  }
  console.log('ok    a host setting that could match no request stops the run at start');

  const traced = (script, out) => run(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...env, NODE_OPTIONS: `--import ${preload}`, PF_TRACE_FILE: out },
  });
  const redirected = join(dir, 'redirect.jsonl');
  await traced(`await (await fetch('http://${site.host}/go')).text();`, redirected);
  const [, row, ...rest] = readFileSync(redirected, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual([Object.keys(row).sort(), row.path, row.redirected, rest.length], [['id', 'method', 'ms', 'path', 'redirected', 't'], '/go', true, 1]);
  console.log('ok    a followed redirect does not give the first path the last answer');

  // The trace file becomes a directory after the start, so every later write fails.
  const broken = join(dir, 'broken.jsonl');
  const { stdout, stderr } = await traced(`import { mkdirSync, rmSync } from 'node:fs';
    rmSync(${JSON.stringify(broken)}); mkdirSync(${JSON.stringify(broken)});
    const res = await fetch('http://${site.host}/end');
    process.stdout.write(res.status + ' ' + await res.text());`, broken);
  assert.equal(stdout, '200 end');
  assert.match(stderr, /a row was not written \(EISDIR\)/);
  assert.match(stderr, /the end row was not written \(EISDIR\)/);
  console.log('ok    a row that cannot be written does not make the fetch reject, and it is said');

  // One write fails in the middle of the run: the file is a directory for the second request only.
  const once = join(dir, 'once.jsonl');
  await traced(`import { mkdirSync, renameSync, rmdirSync } from 'node:fs';
    const file = ${JSON.stringify(once)};
    const get = async () => (await fetch('http://${site.host}/end')).text();
    await get();
    renameSync(file, file + '.keep'); mkdirSync(file);
    await get();
    rmdirSync(file); renameSync(file + '.keep', file);
    await get();`, once);
  assert.match(traceProblems(readFileSync(once, 'utf8')).join(), /3 requests, 2 rows, 1 lost/);
  await assert.rejects(run(process.execPath, [at('./request-trace-check.mjs'), once]), { code: 1 });
  console.log('ok    one lost row in the middle makes the run a failed measurement');

  const killed = join(dir, 'killed.jsonl');
  await assert.rejects(traced(`await (await fetch('http://${site.host}/end')).text(); process.kill(process.pid, 'SIGKILL');`, killed), { signal: 'SIGKILL' });
  assert.match(traceProblems(readFileSync(killed, 'utf8')).join(), /^process [0-9a-f-]+: no end row$/);
  console.log('ok    a process that is killed makes the run a failed measurement');

  const open = join(dir, 'open.jsonl');
  await traced(`fetch('http://${site.host}/end'); process.exit(0);`, open);
  assert.match(traceProblems(readFileSync(open, 'utf8')).join(), /1 requests, 0 rows, 0 lost/);
  console.log('ok    a request that is still open at exit is counted');
} finally {
  site.s.close();
  other.s.close();
  rmSync(dir, { recursive: true, force: true });
}
