export async function openMysql(env) {
	const endpoint = new URL(env.PF_MYSQL_RELAY_URL);
	const secret = env.PF_MYSQL_RELAY_TOKEN;
	if (endpoint.protocol !== 'wss:' || !/^[a-z0-9.-]+\.workers\.dev$/.test(endpoint.hostname) ||
		endpoint.pathname !== '/mysql' || endpoint.search || endpoint.hash || endpoint.username || endpoint.password ||
		!/^[a-f0-9]{64}$/.test(secret ?? '')) throw new Error('Invalid MySQL relay configuration');

	const relay = await openRelay(endpoint, secret);
	return {
		async message(raw) {
			const parsed = JSON.parse(raw);
			if (typeof parsed.mysql !== 'string') return '{}';
			return relay.message(parsed.mysql);
		},
		close: relay.close,
	};
}

export async function openRelay(endpoint, secret) {
	const socket = new WebSocket(endpoint.href);
	function call(send) {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => settle(reject, new Error('MySQL relay deadline exceeded')), 14000);
			function receive(event) { settle(resolve, event.data); }
			function failed() { settle(reject, new Error('MySQL relay closed')); }
			function settle(complete, value) {
				clearTimeout(timer);
				socket.removeEventListener('message', receive);
				socket.removeEventListener('error', failed);
				socket.removeEventListener('close', failed);
				complete(value);
			}
			socket.addEventListener('message', receive);
			socket.addEventListener('error', failed);
			socket.addEventListener('close', failed);
			try { send(); } catch (error) { settle(reject, error); }
		});
	}

	function close() {
		if (socket.readyState < 2) socket.close();
	}

	try {
		const ready = await call(() => socket.addEventListener('open', () => socket.send(secret), { once: true }));
		if (ready !== 'ready') throw new Error('MySQL relay did not authenticate');
		return { message: (raw) => call(() => socket.send(raw)), close };
	} catch (error) {
		close();
		throw error;
	}
}
