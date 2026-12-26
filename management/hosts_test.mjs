// Host rules of #3866 on the three host adapters. Every case here is simulated:
// no provider runtime, no provider database and no provider API.
import assert from 'node:assert/strict';
import { issueToken } from './auth.mjs';
import { authStore } from './sql-store.mjs';
import { sqliteDriver, sqliteStore } from './sqlite.mjs';
import { operationStore } from './operations.mjs';
import { openapi } from './http.mjs';
import { guarded, parseOrigin, writesEnabled } from './hosts/guard.mjs';
import { localHandler, localOrigin, localWriteStore } from './hosts/local.mjs';
import { cloudflareHost } from './hosts/cloudflare.mjs';
import { bunnyHost, serveBunny } from './hosts/bunny.mjs';
import { checkWorkerBindings, workerBindings } from './hosts/cloudflare-config.mjs';
import { bunnyEnvironment, checkBunnyEnvironment } from './hosts/bunny-config.mjs';
import { bunnyStore } from './hosts/bunny-store.mjs';
import { serviceStore } from './hosts/store.mjs';
import { managementStore } from './store.mjs';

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
  async ready() {},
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
      { origin: value, driver, createStore, writes, environmentNames: [] });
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
  const bunny = serveBunny({ net: { http: { serve: handler => handler } } }, { origin: hosted, environmentNames: [] });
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
  store.db.exec("INSERT INTO writer_authority VALUES (1, 'store-1', 1, 'active')");
  store.close();
  const probe = Deno.listen({ hostname: '127.0.0.1', port: 0 });
  const port = probe.addr.port;
  probe.close();
  const child = new Deno.Command(Deno.execPath(), {
    cwd: new URL('../', import.meta.url),
    args: ['run', '--no-prompt', '--allow-env=PF_MANAGEMENT_SQLITE,PF_MANAGEMENT_PORT,PF_MANAGEMENT_STATUS_CONFIG,PF_MANAGEMENT_ORIGIN,' +
        'PF_MANAGEMENT_STORE_ID,PF_MANAGEMENT_GENERATION',
      '--allow-read=' + directory, '--allow-write=' + directory, '--allow-net=127.0.0.1:' + port,
      'management/serve.mjs'],
    clearEnv: true, env: { PF_MANAGEMENT_SQLITE: path, PF_MANAGEMENT_PORT: String(port),
      PF_MANAGEMENT_STORE_ID: 'store-1', PF_MANAGEMENT_GENERATION: '1' },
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

const named = { databaseId: 'database', storeId: 'store-1', generation: 1 };

Deno.test('N10 the Worker configuration is one D1 binding and three plain variables', () => {
  const good = workerBindings({ origin: hosted, ...named });
  assert.equal(checkWorkerBindings(good), good);
  for (const extra of [{ type: 'secret_text', name: 'CLOUDFLARE_API_TOKEN' }, { type: 'plain_text', name: 'CF_D1_TOKEN' },
    { type: 'secret_text', name: 'OTHER' }, { type: 'plain_text', name: 'MY_API_TOKEN' }]) {
    assert.throws(() => checkWorkerBindings([...good, extra]), /forbidden_worker_binding/, extra.name);
  }
  for (let index = 1; index < good.length; index++) {
    const changed = good.map((binding, at) => at === index ? { ...binding, type: 'secret_text' } : binding);
    assert.throws(() => checkWorkerBindings(changed), /forbidden_worker_binding/, good[index].name);
  }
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
  const [database, origin, store, generation] = workerBindings({ origin: hosted, ...named });
  const rest = [origin, store, generation];
  const lists = {
    'a comma in one name': [{ type: 'd1', name: 'DB,plain_text:PF_MANAGEMENT_ORIGIN', id: 'database' }, ...rest],
    'a duplicate database': [database, database, store, generation],
    'a duplicate origin': [database, origin, origin, generation],
    'a fifth binding': [database, ...rest, origin],
    'a refused origin text': [database, { ...origin, text: 'not an origin' }, store, generation],
    'an empty database id': [{ ...database, id: '' }, ...rest],
    'no database id': [{ type: 'd1', name: 'DB' }, ...rest],
    'an empty store id': [database, origin, { ...store, text: '' }, generation],
    'not a list': {},
  };
  for (const [name, list] of Object.entries(lists)) {
    assert.throws(() => checkWorkerBindings(list), { message: 'forbidden_worker_binding' }, name);
  }
  assert.ok(checkWorkerBindings([generation, store, origin, database]));
});

const switched = [
  [workerBindings({ origin: hosted, ...named, writes: true }), checkWorkerBindings, 'text'],
  [bunnyEnvironment({ origin: hosted, ...named, writes: true }), checkBunnyEnvironment, 'value'],
];
Deno.test('N21 an install list has the write switch once, with the exact word', () => {
  for (const [list, check, text] of switched) {
    const on = list.at(-1), rest = list.slice(0, -1);
    assert.deepEqual([on.name, on[text]], ['PF_MANAGEMENT_WRITES', 'test-change']);
    assert.equal(check(list), list);
    for (const wrong of [[...rest, on, on], [on, on], [...rest, { ...on, [text]: 'true' }], [...rest, { ...on, [text]: '' }],
      [...rest, { ...on, type: 'secret_text' }], [...rest, { ...on, name: 'PF_MANAGEMENT_WRITE' }], [on]]) {
      assert.throws(() => check(wrong), /^Error: forbidden_/, JSON.stringify(wrong));
    }
  }
});

Deno.test('N21 off is absent on a Worker, and is sent as "off" on Bunny to undo "on"', () => {
  for (const writes of [undefined, false, 'on', 'test-change', 1, {}]) {
    const worker = workerBindings({ origin: hosted, ...named, writes });
    assert.ok(!checkWorkerBindings(worker).some(item => item.name === 'PF_MANAGEMENT_WRITES'));
    const bunny = checkBunnyEnvironment(bunnyEnvironment({ origin: hosted, ...named, writes }));
    assert.deepEqual(bunny.at(-1), { type: 'variable', name: 'PF_MANAGEMENT_WRITES', value: 'off' });
    assert.ok(!writesEnabled(bunny.at(-1).value));
    assert.throws(() => checkBunnyEnvironment(bunny.slice(0, -1)), { message: 'forbidden_bunny_environment' });
  }
});

Deno.test('N10 the Bunny environment is exactly the four variables', () => {
  const good = bunnyEnvironment({ origin: hosted, ...named });
  assert.equal(checkBunnyEnvironment(good), good);
  const [origin, store, generation, writes] = good;
  const lists = [[], [origin], [origin, origin, generation, writes], [...good, origin],
    [origin, store, generation, { type: 'secret', name: 'BUNNYNET_API_KEY', value: 'fixture' }],
    [{ ...origin, name: 'BUNNY_API_KEY' }, store, generation, writes], [{ ...origin, name: 'PF_MANAGEMENT_ORIGIN,OTHER' }, store, generation, writes],
    [{ ...origin, type: 'secret' }, store, generation, writes], [{ ...origin, value: 'not an origin' }, store, generation, writes],
    [origin, { ...store, value: '' }, generation, writes], {}];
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

// A real store on SQLite behind the D1 binding shape, or behind the Bunny pipeline.
function binding(db) {
  const statement = (sql, params = []) => ({ sql, params, bind: (...values) => statement(sql, values),
    all: async () => run(statement(sql, params)) });
  const run = ({ sql, params }) => {
    const prepared = db.prepare(sql);
    return { success: true, results: prepared.all(...params), meta: { changes: 0, changed_db: false, rows_written: 0 } };
  };
  return { prepare: sql => statement(sql), batch: async list => list.map(run) };
}
const bunnyValues = { PF_MANAGEMENT_DB_URL: 'libsql://DB-1-Fake.lite.bunnydb.net/', PF_MANAGEMENT_DB_TOKEN: 'database-token' };
function pipelineFetch(db, hosts) {
  const cell = value => value === null ? { type: 'null' } : typeof value === 'string' ? { type: 'text', value }
    : { type: 'integer', value: String(value) };
  return async (url, init) => {
    hosts.push(new URL(url).hostname);
    const steps = JSON.parse(init.body).requests[0].batch.steps;
    const results = steps.map(({ stmt }) => {
      const prepared = db.prepare(stmt.sql);
      const names = prepared.columns().map(column => column.name);
      const rows = prepared.all(...(stmt.args ?? []).map(arg => arg.type === 'integer' ? Number(arg.value) : arg.value ?? null));
      return { cols: names.map(name => ({ name })), rows: rows.map(row => names.map(name => cell(row[name]))), affected_row_count: 0 };
    });
    // The last step of a read is the ROLLBACK, and no step failed.
    return Response.json({ results: [{ type: 'ok', response: { type: 'batch',
      result: { step_results: results, step_errors: steps.map(() => null) } } }] });
  };
}

const wired = {
  cloudflare(db, values) {
    const host = cloudflareHost();
    const env = { DB: binding(db), PF_MANAGEMENT_ORIGIN: hosted, ...values };
    return request => host.fetch(request, env);
  },
  bunny(db, values) {
    const all = { ...bunnyValues, ...values };
    return serveBunny({ net: { http: { serve: handler => handler } } },
      { origin: hosted, environmentNames: [], ...bunnyStore(name => all[name], { fetcher: pipelineFetch(db, []) }) });
  },
};
const identity = { PF_MANAGEMENT_STORE_ID: 'store-1', PF_MANAGEMENT_GENERATION: '1' };
const history = token => request(hosted + '/api/v1/tenants/t/sites/s/operations', { headers: { authorization: 'Bearer ' + token } });

// A store with one token that can read the history of one site.
async function seeded() {
  const store = emptyStore();
  const { token, digest } = issueToken();
  store.db.exec(`INSERT INTO tenants VALUES ('t'); INSERT INTO principals VALUES ('t', 'p');
    INSERT INTO sites (tenant, id) VALUES ('t', 's'); INSERT INTO grants VALUES ('t', 'p', 's', 'operations.read');
    INSERT INTO writer_authority VALUES (1, 'store-1', 1, 'active')`);
  store.db.prepare('INSERT INTO tokens (digest, tenant, principal, expires_at) VALUES (?, ?, ?, ?)')
    .run(digest, 't', 'p', Date.now() + 60000);
  return { store, token };
}

for (const [name, make] of Object.entries(wired)) {
  Deno.test(`simulated ${name}: the host opens its own driver and checks the store before a protected route`, async () => {
    const { store, token } = await seeded();
    const good = await make(store.db, identity)(history(token));
    assert.equal(good.status, 200);
    assert.deepEqual((await good.json()).operations, []);
    const bad = {
      'no store id': { PF_MANAGEMENT_GENERATION: '1', PF_MANAGEMENT_STORE_ID: undefined },
      'no generation': { ...identity, PF_MANAGEMENT_GENERATION: undefined },
      'a generation that is not a number': { ...identity, PF_MANAGEMENT_GENERATION: 'one' },
    };
    for (const [label, values] of Object.entries(bad)) {
      assert.equal((await make(store.db, values)(history(token))).status, 503, label);
    }
    // One changed rule of the schema: every protected route refuses, and health still answers.
    store.db.exec('CREATE TRIGGER changed BEFORE UPDATE ON tokens BEGIN SELECT 1; END');
    const handle = make(store.db, identity);
    assert.equal((await handle(history(token))).status, 503);
    assert.equal((await handle(request(hosted + '/api/v1/health'))).status, 200);
    store.db.exec('DROP TRIGGER changed');
    assert.equal((await handle(history(token))).status, 200);
    store.db.exec('UPDATE schema_version SET version = 5');
    assert.equal((await make(store.db, identity)(history(token))).status, 503);
    store.close();
  });
}

Deno.test('the service store has the whole contract, and each call checks the store first', async () => {
  const { store } = await seeded(), driver = sqliteDriver(store.db);
  const open = other => serviceStore({ storeId: 'store-1', generation: '1' })(other);
  const link = { claimId: crypto.randomUUID(), actor: 'op', tenant: 't', site: 's', principal: 'p',
    digest: issueToken().digest, ttl: 60000 };
  store.db.exec('CREATE TRIGGER changed BEFORE UPDATE ON tokens BEGIN SELECT 1; END');
  // Each method of the contract, so the handler cannot use one that a hosted store does not have.
  const shape = owner => Object.keys(owner).sort().map(key => typeof owner[key] === 'function' ? key : [key, shape(owner[key])]);
  const { ready, ...contract } = open(driver);
  assert.equal(typeof ready, 'function');
  assert.deepEqual(shape(contract), shape(managementStore(driver, { storeId: 'store-1', generation: 1 })));
  const calls = { read: 0, atomic: 0 };
  const counted = open({ read: statement => (calls.read++, driver.read(statement)), async atomic() { calls.atomic++; return []; } });
  for (const [name, part] of Object.entries(counted)) {
    for (const call of typeof part === 'function' ? [part] : Object.values(part)) {
      await assert.rejects(call(link), undefined, name);
    }
  }
  assert.equal(calls.atomic, 0);
  store.db.exec('DROP TRIGGER changed');
  assert.equal((await open(driver).enrollments.set({ claimId: crypto.randomUUID(), actor: 'op', tenant: 't', site: 's',
    adminOrigin: 'https://wp.example', state: 'active', expectedRevision: 0 })).kind, 'won');
  assert.equal((await open(driver).passkeys.issueLink(link)).kind, 'won');
  store.close();
});

Deno.test('the local service does not start on a store that is not the configured one', async () => {
  const dir = await Deno.makeTempDir(), path = dir + '/management.db';
  const made = sqliteStore(path);
  made.db.exec(await Deno.readTextFile(new URL('./schema.sql', import.meta.url)));
  made.db.exec("INSERT INTO writer_authority VALUES (1, 'store-1', 1, 'active')");
  made.close();
  const listener = Deno.listen({ hostname: '127.0.0.1', port: 0 });
  const port = listener.addr.port;
  listener.close();
  const names = ['PF_MANAGEMENT_STORE_ID', 'PF_MANAGEMENT_GENERATION'];
  const start = (values, readable = true) => new Deno.Command(Deno.execPath(), {
    args: ['run', '--no-prompt', '--allow-read', '--allow-write=' + dir, '--allow-net=127.0.0.1:' + port,
      '--allow-env=PF_MANAGEMENT_SQLITE,PF_MANAGEMENT_PORT,PF_MANAGEMENT_STATUS_CONFIG,PF_MANAGEMENT_ORIGIN,' +
      'PF_MANAGEMENT_WRITES' + (readable ? ',' + names.join(',') : ''),
      new URL('./serve.mjs', import.meta.url).pathname],
    clearEnv: true, stdout: 'null', stderr: 'piped',
    env: { PF_MANAGEMENT_SQLITE: path, PF_MANAGEMENT_PORT: String(port),
      ...(values[0] === undefined ? {} : { PF_MANAGEMENT_STORE_ID: values[0] }),
      ...(values[1] === undefined ? {} : { PF_MANAGEMENT_GENERATION: values[1] }) } }).spawn();
  // A service that does not end by itself is stopped here, and the assertion fails.
  const refusal = async (values, readable) => {
    const child = start(values, readable);
    let stopped = false;
    const timer = setTimeout(() => { stopped = true; child.kill(); }, 10_000);
    const { code, stderr } = await child.output();
    clearTimeout(timer);
    assert.equal(stopped, false, 'the service did not end: ' + JSON.stringify(values));
    assert.notEqual(code, 0);
    return new TextDecoder().decode(stderr);
  };
  try {
    for (const values of [['store-2', '1'], ['store-1', '2']]) {
      assert.match(await refusal(values), /The store is not the one of/, JSON.stringify(values));
    }
    const missing = /need PF_MANAGEMENT_STORE_ID and PF_MANAGEMENT_GENERATION/;
    for (const values of [[], ['', ''], ['store-1'], [undefined, '1'], ['store-1', ''], ['', '1'],
      ['store-1', '1e0'], ['store-1', '01'], ['store-1', ' 1']]) {
      assert.match(await refusal(values), missing, JSON.stringify(values));
    }
    assert.match(await refusal(['store-1', '1'], false), missing, 'the two variables are not readable');
    const right = start(['store-1', '1']);
    right.stderr.cancel();
    let answer;
    for (let tries = 0; !answer && tries < 200; tries++) {
      try { answer = await fetch(`http://127.0.0.1:${port}/api/v1/health`); await answer.body?.cancel(); }
      catch { await new Promise(done => setTimeout(done, 50)); }
    }
    right.kill();
    await right.status;
    assert.equal(answer?.status, 200, 'the control');
  } finally { await Deno.remove(dir, { recursive: true }); }
});

Deno.test('simulated bunny: the driver gets the database host name in small letters', async () => {
  const { store, token } = await seeded();
  const hosts = [];
  const all = { ...bunnyValues, ...identity };
  const handle = serveBunny({ net: { http: { serve: handler => handler } } },
    { origin: hosted, environmentNames: [], ...bunnyStore(name => all[name], { fetcher: pipelineFetch(store.db, hosts) }) });
  assert.equal((await handle(history(token))).status, 200);
  assert.equal(hosts[0], 'db-1-fake.lite.bunnydb.net');
  store.close();
});

for (const host of ['cloudflare', 'bunny']) {
  Deno.test(`${host}: simulated: with the write switch off the store gets a driver that sends no write`, async () => {
    for (const writes of [undefined, 'test-change']) {
      const sent = [], origin = 'https://management.example';
      const driver = { work: 'any', read: async () => ({ rows: [] }), atomic: async list => { sent.push(list); return 'sent'; } };
      let given;
      const createStore = value => { given = value; return { auth: {}, async ready() {} }; };
      if (host === 'bunny') bunnyHost({ origin, driver, createStore, writes, environmentNames: [] });
      else {
        await cloudflareHost({ createDriver: () => driver, createStore }).fetch(new Request(origin + '/nothing'),
          { PF_MANAGEMENT_ORIGIN: origin, DB: {}, PF_MANAGEMENT_DB: {}, PF_MANAGEMENT_WRITES: writes });
      }
      const write = given.atomic([{ sql: 'DELETE FROM tokens', params: [] }]);
      if (writes) assert.equal(await write, 'sent');
      else await assert.rejects(write, error => error.kind === 'unavailable');
      assert.equal(sent.length, writes ? 1 : 0);
      assert.deepEqual(await given.read({ sql: 'SELECT 1', params: [] }), { rows: [] });
    }
  });
}
