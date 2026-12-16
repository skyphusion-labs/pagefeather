import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { runSiteJobs } from './site-jobs-worker.mjs';

const id = 'a'.repeat(32);
const other = 'b'.repeat(32);

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE fixture (id INTEGER PRIMARY KEY, snapshot TEXT NOT NULL)');
  db.exec(readFileSync(new URL('./site-jobs.sql', import.meta.url), 'utf8'));
  const FIXTURE_DB = {
    prepare(sql) {
      return {
        async first() { return db.prepare(sql).get(); },
        bind(...values) {
          return {
            async first() { return db.prepare(sql).get(...values); },
            async run() { return db.prepare(sql).run(...values); },
          };
        },
      };
    },
  };
  const env = {
    FIXTURE_DB, PF_WASI_SITE_JOBS_ORIGIN: 'https://pagefeather-wasi-000000000000.fastedge.app',
    PF_DURABLE_SECRET: 'local', PF_MAIL_API_KEY: 'local', PF_MAIL_FROM: 'local', PF_MAIL_TO: 'local',
    PF_MAIL_SUBJECT: 'fixture',
  };
  const commit = (...ids) => db.prepare('INSERT OR REPLACE INTO fixture VALUES (1, ?)').run(JSON.stringify({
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
