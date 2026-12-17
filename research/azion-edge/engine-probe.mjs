import { loadPHPRuntime, PHP } from '@php-wasm/universal';
import { init } from './php-loader.js';
import { engine } from './engine-config.mjs';
import capabilityProbe, { authorized, headers } from './probe.mjs';

async function runPhp() {
	let phase = 'asset';
	let php;
	try {
		const response = await fetch(engine.url, { signal: AbortSignal.timeout(12000) });
		if (!response.ok) return { phase, assetStatus: response.status };
		const bytes = await response.arrayBuffer();
		const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
		const sha256 = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
		if (sha256 !== engine.sha256) return { phase, digestMatch: false };
		phase = 'compile';
		const module = await WebAssembly.compile(bytes);
		phase = 'boot';
		if (engine.mode === 'jspi' &&
			(typeof WebAssembly.Suspending !== 'function' || typeof WebAssembly.promising !== 'function')) {
			return { phase, error: 'missing-jspi', sha256, wasmBytes: bytes.byteLength };
		}
		const id = await loadPHPRuntime({ init: (_host, settings) => init('WEB', settings) }, {
			ENV: { USE_ZEND_ALLOC: '0' },
			phpWasmAsyncMode: engine.mode,
			instantiateWasm(imports, receive) {
				const instance = new WebAssembly.Instance(module, imports);
				receive(instance, module);
				return instance.exports;
			},
		});
		php = new PHP(id);
		phase = 'php';
		php.onMessage(async (value) => value === 'edge-probe' ? 'echo-ok' : '');
		const result = await php.run({ code: '<?php echo PHP_VERSION, ":", post_message_to_js("edge-probe");' });
		return { phase, sha256, wasmBytes: bytes.byteLength, result: result.text };
	} catch (error) {
		return { phase, error: error.name };
	} finally {
		php?.exit();
	}
}

export default {
	async fetch(request) {
		if (new URL(request.url).pathname !== '/engine') return capabilityProbe.fetch(request);
		if (request.method !== 'GET' || !await authorized(request)) return capabilityProbe.fetch(request);
		return Response.json({ engine: engine.mode, ...await runPhp() }, { headers });
	},
};
