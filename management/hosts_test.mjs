// Host rules of #3866 on the three host adapters. Every case here is simulated:
// no provider runtime, no provider database and no provider API.
import assert from 'node:assert/strict';
import { issueToken } from './auth.mjs';
import { authStore } from './sql-store.mjs';
import { sqliteStore } from './sqlite.mjs';
import { operationStore } from './operations.mjs';
import { openapi } from './http.mjs';
import { guarded, parseOrigin } from './hosts/guard.mjs';
import { localHandler, localOrigin, localWriteStore } from './hosts/local.mjs';
import { cloudflareHost } from './hosts/cloudflare.mjs';
import { serveBunny } from './hosts/bunny.mjs';
import { checkWorkerBindings, workerBindings } from './hosts/cloudflare-config.mjs';
import { bunnyEnvironment, checkBunnyEnvironment } from './hosts/bunny-config.mjs';

const schema = await Deno.readTextFile(new URL('./schema.sql', import.meta.url));
const hosted = 'https://management.example';
const loopback = 'http://127.0.0.1:8080';

// A fake of the store seam on an in-memory SQLite database.
function fakeDriver(db) {
  const calls = { atomic: 0, read: 0 };
  return { calls,
    async read({ sql, params }) { calls.read++; return { rows: db.prepare(sql).all(...params), changes: 0 }; },
    async atomic() { calls.atomic++; return []; },
  };
}
const createStore = driver => ({
  auth: authStore(async (sql, params) => (await driver.read({ sql, params })).rows),
  operations: {
    async get() { return null; },
    async historyPage() { return { operations: [], nextCursor: null }; },
  },
});

function emptyStore() {
  const store = sqliteStore(':memory:');
  store.db.exec(schema);
  return store;
}

// Each adapter takes a configured origin value and returns { handle, request, reads }.
const adapters = {
  local(store, value, writes) {
    let reads = 0;
    const auth = { lookup(digest) { reads++; return store.lookup(digest); } };
    const origin = value === undefined ? null : parseOrigin(value, { localPort: 8080 });
    const handle = localHandler({ origin, auth, operations: operationStore(store.db),
      writeStore: localWriteStore(store.db, name => ({ PF_MANAGEMENT_WRITES: writes, PF_MANAGEMENT_STORE_ID: 'store',
        PF_MANAGEMENT_GENERATION: '1' })[name]) });
    return { handle, reads: () => reads };
  },
  cloudflare(store, value, writes) {
    const driver = fakeDriver(store.db);
    const host = cloudflareHost({ createDriver: binding => binding, createStore });
    const env = { DB: driver, PF_MANAGEMENT_WRITES: writes, ...(value === undefined ? {} : { PF_MANAGEMENT_ORIGIN: value }) };
    return { handle: request => host.fetch(request, env), reads: () => driver.calls.read, driver };
  },
  bunny(store, value, writes) {
    const driver = fakeDriver(store.db);
    const handle = serveBunny({ net: { http: { serve: handler => handler } } },
      { origin: value, driver, createStore, writes });
    return { handle, reads: () => driver.calls.read, driver };
  },
};
const originOf = name => name === 'local' ? loopback : hosted;

// Wait for a child service. Fail at once if it stopped, and never wait without an end.
async function listening(child, port) {
  let stopped = false;
  child.status.then(() => { stopped = true; });
  for (let i = 0; i < 1200 && !stopped; i++) {
    try {
      (await Deno.connect({ hostname: '127.0.0.1', port })).close();
      return;
    } catch { await new Promise(resolve => setTimeout(resolve, 50)); }
  }
  throw new Error('The service did not listen');
}
function stop(child) {
  try { child.kill(); } catch { /* it already stopped */ }
}

// The Host header is what a client sends for this URL.
function request(url, { headers = {}, ...options } = {}) {
  return new Request(url, { ...options, headers: { host: new URL(url).host, ...headers } });
}

const site = '/api/v1/tenants/t/sites/s/';
const routes = ['/api/v1/health', '/api/v1/openapi.json', site + 'status', site + 'operations', site + 'operations/one'];

function assertUncached(response) {
  assert.equal(response.headers.get('cache-control'), 'private, no-store, no-cache, max-age=0');
  assert.equal(response.headers.get('cdn-cache-control'), 'no-store');
  assert.equal(response.headers.get('surrogate-control'), 'no-store');
  assert.equal(response.headers.get('set-cookie'), null);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('content-security-policy'), "default-src 'none'; frame-ancestors 'none'");
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
}

async function outcome(handle, value) {
  const response = await handle(value);
  assertUncached(response);
  return [response.status, (await response.json()).error?.kind ?? null];
}

for (const [name, adapter] of Object.entries(adapters)) {
  Deno.test('simulated ' + name + ': N17 only the exact origin reaches routing, uncached', async () => {
    const store = emptyStore();
    try {
      const origin = originOf(name);
      const { handle, reads } = adapter(store, origin);
      const { token } = issueToken();
      const bearer = { authorization: 'Bearer ' + token };
      assert.deepEqual(await outcome(handle, request(origin + '/api/v1/health')), [200, null]);
      assert.deepEqual(await outcome(handle, request(origin + site + 'operations', { headers: bearer })),
        [401, 'unauthenticated']);
      assert.equal(reads(), 1);
      const others = name === 'local'
        ? ['http://evil.example:8080', 'http://localhost:8080', 'http://127.0.0.1:8081', 'https://127.0.0.1:8080',
          'http://[::1]:8080']
        : ['https://evil.example', 'http://management.example', 'https://management.example:8443',
          'https://sub.management.example', 'https://example', 'https://management.example.',
          // A second provider name of one deployment, such as a Workers version URL.
          'https://0a1b2c3d-management.example.workers.dev'];
      for (const other of others) {
        for (const path of ['/api/v1/health', site + 'operations']) {
          assert.deepEqual(await outcome(handle, request(other + path, { headers: bearer })),
            [421, 'wrong_origin'], other + path);
        }
      }
      assert.equal(reads(), 1, 'a refused origin must not reach the store');
    } finally { store.close(); }
  });

  Deno.test('simulated ' + name + ': a missing or invalid origin refuses every route', async () => {
    const store = emptyStore();
    try {
      const origin = originOf(name);
      const invalid = [undefined, '', '*', origin + '/', origin + '/api', origin + ',' + origin,
        'https://Management.example', 'https://management.example:443', 'https://127.0.0.1', 'https://localhost',
        'https://management.example.', 'http://management.example', 'http://0.0.0.0:8080', 'http://127.0.0.1:9999'];
      for (const value of invalid) {
        const { handle } = adapter(store, value);
        for (const path of routes) {
          assert.deepEqual(await outcome(handle, request(origin + path)), [503, 'origin_not_configured'],
            String(value) + ' ' + path);
        }
      }
    } finally { store.close(); }
  });

  for (const writes of [undefined, 'test-change']) Deno.test('simulated ' + name + ': N13 an empty store answers only the two public reads, writes ' + (writes ?? 'off'), async () => {
    const store = emptyStore();
    try {
      const origin = originOf(name);
      const { handle, driver } = adapter(store, origin, writes);
      const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'");
      const count = () => Object.fromEntries(tables.all().map(({ name }) =>
        [name, store.db.prepare('SELECT count(*) AS n FROM ' + name).get().n]));
      const before = count();
      const bootstrap = ['/', '/setup', '/register', '/api/v1/register', '/api/v1/tenants', '/api/v1/tokens',
        '/api/v1/tenants/t', '/api/v1/tenants/t/sites', site + 'operations', site + 'operations/one/cancel', site + 'approvals'];
      const answered = [];
      for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
        for (const path of new Set([...routes, ...bootstrap])) {
          for (const headers of [{}, { authorization: 'Bearer ' + issueToken().token }]) {
            const response = await handle(request(origin + path, { method, headers }));
            assertUncached(response);
            if (response.ok) answered.push(method + ' ' + path);
            else await response.body?.cancel();
          }
        }
      }
      assert.deepEqual([...new Set(answered)].sort(), ['GET /api/v1/health', 'GET /api/v1/openapi.json']);
      assert.deepEqual(count(), before);
      assert.equal(driver?.calls.atomic ?? 0, 0);
      const spec = await (await handle(request(origin + '/api/v1/openapi.json'))).json();
      assert.deepEqual(spec, openapi({ writes: Boolean(writes) }));
    } finally { store.close(); }
  });
}

Deno.test('simulated: a handler that throws still gives an uncached fixed refusal', async () => {
  const handle = guarded({ origin: parseOrigin(hosted), handler: () => { throw Error('private'); } });
  assert.deepEqual(await outcome(handle, request(hosted + '/api/v1/health')), [503, 'unavailable']);
});

Deno.test('simulated: a page keeps its own policy, and no handler can allow a cache or another type', async () => {
  const policy = "default-src 'none'; script-src 'self'; frame-ancestors 'none'";
  const handle = guarded({ origin: parseOrigin(hosted), handler: () => new Response('', { headers: {
    'content-security-policy': policy, 'cache-control': 'public', 'x-content-type-options': 'other' } }) });
  const { headers } = await handle(request(hosted + '/'));
  assert.equal(headers.get('content-security-policy'), policy);
  assert.equal(headers.get('x-content-type-options'), 'nosniff');
  assert.equal(headers.get('cache-control'), 'private, no-store, no-cache, max-age=0');
});

Deno.test('simulated: hosted hosts without a store driver refuse protected routes', async () => {
  const { token } = issueToken();
  const headers = { authorization: 'Bearer ' + token };
  const cloudflare = cloudflareHost();
  const bunny = serveBunny({ net: { http: { serve: handler => handler } } }, { origin: hosted });
  for (const handle of [value => cloudflare.fetch(value, { PF_MANAGEMENT_ORIGIN: hosted, DB: {} }), bunny]) {
    assert.deepEqual(await outcome(handle, request(hosted + '/api/v1/health')), [200, null]);
    assert.deepEqual(await outcome(handle, request(hosted + site + 'operations', { headers })),
      [503, 'store_unavailable']);
  }
});

Deno.test('N18 the RP ID is the full host name, and an IP address has none', () => {
  assert.equal(parseOrigin(hosted).rpId, 'management.example');
  assert.equal(parseOrigin('https://a.b.management.example:8443').rpId, 'a.b.management.example');
  assert.equal(parseOrigin('http://localhost:8080', { localPort: 8080 }).rpId, 'localhost');
  assert.equal(parseOrigin(loopback, { localPort: 8080 }).rpId, null);
});

Deno.test('N19 the local origin is loopback with the listening port', () => {
  assert.equal(localOrigin(undefined, 8080).origin, loopback);
  assert.equal(localOrigin(undefined, 80).origin, 'http://127.0.0.1');
  assert.equal(localOrigin('http://localhost:8080', 8080).host, 'localhost:8080');
  for (const value of ['', 'http://localhost:8081', 'https://localhost:8080', 'http://0.0.0.0:8080',
    'http://machine.local:8080', loopback + '/']) {
    assert.throws(() => localOrigin(value, 8080), /Invalid PF_MANAGEMENT_ORIGIN/, value);
  }
});

Deno.test('N19 a real local listener binds loopback and checks the exact Host header', async () => {
  const directory = await Deno.makeTempDir();
  const path = directory + '/auth.db';
  const store = sqliteStore(path);
  store.db.exec(schema);
  store.close();
  const probe = Deno.listen({ hostname: '127.0.0.1', port: 0 });
  const port = probe.addr.port;
  probe.close();
  const child = new Deno.Command(Deno.execPath(), {
    cwd: new URL('../', import.meta.url),
    args: ['run', '--no-prompt', '--allow-env=PF_MANAGEMENT_SQLITE,PF_MANAGEMENT_PORT,PF_MANAGEMENT_STATUS_CONFIG,PF_MANAGEMENT_ORIGIN',
      '--allow-read=' + directory, '--allow-write=' + directory, '--allow-net=127.0.0.1:' + port,
      'management/serve.mjs'],
    clearEnv: true, env: { PF_MANAGEMENT_SQLITE: path, PF_MANAGEMENT_PORT: String(port) },
    stdout: 'null', stderr: 'null',
  }).spawn();
  try {
    await listening(child, port);
    // This launch gives no access to the switch, so the write routes are off.
    const off = await fetch('http://127.0.0.1:' + port + site + 'operations', { method: 'POST' });
    assert.deepEqual([off.status, (await off.json()).error.kind], [404, 'not_found']);
    const send = async (hostLine, target = '/api/v1/health') => {
      const connection = await Deno.connect({ hostname: '127.0.0.1', port });
      await connection.write(new TextEncoder().encode(
        'GET ' + target + ' HTTP/1.1\r\n' + hostLine + 'Connection: close\r\n\r\n'));
      const reply = await new Response(connection.readable).text();
      return Number(reply.split(' ')[1]);
    };
    assert.equal(await send('Host: 127.0.0.1:' + port + '\r\n'), 200);
    for (const host of ['rebound.example:' + port, '127.0.0.1', 'localhost:' + port, '127.000.000.001:' + port,
      '127.0.0.1:' + (port + 1), '2130706433:' + port]) {
      assert.equal(await send('Host: ' + host + '\r\n'), 421, host);
    }
    assert.equal(await send('Host: 127.0.0.1:' + port + '\r\n', 'http://rebound.example/api/v1/health'), 421);
  } finally {
    stop(child);
    await child.status;
    await Deno.remove(directory, { recursive: true });
  }
});

Deno.test('N10 the Worker configuration is one D1 binding and one plain variable', () => {
  const good = workerBindings({ origin: hosted, databaseId: 'database' });
  assert.equal(good.length, 2);
  assert.equal(checkWorkerBindings(good), good);
  for (const extra of [{ type: 'secret_text', name: 'CLOUDFLARE_API_TOKEN' }, { type: 'plain_text', name: 'CF_D1_TOKEN' },
    { type: 'secret_text', name: 'OTHER' }, { type: 'plain_text', name: 'MY_API_TOKEN' }]) {
    assert.throws(() => checkWorkerBindings([...good, extra]), /forbidden_worker_binding/, extra.name);
  }
  assert.throws(() => checkWorkerBindings([good[0], { ...good[1], type: 'secret_text' }]), /forbidden_worker_binding/);
});

Deno.test('simulated cloudflare: N10 an environment with an API token name serves nothing', async () => {
  const host = cloudflareHost();
  const call = env => outcome(value => host.fetch(value, { PF_MANAGEMENT_ORIGIN: hosted, ...env }),
    request(hosted + '/api/v1/health'));
  assert.deepEqual(await call({ DB: {} }), [200, null]);
  for (const name of ['CLOUDFLARE_API_TOKEN', 'CF_API_TOKEN', 'CF_D1_TOKEN', 'CLOUDFLARE_API_KEY']) {
    assert.deepEqual(await call({ [name]: 'fixture' }), [503, 'forbidden_credential'], name);
  }
});

Deno.test('N10 the Worker binding check compares each name and value', () => {
  const [database, origin] = workerBindings({ origin: hosted, databaseId: 'database' });
  const lists = {
    'a comma in one name': [{ type: 'd1', name: 'DB,plain_text:PF_MANAGEMENT_ORIGIN', id: 'database' }],
    'a duplicate database': [database, database],
    'a duplicate origin': [origin, origin],
    'a third binding': [database, origin, origin],
    'a refused origin text': [database, { ...origin, text: 'not an origin' }],
    'an empty database id': [{ ...database, id: '' }, origin],
    'no database id': [{ type: 'd1', name: 'DB' }, origin],
    'not a list': {},
  };
  for (const [name, list] of Object.entries(lists)) {
    assert.throws(() => checkWorkerBindings(list), { message: 'forbidden_worker_binding' }, name);
  }
  assert.ok(checkWorkerBindings([origin, database]));
});

Deno.test('N21 an install list has the write switch once, with the exact word, or not at all', () => {
  for (const [list, check, text] of [
    [workerBindings({ origin: hosted, databaseId: 'database', writes: true }), checkWorkerBindings, 'text'],
    [bunnyEnvironment({ origin: hosted, writes: true }), checkBunnyEnvironment, 'value'],
  ]) {
    const on = list.at(-1), rest = list.slice(0, -1);
    assert.deepEqual([on.name, on[text]], ['PF_MANAGEMENT_WRITES', 'test-change']);
    assert.equal(check(list), list);
    assert.equal(check(rest), rest);
    for (const wrong of [[...rest, on, on], [on, on], [...rest, { ...on, [text]: 'true' }], [...rest, { ...on, [text]: '' }],
      [...rest, { ...on, type: 'secret_text' }], [...rest, { ...on, name: 'PF_MANAGEMENT_WRITE' }], [on]]) {
      assert.throws(() => check(wrong), /^Error: forbidden_/, JSON.stringify(wrong));
    }
  }
});

Deno.test('N10 the Bunny environment is exactly the origin variable', () => {
  const good = bunnyEnvironment({ origin: hosted });
  assert.equal(checkBunnyEnvironment(good), good);
  const [origin] = good;
  const lists = [[], [origin, origin], [origin, { type: 'secret', name: 'BUNNYNET_API_KEY', value: 'fixture' }],
    [{ ...origin, name: 'BUNNY_API_KEY' }], [{ ...origin, name: 'PF_MANAGEMENT_ORIGIN,OTHER' }],
    [{ ...origin, type: 'secret' }], [{ ...origin, value: 'not an origin' }], {}];
  for (const list of lists) {
    assert.throws(() => checkBunnyEnvironment(list), { message: 'forbidden_bunny_environment' }, JSON.stringify(list));
  }
});

Deno.test('simulated bunny: N10 an account key name serves nothing, a database token name is allowed', async () => {
  const call = environmentNames => outcome(
    serveBunny({ net: { http: { serve: handler => handler } } }, { origin: hosted, environmentNames }),
    request(hosted + '/api/v1/health'));
  assert.deepEqual(await call(['PF_MANAGEMENT_ORIGIN', 'PF_MANAGEMENT_DB_URL', 'PF_MANAGEMENT_DB_TOKEN']), [200, null]);
  for (const name of ['BUNNYNET_API_KEY', 'BUNNY_API_KEY', 'BUNNY_KEY', 'BUNNY_ACCESS_KEY', 'BUNNY_STORAGE_ACCESS_KEY',
    'CLOUDFLARE_API_TOKEN']) {
    assert.deepEqual(await call(['PF_MANAGEMENT_ORIGIN', name]), [503, 'forbidden_credential'], name);
  }
  assert.deepEqual(await call(null), [503, 'environment_unreadable']);
});
