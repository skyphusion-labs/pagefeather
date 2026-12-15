import { protectedUploadKey, serveUpload } from '../../runtime/upload-scope.mjs';

export function serveBunnyUpload(request, storage, url) {
	return serveUpload(request, { MEDIA: storage }, url, (key) => {
		// Check spelling aliases of the reserved folders without changing the storage key.
		const canonical = key.normalize('NFKC').replace(/\\/g, '/').split('/')
			.map((part) => part.trimStart().replace(/[.\s]+$/u, '')).join('/');
		return protectedUploadKey(key) || protectedUploadKey(canonical);
	});
}

// Adapt the Bunny Storage HTTP API to the media operations used by the PHP bridge.
function objectPath(key, directory, namespace) {
	const parts = (directory && key.endsWith('/') ? key.slice(0, -1) : key).split('/');
	if (parts[0] !== namespace || (!directory && parts.length < 2) ||
		parts.some((part) => !part || part === '.' || part === '..' || /[\\\u0000-\u001f\u007f]/.test(part))) {
		throw new Error(`Invalid Bunny storage key: expected a ${namespace} path`);
	}
	return parts.map(encodeURIComponent).join('/') + (directory ? '/' : '');
}

function responseMetadata(response) {
	const contentRange = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('Content-Range') ?? '');
	if (response.status === 206 && !contentRange) throw new Error('Missing Bunny Storage range metadata');
	const contentType = response.headers.get('Content-Type') || 'application/octet-stream';
	const result = {
		size: Number(contentRange?.[3] ?? response.headers.get('Content-Length')),
		uploaded: new Date(response.headers.get('Last-Modified') ?? 0),
		httpEtag: response.headers.get('ETag') ?? '',
		httpMetadata: { contentType },
		writeHttpMetadata(headers) {
			headers.set('content-type', contentType);
		},
	};
	if (contentRange) {
		const [, first, last] = contentRange;
		result.range = { offset: Number(first), length: Number(last) - Number(first) + 1 };
	}
	return result;
}

export function createBunnyStorage(endpoint, accessKey, fetcher = fetch, namespace = 'uploads') {
	const origin = new URL(endpoint);
	if (origin.protocol !== 'https:' || !/^(?:[a-z]+\.)?storage\.bunnycdn\.com$/.test(origin.hostname) ||
		origin.port || origin.username || origin.password || origin.search || origin.hash ||
		!/^\/[a-z0-9-]+\/$/.test(origin.pathname) || !accessKey) {
		throw new Error('Invalid Bunny Storage configuration');
	}

	async function call(method, key, { directory = false, headers = new Headers(), body } = {}) {
		headers.set('AccessKey', accessKey);
		const response = await fetcher(new URL(objectPath(key, directory, namespace), origin), {
			method, headers, body, redirect: 'error', signal: AbortSignal.timeout(12000),
			...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
		});
		if (response.ok || response.status === 404 || (method === 'GET' && response.status === 304)) return response;
		await response.body?.cancel();
		throw new Error('Bunny Storage ' + method + ' returned HTTP ' + response.status);
	}

	async function get(key, { range, onlyIf } = {}) {
		const headers = new Headers();
		if (range instanceof Headers) {
			for (const name of ['Range', 'If-Range']) {
				if (range.has(name)) headers.set(name, range.get(name));
			}
		} else if (range) {
			const { offset = 0, length } = range;
			const last = offset + length - 1;
			if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) ||
				length < 1 || !Number.isSafeInteger(last)) throw new Error('Invalid Bunny Storage byte range');
			headers.set('Range', 'bytes=' + offset + '-' + last);
		}
		if (onlyIf?.has('If-None-Match')) headers.set('If-None-Match', onlyIf.get('If-None-Match'));
		const response = await call('GET', key, { headers });
		if (response.status === 404) {
			await response.body?.cancel();
			return null;
		}
		const metadata = responseMetadata(response);
		if (response.status === 304) return metadata;
		return { ...metadata, body: response.body, arrayBuffer: () => response.arrayBuffer() };
	}

	return {
		get,
		async head(key) {
			// The storage API rejects HEAD. A one-byte read returns the full file size in Content-Range.
			const file = await get(key, { range: { length: 1 } });
			if (!file) return null;
			await file.body?.cancel();
			const { body, arrayBuffer, ...metadata } = file;
			return metadata;
		},
		async put(key, body, { httpMetadata } = {}) {
			const headers = new Headers({ 'Content-Type': httpMetadata?.contentType || 'application/octet-stream' });
			const response = await call('PUT', key, { body, headers });
			await response.body?.cancel();
			if (response.status !== 201) throw new Error('Bunny Storage PUT did not create the object');
		},
		async delete(key) {
			// Directory deletes require a trailing slash, which objectPath refuses for file keys.
			const response = await call('DELETE', key);
			await response.body?.cancel();
		},
		async list({ prefix, delimiter, limit }) {
			if (delimiter !== '/') throw new Error('Invalid Bunny Storage delimiter');
			const response = await call('GET', prefix, { directory: true });
			if (response.status === 404) await response.body?.cancel();
			const entries = response.status === 404 ? [] : await response.json();
			const objects = [];
			const delimitedPrefixes = [];
			for (const { ObjectName, IsDirectory } of entries.slice(0, limit)) {
				if (IsDirectory) delimitedPrefixes.push(prefix + ObjectName + '/');
				else objects.push({ key: prefix + ObjectName });
			}
			return { objects, delimitedPrefixes, truncated: entries.length > limit };
		},
	};
}
