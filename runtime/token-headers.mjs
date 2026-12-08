// The operator credential headers never reach PHP (#1650, TM-PC1202, TM-WS1208-ERNST).
// x-spike-token, x-admin-password and x-snapshot-token are checked by the Worker (and the object, which recomputes
// spikeOk from the header at its own hop). Once the Worker has checked them they have no job left in PHP, and every
// active plugin reads $_SERVER. So this runs at the LAST step before handler.request, and removes them always, also
// when the token is valid. A PHP-side test fixture that needs "the Worker verified the operator" reads MARKER instead.
//
// A header is compared by the key PHP maps it to (php-wasm: 'HTTP_' + upper-cased name, '-' to '_'), not by spelling:
// "x_spike_token" and "X-Spike-Token" are the same $_SERVER entry.
export const TOKEN_HEADERS = ['x-spike-token', 'x-admin-password', 'x-snapshot-token'];
// Set by the Worker only, only when spikeOk. Always removed from client input first, so a client cannot send it.
export const MARKER = 'x-pf-operator-verified';
const phpKey = (name) => 'HTTP_' + String(name).toUpperCase().replace(/-/g, '_');
const STRIP_KEYS = new Set([...TOKEN_HEADERS, MARKER].map(phpKey));
// headers: the plain object index.js passes to PHP. Mutated and returned.
export function sealTokenHeaders(headers, spikeOk) {
	for (const name of Object.keys(headers)) if (STRIP_KEYS.has(phpKey(name))) delete headers[name];
	if (spikeOk) headers[MARKER] = '1';
	return headers;
}
