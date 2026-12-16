import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { timingSafeEqual } from 'node:crypto';
import { test } from 'node:test';
import worker, { runSiteJobs } from './site-jobs-worker.mjs';

crypto.subtle.timingSafeEqual ??= timingSafeEqual;

const id = 'a'.repeat(32);
const other = 'b'.repeat(32);

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE fixture (id INTEGER PRIMARY KEY, snapshot TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1)');
  db.exec(readFileSync(new URL('./site-jobs.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./site-jobs-handoff.sql', import.meta.url), 'utf8'));
  const FIXTURE_DB = {
    prepare(sql) {
      return {
        async first() { return db.prepare(sql).get(); },
        execute() { return { results: db.prepare(sql).all() }; },
        bind(...values) {
          return {
            async first() { return db.prepare(sql).get(...values); },
            async run() { return db.prepare(sql).run(...values); },
            execute() { return { results: db.prepare(sql).all(...values) }; },
          };
        },
      };
    },
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const results = statements.map(statement => statement.execute());
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const env = {
    FIXTURE_DB, PF_WASI_SITE_JOBS_ORIGIN: 'https://pagefeather-wasi-000000000000.fastedge.app',
    PF_DURABLE_SECRET: 'local', PF_CRON_SECRET: 'a'.repeat(64), PF_MAIL_API_KEY: 'local', PF_MAIL_FROM: 'local', PF_MAIL_TO: 'local',
    PF_MAIL_SUBJECT: 'fixture',
  };
  const commit = (...ids) => db.prepare('INSERT INTO fixture (id, snapshot) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET snapshot = excluded.snapshot').run(JSON.stringify({
    wp_options: ids.map((id, index) => [index, 'pagefeather_wasi_mail_' + id, 'ready', 'off']),
  }));
  const row = id => db.prepare('SELECT state, attempts, provider_status FROM site_mail_outbox WHERE id = ?').get(id);
  return { db, env, commit, row };
}

const failedTick = async () => { throw new Error('lost WordPress response'); };
const accepted = { state: 'submitted', status: 200, emailId: 'provider-receipt' };
const rateLimited = { state: 'rejected', status: 429, emailId: null };

test('a committed mail intent survives a failed cron response and retries an explicit 429 once', async () => {
  const { env, commit, row } = fixture();
  const subjects = [];
  const send = async (_, _body, subject) => {
    subjects.push(subject);
    return subjects.length === 1 ? rateLimited : accepted;
  };
  await runSiteJobs(env, 0, send, failedTick);
  assert.equal(subjects.length, 0);
  commit(id);
  await Promise.all([runSiteJobs(env, 1, send, failedTick), runSiteJobs(env, 1, send, failedTick)]);
  assert.equal(row(id).state, 'pending');
  assert.equal(row(id).attempts, 1);
  await runSiteJobs(env, 60_000, send, failedTick);
  assert.equal(subjects.length, 1);
  await Promise.all([runSiteJobs(env, 60_001, send, failedTick), runSiteJobs(env, 60_001, send, failedTick)]);
  assert.equal(row(id).state, 'submitted');
  assert.equal(row(id).attempts, 2);
  await runSiteJobs(env, 360_000, send, failedTick);
  assert.deepEqual(subjects, ['fixture ' + id, 'fixture ' + id]);
});

test('an interrupted provider attempt is visible and stays out of the retry queue', async () => {
  const { env, commit, row } = fixture();
  commit(id);
  await assert.rejects(runSiteJobs(env, 10, async () => { throw new Error('interrupted'); }, failedTick), /interrupted/);
  assert.equal(row(id).state, 'sending');
  commit(id, other);
  const attempts = [];
  await runSiteJobs(env, 130_000, async (_, _body, subject) => { attempts.push(subject); return accepted; }, failedTick);
  assert.equal(row(id).state, 'unknown');
  assert.equal(row(id).attempts, 1);
  assert.equal(row(other).state, 'submitted');
  assert.deepEqual(attempts, ['fixture ' + other]);
});

test('repeated rate limits stop after three attempts', async () => {
  const { env, commit, row } = fixture();
  commit(id);
  for (const time of [0, 60_000, 180_000, 360_000]) {
    await runSiteJobs(env, time, async () => rateLimited, failedTick);
  }
  assert.equal(row(id).state, 'rejected');
  assert.equal(row(id).attempts, 3);
  assert.equal(row(id).provider_status, 429);
});

function transfer(env, method, payload, key = 'local') {
  return worker.fetch(new Request('https://test.example/fixture/site-jobs/handoff', {
    method, body: payload && JSON.stringify(payload), headers: { Authorization: 'Bearer ' + key, 'If-Match': '"0"' },
  }), env);
}

test('a frozen source transfers submitted history and pending retries without a duplicate send', async () => {
  const source = fixture();
  const destination = fixture();
  const subjects = [];
  const send = async (_, _body, subject) => {
    subjects.push(subject);
    return subjects.length === 2 ? rateLimited : accepted;
  };
  source.commit(id, other);
  await runSiteJobs(source.env, 0, send, failedTick);
  await runSiteJobs(source.env, 1, send, failedTick);
  assert.equal((await transfer(source.env, 'POST', undefined, 'incorrect')).status, 404);
  const exported = await transfer(source.env, 'POST');
  assert.equal(exported.status, 200);
  const payload = await exported.json();
  assert.deepEqual(payload.receipts.map(receipt => receipt.state), ['submitted', 'pending']);
  assert.throws(() => source.commit(id), /frozen for handoff/);
  await runSiteJobs(source.env, 80_000, send, failedTick);
  assert.equal(subjects.length, 2);

  const duplicate = structuredClone(payload);
  duplicate.receipts.push(duplicate.receipts[0]);
  assert.equal((await transfer(destination.env, 'PUT', duplicate)).status, 400);
  destination.db.exec(`CREATE TRIGGER reject_import BEFORE INSERT ON site_mail_outbox
    WHEN NEW.id = '${other}' BEGIN SELECT RAISE(ABORT, 'fixture import failure'); END;`);
  await assert.rejects(transfer(destination.env, 'PUT', payload), /fixture import failure/);
  assert.equal(destination.db.prepare('SELECT COUNT(*) AS n FROM fixture').get().n, 0);
  assert.equal(destination.db.prepare('SELECT COUNT(*) AS n FROM site_mail_outbox').get().n, 0);
  destination.db.exec('DROP TRIGGER reject_import');

  const imports = await Promise.all([transfer(destination.env, 'PUT', payload), transfer(destination.env, 'PUT', payload)]);
  assert.deepEqual(imports.map(result => result.status).sort(), [201, 409]);
  await runSiteJobs(destination.env, 60_000, send, failedTick);
  assert.equal(subjects.length, 2);
  await runSiteJobs(destination.env, 60_001, send, failedTick);
  assert.deepEqual(subjects, ['fixture ' + id, 'fixture ' + other, 'fixture ' + other]);
  assert.equal(destination.row(id).attempts, 1);
  assert.equal(destination.row(other).attempts, 2);
});

test('a handoff blocks while a provider submission is in flight and carries the settled result', async () => {
  const source = fixture();
  source.commit(id);
  let holding;
  const started = new Promise(resolve => { holding = resolve; });
  let finish;
  const receipt = new Promise(resolve => { finish = resolve; });
  const invoked = runSiteJobs(source.env, Date.now(), async () => {
    holding();
    return receipt;
  }, failedTick);
  await started;
  assert.equal((await transfer(source.env, 'POST')).status, 409);
  finish(accepted);
  await invoked;
  const response = await transfer(source.env, 'POST');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).receipts[0].state, 'submitted');
});
