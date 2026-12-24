// Test-only stand-in for cloudflare:sockets.
export function connect(address, options) {
	if (globalThis.__leanSocket) return globalThis.__leanSocket(address, options);
	throw new Error('fake cloudflare:sockets: unexpected connection');
}
