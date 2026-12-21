// Uses the pinned Wrangler installation in deploy/tools, shared by the CI job.
// The same loopback server checks Node and the vendored client in workerd (#3785).
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { cfFetch } from '../../provision/cf.mjs';

const { Miniflare } = createRequire(new URL('../../tools/package.json', import.meta.url))('miniflare');
const calls = [];
const server = createServer((req, res) => {
  calls.push([req.method, req.url]);
  req.resume();
  if (req.url === '/redirect') res.writeHead(307, { Location: '/target' });
  res.end('{"success":true,"result":"ok"}');
});

// This function also runs inside the Worker. Only the network destination changes.
async function exercise(client, origin, method, path) {
  const body = method === 'PUT' ? new FormData() : undefined;
  body?.append('metadata', '{}');
  try {
    const result = await client('fixture', method, path, {
      body, sleep: async () => {}, log: () => {},
      fetchImpl: (_, init) => fetch(origin + path, init),
    });
    return result.result;
  } catch (error) {
    return error.message;
  }
}

server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
const vendor = fileURLToPath(new URL('../vendor/provision/', import.meta.url));
let mf;
try {
  mf = new Miniflare({
    compatibilityDate: '2026-07-01', compatibilityFlags: ['nodejs_compat'],
    cf: false, modulesRoot: vendor,
    modules: [
      { type: 'ESModule', path: vendor + 'probe.mjs', contents: `
        import { cfFetch } from './cf.mjs';
        ${exercise}
        export default { async fetch(request) {
          const { method, path } = await request.json();
          return Response.json(await exercise(cfFetch, '${origin}', method, path));
        } };
      ` },
      { type: 'ESModule', path: vendor + 'cf.mjs' },
    ],
  });
  for (const host of ['workerd', 'Node']) {
    for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
      for (const path of ['/ok', '/redirect']) {
        calls.length = 0;
        const result = host === 'Node' ? await exercise(cfFetch, origin, method, path)
          : await (await mf.dispatchFetch('http://fixture.test/', {
            method: 'POST', body: JSON.stringify({ method, path }),
          })).json();
        assert.equal(result, path === '/ok' ? 'ok' : 'Cloudflare API answered a redirect (refused)', host + ' ' + method + path);
        assert.deepEqual(calls, [[method, path]], 'one request and no redirect target');
      }
      console.log('PASS', host, method, '200 accepted, 307 refused without follow or retry');
    }
  }
} finally {
  server.close();
  await mf?.dispose();
}
