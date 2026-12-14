import { storeRequestSide } from '../../runtime/page-copy.mjs';

export function applyBrowserCachePolicy(request, status, headers) {
	const eligible = storeRequestSide(request, new URL(request.url), {}) &&
		!request.headers.has('upgrade') && !headers.has('set-cookie') && [200, 301, 304].includes(status);
	if (eligible) return;

	const directives = (headers.get('cache-control') ?? '').toLowerCase().split(',').map((part) => part.trim());
	if (!['private', 'no-store', 'no-cache'].every((value) => directives.includes(value)) || directives.includes('public')) {
		headers.set('cache-control', 'private, no-store, no-cache, max-age=0');
	}
}
