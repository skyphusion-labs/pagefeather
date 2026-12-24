// Shared with the Worker. The caller supplies a name, never a port or TLS policy.
const providers = [{ suffix: '.mysql.database.azure.com', port: 3306 }];

export function directEndpoint(hostname) {
	if (typeof hostname !== 'string') return null;
	for (const { suffix, port } of providers) {
		if (!hostname.endsWith(suffix)) continue;
		const label = hostname.slice(0, -suffix.length);
		if (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) return { hostname, port };
	}
	return null;
}
