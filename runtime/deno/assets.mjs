import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const types = new Map([
	['.css', 'text/css'], ['.js', 'application/javascript'], ['.mjs', 'application/javascript'],
	['.json', 'application/json'], ['.map', 'application/json'], ['.html', 'text/html'],
	['.txt', 'text/plain'], ['.xml', 'application/xml'],
	['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.gif', 'image/gif'],
	['.webp', 'image/webp'], ['.svg', 'image/svg+xml'], ['.ico', 'image/x-icon'],
	['.woff', 'font/woff'], ['.woff2', 'font/woff2'], ['.ttf', 'font/ttf'], ['.eot', 'application/vnd.ms-fontobject'],
]);

export async function publicAssets(rootUrl) {
	const root = await Deno.realPath(fileURLToPath(rootUrl));
	return async (request, pathname) => {
		if (request.method !== 'GET' && request.method !== 'HEAD') return null;
		let name;
		try {
			name = decodeURIComponent(pathname);
		} catch {
			return null;
		}
		if (name.includes('\\') || name.includes('\0') ||
			name.split('/').some((part) => part.startsWith('.')) ||
			/\.php$/i.test(name) || name === '/_headers' || name.startsWith('/wp-content/uploads/')) return null;

		try {
			const path = await Deno.realPath(resolve(root, '.' + name));
			const child = relative(root, path);
			if (!child || child === '..' || child.startsWith('..' + sep) || isAbsolute(child) ||
				child.split(sep).some((part) => part.startsWith('.')) ||
				/\.php$/i.test(child) || child === '_headers') return null;
			const info = await Deno.stat(path);
			if (!info.isFile) return null;
			const headers = {
				'content-type': types.get(extname(child).toLowerCase()) || 'application/octet-stream',
				'content-length': String(info.size),
				'x-content-type-options': 'nosniff',
			};
			if (request.method === 'HEAD') return new Response(null, { headers });
			const file = await Deno.open(path);
			return new Response(file.readable, { headers });
		} catch (error) {
			if (error instanceof Deno.errors.NotFound || error instanceof Deno.errors.NotADirectory) return null;
			throw error;
		}
	};
}
