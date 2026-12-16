const headers = { 'Cache-Control': 'private, no-store' };
const snapshotLimit = 256 * 1024;
const assetLimit = 64 * 1024;

async function readLimitedBody(request, limit) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const bytes = new Uint8Array(limit);
  let length = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (length + value.length > limit) {
      await reader.cancel();
      return null;
    }
    bytes.set(value, length);
    length += value.length;
  }
  return bytes.subarray(0, length);
}

async function assetChecksum(content) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', content)),
    byte => byte.toString(16).padStart(2, '0')).join('');
}

function saveSnapshot(database, snapshot, revision) {
  return revision === 0
    ? database.prepare('INSERT INTO fixture (id, snapshot, revision) VALUES (1, ?, 1) ON CONFLICT(id) DO NOTHING RETURNING revision')
      .bind(snapshot)
    : database.prepare('UPDATE fixture SET snapshot = ?, revision = revision + 1 WHERE id = 1 AND revision = ? RETURNING revision')
      .bind(snapshot, revision);
}

async function saveSnapshotWithAsset(request, database, digest, revision) {
  const payload = await readLimitedBody(request, snapshotLimit + assetLimit);
  if (!payload) return new Response(null, { status: 413, headers });

  // Compact snapshot JSON, one LF, then the original file bytes.
  const boundary = payload.indexOf(10);
  if (boundary <= 0 || boundary >= snapshotLimit) return new Response(null, { status: 400, headers });
  const content = payload.subarray(boundary + 1);
  if (!content.length || content.length > assetLimit || await assetChecksum(content) !== digest) {
    return new Response(null, { status: 400, headers });
  }
  const snapshot = new TextDecoder().decode(payload.subarray(0, boundary));
  const insert = database.prepare(`INSERT INTO site_asset (digest, content)
    SELECT ?, ? WHERE COALESCE((SELECT revision FROM fixture WHERE id = 1), 0) = ?
    ON CONFLICT (digest) DO NOTHING`).bind(digest, content, revision);
  const [, updated] = await database.batch([insert, saveSnapshot(database, snapshot, revision)]);
  return new Response(null, { status: updated.results.length ? (revision === 0 ? 201 : 204) : 412, headers });
}

async function siteAsset(request, database, digest) {
  if (request.method === 'GET') {
    const row = await database.prepare('SELECT content FROM site_asset WHERE digest = ?').bind(digest).first();
    return row
      ? new Response(Uint8Array.from(row.content), { headers: { ...headers, 'Content-Type': 'application/octet-stream' } })
      : new Response(null, { status: 404, headers });
  }

  if (!request.body) return new Response(null, { status: 400, headers });
  const content = await readLimitedBody(request, assetLimit);
  if (!content) return new Response(null, { status: 413, headers });
  if (content.length === 0 || await assetChecksum(content) !== digest) return new Response(null, { status: 400, headers });
  const row = await database.prepare(
    'INSERT INTO site_asset (digest, content) VALUES (?, ?) ON CONFLICT (digest) DO NOTHING RETURNING digest',
  ).bind(digest, content).first();
  return new Response(null, { status: row ? 201 : 204, headers });
}

export default {
  async fetch(request, env) {
    const method = request.method;
    const path = new URL(request.url).pathname;
    const asset = /^\/fixture\/asset\/([0-9a-f]{64})$/.exec(path);
    const assetCommit = /^\/fixture\/commit\/([0-9a-f]{64})$/.exec(path);
    const methods = path === '/fixture' ? ['GET', 'HEAD', 'POST']
      : assetCommit ? ['POST']
        : path === '/fixture/cron' || asset ? ['GET', 'POST'] : [];
    if (!methods.includes(method)) {
      return new Response(null, { status: 404, headers });
    }
    const input = request.headers.get('authorization') ?? '';
    const a = new TextEncoder().encode(input);
    const b = new TextEncoder().encode('Bearer ' + env.PF_DURABLE_SECRET);
    if (!env.PF_DURABLE_SECRET || a.length !== b.length || !crypto.subtle.timingSafeEqual(a, b)) {
      return new Response(null, { status: 404, headers });
    }
    if (asset) return siteAsset(request, env.FIXTURE_DB, asset[1]);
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
    if (!request.body) return new Response(null, { status: 400, headers });
    if (assetCommit) return saveSnapshotWithAsset(request, env.FIXTURE_DB, assetCommit[1], revision);
    const chunks = await readLimitedBody(request, snapshotLimit - 1);
    if (!chunks) return new Response(null, { status: 413, headers });
    const snapshot = new TextDecoder().decode(chunks);
    if (snapshot.length === 0) return new Response(null, { status: 400, headers });
    const row = await saveSnapshot(env.FIXTURE_DB, snapshot, revision).first();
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
