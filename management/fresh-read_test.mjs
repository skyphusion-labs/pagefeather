// The reads of the quiet wait open a connection each (#4045). The servers here are local. The HTTPS server
// speaks HTTP/2 and HTTP/1.1, with a certificate that the test makes. The connections are counted at the
// server. This file runs on Deno and on Node.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createSecureServer } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { freshFetch, quiet, readerFor, REPLY_LIMIT } from './install/quiet.mjs';

function certificate() {
  const folder = mkdtempSync(join(tmpdir(), 'pf-fresh-'));
  try {
    const key = join(folder, 'key.pem'), cert = join(folder, 'cert.pem'), config = join(folder, 'openssl.cnf');
    // The test names each extension in its own config. The default config of some OpenSSL versions marks the
    // certificate as a CA, and a client then refuses it as the certificate of a server.
    writeFileSync(config, ['[req]', 'distinguished_name = name', 'x509_extensions = server', 'prompt = no',
      '[name]', 'CN = localhost',
      '[server]', 'subjectAltName = DNS:localhost', 'basicConstraints = critical, CA:FALSE', ''].join('\n'));
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-days', '1', '-config', config, '-keyout', key, '-out', cert], { stdio: 'ignore' });
    return { key: readFileSync(key, 'utf8'), cert: readFileSync(cert, 'utf8') };
  } finally { rmSync(folder, { recursive: true }); }
}

// body gets the request and gives the reply. ports: the client port of each request, so one value is one
// connection. versions: the HTTP version of each request, on Node only.
async function served(tls, body) {
  const ports = [], versions = [];
  const answer = (port, request) => {
    ports.push(port);
    return body(request);
  };
  let port, stop;
  if (globalThis.Deno) {
    const server = Deno.serve({ ...tls, hostname: '127.0.0.1', port: 0, onListen() {} },
      (request, info) => answer(info.remoteAddr.port, request));
    port = server.addr.port;
    stop = () => server.shutdown();
  } else {
    const handle = async (incoming, outgoing) => {
      versions.push(incoming.httpVersion);
      const reply = await answer(incoming.socket.remotePort, new Request('http://localhost' + incoming.url));
      outgoing.writeHead(reply.status, Object.fromEntries(reply.headers));
      outgoing.end(Buffer.from(await reply.arrayBuffer()));
    };
    const sockets = new Set();
    const server = tls ? createSecureServer({ ...tls, allowHTTP1: true }, handle) : createServer(handle);
    server.on('connection', socket => sockets.add(socket));
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    port = server.address().port;
    stop = () => new Promise(done => { server.close(done); for (const socket of sockets) socket.destroy(); });
  }
  const origin = tls ? `https://localhost:${port}` : `http://127.0.0.1:${port}`;
  return { origin, ports, versions, connections: () => new Set(ports).size, stop };
}

const tls = certificate();
const ca = tls.cert;
// The quiet wait on a clock that moves 2 seconds for each look, so it takes no real time.
const waitFor = read => quiet(read, { sleep: async () => {}, clock: (time => () => time += 2000)(0) });
const reply = () => new Response('{"ok":true}', { status: 401, headers: { 'x-content-type-options': 'nosniff' } });

test('https: each read is on a connection of its own, and the wait counts them', async () => {
  const server = await served(tls, reply);
  try {
    const done = await waitFor(async () => {
      const response = await freshFetch(server.origin + '/', { method: 'POST', ca });
      assert.equal(response.status, 401);
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.deepEqual(await response.json(), { ok: true });
      assert.equal(response.localPort, server.ports.at(-1));
      return response.connection;
    });
    assert.deepEqual(done, { reads: 20, connections: 20 });
    assert.equal(server.connections(), 20);
  } finally { await server.stop(); }
});

// The control: the server speaks HTTP/2, and there "connection: close" closes nothing.
test('https: fetch with "connection: close" stays on one connection', { skip: !globalThis.Deno }, async () => {
  const server = await served(tls, reply);
  const client = Deno.createHttpClient({ caCerts: [ca] });
  try {
    for (let read = 0; read < 5; read++) {
      await (await fetch(server.origin + '/', { client, headers: { connection: 'close' } })).body.cancel();
    }
    assert.equal(server.ports.length, 5);
    assert.equal(server.connections(), 1);
    // The read that the installer had names no connection, so the wait does not end as good with it.
    assert.equal(await waitFor(async () => {
      const response = await fetch(server.origin + '/', { client, headers: { connection: 'close' } });
      await response.body.cancel();
      return response.status === 401;
    }), false);
    assert.equal(server.connections(), 1);
  } finally {
    client.close();
    await server.stop();
  }
});

// The same control with the fetch of Node, in a child process that trusts the test certificate. Whether that
// fetch speaks HTTP/2 is a choice of the Node version, so the result is read from what the server saw. This is a
// measurement, not a gate: it passes with HTTP/2 and with HTTP/1.1, and the Node of CI (24) speaks HTTP/1.1.
// The Deno control above is the one that holds the HTTP/2 case in CI.
test('https: the Node fetch with "connection: close" closes nothing where it speaks HTTP/2',
  { skip: Boolean(globalThis.Deno) }, async t => {
    const server = await served(tls, reply);
    const folder = mkdtempSync(join(tmpdir(), 'pf-fresh-'));
    try {
      const file = join(folder, 'cert.pem');
      writeFileSync(file, ca);
      await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `for (let read = 0; read < 5; read++) {
        await (await fetch(${JSON.stringify(server.origin + '/')}, { headers: { connection: 'close' } })).body.cancel();
      }`], { env: { ...process.env, NODE_EXTRA_CA_CERTS: file }, timeout: 30_000 });
      assert.equal(server.versions.length, 5);
      const version = server.versions[0];
      t.diagnostic(`Node ${process.versions.node}: fetch spoke HTTP/${version} and used ` +
        `${server.connections()} connections for 5 reads`);
      assert.equal(server.connections(), version === '2.0' ? 1 : 5);
    } finally {
      rmSync(folder, { recursive: true });
      await server.stop();
    }
  });

test('local http: each read is on a connection of its own', async () => {
  const server = await served(null, reply);
  try {
    const used = new Set();
    for (let read = 0; read < 3; read++) used.add((await freshFetch(server.origin + '/')).connection);
    assert.equal(used.size, 3);
    assert.equal(server.connections(), 3);
  } finally { await server.stop(); }
});

test('the real fetch is read through new connections, and another fetch is read as it is', () => {
  assert.equal(readerFor(fetch), freshFetch);
  const own = async () => {};
  assert.equal(readerFor(own), own);
});

test('a read follows no redirect, and has a time limit and a size limit', async () => {
  let release;
  const held = new Promise(done => { release = done; });
  const server = await served(tls, async request => {
    const path = new URL(request.url).pathname;
    if (path === '/moved') return new Response(null, { status: 302, headers: { location: '/' } });
    if (path === '/large') return new Response('x'.repeat(Number(new URL(request.url).search.slice(1))));
    if (path === '/held') await held;
    return reply();
  });
  try {
    const moved = await freshFetch(server.origin + '/moved', { ca });
    assert.equal(moved.status, 302);
    assert.equal(server.ports.length, 1);
    const whole = await freshFetch(`${server.origin}/large?${REPLY_LIMIT}`, { ca });
    assert.equal((await whole.text()).length, REPLY_LIMIT);
    await assert.rejects(freshFetch(`${server.origin}/large?${REPLY_LIMIT + 1}`, { ca }), /^Error: fresh_request_failed$/);
    await assert.rejects(freshFetch(server.origin + '/held', { ca, signal: AbortSignal.timeout(200) }),
      /^Error: fresh_request_failed$/);
  } finally {
    release();
    await server.stop();
  }
});

test('a read checks the certificate and the host name, and its error holds nothing of the request', async () => {
  const server = await served(tls, reply);
  const secret = 'S'.repeat(43);
  const refused = async (url, options = {}) => {
    const error = await freshFetch(url, { headers: { authorization: 'Bearer ' + secret }, ...options })
      .then(() => null, failed => failed);
    assert.equal(error?.message, 'fresh_request_failed', url);
    assert.equal(error.cause, undefined);
  };
  try {
    // A certificate that no one signed, and a host name that is not in the certificate.
    await refused(server.origin + '/');
    await refused(server.origin.replace('localhost', '127.0.0.1') + '/', { ca });
    // Plain HTTP only on the loopback address.
    await refused('http://service.example/');
    assert.equal(server.ports.length, 0);
  } finally { await server.stop(); }
});
