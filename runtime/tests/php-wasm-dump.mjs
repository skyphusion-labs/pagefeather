// Real php-wasm for the header tests (needs `npm ci` in runtime/): the pinned @php-wasm/web-8-3 binary behind
// PHPRequestHandler, no model of how PHP registers a header. Shared by token-headers.test.mjs and operator-switch-php.test.mjs.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = new URL('../', import.meta.url);
const require = createRequire(new URL('package.json', ROOT));
globalThis.require ??= require;
const { loadPHPRuntime, PHP, PHPRequestHandler } = require('@php-wasm/universal');
const JSPI = fileURLToPath(new URL('node_modules/@php-wasm/web-8-3/jspi/', ROOT));
const loader = await import(JSPI + 'php_8_3.js');
const wasmBinary = readFileSync(JSPI + '8_3_36/php_8_3.wasm');
export const php = new PHP(await loadPHPRuntime(loader, { wasmBinary }));
// A second instance, for a test that sends more requests than one instance lives for (access-gate-handler.test.mjs).
export const bootPhp = async () => new PHP(await loadPHPRuntime(loader, { wasmBinary }));
php.mkdir('/www');
php.writeFile('/www/index.php', '<?php echo json_encode(array_filter($_SERVER, fn($k) => strpos($k, "HTTP_") === 0, ARRAY_FILTER_USE_KEY));');
export const handler = new PHPRequestHandler({ php, documentRoot: '/www', absoluteUrl: 'http://site.test', cookieStore: false });
// What a plugin sees: every HTTP_* key PHP registered for this request.
export const dump = async (headers) => JSON.parse((await handler.request({ url: '/', headers })).text);
// Header-name punctuation: every character outside A-Z0-9 in a name is a '_' in the key phpHeaderKey derives, so each is a spelling.
export const SEPARATORS = ['-', '_', '.', '~', '!', '#', '$', '%', '&', "'", '*', '+', '^', '`', '|'];
export function spellings(name) {
	const parts = name.split('-');
	const out = new Set();
	SEPARATORS.forEach((sep, i) => {
		out.add(parts.join(sep));
		out.add(parts.map((p, j) => (j ? SEPARATORS[(i + j) % SEPARATORS.length] : '') + p).join('')); // mixed separators
		out.add(parts.join(sep).toUpperCase());
		out.add(parts.map((p, j) => (j % 2 ? p.toUpperCase() : p)).join(sep)); // mixed case
	});
	return [...out];
}
