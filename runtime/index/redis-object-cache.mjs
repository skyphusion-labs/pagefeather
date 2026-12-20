// The Redis (Upstash REST) store of the persistent object cache (pagefeather#3357, #3358; moved here from
// research/checkout-cache/adapter.patch). Used only when OBJECT_CACHE_BACKEND = redis, and only for groups PHP already
// persists (ocL2Allowed gates it as it gates KV). It builds no key: the key function is in pure.mjs, and this module takes a
// hash and a field from it. Layout: one hash per group, one field per entry, a TTL per field (HSETEX). The options drop is
// one DEL of one exact hash: no SCAN, no pattern, a cost that does not depend on the other sites on the database.
// What this module never does: put the URL, the token, a key or a reply in an error, a log line or a header (every error is
// a RedisCacheError with a code from the closed set below), follow a redirect, or accept a reply that is not a string
// under the cap as a hit.
import { OBJECT_CACHE_MAX_BYTES } from '../object-cache-cap.mjs';

export const REDIS_TIMEOUT_MS = 1500; // per call
export const REDIS_MAX_REPLY_CHARS = OBJECT_CACHE_MAX_BYTES / 4; // the largest value ocStore keeps (n > cap / 4 is refused)
// SM-22: the per-request bound on Redis READS (object-cache.mjs redisCall). PHP sets how many keys one get op carries, so the
// cost is bounded here, not by the caller: at most this many calls, and no new read once this much read time is spent.
export const REDIS_READS_PER_REQUEST = 8;
export const REDIS_READ_BUDGET_MS = 3000;
export const REDIS_READ_WORST_CASE_MS = Math.min(REDIS_READS_PER_REQUEST * REDIS_TIMEOUT_MS, REDIS_READ_BUDGET_MS + REDIS_TIMEOUT_MS);
// The body is read with a cap before it is parsed: a JSON string escapes to at most 6 bytes a char, plus the envelope.
export const REDIS_MAX_BODY_BYTES = REDIS_MAX_REPLY_CHARS * 6 + 1024;
export const REDIS_ENDPOINT_RE = /^https:\/\/[a-z0-9-]+\.upstash\.io\/?$/;
export const REDIS_TOKEN_RE = /^[A-Za-z0-9_+=/.-]{1,512}$/;
// The closed set of error codes. Anything else is 'internal'.
export const REDIS_CODES = Object.freeze(['endpoint', 'timeout', 'network', 'http', 'reply', 'command', 'internal']);
export class RedisCacheError extends Error {
	constructor(code) { super('redis-' + code); this.code = REDIS_CODES.includes(code) ? code : 'internal'; }
}
// The endpoint and token of this Worker, or null (L2 off). The token is a Worker secret; neither is ever logged.
export function redisConfig(env) {
	const url = env && env.UPSTASH_REDIS_REST_URL, token = env && env.UPSTASH_REDIS_REST_TOKEN;
	if (typeof url !== 'string' || typeof token !== 'string') return null;
	if (!REDIS_ENDPOINT_RE.test(url) || !REDIS_TOKEN_RE.test(token)) return null;
	return { endpoint: url.replace(/\/$/, ''), token };
}
async function readCapped(response) {
	if (!response.body) {
		const t = await response.text();
		if (t.length > REDIS_MAX_BODY_BYTES) throw new RedisCacheError('reply');
		return t;
	}
	const reader = response.body.getReader(), dec = new TextDecoder();
	let n = 0, text = '';
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		n += value.byteLength;
		if (n > REDIS_MAX_BODY_BYTES) { try { await reader.cancel(); } catch {} throw new RedisCacheError('reply'); }
		text += dec.decode(value, { stream: true });
	}
	return text + dec.decode();
}
async function command(cfg, args) {
	let response;
	try {
		response = await globalThis.fetch(cfg.endpoint, {
			method: 'POST',
			headers: { Authorization: 'Bearer ' + cfg.token, 'Content-Type': 'application/json' },
			body: JSON.stringify(args),
			redirect: 'manual',
			signal: AbortSignal.timeout(REDIS_TIMEOUT_MS),
		});
	} catch (e) {
		throw new RedisCacheError(e && e.name === 'TimeoutError' ? 'timeout' : 'network');
	}
	if (!response.ok) throw new RedisCacheError('http'); // a 3xx is not ok with redirect: manual
	let payload;
	try { payload = JSON.parse(await readCapped(response)); } catch { throw new RedisCacheError('reply'); }
	if (!payload || typeof payload !== 'object' || payload.error || !Object.hasOwn(payload, 'result')) throw new RedisCacheError('command');
	return payload.result;
}
// A hit is a string under the cap. A number, an array, an object or a long string is a miss (the database answers).
export async function redisGet(env, hash, field) {
	const cfg = redisConfig(env);
	if (!cfg) throw new RedisCacheError('endpoint');
	const r = await command(cfg, ['HGET', hash, field]);
	return typeof r === 'string' && r.length <= REDIS_MAX_REPLY_CHARS ? r : null;
}
export async function redisSet(env, hash, field, value, ttlS) {
	const cfg = redisConfig(env);
	if (!cfg) throw new RedisCacheError('endpoint');
	await command(cfg, ['HSETEX', hash, 'EX', ttlS, 'FIELDS', 1, field, value]);
}
export async function redisDel(env, hash, field) {
	const cfg = redisConfig(env);
	if (!cfg) throw new RedisCacheError('endpoint');
	await command(cfg, ['HDEL', hash, field]);
}
// The options drop: one DEL of one exact hash of this site.
export async function redisDropHash(env, hash) {
	const cfg = redisConfig(env);
	if (!cfg) throw new RedisCacheError('endpoint');
	await command(cfg, ['DEL', hash]);
}
