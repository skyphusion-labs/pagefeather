export default {
  async fetch(request, env) {
    const method = request.method;
    if (new URL(request.url).pathname !== '/fixture' || !['GET', 'POST'].includes(method)) {
      return new Response(null, { status: 404 });
    }
    const input = request.headers.get('authorization') ?? '';
    const a = new TextEncoder().encode(input);
    const b = new TextEncoder().encode('Bearer ' + env.PF_DURABLE_SECRET);
    if (a.length !== b.length || !crypto.subtle.timingSafeEqual(a, b)) {
      return new Response(null, { status: 404 });
    }
    const sql = method === 'POST'
      ? "INSERT INTO fixture (id, title) VALUES (1, 'Pagefeather edge write') ON CONFLICT(id) DO UPDATE SET title = excluded.title RETURNING title"
      : 'SELECT title FROM fixture WHERE id = 1';
    const row = await env.FIXTURE_DB.prepare(sql).first();
    return Response.json({ title: row?.title ?? null }, { headers: { 'Cache-Control': 'private, no-store' } });
  },
};
