// The temporary Worker of the D1 race test. It runs the store with the real D1
// binding. Never deploy it as a part of the management service.
import { ungatedD1Driver } from '../d1-driver.mjs';
import { callStore, MARK } from './call.mjs';

export default {
  async fetch(request, env) {
    const reply = await answer(request, env);
    reply.headers.set(MARK, '1');
    return reply;
  },
};

async function answer(request, env) {
  // RACE_END is a time in milliseconds that the harness sends at upload. After
  // it, or without it, this Worker is of no use, also if its delete failed.
  if (!env.RACE_KEY || request.headers.get('authorization') !== 'Bearer ' + env.RACE_KEY ||
      !(Date.now() < Number(env.RACE_END))) {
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
  // The store hides the cause of a failure, so the Worker reports it beside the value.
  const causes = [];
  const watch = name => async input => {
    try { return await driver[name](input); }
    catch (error) {
      const message = String(error.cause?.message ?? error.message).slice(0, 300);
      if (!/constraint/i.test(message)) causes.push(message);
      throw error;
    }
  };
  try {
    const value = op === 'store' ? await callStore({ work: driver.work, atomic: watch('atomic'), read: watch('read') }, body)
      : op === 'info' ? { colo: request.cf?.colo ?? null, database: (await env.DB.prepare('SELECT 1').all()).meta.served_by_region ?? null }
      : op === 'atomic' || op === 'read' ? await driver[op](body) : null;
    return Response.json({ ok: true, value, written, causes });
  } catch (error) {
    return Response.json({ ok: false, kind: error.kind ?? 'unknown', message: String(error.cause?.message ?? error.message).slice(0, 300), written });
  }
}
