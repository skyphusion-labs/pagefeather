// The temporary Worker of the D1 race test. It runs the store with the real D1
// binding. Never deploy it as a part of the management service.
import { ungatedD1Driver } from '../d1-driver.mjs';
import { callStore } from './call.mjs';

export default {
  async fetch(request, env) {
    if (!env.RACE_KEY || request.headers.get('authorization') !== 'Bearer ' + env.RACE_KEY) {
      return new Response('Forbidden', { status: 403 });
    }
    const { op, body } = await request.json();
    let written = 0;
    const driver = ungatedD1Driver({
      prepare: sql => env.DB.prepare(sql),
      async batch(statements) {
        const replies = await env.DB.batch(statements);
        for (const { meta } of replies) written += meta.rows_written ?? 0;
        if (body?.lose) throw new Error('The test dropped this reply');
        return replies;
      },
    });
    try {
      const value = op === 'store' ? await callStore(driver, body)
        : op === 'info' ? { colo: request.cf?.colo ?? null, database: (await env.DB.prepare('SELECT 1').all()).meta.served_by_region ?? null }
        : op === 'atomic' || op === 'read' ? await driver[op](body) : null;
      return Response.json({ ok: true, value, written });
    } catch (error) {
      return Response.json({ ok: false, kind: error.kind ?? 'unknown', message: String(error.cause?.message ?? error.message).slice(0, 300), written });
    }
  },
};
