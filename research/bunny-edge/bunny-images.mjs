import { imageSize } from '../../runtime/node_modules/image-size/dist/esm/index.js';
import { b64encode } from '../../runtime/index/pure.mjs';
import { protectedUploadKey } from '../../runtime/upload-scope.mjs';
import { createBunnyStorage } from './bunny-storage.mjs';

const formats = new Map([['image/jpeg', 'jpg'], ['image/png', 'png'], ['image/webp', 'webp'], ['image/gif', 'gif']]);
const maxPreviewBytes = 2 * 1024 * 1024;
const maxImageBytes = 10 * 1024 * 1024;

function isImageKey(key) {
	return typeof key === 'string' && /^uploads\/(?:[^/]+\/)*[^/]+$/.test(key) &&
		!key.split('/').some((part) => part === '.' || part === '..' || /[\\\u0000-\u001f\u007f]/.test(part)) &&
		!protectedUploadKey(key.normalize('NFKC').replace(/\\/g, '/').split('/').map((part) => part.trim().replace(/\.+$/, '')).join('/'));
}

function integer(value, min = 1, max = 16384) {
	if (!Number.isInteger(value) || value < min || value > max) throw new Error('Invalid image transform value');
	return value;
}

export function optimizerPasses(ops) {
	if (!Array.isArray(ops) || ops.length > 8) throw new Error('Invalid image transform list');
	const passes = [];
	let current = new URLSearchParams();
	let previous = -1;
	for (const op of ops) {
		let order;
		const params = new URLSearchParams();
		if (op?.trim) {
			const { width, height, left, top } = op.trim;
			params.set('crop', [integer(width), integer(height), integer(left, 0), integer(top, 0)].join(','));
			order = 0;
		} else if (op?.fit === 'squeeze') {
			params.set('width', integer(op.width));
			params.set('height', integer(op.height));
			order = 1;
		} else if ([90, 180, 270].includes(op?.rotate)) {
			params.set('rotate', op.rotate);
			order = 2;
		} else if (['h', 'v', 'hv'].includes(op?.flip)) {
			if (op.flip.includes('h')) params.set('flop', 'true');
			if (op.flip.includes('v')) params.set('flip', 'true');
			// Combine rotation and reflection only when their order is unambiguous.
			order = 2;
		} else {
			throw new Error('Unsupported image transform');
		}
		if (order <= previous) {
			passes.push(current);
			current = new URLSearchParams();
		}
		for (const [key, value] of params) current.set(key, value);
		previous = order;
	}
	passes.push(current);
	return passes;
}

async function signedUrl(url, key, params) {
	const expires = Math.floor(Date.now() / 1000) + 120;
	params.sort();
	const data = [...params].map(([name, value]) => name + '=' + value).join('&');
	const message = new TextEncoder().encode(url.pathname + expires + data);
	const hash = new Uint8Array(await crypto.subtle.sign('HMAC', key, message));
	const token = b64encode(hash).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
	url.search = params.toString();
	url.searchParams.set('expires', String(expires));
	url.searchParams.set('token', 'HS256-' + token);
	return url;
}

async function imageBytes(body, size) {
	if (!body || size > maxImageBytes) {
		await body?.cancel();
		throw new Error('Image exceeds the Bunny transform byte limit or has no body');
	}
	const reader = body.getReader();
	const chunks = [];
	let length = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			length += value.byteLength;
			if (length > maxImageBytes) {
				await reader.cancel();
				throw new Error('Image exceeds the Bunny transform byte limit');
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	if (!length) throw new Error('Optimizer returned an empty image');
	const bytes = new Uint8Array(length);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

export function createBunnyImages(origin, token, staging, media, fetcher = fetch) {
	if (!/^https:\/\/[a-z0-9-]+\.b-cdn\.net\/?$/.test(origin ?? '') || !token || !staging || !media) {
		throw new Error('Invalid Bunny Optimizer configuration');
	}
	let ready;
	const request = (url) => fetcher(url, {
		method: 'GET', redirect: 'error', signal: AbortSignal.timeout(12000),
	});
	async function validateOrigin() {
		const probe = await request(new URL('/optimizer-stage/' + crypto.randomUUID() + '.png', origin));
		await probe.body?.cancel();
		if (probe.status !== 403 && probe.status !== 401) {
			throw new Error('Bunny Optimizer origin must require access tokens');
		}
		return crypto.subtle.importKey('raw', new TextEncoder().encode(token), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	}

	return async function render(job) {
		if (!isImageKey(job.src) || (job.dest !== undefined && !isImageKey(job.dest)) ||
			!formats.has(job.format) || (!job.dest && job.body !== true)) {
			throw new Error('Invalid Bunny image job');
		}
		const width = integer(job.width);
		const height = integer(job.height);
		const passes = optimizerPasses(job.ops);
		const final = passes.at(-1);
		if (job.quality !== undefined) final.set('quality', integer(job.quality, 1, 100));
		const signingKey = await (ready ??= validateOrigin().catch((error) => { ready = undefined; throw error; }));
		const source = await media.get(job.src);
		if (!source) throw new Error('Bunny image source was not found');
		let type = job.sourceFormat;
		if (!formats.has(type)) {
			await source.body?.cancel();
			throw new Error('Unsupported Bunny image source format');
		}
		let bytes = await imageBytes(source.body, source.size);
		if (imageSize(bytes).type !== formats.get(type)) throw new Error('Unexpected Bunny image source format');
		for (const params of passes) {
			const expected = params === final ? job.format : type;
			const outputType = formats.get(expected);
			params.set('format', outputType === 'jpg' ? 'jpeg' : outputType);
			const key = 'optimizer-stage/' + crypto.randomUUID() + '.' + formats.get(type);
			try {
				await staging.put(key, bytes, { httpMetadata: { contentType: type } });
				const url = await signedUrl(new URL('/' + key, origin), signingKey, params);
				const response = await request(url);
				if (!response.ok || response.headers.get('content-type')?.split(';', 1)[0] !== expected) {
					await response.body?.cancel();
					throw new Error('Bunny Optimizer did not return the requested image type');
				}
				bytes = await imageBytes(response.body, Number(response.headers.get('content-length')));
				const actual = imageSize(bytes);
				if (actual.type !== outputType || (params === final && (actual.width !== width || actual.height !== height))) {
					throw new Error('Bunny Optimizer returned unexpected image dimensions or format');
				}
				type = expected;
			} finally {
				await staging.delete(key);
			}
		}
		if (job.body && bytes.length > maxPreviewBytes) throw new Error('Bunny image preview exceeds the PHP bridge limit');
		if (job.dest) await media.put(job.dest, bytes, { httpMetadata: { contentType: job.format } });
		return { ok: true, size: bytes.length, ...(job.body ? { body: b64encode(bytes) } : {}) };
	};
}

export function bunnyImageConfig(env, media) {
	const [origin, token, endpoint, accessKey] = ['BUNNY_OPTIMIZER_ORIGIN', 'BUNNY_OPTIMIZER_TOKEN',
		'BUNNY_OPTIMIZER_STORAGE_ENDPOINT', 'BUNNY_OPTIMIZER_STORAGE_KEY'].map((key) => env.get(key));
	if (![origin, token, endpoint, accessKey].some(Boolean)) return null;
	if (![origin, token, endpoint, accessKey].every(Boolean) || !media ||
		new URL(endpoint).pathname === new URL(env.get('BUNNY_STORAGE_ENDPOINT')).pathname) {
		throw new Error('Bunny Optimizer needs a separate, token-protected staging zone');
	}
	return createBunnyImages(origin, token, createBunnyStorage(endpoint, accessKey, fetch, 'optimizer-stage'), media);
}
