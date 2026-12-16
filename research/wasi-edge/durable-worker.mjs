const headers = { 'Cache-Control': 'private, no-store' };
const snapshotLimit = 256 * 1024;

export default {
  async fetch(request, env) {
    const method = request.method;
    const path = new URL(request.url).pathname;
    const methods = path === '/fixture' ? ['GET', 'HEAD', 'POST']
      : path === '/fixture/cron' ? ['GET', 'POST'] : [];
    if (!methods.includes(method)) {
      return new Response(null, { status: 404, headers });
    }
    const input = request.headers.get('authorization') ?? '';
    const a = new TextEncoder().encode(input);
    const b = new TextEncoder().encode('Bearer ' + env.PF_DURABLE_SECRET);
    if (!env.PF_DURABLE_SECRET || a.length !== b.length || !crypto.subtle.timingSafeEqual(a, b)) {
      return new Response(null, { status: 404, headers });
    }
    if (path === '/fixture/cron') {
      return cronConfiguration(request, env.FIXTURE_DB);
    }
    if (method === 'HEAD') {
      const row = await env.FIXTURE_DB.prepare('SELECT revision FROM fixture WHERE id = 1').first();
      return new Response(null, { status: 204, headers: { ...headers, ETag: `"${row?.revision ?? 0}"` } });
    }
    if (method === 'GET') {
      const row = await env.FIXTURE_DB.prepare('SELECT snapshot, revision FROM fixture WHERE id = 1').first();
      return row
        ? new Response(row.snapshot, { headers: { ...headers, 'Content-Type': 'application/json', ETag: `"${row.revision}"` } })
        : new Response(null, { status: 204, headers: { ...headers, ETag: '"0"' } });
    }
    const match = /^"(0|[1-9][0-9]{0,8})"$/.exec(request.headers.get('If-Match') ?? '');
    if (!match) {
      return new Response(null, { status: 428, headers });
    }
    const revision = Number(match[1]);
    const chunks = new Uint8Array(snapshotLimit);
    const reader = request.body?.getReader();
    if (!reader) return new Response(null, { status: 400, headers });
    let length = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (length + value.length >= snapshotLimit) {
        await reader.cancel();
        return new Response(null, { status: 413, headers });
      }
      chunks.set(value, length);
      length += value.length;
    }
    const snapshot = new TextDecoder().decode(chunks.subarray(0, length));
    if (snapshot.length === 0) return new Response(null, { status: 400, headers });
    const database = env.FIXTURE_DB;
    const row = revision === 0
      ? await database.prepare('INSERT INTO fixture (id, snapshot, revision) VALUES (1, ?, 1) ON CONFLICT(id) DO NOTHING RETURNING revision')
        .bind(snapshot).first()
      : await database.prepare('UPDATE fixture SET snapshot = ?, revision = revision + 1 WHERE id = 1 AND revision = ? RETURNING revision')
        .bind(snapshot, revision).first();
    return new Response(null, { status: row ? (revision === 0 ? 201 : 204) : 412, headers });
  },
  async scheduled(controller, env) {
    const db = env.FIXTURE_DB;
    const target = await db.prepare('SELECT origin FROM cron_fixture WHERE id = 1 AND attempts < 18 AND published_at IS NULL').first();
    if (!target) return;
    const url = target.origin + '/wordpress/cron';
    const options = {
      headers: {
        'X-Pagefeather-Probe': env.PF_DURABLE_SECRET,
        'User-Agent': 'Pagefeather-WASI-fixture/1.0',
      },
      redirect: 'manual',
    };
    let status = 0;
    try {
      status = (await fetch(url, { ...options, method: 'POST', body: '' })).status;
    } catch {
      // A network failure can hide a committed WordPress snapshot.
    }
    const published = status === 200 || await confirmPublication(url, options);
    await db.prepare(`UPDATE cron_fixture
      SET attempts = attempts + 1, last_status = ?, scheduled_at = ?,
          published_at = CASE WHEN ? THEN ? ELSE published_at END
      WHERE id = 1`)
      .bind(status, controller.scheduledTime, Number(published), Date.now()).run();
  },
};

async function confirmPublication(url, options) {
  try {
    const response = await fetch(url, options);
    if (!response.ok) return false;
    const state = await response.json();
    return state.post_status === 'publish' && state.runs === 1 && state.next_run === null;
  } catch {
    return false;
  }
}

async function cronConfiguration(request, database) {
  if (request.method === 'GET') {
    const task = await database.prepare('SELECT attempts, last_status, scheduled_at, published_at FROM cron_fixture WHERE id = 1').first();
    return Response.json(task, { headers });
  }
  const origin = await request.text();
  if (!/^https:\/\/pagefeather-wasi-[a-f0-9]{12}(?:-[0-9]+)?\.fastedge\.app$/.test(origin)) {
    return new Response(null, { status: 400, headers });
  }
  const task = await database.prepare('INSERT INTO cron_fixture (id, origin) VALUES (1, ?) ON CONFLICT(id) DO NOTHING RETURNING id')
    .bind(origin).first();
  return new Response(null, { status: task ? 201 : 409, headers });
}
