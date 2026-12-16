import durable, { readLimitedBody } from './durable-worker.mjs';
import { sendFixture } from './mail-worker.mjs';

const prefix = 'pagefeather_wasi_mail_';
const jobID = /^[a-f0-9]{32}$/;
const originFormat = /^https:\/\/pagefeather-wasi-[a-f0-9]{12}(?:-[0-9]+)?\.fastedge\.app$/;
const headers = { 'Cache-Control': 'private, no-store' };
const expiredClaimMs = 120_000;
const maxAttempts = 3;
const snapshotLimit = 256 * 1024 - 1;
const transferLimit = 2 * snapshotLimit + 128 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const receiptFields = 'id, state, attempts, due_at, claimed_at, provider_status, email_id';

function authorized(request, env) {
  const given = encoder.encode(request.headers.get('Authorization') ?? '');
  const expected = encoder.encode('Bearer ' + env.PF_DURABLE_SECRET);
  return env.PF_DURABLE_SECRET && given.length === expected.length && crypto.subtle.timingSafeEqual(given, expected);
}

function mailIntents(options) {
  const ids = new Set();
  for (const [, name, value] of options || []) {
    if (value !== 'ready' || typeof name !== 'string' || !name.startsWith(prefix)) continue;
    const id = name.slice(prefix.length);
    if (jobID.test(id)) ids.add(id);
  }
  return ids;
}

function transferData(payload) {
  const snapshot = payload?.snapshot;
  const receipts = payload?.receipts;
  if (typeof snapshot !== 'string' || !snapshot.length || encoder.encode(snapshot).length > snapshotLimit
      || !Array.isArray(receipts) || receipts.length > 8) throw new Error('Invalid transfer');
  const options = JSON.parse(snapshot)?.wp_options;
  if (!Array.isArray(options) || !options.every(Array.isArray)) throw new Error('Invalid snapshot');
  const intents = mailIntents(options);
  const seen = new Set();
  for (const row of receipts) {
    if (typeof row?.id !== 'string' || !intents.has(row.id) || seen.has(row.id)
        || !['pending', 'submitted', 'rejected', 'unknown'].includes(row.state)
        || !Number.isSafeInteger(row.attempts) || row.attempts < 1 || row.attempts > maxAttempts
        || !Number.isSafeInteger(row.due_at) || row.due_at < 0
        || !Number.isSafeInteger(row.claimed_at) || row.claimed_at < 0
        || (row.provider_status !== null && (!Number.isInteger(row.provider_status)
          || row.provider_status < 100 || row.provider_status > 599))
        || (row.state === 'pending' && (row.attempts >= maxAttempts || row.provider_status !== 429))
        || (row.state === 'submitted' ? typeof row.email_id !== 'string' || !row.email_id.length || row.email_id.length > 128
          : row.email_id !== null)) throw new Error('Invalid outbox receipt');
    seen.add(row.id);
  }
  return { snapshot, receipts };
}

async function freezeAndExport(db) {
  // Freezing and taking the snapshot share one D1 transaction. Existing sends
  // can settle afterward, but a new scheduler invocation cannot claim mail.
  const [, , snapshot, outbox] = await db.batch([
    db.prepare('INSERT OR IGNORE INTO site_mail_handoff SELECT 1 WHERE EXISTS (SELECT 1 FROM fixture WHERE id = 1)'),
    db.prepare("UPDATE site_mail_outbox SET state = 'unknown' WHERE state = 'sending' AND claimed_at < ?")
      .bind(Date.now() - expiredClaimMs),
    db.prepare('SELECT snapshot, revision FROM fixture WHERE id = 1'),
    db.prepare(`SELECT ${receiptFields} FROM site_mail_outbox ORDER BY id`),
  ]);
  const site = snapshot.results[0];
  if (!site || outbox.results.some(row => row.state === 'sending')) {
    return new Response(null, { status: 409, headers });
  }
  // Attempts of zero were discovered from the snapshot and have never sent.
  // A destination can discover them again as new pending work.
  const data = transferData({ snapshot: site.snapshot, receipts: outbox.results.filter(row => row.attempts > 0) });
  return Response.json(data, { headers: { ...headers, ETag: `"${site.revision}"` } });
}

async function restoreHandoff(db, request) {
  if (request.headers.get('If-Match') !== '"0"') return new Response(null, { status: 428, headers });
  const bytes = await readLimitedBody(request, transferLimit);
  if (!bytes) return new Response(null, { status: 413, headers });
  let transfer;
  try {
    transfer = transferData(JSON.parse(decoder.decode(bytes)));
  } catch {
    return new Response(null, { status: 400, headers });
  }
  const populated = () => db.prepare(`SELECT EXISTS (SELECT 1 FROM fixture) OR EXISTS (SELECT 1 FROM site_mail_outbox)
    OR EXISTS (SELECT 1 FROM site_mail_handoff) AS present`).first();
  if ((await populated())?.present) return new Response(null, { status: 409, headers });
  try {
    await db.batch([
      // The NOT NULL constraint also rejects an orphan outbox that appeared
      // after the preflight. The primary key protects against competing restores.
      db.prepare(`INSERT INTO fixture (id, snapshot, revision) VALUES (1, CASE WHEN
        EXISTS (SELECT 1 FROM site_mail_outbox) OR EXISTS (SELECT 1 FROM site_mail_handoff)
        THEN NULL ELSE ? END, 1)`).bind(transfer.snapshot),
      ...transfer.receipts.map(row => db.prepare(`INSERT INTO site_mail_outbox (${receiptFields})
        VALUES (?, ?, ?, ?, ?, ?, ?)`).bind(row.id, row.state, row.attempts, row.due_at,
        row.claimed_at, row.provider_status, row.email_id)),
    ]);
  } catch (error) {
    if ((await populated())?.present) return new Response(null, { status: 409, headers });
    throw error;
  }
  return new Response(null, { status: 201, headers });
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (!path.startsWith('/fixture/site-jobs/')) {
      return durable.fetch(request, env);
    }
    if (!authorized(request, env)) return new Response(null, { status: 404, headers });
    const id = path.slice('/fixture/site-jobs/'.length);
    if (id === 'handoff') {
      if (request.method === 'POST') return freezeAndExport(env.FIXTURE_DB);
      if (request.method === 'PUT') return restoreHandoff(env.FIXTURE_DB, request);
    }
    if (request.method !== 'GET' || !jobID.test(id)) return new Response(null, { status: 404, headers });
    const item = await env.FIXTURE_DB.prepare(
      'SELECT state, attempts, provider_status, email_id FROM site_mail_outbox WHERE id = ?',
    ).bind(id).first();
    return item ? Response.json(item, { headers }) : new Response(null, { status: 404, headers });
  },
  async scheduled(_controller, env) {
    await runSiteJobs(env, Date.now());
  },
};

export async function runSiteJobs(env, now, deliver = sendFixture, fetcher = fetch) {
  const origin = env.PF_WASI_SITE_JOBS_ORIGIN;
  if (!originFormat.test(origin ?? '') || !/^[a-f0-9]{64}$/.test(env.PF_CRON_SECRET ?? '')
      || !env.PF_MAIL_API_KEY || !env.PF_MAIL_FROM || !env.PF_MAIL_TO || !env.PF_MAIL_SUBJECT) {
    throw new Error('Configure the disposable site and scoped mail sender before enabling its scheduler');
  }
  const db = env.FIXTURE_DB;
  if (await db.prepare('SELECT id FROM site_mail_handoff WHERE id = 1').first()) return;
  try {
    const response = await fetcher(origin + '/site/wp-cron.php', {
      method: 'POST',
      body: '{}',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Pagefeather-WASI-fixture/1.0',
        'X-Pagefeather-Cron': env.PF_CRON_SECRET,
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(3000),
    });
    await response.body?.cancel();
  } catch {
    // A failed response can follow a committed WordPress revision. Read durable state below.
  }
  const fixture = await db.prepare('SELECT snapshot FROM fixture WHERE id = 1').first();
  for (const id of mailIntents(fixture && JSON.parse(fixture.snapshot).wp_options)) {
    await db.prepare('INSERT INTO site_mail_outbox (id, due_at) VALUES (?, ?) ON CONFLICT(id) DO NOTHING')
      .bind(id, now).run();
  }

  // A crash before recording the provider receipt leaves an ambiguous attempt.
  // Keep it visible. SMTP2GO does not deduplicate a new submission of this job.
  await db.prepare("UPDATE site_mail_outbox SET state = 'unknown' WHERE state = 'sending' AND claimed_at < ?")
    .bind(now - expiredClaimMs).run();
  const job = await db.prepare(`UPDATE site_mail_outbox
    SET state = 'sending', attempts = attempts + 1, claimed_at = ?
    WHERE id = (SELECT id FROM site_mail_outbox WHERE state = 'pending' AND due_at <= ? ORDER BY due_at, id LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM site_mail_handoff WHERE id = 1)
    RETURNING id, attempts`).bind(now, now).first();
  if (!job) return;
  const receipt = await deliver(env, 'One message from the scheduled WordPress job.', env.PF_MAIL_SUBJECT + ' ' + job.id);
  // Retry only a definite rate-limit rejection. A timeout or unclear provider response can hide a send.
  const retry = receipt.status === 429 && job.attempts < maxAttempts;
  const state = retry ? 'pending' : receipt.state;
  const due = now + 60_000 * job.attempts;
  await db.prepare(`UPDATE site_mail_outbox SET state = ?, due_at = ?, provider_status = ?, email_id = ?
    WHERE id = ? AND state = 'sending' AND claimed_at = ?`)
    .bind(state, due, receipt.status, receipt.emailId, job.id, now).run();
}
