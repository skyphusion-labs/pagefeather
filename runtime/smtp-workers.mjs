// Pass connect from cloudflare:sockets at the Worker entry point.
export function createWorkerSmtpDial(connect) {
	return async ({ hostname, port }) => {
		let socket = connect({ hostname, port }, { secureTransport: port === 465 ? 'on' : 'starttls' });
		let reader;
		let writer;
		// Workers exposes separate promises for opening and closing the socket.
		const observeClose = () => { socket.closed?.catch(() => {}); };
		observeClose();
		return {
			ready: () => socket.opened,
			async read() {
				const { value, done } = await (reader ??= socket.readable.getReader()).read();
				return done ? null : value;
			},
			write: (bytes) => (writer ??= socket.writable.getWriter()).write(bytes),
			async startTls() {
				reader?.releaseLock();
				writer?.releaseLock();
				reader = writer = undefined;
				socket = socket.startTls();
				observeClose();
				await socket.opened;
			},
			close() { void Promise.resolve(socket.close()).catch(() => {}); },
		};
	};
}
