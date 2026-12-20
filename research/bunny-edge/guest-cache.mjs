import { redisCommands } from './redis-cache.mjs';
import { b64decode, b64encode } from '../../runtime/index/pure.mjs';

const marker = 'x-pagefeather-guest-cacheable';
const ttl = 30;
const maxStoredLength = 360_000;
const epochPattern = /^[a-f0-9-]{36}$/;
const variantHeaders = ['accept', 'accept-language', 'user-agent'];
// These headers are used by browsers and Bunny's front end. They never reach
// PHP on a request eligible to populate the cache.
const transportHeaders = new Set([
	...variantHeaders, 'accept-encoding', 'cache-control', 'pragma', 'host', 'via', 'connection',
	'priority', 'upgrade-insecure-requests', 'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform',
	'sec-fetch-dest', 'sec-fetch-mode', 'sec-fetch-site', 'sec-fetch-user',
	'cdn-connectionid', 'cdn-host', 'cdn-ja4', 'cdn-loopcount', 'cdn-mobiledevice', 'cdn-proxyver',
	'cdn-pullzoneid', 'cdn-requestcountrycode', 'cdn-requestid', 'cdn-requeststatecode', 'cdn-serverid',
	'cdn-serverzone', 'x-forwarded-for', 'x-forwarded-proto', 'x-real-ip',
]);

export function guestHeaders(headers) {
	return Object.fromEntries(variantHeaders.filter((name) => headers.has(name)).map((name) => [name, headers.get(name)]));
}

export function guestRequest(request, url) {
	return request.method === 'GET' && !url.search && /^\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]*$/i.test(url.pathname)
		&& !/^\/(?:wp-admin|wp-json|_jobs|_ops)(?:\/|$)/i.test(url.pathname)
		&& [...request.headers.keys()].every((name) => transportHeaders.has(name))
		&& !/no-cache|no-store|max-age\s*=\s*0/i.test(request.headers.get('cache-control') ?? '')
		&& !/no-cache/i.test(request.headers.get('pragma') ?? '');
}

export function allowGuestResponse(status, headers, size) {
	const varies = (headers.get('vary') ?? '').toLowerCase().split(',').map((name) => name.trim());
	return status === 200 && size <= 256 * 1024 && headers.get(marker) === '1'
		&& /^text\/html(?:\s*;|$)/i.test(headers.get('content-type') ?? '')
		&& !headers.has('set-cookie') && !headers.has('location') && !headers.has('content-encoding')
		&& varies.every((name) => !name || name === 'accept-encoding')
		&& !/private|no-cache|no-store|(?:s-)?max-age\s*=\s*0/i.test(headers.get('cache-control') ?? '');
}

export function guestResponse(response, result) {
	const headers = new Headers(response.headers);
	headers.delete(marker);
	headers.set('cache-control', 'private, no-store');
	headers.set('x-pagefeather-guest-cache', result);
	return new Response(response.body, { status: response.status, headers });
}

export async function guestCache({ origin, salt, redis, cacheRelease }, request = fetch) {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([origin, salt])));
	const name = redis.namespace ? 'pagefeather:bunny:' + redis.namespace + ':guest'
		: 'pagefeather:guest:v2:' + new Uint8Array(digest).toHex();
	const command = redisCommands(redis, request);
	return {
		async lookup(url, headers) {
			const representation = JSON.stringify(guestHeaders(headers));
			if (representation.length > 768) return null;
			let epoch = await command('GET', name);
			if (epoch === null) {
				const fresh = crypto.randomUUID();
				const initialized = await command('SET', name, fresh, 'NX');
				epoch = initialized === 'OK' ? fresh : await command('GET', name);
			}
			if (!epochPattern.test(epoch ?? '')) throw new Error('Invalid guest cache epoch');
			const hash = new Uint8Array(await crypto.subtle.digest('SHA-256',
				new TextEncoder().encode(JSON.stringify([...(redis.namespace ? [origin, salt] : []), cacheRelease, epoch, url.pathname, representation]))));
			const variant = hash.toHex();
			// Bound Redis usage across all request variants, releases and generations.
			const key = name + ':' + (hash[0] % 32);
			const cached = await command('GET', key);
			let response;
			if (typeof cached === 'string' && cached.length <= maxStoredLength) {
				const stored = JSON.parse(cached);
				if (stored.variant === variant) {
					const headers = new Headers(stored.headers);
					const bytes = b64decode(stored.body);
					if (allowGuestResponse(200, headers, bytes.length)) response = new Response(bytes, { headers });
				}
			}
			return {
				response,
				async store(headers, body) {
					const stored = new Headers(headers);
					stored.set(marker, '1');
					const entry = JSON.stringify({ variant, headers: [...stored], body: b64encode(body) });
					if (new TextEncoder().encode(entry).byteLength > maxStoredLength) return false;
					if (await command('SET', key, entry, 'EX', ttl) !== 'OK') throw new Error('Guest cache write failed');
					return true;
				},
			};
		},
		async invalidate() {
			if (await command('SET', name, crypto.randomUUID()) !== 'OK') throw new Error('Guest cache invalidation failed');
		},
	};
}

export function stripGuestMarker(headers) {
	headers.delete(marker);
}
