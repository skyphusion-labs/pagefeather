// Test-only stand-in for cloudflare:sockets.
export function connect(address) {
	if (globalThis.__leanSocket) return globalThis.__leanSocket(address);
	throw new Error('fake cloudflare:sockets: unexpected connection');
}
