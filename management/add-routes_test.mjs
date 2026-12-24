// The HTTP routes of a site add (#4330), through the local handler with real SQLite, the
// real command table and a fixture CLI. No test calls a provider.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { actions } from './actions.mjs';
import { issueToken } from './auth.mjs';
import { commandService } from './commands.mjs';
import { edgeHandler } from './edge.mjs';
import { spawnCount } from './execution.mjs';
import { fixturePackage, metadata, nodePath } from './fixtures/command-fixture.mjs';
import { localHandler, localOrigin } from './hosts/local.mjs';
import { newRecord, saveRecord } from './install/record.mjs';
import { openapi } from './http.mjs';
import { operationStore } from './operations.mjs';
import { migrateStore } from './schema.mjs';
import { sqliteDriver, sqliteStore } from './sqlite.mjs';
import { schemaText } from './store-contract.mjs';
import { managementStore, newClaimId as id } from './store.mjs';

const node = await nodePath();
const addMetadata = metadata({ preflightExposure: 'remote-preflight', addExposure: 'remote-add' });
const switches = { writes: 'test-change', siteAdd: 'site-add' };
const CANARY = 'canary-nonce-4330';
const account = letter => letter.repeat(32);
const origin = localOrigin(undefined, 8080);
const base = '/api/v1/tenants/a/site-adds';
const sleep = ms => new Promise(done => setTimeout(done, ms));
const until = async condition => {
  for (const end = Date.now() + 10000; Date.now() < end; await sleep(10)) if (await condition()) return;
  assert.fail('timed out');
};
const envelope = (site, code, made) => ({ schema: 1, command: 'site add', site, code, ok: code === 0,
  error: code === 0 ? null : { kind: 'failed', message: 'probe ' + CANARY }, result: { output: [CANARY] }, made });

// Tenant a has a requester (dev), an approver (lead), one person with both add actions
// (both), a reader of its sites and a person with no add action (none). Tenant b has a
// requester and an approver of its own.
const people = {
  dev: ['a', actions.siteAdd], lead: ['a', actions.siteAddApprove], both: ['a', actions.siteAdd, actions.siteAddApprove],
  peer: ['a', actions.siteAdd], reader: ['a', actions.siteRead], none: ['a', actions.operationsRead],
  otherDev: ['b', actions.siteAdd], otherLead: ['b', actions.siteAddApprove],
};

// granted: false leaves out each grant, for a test that gives them by the operator command.
async function setup(body, { add = switches, document = addMetadata, granted = true } = {}) {
  const temp = async prefix => Deno.realPath(await Deno.makeTempDir({ prefix }));
  const dir = await temp('pf-route-'), work = await temp('pf-route-work-'), data = await temp('pf-route-data-');
  const roots = await temp('pf-route-roots-');
  const closers = [];
  try {
    await fixturePackage(dir, document);
    const profiles = [], addProfiles = [], values = {};
    for (const [tenant, letter] of [['a', '1'], ['b', '2']]) {
      const stateDir = join(data, 'state-' + tenant), writeRoot = join(roots, tenant);
      await Deno.mkdir(stateDir, { mode: 0o700 });
      await Deno.mkdir(writeRoot, { mode: 0o700 });
      const one = { tenant, accountId: account(letter), stateDir };
      profiles.push({ ...one, tokenEnv: 'READ_' + tenant.toUpperCase() });
      addProfiles.push({ ...one, tokenEnv: 'WRITE_' + tenant.toUpperCase(), writeRoot });
      values['READ_' + tenant.toUpperCase()] = 'read-token-' + tenant;
      values['WRITE_' + tenant.toUpperCase()] = 'write-token-' + tenant;
    }
    const path = join(data, 'store.sqlite');
    const first = new DatabaseSync(path);
    await migrateStore(sqliteDriver(first), schemaText);
    first.close();
    const auth = sqliteStore(path);
    closers.push(auth);
    const commands = await commandService({ packageRoot: dir, version: '0.6.0', node, workDir: work, preflight: true,
      sites: [], profiles, environment: values, log: () => {},
      add: { database: path, ...add, profiles: addProfiles } });
    const store = managementStore(sqliteDriver(auth.db), { storeId: 'store-1', generation: 1, commands: ['site-add'] });
    const won = async promise => assert.equal((await promise).kind, 'won');
    await won(store.writers.initialize({ claimId: id(), actor: 'op' }));
    for (const tenant of ['a', 'b']) await won(store.tenants.add({ claimId: id(), actor: 'op', tenant }));
    const tokens = {};
    for (const [principal, [tenant, ...held]] of Object.entries(people)) {
      const token = tokens[principal] = issueToken();
      await won(store.principals.add({ claimId: id(), actor: 'op', tenant, principal }));
      await won(store.tokens.issue({ claimId: id(), actor: 'op', tenant, principal, digest: token.digest, ttl: 3600000 }));
      for (const action of granted ? held : []) {
        await won(store.grants.add({ claimId: id(), actor: 'op', tenant, principal, action, site: null }));
      }
    }
    const service = commands.siteAdd(store);
    const handlerFor = siteAdd => localHandler({ origin, auth, operations: operationStore(auth.db), writeStore: store,
      siteAdd });
    const handle = handlerFor(service);
    let keys = 0;
    // The operator command, as a process of its own, on the store that the routes use.
    const record = join(data, 'record.json');
    saveRecord(record, { ...newRecord({ provider: 'local', account: null, origin: origin.origin }),
      storeId: 'store-1', storePath: path });
    const operator = async (...args) => {
      const cli = new URL('../bin/pagefeather.mjs', import.meta.url).pathname;
      const done = await new Deno.Command(node, { args: [cli, 'manage', ...args, '--provider', 'local', '--record', record],
        stdout: 'piped', stderr: 'piped' }).output();
      return { code: done.code, text: new TextDecoder().decode(done.stdout) + new TextDecoder().decode(done.stderr) };
    };
    const f = { dir, data, roots, auth, store, service, tokens, values, commands, operator,
      handlerFor,
      async call(who, method, target, { body: sent, headers = {}, use = handle } = {}) {
        const all = { host: origin.host, ...(who && { authorization: 'Bearer ' + tokens[who].token }),
          ...(sent !== undefined && { 'content-type': 'application/json' }), ...headers };
        const response = await use(new Request(origin.origin + target, { method, body: sent,
          headers: Object.entries(all).filter(([, value]) => value !== null) }));
        const text = await response.text();
        return { status: response.status, text, body: JSON.parse(text), headers: response.headers };
      },
      submit: (name = 'blog', who = 'dev', extra = {}) => f.call(who, 'POST', base,
        { body: JSON.stringify({ name }), headers: { 'idempotency-key': 'key-' + ++keys }, ...extra }),
      look: (operationId, who = 'dev', extra) => f.call(who, 'GET', base + '/' + operationId, extra),
      approve: (sent, who = 'lead', digest = sent.digest, extra) => f.call(who, 'POST',
        base + '/' + sent.operationId + '/approve', { body: JSON.stringify({ digest }), ...extra }),
      cancel: (operationId, who = 'dev', extra) => f.call(who, 'POST', base + '/' + operationId + '/cancel', extra),
      async queued(name = 'blog', who = 'dev') {
        const sent = await f.submit(name, who);
        assert.equal(sent.status, 201, sent.text);
        return sent.body;
      },
      reply: value => Deno.writeTextFile(join(dir, 'reply.json'), JSON.stringify(value)),
      hold: () => Deno.writeTextFile(join(dir, 'hold'), ''),
      release: () => Deno.remove(join(dir, 'hold')).catch(() => {}),
      async ended(operationId) {
        await until(async () => !['queued', 'running'].includes((await f.look(operationId)).body.state));
        return (await f.look(operationId)).body;
      },
      // Submit, approve and wait for the end of one add whose CLI gives this reply.
      async run(code, made, name = 'blog') {
        await f.reply(envelope(name, code, made));
        const sent = await f.queued(name);
        assert.equal((await f.approve(sent)).status, 202);
        return f.ended(sent.operationId);
      },
      // Each row of the store that a route can write.
      rows: () => JSON.stringify(['operations', 'approvals', 'sites', 'audit'].map(table =>
        auth.db.prepare('SELECT * FROM ' + table).all())),
      starts: () => { try { return readFileSync(join(dir, 'starts'), 'utf8').trim().split('\n').filter(Boolean); } catch { return []; } },
    };
    try { await body(f); } finally {
      await f.release();
      await service?.stop();
    }
  } finally {
    for (const auth of closers) auth.close();
    for (const path of [dir, work, data, roots]) await Deno.remove(path, { recursive: true });
  }
}

const kind = reply => [reply.status, reply.body.error?.kind];
// No reply holds a path, an account, a token name or value, a URL or text of the CLI.
function clean(f, replies) {
  const secrets = [CANARY, f.dir, f.data, f.roots, account('1'), 'WRITE_A', 'READ_A', f.values.WRITE_A, 'https://',
    'workers.dev', 'admin.json', 'site.token', 'retry.json'];
  for (const reply of replies) for (const word of secrets) assert.equal(reply.text.includes(word), false, word);
}

Deno.test('#4410 the grants of the operator command let one person submit an add and another approve it', () =>
  setup(async f => {
    const give = (principal, action, ...where) =>
      f.operator('grant', 'add', '--tenant', 'a', '--principal', principal, '--action', action, ...where);
    assert.deepEqual(kind(await f.submit()), [403, 'forbidden']);
    for (const [principal, , ...held] of ['dev', 'lead', 'both'].map(name => [name, ...people[name]])) {
      for (const action of held) {
        const done = await give(principal, action, '--tenant-only');
        assert.equal(done.code, 0, done.text);
      }
    }
    await f.reply(envelope('blog', 0, ['script', 'route', 'install']));
    const sent = await f.queued();
    assert.equal((await f.approve(sent)).status, 202);
    assert.equal((await f.ended(sent.operationId)).state, 'completed');
    // One person with both actions cannot approve its own add.
    const own = await f.queued('mine', 'both');
    assert.notEqual((await f.approve(own, 'both')).status, 202);
    assert.equal((await f.look(own.operationId, 'both')).body.state, 'queued');
    assert.equal((await f.approve(own)).status, 202);
    await f.ended(own.operationId);
  }, { granted: false }));

Deno.test('#4330 a site add goes from submit to completed, and no reply holds a path or an account', () =>
  setup(async f => {
    await f.reply(envelope('blog', 0, ['script', 'route', 'install']));
    await f.hold();
    const before = spawnCount();
    const sent = await f.submit();
    assert.equal(sent.status, 201, sent.text);
    assert.deepEqual(Object.keys(sent.body), ['kind', 'operationId', 'state', 'digest']);
    assert.equal(sent.body.state, 'queued');
    // No process starts for a submission.
    assert.equal(spawnCount(), before);
    const { operationId } = sent.body;
    const waiting = await f.look(operationId, 'lead');
    assert.deepEqual(Object.keys(waiting.body), ['kind', 'operationId', 'site', 'state', 'digest', 'steps', 'created',
      'updated', 'expiresAt', 'credentials']);
    assert.deepEqual([waiting.body.site, waiting.body.digest, waiting.body.credentials],
      ['blog', sent.body.digest, 'from_operator']);
    const pending = await f.call('reader', 'GET', '/api/v1/tenants/a/sites');
    assert.deepEqual(pending.body, { sites: [{ siteId: 'blog', state: 'pending' }] });
    const approved = await f.approve(waiting.body);
    assert.equal(approved.status, 202, approved.text);
    assert.deepEqual(approved.body, { kind: 'started', operationId, credentials: 'from_operator' });
    const running = await f.look(operationId);
    assert.equal(running.body.state, 'running');
    await f.release();
    const end = await f.ended(operationId);
    assert.equal(end.state, 'completed');
    assert.deepEqual(end.steps, ['script', 'route', 'install']);
    assert.equal(spawnCount() - before, 1);
    const active = await f.call('reader', 'GET', '/api/v1/tenants/a/sites');
    assert.deepEqual(active.body, { sites: [{ siteId: 'blog', state: 'active' }] });
    clean(f, [sent, waiting, pending, approved, running, await f.look(operationId), active]);
  }));

Deno.test('#4330 partial, refused, failed and unknown stay apart from completed', () =>
  setup(async f => {
    for (const [name, code, made, state] of [['one', 3, ['bucket'], 'partial'], ['two', 2, [], 'refused'],
      ['three', 1, [], 'failed'], ['four', 7, [], 'unknown']]) {
      const end = await f.run(code, made, name);
      assert.equal(end.state, state, name);
      assert.deepEqual(end.steps, made, name);
      clean(f, [await f.look(end.operationId)]);
    }
  }));

Deno.test('W18 with a switch off the routes give one refusal after authorization and store nothing', () =>
  setup(async f => {
    const off = [{ ...switches, writes: undefined }, { ...switches, writes: 'on' }, { ...switches, siteAdd: undefined },
      { ...switches, siteAdd: 'test-change' }, { ...switches, siteAdd: 'Site-Add' }];
    const sent = await f.queued('held');
    const before = f.rows(), started = spawnCount();
    for (const add of off) {
      const commands = await commandService({ packageRoot: f.dir, version: '0.6.0', node, sites: [],
        environment: {}, log: () => {}, add: { ...add, profiles: [] } });
      const service = commands.siteAdd(f.store);
      assert.equal(service, undefined, JSON.stringify(add));
      const use = f.handlerFor(service);
      await offReplies(f, use, sent);
    }
    // A host with no executor.
    await offReplies(f, f.handlerFor(undefined), sent);
    const hosted = edgeHandler({ auth: f.auth, operations: operationStore(f.auth.db), writeStore: f.store });
    await offReplies(f, hosted, sent);
    assert.equal(f.rows(), before);
    assert.equal(spawnCount(), started);
    // The control: with both on, the same requests work.
    assert.equal((await f.submit('next')).status, 201);
    assert.equal((await f.approve(sent)).status, 202);
  }));

async function offReplies(f, use, sent) {
  const extra = { use };
  assert.deepEqual(kind(await f.submit('new', 'dev', { use, headers: { 'idempotency-key': 'off' } })),
    [501, 'capability_unavailable']);
  assert.deepEqual(kind(await f.approve(sent, 'lead', sent.digest, extra)), [501, 'capability_unavailable']);
  assert.deepEqual(kind(await f.look(sent.operationId, 'dev', extra)), [501, 'capability_unavailable']);
  assert.deepEqual(kind(await f.cancel(sent.operationId, 'dev', extra)), [501, 'capability_unavailable']);
  // Authorization comes first.
  assert.deepEqual(kind(await f.submit('new', 'none', { use })), [403, 'forbidden']);
  for (const who of ['none', 'otherLead']) {
    assert.deepEqual(kind(await f.approve(sent, who, sent.digest, extra)), [404, 'not_found'], who);
    assert.deepEqual(kind(await f.look(sent.operationId, who, extra)), [404, 'not_found'], who);
  }
}

Deno.test('W18 a tenant with no write profile gets the fixed refusal', () => setup(async f => {
  const before = f.rows();
  const commands = await commandService({ packageRoot: f.dir, version: '0.6.0', node, sites: [], environment: {},
    log: () => {}, add: { ...switches, profiles: [] } });
  const use = f.handlerFor(commands.siteAdd(f.store));
  assert.deepEqual(kind(await f.submit('blog', 'dev', { use })), [501, 'capability_unavailable']);
  assert.deepEqual(kind(await f.approve({ operationId: id(), digest: 'a'.repeat(64) }, 'lead', 'a'.repeat(64), { use })),
    [501, 'capability_unavailable']);
  assert.equal(f.rows(), before);
}));

Deno.test('W20 no grant, another tenant and an unknown operation give equal bytes', () => setup(async f => {
  const sent = await f.queued();
  const absent = { ...sent, operationId: id() };
  const seen = reply => JSON.stringify([reply.status, reply.text, [...reply.headers]]);
  const before = f.rows(), started = spawnCount();
  const cases = {
    lookup: (op, who, path = base) => f.call(who, 'GET', path + '/' + op.operationId),
    approve: (op, who, path = base) => f.call(who, 'POST', path + '/' + op.operationId + '/approve',
      { body: JSON.stringify({ digest: op.digest }) }),
    cancel: (op, who, path = base) => f.call(who, 'POST', path + '/' + op.operationId + '/cancel'),
  };
  const expected = seen(await cases.lookup(absent, 'dev'));
  assert.match(expected, /^\[404,/);
  for (const [name, send] of Object.entries(cases)) {
    const may = name === 'approve' ? 'lead' : 'dev';
    for (const [label, reply] of [
      ['unknown operation', await send(absent, may)],
      ['not an ID', await send({ ...sent, operationId: 'nothing' }, may)],
      ['no grant', await send(sent, 'none')],
      ['another tenant', await send(sent, name === 'approve' ? 'otherLead' : 'otherDev')],
      ['the other tenant path', await send(sent, name === 'approve' ? 'otherLead' : 'otherDev',
        '/api/v1/tenants/b/site-adds')],
      ['unknown tenant', await send(sent, may, '/api/v1/tenants/zz/site-adds')],
      ['no token', await send(sent, null)],
    ]) assert.equal(seen(reply), expected, name + ': ' + label);
  }
  assert.equal(f.rows(), before);
  assert.equal(spawnCount(), started);
  // The controls: the requester and a holder of an add action see it.
  for (const who of ['dev', 'lead', 'both']) assert.equal((await f.look(sent.operationId, who)).status, 200, who);
}));

Deno.test('#4330 submit takes one closed body and one key, and stores nothing else', () => setup(async f => {
  const before = f.rows(), started = spawnCount();
  const send = (body, headers = {}, target = base) => f.call('dev', 'POST', target,
    { body, headers: { 'idempotency-key': 'k', ...headers } });
  const good = '{"name":"blog"}';
  for (const body of ['', '{}', '[]', '{"name":1}', '{"name":"blog","extra":1}', '{"name":"a","name":"blog"}',
    '{"Name":"blog"}', '{"name":"\\x"}', '{"name":"--resume"}', '{"name":"Blog"}', '{"name":"../a"}']) {
    assert.deepEqual(kind(await send(body)), [400, 'invalid_input'], body);
  }
  assert.deepEqual(kind(await send(good, { 'content-type': 'text/plain' })), [415, 'unsupported_media_type']);
  for (const key of [null, '', 'a b', 'k'.repeat(129)]) {
    assert.deepEqual(kind(await send(good, { 'idempotency-key': key })), [400, 'invalid_idempotency_key'], String(key));
  }
  assert.deepEqual(kind(await send(good, {}, base + '?x=1')), [400, 'invalid_query']);
  assert.deepEqual(kind(await send('{"name":"' + 'a'.repeat(2000) + '"}')), [413, 'too_large']);
  assert.deepEqual([f.rows(), spawnCount()], [before, started]);
  // The same key and name give the same operation, and another name is a conflict.
  const sent = await send(good);
  assert.equal(sent.status, 201);
  const again = await send(good);
  assert.deepEqual([again.status, again.body.kind, again.body.operationId], [200, 'existing', sent.body.operationId]);
  assert.deepEqual(kind(await send('{"name":"shop"}')), [409, 'conflict']);
  // Another key for a name that is held.
  assert.deepEqual(kind(await send(good, { 'idempotency-key': 'other' })), [409, 'refused']);
}));

Deno.test('W4 an approval needs another person and the digest that was shown', () => setup(async f => {
  const sent = await f.queued('blog', 'both');
  const before = f.rows(), started = spawnCount();
  const path = base + '/' + sent.operationId + '/approve';
  assert.deepEqual(kind(await f.approve(sent, 'both')), [409, 'refused']);
  assert.deepEqual(kind(await f.approve(sent, 'lead', '0'.repeat(64))), [409, 'refused']);
  // A requester with no approve action.
  assert.deepEqual(kind(await f.approve(sent, 'dev')), [404, 'not_found']);
  const body = JSON.stringify({ digest: sent.digest });
  for (const text of ['', '{}', '{"digest":"x"}', body.slice(0, -1) + ',"extra":1}',
    body.slice(0, -1) + ',' + body.slice(1)]) {
    assert.deepEqual(kind(await f.call('lead', 'POST', path, { body: text })), [400, 'invalid_input'], text);
  }
  assert.deepEqual(kind(await f.call('lead', 'POST', path, { body, headers: { 'content-type': 'text/plain' } })),
    [415, 'unsupported_media_type']);
  assert.deepEqual(kind(await f.call('lead', 'POST', path + '?x=1', { body })), [400, 'invalid_query']);
  assert.deepEqual([f.rows(), spawnCount()], [before, started]);
  assert.equal((await f.approve(sent, 'lead')).status, 202);
  await f.ended(sent.operationId);
  // One use.
  assert.deepEqual(kind(await f.approve(sent, 'lead')), [409, 'refused']);
  assert.equal(spawnCount() - started, 1);
}));

Deno.test('W19 a person at the submit limit waits, and a second run of a tenant is busy', () => setup(async f => {
  await f.hold();
  await f.reply(envelope('n0', 0, ['install']));
  const sent = [];
  for (let n = 0; n < 5; n++) sent.push(await f.queued('n' + n));
  const limited = await f.submit('n5');
  assert.deepEqual(kind(limited), [429, 'limited']);
  assert.match(limited.headers.get('retry-after'), /^[1-9][0-9]*$/);
  const started = spawnCount();
  assert.equal((await f.approve(sent[0])).status, 202);
  assert.deepEqual(kind(await f.approve(sent[1])), [503, 'busy']);
  await f.release();
  await f.ended(sent[0].operationId);
  assert.equal(spawnCount() - started, 1);
}));

Deno.test('W20 the requester cancels a queued add, and another holder of a grant does not', () => setup(async f => {
  const sent = await f.queued();
  const before = f.rows();
  for (const who of ['lead', 'peer', 'both']) {
    assert.deepEqual(kind(await f.cancel(sent.operationId, who)), [409, 'refused'], who);
  }
  const path = base + '/' + sent.operationId + '/cancel';
  assert.deepEqual(kind(await f.call('dev', 'POST', path, { body: '{}' })), [400, 'invalid_input']);
  assert.deepEqual(kind(await f.call('dev', 'POST', path + '?x=1')), [400, 'invalid_query']);
  assert.equal(f.rows(), before);
  const done = await f.cancel(sent.operationId);
  assert.deepEqual([done.status, done.body], [200, { operationId: sent.operationId, state: 'cancelled' }]);
  assert.equal((await f.look(sent.operationId)).body.state, 'cancelled');
  assert.deepEqual((await f.call('reader', 'GET', '/api/v1/tenants/a/sites')).body, { sites: [] });
  assert.deepEqual(kind(await f.cancel(sent.operationId)), [409, 'refused']);
}));

Deno.test('W20 a cancel on a running add is refused, and the run goes on', () => setup(async f => {
  await f.hold();
  await f.reply(envelope('blog', 0, ['install']));
  const sent = await f.queued();
  assert.equal((await f.approve(sent)).status, 202);
  await until(() => f.starts().length === 1);
  assert.deepEqual(kind(await f.cancel(sent.operationId)), [409, 'refused']);
  assert.equal((await f.look(sent.operationId)).body.state, 'running');
  // The child is alive: it ends by itself after the hold, with its own reply.
  await f.release();
  assert.equal((await f.ended(sent.operationId)).state, 'completed');
}));

Deno.test('W20 a cancel on a partial, unknown or ended add is refused', () => setup(async f => {
  for (const [name, code, made] of [['one', 3, ['bucket']], ['two', 0, ['install']], ['three', 7, []]]) {
    const end = await f.run(code, made, name);
    const before = f.rows();
    assert.deepEqual(kind(await f.cancel(end.operationId)), [409, 'refused'], end.state);
    assert.equal(f.rows(), before);
  }
}));

Deno.test('P19 OpenAPI lists the add routes only when the add is live, with no tenant data', () =>
  setup(async f => {
    const spec = async use => (await f.call(null, 'GET', '/api/v1/openapi.json', { use })).body;
    const paths = ['', '/{operationId}', '/{operationId}/approve', '/{operationId}/cancel']
      .map(tail => '/api/v1/tenants/{tenant}/site-adds' + tail);
    const live = await spec();
    // The document is a function of two switches only, so it holds no tenant data.
    assert.deepEqual(live, openapi({ writes: true, adds: true }));
    for (const path of paths) assert.ok(live.paths[path], path);
    for (const word of [f.roots, f.data, account('1'), 'WRITE_A', 'write-token', 'tenants/a/']) {
      assert.equal(JSON.stringify(live).includes(word), false, word);
    }
    // No executor, and a switch on with no tenant that can run an add.
    const none = await commandService({ packageRoot: f.dir, version: '0.6.0', node, sites: [], environment: {},
      log: () => {}, add: { ...switches, profiles: [] } });
    for (const service of [undefined, none.siteAdd(f.store)]) {
      const off = await spec(f.handlerFor(service));
      assert.deepEqual(off, openapi({ writes: true }));
      for (const path of paths) assert.equal(off.paths[path], undefined, path);
    }
  }));

Deno.test('#4330 capabilities name the add actions with what this service can do', () => setup(async f => {
  const list = async use => (await f.call('both', 'GET', '/api/v1/tenants/a/capabilities', { use })).body.capabilities
    .map(item => [item.capability, item.support, item.reason]);
  assert.deepEqual(await list(), [['site.add', 'available', undefined], ['site.add.approve', 'available', undefined]]);
  assert.deepEqual(await list(f.handlerFor(undefined)),
    [['site.add', 'unavailable', 'not_served'], ['site.add.approve', 'unavailable', 'not_served']]);
}));

Deno.test('W14 a client that leaves before or after the approve reply does not stop the run', () => setup(async f => {
  // A real local listener, so that the request signal is the one of a real connection.
  let handle, reached, proceed, gone, held = false;
  const server = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen: () => {} }, request => {
    gone = new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true }));
    return handle(request);
  });
  const local = localOrigin(undefined, server.addr.port);
  handle = localHandler({ origin: local, auth: f.auth, operations: operationStore(f.auth.db), writeStore: f.store,
    siteAdd: f.service,
    async ready() {
      if (!held) return;
      reached.resolve();
      await proceed.promise;
    } });
  // Send one approve on its own connection, and give the connection back.
  const send = async sent => {
    const connection = await Deno.connect({ hostname: '127.0.0.1', port: server.addr.port });
    const body = JSON.stringify({ digest: sent.digest });
    await connection.write(new TextEncoder().encode(['POST ' + base + '/' + sent.operationId + '/approve HTTP/1.1',
      'Host: ' + local.host, 'Authorization: Bearer ' + f.tokens.lead.token, 'Content-Type: application/json',
      'Content-Length: ' + body.length, '', body].join('\r\n')));
    return connection;
  };
  try {
    for (const [name, early] of [['early', true], ['late', false]]) {
      await f.reply(envelope(name, 0, ['install']));
      const sent = await f.queued(name);
      await f.hold();
      const before = spawnCount();
      held = early;
      reached = Promise.withResolvers();
      proceed = Promise.withResolvers();
      const connection = await send(sent);
      if (early) {
        // The route has the request and has given no reply. The client leaves.
        await reached.promise;
        connection.close();
        await gone;
        assert.equal(spawnCount() - before, 0);
        held = false;
        proceed.resolve();
      } else {
        const buffer = new Uint8Array(4096);
        const read = await connection.read(buffer);
        assert.match(new TextDecoder().decode(buffer.subarray(0, read)), /^HTTP\/1\.1 202 /);
        connection.close();
      }
      await until(() => spawnCount() - before === 1);
      await f.release();
      assert.equal((await f.ended(sent.operationId)).state, 'completed', name);
      assert.equal(spawnCount() - before, 1, name);
    }
  } finally {
    held = false;
    proceed?.resolve();
    await f.release();
    await server.shutdown();
  }
}));

// The wait of a lost claim in this test ends only at the stop, so the time of the machine has no part.
const atStop = { waits: 0 };
const waitForStop = (ms, signal) => new Promise(done => {
  atStop.waits++;
  signal.addEventListener('abort', done);
});

Deno.test('#4330 a throw after a write gives unknown, and the same key shows the add', () => setup(async f => {
  // A store that does the call and then fails, as when the reply of the write is lost.
  // Each of these services is stopped at the end: a lost claim leaves a wait (#4393).
  const services = [];
  const lost = (group, method) => {
    const real = f.store[group];
    const siteAdd = f.commands.siteAdd({ ...f.store, [group]: { ...real, async [method](...args) {
      await real[method](...args);
      throw new Error(CANARY);
    } } });
    services.push(siteAdd);
    return { use: f.handlerFor(siteAdd) };
  };
  const state = id => f.auth.db.prepare('SELECT state FROM operations WHERE id = ?').get(id)?.state;
  const only = name => f.auth.db.prepare('SELECT id FROM operations WHERE site = ?').all(name).map(row => row.id);
  const refused = (reply, kind) => {
    assert.deepEqual([reply.status, reply.body], [503, { error: { kind } }]);
  };
  const again = async (name, key, expected) => {
    const reply = await f.submit(name, 'dev', { headers: { 'idempotency-key': key } });
    assert.deepEqual([reply.status, reply.body.kind, reply.body.state], [200, 'existing', expected], reply.text);
    assert.deepEqual(only(name), [reply.body.operationId]);
    return reply.body;
  };
  const made = async (name, key) => {
    const reply = await f.submit(name, 'dev', { headers: { 'idempotency-key': key } });
    assert.equal(reply.status, 201, reply.text);
    return reply.body;
  };

  try {
    refused(await f.submit('one', 'dev', { headers: { 'idempotency-key': 'one' }, ...lost('operations', 'getAdd') }), 'unknown');
    assert.equal(only('one').length, 1);
    await again('one', 'one', 'queued');

    const two = await made('two', 'two');
    refused(await f.look(two.operationId, 'dev', lost('operations', 'getAdd')), 'unavailable');
    await again('two', 'two', 'queued');

    const three = await made('three', 'three');
    refused(await f.cancel(three.operationId, 'dev', lost('operations', 'cancel')), 'unknown');
    assert.equal(state(three.operationId), 'cancelled');
    await again('three', 'three', 'cancelled');

    // The claim is stored and no process starts. The service looks at the row again later (#4393).
    const four = await made('four', 'four'), before = spawnCount();
    refused(await f.approve(four, 'lead', four.digest, lost('operations', 'claim')), 'unknown');
    assert.equal(state(four.operationId), 'running');
    await again('four', 'four', 'running');
    assert.equal(spawnCount(), before);
    assert.equal(atStop.waits, 1);
  } finally {
    await Promise.all(services.map(service => service.stop()));
  }
}, { add: { ...switches, wait: waitForStop } }));
