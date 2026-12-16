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
      const row = await env.FIXTURE_DB.prepare('SELECT snapshot FROM fixture WHERE id = 1').first();
      return row
        ? new Response(row.snapshot, { headers: { ...headers, 'Content-Type': 'application/json' } })
        : new Response(null, { status: 204, headers });
    }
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
    const row = await env.FIXTURE_DB
      .prepare('INSERT INTO fixture (id, snapshot) VALUES (1, ?) ON CONFLICT(id) DO NOTHING RETURNING id')
      .bind(snapshot).first();
    return new Response(null, { status: row ? 201 : 409, headers });
  },
};
