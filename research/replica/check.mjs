import assert from 'node:assert/strict';
import { explain } from './probe.mjs';

for (const [req, expected] of [['q', 'ended-at-reset/2/1'], ['other', 'unavailable']]) {
  const frame = { req, state: 'ended-at-reset', points: 2, undone: 1 };
  const stub = { fetch: async () => Response.json({ frame }) };
  const env = { PHP_RUNTIME: { idFromName: name => name, get: () => stub } };
  const failed = new Response(null, { status: 500, headers: { 'x-pf-req': 'q' } });
  const result = await explain(failed, env);
  assert.equal(result.headers.get('x-trial-frame'), expected);
}
