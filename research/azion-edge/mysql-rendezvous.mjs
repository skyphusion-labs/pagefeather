import { DurableObject } from 'cloudflare:workers';

const encoder = new TextEncoder();

export class MysqlFixture extends DurableObject {
	runner;
	client;

	fetch(request) {
		const role = new URL(request.url).pathname === '/runner' ? 'runner' : 'client';
		const [external, socket] = Object.values(new WebSocketPair());
		socket.accept();
		let authorized = false;
		const timer = setTimeout(() => disconnect(), 240000);
		const disconnect = () => {
			clearTimeout(timer);
			if (this[role] === socket) {
				this[role] = undefined;
				const counterpart = role === 'runner' ? 'client' : 'runner';
				const other = this[counterpart];
				this[counterpart] = undefined;
				if (other && other.readyState < 2) other.close(1000);
			}
			if (socket.readyState < 2) socket.close(1000);
		};

		socket.addEventListener('close', disconnect);
		socket.addEventListener('error', disconnect);
		socket.addEventListener('message', ({ data }) => {
			if (typeof data !== 'string' || data.length > 2097152) return disconnect();
			if (!authorized) {
				const candidate = encoder.encode(data);
				const expected = encoder.encode(this.env.PF_MYSQL_RELAY_TOKEN ?? '');
				if (!expected.length || candidate.length !== expected.length ||
					!crypto.subtle.timingSafeEqual(candidate, expected) || this[role]) return disconnect();
				if (role === 'client' && !this.runner) return disconnect();
				authorized = true;
				this[role] = socket;
				if (role === 'client') this.runner.send('open');
				return;
			}
			const target = role === 'runner' ? this.client : this.runner;
			if (!target || target.readyState !== 1) return disconnect();
			target.send(data);
		});
		return new Response(null, { status: 101, webSocket: external });
	}
}

export default {
	fetch(request, env) {
		if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket' ||
			!['/mysql', '/runner'].includes(new URL(request.url).pathname)) {
			return new Response(null, { status: 404 });
		}
		return env.FIXTURE.getByName('disposable-mysql').fetch(request);
	},
};
