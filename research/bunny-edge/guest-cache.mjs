import { redisCommands } from './redis-cache.mjs';
import { b64decode, b64encode } from '../../runtime/index/pure.mjs';

const marker = 'x-pagefeather-guest-cacheable';
const ttl = 30;
const maxStoredLength = 360_000;
const epochPattern = /^[a-f0-9-]{36}$/;
const bypassHeader = /^(?:cookie|authorization|proxy-authorization|cart-token|nonce|x-wp-nonce|x-requested-with|range|if-.+|x-http-method|x-http-method-override|x-method-override)$/i;

export function guestRequest(request, url) {
	return request.method === 'GET' && !url.search && /^\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]*$/i.test(url.pathname)
		&& !/^\/(?:wp-admin|wp-json|_jobs|_ops)(?:\/|$)/i.test(url.pathname)
		&& ![...request.headers.keys()].some((name) => bypassHeader.test(name))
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
	const name = 'pagefeather:guest:v1:' + new Uint8Array(digest).toHex();
	const command = redisCommands(redis, request);
	return {
		async lookup(url, headers) {
			const representation = JSON.stringify(['accept', 'accept-language', 'user-agent'].map((header) => headers.get(header)));
			if (representation.length > 768) return null;
			let epoch = await command('GET', name);
			if (epoch === null) {
				const fresh = crypto.randomUUID();
				const initialized = await command('SET', name, fresh, 'NX');
				epoch = initialized === 'OK' ? fresh : await command('GET', name);
			}
			if (!epochPattern.test(epoch ?? '')) throw new Error('Invalid guest cache epoch');
			const variant = new Uint8Array(await crypto.subtle.digest('SHA-256',
				new TextEncoder().encode(url.pathname + '\n' + representation))).toHex();
			const key = [name, cacheRelease, epoch, variant].join(':');
			const cached = await command('GET', key);
			let response;
			if (typeof cached === 'string' && cached.length <= maxStoredLength) {
				const stored = JSON.parse(cached);
				const headers = new Headers(stored.headers);
				const bytes = b64decode(stored.body);
				if (allowGuestResponse(200, headers, bytes.length)) response = new Response(bytes, { headers });
			}
			return {
				response,
				async store(headers, body) {
					const stored = new Headers(headers);
					stored.set(marker, '1');
					const entry = JSON.stringify({ headers: [...stored], body: b64encode(body) });
					if (entry.length > maxStoredLength) return false;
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
