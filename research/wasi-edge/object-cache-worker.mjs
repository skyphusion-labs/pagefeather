import { createRedisObjectCache, redisCacheConfig } from '../bunny-edge/redis-cache.mjs';

const headers = { 'Cache-Control': 'private, no-store' };
const limit = 256 * 1024;

export default {
  async fetch(request, env) {
    const origin = new URL(request.url);
    const secret = env.PF_DURABLE_SECRET;
    const a = new TextEncoder().encode(request.headers.get('Authorization') ?? '');
    const b = new TextEncoder().encode('Bearer ' + secret);
    if (origin.pathname !== '/fixture/object-cache' || request.method !== 'POST'
        || !secret || a.length !== b.length || !crypto.subtle.timingSafeEqual(a, b)) {
      return new Response(null, { status: 404, headers });
    }

    const reader = request.body?.getReader();
    if (!reader) return new Response(null, { status: 400, headers });
    const data = new Uint8Array(limit);
    let length = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.length >= limit) {
        await reader.cancel();
        return new Response(null, { status: 413, headers });
      }
      data.set(value, length);
      length += value.length;
    }

    let op;
    try {
      op = JSON.parse(new TextDecoder().decode(data.subarray(0, length))).oc;
    } catch {
      return new Response(null, { status: 400, headers });
    }
    if (!op || typeof op.op !== 'string') return new Response(null, { status: 400, headers });
    const config = redisCacheConfig(new Map([
      ['UPSTASH_REDIS_REST_URL', env.UPSTASH_REDIS_REST_URL],
      ['UPSTASH_REDIS_REST_TOKEN', env.UPSTASH_REDIS_REST_TOKEN],
    ]));
    if (!config) return new Response(null, { status: 503, headers });
    // Return redirects to the adapter as errors without forwarding the Redis token.
    const direct = (url, options) => fetch(url, { ...options, redirect: 'manual' });
    const begin = await createRedisObjectCache(config, [origin.origin, 'wasi-fixture'], direct);
    return Response.json(await begin()(op), { headers });
  },
};
