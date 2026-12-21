// Test-only transport. The MySQL greeting is plaintext. LeanMysql sends
// SSLRequest and waits for this upgrade before writing the login packet.
export async function openDirect(env, LeanMysql, connect) {
	const { LAT_USER: user, LAT_PASSWORD: password, LAT_DB: database } = env;
	if (env.HYPERDRIVE || !user || !password || !database) throw new Error('direct test bindings invalid');
	const hostname = 'lat1221-direct.mysql.database.azure.com';
	const started = Date.now();
	const tcp = connect({ hostname, port: 3306 }, { secureTransport: 'starttls' });
	const client = new LeanMysql(tcp);
	let secure = false;
	try {
		await client.handshake(user, password, database, async () => {
			client.reader.releaseLock();
			client.writer.releaseLock();
			const tls = tcp.startTls();
			client.socket = tls;
			await tls.opened;
			client.reader = tls.readable.getReader();
			client.writer = tls.writable.getWriter();
			secure = true;
		});
		if (!secure) throw new Error('missing MySQL TLS');
		if (env.LAT_PREFLIGHT === '1') {
			const connected = Date.now();
			const status = await client.query("SHOW SESSION STATUS LIKE 'Ssl_cipher'");
			if (!status.rows?.[0]?.[1]?.length) throw new Error('TLS session unconfirmed');
			const before = Date.now();
			for (let i = 0; i < 10; i++) await client.query('SELECT 1');
			console.log(JSON.stringify({ event: 'lat1221-tls', connectMs: connected - started,
				tenQueriesMs: Date.now() - before, cipher: new TextDecoder().decode(status.rows[0][1]) }));
		}
		return client;
	} catch (err) {
		client.destroy();
		throw err;
	}
}
