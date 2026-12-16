const headers = { 'Cache-Control': 'private, no-store' };

export default {
  async fetch(request, env, context) {
    const method = request.method;
    if (new URL(request.url).pathname !== '/fixture/mail' || !['GET', 'POST'].includes(method)) {
      return new Response(null, { status: 404, headers });
    }
    const encoder = new TextEncoder();
    const input = encoder.encode(request.headers.get('authorization') ?? '');
    const expected = encoder.encode('Bearer ' + env.PF_DURABLE_SECRET);
    if (!env.PF_DURABLE_SECRET || input.length !== expected.length
        || !crypto.subtle.timingSafeEqual(input, expected)) {
      return new Response(null, { status: 404, headers });
    }

    const database = env.FIXTURE_DB;
    if (method === 'GET') {
      const receipt = await database.prepare('SELECT state, provider_status, email_id FROM mail_fixture WHERE id = 1').first();
      return Response.json(receipt, { headers });
    }
    let message;
    try {
      message = await request.json();
    } catch {
      return new Response(null, { status: 400, headers });
    }
    if (message?.subject !== 'Pagefeather WASI fixture'
        || message?.text_body !== 'One authorized disposable fixture message.') {
      return new Response(null, { status: 400, headers });
    }

    const reservation = await database
      .prepare("INSERT INTO mail_fixture (id, state) VALUES (1, 'reserved') ON CONFLICT(id) DO NOTHING RETURNING id")
      .first();
    if (!reservation) return new Response(null, { status: 409, headers });

    context.waitUntil(recordSubmission(database, env, message.text_body));
    return new Response(null, { status: 202, headers });
  },
};

async function recordSubmission(database, env, body) {
  // Keep the reservation if the provider response is lost. The unique
  // subject can be reconciled through provider activity without a resend.
  const receipt = await sendFixture(env, body);
  await database.prepare('UPDATE mail_fixture SET state = ?, provider_status = ?, email_id = ? WHERE id = 1')
    .bind(receipt.state, receipt.status, receipt.emailId).run();
}

export async function sendFixture(env, body, subject = env.PF_MAIL_SUBJECT) {
  let status = null;
  try {
    const reply = await fetch('https://api.smtp2go.com/v3/email/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Smtp2go-Api-Key': env.PF_MAIL_API_KEY },
      redirect: 'manual',
      body: JSON.stringify({
        sender: env.PF_MAIL_FROM,
        to: [env.PF_MAIL_TO],
        subject,
        text_body: body,
      }),
    });
    status = reply.status;
    if (status === 429) return { state: 'rejected', status, emailId: null };
    const { data } = await reply.json();
    if (reply.ok && data?.succeeded === 1 && data.failed === 0 && typeof data.email_id === 'string') {
      return { state: 'submitted', status, emailId: data.email_id };
    }
    if ((status >= 400 && status < 500) || (data?.succeeded === 0 && data.failed === 1)) {
      return { state: 'rejected', status, emailId: null };
    }
  } catch {
    // The reservation still blocks a duplicate if the provider sent the message.
  }
  return { state: 'unknown', status, emailId: null };
}
