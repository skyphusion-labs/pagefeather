import * as BunnySDK from 'npm:@bunny.net/edgescript-sdk@0.13.0';

// (module (import "env" "f" (func (result i32)))
//   (func (export "run") (result i32) call 0))
const program = Uint8Array.of(
	0, 97, 115, 109, 1, 0, 0, 0,
	1, 5, 1, 96, 0, 1, 127,
	2, 9, 1, 3, 101, 110, 118, 1, 102, 0, 0,
	3, 2, 1, 0,
	7, 7, 1, 3, 114, 117, 110, 0, 1,
	10, 6, 1, 4, 0, 16, 0, 11,
);

BunnySDK.net.http.serve(async (request) => {
	if (request.method !== 'GET' || new URL(request.url).pathname !== '/') {
		return new Response('Not Found', { status: 404 });
	}
	const capabilities = {
		wasm: typeof WebAssembly.compile === 'function',
		jspi: typeof WebAssembly.Suspending === 'function' && typeof WebAssembly.promising === 'function',
	};
	let result = null;
	let error = null;
	try {
		const env = capabilities.jspi
			? { f: new WebAssembly.Suspending(() => Promise.resolve(42)) }
			: { f: () => 42 };
		const { instance } = await WebAssembly.instantiate(program, { env });
		result = capabilities.jspi ? await WebAssembly.promising(instance.exports.run)() : instance.exports.run();
	} catch (failure) {
		error = failure.name;
	}
	return Response.json({ ...capabilities, result, error }, {
		status: result === 42 ? 200 : 503,
		headers: { 'cache-control': 'no-store' },
	});
});
