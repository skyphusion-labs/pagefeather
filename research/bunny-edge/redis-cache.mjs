import { OC_SEP } from '../../runtime/index/pure.mjs';

const group = 'theme_json' + OC_SEP;
const saltedKey = /^theme_json\0[0-9a-f]{32}\0[^\0]{1,512}$/u;
const maxTtlSeconds = 300;
const maxValueBytes = 256 * 1024;
const maxBatch = 64;

export function redisCacheConfig(env) {
	const endpoint = env.get('UPSTASH_REDIS_REST_URL');
	const token = env.get('UPSTASH_REDIS_REST_TOKEN');
	if (endpoint === undefined && token === undefined) return null;
	const match = /^https:\/\/[a-z0-9-]+\.upstash\.io\/?$/.exec(endpoint ?? '');
	if (!match || !token || !/^[A-Za-z0-9_+=/.-]+$/.test(token)) {
		throw new Error('Bunny Redis cache requires an Upstash HTTPS REST URL and token');
	}
	const namespace = env.get('BUNNY_CACHE_NAMESPACE');
	if (namespace !== undefined && !/^pf-edge-[a-f0-9]{16}:[a-f0-9]{32}$/.test(namespace)) {
		throw new Error('Invalid Bunny cache namespace');
	}
	return { ...(namespace && { namespace }), endpoint: endpoint.replace(/\/$/, ''), token };
}

export function redisCommands({ endpoint, token }, request = fetch) {
	return async (...args) => {
		const response = await request(endpoint, {
			method: 'POST', redirect: 'error', signal: AbortSignal.timeout(500),
			headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
			body: JSON.stringify(args),
		});
		if (!response.ok) {
			await response.body?.cancel();
			throw new Error('Redis HTTP failure');
		}
		const reply = await response.json();
		if (!reply || reply.error || !Object.hasOwn(reply, 'result')) throw new Error('Redis command failed');
		return reply.result;
	};
}

export async function createRedisObjectCache(config, site, request = fetch) {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(site)));
	const fingerprint = new Uint8Array(digest).toHex();
	// Keep release isolation inside one removable hash. Legacy scripts keep their original keys.
	const key = config.namespace ? 'pagefeather:bunny:' + config.namespace + ':theme-json'
		: 'pagefeather:theme-json:v1:' + fingerprint;
	const fieldName = field => config.namespace ? fingerprint + ':' + field : field;
	const send = redisCommands(config, request);
	const command = (op, ...args) => send(op, key, ...args);

	// Stop fetching and populating after a failure in this PHP invocation.
	// Deletes and flushes are rare and still attempt invalidation, each
	// with the same 500 ms deadline.
	return function beginRequest() {
		let failed = false;
		return async function objectCache(op) {
			const batch = Array.isArray(op.k) && op.k.length <= maxBatch
				? op.k.filter((field) => typeof field === 'string' && saltedKey.test(field)) : [];
			try {
				if (!failed && op.op === 'get' && batch.length) {
					const result = await command('HMGET', ...batch.map(fieldName));
					if (!Array.isArray(result) || result.length !== batch.length) throw new Error('Invalid Redis cache response');
					const values = new Map(batch.map((field, i) => [field, result[i]]));
					return { v: op.k.map((field) => {
						const value = values.get(field);
						return typeof value === 'string' && value.length <= maxValueBytes ? value : null;
					}) };
				}
				if (!failed && op.op === 'set' && typeof op.k === 'string' && saltedKey.test(op.k)) {
					if (typeof op.v !== 'string' || op.v.length > maxValueBytes) {
						await command('HDEL', fieldName(op.k));
						return { ok: false };
					}
					const ttl = Number.isSafeInteger(op.ttl) && op.ttl > 0 ? Math.min(op.ttl, maxTtlSeconds) : maxTtlSeconds;
					return { ok: await command('HSETEX', 'EX', ttl, 'FIELDS', 1, fieldName(op.k), op.v) === 1 };
				}
				if (op.op === 'del' && batch.length) return { n: await command('HDEL', ...batch.map(fieldName)) };
				if (op.op === 'flush' || op.op === 'flush_group') {
					if (op.op === 'flush' || op.g === group) await command('DEL');
					return { ok: true };
				}
			} catch {
				failed = true;
				console.log(JSON.stringify({ event: 'bunny-redis-cache-unavailable' }));
			}
			if (op.op === 'get') return { v: [] };
			if (op.op === 'del') return { n: 0 };
			return { ok: false };
		};
	};
}
