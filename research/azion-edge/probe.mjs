// A Wasm export calls the imported function env.f and returns its i32 result.
const program = Uint8Array.of(
	0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 127,
	2, 9, 1, 3, 101, 110, 118, 1, 102, 0, 0, 3, 2, 1, 0,
	7, 7, 1, 3, 114, 117, 110, 0, 0, 10, 6, 1, 4, 0, 16, 0, 11,
);
export const headers = { 'cache-control': 'no-store', 'x-pagefeather-probe': 'PROBE_REVISION' };

async function digest(bytes) {
	const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
	return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function authorized(request) {
	const token = request.headers.get('x-probe-token') ?? '';
	if (!/^[a-f0-9]{64}$/.test(token)) return false;
	const actual = await digest(new TextEncoder().encode(token));
	const expected = 'PROBE_AUTH_DIGEST';
	let mismatch = 0;
	for (let i = 0; i < actual.length; i++) mismatch |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
	return mismatch === 0;
}

export default {
	async fetch(request) {
		if (request.method !== 'GET' || !await authorized(request)) {
			return new Response('Not found', { status: 404, headers });
		}
		if (new URL(request.url).pathname === '/html') {
			return new Response('<!doctype html><p>Pagefeather HTML probe</p>', {
				headers: { ...headers, 'content-type': 'text/html; charset=utf-8' },
			});
		}
		const suspending = typeof WebAssembly.Suspending;
		const promising = typeof WebAssembly.promising;
		const control = await WebAssembly.instantiate(program, { env: { f: () => 42 } });
		let asynchronousResult = null;
		let asynchronousError = null;
		if (suspending === 'function' && promising === 'function') {
			try {
				const { instance } = await WebAssembly.instantiate(program, {
					env: { f: new WebAssembly.Suspending(async () => 43) },
				});
				asynchronousResult = await WebAssembly.promising(instance.exports.run)();
			} catch (error) {
				asynchronousError = error.name;
			}
		}
		return Response.json({
			synchronousResult: control.instance.exports.run(),
			suspending, promising, asynchronousResult, asynchronousError,
		}, { headers });
	},
};
