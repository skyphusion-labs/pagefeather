// The capability, site list and preflight routes (#3234). The names start with the MUST
// of TM-MS1223 that they test. A process start is counted by the execution module.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { actions } from './actions.mjs';
import { issueToken } from './auth.mjs';
import { commandService, preflightOf } from './commands.mjs';
import { spawnCount } from './execution.mjs';
import { fixturePackage, nodePath } from './fixtures/command-fixture.mjs';
import { testStore } from './fixtures/store-v2.mjs';
import { managementHandler } from './http.mjs';
import { newClaimId } from './store.mjs';

const node = await nodePath();
const origin = 'https://manage.example';
const none = [];

// Tenant a has two sites. Tenant b has one, and its own tokens.
async function setup(body, { preflight: on = true, accounts = { a: '1', b: '2' }, names = ['TOKEN_A', 'TOKEN_B'] } = {}) {
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: 'pf-client-routes-' }));
  // The work folder is apart from the package, which here is `dir`.
  const work = await Deno.realPath(await Deno.makeTempDir({ prefix: 'pf-client-routes-work-' }));
  const db = new DatabaseSync(':memory:');
  try {
    await fixturePackage(dir);
    const profiles = [];
    for (const [index, [tenant, digit]] of Object.entries(accounts).entries()) {
      const stateDir = join(dir, 'state-' + tenant);
      await Deno.mkdir(stateDir, { mode: 0o700 });
      profiles.push({ tenant, accountId: digit.repeat(32), tokenEnv: names[index], stateDir });
    }
    const { store, tokens } = await testStore(db, { tenant: 'a', sites: ['blog', 'shop'], people: {
      reader: [['blog', actions.siteRead]],
      wide: [[null, actions.siteRead]],
      checker: [[null, actions.preflight]],
      sitecheck: [['blog', actions.preflight]],
      writer: [[null, actions.write], ['blog', actions.write], [null, actions.operationsRead]],
      changer: [['blog', actions.testChange]],
      empty: none,
    } });
    const won = async (write, input) => assert.equal((await write({ claimId: newClaimId(), actor: 'test', ...input })).kind, 'won');
    await won(store.tenants.add, { tenant: 'b' });
    await won(store.sites.add, { tenant: 'b', site: 'secretshop' });
    await won(store.principals.add, { tenant: 'b', principal: 'other' });
    tokens.other = issueToken();
    await won(store.tokens.issue, { tenant: 'b', principal: 'other', digest: tokens.other.digest, ttl: 3600000 });
    for (const action of [actions.preflight, actions.siteRead]) {
      await won(store.grants.add, { tenant: 'b', principal: 'other', site: null, action });
    }
    const logged = [];
    const commands = await commandService({ packageRoot: dir, version: '0.6.0', node, workDir: work, preflight: on, profiles,
      sites: [], environment: { [names[0]]: 'token-a', [names[1]]: 'token-b' }, log: line => logged.push(line) });
    const handler = (more = {}) => managementHandler({ auth: store.auth, operations: store.operations,
      preflight: preflightOf(commands), ...more });
    const handle = handler();
    const call = async (path, { who, token = who && tokens[who].token, method = 'GET', body: text, type = 'application/json', use = handle,
      authorization = token && 'Bearer ' + token } = {}) => {
      const headers = { ...(authorization && { authorization }), ...(text !== undefined && type && { 'content-type': type }) };
      const response = await use(new Request(origin + '/api/v1/' + path, { method, headers, body: text }));
      return { status: response.status, text: await response.text(), headers: [...response.headers].sort() };
    };
    const check = (who, more = {}) => call('tenants/a/preflights/site-add', { who, method: 'POST', body: '{"name":"new-site"}', ...more });
    const starts = () => { try { return readFileSync(join(dir, 'starts'), 'utf8').trim().split('\n'); } catch { return []; } };
    await body({ dir, db, store, tokens, commands, handler, call, check, starts, logged,
      reply: value => Deno.writeTextFile(join(dir, 'reply.json'), JSON.stringify(value)),
      noise: value => Deno.writeTextFile(join(dir, 'noise'), value) });
  } finally {
    db.close();
    await Deno.remove(dir, { recursive: true });
    await Deno.remove(work, { recursive: true });
  }
}
const forbidden = '{"error":{"kind":"forbidden"}}';
// Each refused caller gets this reply, with these headers and no other one.
const refusedReply = { status: 403, text: forbidden, headers: [['cache-control', 'no-store'], ['content-type', 'application/json']] };
const json = reply => JSON.parse(reply.text);

Deno.test('P20 the client routes reach no table and no executor', () => {
  const reach = (file, seen = new Set()) => {
    if (seen.has(file)) return seen;
    seen.add(file);
    const text = readFileSync(new URL(file, import.meta.url), 'utf8');
    for (const [, next] of text.matchAll(/\b(?:from|import)\s*\(?\s*['"](\.[^'"]+)['"]/g)) reach(next, seen);
    return seen;
  };
  const found = [...reach('./client-routes.mjs')];
  assert.ok(found.includes('./authorize.mjs'));
  assert.deepEqual(found.filter(file => /commands|execution|preflight|tenant-profile|site-status/.test(file)), []);
});

Deno.test('P12 each refused caller gets the same bytes and no process starts', () => setup(async f => {
  for (const [path, options] of [
    ['capabilities', {}], ['sites', {}],
    ['preflights/site-add', { method: 'POST', body: '{"name":"new-site"}' }],
  ]) {
    const before = spawnCount();
    const replies = [
      await f.call('tenants/a/' + path, options),
      await f.call('tenants/a/' + path, { ...options, token: issueToken().token }),
      // A good token in another scheme, and a token with a wrong form.
      await f.call('tenants/a/' + path, { ...options, authorization: 'Basic ' + f.tokens.checker.token }),
      await f.call('tenants/a/' + path, { ...options, authorization: 'Bearer not.a.token' }),
      await f.call('tenants/a/' + path, { ...options, who: 'other' }),
      await f.call('tenants/nobody/' + path, { ...options, who: 'checker' }),
      // No grant for this route. The capability route needs a token of the tenant only.
      ...(path === 'capabilities' ? [] : [await f.call('tenants/a/' + path, { ...options, who: 'empty' })]),
    ];
    for (const reply of replies) assert.deepEqual(reply, refusedReply, path);
    assert.equal(spawnCount() - before, 0);
  }
  // The control: the right token starts one process.
  const before = spawnCount();
  assert.equal((await f.check('checker')).status, 200);
  assert.equal(spawnCount() - before, 1);
}));

Deno.test('P12 a bad body with no grant is an authorization refusal', () => setup(async f => {
  for (const body of ['not json', '{"name":"UPPER","edge":"x"}', 'x'.repeat(5000)]) {
    for (const who of ['empty', 'other', undefined]) {
      assert.deepEqual(await f.check(who, { body }), refusedReply);
    }
  }
  assert.equal(json(await f.check('checker', { body: 'not json' })).error.kind, 'invalid_input');
}));

Deno.test('P13 each grant opens its own routes only', () => setup(async f => {
  const got = {};
  for (const who of ['reader', 'wide', 'checker', 'sitecheck', 'writer', 'changer']) {
    got[who] = [(await f.call('tenants/a/sites', { who })).status, (await f.check(who)).status,
      (await f.call('tenants/a/sites/blog/status', { who })).status,
      (await f.call('tenants/a/sites/blog/operations', { who })).status];
  }
  // Site list, preflight, status, operation list. 503 says: authorized, but this service runs no status.
  assert.deepEqual(got, {
    reader: [200, 403, 503, 403], wide: [200, 403, 403, 403], checker: [403, 200, 403, 403],
    sitecheck: [403, 403, 403, 403], writer: [403, 403, 403, 403], changer: [403, 403, 403, 403],
  });
  assert.equal(f.starts().length, 1);
}));

Deno.test('P13 a preflight asks no confirmation', () => setup(async f => {
  const rows = () => ['operations', 'approvals', 'audit'].map(table => f.db.prepare('SELECT count(*) AS n FROM ' + table).get().n);
  const before = rows();
  const reply = json(await f.check('checker'));
  assert.equal(reply.state, 'ready');
  assert.deepEqual(Object.keys(reply).sort(), ['checks', 'kind', 'site', 'state']);
  assert.deepEqual(f.starts().map(line => line.replace(/^\d+ /, '')),
    [`site add new-site --edge cloudflare --state ${join(f.dir, 'state-a')} --preflight --json`]);
  assert.deepEqual(rows(), before);
  assert.deepEqual(before.slice(0, 2), [0, 0]);
  assert.equal((await f.call('tenants/a/preflights/site-add', { who: 'checker' })).status, 404);
}));

Deno.test('P15 the site list is from the records of the tenant and starts no process', () => setup(async f => {
  const before = spawnCount();
  const list = async (tenant, who) => json(await f.call(`tenants/${tenant}/sites`, { who }));
  assert.deepEqual(await list('a', 'wide'), { sites: [{ siteId: 'blog', state: 'active' }, { siteId: 'shop', state: 'active' }] });
  assert.deepEqual(await list('a', 'reader'), { sites: [{ siteId: 'blog', state: 'active' }] });
  assert.deepEqual(await list('b', 'other'), { sites: [{ siteId: 'secretshop', state: 'active' }] });
  assert.equal(spawnCount() - before, 0);
}));

Deno.test('P16 a reply, the log and the records hold no text of the CLI', () => setup(async f => {
  const canary = 'canary-91be';
  await f.noise(canary);
  await f.reply({ schema: 1, command: 'site add', site: 'new-site', code: 2, ok: false, error: { kind: canary, message: canary },
    result: { output: [canary], report: { state: 'permission-denied', scope: 'worker', operation: 'add', writes: 'none', account: canary,
      checks: [{ check: 'workers.dev subdomain', state: 'permission-denied', detail: canary }] } } });
  const said = [], { log, error } = console;
  console.log = console.error = (...parts) => said.push(parts.join(' '));
  let reply;
  try { reply = await f.check('checker'); } finally { Object.assign(console, { log, error }); }
  assert.deepEqual(json(reply), { kind: 'preflight', site: 'new-site', state: 'permission-denied',
    checks: [{ id: 'workers-subdomain', state: 'permission-denied' }] });
  const records = JSON.stringify(f.db.prepare('SELECT * FROM operations').all()) + JSON.stringify(f.db.prepare('SELECT * FROM audit').all());
  assert.ok(![...said, ...f.logged, records].some(text => text.includes(canary)));
}));

Deno.test('P18 capabilities show the actions of this token only', () => setup(async f => {
  const read = async who => json(await f.call('tenants/a/capabilities', { who })).capabilities;
  assert.deepEqual(await read('reader'), [
    { capability: 'sites.list', action: 'sites.read', tenantWide: false, sites: ['blog'], support: 'available' },
    { capability: 'site.status', action: 'sites.read', tenantWide: false, sites: ['blog'], support: 'unavailable', reason: 'not_served' },
  ]);
  assert.deepEqual(await read('checker'), [
    { capability: 'site.add.preflight', action: 'sites.preflight', tenantWide: true, sites: [], support: 'available' }]);
  assert.deepEqual(await read('sitecheck'), [
    { capability: 'site.add.preflight', action: 'sites.preflight', tenantWide: false, sites: ['blog'], support: 'unavailable',
      reason: 'tenant_grant_needed' }]);
  assert.deepEqual(await read('empty'), []);
  const writer = await read('writer');
  assert.deepEqual(writer.map(item => [item.capability, item.support, item.reason]), [
    ['operations.read', 'unavailable', 'site_grant_needed'], ['sites.write', 'unavailable', 'not_served']]);
  const all = JSON.stringify(await Promise.all(['reader', 'checker', 'writer'].map(read)));
  for (const canary of ['secretshop', 'shop', 'TOKEN_', '1'.repeat(32), f.dir]) assert.ok(!all.includes(canary), canary);
}));

Deno.test('P18 the switch off shows preflight as not served and answers 501', () => setup(async f => {
  const capabilities = json(await f.call('tenants/a/capabilities', { who: 'checker' })).capabilities;
  assert.deepEqual(capabilities.map(item => [item.support, item.reason]), [['unavailable', 'not_served']]);
  assert.equal(json(await f.check('checker')).error.kind, 'capability_unavailable');
  assert.equal(f.starts().length, 0);
  const served = json(await f.call('openapi.json')).paths;
  assert.ok('/api/v1/tenants/{tenant}/capabilities' in served);
  assert.ok(!('/api/v1/tenants/{tenant}/preflights/site-add' in served));
}, { preflight: false }));

Deno.test('P18 a tenant with no profile answers 501 before the body is read', () => setup(async f => {
  const reply = await f.check('other', { body: 'not json' });
  assert.equal(reply.status, 403);
  const own = await f.call('tenants/b/preflights/site-add', { who: 'other', method: 'POST', body: 'not json' });
  assert.deepEqual([own.status, json(own).error.kind], [501, 'capability_unavailable']);
  const held = json(await f.call('tenants/b/capabilities', { who: 'other' })).capabilities
    .find(item => item.capability === 'site.add.preflight');
  assert.deepEqual([held.support, held.reason], ['unavailable', 'not_served']);
}, { accounts: { a: '1' } }));

Deno.test('P19 the description is the same for other tenants, paths and token names', async () => {
  const served = [];
  for (const [accounts, names] of [[{ a: '1', b: '2' }, ['TOKEN_A', 'TOKEN_B']], [{ a: '7', b: '8' }, ['OTHER_ONE', 'OTHER_TWO']]]) {
    await setup(async f => {
      const plain = await f.call('openapi.json');
      assert.equal(plain.text, (await f.call('openapi.json', { who: 'checker' })).text);
      served.push(plain.text);
      for (const canary of ['secretshop', 'TOKEN_', 'OTHER_', f.dir, '7'.repeat(32), 'manage.example', 'stateDir', 'profile']) {
        assert.ok(!plain.text.includes(canary), canary);
      }
      const path = JSON.parse(plain.text).paths['/api/v1/tenants/{tenant}/preflights/site-add'].post;
      assert.deepEqual(path.requestBody.content['application/json'].schema.required, ['name']);
      assert.deepEqual(Object.keys(path.requestBody.content['application/json'].schema.properties), ['name']);
    }, { accounts, names });
  }
  assert.equal(served[0], served[1]);
});

Deno.test('the preflight route takes one name and nothing else', () => setup(async f => {
  const cases = [
    [{ body: '{"name":"a","edge":"cloudflare"}' }, 400, 'invalid_input'],
    [{ body: '{"name":"a","name":"b"}' }, 400, 'invalid_input'],
    [{ body: '{"attach":"x"}' }, 400, 'invalid_input'],
    [{ body: '{"name":1}' }, 400, 'invalid_input'],
    [{ body: '{"name":"--dry-run"}' }, 400, 'invalid_input'],
    [{ body: '{"name":"a\\q"}' }, 400, 'invalid_input'],
    [{ body: '{"name":"' + 'a'.repeat(2000) + '"}' }, 413, 'too_large'],
    [{ type: 'text/plain' }, 415, 'unsupported_media_type'],
  ];
  for (const [options, status, kind] of cases) {
    const reply = await f.check('checker', options);
    assert.deepEqual([reply.status, json(reply).error.kind], [status, kind], options.body);
  }
  const query = await f.call('tenants/a/preflights/site-add?edge=x', { who: 'checker', method: 'POST', body: '{"name":"a"}' });
  assert.deepEqual([query.status, json(query).error.kind], [400, 'invalid_query']);
  assert.equal(f.starts().length, 0);
  assert.equal((await f.call('tenants/a/sites?all=1', { who: 'wide' })).status, 400);
}));

Deno.test('the preflight limit and a store that is not ready have their own replies', () => setup(async f => {
  const replies = [];
  for (let start = 0; start < 11; start++) replies.push(await f.check('checker'));
  assert.deepEqual(replies.map(reply => reply.status), [...Array(10).fill(200), 429]);
  const use = f.handler({ ready: async () => { throw Error('private'); } });
  const down = await f.check('checker', { use });
  assert.deepEqual([down.status, down.text], [503, '{"error":{"kind":"store_unavailable"}}']);
}));

Deno.test('#4248 capabilities name the CLI and Node versions of a host that runs the CLI', () => setup(async f => {
  const command = await new Deno.Command(node, { args: ['--version'] }).output();
  const expected = { cli: '0.6.0', nodejs: new TextDecoder().decode(command.stdout).trim().slice(1) };
  const versions = await f.commands.versions();
  assert.deepEqual(versions, expected);
  const before = spawnCount();
  const read = async use => await f.call('tenants/a/capabilities', { who: 'reader', use });
  const reply = await read(f.handler({ versions }));
  assert.deepEqual(json(reply).versions, expected);
  for (const word of [f.dir, node, 'TOKEN_', '1'.repeat(32)]) assert.ok(!reply.text.includes(word), word);
  // A host that runs no CLI gives none.
  assert.equal('versions' in json(await read()), false);
  assert.equal(spawnCount() - before, 0);
  const described = json(await f.call('openapi.json', { use: f.handler() }))
    .paths['/api/v1/tenants/{tenant}/capabilities'].get.responses['200'].content['application/json'].schema;
  assert.deepEqual(Object.keys(described.properties.versions.properties), ['cli', 'nodejs']);
  assert.deepEqual(described.required, ['capabilities']);
}));

Deno.test('#4248 a Node file that gives no version leaves it out of the reply', () => setup(async f => {
  // A version with a failed exit, and a good exit with text that is not a version.
  for (const [label, script] of [['failed', 'echo v1.2.3\nexit 1'], ['text', 'echo v1.2.3-and-more'],
    ['digits', 'echo v1.2.12345']]) {
    const node = join(f.dir, 'node-' + label);
    await Deno.writeTextFile(node, '#!/bin/sh\n' + script + '\n', { mode: 0o700 });
    const commands = await commandService({ packageRoot: f.dir, version: '0.6.0', node, sites: [], environment: {},
      log: () => {} });
    assert.deepEqual(await commands.versions(), { cli: '0.6.0' }, label);
  }
}));

// The reply of a host whose Node file is this shell script, and the time that the read took.
async function versionsOf(f, script, limit) {
  const node = join(f.dir, 'node-script');
  await Deno.writeTextFile(node, '#!/bin/sh\n' + script + '\n', { mode: 0o700 });
  const commands = await commandService({ packageRoot: f.dir, version: '0.6.0', node, sites: [], environment: {},
    log: () => {} });
  const start = performance.now();
  const versions = await commands.versions(limit);
  return { versions, took: performance.now() - start };
}

Deno.test('#4248 a Node file that never ends does not hold the start', () => setup(async f => {
  // The shell ignores SIGTERM, and its sleep keeps the pipe after the shell is gone.
  const { versions, took } = await versionsOf(f, 'trap "" TERM\necho v1.2.3\nsleep 6', 300);
  assert.ok(took < 3000, String(took));
  assert.deepEqual(versions, { cli: '0.6.0' });
  const reply = await f.call('tenants/a/capabilities', { who: 'reader', use: f.handler({ versions }) });
  assert.deepEqual(json(reply).versions, { cli: '0.6.0' });
}));

Deno.test('#4248 a Node file with endless output ends the read before the limit', () => setup(async f => {
  const { versions, took } = await versionsOf(f, 'while :; do echo v1.2.3; done', 8000);
  assert.ok(took < 4000, String(took));
  assert.deepEqual(versions, { cli: '0.6.0' });
}));
