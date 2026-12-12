import { MAX_BODY_BYTES, MAX_UPLOAD_BYTES } from '../index/r2-ops.mjs';
import { isMediaUpload } from '../index/pure.mjs';

// A null result signals a 413. Read and enforce the limit before taking the
// PHP lock, even when the client sends no Content-Length.
export async function boundedRequestBody(request, url) {
	const limit = isMediaUpload(request, url) ? MAX_UPLOAD_BYTES : MAX_BODY_BYTES;
	if (Number(request.headers.get('content-length')) > limit) {
		void request.body?.cancel().catch(() => {});
		return null;
	}
	if (request.method === 'HEAD') return undefined;
	if (!request.body) return request.method === 'GET' ? undefined : new Uint8Array();

	const reader = request.body.getReader();
	const chunks = [];
	let size = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > limit) {
				void reader.cancel().catch(() => {});
				return null;
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	if (request.method === 'GET' && size === 0) return undefined;
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}
