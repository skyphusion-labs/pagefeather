// Offline tests of the hosted drivers and of the race test (N8, N27, N29).
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BUNNY_WRITES_ENABLED, bunnyDriver, ungatedBunnyDriver } from './bunny-driver.mjs';
import { D1_WRITES_ENABLED, d1Driver, ungatedD1Driver } from './d1-driver.mjs';
import { live, localCheck } from './race/cli.mjs';
import { workerModules } from './race/modules.mjs';
import { bunny, cloudflare } from './race/providers.mjs';
import { assumptions } from './race/assumptions.mjs';
import { judge, runRace } from './race/race.mjs';
import { create, loadRecord, newRecord, outside, teardown } from './race/record.mjs';
import { localSqlite } from './race/rehearse.mjs';
import { sqliteDriver } from './sqlite.mjs';
import { schemaText } from './store-contract.mjs';
import { failureKind, gated, StoreError } from './store-driver.mjs';

const test = globalThis.Deno ? Deno.test : (await import('node:test')).test;
const s = (sql, ...params) => ({ sql, params });
const kindOf = async promise => (await promise.then(() => null, error => { assert.ok(error instanceof StoreError, error); return error; }))?.kind;
const now = () => Promise.resolve();

// A D1 binding on SQLite. It has no withSession, so a driver that calls it fails.
function fakeD1(db, calls = []) {
  const statement = (sql, params = []) => ({ sql, params, bind: (...params) => statement(sql, params), all: async () => { calls.push('all'); return run(sql, params); } });
  const run = (sql, params) => {
    const prepared = db.prepare(sql);
    if (prepared.columns().length) return { success: true, results: prepared.all(...params), meta: { changes: 0 } };
    return { success: true, results: [], meta: { changes: Number(prepared.run(...params).changes) } };
  };
  return { prepare: sql => statement(sql), async batch(list) {
    calls.push(['batch', list.map(({ sql, params }) => ({ sql, params }))]);
    db.exec('BEGIN');
    try { const replies = list.map(({ sql, params }) => run(sql, params)); db.exec('COMMIT'); return replies; }
    catch (error) { db.exec('ROLLBACK'); throw new Error('D1_ERROR: ' + error.message); }
  } };
}
// A database that runs the batch of the libSQL protocol, with its conditions.
function fakePipeline(db, calls = []) {
  const holds = (condition, state) => !condition ? true : condition.type === 'ok' ? state.results[condition.step] !== null
    : condition.type === 'not' ? !holds(condition.cond, state) : condition.conds.every(c => holds(c, state));
  const value = arg => arg.type === 'null' ? null : arg.type === 'integer' ? BigInt(arg.value) : arg.value;
  const cell = v => v === null ? { type: 'null' } : typeof v === 'string' ? { type: 'text', value: v } : { type: 'integer', value: String(v) };
  return async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), init, body });
    const state = { results: [], errors: [] };
    for (const { condition, stmt } of body.requests[0].batch.steps) {
      let result = null, error = null;
      if (holds(condition, state)) {
        try {
          const prepared = db.prepare(stmt.sql), args = (stmt.args ?? []).map(value), cols = prepared.columns();
          result = cols.length ? { cols: cols.map(({ name }) => ({ name })), affected_row_count: 0,
            rows: prepared.all(...args).map(row => cols.map(({ name }) => cell(row[name]))) }
            : { cols: [], rows: [], affected_row_count: Number(prepared.run(...args).changes) };
        } catch (e) { error = { message: e.message }; }
      }
      state.results.push(result); state.errors.push(error);
    }
    return Response.json({ baton: null, results: [{ type: 'ok', response: { type: 'batch', result: { step_results: state.results, step_errors: state.errors } } },
      { type: 'ok', response: { type: 'close' } }] });
  };
}
const config = { endpoint: 'https://test.lite.bunnydb.net/v2/pipeline', token: 'database-token' };
const adapters = {
  D1: (db, calls) => ungatedD1Driver(fakeD1(db, calls)),
  Bunny: (db, calls) => ungatedBunnyDriver({ ...config, fetcher: fakePipeline(db, calls) }),
};

for (const [name, make] of Object.entries(adapters)) {
  test(name + ' driver: one whole transaction with counts and real types', async () => {
    const db = new DatabaseSync(':memory:'), calls = [];
    db.exec('CREATE TABLE a (id INTEGER PRIMARY KEY, v TEXT UNIQUE, n)');
    const driver = make(db, calls);
    const results = await driver.atomic([s('INSERT INTO a SELECT ?, ?, ? WHERE 1 = ?', 1, 'x', null, 1),
      s('UPDATE a SET n = 1 WHERE id = 9'), s('SELECT v, n, ? AS big FROM a', 1780000000123)]);
    assert.deepEqual(results, [{ rows: [], changes: 1 }, { rows: [], changes: 0 }, { rows: [{ v: 'x', n: null, big: 1780000000123 }], changes: 0 }]);
    assert.equal(calls.length, 1, 'one request');
    // The second statement fails and the third one is valid.
    assert.equal(await kindOf(driver.atomic([s('INSERT INTO a (id, v) VALUES (2, ?)', 'y'), s('INSERT INTO a (id, v) VALUES (3, ?)', 'x'),
      s('INSERT INTO a (id, v) VALUES (4, ?)', 'z')])), 'unavailable');
    assert.deepEqual((await driver.read(s('SELECT count(*) AS n FROM a'))).rows, [{ n: 1 }], 'nothing of a failed transaction is stored');
    for (const bad of [1.5, true, undefined, {}]) assert.equal(await kindOf(driver.atomic([s('SELECT ?', bad)])), 'unavailable');
    assert.equal(await kindOf(driver.atomic([])), 'unavailable');
    assert.equal(await kindOf(driver.read(s('SELECT * FROM missing'))), 'unavailable');
    db.close();
  });
}

test('hosted writes are off, and one constant turns them on', async () => {
  assert.equal(D1_WRITES_ENABLED, false);
  assert.equal(BUNNY_WRITES_ENABLED, false);
  for (const [name, shipped] of [['D1', (db, calls) => d1Driver(fakeD1(db, calls))],
    ['Bunny', (db, calls) => bunnyDriver({ ...config, fetcher: fakePipeline(db, calls) })]]) {
    const db = new DatabaseSync(':memory:'), calls = [];
    db.exec('CREATE TABLE a (id INTEGER)');
    assert.equal(await kindOf(shipped(db, calls).atomic([s('INSERT INTO a VALUES (1)')])), 'unavailable', name);
    assert.equal(calls.length, 0, name + ' sent a write');
    assert.deepEqual((await shipped(db, calls).read(s('SELECT count(*) AS n FROM a'))).rows, [{ n: 0 }]);
    const on = gated(adapters[name](db, calls), true);
    assert.equal((await on.atomic([s('INSERT INTO a VALUES (1)')]))[0].changes, 1);
    db.close();
  }
});

test('Bunny driver: a read is in a transaction, and integers are strings in the request', async () => {
  const db = new DatabaseSync(':memory:'), calls = [];
  await adapters.Bunny(db, calls).read(s('SELECT ?, ?, ?', 7, 'x', null));
  const [{ body, init }] = calls;
  assert.deepEqual(body.requests[0].batch.steps.map(step => step.stmt.sql), ['BEGIN', 'SELECT ?, ?, ?', 'ROLLBACK']);
  assert.deepEqual(body.requests[0].batch.steps[1].stmt.args, [{ type: 'integer', value: '7' }, { type: 'text', value: 'x' }, { type: 'null' }]);
  assert.equal(init.headers.authorization, 'Bearer database-token');
  assert.equal(init.redirect, 'error');
  db.close();
  for (const endpoint of ['http://test.lite.bunnydb.net/v2/pipeline', 'https://example.com/v2/pipeline', 'https://test.lite.bunnydb.net/v2/pipeline?x=1']) {
    assert.throws(() => ungatedBunnyDriver({ ...config, endpoint }), /Invalid Bunny/);
  }
});

test('a driver says unavailable only if nothing can be stored', async () => {
  assert.equal(failureKind('D1_ERROR: UNIQUE constraint failed: operations.id'), 'unavailable');
  assert.equal(failureKind('D1_ERROR: UNIQUE constraint failed: audit.claim_id'), 'unknown');
  assert.equal(failureKind('Network connection lost'), 'unknown');
  const one = [s('SELECT 1')];
  const d1 = error => ungatedD1Driver({ prepare: () => ({ bind: () => ({}) }), batch: error });
  assert.equal(await kindOf(d1(async () => { throw new Error('Network connection lost'); }).atomic(one)), 'unknown');
  assert.equal(await kindOf(d1(async () => []).atomic(one)), 'unknown');
  assert.equal(await kindOf(d1(async () => [{ success: true, results: [], meta: {} }]).atomic(one)), 'unknown');
  const pipeline = reply => ungatedBunnyDriver({ ...config, fetcher: async () => reply() });
  const steps = (results, errors) => () => Response.json({ results: [{ type: 'ok', response: { type: 'batch', result: { step_results: results, step_errors: errors } } }] });
  const done = { cols: [], rows: [], affected_row_count: 0 };
  for (const [reply, kind] of [
    [() => { throw new Error('lost'); }, 'unknown'], [() => new Response('', { status: 502 }), 'unknown'],
    [() => new Response('', { status: 401 }), 'unavailable'], [() => new Response('{}'), 'unknown'],
    [steps([null, null, null, null], [{ message: 'database is locked' }, null, null, null]), 'unavailable'],
    [steps([done, done, null, done], [null, null, { message: 'disk' }, null]), 'unknown'],
    [steps([done, null, null, done], [null, { message: 'UNIQUE constraint failed: audit.claim_id' }, null, null]), 'unknown'],
  ]) assert.equal(await kindOf(pipeline(reply).atomic(one)), kind);
});

test('the test Worker needs no bundler, no host module and no API token', () => {
  const modules = workerModules();
  assert.ok(modules['store.mjs'] && modules['d1-driver.mjs'] && !modules['store-contract.mjs']);
  for (const [name, source] of Object.entries(modules)) assert.doesNotMatch(source, /withSession\(|from 'node:|api\.cloudflare/, name);
});

test('race: local SQLite passes and the broken store is red with the same judge', async () => {
  const lines = [];
  const report = await localCheck(line => lines.push(line));
  assert.ok(['pass', 'not valid'].includes(report.verdict), lines.join('\n'));
  assert.equal(report.assumptions.length, 16);
  assert.ok(Object.values(report.cases).every(c => c.verdict !== 'fail'), lines.join('\n'));
  assert.equal(Object.keys(report.cases).length, 10);
  assert.equal(report.processes, 8);
  assert.equal(report.control.verdict, 'red, as expected');
  assert.ok(report.control.claims.storedClaims > report.control.claims.rounds);
  assert.ok(report.usage.written > 0 && report.usage.written < 20000);
});

// One fault for each of the checks 11 to 16. The checks before it get a good driver.
const faulty = {
  'no other write commits between the statements of one transaction': d => ({ ...d, async atomic(list) {
    const results = [];
    for (const statement of list) { results.push(...await d.atomic([statement])); await new Promise(setImmediate); }
    return results;
  } }),
  // A hosted driver must not say 'nothing stored' for a claim ID that exists. The local one does.
  'an error reply has the right meaning': d => d,
  'counts and integers in a reply are numbers': d => ({ ...d, atomic: async list => (await d.atomic(list)).map(r => ({ ...r, changes: String(r.changes) })) }),
  'a transaction can be larger than any that the store sends': d => ({ ...d, async atomic(list) {
    if (list.some(({ params }) => params.some(value => String(value).length > 1000))) throw new StoreError('unavailable');
    return d.atomic(list);
  } }),
  'a read and a write see the same database clock': d => ({ ...d, async read(statement) {
    const { rows } = await d.read(statement);
    return { rows: rows.map(row => row.at ? { ...row, at: row.at - 5000 } : row), changes: 0 };
  } }),
  'a changed version 1 store is refused and stays version 1': d => ({ ...d,
    atomic: list => d.atomic(list.filter(({ sql }) => !/json_each/.test(sql))) }),
};
test('race: each added provider rule is red for a driver that breaks it', async () => {
  for (const [name, fault] of Object.entries(faulty)) {
    const db = new DatabaseSync(':memory:'), good = sqliteDriver(db), checks = assumptions(schemaText, false);
    const at = checks.findIndex(([n]) => n === name);
    assert.ok(at >= 10, name);
    for (const [, run] of checks.slice(0, at)) await run(good);
    await assert.rejects(assumptions(schemaText, name.startsWith('an error'))[at][1](fault(good)),
      error => ['AssertionError', 'StoreError'].includes(error.name), name);
    db.close();
  }
});

test('race: a transaction that is not whole stops the run before any race', async () => {
  const target = localSqlite(), lines = [];
  // Only the write that confirms is split, so the checks before it pass.
  const adapt = d => ({ ...d, async atomic(list) {
    if (!list.some(({ sql }) => /UPDATE challenges/.test(sql))) return d.atomic(list);
    const results = [];
    for (const statement of list) results.push(...await d.atomic([statement]));
    return results;
  } });
  try {
    const report = await runRace(target.target, { adapt, log: line => lines.push(line) });
    assert.equal(report.assumptions.filter(a => a.verdict === 'pass').length, 16, lines.join('\n'));
    assert.equal(report.stopped, 'A transaction is not whole');
    assert.equal(report.verdict, 'stopped');
    assert.deepEqual(Object.values(report.cases).map(c => c.verdict), ['fail']);
    assert.equal(report.processes, undefined);
  } finally { await target.close(); }
});

test('the judge reads the stored rows, not the replies', () => {
  const reply = (client, kind, claimId) => ({ client, start: client, end: 10, value: { kind, claimId } });
  const round = (replies, expected = 1) => ({ operationId: 'o', replies, expected, revoked: 'd', revoker: reply(7, 'won', 'r') });
  const running = { id: 'o', state: 'running', run_claim: 'a', used_claim: 'a' };
  const queued = { id: 'o', state: 'queued', run_claim: null, used_claim: null };
  const row = (claim_id, seq = 1) => ({ claim_id, seq, subject: 'o' });
  const good = [reply(0, 'won', 'a'), reply(1, 'refused'), reply(2, 'refused')];
  const faults = (rounds, stored) => judge(rounds, stored).faults.join();
  assert.equal(faults([round(good)], { claims: [row('a')], operations: [running] }), '');
  assert.equal(judge([round(good)], { claims: [row('a')], operations: [running] }).contested, 1);
  assert.match(faults([round(good)], { claims: [row('a'), row('b')], operations: [running] }), /2 claims are stored/);
  assert.match(faults([round(good)], { claims: [], operations: [queued] }), /no claim is stored.*no stored claim/);
  assert.match(faults([round(good)], { claims: [row('a')], operations: [queued] }), /does not agree/);
  assert.match(faults([round([reply(0, 'refused')], 0)], { claims: [row('a')], operations: [running] }), /after the change that must stop it/);
  const before = seq => faults([round(good, 'before')], { claims: [row('a', seq)], operations: [running], revocations: [{ seq: 5, subject: 'd' }] });
  assert.equal(before(4), '');
  assert.match(before(6), /after the revocation/);
  const alone = [reply(0, 'won', 'a'), { ...reply(1, 'refused'), start: 11, end: 12 }];
  assert.equal(judge([round(alone)], { claims: [row('a')], operations: [running] }).contested, 0);
});

// Fake providers for the rules of the run record (addendum 1, A1 to A7, N29).
function workspace(fn) {
  return async () => { const dir = mkdtempSync(join(tmpdir(), 'pf-race-test-')); try { await fn(dir); } finally { rmSync(dir, { recursive: true }); } };
}
const KEY = 'account-key-secret', DB_TOKEN = 'database-token-secret', ACCOUNT = 'a'.repeat(32);
// Each reply here was measured on the live service, or is in the API description
// of the provider (the token call). A call that was not measured is refused.
function fakeBunny({ path, lose = false, lists = false, deletes = true, rename = false, keyDies = false, tokenLives = false, replicas, control = 200, wrongForm = false } = {}) {
  const live = new Map([['db_other', { name: 'not-ours' }]]), log = [];
  const exact = (data, keys) => assert.deepEqual(Object.keys(data).sort(), keys);
  let deleted = false;
  const fetcher = async (input, { method = 'GET', body, headers }) => {
    const url = new URL(input), data = body ? JSON.parse(body) : null;
    log.push([method, url.pathname, path && existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null, data]);
    const reply = (value, status = 200) => Response.json(value, { status });
    if (url.hostname.endsWith('.lite.bunnydb.net')) {
      assert.equal(headers.authorization, 'Bearer ' + DB_TOKEN);
      return live.size > 1 || tokenLives ? reply({ results: [{ type: 'ok' }] }) : reply({}, 404);
    }
    assert.equal(headers.AccessKey, KEY);
    const [, , version, what, id, action, verb] = url.pathname.split('/');
    if (what === 'config') return reply({}, version === 'v2' ? 404 : 403);
    assert.deepEqual([version, what], ['v2', 'databases']);
    if (keyDies && deleted) return reply({}, id ? 404 : 401);
    if (!id && method === 'GET') {
      if (!url.searchParams.has('page')) return reply({ error: 'missing field page' }, 400);
      return control === 200 ? reply({ databases: lists ? [...live].map(([id, row]) => ({ id, ...row })) : [] }) : reply({}, control);
    }
    if (!id) {
      assert.equal(method, 'POST');
      exact(data, ['name', 'primary_regions', 'replicas_regions', 'storage_region']);
      live.set('db_1', { ...data, ...(replicas ? { replicas_regions: replicas } : {}), ...(rename ? { name: 'another-name' } : {}) });
      if (lose) throw new Error('lost');
      return reply({ db_id: 'db_1' });
    }
    if (!/^db_[A-Za-z0-9]+$/.test(id)) return reply({}, 403);
    if (!live.has(id)) return reply({}, wrongForm ? 403 : 404);
    if (action) {
      assert.deepEqual([method, action, verb], ['PUT', 'auth', 'generate']);
      exact(data, ['authorization', 'expires_at']);
      return reply({ token: DB_TOKEN, expires_at: data.expires_at });
    }
    if (method === 'DELETE') { deleted = true; if (deletes) live.delete(id); return reply({ db_id: id }); }
    assert.equal(method, 'GET');
    return reply({ db: { id, ...live.get(id), url: 'libsql://made.lite.bunnydb.net/' } });
  };
  return { fetcher, log, live };
}
const passed = { verdict: 'pass', control: { verdict: 'red, as expected' } };
async function run(dir, fake, options = {}) {
  const recordPath = join(dir, 'record.json'), lines = [];
  const provider = (options.provider ?? (fetcher => bunny({ key: KEY, fetcher, wait: now })))(fake.fetcher);
  const result = await live(options.name ?? 'bunny', provider, { recordPath, revision: 'rev', date: 'today', wait: now,
    race: async () => passed, check: async () => passed, log: line => lines.push(line), ...options.live });
  return { result, recordPath, lines, record: loadRecord(recordPath).data };
}

test('live run: names and ids are on disk first, and each delete has three readings', workspace(async dir => {
  const fake = fakeBunny({ path: join(dir, 'record.json') });
  const { result, record, recordPath, lines } = await run(dir, fake);
  assert.equal(result.verdict, 'pass', lines.join('\n'));
  const post = fake.log.find(([method, path]) => method === 'POST' && path.endsWith('/databases'));
  assert.equal(post[2].resources[0].state, 'sent');
  assert.match(post[2].resources[0].name, /^ms1221-race-[a-f0-9]{4}$/);
  const after = fake.log[fake.log.indexOf(post) + 1];
  assert.equal(after[2].resources[0].id, 'db_1', 'the id was not saved before the next call');
  assert.deepEqual(record.resources[0].proof, { owned: true, before: 200, after: 404, control: 200 });
  assert.equal(result.teardown.testSecretRefused, true);
  assert.equal(result.teardown.resources[0].list, 'unproven, not used');
  assert.deepEqual([...fake.live.keys()], ['db_other'], 'a resource of another owner was touched');
  assert.equal(statSync(recordPath).mode & 0o777, 0o600);
  for (const text of [JSON.stringify(result), lines.join('\n')]) {
    for (const secret of [KEY, DB_TOKEN, 'db_1', 'bunnydb.net']) assert.ok(!text.includes(secret), secret);
  }
  assert.ok(!JSON.stringify(result).includes('ms1221-race-'));
  assert.doesNotMatch(lines.join('\n'), /account is clean|nothing is left/i);
}));

test('N29: a list counts only if it showed the recorded id', workspace(async dir => {
  const { result } = await run(dir, fakeBunny({ lists: true }));
  assert.match(result.teardown.resources[0].list, /^proven/);
}));

test('a lost create reply stops the run, is never sent again and stays unknown', workspace(async dir => {
  const fake = fakeBunny({ lose: true });
  const { result, record, recordPath, lines } = await run(dir, fake);
  assert.equal(result.verdict, 'fail');
  assert.equal(result.stopped, 'possible leftover, not confirmed');
  assert.equal(record.resources[0].state, 'unknown');
  assert.ok(lines.some(line => line.startsWith('Possible leftover') && line.includes(record.resources[0].name)));
  const again = loadRecord(recordPath);
  await assert.rejects(create(again, again.data.resources[0], () => assert.fail('sent again')), /never sent again/);
  const provider = bunny({ key: KEY, fetcher: fake.fetcher, wait: now });
  provider.use(again);
  assert.equal((await teardown(again, provider, now)).gone, false);
  assert.equal(fake.log.filter(([method]) => method === 'POST').length, 1);
  assert.equal(fake.log.filter(([method]) => method === 'DELETE').length, 0);
}));

test('a delete without its proof is not reported as gone', async () => {
  for (const [name, options] of [['the resource stays', { deletes: false }], ['the key dies', { keyDies: true }], ['the read says 403, not 404', { wrongForm: true }], ['the database token lives', { tokenLives: true }]]) {
    await workspace(async dir => {
      const { result, lines } = await run(dir, fakeBunny(options));
      assert.equal(result.verdict, 'fail', name);
      assert.equal(result.teardown.everythingInTheRecordIsGone, false, name);
      assert.ok(lines.some(line => line.startsWith('NOT everything')), name);
    })();
  }
});

test('a resource with another name is never deleted', workspace(async dir => {
  const fake = fakeBunny({ rename: true });
  const { result } = await run(dir, fake);
  assert.equal(result.teardown.everythingInTheRecordIsGone, false);
  assert.equal(fake.log.filter(([method]) => method === 'DELETE').length, 0);
}));

test('down finishes a run that stopped, and an id that was never seen is no proof', workspace(async dir => {
  const fake = fakeBunny();
  const provider = bunny({ key: KEY, fetcher: fake.fetcher, wait: now });
  const record = newRecord(join(dir, 'r.json'), { provider: 'bunny', resources: provider.plan().map(r => ({ id: null, ...r, state: 'planned' })) });
  provider.use(record);
  await provider.up();
  const later = loadRecord(join(dir, 'r.json'));
  provider.use(later);
  assert.equal((await teardown(later, provider, now)).gone, true);
  for (const id of ['db_never', 'never']) {
    const missing = newRecord(join(dir, id + '.json'), { provider: 'bunny', resources: [{ type: 'database', name: 'n', id, state: 'created' }] });
    provider.use(missing);
    assert.equal((await teardown(missing, provider, now)).gone, false);
  }
  assert.throws(() => newRecord(join(dir, 'r.json'), {}), /exists/);
  assert.throws(() => outside(new URL('./record.json', import.meta.url).pathname), /outside the repository/);
}));

test('the control call of the teardown must work before the first create', async () => {
  const noPage = fetcher => bunny({ key: KEY, wait: now, fetcher: (url, options) => fetcher(String(url).split('?')[0], options) });
  for (const [fake, message, provider] of [[fakeBunny(), /control call .* status 400/, noPage], [fakeBunny({ control: 401 }), /control call .* status 401/],
    [fakeCloudflare({ verify: 403 }), /control call .* status 403/, onCloudflare.provider]]) {
    await workspace(async dir => {
      await assert.rejects(run(dir, fake, { provider }), message);
      assert.equal(fake.log.length, 1);
      assert.equal(fake.log[0][0], 'GET');
      assert.equal(existsSync(join(dir, 'record.json')), false);
    })();
  }
});

test('the result shows only the regions that the provider shows', async () => {
  for (const [options, replicas] of [[{}, ['DE']], [{ replicas: [] }, []], [{ replicas: 'none' }, null]]) {
    await workspace(async dir => {
      const { result } = await run(dir, fakeBunny(options));
      assert.deepEqual(result.regions, { requested: { storage: 'us-east-1', primary: ['NY'], replicas: ['DE'] }, shown: { storage: 'us-east-1', primary: ['NY'], replicas } });
      assert.equal(result.tokenEndShown, true);
    })();
  }
});

function fakeCloudflare({ workers = [], end = Date.now() + 3600000, loseWorker = false, verify = 200 } = {}) {
  const d1 = new Map(), scripts = new Map(workers.map(name => [name, []])), log = [];
  const fetcher = async (input, { method, body, headers }) => {
    const url = new URL(input), path = url.pathname.replace('/client/v4/accounts/' + ACCOUNT, '');
    log.push([method, path, body]);
    const reply = (result, status = 200) => Response.json({ success: status === 200, result }, { status });
    if (url.hostname.endsWith('.workers.dev')) return scripts.has(url.hostname.split('.')[0]) ? Response.json({ ok: true, value: { colo: 'EWR', database: 'WEUR' } }) : new Response('', { status: 404 });
    assert.equal(headers.authorization, 'Bearer ' + KEY);
    if (path === '/tokens/verify') return reply({ status: 'active', expires_on: end && new Date(end).toISOString() }, verify);
    if (path === '/workers/subdomain') return reply({ subdomain: 'test-name' });
    if (path === '/workers/scripts') return reply([...scripts.keys()].map(id => ({ id })));
    if (path.startsWith('/workers/scripts/')) {
      const script = decodeURIComponent(path.split('/')[3]);
      if (method === 'PUT') { scripts.set(script, JSON.parse(await body.get('metadata').text()).bindings); if (loseWorker) throw new Error('lost'); return reply({ id: script }); }
      if (!scripts.has(script)) return reply(null, 404);
      if (method === 'DELETE') { scripts.delete(script); return reply(null); }
      return reply({ bindings: scripts.get(script) });
    }
    if (path === '/d1/database') {
      if (method === 'GET') return reply([...d1].map(([uuid, name]) => ({ uuid, name })));
      d1.set('uuid-1', JSON.parse(body).name);
      return reply({ uuid: 'uuid-1' });
    }
    const id = path.split('/')[3];
    if (!d1.has(id)) return reply(null, 404);
    if (method === 'DELETE') { const had = d1.get(id); d1.delete(id); return reply(had); }
    return reply({ uuid: id, name: d1.get(id) });
  };
  return { fetcher, log, d1, scripts };
}
const onCloudflare = { name: 'd1', provider: fetcher => cloudflare({ account: ACCOUNT, token: KEY, fetcher, wait: now }) };

test('live D1 run: one database and one Worker, both with their own proof', workspace(async dir => {
  const fake = fakeCloudflare();
  const { result, record, lines } = await run(dir, fake, onCloudflare);
  assert.equal(result.verdict, 'pass', lines.join('\n'));
  assert.equal(fake.d1.size + fake.scripts.size, 0);
  for (const resource of record.resources) assert.deepEqual(resource.proof, { owned: true, before: 200, after: 404, control: 200 });
  assert.ok(result.teardown.resources.every(r => r.list.startsWith('proven')));
  const upload = fake.log.find(([method]) => method === 'PUT')[2];
  const { bindings } = JSON.parse(await upload.get('metadata').text());
  assert.deepEqual(bindings.map(b => b.type), ['d1', 'secret_text']);
  assert.notEqual(bindings[1].text, KEY);
  for (const text of [JSON.stringify(result), lines.join('\n')]) for (const secret of [KEY, ACCOUNT, 'uuid-1', 'workers.dev', record.secrets.key]) assert.ok(!text.includes(secret));
}));

test('a lost reply to the Worker upload: the Worker is removed, and the result stays not confirmed', workspace(async dir => {
  const fake = fakeCloudflare({ loseWorker: true });
  const { result, record } = await run(dir, fake, onCloudflare);
  assert.equal(result.verdict, 'fail');
  assert.equal(fake.d1.size + fake.scripts.size, 0);
  assert.equal(result.stopped, 'possible leftover, not confirmed');
  assert.equal(result.teardown.notConfirmed, 1);
  assert.equal(result.teardown.everythingInTheRecordIsGone, false);
  assert.deepEqual(record.resources.map(r => r.state), ['deleted', 'unknown']);
}));

test('nothing is created if the local check, the account or the token is wrong', async () => {
  for (const [options, message, more = {}] of [
    [{ workers: ['another'] }, /0 D1 databases and 1 Workers/], [{ end: Date.now() + 3 * 86400000 }, /within 24 hours/], [{ end: null }, /within 24 hours/],
    [{}, /local check did not pass/, { check: async () => ({ verdict: 'fail', control: { verdict: 'NOT RED' } }) }],
  ]) {
    await workspace(async dir => {
      const fake = fakeCloudflare(options);
      await assert.rejects(run(dir, fake, { ...onCloudflare, live: more }), message);
      assert.ok(fake.log.every(([method]) => method === 'GET'));
      assert.equal(existsSync(join(dir, 'record.json')), false);
    })();
  }
});
