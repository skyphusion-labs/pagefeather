const KEYS = ['AUTH_KEY', 'SECURE_AUTH_KEY', 'LOGGED_IN_KEY', 'NONCE_KEY', 'AUTH_SALT', 'SECURE_AUTH_SALT', 'LOGGED_IN_SALT', 'NONCE_SALT'];

export async function wpSaltLines(secret, subtle = crypto.subtle) {
	const hashes = await Promise.all(KEYS.map((key) => subtle.digest('SHA-256', new TextEncoder().encode(`${secret}:${key}`))));
	return hashes.map((hash, i) => {
		const hex = [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
		return `define('${KEYS[i]}', '${hex}');`;
	});
}
