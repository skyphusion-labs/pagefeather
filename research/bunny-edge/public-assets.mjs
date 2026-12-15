const directories = /^(?:wp-admin|wp-includes|wp-content)\//;
const extensions = /\.(?:avif|css|gif|ico|jpe?g|js|json|mjs|png|svg|webp|woff2?|ttf|otf|eot)$/i;

export function assetKey(pathname) {
	let path;
	try {
		path = decodeURIComponent(pathname.replace(/^\//, ''));
	} catch {
		return null;
	}
	if (!directories.test(path) || !extensions.test(path) ||
		/(?:^|\/)wp-content\/uploads(?:\/|$)/i.test(path) ||
		path.split('/').some((part) => !part || part.startsWith('.') || /[\\\u0000-\u001f\u007f]/.test(part))) {
		return null;
	}
	return path.split('/').map(encodeURIComponent).join('/');
}

export async function servePublicAsset(request, assets, key, fetcher = fetch) {
	const upstream = await fetcher(assets + '/public/' + key, {
		method: request.method, redirect: 'error', signal: AbortSignal.timeout(12000),
	});
	if (!upstream.ok) {
		await upstream.body?.cancel();
		return new Response('Asset unavailable', { status: upstream.status === 404 ? 404 : 502 });
	}
	const headers = new Headers({ 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
	if (upstream.headers.has('content-type')) headers.set('content-type', upstream.headers.get('content-type'));
	if (!upstream.headers.has('content-encoding') && upstream.headers.has('content-length')) {
		headers.set('content-length', upstream.headers.get('content-length'));
	}
	return new Response(upstream.body, { status: 200, headers });
}
