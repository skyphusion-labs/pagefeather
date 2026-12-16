const headers = { 'Cache-Control': 'private, no-store' };
const snapshotLimit = 256 * 1024;

export default {
  async fetch(request, env) {
    const method = request.method;
    if (new URL(request.url).pathname !== '/fixture' || !['GET', 'POST'].includes(method)) {
      return new Response(null, { status: 404, headers });
    }
    const input = request.headers.get('authorization') ?? '';
    const a = new TextEncoder().encode(input);
    const b = new TextEncoder().encode('Bearer ' + env.PF_DURABLE_SECRET);
    if (a.length !== b.length || !crypto.subtle.timingSafeEqual(a, b)) {
      return new Response(null, { status: 404, headers });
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
};
