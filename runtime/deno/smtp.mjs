// Deno supplies the certificate-verified TCP and TLS connections on Bunny.
export function createDenoSmtpDial(deno = Deno) {
	return async ({ hostname, port }) => {
		let socket = await (port === 465 ? deno.connectTls({ hostname, port }) : deno.connect({ hostname, port }));
		let closed = false;
		return {
			ready: () => port === 465 ? socket.handshake() : undefined,
			async read() {
				const bytes = new Uint8Array(2048);
				const n = await socket.read(bytes);
				return n === null ? null : bytes.subarray(0, n);
			},
			async write(bytes) {
				for (let offset = 0; offset < bytes.length;) {
					const n = await socket.write(bytes.subarray(offset));
					if (!n) throw new Error('SMTP socket stopped accepting data');
					offset += n;
				}
			},
			async startTls() {
				const upgraded = await deno.startTls(socket, { hostname });
				if (closed) {
					upgraded.close();
					throw new Error('SMTP socket closed during TLS upgrade');
				}
				socket = upgraded;
				await socket.handshake();
			},
			close() {
				closed = true;
				socket.close();
			},
		};
	};
}
