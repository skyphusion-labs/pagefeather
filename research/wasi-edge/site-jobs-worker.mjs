import durable from './durable-worker.mjs';
import { sendFixture } from './mail-worker.mjs';

const prefix = 'pagefeather_wasi_mail_';
const jobID = /^[a-f0-9]{32}$/;
const originFormat = /^https:\/\/pagefeather-wasi-[a-f0-9]{12}(?:-[0-9]+)?\.fastedge\.app$/;
const headers = { 'Cache-Control': 'private, no-store' };
const expiredClaimMs = 120_000;
const maxAttempts = 3;

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (!path.startsWith('/fixture/site-jobs/')) {
      return durable.fetch(request, env);
    }
    const id = path.slice('/fixture/site-jobs/'.length);
    const encoder = new TextEncoder();
    const given = encoder.encode(request.headers.get('Authorization') ?? '');
    const expected = encoder.encode('Bearer ' + env.PF_DURABLE_SECRET);
    if (request.method !== 'GET' || !jobID.test(id) || !env.PF_DURABLE_SECRET
        || given.length !== expected.length || !crypto.subtle.timingSafeEqual(given, expected)) {
      return new Response(null, { status: 404, headers });
    }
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
  if (!originFormat.test(origin ?? '') || !env.PF_DURABLE_SECRET
      || !env.PF_MAIL_API_KEY || !env.PF_MAIL_FROM || !env.PF_MAIL_TO || !env.PF_MAIL_SUBJECT) {
    throw new Error('Configure the disposable site and scoped mail sender before enabling its scheduler');
  }
  try {
    const response = await fetcher(origin + '/site/wp-cron.php', {
      method: 'POST',
      body: '{}',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Pagefeather-WASI-fixture/1.0',
        'X-Pagefeather-Probe': env.PF_DURABLE_SECRET,
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(3000),
    });
    await response.body?.cancel();
  } catch {
    // A failed response can follow a committed WordPress revision. Read durable state below.
  }
  const db = env.FIXTURE_DB;
  const fixture = await db.prepare('SELECT snapshot FROM fixture WHERE id = 1').first();
  const options = fixture && JSON.parse(fixture.snapshot).wp_options;
  for (const [, name, value] of options || []) {
    if (value !== 'ready' || typeof name !== 'string' || !name.startsWith(prefix)) continue;
    const id = name.slice(prefix.length);
    if (!jobID.test(id)) continue;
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
