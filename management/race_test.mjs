// Offline tests of the hosted drivers and of the race test (N8, N27, N29).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { BUNNY_WRITES_ENABLED, bunnyDriver, ungatedBunnyDriver } from './bunny-driver.mjs';
import { D1_WRITES_ENABLED, d1Driver, ungatedD1Driver } from './d1-driver.mjs';
import { fakeD1, fakeHostedFetch, fakePipeline } from './fixtures/hosted-databases.mjs';
import { callStore, MARK, withoutWriterRow } from './race/call.mjs';
import { liftedCases, limitCases, passkeyCases } from './fixtures/passkeys-contract.mjs';
import { live, localCheck, localFlowCheck, localMoveCheck, main } from './race/cli.mjs';
import { DEFECTS, runFlow } from './race/flow.mjs';
import { WORKER_LIFE, workerModules } from './race/modules.mjs';
import { connect, rowsOf } from './race/connect.mjs';
import { operatorTest, SUITE_MAX_ROWS, SUITE_PREFIX } from './race/operator.mjs';
import { CASE_NAMES } from './fixtures/operator-contract.mjs';
import { judgePauses, LIVE_CASES, runMove } from './race/move.mjs';
import { clean, lostBy, NoReply, reason } from './race/noreply.mjs';
import { bunny, cloudflare } from './race/providers.mjs';
import { assumptions } from './race/assumptions.mjs';
import { controlVerdict, judge, judgeCopies, runRace } from './race/race.mjs';
import { create, PREFIX, loadRecord, newRecord, outside, remove, teardown } from './race/record.mjs';
import { localSqlite } from './race/rehearse.mjs';
import testWorker from './race/worker.mjs';
import { sqliteDriver } from './sqlite.mjs';
import { actions } from './actions.mjs';
import { managementStore } from './store.mjs';
import { migrateStore } from './schema.mjs';
import { approved, confirmable, contractCases, digestOf, everything, id, kind, rows, schemaText, setup, site, submitWrite, TTL } from './store-contract.mjs';
import { checkRead, failureKind, gated, StoreError, WORK } from './store-driver.mjs';

const test = globalThis.Deno ? Deno.test : (await import('node:test')).test;
const s = (sql, ...params) => ({ sql, params });
const kindOf = async promise => (await promise.then(() => null, error => { assert.ok(error instanceof StoreError, error); return error; }))?.kind;
const now = () => Promise.resolve();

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

const shippedDrivers = {
  D1: (db, calls) => d1Driver(fakeD1(db, calls)),
  Bunny: (db, calls) => bunnyDriver({ ...config, fetcher: fakePipeline(db, calls) }),
};
test('hosted writes: a gate that is not exactly true refuses each write', async () => {
  assert.deepEqual([D1_WRITES_ENABLED, BUNNY_WRITES_ENABLED], [true, true]);
  for (const [name, make] of Object.entries(adapters)) {
    const db = new DatabaseSync(':memory:'), calls = [];
    db.exec('CREATE TABLE a (id INTEGER)');
    const write = [s('INSERT INTO a VALUES (1)')];
    const refuses = async (driver, value) => {
      assert.deepEqual(Object.keys(driver).sort(), ['atomic', 'read', 'work'], 'a new method needs a case here');
      assert.equal(await kindOf(driver.atomic(write)), 'unavailable', name + ' atomic: ' + value);
      assert.equal(await kindOf(driver.read(write[0])), 'unavailable', name + ' read: ' + value);
      assert.equal(calls.length, 0, name + ' sent a write: ' + value);
    };
    await refuses(gated(make(db, calls), false), 'false');
    await refuses(gated(make(db, calls)), 'no value');
    for (const value of [undefined, null, 0, 1, '', 'true', 'false', {}, [true], new Boolean(true), () => true]) {
      await refuses(gated(make(db, calls), value), typeof value + ' ' + String(value));
    }
    // The controls: the same gate reads, and the shipped driver writes.
    assert.deepEqual((await gated(make(db, calls), false).read(s('SELECT count(*) AS n FROM a'))).rows, [{ n: 0 }]);
    assert.equal((await shippedDrivers[name](db, calls).atomic(write))[0].changes, 1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM a').get().n, 1);
    db.close();
  }
});

test('hosted writes: Bunny Database permits only the test change, and a host cannot widen it', async () => {
  const id = () => crypto.randomUUID(), site = { tenant: 't', site: 's' }, digest = 'a'.repeat(64);
  const other = { ...site, key: 'k', request: '{"command":"write"}', action: 'sites.write', requesterDigest: digest, ttl: 60000 };
  const change = { ...other, request: '{"command":"test-change"}', action: 'packages.test_change', changeId: 'c', enrollmentRevision: 1, policyRevision: 1 };
  const results = {};
  for (const [name, shipped] of Object.entries(shippedDrivers)) {
    const db = new DatabaseSync(':memory:'), calls = [];
    db.exec(schemaText);
    const driver = shipped(db, calls);
    assert.throws(() => { driver.work = WORK.any; }, TypeError, name);
    const store = managementStore(driver, { storeId: 'store-1', generation: 1 });
    results[name] = [driver.work];
    for (const input of [other, change]) {
      calls.length = 0;
      results[name].push((await store.operations.submit({ claimId: id(), ...input })).kind, calls.length > 0);
    }
    db.close();
  }
  // 'refused' is the answer of the empty database, so the request arrived there.
  assert.deepEqual(results, { D1: [WORK.any, 'refused', true, 'refused', true], Bunny: [WORK.testChange, 'unsupported', false, 'refused', true] });
  assert.equal(gated({ read() {}, atomic() {} }, true).work, undefined, 'a driver that does not say');
});

// The shipped Bunny driver, with work in the store that its limit does not permit.
// The full store has no limit, on the same database. It puts the work there, and
// at the end it takes the same input, so only the limit refused it.
async function otherWorkOnBunny(prepare) {
  const db = new DatabaseSync(':memory:'), calls = [];
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(schemaText);
  try {
    const f = await setup({ driver: shippedDrivers.Bunny(db, calls) });
    assert.equal(f.driver.work, WORK.testChange);
    const full = { ...f, store: f.using({ ...f.driver, work: WORK.any }) };
    const control = await confirmable(f, 'control');
    const { operationId, send, testChangeIs } = await prepare(f, full, control);
    const before = await everything(f), claimId = id();
    calls.length = 0;
    await kind(send(f.store, { claimId }), 'refused');
    assert.equal(calls.length, 1, 'the database gets the request and refuses it');
    const [found] = await rows(f, `SELECT (SELECT count(*) FROM audit WHERE claim_id = ?) AS attempts,
      (SELECT count(*) FROM approvals WHERE operation_id = o.id AND id = ?) AS approvals,
      (SELECT count(*) FROM approvals WHERE operation_id = o.id AND consumed_at IS NOT NULL) AS used_approvals,
      (SELECT count(*) FROM challenges WHERE operation_id = o.id AND used_claim IS NOT NULL) AS used_challenges,
      o.state, o.run_claim FROM operations o WHERE o.id = ?`, claimId, claimId, operationId);
    assert.deepEqual({ ...found }, { attempts: 0, approvals: 0, used_approvals: 0, used_challenges: 0, state: 'queued', run_claim: null });
    assert.equal(await everything(f), before, 'the refusal changed a row');
    // The control: the test change beside it, with the same store.
    if (testChangeIs) await kind(send(f.store, { claimId: id(), operationId: control.operationId }), testChangeIs);
    const run = await kind(f.store.challenges.confirm({ claimId: id(), ...control }), 'won', 'the test change');
    await kind(f.store.operations.finish({ claimId: id(), actor: 'op', ...site, operationId: control.operationId, runClaimId: run.claimId,
      state: 'completed', result: { code: 0, ok: true } }), 'won');
    await kind(send(full.store, { claimId: id() }), 'won', 'the same input with no limit');
  } finally { db.close(); }
}
// Only a passkey starts a test change (N23), so a bearer token cannot approve it.
test('Bunny limit: approve refuses other work that is in the store', () => otherWorkOnBunny(async (f, full) => {
  const operationId = await submitWrite(full);
  return { operationId, testChangeIs: 'refused', send: (store, input) => store.approvals.issue({ ...site, operationId,
    approverDigest: f.lead.digest, configRevision: 'c1', ttl: TTL, ...input }) };
}));
test('Bunny limit: claim refuses other work that is in the store', () => otherWorkOnBunny(async (f, full) => {
  const approval = await approved(full);
  return { operationId: approval.operationId, testChangeIs: 'refused', send: (store, input) => store.operations.claim({ ...approval, ...input }) };
}));
test('Bunny limit: confirm refuses other work that is in the store', () => otherWorkOnBunny(async (f, full, control) => {
  await kind(f.store.grants.add(f.grant('dev', actions.packagesWrite)), 'won');
  const operationId = await submitWrite(full, 'install', { request: '{"command":"install"}', action: actions.packagesWrite,
    changeId: 'install', enrollmentRevision: 1, policyRevision: 1 });
  const challengeDigest = digestOf();
  await kind(f.store.challenges.issue({ claimId: id(), actor: 'host', ...site, purpose: 'confirm', digest: challengeDigest, operationId, ttl: TTL }), 'won');
  // The same person and passkey as the control, with a later count.
  return { operationId, send: (store, input) => store.challenges.confirm({ ...control, operationId, challengeDigest, signCount: 2, ...input }) };
}));

// Each file of the service that has a driver of its own. The local one needs no
// gate. A hosted one is on only through its own constant, with a live result.
const driverFaults = files => {
  const faults = [];
  for (const [path, text] of Object.entries(files)) {
    if (path === 'sqlite.mjs') continue;
    // The gate is made in this file. Its one use there can only close it.
    if (path === 'store-driver.mjs') {
      const code = text.replace(/^\s*\/\/.*$/gm, '');
      const named = code.split('\n').filter(line => /(?<![\w.])gated\b/.test(line));
      // A helper that opens writes needs no "gated". So the exports and each use of "atomic" are fixed.
      const exported = [...code.matchAll(/^export\b\s*(?:async\s+)?(?:const|function|class)?\s*(\w*)/gm)].map(match => match[1]);
      if (named.join('\n') !== 'export function gated(driver, enabled) {\nexport const closed = driver => gated(driver, false);' ||
          exported.join() !== 'WORK,StoreError,checkStatement,sql,NOW,checkRead,gated,closed,failureKind' ||
          code.match(/\batomic\b/g).length !== 2) {
        faults.push(path + ': the gate is used in another way');
      }
      continue;
    }
    // The scan stops mistakes, not intent: a computed name, a dynamic import or an "export" after other
    // text on its line still passes.
    // Under another name, a call of the gate is not counted below.
    const rest = text.replace(/^\s*\/\/.*$/gm, '')
      .replace(/^import\s*\{[^}]*\}\s*from\s*'[^']*';/gm, line => /\bgated\s+as\b/.test(line) ? line : '');
    if (/\bgated\b/.test(rest.replace(/(?<![\w.])gated\(/g, ''))) {
      faults.push(path + ': the gate is used under another name');
      continue;
    }
    // Only a driver file names its ungated driver, in its definition and in its gate.
    const open = text.replace(/^\s*\/\/.*$/gm, '').match(/\bungated(D1|Bunny)Driver\b/g)?.length ?? 0;
    if (open > (path === 'd1-driver.mjs' || path === 'bunny-driver.mjs' ? 2 : 0)) {
      faults.push(path + ': the driver without the gate is used');
      continue;
    }
    const gates = [...text.matchAll(/(?<![\w.])gated\(/g)].length;
    if (!gates && !/(?<![\w.])atomic\s*(?:\(|:|=)/.test(text.replace(/^\s*\/\/.*$/gm, ''))) {
      // Only a driver declares the work that it permits, and only the store reads it.
      if (path !== 'store.mjs' && /\bWORK\b|(?<![\w.])work['"]?\s*:|\.work\b/.test(text)) faults.push(path + ': a limit outside its driver');
      continue;
    }
    const id = { 'd1-driver.mjs': 'D1', 'bunny-driver.mjs': 'BUNNY' }[path];
    if (!id) { faults.push(path + ': no live result'); continue; }
    const constant = id + '_WRITES_ENABLED';
    const wired = new RegExp('^export const \\w+ = (\\w+) => gated\\(ungated\\w+Driver\\(\\1\\), ' + constant + '\\);$', 'm').test(text);
    if (gates !== 1 || !wired) faults.push(path + ': the gate does not use its constant');
    const [, comment, value] = new RegExp('((?:^//.*\\n)+)^export const ' + constant + ' = (\\w+);$', 'm').exec(text) ?? [];
    if (value !== 'false' && !(value === 'true' && /^\/\/ https:\/\/github\.com\/skyphusion-labs\/pagefeather\/(?:pull|issues)\/\d+#issuecomment-\d+$/m.test(comment))) {
      faults.push(path + ': writes are on with no live result');
    }
  }
  return faults;
};
test('hosted writes: a driver with no live result cannot be on', () => {
  const directory = new URL('./', import.meta.url);
  const files = Object.fromEntries(readdirSync(directory, { recursive: true })
    .filter(path => path.endsWith('.mjs') && !/(^|\/)(race|bundle|fixtures|node_modules)\/|_test\.mjs$|^(store|state-move)-contract\.mjs$/.test(path))
    .map(path => [path, readFileSync(new URL(path, directory), 'utf8')]));
  assert.ok(files['d1-driver.mjs'] && files['bunny-driver.mjs'] && files['hosts/bunny.mjs']);
  assert.deepEqual(driverFaults(files), []);
  // The controls: each of these must be found.
  const d1 = files['d1-driver.mjs'], third = d1.replaceAll('D1', 'Third');
  const gate = files['store-driver.mjs'];
  for (const text of [gate + 'export const opened = driver => gated(driver, true);\n', gate + 'export const other = gated;\n',
    gate.replace('gated(driver, false)', 'gated(driver, true)'),
    gate + 'export const opened = driver => ({ ...driver });\n',
    gate + 'export function opened(driver) { return { write: list => driver.atomic(list) }; }\n',
    gate + 'const opened = driver => driver;\nexport { opened };\n']) {
    assert.deepEqual(driverFaults({ 'store-driver.mjs': text }), ['store-driver.mjs: the gate is used in another way']);
  }
  for (const [path, text, fault] of [
    ['third-driver.mjs', third, 'no live result'],
    ['hosts/third.mjs', 'export const third = db => ({ read: db.read, atomic: list => db.batch(list) });', 'no live result'],
    ['hosts/third.mjs', "export const third = db => gated(db, true);", 'no live result'],
    ['hosts/third.mjs', "import { gated as g } from '../store-driver.mjs';\nexport const third = db => g(db, true);", 'the gate is used under another name'],
    ['hosts/third.mjs', "import * as seam from '../store-driver.mjs';\nexport const third = db => seam.gated(db, true);", 'the gate is used under another name'],
    ['hosts/third.mjs', "export { gated as g } from '../store-driver.mjs';", 'the gate is used under another name'],
    ['hosts/third.mjs', "import { ungatedD1Driver } from '../d1-driver.mjs';\nexport const third = ungatedD1Driver;", 'the driver without the gate is used'],
    ['hosts/third.mjs', "import { ungatedBunnyDriver as u } from '../bunny-driver.mjs';\nexport const third = u;", 'the driver without the gate is used'],
    ['d1-driver.mjs', d1 + 'export const opened = ungatedD1Driver;\n', 'the driver without the gate is used'],
    ['hosts/third.mjs', "export const wide = driver => ({ ...driver, work: 'any' });", 'a limit outside its driver'],
    ['d1-driver.mjs', d1.replace(/^\/\/ https:.*\n/m, ''), 'writes are on with no live result'],
    ['d1-driver.mjs', d1.replace(', D1_WRITES_ENABLED)', ', true)'), 'the gate does not use its constant'],
    ['d1-driver.mjs', d1.replace('gated(ungatedD1Driver(binding), D1_WRITES_ENABLED)', 'ungatedD1Driver(binding)'), 'the gate does not use its constant'],
  ]) assert.deepEqual(driverFaults({ [path]: text }), [path + ': ' + fault]);
  assert.deepEqual(driverFaults({ 'd1-driver.mjs': d1.replace('D1_WRITES_ENABLED = true', 'D1_WRITES_ENABLED = false') }), [], 'control: off needs no result');
});

// The whole contract through each hosted driver and its gate, so checkRead sees
// each read that the store sends.
for (const [name, make] of Object.entries(adapters)) {
  for (const [title, run] of Object.entries(contractCases)) {
    test('contract on ' + name + ': ' + title, async () => {
      const db = new DatabaseSync(':memory:');
      db.exec('PRAGMA foreign_keys = ON');
      db.exec(schemaText);
      const driver = gated(make(db), true);
      try { await run({ driver, reopen: () => driver, close() {} }, managementStore); } finally { db.close(); }
    });
  }
}

const WRITES = ['INSERT INTO a VALUES (1)', 'INSERT INTO a VALUES (1) RETURNING id', 'WITH x AS (SELECT 1) INSERT INTO a SELECT * FROM x', 'SELECT 1; DELETE FROM a',
  '/* SELECT */ INSERT INTO a VALUES (1)', "SELECT 1 /* ' */; DELETE FROM a; -- '", "SELECT 1 -- '\n; DELETE FROM a; -- '", 'SELECT [\']; DELETE FROM a; --\']',
  'UPDATE a SET id = 2', 'DELETE FROM a', 'REPLACE INTO a VALUES (1)', 'WITH x AS (SELECT 1) REPLACE  INTO a SELECT * FROM x', 'DROP TABLE a', 'PRAGMA user_version = 7', 'PRAGMA table_info = 1', 'VACUUM', '',
  // SQLite reads each of these as one parameter name up to the ), with the quote mark in it.
  ...['$', '@', '#', ':'].flatMap(mark => ["'", '"'].map(quote => `WITH x AS (SELECT ${mark}a(${quote})) DELETE FROM a WHERE ${mark}a(${quote}) IS NULL`))];
test('a hosted read refuses each statement that is not a read, before any request', async () => {
  for (const [name, shipped] of Object.entries(shippedDrivers)) {
    const db = new DatabaseSync(':memory:'), calls = [];
    db.exec('CREATE TABLE a (id INTEGER); INSERT INTO a VALUES (5)');
    const driver = shipped(db, calls);
    for (const sql of WRITES) assert.equal(await kindOf(driver.read(s(sql))), 'unavailable', name + ': ' + sql);
    assert.equal(calls.length, 0, name + ' sent a request');
    // The controls: reads that hold one of these words in a text or in a name.
    for (const sql of ["SELECT replace('DELETE; --', 'x', 'y') AS updated, id FROM a", '  with x AS (SELECT id FROM a) SELECT id FROM x', 'PRAGMA table_info(a)']) {
      assert.equal((await driver.read(s(sql))).rows.length, 1, name + ': ' + sql);
    }
    assert.deepEqual(db.prepare('SELECT id FROM a').all().map(row => row.id), [5]);
    db.close();
  }
  assert.throws(() => checkRead(s('DELETE FROM a')), StoreError);
  // A name in brackets is left out, and one with a bracket in it is refused.
  checkRead(s('SELECT [a b] FROM t'));
  assert.throws(() => checkRead(s('SELECT [a[b] FROM t')), StoreError);
  // Many open brackets and no close. A pattern that looks to the end from each one takes many seconds here.
  const started = performance.now();
  assert.throws(() => checkRead(s('SELECT ' + '['.repeat(1_000_000))), StoreError);
  assert.ok(performance.now() - started < 2000);
});

test('D1 driver: a read whose reply shows a write is an error', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE a (id INTEGER)');
  const driver = adapters.D1(db);
  for (const sql of ['INSERT INTO a VALUES (1)', 'INSERT INTO a VALUES (1) RETURNING id']) assert.equal(await kindOf(driver.read(s(sql))), 'unknown', sql);
  // D1 has no read-only call, so this check comes after the change.
  assert.deepEqual((await driver.read(s('SELECT count(*) AS n FROM a'))).rows, [{ n: 2 }]);
  db.close();
  const replies = meta => ungatedD1Driver({ prepare: () => ({ bind: () => ({ all: async () => ({ success: true, results: [], meta }) }) }) });
  for (const [meta, kind] of [[{ changed_db: false, rows_written: 0, changes: 0 }, undefined], [{ changed_db: true, rows_written: 0, changes: 0 }, 'unknown'],
    [{ changed_db: false, rows_written: 1, changes: 0 }, 'unknown'], [{ changes: 0 }, 'unknown']]) assert.equal(await kindOf(replies(meta).read(s('SELECT 1'))), kind);
});

test('Bunny driver: a read that writes is rolled back', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE a (id INTEGER)');
  await adapters.Bunny(db).read(s('INSERT INTO a VALUES (1) RETURNING id'));
  assert.equal(db.prepare('SELECT count(*) AS n FROM a').get().n, 0);
  db.close();
});

test('Bunny driver: the token goes only to a database address of the exact form', () => {
  const good = 'https://test.lite.bunnydb.net/v2/pipeline';
  assert.ok(ungatedBunnyDriver({ endpoint: good, token: 't' }));
  for (const endpoint of ['https://test.lite.bunnydb.net:8443/v2/pipeline', 'https://user@test.lite.bunnydb.net/v2/pipeline', 'https://:word@test.lite.bunnydb.net/v2/pipeline',
    'https://test.lite.bunnydb.net/v2/other', 'https://test.lite.bunnydb.net/', good + '#x', 'https://test.lite.bunnydb.net./v2/pipeline',
    'https://a.b.lite.bunnydb.net/v2/pipeline', 'https://test.lite.bunnydb.net.example.com/v2/pipeline']) {
    assert.throws(() => ungatedBunnyDriver({ endpoint, token: 't' }), /Invalid Bunny/, endpoint);
  }
  for (const token of ['', undefined]) assert.throws(() => ungatedBunnyDriver({ endpoint: good, token }), /Invalid Bunny/);
});

test('the test Worker answers only with its key and before its end time', async () => {
  const calls = [], db = new DatabaseSync(':memory:');
  const ask = async (env, header, body = '{"op":"info"}') => {
    const reply = await testWorker.fetch(new Request('https://w.example/', { method: 'POST', body,
      headers: header ? { authorization: header } : {} }), { DB: fakeD1(db, calls), ...env });
    assert.equal(reply.headers.get(MARK), '1', 'a reply of the Worker has no mark');
    return reply.status;
  };
  const later = String(Date.now() + 60000);
  for (const [env, header] of [[{ RACE_KEY: 'k', RACE_END: later }], [{ RACE_KEY: 'k', RACE_END: later }, 'Bearer wrong'], [{ RACE_END: later }, 'Bearer undefined'],
    [{ RACE_KEY: '', RACE_END: later }, 'Bearer '], [{ RACE_KEY: 'k', RACE_END: String(Date.now() - 1) }, 'Bearer k'], [{ RACE_KEY: 'k' }, 'Bearer k'],
    [{ RACE_KEY: 'k', RACE_END: 'soon' }, 'Bearer k']]) assert.equal(await ask(env, header), 403, JSON.stringify([env, header]));
  assert.equal(calls.length, 0, 'a refused request reached the database');
  assert.equal(await ask({ RACE_KEY: 'k', RACE_END: later }, 'Bearer k'), 200);
  assert.equal(calls.length, 1);
  // A failure in the database is a marked reply too.
  assert.equal(await ask({ RACE_KEY: 'k', RACE_END: later }, 'Bearer k', '{"op":"read","body":{"sql":"SELECT * FROM none","params":[]}}'), 200);
  assert.ok(WORKER_LIFE <= 7200000);
  db.close();
});

// The ungated drivers and the race files are for this test only, and no
// workflow holds a hosted credential (N28).
const mayUse = path => /^management\/(race\/[^/]+|race_test|d1-driver|bunny-driver)(\.mjs)?$/.test(path);
// One more file may use the ungated drivers, and only this one: the simulated providers of the tests.
// Nothing shipped imports it (install_test.mjs).
const simulator = 'management/fixtures/fake-providers.mjs';
const wrongUses = files => Object.entries(files).filter(([path, text]) =>
  !mayUse(path) && (path !== simulator && /\bungated(D1|Bunny)Driver\b/.test(text) || /(\bfrom|\bimport)\s*\(?\s*['"`][^'"`\n]*\brace\/[^'"`\n]*\.mjs['"`]/.test(text)) ||
  path.startsWith('.github/workflows/') && /\bRACE_[A-Z]/.test(text)).map(([path]) => path);
test('only the race test uses the ungated drivers, and no workflow holds a race key', () => {
  const root = new URL('../', import.meta.url), management = new URL('./', import.meta.url);
  // The mutation test copies only this directory. In the repository, read all files.
  const whole = existsSync(new URL('.github/workflows/', root));
  const paths = whole ? execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 }).split('\0')
    : readdirSync(management, { recursive: true }).map(path => 'management/' + path);
  const files = Object.fromEntries(paths.filter(path => (/\.([cm]?[jt]sx?|sh|html)$/.test(path) || path.startsWith('.github/workflows/')))
    .map(path => [path, path.startsWith('management/') ? new URL(path.slice(11), management) : new URL(path, root)]).filter(([, url]) => existsSync(url))
    .map(([path, url]) => [path, readFileSync(url, 'utf8')]));
  assert.ok(files['management/store.mjs'] && files['management/race/race.mjs']);
  if (whole) assert.ok(files['.github/workflows/ci.yml']);
  assert.deepEqual(wrongUses(files), []);
  // The controls: each of these must be found.
  const bad = { 'management/fixtures/other.mjs': "import { ungatedBunnyDriver } from '../bunny-driver.mjs'",
    'management/install/store-ops.mjs': "import { ungatedD1Driver } from '../d1-driver.mjs'", 'management/worker.mjs': "import { ungatedD1Driver as d } from './d1-driver.mjs'", 'management/a.mjs': "import x from './race/call.mjs'",
    'management/b.mjs': 'await import("../management/race/cli.mjs")', '.github/workflows/x.yml': 'env:\n  RACE_BUNNY_API_KEY: ${{ secrets.X }}' };
  assert.deepEqual(wrongUses({ ...bad, 'management/ok.mjs': "import { d1Driver } from './d1-driver.mjs'", '.github/workflows/ok.yml': 'PF_TRACE_PHP_RUNS: 1' }), Object.keys(bad));
});

test('the judge of two copies allows one effect and one winner', () => {
  const pair = (first, second, stored = 1) => ({ stored, replies: [first, second].map((kind, i) => ({ value: { kind }, start: i, end: 5 })) });
  const faults = (after, ...rounds) => judgeCopies(rounds, after).faults.map(text => text.replace(/^round \d+: /, ''));
  assert.deepEqual(judgeCopies([pair('won', 'unknown'), pair('unavailable', 'won'), pair('unknown', 'won')], false),
    { rounds: 3, contested: 3, secondCopy: { unknown: 2, unavailable: 1 }, faults: [] });
  assert.deepEqual(judgeCopies([pair('won', 'unknown')], true), { rounds: 1, contested: 1, secondCopy: { unknown: 1, unavailable: 0 }, faults: [] });
  assert.deepEqual(faults(false, pair('won', 'won')), ['both copies were told that they won']);
  assert.deepEqual(faults(false, pair('won', 'unknown', 2), pair('won', 'unknown', 0)), ['the change is stored 2 times', 'the change is stored 0 times']);
  assert.deepEqual(faults(false, pair('won', 'refused')), ['a copy got refused']);
  assert.deepEqual(faults(true, pair('won', 'unavailable')), ['the second copy got unavailable']);
  assert.deepEqual(faults(false, pair('unavailable', 'unavailable')), ['a change is stored, but no copy got won or unknown']);
  assert.deepEqual(faults(true, pair('unavailable', 'unknown')), ['the first copy got unavailable']);
  // The controls: a lost reply is not a fault.
  assert.deepEqual(faults(false, pair('unknown', 'unavailable'), pair('unknown', 'unknown')), []);
  assert.deepEqual(faults(true, pair('unknown', 'unknown')), []);
});

test('two store calls with one claim ID send the same statements', async () => {
  const sent = [];
  const store = managementStore({ work: WORK.any, read: async () => ({ rows: [], changes: 0 }), async atomic(list) {
    sent.push(JSON.stringify(list)); return list.map(() => ({ rows: [], changes: 1 }));
  } }, { storeId: 'race', generation: 1 });
  const claimId = crypto.randomUUID(), site = { tenant: 't', site: 's' };
  for (const send of [id => store.operations.claim({ claimId: id, ...site, operationId: claimId, approvalId: claimId, configRevision: 'c1' }),
    id => store.grants.add({ claimId: id, actor: 'race', ...site, principal: 'dev', action: 'sites.read' })]) {
    sent.length = 0;
    await send(claimId); await send(claimId); await send(crypto.randomUUID());
    assert.equal(sent[0], sent[1]);
    assert.notEqual(sent[1], sent[2], 'control');
  }
});

test('each hosted call has a time limit, also a read', async () => {
  const never = () => new Promise(() => {});
  // Without a limit in the driver, this test must fail and not wait for ever.
  const limited = async call => {
    let timer;
    const end = new Promise(done => { timer = setTimeout(done, 3000, 'no time limit'); });
    try { return await Promise.race([kindOf(call), end]); } finally { clearTimeout(timer); }
  };
  const d1 = ungatedD1Driver({ prepare: () => ({ bind: () => ({ all: never }) }), batch: never }, 20);
  assert.equal(await limited(d1.atomic([s('SELECT 1')])), 'unknown');
  assert.equal(await limited(d1.read(s('SELECT 1'))), 'unavailable');
  // The server sends the start of a reply and never the end.
  const server = createServer((request, response) => { response.writeHead(200); response.write('{'); });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const local = 'http://127.0.0.1:' + server.address().port;
  try {
    const pipeline = ungatedBunnyDriver({ ...config, timeout: 50, fetcher: (url, options) => fetch(local, options) });
    assert.equal(await limited(pipeline.atomic([s('SELECT 1')])), 'unknown');
    assert.equal(await limited(pipeline.read(s('SELECT 1'))), 'unavailable');
  } finally { server.closeAllConnections?.(); await new Promise(done => server.close(done)); }
});

test('the control is red only for the two faults of the broken store', () => {
  const two = 'claim 1: 2 claims are stored', late = 'revocation 1: a claim is stored after the revocation';
  assert.equal(controlVerdict([two], [late]), 'red, as expected');
  for (const [claims, revoked] of [[['claim 1: no claim is stored'], [late]], [[], [late]], [[two], []], [[two], ['revocation 1: no claim is stored']]]) {
    assert.equal(controlVerdict(claims, revoked), 'NOT RED');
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
  assert.equal(failureKind('D1_ERROR: UNIQUE constraint failed: audit.claim_id'), 'unavailable');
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
    [steps([done, null, null, done], [null, { message: 'UNIQUE constraint failed: audit.claim_id' }, null, null]), 'unavailable'],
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
  assert.equal(Object.keys(report.cases).length, 12);
  assert.equal(report.processes, 8);
  assert.equal(report.control.verdict, 'red, as expected');
  assert.ok(report.control.claims.storedClaims > report.control.claims.rounds);
  assert.ok(report.usage.written > 0 && report.usage.written < 20000);
});

const movePart = async (adapt, plan) => {
  const { target, close } = localSqlite();
  try { return await runMove(target, { adapt, waveWait: 20, plan: { clients: 2, pauses: 0, controlPauses: 1, ...plan } }); } finally { await close(); }
};

test('move test: local SQLite passes and the store without the writer row is red', async () => {
  const lines = [];
  const report = await localMoveCheck(line => lines.push(line));
  assert.ok(['pass', 'not valid'].includes(report.verdict), lines.join('\n'));
  assert.ok(Object.values(report.cases).every(c => c.verdict !== 'fail'), lines.join('\n'));
  assert.equal(Object.keys(report.cases).length, LIVE_CASES.length + 2);
  assert.ok(lines.includes('work limit: ' + JSON.stringify(report.work)));
  assert.equal(report.processes, 8);
  assert.equal(report.control.verdict, 'red, as expected');
  assert.ok(report.control.writesAfterThePause > 0 && report.usage.written < 20000);
  assert.deepEqual([report.control.redKinds, report.control.notRed], [30, []]);
});

test('move test: a provider on which the old writer can write fails, and a control that is not red fails', async () => {
  const bad = await movePart(withoutWriterRow);
  const { verdict, faults } = bad.cases['after the move no kind of write from the old writer changes a store'];
  assert.deepEqual([verdict, faults.length], ['fail', 1]);
  assert.match(faults[0], /tenant\.add 'won' !== 'refused'/);
  assert.equal(bad.verdict, 'fail');
  // This driver repairs one kind of write of the control. So only 29 kinds are red.
  const green = await movePart(driver => ({ ...driver, atomic: list => driver.atomic(list.map(({ sql, params }) =>
    ({ sql: list[0].params.includes('passkey.disable') ? sql.replaceAll(' OR 1 = 1)', ')') : sql, params }))) }));
  assert.ok(green.control.writesAfterThePause > 0);
  assert.deepEqual([green.control.redKinds, green.control.notRed], [29, ['passkey.disable']]);
  assert.deepEqual([green.control.verdict, green.verdict], ['NOT RED', 'fail']);
  assert.ok(Object.values(green.cases).every(c => c.verdict === 'pass'));
  const none = await movePart(driver => ({ ...driver, work: 'test-change' }), { controlPauses: 0 });
  assert.deepEqual([none.work.declared, none.work.used], ['test-change', 'any'], 'the result does not show the lifted limit');
  assert.match(none.work.liftedFor, /each store method/);
  assert.deepEqual([none.control.verdict, none.verdict, none.control.redKinds], ['NOT RED', 'fail', 30]);
});

test('move test: a pause that no write meets is not valid, and the row limit stops the run', async () => {
  const slow = await movePart(driver => ({ ...driver, async atomic(list) {
    if (list.some(({ params }) => params.includes('writer.paused'))) await new Promise(done => setTimeout(done, 400));
    return driver.atomic(list);
  } }), { pauses: 2 });
  assert.deepEqual([slow.cases['a pause while clients write'].verdict, slow.verdict], ['not valid', 'not valid']);
  const { target, close } = localSqlite();
  try { assert.deepEqual(await runMove(target, { maxRows: 100 }).then(r => [r.verdict, r.usage.written]), ['stopped', 0]); } finally { await close(); }
});

test('move test: a case with a lost reply runs again, and a case with no reply stops the run', async () => {
  let lost = 1;
  const adapt = driver => ({ ...driver, async atomic(list) {
    if (lost > 0 && list.some(({ params }) => params.includes('store.restore'))) { lost--; throw new StoreError('unknown', { cause: new NoReply('HTTP 503') }); }
    return driver.atomic(list);
  } });
  const once = await movePart(adapt);
  assert.deepEqual([once.verdict, once.cases[LIVE_CASES[0][1]].triedAgain, once.noReplies.count], ['pass', 1, 1]);
  // The same for the control. The lost write is stored.
  let drop = true;
  const control = await movePart(driver => ({ ...driver, async atomic(list) {
    const value = await driver.atomic(list);
    if (drop && list[0].sql.includes(' OR 1 = 1)') && list[0].params.includes('grant.add') && list[0].params.includes('operator:op')) {
      drop = false;
      throw new StoreError('unknown', { cause: new NoReply('HTTP 503') });
    }
    return value;
  } }));
  assert.deepEqual([drop, control.verdict, control.control.triedAgain, control.control.redKinds], [false, 'pass', 1, 30]);
  lost = Infinity;
  const never = await movePart(adapt);
  assert.deepEqual([never.verdict, never.stopped, never.cause.what, never.control], ['stopped', 'A case got no reply', 'HTTP 503', null]);
});

// Rehearse with a local server that refuses each request, so no part can pass.
// starts is the number of servers that this command started. A server that nobody
// closes stops by itself, so a fault does not leave a process behind.
function rehearseRefused(...args) {
  const dir = mkdtempSync(join(tmpdir(), 'pf-race-test-')), sqld = join(dir, 'sqld'), list = join(dir, 'starts');
  const flags = globalThis.Deno ? ['run', '-A', '--quiet'] : [];
  writeFileSync(join(dir, 'server.mjs'), `import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
import process from 'node:process';
const port = process.argv[process.argv.indexOf('--http-listen-addr') + 1].split(':')[1];
appendFileSync(${JSON.stringify(list)}, 'start\\n');
setTimeout(() => process.exit(), 20000);
console.log('too old '.repeat(2000) + 'interval ' + process.env.SQLD_CHECKPOINT_INTERVAL_S);
createServer((q, r) => { r.statusCode = q.url === '/health' ? 200 : 401; r.end(); }).listen(port, '127.0.0.1');
`);
  writeFileSync(sqld, `#!/bin/sh\nexec "${process.execPath}" ${flags.join(' ')} "${join(dir, 'server.mjs')}" "$@"\n`, { mode: 0o700 });
  try {
    const result = spawnSync(process.execPath, [...flags, fileURLToPath(new URL('./race/cli.mjs', import.meta.url)), 'rehearse', 'bunny', '--sqld', sqld, ...args],
      { encoding: 'utf8', timeout: 30000 });
    return { ...result, starts: readFileSync(list, 'utf8').split('\n').length - 1 };
  } finally { rmSync(dir, { recursive: true }); }
}

test('the local libSQL server does no automatic checkpoint, and a run that does not pass shows the end of its log', () => {
  const { status, stdout, starts } = rehearseRefused();
  assert.equal(status, 1, stdout);
  assert.equal(starts, 2, 'one server for the race and one for the contract');
  const ends = stdout.split('the end of the server log:\n').slice(1);
  assert.equal(ends.length, 2, 'the race and the contract each show their server log');
  for (const end of ends) {
    assert.match(end, /^[^\n]*interval 3600\n/);
    assert.ok(end.split('\n')[0].length < 8001, 'the log has a limit');
  }
  assert.match(stdout, /not a live result\. The local libSQL server ran with SQLD_CHECKPOINT_INTERVAL_S=3600, so it did no automatic checkpoint/);
});

// The passkey test has no contract. A server that nothing closes keeps the command open (#3959).
test('a rehearsal with no contract starts one server and stops after its result', () => {
  const { status, stdout, starts } = rehearseRefused('--test', 'passkeys');
  assert.match(stdout, /^offline /m);
  assert.deepEqual({ status, starts }, { status: 1, starts: 1 });
});

test('move test: the judge reads the stored rows', () => {
  const row = (event, claim_id) => ({ event, claim_id });
  const paused = row('writer.paused', 'p'), active = row('writer.active', 'a');
  const faults = (rows, replies = [], stale) => judgePauses(rows, replies, stale).faults;
  assert.deepEqual(faults([row('grant.add', '1'), paused, active, row('grant.add', '2')], [{ claimId: '1', kind: 'won' }, { claimId: '3', kind: 'refused' }]), []);
  assert.deepEqual(faults([paused, row('grant.add', '1')]), ['a write is stored after the pause']);
  assert.deepEqual(faults([row('writer.moved', 'm'), row('grant.add', '1')]), ['a write is stored after the pause']);
  assert.deepEqual(faults([row('grant.add', '1')], [], new Set(['1'])), ['a write of generation 1 is stored']);
  assert.deepEqual(faults([], [{ claimId: '1', kind: 'won' }]), ['a client won with no stored write']);
  assert.deepEqual(faults([row('grant.add', '1')], [{ claimId: '1', kind: 'refused' }]), ['a refused write is stored']);
});

test('move test: the command knows only its tests', async () => {
  for (const name of ['other', 'constructor']) await assert.rejects(main(['check', '--test', name]), /--test race, --test move, --test passkeys or --test operator/);
});

const flowPart = async (adapt, options) => {
  const { target, close } = localSqlite();
  try { return await runFlow(target, { adapt, maxRows: Infinity, ...options }); } finally { await close(); }
};
const testChangeOnly = driver => ({ ...driver, work: WORK.testChange });

test('passkey test: local SQLite passes, and a store without one rule is red', async () => {
  const lines = [];
  const report = await localFlowCheck(line => lines.push(line));
  assert.equal(report.verdict, 'pass', lines.join('\n'));
  assert.deepEqual(Object.keys(report.cases), Object.keys(passkeyCases));
  assert.deepEqual([report.passed, report.failed], [Object.keys(passkeyCases).length, 0]);
  assert.deepEqual([report.control.red, report.control.notRed], [DEFECTS.map(([rule]) => rule), []]);
  assert.deepEqual([report.work, report.tablesNotRead], [{ declared: 'any', liftedFor: [] }, []]);
  assert.ok(Object.values(report.cases).every(c => c.requests > 0 && c.written > 0 && !c.limitLifted));
});

test('race: only the claim runs without the limit of the driver', async () => {
  // A connection keeps the limit that its driver declares.
  for (const [target, work] of [[{ kind: 'bunny', endpoint: 'https://01ABC-made.lite.bunnydb.net/v2/pipeline', token: 't' }, WORK.testChange], [{ kind: 'sqlite', path: ':memory:' }, WORK.any]]) {
    const connection = connect(target);
    assert.equal(connection.driver.work, work, target.kind);
    connection.close();
  }
  // The statements show the limit that the store used.
  const identity = { storeId: 'store-1', generation: 1 };
  const sent = async (work, call) => {
    const list = [];
    await call({ work, read: async s => { list.push(s); return { rows: [], changes: 0 }; }, atomic: async all => { list.push(...all); throw new StoreError('unknown'); } }).catch(() => {});
    assert.ok(list.length, 'the store sent nothing');
    return JSON.stringify(list);
  };
  const same = { claimId: id(), tenant: 't', site: 's', operationId: id() };
  for (const [method, input, lifted] of [
    ['operations.claim', { ...same, approvalId: id(), configRevision: 'c1' }, true],
    ['challenges.confirm', { ...same, challengeDigest: 'a'.repeat(64), credentialId: 'cred', signCount: 1, backupState: false }, false]]) {
    const [group, name] = method.split('.'), direct = driver => managementStore(driver, identity)[group][name](input);
    const race = await sent(WORK.testChange, driver => callStore(driver, { method, input, identity }));
    const limited = await sent(WORK.testChange, direct), open = await sent(WORK.any, direct);
    assert.notEqual(limited, open, 'control: the limit is in the statements of ' + method);
    assert.equal(race, lifted ? open : limited, method);
  }
});

test('passkey test: only the named cases run without the limit of the driver', async () => {
  const report = await flowPart(testChangeOnly);
  assert.equal(report.verdict, 'pass', JSON.stringify(report.cases));
  assert.deepEqual(report.work, { declared: WORK.testChange, liftedFor: liftedCases });
  assert.deepEqual(Object.keys(report.cases), [...Object.keys(passkeyCases), ...Object.keys(limitCases)]);
  assert.deepEqual(Object.keys(report.cases).filter(name => report.cases[name].limitLifted).sort(), [...liftedCases].sort());
  // The list is exact: with the limit, each case on it fails and each other case passes.
  const failed = [];
  for (const [name, run] of Object.entries(passkeyCases)) {
    const db = new DatabaseSync(':memory:'), driver = testChangeOnly(sqliteDriver(db));
    await migrateStore(driver, schemaText);
    try { await run({ driver, reopen: async () => driver }); } catch { failed.push(name); }
    db.close();
  }
  assert.deepEqual(failed.sort(), [...liftedCases].sort());
  // Its control: without a limit, the case that needs the refusal fails.
  const db = new DatabaseSync(':memory:'), driver = sqliteDriver(db);
  await migrateStore(driver, schemaText);
  for (const run of Object.values(limitCases)) await assert.rejects(run({ driver, reopen: async () => driver }), /unsupported/);
  db.close();
});

test('passkey test: a broken provider fails, and a control that is not red fails', async () => {
  const bad = await flowPart(driver => ({ ...driver, atomic: list => driver.atomic(list.map(({ sql, params }) =>
    ({ sql: sql.replaceAll(' AND k.enabled = 1', ''), params }))) }));
  assert.equal(bad.cases['a passkey, grant or policy that ends before the last write stops the work'].verdict, 'fail');
  assert.deepEqual([bad.verdict, bad.control.verdict], ['fail', 'red, as expected']);
  // This driver puts one rule back, so its defect does not show.
  const green = await flowPart(driver => ({ ...driver, atomic: list => driver.atomic(list.map(({ sql, params }) =>
    ({ sql: sql.replaceAll('p.site = o.site)', 'p.site = o.site AND p.self_confirm = 1)'), params }))) }));
  assert.equal(green.failed, 0);
  assert.deepEqual([green.control.verdict, green.control.notRed, green.verdict], ['NOT RED', ['the policy decides if one person confirms'], 'fail']);
});

test('passkey test: a lost reply starts the case again, and the row limit stops the run', async () => {
  let lost = 1;
  const adapt = driver => ({ ...driver, async atomic(list) {
    if (lost > 0 && list.some(({ params }) => params.includes('passkey.accept'))) { lost--; throw new StoreError('unknown', { cause: new NoReply('HTTP 503') }); }
    return driver.atomic(list);
  } });
  const once = await flowPart(adapt);
  assert.deepEqual([once.verdict, once.cases[Object.keys(passkeyCases)[0]].triedAgain, once.noReplies.count], ['pass', 1, 1]);
  lost = Infinity;
  const never = await flowPart(adapt);
  assert.deepEqual([never.verdict, never.stopped, never.cause.what, never.control], ['stopped', 'A case got no reply', 'HTTP 503', null]);
  const full = await flowPart(undefined, { maxRows: 100 });
  assert.deepEqual([full.verdict, full.usage.written], ['stopped', 0]);
});

// The store turns a failure into 'unknown'. The result must still name its cause, under its case. The verdict stays red.
const failing = (match, times = 1) => driver => ({ ...driver, async atomic(list) {
  if (times > 0 && list.some(({ sql, params }) => match(sql, params))) {
    times--;
    throw new StoreError('unknown', { cause: new Error('Status 418 at https://a.example/x') });
  }
  return driver.atomic(list);
} });
const named = ({ count, list }) => [count, list.map(row => [row.lost, /Status 418 at <address>/.test(row.cause), row.sinceStart >= 0])];
const hiddenCause = [1, [[false, true, true]]], noFailure = { count: 0, list: [] };

test('passkey test: a failed case names the failure that the store hides', async () => {
  const report = await flowPart(failing((sql, params) => params.includes('passkey.accept')));
  const [first, second] = Object.values(report.cases);
  assert.deepEqual([first.verdict, first.triedAgain, report.verdict, report.failed], ['fail', 0, 'fail', 1]);
  assert.match(first.faults[0], /unknown/);
  assert.deepEqual([named(first.failures), second.failures, report.noReplies.count], [hiddenCause, noFailure, 0]);
  assert.equal(report.control.verdict, 'red, as expected');
});

test('move test: a failed case names the failure that the store hides', async () => {
  const report = await movePart(failing((sql, params) => params.includes('store.restore')));
  const [first, second] = Object.values(report.cases);
  assert.deepEqual([first.verdict, first.triedAgain, report.verdict], ['fail', 0, 'fail']);
  assert.deepEqual([named(first.failures), second.failures, report.noReplies.count], [hiddenCause, noFailure, 0]);
});

test('race: a failed case and a run that stopped name the failure that the store hides', async () => {
  const whole = (await raceWith(failing(sql => /CREATE TRIGGER fail_run/.test(sql)))).report;
  const { verdict, failures } = whole.cases['a later statement that fails leaves nothing behind'];
  assert.deepEqual([verdict, whole.verdict, named(failures)], ['fail', 'stopped', hiddenCause]);
  // The first revocation of this process. The clients do not use this driver.
  const { report } = await raceWith(failing((sql, params) => params.includes('token.revoke')));
  assert.deepEqual([report.verdict, report.cause.what, named(report.cause.failures)], ['stopped', 'A change of authority was not stored', hiddenCause]);
});

// The real test Worker on SQLite, behind a network that can answer for it. network(body) gives a reply, or null
// if the request reaches the Worker.
async function behindNetwork(network, run) {
  const db = new DatabaseSync(':memory:'), env = { RACE_KEY: 'k', RACE_END: String(Date.now() + 600000), DB: fakeD1(db) };
  const real = globalThis.fetch, seen = { requests: 0 };
  globalThis.fetch = async (url, init) => {
    seen.requests++;
    return network(String(init.body), seen.requests) ?? testWorker.fetch(new Request(url, init), env);
  };
  try { return { report: await run({ kind: 'worker', url: 'https://w.example/', key: 'k' }), seen }; }
  finally { globalThis.fetch = real; db.close(); }
}
const notFound = marked => new Response('not found', { status: 404, headers: marked ? { [MARK]: '1' } : {} });
// Each run gets a clock that does not wait. It writes down each wait in milliseconds.
const onFlow = waits => target => runFlow(target, { maxRows: Infinity, pause: async ms => { waits.push(ms); } });
const onMove = waits => target => runMove(target, { pause: async ms => { waits.push(ms); } });
const onRace = waits => target => runRace(target, { plan: TINY, againWait: 1, pause: async ms => { waits.push(ms); } });

test('a new address: only a 404 without the mark of the Worker is a lost reply', async () => {
  for (const [status, marked, lost] of [[404, false, true], [404, true, false], [403, false, false], [403, true, false], [429, false, false]]) {
    await behindNetwork(() => new Response('', { status, headers: marked ? { [MARK]: '1' } : {} }), async target => {
      const error = await connect(target).driver.atomic([s('SELECT 1')]).then(() => null, e => e);
      assert.deepEqual([error.kind, !!lostBy(error)], ['unknown', lost], status + ' ' + marked);
      assert.match(reason(error), new RegExp(status + (marked ? '$' : ', not from the test Worker$')));
    });
  }
});

test('a new address: a 404 without the mark starts the case again, and the result shows it', async () => {
  let sent = 0;
  const waits = [];
  const { report } = await behindNetwork(body => body.includes('passkey.accept') && !sent++ ? notFound(false) : null, onFlow(waits));
  assert.deepEqual(waits, [10000]);
  const [first] = Object.values(report.cases);
  assert.deepEqual([report.verdict, report.failed, first.verdict, first.triedAgain, report.noReplies.count], ['pass', 0, 'pass', 1, 1]);
  assert.deepEqual(first.failures.list.map(row => [row.lost, row.cause]), [[true, 'HTTP 404, not from the test Worker']]);
});

test('a new address: a 404 with the mark is an answer and fails the case', async () => {
  let sent = 0;
  const waits = [];
  const { report } = await behindNetwork(body => body.includes('passkey.accept') && !sent++ ? notFound(true) : null, onFlow(waits));
  assert.deepEqual(waits, []);
  const [first] = Object.values(report.cases);
  assert.deepEqual([report.verdict, report.failed, first.verdict, first.triedAgain, report.noReplies.count], ['fail', 1, 'fail', 0, 0]);
  assert.match(first.failures.list[0].cause, /Worker status 404$/);
});

test('a new address: a constant 404 stops each of the three runs and is never a pass', async () => {
  for (const [name, run, stopped] of [['passkeys', onFlow, 'A case got no reply'], ['move', onMove, 'A case got no reply'],
    ['race', onRace, 'A check got no reply']]) {
    const waits = [], { report, seen } = await behindNetwork(() => notFound(false), run(waits));
    assert.deepEqual(waits, [10000, 10000], name);
    assert.deepEqual([report.verdict, report.stopped, report.cause.what, seen.requests], ['stopped', stopped, 'HTTP 404, not from the test Worker', 3], name);
    assert.ok(Object.values(report.cases).every(c => c.verdict !== 'pass'), name);
  }
});

test('a new address: only a 404 without the mark waits before the next try', async () => {
  // A 503 is a lost reply too. It has no such wait. The start checks of the race keep their own short one.
  for (const [name, run, expected] of [['passkeys', onFlow, []], ['move', onMove, []], ['race', onRace, [1, 1]]]) {
    const waits = [], { report, seen } = await behindNetwork(() => new Response('', { status: 503 }), run(waits));
    assert.deepEqual([report.verdict, report.cause.what, seen.requests, waits], ['stopped', 'HTTP 503', 3, expected], name);
  }
});

test('passkey test: the dump leaves out only the tables of the provider, and names them', async () => {
  const db = new DatabaseSync(':memory:'), inner = sqliteDriver(db), read = [];
  const driver = { ...inner, read: statement => { read.push(statement.sql); return inner.read(statement); } };
  await migrateStore(driver, schemaText);
  for (const name of ['_cf_KV', '_cfKV', 'a_cf_b', 'ours']) db.exec('CREATE TABLE "' + name + '" (a)');
  let names;
  await passkeyCases['N11: a dump of the store holds no link, challenge or signature']({ driver, reopen: async () => driver, leftOut: list => { names = list; } });
  assert.deepEqual(names, ['_cf_KV']);
  const wasRead = name => read.includes('SELECT * FROM "' + name + '"');
  assert.deepEqual(['_cf_KV', '_cfKV', 'a_cf_b', 'ours'].map(wasRead), [false, true, true, true]);
  db.close();
});

// One fault for each of the checks 11 to 16. The checks before it get a good driver.
const faulty = {
  'no other write commits between the statements of one transaction': d => ({ ...d, async atomic(list) {
    const results = [];
    for (const statement of list) { results.push(...await d.atomic([statement])); await new Promise(setImmediate); }
    return results;
  } }),
  'an error reply has the right meaning': d => ({ ...d, atomic: list => d.atomic(list).catch(cause => { throw new StoreError('unknown', { cause }); }) }),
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
    const db = new DatabaseSync(':memory:'), good = sqliteDriver(db), checks = assumptions(schemaText);
    const at = checks.findIndex(([n]) => n === name);
    assert.ok(at >= 10, name);
    for (const [, run] of checks.slice(0, at)) await run(good);
    await assert.rejects(checks[at][1](fault(good)),
      error => ['AssertionError', 'StoreError'].includes(error.name), name);
    db.close();
  }
});

// The least number of rounds. With the whole plan, a run that does not stop took most of the 60 s that a mutant has.
const TINY = { clients: 2, claimRounds: 1, challengeRounds: 1, revokeRounds: 1, staleRounds: 1, firstRounds: 1, copyRounds: 1, controlRounds: 1 };
test('race: a transaction that is not whole stops the run before any race', async () => {
  const target = localSqlite(), lines = [];
  // Only the write that confirms is split, so the checks before it pass.
  const adapt = d => ({ ...d, work: 'test-change', async atomic(list) {
    if (!list.some(({ sql }) => /UPDATE challenges/.test(sql))) return d.atomic(list);
    const results = [];
    for (const statement of list) results.push(...await d.atomic([statement]));
    return results;
  } });
  try {
    const report = await runRace(target.target, { adapt, plan: TINY, log: line => lines.push(line) });
    assert.equal(report.assumptions.filter(a => a.verdict === 'pass').length, 16, lines.join('\n'));
    assert.equal(report.stopped, 'A transaction is not whole');
    assert.deepEqual(report.work, { declared: 'test-change', used: 'any', liftedFor: ['operations.claim'] });
    assert.ok(lines.includes('work limit: ' + JSON.stringify(report.work)));
    assert.equal(report.verdict, 'stopped');
    assert.deepEqual(Object.values(report.cases).map(c => c.verdict), ['fail']);
    assert.equal(report.processes, undefined);
  } finally { await target.close(); }
});

// Drop a reply after the database stored the write, if the text of the request matches.
const dropping = (match, times, kind = 'unknown') => {
  const seen = { dropped: 0, sent: 0 };
  const adapt = d => ({ ...d, async atomic(list) {
    const reply = await d.atomic(list);
    if (list.some(({ sql }) => match.test(sql))) {
      seen.sent++;
      if (seen.dropped < times) { seen.dropped++; throw new StoreError(kind, { cause: new NoReply('HTTP 502', 5) }); }
    }
    return reply;
  } });
  return { seen, adapt };
};
async function raceWith(adapt) {
  const target = localSqlite(), lines = [];
  try { return { report: await runRace(target.target, { adapt, plan: TINY, againWait: 1, log: line => lines.push(line) }), lines }; } finally { await target.close(); }
}

test('a lost reply in a check, then a pass, is a pass that shows the count', async () => {
  // Rule 6 uses the tables of rules 1 and 4. The other one is in the N2 case.
  const rule = dropping(/CREATE TABLE probe_log/, 1), n2 = dropping(/CREATE TRIGGER fail_run/, 2);
  const { report, lines } = await raceWith(d => rule.adapt(n2.adapt(d)));
  assert.equal(report.stopped, null, lines.join('\n'));
  assert.deepEqual(report.assumptions.map(a => [a.verdict, a.triedAgain]), Array.from({ length: 16 }, (_, i) => ['pass', i === 5 ? 1 : 0]));
  const whole = report.cases['a later statement that fails leaves nothing behind'];
  assert.deepEqual([whole.verdict, whole.triedAgain], ['pass', 2]);
  assert.equal(report.triedAgain, 3);
  assert.equal(report.noReplies.count, 3);
  assert.deepEqual(report.noReplies.list.map(row => [row.in, row.cause, row.requestTime]), [['rule 6', 'HTTP 502', 5], ['rule N2', 'HTTP 502', 5], ['rule N2', 'HTTP 502', 5]]);
  assert.ok(report.noReplies.list.every(row => row.sinceStart >= 0));
  assert.ok(lines.some(line => line.startsWith('no reply: ') && line.includes('HTTP 502')));
});

test('a check with no reply stops the run after its last try', async () => {
  const one = dropping(/CREATE TABLE probe_p /, 9);
  const { report } = await raceWith(one.adapt);
  assert.equal(one.seen.sent, 3);
  assert.deepEqual([report.assumptions.at(-1).verdict, report.assumptions.length, report.verdict], ['no reply', 4, 'stopped']);
  assert.deepEqual([report.cause.in, report.cause.what], ['rule 4', 'HTTP 502']);
  // Three rules with one lost reply each, then a fourth one: the limit of the run.
  let last = 0, dropped = 0;
  const many = await raceWith(d => ({ ...d, async atomic(list) {
    const reply = await d.atomic(list), found = [/CREATE TRIGGER probe_stop/, /CREATE UNIQUE INDEX probe_active/, /CREATE TABLE probe_log/, /CREATE TABLE probe_iso/]
      .findIndex(match => list.some(({ sql }) => match.test(sql))) + 1;
    if (found > last) { last = found; dropped++; throw new StoreError('unknown', { cause: new NoReply('TimeoutError', 1) }); }
    return reply;
  } }));
  assert.equal(dropped, 4);
  assert.deepEqual([many.report.triedAgain, many.report.assumptions.at(-1).verdict, many.report.cause.in], [3, 'no reply', 'rule 11']);
});

test('a wrong answer or unavailable is never tried again', async () => {
  let sent = 0;
  // Rule 1 sends this statement one time. The counts are wrong.
  const wrong = await raceWith(d => ({ ...d, async atomic(list) {
    const reply = await d.atomic(list);
    if (!list.some(({ sql }) => /n = n \+ 10/.test(sql))) return reply;
    sent++;
    return reply.map(r => ({ ...r, rows: r.rows.map(() => ({ n: 7 })) }));
  } }));
  assert.equal(sent, 1);
  assert.deepEqual([wrong.report.assumptions[0].verdict, wrong.report.triedAgain, wrong.report.noReplies.count, wrong.report.verdict], ['fail', 0, 0, 'stopped']);
  assert.match(wrong.report.cause.what, /7/);
  const refused = await raceWith(d => ({ ...d, atomic: async () => { throw new StoreError('unavailable', { cause: new Error('no quota') }); } }));
  assert.deepEqual([refused.report.assumptions[0].verdict, refused.report.triedAgain], ['fail', 0]);
  assert.match(refused.report.cause.what, /no quota/);
  const one = dropping(/CREATE TABLE probe_a/, 9, 'unavailable');
  const { report } = await raceWith(one.adapt);
  assert.deepEqual([one.seen.sent, report.assumptions[0].verdict, report.triedAgain], [1, 'no reply', 0]);
});

test('the cause of a failure: a broken connection is no reply, and an answer is an answer', async () => {
  const answers = [response => response.writeHead(502).end(), 
    // A reply that is cut. Some fetch code sends a request again if no byte of a reply arrived.
    response => { response.writeHead(200, { 'content-length': 100 }); response.write('{', () => response.destroy()); },
    ...['D1_ERROR: Network connection lost.', 'D1_ERROR: no such table: x'].map(message => response => response.end(JSON.stringify({ ok: false, kind: 'unknown', message, written: 0 }))),
    response => response.writeHead(403).end(), response => response.end('not json'),
    response => response.end(JSON.stringify({ ok: true, value: { kind: 'unknown' }, written: 0, causes: ['D1_ERROR: storage caused object to be reset'] }))];
  const server = createServer((request, response) => { request.resume().on('end', () => answers.shift()(response)); });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  try {
    const main = connect({ kind: 'worker', url: 'http://127.0.0.1:' + server.address().port + '/', key: 'k' }), found = [];
    for (let i = 0; i < 6; i++) {
      const error = await main.driver.atomic([s('SELECT 1')]).then(() => null, e => e);
      assert.equal(error.kind, 'unknown');
      found.push([!!lostBy(error), reason(error)]);
    }
    assert.deepEqual(found.map(([lost]) => lost), [true, true, true, false, false, false]);
    assert.equal(found[0][1], 'HTTP 502');
    assert.match(found[1][1], /Error/);
    assert.equal(found[2][1], 'D1: Network connection lost');
    assert.match(found[3][1], /no such table/);
    assert.match(found[4][1], /403/);
    assert.ok(found.every(([, text]) => !text.includes('127.0.0.1')));
    assert.deepEqual(await main.call({ method: 'auth.check' }), { kind: 'unknown' });
    assert.deepEqual(main.take().map(f => [f.lost, f.why]), [[true, 'D1: storage caused object to be reset']]);
  } finally { server.closeAllConnections?.(); await new Promise(done => server.close(done)); }
  assert.equal(clean('at https://a.example/x and w-1.t.workers.dev, 10.1.2.3:80, db_1A, ' + PREFIX + 'ab12, ' + SUITE_PREFIX + 'ab12, ' + 'a'.repeat(32) + ', audit.claim_id'),
    'at <address> and <host>, <host>, <name>, <name>, <name>, <id>, audit.claim_id');
});

test('race: missing refusals make both first-commit verdicts invalid', async () => {
  const { openPool } = await import('./race/pool.mjs');
  const { target, close } = localSqlite();
  // Let the real clients commit, then lose the refusals in transit (#4219).
  const clients = async (...args) => {
    const pool = await openPool(...args);
    return { ...pool, async run(...call) {
      const replies = await pool.run(...call);
      return replies.map(r => r.value?.kind === 'refused' ? { ...r, value: { kind: 'unknown' } } : r);
    } };
  };
  try {
    const report = await runRace(target, { plan: TINY, clients });
    for (const subject of ['a revocation', 'a suspension', 'a policy change', 'a new generation']) {
      const name = subject + ' commits first';
      const result = report.cases[name];
      assert.equal(result?.rounds, 1, name + ': ' + report.stopped);
      assert.equal(result.refusalsValid, false, name);
      assert.equal(result.verdict, 'not valid', name);
    }
  } finally { await close(); }
});

test('the judge requires refusals when no client can win', () => {
  const operation = { id: 'o', state: 'queued', run_claim: null, used_claim: null };
  const result = refused => {
    const replies = Array.from({ length: 8 }, (_, client) => ({ client, start: 0, end: 1,
      value: { kind: client < refused ? 'refused' : 'unknown' } }));
    return judge([{ operationId: 'o', replies, expected: 0 }], { claims: [], operations: [operation] });
  };
  assert.deepEqual(result(0).faults, []);
  assert.equal(result(0).refusalsValid, false);
  assert.equal(result(3).refusalsValid, false);
  assert.equal(result(4).refusalsValid, true);
  assert.equal(result(8).refusalsValid, true);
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
function fakeBunny({ path, lose = false, lists = false, deletes = true, rename = false, keyDies = false, tokenLives = false, replicas, control = 200, wrongForm = false, afterDelete = 404, address = 'libsql://01ABCDEFGH-made.lite.bunnydb.net/' } = {}) {
  const live = new Map([['db_other', { name: 'not-ours' }]]), log = [];
  const exact = (data, keys) => assert.deepEqual(Object.keys(data).sort(), keys);
  let deleted = false;
  const fetcher = async (input, { method = 'GET', body, headers }) => {
    const url = new URL(input), data = body ? JSON.parse(body) : null;
    log.push([method, url.pathname, path && existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null, data]);
    const reply = (value, status = 200) => Response.json(value, { status });
    if (url.hostname.endsWith('.lite.bunnydb.net')) {
      assert.equal(String(input), 'https://01abcdefgh-made.lite.bunnydb.net/v2/pipeline');
      assert.equal(headers.authorization, 'Bearer ' + DB_TOKEN);
      return live.size > 1 || tokenLives ? reply({ results: [{ type: 'ok' }] }) : reply({}, afterDelete);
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
    return reply({ db: { id, ...live.get(id), url: address } });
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
  assert.deepEqual([result.teardown.testSecret, result.teardown.testSecretStatus], ['address gone', 404]);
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
  assert.match(result.cause.what, /create of <name> was lost/);
  assert.deepEqual([result.providerNoReplies.count, result.providerNoReplies.list[0].cause], [1, 'Error']);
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
  for (const [name, options] of [['the resource stays', { deletes: false }], ['the key dies', { keyDies: true }], ['the read says 403, not 404', { wrongForm: true }], ['the database token lives', { tokenLives: true }],
    ['the last reply is 429', { afterDelete: 429 }], ['the last reply is 408', { afterDelete: 408 }], ['the last reply is 503', { afterDelete: 503 }]]) {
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
  for (const path of ['./record.json', '../..record.json']) assert.throws(() => outside(new URL(path, import.meta.url).pathname), /outside the repository/, path);
}));

test('the test secret: refused is 401 or 403, and a 404 counts only as address gone', async () => {
  for (const status of [401, 403]) {
    await workspace(async dir => {
      const { result, lines } = await run(dir, fakeBunny({ afterDelete: status }));
      assert.deepEqual([result.teardown.testSecret, result.teardown.testSecretStatus, result.verdict], ['refused', status, 'pass']);
      assert.ok(lines.includes('The test secret after the teardown: refused, status ' + status));
    })();
  }
  // A 404 with one of its two conditions missing shows nothing.
  await workspace(async dir => {
    const fake = fakeBunny(), provider = bunny({ key: KEY, fetcher: fake.fetcher, wait: now });
    const record = newRecord(join(dir, 'r.json'), { provider: 'bunny', resources: provider.plan().map(r => ({ id: null, ...r, state: 'planned' })) });
    provider.use(record);
    await provider.up();
    assert.equal((await teardown(record, provider, now)).witness.outcome, 'address gone');
    const { secrets, resources: [database] } = record.data, { worked } = secrets;
    // A later down of the same record gives the same answer.
    assert.equal((await teardown(record, provider, now)).gone, true);
    for (const change of [() => { delete secrets.worked; }, () => { secrets.worked = worked; secrets.token = DB_TOKEN; database.provenInOneProcess = false; },
      () => { database.provenInOneProcess = true; secrets.worked = 'another'; }]) {
      change();
      const down = await teardown(record, provider, now);
      assert.deepEqual([down.witness, down.gone], [{ confirmed: false, outcome: 'NOT confirmed', status: 404 }, false]);
    }
  })();
});

test('down trusts a 404 only with the same key, and only if the key works now', workspace(async dir => {
  let number = 0;
  // An earlier process read the resource with 'key one', sent the delete and stopped.
  const down = async (credential, control, reads = [404, 404]) => {
    const record = newRecord(join(dir, ++number + '.json'), { resources: [{ type: 'database', name: 'n', id: 'db_1', state: 'deleting', readWith: 'one', proof: { owned: true, before: 200 } }] });
    const calls = [], [resource] = record.data.resources;
    const row = await remove(record, resource, { credential, read: async () => { calls.push('read'); return { status: reads.shift() ?? 404 }; },
      remove: () => assert.fail('deleted again'), control: async () => { calls.push('control'); return control.shift() ?? 200; } }, now);
    return [row.state, calls.join(' '), resource.provenInOneProcess];
  };
  assert.deepEqual(await down('one', []), ['deleted', 'read control read control', undefined]);
  assert.deepEqual(await down('two', []), ['deleting', 'read', undefined], 'another key');
  assert.deepEqual(await down(undefined, []), ['deleting', 'read', undefined], 'no digest');
  assert.deepEqual(await down('one', [401]), ['deleting', 'read control', undefined], 'the key does not work before the read');
  assert.deepEqual(await down('one', [200, 401]), ['deleting', 'read control read control', undefined], 'the key does not work after the read');
  assert.notEqual(bunny({ key: 'a' }).credential, bunny({ key: 'b' }).credential);
  const one = cloudflare({ account: ACCOUNT, token: 'a' }).credential;
  for (const other of [{ account: 'b'.repeat(32), token: 'a' }, { account: ACCOUNT, token: 'b' }]) assert.notEqual(cloudflare(other).credential, one);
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

test('a database address of another form gets no token, and the database is deleted', async () => {
  for (const address of ['libsql://01ABC-made.example.com/', 'libsql://01ABC-made.lite.bunnydb.net.example.com/', 'libsql://01ABC-made.lite.bunnydb.network/',
    'libsql://user:word@01ABC-made.lite.bunnydb.net/', 'libsql://user@01ABC-made.lite.bunnydb.net/']) {
    await workspace(async dir => {
      const fake = fakeBunny({ address });
      const { result, lines } = await run(dir, fake);
      assert.match(result.cause.what, /address of the new database has another form/, address);
      assert.ok(!fake.log.some(([method, path]) => method === 'PUT' || path === '/v2/pipeline'), address);
      assert.equal(result.verdict, 'fail');
      assert.deepEqual([...fake.live.keys()], ['db_other']);
      assert.equal(result.teardown.everythingInTheRecordIsGone, true);
      assert.equal(result.teardown.testSecret, 'no secret was recorded');
      assert.ok(lines.includes('The test secret after the teardown: no secret was recorded'), lines.join('\n'));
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

function fakeCloudflare({ workers = [], end = Date.now() + 3600000, loseWorker = false, verify = 200, nameStatus = 404, answers = [], rows = 0, analytics = {}, analyticsBody } = {}) {
  const d1 = new Map(), scripts = new Map(workers.map(name => [name, []])), log = [];
  const fetcher = async (input, { method, body, headers }) => {
    const url = new URL(input), path = url.pathname.replace('/client/v4/accounts/' + ACCOUNT, '');
    log.push([method, path, body]);
    const reply = (result, status = 200) => Response.json({ success: status === 200, result }, { status });
    if (url.hostname.endsWith('.workers.dev') && (answers.shift() ?? 200) !== 200) return new Response('', { status: 404 });
    if (url.hostname.endsWith('.workers.dev')) return scripts.has(url.hostname.split('.')[0]) ? Response.json({ ok: true, value: { colo: 'EWR', database: 'WEUR' } }) : new Response('', { status: 404 });
    assert.equal(headers.authorization, 'Bearer ' + KEY);
    if (path === '/client/v4/graphql') {
      assert.deepEqual(JSON.parse(body).variables, { accountTag: ACCOUNT, day: new Date().toISOString().slice(0, 10) });
      if (analyticsBody !== undefined) return new Response(analyticsBody);
      // A list gives one number for each reading, and the last one stays. null is the answer to a token
      // without Account Analytics Read, as measured on 2026-12-23 (#4293).
      const read = Array.isArray(rows) ? (rows.length > 1 ? rows.shift() : rows[0]) : rows;
      if (read === null) return Response.json({ data: null, errors: [{ message: 'not authorized for that account', extensions: { code: 'authz' } }] });
      const groups = read ? [{ sum: { rowsWritten: read } }] : [];
      return Response.json({ data: { viewer: { accounts: [{ d1AnalyticsAdaptiveGroups: groups }] } }, errors: null, ...analytics });
    }
    if (path === '/tokens/verify') return reply({ status: 'active', expires_on: end && new Date(end).toISOString() }, verify);
    if (path === '/workers/subdomain') return reply({ subdomain: 'test-name' });
    if (path === '/workers/scripts') return reply([...scripts.keys()].map(id => ({ id })));
    if (path.startsWith('/workers/scripts/')) {
      const script = decodeURIComponent(path.split('/')[3]);
      if (method === 'PUT') { scripts.set(script, JSON.parse(await body.get('metadata').text()).bindings); if (loseWorker) throw new Error('lost'); return reply({ id: script }); }
      if (!scripts.has(script)) return reply(null, scripts.size || d1.size || log.some(([method]) => method === 'PUT') ? 404 : nameStatus);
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
  assert.deepEqual(bindings.map(b => b.type), ['d1', 'secret_text', 'plain_text']);
  assert.notEqual(bindings[1].text, KEY);
  assert.equal(bindings[2].name, 'RACE_END');
  const left = Number(bindings[2].text) - Date.now();
  assert.ok(left > 0 && left <= 7200000, 'the Worker has no near end');
  for (const text of [JSON.stringify(result), lines.join('\n')]) for (const secret of [KEY, ACCOUNT, 'uuid-1', 'workers.dev', record.secrets.key]) assert.ok(!text.includes(secret));
}));

test('a new Worker is ready only after 5 good replies in sequence, with a wait between them', workspace(async dir => {
  const fake = fakeCloudflare({ answers: [200, 200, 200, 404] }), events = [];
  const provider = fetcher => cloudflare({ account: ACCOUNT, token: KEY, wait: async ms => { events.push(ms); },
    fetcher: (url, options) => { if (new URL(url).hostname.endsWith('.workers.dev')) events.push(options.headers.connection ?? 'later'); return fetcher(url, options); } });
  const { result, lines } = await run(dir, fake, { ...onCloudflare, provider });
  assert.equal(result.verdict, 'pass', lines.join('\n'));
  // The waits between the readings of the written rows come first.
  assert.deepEqual(events.splice(0, events.indexOf('close')), [10000, 10000]);
  // 3 good replies, a 404 and 5 good replies.
  assert.deepEqual(events.slice(0, 17), Array.from({ length: 17 }, (_, i) => i % 2 ? 2000 : 'close'));
  assert.ok(!events.slice(17).includes('close'), 'more replies than necessary');
}));

test('a new Worker that never gives 5 good replies in sequence stops the run', workspace(async dir => {
  const fake = fakeCloudflare({ answers: Array.from({ length: 30 }, (_, i) => i % 5 === 4 ? 404 : 200) });
  const { result } = await run(dir, fake, onCloudflare);
  assert.match(result.cause.what, /gave no good reply/);
  assert.equal(result.verdict, 'fail');
  assert.equal(fake.d1.size + fake.scripts.size, 0);
  // The address never counted as good, so its 404 after the delete proves nothing about the secret.
  assert.equal(result.teardown.testSecret, 'NOT confirmed');
}));

test('no Worker is uploaded if its name is not shown to be free', async () => {
  for (const nameStatus of [200, 403, 500]) {
    await workspace(async dir => {
      const fake = fakeCloudflare({ nameStatus });
      const { result } = await run(dir, fake, onCloudflare);
      assert.match(result.cause.what, /not shown to be free/);
      assert.ok(fake.log.every(([method, path]) => method === 'GET' || method === undefined || path === '/client/v4/graphql'), JSON.stringify(fake.log.map(([m]) => m)));
      assert.equal(result.verdict, 'fail');
      assert.equal(result.teardown.everythingInTheRecordIsGone, true);
    })();
  }
});

// The operator command suite (#3867) as a live run, with fake providers and SQLite behind the API of
// each store. This is no result for a live provider.
async function suiteRun(dir, fake, name, more = {}, { maxRows, cases, env } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const test = operatorTest({ RACE_CF_ACCOUNT_ID: ACCOUNT, RACE_CF_API_TOKEN: KEY, RACE_BUNNY_API_KEY: KEY, ...env },
    { fetchImpl: fakeHostedFetch(db), pause: now, cases, ...(maxRows !== undefined && { maxRows }) });
  const options = { ...test.options, wait: now };
  try {
    return await run(dir, fake, { name, provider: fetcher => name === 'd1' ? cloudflare({ account: ACCOUNT, token: KEY, fetcher, ...options })
      : bunny({ key: KEY, fetcher, ...options }),
    live: { race: test.race, check: test.check, plan: test.plan, maxRows: test.maxRows, ...more } });
  } finally { db.close(); }
}

test('live operator suite on D1: one database, no Worker, every case', workspace(async dir => {
  const fake = fakeCloudflare({ workers: ['another'] });
  const { result, record, lines } = await suiteRun(dir, fake, 'd1');
  assert.equal(result.verdict, 'pass', lines.join('\n'));
  assert.deepEqual(result.race.cases.map(row => row.name), CASE_NAMES);
  assert.equal(result.race.control.verdict, 'red, as expected');
  assert.ok(result.race.usage.written > 100 && result.race.usage.written < SUITE_MAX_ROWS / 2, String(result.race.usage.written));
  assert.deepEqual(record.resources.map(({ type, state }) => [type, state]), [['d1', 'deleted']]);
  assert.match(record.resources[0].name, /^ms1223-[a-f0-9]{4}$/);
  assert.deepEqual([...fake.d1.keys()], []);
  assert.ok(fake.log.every(([, path]) => !path.startsWith('/workers/')));
  assert.equal(result.teardown.everythingInTheRecordIsGone, true);
}));

test('live operator suite on Bunny Database: one database with the name of the sprint, every case', workspace(async dir => {
  const fake = fakeBunny();
  const { result, record, lines } = await suiteRun(dir, fake, 'bunny');
  assert.equal(result.verdict, 'pass', lines.join('\n'));
  assert.equal(result.race.executed, CASE_NAMES.length);
  assert.match(record.resources[0].name, /^ms1223-[a-f0-9]{4}$/);
  assert.deepEqual([...fake.live.keys()], ['db_other']);
}));

test('the live operator suite keeps no database name in the cause of a failed case (#4239)', workspace(async dir => {
  const cases = [['site list', async () => assert.fail('no database ms1223-ab12 at https://db.example/x')]];
  const { result, lines } = await suiteRun(dir, fakeCloudflare(), 'd1', {}, { cases });
  assert.equal(result.race.cases[0].why, 'no database <name> at <address>');
  assert.ok(!lines.join('\n').includes('ms1223-ab12 at'), lines.join('\n'));
}));

// Dummy values with the shape of a key that is not hex. No pattern finds them, so the run removes the exact values (#4254).
test('the live operator suite keeps no key of the provider in the cause of a failed case', workspace(async dir => {
  const env = { RACE_CF_API_TOKEN: 'Zq9x'.repeat(10), RACE_BUNNY_API_KEY: 'Yw8v'.repeat(10) };
  const cases = [['site list', async () => assert.fail(`refused ${env.RACE_CF_API_TOKEN} ${env.RACE_BUNNY_API_KEY} ${env.RACE_CF_API_TOKEN}`)]];
  const { result, lines } = await suiteRun(dir, fakeCloudflare(), 'd1', {}, { cases, env });
  assert.equal(result.race.cases[0].why, 'refused <secret> <secret> <secret>', lines.join('\n'));
  assert.ok(!lines.join('\n').includes('Zq9x') && !lines.join('\n').includes('Yw8v'), lines.join('\n'));
}));

test('the operator suite stops at its limit of written rows, and the database is deleted', async () => {
  // Low enough to stop in the set up of the store, then in the cases.
  for (const [maxRows, check] of [[10, result => assert.match(result.cause.what, /at its limit of 10 written rows/)],
    [400, result => assert.ok(result.race.usage.written <= 420 && result.race.cases.some(row => row.result === 'fail'), JSON.stringify(result.race.usage))]]) {
    await workspace(async dir => {
      const fake = fakeCloudflare();
      const { result } = await suiteRun(dir, fake, 'd1', {}, { maxRows });
      assert.equal(result.verdict, 'fail');
      check(result);
      assert.equal(fake.d1.size, 0);
    })();
  }
});

test('a D1 run that could pass the daily limit of rows is "not run", and creates nothing (#4128)', async () => {
  for (const [options, message] of [[{ rows: 98001 }, /wrote 98001 D1 rows today, and this run can write 2000/], [{ rows: 100000 }, /wrote 100000 D1 rows/],
    [{ analytics: { errors: [{ message: 'no access' }] } }, /could not be read/], [{ analytics: { data: null } }, /could not be read/],
    [{ analytics: { data: { viewer: { accounts: [] } } } }, /could not be read/],
    // A 200 answer that is not a JSON object.
    [{ analyticsBody: '<html>' }, /could not be read/], [{ analyticsBody: 'null' }, /could not be read/]]) {
    await workspace(async dir => {
      const fake = fakeCloudflare(options), lines = [];
      const provider = cloudflare({ account: ACCOUNT, token: KEY, fetcher: fake.fetcher, wait: now, worker: false });
      const result = await live('d1', provider, { recordPath: join(dir, 'record.json'), revision: 'rev', date: 'today',
        check: async () => passed, race: async () => assert.fail('the run started'), maxRows: 2000, log: line => lines.push(line) });
      assert.equal(result.verdict, 'not run', lines.join('\n'));
      assert.match(result.cause, message);
      assert.equal(fake.d1.size, 0);
      assert.ok(fake.log.every(([method, path]) => method === 'GET' || path === '/client/v4/graphql'));
      assert.equal(existsSync(join(dir, 'record.json')), false);
    })();
  }
  // At the limit, not past it: the run starts.
  await workspace(async dir => {
    const fake = fakeCloudflare({ rows: 80000 });
    const { result } = await run(dir, fake, onCloudflare);
    assert.equal(result.rowsWrittenToday, 80000);
    assert.equal(result.verdict, 'pass');
    assert.equal(result.limitOfWrittenRows, 20000);
  })();
});

test('the rows written today are read 3 times, with a wait, and the highest reading counts (#4293)', async () => {
  await workspace(async dir => {
    const fake = fakeCloudflare({ rows: [20278, 39730, 21857] }), waits = [];
    const provider = fetcher => cloudflare({ account: ACCOUNT, token: KEY, fetcher, wait: async ms => { waits.push(ms); } });
    const { result, lines } = await run(dir, fake, { ...onCloudflare, provider });
    assert.equal(result.verdict, 'pass', lines.join('\n'));
    assert.equal(result.rowsWrittenToday, 39730);
    assert.deepEqual(result.rowsWrittenTodayReadings, [20278, 39730, 21857]);
    assert.deepEqual(waits.slice(0, 2), [10000, 10000]);
  })();
  // Only a later reading is past the limit, or has no permission: the run does not start.
  for (const [rows, message] of [[[10, 98001, 10], /wrote 98001 D1 rows today.*Readings: 10, 98001, 10/], [[10, 10, 98001], /wrote 98001 D1 rows today/],
    [[null], /could not be read, status 200.*Account Analytics Read/], [[10, null], /could not be read/]]) {
    await workspace(async dir => {
      const fake = fakeCloudflare({ rows }), lines = [];
      const provider = cloudflare({ account: ACCOUNT, token: KEY, fetcher: fake.fetcher, wait: now, worker: false });
      const result = await live('d1', provider, { recordPath: join(dir, 'record.json'), revision: 'rev', date: 'today',
        check: async () => passed, race: async () => assert.fail('the run started'), maxRows: 2000, log: line => lines.push(line) });
      assert.equal(result.verdict, 'not run', lines.join('\n'));
      assert.match(result.cause, message);
      assert.equal(fake.d1.size, 0);
    })();
  }
});

test('a run that made no secret says that none was recorded', async () => {
  for (const [secrets, outcome] of [[{}, 'no secret was recorded'], [{ key: 'k' }, 'the secret had no address']]) {
    const provider = onCloudflare.provider(() => assert.fail('a request was sent'));
    provider.use({ data: { secrets, resources: [{}, {}] } });
    assert.deepEqual(await provider.witness(), { confirmed: true, outcome });
  }
});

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

test('race estimates ignore the preceding insert count on schema statements (#4360)', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE seed (id INTEGER PRIMARY KEY)');
    const insert = 'INSERT OR IGNORE INTO seed VALUES (1), (2)';
    const { changes } = db.prepare(insert).run();
    assert.ok(rowsOf(insert, changes) >= 2);
    for (const sql of ['CREATE TABLE copy (id INTEGER)', 'CREATE INDEX ids ON copy(id)',
      'CREATE TRIGGER added AFTER INSERT ON seed BEGIN INSERT INTO copy VALUES (new.id); END']) {
      db.exec(sql);
      const count = db.prepare('SELECT changes() AS n').get().n;
      assert.equal(count, 2);
      assert.equal(rowsOf(sql, count), 0);
    }
  } finally { db.close(); }
});
